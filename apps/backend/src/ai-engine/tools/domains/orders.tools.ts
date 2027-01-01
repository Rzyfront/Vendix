import { randomUUID } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { ErrorCodes } from '../../../common/errors';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  OrdersService,
  SORTABLE_COLUMNS,
} from '../../../domains/store/orders/orders.service';
import { OrderQueryDto } from '../../../domains/store/orders/dto/order-query.dto';
import { CreateOrderDto } from '../../../domains/store/orders/dto/create-order.dto';
import { UpdateOrderItemsDto } from '../../../domains/store/orders/dto/update-order-items.dto';
import {
  PayOrderDto,
  PaymentType,
} from '../../../domains/store/orders/order-flow/dto/pay-order.dto';
import { ShipOrderDto } from '../../../domains/store/orders/order-flow/dto/ship-order.dto';
import { CancelOrderDto } from '../../../domains/store/orders/order-flow/dto/cancel-order.dto';
import {
  CreateRefundDto,
  REFUND_TIP_MODES,
  type RefundTipMode,
} from '../../../domains/store/orders/order-flow/dto/create-refund.dto';
import { DeliverOrderDto } from '../../../domains/store/orders/order-flow/dto/deliver-order.dto';
import {
  FINISHABLE_STATES,
  OrderFlowService,
} from '../../../domains/store/orders/order-flow/order-flow.service';
import { RefundFlowService } from '../../../domains/store/orders/order-flow/services/refund-flow.service';
import { OrdersBulkService } from '../../../domains/store/orders/orders-bulk.service';
import {
  BULK_ORDER_TRANSITION_TARGETS,
  BulkTransitionOrdersDto,
  MAX_BULK_ORDERS_IDS,
} from '../../../domains/store/orders/dto/bulk-orders.dto';
import {
  InsufficientStockItem,
  StockValidatorService,
} from '../../../domains/store/inventory/shared/services/stock-validator.service';
import {
  compactOrder,
  customerName,
  summarizeItems,
  toStockLines,
} from '../_adapters/order.adapter';
import { ORDER_STATE_LABELS } from '../../../domains/store/orders/utils/order-labels.util';
import { hasApprovedOnlineCreditPayment } from '../../../domains/store/payments/utils/credit-payment-legs.util';
import { isAwaitingBank } from '../../../domains/store/payment-validation/awaited-transfer.util';
import { orderBalanceDue } from '../../../domains/store/orders/shared/pending-balance.util';
import { requiresPaymentRegistration } from '../../../domains/store/orders/order-flow/order-action-policy.util';
import { DispatchNotesService } from '../../../domains/store/dispatch-notes/dispatch-notes.service';
import { SessionsService } from '../../../domains/store/cash-registers/sessions/sessions.service';
import { order_channel_enum, order_state_enum } from '@prisma/client';
import type { DispatchTicketQueueService } from '../../../domains/store/vendix-print/services/dispatch-ticket-queue.service';
import { unprintedTicketsNotice } from '../../../domains/store/vendix-print/utils/unprinted-tickets.util';
import {
  StockControlReader,
  describeOff,
  offNextStep,
  planStockControl,
  stockControlResult,
} from './stock-control.helper';
import {
  describeToolError,
  toolFailure,
  toolNextStep,
} from '../tool-error-guide';
import {
  CHARGED_BUT_FAILED_NEXT_STEP,
  CHARGED_BUT_FAILED_SUMMARY,
  paymentWasApplied,
} from '../bridge/bridge-charge-tickets';
import { hasPaymentAppliedMark } from '../../../common/errors/mark-payment-applied.util';
import { TOOL_ERROR_MESSAGES_ES } from '../tool-error-messages.es';
import { findCashSessionBlock } from './tool-write-helpers';
import { ReadBack, cautionSummary, readBack, warningsLine } from './read-back';
import { withReadMany } from '../read-many';
import {
  INTEREST_OWED_ANSWERS,
  INTEREST_PAID_ANSWERS,
} from '../../../domains/store/orders/shared/credit-interest-return.util';
import {
  interestAnswersOf,
  interestChanges,
  interestQuestion,
  refundInterestProblem,
} from './refund-interest.util';
import type { ReturnDecisionService } from '../../../domains/store/orders/order-flow/services/return-decision.service';
import {
  createReturnDecisionTool,
  refundDecisionProblem,
  returnChoices,
} from './return-decision.tool';

/** QUI-1171 — arqueo de una caja abierta con el cierre ciego activo. */
export const BLIND_CLOSE_STATUS_MESSAGE =
  'El cierre de caja ciego está activo: el arqueo de una caja abierta (efectivo esperado, ventas y movimientos) no se muestra. Cuando la caja se cierre, el detalle queda en Cajas registradoras y llega por correo al dueño.';

export interface OrdersToolDeps {
  ordersService: OrdersService;
  dispatchNotesService: DispatchNotesService;
  sessionsService: SessionsService;
  orderFlowService: OrderFlowService;
  dispatchTickets: DispatchTicketQueueService;
  refundFlowService: RefundFlowService;
  stockValidatorService: StockValidatorService;
  ordersBulkService: OrdersBulkService;
  /** Dice qué productos manejan inventario. */
  adjustmentsService?: StockControlReader;
  /** Reponer o que el cliente lo asuma (QUI-1402). */
  returnDecisionService?: ReturnDecisionService;
}

// Derivados de los enums Prisma generados — nunca copias a mano: si el schema
// gana un estado (como `pending_delivery`), el filtro lo acepta solo.
const ORDER_STATES: readonly order_state_enum[] =
  Object.values(order_state_enum);
const ORDER_CHANNELS: readonly order_channel_enum[] = Object.values(
  order_channel_enum,
);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Máximo de renglones que se serializan en get_order antes de truncar. */
const MAX_DETAIL_ITEMS = 30;

function num(value: any): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
}

/** Las cantidades remisionadas son Decimal(12,4): no las redondees a 2. */
function qty(value: any): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clamp(value: any, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(Math.floor(parsed), max);
}



/**
 * Valida contra la lista permitida y devuelve el valor ya tipado: el
 * genérico propaga el tipo del enum Prisma (o de `SORTABLE_COLUMNS`), así el
 * llamante arma el `OrderQueryDto` sin casts.
 */
function validateEnum<const T extends string>(
  value: any,
  allowed: readonly T[],
  field: string,
): T | undefined | { error: string } {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = String(value);
  const match = allowed.find((option) => option === parsed);
  if (match === undefined) {
    return {
      error: `${field} "${parsed}" no existe. Valores válidos: ${allowed.join(', ')}.`,
    };
  }
  return match;
}

function isError(value: any): value is { error: string } {
  return !!value && typeof value === 'object' && 'error' in value;
}

// ─── Writes O-19..O-26: validación, stock y reembolsos ──────────────────────

/** Métodos aceptados por `CreateRefundDto` (`@IsIn` en create-refund.dto.ts). */
const REFUND_METHODS = [
  'original_payment',
  'cash',
  'bank_transfer',
  'store_credit',
] as const;

/** `inventory_action` por renglón (`@IsIn` en CreateRefundItemDto). */
const REFUND_INVENTORY_ACTIONS = ['restock', 'write_off', 'no_return'] as const;

/** Tipos de renglón (`@IsIn` en CreateOrderItemDto). */
const ORDER_ITEM_TYPES = ['product', 'custom', 'physical', 'service'] as const;

const PAYMENT_TYPES: readonly string[] = Object.values(PaymentType);

/** Tolerancia al comparar el techo del preview contra el vigente. */
const REFUND_CEILING_TOLERANCE = 0.01;

/**
 * Estados que nunca aceptan cobro ni cancelación. Todo lo demás lo decide el
 * service dueño al ejecutar; el preview no duplica su máquina de estados.
 */
const TERMINAL_ORDER_STATES = ['cancelled', 'refunded', 'finished'] as const;

/** O-23: acciones de entrega (espejo de los endpoints del flow). */
const DELIVER_ACTIONS = ['deliver', 'deliver_item', 'confirm_delivery'] as const;

/**
 * O-23: estados desde los que `confirmDelivery` cierra la orden. Se importan
 * (`FINISHABLE_STATES`, única fuente en `order-flow.service.ts`), NO se
 * espejan: el preview anticipa el rechazo sin prometer un cierre imposible y
 * sin desincronizarse cuando el dueño abra una arista nueva.
 */

/** O-27: máximo de eventos del timeline que se serializan. */
const MAX_TIMELINE_EVENTS = 50;

/** O-28: cuántas filas del preview masivo viajan en el diff. */
const MAX_BULK_PREVIEW_ROWS = 10;

/**
 * Valida un DTO como el `ValidationPipe` global del HTTP (`whitelist` +
 * `forbidNonWhitelisted`). Mismo helper que `writes.tools.ts`: las tools
 * llaman a los servicios directo, sin pasar por el pipe.
 */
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

/** What a charge, a dispatch, a cancellation or a refund leaves on the order. */
function orderFootprint(order: any): string {
  return JSON.stringify([
    order?.state,
    num(order?.grand_total),
    order?.shipping_method_id ?? null,
    (order?.payments ?? []).map((p: any) => [p.id, p.state, num(p.amount)]),
    (order?.refunds ?? []).map((r: any) => [r.state, num(r.amount)]),
  ]);
}

function isStockShortage(code?: string): boolean {
  return !!code && code.includes('INV_STOCK');
}

/**
 * Normaliza un renglón del agente al `CreateOrderItemDto` plano: exige nombre,
 * cantidad y precio, y calcula `total_price` cuando no viene. Los errores de
 * tipo (product_id, item_type, tax_rate) los caza el DTO ya validado.
 */
function normalizeOrderItem(
  raw: any,
  index: number,
): Record<string, unknown> | { error: string } {
  const label = `Renglón ${index + 1}`;
  if (!raw || typeof raw !== 'object') {
    return {
      error: `${label}: debe ser un objeto con product_name, quantity y unit_price.`,
    };
  }
  const name = String(raw.product_name ?? '').trim();
  if (!name) {
    return {
      error: `${label}: falta product_name, el nombre del producto tal como lo verá el cliente.`,
    };
  }
  const quantity = Number(raw.quantity);
  if (!Number.isInteger(quantity) || quantity < 1) {
    return {
      error: `${label} ("${name}"): quantity debe ser un entero mayor que 0.`,
    };
  }
  const unitPrice = Number(raw.unit_price);
  if (!Number.isFinite(unitPrice) || unitPrice < 0) {
    return {
      error: `${label} ("${name}"): unit_price debe ser un número mayor o igual a 0.`,
    };
  }
  const total =
    raw.total_price === undefined || raw.total_price === null
      ? Math.round(quantity * unitPrice * 100) / 100
      : Number(raw.total_price);
  if (!Number.isFinite(total) || total < 0) {
    return { error: `${label} ("${name}"): total_price inválido.` };
  }
  return {
    ...(raw.product_id !== undefined &&
      raw.product_id !== null && { product_id: Number(raw.product_id) }),
    ...(raw.product_variant_id !== undefined &&
      raw.product_variant_id !== null && {
        product_variant_id: Number(raw.product_variant_id),
      }),
    ...(raw.item_type !== undefined &&
      raw.item_type !== null && { item_type: String(raw.item_type) }),
    product_name: name,
    quantity,
    unit_price: unitPrice,
    total_price: total,
    ...(raw.tax_rate !== undefined &&
      raw.tax_rate !== null && { tax_rate: Number(raw.tax_rate) }),
    ...(raw.description ? { description: String(raw.description) } : {}),
    // Hotfix G — la nota del renglón llega al KDS, la comanda y producción.
    // A blank string clears the line's note on update; omitted keeps it.
    ...(typeof raw.notes === 'string' ? { notes: raw.notes.trim() } : {}),
    ...(raw.variant_sku ? { variant_sku: String(raw.variant_sku) } : {}),
    ...(raw.variant_attributes
      ? { variant_attributes: String(raw.variant_attributes) }
      : {}),
  };
}

function formatShortfalls(short: InsufficientStockItem[]): string {
  return short
    .map(
      (item) =>
        `${item.product_name}: pide ${item.requested}, hay ${item.available} disponibles`,
    )
    .join('; ');
}

/**
 * Disponibilidad de métodos de reembolso con las reglas documentadas en
 * `RefundMethodsService.getAvailableMethods` (ese servicio no lo exporta
 * `OrderFlowModule`, pero el `findOne` ya trae pagos y cliente, que es todo
 * lo que las reglas miran). La cuenta bancaria destino se elige al aplicar.
 */
function resolveRefundMethodAvailability(order: any): Array<{
  value: string;
  label: string;
  available: boolean;
  reason_unavailable?: string;
}> {
  const activePayments = (order.payments ?? []).filter((payment: any) =>
    ['succeeded', 'pending', 'partially_refunded'].includes(payment.state),
  );
  const hasPayments = activePayments.length > 0;
  // QUI-1287: misma regla que `RefundMethodsService` para abonos en línea.
  const onlineBlocked = hasApprovedOnlineCreditPayment(activePayments);
  const hasCustomer = !!order.customer_id;
  return [
    {
      value: 'original_payment',
      label: 'Pago original',
      available: hasPayments && !onlineBlocked,
      ...(onlineBlocked
        ? {
            reason_unavailable:
              'La venta tiene un pago en línea que no se puede devolver por aquí. Elige efectivo, transferencia o billetera',
          }
        : hasPayments
          ? {}
          : { reason_unavailable: 'La orden no tiene pagos registrados' }),
    },
    { value: 'cash', label: 'Efectivo', available: true },
    { value: 'bank_transfer', label: 'Transferencia', available: true },
    {
      value: 'store_credit',
      label: 'Billetera del cliente',
      available: hasCustomer,
      ...(hasCustomer
        ? {}
        : {
            reason_unavailable:
              'La orden no tiene un cliente asociado para recibir el saldo a favor',
          }),
    },
  ];
}

/**
 * QUI-1300 — normaliza los parámetros de propina de `preview_refund` / `refund_order`
 * al contrato del `CreateRefundDto` (`tip_mode` + `tip_amount` + `include_tip`
 * para compatibilidad). Por defecto devuelve la propina pendiente completa (`full`).
 */
function resolveToolRefundTipFields(
  args: Record<string, any>,
):
  | {
      include_tip: boolean;
      tip_mode: RefundTipMode;
      tip_amount?: number;
    }
  | { error: string } {
  const rawMode = validateEnum(args.tip_mode, REFUND_TIP_MODES, 'tip_mode');
  if (isError(rawMode)) return rawMode;

  const hasAmount = args.tip_amount !== undefined && args.tip_amount !== null && args.tip_amount !== '';
  let parsedAmount: number | undefined;
  if (hasAmount) {
    parsedAmount = Number(args.tip_amount);
    if (!Number.isFinite(parsedAmount)) {
      return { error: `tip_amount inválido: "${args.tip_amount}". Debe ser un número en pesos enteros.` };
    }
  }

  const tip_mode: RefundTipMode =
    rawMode ??
    (hasAmount
      ? 'amount'
      : args.include_tip === false
        ? 'none'
        : 'full');

  return {
    include_tip: tip_mode !== 'none',
    tip_mode,
    ...(tip_mode === 'amount' && parsedAmount !== undefined
      ? { tip_amount: parsedAmount }
      : {}),
  };
}

function methodAvailabilityError(
  order: any,
  method: string,
): { error: string; next_step: string } | null {
  const option = resolveRefundMethodAvailability(order).find(
    (candidate) => candidate.value === method,
  );
  if (option && !option.available) {
    return {
      error: `El método "${method}" no está disponible para esta orden: ${option.reason_unavailable ?? 'no aplica'}.`,
      next_step:
        'Llama preview_refund para ver los métodos disponibles y elige uno de ellos.',
    };
  }
  return null;
}

const VOIDED_PAYMENT_NEXT_STEP =
  'Explícale esto a la persona y, solo si confirma, repite con confirm_voided_payment: true.';

/** QUI-1359 — Wompi ya anuló un pago de la venta y el dinero saldría por otro medio. */
function voidedPaymentNotice(calc: any, method: unknown): string | null {
  return calc?.voided_payment && method !== 'original_payment'
    ? String(calc.voided_payment.message)
    : null;
}

/** Lo guardado en la orden, tal como lo muestra su pantalla. */
function savedOrder(order: any) {
  return {
    numero: order.order_number ?? null,
    estado: String(order.state),
    total: num(order.grand_total),
    pagado: num(order.total_paid),
    saldo_pendiente: orderBalanceDue(order),
  };
}

/** Guía y transportadora: `shipOrder` las guarda como JSON en `internal_notes`. */
function savedTracking(order: any) {
  let saved: any;
  try {
    saved = JSON.parse(order.internal_notes)?._flow_metadata;
  } catch {
    // Notas en texto libre: no hay guía guardada.
  }
  return {
    guia: saved?.tracking_number ?? null,
    transportadora: saved?.carrier ?? null,
  };
}

function savedLines(order: any): string {
  return summarizeItems(
    (order.order_items ?? []).filter((line: any) => !line.cancelled_at),
  );
}

/**
 * `done` solo si el estado leído es uno de los esperados. Si no se pudo releer
 * queda la nota de `readBack`; si quedó en otro estado, se dice cuál. `nota` es
 * para Vex; `summary`, para la persona: es lo que muestra un plan de varios pasos.
 */
function stateNote(
  check: ReadBack<{ estado: string }>,
  expected: readonly string[],
  done: string,
): { nota: string; summary?: string } {
  if (!check.verificado) return { nota: check.nota };
  const { estado } = check.quedo;
  if (expected.includes(estado)) return { nota: done };
  const label = (state: string) => ORDER_STATE_LABELS[state] ?? state;
  return {
    nota: `Ojo: la orden quedó en «${estado}», no en «${expected[0]}». Dilo así; no digas que quedó hecho ni lo repitas sin mirar antes get_order.`,
    summary: `Ojo: la orden quedó en «${label(estado)}», no en «${label(expected[0])}».`,
  };
}

/**
 * `payOrder` solo respeta `amount` al registrar el pago de una orden pendiente
 * de pago, de contado; en las demás cobra el saldo completo sin avisar. Un
 * abono que no se va a respetar se rechaza aquí, antes de mover dinero. A
 * crédito el abono sí existe: se recibe en Cartera.
 */
function partialPaymentBlock(order: any, dto: PayOrderDto, balance: number) {
  const cents = (value: number) => Math.round(value * 100);
  if (dto.amount == null || cents(dto.amount) >= cents(balance)) return null;
  if (dto.payment_type === PaymentType.DIRECT && requiresPaymentRegistration(order)) {
    return null;
  }
  const { code } = ErrorCodes.PAY_PARTIAL_NOT_ALLOWED_001;
  return {
    code,
    message: TOOL_ERROR_MESSAGES_ES[code],
    next_step: order.payment_form === '2'
      ? 'No se cobró nada. Es una venta a crédito: busca su cuenta con list_receivables y propón el abono con collect_receivable.'
      : `No se cobró nada. Di que esta orden no admite abonos y pregunta si cobra el saldo completo (${balance}); si acepta, propón el cobro sin amount.`,
  };
}

export function createOrdersTools(deps: OrdersToolDeps): RegisteredTool[] {
  const {
    ordersService,
    dispatchNotesService,
    sessionsService,
    orderFlowService,
    dispatchTickets,
    refundFlowService,
    stockValidatorService,
    ordersBulkService,
    adjustmentsService,
    returnDecisionService,
  } = deps;

  /** Relee la orden con la misma lectura de su pantalla. */
  const readOrderBack = <R>(orderId: number, project: (order: any) => R) =>
    readBack(() => ordersService.findOne(orderId), project, 'get_order');

  /**
   * Lo que `payOrder` va a cobrar: el saldo menos el anticipo retenido de la
   * atención, con la misma lectura que usa el cobro (y sus mismos rechazos).
   */
  async function chargeableBalance(orderId: number, order: any) {
    const deposit =
      order.service_session_id != null
        ? await orderFlowService.previewServiceSessionHeldDeposit(orderId)
        : 0;
    return { deposit, balance: num(Math.max(orderBalanceDue(order) - deposit, 0)) };
  }

  /**
   * A code tells Vex "nothing was applied", so it needs two proofs: the service
   * refused (4xx) and the order, read again, is as it was before the call.
   * `payOrder` or a refund can also refuse after writing part of it; without
   * the code the write stays unknown and Vex checks instead of repeating it.
   */
  async function refusalCode(
    error: unknown,
    orderId: number,
    before: string | undefined,
  ): Promise<{ error_code?: string }> {
    const { error_code } = toolFailure(error, 'orders');
    if (!error_code) return {};
    // The service was never called.
    if (before === undefined) return { error_code };
    const after = await ordersService.findOne(orderId).catch(() => null);
    return after && orderFootprint(after) === before ? { error_code } : {};
  }

  /**
   * Renglones que el reembolso devolvería al inventario (o daría de baja) y no
   * lo manejan. No cuentan los platos de cocina, que devuelven o pierden sus
   * insumos, ni los servicios, que no tienen nada que devolver.
   */
  function refundControl(order: any, calcItems: any[]) {
    const moving = new Set(
      (calcItems ?? [])
        .filter((item) => item.inventory_action !== 'no_return')
        .map((item) => Number(item.order_item_id)),
    );
    return planStockControl(
      adjustmentsService,
      (order?.order_items ?? []).filter(
        (line: any) =>
          moving.has(Number(line.id)) &&
          line.products?.product_type !== 'service' &&
          !(
            line.products?.product_type === 'prepared' && line.skip_kds !== true
          ),
      ),
    );
  }

  const noStore = (what: string) =>
    JSON.stringify({
      error: `Sin tienda en contexto: ${what} está acotado por tienda.`,
    });

  return withReadMany([
    // ─── find_order ──────────────────────────────────────────────────
    {
      name: 'find_order',
      version: '1',
      domain: 'orders',
      readOnly: true,
      description:
        'Localiza una orden por lo que dice la persona: el número («la ORD2608030012»), un trozo de él o el nombre o correo del cliente. Úsala para «busca el pedido de Marcela Ríos» o «la orden que termina en 12». No la uses para listar por estado, fecha o canal (list_orders) ni para ver el detalle (get_order). No tiene requisitos; las órdenes de invitado no aparecen por nombre. Devuelve las candidatas con su order_id, estado, total y saldo, y si hay más; es el primer paso de cualquier flujo sobre una orden. Si hay varias, muéstralas en vez de adivinar. Ejemplo: query "Marcela".',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Número de orden, fragmento del número, nombre del cliente o su correo. No acepta descripciones libres del pedido.',
          },
          state: {
            type: 'string',
            enum: ORDER_STATES,
            description:
              'Restringe la búsqueda a un estado. Útil para desempatar cuando un cliente tiene varias órdenes.',
          },
          limit: {
            type: 'number',
            description: 'Máximo de candidatas. Por defecto 5, máximo 20.',
          },
        },
        required: ['query'],
      },
      requiredPermissions: ['store:orders:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la búsqueda de órdenes');

        const search = String(args.query ?? '').trim();
        if (!search) {
          return JSON.stringify({
            error: 'Falta qué buscar.',
            next_step:
              'Pregunta el número de orden o el nombre del cliente; para listar por filtros usa list_orders.',
          });
        }

        const state = validateEnum(args.state, ORDER_STATES, 'state');
        if (isError(state)) return JSON.stringify(state);

        const limit = clamp(args.limit, 5, 20);

        try {
          const query: OrderQueryDto = {
            page: 1,
            limit,
            search,
            ...(state && { status: state }),
          };
          const result = await ordersService.findAll(query);

          const candidatas = result.data.map((o: any) => compactOrder(o));

          // "La orden 412" suele ser el id interno, que `search` no mira: solo
          // compara contra order_number y contra los datos del cliente. Sin este
          // rescate el flujo se corta justo en el paso de entrada.
          if (/^\d+$/.test(search)) {
            const byId =
              await ordersService.findOrderByIdForAgent(Number(search));
            if (byId && !candidatas.some((c) => c.order_id === byId.id)) {
              candidatas.unshift(compactOrder(byId));
            }
          }

          if (!candidatas.length) {
            return JSON.stringify({
              busqueda: search,
              encontradas: 0,
              candidatas: [],
              nota: 'Ninguna orden coincide. La búsqueda cubre el número de orden y el nombre/correo del cliente registrado; las órdenes de invitado no se encuentran por nombre. Prueba con el número de orden o usa list_orders con un rango de fechas.',
            });
          }

          return JSON.stringify({
            busqueda: search,
            encontradas: candidatas.length,
            total_coincidencias: result.pagination.total,
            hay_mas: result.pagination.total > candidatas.length,
            resolucion:
              candidatas.length === 1
                ? 'Coincidencia única: puedes usar su order_id directamente.'
                : 'Varias coincidencias: confirma con el usuario cuál antes de actuar.',
            candidatas,
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo buscar la orden: ${describeToolError(error).message}`,
            next_step: 'Intenta con el número de orden o usa list_orders.',
          });
        }
      },
    },

    // ─── list_orders ─────────────────────────────────────────────────
    {
      name: 'list_orders',
      version: '1',
      domain: 'orders',
      readOnly: true,
      description:
        'Lista las órdenes de la tienda por estado, canal, cliente o fechas. Úsala para «qué órdenes tengo pendientes» o «las ventas de ayer». No la uses para una orden concreta por número o nombre (find_order) ni para su detalle (get_order). No tiene requisitos; para filtrar por fecha van juntas date_from y date_to, porque una sola se ignora. Devuelve filas compactas por páginas (10 por defecto, máximo 50) con el total y si hay más. Resume en vez de enumerar todo. Ejemplo: state "processing", date_from "2026-10-01", date_to "2026-10-07".',
      parameters: {
        type: 'object',
        properties: {
          state: {
            type: 'string',
            enum: ORDER_STATES,
            description: 'Filtra por estado de la orden.',
          },
          channel: {
            type: 'string',
            enum: ORDER_CHANNELS,
            description: 'Filtra por canal de venta.',
          },
          customer_id: {
            type: 'number',
            description:
              'Órdenes de un cliente concreto. Obtén el id con find_customer o find_order.',
          },
          search: {
            type: 'string',
            description:
              'Texto libre contra número de orden y nombre/correo del cliente.',
          },
          date_from: {
            type: 'string',
            description:
              'Inicio del rango YYYY-MM-DD. Debe acompañarse de date_to; por sí solo se ignora.',
          },
          date_to: {
            type: 'string',
            description:
              'Fin del rango YYYY-MM-DD. Debe acompañarse de date_from; por sí solo se ignora.',
          },
          dispatchable: {
            type: 'boolean',
            description:
              'Solo lo que está pendiente de despachar: órdenes en processing o pending_payment, con entrega a domicilio o recogida, y aún no remisionadas del todo. Es el filtro "Por enviar".',
          },
          missing_shipping_method: {
            type: 'boolean',
            description:
              'Solo órdenes vivas que necesitan envío pero todavía no tienen método de envío asignado.',
          },
          page: {
            type: 'number',
            description: 'Página, empezando en 1. Por defecto 1.',
          },
          limit: {
            type: 'number',
            description: 'Filas por página. Por defecto 10, máximo 50.',
          },
          sort_by: {
            type: 'string',
            enum: SORTABLE_COLUMNS,
            description: 'Columna de ordenamiento. Por defecto created_at.',
          },
          sort_order: {
            type: 'string',
            enum: ['asc', 'desc'],
            description: 'Dirección del orden. Por defecto desc.',
          },
        },
      },
      requiredPermissions: ['store:orders:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el listado de órdenes');

        const state = validateEnum(args.state, ORDER_STATES, 'state');
        if (isError(state)) return JSON.stringify(state);

        const channel = validateEnum(args.channel, ORDER_CHANNELS, 'channel');
        if (isError(channel)) return JSON.stringify(channel);

        const sortBy = validateEnum(args.sort_by, SORTABLE_COLUMNS, 'sort_by');
        if (isError(sortBy)) return JSON.stringify(sortBy);

        const from = args.date_from ? String(args.date_from) : undefined;
        const to = args.date_to ? String(args.date_to) : undefined;
        if ((from && !ISO_DATE.test(from)) || (to && !ISO_DATE.test(to))) {
          return JSON.stringify({
            error: `Las fechas deben venir en formato YYYY-MM-DD. Recibido: date_from="${from ?? ''}", date_to="${to ?? ''}".`,
          });
        }
        if (from && to && from > to) {
          return JSON.stringify({
            error: `El rango está invertido: date_from (${from}) es posterior a date_to (${to}).`,
          });
        }

        const page = clamp(args.page, 1, 1000);
        const limit = clamp(args.limit, 10, 50);

        try {
          const query: OrderQueryDto = {
            page,
            limit,
            ...(state && { status: state }),
            ...(channel && { channel }),
            ...(args.customer_id && { customer_id: Number(args.customer_id) }),
            ...(args.search && { search: String(args.search) }),
            ...(from && to && { date_from: from, date_to: to }),
            ...(args.dispatchable === true && { dispatchable: true }),
            ...(args.missing_shipping_method === true && {
              missing_shipping_method: true,
            }),
            ...(sortBy && {
              sort_by: sortBy,
              sort_order: args.sort_order === 'asc' ? 'asc' : 'desc',
            }),
          };
          const result = await ordersService.findAll(query);

          const data = result.data.map((o: any) => compactOrder(o));
          const { total, totalPages } = result.pagination;

          return JSON.stringify({
            paginacion: {
              total_ordenes: total,
              pagina: page,
              por_pagina: limit,
              total_paginas: totalPages,
              hay_mas: page < totalPages,
            },
            mostrando: data.length,
            ...(page < totalPages && {
              nota: `Se muestran ${data.length} de ${total} órdenes. Pide la página ${page + 1} si necesitas más, pero resume en vez de enumerar todo.`,
            }),
            ...(from && !to && {
              aviso:
                'date_from sin date_to se ignora: el filtro de fechas exige ambos extremos.',
            }),
            ...(to && !from && {
              aviso:
                'date_to sin date_from se ignora: el filtro de fechas exige ambos extremos.',
            }),
            data,
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudieron listar las órdenes: ${describeToolError(error).message}`,
            next_step: 'Quita algún filtro o busca la orden con find_order.',
          });
        }
      },
    },

    // ─── get_order ───────────────────────────────────────────────────
    {
      name: 'get_order',
      version: '1',
      domain: 'orders',
      readOnly: true,
      description:
        'Detalle completo de una orden. Úsala para «qué traía ese pedido» o «cuánto debe». No la uses para buscar la orden (find_order) ni para ver sus cambios en el tiempo (get_order_timeline). Requiere el order_id: si solo tienes el número o el cliente, usa antes find_order. Devuelve renglones con cantidades y precios (avisa si no van todos), totales (subtotal, descuento, impuesto, envío, propina), pagos y saldo, cliente, dirección, método de envío y factura electrónica si ya se emitió; el correo del cliente, solo con detail=true. Ejemplo: order_id 412.',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden, tal como lo devuelve find_order o list_orders. No es el número de orden visible.',
          },
          detail: {
            type: 'boolean',
            description: 'Incluye el correo del cliente (por defecto false).',
          },
        },
        required: ['order_id'],
      },
      requiredPermissions: ['store:orders:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el detalle de una orden');

        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
          });
        }

        try {
          const order: any = await ordersService.findOne(orderId);

          // Una IA externa sigue la lista por páginas: aquí no se le corta nada.
          const all_items: any[] = order.order_items ?? [];
          const items =
            RequestContextService.getContext()?.external_ai === true
              ? all_items
              : all_items.slice(0, MAX_DETAIL_ITEMS);
          const truncated = all_items.length - items.length;

          const shipping =
            order.addresses_orders_shipping_address_idToaddresses ??
            order.shipping_address_snapshot ??
            null;

          return JSON.stringify({
            orden: {
              order_id: order.id,
              numero: order.order_number,
              estado: order.state,
              canal: order.channel,
              tipo_entrega: order.delivery_type,
              cumplimiento_despacho: order.dispatch_fulfillment,
              moneda: order.currency ?? null,
              creada: order.created_at,
              confirmada: order.placed_at,
              completada: order.completed_at,
              notas_cliente: order.notes ?? null,
              notas_internas: order.internal_notes ?? null,
            },
            cliente: {
              customer_id: order.customer_id ?? null,
              nombre: customerName(order),
              ...(args.detail === true && {
                email: order.users?.email ?? null,
              }),
              telefono: order.users?.phone ?? null,
            },
            totales: {
              subtotal: num(order.subtotal_amount),
              descuento: num(order.discount_amount),
              impuestos: num(order.tax_amount),
              envio: num(order.shipping_cost),
              propina: num(order.tip_amount),
              total: num(order.grand_total),
              pagado: num(order.total_paid),
              saldo_pendiente: orderBalanceDue(order),
            },
            items: items.map((i: any) => ({
              product_id: i.product_id ?? null,
              producto: i.product_name,
              variante: i.variant_attributes ?? null,
              sku: i.variant_sku ?? i.products?.sku ?? null,
              cantidad: i.quantity,
              precio_unitario: num(i.unit_price),
              total_linea: num(i.total_price),
              // QUI-1501: sin la marca, la IA la reenviaría como vigente al editar.
              ...(i.cancelled_at && { cancelado: true }),
            })),
            ...(truncated > 0 && {
              items_omitidos: truncated,
              items_nota: `La orden tiene ${all_items.length} renglones; se muestran los primeros ${MAX_DETAIL_ITEMS}. Dile al usuario que hay más en vez de afirmar que estos son todos.`,
            }),
            pagos: (order.payments ?? []).map((p: any) => ({
              payment_id: p.id,
              metodo:
                p.store_payment_method?.system_payment_method?.name ??
                p.store_payment_method?.name ??
                p.payment_method ??
                null,
              monto: num(p.amount),
              estado: p.state,
              fecha: p.created_at,
            })),
            envio: {
              metodo: order.shipping_method?.name ?? null,
              tipo: order.shipping_method?.type ?? null,
              zona: order.shipping_rate?.shipping_zone?.display_name ?? null,
              direccion: shipping
                ? {
                    linea: shipping.address_line1 ?? shipping.address_line_1 ?? null,
                    ciudad: shipping.city ?? null,
                    departamento: shipping.state ?? shipping.department ?? null,
                    pais: shipping.country ?? null,
                  }
                : null,
            },
            factura_electronica: order.invoices?.[0]
              ? {
                  numero: order.invoices[0].invoice_number,
                  cufe: order.invoices[0].cufe,
                  nota: 'Factura ACEPTADA por la DIAN.',
                }
              : null,
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se encontró la orden ${orderId} en esta tienda, o no se pudo leer: ${describeToolError(error).message}`,
            next_step: 'Busca la orden con find_order y usa el order_id que devuelve.',
          });
        }
      },
    },

    // ─── get_cash_session_status ─────────────────────────────────────
    {
      name: 'get_cash_session_status',
      version: '1',
      domain: 'orders',
      readOnly: true,
      description:
        'Estado de la caja: si hay turno abierto, quién lo abrió, con qué base y cuánto efectivo debería haber. Úsala para «¿hay caja abierta?», «cuánto llevamos hoy» o antes de record_cash_movement y close_cash_session. No la uses para analizar un cierre ya hecho (get_cash_session_close_report) ni para el historial de turnos (list_cash_sessions). No tiene requisitos; con cierre de caja ciego no se entrega el arqueo de una caja sin cerrar. Devuelve el turno y, si se puede, el arqueo: ventas por método, entradas, salidas, devoluciones y efectivo esperado, que es la cifra oficial: no la recalcules. Con view=open_session devuelve en session solo la caja abierta más reciente de la tienda, o null, sin arqueo.',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['me', 'store'],
            description:
              'me (por defecto) mira solo la sesión del usuario actual; store mira todas las sesiones abiertas de la tienda, sin importar quién las abrió.',
          },
          session_id: {
            type: 'number',
            description:
              'Consulta una sesión concreta, incluso ya cerrada. Ignora scope.',
          },
          view: {
            type: 'string',
            enum: ['summary', 'open_session'],
            description:
              'summary (por defecto): turno y arqueo. open_session: solo la caja abierta, sin cifras del turno.',
          },
          user_id: {
            type: 'number',
            description: 'Con open_session: solo la abierta por este usuario.',
          },
          detail: {
            type: 'boolean',
            description:
              'Con open_session: trae la sesión completa (por defecto false).',
          },
        },
      },
      requiredPermissions: ['store:cash_registers:read'],
      // Vocabulario coloquial del arqueo: el nombre de la tool está en inglés y
      // el router B es léxico (ver CASH_ANALYSIS_SYNONYMS en cash-register.tools).
      discovery: {
        synonyms: [
          'arqueo de caja',
          'cuadre de caja',
          'descuadre de caja',
          'la caja no me dio',
          'faltante de caja',
          'sobrante de caja',
          'cuanto efectivo hay en caja',
        ],
        dependencies: ['get_cash_session_close_report'],
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el estado de caja');

        const scope = args.scope === 'store' ? 'store' : 'me';

        // QUI-1171 — «Cierre de caja ciego»: el arqueo de una caja no cerrada
        // (esperado, ventas, movimientos) no se entrega. Falla cerrado si el
        // ajuste no se puede leer.
        const blindCloseActive = async (): Promise<boolean> => {
          try {
            return await sessionsService.isBlindClose();
          } catch {
            return true;
          }
        };

        const summarize = async (
          sessionId: number,
          status: string,
        ): Promise<Record<string, unknown>> => {
          if (status !== 'closed' && (await blindCloseActive())) {
            return {
              no_disponible: BLIND_CLOSE_STATUS_MESSAGE,
              nota: 'No estimes ni reconstruyas el esperado, las ventas ni los movimientos con otras lecturas.',
            };
          }
          const s = await sessionsService.getCashSummary(sessionId);
          return {
            base_apertura: num(s.opening),
            ventas_totales: num(s.sales_total),
            ventas_cantidad: s.sales_count,
            ventas_por_metodo: s.sales_by_method.map((m) => ({
              metodo: m.method,
              cantidad: m.count,
              total: num(m.total),
            })),
            ventas_en_efectivo: num(s.cash_sales),
            entradas_efectivo: num(s.cash_in),
            salidas_efectivo: num(s.cash_out),
            devoluciones_efectivo: num(s.cash_refunds),
            efectivo_esperado: num(s.expected_cash_total),
            no_efectivo: num(s.non_cash_total),
          };
        };

        const describeSession = (s: any) => ({
          session_id: s.id,
          caja: s.register?.name ?? `Caja #${s.cash_register_id}`,
          cash_register_id: s.cash_register_id,
          estado: s.status,
          abierta_por: s.opened_by_user
            ? [s.opened_by_user.first_name, s.opened_by_user.last_name]
                .filter(Boolean)
                .join(' ')
            : null,
          abierta_en: s.opened_at,
          cerrada_en: s.closed_at ?? null,
          base_apertura: num(s.opening_amount),
        });

        try {
          if (args.session_id !== undefined && args.session_id !== null) {
            const sessionId = Number(args.session_id);
            if (!Number.isFinite(sessionId) || sessionId < 1) {
              return JSON.stringify({
                error: `session_id inválido: "${args.session_id}".`,
              });
            }
            const session: any = await sessionsService.findOne(sessionId);
            const arqueo = await summarize(sessionId, session.status);
            return JSON.stringify({
              alcance: 'sesión específica',
              sesion: describeSession(session),
              ...('no_disponible' in arqueo
                ? {}
                : { movimientos_registrados: session.movements?.length ?? 0 }),
              arqueo,
            });
          }

          if (scope === 'store') {
            const abiertas = await sessionsService.findAll({
              status: 'open',
              page: 1,
              limit: 10,
            });

            if (!abiertas.data.length) {
              return JSON.stringify({
                alcance: 'tienda',
                hay_caja_abierta: false,
                sesiones_abiertas: 0,
                nota: 'Ninguna caja de la tienda tiene turno abierto. Cualquier cobro por POS exigirá abrir caja primero.',
              });
            }

            const sesiones = abiertas.data.map((s: any) => describeSession(s));

            return JSON.stringify({
              alcance: 'tienda',
              hay_caja_abierta: true,
              sesiones_abiertas: abiertas.meta.total,
              mostrando: sesiones.length,
              sesiones,
              // Con una sola sesión abierta la pregunta "¿cuánto hay en caja?"
              // tiene una respuesta inequívoca; con varias hay que preguntar.
              ...(sesiones.length === 1
                ? {
                    arqueo: await summarize(
                      sesiones[0].session_id,
                      sesiones[0].estado,
                    ),
                  }
                : {
                    nota: 'Hay más de una caja abierta. Pídele al usuario cuál le interesa y vuelve a llamar con session_id para ver su arqueo.',
                  }),
            });
          }

          const activa: any = await sessionsService.getActiveSession(
            context.user_id,
          );

          if (!activa) {
            const enTienda = await sessionsService.countOpenSessions();
            return JSON.stringify({
              alcance: 'usuario actual',
              hay_caja_abierta: false,
              nota: 'El usuario no tiene ningún turno de caja abierto a su nombre.',
              otras_cajas_abiertas_en_tienda: enTienda.count,
              ...(enTienda.count > 0 && {
                cajas: enTienda.registers,
                sugerencia:
                  'Otro operador sí tiene caja abierta. Usa scope="store" si la pregunta era por la tienda y no por el usuario.',
              }),
            });
          }

          return JSON.stringify({
            alcance: 'usuario actual',
            hay_caja_abierta: true,
            sesion: describeSession(activa),
            arqueo: await summarize(activa.id, activa.status),
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo leer el estado de caja: ${describeToolError(error).message}`,
            next_step: 'Mira las cajas y sus turnos con list_cash_sessions.',
          });
        }
      },
    },

    // ─── get_dispatch_status ─────────────────────────────────────────
    {
      name: 'get_dispatch_status',
      version: '1',
      domain: 'orders',
      readOnly: true,
      description:
        'En qué va el despacho de una orden. Úsala para «ya se despachó ese pedido» o «qué falta por enviar». No la uses para despachar (ship_order) ni para listar remisiones de toda la tienda (list_dispatch_notes). Requiere el order_id (de find_order). Devuelve cada remisión con su estado (las anuladas no cuentan) y, renglón por renglón, cuántas unidades ya salieron y cuántas faltan.',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden, tal como lo devuelve find_order o list_orders.',
          },
        },
        required: ['order_id'],
      },
      requiredPermissions: ['store:dispatch_notes:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el estado de despacho');

        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
          });
        }

        try {
          const order = await ordersService.findDispatchStatusForAgent(orderId);

          if (!order) {
            return JSON.stringify({
              error: `No existe la orden ${orderId} en esta tienda.`,
            });
          }

          const notas = await dispatchNotesService.getByOrder(orderId);

          // Unidades ya remisionadas por renglón de la orden.
          const despachadoPorItem = new Map<number, number>();
          for (const nota of notas as any[]) {
            for (const item of nota.dispatch_note_items ?? []) {
              if (item.sales_order_item_id === null || item.sales_order_item_id === undefined) {
                continue;
              }
              despachadoPorItem.set(
                item.sales_order_item_id,
                (despachadoPorItem.get(item.sales_order_item_id) ?? 0) +
                  qty(item.dispatched_quantity),
              );
            }
          }

          const renglones = order.order_items.map((i) => {
            const despachadas = despachadoPorItem.get(i.id) ?? 0;
            return {
              producto: i.product_name,
              pedidas: i.quantity,
              remisionadas: despachadas,
              pendientes: Math.max(i.quantity - despachadas, 0),
            };
          });

          const pedidas = renglones.reduce((a, r) => a + r.pedidas, 0);
          const remisionadas = renglones.reduce((a, r) => a + r.remisionadas, 0);
          const pendientes = renglones.filter((r) => r.pendientes > 0);

          return JSON.stringify({
            orden: {
              order_id: order.id,
              numero: order.order_number,
              estado: order.state,
              tipo_entrega: order.delivery_type,
              creada: order.created_at,
            },
            cumplimiento: order.dispatch_fulfillment,
            cumplimiento_nota:
              'none = sin remisionar, partial = remisionada a medias, full = totalmente remisionada.',
            unidades: {
              pedidas,
              remisionadas,
              pendientes: Math.max(pedidas - remisionadas, 0),
            },
            remisiones: (notas as any[]).map((n) => ({
              dispatch_note_id: n.id,
              numero: n.dispatch_number,
              estado: n.status,
              emitida: n.emission_date,
              entregada: n.delivered_at ?? n.actual_delivery_date ?? null,
              renglones: n.dispatch_note_items?.length ?? 0,
            })),
            remisiones_nota:
              notas.length === 0
                ? 'La orden no tiene ninguna remisión viva. Si el tipo de entrega es direct_delivery o dine_in, es lo normal: se entrega en sitio y nunca genera remisión.'
                : 'Las remisiones anuladas quedan excluidas: no consumen unidades pendientes.',
            renglones_pendientes: pendientes.slice(0, 20),
            ...(pendientes.length > 20 && {
              renglones_pendientes_omitidos: pendientes.length - 20,
            }),
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo leer el estado de despacho: ${describeToolError(error).message}`,
            next_step: 'Confirma la orden con find_order o mira get_order.',
          });
        }
      },
    },

    // ─── O-19 create_order ─────────────────────────────────────────────
    {
      name: 'create_order',
      version: '1',
      domain: 'orders',
      description:
        'Crea una orden de venta nueva con sus renglones, sin cobrarla. Úsala para «anota un pedido de 2 cafés para Marta». No la uses para cobrar en el acto (create_pos_payment) ni para cambiar una orden ya creada (manage_order_items). Requiere al menos un renglón y stock: la tienda por defecto no vende sin existencias, confírmalas antes con get_stock_levels o get_product; los platos preparados con variantes exigen la variante. Si nombra un cliente, sácale el customer_id con find_customer; sin cliente queda como venta de mostrador. Devuelve la orden creada con su número y total. Ejemplo: items con product_name "Café", quantity 2, unit_price 4000.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: {
            type: 'number',
            description:
              'Cliente dueño de la orden. Obténlo con find_customer. Opcional.',
          },
          customer_alias: {
            type: 'string',
            description:
              'Nombre libre del comprador cuando no es un cliente registrado.',
          },
          channel: {
            type: 'string',
            enum: ORDER_CHANNELS,
            description: 'Canal de venta. Por defecto el que use el servicio.',
          },
          delivery_type: {
            type: 'string',
            description:
              'Tipo de entrega (delivery, pickup, direct_delivery, dine_in). Opcional.',
          },
          notes: {
            type: 'string',
            description: 'Notas del cliente para la orden. Opcional.',
          },
          items: {
            type: 'array',
            minItems: 1,
            description:
              'Renglones de la orden, mínimo 1. En productos con variantes incluye product_variant_id.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                product_variant_id: { type: 'number' },
                item_type: { type: 'string', enum: ORDER_ITEM_TYPES },
                product_name: {
                  type: 'string',
                  description: 'Nombre del producto tal como lo verá el cliente.',
                },
                quantity: { type: 'number' },
                unit_price: { type: 'number' },
                total_price: {
                  type: 'number',
                  description:
                    'Opcional: si no viene se calcula quantity × unit_price.',
                },
                tax_rate: {
                  type: 'number',
                  description:
                    'Tasa como FRACCIÓN: 0.19 es 19%. Opcional.',
                },
                description: { type: 'string' },
                notes: {
                  type: 'string',
                  description:
                    'Nota del renglón para cocina/producción (p. ej. "sin cebolla"). Opcional.',
                },
                variant_sku: { type: 'string' },
                variant_attributes: { type: 'string' },
              },
              required: ['product_name', 'quantity', 'unit_price'],
            },
          },
        },
        required: ['items'],
      },
      requiredPermissions: ['store:orders:create'],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        const target = 'Nueva orden';
        if (!context.store_id) {
          return {
            status: 'error',
            target,
            changes: [],
            message: 'Sin tienda en contexto: la creación de órdenes está acotada por tienda.',
          };
        }
        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) {
          return {
            status: 'error',
            target,
            changes: [],
            message: 'La orden necesita al menos 1 renglón en items.',
          };
        }
        const normalized: Record<string, unknown>[] = [];
        for (let index = 0; index < rawItems.length; index += 1) {
          const item = normalizeOrderItem(rawItems[index], index);
          if (isError(item)) {
            return { status: 'error', target, changes: [], message: item.error };
          }
          normalized.push(item);
        }
        const subtotal =
          Math.round(
            normalized.reduce(
              (sum, item) => sum + Number(item.total_price ?? 0),
              0,
            ) * 100,
          ) / 100;
        const validated = toValidatedDto(CreateOrderDto, {
          ...(args.customer_id !== undefined &&
            args.customer_id !== null && {
              customer_id: Number(args.customer_id),
            }),
          ...(args.customer_alias ? { customer_alias: String(args.customer_alias) } : {}),
          ...(args.channel ? { channel: String(args.channel) } : {}),
          ...(args.delivery_type
            ? { delivery_type: String(args.delivery_type) }
            : {}),
          ...(args.notes ? { notes: String(args.notes) } : {}),
          subtotal,
          // La tool no acepta impuestos/envío/descuento propios: el total
          // parte del subtotal y el service recalcula lo suyo.
          total_amount: subtotal,
          items: normalized,
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target,
            changes: [],
            message: validated.message,
          };
        }
        let short: InsufficientStockItem[] = [];
        try {
          short = await stockValidatorService.findInsufficientLines(
            toStockLines(normalized),
            { kind: 'product' },
          );
        } catch (error: any) {
          return {
            status: 'error',
            target,
            changes: [],
            message: `No se pudo validar el stock: ${describeToolError(error).message}`,
          };
        }
        if (short.length) {
          return {
            status: 'error',
            target: `Nueva orden: ${summarizeItems(normalized)}`,
            changes: [],
            message:
              `Sin stock suficiente y la tienda no permite sobreventa: ${formatShortfalls(short)}. ` +
              'Ajusta las cantidades o consulta get_stock_levels para ver el disponible real.',
          };
        }
        return {
          status: 'ok',
          target: `Nueva orden: ${summarizeItems(normalized)}`,
          changes: [
            {
              field: 'items',
              label: 'Renglones',
              from: null,
              to: summarizeItems(normalized),
            },
            { field: 'subtotal', label: 'Subtotal', from: null, to: subtotal },
            {
              field: 'cliente',
              label: 'Cliente',
              from: null,
              to:
                args.customer_id ??
                args.customer_alias ??
                'Mostrador (sin cliente)',
            },
            ...(args.channel
              ? [
                  {
                    field: 'canal',
                    label: 'Canal',
                    from: null,
                    to: String(args.channel),
                  },
                ]
              : []),
          ],
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la creación de órdenes');
        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) {
          return JSON.stringify({
            error: 'La orden necesita al menos 1 renglón en items.',
            next_step: 'Pasa items con product_name, quantity y unit_price.',
          });
        }
        const normalized: Record<string, unknown>[] = [];
        for (let index = 0; index < rawItems.length; index += 1) {
          const item = normalizeOrderItem(rawItems[index], index);
          if (isError(item)) {
            return JSON.stringify({
              error: item.error,
              next_step: 'Corrige el renglón y vuelve a proponer la orden.',
            });
          }
          normalized.push(item);
        }
        const subtotal =
          Math.round(
            normalized.reduce(
              (sum, item) => sum + Number(item.total_price ?? 0),
              0,
            ) * 100,
          ) / 100;
        const validated = toValidatedDto(CreateOrderDto, {
          ...(args.customer_id !== undefined &&
            args.customer_id !== null && {
              customer_id: Number(args.customer_id),
            }),
          ...(args.customer_alias ? { customer_alias: String(args.customer_alias) } : {}),
          ...(args.channel ? { channel: String(args.channel) } : {}),
          ...(args.delivery_type
            ? { delivery_type: String(args.delivery_type) }
            : {}),
          ...(args.notes ? { notes: String(args.notes) } : {}),
          subtotal,
          // La tool no acepta impuestos/envío/descuento propios: el total
          // parte del subtotal y el service recalcula lo suyo.
          total_amount: subtotal,
          items: normalized,
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            next_step: 'Corrige los campos indicados y vuelve a proponer la orden.',
          });
        }
        try {
          const short = await stockValidatorService.findInsufficientLines(
            toStockLines(normalized),
            { kind: 'product' },
          );
          if (short.length) {
            return JSON.stringify({
              error: `Sin stock suficiente: ${formatShortfalls(short)}.`,
              next_step:
                'Ajusta las cantidades al disponible real (get_stock_levels) o pide al dueño activar la sobreventa en ajustes de inventario.',
            });
          }
          const created: any = await ordersService.create(
            validated.dto,
            { id: context.user_id },
            { created_by_agent: true },
          );
          const check = await readOrderBack(created.id, (order) => ({
            ...savedOrder(order),
            renglones: savedLines(order),
          }));
          return JSON.stringify({
            orden_creada: {
              order_id: created.id,
              numero: created.order_number,
            },
            ...check,
            ...(check.verificado && {
              next_step:
                'La orden quedó creada con stock reservado. Usa pay_order para cobrarla.',
            }),
          });
        } catch (error: any) {
          const info = describeToolError(error);
          if (isStockShortage(info.code)) {
            const fresh = await stockValidatorService
              .findInsufficientLines(toStockLines(normalized), {
                kind: 'product',
              })
              .catch(() => [] as InsufficientStockItem[]);
            return JSON.stringify({
              error: `Sin stock suficiente: ${fresh.length ? formatShortfalls(fresh) : info.message}.`,
              next_step:
                'Ajusta las cantidades al disponible real (get_stock_levels) o pide al dueño activar la sobreventa en ajustes de inventario.',
            });
          }
          return JSON.stringify({
            error: `No se pudo crear la orden: ${info.message}`,
            next_step:
              'Mira primero con find_order si la orden quedó creada; revisa los datos con get_product y find_customer antes de proponer otra.',
          });
        }
      },
    },

    // ─── O-20 manage_order_items ───────────────────────────────────────
    {
      name: 'manage_order_items',
      version: '1',
      domain: 'orders',
      description:
        'Reemplaza la lista completa de renglones de una orden: lo que pases en items es lo que queda. Úsala para «agrégale una gaseosa al pedido 412» o «quítale el postre». No la uses para crear una orden (create_order) ni para devolver algo ya entregado (refund_order). Requiere orden en created o draft, sin factura que la bloquee, sin abonos de crédito, sin cuenta dividida y, si es de mesa, que se pueda editar; en productos con variantes exige product_variant_id y valida stock. Parte de la lista actual leyéndola con get_order. Devuelve la orden con sus renglones nuevos.',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden. Obténlo con find_order.',
          },
          items: {
            type: 'array',
            minItems: 1,
            description:
              'Lista COMPLETA de renglones que debe tener la orden al final. Mismo formato que create_order.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                product_variant_id: { type: 'number' },
                item_type: { type: 'string', enum: ORDER_ITEM_TYPES },
                product_name: { type: 'string' },
                quantity: { type: 'number' },
                unit_price: { type: 'number' },
                total_price: { type: 'number' },
                tax_rate: { type: 'number' },
                description: { type: 'string' },
                notes: {
                  type: 'string',
                  description:
                    'Nota del renglón para cocina/producción (p. ej. "sin cebolla"). Opcional.',
                },
                variant_sku: { type: 'string' },
                variant_attributes: { type: 'string' },
              },
              required: ['product_name', 'quantity', 'unit_price'],
            },
          },
        },
        required: ['order_id', 'items'],
      },
      requiredPermissions: ['store:orders:update'],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Editar renglones',
            changes: [],
            message: 'Sin tienda en contexto: las órdenes están acotadas por tienda.',
          };
        }
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return {
            status: 'error',
            target: 'Editar renglones',
            changes: [],
            message: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
          };
        }
        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) {
          return {
            status: 'error',
            target: 'Editar renglones',
            changes: [],
            message: 'La orden necesita al menos 1 renglón en items.',
          };
        }
        const normalized: Record<string, unknown>[] = [];
        for (let index = 0; index < rawItems.length; index += 1) {
          const item = normalizeOrderItem(rawItems[index], index);
          if (isError(item)) {
            return {
              status: 'error',
              target: 'Editar renglones',
              changes: [],
              message: item.error,
            };
          }
          normalized.push(item);
        }
        const validated = toValidatedDto(UpdateOrderItemsDto, {
          items: normalized,
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Editar renglones',
            changes: [],
            message: validated.message,
          };
        }
        let order: any;
        try {
          order = await ordersService.findOne(orderId);
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Editar renglones',
            changes: [],
            message: `No se encontró la orden ${orderId} en esta tienda: ${describeToolError(error).message}`,
          };
        }
        if (order.state !== 'created' && order.state !== 'draft') {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: `La orden está en estado '${order.state}': los renglones solo se editan en 'created' o 'draft'.`,
          };
        }
        let short: InsufficientStockItem[] = [];
        try {
          short = await stockValidatorService.findInsufficientLines(
            toStockLines(normalized),
            { kind: 'product', orderId },
          );
        } catch (error: any) {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: `No se pudo validar el stock: ${describeToolError(error).message}`,
          };
        }
        if (short.length) {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message:
              `Sin stock suficiente y la tienda no permite sobreventa: ${formatShortfalls(short)}. ` +
              'Ajusta las cantidades o consulta get_stock_levels.',
          };
        }
        return {
          status: 'ok',
          target: `Orden ${order.order_number} de ${customerName(order)}: ${summarizeItems(normalized)}`,
          changes: [
            {
              field: 'items',
              label: 'Renglones (la lista se reemplaza completa)',
              from: savedLines(order),
              to: summarizeItems(normalized),
            },
          ],
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la edición de renglones');
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
            next_step: 'Obtén el order_id con find_order y reintenta.',
          });
        }
        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) {
          return JSON.stringify({
            error: 'La orden necesita al menos 1 renglón en items.',
            next_step: 'Pasa la lista completa de renglones que debe tener la orden.',
          });
        }
        const normalized: Record<string, unknown>[] = [];
        for (let index = 0; index < rawItems.length; index += 1) {
          const item = normalizeOrderItem(rawItems[index], index);
          if (isError(item)) {
            return JSON.stringify({
              error: item.error,
              next_step: 'Corrige el renglón y vuelve a proponer el cambio.',
            });
          }
          normalized.push(item);
        }
        const validated = toValidatedDto(UpdateOrderItemsDto, {
          items: normalized,
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            next_step: 'Corrige los campos indicados y vuelve a proponer el cambio.',
          });
        }
        try {
          const short = await stockValidatorService.findInsufficientLines(
            toStockLines(normalized),
            { kind: 'product', orderId },
          );
          if (short.length) {
            return JSON.stringify({
              error: `Sin stock suficiente: ${formatShortfalls(short)}.`,
              next_step:
                'Ajusta las cantidades al disponible real (get_stock_levels) o pide al dueño activar la sobreventa.',
            });
          }
          await ordersService.updateOrderItems(orderId, validated.dto, { by_agent: true });
          return JSON.stringify({
            orden_actualizada: { order_id: orderId },
            nota: 'La lista de renglones se reemplazó completa y las reservas de stock se ajustaron.',
            // Sin relectura, su nota reemplaza a la de arriba.
            ...(await readOrderBack(orderId, (order) => ({
              ...savedOrder(order),
              renglones: savedLines(order),
            }))),
          });
        } catch (error: any) {
          const info = describeToolError(error);
          if (isStockShortage(info.code)) {
            const fresh = await stockValidatorService
              .findInsufficientLines(toStockLines(normalized), {
                kind: 'product',
                orderId,
              })
              .catch(() => [] as InsufficientStockItem[]);
            return JSON.stringify({
              error: `Sin stock suficiente: ${fresh.length ? formatShortfalls(fresh) : info.message}.`,
              next_step:
                'Ajusta las cantidades al disponible real (get_stock_levels) o pide al dueño activar la sobreventa.',
            });
          }
          return JSON.stringify({
            error: `No se pudieron editar los renglones: ${info.message}`,
            next_step:
              'Lee la orden con get_order para ver su estado y renglones actuales antes de proponer otro cambio.',
          });
        }
      },
    },

    // ─── O-21 pay_order ────────────────────────────────────────────────
    {
      name: 'pay_order',
      version: '1',
      domain: 'orders',
      description:
        'Cobra una orden que ya existe y la pasa a processing. Úsala para «cóbrale a Marta su orden en efectivo». No la uses para vender y cobrar en un solo paso (create_pos_payment) ni para saber si ya se pagó (get_payment_status). Requiere que la orden no esté cerrada ni cancelada, turno de caja abierto si la tienda lo exige (get_cash_session_status), método de envío si el pedido se despacha, y stock salvo sobreventa permitida. Lee antes get_order para conocer el saldo. Devuelve total, pagado y saldo; con saldo es un pago parcial. Ejemplo: order_id 412, store_payment_method_id 3.',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden. Obténlo con find_order.',
          },
          store_payment_method_id: {
            type: 'number',
            description:
              'Método de pago de la tienda (sale de list_payment_methods).',
          },
          payment_type: {
            type: 'string',
            enum: PAYMENT_TYPES,
            description: 'direct (presencial) u online. Por defecto direct.',
          },
          amount: {
            type: 'number',
            description:
              'Monto a cobrar; si no viene se cobra el saldo total. Uno menor es un abono: solo con payment_type direct y la orden en pending_payment.',
          },
          amount_received: {
            type: 'number',
            description:
              'Efectivo recibido (para calcular el vuelto). Solo en efectivo.',
          },
          payment_reference: {
            type: 'string',
            description: 'Referencia del pago (voucher, aprobación). Opcional.',
          },
        },
        required: ['order_id', 'store_payment_method_id'],
      },
      requiredPermissions: ['store:orders:order_flow:create'],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Cobrar orden',
            changes: [],
            message: 'Sin tienda en contexto: los cobros están acotados por tienda.',
          };
        }
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return {
            status: 'error',
            target: 'Cobrar orden',
            changes: [],
            message: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
          };
        }
        const validated = toValidatedDto(PayOrderDto, {
          ...(args.store_payment_method_id !== undefined && {
            store_payment_method_id: Number(args.store_payment_method_id),
          }),
          payment_type: String(args.payment_type ?? 'direct'),
          ...(args.amount !== undefined &&
            args.amount !== null && { amount: Number(args.amount) }),
          ...(args.amount_received !== undefined &&
            args.amount_received !== null && {
              amount_received: Number(args.amount_received),
            }),
          ...(args.payment_reference
            ? { payment_reference: String(args.payment_reference) }
            : {}),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Cobrar orden',
            changes: [],
            message: validated.message,
          };
        }
        let order: any;
        try {
          order = await ordersService.findOne(orderId);
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Cobrar orden',
            changes: [],
            message: `No se encontró la orden ${orderId} en esta tienda: ${describeToolError(error).message}`,
          };
        }
        if ((TERMINAL_ORDER_STATES as readonly string[]).includes(order.state)) {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: `La orden está en estado '${order.state}': ya no acepta cobros. Revisa sus pagos con get_order.`,
          };
        }
        let charge: Awaited<ReturnType<typeof chargeableBalance>>;
        try {
          charge = await chargeableBalance(orderId, order);
        } catch (error: any) {
          const info = describeToolError(error);
          return {
            status: 'error',
            target: `Cobrar orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: info.message,
            ...(info.code && { errorCode: info.code }),
            domain: 'orders',
          };
        }
        const { balance, deposit } = charge;
        const partialBlock = partialPaymentBlock(order, validated.dto, balance);
        if (partialBlock) {
          return {
            status: 'error',
            target: `Cobrar orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: partialBlock.message,
            errorCode: partialBlock.code,
            domain: 'orders',
          };
        }
        const cashBlock = await findCashSessionBlock(
          sessionsService,
          context.user_id,
        );
        if (cashBlock) {
          return {
            status: 'error',
            target: `Cobrar orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            ...cashBlock,
            domain: 'orders',
          };
        }
        return {
          status: 'ok',
          target: `Cobrar orden ${order.order_number} de ${customerName(order)}`,
          changes: [
            {
              field: 'saldo',
              label: 'Saldo pendiente',
              from: balance,
              to: Math.max(
                balance - num(validated.dto.amount ?? balance),
                0,
              ),
            },
            {
              field: 'metodo',
              label: 'Método de pago',
              from: null,
              to: `Método #${validated.dto.store_payment_method_id} (${validated.dto.payment_type})`,
            },
          ],
          ...(deposit > 0 && {
            message: `El saldo ya descuenta el anticipo de ${deposit}.`,
          }),
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el cobro de órdenes');
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
            next_step: 'Obtén el order_id con find_order y reintenta.',
          });
        }
        const validated = toValidatedDto(PayOrderDto, {
          ...(args.store_payment_method_id !== undefined && {
            store_payment_method_id: Number(args.store_payment_method_id),
          }),
          payment_type: String(args.payment_type ?? 'direct'),
          ...(args.amount !== undefined &&
            args.amount !== null && { amount: Number(args.amount) }),
          ...(args.amount_received !== undefined &&
            args.amount_received !== null && {
              amount_received: Number(args.amount_received),
            }),
          ...(args.payment_reference
            ? { payment_reference: String(args.payment_reference) }
            : {}),
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            next_step: 'Corrige los campos indicados y vuelve a proponer el cobro.',
          });
        }
        let before: string | undefined;
        try {
          const fresh: any = await ordersService.findOne(orderId);
          if (
            (TERMINAL_ORDER_STATES as readonly string[]).includes(fresh.state)
          ) {
            return JSON.stringify({
              error: `La orden cambió a estado '${fresh.state}' y ya no acepta cobros.`,
              error_code: ErrorCodes.ORD_STATUS_001.code,
              next_step:
                'Lee la orden con get_order para ver su estado actual.',
            });
          }
          before = orderFootprint(fresh);
          const { balance } = await chargeableBalance(orderId, fresh);
          const partialBlock = partialPaymentBlock(fresh, validated.dto, balance);
          if (partialBlock) {
            return JSON.stringify({
              error: partialBlock.message,
              error_code: partialBlock.code,
              next_step: partialBlock.next_step,
            });
          }
          const paid = (await orderFlowService.payOrder(orderId, validated.dto)) as
            | { payment?: { id?: number }; awaiting_transfer?: boolean }
            | undefined;
          // Solo el cobro en línea por pasarela (Wompi, billetera) devuelve el id del pago.
          const onlineId = validated.dto.payment_type === 'online' ? paid?.payment?.id : undefined;
          // La transferencia espera al banco: el panel la sigue para sacar el ticket al validarse.
          const transfer = paid?.awaiting_transfer === true;
          const seen = new Set((fresh.payments ?? []).map((p: any) => p.id));
          let paymentId: number | undefined;
          const check = await readOrderBack(orderId, (order) => {
            paymentId = (order.payments ?? []).find((p: any) => !seen.has(p.id))?.id;
            const waiting = (order.payments ?? []).filter(
              (p: any) =>
                (!seen.has(p.id) && ['pending', 'authorized'].includes(p.state)) ||
                // QUI-1488: la transferencia que pidió el comensal ya existía y ahora espera al banco.
                isAwaitingBank(p),
            );
            return {
              ...savedOrder(order),
              ...(waiting.length && {
                cobro_por_confirmar: num(
                  waiting.reduce((sum: number, p: any) => sum + num(p.amount), 0),
                ),
              }),
            };
          });
          return JSON.stringify({
            cobro: { order_id: orderId },
            // Para que el panel saque el ticket de este cobro.
            ticket_cobro: onlineId
              ? { order_id: orderId, payment_id: onlineId, pending: true }
              : {
                  order_id: orderId,
                  payment_id: (transfer ? paid?.payment?.id : undefined) ?? paymentId,
                  ...(transfer && { awaiting_transfer: true }),
                },
            ...check,
            ...(check.verificado && {
              next_step: check.quedo.cobro_por_confirmar
                ? 'El cobro quedó PENDIENTE: el dinero todavía no está confirmado. No digas que ya se pagó ni lo cobres otra vez.'
                : check.quedo.saldo_pendiente > 0
                  ? 'Quedó un saldo pendiente: es un pago parcial.'
                  : 'La orden quedó totalmente pagada. Usa ship_order para despacharla si es a domicilio.',
            }),
            ...cautionSummary(
              check.verificado && check.quedo.cobro_por_confirmar
                ? 'El cobro quedó pendiente: el dinero todavía no está confirmado. No lo cobres otra vez.'
                : null,
            ),
          });
        } catch (error: any) {
          // El cobro quedó aunque falló un paso posterior: no se reporta como fallo.
          if (hasPaymentAppliedMark(error) || paymentWasApplied(error?.getResponse?.())) {
            return JSON.stringify({
              applied: true,
              payment_applied: true,
              cobro: { order_id: orderId },
              ticket_cobro: { order_id: orderId },
              summary: CHARGED_BUT_FAILED_SUMMARY,
              next_step: CHARGED_BUT_FAILED_NEXT_STEP,
            });
          }
          const info = describeToolError(error);
          const refusal = await refusalCode(error, orderId, before);
          if (isStockShortage(info.code)) {
            return JSON.stringify({
              error: `El cobro se bloqueó por falta de stock: ${info.message}.`,
              ...refusal,
              next_step:
                'Revisa el disponible con get_stock_levels; el cobro exige stock salvo sobreventa explícita en ajustes.',
            });
          }
          return JSON.stringify({
            error: `No se pudo cobrar la orden: ${info.message}`,
            ...refusal,
            next_step:
              toolNextStep(info.code) ??
              'Comprueba primero con get_order si quedó algún pago y la caja con get_cash_session_status antes de proponer otro cobro. Si falta el método de envío, la persona lo asigna en la orden.',
          });
        }
      },
    },

    // ─── O-22 ship_order ───────────────────────────────────────────────
    {
      name: 'ship_order',
      version: '1',
      domain: 'orders',
      description:
        'Despacha una orden y la pasa a shipped, consumiendo el stock apartado. Úsala para «despacha el pedido 412». No la uses para marcarla entregada (deliver_order_items) ni para cambiar el estado a mano (update_order_status). Requiere la orden en processing (ya cobrada), método de envío si va a domicilio y, en restaurantes, la cocina lista. Lee antes get_order y get_dispatch_status. Devuelve el número y el estado con que quedó. Ejemplo: order_id 412, tracking_number "GU-998".',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden. Obténlo con find_order.',
          },
          tracking_number: {
            type: 'string',
            description: 'Número de guía del transportador. Opcional.',
          },
          carrier: {
            type: 'string',
            description: 'Transportadora. Opcional.',
          },
          notes: { type: 'string', description: 'Notas del despacho. Opcional.' },
          shipping_method_id: {
            type: 'number',
            description:
              'Método de envío a asignar si la orden aún no tiene uno.',
          },
          shipping_rate_id: {
            type: 'number',
            description: 'Tarifa de envío. Opcional.',
          },
        },
        required: ['order_id'],
      },
      requiredPermissions: ['store:orders:order_flow:create'],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Despachar orden',
            changes: [],
            message: 'Sin tienda en contexto: los despachos están acotados por tienda.',
          };
        }
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return {
            status: 'error',
            target: 'Despachar orden',
            changes: [],
            message: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
          };
        }
        const validated = toValidatedDto(ShipOrderDto, {
          ...(args.tracking_number
            ? { tracking_number: String(args.tracking_number) }
            : {}),
          ...(args.carrier ? { carrier: String(args.carrier) } : {}),
          ...(args.notes ? { notes: String(args.notes) } : {}),
          ...(args.shipping_method_id !== undefined &&
            args.shipping_method_id !== null && {
              shipping_method_id: Number(args.shipping_method_id),
            }),
          ...(args.shipping_rate_id !== undefined &&
            args.shipping_rate_id !== null && {
              shipping_rate_id: Number(args.shipping_rate_id),
            }),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Despachar orden',
            changes: [],
            message: validated.message,
          };
        }
        let order: any;
        try {
          order = await ordersService.findOne(orderId);
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Despachar orden',
            changes: [],
            message: `No se encontró la orden ${orderId} en esta tienda: ${describeToolError(error).message}`,
          };
        }
        if (order.state !== 'processing') {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: `La orden está en estado '${order.state}': solo se despacha desde 'processing' (la orden debe estar cobrada primero).`,
          };
        }
        const needsMethod =
          !order.shipping_method_id &&
          !validated.dto.shipping_method_id &&
          order.delivery_type !== 'direct_delivery';
        return {
          status: needsMethod ? 'warning' : 'ok',
          target: `Despachar orden ${order.order_number} de ${customerName(order)}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: 'processing',
              to: 'shipped',
            },
            ...(args.tracking_number
              ? [
                  {
                    field: 'guia',
                    label: 'Guía',
                    from: null,
                    to: String(args.tracking_number),
                  },
                ]
              : []),
          ],
          ...(needsMethod
            ? {
                message:
                  'La orden necesita despacho y no tiene método de envío asignado: el despacho será rechazado salvo que pases shipping_method_id (los métodos se ven con list_shipping_config).',
              }
            : {}),
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el despacho de órdenes');
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
            next_step: 'Obtén el order_id con find_order y reintenta.',
          });
        }
        const validated = toValidatedDto(ShipOrderDto, {
          ...(args.tracking_number
            ? { tracking_number: String(args.tracking_number) }
            : {}),
          ...(args.carrier ? { carrier: String(args.carrier) } : {}),
          ...(args.notes ? { notes: String(args.notes) } : {}),
          ...(args.shipping_method_id !== undefined &&
            args.shipping_method_id !== null && {
              shipping_method_id: Number(args.shipping_method_id),
            }),
          ...(args.shipping_rate_id !== undefined &&
            args.shipping_rate_id !== null && {
              shipping_rate_id: Number(args.shipping_rate_id),
            }),
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            next_step: 'Corrige los campos indicados y vuelve a proponer el despacho.',
          });
        }
        let before: string | undefined;
        try {
          const fresh: any = await ordersService.findOne(orderId);
          if (fresh.state !== 'processing') {
            return JSON.stringify({
              error: `La orden cambió a estado '${fresh.state}': solo se despacha desde 'processing'.`,
              error_code: ErrorCodes.ORD_STATUS_001.code,
              next_step:
                'Lee la orden con get_order para ver su estado actual.',
            });
          }
          before = orderFootprint(fresh);
          await orderFlowService.shipOrder(orderId, validated.dto);
          // Sin pantalla que lo imprima: lo encola el servidor. Nunca lanza.
          const tickets = await dispatchTickets.printShipped(orderId);
          const check = await readOrderBack(orderId, (order) => ({
            numero: order.order_number,
            estado: String(order.state),
            metodo_envio: order.shipping_method?.name ?? null,
            ...(!!(validated.dto.tracking_number || validated.dto.carrier) &&
              savedTracking(order)),
          }));
          return JSON.stringify({
            despacho: { order_id: orderId },
            ...check,
            ...stateNote(
              check,
              ['shipped', 'delivered', 'finished'],
              'La orden quedó despachada y sus reservas de stock se consumieron.',
            ),
            ...unprintedTicketsNotice(tickets, 'La orden quedó despachada'),
          });
        } catch (error: any) {
          const info = describeToolError(error);
          const refusal = await refusalCode(error, orderId, before);
          return JSON.stringify({
            error: `No se pudo despachar la orden: ${info.message}`,
            ...refusal,
            next_step:
              toolNextStep(info.code) ??
              'Verifica con get_order y get_dispatch_status (estado, método de envío, cocina lista) antes de proponer otro despacho.',
          });
        }
      },
    },

    // ─── O-24 cancel_order ─────────────────────────────────────────────
    {
      name: 'cancel_order',
      version: '1',
      domain: 'orders',
      description:
        'Cancela una orden viva: libera el stock apartado (sin tocar el físico) y devuelve el dinero según lo pagado. Úsala para «cancela el pedido 412, el cliente se arrepintió». No la uses para devolver productos ya entregados (refund_order) ni para otros cambios de estado (update_order_status). Requiere un motivo, que la orden no sea la cuenta de una mesa abierta ni esté dividida, y caja abierta si hay que devolver efectivo. Lee antes get_order para ver estado, pagos y renglones. Devuelve el estado y los avisos de lo que no salió. Ejemplo: order_id 412, reason "Cliente desistió".',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden. Obténlo con find_order.',
          },
          reason: {
            type: 'string',
            description:
              'Motivo de la cancelación, mínimo 3 caracteres. Obligatorio.',
          },
          kitchenDisposition: {
            type: 'string',
            enum: ['reuse', 'waste'],
            description:
              'Qué hacer con lo que ya salió de cocina: reuse (reutilizar) o waste (desechar). Solo restaurante.',
          },
        },
        required: ['order_id', 'reason'],
      },
      requiredPermissions: ['store:orders:order_flow:create'],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Cancelar orden',
            changes: [],
            message: 'Sin tienda en contexto: las órdenes están acotadas por tienda.',
          };
        }
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return {
            status: 'error',
            target: 'Cancelar orden',
            changes: [],
            message: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
          };
        }
        const validated = toValidatedDto(CancelOrderDto, {
          ...(args.reason ? { reason: String(args.reason) } : {}),
          ...(args.kitchenDisposition
            ? { kitchenDisposition: String(args.kitchenDisposition) }
            : {}),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Cancelar orden',
            changes: [],
            message: validated.message,
          };
        }
        let order: any;
        try {
          order = await ordersService.findOne(orderId);
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Cancelar orden',
            changes: [],
            message: `No se encontró la orden ${orderId} en esta tienda: ${describeToolError(error).message}`,
          };
        }
        if (order.state === 'cancelled' || order.state === 'refunded') {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: `La orden ya está en estado '${order.state}': no hay nada que cancelar.`,
          };
        }
        const paid = num(order.total_paid);
        return {
          status: paid > 0 ? 'warning' : 'ok',
          target: `Cancelar orden ${order.order_number} de ${customerName(order)}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: order.state,
              to: 'cancelled',
            },
            {
              field: 'reservas',
              label: 'Reservas de stock',
              from: 'retenidas',
              to: 'liberadas (disponible restaurado, físico intacto)',
            },
            {
              field: 'motivo',
              label: 'Motivo',
              from: null,
              to: validated.dto.reason,
            },
          ],
          ...(paid > 0
            ? {
                message: `La orden ya tiene ${paid} pagados: la cancelación revierte el dinero por sus canales.`,
              }
            : {}),
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la cancelación de órdenes');
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
            next_step: 'Obtén el order_id con find_order y reintenta.',
          });
        }
        const validated = toValidatedDto(CancelOrderDto, {
          ...(args.reason ? { reason: String(args.reason) } : {}),
          ...(args.kitchenDisposition
            ? { kitchenDisposition: String(args.kitchenDisposition) }
            : {}),
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            next_step: 'Indica un motivo de al menos 3 caracteres y reintenta.',
          });
        }
        let before: string | undefined;
        try {
          const fresh: any = await ordersService.findOne(orderId);
          if (fresh.state === 'cancelled' || fresh.state === 'refunded') {
            return JSON.stringify({
              error: `La orden ya está en estado '${fresh.state}': no hay nada que cancelar.`,
              error_code: ErrorCodes.ORD_STATUS_001.code,
              next_step:
                'Lee la orden con get_order para ver su estado actual.',
            });
          }
          before = orderFootprint(fresh);
          const cancelled: any = await orderFlowService.cancelOrder(
            orderId,
            validated.dto,
          );
          // Lo que no salió como se esperaba (p. ej. la pasarela no devolvió el dinero).
          const avisos: string[] = Array.isArray(cancelled?.warnings) ? cancelled.warnings : [];
          const check = await readOrderBack(orderId, (order) => ({
            ...savedOrder(order),
            ...(order.refunds?.length && {
              devoluciones: order.refunds.map((refund: any) => ({
                estado: refund.state,
                monto: num(refund.amount),
              })),
            }),
          }));
          const note = stateNote(
            check,
            ['cancelled'],
            'La orden quedó cancelada y sus reservas se liberaron: el disponible se restauró sin tocar el físico.',
          );
          return JSON.stringify({
            cancelacion: { order_id: orderId },
            ...check,
            ...(avisos.length > 0
              ? { avisos, next_step: 'Dile al usuario estos avisos tal cual: no afirmes que el dinero ya se devolvió.' }
              : {}),
            ...note,
            ...(avisos.length > 0 &&
              cautionSummary(
                !check.verificado && 'No se pudo confirmar cómo quedó la orden.',
                note.summary,
                warningsLine(avisos),
              )),
          });
        } catch (error: any) {
          const info = describeToolError(error);
          const refusal = await refusalCode(error, orderId, before);
          return JSON.stringify({
            error: `No se pudo cancelar la orden: ${info.message}`,
            ...refusal,
            next_step:
              toolNextStep(info.code) ??
              'Lee la orden con get_order: puede haber cambiado de estado o tener una factura que bloquea la cancelación.',
          });
        }
      },
    },

    // ─── O-25 preview_refund ───────────────────────────────────────────
    {
      name: 'preview_refund',
      version: '1',
      domain: 'orders',
      readOnly: true,
      description:
        'Calcula cuánto se puede devolver de una orden y por qué métodos, sin mover dinero. Úsala para «¿cuánto puedo devolver de ese pedido ya entregado?» o «¿qué métodos de devolución tengo disponibles?». No la uses para hacer la devolución (refund_order) ni para un pago de pasarela por su transacción (refund_payment). Requiere la orden en delivered o finished y los ids de renglón (de get_order). Es paso obligatorio antes de refund_order, que exige su techo_preview. Devuelve cobertura por renglón, techo, lo ya reembolsado y los métodos disponibles. Ejemplo: order_id 412, items con order_item_id 900 y quantity 1.',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden. Obténlo con find_order.',
          },
          items: {
            type: 'array',
            minItems: 1,
            description: 'Renglones a devolver con cantidades.',
            items: {
              type: 'object',
              properties: {
                order_item_id: {
                  type: 'number',
                  description:
                    'Id del renglón dentro de la orden (ver get_order).',
                },
                quantity: { type: 'number' },
                inventory_action: {
                  type: 'string',
                  enum: REFUND_INVENTORY_ACTIONS,
                  description:
                    'Qué hacer con las unidades: restock, write_off o no_return. Por defecto restock.',
                },
              },
              required: ['order_item_id', 'quantity'],
            },
          },
          include_shipping: {
            type: 'boolean',
            description: 'Devolver también el costo de envío. Por defecto false.',
          },
          include_tip: {
            type: 'boolean',
            description:
              'Compatibilidad anterior: true devuelve la propina pendiente completa, false no devuelve propina. Prefiere tip_mode.',
          },
          tip_mode: {
            type: 'string',
            enum: REFUND_TIP_MODES,
            description:
              'Cómo devolver la propina: full (toda la propina pendiente, por defecto), amount (valor exacto en pesos enteros con tip_amount) o none (sin propina). Nunca es proporcional.',
          },
          tip_amount: {
            type: 'number',
            description:
              'Valor en pesos enteros (> 0 y <= propina pendiente) a devolver cuando tip_mode es "amount".',
          },
          interest_owed: {
            type: 'string',
            enum: INTEREST_OWED_ANSWERS,
            description:
              'Solo en una venta a crédito con intereses, si preview_refund dice que aún debe: forgive (quitarlos) o keep (que los siga debiendo). Lo elige la persona; pregúntale.',
          },
          interest_paid: {
            type: 'string',
            enum: INTEREST_PAID_ANSWERS,
            description:
              'Solo en una venta a crédito con intereses, si preview_refund dice que ya pagó: refund (devolverlos) o keep (que la tienda los conserve). Lo elige la persona; pregúntale.',
          },
        },
        required: ['order_id', 'items'],
      },
      requiredPermissions: ['store:orders:order_flow:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la vista previa de reembolsos');
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
            next_step: 'Obtén el order_id con find_order y reintenta.',
          });
        }
        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) {
          return JSON.stringify({
            error: 'Indica al menos 1 renglón a devolver en items.',
            next_step: 'Lee los renglones con get_order y pasa sus ids.',
          });
        }
        const normalized: Record<string, unknown>[] = [];
        for (let index = 0; index < rawItems.length; index += 1) {
          const raw = rawItems[index] ?? {};
          const itemId = Number(raw.order_item_id);
          const quantity = Number(raw.quantity);
          if (!Number.isInteger(itemId) || itemId < 1) {
            return JSON.stringify({
              error: `Renglón ${index + 1}: order_item_id inválido. Usa los ids de get_order.`,
              next_step: 'Lee la orden con get_order para ver sus renglones.',
            });
          }
          if (!Number.isInteger(quantity) || quantity < 1) {
            return JSON.stringify({
              error: `Renglón ${index + 1}: quantity debe ser un entero mayor que 0.`,
              next_step: 'Corrige la cantidad y reintenta.',
            });
          }
          const action = String(raw.inventory_action ?? 'restock');
          if (
            !(REFUND_INVENTORY_ACTIONS as readonly string[]).includes(action)
          ) {
            return JSON.stringify({
              error: `Renglón ${index + 1}: inventory_action "${action}" no existe. Valores válidos: ${REFUND_INVENTORY_ACTIONS.join(', ')}.`,
              next_step: 'Elige restock, write_off o no_return.',
            });
          }
          normalized.push({
            order_item_id: itemId,
            quantity,
            inventory_action: action,
          });
        }
        const tipFields = resolveToolRefundTipFields(args);
        if (isError(tipFields)) {
          return JSON.stringify({
            error: tipFields.error,
            next_step: 'Indica tip_mode (full, amount o none) y tip_amount en pesos enteros si aplica.',
          });
        }
        const validated = toValidatedDto(CreateRefundDto, {
          items: normalized,
          include_shipping: args.include_shipping === true,
          ...tipFields,
          ...interestAnswersOf(args),
          refund_method: 'original_payment',
          reason: 'Vista previa de reembolso',
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            next_step: 'Corrige los campos indicados y reintenta.',
          });
        }
        try {
          const [calc, order, choices] = await Promise.all([
            refundFlowService.previewRefund(orderId, validated.dto),
            ordersService.findOne(orderId),
            returnChoices(returnDecisionService, orderId),
          ]);
          const calcAny = calc as any;
          const control = await refundControl(order, calcAny.items);
          return JSON.stringify({
            orden: {
              order_id: orderId,
              numero: (order as any).order_number,
              estado: (order as any).state,
              cliente: customerName(order),
              total: num((order as any).grand_total),
              pagado: num((order as any).total_paid),
            },
            cobertura: {
              total_reembolso: num(calcAny.total_refund),
              techo_maximo: num(calcAny.max_refundable),
              ya_reembolsado: num(calcAny.already_refunded),
              propina_reembolso: num(calcAny.tip_refund),
              ...(num(calcAny.tip_total) > 0
                ? {
                    propina_cobrada: num(calcAny.tip_total),
                    propina_ya_devuelta: num(calcAny.tip_already_refunded),
                    propina_pendiente: num(calcAny.tip_pending),
                  }
                : {}),
              es_total: !!calcAny.is_full_refund,
              por_renglon: (calcAny.items ?? []).map((item: any) => ({
                order_item_id: item.order_item_id,
                producto: item.product_name,
                cantidad: item.quantity,
                monto_reembolso: num(item.refund_amount),
                accion_inventario: item.inventory_action,
              })),
            },
            ...(calcAny.interest && { intereses: interestQuestion(calcAny.interest) }),
            metodos: resolveRefundMethodAvailability(order),
            metodos_nota:
              'La cuenta bancaria destino (si eliges transferencia) se elige al aplicar el reembolso.',
            techo_preview: num(calcAny.max_refundable),
            ...(choices && { que_hacemos: choices }),
            ...(control.off.length && stockControlResult(control)),
            ...(calcAny.voided_payment
              ? {
                  pago_ya_anulado: {
                    monto: num(calcAny.voided_payment.amount),
                    aviso: calcAny.voided_payment.message,
                  },
                }
              : {}),
            next_step:
              'Pregúntale a la persona qué hacemos con la devolución. Si elige devolver el dinero o saldo a favor, pasa techo_preview tal cual a refund_order con su decisión, el método y el motivo; si elige reponer o que el cliente lo asuma, usa resolve_return. Si cambian los renglones, vuelve a llamar este preview.',
          });
        } catch (error: any) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo previsualizar el reembolso: ${info.message}`,
            next_step:
              'Solo las órdenes delivered/finished aceptan reembolso: verifica el estado con get_order.',
          });
        }
      },
    },

    // ─── O-26 refund_order ─────────────────────────────────────────────
    {
      name: 'refund_order',
      version: '1',
      domain: 'orders',
      description:
        'Devuelve dinero de renglones de una orden entregada. Úsala para «devuélvele la plata a Juan de la orden 88», incluso si pagó en efectivo. No la uses para un pago de pasarela por su transacción (refund_payment) ni para anular una orden no entregada (cancel_order). Requiere orden delivered o finished y haber llamado antes preview_refund: pasa su techo_preview tal cual (si cambió, hay que repetirlo), que la persona haya elegido entre devolver el dinero, reponer, saldo a favor o que el cliente lo asuma (pregúntaselo; reponer y asumir van con resolve_return), un motivo y un método de los disponibles. Devuelve el reembolso aplicado y sus avisos. Ejemplo: order_id 88, items con order_item_id 900, quantity 1 e inventory_action "restock", return_decision "refund", refund_method "cash", reason "Talla equivocada", techo_preview 45000.',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden. Obténlo con find_order.',
          },
          items: {
            type: 'array',
            minItems: 1,
            description: 'Renglones a devolver. Deben coincidir con el preview.',
            items: {
              type: 'object',
              properties: {
                order_item_id: { type: 'number' },
                quantity: { type: 'number' },
                inventory_action: {
                  type: 'string',
                  enum: REFUND_INVENTORY_ACTIONS,
                  description:
                    'Obligatorio y explícito: restock (vuelve a estante), write_off (se da de baja) o no_return (el cliente se lo queda).',
                },
                location_id: { type: 'number' },
                reason: { type: 'string' },
              },
              required: ['order_item_id', 'quantity', 'inventory_action'],
            },
          },
          include_shipping: {
            type: 'boolean',
            description: 'Devolver también el costo de envío. Por defecto false.',
          },
          include_tip: {
            type: 'boolean',
            description:
              'Compatibilidad anterior: true devuelve la propina pendiente completa, false no devuelve propina. Prefiere tip_mode.',
          },
          tip_mode: {
            type: 'string',
            enum: REFUND_TIP_MODES,
            description:
              'Cómo devolver la propina: full (toda la propina pendiente, por defecto), amount (valor exacto en pesos enteros con tip_amount) o none (sin propina). Nunca es proporcional.',
          },
          tip_amount: {
            type: 'number',
            description:
              'Valor en pesos enteros (> 0 y <= propina pendiente) a devolver cuando tip_mode es "amount".',
          },
          return_decision: {
            type: 'string',
            enum: ['refund', 'store_credit'],
            description:
              'Obligatorio: lo que eligió la persona, refund (devolver el dinero) o store_credit (saldo a favor). Si no lo ha dicho, pregúntaselo; nunca lo elijas tú.',
          },
          refund_method: {
            type: 'string',
            enum: REFUND_METHODS,
            description: 'Método por donde sale el dinero. Debe estar disponible.',
          },
          reason: {
            type: 'string',
            description: 'Motivo del reembolso. Obligatorio.',
          },
          notes: { type: 'string', description: 'Notas internas. Opcional.' },
          confirm_voided_payment: {
            type: 'boolean',
            description:
              'Solo si preview_refund trae pago_ya_anulado: Wompi ya le devolvió ese pago al cliente. Explícaselo a la persona y pasa true únicamente si confirma que quiere devolver dinero por otro medio. Nunca lo pongas por tu cuenta.',
          },
          techo_preview: {
            type: 'number',
            description:
              'El max_refundable (techo_preview) que devolvió preview_refund para estos mismos renglones. Sin haber llamado ese preview, el reembolso no procede.',
          },
          interest_owed: {
            type: 'string',
            enum: INTEREST_OWED_ANSWERS,
            description:
              'Solo en una venta a crédito con intereses, si preview_refund dice que aún debe: forgive (quitarlos) o keep (que los siga debiendo). Lo elige la persona; pregúntale.',
          },
          interest_paid: {
            type: 'string',
            enum: INTEREST_PAID_ANSWERS,
            description:
              'Solo en una venta a crédito con intereses, si preview_refund dice que ya pagó: refund (devolverlos) o keep (que la tienda los conserve). Lo elige la persona; pregúntale.',
          },
          interest_seen: {
            type: 'object',
            description:
              'Con intereses, obligatorio: los montos { owed, paid } de intereses.aun_debe e intereses.ya_pago que devolvió preview_refund y vio la persona.',
            properties: { owed: { type: 'number' }, paid: { type: 'number' } },
          },
        },
        required: [
          'order_id',
          'items',
          'refund_method',
          'reason',
          'techo_preview',
        ],
      },
      requiredPermissions: ['store:orders:order_flow:create'],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Reembolsar orden',
            changes: [],
            message: 'Sin tienda en contexto: los reembolsos están acotados por tienda.',
          };
        }
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return {
            status: 'error',
            target: 'Reembolsar orden',
            changes: [],
            message: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
          };
        }
        const ceilingSeen = Number(args.techo_preview);
        if (
          args.techo_preview === undefined ||
          args.techo_preview === null ||
          !Number.isFinite(ceilingSeen)
        ) {
          return {
            status: 'error',
            target: 'Reembolsar orden',
            changes: [],
            message:
              'Todo reembolso exige preview_refund primero: llama a esa lectura y pasa su techo_preview tal cual.',
          };
        }
        const undecided = refundDecisionProblem(args);
        if (undecided) {
          return { status: 'error', target: 'Reembolsar orden', changes: [], message: undecided };
        }
        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) {
          return {
            status: 'error',
            target: 'Reembolsar orden',
            changes: [],
            message: 'Indica al menos 1 renglón a devolver en items.',
          };
        }
        const normalized: Record<string, unknown>[] = [];
        for (let index = 0; index < rawItems.length; index += 1) {
          const raw = rawItems[index] ?? {};
          const itemId = Number(raw.order_item_id);
          const quantity = Number(raw.quantity);
          if (!Number.isInteger(itemId) || itemId < 1) {
            return {
              status: 'error',
              target: 'Reembolsar orden',
              changes: [],
              message: `Renglón ${index + 1}: order_item_id inválido. Usa los ids de get_order.`,
            };
          }
          if (!Number.isInteger(quantity) || quantity < 1) {
            return {
              status: 'error',
              target: 'Reembolsar orden',
              changes: [],
              message: `Renglón ${index + 1}: quantity debe ser un entero mayor que 0.`,
            };
          }
          const action = String(raw.inventory_action ?? '');
          if (
            !(REFUND_INVENTORY_ACTIONS as readonly string[]).includes(action)
          ) {
            return {
              status: 'error',
              target: 'Reembolsar orden',
              changes: [],
              message: `Renglón ${index + 1}: inventory_action es obligatorio y explícito. Valores válidos: ${REFUND_INVENTORY_ACTIONS.join(', ')}.`,
            };
          }
          normalized.push({
            order_item_id: itemId,
            quantity,
            inventory_action: action,
            ...(raw.location_id !== undefined &&
              raw.location_id !== null && {
                location_id: Number(raw.location_id),
              }),
            ...(raw.reason ? { reason: String(raw.reason) } : {}),
          });
        }
        const tipFields = resolveToolRefundTipFields(args);
        if (isError(tipFields)) {
          return {
            status: 'error',
            target: 'Reembolsar orden',
            changes: [],
            message: tipFields.error,
          };
        }
        const validated = toValidatedDto(CreateRefundDto, {
          items: normalized,
          include_shipping: args.include_shipping === true,
          ...tipFields,
          ...(args.refund_method
            ? { refund_method: String(args.refund_method) }
            : {}),
          ...(args.reason ? { reason: String(args.reason) } : {}),
          ...(args.confirm_voided_payment === true
            ? { confirm_voided_payment: true }
            : {}),
          ...interestAnswersOf(args),
          ...(args.notes ? { notes: String(args.notes) } : {}),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Reembolsar orden',
            changes: [],
            message: validated.message,
          };
        }
        let order: any;
        let calc: any;
        try {
          [order, calc] = await Promise.all([
            ordersService.findOne(orderId),
            refundFlowService.previewRefund(orderId, validated.dto),
          ]);
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Reembolsar orden',
            changes: [],
            message: `No se pudo cotizar el reembolso: ${describeToolError(error).message}`,
          };
        }
        const freshCeiling = num(calc.max_refundable);
        if (
          Math.abs(freshCeiling - ceilingSeen) > REFUND_CEILING_TOLERANCE
        ) {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message:
              `El techo se movió desde tu preview (viste ${ceilingSeen}, ahora es ${freshCeiling}): ` +
              'vuelve a llamar preview_refund con los renglones finales y usa su techo_preview.',
          };
        }
        const interestError = refundInterestProblem(calc.interest, validated.dto);
        if (interestError) {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: interestError,
          };
        }
        const methodError = methodAvailabilityError(
          order,
          String(args.refund_method),
        );
        if (methodError) {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: `${methodError.error} ${methodError.next_step}`,
          };
        }
        const voidedNotice = voidedPaymentNotice(calc, args.refund_method);
        if (voidedNotice && args.confirm_voided_payment !== true) {
          return {
            status: 'error',
            target: `Orden ${order.order_number} de ${customerName(order)}`,
            changes: [],
            message: `${voidedNotice} ${VOIDED_PAYMENT_NEXT_STEP}`,
          };
        }
        const total = num(calc.total_refund);
        const { off } = await refundControl(order, calc.items);
        return {
          status: off.length ? 'warning' : 'ok',
          target: `Reembolsar ${total} de la orden ${order.order_number} de ${customerName(order)} vía ${args.refund_method}`,
          changes: [
            {
              field: 'monto',
              label: 'Monto a devolver',
              from: null,
              to: total,
            },
            ...(num(calc.tip_refund) > 0
              ? [
                  {
                    field: 'propina',
                    label: 'Propina devuelta (incluida en el monto)',
                    from: null,
                    to: num(calc.tip_refund),
                  },
                ]
              : []),
            ...interestChanges(calc.interest),
            {
              field: 'cobertura',
              label: 'Cobertura (techo / ya reembolsado)',
              from: null,
              to: `techo ${freshCeiling}, ya reembolsado ${num(calc.already_refunded)}`,
            },
            {
              field: 'metodo',
              label: 'Método',
              from: null,
              to: String(args.refund_method),
            },
            ...(voidedNotice
              ? [
                  {
                    field: 'pago_ya_anulado',
                    label: 'Atención: posible devolución doble',
                    from: null,
                    to: `Wompi ya devolvió ${num(calc.voided_payment.amount)} de esta venta`,
                  },
                ]
              : []),
            {
              field: 'renglones',
              label: 'Renglones',
              from: null,
              to: (calc.items ?? [])
                .map(
                  (item: any) =>
                    `${item.quantity}× ${item.product_name} (${num(item.refund_amount)})`,
                )
                .join(' + '),
            },
            {
              field: 'motivo',
              label: 'Motivo',
              from: null,
              to: validated.dto.reason,
            },
          ],
          ...(off.length && { message: describeOff(off) }),
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('los reembolsos');
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
            next_step: 'Obtén el order_id con find_order y reintenta.',
          });
        }
        const ceilingSeen = Number(args.techo_preview);
        if (
          args.techo_preview === undefined ||
          args.techo_preview === null ||
          !Number.isFinite(ceilingSeen)
        ) {
          return JSON.stringify({
            error: 'Todo reembolso exige preview_refund primero.',
            next_step:
              'Llama preview_refund con los renglones a devolver y pasa su techo_preview tal cual.',
          });
        }
        const undecided = refundDecisionProblem(args);
        if (undecided) {
          return JSON.stringify({
            error: undecided,
            error_code: 'INVALID_ARGS',
            next_step: 'Pregúntale a la persona y repite con su respuesta en return_decision.',
          });
        }
        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) {
          return JSON.stringify({
            error: 'Indica al menos 1 renglón a devolver en items.',
            next_step: 'Lee los renglones con get_order y pasa sus ids.',
          });
        }
        const normalized: Record<string, unknown>[] = [];
        for (let index = 0; index < rawItems.length; index += 1) {
          const raw = rawItems[index] ?? {};
          const itemId = Number(raw.order_item_id);
          const quantity = Number(raw.quantity);
          if (!Number.isInteger(itemId) || itemId < 1) {
            return JSON.stringify({
              error: `Renglón ${index + 1}: order_item_id inválido. Usa los ids de get_order.`,
              next_step: 'Lee la orden con get_order para ver sus renglones.',
            });
          }
          if (!Number.isInteger(quantity) || quantity < 1) {
            return JSON.stringify({
              error: `Renglón ${index + 1}: quantity debe ser un entero mayor que 0.`,
              next_step: 'Corrige la cantidad y reintenta.',
            });
          }
          const action = String(raw.inventory_action ?? '');
          if (
            !(REFUND_INVENTORY_ACTIONS as readonly string[]).includes(action)
          ) {
            return JSON.stringify({
              error: `Renglón ${index + 1}: inventory_action es obligatorio y explícito (${REFUND_INVENTORY_ACTIONS.join(', ')}).`,
              next_step: 'Elige qué hacer con las unidades devueltas y reintenta.',
            });
          }
          normalized.push({
            order_item_id: itemId,
            quantity,
            inventory_action: action,
            ...(raw.location_id !== undefined &&
              raw.location_id !== null && {
                location_id: Number(raw.location_id),
              }),
            ...(raw.reason ? { reason: String(raw.reason) } : {}),
          });
        }
        const tipFields = resolveToolRefundTipFields(args);
        if (isError(tipFields)) {
          return JSON.stringify({
            error: tipFields.error,
            next_step: 'Indica tip_mode (full, amount o none) y tip_amount en pesos enteros si aplica.',
          });
        }
        const validated = toValidatedDto(CreateRefundDto, {
          items: normalized,
          include_shipping: args.include_shipping === true,
          ...tipFields,
          ...(args.refund_method
            ? { refund_method: String(args.refund_method) }
            : {}),
          ...(args.reason ? { reason: String(args.reason) } : {}),
          ...(args.confirm_voided_payment === true
            ? { confirm_voided_payment: true }
            : {}),
          ...interestAnswersOf(args),
          ...(args.notes ? { notes: String(args.notes) } : {}),
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            next_step: 'Corrige los campos indicados y vuelve a proponer el reembolso.',
          });
        }
        let before: string | undefined;
        try {
          const [order, calc] = await Promise.all([
            ordersService.findOne(orderId),
            refundFlowService.previewRefund(orderId, validated.dto),
          ]);
          const freshCeiling = num((calc as any).max_refundable);
          if (
            Math.abs(freshCeiling - ceilingSeen) > REFUND_CEILING_TOLERANCE
          ) {
            return JSON.stringify({
              error: `El techo se movió desde tu preview (viste ${ceilingSeen}, ahora es ${freshCeiling}).`,
              error_code: 'INVALID_ARGS',
              next_step:
                'Vuelve a llamar preview_refund con los renglones finales y usa su techo_preview.',
            });
          }
          const interestError = refundInterestProblem((calc as any).interest, validated.dto);
          if (interestError) {
            return JSON.stringify({
              error: interestError,
              error_code: 'INVALID_ARGS',
              next_step:
                'Llama preview_refund, pregúntale a la persona qué hacemos con esos intereses y repite con su respuesta.',
            });
          }
          const methodError = methodAvailabilityError(
            order,
            String(args.refund_method),
          );
          if (methodError)
            return JSON.stringify({
              ...methodError,
              error_code: 'INVALID_ARGS',
            });
          const control = await refundControl(order, (calc as any).items);
          before = orderFootprint(order);
          // QUI-1402 — queda registrado lo que eligió la persona, igual que en la pantalla.
          const created: any =
            returnDecisionService && context.user_id
              ? await returnDecisionService.refund(
                  orderId,
                  validated.dto,
                  { decision: args.return_decision, request_key: `vex-${randomUUID()}` },
                  { id: context.user_id },
                )
              : await refundFlowService.createRefund(orderId, validated.dto);
          let saved: any = created;
          const check = await readBack(
            async () =>
              (await refundFlowService.getOrderRefunds(orderId)).find(
                (refund) => refund.id === created?.id,
              ),
            (refund: any) => {
              saved = refund;
              return {
                estado: refund.state,
                monto: num(refund.amount),
                // QUI-1398 — lo que aprobó la persona incluye los intereses, que van aparte.
                ...(num(refund.interest_refund) > 0 && {
                  intereses_devueltos: num(refund.interest_refund),
                  total_al_cliente:
                    Math.round(
                      (num(refund.amount) -
                        num(refund.withholding_reversed) +
                        num(refund.interest_refund)) *
                        100,
                    ) / 100,
                }),
                metodo: refund.refund_method,
              };
            },
            'el historial de reembolsos de la orden (get_order_timeline)',
          );
          const caveat =
            saved?.state === 'processing'
              ? 'El reembolso quedó EN PROCESO: la pasarela todavía no confirma que devolvió el dinero. No lo pidas otra vez; se revisa en el historial de reembolsos de la orden.'
              : saved?.gateway_response?.stock_pending
                ? 'El dinero ya se devolvió, pero los productos NO volvieron al inventario: hay que ajustar las existencias a mano.'
                : null;
          return JSON.stringify({
            reembolso: { refund_id: created?.id ?? null, order_id: orderId },
            ...check,
            nota: !check.verificado
              ? [caveat, check.nota].filter(Boolean).join(' ')
              : (caveat ??
                (check.quedo.estado === 'completed'
                  ? 'El reembolso quedó registrado; el dinero sale por el método elegido.'
                  : `Ojo: el reembolso quedó en «${check.quedo.estado}». Dilo así; no digas que el dinero ya se devolvió ni lo pidas otra vez.`)),
            ...cautionSummary(
              caveat && !check.verificado && 'No se pudo confirmar.',
              caveat ??
                (check.verificado &&
                  check.quedo.estado !== 'completed' &&
                  'El reembolso no quedó completado: revísalo en el historial de reembolsos de la orden antes de pedirlo otra vez.'),
            ),
            ...(control.off.length && {
              ...stockControlResult(control),
              next_step: offNextStep(control.off) || undefined,
            }),
          });
        } catch (error: any) {
          const info = describeToolError(error);
          const refusal = await refusalCode(error, orderId, before);
          return JSON.stringify({
            error: `No se pudo reembolsar: ${info.message}`,
            ...refusal,
            next_step:
              info.code === ErrorCodes.REFUND_PAYMENT_VOIDED_001.code
                ? VOIDED_PAYMENT_NEXT_STEP
                : (toolNextStep(info.code) ??
                  'Mira con get_order si la devolución quedó registrada; si no, cotízala otra vez con preview_refund.'),
          });
        }
      },
    },

    createReturnDecisionTool({ ordersService, returnDecisionService }),

    // ─── O-23 deliver_order_items ──────────────────────────────────────
    {
      name: 'deliver_order_items',
      version: '1',
      domain: 'orders',
      description:
        'Marca como entregada una orden o uno de sus renglones. Úsala para «ya le entregué el pedido 412» o «sirve la cerveza de la orden». No la uses para despacharla (ship_order) ni para cambiar el estado a mano (update_order_status). Requiere el order_id y, según action: deliver exige shipped; deliver_item exige order_item_id y orden sin mesa; confirm_delivery cierra delivered o processing como recibida; en restaurantes la cocina debe estar lista. Lee antes get_order. Devuelve el estado con que quedó. Ejemplo: order_id 412, action "deliver".',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden. Obténlo con find_order.',
          },
          action: {
            type: 'string',
            enum: DELIVER_ACTIONS,
            description:
              'deliver: entrega total (exige shipped). deliver_item: entrega un renglón (exige order_item_id). confirm_delivery: confirma la recepción y cierra.',
          },
          order_item_id: {
            type: 'number',
            description:
              'Id del renglón dentro de la orden (ver get_order). Obligatorio con deliver_item.',
          },
          delivered_to: {
            type: 'string',
            description: 'Quién recibió. Solo con deliver. Opcional.',
          },
          delivery_notes: {
            type: 'string',
            description: 'Notas de la entrega. Solo con deliver. Opcional.',
          },
        },
        required: ['order_id', 'action'],
      },
      requiredPermissions: ['store:orders:order_flow:create'],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Entregar orden',
            changes: [],
            message: 'Sin tienda en contexto: las entregas están acotadas por tienda.',
          };
        }
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return {
            status: 'error',
            target: 'Entregar orden',
            changes: [],
            message: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
          };
        }
        const action = String(args.action ?? '');
        if (!(DELIVER_ACTIONS as readonly string[]).includes(action)) {
          return {
            status: 'error',
            target: 'Entregar orden',
            changes: [],
            message: `action "${action}" no existe. Valores válidos: ${DELIVER_ACTIONS.join(', ')}.`,
          };
        }
        if (action === 'deliver') {
          const validated = toValidatedDto(DeliverOrderDto, {
            ...(args.delivered_to
              ? { delivered_to: String(args.delivered_to) }
              : {}),
            ...(args.delivery_notes
              ? { delivery_notes: String(args.delivery_notes) }
              : {}),
          });
          if (!validated.ok) {
            return {
              status: 'error',
              target: 'Entregar orden',
              changes: [],
              message: validated.message,
            };
          }
        }
        let order: any;
        try {
          order = await ordersService.findOne(orderId);
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Entregar orden',
            changes: [],
            message: `No se encontró la orden ${orderId} en esta tienda: ${describeToolError(error).message}`,
          };
        }
        const subject = `orden ${order.order_number} de ${customerName(order)}`;
        if (action === 'deliver') {
          if (order.state !== 'shipped') {
            return {
              status: 'error',
              target: `Entregar ${subject}`,
              changes: [],
              message: `La orden está en estado '${order.state}': la entrega total exige 'shipped' (despáchala primero con ship_order).`,
            };
          }
          return {
            status: 'ok',
            target: `Entregar ${subject}`,
            changes: [
              {
                field: 'estado',
                label: 'Estado',
                from: 'shipped',
                to: 'delivered',
              },
              ...(args.delivered_to
                ? [
                    {
                      field: 'recibido_por',
                      label: 'Recibido por',
                      from: null,
                      to: String(args.delivered_to),
                    },
                  ]
                : []),
              ...(args.delivery_notes
                ? [
                    {
                      field: 'notas',
                      label: 'Notas',
                      from: null,
                      to: String(args.delivery_notes),
                    },
                  ]
                : []),
            ],
            domain: 'orders',
          };
        }
        if (action === 'deliver_item') {
          const itemId = Number(args.order_item_id);
          if (!Number.isInteger(itemId) || itemId < 1) {
            return {
              status: 'error',
              target: `Entregar renglón de ${subject}`,
              changes: [],
              message:
                'deliver_item exige order_item_id: lee los renglones con get_order y pasa el id.',
            };
          }
          const item = (order.order_items ?? []).find(
            (row: any) => Number(row.id) === itemId,
          );
          if (!item) {
            return {
              status: 'error',
              target: `Entregar renglón de ${subject}`,
              changes: [],
              message: `El renglón ${itemId} no pertenece a esta orden. Lee los renglones con get_order.`,
            };
          }
          if (item.delivered_at) {
            return {
              status: 'error',
              target: `Entregar renglón de ${subject}`,
              changes: [],
              message: `"${item.product_name ?? `renglón ${itemId}`}" ya fue entregado: no hay nada que entregar.`,
            };
          }
          return {
            status: 'ok',
            target: `Entregar "${item.product_name ?? `renglón ${itemId}`}" de ${subject}`,
            changes: [
              {
                field: `renglon_${itemId}`,
                label: item.product_name ?? `Renglón ${itemId}`,
                from: 'pendiente',
                to: 'entregado',
              },
            ],
            domain: 'orders',
          };
        }
        if (
          !(FINISHABLE_STATES as readonly string[]).includes(order.state)
        ) {
          return {
            status: 'error',
            target: `Confirmar entrega de ${subject}`,
            changes: [],
            message: `La orden está en estado '${order.state}': solo se confirma la recepción desde '${FINISHABLE_STATES.join("' o '")}'.`,
          };
        }
        return {
          status: 'ok',
          target: `Confirmar entrega de ${subject}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: order.state,
              to: 'finished',
            },
          ],
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la entrega de órdenes');
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
            next_step: 'Obtén el order_id con find_order y reintenta.',
          });
        }
        const action = String(args.action ?? '');
        if (!(DELIVER_ACTIONS as readonly string[]).includes(action)) {
          return JSON.stringify({
            error: `action "${action}" no existe. Valores válidos: ${DELIVER_ACTIONS.join(', ')}.`,
            next_step: 'Elige deliver, deliver_item o confirm_delivery y reintenta.',
          });
        }
        const validatedDeliver =
          action === 'deliver'
            ? toValidatedDto(DeliverOrderDto, {
                ...(args.delivered_to
                  ? { delivered_to: String(args.delivered_to) }
                  : {}),
                ...(args.delivery_notes
                  ? { delivery_notes: String(args.delivery_notes) }
                  : {}),
              })
            : { ok: true as const, dto: {} as DeliverOrderDto };
        if (!validatedDeliver.ok) {
          return JSON.stringify({
            error: validatedDeliver.message,
            next_step: 'Corrige los campos indicados y vuelve a proponer la entrega.',
          });
        }
        try {
          const fresh: any = await ordersService.findOne(orderId);
          if (action === 'deliver') {
            if (fresh.state !== 'shipped') {
              return JSON.stringify({
                error: `La orden cambió a estado '${fresh.state}': la entrega total exige 'shipped'.`,
                next_step: 'Lee la orden con get_order para ver su estado actual.',
              });
            }
            await orderFlowService.deliverOrder(orderId, validatedDeliver.dto);
            const check = await readOrderBack(orderId, savedOrder);
            return JSON.stringify({
              entrega: { order_id: orderId },
              ...check,
              ...stateNote(
                check,
                ['delivered', 'finished'],
                'La orden quedó entregada. Usa confirm_delivery cuando el cliente confirme la recepción para cerrarla.',
              ),
            });
          }
          if (action === 'deliver_item') {
            const itemId = Number(args.order_item_id);
            if (!Number.isInteger(itemId) || itemId < 1) {
              return JSON.stringify({
                error: 'deliver_item exige order_item_id.',
                next_step: 'Lee los renglones con get_order y pasa el id.',
              });
            }
            const item = (fresh.order_items ?? []).find(
              (row: any) => Number(row.id) === itemId,
            );
            if (!item) {
              return JSON.stringify({
                error: `El renglón ${itemId} no pertenece a esta orden.`,
                next_step: 'Lee los renglones con get_order para ver los ids válidos.',
              });
            }
            if (item.delivered_at) {
              return JSON.stringify({
                error: `"${item.product_name ?? `renglón ${itemId}`}" ya fue entregado: no hay nada que entregar.`,
                next_step: 'Lee la orden con get_order para ver qué renglones siguen pendientes.',
              });
            }
            await orderFlowService.deliverOrderItem(orderId, itemId);
            const check = await readBack(
              async () => {
                const order: any = await ordersService.findOne(orderId);
                const line = (order.order_items ?? []).find(
                  (row: any) => Number(row.id) === itemId,
                );
                return line ? { order, line } : null;
              },
              ({ order, line }) => ({
                producto: line.product_name ?? null,
                entregado: !!line.delivered_at,
                estado_orden: order.state,
              }),
              'get_order',
            );
            return JSON.stringify({
              entrega: { order_id: orderId, order_item_id: itemId },
              ...check,
              nota: !check.verificado
                ? check.nota
                : check.quedo.entregado
                  ? 'El renglón quedó entregado.'
                  : 'Ojo: el renglón sigue sin entregar. Dilo así y revisa la orden con get_order.',
              ...(check.verificado &&
                !check.quedo.entregado && {
                  summary: `Ojo: ${check.quedo.producto ?? 'el producto'} sigue sin entregar.`,
                }),
            });
          }
          if (
            !(FINISHABLE_STATES as readonly string[]).includes(fresh.state)
          ) {
            return JSON.stringify({
              error: `La orden cambió a estado '${fresh.state}': solo se confirma la recepción desde '${FINISHABLE_STATES.join("' o '")}'.`,
              next_step: 'Lee la orden con get_order para ver su estado actual.',
            });
          }
          await orderFlowService.confirmDelivery(orderId);
          const check = await readOrderBack(orderId, savedOrder);
          return JSON.stringify({
            entrega: { order_id: orderId },
            ...check,
            ...stateNote(
              check,
              ['finished'],
              'La recepción quedó confirmada y la orden se cerró.',
            ),
          });
        } catch (error: any) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo entregar: ${info.message}`,
            next_step:
              'Lee la orden con get_order: puede haber cambiado de estado o tener cocina pendiente.',
          });
        }
      },
    },

    // ─── O-27 get_order_timeline ─────────────────────────────────────────
    {
      name: 'get_order_timeline',
      version: '1',
      domain: 'orders',
      readOnly: true,
      description:
        'Historial de una orden, en orden: cambios de estado, pagos, reembolsos y quién los hizo. Úsala para «qué le pasó a esta orden» o «quién la canceló». No la uses para ver sus renglones y saldo (get_order) ni para buscarla (find_order). Requiere el order_id (si solo tienes número o cliente, usa antes find_order). Devuelve los eventos con fecha y autor. Úsala también antes de un cambio masivo con bulk_transition_orders.',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'Identificador interno de la orden. Obténlo con find_order.',
          },
          limit: {
            type: 'number',
            description:
              'Máximo de eventos. Por defecto 50, máximo 100.',
          },
        },
        required: ['order_id'],
      },
      requiredPermissions: ['store:orders:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el historial de órdenes');
        const orderId = Number(args.order_id);
        if (!Number.isFinite(orderId) || orderId < 1) {
          return JSON.stringify({
            error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.`,
            next_step: 'Obtén el order_id con find_order y reintenta.',
          });
        }
        const limit = clamp(args.limit, MAX_TIMELINE_EVENTS, 100);
        try {
          const [order, timeline] = await Promise.all([
            ordersService.findOne(orderId),
            ordersService.getTimeline(orderId),
          ]);
          const events = Array.isArray((timeline as any)?.events)
            ? (timeline as any).events
            : [];
          const legacy = !!(timeline as any)?.legacy;
          const compact = events.slice(0, limit).map((event: any) => ({
            id: event?.id ?? null,
            tipo: event?.event_type ?? event?.action ?? 'evento',
            de: event?.from_state ?? event?.old_value ?? null,
            a: event?.to_state ?? event?.new_value ?? null,
            actor: event?.actor
              ? (event.actor.name ?? `usuario #${event.actor.user_id ?? '?'}`)
              : event?.users
                ? [event.users.first_name, event.users.last_name]
                    .filter(Boolean)
                    .join(' ') || event.users.email
                : null,
            monto: event?.amount !== undefined ? num(event.amount) : undefined,
            detalle: event?.payload ?? event?.description ?? null,
            creada: event?.created_at ?? null,
          }));
          return JSON.stringify({
            orden: {
              order_id: orderId,
              numero: (order as any).order_number,
              estado: (order as any).state,
              cliente: customerName(order),
            },
            total_eventos: events.length,
            mostrando: compact.length,
            ...(events.length > compact.length && {
              nota: `Se muestran ${compact.length} de ${events.length} eventos: los más recientes primero.`,
            }),
            ...(legacy && {
              fuente: 'legacy',
              fuente_nota:
                'Esta orden es anterior al registro de eventos: el historial viene de auditoría y puede estar incompleto.',
            }),
            eventos: compact,
          });
        } catch (error: any) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo leer el historial de la orden ${orderId}: ${info.message}`,
            next_step: 'Verifica el order_id con find_order y reintenta.',
          });
        }
      },
    },

    // ─── O-28 bulk_transition_orders ────────────────────────────────────
    {
      name: 'bulk_transition_orders',
      version: '1',
      domain: 'orders',
      description:
        `Mueve varias órdenes al mismo estado: finished, shipped, delivered o cancelled. Úsala para «marca como entregados los pedidos 410, 411 y 412». No la uses para una sola orden (ship_order, deliver_order_items, cancel_order) ni para cambiar sus renglones (manage_order_items). Requiere ids internos (máximo ${MAX_BULK_ORDERS_IDS}, de find_order o list_orders); lee antes get_order_timeline de las órdenes para ver qué les pasó. La vista previa marca cada una como ok, ya está, forzada o inválida antes de aprobar. No es una sola transacción: cada orden se aplica por separado. Devuelve el resultado una por una. Ejemplo: order_ids [410, 411], target_state "delivered".`,
      parameters: {
        type: 'object',
        properties: {
          order_ids: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BULK_ORDERS_IDS,
            description: `Ids internos de las órdenes (máximo ${MAX_BULK_ORDERS_IDS}). Resuélvelos con find_order o list_orders.`,
            items: { type: 'number' },
          },
          target_state: {
            type: 'string',
            enum: BULK_ORDER_TRANSITION_TARGETS,
            description: 'Estado destino común a todo el lote.',
          },
          reason: {
            type: 'string',
            description:
              'Motivo que queda auditado en cada orden. Opcional pero recomendado.',
          },
        },
        required: ['order_ids', 'target_state'],
      },
      requiredPermissions: ['store:orders:bulk_update'],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Transición masiva de órdenes',
            changes: [],
            message: 'Sin tienda en contexto: las órdenes están acotadas por tienda.',
          };
        }
        const rawIds = Array.isArray(args.order_ids) ? args.order_ids : [];
        const validated = toValidatedDto(BulkTransitionOrdersDto, {
          ids: rawIds.map((id) => Number(id)),
          ...(args.target_state
            ? { targetState: String(args.target_state) }
            : {}),
          ...(args.reason ? { reason: String(args.reason) } : {}),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Transición masiva de órdenes',
            changes: [],
            message: validated.message,
          };
        }
        let dryRun: any;
        try {
          dryRun = await ordersBulkService.previewTransition(validated.dto);
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Transición masiva de órdenes',
            changes: [],
            message: `No se pudo previsualizar el lote: ${describeToolError(error).message}`,
          };
        }
        const items = (dryRun.items ?? []) as Array<{
          id: number;
          order_number: string;
          current_state: string;
          status: string;
          message?: string;
        }>;
        const count = (status: string) =>
          items.filter((item) => item.status === status).length;
        const ok = count('ok');
        const skipped = count('skipped');
        const warnings = count('warning');
        const errors = count('error');
        const detail = (item: (typeof items)[number]) =>
          `${item.order_number}: ${item.current_state} → ${validated.dto.targetState} (${item.status}${item.message ? `, ${item.message}` : ''})`;
        if (errors === items.length && items.length > 0) {
          return {
            status: 'error',
            target: `Mover ${items.length} órdenes a ${validated.dto.targetState}`,
            changes: [],
            message: `Ninguna orden del lote es válida: ${items
              .slice(0, 5)
              .map(detail)
              .join('; ')}. Revisa los ids con find_order y vuelve a proponer.`,
          };
        }
        return {
          status: errors > 0 || warnings > 0 ? 'warning' : 'ok',
          target: `Mover ${items.length} órdenes a ${validated.dto.targetState}`,
          changes: [
            {
              field: 'resumen',
              label: 'Clasificación del lote',
              from: null,
              to: `${ok} aplicables, ${skipped} ya están en destino, ${warnings} forzadas (auditadas), ${errors} inválidas (se omiten)`,
            },
            ...items.slice(0, MAX_BULK_PREVIEW_ROWS).map((item) => ({
              field: `orden_${item.id}`,
              label: item.order_number,
              from: item.current_state,
              to:
                item.status === 'ok' || item.status === 'warning'
                  ? validated.dto.targetState
                  : `${item.status}: ${item.message ?? 'sin detalle'}`,
            })),
          ],
          ...(errors > 0 || warnings > 0
            ? {
                message: [
                  errors > 0
                    ? `${errors} inválidas se omiten al aplicar (${items
                        .filter((item) => item.status === 'error')
                        .slice(0, 5)
                        .map((item) => item.order_number)
                        .join(', ')})`
                    : null,
                  warnings > 0
                    ? `${warnings} forzadas quedarán auditadas como transición forzada`
                    : null,
                  items.length > MAX_BULK_PREVIEW_ROWS
                    ? `se muestran ${MAX_BULK_PREVIEW_ROWS} de ${items.length} filas`
                    : null,
                ]
                  .filter(Boolean)
                  .join('. '),
              }
            : {}),
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la transición masiva de órdenes');
        const rawIds = Array.isArray(args.order_ids) ? args.order_ids : [];
        const validated = toValidatedDto(BulkTransitionOrdersDto, {
          ids: rawIds.map((id) => Number(id)),
          ...(args.target_state
            ? { targetState: String(args.target_state) }
            : {}),
          ...(args.reason ? { reason: String(args.reason) } : {}),
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            next_step: 'Corrige los ids o el estado destino y vuelve a proponer.',
          });
        }
        try {
          // Re-verificación: el lote pudo moverse entre el preview y el apply.
          // Si ya no queda nada aplicable, no se toca ninguna orden.
          const fresh: any = await ordersBulkService.previewTransition(
            validated.dto,
          );
          const freshItems = (fresh.items ?? []) as Array<{
            id: number;
            order_number?: string;
            status: string;
          }>;
          const applicable = freshItems.filter(
            (item) => item.status === 'ok' || item.status === 'warning',
          ).length;
          if (applicable === 0) {
            return JSON.stringify({
              error:
                'El lote cambió desde el preview: ya no queda ninguna orden aplicable (pueden haberse movido de estado o salir de la tienda).',
              next_step:
                'Vuelve a proponer el lote para previsualizarlo con el estado actual.',
            });
          }
          const result: any = await ordersBulkService.bulkTransition(
            validated.dto,
          );
          const target = validated.dto.targetState;
          const rows: any[] = result.results ?? [];
          // La vista previa lee el estado de todo el lote en una sola consulta.
          const check = await readBack(
            () => ordersBulkService.previewTransition(validated.dto),
            (saved: any) => {
              const states = new Map<number, string>(
                (saved.items ?? []).map((item: any) => [
                  item.id,
                  item.current_state,
                ]),
              );
              return {
                en_destino: [...states.values()].filter((s) => s === target)
                  .length,
                estados: rows.map((row) => ({
                  order_id: row.id,
                  estado: states.get(row.id) ?? 'desconocido',
                })),
              };
            },
            'get_order en cada orden',
          );
          const applied = new Set(
            rows.filter((row) => row.status === 'ok').map((row) => row.id),
          );
          const elsewhere = check.verificado
            ? check.quedo.estados.filter(
                (row) => applied.has(row.order_id) && row.estado !== target,
              )
            : [];
          const avisos = rows.flatMap((row) => row.warnings ?? []);
          const failed = rows.filter((row) => row.status !== 'ok');
          const numbers = new Map(
            freshItems.map((item) => [item.id, item.order_number]),
          );
          const names = (list: number[]) =>
            list
              .slice(0, 3)
              .map((id) => numbers.get(id) ?? `#${id}`)
              .join(', ') + (list.length > 3 ? '…' : '');
          const caution =
            failed.length > 0 || elsewhere.length > 0 || avisos.length > 0;
          return JSON.stringify({
            lote: {
              destino: target,
              total: result.total,
              aplicadas: result.successful,
              fallidas: result.failed,
            },
            ...check,
            errores: failed.map((row) => ({
              order_id: row.id,
              detalle: row.message ?? row.code ?? null,
            })),
            ...(avisos.length && { avisos }),
            ...(elsewhere.length && {
              nota: `Ojo: ${elsewhere.map((row) => `la orden ${row.order_id} quedó en «${row.estado}»`).join('; ')}, no en «${target}». Dilo así.`,
            }),
            ...(caution &&
              cautionSummary(
                check.verificado
                  ? `${applied.size - elsewhere.length} de ${rows.length} órdenes quedaron en «${ORDER_STATE_LABELS[target] ?? target}».`
                  : `${applied.size} de ${rows.length} órdenes se enviaron, pero no se pudo confirmar cómo quedaron.`,
                failed.length > 0 &&
                  `Fallaron ${failed.length} (${names(failed.map((row) => row.id))}).`,
                elsewhere.length > 0 &&
                  `En otro estado: ${elsewhere.length} (${names(elsewhere.map((row) => row.order_id))}).`,
                warningsLine(avisos),
              )),
            next_step:
              result.failed > 0
                ? 'Algunas órdenes fallaron: audita cada una con get_order_timeline antes de reintentar.'
                : check.verificado && !elsewhere.length
                  ? 'Lote aplicado. Audita cualquier orden con get_order_timeline.'
                  : 'Audita con get_order_timeline las que no quedaron confirmadas antes de proponer otro cambio.',
          });
        } catch (error: any) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo aplicar el lote: ${info.message}`,
            next_step:
              'Mira con get_order_timeline cuáles alcanzaron a cambiar antes de proponer las que falten.',
          });
        }
      },
    },
  ]);
}
