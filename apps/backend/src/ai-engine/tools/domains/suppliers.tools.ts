import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { supplier_category_enum, supplier_state_enum } from '@prisma/client';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { SuppliersService } from '../../../domains/store/inventory/suppliers/suppliers.service';
import { SupplierQueryDto } from '../../../domains/store/inventory/suppliers/dto/supplier-query.dto';
import { CreateInventorySupplierDto } from '../../../domains/store/inventory/suppliers/dto/create-supplier.dto';
import { UpdateSupplierDto } from '../../../domains/store/inventory/suppliers/dto/update-supplier.dto';
import { describeToolError } from '../tool-error-guide';
import { pageParameters, pageRows } from '../tool-page';
import { withReadMany } from '../read-many';
import { readBack } from './read-back';

export interface SupplierToolDeps {
  suppliersService: SuppliersService;
}

const SUPPLIER_STATES = Object.values(supplier_state_enum);

// `archived` no viaja en create/update/set_state: archivar va por DELETE
// (`remove`), que bloquea con documentos abiertos.
const MUTABLE_SUPPLIER_STATES: supplier_state_enum[] = SUPPLIER_STATES.filter(
  (state) => state !== supplier_state_enum.archived,
);
const SUPPLIER_CATEGORIES = Object.values(supplier_category_enum);

function toolError(message: string, nextStep?: string, code?: string): string {
  return JSON.stringify({
    error: message,
    ...(nextStep ? { next_step: nextStep } : {}),
    ...(code ? { code } : {}),
  });
}

function previewError(
  target: string,
  message: string,
  domain = 'suppliers',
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

/** Campos comerciales que `manage_suppliers` acepta en create/update. */
const SUPPLIER_SCALAR_FIELDS = [
  'name',
  'code',
  'contact_person',
  'email',
  'phone',
  'mobile',
  'website',
  'tax_id',
  'tax_regime',
  'person_type',
  'payment_terms',
  'currency',
  'lead_time_days',
  'notes',
  'state',
  'supplier_category',
] as const;

function pickSupplierScalars(
  args: Record<string, any>,
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of SUPPLIER_SCALAR_FIELDS) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    picked[field] = field === 'lead_time_days' ? Number(value) : String(value);
  }
  return picked;
}

const PRODUCTS_CAP = 50;

function compactSupplier(s: any) {
  return {
    supplier_id: s.id,
    name: s.name,
    code: s.code,
    state: s.state,
    contact_person: s.contact_person ?? null,
    phone: s.phone ?? null,
    tax_id: s.tax_id ?? null,
    products_count: Array.isArray(s.supplier_products)
      ? s.supplier_products.length
      : undefined,
  };
}

function readSupplierBack(suppliersService: SuppliersService, id: number) {
  return readBack(
    () => suppliersService.findOne(id),
    (s: any) => ({
      nombre: s.name,
      codigo: s.code,
      estado: s.state,
      contacto: s.contact_person ?? null,
      correo: s.email ?? null,
      telefono: s.phone ?? null,
      celular: s.mobile ?? null,
      nit: s.tax_id ?? null,
      condiciones_pago: s.payment_terms ?? null,
      moneda: s.currency ?? null,
      dias_entrega: s.lead_time_days ?? null,
      categoria: s.supplier_category ?? null,
      sitio_web: s.website ?? null,
      regimen: s.tax_regime ?? null,
      tipo_persona: s.person_type ?? null,
      notas: s.notes?.slice(0, 200) ?? null,
    }),
    'get_supplier',
  );
}

/**
 * O-38 / O-41 — Proveedores read-first (P0 operativo, paso 8 del lote O).
 *
 * Subdominio con 0 cobertura: se expone búsqueda, resumen y cartera ANTES de
 * cualquier mutación P1 (`manage_suppliers` O-40). Los dos reads son la cadena
 * de validación obligatoria de esas mutaciones: el agente resuelve el
 * `supplier_id` con `find_supplier` y audita OCs + cartera con
 * `get_supplier_summary` antes de proponer cambios.
 */
export function createSupplierTools(deps: SupplierToolDeps): RegisteredTool[] {
  const { suppliersService } = deps;

  return withReadMany([
    // ─── O-38: find_supplier (READ) ────────────────────────────────────
    {
      name: 'find_supplier',
      version: '1',
      domain: 'suppliers',
      readOnly: true,
      description:
        'Busca proveedores o lista los de la tienda. Úsala para «¿cómo se llama el proveedor del café?» o «muéstrame mis proveedores»; es el primer paso antes de trabajar con uno concreto. No la uses para la deuda y las compras (get_supplier_summary) ni para la ficha completa (get_supplier). No tiene requisitos. Con query busca por nombre, código, contacto, correo, teléfono o NIT; si salen varios, muéstrale las opciones a la persona en vez de adivinar. Sin query lista por páginas. No muestra archivados salvo que pidas state archived. Devuelve el número del proveedor, nombre, código, estado, contacto, teléfono y NIT.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Nombre, fragmento del nombre, código, contacto, correo, teléfono o NIT del proveedor. Omítelo para listar todos.',
          },
          page: {
            type: 'number',
            description: 'Página del listado, desde 1. Por defecto 1.',
          },
          state: {
            type: 'string',
            enum: SUPPLIER_STATES,
            description:
              'Restringe por estado. Omitirlo excluye los archivados; pasa "archived" para consultarlos explícitamente.',
          },
          limit: {
            type: 'number',
            description:
              'Máximo de resultados. Por defecto 5 al buscar y 20 al listar; máximo 20.',
          },
        },
        required: [],
      },
      requiredPermissions: ['store:inventory:suppliers:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'Sin tienda ni organización en contexto: la búsqueda de proveedores es de una tienda u organización.',
            next_step: 'Entra a tu tienda u organización y pídelo desde ahí.',
          });
        }

        const search = String(args.query ?? '').trim();

        if (args.state !== undefined && !SUPPLIER_STATES.includes(args.state)) {
          return JSON.stringify({
            error: `state "${args.state}" inválido. Valores válidos: ${SUPPLIER_STATES.join(', ')}.`,
            next_step: 'Usa uno de esos estados u omite el filtro.',
          });
        }

        const limit = Math.min(
          Math.max(Number(args.limit) || (search ? 5 : 20), 1),
          20,
        );
        const page = toPositiveInt(args.page) ?? 1;

        try {
          const query: SupplierQueryDto = {
            page: search ? 1 : page,
            limit,
            ...(search ? { search } : {}),
            ...(args.state ? { state: args.state } : {}),
          };
          const result = await suppliersService.findAll(query);
          const candidatos = (result.data ?? []).map(compactSupplier);

          if (!search) {
            const total = result.meta?.total ?? candidatos.length;
            return JSON.stringify({
              listado: true,
              pagina: page,
              total,
              hay_mas: page * limit < total,
              proveedores: candidatos,
              ...(total === 0 && {
                nota: 'La tienda no tiene proveedores (fuera de los archivados). Para ver archivados repite con state "archived".',
              }),
            });
          }

          if (!candidatos.length) {
            return JSON.stringify({
              busqueda: search,
              encontrados: 0,
              candidatos: [],
              nota: 'Ningún proveedor coincide. La búsqueda cubre nombre, código, contacto, correo, teléfono y NIT. Si el proveedor está archivado, repite con state "archived".',
            });
          }

          return JSON.stringify({
            busqueda: search,
            encontrados: candidatos.length,
            total_coincidencias: result.meta?.total ?? candidatos.length,
            hay_mas:
              (result.meta?.total ?? candidatos.length) > candidatos.length,
            resolucion:
              candidatos.length === 1
                ? 'Coincidencia única: puedes usar su supplier_id directamente.'
                : 'Varias coincidencias: confirma con el usuario cuál antes de actuar.',
            candidatos,
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo buscar el proveedor: ${error?.message ?? 'error desconocido'}`,
            next_step: 'Revisa los filtros o mira la lista en Proveedores.',
          });
        }
      },
    },

    // ─── O-41: get_supplier_summary (READ) ───────────────────────────────
    {
      name: 'get_supplier_summary',
      version: '1',
      domain: 'suppliers',
      readOnly: true,
      description:
        'Cuánto le has comprado y cuánto le debes a un proveedor. Úsala para «¿cuánto le debo a Andina?» o antes de pedirle o negociar. No la uses para sus datos y productos (get_supplier) ni para pagarle una compra (record_po_payment). Requiere el número del proveedor, que sale de find_supplier. Devuelve compras sin IVA, deuda formalizada y vencida, lo comprometido sin cuenta por pagar, lo comprado en el año, la última orden, hasta 10 órdenes de compra y hasta 20 cuentas por pagar abiertas.',
      parameters: {
        type: 'object',
        properties: {
          supplier_id: {
            type: 'number',
            description:
              'Número del proveedor. Sale de find_supplier.',
          },
          include_orders: {
            type: 'boolean',
            description:
              'Incluye hasta 10 órdenes de compra del proveedor (por defecto true).',
          },
          include_payables: {
            type: 'boolean',
            description:
              'Incluye hasta 20 cuentas por pagar abiertas (por defecto true).',
          },
        },
        required: ['supplier_id'],
      },
      requiredPermissions: ['store:inventory:suppliers:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'Sin tienda ni organización en contexto: el resumen de proveedor es de una tienda u organización.',
            next_step: 'Entra a tu tienda u organización y pídelo desde ahí.',
          });
        }

        const supplierId = Number(args.supplier_id);
        if (!Number.isInteger(supplierId) || supplierId <= 0) {
          return JSON.stringify({
            error: 'supplier_id inválido.',
            next_step: 'Búscalo con find_supplier.',
          });
        }

        try {
          const withOrders = args.include_orders !== false;
          const withPayables = args.include_payables !== false;

          const [summary, orders, payables] = await Promise.all([
            suppliersService.getSupplierSummary(supplierId),
            withOrders
              ? suppliersService.getSupplierPurchaseOrders(supplierId, 1, 10)
              : Promise.resolve(null),
            withPayables
              ? suppliersService.getSupplierPayables(supplierId, 1, 20)
              : Promise.resolve(null),
          ]);

          return JSON.stringify({
            resumen: {
              supplier_id: summary.supplier_id,
              proveedor: summary.supplier_name,
              identidad: summary.supplier
                ? compactSupplier(summary.supplier)
                : undefined,
              total_ordenes: summary.total_orders,
              // SUM(subtotal_amount): SIN IVA, igual que el Resumen de Compras.
              total_comprado_sin_iva: summary.total_purchased,
              ticket_promedio: summary.average_order_value,
              deuda_formalizada: summary.outstanding_debt,
              deuda_vencida: summary.overdue_debt,
              max_dias_vencido: summary.max_days_overdue,
              // Aprobadas/parciales sin CxP: compromiso, no deuda.
              compromiso_sin_cxp: summary.committed_amount,
              ordenes_abiertas: summary.open_pos_count,
              comprado_ytd_sin_iva: summary.ytd_purchases,
              ultima_orden: summary.last_order_date,
              alcance: summary.scope,
            },
            ...(orders ? { ordenes_compra: orders } : {}),
            ...(payables ? { cartera_abierta: payables } : {}),
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo obtener el resumen del proveedor ${supplierId}: ${error?.message ?? 'error desconocido'}`,
            next_step:
              'Verifica el supplier_id con find_supplier: el proveedor puede no existir en esta tienda u organización.',
          });
        }
      },
    },

    // ─── O-39: get_supplier (READ) ─────────────────────────────────────
    // Detalle de un proveedor: identidad, contacto, fiscalidad, direcciones y
    // catálogo de productos que surte. Es la cadena obligatoria de
    // `manage_suppliers`: el agente lee el detalle antes de proponer cambios.
    {
      name: 'get_supplier',
      version: '1',
      domain: 'suppliers',
      readOnly: true,
      description:
        'Ficha de un proveedor: contacto, datos fiscales, condiciones de pago, direcciones y productos que surte. Úsala para «¿qué me vende este proveedor?» y siempre antes de cambiarlo con manage_suppliers. No la uses para buscarlo por nombre (find_supplier) ni para saber cuánto le debes (get_supplier_summary). Requiere el número del proveedor, que sale de find_supplier. El correo solo sale con detail true. Devuelve esos datos y 50 productos por página, con el total real.',
      parameters: {
        type: 'object',
        properties: {
          supplier_id: {
            type: 'number',
            description:
              'Número del proveedor. Sale de find_supplier.',
          },
          include_products: {
            type: 'boolean',
            description:
              'Incluye el catálogo de productos que surte (por defecto true).',
          },
          detail: {
            type: 'boolean',
            description: 'Incluye el correo del proveedor (por defecto false).',
          },
          ...pageParameters(PRODUCTS_CAP),
        },
        required: ['supplier_id'],
      },
      requiredPermissions: ['store:inventory:suppliers:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'Sin tienda ni organización en contexto: el detalle de proveedor es de una tienda u organización.',
            next_step: 'Entra a tu tienda u organización y pídelo desde ahí.',
          });
        }

        const supplierId = toPositiveInt(args.supplier_id);
        if (!supplierId) {
          return JSON.stringify({
            error: 'supplier_id inválido.',
            next_step: 'Búscalo con find_supplier.',
          });
        }

        try {
          const supplier = await suppliersService.findOne(supplierId);
          const withProducts = args.include_products !== false;
          const products = withProducts
            ? pageRows<any>(
                (supplier.supplier_products ?? [])
                  .map((sp: any) => ({
                    product_id: sp.product_id,
                    name: sp.products?.name ?? null,
                    sku: sp.products?.sku ?? null,
                  }))
                  .sort((a: any, b: any) => a.product_id - b.product_id),
                args,
                PRODUCTS_CAP,
              )
            : undefined;

          return JSON.stringify({
            proveedor: {
              ...compactSupplier(supplier),
              ...(args.detail === true && {
                email: (supplier as any).email ?? null,
              }),
              mobile: (supplier as any).mobile ?? null,
              website: (supplier as any).website ?? null,
              tax_regime: (supplier as any).tax_regime ?? null,
              person_type: (supplier as any).person_type ?? null,
              payment_terms: (supplier as any).payment_terms ?? null,
              currency: (supplier as any).currency ?? null,
              lead_time_days: (supplier as any).lead_time_days ?? null,
              notes: (supplier as any).notes ?? null,
              supplier_category: (supplier as any).supplier_category ?? null,
              direcciones: (supplier as any).addresses ?? [],
              ...(products
                ? {
                    productos: products.rows,
                    ...(products.page.has_more && {
                      has_more: true,
                      aviso: products.page.aviso,
                    }),
                  }
                : {}),
            },
          });
        } catch (error) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo leer el proveedor ${supplierId}: ${info.message}`,
            next_step:
              'Verifica el supplier_id con find_supplier: el proveedor puede no existir en esta tienda u organización.',
          });
        }
      },
    },

    // ─── O-40: manage_suppliers (WRITE) ────────────────────────────────
    // Crea, edita, cambia de estado o archiva proveedores. Archivar
    // (`delete`) conserva la fila y su historia contable; el servicio lo
    // bloquea si hay OCs abiertas, CxP con saldo o remisiones abiertas.
    // Cadena: find_supplier → get_supplier → write.
    {
      name: 'manage_suppliers',
      version: '1',
      domain: 'suppliers',
      description:
        'Crea, edita, activa, desactiva o archiva proveedores. Úsala para «agrega a Lácteos del Sur como proveedor» o «ya no le compro a este». No la uses para consultar sus datos (get_supplier) ni para hacerle un pedido (manage_purchase_orders). Requiere leer antes con get_supplier; para crear, nombre y código; para archivar, que no tenga órdenes de compra, cuentas por pagar ni remisiones abiertas. Acciones: create, update, set_state (active o inactive) y delete, que archiva y conserva la historia contable. Devuelve un resumen y el número del proveedor.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'update', 'set_state', 'delete'],
            description: 'Acción sobre el proveedor.',
          },
          supplier_id: {
            type: 'number',
            description:
              'Número del proveedor (requerido para update, set_state y delete; sale de find_supplier).',
          },
          state: {
            type: 'string',
            enum: MUTABLE_SUPPLIER_STATES,
            description:
              'Estado destino (requerido para set_state; archived va por delete).',
          },
          name: { type: 'string', description: 'Nombre (create/update).' },
          code: { type: 'string', description: 'Código (create/update).' },
          contact_person: { type: 'string' },
          email: { type: 'string' },
          phone: { type: 'string' },
          mobile: { type: 'string' },
          website: { type: 'string' },
          tax_id: { type: 'string' },
          tax_regime: { type: 'string' },
          person_type: { type: 'string' },
          payment_terms: { type: 'string' },
          currency: { type: 'string' },
          lead_time_days: { type: 'number' },
          notes: { type: 'string' },
          supplier_category: {
            type: 'string',
            enum: SUPPLIER_CATEGORIES,
          },
        },
        required: ['action'],
      },
      requiredPermissions: [
        'store:inventory:suppliers:create',
        'store:inventory:suppliers:update',
        'store:inventory:suppliers:delete',
      ],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const action = String(args.action ?? '');
        if (!['create', 'update', 'set_state', 'delete'].includes(action)) {
          return previewError(
            'Proveedor',
            `action "${action}" inválida. Usa create, update, set_state o delete.`,
          );
        }

        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Proveedor',
            'Sin tienda ni organización en contexto. Entra a tu tienda u organización.',
          );
        }

        try {
          if (action === 'create') {
            const checked = toValidatedDto(
              CreateInventorySupplierDto,
              pickSupplierScalars(args),
            );
            if (!checked.ok) {
              return previewError(
                'Nuevo proveedor',
                `${checked.message} Corrige ese dato antes de proponer el cambio.`,
              );
            }
            return {
              status: 'ok',
              target: `Nuevo proveedor — ${checked.dto.name} (${checked.dto.code})`,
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
                ...(checked.dto.email
                  ? [
                      {
                        field: 'email',
                        label: 'Correo',
                        from: null,
                        to: checked.dto.email,
                      },
                    ]
                  : []),
              ],
              domain: 'suppliers',
            };
          }

          const supplierId = toPositiveInt(args.supplier_id);
          if (!supplierId) {
            return previewError(
              'Proveedor',
              `${action} exige supplier_id (resuélvelo con find_supplier).`,
            );
          }
          let supplier: any;
          try {
            supplier = await suppliersService.findOne(supplierId);
          } catch {
            return previewError(
              `Proveedor #${supplierId}`,
              `El proveedor ${supplierId} no existe en esta tienda u organización. Búscalo con find_supplier.`,
            );
          }
          const label = `${supplier.name} (${supplier.code ?? `#${supplier.id}`})`;

          if (action === 'set_state') {
            const state = String(args.state ?? '');
            if (
              !MUTABLE_SUPPLIER_STATES.includes(state as supplier_state_enum)
            ) {
              return previewError(
                label,
                `state "${state}" inválido. Usa ${MUTABLE_SUPPLIER_STATES.join(' o ')} (archived va por delete).`,
              );
            }
            if (supplier.state === state) {
              return previewError(
                label,
                `El proveedor ya está en estado «${state}»: nada que cambiar.`,
              );
            }
            const unarchiving = supplier.state === supplier_state_enum.archived;
            return {
              status: unarchiving ? 'warning' : 'ok',
              target: label,
              changes: [
                {
                  field: 'state',
                  label: 'Estado',
                  from: supplier.state,
                  to: state,
                },
              ],
              ...(unarchiving
                ? {
                    message:
                      'Esto desarchiva al proveedor: vuelve a aparecer en listados y selectores.',
                  }
                : {}),
              domain: 'suppliers',
            };
          }

          if (action === 'delete') {
            if (supplier.state === supplier_state_enum.archived) {
              return previewError(
                label,
                'El proveedor ya está archivado: nada que archivar.',
              );
            }
            // Documentos abiertos que harían rechazar el archivado: se
            // anticipan aquí para no acuñar un token condenado.
            const summary = await suppliersService
              .getSupplierSummary(supplierId)
              .catch(() => null);
            const openPos = Number(summary?.open_pos_count ?? 0);
            const debt = Number(summary?.outstanding_debt ?? 0);
            if (openPos > 0 || debt > 0) {
              return previewError(
                label,
                `Tiene ${openPos} orden(es) abierta(s) y $${debt} de deuda formalizada: cierra o paga esos documentos antes de archivar (get_supplier_summary).`,
              );
            }
            return {
              status: 'warning',
              target: label,
              changes: [
                {
                  field: 'state',
                  label: 'Estado',
                  from: supplier.state,
                  to: 'archived (conserva historia contable)',
                },
              ],
              message:
                'Archivar saca al proveedor de listados y lo desvincula como carrier por defecto, pero conserva sus órdenes de compra, cuentas por pagar y retenciones. Se bloquea si aparecen documentos abiertos.',
              domain: 'suppliers',
            };
          }

          // update (el servicio no distingue archivados: la edición escalar
          // es inocua y desarchivar pasa por set_state).
          const scalars = pickSupplierScalars(args);
          const changedEntries = Object.entries(scalars).filter(
            ([field, value]) =>
              value !== undefined &&
              String(supplier[field] ?? '') !== String(value),
          );
          if (!changedEntries.length) {
            return previewError(
              label,
              'No hay cambios: manda al menos un campo distinto al actual.',
            );
          }
          const checked = toValidatedDto(UpdateSupplierDto, scalars);
          if (!checked.ok) {
            return previewError(
              label,
              `${checked.message} Corrige ese dato antes de proponer el cambio.`,
            );
          }
          return {
            status: 'ok',
            target: label,
            changes: changedEntries.map(([field, value]) => ({
              field,
              label: field,
              from: supplier[field] ?? null,
              to: value,
            })),
            domain: 'suppliers',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError(
            'Proveedor',
            `${info.message} Revisa el proveedor con get_supplier.`,
          );
        }
      },
      handler: async (args) => {
        const action = String(args.action ?? '');

        try {
          if (action === 'create') {
            const checked = toValidatedDto(
              CreateInventorySupplierDto,
              pickSupplierScalars(args),
            );
            if (!checked.ok) return toolError(checked.message, 'Corrige ese dato antes de proponer el cambio.');
            const created = await suppliersService.create(checked.dto);
            return JSON.stringify({
              resumen: `Proveedor ${created.name} (${created.code}) creado`,
              supplier_id: created.id,
              ...(await readSupplierBack(suppliersService, created.id)),
              siguiente_paso:
                'Créale su primera orden de compra con manage_purchase_orders.',
            });
          }

          const supplierId = toPositiveInt(args.supplier_id);
          if (!supplierId) {
            return toolError(`${action} exige supplier_id.`, 'Búscalo con find_supplier.');
          }

          if (action === 'set_state') {
            const state = String(args.state ?? '');
            if (
              !MUTABLE_SUPPLIER_STATES.includes(state as supplier_state_enum)
            ) {
              return toolError(
                `state "${state}" inválido. Usa ${MUTABLE_SUPPLIER_STATES.join(' o ')}.`,
                'Corrige ese dato antes de proponer el cambio.',
              );
            }
            // Re-verificación: sigue existiendo y sigue en un estado mutable.
            let fresh: any;
            try {
              fresh = await suppliersService.findOne(supplierId);
            } catch {
              return toolError(
                `El proveedor ${supplierId} ya no existe en esta tienda.`,
                'Búscalo con find_supplier.',
              );
            }
            if (fresh.state === state) {
              return toolError(
                `El proveedor ${fresh.name} ya está en «${state}»: nada que cambiar.`,
                'Revísalo con get_supplier.',
              );
            }
            const updated = await suppliersService.setState(
              supplierId,
              state as supplier_state_enum,
            );
            return JSON.stringify({
              resumen: `Proveedor ${updated.name} pasó a «${updated.state}»`,
              supplier_id: supplierId,
              state: updated.state,
              ...(await readSupplierBack(suppliersService, supplierId)),
            });
          }

          if (action === 'delete') {
            let fresh: any;
            try {
              fresh = await suppliersService.findOne(supplierId);
            } catch {
              return toolError(
                `El proveedor ${supplierId} ya no existe en esta tienda.`,
                'Búscalo con find_supplier.',
              );
            }
            if (fresh.state === supplier_state_enum.archived) {
              return toolError(
                `El proveedor ${fresh.name} ya está archivado: nada que archivar.`,
                'Revísalo con get_supplier.',
              );
            }
            try {
              const archived = await suppliersService.remove(supplierId);
              return JSON.stringify({
                resumen: `Proveedor ${archived.name} archivado (historia contable conservada)`,
                supplier_id: supplierId,
                state: archived.state,
                ...(await readSupplierBack(suppliersService, supplierId)),
              });
            } catch (error) {
              const info = describeToolError(error);
              if (info.code === 'SUPPLIER_ARCHIVE_HAS_OPEN_DOCUMENTS') {
                return toolError(
                  `No se puede archivar: aparecieron documentos abiertos después del preview. ${info.message}`,
                  'Cierra las órdenes de compra, paga las cuentas por pagar o cierra las remisiones antes de archivar.',
                  info.code,
                );
              }
              throw error;
            }
          }

          if (action === 'update') {
            try {
              await suppliersService.findOne(supplierId);
            } catch {
              return toolError(
                `El proveedor ${supplierId} ya no existe en esta tienda.`,
                'Búscalo con find_supplier.',
              );
            }
            const checked = toValidatedDto(
              UpdateSupplierDto,
              pickSupplierScalars(args),
            );
            if (!checked.ok) return toolError(checked.message, 'Corrige ese dato antes de proponer el cambio.');
            const updated = await suppliersService.update(
              supplierId,
              checked.dto,
            );
            return JSON.stringify({
              resumen: `Proveedor ${updated.name} actualizado`,
              supplier_id: supplierId,
              ...(await readSupplierBack(suppliersService, supplierId)),
            });
          }

          return toolError(
            `action "${action}" inválida. Usa create, update, set_state o delete.`,
            'Corrige ese dato antes de proponer el cambio.',
          );
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            info.message,
            'Lee el proveedor con get_supplier para ver su estado actual.',
            info.code,
          );
        }
      },
    },
  ]);
}
