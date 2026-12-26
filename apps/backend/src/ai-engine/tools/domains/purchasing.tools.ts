import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { purchase_order_status_enum } from '@prisma/client';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { PurchaseOrdersService } from '../../../domains/store/orders/purchase-orders/purchase-orders.service';
import { SuppliersService } from '../../../domains/store/inventory/suppliers/suppliers.service';
import { CreatePurchaseOrderDto } from '../../../domains/store/orders/purchase-orders/dto/create-purchase-order.dto';
import { ReceivePurchaseOrderDto } from '../../../domains/store/orders/purchase-orders/dto/receive-purchase-order.dto';
import { RegisterPaymentDto } from '../../../domains/store/orders/purchase-orders/dto/register-payment.dto';
import { PurchaseOrderQueryDto } from '../../../domains/store/orders/purchase-orders/dto/purchase-order-query.dto';
import type {
  DraftEditInput,
  DraftEditPlan,
  DraftLineSnapshot,
} from '../../../domains/store/orders/purchase-orders/purchase-order-draft-edit.util';
import {
  DRAFT_EDIT_MAX_LINES,
  hasUnconfirmedTax,
  savedLineSnapshot,
} from '../../../domains/store/orders/purchase-orders/purchase-order-draft-edit.util';
import { readBack } from './read-back';
import {
  StockControlReader,
  describeOff,
  offNextStep,
  planStockControl,
  stockControlResult,
} from './stock-control.helper';
import { pageInfo, pageRows } from '../tool-page';
import { describeToolError } from '../tool-error-guide';

export interface PurchasingToolDeps {
  purchaseOrdersService: PurchaseOrdersService;
  /** Dice qué productos manejan inventario. */
  adjustmentsService?: StockControlReader;
  suppliersService: SuppliersService;
}

const PO_STATUSES = Object.values(purchase_order_status_enum);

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
  domain = 'purchasing',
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

/** El flujo de la tienda retuvo la operación y dejó la solicitud enviada. */
const isApprovalPending = (error: unknown): boolean =>
  error instanceof VendixHttpException &&
  error.errorCode === ErrorCodes.WORKFLOW_APPROVAL_PENDING.code;

function approvalRequestPreview(target: string, message: string): ToolPreview {
  return {
    status: 'warning',
    target,
    changes: [
      {
        field: 'approval_request',
        label: 'Solicitud de aprobación',
        from: null,
        to: 'enviada',
      },
    ],
    message,
    domain: 'purchasing',
  };
}

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

const DETAIL_CAP = 100;

/** `<key>_omitidas` solo cuando el tope dejó filas fuera. */
function omitted(key: string, total: number): Record<string, number> {
  return total > DETAIL_CAP ? { [`${key}_omitidas`]: total - DETAIL_CAP } : {};
}

/** Recepción sin los datos de usuario de quien recibió: solo su nombre. */
function compactReception(reception: any) {
  const { received_by, items, ...rest } = reception;
  const name = [received_by?.first_name, received_by?.last_name]
    .filter(Boolean)
    .join(' ');
  return {
    ...rest,
    ...(name && { recibido_por: name }),
    ...(items && {
      items: items.slice(0, DETAIL_CAP).map((item: any) => ({
        purchase_order_item_id: item.purchase_order_item_id,
        producto: item.purchase_order_item?.products?.name ?? null,
        variante: item.purchase_order_item?.product_variants?.name ?? null,
        quantity_received: item.quantity_received,
      })),
      ...omitted('items', items.length),
    }),
  };
}

function compactPurchaseOrder(o: any) {
  return {
    purchase_order_id: o.id,
    order_number: o.order_number,
    supplier_id: o.supplier_id,
    supplier: o.suppliers?.name ?? null,
    location: o.location?.name ?? null,
    status: o.status,
    payment_status: o.payment_status ?? null,
    subtotal: o.subtotal_amount !== undefined ? Number(o.subtotal_amount) : null,
    tax: o.tax_amount !== undefined ? Number(o.tax_amount) : null,
    // Ya va repartido dentro del descuento de cada línea: no se resta otra vez.
    ...(Number(o.discount_amount ?? 0) > 0
      ? { general_discount_included_in_lines: Number(o.discount_amount) }
      : {}),
    total: o.total_amount !== undefined ? Number(o.total_amount) : null,
    order_date: o.order_date ?? null,
    expected_date: o.expected_date ?? null,
    next_payment_date: o.next_payment_date ?? null,
    lines_count: Array.isArray(o.purchase_order_items)
      ? o.purchase_order_items.length
      : undefined,
  };
}

function compactPurchaseOrderLine(item: any) {
  const ordered = Number(item.quantity_ordered ?? item.quantity ?? 0);
  const received = Number(item.quantity_received ?? 0);
  const { discount, taxes } = savedLineSnapshot(item);
  return {
    line_id: item.id,
    product_id: item.product_id,
    product: item.products?.name ?? null,
    sku: item.products?.sku ?? null,
    variant_id: item.product_variant_id ?? null,
    variant: item.product_variants?.name ?? null,
    ordered,
    received,
    pending: ordered - received,
    unit_cost:
      item.unit_cost !== undefined && item.unit_cost !== null
        ? Number(item.unit_cost)
        : null,
    // `unit_cost` ya trae el descuento restado: para editarlo hace falta el de antes.
    ...(discount
      ? {
          unit_cost_before_discount: discount.list_cost,
          discount_percentage: discount.percentage,
        }
      : {}),
    taxes: taxes ?? [],
    tax_amount: Number(item.tax_amount ?? 0),
    notes: item.notes ?? null,
  };
}

const amountFormat = new Intl.NumberFormat('es-CO', {
  maximumFractionDigits: 2,
});
const pesos = (value: number): string => `$${amountFormat.format(value)}`;

/** Solo lo que la persona pidió cambiar; lo ausente se queda como está. */
function toDraftEditInput(args: Record<string, any>): DraftEditInput {
  const num = (value: unknown) =>
    value === undefined || value === null || value === ''
      ? undefined
      : Number(value);
  const text = (value: unknown) =>
    value === undefined || value === null || value === ''
      ? undefined
      : String(value);
  return {
    supplier_id: num(args.supplier_id),
    location_id: num(args.location_id),
    expected_date: text(args.expected_date),
    payment_terms: text(args.payment_terms),
    notes: text(args.notes),
    items: (Array.isArray(args.items) ? args.items : []).map((line: any) => ({
      line_id: num(line?.line_id),
      product_id: num(line?.product_id),
      product_variant_id: num(line?.product_variant_id),
      quantity: num(line?.quantity),
      unit_price: num(line?.unit_price),
      discount_percentage: num(line?.discount_percentage),
      tax_rate: num(line?.tax_rate),
      notes: text(line?.notes),
    })),
  };
}

const PAYMENT_STATUS_LABEL: Record<string, string> = {
  unpaid: 'Sin pagar',
  partial: 'Pago parcial',
  paid: 'Pagada',
};

/** Todo lo que define la línea; `other` es el otro lado del antes y después. */
function describeDraftLine(
  line: DraftLineSnapshot | null,
  other: DraftLineSnapshot | null = null,
): string | null {
  if (!line) return null;
  const cost = line.discount
    ? `${pesos(line.discount.list_cost)} − ${amountFormat.format(line.discount.percentage)} % = ${pesos(line.unit_cost)}`
    : pesos(line.unit_cost);
  const taxes = line.taxes?.length
    ? line.taxes.join(' + ')
    : !other || other.taxes?.length
      ? 'sin impuestos'
      : null;
  const notes =
    line.notes === undefined ? null : line.notes ? `nota «${line.notes}»` : 'sin nota';
  return [`${line.quantity} × ${cost}`, taxes, notes].filter(Boolean).join(' · ');
}

function describeSkipped(plan: DraftEditPlan): string | null {
  return plan.skipped.length
    ? `Se apartan ${plan.skipped.length} y no se cambian: ${plan.skipped
        .map((s) => `${s.item} (${s.reason})`)
        .join('; ')}.`
    : null;
}

/** Lo que falta para crear la orden, dicho antes de pedir aprobación. */
function createLinesProblem(items: any[]): string | null {
  if (items.length > DRAFT_EDIT_MAX_LINES) {
    return `Son ${items.length} productos y el máximo por aprobación es ${DRAFT_EDIT_MAX_LINES}: crea la orden con los primeros y agrega el resto editándola.`;
  }
  for (const [index, line] of items.entries()) {
    const at = `Línea ${index + 1}`;
    if (!toPositiveInt(line?.product_id)) return `${at}: falta el product_id.`;
    if (!toPositiveInt(line?.quantity)) {
      return `${at}: quantity debe ser un entero mayor que cero.`;
    }
    const price = Number(line?.unit_price ?? NaN);
    if (!Number.isFinite(price) || price < 0) {
      return `${at}: falta unit_price (costo unitario, 0 si es bonificación).`;
    }
  }
  return null;
}

/** La orden como quedó guardada, para responder con hechos. */
function savedPurchaseOrder(order: any) {
  return {
    ...compactPurchaseOrder(order),
    lineas: (order.purchase_order_items ?? []).map(compactPurchaseOrderLine),
  };
}

/**
 * O-33..O-36 — Compras P0 (paso 7 del lote O).
 *
 * Subdominio con 0 cobertura. Los reads (O-33, O-34) son la cadena de
 * validación obligatoria de los writes: el agente lista/lee la OC —con sus
 * recepciones y su resumen de costos— antes de proponer crear, editar,
 * aprobar, recibir o cancelar.
 *
 * La recepción impacta stock y costos vía `PurchaseOrdersService`, dueño de la
 * guarda PO_VARIANT_001: una línea base (sin variante) sobre un producto CON
 * variantes se rechaza, nunca se auto-asigna variante. El handler la propaga
 * con su código para que el modelo ofrezca el escape hatch (cancelar la OC).
 */
export function createPurchasingTools(
  deps: PurchasingToolDeps,
): RegisteredTool[] {
  const { purchaseOrdersService, suppliersService, adjustmentsService } = deps;

  /**
   * Frena la compra con líneas sin impuesto confirmado: al recibir ya no se
   * cambia y la deuda con el proveedor quedaría corta. Al aprobar cuentan todas
   * las líneas; al recibir, solo las que llegan.
   */
  function unconfirmedTaxes(
    order: any,
    action: string,
    args: Record<string, any>,
  ): { blocked: string | null; nextStep: string; note: string } {
    const received = new Set(
      (Array.isArray(args.items) ? args.items : [])
        .filter((raw: any) => Number(raw?.quantity_received) > 0)
        .map((raw: any) => Number(raw.id)),
    );
    const names = (order.purchase_order_items ?? [])
      .filter(
        (line: any) =>
          hasUnconfirmedTax(line) && (action !== 'receive' || received.has(line.id)),
      )
      .map((line: any) => line.products?.name ?? `la línea #${line.id}`);
    if (!names.length) return { blocked: null, nextStep: '', note: '' };
    const list =
      names.length > 10
        ? `${names.slice(0, 10).join(', ')} y ${names.length - 10} más`
        : names.join(', ');
    if (args.no_tax_confirmed === true) {
      const verb = action === 'receive' ? 'recibir' : 'aprobar';
      return {
        blocked: null,
        nextStep: '',
        note: `Al ${verb} confirmas que el proveedor no cobra impuesto por ${list}.`,
      };
    }
    return {
      blocked: `La orden tiene productos sin impuesto confirmado: ${list}. Al recibir ya no se puede cambiar y la deuda con el proveedor quedaría corta.`,
      nextStep: `Pregunta si el proveedor cobra IVA por ellos; no lo supongas. Si lo cobra, ${
        order.status === 'draft'
          ? 'corrige el borrador con manage_purchase_orders (update, tax_rate 19 en cada línea)'
          : order.status === 'partial'
            ? 'esta orden ya se recibió en parte y no se puede corregir ni cancelar: lo que falta va en otra orden de compra con su impuesto, y lo que ya se recibió lo revisa el contador'
            : 'la orden ya no es borrador: hay que cancelarla y crearla de nuevo con su impuesto'
      }. Si dice que no lo cobra, repite con no_tax_confirmed: true.`,
      note: '',
    };
  }

  /** Deja guardado «no lleva IVA» para que aprobar no lo vuelva a preguntar. */
  async function saveNoTax(order: any, args: Record<string, any>): Promise<void> {
    if (args.no_tax_confirmed !== true) return;
    const lines = (order.purchase_order_items ?? []).filter(hasUnconfirmedTax);
    if (!lines.length) return;
    await purchaseOrdersService.confirmLineTaxes(
      order.id,
      lines.map((line: any) => ({ line_id: line.id, tax_rate: 0 })),
    );
  }

  /** Líneas que se reciben de verdad, con su control de inventario. */
  function receptionControl(order: any, args: Record<string, any>) {
    const received = new Set(
      (Array.isArray(args.items) ? args.items : [])
        .filter((raw: any) => Number(raw?.quantity_received) > 0)
        .map((raw: any) => Number(raw.id)),
    );
    return planStockControl(
      adjustmentsService,
      (order?.purchase_order_items ?? []).filter((line: any) =>
        received.has(Number(line.id)),
      ),
    );
  }

  async function resolveOrderOrPreviewError(
    purchaseOrderId: number,
  ): Promise<{ ok: true; order: any } | { ok: false; preview: ToolPreview }> {
    try {
      const order = await purchaseOrdersService.findOne(purchaseOrderId);
      return { ok: true, order };
    } catch (error) {
      const info = describeToolError(error);
      return {
        ok: false,
        preview: previewError(
          `Orden de compra #${purchaseOrderId}`,
          info.message ||
            `La orden de compra ${purchaseOrderId} no existe en esta tienda.`,
        ),
      };
    }
  }

  /** Aprueba; `null` = quedó aprobada, texto = respuesta de solicitud enviada. */
  async function approveOrRequest(
    order: { order_number?: string | null },
    purchaseOrderId: number,
    withReception: boolean,
  ): Promise<string | null> {
    try {
      await purchaseOrdersService.approve(purchaseOrderId);
      return null;
    } catch (error) {
      if (!isApprovalPending(error)) throw error;
      return JSON.stringify({
        resumen: `Solicitud de aprobación enviada: la OC ${order.order_number ?? purchaseOrderId} sigue en borrador hasta que la aprueben.${withReception ? ' No se recibió mercancía.' : ''}`,
        purchase_order_id: purchaseOrderId,
        detalle: describeToolError(error).message,
        nota: 'No la pidas otra vez.',
        ...(await readBack(
          () => purchaseOrdersService.findOne(purchaseOrderId),
          (saved: any) => ({ estado: saved.status }),
          'get_purchase_order',
        )),
      });
    }
  }

  return [
    // ─── O-33: list_purchase_orders (READ) ─────────────────────────────
    {
      name: 'list_purchase_orders',
      version: '1',
      domain: 'purchasing',
      readOnly: true,
      description:
        'Lista las órdenes de compra con filtros por proveedor, bodega, estado, texto o monto. Úsala para «¿qué compras tengo pendientes?» o «¿qué falta por recibir de este proveedor?». No la uses para el detalle de una orden (get_purchase_order) ni para lo que le debes a un proveedor (get_supplier_summary). No tiene requisitos. Devuelve por páginas número, proveedor, bodega, estado, estado de pago, totales y fechas. Ejemplo: {"status":"approved","limit":10}',
      parameters: {
        type: 'object',
        properties: {
          supplier_id: {
            type: 'number',
            description: 'Filtra por proveedor (resuélvelo con find_supplier).',
          },
          location_id: {
            type: 'number',
            description: 'Filtra por bodega de recepción.',
          },
          status: {
            type: 'string',
            enum: PO_STATUSES,
            description: 'Filtra por estado de la orden.',
          },
          search: {
            type: 'string',
            description: 'Texto libre: número de orden, proveedor, notas.',
          },
          min_total: {
            type: 'number',
            description: 'Monto total mínimo.',
          },
          max_total: {
            type: 'number',
            description: 'Monto total máximo.',
          },
          page: {
            type: 'number',
            description: 'Página (por defecto 1).',
          },
          limit: {
            type: 'number',
            description: 'Filas por página (por defecto 10, máximo 50).',
          },
        },
      },
      requiredPermissions: ['store:orders:purchase_orders:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'Sin tienda ni organización en contexto: las órdenes de compra son de una tienda u organización.',
            next_step: 'Entra a tu tienda u organización y pídelo desde ahí.',
          });
        }

        if (args.status !== undefined && !PO_STATUSES.includes(args.status)) {
          return JSON.stringify({
            error: `status "${args.status}" inválido. Valores válidos: ${PO_STATUSES.join(', ')}.`,
            next_step: 'Usa uno de esos estados u omite el filtro.',
          });
        }

        try {
          const query: PurchaseOrderQueryDto = {
            page: Math.max(Number(args.page) || 1, 1),
            limit: Math.min(Math.max(Number(args.limit) || 10, 1), 50),
            ...(args.supplier_id
              ? { supplier_id: Number(args.supplier_id) }
              : {}),
            ...(args.location_id
              ? { location_id: Number(args.location_id) }
              : {}),
            ...(args.status ? { status: args.status } : {}),
            ...(args.search ? { search: String(args.search) } : {}),
            ...(args.min_total !== undefined
              ? { min_total: Number(args.min_total) }
              : {}),
            ...(args.max_total !== undefined
              ? { max_total: Number(args.max_total) }
              : {}),
          };
          const result = await purchaseOrdersService.findAll(query);
          const rows = (result.data ?? []).map(compactPurchaseOrder);

          const page = pageInfo({
            shown: rows.length,
            total: result.meta?.total ?? rows.length,
            offset: (query.page! - 1) * query.limit!,
            next: `page=${query.page! + 1}`,
          });

          return JSON.stringify({
            ...(page.has_more && page),
            resumen: `${rows.length} orden(es) de ${result.meta?.total ?? rows.length} en total`,
            pagina: result.meta?.page ?? 1,
            paginas: result.meta?.total_pages ?? 1,
            ordenes: rows,
          });
        } catch (error) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo listar las órdenes de compra: ${info.message}`,
            next_step: 'Revisa los filtros o mira la lista en Compras.',
          });
        }
      },
    },

    // ─── O-34: get_purchase_order (READ) ───────────────────────────────
    {
      name: 'get_purchase_order',
      version: '1',
      domain: 'purchasing',
      readOnly: true,
      description:
        'Detalle de una orden de compra: proveedor, bodega, líneas pedidas, recibidas y pendientes, pagos programados, recepciones y costos. Úsala para «muéstrame la compra 123» y siempre antes de editarla, recibirla o pagarla. No la uses para listar compras (list_purchase_orders) ni para cambiarla (manage_purchase_orders). Requiere el número interno de la orden, que sale de list_purchase_orders. Devuelve la orden con sus líneas, pagos programados, recepciones y capas de costo; trae todas las líneas y, de lo demás, cuenta como omitido lo que no cabe.',
      parameters: {
        type: 'object',
        properties: {
          purchase_order_id: {
            type: 'number',
            description: 'Número interno de la orden de compra.',
          },
          include_receptions: {
            type: 'boolean',
            description:
              'Incluye el historial de recepciones (por defecto true).',
          },
          include_cost_summary: {
            type: 'boolean',
            description:
              'Incluye el resumen de costos de la orden (por defecto true).',
          },
          limit: {
            type: 'number',
            description:
              'Cuántas líneas traer (por defecto todas, máximo 500 si lo envías).',
          },
          offset: {
            type: 'number',
            description: 'Desde cuál línea seguir (por defecto 0).',
          },
        },
        required: ['purchase_order_id'],
      },
      requiredPermissions: ['store:orders:purchase_orders:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'Sin tienda ni organización en contexto: las órdenes de compra son de una tienda u organización.',
            next_step: 'Entra a tu tienda u organización y pídelo desde ahí.',
          });
        }

        const purchaseOrderId = toPositiveInt(args.purchase_order_id);
        if (!purchaseOrderId) {
          return JSON.stringify({
            error: 'purchase_order_id inválido.',
            next_step: 'Búscala con list_purchase_orders.',
          });
        }

        try {
          const withReceptions = args.include_receptions !== false;
          const withCosts = args.include_cost_summary !== false;

          const [order, receptions, costSummary] = await Promise.all([
            purchaseOrdersService.findOne(purchaseOrderId),
            withReceptions
              ? purchaseOrdersService.getReceptions(purchaseOrderId)
              : Promise.resolve(null),
            withCosts
              ? purchaseOrdersService.getCostSummary(purchaseOrderId)
              : Promise.resolve(null),
          ]);

          // Every line by default: receiving needs each line_id, and the
          // server checks of a purchase compare them all.
          const lines = [...(order.purchase_order_items ?? [])].sort(
            (a: any, b: any) => a.id - b.id,
          );
          const { rows: shownLines, page: linesPage } = pageRows<any>(
            lines,
            args,
            lines.length,
            500,
          );
          const schedules = order.payment_schedules ?? [];

          return JSON.stringify({
            orden: {
              ...compactPurchaseOrder(order),
              payment_terms: order.payment_terms ?? null,
              notes: order.notes ?? null,
              lineas: shownLines.map(compactPurchaseOrderLine),
              ...(linesPage.has_more && {
                lineas_total: linesPage.total,
                has_more: true,
                aviso: linesPage.aviso,
              }),
              calendario_pagos: schedules.slice(0, DETAIL_CAP),
              ...omitted('calendario_pagos', schedules.length),
            },
            ...(receptions
              ? {
                  recepciones: receptions
                    .slice(0, DETAIL_CAP)
                    .map(compactReception),
                  ...omitted('recepciones', receptions.length),
                }
              : {}),
            ...(withCosts
              ? Array.isArray(costSummary)
                ? {
                    resumen_costos: costSummary,
                  }
                : { resumen_costos: costSummary }
              : {}),
          });
        } catch (error) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo leer la orden de compra ${purchaseOrderId}: ${info.message}`,
            next_step:
              'Verifica el ID con list_purchase_orders: la orden puede no existir en esta tienda.',
          });
        }
      },
    },

    // ─── O-35: manage_purchase_orders (WRITE) ──────────────────────────
    {
      name: 'manage_purchase_orders',
      version: '1',
      domain: 'purchasing',
      description:
        'Crea, edita o cancela órdenes de compra; toda orden nace en borrador. Úsala para «pídele 20 cajas al proveedor» o «quita esa línea de la orden». No la uses para aprobar ni recibir mercancía (approve_receive_purchase_order) ni para pagarla (record_po_payment). Requiere para crear proveedor activo, bodega y líneas; para editar, que siga en borrador; para cancelar, que no esté recibida, parcial ni cancelada; lee antes con get_purchase_order. Acciones: create, update y cancel. En update, items lleva SOLO las líneas que cambian o se agregan (hasta 100): las demás quedan intactas y quantity 0 quita una línea; lo dudoso se aparta con su razón y lo demás se aplica. Devuelve el número de la orden, su estado y lo cambiado. Ejemplo: {"action":"create","supplier_id":8,"location_id":2,"items":[{"product_id":90,"quantity":20,"unit_price":3500}]}',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'update', 'cancel'],
            description: 'Acción a ejecutar sobre la orden de compra.',
          },
          purchase_order_id: {
            type: 'number',
            description: 'Número interno de la orden (requerido para update y cancel).',
          },
          supplier_id: {
            type: 'number',
            description:
              'Proveedor (requerido para create; resuélvelo con find_supplier).',
          },
          location_id: {
            type: 'number',
            description:
              'Bodega donde se recibirá (requerida para create; resuélvela con get_inventory_locations).',
          },
          items: {
            type: 'array',
            description:
              'create: todas las líneas, con product_id, quantity (entero ≥1) y unit_price (costo unitario sin impuestos, 0 para bonificación). update: solo las que cambian; basta line_id o product_id y lo nuevo (quantity es la cantidad final, no la diferencia; 0 quita la línea). Para agregar un producto en update también hace falta unit_price.',
            items: {
              type: 'object',
              properties: {
                line_id: {
                  type: 'number',
                  description:
                    'Solo update: línea existente (get_purchase_order). Necesario si el producto está en varias líneas.',
                },
                product_id: { type: 'number' },
                product_variant_id: { type: 'number' },
                quantity: { type: 'number' },
                unit_price: {
                  type: 'number',
                  description:
                    'Costo unitario sin impuestos y antes del descuento (unit_cost_before_discount si la línea ya tiene descuento).',
                },
                discount_percentage: {
                  type: 'number',
                  description:
                    'Descuento sobre el costo antes de descuento. En update basta enviarlo solo; si no se envía, se conserva el guardado.',
                },
                tax_rate: {
                  type: 'number',
                  description:
                    'Porcentaje de IVA; 0 si el proveedor no lo cobra. En update envíalo solo si cambia: los demás impuestos de la línea se conservan.',
                },
                notes: { type: 'string' },
              },
            },
          },
          expected_date: {
            type: 'string',
            description: 'Fecha esperada de entrega (YYYY-MM-DD).',
          },
          payment_terms: {
            type: 'string',
            description: 'Condiciones de pago (texto libre).',
          },
          notes: {
            type: 'string',
            description: 'Notas de la orden.',
          },
        },
        required: ['action'],
      },
      requiredPermissions: [
        'store:orders:purchase_orders:create',
        'store:orders:purchase_orders:update',
        'store:orders:purchase_orders:cancel',
      ],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const action = String(args.action ?? '');
        if (!['create', 'update', 'cancel'].includes(action)) {
          return previewError(
            'Orden de compra',
            `action "${action}" inválida. Usa create, update o cancel.`,
          );
        }

        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Orden de compra',
            'Sin tienda ni organización en contexto.',
          );
        }

        try {
          if (action === 'create') {
            const supplierId = toPositiveInt(args.supplier_id);
            const locationId = toPositiveInt(args.location_id);
            if (!supplierId || !locationId) {
              return previewError(
                'Nueva orden de compra',
                'create exige supplier_id y location_id.',
              );
            }
            const items = Array.isArray(args.items) ? args.items : [];
            if (!items.length) {
              return previewError(
                'Nueva orden de compra',
                'create exige al menos una línea en items.',
              );
            }
            const linesProblem = createLinesProblem(items);
            if (linesProblem) {
              return previewError('Nueva orden de compra', linesProblem);
            }
            const supplier = await suppliersService
              .findOne(supplierId)
              .catch(() => null);
            if (!supplier || (supplier.state && supplier.state !== 'active')) {
              return previewError(
                'Nueva orden de compra',
                supplier
                  ? `El proveedor ${supplier.name} no está activo: reactívalo o elige otro con find_supplier.`
                  : `El proveedor #${supplierId} no existe en esta tienda: búscalo con find_supplier.`,
              );
            }
            const estimated = items.reduce(
              (sum: number, line: any) =>
                sum +
                Number(line?.quantity ?? 0) * Number(line?.unit_price ?? 0),
              0,
            );
            return {
              status: 'ok',
              target: `Nueva OC — ${supplier?.name ?? `proveedor #${supplierId}`}`,
              changes: [
                {
                  field: 'supplier',
                  label: 'Proveedor',
                  from: null,
                  to: supplier?.name ?? `#${supplierId}`,
                },
                {
                  field: 'items',
                  label: 'Líneas',
                  from: null,
                  to: `${items.length} línea(s), estimado $${Math.round(estimated * 100) / 100}`,
                },
                {
                  field: 'status',
                  label: 'Estado inicial',
                  from: null,
                  to: 'draft (la aprobación es un acto aparte)',
                },
              ],
              domain: 'purchasing',
            };
          }

          const purchaseOrderId = toPositiveInt(args.purchase_order_id);
          if (!purchaseOrderId) {
            return previewError(
              'Orden de compra',
              `${action} exige purchase_order_id.`,
            );
          }
          const resolved = await resolveOrderOrPreviewError(purchaseOrderId);
          if (!resolved.ok) return resolved.preview;
          const order = resolved.order;
          const label = order.order_number
            ? `OC ${order.order_number} — ${order.suppliers?.name ?? 'sin proveedor'}`
            : `OC #${order.id}`;

          if (action === 'cancel') {
            if (['received', 'cancelled'].includes(order.status)) {
              return previewError(
                label,
                `La orden está en estado «${order.status}» y ya no puede cancelarse.`,
              );
            }
            if (order.status === 'partial') {
              return previewError(
                label,
                'La orden ya tiene mercancía recibida y no puede cancelarse: para revertirla se registra una devolución a proveedor.',
              );
            }
            return {
              status: 'warning',
              target: label,
              changes: [
                {
                  field: 'status',
                  label: 'Estado',
                  from: order.status,
                  to: 'cancelled',
                },
              ],
              message:
                'Cancelar cierra la orden y no se puede reabrir.',
              domain: 'purchasing',
            };
          }

          // update: solo borrador acepta ediciones escalares.
          if (order.status !== 'draft') {
            return previewError(
              label,
              `La orden está en estado «${order.status}»: solo un borrador (draft) acepta ediciones.`,
            );
          }
          const plan = await purchaseOrdersService.planDraftEdit(
            purchaseOrderId,
            toDraftEditInput(args),
          );
          if (plan.problem) return previewError(label, plan.problem);
          const notes = [describeSkipped(plan), ...plan.warnings].filter(
            Boolean,
          );
          return {
            status: notes.length ? 'warning' : 'ok',
            target: label,
            changes: [
              ...plan.header,
              ...plan.lines.map((line) => ({
                field: line.line_id ? `line_${line.line_id}` : `new_${line.product_id}`,
                label: line.name,
                from: describeDraftLine(line.before, line.after),
                to: describeDraftLine(line.after, line.before) ?? 'Se quita de la orden',
              })),
              ...(plan.general_discount
                ? [
                    {
                      field: 'general_discount',
                      label: 'Descuento general',
                      from: pesos(plan.general_discount),
                      to: `${pesos(plan.general_discount)}, repartido entre todos los productos`,
                    },
                  ]
                : []),
              ...(plan.lines.length
                ? [
                    {
                      field: 'total',
                      label: 'Total de la orden',
                      from: pesos(plan.total_before),
                      to: pesos(plan.total_after),
                    },
                  ]
                : []),
              ...(plan.payment
                ? [
                    {
                      field: 'payment_status',
                      label: `Estado de pago (pagado ${pesos(plan.payment.paid)})`,
                      from:
                        PAYMENT_STATUS_LABEL[plan.payment.status_before] ??
                        plan.payment.status_before,
                      to:
                        PAYMENT_STATUS_LABEL[plan.payment.status_after] ??
                        plan.payment.status_after,
                    },
                  ]
                : []),
            ],
            ...(notes.length ? { message: notes.join(' ') } : {}),
            domain: 'purchasing',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Orden de compra', info.message);
        }
      },
      handler: async (args, context) => {
        const action = String(args.action ?? '');

        try {
          if (action === 'create') {
            // Re-verificación: el proveedor sigue existiendo y el DTO valida.
            const supplierId = toPositiveInt(args.supplier_id);
            const locationId = toPositiveInt(args.location_id);
            const items = Array.isArray(args.items) ? args.items : [];
            if (!supplierId || !locationId || !items.length) {
              return toolError(
                'create exige supplier_id, location_id y al menos una línea en items.',
              );
            }
            const linesProblem = createLinesProblem(items);
            if (linesProblem) return toolError(linesProblem);
            const supplier = await suppliersService
              .findOne(supplierId)
              .catch(() => null);
            if (!supplier) {
              return toolError(
                `El proveedor ${supplierId} ya no existe en esta tienda.`,
                'Resuelve el proveedor de nuevo con find_supplier.',
              );
            }
            const checked = toValidatedDto(CreatePurchaseOrderDto, {
              supplier_id: supplierId,
              location_id: locationId,
              items: items.map((line: any) => ({
                product_id: Number(line.product_id),
                ...(line.product_variant_id !== undefined
                  ? { product_variant_id: Number(line.product_variant_id) }
                  : {}),
                quantity: Number(line.quantity),
                unit_price: Number(line.unit_price),
                ...(line.discount_percentage !== undefined
                  ? { discount_percentage: Number(line.discount_percentage) }
                  : {}),
                ...(line.tax_rate !== undefined
                  ? { tax_rate: Number(line.tax_rate) }
                  : {}),
                ...(line.notes ? { notes: String(line.notes) } : {}),
              })),
              ...(args.expected_date
                ? { expected_date: String(args.expected_date) }
                : {}),
              ...(args.payment_terms
                ? { payment_terms: String(args.payment_terms) }
                : {}),
              ...(args.notes ? { notes: String(args.notes) } : {}),
            });
            if (!checked.ok) return toolError(checked.message);
            const created =
              await purchaseOrdersService.create(checked.dto);
            return JSON.stringify({
              resumen: `OC ${created.order_number ?? created.id} creada en borrador para ${supplier.name}`,
              purchase_order_id: created.id,
              order_number: created.order_number ?? null,
              status: created.status ?? 'draft',
              ...(await readBack(
                () => purchaseOrdersService.findOne(created.id),
                savedPurchaseOrder,
                'get_purchase_order',
              )),
              siguiente_paso:
                'La orden nació en draft: apruébala con approve_receive_purchase_order (approve) cuando esté lista.',
            });
          }

          const purchaseOrderId = toPositiveInt(args.purchase_order_id);
          if (!purchaseOrderId) {
            return toolError(`${action} exige purchase_order_id.`);
          }

          if (action === 'cancel') {
            // Re-verificación: la orden sigue siendo cancelable.
            const fresh =
              await purchaseOrdersService.findOne(purchaseOrderId);
            if (['received', 'cancelled'].includes(fresh.status)) {
              return toolError(
                `La OC ${fresh.order_number ?? purchaseOrderId} ya está en «${fresh.status}»: nada que cancelar.`,
              );
            }
            const cancelled =
              await purchaseOrdersService.cancel(purchaseOrderId);
            return JSON.stringify({
              resumen: `OC ${cancelled.order_number ?? purchaseOrderId} cancelada`,
              purchase_order_id: purchaseOrderId,
              status: cancelled.status ?? 'cancelled',
              ...(await readBack(
                () => purchaseOrdersService.findOne(purchaseOrderId),
                savedPurchaseOrder,
                'get_purchase_order',
              )),
            });
          }

          if (action === 'update') {
            // Re-verificación: la orden sigue en borrador.
            const fresh =
              await purchaseOrdersService.findOne(purchaseOrderId);
            if (fresh.status !== 'draft') {
              return toolError(
                `La OC ${fresh.order_number ?? purchaseOrderId} pasó a «${fresh.status}»: solo un borrador acepta ediciones.`,
              );
            }
            const plan = await purchaseOrdersService.applyDraftEdit(
              purchaseOrderId,
              toDraftEditInput(args),
            );
            return JSON.stringify({
              resumen: `OC ${plan.order_number} actualizada (sigue en borrador): ${plan.lines.length} línea(s) y ${plan.header.length} dato(s) de la orden cambiados`,
              purchase_order_id: purchaseOrderId,
              status: plan.status,
              ...(plan.skipped.length ? { apartados: plan.skipped } : {}),
              ...(plan.warnings.length ? { avisos: plan.warnings } : {}),
              ...(await readBack(
                () => purchaseOrdersService.findOne(purchaseOrderId),
                savedPurchaseOrder,
                'get_purchase_order',
              )),
            });
          }

          return toolError(
            `action "${action}" inválida. Usa create, update o cancel.`,
          );
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            info.message,
            'Lee la orden con get_purchase_order para ver su estado actual antes de proponer otro cambio.',
            info.code,
          );
        }
      },
    },

    // ─── O-36: approve_receive_purchase_order (WRITE) ──────────────────
    {
      name: 'approve_receive_purchase_order',
      version: '1',
      domain: 'purchasing',
      irreversible: true,
      description:
        'Entrada por compra: aprueba una orden en borrador y/o recibe la mercancía que llegó, con factura y proveedor. Úsala para «llegó el pedido del proveedor» o «aprueba la compra 123». No la uses para crear la orden (manage_purchase_orders) ni para cargar existencias sin factura (adjust_stock). Requiere aprobar desde borrador y recibir solo si está aprobada o parcial, con líneas y cantidad recibida; lee antes con get_purchase_order. approve_and_receive no es una sola operación: aprueba y luego recibe, y si falla la recepción queda aprobada. Si un producto no maneja inventario sus unidades no entran: ANTES de recibir, carga con adjust_stock lo que ya hay en la bodega sin contar lo que llega (0 si no hay nada); esa aprobación enciende el control y la recepción suma. La recepción mueve existencias reales y recalcula costos. Una línea sin variante sobre un producto con variantes se rechaza: cancela la orden y vuelve a crearla con la variante. Devuelve el estado de la orden y lo recibido. Ejemplo: {"action":"receive","purchase_order_id":123,"items":[{"id":55,"quantity_received":20}]}',
      parameters: {
        type: 'object',
        properties: {
          purchase_order_id: {
            type: 'number',
            description: 'Número interno de la orden de compra.',
          },
          action: {
            type: 'string',
            enum: ['approve', 'receive', 'approve_and_receive'],
            description:
              'approve: draft→approved. receive: registra ingreso de mercancía (mueve stock). approve_and_receive: ambas en secuencia.',
          },
          items: {
            type: 'array',
            description:
              'Líneas a recibir (requerido para receive): id de la línea de la OC y quantity_received en unidades de stock.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'number' },
                quantity_received: { type: 'number' },
                serial_numbers: {
                  type: 'array',
                  items: { type: 'string' },
                },
                new_base_price: { type: 'number' },
                new_profit_margin: { type: 'number' },
              },
              required: ['id', 'quantity_received'],
            },
          },
          notes: {
            type: 'string',
            description: 'Notas de la recepción.',
          },
          supplier_invoice_number: {
            type: 'string',
            description: 'Número de factura del proveedor para esta compra.',
          },
          supplier_invoice_date: {
            type: 'string',
            description:
              'Fecha de la factura del proveedor (YYYY-MM-DD): ubica el IVA descontable en el periodo correcto.',
          },
          no_tax_confirmed: {
            type: 'boolean',
            description:
              'true SOLO si la persona dijo que el proveedor no cobra impuesto por las líneas sin impuesto confirmado. No lo supongas.',
          },
        },
        required: ['purchase_order_id', 'action'],
      },
      requiredPermissions: [
        'store:orders:purchase_orders:approve',
        'store:orders:purchase_orders:receive',
      ],
      requiresConfirmation: true,
      preview: async (args) => {
        const action = String(args.action ?? '');
        if (!['approve', 'receive', 'approve_and_receive'].includes(action)) {
          return previewError(
            'Orden de compra',
            `action "${action}" inválida. Usa approve, receive o approve_and_receive.`,
          );
        }

        const purchaseOrderId = toPositiveInt(args.purchase_order_id);
        if (!purchaseOrderId) {
          return previewError('Orden de compra', 'purchase_order_id inválido.');
        }

        try {
          const resolved = await resolveOrderOrPreviewError(purchaseOrderId);
          if (!resolved.ok) return resolved.preview;
          const order = resolved.order;
          const label = order.order_number
            ? `OC ${order.order_number} — ${order.suppliers?.name ?? 'sin proveedor'}`
            : `OC #${order.id}`;

          if (action === 'approve' || action === 'approve_and_receive') {
            if (action === 'approve' && order.status !== 'draft') {
              return previewError(
                label,
                `La orden está en «${order.status}»: solo un borrador (draft) puede aprobarse.`,
              );
            }
            if (action === 'approve_and_receive' && order.status !== 'draft') {
              return previewError(
                label,
                `approve_and_receive exige la orden en borrador (está en «${order.status}»): usa receive directamente.`,
              );
            }
          }
          const taxes = unconfirmedTaxes(order, action, args);
          if (taxes.blocked) {
            return previewError(label, `${taxes.blocked} ${taxes.nextStep}`);
          }

          const approval =
            action === 'receive'
              ? null
              : await purchaseOrdersService.previewApproval(purchaseOrderId);
          if (approval?.held) return previewError(label, approval.held);

          if (approval?.will_request) {
            return approvalRequestPreview(
              `Pedir aprobación de ${label}`,
              `Un flujo de la tienda exige aprobación para esta orden: esto solo envía la solicitud. La orden sigue en borrador hasta que la aprueben${action === 'approve_and_receive' ? ' y no se recibe mercancía' : ''}.${taxes.note ? ` ${taxes.note}` : ''}`,
            );
          }

          if (action === 'receive' || action === 'approve_and_receive') {
            if (
              action === 'receive' &&
              !['approved', 'partial'].includes(order.status)
            ) {
              return previewError(
                label,
                `La orden está en «${order.status}»: solo una orden aprobada (o parcial) recibe mercancía.`,
              );
            }
            const items = Array.isArray(args.items) ? args.items : [];
            if (!items.length) {
              return previewError(
                label,
                'receive exige al menos una línea en items (id de línea + quantity_received).',
              );
            }
            const lines = (order.purchase_order_items ?? []).map(
              compactPurchaseOrderLine,
            );
            // Mismo tope que aplica la recepción, que suma las entradas repetidas
            // de una línea: aprobar algo que se va a rechazar no sirve.
            const over = lines.find(
              (line: any) =>
                items
                  .filter((raw: any) => Number(raw?.id) === line.line_id)
                  .reduce(
                    (sum: number, raw: any) =>
                      sum + Math.max(0, Number(raw.quantity_received) || 0),
                    0,
                  ) > Math.max(0, line.pending),
            );
            if (over) {
              return previewError(
                label,
                `De ${over.product ?? `la línea #${over.line_id}`} solo quedan ${Math.max(0, over.pending)} unidades pendientes: no se puede recibir más. Pregunta si la cantidad es otra; si llegó mercancía de más, va en otra orden de compra.`,
              );
            }
            const detail = items
              .map((raw: any) => {
                const line = lines.find((l: any) => l.line_id === Number(raw.id));
                const name = line?.product ?? `línea #${raw.id}`;
                const pending = line ? ` (pendiente ${line.pending})` : '';
                return `${name}: ${raw.quantity_received}u${pending}`;
              })
              .join('; ');
            const { off } = await receptionControl(order, args);
            return {
              status:
                action === 'receive' || off.length || taxes.note
                  ? 'warning'
                  : 'ok',
              target: label,
              changes: [
                ...(action === 'approve_and_receive'
                  ? [
                      {
                        field: 'status',
                        label: 'Estado',
                        from: order.status,
                        to: 'approved → recepción',
                      },
                    ]
                  : []),
                {
                  field: 'reception',
                  label: 'Recepción',
                  from: null,
                  to: detail,
                },
              ],
              message: [
                taxes.note,
                off.length ? describeOff(off) : '',
                offNextStep(off),
                offNextStep(off)
                  ? 'Hazlo antes de recibir y sin contar lo que llega: después, la recepción lo suma.'
                  : '',
                'La recepción mueve stock real a la bodega y recalcula costos. Una línea sin variante sobre un producto con variantes rechaza la recepción: cancela la orden y créala con la variante.',
              ]
                .filter(Boolean)
                .join(' '),
              domain: 'purchasing',
            };
          }

          return {
            status: taxes.note ? 'warning' : 'ok',
            target: label,
            changes: [
              {
                field: 'status',
                label: 'Estado',
                from: order.status,
                to: 'approved',
              },
            ],
            ...(taxes.note ? { message: taxes.note } : {}),
            domain: 'purchasing',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Orden de compra', info.message);
        }
      },
      handler: async (args) => {
        const action = String(args.action ?? '');
        const purchaseOrderId = toPositiveInt(args.purchase_order_id);
        if (!purchaseOrderId) {
          return toolError('purchase_order_id inválido.');
        }

        const buildReceiveDto = () =>
          toValidatedDto(ReceivePurchaseOrderDto, {
            items: (Array.isArray(args.items) ? args.items : []).map(
              (raw: any) => ({
                id: Number(raw.id),
                quantity_received: Number(raw.quantity_received),
                ...(raw.serial_numbers
                  ? { serial_numbers: raw.serial_numbers.map(String) }
                  : {}),
                ...(raw.new_base_price !== undefined
                  ? { new_base_price: Number(raw.new_base_price) }
                  : {}),
                ...(raw.new_profit_margin !== undefined
                  ? { new_profit_margin: Number(raw.new_profit_margin) }
                  : {}),
              }),
            ),
            ...(args.notes ? { notes: String(args.notes) } : {}),
            ...(args.supplier_invoice_number
              ? { supplier_invoice_number: String(args.supplier_invoice_number) }
              : {}),
            ...(args.supplier_invoice_date
              ? { supplier_invoice_date: String(args.supplier_invoice_date) }
              : {}),
          });

        try {
          if (action === 'approve') {
            // Re-verificación: la orden sigue en borrador.
            const fresh = await purchaseOrdersService.findOne(purchaseOrderId);
            if (fresh.status !== 'draft') {
              return toolError(
                `La OC ${fresh.order_number ?? purchaseOrderId} ya está en «${fresh.status}»: nada que aprobar.`,
              );
            }
            const taxes = unconfirmedTaxes(fresh, action, args);
            if (taxes.blocked) return toolError(taxes.blocked, taxes.nextStep);
            await saveNoTax(fresh, args);
            const requested = await approveOrRequest(fresh, purchaseOrderId, false);
            if (requested) return requested;
            return JSON.stringify({
              resumen: `OC ${fresh.order_number ?? purchaseOrderId} aprobada`,
              purchase_order_id: purchaseOrderId,
              status: 'approved',
              ...(await readBack(
                () => purchaseOrdersService.findOne(purchaseOrderId),
                (saved: any) => ({ estado: saved.status }),
                'get_purchase_order',
              )),
              siguiente_paso:
                'Recibe la mercancía con approve_receive_purchase_order (receive) cuando llegue a bodega.',
            });
          }

          if (action === 'receive' || action === 'approve_and_receive') {
            const items = Array.isArray(args.items) ? args.items : [];
            if (!items.length) {
              return toolError(
                'receive exige al menos una línea en items.',
                'Lee la OC con get_purchase_order para ver los IDs de línea y sus pendientes.',
              );
            }
            const checked = buildReceiveDto();
            if (!checked.ok) return toolError(checked.message);

            const fresh = await purchaseOrdersService.findOne(purchaseOrderId);
            if (action === 'approve_and_receive') {
              // Re-verificación: la orden sigue en borrador antes de aprobar.
              if (fresh.status !== 'draft') {
                return toolError(
                  `La OC ${fresh.order_number ?? purchaseOrderId} ya está en «${fresh.status}»: usa receive directamente.`,
                );
              }
              const taxes = unconfirmedTaxes(fresh, action, args);
              if (taxes.blocked) return toolError(taxes.blocked, taxes.nextStep);
              await saveNoTax(fresh, args);
              const requested = await approveOrRequest(fresh, purchaseOrderId, true);
              if (requested) return requested;
            } else {
              // Re-verificación: la orden sigue siendo receivable.
              if (!['approved', 'partial'].includes(fresh.status)) {
                return toolError(
                  `La OC ${fresh.order_number ?? purchaseOrderId} está en «${fresh.status}»: solo una orden aprobada o parcial recibe mercancía.`,
                );
              }
              const taxes = unconfirmedTaxes(fresh, action, args);
              if (taxes.blocked) return toolError(taxes.blocked, taxes.nextStep);
            }

            try {
              const control = await receptionControl(fresh, args);
              const received = await purchaseOrdersService.receive(
                purchaseOrderId,
                checked.dto,
              );
              return JSON.stringify({
                resumen: `Recepción registrada en OC ${received.order_number ?? purchaseOrderId}: ${items.length} línea(s)${control.off.length ? `. ${describeOff(control.off)}` : ''}`,
                purchase_order_id: purchaseOrderId,
                status: received.status ?? null,
                ...(await readBack(
                  () => purchaseOrdersService.findOne(purchaseOrderId),
                  (saved: any) => ({
                    estado: saved.status,
                    lineas: (saved.purchase_order_items ?? [])
                      .filter((line: any) =>
                        checked.dto.items.some((item) => item.id === line.id),
                      )
                      .map((line: any) => ({
                        line_id: line.id,
                        producto: line.products?.name ?? null,
                        pedido: Number(line.quantity_ordered ?? 0),
                        recibido: Number(line.quantity_received ?? 0),
                      })),
                  }),
                  'get_purchase_order',
                )),
                ...stockControlResult(control),
              });
            } catch (error) {
              const info = describeToolError(error);
              // PO_VARIANT_001 se propaga con su código: el modelo ofrece el
              // escape hatch (cancelar la OC y recrearla con variante).
              if (info.code === 'PO_VARIANT_001') {
                return toolError(
                  info.message,
                  'Cancela esta OC con manage_purchase_orders (cancel) y créala de nuevo indicando la variante (product_variant_id) en cada línea del producto.',
                  info.code,
                );
              }
              throw error;
            }
          }

          return toolError(
            `action "${action}" inválida. Usa approve, receive o approve_and_receive.`,
          );
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            info.message,
            'Lee la orden con get_purchase_order para ver su estado y recepciones actuales.',
            info.code,
          );
        }
      },
    },

    // ─── O-37: record_po_payment (WRITE) ─────────────────────────────────
    // Registra un pago contra una orden de compra: recalcula `payment_status`,
    // espeja hacia CxP cuando aplica y emite el asiento. El preview lee los
    // pagos previos (GET :id/payments) para mostrar pagado/saldo y frenar el
    // sobrepago antes del token; el handler re-verifica porque la guarda de
    // sobrepago del servicio corre dentro de su propia transacción.
    // Cadena: get_purchase_order → write. El escaneo de comprobantes
    // (scan/match/confirm) va por visión async, no por tool.
    {
      name: 'record_po_payment',
      version: '1',
      domain: 'purchasing',
      irreversible: true,
      description:
        'Registra un pago hecho a un proveedor contra una orden de compra. Úsala para «ya le pagué 500 mil de la compra 123». No la uses para cobros de ventas (create_pos_payment) ni para otros gastos sin orden de compra (create_expense). Requiere la orden, monto mínimo 0.01 que no supere el saldo pendiente, fecha y medio; lee antes con get_purchase_order. Si la tienda exige aprobación, queda como solicitud y aún no se registra. Devuelve el nuevo saldo y el estado de pago.',
      parameters: {
        type: 'object',
        properties: {
          purchase_order_id: {
            type: 'number',
            description: 'Número interno de la orden de compra.',
          },
          amount: {
            type: 'number',
            description: 'Monto del pago (≥ 0.01).',
          },
          payment_date: {
            type: 'string',
            description: 'Fecha del pago (YYYY-MM-DD).',
          },
          payment_method: {
            type: 'string',
            description:
              'Método de pago (transferencia, efectivo, etc., texto libre).',
          },
          reference: {
            type: 'string',
            description: 'Referencia o comprobante (opcional).',
          },
          notes: {
            type: 'string',
            description: 'Notas del pago (opcional).',
          },
          payment_schedule_id: {
            type: 'number',
            description:
              'Número de la cuota del plan que se salda (opcional).',
          },
        },
        required: [
          'purchase_order_id',
          'amount',
          'payment_date',
          'payment_method',
        ],
      },
      requiredPermissions: ['store:orders:purchase_orders:pay'],
      requiresConfirmation: true,
      preview: async (args, context) => {
        const purchaseOrderId = toPositiveInt(args.purchase_order_id);
        if (!purchaseOrderId) {
          return previewError(
            'Pago de orden de compra',
            'purchase_order_id inválido.',
          );
        }

        if (!context.store_id && !context.organization_id) {
          return previewError(
            'Pago de orden de compra',
            'Sin tienda ni organización en contexto.',
          );
        }

        const checked = toValidatedDto(RegisterPaymentDto, {
          ...(args.amount !== undefined
            ? { amount: Number(args.amount) }
            : {}),
          ...(args.payment_date
            ? { payment_date: String(args.payment_date) }
            : {}),
          ...(args.payment_method
            ? { payment_method: String(args.payment_method) }
            : {}),
          ...(args.reference ? { reference: String(args.reference) } : {}),
          ...(args.notes ? { notes: String(args.notes) } : {}),
          ...(args.payment_schedule_id !== undefined
            ? { payment_schedule_id: Number(args.payment_schedule_id) }
            : {}),
        });
        if (!checked.ok) {
          return previewError('Pago de orden de compra', checked.message);
        }

        try {
          const resolved = await resolveOrderOrPreviewError(purchaseOrderId);
          if (!resolved.ok) return resolved.preview;
          const order = resolved.order;
          const label = order.order_number
            ? `OC ${order.order_number} — ${order.suppliers?.name ?? 'sin proveedor'}`
            : `OC #${order.id}`;

          const prior = await purchaseOrdersService.getPayments(
            purchaseOrderId,
          );
          const paid = (prior ?? []).reduce(
            (sum: number, p: any) => sum + Number(p.amount ?? 0),
            0,
          );
          const total = Number(order.total_amount ?? 0);
          const pending = Math.round((total - paid) * 100) / 100;
          const amount = Number(checked.dto.amount);

          if (amount > pending + 0.005) {
            return previewError(
              label,
              `El pago ($${amount}) excede el saldo pendiente ($${pending}): pagado $${paid} de $${total}.`,
            );
          }

          const approval = await purchaseOrdersService.previewPaymentApproval(
            purchaseOrderId,
            checked.dto,
          );
          if (approval.held) return previewError(label, approval.held);
          if (approval.will_request) {
            return approvalRequestPreview(
              `Pedir aprobación del pago de $${amount} a ${label}`,
              'Un flujo de la tienda exige aprobación para este pago: esto solo envía la solicitud. No se registra ningún pago hasta que la aprueben; entonces se registra solo.',
            );
          }

          return {
            status: 'ok',
            target: `${label} — pago de $${amount}`,
            changes: [
              {
                field: 'payment',
                label: 'Pago',
                from: `pagado $${paid} de $${total}`,
                to: `+$${amount} (${checked.dto.payment_method}, ${checked.dto.payment_date})`,
              },
              {
                field: 'balance',
                label: 'Saldo después',
                from: `$${pending}`,
                to: `$${Math.round((pending - amount) * 100) / 100}`,
              },
            ],
            domain: 'purchasing',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Pago de orden de compra', info.message);
        }
      },
      handler: async (args) => {
        const purchaseOrderId = toPositiveInt(args.purchase_order_id);
        if (!purchaseOrderId) {
          return toolError('purchase_order_id inválido.');
        }

        const checked = toValidatedDto(RegisterPaymentDto, {
          ...(args.amount !== undefined
            ? { amount: Number(args.amount) }
            : {}),
          ...(args.payment_date
            ? { payment_date: String(args.payment_date) }
            : {}),
          ...(args.payment_method
            ? { payment_method: String(args.payment_method) }
            : {}),
          ...(args.reference ? { reference: String(args.reference) } : {}),
          ...(args.notes ? { notes: String(args.notes) } : {}),
          ...(args.payment_schedule_id !== undefined
            ? { payment_schedule_id: Number(args.payment_schedule_id) }
            : {}),
        });
        if (!checked.ok) return toolError(checked.message);

        try {
          // Re-verificación: la orden sigue existiendo y el saldo sigue
          // alcanzando (otro pago pudo entrar después del preview).
          const fresh =
            await purchaseOrdersService.findOne(purchaseOrderId);
          const prior =
            await purchaseOrdersService.getPayments(purchaseOrderId);
          const paid = (prior ?? []).reduce(
            (sum: number, p: any) => sum + Number(p.amount ?? 0),
            0,
          );
          const pending =
            Math.round(
              (Number(fresh.total_amount ?? 0) - paid) * 100,
            ) / 100;
          if (Number(checked.dto.amount) > pending + 0.005) {
            return toolError(
              `El pago ($${checked.dto.amount}) ya excede el saldo pendiente ($${pending}): otro pago entró después del preview.`,
              'Lee la orden con get_purchase_order para ver los pagos actuales.',
            );
          }

          const payment = await purchaseOrdersService.registerPayment(
            purchaseOrderId,
            checked.dto,
          );
          const paymentId = (payment as any)?.id ?? null;
          const saved = await readBack(
            async () => {
              const [order, payments] = await Promise.all([
                purchaseOrdersService.findOne(purchaseOrderId),
                purchaseOrdersService.getPayments(purchaseOrderId),
              ]);
              const row = payments.find((p: any) => p.id === paymentId);
              return row ? { order, payments, row } : null;
            },
            ({ order, payments, row }) => {
              const paidNow = payments.reduce(
                (sum: number, p: any) => sum + Number(p.amount ?? 0),
                0,
              );
              return {
                monto: Number(row.amount),
                estado_pago: String(order.payment_status),
                saldo:
                  Math.round((Number(order.total_amount ?? 0) - paidNow) * 100) / 100,
              };
            },
            'get_purchase_order',
          );
          return JSON.stringify({
            resumen: `Pago de $${checked.dto.amount} registrado en OC ${fresh.order_number ?? purchaseOrderId} (saldo $${Math.round((pending - Number(checked.dto.amount)) * 100) / 100})`,
            purchase_order_id: purchaseOrderId,
            payment_id: paymentId,
            payment_status: saved.verificado ? saved.quedo.estado_pago : null,
            // Retención descontada de este pago: de caja o banco salió menos.
            ...(Number((payment as any)?.withholding_amount) > 0 && {
              withholding_amount: Number((payment as any).withholding_amount),
            }),
            ...saved,
          });
        } catch (error) {
          const info = describeToolError(error);
          if (isApprovalPending(error)) {
            return JSON.stringify({
              resumen: `Solicitud de aprobación enviada: el pago de $${checked.dto.amount} no está registrado todavía. Se registra solo cuando la aprueben.`,
              purchase_order_id: purchaseOrderId,
              payment_id: null,
              detalle: info.message,
              nota: 'No lo registres otra vez.',
            });
          }
          return toolError(
            info.message,
            'Lee la orden con get_purchase_order para ver su estado y pagos actuales.',
            info.code,
          );
        }
      },
    },
  ];
}
