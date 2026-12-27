import { plainToInstance } from 'class-transformer';
import { readBack } from './read-back';
import { validateSync } from 'class-validator';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { StockLevelsService } from '../../../domains/store/inventory/stock-levels/stock-levels.service';
import { InventoryIntegrationService } from '../../../domains/store/inventory/shared/services/inventory-integration.service';
import { InventoryAdjustmentsService } from '../../../domains/store/inventory/adjustments/inventory-adjustments.service';
import { PRODUCT_RELEASABLE_RESERVATION_TYPE } from '../../../domains/store/inventory/shared/services/stock-level-manager.service';
import { MovementsService } from '../../../domains/store/inventory/movements/movements.service';
import { LocationsService } from '../../../domains/store/inventory/locations/locations.service';
import { StockTransfersService } from '../../../domains/store/orders/stock-transfers/stock-transfers.service';
import { CreateTransferDto } from '../../../domains/store/orders/stock-transfers/dto/create-transfer.dto';
import { UpdateTransferDto } from '../../../domains/store/orders/stock-transfers/dto/update-transfer.dto';
import { CompleteTransferDto } from '../../../domains/store/orders/stock-transfers/dto/complete-transfer.dto';
import { CreateLocationDto } from '../../../domains/store/inventory/locations/dto/create-location.dto';
import { UpdateLocationDto } from '../../../domains/store/inventory/locations/dto/update-location.dto';
import { SourcingSuggestionQueryDto } from '../../../domains/store/inventory/stock-levels/dto/sourcing-suggestion-query.dto';
import { managesInventory } from '../../../domains/store/inventory/adjustments/stock-control.policy';
import {
  describeOff,
  offNextStep,
  planStockControl,
  stockControlResult,
} from './stock-control.helper';
import { createInventoryTransferTools } from './inventory-transfers.tools';
import { describeToolError } from '../tool-error-guide';
import { isRefusal } from './bulk-write.helpers';
import { writeSummary } from './write-summary';
import {
  inStableOrder,
  pageArgs,
  pageInfo,
  pageParameters,
  pageRows,
} from '../tool-page';
import { givenArg } from '../tool-args.validator';

export interface InventoryToolServices {
  stockLevelsService: StockLevelsService;
  inventoryIntegrationService: InventoryIntegrationService;
  adjustmentsService: InventoryAdjustmentsService;
  movementsService: MovementsService;
  locationsService: LocationsService;
  transfersService: StockTransfersService;
}

function toolError(
  message: string,
  nextStep?: string,
  code?: string,
): string {
  return JSON.stringify({
    error: message,
    ...(nextStep ? { next_step: nextStep } : {}),
    ...(code ? { code } : {}),
  });
}

function previewError(
  target: string,
  message: string,
  domain = 'inventory',
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function compactTransferLine(item: any) {
  return {
    line_id: item.id,
    product_id: item.product_id,
    product: item.products?.name ?? null,
    sku: item.products?.sku ?? null,
    variant_id: item.product_variant_id ?? null,
    variant: item.product_variants?.name ?? null,
    quantity: item.quantity !== undefined ? Number(item.quantity) : null,
    quantity_received:
      item.quantity_received !== undefined && item.quantity_received !== null
        ? Number(item.quantity_received)
        : null,
  };
}

function transferLabel(t: any): string {
  const number = t.transfer_number ? ` ${t.transfer_number}` : ` #${t.id}`;
  const from = t.from_location?.name ?? `#${t.from_location_id}`;
  // D8 — una salida a destino externo no tiene bodega (`to_location_id` null).
  const to =
    t.to_location?.name ??
    (t.is_external_destination || t.to_location_id == null
      ? `destino externo: ${t.external_destination_name || 'sin nombre'}`
      : `#${t.to_location_id}`);
  return `Transferencia${number} — ${from} → ${to}`;
}

const ADJUSTMENT_TYPES = [
  'damage',
  'loss',
  'theft',
  'expiration',
  'count_variance',
  'manual_correction',
  'initial_load',
] as const;

const MOVEMENT_TYPES = [
  'stock_in',
  'stock_out',
  'transfer',
  'adjustment',
  'sale',
  'return',
  'damage',
  'expiration',
] as const;

const LOCATION_TYPES = [
  'warehouse',
  'store',
  'production_area',
  'receiving_area',
  'shipping_area',
  'quarantine',
  'damaged_goods',
] as const;

const toNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

function readTransferBack(services: InventoryToolServices, id: number) {
  return readBack(
    () => services.transfersService.findOne(id),
    (transfer: any) => ({
      numero: transfer.transfer_number ?? null,
      estado: transfer.status,
      origen: transfer.from_location?.name ?? null,
      destino: transfer.to_location?.name ?? null,
      total_lineas: transfer.stock_transfer_items?.length ?? 0,
      lineas: (transfer.stock_transfer_items ?? []).slice(0, 25).map((line: any) => ({
        linea: line.id,
        producto: line.products?.name ?? line.product_id,
        cantidad: toNumber(line.quantity),
        recibida: toNumber(line.quantity_received),
      })),
    }),
    'la pantalla de Transferencias',
  );
}

function readLocationBack(services: InventoryToolServices, id: number) {
  return readBack(
    () => services.locationsService.findOne(id),
    (location: any) => ({
      nombre: location.name,
      codigo: location.code,
      tipo: location.type,
      activo: location.is_active,
      por_defecto: location.is_default,
    }),
    'get_inventory_locations',
  );
}

/** Cuántos ajustes aprobados se releen (en paralelo). */
const APPROVALS_READ_MAX = 25;

function readApprovalsBack(services: InventoryToolServices, ids: number[]) {
  const checked = ids.slice(0, APPROVALS_READ_MAX);
  return readBack(
    () =>
      Promise.all(
        checked.map((id) =>
          services.adjustmentsService.getAdjustmentById(id),
        ),
      ),
    (rows: any[]) => ({
      comprobados: rows.length,
      de: ids.length,
      aprobados: rows.filter((row) => row.approved_at).map((row) => row.id),
      sin_aprobar: rows.filter((row) => !row.approved_at).map((row) => row.id),
    }),
    'get_stock_adjustments',
  );
}

export function createInventoryTools(
  services: InventoryToolServices,
): RegisteredTool[] {
  return [
    // ─── Tool 1: get_stock_levels ───────────────────────────────────
    {
      name: 'get_stock_levels',
      version: '1',
      domain: 'inventory',
      readOnly: true,
      description:
        'Existencias actuales por producto, variante y bodega. Úsala para «cuánto hay de X», «¿me alcanzan 40 de X?» (con quantity), «qué se está acabando» o «qué debo pedir» (view=to_reorder) y «qué tiene cantidad pero no se controla» (untracked_with_stock). No la uses para buscar una lista de nombres (find_products) ni para planear de dónde surtir (get_sourcing_suggestion). Requiere el product_id si es un producto; sin location_id puede mostrar solo la bodega principal, y lo dice. Devuelve lo físico, lo apartado, lo disponible y si maneja inventario: si no lo maneja, vender no descuenta esas cantidades. Con quantity dice si alcanza y de dónde tomarlo, en la bodega indicada o sumando todas; con to_reorder, lo que está en su mínimo o por debajo y cuánto falta. Ejemplo: product_id 12, location_id 3.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto.',
          },
          location_id: {
            type: 'number',
            description: 'ID de la bodega. Si se omite puede mostrar solo la bodega principal; la respuesta lo dice.',
          },
          low_stock_only: {
            type: 'boolean',
            description:
              'Existencias, con lo físico y lo apartado, solo de los que están en su mínimo o por debajo (por defecto false). Para «qué se está acabando» o «qué debo pedir» usa view=to_reorder.',
          },
          untracked_with_stock: {
            type: 'boolean',
            description:
              'Solo productos con existencias guardadas y el control de inventario apagado (por defecto false).',
          },
          ...pageParameters(50),
          view: {
            type: 'string',
            enum: ['levels', 'to_reorder'],
            description:
              'levels (por defecto): existencias. to_reorder: lo que hay que reponer, con el mínimo propio o el de la tienda.',
          },
          quantity: {
            type: 'number',
            description:
              'Cantidad que se necesita de product_id: responde si alcanza, en location_id o, sin ella, entre todas las bodegas.',
          },
          product_variant_id: {
            type: 'number',
            description: 'Con quantity: ID de la variante, si se pregunta por una.',
          },
        },
      },
      requiredPermissions: ['store:inventory:stock_levels:read'],
      handler: async (args, context) => {
        const query: any = {};
        if (args.product_id) query.product_id = Number(args.product_id);
        if (args.location_id) query.location_id = Number(args.location_id);

        let results;
        if (args.low_stock_only) {
          results = await services.stockLevelsService.getStockAlerts(query);
        } else {
          results = await services.stockLevelsService.findAll(query);
        }

        const tracked = (r: any) =>
          managesInventory(r.products ?? {}, r.product_variants);
        if (args.untracked_with_stock) {
          results = results.filter(
            (r: any) =>
              r.products?.state !== 'archived' &&
              Number(r.quantity_on_hand) > 0 &&
              !tracked(r),
          );
        }
        const onlyLocation = args.location_id
          ? null
          : await services.stockLevelsService.getImplicitLocationForAgent(
              args.low_stock_only ? 'low_stock_alerts' : 'pos',
            );

        const { rows, page } = pageRows<any>(
          inStableOrder(results, (r) => [
            r.product_id,
            r.product_variant_id,
            r.location_id,
            r.id,
          ]),
          args,
          50,
        );
        const formatted = rows.map((r: any) => ({
          product_id: r.product_id,
          product: r.products?.name,
          sku: r.products?.sku,
          ...(r.product_variant_id && {
            product_variant_id: r.product_variant_id,
            variant: r.product_variants?.name ?? r.product_variants?.sku,
          }),
          manages_inventory: tracked(r),
          location: r.inventory_locations?.name,
          location_type: r.inventory_locations?.type,
          on_hand: r.quantity_on_hand,
          reserved: r.quantity_reserved,
          available: r.quantity_available,
          reorder_point: r.reorder_point,
        }));

        return JSON.stringify({
          summary: `${page.total} registro(s) de existencias${onlyLocation ? `, solo de la bodega ${onlyLocation.name}` : ''}`,
          ...(onlyLocation && {
            alcance: `Solo la bodega principal (${onlyLocation.name}). Para otra bodega, envía location_id.`,
          }),
          ...(formatted.some((row: any) => !row.manages_inventory) && {
            sin_control:
              'Hay productos que no manejan inventario: sus cantidades no se descuentan al vender. adjust_stock les enciende el control en la misma aprobación en que se carga la cantidad real.',
          }),
          ...page,
          data: formatted,
        });
      },
    },

    // ─── Tool 2: get_low_stock_alerts ────────────────────────────────
    {
      name: 'get_low_stock_alerts',
      version: '1',
      domain: 'inventory',
      readOnly: true,
      mergedInto: {
        tool: 'get_stock_levels',
        preset: { view: 'to_reorder' },
        when: (args) => args.view === 'to_reorder',
      },
      description:
        'Productos que ya están en su mínimo o por debajo y hay que reponer. Úsala para «qué se está acabando» o «qué debo pedir». No la uses para ver cuánto hay de un producto (get_stock_levels) ni para decidir de dónde surtirlo (get_sourcing_suggestion). No tiene requisitos: si el producto no tiene mínimo propio, usa el de la tienda. Devuelve existencia actual, mínimo y cuánto falta, por bodega.',
      parameters: {
        type: 'object',
        properties: {
          location_id: {
            type: 'number',
            description: 'ID de la bodega.',
          },
          ...pageParameters(20),
        },
      },
      requiredPermissions: ['store:inventory:stock_levels:read'],
      handler: async (args, context) => {
        const orgId = context.organization_id;
        if (!orgId) {
          return JSON.stringify({
            error: 'No hay una organización activa en la sesión.',
          });
        }

        const locationId = args.location_id
          ? Number(args.location_id)
          : undefined;

        const productId = args.product_id ? Number(args.product_id) : null;
        const alerts = (
          await services.inventoryIntegrationService.getLowStockAlerts(
            orgId,
            locationId,
          )
        ).filter((a) => !productId || a.productId === productId);

        const { rows, page } = pageRows<any>(
          inStableOrder(alerts, (a) => [
            a.productId,
            a.locationId,
            a.reorderPoint,
            a.currentStock,
          ]),
          args,
          20,
        );
        const formatted = rows.map((a: any) => ({
          product_id: a.productId,
          product: a.productName,
          location_id: a.locationId,
          location: a.locationName,
          current_stock: a.currentStock,
          reorder_point: a.reorderPoint,
          deficit: a.reorderPoint - a.currentStock,
        }));

        return JSON.stringify({
          summary: `${page.total} producto(s) en su mínimo o por debajo`,
          ...page,
          data: formatted,
        });
      },
    },

    // ─── Tool 3: check_stock_availability ────────────────────────────
    {
      name: 'check_stock_availability',
      version: '1',
      domain: 'inventory',
      readOnly: true,
      mergedInto: {
        tool: 'get_stock_levels',
        when: (args) => args.view !== 'to_reorder' && givenArg(args.quantity),
      },
      description:
        'Dice si alcanza una cantidad de UN producto sumando todas las bodegas. Úsala para «¿me alcanzan 40 de X?». No la uses para listar existencias (get_stock_levels) ni para planear traslado o compra (get_sourcing_suggestion). Requiere product_id y quantity. Devuelve el disponible total, el detalle por bodega y de dónde tomarlo; si el producto no maneja inventario, lo dice: su venta no depende de existencias.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto.',
          },
          quantity: {
            type: 'number',
            description: 'Cantidad que se necesita.',
          },
          product_variant_id: {
            type: 'number',
            description: 'ID de la variante, si se pregunta por una.',
          },
        },
        required: ['product_id', 'quantity'],
      },
      requiredPermissions: ['store:inventory:stock_levels:read'],
      handler: async (args, context) => {
        const orgId = context.organization_id;
        if (!orgId) {
          return JSON.stringify({
            error: 'No hay una organización activa en la sesión.',
          });
        }

        const required = Number(args.quantity);
        const everywhere =
          await services.inventoryIntegrationService.validateConsolidatedStockAvailability(
            orgId,
            Number(args.product_id),
            required,
            args.product_variant_id
              ? Number(args.product_variant_id)
              : undefined,
          );
        // Asked about one location: the others only count as a hint.
        const locationId = args.location_id ? Number(args.location_id) : null;
        const here = everywhere.locations.filter(
          (l) => l.locationId === locationId,
        );
        const totalHere = here.reduce((sum, l) => sum + l.available, 0);
        const enoughHere = totalHere >= required;
        const elsewhere = everywhere.totalAvailable - totalHere;
        const result = locationId
          ? {
              isAvailable: enoughHere,
              totalAvailable: totalHere,
              locations: here,
              suggestedAllocation: enoughHere
                ? [{ locationId, quantity: required }]
                : undefined,
            }
          : everywhere;
        const where = locationId
          ? ` en ${here[0]?.locationName ?? 'esa bodega'}`
          : '';

        const [control] =
          await services.adjustmentsService.loadStockControlForAgent([
            {
              product_id: Number(args.product_id),
              product_variant_id: args.product_variant_id
                ? Number(args.product_variant_id)
                : null,
            },
          ]);

        return JSON.stringify({
          summary:
            control?.manages_inventory === false
              ? `${control.name} no maneja inventario: se vende sin depender de existencias. Lo guardado (${result.totalAvailable}) no es confiable.`
              : result.isAvailable
                ? `Alcanza: ${result.totalAvailable} unidades disponibles${where || ` en ${result.locations.length} bodega(s)`}`
                : `No alcanza${where}: hay ${result.totalAvailable} disponibles y se necesitan ${args.quantity}${locationId && elsewhere > 0 ? `. En otras bodegas hay ${elsewhere}` : ''}`,
          ...(control && { manages_inventory: control.manages_inventory }),
          is_available: result.isAvailable,
          total_available: result.totalAvailable,
          required,
          ...(locationId && { available_elsewhere: elsewhere }),
          locations: result.locations,
          suggested_allocation: result.suggestedAllocation,
        });
      },
    },

    // ─── Tool 4: get_stock_movements ─────────────────────────────────
    {
      name: 'get_stock_movements',
      version: '1',
      domain: 'inventory',
      readOnly: true,
      description:
        'Historial de lo que entró y salió del inventario: ventas, compras, traslados y ajustes. Úsala para «por qué cambió la cantidad de X». No la uses para ver solo correcciones manuales y su aprobación (get_stock_adjustments) ni la cantidad actual (get_stock_levels). No tiene requisitos: todos los filtros son opcionales. Devuelve producto, bodegas, cantidad, tipo, motivo y fecha, de lo más reciente a lo más antiguo.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto.',
          },
          from_location_id: {
            type: 'number',
            description: 'ID de la bodega de origen.',
          },
          to_location_id: {
            type: 'number',
            description: 'ID de la bodega de destino.',
          },
          movement_type: {
            type: 'string',
            enum: MOVEMENT_TYPES,
            description: 'Tipo de movimiento.',
          },
          start_date: {
            type: 'string',
            description: 'Fecha inicial (AAAA-MM-DD).',
          },
          end_date: {
            type: 'string',
            description: 'Fecha final (AAAA-MM-DD).',
          },
          limit: {
            type: 'number',
            description: 'Cuántos traer (por defecto 20, máximo 50).',
          },
          page: {
            type: 'number',
            description: 'Página (por defecto 1).',
          },
        },
      },
      requiredPermissions: ['store:inventory:movements:read'],
      handler: async (args, context) => {
        const query: any = {};
        if (args.product_id) query.product_id = Number(args.product_id);
        if (args.from_location_id)
          query.from_location_id = Number(args.from_location_id);
        if (args.to_location_id)
          query.to_location_id = Number(args.to_location_id);
        if (args.movement_type) query.movement_type = args.movement_type;
        if (args.start_date) query.start_date = args.start_date;
        if (args.end_date) query.end_date = args.end_date;

        const { limit } = pageArgs(args, 20, 50);
        const page = toPositiveInt(args.page) ?? 1;
        const paginated = await services.movementsService.findAll({
          ...query,
          page,
          limit,
        });
        const results = paginated.data;
        const formatted = results.map((m: any) => ({
          id: m.id,
          product: m.products?.name,
          sku: m.products?.sku,
          from_location: m.from_location?.name,
          to_location: m.to_location?.name,
          quantity: m.quantity,
          type: m.movement_type,
          reason: m.reason,
          date: m.created_at,
        }));
        const info = pageInfo({
          shown: formatted.length,
          total: paginated.meta?.total ?? formatted.length,
          offset: (page - 1) * limit,
          next: `page=${page + 1}`,
        });

        return JSON.stringify({
          summary: `${info.total} movimiento(s)`,
          ...info,
          data: formatted,
        });
      },
    },

    // ─── Tool 5: get_inventory_locations ─────────────────────────────
    {
      name: 'get_inventory_locations',
      version: '1',
      domain: 'inventory',
      readOnly: true,
      description:
        'Bodegas y ubicaciones activas de la tienda. Úsala para «qué bodegas tengo» y para obtener el location_id que piden las demás herramientas de inventario. No la uses para ver qué hay dentro de una bodega (get_stock_levels) ni para crearla o cambiarla (manage_locations). No tiene requisitos. Devuelve id, nombre, código, tipo y el total de bodegas.',
      parameters: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: LOCATION_TYPES,
            description: 'Tipo de ubicación.',
          },
          search: {
            type: 'string',
            description: 'Nombre o código de la bodega.',
          },
          limit: {
            type: 'number',
            description: 'Cuántas traer (por defecto 50, máximo 100).',
          },
          page: {
            type: 'number',
            description: 'Página (por defecto 1).',
          },
        },
      },
      requiredPermissions: ['store:inventory:locations:read'],
      handler: async (args, context) => {
        const { limit } = pageArgs(args, 50);
        const page = toPositiveInt(args.page) ?? 1;
        const query: any = { is_active: true, limit, page };
        if (args.type) query.type = args.type;
        if (args.search) query.search = args.search;

        const result = await services.locationsService.findAll(query);

        const formatted = result.data.map((loc: any) => ({
          id: loc.id,
          name: loc.name,
          code: loc.code,
          type: loc.type,
          is_active: loc.is_active,
        }));
        const info = pageInfo({
          shown: formatted.length,
          total: result.meta?.total ?? formatted.length,
          offset: (page - 1) * limit,
          next: `page=${page + 1}`,
        });

        return JSON.stringify({
          summary: `${info.total} bodega(s)`,
          ...info,
          data: formatted,
        });
      },
    },

    // ─── Tool 6: get_stock_adjustments ───────────────────────────────
    {
      name: 'get_stock_adjustments',
      version: '1',
      domain: 'inventory',
      readOnly: true,
      description:
        'Ajustes de existencias ya registrados: carga inicial, conteo, avería, pérdida, robo o vencimiento. Úsala para «qué ajustes hay por aprobar» o «quién corrigió X». No la uses para cambiar cantidades (adjust_stock) ni para ver ventas y compras (get_stock_movements). No tiene requisitos: todos los filtros son opcionales. Devuelve antes, después, diferencia, motivo y si está aprobado o pendiente.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto.',
          },
          location_id: {
            type: 'number',
            description: 'ID de la bodega.',
          },
          adjustment_type: {
            type: 'string',
            enum: ADJUSTMENT_TYPES,
            description: 'Tipo de ajuste.',
          },
          start_date: {
            type: 'string',
            description: 'Fecha inicial (AAAA-MM-DD).',
          },
          end_date: {
            type: 'string',
            description: 'Fecha final (AAAA-MM-DD).',
          },
          limit: {
            type: 'number',
            description: 'Máximo de resultados (por defecto 20, máximo 50).',
          },
          offset: {
            type: 'number',
            description: 'Desde qué registro seguir (por defecto 0).',
          },
        },
      },
      requiredPermissions: ['store:inventory:adjustments:read'],
      handler: async (args, context) => {
        const orgId = context.organization_id;
        if (!orgId) {
          return JSON.stringify({
            error: 'No hay una organización activa en la sesión.',
          });
        }

        const query: any = {
          organizationId: orgId,
          limit: Math.min(Number(args.limit) || 20, 50),
          offset: Number(args.offset) || 0,
        };
        if (args.product_id) query.productId = Number(args.product_id);
        if (args.location_id) query.locationId = Number(args.location_id);
        if (args.adjustment_type) query.type = args.adjustment_type;
        if (args.start_date) query.startDate = new Date(args.start_date);
        if (args.end_date) query.endDate = new Date(args.end_date);

        const result = await services.adjustmentsService.getAdjustments(query);

        const formatted = result.adjustments.map((a: any) => ({
          id: a.id,
          product: a.products?.name,
          sku: a.products?.sku,
          variant: a.product_variants?.name,
          location: a.inventory_locations?.name,
          type: a.adjustment_type,
          quantity_before: a.quantity_before,
          quantity_after: a.quantity_after,
          quantity_change: a.quantity_change,
          description: a.description,
          status: a.approved_by_user_id ? 'approved' : 'pending',
          created_at: a.created_at,
        }));

        return JSON.stringify({
          summary: `${formatted.length} ajuste(s) de ${result.total}`,
          data: formatted,
          total: result.total,
          has_more: result.hasMore,
        });
      },
    },

    // ─── O-14: manage_stock_transfers (WRITE) ──────────────────────────
    // Flujo draft→pending→in_transit→received preservado: la tool delega en
    // `StockTransfersService`, que es quien muta stock vía `StockLevelManager`
    // (reserva al aprobar, mueve al completar, libera al cancelar). La tool
    // jamás toca `stock_levels` directo. Cadena: get_stock_levels /
    // get_inventory_locations → write.
    {
      name: 'manage_stock_transfers',
      version: '1',
      domain: 'inventory',
      description:
        'Edita, aprueba, completa o cancela UN traslado que ya existe entre bodegas. Úsala para «aprueba el traslado», «ya llegó» o «cancélalo». No la uses para crear uno nuevo (create_stock_transfer). Requiere transfer_id y el estado correcto: approve aparta en el origen y lo deja en camino; complete exige que esté en camino y que el destino sea una bodega propia, no un destino externo; cancel libera lo apartado. Devuelve el estado final y las cantidades.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'update', 'approve', 'complete', 'cancel'],
            description: 'Acción sobre la transferencia.',
          },
          transfer_id: {
            type: 'number',
            description:
              'ID de la transferencia (requerido para update, approve, complete y cancel).',
          },
          from_location_id: {
            type: 'number',
            description: 'Bodega origen (requerida para create).',
          },
          to_location_id: {
            type: 'number',
            description: 'Bodega destino (requerida para create).',
          },
          items: {
            type: 'array',
            description:
              'Líneas (requerido para create): product_id, quantity y product_variant_id opcional. Para complete: id de línea + quantity_received.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'number' },
                product_id: { type: 'number' },
                product_variant_id: { type: 'number' },
                quantity: { type: 'number' },
                quantity_received: { type: 'number' },
                cost_per_unit: { type: 'number' },
                notes: { type: 'string' },
              },
            },
          },
          notes: {
            type: 'string',
            description: 'Notas de la transferencia (create/update).',
          },
          expected_date: {
            type: 'string',
            description: 'Fecha esperada (YYYY-MM-DD, create/update).',
          },
        },
        required: ['action'],
      },
      requiredPermissions: [
        'store:stock-transfers:create',
        'store:stock-transfers:update',
      ],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const action = String(args.action ?? '');
        if (
          !['create', 'update', 'approve', 'complete', 'cancel'].includes(
            action,
          )
        ) {
          return previewError(
            'Transferencia de stock',
            `action "${action}" inválida. Usa create, update, approve, complete o cancel.`,
          );
        }

        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Transferencia de stock',
            'Sin tienda ni organización en contexto.',
          );
        }

        try {
          if (action === 'create') {
            const fromId = toPositiveInt(args.from_location_id);
            const toId = toPositiveInt(args.to_location_id);
            if (!fromId || !toId) {
              return previewError(
                'Nueva transferencia',
                'create exige from_location_id y to_location_id.',
              );
            }
            if (fromId === toId) {
              return previewError(
                'Nueva transferencia',
                'Origen y destino no pueden ser la misma bodega.',
              );
            }
            const items = Array.isArray(args.items) ? args.items : [];
            if (!items.length) {
              return previewError(
                'Nueva transferencia',
                'create exige al menos una línea en items.',
              );
            }
            const locations = await services.locationsService
              .findAll({ is_active: true, limit: 100 } as any)
              .catch(() => ({ data: [] }));
            const byId = new Map(
              ((locations as any)?.data ?? []).map((loc: any) => [
                loc.id,
                loc.name,
              ]),
            );
            const from = byId.get(fromId) ?? `bodega #${fromId}`;
            const to = byId.get(toId) ?? `bodega #${toId}`;
            const totalUnits = items.reduce(
              (sum: number, line: any) => sum + Number(line?.quantity ?? 0),
              0,
            );
            const detail = items
              .map(
                (line: any) =>
                  `producto #${line?.product_id}${line?.product_variant_id ? ` (variante #${line.product_variant_id})` : ''} x${line?.quantity ?? '?'}`,
              )
              .join('; ');
            const control = await planStockControl(
              services.adjustmentsService,
              items,
            );
            if (control.off.length) {
              return previewError(
                `Nueva transferencia — ${from} → ${to}`,
                `${describeOff(control.off)} ${offNextStep(control.off)}`.trim(),
              );
            }
            return {
              status: 'ok',
              target: `Nueva transferencia — ${from} → ${to}`,
              changes: [
                {
                  field: 'route',
                  label: 'Ruta',
                  from: null,
                  to: `${from} → ${to}`,
                },
                {
                  field: 'items',
                  label: `Líneas (${totalUnits} unidades)`,
                  from: null,
                  to: detail,
                },
                {
                  field: 'status',
                  label: 'Estado inicial',
                  from: null,
                  to: 'pending (aprobar reserva en origen)',
                },
              ],
              domain: 'inventory',
            };
          }

          const transferId = toPositiveInt(args.transfer_id);
          if (!transferId) {
            return previewError(
              'Transferencia de stock',
              `${action} exige transfer_id.`,
            );
          }
          const transfer =
            await services.transfersService.findOne(transferId);
          if (!transfer) {
            return previewError(
              `Transferencia #${transferId}`,
              `La transferencia ${transferId} no existe en esta tienda.`,
            );
          }
          const label = transferLabel(transfer);
          const lines = (transfer.stock_transfer_items ?? []).map(
            compactTransferLine,
          );
          const lineDetail =
            lines
              .map(
                (line: any) =>
                  `${line.product ?? `producto #${line.product_id}`} x${line.quantity}`,
              )
              .join('; ') || 'sin líneas';

          if (action === 'update') {
            if (!['draft', 'pending'].includes(transfer.status)) {
              return previewError(
                label,
                `La transferencia está en «${transfer.status}»: solo un borrador/pendiente acepta ediciones.`,
              );
            }
            return {
              status: 'ok',
              target: label,
              changes: [
                {
                  field: 'transfer',
                  label: 'Edición',
                  from: `${transfer.status}, ${lineDetail}`,
                  to: 'transferencia actualizada',
                },
              ],
              domain: 'inventory',
            };
          }

          if (action === 'approve') {
            if (!['draft', 'pending'].includes(transfer.status)) {
              return previewError(
                label,
                `La transferencia está en «${transfer.status}»: solo una pendiente puede aprobarse.`,
              );
            }
            return {
              status: 'warning',
              target: label,
              changes: [
                {
                  field: 'status',
                  label: 'Estado',
                  from: transfer.status,
                  to: 'in_transit (reserva en origen)',
                },
                { field: 'items', label: 'Líneas', from: null, to: lineDetail },
              ],
              message:
                'Aprobar reserva las unidades en la bodega origen: quedan apartadas hasta completar o cancelar.',
              domain: 'inventory',
            };
          }

          if (action === 'complete') {
            if (transfer.status !== 'in_transit') {
              return previewError(
                label,
                `La transferencia está en «${transfer.status}»: solo una en tránsito (in_transit) puede completarse.`,
              );
            }
            const items = Array.isArray(args.items) ? args.items : [];
            if (!items.length) {
              return previewError(
                label,
                'complete exige items con id de línea + quantity_received.',
              );
            }
            const over = items.find((raw: any) => {
              const line = lines.find(
                (l: any) => l.line_id === Number(raw.id),
              );
              return (
                line && Number(raw.quantity_received) > Number(line.quantity)
              );
            });
            if (over) {
              return previewError(
                label,
                `La línea #${over.id} recibe ${over.quantity_received}u pero solo se despacharon ${lines.find((l: any) => l.line_id === Number(over.id))?.quantity}u: no se puede recibir más de lo enviado.`,
              );
            }
            const received = items
              .map((raw: any) => {
                const line = lines.find(
                  (l: any) => l.line_id === Number(raw.id),
                );
                return `${line?.product ?? `línea #${raw.id}`}: ${raw.quantity_received}u`;
              })
              .join('; ');
            // La mercancía ya salió: lo que no maneja inventario no bloquea el
            // cierre, pero se dice que sus existencias no se mueven.
            const control = await planStockControl(
              services.adjustmentsService,
              lines,
            );
            return {
              status: 'warning',
              target: label,
              changes: [
                {
                  field: 'status',
                  label: 'Estado',
                  from: 'in_transit',
                  to: 'received (mueve stock a destino)',
                },
                {
                  field: 'reception',
                  label: 'Recepción',
                  from: null,
                  to: received,
                },
              ],
              message: [
                control.off.length ? describeOff(control.off) : '',
                'Completar descuenta en origen y acredita en destino con costeo: es el movimiento real de stock.',
              ]
                .filter(Boolean)
                .join(' '),
              domain: 'inventory',
            };
          }

          // cancel
          if (['completed', 'received', 'cancelled'].includes(transfer.status)) {
            return previewError(
              label,
              `La transferencia está en «${transfer.status}» y ya no puede cancelarse.`,
            );
          }
          return {
            status: 'warning',
            target: label,
            changes: [
              {
                field: 'status',
                label: 'Estado',
                from: transfer.status,
                to: 'cancelled (libera reservas en origen)',
              },
            ],
            message:
              'Cancelar libera las reservas en origen. Lo ya recibido no se revierte por esta vía.',
            domain: 'inventory',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Transferencia de stock', info.message);
        }
      },
      handler: async (args, context) => {
        const action = String(args.action ?? '');

        try {
          if (action === 'create') {
            const fromId = toPositiveInt(args.from_location_id);
            const toId = toPositiveInt(args.to_location_id);
            const items = Array.isArray(args.items) ? args.items : [];
            if (!fromId || !toId || !items.length) {
              return toolError(
                'create exige from_location_id, to_location_id y al menos una línea en items.',
              );
            }
            if (fromId === toId) {
              return toolError(
                'Origen y destino no pueden ser la misma bodega.',
              );
            }
            const checked = toValidatedDto(CreateTransferDto, {
              from_location_id: fromId,
              to_location_id: toId,
              items: items.map((line: any) => ({
                product_id: Number(line.product_id),
                ...(line.product_variant_id !== undefined
                  ? {
                      product_variant_id: Number(line.product_variant_id),
                    }
                  : {}),
                quantity: Number(line.quantity),
                ...(line.cost_per_unit !== undefined
                  ? { cost_per_unit: Number(line.cost_per_unit) }
                  : {}),
                ...(line.notes ? { notes: String(line.notes) } : {}),
              })),
              ...(args.notes ? { notes: String(args.notes) } : {}),
              ...(args.expected_date
                ? { expected_date: new Date(String(args.expected_date)) }
                : {}),
            });
            if (!checked.ok) return toolError(checked.message);
            const control = await planStockControl(
              services.adjustmentsService,
              items,
            );
            if (control.off.length) {
              return toolError(
                describeOff(control.off),
                offNextStep(control.off) || undefined,
              );
            }
            const created =
              await services.transfersService.create(checked.dto);
            return JSON.stringify({
              resumen: `Transferencia ${created.transfer_number ?? `#${created.id}`} creada (pendiente de aprobación)`,
              transfer_id: created.id,
              transfer_number: created.transfer_number ?? null,
              status: created.status ?? 'pending',
              ...(await readTransferBack(services, created.id)),
              ...stockControlResult(control),
              siguiente_paso:
                'Apruébala con manage_stock_transfers (approve) para reservar en origen.',
            });
          }

          const transferId = toPositiveInt(args.transfer_id);
          if (!transferId) {
            return toolError(`${action} exige transfer_id.`);
          }

          // Re-verificación común: la transferencia sigue existiendo y se
          // re-lee su estado actual (el preview es proyección, no transacción).
          const fresh = await services.transfersService.findOne(transferId);
          if (!fresh) {
            return toolError(
              `La transferencia ${transferId} ya no existe en esta tienda.`,
            );
          }

          if (action === 'update') {
            if (!['draft', 'pending'].includes(fresh.status)) {
              return toolError(
                `La transferencia ${transferId} pasó a «${fresh.status}»: solo un borrador/pendiente acepta ediciones.`,
              );
            }
            const checked = toValidatedDto(UpdateTransferDto, {
              ...(args.from_location_id
                ? { from_location_id: Number(args.from_location_id) }
                : {}),
              ...(args.to_location_id
                ? { to_location_id: Number(args.to_location_id) }
                : {}),
              ...(args.notes ? { notes: String(args.notes) } : {}),
              ...(args.expected_date
                ? { expected_date: new Date(String(args.expected_date)) }
                : {}),
            });
            if (!checked.ok) return toolError(checked.message);
            const updated = await services.transfersService.update(
              transferId,
              checked.dto,
            );
            return JSON.stringify({
              resumen: `Transferencia ${updated.transfer_number ?? `#${transferId}`} actualizada (sigue en ${updated.status ?? fresh.status})`,
              transfer_id: transferId,
              status: updated.status ?? fresh.status,
              ...(await readTransferBack(services, transferId)),
            });
          }

          if (action === 'approve') {
            if (!['draft', 'pending'].includes(fresh.status)) {
              return toolError(
                `La transferencia ${transferId} ya está en «${fresh.status}»: nada que aprobar.`,
              );
            }
            const approved =
              await services.transfersService.approve(transferId);
            return JSON.stringify({
              resumen: `Transferencia ${approved.transfer_number ?? `#${transferId}`} aprobada: en tránsito con reserva en origen`,
              transfer_id: transferId,
              status: approved.status ?? 'in_transit',
              ...(await readTransferBack(services, transferId)),
              siguiente_paso:
                'Complétala con manage_stock_transfers (complete) cuando la mercancía llegue a destino.',
            });
          }

          if (action === 'complete') {
            if (fresh.status !== 'in_transit') {
              return toolError(
                `La transferencia ${transferId} está en «${fresh.status}»: solo una en tránsito puede completarse.`,
              );
            }
            const items = Array.isArray(args.items) ? args.items : [];
            if (!items.length) {
              return toolError(
                'complete exige items con id de línea + quantity_received.',
                'Lee la transferencia (GET /store/stock-transfers/:id) para ver los IDs de línea y lo despachado.',
              );
            }
            const checked = toValidatedDto(CompleteTransferDto, {
              items: items.map((raw: any) => ({
                id: Number(raw.id),
                quantity_received: Number(raw.quantity_received),
              })),
            });
            if (!checked.ok) return toolError(checked.message);
            const control = await planStockControl(
              services.adjustmentsService,
              fresh.stock_transfer_items ?? [],
            );
            const completed = await services.transfersService.complete(
              transferId,
              checked.dto.items,
            );
            return JSON.stringify({
              resumen: `Transferencia ${(completed as any)?.transfer_number ?? `#${transferId}`} completada: ${control.off.length ? 'solo se movió a destino lo que maneja inventario' : 'stock movido a destino'}`,
              transfer_id: transferId,
              ...stockControlResult(control),
              status: (completed as any)?.status ?? 'received',
              ...(await readTransferBack(services, transferId)),
            });
          }

          if (action === 'cancel') {
            if (
              ['completed', 'received', 'cancelled'].includes(fresh.status)
            ) {
              return toolError(
                `La transferencia ${transferId} ya está en «${fresh.status}»: nada que cancelar.`,
              );
            }
            const cancelled =
              await services.transfersService.cancel(transferId);
            return JSON.stringify({
              resumen: `Transferencia ${(cancelled as any)?.transfer_number ?? `#${transferId}`} cancelada (reservas liberadas)`,
              transfer_id: transferId,
              status: (cancelled as any)?.status ?? 'cancelled',
              ...(await readTransferBack(services, transferId)),
            });
          }

          return toolError(
            `action "${action}" inválida. Usa create, update, approve, complete o cancel.`,
          );
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            info.message,
            'Verifica la transferencia y el stock en origen (get_stock_levels) antes de reintentar.',
            info.code,
          );
        }
      },
    },

    // ─── O-15: approve_stock_adjustment (WRITE) ────────────────────────
    // Aprueba ajustes pendientes (uno o varios). El ajuste YA movió stock al
    // crearse vía `InventoryAdjustmentsService` → `StockLevelManager`; aprobar
    // es el acto de control que lo sella con aprobador y fecha. Cadena:
    // get_stock_adjustments → write.
    {
      name: 'approve_stock_adjustment',
      version: '1',
      domain: 'inventory',
      irreversible: true,
      description:
        'Aprueba uno o varios ajustes de inventario pendientes. Úsala para «aprueba los ajustes». No la uses para corregir cantidades (adjust_stock): la existencia ya cambió al crear el ajuste, y aprobar solo deja quién lo revisó y cuándo. Requiere los ids de ajustes pendientes, que da get_stock_adjustments. Devuelve cuáles quedaron aprobados.',
      parameters: {
        type: 'object',
        properties: {
          adjustment_ids: {
            type: 'array',
            description: 'IDs de los ajustes a aprobar.',
            items: { type: 'number' },
          },
        },
        required: ['adjustment_ids'],
      },
      requiredPermissions: ['store:inventory:adjustments:approve'],
      requiresConfirmation: true,
      preview: async (args) => {
        const ids = Array.isArray(args.adjustment_ids)
          ? args.adjustment_ids.map(Number).filter((n) => Number.isInteger(n))
          : [];
        if (!ids.length) {
          return previewError(
            'Aprobación de ajustes',
            'adjustment_ids vacío: indica al menos un ID de ajuste.',
          );
        }

        try {
          const adjustments = await Promise.all(
            ids.map((id) =>
              services.adjustmentsService.getAdjustmentById(id).catch(() => null),
            ),
          );
          const missing = ids.filter((_, index) => !adjustments[index]);
          if (missing.length) {
            return previewError(
              'Aprobación de ajustes',
              `Los ajustes ${missing.join(', ')} no existen en esta tienda.`,
            );
          }
          const already = adjustments.filter(
            (a: any) => a.approved_by_user_id || a.approved_at,
          );
          if (already.length) {
            return previewError(
              'Aprobación de ajustes',
              `Los ajustes ${already.map((a: any) => a.id).join(', ')} ya están aprobados: nada que aprobar.`,
            );
          }
          const detail = adjustments
            .map((a: any) => {
              const product =
                a.products?.name ??
                a.product?.name ??
                `producto #${a.product_id}`;
              const before = Number(a.quantity_before ?? 0);
              const after = Number(a.quantity_after ?? 0);
              return `${product}: ${before} → ${after} (${a.adjustment_type ?? a.type ?? 'ajuste'})`;
            })
            .join('; ');
          return {
            status: 'ok',
            target:
              adjustments.length === 1
                ? `Aprobar ajuste #${(adjustments[0] as any).id} — ${detail}`
                : `Aprobar ${adjustments.length} ajustes`,
            changes: [
              {
                field: 'approval',
                label: 'Ajustes',
                from: 'pendientes',
                to: detail,
              },
            ],
            domain: 'inventory',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Aprobación de ajustes', info.message);
        }
      },
      handler: async (args, context) => {
        const ids = Array.isArray(args.adjustment_ids)
          ? args.adjustment_ids.map(Number).filter((n) => Number.isInteger(n))
          : [];
        if (!ids.length) {
          return toolError('adjustment_ids vacío: nada que aprobar.');
        }

        const approved: number[] = [];
        /**
         * Un fallo después de aprobar algunos es un cambio aplicado a medias, no
         * un error: con un error la persona leería «no se aplicó» o «no pude
         * confirmar» sin saber cuáles sí quedaron.
         */
        const stop = async (
          id: number,
          reason: string,
          answer: string,
          uncertain = false,
        ) => {
          if (!approved.length) return answer;
          const pending = ids.slice(approved.length + 1);
          const numbers = (list: number[]) => list.map((n) => `#${n}`).join(', ');
          return JSON.stringify({
            summary: writeSummary([
              {
                head:
                  approved.length === 1
                    ? 'Quedó aprobado 1 ajuste'
                    : `Quedaron aprobados ${approved.length} ajustes`,
                labels: approved.map((n) => `#${n}`),
              },
              {
                head: uncertain ? '1 sin confirmar' : '1 no se aprobó',
                labels: [`#${id}`],
                detail: `#${id}, ${reason.replace(/\.$/, '')}`,
              },
              ...(pending.length
                ? [{ head: 'Sin intentar', labels: pending.map((n) => `#${n}`) }]
                : []),
            ]),
            adjustment_ids: approved,
            [uncertain ? 'sin_confirmar' : 'no_aprobado']: id,
            sin_intentar: pending,
            motivo: `Ajuste #${id}: ${reason}`,
            siguiente_paso: `Di cuáles quedaron aprobados (${numbers(approved)}). Antes de proponer ${numbers([id, ...pending])}, lee su estado con get_stock_adjustments.`,
            ...(await readApprovalsBack(services, approved)),
          });
        };

        try {
          for (const id of ids) {
            // Re-verificación por ajuste: sigue existiendo y sigue pendiente.
            const fresh =
              await services.adjustmentsService.getAdjustmentById(id);
            if (!fresh) {
              return stop(
                id,
                'ya no existe en esta tienda',
                toolError(`El ajuste ${id} ya no existe en esta tienda.`),
              );
            }
            if ((fresh as any).approved_by_user_id || (fresh as any).approved_at) {
              return stop(
                id,
                'ya fue aprobado por otra persona',
                toolError(`El ajuste ${id} ya fue aprobado por otra persona.`),
              );
            }
            await services.adjustmentsService.approveAdjustment(
              id,
              context.user_id,
            );
            approved.push(id);
          }
          return JSON.stringify({
            resumen:
              approved.length === 1
                ? `Ajuste #${approved[0]} aprobado`
                : `${approved.length} ajustes aprobados: ${approved.join(', ')}`,
            adjustment_ids: approved,
            ...(await readApprovalsBack(services, approved)),
          });
        } catch (error) {
          const info = describeToolError(error);
          return stop(
            ids[approved.length],
            info.message,
            toolError(
              info.message,
              'Lee los pendientes con get_stock_adjustments para ver su estado actual.',
              info.code,
            ),
            !isRefusal(error),
          );
        }
      },
    },

    // ─── O-16: manage_locations (WRITE) ────────────────────────────────
    // Configuración de bodegas: crear, editar, desactivar y marcar la
    // bodega por defecto de la tienda. Eliminar es un soft-delete
    // (`is_active=false`): el stock queda intacto. Cadena:
    // get_inventory_locations → write.
    {
      name: 'manage_locations',
      version: '1',
      domain: 'inventory',
      description:
        'Crea, edita, desactiva o marca como principal UNA bodega. Úsala para «crea la bodega norte» o «que la principal sea X». No la uses para mover mercancía (create_stock_transfer) ni para consultar bodegas (get_inventory_locations). Requiere name y code para crear, y location_id para lo demás; la principal debe estar activa. delete solo la desactiva: no borra existencias. Devuelve la bodega como quedó.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'update', 'delete', 'set_default'],
            description: 'Acción sobre la ubicación.',
          },
          location_id: {
            type: 'number',
            description:
              'ID de la ubicación (requerido para update, delete y set_default).',
          },
          name: {
            type: 'string',
            description: 'Nombre (requerido para create).',
          },
          code: {
            type: 'string',
            description: 'Código único (requerido para create).',
          },
          type: {
            type: 'string',
            enum: LOCATION_TYPES,
            description: 'Tipo de ubicación (create/update).',
          },
          is_active: {
            type: 'boolean',
            description: 'Activa/inactiva (update).',
          },
        },
        required: ['action'],
      },
      requiredPermissions: [
        'store:inventory:locations:create',
        'store:inventory:locations:update',
        'store:inventory:locations:delete',
        'store:inventory:set-default-location',
      ],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const action = String(args.action ?? '');
        if (!['create', 'update', 'delete', 'set_default'].includes(action)) {
          return previewError(
            'Ubicación de inventario',
            `action "${action}" inválida. Usa create, update, delete o set_default.`,
          );
        }

        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Ubicación de inventario',
            'Sin tienda ni organización en contexto.',
          );
        }

        try {
          if (action === 'create') {
            const checked = toValidatedDto(CreateLocationDto, {
              ...(args.name ? { name: String(args.name) } : {}),
              ...(args.code ? { code: String(args.code) } : {}),
              ...(args.type ? { type: String(args.type) } : {}),
              ...(args.is_active !== undefined
                ? { is_active: Boolean(args.is_active) }
                : {}),
            });
            if (!checked.ok) {
              return previewError('Nueva ubicación', checked.message);
            }
            return {
              status: 'ok',
              target: `Nueva ubicación — ${checked.dto.name} (${checked.dto.code})`,
              changes: [
                {
                  field: 'name',
                  label: 'Nombre',
                  from: null,
                  to: checked.dto.name,
                },
                {
                  field: 'code',
                  label: 'Código',
                  from: null,
                  to: checked.dto.code,
                },
                {
                  field: 'type',
                  label: 'Tipo',
                  from: null,
                  to: (checked.dto as any).type ?? 'store',
                },
              ],
              domain: 'inventory',
            };
          }

          const locationId = toPositiveInt(args.location_id);
          if (!locationId) {
            return previewError(
              'Ubicación de inventario',
              `${action} exige location_id.`,
            );
          }
          const location =
            await services.locationsService.findOne(locationId);
          if (!location) {
            return previewError(
              `Ubicación #${locationId}`,
              `La ubicación ${locationId} no existe en esta tienda.`,
            );
          }
          const label = `${location.name} (${location.code})`;

          if (action === 'update') {
            const changes = [
              ...(args.name && args.name !== location.name
                ? [
                    {
                      field: 'name',
                      label: 'Nombre',
                      from: location.name,
                      to: String(args.name),
                    },
                  ]
                : []),
              ...(args.code && args.code !== location.code
                ? [
                    {
                      field: 'code',
                      label: 'Código',
                      from: location.code,
                      to: String(args.code),
                    },
                  ]
                : []),
              ...(args.type && args.type !== location.type
                ? [
                    {
                      field: 'type',
                      label: 'Tipo',
                      from: location.type,
                      to: String(args.type),
                    },
                  ]
                : []),
              ...(args.is_active !== undefined &&
              Boolean(args.is_active) !== Boolean(location.is_active)
                ? [
                    {
                      field: 'is_active',
                      label: 'Estado',
                      from: location.is_active ? 'activa' : 'inactiva',
                      to: args.is_active ? 'activa' : 'inactiva',
                    },
                  ]
                : []),
            ];
            if (!changes.length) {
              return previewError(
                label,
                'No hay cambios: manda al menos name, code, type o is_active distinto al actual.',
              );
            }
            return {
              status: 'ok',
              target: label,
              changes,
              domain: 'inventory',
            };
          }

          if (action === 'delete') {
            if (!location.is_active) {
              return previewError(
                label,
                'La ubicación ya está inactiva: nada que desactivar.',
              );
            }
            return {
              status: 'warning',
              target: label,
              changes: [
                {
                  field: 'is_active',
                  label: 'Estado',
                  from: 'activa',
                  to: 'inactiva (soft-delete)',
                },
              ],
              message:
                'Desactivar NO borra el stock que queda en la bodega: solo la saca de selectores y flujos. Mueve o ajusta ese stock después si la bodega se vacía.',
              domain: 'inventory',
            };
          }

          // set_default
          if ((location as any).is_default) {
            return previewError(
              label,
              'La ubicación ya es la bodega por defecto de la tienda.',
            );
          }
          if (!location.is_active) {
            return previewError(
              label,
              'La ubicación está inactiva: solo una bodega activa puede ser la por defecto.',
            );
          }
          return {
            status: 'warning',
            target: label,
            changes: [
              {
                field: 'is_default',
                label: 'Bodega por defecto',
                from: 'otra bodega',
                to: label,
              },
            ],
            message:
              'La bodega por defecto recibe el stock de recepciones y ventas que no indican bodega explícita.',
            domain: 'inventory',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Ubicación de inventario', info.message);
        }
      },
      handler: async (args) => {
        const action = String(args.action ?? '');

        try {
          if (action === 'create') {
            const checked = toValidatedDto(CreateLocationDto, {
              ...(args.name ? { name: String(args.name) } : {}),
              ...(args.code ? { code: String(args.code) } : {}),
              ...(args.type ? { type: String(args.type) } : {}),
              ...(args.is_active !== undefined
                ? { is_active: Boolean(args.is_active) }
                : {}),
            });
            if (!checked.ok) return toolError(checked.message);
            const created =
              await services.locationsService.create(checked.dto);
            return JSON.stringify({
              resumen: `Ubicación ${created.name} (${created.code}) creada`,
              location_id: created.id,
              ...(await readLocationBack(services, created.id)),
              siguiente_paso:
                'Úsala como origen/destino en manage_stock_transfers.',
            });
          }

          const locationId = toPositiveInt(args.location_id);
          if (!locationId) {
            return toolError(`${action} exige location_id.`);
          }
          // Re-verificación: la ubicación sigue existiendo.
          const fresh =
            await services.locationsService.findOne(locationId);
          if (!fresh) {
            return toolError(
              `La ubicación ${locationId} ya no existe en esta tienda.`,
            );
          }

          if (action === 'update') {
            const checked = toValidatedDto(UpdateLocationDto, {
              ...(args.name ? { name: String(args.name) } : {}),
              ...(args.code ? { code: String(args.code) } : {}),
              ...(args.type ? { type: String(args.type) } : {}),
              ...(args.is_active !== undefined
                ? { is_active: Boolean(args.is_active) }
                : {}),
            });
            if (!checked.ok) return toolError(checked.message);
            const updated = await services.locationsService.update(
              locationId,
              checked.dto,
            );
            return JSON.stringify({
              resumen: `Ubicación ${updated.name} (${updated.code}) actualizada`,
              location_id: locationId,
              ...(await readLocationBack(services, locationId)),
            });
          }

          if (action === 'delete') {
            if (!fresh.is_active) {
              return toolError(
                `La ubicación ${fresh.name} ya está inactiva: nada que desactivar.`,
              );
            }
            await services.locationsService.remove(locationId);
            return JSON.stringify({
              resumen: `Ubicación ${fresh.name} desactivada (soft-delete, el stock queda intacto)`,
              location_id: locationId,
              ...(await readLocationBack(services, locationId)),
            });
          }

          if (action === 'set_default') {
            if ((fresh as any).is_default) {
              return toolError(
                `La ubicación ${fresh.name} ya es la bodega por defecto.`,
              );
            }
            if (!fresh.is_active) {
              return toolError(
                `La ubicación ${fresh.name} está inactiva: reactívala antes de marcarla por defecto.`,
              );
            }
            const updated =
              await services.locationsService.setAsDefault(locationId);
            return JSON.stringify({
              resumen: `Ubicación ${(updated as any)?.name ?? fresh.name} marcada como bodega por defecto de la tienda`,
              location_id: locationId,
              ...(await readLocationBack(services, locationId)),
            });
          }

          return toolError(
            `action "${action}" inválida. Usa create, update, delete o set_default.`,
          );
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            info.message,
            'Lee las ubicaciones con get_inventory_locations para ver el estado actual.',
            info.code,
          );
        }
      },
    },

    // ─── O-17: release_stock_reservations (WRITE, cuarentena) ──────────
    // Libera reservas activas de stock: por producto o TODAS (emergencia
    // administrativa). Es la herramienta más peligrosa del lote: las órdenes
    // afectadas pierden su stock apartado. Por eso exige confirmación FUERTE
    // con frase de consecuencia: el primer llamado devuelve la frase exacta
    // que hay que repetir en `consequence_ack` para acuñar el token.
    // Delega en `InventoryAdjustmentsService` → `StockLevelManager`; las
    // reservas se marcan `cancelled` (restauran disponible, no tocan on-hand).
    // Cadena: get_stock_levels / check_stock_availability → write.
    {
      name: 'release_stock_reservations',
      version: '1',
      domain: 'inventory',
      description:
        'Libera unidades apartadas para que vuelvan a estar disponibles. Úsala solo cuando la persona pida soltar apartados que quedaron pegados. No la uses para corregir cantidades (adjust_stock) ni para cancelar un traslado (manage_stock_transfers). Requiere una frase de confirmación: llama primero sin consequence_ack para recibirla, pide a la persona que la confirme y repite incluyéndola. by_product exige product_id y suelta solo lo apartado por ventas; separados, traslados y remisiones lo conservan. all suelta TODO y es solo para emergencias. Devuelve cuántos apartados se liberaron.',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['by_product', 'all'],
            description:
              'by_product: solo las reservas de ventas de un producto (variante opcional). all: TODAS las reservas activas.',
          },
          product_id: {
            type: 'number',
            description: 'Producto (requerido con scope by_product).',
          },
          product_variant_id: {
            type: 'number',
            description: 'Variante (opcional, afina by_product).',
          },
          consequence_ack: {
            type: 'string',
            description:
              'Frase de consecuencia exacta que devuelve el primer llamado. Sin ella no hay token.',
          },
        },
        required: ['scope'],
      },
      requiredPermissions: ['store:inventory:adjustments:create'],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const scope = String(args.scope ?? '');
        if (!['by_product', 'all'].includes(scope)) {
          return previewError(
            'Liberación de reservas',
            `scope "${scope}" inválido. Usa by_product o all.`,
          );
        }

        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Liberación de reservas',
            'Sin tienda ni organización en contexto.',
          );
        }

        const requiredPhrase =
          scope === 'all'
            ? 'LIBERAR TODAS LAS RESERVAS'
            : 'LIBERAR RESERVAS DEL PRODUCTO';

        try {
          const productId =
            scope === 'by_product'
              ? toPositiveInt(args.product_id)
              : null;
          if (scope === 'by_product' && !productId) {
            return previewError(
              'Liberación de reservas',
              'scope by_product exige product_id.',
            );
          }
          const variantId = toPositiveInt(args.product_variant_id);

          // by_product libera solo ventas (QUI-575, decisión 12C): el
          // conteo usa el mismo alcance para no prometer separados.
          const summary =
            await services.adjustmentsService.getActiveReservationsSummary(
              productId ?? undefined,
              variantId ?? undefined,
              scope === 'by_product'
                ? PRODUCT_RELEASABLE_RESERVATION_TYPE
                : undefined,
            );
          if (!summary.active_count) {
            return previewError(
              'Liberación de reservas',
              scope === 'all'
                ? 'No hay reservas activas en la tienda: nada que liberar.'
                : `El producto ${productId} no tiene reservas activas de ventas: nada que liberar. Separados, traslados y remisiones no se liberan desde el producto.`,
            );
          }

          let subject = 'toda la tienda';
          if (productId) {
            const rows = await services.stockLevelsService
              .findAll({ product_id: productId })
              .catch(() => []);
            const first = Array.isArray(rows) ? rows[0] : null;
            subject =
              first?.products?.name ??
              first?.product?.name ??
              `producto #${productId}`;
            if (variantId) subject += ` (variante #${variantId})`;
          }

          const refs = summary.references
            .map((r: any) => `${r.type} #${r.id} (${r.quantity}u)`)
            .join('; ');
          const consequence =
            scope === 'all'
              ? `Se liberan las ${summary.active_count} reservas activas de TODA la tienda (${summary.total_quantity} unidades apartadas vuelven a disponible). Las órdenes, transferencias y layaways afectados pierden su stock apartado y pueden quedar sin existencias al cobrar o despachar.`
              : `Se liberan las ${summary.active_count} reservas activas de ${subject} hechas por ventas (${summary.total_quantity} unidades apartadas vuelven a disponible). Las órdenes afectadas pierden su apartado sobre este producto; separados, traslados y remisiones conservan su reserva.`;

          if (args.consequence_ack !== requiredPhrase) {
            return previewError(
              scope === 'all'
                ? `Liberar TODAS las reservas (${summary.active_count})`
                : `Liberar reservas — ${subject}`,
              `${consequence} Para continuar, repite el llamado con consequence_ack exactamente igual a: "${requiredPhrase}".`,
            );
          }

          return {
            status: 'warning',
            target:
              scope === 'all'
                ? `Liberar TODAS las reservas (${summary.active_count} reservas, ${summary.total_quantity}u)`
                : `Liberar reservas — ${subject} (${summary.active_count} reservas, ${summary.total_quantity}u)`,
            changes: [
              {
                field: 'reservations',
                label: 'Reservas',
                from: `${summary.active_count} activas`,
                to: 'cancelled (disponible restaurado)',
              },
              {
                field: 'references',
                label: 'Referencias afectadas',
                from: null,
                to: refs || 'sin detalle',
              },
            ],
            message: `${consequence} Frase de consecuencia declarada por el modelo.`,
            domain: 'inventory',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Liberación de reservas', info.message);
        }
      },
      handler: async (args) => {
        const scope = String(args.scope ?? '');
        const requiredPhrase =
          scope === 'all'
            ? 'LIBERAR TODAS LAS RESERVAS'
            : 'LIBERAR RESERVAS DEL PRODUCTO';
        if (args.consequence_ack !== requiredPhrase) {
          return toolError(
            'Falta la frase de consecuencia: repite el llamado con consequence_ack exacto.',
            `Llama primero sin consequence_ack para recibir la frase ("${requiredPhrase}").`,
          );
        }

        try {
          const productId =
            scope === 'by_product'
              ? toPositiveInt(args.product_id)
              : null;
          if (scope === 'by_product' && !productId) {
            return toolError('scope by_product exige product_id.');
          }
          const variantId = toPositiveInt(args.product_variant_id);

          // Re-verificación: las reservas siguen ahí (el preview es
          // proyección, otro proceso pudo liberarlas en el medio).
          const fresh =
            await services.adjustmentsService.getActiveReservationsSummary(
              productId ?? undefined,
              variantId ?? undefined,
              scope === 'by_product'
                ? PRODUCT_RELEASABLE_RESERVATION_TYPE
                : undefined,
            );
          if (!fresh.active_count) {
            return toolError(
              scope === 'by_product'
                ? 'Ya no hay reservas activas de ventas en este producto: otro proceso las liberó después del preview.'
                : 'Ya no hay reservas activas en este alcance: otro proceso las liberó después del preview.',
              'Verifica el disponible con get_stock_levels.',
            );
          }

          const result =
            scope === 'all'
              ? await services.adjustmentsService.releaseAllReservations()
              : await services.adjustmentsService.releaseReservationsByProduct(
                  productId as number,
                  variantId ?? undefined,
                );
          return JSON.stringify({
            resumen:
              scope === 'all'
                ? `Liberadas ${result.released_count} reservas de toda la tienda (${result.total_quantity}u devueltas a disponible)`
                : `Liberadas ${result.released_count} reservas de ventas del producto ${productId} (${result.total_quantity}u devueltas a disponible)`,
            released_count: result.released_count,
            total_quantity: result.total_quantity,
            ...(await readBack(
              () =>
                services.adjustmentsService.getActiveReservationsSummary(
                  productId ?? undefined,
                  variantId ?? undefined,
                  scope === 'by_product'
                    ? PRODUCT_RELEASABLE_RESERVATION_TYPE
                    : undefined,
                ),
              (left) => ({
                reservas_activas: Number(left.active_count),
                cantidad_apartada: Number(left.total_quantity),
              }),
              'get_stock_levels',
            )),
            siguiente_paso:
              'Verifica el disponible resultante con get_stock_levels.',
          });
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            info.message,
            'Verifica las reservas y el stock con get_stock_levels antes de reintentar.',
            info.code,
          );
        }
      },
    },

    // ─── O-18: get_sourcing_suggestion (READ) ──────────────────────────
    // "¿De dónde saco este stock?": vende desde la bodega principal, transfiere
    // desde otra, o compra más. Opcionalmente incluye la deriva del espejo
    // denormalizado (mirror-drift). La reconciliación NO es tool: va por el
    // flujo de ajustes con aprobación.
    {
      name: 'get_sourcing_suggestion',
      version: '1',
      domain: 'inventory',
      readOnly: true,
      description:
        'Sugiere de dónde surtir UN producto: ya alcanza en la bodega principal, trasladar desde otra o comprar. Úsala para «¿lo traslado o lo compro?». No la uses para la lista de lo que se está acabando (get_stock_levels). Requiere product_id. Devuelve la sugerencia, las bodegas que cubren y el paso siguiente; include_mirror_drift agrega los descuadres entre lo que muestra el catálogo y lo que hay.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'Producto a surtir.',
          },
          product_variant_id: {
            type: 'number',
            description: 'Variante específica (opcional).',
          },
          quantity: {
            type: 'number',
            description: 'Cantidad solicitada (por defecto 1).',
          },
          include_mirror_drift: {
            type: 'boolean',
            description:
              'Agrega los descuadres entre catálogo y existencias (por defecto false).',
          },
        },
        required: ['product_id'],
      },
      requiredPermissions: ['store:inventory:stock_levels:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'Sin tienda ni organización en contexto: el sourcing está acotado por tenant.',
          });
        }

        const checked = toValidatedDto(SourcingSuggestionQueryDto, {
          ...(args.product_id !== undefined
            ? { product_id: Number(args.product_id) }
            : {}),
          ...(args.product_variant_id !== undefined &&
          args.product_variant_id !== null
            ? { product_variant_id: Number(args.product_variant_id) }
            : {}),
          ...(args.quantity !== undefined
            ? { quantity: Number(args.quantity) }
            : {}),
        });
        if (!checked.ok) {
          return JSON.stringify({
            error: checked.message,
            next_step:
              'Pasa product_id (entero ≥1) y quantity (entero ≥1).',
          });
        }

        try {
          const [sourcing, drift] = await Promise.all([
            services.stockLevelsService.getSourcingSuggestion(checked.dto),
            args.include_mirror_drift
              ? services.stockLevelsService.getMirrorDrift()
              : Promise.resolve(null),
          ]);

          const nextStep =
            sourcing.suggestion === 'available'
              ? 'Vende desde la bodega principal: tiene suficiente.'
              : sourcing.suggestion === 'transfer'
                ? 'Mueve el faltante con create_stock_transfer (mode=quick) desde una bodega con existencias.'
                : 'Ninguna bodega cubre: crea una orden de compra (manage_purchase_orders).';

          return JSON.stringify({
            sugerencia: sourcing.suggestion,
            cantidad_solicitada: sourcing.requested_quantity,
            bodega_principal: sourcing.main_location,
            otras_bodegas: sourcing.other_locations,
            siguiente_paso: nextStep,
            ...(drift
              ? {
                  espejo: {
                    coincide: (drift as any).is_consistent ?? null,
                    descuadres:
                      (drift as any).drifted_total ??
                      (drift as any).drifted?.length ??
                      0,
                    detalle: ((drift as any).drifted ?? []).slice(0, 10),
                    nota: 'La reconciliación va por el flujo de ajustes con aprobación, no por tool.',
                  },
                }
              : {}),
          });
        } catch (error) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo calcular el sourcing: ${info.message}`,
            next_step:
              'Verifica el producto y el stock con get_stock_levels.',
          });
        }
      },
    },

    // ─── P4: transferencias multi-producto (find + create) ─────────────
    ...createInventoryTransferTools(services),
  ];
}
