import { isDeepStrictEqual } from 'node:util';
import { isCancelledCreditSale } from '../credit-sale-closed.util';
import {
  belongsToSale,
  creditPendingSurplus,
  creditUnappliedAmount,
  fromCents,
  saleMoneyCents,
  hasApprovedOnlineCreditPayment,
  toCents,
  CREDIT_SURPLUS_RESOLVED_EVENT,
  surplusReturnedWithPayment,
} from '../../../payments/utils/credit-payment-legs.util';
import { tracksNonCashPayments } from '../../../cash-registers/movements/cash-movement-policy.util';
import { restockAtSoldCost, restockLeafAtCost } from '../../../inventory/shared/helpers/restock-at-sold-cost.helper';
import {
  addReturnedCost,
  addReturnedCosts,
  returnedTotal,
  type CostExit,
} from '../../shared/cost-exit';
import { returnedLeafCost, returnedParts, saleExit } from '../../shared/returned-parts.util';
import {
  REFUND_RESTOCK_COST_EVENT,
  type RefundRestockCostEvent,
} from '../../shared/refund-restock-cost.event';
import { assertComboRestockSupported } from '../utils/combo-restock.util';
import {
  Injectable,
  Inject,
  forwardRef,
  NotFoundException,
  BadRequestException,
  HttpException,
  ConflictException,
  InternalServerErrorException,
  Optional,
  Logger,
} from '@nestjs/common';
import { Prisma, refunds_state_enum } from '@prisma/client';
import { isDepositAdvancePayment } from '../../../service-deposits/deposit-advance-payment.util';
import { assertNoLiveDepositAdvance } from '../utils/deposit-advance-guard.util';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import {
  buildTaxBreakdown,
  scaleBreakdownToTotal,
  type TaxBreakdownItem,
} from 'src/common/interfaces/tax-breakdown.interface';
import {
  RefundCalculationService,
  RefundCalculationResult,
  REFUND_LEDGER_STATES,
  type CalculateRefundParams,
  type RefundInterest,
} from './refund-calculation.service';
import { formatMoneyEs } from '../../../service-stations/station-booking-charge.util';
import { RefundCoverageService } from './refund-coverage.service';
import { cashCancellationNotes } from '../../shared/emptied-order.util';
import { releaseReturnedLoyaltyRewardInTx } from '../../../loyalty/rewards/loyalty-reward-claim.util';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { resolveRefundStockUnits } from '../../../products/services/packaging.util';
import { CreateRefundDto, PreviewRefundDto } from '../dto/create-refund.dto';
import { RefundPayoutChannel } from '../dto/resolve-refund.dto';
import { lockOrderLifecycle } from '../order-lifecycle-lock.util';
import { unitsNeverOut } from '../../../inventory/shared/helpers/partially-dispatched-lines.helper';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { SettingsService } from '../../../settings/settings.service';
import { SessionsService } from '../../../cash-registers/sessions/sessions.service';
import {
  MovementsService,
  ORDER_CANCELLED_MOVEMENT_REFERENCE,
  actorFallbackNote,
  type RefundCashMovementOutcome,
  type SaleActor,
} from '../../../cash-registers/movements/movements.service';
import { SerialNumberEnforcementService } from '../../../inventory/serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import {
  restockStockLineAddons,
  restockedDecisionUnits,
  restockedRefundUnitsBefore,
} from '../../../kitchen-fire/addon-return';
import {
  PARTIAL_DISPOSITION_ACTION,
  disposedLeavesFromAudits,
  netConsumedOfPartialDispositions,
} from '../../../kitchen-fire/partial-disposition.util';
import {
  loadRouteReturnedUnits,
  unitsBackByRoute,
} from '../../../dispatch-routes/utils/route-returned-units.util';
import { KitchenFireService } from '../../../kitchen-fire/kitchen-fire.service';
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';
import { AuditResource } from '@common/audit/audit.service';
import { WalletService } from '../../../wallet/wallet.service';
import { WalletBalanceService } from '../../../wallet/services/wallet-balance.service';
import { PaymentGatewayService } from '../../../payments/services/payment-gateway.service';
import {
  GATEWAY_VOID_NOTICED_EVENT,
  OPEN_GATEWAY_REFUND_STATES,
  gatewayRefundClaim,
  lateVoidWait,
  lockRefundAndReadVoidNotice,
  minutesUntil,
  readVoidNoticedAt,
  usedAddiRefund,
  voidedPaymentsStillHeld,
  waitText,
  CANCELLATION_UNRETURNED_EVENT,
  type CancellationUnreturnedEvent,
  type GatewayVoidNoticedEvent,
  paymentFullyReturned,
} from '../../../payments/utils/gateway-refund-claim.util';
import {
  readOwedSale,
  returnsChargeOnly,
  settleReturnedCharge,
} from '../../../payments/utils/returned-charge-sale.util';
import {
  addReturnedChargeToBalance,
  creditAbonoRefund,
  isPaymentReturned,
  moneyLeftInPaymentsCents,
} from '../../../payments/utils/order-balance-sync.util';
import {
  applyOrderEffect,
  closesWholeSale,
  readReturnedMoneyOrder,
  surplusReturned,
} from '../../shared/returned-money.util';
import { knownWompiTransactionId, lacksGatewayTransactionId } from '../../../payments/utils/wompi-transaction-id.util';
import {
  ManualRefundDeliveryService,
  MANUAL_REFUND_DELIVERY_KEY,
  MANUAL_REFUND_DELIVERY_SOURCE,
  type ManualRefundDeliveryPayload,
} from '../../../accounting/auto-entries/manual-refund-delivery.service';
import {
  REFUND_TIP_KEY,
  UNBOOKED_REFUND_KEY,
} from '../../../accounting/auto-entries/manual-refund-accounting.util';
import {
  resolveEffectiveRefundChannel,
  awaitsExternalReversal,
  API_REVERSIBLE_REFUND_PROCESSORS,
  type EffectiveRefundChannel,
} from './refund-channel.util';
import {
  LIVE_DEPOSIT_ADVANCE_REFUND_REASON,
  REFUNDABLE_ORDER_STATES,
  isPreDeliveryRefundState,
} from '../order-action-policy.util';
import { ModuleRef } from '@nestjs/core';
import { isOrderFullyPaid } from '../../../payments/services/payment-validator.service';
import type { OrderFlowService, OrderItemCancellationType } from '../order-flow.service';
import { OrderHistoryService } from '../../order-history/order-history.service';
import { lineConsumesOwnStock } from '../../utils/resolve-line-destination.util';
import { assertOrderNotInvoiceLocked } from '../../utils/invoice-lock.util';
import { assertNoActiveFinancialSplit } from '../../shared/financial-split-policy';
import {
  COMPLETED_REFUNDS_NET_SELECT,
  REFUND_ITEMS_NET_SELECT,
  refundedOnCancelledLines,
} from '../../shared/refund-cancelled-lines.util';
import { refundTipCents } from '../utils/refund-tip.util';
import { decidedNotRefunded, decidedUnitsBack } from '../utils/return-decision.util';
import {
  dishPartCosts,
  dishPartExits,
  leafUnits,
  type DishRefundPart,
} from '../utils/dish-refund-cost.util';
import { totalsAfterRefund } from '../../shared/cancellation-refund-split.util';
import { forgiveCreditInterest, interestRefundCents } from '../../shared/credit-interest-return.util';

// order-truth-and-invoice-tz plan (B1b) — was a hand-synced local copy of
// `['delivered', 'finished']`; now reuses the single source of truth in
// `order-action-policy.util.ts` (`canRefund`/`getAvailableActions` read the
// same array) so this guard can never drift from the read-side action list.
const REFUNDABLE_STATES: ReadonlyArray<string> = REFUNDABLE_ORDER_STATES;
const LIVE_ADVANCE_REFUND_MESSAGE = LIVE_DEPOSIT_ADVANCE_REFUND_REASON;

/** ADR-12 — prefix of the deterministic `refund_transaction_id` placeholders
 * that `recordCancellationPendingRefunds` stamps on cancellation refunds.
 * A placeholder is NOT a gateway id: `manuallyResolveRefund` lets the real
 * payout reference replace it, while a genuine gateway id stays protected.
 */
export const CANCELLATION_REFUND_TX_PREFIX = 'adr12:cancel:';

export function buildCancellationRefundTxId(orderId: number, leg: string): string {
  return `${CANCELLATION_REFUND_TX_PREFIX}o${orderId}:${leg}`;
}

export function isCancellationRefundPlaceholder(
  txId: string | null | undefined,
): boolean {
  return !!txId && txId.startsWith(CANCELLATION_REFUND_TX_PREFIX);
}

/**
 * CP-REFUND-FLOW-REDESIGN paso 4 — aviso explícito del movimiento de caja
 * que viaja en la respuesta del refund (`cash_movement`). `skipped` solo
 * cuando el módulo de caja está apagado (no hay nada que entregar);
 * cualquier otro camino entrega durable (`recorded`) o deja fila en el
 * outbox (`pending` + `failure_id` consultable).
 */
export type RefundCashMovementNotice =
  | RefundCashMovementOutcome
  | { status: 'skipped'; reason: string };

/**
 * CP-REFUND-FLOW-REDESIGN paso 6 — post-commit work collected in-tx by the
 * dish branch (`processDishRefundLine`). SSE pushes and the COGS reclass run
 * only after the refund commits (same rule as every other post-commit effect:
 * accounting/KDS failures must never roll back money already returned).
 */
export interface DishRefundPostCommit {
  /** Tickets fully cancelled in-tx → `emitTicketCancelledEvent` each. */
  cancelledTicketIds: number[];
  /** Tickets partially cancelled in-tx → `emitTicketUpdatedEvent` each. */
  updatedTicketIds: number[];
  /** QUI-1419 — one per refunded dish line: the cost of what that refund moved. */
  reclassJobs: Array<{
    refund_item_id: number;
    order_item_id: number;
    organization_id: number;
    disposition: 'reuse' | 'waste';
    total_cost: number;
    /** QUI-1419 — en `reuse`, de qué salidas es ese costo. */
    cost_exits?: CostExit[];
  }>;
  /** QUI-1419 — costo de lo que volvió a la bodega, por la salida que lo sacó (sin platos). */
  restockedExits: CostExit[];
}

/** Fields of a returned line that decide its stock movement. */
type RefundStockItem = Pick<
  RefundCalculationResult['items'][number],
  'order_item_id' | 'quantity' | 'inventory_action' | 'location_id' | 'reason'
> & {
  /** QUI-1376 — lo que respondió la persona; ver `CreateRefundItemDto`. */
  route_returned_quantity?: number | null;
};

type RefundStockOrderItem = Prisma.order_itemsGetPayload<{
  include: {
    products: { select: { id: true; track_inventory: true; product_type: true; is_combo: true } };
    product_variants: { select: { id: true } };
  };
}>;

/**
 * QUI-1359 — what `refunds.gateway_response` says while a gateway refund is open.
 * `stock_pending`: nothing went back to inventory yet; whoever completes it does it.
 */
interface OpenGatewayRefund {
  awaiting_gateway?: boolean;
  /** The cancellation could not return it through the gateway: a person pays it out. */
  manual_payout_required?: boolean;
  /** Only part of the payment is returned: the gateway can never do it. */
  gateway_cannot_return?: boolean;
  /** Returns an abono made with the customer's credit: nobody has paid it out yet. */
  customer_credit?: boolean;
  gateway_reversed?: boolean;
  stock_pending?: boolean;
  /** Why the stock could not move, when the refund was completed without it. */
  stock_error?: string;
  /** Until then the request that asked the gateway owns the refund. */
  answer_due_at?: string;
  /** Until then it can only be closed as returned by the gateway. */
  late_void_until?: string;
  /** When the store was told that the gateway returned it (`recordGatewayVoid`). */
  void_noticed_at?: string;
}

const interestAnswersOf = (
  dto: Pick<CreateRefundDto, 'interest_owed' | 'interest_paid'>,
): Pick<CalculateRefundParams, 'interest_answers'> =>
  dto.interest_owed || dto.interest_paid
    ? { interest_answers: { interest_owed: dto.interest_owed, interest_paid: dto.interest_paid } }
    : {};

/**
 * QUI-1398 — nadie decide por la persona: sin respuesta para los intereses que hay, o
 * con otros valores que los que vio, no se devuelve nada.
 */
export function assertInterestAnswered(
  interest: RefundInterest | undefined,
  dto: Pick<CreateRefundDto, 'interest_owed' | 'interest_paid' | 'interest_seen'>,
): void {
  const owed = interest?.owed ?? 0;
  const paid = interest?.paid ?? 0;
  const seen = dto.interest_seen;
  if (seen && (toCents(seen.owed) !== toCents(owed) || toCents(seen.paid) !== toCents(paid))) {
    throw new VendixHttpException(ErrorCodes.REFUND_INTEREST_CHANGED_001, undefined, { owed, paid });
  }
  const missing = [
    ...(owed > 0 && !dto.interest_owed
      ? [`los que aún debe (${formatMoneyEs(toCents(owed))}): quitarlos o que los siga debiendo`]
      : []),
    ...(paid > 0 && !dto.interest_paid
      ? [`los que ya pagó (${formatMoneyEs(toCents(paid))}): devolverlos o que la tienda los conserve`]
      : []),
  ];
  if (missing.length === 0) return;
  throw new VendixHttpException(
    ErrorCodes.REFUND_INTEREST_DECISION_001,
    `Esta venta a crédito tiene intereses. Elige qué hacemos con ${missing.join(' y con ')}.`,
    { owed, paid },
  );
}

/** Aparta `total` de los tramos, en su orden: lo que queda es lo que sigue. */
export function splitTramos<T extends { amount: number }>(
  tramos: readonly T[],
  total: number,
): { first: T[]; rest: T[] } {
  let left = toCents(total);
  const first: T[] = [];
  const rest: T[] = [];
  for (const tramo of tramos) {
    const cents = toCents(tramo.amount);
    const part = Math.min(cents, left);
    left -= part;
    if (part > 0) first.push({ ...tramo, amount: fromCents(part) });
    if (cents > part) rest.push({ ...tramo, amount: fromCents(cents - part) });
  }
  return { first, rest };
}

/** What a payment settled of the sale, in cents: its money plus what was withheld. */
const settledCents = (p: { amount: unknown; withheld_amount?: unknown }): number =>
  toCents(p.amount) + toCents(p.withheld_amount);

/** Everything the order received, in cents, returned or not. */
const receivedCents = (
  payments: Array<{ state: string; amount: unknown; withheld_amount?: unknown }>,
): number =>
  payments
    .filter((p) => ['succeeded', 'captured', 'partially_refunded', 'refunded'].includes(p.state))
    .reduce((sum, p) => sum + settledCents(p), 0);

function readOpenGatewayRefund(response: unknown): OpenGatewayRefund {
  return response && typeof response === 'object' && !Array.isArray(response)
    ? (response as OpenGatewayRefund)
    : {};
}

/** What `recordGatewayVoid` saved, and whether the store still has to be told. */
interface NoticedVoid {
  order: Parameters<typeof surplusReturnedWithPayment>[0] & {
    stores?: { organization_id: number | null } | null;
  };
  payment: Parameters<typeof surplusReturnedWithPayment>[1];
  refundId: number | null;
  reopens: boolean;
  outcome: GatewayVoidNoticedEvent['outcome'];
  tell: boolean;
}

/** One settled leg to return: either a `payments` row (`payment_id`) or a
 * real CxC abono (`ar_payment_id`) — never both, never neither.
 */
export interface CancellationPendingLeg {
  payment_id?: number;
  ar_payment_id?: number;
  /** Dinero del pago (`payments.amount`, neto si hubo retención). */
  amount: Prisma.Decimal;
  /** QUI-576 — retención sufrida que saldó el pago (`payments.withheld_amount`).
   * El reembolso documental de la pierna es `amount + withheld_amount`. */
  withheld_amount?: Prisma.Decimal;
  /** Concrete rail for the audit notes (e.g. 'card', 'wompi', 'abono CxC #5 (transferencia)'). */
  method_label: string;
  /** Raw method type of the leg (`system_payment_methods.type` for a payment,
   * `ar_payments.payment_method` for a CxC abono); drives the effective
   * channel when the refund is completed right after the cancel commit. */
  method_type?: string | null;
  /** QUI-1311 — parte de `amount` que entró sin asiento de venta: se devuelve,
   * pero el asiento de la devolución no la incluye. */
  unbooked_amount?: Prisma.Decimal;
  /** La devolución se le pedirá a la pasarela tras el commit: el reembolso nace
   * reservado (`gatewayRefundClaim`), por si el proceso muere sin respuesta. */
  asks_gateway?: boolean;
  /** QUI-1406 — la pasarela ya dijo que no la devuelve: la hace y la cierra una persona. */
  manual_payout?: boolean;
  /** QUI-1360 — abono hecho con saldo a favor (`SURPLUS_ABONO_REFERENCE`): no entró
   * por ningún medio de esta venta, así que lo devuelve y lo cierra una persona. */
  customer_credit?: boolean;
}

/** Lo que una cancelación dejó sin devolver (`completeCancellationNonCashRefunds`). */
export interface CancellationRefundOutcome {
  /** La pasarela no lo devolvió: se reintenta o se devuelve por otro medio. */
  manual_payout_total: number;
  /** Se había abonado con saldo a favor del cliente: falta devolvérselo. */
  customer_credit_total?: number;
  /** La pasarela todavía no confirma: aún no se puede devolver por otro medio. */
  awaiting_gateway_total: number;
  /** Lo que respondió la pasarela, si explicó por qué no. */
  gateway_message?: string;
}

/** One refund created by `recordCancellationPendingRefunds`, with its leg. */
export type CancellationLegRefundResult = Awaited<
  ReturnType<RefundFlowService['recordCancellationCashRefund']>
> & { leg: CancellationPendingLeg };

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface DishLedgerRow {
  id: number;
  refund_id: number;
  quantity: number;
  inventory_action: string | null;
}

type DishPartToBook = Pick<DishRefundPart, 'refund_item_id' | 'destination' | 'replaced_exits'> & {
  cost: number;
};

/** QUI-1419 — refunds from before each part had its own entry: `costs` goes by position. */
const unbookedParts = (parts: readonly DishRefundPart[], costs: readonly number[]): DishPartToBook[] =>
  parts.flatMap((part, index) =>
    part.booked_cost == null && costs[index] > 0 ? [{ ...part, cost: costs[index] }] : [],
  );

/** Drops what a rolled back transaction had collected. */
function clearDishPostCommit(postCommit: DishRefundPostCommit): void {
  postCommit.cancelledTicketIds.length = 0;
  postCommit.updatedTicketIds.length = 0;
  postCommit.reclassJobs.length = 0;
  postCommit.restockedExits.length = 0;
}

const CHANNEL_PAYMENT_STATES = ['succeeded', 'partially_refunded'];

/** What the gateway answered to a refund (`dispatchRefundProcessor`). */
interface GatewayReversalOutcome {
  status: 'completed' | 'failed' | 'processing';
  message?: string;
  refundId?: string;
  gatewayResponse?: unknown;
  /** Asking again would never work. */
  cannotReturn?: boolean;
}

type RefundLeg = {
  id: number;
  state: string;
  amount?: unknown;
  paid_at?: unknown;
  gateway_response?: unknown;
  transaction_id?: string | null;
  gateway_reference?: string | null;
  store_payment_method?: { system_payment_method?: { type?: string | null } | null } | null;
};

/**
 * Pagos de la venta que un reembolso puede enlazar, marcar o reversar, `id asc`.
 * QUI-1287: un abono en línea sin aprobar no es dinero recibido, y uno que quedó
 * entero por conciliar no es de la venta; el reembolso no los toca.
 * QUI-1311: tampoco un cobro en línea que sigue pendiente cuando la venta se pagó
 * por otro medio: marcarlo devuelto haría pasar por recibido un dinero que nunca
 * entró, y cancelar la orden lo devolvería.
 */
export function selectRefundableLegs<T extends RefundLeg>(
  payments: T[] | null | undefined,
): T[] {
  const received = (payments ?? []).some((p) => CHANNEL_PAYMENT_STATES.includes(p.state));
  const isOpenOnlineCharge = (p: T) =>
    p.state === 'pending' &&
    ['wompi', 'addi'].includes(p.store_payment_method?.system_payment_method?.type ?? '');
  return (payments ?? [])
    .filter(
      (p) =>
        ['succeeded', 'pending', 'partially_refunded'].includes(p.state) &&
        belongsToSale(p) &&
        !(received && isOpenOnlineCharge(p)),
    )
    .sort((a, b) => a.id - b.id);
}

/** QUI-1311 — lo que el cierre manual (`ManualRefundDeliveryService`) no puede
 * deducir de la fila: la propina que lleva (también 0) y el dinero que nunca se
 * asentó. */
function cancellationSnapshot(
  breakdown: { tip?: Prisma.Decimal.Value | null },
  leg?: CancellationPendingLeg,
): Record<string, number> {
  const unbooked = Number(leg?.unbooked_amount ?? 0);
  return {
    [REFUND_TIP_KEY]: Number(breakdown.tip ?? 0),
    ...(unbooked > 0 ? { [UNBOOKED_REFUND_KEY]: unbooked } : {}),
  };
}

/**
 * Estado de un pago tras reembolsar toda la venta. Con sobrante «Por conciliar»
 * todavía queda dinero del cliente en ese pago: no está devuelto del todo.
 */
export function fullyRefundedLegState(
  leg: RefundLeg,
): 'refunded' | 'partially_refunded' {
  return creditUnappliedAmount(leg) > 0 ? 'partially_refunded' : 'refunded';
}

/**
 * Pagos que pueden fijar el canal del reembolso, en orden determinista
 * (`id asc`). Solo cuentan los que de verdad retuvieron dinero
 * (`succeeded` / `partially_refunded`: un pago ya parcialmente devuelto sigue
 * siendo la fuente del dinero); un pago cancelado, fallido o reembolsado
 * nunca decide el canal. Si no hay ninguno (p.ej. cobro `pending` contra
 * entrega) se cae a los pagos `pending`, como el resto del flujo.
 */
export function selectRefundChannelPayments<T extends RefundLeg>(
  payments: T[] | null | undefined,
): T[] {
  const sorted = selectRefundableLegs(payments);
  const settled = sorted.filter((p) => CHANNEL_PAYMENT_STATES.includes(p.state));
  return settled.length > 0
    ? settled
    : sorted.filter((p) => p.state === 'pending');
}

/**
 * QUI-1287 — «Pago original» no puede devolver la venta por su pago en línea
 * (Wompi) aprobado:
 *   · Venta a crédito con al menos un abono en línea, aunque todo sea Wompi.
 *   · Pago en línea junto con otro método, incluidos los abonos de Cuentas por
 *     cobrar: usa un solo canal para todo el monto y daría por devuelto el
 *     dinero de Wompi sin pedírselo, o le pediría de más.
 * Una venta de contado pagada toda por Wompi no se bloquea aquí.
 */
export async function onlinePaymentBlocksOriginalRefund(
  client: Pick<StorePrismaService, 'ar_payments'>,
  order: { id: number; store_id: number },
  payments: Array<
    RefundLeg & {
      transaction_id?: string | null;
      store_payment_method?: {
        system_payment_method?: { type: string } | null;
      } | null;
    }
  >,
): Promise<boolean> {
  if (hasApprovedOnlineCreditPayment(payments)) return true;
  const isOnline = selectRefundableLegs(payments)
    .filter((p) => CHANNEL_PAYMENT_STATES.includes(p.state))
    .map(
      (p) =>
        !isDepositAdvancePayment(p.transaction_id) &&
        ['wompi', 'addi'].includes(p.store_payment_method?.system_payment_method?.type ?? ''),
    );
  if (!isOnline.includes(true)) return false;
  if (isOnline.includes(false)) return true;
  const receivableAbono = await client.ar_payments.findFirst({
    where: {
      payment_id: null,
      accounts_receivable: {
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        source_id: order.id,
      },
    },
    select: { id: true },
  });
  return receivableAbono !== null;
}

/**
 * QUI-1359 — el pago por Wompi consta como hecho por un medio sin tarjeta (PSE,
 * Nequi…), que Wompi no anula. Si la respuesta guardada no trae el medio devuelve
 * `false`: lo decide la consulta a Wompi al pedir la devolución.
 */
export function paidWithoutCardOnWompi(payment: { gateway_response?: unknown }): boolean {
  const response = payment.gateway_response as any;
  const txn =
    response?.data?.transaction ??
    response?.transaction ??
    response?.provider_response ??
    response?.data ??
    response;
  const type = txn?.payment_method_type ?? txn?.payment_method?.type;
  return typeof type === 'string' && type !== '' && type !== 'CARD';
}

/**
 * Tipo del método con el que se cobró el pago. QUI-1194: a recognized deposit
 * advance reads as method-less (non-cash channel), as before it carried a method.
 */
function refundPaymentType(
  payment: Pick<RefundLeg, 'transaction_id' | 'store_payment_method'> | null | undefined,
): string | null {
  return payment && isDepositAdvancePayment(payment.transaction_id)
    ? null
    : (payment?.store_payment_method?.system_payment_method?.type ?? null);
}

/** Resumen previo de un reembolso. */
export interface RefundPreviewResult extends RefundCalculationResult {
  items: Array<
    RefundCalculationResult['items'][number] & {
      /**
       * QUI-1376 — parte de la línea volvió con la ruta y parte la tiene el
       * cliente: hay que decir de cuáles son estas (entre `min` y `max`).
       */
      route_return?: { min: number; max: number };
    }
  >;
  /** QUI-1359 — por qué «Pago original» no puede devolver esta selección. */
  original_payment_block?: { code: string; message: string };
  /** QUI-1359 — Wompi ya anuló un pago de la venta: por otro medio hay que confirmarlo. */
  voided_payment?: { amount: number; code: string; message: string };
}

export interface RefundAllocationLeg {
  payment_id: number;
  type: string | null;
  /** Monto aún devolvible por este pago (monto cobrado - ya devuelto). */
  capacity: number;
}

export interface RefundAllocationTramo {
  payment_id: number;
  type: string | null;
  amount: number;
}

/**
 * Reparte el monto de un reembolso entre varios pagos: primero los pagos en
 * efectivo (por id) hasta su capacidad, luego el resto en orden de id. Trabaja
 * en centavos. Lo que no cabe en ningún pago (datos inconsistentes) NO se
 * reasigna: queda en `unallocated`.
 */
export function allocateRefundAcrossPayments(
  total: number,
  legs: RefundAllocationLeg[],
): { tramos: RefundAllocationTramo[]; unallocated: number } {
  const isCash = (l: RefundAllocationLeg) =>
    resolveEffectiveRefundChannel('original_payment', l.type) === 'cash';
  const ordered = [
    ...legs.filter(isCash).sort((a, b) => a.payment_id - b.payment_id),
    ...legs.filter((l) => !isCash(l)).sort((a, b) => a.payment_id - b.payment_id),
  ];
  let remaining = Math.round(total * 100);
  const tramos: RefundAllocationTramo[] = [];
  for (const leg of ordered) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Math.max(0, Math.round(leg.capacity * 100)));
    if (take <= 0) continue;
    tramos.push({ payment_id: leg.payment_id, type: leg.type, amount: take / 100 });
    remaining -= take;
  }
  return { tramos, unallocated: remaining / 100 };
}

/**
 * QUI-893 — ¿este reembolso saca billetes del cajón? Espejo de
 * `buildRefundMovementTramos`: con `original_payment` y varios pagos manda el
 * reparto, que toma primero los pagos en efectivo CON capacidad restante
 * (`remaining[i]`, monto del pago menos lo ya reembolsado; sin dato se asume
 * capacidad). Si el efectivo ya se devolvió completo, el reparto va a los
 * otros pagos y no toca el cajón. En otro caso decide el canal: `cash` toca el
 * cajón; pasarela, transferencia y saldo interno no.
 */
export function refundTouchesCashDrawer(
  refundMethod: string,
  effectiveChannel: EffectiveRefundChannel,
  paymentTypes: ReadonlyArray<string | null>,
  remaining?: ReadonlyArray<number>,
): boolean {
  if (refundMethod === 'original_payment' && paymentTypes.length > 1) {
    return paymentTypes.some(
      (type, index) =>
        resolveEffectiveRefundChannel('original_payment', type) === 'cash' &&
        (remaining?.[index] ?? Number.POSITIVE_INFINITY) > 0,
    );
  }
  return effectiveChannel === 'cash';
}

/**
 * Método con el que se asienta un movimiento NO efectivo: el tipo real del
 * pago cuando coincide con el canal por el que salió el dinero; si el
 * operador eligió otro canal (p.ej. pago en efectivo devuelto a saldo
 * interno), el canal — nunca `cash`, que alteraría el arqueo.
 */
export function resolveNonCashMovementMethod(
  paymentType: string | null | undefined,
  channel: EffectiveRefundChannel,
): string {
  if (
    paymentType &&
    resolveEffectiveRefundChannel('original_payment', paymentType) === channel
  ) {
    return paymentType;
  }
  return channel;
}

/**
 * Por dónde salió cada parte de un reembolso de una venta pagada con billetera y
 * otros medios. `effectiveChannel` sale del primer pago de la orden, no del que
 * se devolvió: `null` (basta con él) solo si todo salió justo por ese canal.
 */
export function splitWalletPayouts(
  tramos: ReadonlyArray<{ amount: number; method: string }>,
  effectiveChannel: EffectiveRefundChannel,
): { effective_channel: EffectiveRefundChannel; amount: number }[] | null {
  const byChannel = new Map<EffectiveRefundChannel, number>();
  for (const tramo of tramos) {
    const channel = resolveEffectiveRefundChannel('original_payment', tramo.method);
    byChannel.set(channel, (byChannel.get(channel) ?? 0) + toCents(tramo.amount));
  }
  if (byChannel.size === 0) return null;
  if (byChannel.size === 1 && byChannel.has(effectiveChannel)) return null;
  return [...byChannel].map(([effective_channel, cents]) => ({
    effective_channel, amount: fromCents(cents),
  }));
}

@Injectable()
export class RefundFlowService {
  private readonly logger = new Logger(RefundFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly calculationService: RefundCalculationService,
    private readonly stockLevelManager: StockLevelManager,
    private readonly settingsService: SettingsService,
    private readonly sessionsService: SessionsService,
    private readonly movementsService: MovementsService,
    // QUI-431 — serial pool + enforcement (no-op for non-serialized products).
    private readonly serialEnforcement: SerialNumberEnforcementService,
    private readonly serialNumbers: InventorySerialNumbersService,
    // QUI-457 — credit customer wallet on `store_credit` refunds.
    private readonly walletService: WalletService,
    private readonly walletBalance: WalletBalanceService,
    // refund-gateway-fix (W2-A): the dispatch path now calls
    // PaymentGatewayService.reversePaymentWithProcessor() in-process. The
    // previous async round-trip via an event listener left many refunds
    // stranded in pending_approval when the listener was never
    // registered. forwardRef resolves the PaymentsModule ↔ OrderFlowModule
    // cycle (see order-flow.module.ts:39).
    @Inject(forwardRef(() => PaymentGatewayService))
    private readonly paymentGatewayService: PaymentGatewayService,
    private readonly manualRefundDelivery: ManualRefundDeliveryService,
    // CP-REFUND-FLOW-REDESIGN paso 6 — dish branch (KDS cancel + COGS
    // reclass). `@Optional()` so the historic spec constructions keep
    // working (same pattern as OrderFlowService:kitchenFireService); in
    // prod both providers always resolve via KitchenFireModule /
    // AccountingModule (see order-flow.module.ts). A dish line with no
    // KitchenFireService fails LOUD in-tx (never skips the KDS silently);
    // a missing AutoEntryService degrades to a logged error post-commit
    // (the refund is already committed by then).
    @Optional() private readonly kitchenFireService?: KitchenFireService,
    @Optional() private readonly autoEntryService?: AutoEntryService,
    // Release-853 (paso 7) — re-agregación del caché de cobertura por línea
    // (`recomputeLineCache`). `@Optional()` por la misma razón que los dos
    // de arriba: los specs históricos construyen sin él; en prod siempre
    // resuelve (mismo módulo, sin ciclo). Donde falta, el caché no se
    // re-agrega — todos los llamados van con `?.` por eso.
    @Optional() private readonly coverageService?: RefundCoverageService,
    // Plan order-truth-and-invoice-tz — Paso 6. Único escritor de
    // `order_events`. `@Optional()` por el mismo motivo que los tres de
    // arriba: no romper los specs históricos que construyen el servicio a
    // mano. En prod siempre resuelve vía `OrderHistoryModule` (importado en
    // `order-flow.module.ts`, mismo módulo que provee este servicio).
    @Optional() private readonly orderHistoryService?: OrderHistoryService,
    // QUI-1210 S4 — `OrderFlowService` already depends on this service, so the
    // cancel core for a refund before delivery is resolved lazily (no cycle).
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /** QUI-1210 S4 — `OrderFlowService`, resolved at call time (see `moduleRef`). */
  private async resolveOrderFlowService(): Promise<OrderFlowService> {
    // Runtime import keeps the file-level import cycle type-only.
    const { OrderFlowService: OrderFlowServiceToken } = await import('../order-flow.service');
    const service = this.moduleRef?.get(OrderFlowServiceToken, { strict: false });
    if (!service) {
      throw new InternalServerErrorException(
        'OrderFlowService no disponible en RefundFlowService (revisar imports de OrderFlowModule)',
      );
    }
    return service;
  }

  /** QUI-1210 S4.5 — before delivery the refund needs the order fully paid. */
  private assertPreDeliveryRefundFullyPaid(order: {
    grand_total: Prisma.Decimal | number | string | null;
    tip_amount?: Prisma.Decimal | number | string | null;
    payments?: ReadonlyArray<{
      id?: number;
      state: string;
      amount?: unknown;
      withheld_amount?: unknown;
      gateway_response?: unknown;
    }>;
    refunds?: ReadonlyArray<{ state: string; amount?: unknown; refund_items?: unknown }>;
  }): void {
    const paid = isOrderFullyPaid({
      grand_total: order.grand_total,
      tip_amount: order.tip_amount,
      payments: (order.payments ?? []).map((p) => ({
        id: p.id,
        state: p.state,
        amount: (p.amount ?? 0) as Prisma.Decimal,
        withheld_amount: (p.withheld_amount ?? 0) as Prisma.Decimal,
        gateway_response: p.gateway_response,
      })),
      refunds: (order.refunds ?? []).map((r) => ({
        ...r,
        amount: (r.amount ?? 0) as Prisma.Decimal,
      })),
    } as any);
    if (!paid) {
      throw new VendixHttpException(ErrorCodes.REFUND_PRE_DELIVERY_NOT_FULLY_PAID_001);
    }
  }

  /**
   * QUI-1210 — writes off an undelivered line that was never deducted. The sale
   * may hold its reservation in any sellable warehouse, even split over
   * several, so the units leave from the warehouses that held them; only what
   * had no reservation leaves from the chosen one. Writing off elsewhere would
   * leave the damaged units sellable where they are.
   *
   * The release runs BEFORE the write-off (afterwards it would add the units
   * back as available), and the write-off is never floored at 0: without enough
   * stock the whole refund is refused. Returns the warehouses that moved.
   */
  private async writeOffReservedLine(
    tx: Prisma.TransactionClient,
    orderId: number,
    writeOff: Parameters<StockLevelManager['updateStock']>[0],
  ): Promise<number[]> {
    const units = -writeOff.quantity_change;
    const unitsByLocation = new Map<number, number>();
    await this.stockLevelManager.releaseReservationQuantity(
      'order',
      orderId,
      writeOff.product_id,
      writeOff.variant_id,
      units,
      'cancelled',
      tx,
      { releasedByLocation: unitsByLocation },
    );
    const released = [...unitsByLocation.values()].reduce((sum, n) => sum + n, 0);
    if (units > released) {
      unitsByLocation.set(
        writeOff.location_id,
        (unitsByLocation.get(writeOff.location_id) ?? 0) + units - released,
      );
    }
    for (const [location_id, quantity] of unitsByLocation) {
      try {
        await this.stockLevelManager.updateStock(
          { ...writeOff, location_id, quantity_change: -quantity, validate_availability: true },
          tx,
        );
      } catch (error) {
        // `validate_availability` refuses with a plain ConflictException.
        if (error instanceof ConflictException) {
          throw new VendixHttpException(ErrorCodes.REFUND_WRITE_OFF_STOCK_001, undefined, {
            product_id: writeOff.product_id,
            location_id,
            quantity,
          });
        }
        throw error;
      }
    }
    return [...unitsByLocation.keys()];
  }

  /** Cash cancellation uses the same refund document and ceiling as returns,
   * but deliberately does not invoke createRefund's stock or cash-register
   * side effects: cancelOrder already owns those effects exactly once.
   */
  async recordCancellationCashRefund(
    tx: Prisma.TransactionClient,
    order: {
      id: number;
      store_id: number;
      stores?: { organization_id: number | null } | null;
      grand_total: Prisma.Decimal;
      tax_amount: Prisma.Decimal;
      shipping_cost: Prisma.Decimal;
      shipping_tax_amount: Prisma.Decimal;
      shipping_tax_type: string | null;
      tip_amount?: Prisma.Decimal | null;
      retained_remainder?: Prisma.Decimal;
      currency: string | null;
      payments: { id: number; state: string }[];
    },
    paymentIds: number[],
    amount: Prisma.Decimal,
    reason: string,
    /** QUI-576 — retención sufrida que saldaron esos pagos (`withheld_amount`). */
    withheldAmount: Prisma.Decimal.Value = 0,
  ) {
    const breakdown = await this.calculationService.calculateCancellationCashRefund(
      order.id, amount, tx, order, withheldAmount,
    );
    const refund = await tx.refunds.create({
      data: {
        order_id: order.id,
        payment_id: paymentIds.length === 1 ? paymentIds[0] : null,
        // QUI-576 (regla A) — documental = lo saldado; sale `breakdown.cash`.
        amount: breakdown.amount,
        withholding_reversed: breakdown.withholdingReversal,
        subtotal_refund: breakdown.subtotal,
        tax_refund: breakdown.tax,
        shipping_refund: breakdown.shipping,
        currency: order.currency,
        reason,
        notes: cashCancellationNotes(paymentIds),
        gateway_response: cancellationSnapshot(breakdown),
        refund_method: 'cash',
        state: 'processing',
        processed_by_user_id: RequestContextService.getUserId(),
        requested_at: new Date(),
        processed_at: null,
      },
    });
    // Plan order-truth-and-invoice-tz — Paso 6. Reembolso documental de la
    // cancelación (no cambia `orders.state`: cancelOrder ya registra su
    // propio `state_changed` a 'cancelled' en el mismo tx).
    await this.orderHistoryService?.record(tx, {
      orderId: order.id,
      storeId: order.store_id,
      organizationId: order.stores?.organization_id ?? null,
      type: 'refund_created',
      paymentId: paymentIds.length === 1 ? paymentIds[0] : null,
      amount: breakdown.amount.toString(),
      payload: { reason, refund_id: refund.id, refund_method: 'cash' },
    });
    return { refund, breakdown };
  }

  /** ADR-13 (supersedes ADR-12's `requested`) — one `processing` refund per
   * settled non-cash leg, created inside the caller's cancel transaction
   * BEFORE the atomic claim, so a lost race rolls every leg back with the
   * claim. `processing` is a ledger state (reserves ceiling and coverage);
   * the caller marks the payments `cancelled` in the same tx and, after the
   * commit, `completeCancellationNonCashRefunds` closes every leg in the act.
   *
   * `alreadyPlanned` is the cash amount the caller already recorded in this
   * same transaction: the cumulative ceiling (cash + every leg) is checked
   * ONCE against `grand_total` here, because per-leg checks alone would let
   * cash 60 + card 60 pass a ceiling of 100.
   *
   * `refund_method` is the domain vocabulary for "return via the original
   * rail" (`original_payment` → 1110 fallback in accounting); the concrete
   * rail travels on the linked payment row and in `notes`. Manual closure
   * overwrites it with the real payout channel anyway (historical rows only).
   */
  async recordCancellationPendingRefunds(
    tx: Prisma.TransactionClient,
    order: {
      id: number;
      store_id: number;
      stores?: { organization_id: number | null } | null;
      grand_total: Prisma.Decimal;
      tax_amount: Prisma.Decimal;
      shipping_cost: Prisma.Decimal;
      shipping_tax_amount: Prisma.Decimal;
      shipping_tax_type: string | null;
      tip_amount?: Prisma.Decimal | null;
      retained_remainder?: Prisma.Decimal;
      currency: string | null;
      payments: { id: number; state: string }[];
    },
    legs: CancellationPendingLeg[],
    reason: string,
    alreadyPlanned: Prisma.Decimal = new Prisma.Decimal(0),
  ) {
    if (legs.length === 0) {
      return [];
    }
    // B19: el tramo de cancelación sale del propio pago (que puede estar ya
    // anulado en esta tx): el tope por pagos no aplica a este carril.
    const ceiling = order.retained_remainder
      ? { max_refundable: order.retained_remainder.toNumber() }
      : await this.calculationService.calculate(
          { order_id: order.id, items: [], include_shipping: false, skip_paid_cap: true }, tx,
        );
    // QUI-576 — el techo se mide contra lo documental (lo saldado).
    const plannedTotal = legs.reduce(
      (acc, leg) =>
        acc
          .plus(new Prisma.Decimal(leg.amount as any))
          .plus(new Prisma.Decimal(leg.withheld_amount ?? 0)),
      new Prisma.Decimal(alreadyPlanned as any),
    );
    if (plannedTotal.greaterThan(new Prisma.Decimal(ceiling.max_refundable).plus(0.01))) {
      throw new VendixHttpException(
        ErrorCodes.REF_VALIDATE_001,
        `Cancellation refunds ${plannedTotal.toString()} exceed the remaining refundable total ${ceiling.max_refundable.toFixed(2)}`,
      );
    }
    const created: CancellationLegRefundResult[] = [];
    let totals = order;
    for (const leg of legs) {
      const hasPayment = leg.payment_id != null;
      const hasArPayment = leg.ar_payment_id != null;
      if (hasPayment === hasArPayment) {
        throw new VendixHttpException(
          ErrorCodes.REF_VALIDATE_001,
          'Cancellation refund leg must reference exactly one of payment_id or ar_payment_id',
        );
      }
      const amount = new Prisma.Decimal(leg.amount as any);
      if (amount.lessThanOrEqualTo(0)) {
        this.logger.warn(
          `recordCancellationPendingRefunds: skipping zero-value leg of order #${order.id} ` +
            `(payment_id=${leg.payment_id ?? 'n/a'} ar_payment_id=${leg.ar_payment_id ?? 'n/a'}): nothing to return`,
        );
        continue;
      }
      const legKey = hasPayment ? `p${leg.payment_id}` : `ar${leg.ar_payment_id}`;
      const refundTransactionId = buildCancellationRefundTxId(order.id, legKey);
      const existing = await tx.refunds.findFirst({
        where: { refund_transaction_id: refundTransactionId },
        select: { id: true },
      });
      if (existing) {
        this.logger.warn(
          `recordCancellationPendingRefunds: refund for leg ${legKey} of order #${order.id} ` +
            `already exists (#${existing.id}) — skipping duplicate`,
        );
        continue;
      }
      const breakdown = await this.calculationService.calculateCancellationRefund(
        order.id, amount, tx, totals, undefined, leg.withheld_amount ?? 0, leg.unbooked_amount ?? 0,
      );
      totals = totalsAfterRefund(totals, breakdown, leg.unbooked_amount ?? 0);
      const refund = await tx.refunds.create({
        data: {
          order_id: order.id,
          payment_id: leg.payment_id ?? null,
          ar_payment_id: leg.ar_payment_id ?? null,
          // QUI-576 (regla A) — documental = lo saldado; sale `breakdown.cash`.
          amount: breakdown.amount,
          withholding_reversed: breakdown.withholdingReversal,
          subtotal_refund: breakdown.subtotal,
          tax_refund: breakdown.tax,
          shipping_refund: breakdown.shipping,
          currency: order.currency,
          reason,
          notes: `Cancelación ADR-13; pierna ${leg.method_label}`,
          refund_method: 'original_payment',
          refund_transaction_id: refundTransactionId,
          gateway_response: {
            ...cancellationSnapshot(breakdown, leg),
            ...(leg.asks_gateway ? gatewayRefundClaim() : {}),
            ...(leg.manual_payout ? { manual_payout_required: true, gateway_cannot_return: true } : {}),
            ...(leg.customer_credit
              ? { manual_payout_required: true, gateway_cannot_return: true, customer_credit: true }
              : {}),
          },
          state: 'processing',
          processed_by_user_id: RequestContextService.getUserId(),
          requested_at: new Date(),
          processed_at: null,
        },
      });
      await this.orderHistoryService?.record(tx, {
        orderId: order.id,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id ?? null,
        type: 'refund_created',
        paymentId: leg.payment_id ?? null,
        amount: breakdown.amount.toString(),
        payload: { reason, refund_id: refund.id, refund_method: 'original_payment', ar_payment_id: leg.ar_payment_id ?? null },
      });
      created.push({ refund, breakdown, leg });
    }
    return created;
  }

  async completeCancellationCashRefund(refundId: number) {
    return this.prisma.refunds.update({
      where: { id: refundId },
      data: { state: 'completed', processed_at: new Date(), updated_at: new Date() },
    });
  }

  async emitCancellationCashRefund(
    order: { id: number; store_id: number; grand_total: Prisma.Decimal },
    result: Awaited<ReturnType<RefundFlowService['recordCancellationCashRefund']>>,
  ) {
    await this.emitCancellationRefundCompleted(order, result, 'cash', 'cash');
  }

  /** `refund.completed` of a cancellation refund (cash or non-cash leg):
   * same payload, the channel decides the journal credit side. */
  private async emitCancellationRefundCompleted(
    order: { id: number; store_id: number; grand_total: Prisma.Decimal },
    result: Awaited<ReturnType<RefundFlowService['recordCancellationCashRefund']>>,
    refundMethod: string,
    effectiveChannel: EffectiveRefundChannel,
    /** QUI-1311 — dinero devuelto que nunca se asentó: sale del asiento. */
    unbookedAmount = 0,
  ) {
    const money = new Prisma.Decimal(result.breakdown.cash ?? result.breakdown.amount);
    const bookedMoney = money.minus(unbookedAmount);
    const store = await this.prisma.stores.findUnique({
      where: { id: order.store_id }, select: { organization_id: true },
    });
    if (!store) {
      this.logger.error(`Refund #${result.refund.id}: store #${order.store_id} missing; accounting event not emitted`);
      return;
    }
    const items = await this.prisma.order_items.findMany({
      where: { order_id: order.id },
      select: { order_item_taxes: { select: { tax_type: true, tax_amount: true } } },
    });
    const tax_breakdown = scaleBreakdownToTotal(
      buildTaxBreakdown(items.flatMap((item) => item.order_item_taxes || [])),
      Number(result.breakdown.tax),
    );
    if (result.breakdown.shippingTax.greaterThan(0) && result.breakdown.shippingTaxType) {
      if (tax_breakdown.length === 0 && result.breakdown.tax.greaterThan(0)) {
        tax_breakdown.push({ tax_type: 'iva', tax_amount: Number(result.breakdown.tax) });
      }
      tax_breakdown.push({
        tax_type: result.breakdown.shippingTaxType as TaxBreakdownItem['tax_type'],
        tax_amount: Number(result.breakdown.shippingTax),
      });
    }
    const totalTax = result.breakdown.tax.plus(result.breakdown.shippingTax);
    // QUI-576 (regla A) — `amount` es el dinero que sale (neto); el asiento
    // reconstruye el valor devuelto (bruto) = amount + Σ withholding_reversal
    // y acredita la 1355xx. Sin retención el payload es el histórico.
    const withholdingReversalLines = result.breakdown.withholdingReversalLines ?? [];
    const tip = Number(result.breakdown.tip ?? 0);
    this.eventEmitter.emit('refund.completed', {
      refund_id: result.refund.id,
      order_id: order.id,
      organization_id: store.organization_id,
      store_id: order.store_id,
      amount: bookedMoney.toNumber(),
      subtotal: new Prisma.Decimal(result.breakdown.subtotal).minus(unbookedAmount).toNumber(),
      tax: Number(totalTax),
      tax_amount: Number(totalTax),
      tax_breakdown,
      shipping: Number(result.breakdown.shipping),
      is_full_refund: result.breakdown.amount.equals(order.grand_total),
      user_id: RequestContextService.getUserId(),
      refund_method: refundMethod,
      effective_channel: effectiveChannel,
      ...(withholdingReversalLines.length > 0
        ? { withholding_reversal: withholdingReversalLines }
        : {}),
      // Every collection credits the tip to its own liability, invoiced or not:
      // the refund always takes it from there, same as `createRefund`.
      ...(tip > 0 ? { tip_amount: tip } : {}),
      // Nada de lo devuelto se asentó: pantallas y caché se enteran, el libro no.
      ...(unbookedAmount > 0 && bookedMoney.lte(0)
        ? { accounting_delivery: 'not_booked' as const }
        : {}),
    });
  }

  /**
   * ADR-13 — completes, right after the cancel commit, every non-cash leg
   * created by `recordCancellationPendingRefunds`. A leg paid through an
   * API-reversible gateway is asked to that gateway first (same call as QUI-1359)
   * and only its confirmation completes the refund: otherwise it stays
   * `processing` until somebody asks again (`retryCancellationGatewayRefund`) or
   * returns the money and closes it (`manuallyResolveRefund`, which owns the
   * history, cash and accounting effects). A completed leg writes the
   * `refund_resolved` history, the non-cash cash-ledger counter-movement, the
   * wallet credit (store_credit) and a single `refund.completed`. Never throws:
   * the cancellation already committed; every failure is logged + audited.
   */
  async completeCancellationNonCashRefunds(
    order: { id: number; store_id: number; order_number?: string | null; grand_total: Prisma.Decimal },
    results: CancellationLegRefundResult[],
    options: { keepGatewayFunds?: boolean } = {},
  ): Promise<CancellationRefundOutcome> {
    let manual = new Prisma.Decimal(0);
    let awaiting = new Prisma.Decimal(0);
    let credit = new Prisma.Decimal(0);
    let message: string | undefined;
    for (const result of results) {
      const money = result.breakdown.cash ?? result.breakdown.amount;
      // Already saved as pending: closing it here would say it was returned.
      if (result.leg.customer_credit) {
        credit = credit.plus(money);
        this.announceCancellationUnreturned(order, result, 'manual_payout');
        continue;
      }
      try {
        const left = await this.completeCancellationNonCashLeg(order, result, options);
        if (!left) continue;
        if (left.status === 'awaiting_gateway') awaiting = awaiting.plus(money);
        else {
          manual = manual.plus(money);
          message ??= left.message;
        }
        this.announceCancellationUnreturned(order, result, left.status);
      } catch (error) {
        // The refund was born reserved: it stays `processing`, never as returned.
        // If it was already closed, only what follows failed: the money did leave.
        const saved = result.leg.asks_gateway
          ? await this.prisma.refunds
              .findFirst({ where: { id: result.refund.id }, select: { state: true } })
              .catch(() => null)
          : null;
        if (result.leg.asks_gateway && saved?.state !== 'completed') {
          awaiting = awaiting.plus(money);
          this.announceCancellationUnreturned(order, result, 'awaiting_gateway');
        }
        this.logger.error(
          `Order #${order.id}: cancellation refund #${result.refund.id} completion failed: ${error instanceof Error ? error.message : String(error)}`,
          error instanceof Error ? error.stack : undefined,
        );
        await this.auditCancellationRefundIssue(
          order, result.refund.id, result.leg.payment_id ? [result.leg.payment_id] : [],
          'completion_failed', error,
        );
      }
    }
    return {
      manual_payout_total: manual.toNumber(),
      awaiting_gateway_total: awaiting.toNumber(),
      ...(credit.greaterThan(0) ? { customer_credit_total: credit.toNumber() } : {}),
      ...(message ? { gateway_message: message } : {}),
    };
  }

  /** Automatic cancellations have nobody reading the answer: the store is told. */
  private announceCancellationUnreturned(
    order: { id: number; store_id: number; order_number?: string | null },
    result: CancellationLegRefundResult,
    status: 'manual_payout' | 'awaiting_gateway',
  ): void {
    const event: CancellationUnreturnedEvent = {
      store_id: order.store_id,
      order_id: order.id,
      order_number: order.order_number ?? null,
      refund_id: result.refund.id,
      amount: Number(result.breakdown.cash ?? result.breakdown.amount),
      awaiting_gateway: status === 'awaiting_gateway',
      ...(result.leg.customer_credit ? { customer_credit: true } : {}),
    };
    this.eventEmitter.emit(CANCELLATION_UNRETURNED_EVENT, event);
  }

  /**
   * Asks the gateway for the whole payment of a cancelled sale, with no transaction
   * open and without saving anything: the caller already reserved the refund and
   * saves the answer once. Never throws.
   */
  private async askGatewayForCancelledPayment(
    payment: RefundLeg,
    methodType: string,
    amount: number,
  ): Promise<GatewayReversalOutcome> {
    // Wompi solo sabe anular el cobro completo: si se devuelve una parte, también
    // saldría el resto (p. ej. un sobrante que ya es saldo a favor del cliente).
    // Addi sí devuelve una parte.
    if (methodType !== 'addi' && toCents(amount) + 1 < toCents(payment.amount)) {
      return {
        status: 'failed', message: 'La pasarela solo devuelve el pago completo.', cannotReturn: true,
      };
    }
    try {
      const transactionId =
        methodType === 'wompi'
          ? await this.paymentGatewayService.ensureWompiTransactionId(payment)
          : payment.transaction_id;
      if (!transactionId) {
        return { status: 'failed', message: ErrorCodes.REFUND_GATEWAY_NOT_FOUND_001.devMessage };
      }
      const result = await this.paymentGatewayService.reversePaymentWithProcessor(
        transactionId,
        amount,
        { cancelledSale: true },
      );
      return {
        status:
          result.status === 'succeeded'
            ? 'completed'
            : result.status === 'failed' ? 'failed' : 'processing',
        message: result.message,
        refundId: result.refundId,
        gatewayResponse: result.gatewayResponse,
      };
    } catch (error) {
      return { status: 'failed', message: errorText(error) };
    }
  }

  /**
   * The gateway did not return a cancelled sale: the refund stays `processing`, with
   * its provisional reference so the real receipt can replace it. An unconfirmed
   * answer also waits (`late_void_until`) before it can be paid out another way.
   * `pendingVoidUntil`: an earlier request is still unanswered until then. A later
   * attempt that fails says nothing about it, so that wait is kept.
   * `returned`: its own notice says it did return it. `closed`: somebody closed it.
   */
  private async leaveCancellationRefundOpen(
    order: { id: number; store_id: number },
    refundId: number,
    keep: Record<string, unknown>,
    outcome: GatewayReversalOutcome,
    pendingVoidUntil?: string,
  ): Promise<'manual_payout' | 'awaiting_gateway' | 'returned' | 'closed'> {
    const wait =
      outcome.status === 'processing'
        ? lateVoidWait()
        : minutesUntil(pendingVoidUntil) > 0 ? { late_void_until: pendingVoidUntil } : null;
    return this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, order.id, order.store_id);
      // El aviso de la pasarela pudo llegar mientras tanto: pedir que lo
      // devuelvan a mano sería la segunda vez.
      if (await lockRefundAndReadVoidNotice(tx, refundId)) return 'returned' as const;
      const { count } = await tx.refunds.updateMany({
        where: { id: refundId, state: 'processing' },
        data: {
          gateway_response: {
            ...keep,
            ...(wait
              ? { awaiting_gateway: true, ...wait, gateway: outcome.gatewayResponse ?? null }
              : { manual_payout_required: true }),
            ...(outcome.cannotReturn ? { gateway_cannot_return: true } : {}),
            message: outcome.message ?? null,
          } as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
      if (count === 0) return 'closed' as const;
      return wait ? ('awaiting_gateway' as const) : ('manual_payout' as const);
    });
  }

  /**
   * The gateway did return the money: whatever happens next, the refund must say so,
   * or somebody would return it again. If it was closed by hand meanwhile it is
   * treated as the gateway's own notice, which tells the store about a double payout.
   */
  private async keepGatewayReturned(
    order: { id: number; store_id: number },
    refundId: number,
    paymentId: number,
    keep: Record<string, unknown>,
    outcome: GatewayReversalOutcome,
  ): Promise<boolean> {
    const { count } = await this.prisma.refunds.updateMany({
      where: { id: refundId, state: { in: ['processing', 'failed'] } },
      data: {
        state: 'processing',
        gateway_response: {
          ...keep,
          gateway_reversed: true,
          message: outcome.message ?? null,
          gateway_refund_id: outcome.refundId ?? null,
          gateway: outcome.gatewayResponse ?? null,
        } as Prisma.InputJsonObject,
        updated_at: new Date(),
      },
    });
    if (count > 0) return true;
    await this.recordGatewayVoid({ paymentId, orderId: order.id, storeId: order.store_id });
    return false;
  }

  /**
   * Asks the gateway again for the money of a sale that was already cancelled and
   * whose refund is still open. The refund is reserved under the order lock before
   * the call, so two people (or two clicks) make a single request. Wompi's client
   * reads the payment first: if it was voided meanwhile it is not asked twice.
   * Confirmed, it is closed like any gateway refund closed from the order.
   */
  async retryCancellationGatewayRefund(orderId: number, refundId: number, userId: number) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { id: true, store_id: true },
    });
    if (!order) throw new NotFoundException(`Order #${orderId} not found`);

    const claim = await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, orderId, order.store_id);
      await tx.$queryRaw`SELECT id FROM refunds WHERE id = ${refundId} FOR UPDATE`;
      const refund = await tx.refunds.findFirst({ where: { id: refundId, order_id: orderId } });
      if (!refund) throw new NotFoundException(`Refund #${refundId} not found`);
      const open = readOpenGatewayRefund(refund.gateway_response);
      const payment = refund.payment_id
        ? await tx.payments.findFirst({
            where: { id: refund.payment_id },
            include: {
              store_payment_method: { select: { system_payment_method: { select: { type: true } } } },
            },
          })
        : null;
      const methodType = refundPaymentType(payment);
      // With earlier refunds, cancelling leaves the payment as refunded.
      const current = await tx.orders.findFirst({ where: { id: orderId }, select: { state: true } });
      const cancelledPayment =
        payment?.state === 'cancelled' ||
        (current?.state === 'cancelled' &&
          (payment?.state === 'refunded' || payment?.state === 'partially_refunded'));
      if (
        refund.state !== 'processing' ||
        !isCancellationRefundPlaceholder(refund.refund_transaction_id) ||
        !payment ||
        !cancelledPayment ||
        !methodType ||
        !(API_REVERSIBLE_REFUND_PROCESSORS as readonly string[]).includes(methodType)
      ) {
        throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
      }
      if (open.gateway_reversed) throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_CHANNEL_001);
      if (open.answer_due_at && Date.parse(open.answer_due_at) > Date.now()) {
        throw new VendixHttpException(
          ErrorCodes.REFUND_GATEWAY_ANSWERING_001,
          `${ErrorCodes.REFUND_GATEWAY_ANSWERING_001.devMessage} ${waitText(minutesUntil(open.answer_due_at))}`,
          { retry_at: open.answer_due_at },
        );
      }
      const saved = open as Record<string, unknown>;
      // What the accounting of its close cannot deduce from the row.
      const keep = Object.fromEntries(
        [REFUND_TIP_KEY, UNBOOKED_REFUND_KEY].filter((key) => key in saved).map((key) => [key, saved[key]]),
      );
      await tx.refunds.updateMany({
        where: { id: refundId, state: 'processing' },
        data: {
          gateway_response: { ...keep, ...gatewayRefundClaim() } as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
      const cash = new Prisma.Decimal(refund.amount).minus(refund.withholding_reversed ?? 0).toNumber();
      return { payment, methodType, cash, keep, pendingVoidUntil: open.late_void_until };
    });

    const { payment, methodType, cash, keep, pendingVoidUntil } = claim;
    const outcome: GatewayReversalOutcome =
      readVoidNoticedAt(payment.gateway_response) !== null
        ? { status: 'completed' }
        : await this.askGatewayForCancelledPayment(payment, methodType, cash);

    if (outcome.status !== 'completed') {
      const left = await this.leaveCancellationRefundOpen(
        order, refundId, keep, outcome, pendingVoidUntil,
      );
      if (left === 'closed') throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
      if (left === 'manual_payout') {
        const base = ErrorCodes.REFUND_CANCELLED_REJECTED_001.devMessage;
        throw new VendixHttpException(
          ErrorCodes.REFUND_CANCELLED_REJECTED_001,
          outcome.message ? `${base} Motivo: ${outcome.message}` : base,
          { refund_id: refundId },
        );
      }
      if (left === 'awaiting_gateway') {
        return this.prisma.refunds.findFirst({ where: { id: refundId, order_id: orderId } });
      }
    }
    if (!(await this.keepGatewayReturned(order, refundId, payment.id, keep, outcome))) {
      throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
    }
    return this.manuallyResolveRefund(
      orderId, refundId, 'completed', 'La pasarela confirmó la devolución al pedirla otra vez.',
      userId, outcome.refundId ?? `void_${payment.transaction_id}`, RefundPayoutChannel.GATEWAY,
    );
  }

  private async completeCancellationNonCashLeg(
    order: { id: number; store_id: number; grand_total: Prisma.Decimal },
    result: CancellationLegRefundResult,
    options: { keepGatewayFunds?: boolean } = {},
  ): Promise<{ status: 'manual_payout' | 'awaiting_gateway'; message?: string } | void> {
    const { refund, breakdown, leg } = result;
    const userId = RequestContextService.getUserId();
    const paymentIds = leg.payment_id != null ? [leg.payment_id] : [];

    const payment =
      leg.payment_id != null
        ? await this.prisma.payments.findFirst({
            where: { id: leg.payment_id },
            include: {
              store_payment_method: {
                select: { system_payment_method: { select: { type: true } } },
              },
            },
          })
        : null;
    // QUI-1194: a deposit advance reads as method-less (as before it carried the deposit's method).
    const methodType =
      (payment && isDepositAdvancePayment(payment.transaction_id)
        ? null
        : payment?.store_payment_method?.system_payment_method?.type) ??
      leg.method_type ??
      null;

    // (a) Pasarela con reversa por API: solo su confirmación cierra el reembolso.
    // Con `keepGatewayFunds` no hay reversa: el dinero se queda en la tienda
    // (el llamador lo registra como anticipo de la reserva).
    const keep = cancellationSnapshot(breakdown, leg);
    let returned: GatewayReversalOutcome | null = null;
    /** La pasarela anuló el cobro entero: con él salió también su sobrante. */
    let gatewayReturned = false;
    if (
      !options.keepGatewayFunds &&
      payment &&
      methodType &&
      (API_REVERSIBLE_REFUND_PROCESSORS as readonly string[]).includes(methodType)
    ) {
      // QUI-1359: la pasarela ya avisó que anuló este pago. El dinero salió: ni se pide
      // otra vez ni se le dice a la tienda que lo devuelva a mano.
      const outcome: GatewayReversalOutcome =
        readVoidNoticedAt(payment.gateway_response) !== null
          ? { status: 'completed' }
          : await this.askGatewayForCancelledPayment(
              payment, methodType, Number(breakdown.cash ?? breakdown.amount),
            );
      if (outcome.status === 'completed') {
        returned = outcome;
        gatewayReturned = true;
      } else {
        this.logger.warn(
          `Order #${order.id}: gateway reversal of refund #${refund.id} (payment #${payment.id}, ${methodType}) did not complete` +
            `${outcome.message ? ` (${outcome.message})` : ''}; refund left pending`,
        );
        await this.auditCancellationRefundIssue(
          order, refund.id, paymentIds, 'gateway_reversal_failed', outcome.message,
        );
        const left = await this.leaveCancellationRefundOpen(order, refund.id, keep, outcome);
        if (left === 'manual_payout' || left === 'awaiting_gateway') {
          return { status: left, message: outcome.message };
        }
        gatewayReturned = left === 'returned';
        if (left === 'closed') {
          this.logger.warn(
            `Order #${order.id}: cancellation refund #${refund.id} was already closed; not left pending`,
          );
          return;
        }
      }
    }

    // (b) Cierre: el claim sobre estados no terminales evita doble emisión si
    // el cierre se corre dos veces.
    let claimed: number;
    try {
      ({ count: claimed } = await this.prisma.refunds.updateMany({
        where: { id: refund.id, state: { in: ['processing', 'failed'] } },
        data: {
          state: 'completed',
          processed_at: new Date(),
          updated_at: new Date(),
          ...(returned?.refundId ? { refund_transaction_id: returned.refundId } : {}),
          ...(returned
            ? {
                gateway_response: {
                  ...keep, gateway: returned.gatewayResponse ?? null,
                } as Prisma.InputJsonObject,
              }
            : {}),
        },
      }));
    } catch (error) {
      // The money left: the refund stays open saying so, to be closed as gateway.
      if (returned && payment) {
        await this.keepGatewayReturned(order, refund.id, payment.id, keep, returned);
      }
      throw error;
    }
    if (claimed !== 1) {
      this.logger.warn(
        `Order #${order.id}: cancellation refund #${refund.id} already closed; completion skipped`,
      );
      if (returned && payment) {
        await this.recordGatewayVoid({ paymentId: payment.id, orderId: order.id, storeId: order.store_id });
      }
      return;
    }
    const store = await this.prisma.stores.findUnique({
      where: { id: order.store_id },
      select: { organization_id: true },
    });
    await this.orderHistoryService?.record(this.prisma, {
      orderId: order.id,
      storeId: order.store_id,
      organizationId: store?.organization_id ?? null,
      type: 'refund_resolved',
      paymentId: leg.payment_id ?? null,
      amount: breakdown.amount.toString(),
      payload: {
        refund_id: refund.id,
        target_state: 'completed',
        cancellation: true,
        payout_channel: methodType,
      },
    });

    const channel = resolveEffectiveRefundChannel('original_payment', methodType);

    // Contra-movimiento de caja no efectivo (rama no efectivo de la reversa de
    // pagos): solo si el cobro dejó un movimiento `sale` que contrarrestar.
    if (leg.payment_id != null) {
      await this.recordCancellationNonCashMovement(order, refund.id, leg.payment_id, Number(breakdown.cash ?? breakdown.amount), userId);
    } else if (leg.ar_payment_id != null && channel === 'cash') {
      await this.recordCancelledAbonoCashOut({
        order,
        organizationId: store?.organization_id ?? null,
        refundId: refund.id,
        arPaymentId: leg.ar_payment_id,
        amount: Number(breakdown.cash ?? breakdown.amount),
        userId,
      });
    }

    // Wallet / voucher: la devolución es saldo interno; mismo crédito durable
    // que `createRefund`.
    if (channel === 'store_credit') {
      const orderRow = await this.prisma.orders.findFirst({
        where: { id: order.id },
        select: { customer_id: true },
      });
      if (orderRow?.customer_id) {
        try {
          await this.walletService.creditForRefund(
            orderRow.customer_id,
            Number(breakdown.cash ?? breakdown.amount),
            { refund_id: refund.id, order_id: order.id, user_id: userId },
          );
        } catch (error) {
          this.logger.error(
            `Failed to credit wallet for cancellation refund #${refund.id} (customer=${orderRow.customer_id}): ${error instanceof Error ? error.message : String(error)}`,
          );
          await this.auditCancellationRefundIssue(order, refund.id, paymentIds, 'wallet_credit_failed', error);
        }
      } else {
        await this.auditCancellationRefundIssue(order, refund.id, paymentIds, 'wallet_credit_no_customer');
      }
    }

    await this.emitCancellationRefundCompleted(
      order, result, 'original_payment', channel, Number(leg.unbooked_amount ?? 0),
    );
    if (gatewayReturned && payment && creditPendingSurplus(payment) > 0) {
      const sale = await this.prisma.orders.findFirst({
        where: { id: order.id },
        select: {
          id: true, store_id: true, order_number: true, customer_id: true, payment_form: true,
          stores: { select: { organization_id: true } },
        },
      });
      if (sale) this.emitSurplusReturned(sale, payment, 'original_payment', userId ?? null);
    }
  }

  /** Non-cash counter-movement (`refund` / `order_cancelled`) with the real
   * payment method. No open session → audit, never queued (same as
   * `reversePaymentCashMovements`). Idempotent per payment. */
  private async recordCancellationNonCashMovement(
    order: { id: number; store_id: number },
    refundId: number,
    paymentId: number,
    amount: number,
    userId: number | null | undefined,
  ): Promise<void> {
    try {
      const sale = await this.prisma.cash_register_movements.findFirst({
        where: { order_id: order.id, type: 'sale', payment_id: paymentId },
        orderBy: { id: 'asc' },
        select: { payment_method: true },
      });
      if (!sale) return;
      if (!userId) {
        await this.auditCancellationRefundIssue(order, refundId, [paymentId], 'no_user_context');
        return;
      }
      const existing = await this.prisma.cash_register_movements.findFirst({
        where: {
          order_id: order.id,
          type: 'refund',
          payment_id: paymentId,
          reference: ORDER_CANCELLED_MOVEMENT_REFERENCE,
        },
        select: { id: true },
      });
      if (existing) return;
      const targetSessionId = await this.movementsService.resolveCompensationSessionId({
        store_id: order.store_id,
        user_id: userId,
        payment_id: paymentId,
        order_id: order.id,
      });
      if (!targetSessionId) {
        this.logger.warn(
          `Order #${order.id}: payment #${paymentId} (${sale.payment_method ?? 'sin método'}): sin sesión abierta; contra-movimiento no efectivo NO registrado`,
        );
        await this.auditCancellationRefundIssue(order, refundId, [paymentId], 'no_open_session_non_cash');
        return;
      }
      await this.movementsService.recordRefundMovement(targetSessionId, {
        store_id: order.store_id,
        user_id: userId,
        amount,
        payment_method: sale.payment_method ?? '',
        order_id: order.id,
        payment_id: paymentId,
        reference: ORDER_CANCELLED_MOVEMENT_REFERENCE,
      });
    } catch (error) {
      this.logger.error(
        `Order #${order.id}: non-cash counter-movement of payment #${paymentId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.auditCancellationRefundIssue(order, refundId, [paymentId], 'movement_write_failed', error);
    }
  }

  /**
   * Un abono de Cartera en efectivo entró al cajón de quien lo recibió (`cash_in` de
   * `ar_payment`): al cancelar la venta sale una vez, del cajón de quien lo devuelve,
   * como cualquier devolución en efectivo. Sin caja abierta queda en cola. Lo que
   * nunca entró a una caja no sale de ninguna.
   */
  private async recordCancelledAbonoCashOut(input: {
    order: { id: number; store_id: number };
    organizationId: number | null;
    refundId: number;
    arPaymentId: number;
    amount: number;
    userId: number | null | undefined;
  }): Promise<void> {
    const { order, refundId } = input;
    try {
      const received = await this.prisma.cash_register_movements.findFirst({
        where: {
          store_id: order.store_id,
          type: 'cash_in',
          source_type: 'ar_payment',
          source_id: input.arPaymentId,
        },
        select: { user_id: true },
      });
      if (!received) return;
      const notice = await this.recordRefundCashRegisterMovement({
        organization_id: input.organizationId,
        store_id: order.store_id,
        user_id: input.userId ?? received.user_id,
        refund_id: refundId,
        order_id: order.id,
        payment_id: null,
        amount: input.amount,
        channel: 'cash',
      });
      if (notice.status === 'pending') {
        await this.auditCancellationRefundIssue(order, refundId, [], 'cash_out_queued');
      }
    } catch (error) {
      this.logger.error(
        `Order #${order.id}: cash out of returned abono #${input.arPaymentId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.auditCancellationRefundIssue(order, refundId, [], 'movement_write_failed', error);
    }
  }

  /** Same audit row shape as `OrderFlowService.auditCashReversalFailure`. */
  private async auditCancellationRefundIssue(
    order: { id: number; store_id: number },
    refundId: number,
    paymentIds: number[],
    cause: string,
    error?: unknown,
  ): Promise<void> {
    try {
      await this.prisma.audit_logs.create({
        data: {
          user_id: RequestContextService.getUserId() ?? null,
          store_id: order.store_id,
          action: 'payment.cancel.cash_reversal_issue',
          resource: AuditResource.ORDERS,
          resource_id: order.id,
          metadata: {
            cause,
            refund_id: refundId,
            payment_ids: paymentIds,
            error: error
              ? error instanceof Error ? error.message : String(error)
              : undefined,
          } as Prisma.InputJsonValue,
        },
      });
    } catch (auditError) {
      this.logger.error(
        `auditCancellationRefundIssue: order #${order.id}: ${auditError instanceof Error ? auditError.message : String(auditError)}`,
      );
    }
  }

  async previewRefund(
    orderId: number,
    dto: PreviewRefundDto,
  ): Promise<RefundPreviewResult> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        state: true,
        payment_form: true,
        grand_total: true,
        tip_amount: true,
        payments: {
          select: {
            id: true, state: true, transaction_id: true, amount: true, withheld_amount: true,
            gateway_reference: true, gateway_response: true, paid_at: true,
            store_payment_method: { select: { system_payment_method: { select: { type: true } } } },
          },
        },
        refunds: {
          select: {
            ...COMPLETED_REFUNDS_NET_SELECT.select, refund_method: true,
          },
        },
        store_id: true,
        order_items: {
          where: { cancelled_at: null },
          select: {
            id: true, delivered_at: true, quantity: true, product_id: true, product_variant_id: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order #${orderId} not found`);
    }

    if (!REFUNDABLE_STATES.includes(order.state)) {
      throw new BadRequestException(
        `Cannot refund order in state '${order.state}'. Refunds are only allowed from: [${REFUNDABLE_STATES.join(', ')}]`,
      );
    }
    if (isPreDeliveryRefundState(order.state)) this.assertPreDeliveryRefundFullyPaid(order);

    // QUI-1194: a LIVE deposit advance (no `applied` row yet) is returned from the reservation/attention (the deposit
    // ledger still holds it); refunding it as an order payment would return the money twice. A recognized advance is
    // a settled payment of the sale and is refunded like any other (only voiding it from Órdenes stays blocked).
    await assertNoLiveDepositAdvance(this.prisma, orderId, LIVE_ADVANCE_REFUND_MESSAGE, order.payments ?? []);

    // Release-853 (paso 7): el preview usa el MISMO techo que la creación
    // (`include_pending_states: true`) — un `max_refundable` calculado con
    // otro techo que el que valida la creación es una promesa rota.
    const channelPayments = selectRefundChannelPayments(order.payments);
    const paymentType = refundPaymentType(channelPayments[0]);
    const answered = await this.withRouteUnits(
      this.prisma as unknown as Prisma.TransactionClient,
      order,
      dto.items,
    );
    const calculated = await this.calculationService.calculate({
      order_id: orderId,
      items: answered.items,
      ...(answered.is_question ? { is_route_answer_pending: true } : {}),
      include_shipping: dto.include_shipping,
      include_pending_states: true,
      include_tip: dto.include_tip === true,
      ...(dto.tip_mode !== undefined ? { tip_mode: dto.tip_mode } : {}),
      ...(dto.tip_amount !== undefined ? { tip_amount: dto.tip_amount } : {}),
      ...(paymentType === 'wompi'
        ? { whole_payment: dto.refund_method === 'original_payment' ? 'settle' as const : 'check' as const }
        : {}),
      ...interestAnswersOf(dto),
      ...(dto.refunded_before?.length ? { refunded_before: dto.refunded_before } : {}),
    });
    const quote = await this.withRouteReturnQuestion(order, calculated);
    const voided = voidedPaymentsStillHeld(order.payments, order.refunds);
    const calculation: RefundPreviewResult = voided.length === 0 ? quote : {
      ...quote,
      voided_payment: {
        amount: fromCents(voided.reduce((sum, p) => sum + toCents(p.amount), 0)),
        code: ErrorCodes.REFUND_PAYMENT_VOIDED_001.code,
        message: ErrorCodes.REFUND_PAYMENT_VOIDED_001.devMessage,
      },
    };
    if (paymentType !== 'wompi' && paymentType !== 'addi') return calculation;
    // QUI-1359 — se avisa en el resumen, no después de enviar.
    const returned = new Set(dto.items.map((item) => item.order_item_id));
    const undelivered =
      isPreDeliveryRefundState(order.state) &&
      order.order_items.some((line) => returned.has(line.id) && line.delivered_at == null);
    const block = undelivered
      ? ErrorCodes.REFUND_PRE_DELIVERY_GATEWAY_001
      : calculation.interest
      ? ErrorCodes.REFUND_ORIGINAL_MIXED_ONLINE_001
      : this.gatewayReturnBlock(channelPayments, paymentType, calculation, order.refunds);
    return block
      ? { ...calculation, original_payment_block: { code: block.code, message: block.devMessage } }
      : calculation;
  }

  /**
   * `onRecorded` corre una sola vez, en la misma transacción que registra el reembolso y
   * antes de llamar a la pasarela (QUI-1402: las decisiones que no devuelven dinero).
   * `shippingSubtotal`: ver `CalculateRefundParams.shipping_subtotal`.
   */
  async createRefund(
    orderId: number,
    dto: CreateRefundDto,
    onRecorded?: (tx: Prisma.TransactionClient, refund: { id: number }) => Promise<void>,
    shippingSubtotal?: number,
  ) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      include: {
        stores: { select: { id: true, organization_id: true } },
        // [resid-fiscal] — Sólo ítems no cancelados participan en el cálculo
        // del refund. El `grand_total` ya excluye cancelados, pero este
        // include relee líneas y las suma para devolver proporcionalmente;
        // sin filtro, una línea cancelada entra como base de reembolso y
        // devuelve dinero por algo que el cliente no compró.
        order_items: {
          where: { cancelled_at: null },
          include: {
            // Paso 6 — `product_type` routes dish lines to the KDS-aware
            // branch (`inventory_consumed_at_fire`/`skip_kds` already travel
            // on the row); the authoritative flag read happens in-tx under
            // the order lock (see the inventory loop below).
            products: { select: { id: true, track_inventory: true, product_type: true, is_combo: true } },
            product_variants: { select: { id: true } },
          },
        },
        payments: {
          orderBy: { id: 'asc' },
          include: {
            store_payment_method: {
              select: {
                system_payment_method: { select: { type: true } },
              },
            },
          },
        },
        refunds: {
          select: { ...COMPLETED_REFUNDS_NET_SELECT.select, refund_method: true },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order #${orderId} not found`);
    }

    if (!REFUNDABLE_STATES.includes(order.state)) {
      throw new BadRequestException(
        `Cannot refund order in state '${order.state}'. Refunds are only allowed from: [${REFUNDABLE_STATES.join(', ')}]`,
      );
    }
    const preDelivery = isPreDeliveryRefundState(order.state);
    if (preDelivery) this.assertPreDeliveryRefundFullyPaid(order);

    // QUI-1194: a LIVE deposit advance (no `applied` row yet) is returned from the reservation/attention (the deposit
    // ledger still holds it); refunding it as an order payment would return the money twice. A recognized advance is
    // a settled payment of the sale and is refunded like any other (only voiding it from Órdenes stays blocked).
    await assertNoLiveDepositAdvance(this.prisma, orderId, LIVE_ADVANCE_REFUND_MESSAGE, order.payments ?? []);

    if (
      dto.refund_method === 'original_payment' &&
      (await onlinePaymentBlocksOriginalRefund(this.prisma, order, order.payments ?? []))
    ) {
      throw new VendixHttpException(ErrorCodes.REFUND_ORIGINAL_MIXED_ONLINE_001);
    }

    this.assertNoGatewayRefundInProgress(dto.refund_method, order.payments, order.refunds);

    // Selección determinista: solo pagos que retuvieron dinero, `id asc`
    // (antes `payments[0]` sin orderBy: aleatorio y podía ser un pago
    // cancelado).
    const channelPayments = selectRefundChannelPayments(order.payments);
    const paymentType = refundPaymentType(channelPayments[0]);

    // Calculate the refund breakdown. Step 1: pending-aware ceiling, so an
    // in-flight partial already reserves its share before this one is sized.
    const calculationParams: CalculateRefundParams = {
      order_id: orderId,
      items: (
        await this.withRouteUnits(
          this.prisma as unknown as Prisma.TransactionClient,
          order,
          dto.items,
        )
      ).items,
      include_shipping: dto.include_shipping,
      ...(shippingSubtotal !== undefined ? { shipping_subtotal: shippingSubtotal } : {}),
      include_pending_states: true,
      include_tip: dto.include_tip === true,
      ...(dto.tip_mode !== undefined ? { tip_mode: dto.tip_mode } : {}),
      ...(dto.tip_amount !== undefined ? { tip_amount: dto.tip_amount } : {}),
      // QUI-1359 — Wompi anula el pago completo: el reembolso vale lo que devuelve.
      ...(dto.refund_method === 'original_payment' && paymentType === 'wompi'
        ? { whole_payment: 'settle' as const }
        : {}),
      ...interestAnswersOf(dto),
    };
    let calculation = await this.calculationService.calculate(calculationParams);
    // QUI-1300 — sin productos, el reembolso solo existe para devolver la
    // propina que quedó pendiente: sin propina no hay nada que devolver y
    // nunca se registra un reembolso de $0.
    if (
      (calculation.items ?? []).length === 0 &&
      Math.round(Number(calculation.total_refund) * 100) <= 0
    ) {
      throw new VendixHttpException(
        ErrorCodes.REF_VALIDATE_001,
        'Elige al menos un producto o una propina por devolver.',
      );
    }
    // QUI-1398 — sin la clave de la ventana «Devolver», repetir la solicitud devolvería
    // los intereses otra vez: por aquí no se decide, se dice dónde.
    if (calculation.interest && !onRecorded) {
      throw new VendixHttpException(ErrorCodes.REFUND_INTEREST_USE_RETURNS_001);
    }
    assertInterestAnswered(calculation.interest, dto);
    // QUI-576 (P0-2, regla A) — dinero que sale por el canal: el valor
    // devuelto menos la retención sufrida reversada. Sin retención (o un
    // resultado sin el campo) es exactamente `total_refund`.
    let cashRefund = Number(calculation.cash_refund ?? calculation.total_refund);

    // QUI-1210 S4 — an undelivered retail line never reached the customer:
    // «sin devolución» would drop stock that is still in the store, so it
    // goes back to stock (kitchen dishes keep their reuse/waste choice).
    if (preDelivery) {
      for (const item of calculation.items) {
        if (item.inventory_action !== 'no_return') continue;
        const orderItem = order.order_items.find((oi) => oi.id === item.order_item_id);
        if (!orderItem || orderItem.delivered_at != null) continue;
        const kitchenDish =
          orderItem.products?.product_type === 'prepared' && orderItem.skip_kds !== true;
        if (!kitchenDish) item.inventory_action = 'restock';
      }
    }

    // REFUND OVERHAUL — resolve missing location_id for `restock` and `write_off`
    // to the store's canonical default warehouse. Fallback chain mirrors
    // LocationsService.getDefaultLocation: stores.default_location_id → active
    // warehouse → active any → throw. If still null after the chain, the
    // store has no usable location and the refund cannot write inventory.
    const defaultLocationId = await this.resolveDefaultLocation(
      order.store_id,
    );
    for (const item of calculation.items) {
      if (
        (item.inventory_action === 'restock' ||
          item.inventory_action === 'write_off') &&
        !item.location_id
      ) {
        if (!defaultLocationId) {
          throw new BadRequestException(
            `Store has no active warehouse to restock "${item.product_name}". ` +
              `Set stores.default_location_id or pick a location manually.`,
          );
        }
        item.location_id = defaultLocationId;
      }
    }
    // QUI-432: a retail combo deducted its components; restocking them is not
    // supported yet, so reject it instead of confirming a no-op restock.
    // QUI-1210 S4 — before delivery, an undelivered line leaves the order
    // with its refund (whole quantity only) through the shared cancel core
    // (KDS, reservation release, dish disposition). Stock ownership:
    //  - a kitchen dish: the cancel core (reuse/waste of what was consumed);
    //  - a retail line whose stock was already deducted (`inventory_committed`,
    //    e.g. a POS sale whose deferred payment committed it) or that the
    //    person writes off: the refund's own inventory step (restock/write_off;
    //    writing off what was already deducted only records the damage, QUI-1260).
    //    A written-off line that is still reserved releases its reservation and
    //    leaves from the warehouses that held it (`writeOffReservedLine`), and
    //    the core skips it;
    //  - any other retail line (still only reserved) with «reabastecer»: the
    //    core releases the reservation and nothing else moves (it never left).
    const undeliveredCancels: Array<{
      orderItemId: number;
      cancellationType?: OrderItemCancellationType;
      refundAmount?: number;
      reservationReleased?: boolean;
      stockHandled?: boolean;
    }> = [];
    const stockByCancelCore = new Set<number>();
    if (preDelivery) {
      for (const item of calculation.items) {
        const orderItem = order.order_items.find((oi) => oi.id === item.order_item_id);
        if (!orderItem || orderItem.delivered_at != null) continue;
        if (Number(item.quantity) < Number(orderItem.quantity) - 1e-9) {
          throw new VendixHttpException(ErrorCodes.REFUND_PRE_DELIVERY_PARTIAL_LINE_001);
        }
        const kitchenDish =
          orderItem.products?.product_type === 'prepared' && orderItem.skip_kds !== true;
        const firedDish =
          orderItem.products?.product_type === 'prepared' &&
          orderItem.inventory_consumed_at_fire === true;
        const refundOwnsStock =
          !kitchenDish &&
          !firedDish &&
          (orderItem.inventory_committed === true || item.inventory_action === 'write_off');
        if (!refundOwnsStock) stockByCancelCore.add(orderItem.id);
        undeliveredCancels.push({
          orderItemId: orderItem.id,
          refundAmount: Number(item.refund_amount),
          stockHandled: refundOwnsStock,
          ...(firedDish
            ? {
                cancellationType:
                  item.inventory_action === 'restock' ? 'after_fire_reused' : 'after_fire_waste',
              }
            : {}),
        });
      }
    }
    if (undeliveredCancels.length > 0) {
      // Same freeze as «Cancelar ítem»: an invoiced order corrects its lines
      // with a credit note, never by editing them (ORD_INVOICED_LOCKED_001).
      await assertOrderNotInvoiceLocked(this.prisma, orderId);
    }
    const orderFlow = undeliveredCancels.length > 0 ? await this.resolveOrderFlowService() : null;
    const orderForCancel = orderFlow ? await orderFlow.getOrder(orderId) : null;
    let afterCancelCommit: (() => Promise<void>) | null = null;

    for (const item of calculation.items) {
      if (item.inventory_action !== 'restock') continue;
      if (stockByCancelCore.has(item.order_item_id)) continue;
      const orderItem = order.order_items.find((oi) => oi.id === item.order_item_id);
      if (orderItem) await assertComboRestockSupported(this.prisma, orderItem);
    }

    const userId = RequestContextService.getUserId();

    // REFUND OVERHAUL — derivar el canal EFECTIVO por donde se moverá el
    // dinero. La intención del operador (`dto.refund_method`) no basta: para
    // `original_payment` el canal real depende del tipo de pago original
    // (cash → caja, bank_transfer → cartera, wompi/paypal/stripe → gateway).
    // El resolver vive en `refund-channel.util.ts` para que la lógica sea
    // compartible entre backend, tests y futuros consumidores.
    const effectiveChannel: EffectiveRefundChannel = resolveEffectiveRefundChannel(
      dto.refund_method,
      paymentType,
    );
    // ¿Hay una pasarela real que va a reversar y promover este refund? Sólo en
    // ese caso es legítimo dejarlo en un estado NO terminal. El canal
    // `gateway` por sí solo no alcanza: también es el valor de fallback para
    // tipos de pago desconocidos, y en esos no existe processor ni endpoint de
    // aprobación, así que aparcarlos los atasca para siempre.
    const awaitsReversal = awaitsExternalReversal(dto.refund_method, paymentType);
    // QUI-1210 S4 — the line leaves the order in this transaction; a gateway
    // reversal resolves later and may fail, which would leave the line
    // cancelled without the money back. Before delivery: direct methods only.
    if (undeliveredCancels.length > 0 && awaitsReversal) {
      throw new VendixHttpException(ErrorCodes.REFUND_PRE_DELIVERY_GATEWAY_001);
    }
    // La pasarela devuelve el cobro tal cual y lo cierra sola: no lleva una decisión.
    if (awaitsReversal && calculation.interest) {
      throw new VendixHttpException(ErrorCodes.REFUND_ORIGINAL_MIXED_ONLINE_001);
    }
    if (awaitsReversal) {
      this.assertGatewayCanReturn(channelPayments, paymentType, calculation, order.refunds);
      await this.assertSerialsCanReturn(
        order,
        calculation.items.map((item) => ({
          ...item,
          route_returned_quantity: dto.items.find(
            (di) => di.order_item_id === item.order_item_id,
          )?.route_returned_quantity,
        })),
      );
      if (paymentType === 'wompi') {
        const [paid] = channelPayments;
        paid.transaction_id = await this.paymentGatewayService.ensureWompiTransactionId(paid);
      }
    }

    // QUI-893 — gate único de caja ANTES de la tx: un reembolso que saca
    // efectivo del cajón exige la caja abierta de quien lo ejecuta. Sin este
    // gate el refund se completaba y su salida quedaba en el outbox esperando
    // una sesión (el outbox sigue cubriendo la carrera de cierre posterior).
    // Sin usuario (llamada de sistema) no hay caja propia que exigir: sigue el
    // carril B18 (outbox con el actor del sale).
    if (
      userId &&
      refundTouchesCashDrawer(
        dto.refund_method,
        effectiveChannel,
        channelPayments.map(refundPaymentType),
        await this.remainingRefundCapacity(
          dto.refund_method,
          channelPayments.map((p) => ({ id: p.id, amount: fromCents(saleMoneyCents(p)) })),
        ),
      )
    ) {
      await this.sessionsService.assertSessionForSales(userId);
    }

    // Paso 6 — dish post-commit collector (KDS SSE + COGS reclass). Filled
    // in-tx by `processDishRefundLine`, drained in the `.then()` below.
    // Empty for non-dish refunds: the drain is a guarded no-op.
    const dishPostCommit: DishRefundPostCommit = {
      cancelledTicketIds: [],
      updatedTicketIds: [],
      reclassJobs: [],
      restockedExits: [],
    };

    // B25 — tramos (pago + método + monto) calculados DENTRO de la tx: si el monto
    // no se puede asignar a los pagos, el refund se aborta antes del commit.
    let movementTramos: { payment_id: number | null; amount: number; method: string }[] = [];
    let walletCreditError: HttpException | null = null;
    /** «Pago original» con billetera de por medio: cada parte vuelve por su canal. */
    const paysBackToWallet =
      dto.refund_method === 'original_payment' &&
      channelPayments.some((p) => refundPaymentType(p) === 'wallet');
    // QUI-1398 — asiento de los intereses, guardado con la devolución.
    let interestDeliveryId: number | null = null;

    // QUI-1359 — a gateway refund runs this same transaction twice, with the
    // call to the gateway in between and no transaction open:
    //   1. claim: registers the refund as `processing` (it reserves the ceiling,
    //      so a second click is rejected) and returns. Nothing else moves.
    //   2. close, only if the gateway confirmed it: stock, payments, order.
    // Without a confirmation it stays claimed (`parkGatewayRefund`). If only the
    // stock step fails, the close is tried once more (it may be a passing lock) and
    // then runs without it: the money already left.
    // Every other refund keeps doing everything in a single pass.
    let gatewayClaim: { id: number } | null = null;
    let reversal: GatewayReversalOutcome | null = null;
    let stockFailure: { cause: unknown } | null = null;
    // Id of the refund line per order item: the claim creates them, the close reads them.
    const refundItemIdByOrderItem = new Map<number, number>();

    // Execute everything in a transaction
    const runRefundTx = () => this.prisma
      .$transaction(async (tx) => {
        // Step 1 (CP-REFUND-FLOW-REDESIGN) — atomic lifecycle claim. The
        // pre-tx reads above raced: two concurrent partials could both pass
        // the ceiling and jointly over-refund. Serializing on the order row
        // (same `FOR UPDATE` shape as `manuallyResolveRefund`) plus a fresh
        // state check and a ceiling re-validation under the lock closes both
        // the double-partial race and the refund-vs-cancel TOCTOU. There is
        // no flippable row to `updateMany`-claim on a creation path, so the
        // re-reads under the lock are the claim; P2002 still maps to a
        // creation conflict in the rejection handler below.
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} AND store_id = ${order.store_id} FOR UPDATE`;
        const fresh = await tx.orders.findFirst({
          where: { id: orderId },
          select: {
            state: true,
            grand_total: true,
            tip_amount: true,
            active_financial_split_id: true,
            payments: {
              select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
            },
            refunds: {
              select: {
                ...COMPLETED_REFUNDS_NET_SELECT.select, refund_method: true,
              },
            },
          },
        });
        if (!fresh || !REFUNDABLE_STATES.includes(fresh.state)) {
          throw new BadRequestException(
            `Cannot refund order in state '${fresh?.state}'. Refunds are only allowed from: [${REFUNDABLE_STATES.join(', ')}]`,
          );
        }
        // QUI-1210 S4.5 — re-checked under the lock (a payment cancel may race).
        if (isPreDeliveryRefundState(fresh.state)) this.assertPreDeliveryRefundFullyPaid(fresh);
        if (undeliveredCancels.length > 0 && !isPreDeliveryRefundState(fresh.state)) {
          throw new BadRequestException(
            `Order #${orderId} changed state while refunding: retry the refund.`,
          );
        }
        if (undeliveredCancels.length > 0) {
          // Same guard as «Cancelar ítem»: a split account is charged per
          // account, its lines are not removed from the order (SPLIT_ACCOUNT_LOCKED).
          assertNoActiveFinancialSplit(fresh);
          // Re-checked under the lock: an invoice issued since the pre-tx
          // check freezes the lines (ORD_INVOICED_LOCKED_001).
          await assertOrderNotInvoiceLocked(tx, orderId);
        }
        // QUI-1359 — read under the lock: the gateway's notice may have just arrived.
        // Through the gateway there is nothing to confirm: it does not pay twice.
        const voidedPayments = awaitsReversal
          ? []
          : voidedPaymentsStillHeld(fresh.payments, fresh.refunds);
        if (voidedPayments.length > 0 && dto.confirm_voided_payment !== true) {
          throw new VendixHttpException(ErrorCodes.REFUND_PAYMENT_VOIDED_001, undefined, {
            payment_ids: voidedPayments.map((p) => p.id),
          });
        }
        if (!gatewayClaim) {
          this.assertNoGatewayRefundInProgress(dto.refund_method, order.payments, fresh.refunds);
        } else {
          // Somebody may have closed it by hand while the gateway answered.
          const open = await tx.refunds.findFirst({
            where: { id: gatewayClaim.id, state: 'processing' },
            select: { id: true },
          });
          if (!open) throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
        }
        // Re-validate the same request against the pending-aware ceiling under
        // the order row lock (`FOR UPDATE`). QUI-1300: si otro reembolso
        // concurrente cambió la propina pendiente o el saldo disponible entre
        // el pre-cálculo y el lock, se rechaza antes de persistir para evitar
        // devolver de más o entregar un monto distinto al confirmado.
        // QUI-1359: al cerrar, el propio reembolso ya reservó ese techo.
        const txCalculation = gatewayClaim ? null : await this.calculationService.calculate(
          {
            ...calculationParams,
            items: (await this.withRouteUnits(tx, order, dto.items)).items,
          },
          tx,
        );
        if (txCalculation) {
          const preTotalCents = Math.round(Number(calculation.total_refund ?? 0) * 100);
          const txTotalCents = Math.round(Number(txCalculation.total_refund ?? 0) * 100);
          const preTipCents = Math.round(Number(calculation.tip_refund ?? 0) * 100);
          const txTipCents = Math.round(Number(txCalculation.tip_refund ?? 0) * 100);
          if (txTotalCents !== preTotalCents || txTipCents !== preTipCents) {
            throw new VendixHttpException(
              ErrorCodes.REF_VALIDATE_001,
              'El saldo disponible de la orden cambió mientras se procesaba el reembolso. Vuelve a calcular el resumen e intenta de nuevo.',
            );
          }
          // QUI-1398 — un abono o una devolución que entró antes cambia los intereses.
          assertInterestAnswered(txCalculation.interest, {
            ...dto,
            interest_seen: {
              owed: calculation.interest?.owed ?? 0,
              paid: calculation.interest?.paid ?? 0,
            },
          });
          calculation = {
            ...txCalculation,
            items: calculation.items,
          };
          cashRefund = Number(calculation.cash_refund ?? calculation.total_refund);
          // QUI-1359 — re-checked under the lock: the other route may have returned
          // this payment since the first read.
          if (awaitsReversal) {
            this.assertGatewayCanReturn(
              channelPayments.map((p) => ({
                ...p,
                state: (fresh.payments ?? []).find((row) => row.id === p.id)?.state ?? p.state,
              })),
              paymentType,
              calculation,
              fresh.refunds,
            );
          }
        }

        // Step 2 (CP-REFUND-FLOW-REDESIGN) — settled legs under the claim.
        // `partially_refunded` belongs to the search: after a first partial
        // the leg stays in play, and a second partial that covers the
        // accumulated total must still find it to promote it to `refunded`
        // (evidence 7384: payment stuck at `partially_refunded` with the
        // order already `refunded`). The refund links to the first settled
        // leg by id — deterministic for single-payment orders; scalar
        // `payment_id` cannot split-link a multi-payment distribution.
        // QUI-1359: a gateway refund only touches the payment that was reversed,
        // never an earlier online attempt that is still pending.
        const settledPayments = awaitsReversal
          ? channelPayments
          : selectRefundableLegs(order.payments);
        const linkedPaymentId =
          settledPayments.length > 0 ? settledPayments[0].id : null;

        // 1. Create refund record
        const refund = gatewayClaim ?? await tx.refunds.create({
          data: {
            order_id: orderId,
            payment_id: linkedPaymentId,
            amount: calculation.total_refund,
            // QUI-576 (P2-1/P3-4) — retención sufrida reversada por este
            // reembolso; el dinero que sale es `amount - withholding_reversed`.
            withholding_reversed: calculation.withholding_reversal ?? 0,
            subtotal_refund: calculation.subtotal_refund,
            tax_refund: calculation.tax_refund,
            shipping_refund: calculation.shipping_refund,
            // QUI-1398 — aparte de `amount`, que es solo venta.
            ...(calculation.interest
              ? {
                  interest_refund: calculation.interest.refunded,
                  interest_forgiven: calculation.interest.forgiven,
                  interest_kept_owed: calculation.interest.kept_owed,
                  interest_kept_paid: calculation.interest.kept_paid,
                }
              : {}),
            reason: dto.reason,
            notes: dto.notes,
            refund_method: dto.refund_method,
            state: 'processing',
            // Visible on the order even if the process dies before the answer.
            ...(awaitsReversal
              ? {
                  gateway_response: { ...gatewayRefundClaim(), stock_pending: true },
                }
              : {}),
            processed_by_user_id: userId,
            requested_at: new Date(),
          },
        });

        // Plan order-truth-and-invoice-tz — Paso 6. `refund_created` primero;
        // el `state_changed` a 'refunded' (si aplica) se registra más abajo,
        // junto a la escritura de `orders.state`.
        if (!gatewayClaim) await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id ?? null,
          type: 'refund_created',
          paymentId: linkedPaymentId,
          amount: calculation.total_refund.toString(),
          actorUserId: userId,
          payload: {
            reason: dto.reason,
            refund_id: refund.id,
            refund_method: dto.refund_method,
            is_full_refund: calculation.is_full_refund,
            ...(calculation.interest
              ? {
                  interest: {
                    refunded: calculation.interest.refunded,
                    forgiven: calculation.interest.forgiven,
                    kept_owed: calculation.interest.kept_owed,
                    kept_paid: calculation.interest.kept_paid,
                    balance_after: calculation.interest.balance_after,
                  },
                }
              : {}),
            ...(voidedPayments.length > 0 ? { voided_payment_confirmed: true } : {}),
          },
        });

        // Unidades de stock que mueve cada línea devuelta. Devolver 1 bulto de
        // 50 repone 50 unidades: la cantidad devuelta cuenta presentaciones y
        // el inventario vive en la unidad mínima. Se resuelve una sola vez y lo
        // consumen tanto el `refund_item` como el movimiento de inventario, para
        // que el documento y el stock no puedan contar cosas distintas.
        const stockUnitsByOrderItem = new Map<number, number>();
        for (const item of calculation.items) {
          const soldLine = order.order_items.find(
            (oi) => oi.id === item.order_item_id,
          );
          stockUnitsByOrderItem.set(
            item.order_item_id,
            resolveRefundStockUnits(
              item.quantity,
              soldLine?.quantity,
              soldLine?.stock_units_consumed,
            ),
          );
        }

        // QUI-1376 — de cuáles unidades es cada línea: factura, nota crédito y
        // bodega lo leen de aquí.
        const fromRoute = gatewayClaim
          ? new Map<number, { paid: number }>()
          : await this.unitsAlreadyBackByRoute(tx, {
              orderId,
              storeId: order.store_id,
              refundId: refund.id,
              items: calculation.items.map((item) => ({
                ...item,
                route_returned_quantity: dto.items.find(
                  (di) => di.order_item_id === item.order_item_id,
                )?.route_returned_quantity,
              })),
              orderItems: order.order_items,
            });

        // 2. Create refund_items. Capture the created id per order_item so the
        // serial-return step (QUI-431) can link serials to the refund line.
        for (const item of gatewayClaim ? [] : calculation.items) {
          const stockUnits = stockUnitsByOrderItem.get(item.order_item_id);
          // REFUND OVERHAUL — bank_account_id is required-by-DTO for
          // `bank_transfer` refunds. For other methods, persist NULL so the
          // audit trail is unambiguous.
          const dtoItem = dto.items.find(
            (di) => di.order_item_id === item.order_item_id,
          );
          const refundItem = await tx.refund_items.create({
            data: {
              refund_id: refund.id,
              order_item_id: item.order_item_id,
              quantity: item.quantity,
              refund_amount: item.refund_amount,
              tax_amount: item.tax_amount,
              discount_amount: item.discount_amount,
              inventory_action: item.inventory_action,
              location_id: item.location_id,
              reason: item.reason,
              bank_account_id:
                dto.refund_method === 'bank_transfer'
                  ? dtoItem?.bank_account_id ?? null
                  : null,
              // Solo se persiste cuando difiere de la cantidad devuelta: un
              // null significa "la línea no usó presentación", igual que en la
              // venta.
              stock_units_consumed:
                stockUnits != null && stockUnits !== item.quantity
                  ? stockUnits
                  : null,
              ...(fromRoute.has(item.order_item_id)
                ? { route_returned_quantity: fromRoute.get(item.order_item_id)!.paid }
                : {}),
            },
          });
          refundItemIdByOrderItem.set(item.order_item_id, refundItem.id);
        }

        // 2b. Step 3 (CP-REFUND-FLOW-REDESIGN) — per-line coverage cache,
        // same tx that inserts the `refund_items` above. Release-853 (paso
        // 7): el SQL inline se extrajo a `recomputeLineCache` (una sola
        // agregación para creación, caídas a `failed` y resolve manual) y
        // además resetea a 0 las líneas sin ledger — el SQL viejo sólo
        // tocaba las líneas cubiertas y congelaba el resto. Incondicional
        // (también item-less): re-escribir valores idénticos es barato y
        // mantiene el caché auto-reparable en cada creación.
        await this.coverageService?.recomputeLineCache(tx, orderId);

        if (!gatewayClaim) await onRecorded?.(tx, refund);

        // QUI-1359 — end of the claim: nothing moves until the gateway answers.
        if (awaitsReversal && !gatewayClaim) return refund;

        // 3. Process inventory per item
        if (!stockFailure) await this.moveRefundStock(tx, {
          orderId,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id,
          refundId: refund.id,
          reason: dto.reason,
          userId,
          items: calculation.items,
          orderItems: order.order_items,
          stockUnitsByOrderItem,
          refundItemIdByOrderItem,
          stockByCancelCore,
          undeliveredCancels,
          postCommit: dishPostCommit,
        }).catch((cause: unknown) => {
          if (gatewayClaim) stockFailure = { cause };
          throw cause;
        });

        // QUI-1210 S4 — undelivered refunded lines leave the order (same tx)
        // and the totals are recalculated once.
        if (orderFlow && orderForCancel) {
          afterCancelCommit = await orderFlow.cancelRefundedUndeliveredLinesInTx(
            tx,
            orderForCancel,
            undeliveredCancels,
            dto.reason,
          );
        }

        // 4. Update payment state across every settled leg. A full-coverage
        // refund promotes ALL settled legs to `refunded` (the accumulated
        // refunds covered the order); a partial marks the linked leg
        // `partially_refunded` and leaves sibling legs untouched. Re-marking
        // an already `partially_refunded` leg is idempotent.
        if (calculation.is_full_refund) {
          for (const leg of settledPayments) {
            await tx.payments.update({
              where: { id: leg.id },
              data: { state: fullyRefundedLegState(leg), updated_at: new Date() },
            });
          }
        } else if (linkedPaymentId != null) {
          await tx.payments.update({
            where: { id: linkedPaymentId },
            data: { state: 'partially_refunded', updated_at: new Date() },
          });
        }

        // 5. Update order state only if full refund
        if (calculation.is_full_refund) {
          // El reembolso de un combo no suelta lo apartado de las unidades que nunca
          // salieron: con la orden reembolsada y sin remisiones por entregar, sobra.
          if (
            !stockFailure &&
            order.order_items.some((line) => line.products?.is_combo === true) &&
            (await tx.dispatch_notes.count({
              where: {
                order_id: orderId,
                direction: 'outbound',
                status: { in: ['draft', 'confirmed'] },
              },
            })) === 0
          ) {
            await this.stockLevelManager.releaseReservationsByReference(
              'order',
              orderId,
              'cancelled',
              tx,
            );
          }
          await tx.orders.update({
            where: { id: orderId },
            data: {
              state: 'refunded',
              updated_at: new Date(),
            },
          });
          await this.orderHistoryService?.record(tx, {
            orderId,
            storeId: order.store_id,
            organizationId: order.stores?.organization_id ?? null,
            type: 'state_changed',
            fromState: fresh.state,
            toState: 'refunded',
          });
        }

        // QUI-1398 — lo que deja de deber sale de la orden, las cuotas y Cartera aquí mismo.
        await forgiveCreditInterest(
          tx,
          { id: orderId, store_id: order.store_id },
          toCents(calculation.interest?.forgiven),
        );

        // 6. Mark the refund `completed`: the money already left.
        const completedRefund = await tx.refunds.update({
          where: { id: refund.id },
          data: {
            state: 'completed',
            processed_at: new Date(),
            updated_at: new Date(),
            ...(reversal
              ? {
                  refund_transaction_id: reversal.refundId ?? null,
                  gateway_response: (stockFailure
                    ? {
                        gateway_reversed: true,
                        stock_pending: true,
                        stock_error: errorText(stockFailure.cause),
                        gateway: reversal.gatewayResponse ?? null,
                      }
                    : (reversal.gatewayResponse ?? Prisma.JsonNull)) as Prisma.InputJsonValue,
                }
              : {}),
          },
          include: {
            refund_items: {
              include: {
                order_items: true,
              },
            },
            users: {
              select: { id: true, first_name: true, last_name: true },
            },
          },
        });

        // QUI-1492 — vuelve el premio solo si volvió el producto que entregó.
        if (order.coupon_id) await releaseReturnedLoyaltyRewardInTx(tx, orderId);

        // B25 — reparto del monto entre los pagos (lanza REFUND_ALLOCATION_MISMATCH
        // si queda monto sin asignar: rollback del refund completo).
        movementTramos = await this.buildRefundMovementTramos(
          {
            refundMethod: dto.refund_method,
            effectiveChannel,
            channelPayments: channelPayments.map((p) => ({
              id: p.id,
              type: refundPaymentType(p),
              amount: fromCents(saleMoneyCents(p)),
            })),
            linkedPaymentId: completedRefund.payment_id ?? null,
            typeByPaymentId: new Map(
              (order.payments ?? []).map((p) => [p.id, refundPaymentType(p)]),
            ),
            // QUI-576 (P0-2) — sale el dinero NETO: la retención sufrida
            // reversada no se le devuelve al cliente (vuelve a 1355xx en el
            // asiento). Sin retención `cash_refund === total_refund`.
            // QUI-1398 — con los intereses que se le devuelven.
            total: fromCents(toCents(cashRefund) + interestRefundCents(completedRefund)),
            refundId: completedRefund.id,
            orderId,
          },
          tx,
        );
        interestDeliveryId = await this.queueInterestEntry(tx, {
          order,
          refund: completedRefund,
          user_id: userId ?? null,
          payouts:
            (paysBackToWallet
              ? splitWalletPayouts(splitTramos(movementTramos, cashRefund).rest, effectiveChannel)
              : null) ??
            [{ effective_channel: effectiveChannel, amount: Number(completedRefund.interest_refund ?? 0) }],
        });

        // QUI-457 — `store_credit`: el saldo vuelve a la billetera del cliente. Vía
        // `creditForRefund` (fila durable con reference refund; sin emisión
        // `wallet.credited`: ver nota contable en WalletService).
        // QUI-1397 — «Pago original» de un pago con billetera asienta el mismo
        // saldo (2805): se acredita la parte que se pagó con ella. Va en esta
        // transacción: la siguiente devolución de la orden ya ve este abono.
        const walletRefund =
          dto.refund_method === 'store_credit'
            ? fromCents(toCents(cashRefund) + interestRefundCents(completedRefund))
            : dto.refund_method === 'original_payment'
              ? fromCents(
                  movementTramos
                    .filter((tramo) => tramo.method === 'wallet')
                    .reduce((sum, tramo) => sum + toCents(tramo.amount), 0),
                )
              : 0;
        if ((dto.refund_method === 'store_credit' || walletRefund > 0) && order.customer_id) {
          try {
            await this.walletService.creditForRefund(
              order.customer_id,
              walletRefund,
              { refund_id: completedRefund.id, order_id: orderId, user_id: userId },
              tx,
            );
          } catch (error) {
            // Billetera inactiva: se rechaza antes de escribir, así que el reembolso
            // sigue y queda constancia. Un fallo de la base ya anuló la transacción.
            if (!(error instanceof HttpException)) throw error;
            walletCreditError = error;
            this.logger.error(
              `Failed to credit wallet for refund #${completedRefund.id} (customer=${order.customer_id}): ${error.message}`,
            );
          }
        }

        return completedRefund;
      }, { timeout: 20_000, maxWait: 5_000 });

    // A unique violation inside the claim window surfaces as a creation
    // conflict instead of a generic 500.
    const mapTxError = (error: unknown): never => {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new VendixHttpException(
          ErrorCodes.REF_CREATE_001,
          `Concurrent refund creation conflict on order #${orderId}`,
        );
      }
      throw error;
    };

    if (awaitsReversal) {
      const claimed = await runRefundTx().catch(mapTxError);
      gatewayClaim = { id: claimed.id };
      reversal = await this.requestGatewayReversal(
        { ...order, payments: channelPayments },
        gatewayClaim,
        { amount: calculation.total_refund, cash: cashRefund, userId },
      );
      if (reversal.status !== 'completed') {
        return this.parkGatewayRefund(order, gatewayClaim.id, channelPayments[0], reversal);
      }
    }

    return runRefundTx()
      .catch((error: unknown) => {
        if (!stockFailure) throw error;
        stockFailure = null;
        clearDishPostCommit(dishPostCommit);
        return runRefundTx();
      })
      .catch((error: unknown) => {
        if (!stockFailure) throw error;
        this.logStockLeftPending(orderId, gatewayClaim?.id, error);
        clearDishPostCommit(dishPostCommit);
        return runRefundTx();
      })
      .then(async (completedRefund) => {
        // QUI-1210 S4 — KDS/stock events of the lines the refund cancelled.
        if (afterCancelCommit) {
          try {
            await afterCancelCommit();
          } catch (err) {
            this.logger.error(
              `Refund #${completedRefund.id}: post-commit effects of the cancelled lines failed: ${(err as Error).message}`,
            );
          }
        }
        // 7. (QUI-1359) Only confirmed refunds get here: the gateway already
        // answered, before this transaction.
        //
        // 8. Emit events after transaction (and processor dispatch) completes
        try {
          // Preserve the original fiscal-type mix so the tax reversal posts
          // proportionally against each tax's PUC account (IVA→2408, INC→2436).
          const items = await this.prisma.order_items.findMany({
            where: { order_id: orderId },
            select: {
              order_item_taxes: {
                select: { tax_type: true, tax_amount: true },
              },
            },
          });
          const tax_breakdown = scaleBreakdownToTotal(
            buildTaxBreakdown(items.flatMap((i) => i.order_item_taxes || [])),
            Number(calculation.tax_refund || 0),
          );
          // Impuesto del envío devuelto (proporcional a la copia de la orden):
          // se suma DESPUÉS del prorrateo de productos, con su propio tipo,
          // para reversar 2408/2436 y no el ingreso de flete. Si los productos
          // no dejaron desglose tipado pero sí devolvieron impuesto, se
          // antepone una fila IVA por él (misma cuenta que la línea legada):
          // un desglose no vacío hace que el asiento ignore el total escalar.
          const shipping_tax_refund = Number(calculation.shipping_tax_refund || 0);
          const product_tax_refund = Number(calculation.tax_refund || 0);
          if (shipping_tax_refund > 0 && calculation.shipping_tax_type) {
            if (tax_breakdown.length === 0 && product_tax_refund > 0) {
              tax_breakdown.push({ tax_type: 'iva', tax_amount: product_tax_refund });
            }
            tax_breakdown.push({
              tax_type: calculation.shipping_tax_type as TaxBreakdownItem['tax_type'],
              tax_amount: shipping_tax_refund,
            });
          }
          const refund_tax_total =
            Math.round(product_tax_refund * 100 + shipping_tax_refund * 100) / 100;
          const payouts =
            paysBackToWallet
              ? splitWalletPayouts(splitTramos(movementTramos, cashRefund).first, effectiveChannel)
              : null;

          this.eventEmitter.emit('refund.completed', {
            refund_id: completedRefund.id,
            order_id: orderId,
            organization_id: order.stores?.organization_id,
            store_id: order.store_id,
            // QUI-576 (P0-2) — `amount` es lo que sale por el canal (neto);
            // el valor devuelto (bruto) = amount + Σ withholding_reversal.
            amount: cashRefund,
            subtotal: calculation.subtotal_refund,
            // Productos + impuesto del envío devuelto.
            tax: refund_tax_total,
            tax_amount: refund_tax_total,
            tax_breakdown,
            shipping: calculation.shipping_refund,
            is_full_refund: calculation.is_full_refund,
            user_id: userId,
            // REFUND OVERHAUL — include refund_method so AutoEntryService
            // can pick the correct credit-side mapping key (1105 / 1110 / 2335).
            // Previously the event omitted this and the journal always
            // resolved to refund.completed.cash → 1105 Caja.
            refund_method: dto.refund_method,
            // REFUND OVERHAUL — incluir el canal EFECTIVO (cash /
            // bank_transfer / store_credit / gateway) para auditoría y para
            // que AutoEntryService pueda enrutar por canal real en lugar de
            // adivinarlo desde `refund_method` (que es intención del
            // operador, no el canal final).
            effective_channel: effectiveChannel,
            // Con billetera y otros medios, cada parte sale de su cuenta.
            ...(payouts ? { payouts } : {}),
            // QUI-576 (P0-2) — reversa de la retención sufrida por concepto
            // (CR 1355xx). Aditivo: ausente/[] sin retención.
            ...(calculation.withholding_reversal_lines?.length
              ? { withholding_reversal: calculation.withholding_reversal_lines }
              : {}),
            // QUI-1293 — la propina devuelta reversa su pasivo
            // (`payment.received.tip_payable`), no el ingreso: mismo campo
            // que usa la cancelación.
            ...(Number(calculation.tip_refund ?? 0) > 0
              ? { tip_amount: Number(calculation.tip_refund) }
              : {}),
          });

          if (calculation.is_full_refund) {
            this.eventEmitter.emit('order.status_changed', {
              store_id: order.store_id,
              organization_id: order.stores?.organization_id,
              order_id: orderId,
              order_number: order.order_number,
              old_state: order.state,
              new_state: 'refunded',
            });
          }
        } catch (error) {
          this.logger.error(
            `Failed to emit refund events for order #${orderId}: ${error.message}`,
          );
        }

        // Guardado con la devolución: si falla, la cola lo reintenta.
        if (interestDeliveryId != null) {
          await this.manualRefundDelivery.deliver(interestDeliveryId).catch((error: unknown) =>
            this.logger.error(
              `Refund #${completedRefund.id}: interest entry pending: ${errorText(error)}`,
            ),
          );
        }

        // Paso 6 — dish post-commit drain: KDS SSE + COGS reclass collected
        // in-tx by `processDishRefundLine`. Best-effort per job (the refund
        // already committed): each failure is logged with the refund id for
        // operator reconciliation, never thrown. Guarded no-op for refunds
        // without dish lines.
        await this.drainDishPostCommit(dishPostCommit, {
          orderId,
          orderNumber: order.order_number,
          organizationId: order.stores?.organization_id,
          storeId: order.store_id,
          refundId: completedRefund.id,
          restockedAt: completedRefund.processed_at,
          userId,
        });

        this.logger.log(
          `Refund #${completedRefund.id} processed for order #${orderId}: ` +
            `${calculation.total_refund.toFixed(2)} (${calculation.is_full_refund ? 'full' : 'partial'})`,
        );

        // Como en la cancelación: queda constancia para acreditarlo a mano.
        if (walletCreditError) {
          await this.auditCancellationRefundIssue(
            { id: orderId, store_id: order.store_id }, completedRefund.id,
            channelPayments.map((p) => p.id), 'wallet_credit_failed', walletCreditError,
          );
        }

        // Record cash register refund movement (non-blocking).
        //
        // SOLO cuando el canal efectivo es `cash`. Antes este gate era
        // `movesCash = refund_method !== 'store_credit' && refund_method !== 'bank_transfer'`,
        // lo que aplicaba a `cash` Y `original_payment` — un error que producía
        // un movimiento fantasma de caja para reembolsos con tarjeta. La
        // consecuencia era una salida de efectivo registrada en `movements` que
        // nunca ocurrió en la realidad.
        //
        // `original_payment` sobre pago gateway → aquí la pasarela ya confirmó
        // la devolución: se le pide antes de este cierre, con el refund en
        // `processing` (QUI-1359).
        // `store_credit` → ya se acreditó la wallet arriba.
        // `bank_transfer` → el operador transfiere desde su app bancaria
        // manualmente; no hay integración API.
        // Un movimiento por tramo: con varios pagos de distinto método el
        // monto se reparte (efectivo primero) y cada tramo se asienta con el
        // método real de su pago.
        let cash_movement: RefundCashMovementNotice | undefined;
        const tramos = movementTramos;
        // B18 — sin usuario (job, webhook) el movimiento no se omite: se
        // encola a nombre del actor del `sale` del pago (o del creador de la
        // orden). Sin ninguno, se encola igual para revisión (NO_ACTOR):
        // nunca queda fuera de la caja y de la cola a la vez.
        const saleActor =
          userId == null
            ? await this.resolveSaleActor(
                order.store_id,
                orderId,
                tramos.map((t) => t.payment_id),
              )
            : null;
        const movementUserId = userId ?? saleActor?.user_id ?? null;
        const actor_note = actorFallbackNote(saleActor);
        const cashTramos = tramos.filter((t) => t.method === 'cash');
        if (movementUserId == null && cashTramos.length > 0) {
          this.logger.error(
            `Refund #${completedRefund.id} (order #${orderId}): no acting user and no sale actor — cash movement queued for manual review`,
          );
        }
        // B25 — un movimiento por pago en efectivo, cada uno con su
        // `payment_id`. Paso 4: entrega durable y awaited; el aviso de la
        // respuesta resume los tramos (el primero no registrado manda).
        for (const tramo of cashTramos) {
          const notice = await this.recordRefundCashRegisterMovement({
            organization_id: order.stores?.organization_id,
            store_id: order.store_id,
            user_id: movementUserId,
            refund_id: completedRefund.id,
            order_id: orderId,
            payment_id: tramo.payment_id,
            amount: tramo.amount,
            channel: 'cash',
            force_outbox: userId == null,
            actor_note,
          });
          if (cash_movement === undefined || cash_movement.status === 'recorded') {
            cash_movement = notice;
          }
        }
        // Non-cash tramos never touch the drawer total; without an actor
        // there is no session to note them in.
        if (movementUserId != null) await this.recordNonCashRefundMovements({
          organization_id: order.stores?.organization_id ?? null,
          store_id: order.store_id,
          user_id: movementUserId,
          refund_id: completedRefund.id,
          order_id: orderId,
          tramos: tramos.filter((t) => t.method !== 'cash'),
        });

        return cash_movement === undefined
          ? completedRefund
          : { ...completedRefund, cash_movement };
      },
      // Step 1: the `.then(onFulfilled, onRejected)` two-arg form only
      // handles the TRANSACTION rejection — `$transaction` itself takes a
      // single callback (its 2nd param is options, NOT a handler), so the
      // mapping MUST live here. Post-commit behavior (resilience guards
      // above) is untouched.
      (error: unknown) =>
        reversal && gatewayClaim
          ? this.failGatewayRefundClose(order, gatewayClaim.id, channelPayments[0].id, reversal, error)
          : mapTxError(error),
    );
  }

  /**
   * QUI-1398 — deja pendiente, en la misma transacción, el asiento de los intereses que
   * se quitaron o se devolvieron. `null`: no hay nada que asentar.
   */
  private async queueInterestEntry(
    tx: Prisma.TransactionClient,
    input: {
      order: { id: number; store_id: number; stores?: { organization_id: number } | null };
      refund: { id: number; interest_refund?: unknown; interest_forgiven?: unknown };
      user_id: number | null;
      payouts: { effective_channel: EffectiveRefundChannel; amount: number }[];
    },
  ): Promise<number | null> {
    const { order, refund } = input;
    const refunded = interestRefundCents(refund);
    const forgiven = toCents(refund.interest_forgiven);
    if (refunded + forgiven <= 0 || !order.stores) return null;
    const payload: ManualRefundDeliveryPayload = {
      version: 1,
      refund_id: refund.id,
      order_id: order.id,
      store_id: order.store_id,
      organization_id: order.stores.organization_id,
      user_id: input.user_id,
      payout_channel: input.payouts[0].effective_channel,
      prior_refund_ids: [],
      interest: {
        refunded: fromCents(refunded),
        payouts: refunded > 0 ? input.payouts : [],
      },
    };
    const row = await tx.accounting_entry_failures.create({
      data: {
        organization_id: payload.organization_id,
        store_id: payload.store_id,
        handler_key: MANUAL_REFUND_DELIVERY_KEY,
        source_type: MANUAL_REFUND_DELIVERY_SOURCE,
        source_id: refund.id,
        event_payload: payload as unknown as Prisma.InputJsonValue,
        error_message: 'PENDING_DELIVERY: interest of a returned credit sale not yet posted',
      },
      select: { id: true },
    });
    return row.id;
  }

  /**
   * Stock step of a refund, in-tx and under the order lock: restock, write-off
   * or dish disposition of every returned line. Runs once per refund, when it is
   * completed: from `createRefund`, or from `manuallyResolveRefund` for a gateway
   * refund that was parked waiting for its confirmation (QUI-1359).
   */
  private async moveRefundStock(
    tx: Prisma.TransactionClient,
    input: {
      orderId: number;
      storeId: number;
      organizationId: number | null | undefined;
      refundId: number;
      reason: string;
      userId: number | undefined;
      items: RefundStockItem[];
      orderItems: RefundStockOrderItem[];
      stockUnitsByOrderItem: ReadonlyMap<number, number>;
      refundItemIdByOrderItem: ReadonlyMap<number, number>;
      postCommit: DishRefundPostCommit;
      /** Lines whose stock the cancel core moves (undelivered lines). */
      stockByCancelCore?: ReadonlySet<number>;
      undeliveredCancels?: Array<{ orderItemId: number; reservationReleased?: boolean }>;
    },
  ): Promise<void> {
    const {
      orderId, storeId, organizationId, refundId, reason, userId, items, orderItems,
      stockUnitsByOrderItem, refundItemIdByOrderItem, postCommit,
      stockByCancelCore = new Set<number>(), undeliveredCancels = [],
    } = input;
    //
    // Paso 6 — dish lines (`product_type='prepared'`, stock-mode
    // `skip_kds` excluded) take the KDS-aware branch below; every other
    // line keeps the retail path byte-identical. The fire flag is
    // re-read fresh here, under the order lock, so the audit trail
    // (`fired` in the disposition metadata) reflects the line's real
    // state even when a fire races this refund. Any of the three
    // actions is valid for fired and non-fired dishes alike.
    const dishItemIds = items
      .filter((item) => {
        if (item.inventory_action === 'no_return') return false;
        const oi = orderItems.find(
          (o) => o.id === item.order_item_id,
        );
        return (
          oi?.products?.product_type === 'prepared' &&
          oi.skip_kds !== true
        );
      })
      .map((item) => item.order_item_id);
    const firedByOrderItem = new Map<number, boolean>();
    if (dishItemIds.length > 0) {
      const freshDishFlags = await tx.order_items.findMany({
        where: { id: { in: dishItemIds }, order_id: orderId },
        select: { id: true, inventory_consumed_at_fire: true },
      });
      for (const row of freshDishFlags) {
        firedByOrderItem.set(
          row.id,
          row.inventory_consumed_at_fire === true,
        );
      }
    }
    // QUI-1260 — whether a written-off line was already deducted is read
    // under the order lock: a delivery may have committed it since.
    const writeOffIds = items
      .filter((item) => item.inventory_action === 'write_off')
      .map((item) => item.order_item_id);
    const alreadyDeducted = new Set<number>(
      writeOffIds.length === 0
        ? []
        : (
            await tx.order_items.findMany({
              where: { id: { in: writeOffIds }, order_id: orderId, inventory_committed: true },
              select: { id: true },
            })
          ).map((row) => row.id),
    );
    const backByRoute = await this.unitsAlreadyBackByRoute(tx, {
      orderId, storeId, refundId, items, orderItems,
    });
    // Una línea remitida en parte figura entregada: lo que nunca salió de la tienda
    // no vuelve al inventario, solo suelta su apartado (o se da de baja si se dañó).
    const neverOut = await unitsNeverOut(tx, {
      order_id: orderId,
      refund: {
        id: refundId,
        units: new Map(items.map((item) => [item.order_item_id, Number(item.quantity)])),
      },
      lines: items.flatMap((item) => {
        const line = orderItems.find((oi) => oi.id === item.order_item_id);
        if (
          !line?.products ||
          stockByCancelCore.has(line.id) ||
          line.products.is_combo === true ||
          (line.products.product_type === 'prepared' && line.skip_kds !== true)
        ) {
          return [];
        }
        const back = backByRoute.get(line.id) ?? { restocked: 0, discarded: 0 };
        return [{
          id: line.id,
          quantity: line.quantity,
          returning: Number(item.quantity) - back.restocked - back.discarded,
        }];
      }),
    });
    for (const item of items) {
      // QUI-1210 S4 — the cancel core below owns this line's stock.
      if (stockByCancelCore.has(item.order_item_id)) continue;
      const orderItem = orderItems.find(
        (oi) => oi.id === item.order_item_id,
      );
      const inStore = neverOut.get(item.order_item_id) ?? 0;
      const inStoreStock =
        inStore > 0
          ? Math.round(
              ((stockUnitsByOrderItem.get(item.order_item_id) ?? item.quantity) * inStore) /
                item.quantity,
            )
          : 0;
      if (inStore > 0 && orderItem?.products) {
        if (item.inventory_action === 'write_off' && item.location_id) {
          await this.writeOffReservedLine(tx, orderId, {
            product_id: orderItem.products.id,
            variant_id: orderItem.product_variants?.id,
            location_id: item.location_id,
            quantity_change: -inStoreStock,
            movement_type: 'damage',
            reason: `Refund write-off #${refundId}: ${reason}`,
            user_id: userId,
            order_item_id: orderItem.id,
            create_movement: true,
          });
        } else {
          await this.stockLevelManager.releaseReservationQuantity(
            'order',
            orderId,
            orderItem.products.id,
            orderItem.product_variants?.id,
            inStoreStock,
            'cancelled',
            tx,
          );
        }
        const undelivered = undeliveredCancels.find((line) => line.orderItemId === orderItem.id);
        if (undelivered) undelivered.reservationReleased = true;
      }
      if (item.inventory_action === 'no_return') {
        if (orderItem?.products?.product_type === 'prepared' && orderItem.skip_kds !== true) {
          await this.queueEarlierDishParts(tx, { line: orderItem, refundId, organizationId, postCommit });
        }
        continue;
      }
      if (!orderItem?.products) continue;

      // Paso 6 — dish branch: restock / write_off / no_return for fired
      // and non-fired dishes alike (no_return is skipped above);
      // leaf-level reversal at historical cost (never the sold dish),
      // KDS item cancel in-tx, audit + COGS reclass post-commit.
      // Retail lines (incl. stock-mode `skip_kds` dishes, whose own
      // stock the payment consumed as a regular sale) fall through
      // untouched.
      if (
        orderItem.products.product_type === 'prepared' &&
        orderItem.skip_kds !== true
      ) {
        await this.processDishRefundLine(tx, {
          orderId,
          storeId,
          organizationId,
          refundId,
          orderReason: reason,
          item,
          line: orderItem,
          soldQuantity: Number(orderItem.quantity ?? 0),
          fired:
            firedByOrderItem.get(item.order_item_id) ??
            orderItem.inventory_consumed_at_fire === true,
          userId,
          postCommit,
        });
        continue;
      }

      // QUI-999: a `production` line does not deduct its own stock while its
      // production order is pending, so there is nothing to restore, write
      // off or serialize. QUI-995 F2: once the production completed and the
      // delivery commit deducted the units (`inventory_committed`), the line
      // DID move stock and a refund restocks it like any retail line.
      if (!lineConsumesOwnStock(orderItem) && orderItem.inventory_committed !== true)
        continue;

      // QUI-1376 — units that came back with the delivery route already moved
      // stock and serials when it closed: only the rest moves here.
      const back = backByRoute.get(item.order_item_id) ?? { restocked: 0, discarded: 0 };
      const units = item.quantity - back.restocked - back.discarded - inStore;
      const refundItemId = refundItemIdByOrderItem.get(item.order_item_id);
      if (
        item.inventory_action === 'restock' &&
        back.discarded >= item.quantity &&
        refundItemId != null
      ) {
        // Discarded on the route: its cost stays as a loss in the reports.
        await tx.refund_items.update({
          where: { id: refundItemId },
          data: { inventory_action: 'write_off' },
        });
      }
      const refundedStockUnits =
        stockUnitsByOrderItem.get(item.order_item_id) ?? item.quantity;
      const stockUnits =
        units === item.quantity
          ? refundedStockUnits
          : Math.round((refundedStockUnits * units) / item.quantity);

      if (item.inventory_action === 'restock' && item.location_id) {
        const unitsBack = Number(item.quantity) - back.discarded;
        const parts = await returnedParts(tx, orderItem, units > 0 ? units : unitsBack, refundId);
        if (units > 0) {
          const { costs } = await restockAtSoldCost(tx, this.stockLevelManager, parts, {
            product_id: orderItem.products.id,
            variant_id: orderItem.product_variants?.id,
            location_id: item.location_id,
            quantity_change: stockUnits,
            reason: `Refund #${refundId}: ${reason}`,
            user_id: userId,
            order_item_id: orderItem.id,
            create_movement: true,
          });
          addReturnedCosts(postCommit.restockedExits, parts.map((part) => part.exit), costs);
        }

        // Con el producto vuelven las adiciones que salieron con él. Las
        // unidades devueltas antes son las de reembolsos vigentes que
        // repusieron stock, leídas bajo el bloqueo de la orden. La ruta no
        // repone adiciones: las de sus unidades vuelven aquí, salvo lo desechado.
        const returnedBefore = await restockedRefundUnitsBefore(tx, {
          order_id: orderId,
          store_id: storeId,
          order_item_id: orderItem.id,
          refund_id: refundId,
          ledger_states: REFUND_LEDGER_STATES,
        });
        await restockStockLineAddons(tx, this.stockLevelManager, {
          order_item_id: orderItem.id,
          units: unitsBack,
          units_before: returnedBefore,
          reason: `reembolso #${refundId}`,
          source_module: 'refund_addons',
          user_id: userId,
          returned: { parts, exits: postCommit.restockedExits },
        });

        // QUI-431 — serialized product returning to sellable stock: move
        // the serials that were sold on the original order_item back to
        // `returned` then `in_stock` (reenterStock=true), snapshot them on
        // the refund line, and link them to the refund_item document.
        if (units > 0) await this.returnSerialsForRefund(
          tx,
          orderItem.products.id,
          orderItem.id,
          refundItemId,
          units,
          true,
          units < item.quantity,
        );
      } else if (
        item.inventory_action === 'write_off' &&
        item.location_id &&
        units > 0
      ) {
        const writeOff = {
          product_id: orderItem.products.id,
          variant_id: orderItem.product_variants?.id,
          location_id: item.location_id,
          quantity_change: -stockUnits,
          movement_type: 'damage' as const,
          reason: `Refund write-off #${refundId}: ${reason}`,
          user_id: userId,
          order_item_id: orderItem.id,
          create_movement: true,
        };
        const undelivered = undeliveredCancels.find(
          (line) => line.orderItemId === orderItem.id,
        );
        if (alreadyDeducted.has(orderItem.id)) {
          // QUI-1260 — the sale already took these units out.
          await this.stockLevelManager.recordDamagedReturn(
            {
              product_id: writeOff.product_id,
              variant_id: writeOff.variant_id,
              location_id: writeOff.location_id,
              quantity: stockUnits,
              reason: writeOff.reason,
              user_id: userId,
            },
            tx,
          );
        } else if (undelivered) {
          const locationIds = await this.writeOffReservedLine(tx, orderId, writeOff);
          // The cancel core skips it: a second release would take a
          // sibling line's reservation.
          undelivered.reservationReleased = true;
          // The document names the warehouse the units left from; with
          // several, the detail lives in the inventory movements.
          if (locationIds.length !== 1 || locationIds[0] !== item.location_id) {
            await tx.refund_items.update({
              where: { id: refundItemIdByOrderItem.get(item.order_item_id) },
              data: { location_id: locationIds.length === 1 ? locationIds[0] : null },
            });
          }
        } else {
          await this.stockLevelManager.updateStock(writeOff, tx);
        }

        // QUI-431 — write-off of a serialized unit: the customer returned
        // it but it does NOT re-enter sellable stock (it was written off as
        // damaged). Move the serials sold on the original line to
        // `returned` (reenterStock=false), snapshot + link to refund_item.
        await this.returnSerialsForRefund(
          tx,
          orderItem.products.id,
          orderItem.id,
          refundItemId,
          units,
          false,
          units < item.quantity,
        );
      }
    }
  }

  /**
   * QUI-1376 — units of each refunded line that a partial route delivery already
   * brought back. Read under the order lock, after the earlier live refunds.
   * The person's answer comes in the item or, once saved, in its own row.
   */
  private async unitsAlreadyBackByRoute(
    db: Prisma.TransactionClient,
    input: {
      orderId: number;
      storeId: number;
      refundId?: number;
      items: ReadonlyArray<
        Pick<
          RefundStockItem,
          'order_item_id' | 'quantity' | 'route_returned_quantity' | 'inventory_action'
        >
      >;
      orderItems: ReadonlyArray<
        Pick<RefundStockOrderItem, 'id' | 'quantity' | 'product_id' | 'product_variant_id'>
      >;
    },
  ): Promise<Map<number, ReturnType<typeof unitsBackByRoute>>> {
    const returned = await loadRouteReturnedUnits(db, {
      order_id: input.orderId,
      store_id: input.storeId,
      lines: input.orderItems,
    });
    const result = new Map<number, ReturnType<typeof unitsBackByRoute>>();
    if (returned.size === 0) return result;
    // Through `refunds`: the store client does not expose `refund_items`.
    const refunded = (
      await db.refunds.findMany({
        where: { order_id: input.orderId, state: { in: REFUND_LEDGER_STATES } },
        select: {
          refund_items: {
            where: { order_item_id: { in: [...returned.keys()] } },
            select: {
              refund_id: true,
              order_item_id: true,
              quantity: true,
              inventory_action: true,
              route_returned_quantity: true,
              created_at: true,
            },
          },
        },
      })
    ).flatMap((refund) => refund.refund_items);
    // QUI-1402 — lo que ya volvió por una decisión no lo puede traer el cliente otra vez.
    const decided = await db.order_return_decisions.findMany({
      where: {
        order_id: input.orderId,
        order_item_id: { in: [...returned.keys()] },
        decision: { notIn: ['refund', 'store_credit'] },
      },
    });
    for (const item of input.items) {
      const line = input.orderItems.find((oi) => oi.id === item.order_item_id);
      const back = returned.get(item.order_item_id);
      if (!line || !back) continue;
      const rows = refunded.filter((row) => row.order_item_id === item.order_item_id);
      const is_own = (row: { refund_id: number }) =>
        input.refundId != null && row.refund_id === input.refundId;
      const before = rows.filter((row) => !is_own(row));
      const decided_units = decidedUnitsBack(
        before, decided.filter((row) => row.order_item_id === item.order_item_id),
      );
      result.set(
        item.order_item_id,
        unitsBackByRoute(back, {
          sold: Number(line.quantity),
          before,
          quantity: Number(item.quantity),
          decided_back:
            item.inventory_action === 'no_return'
              ? 0
              : decidedNotRefunded(decided_units, before),
          asked:
            item.route_returned_quantity ??
            rows.find(is_own)?.route_returned_quantity,
        }),
      );
    }
    return result;
  }

  /**
   * QUI-1383 — on a credit sale the note of a route return already lowered the
   * debt, so the money of each line depends on which units it refunds. They are
   * the same ones saved in `refund_items.route_returned_quantity`.
   */
  private async withRouteUnits<T extends CreateRefundDto['items'][number]>(
    db: Prisma.TransactionClient,
    order: {
      id: number;
      store_id: number;
      payment_form: string | null;
      order_items: Array<
        Pick<RefundStockOrderItem, 'id' | 'quantity' | 'product_id' | 'product_variant_id'>
      >;
    },
    items: T[],
  ): Promise<{ items: T[]; is_question: boolean }> {
    if (order.payment_form !== '2' || items.length === 0) return { items, is_question: false };
    const back = await this.unitsAlreadyBackByRoute(db, {
      orderId: order.id,
      storeId: order.store_id,
      items,
      orderItems: order.order_items,
    });
    return {
      items: items.map((item) => {
        const units = back.get(item.order_item_id);
        return units ? { ...item, route_returned_quantity: units.paid } : item;
      }),
      is_question: [...back.values()].some(({ min, max }) => min < max),
    };
  }

  /** Marks the lines whose origin only the person knows (`route_return`). */
  private async withRouteReturnQuestion(
    order: {
      id: number;
      store_id: number;
      order_items: Array<
        Pick<RefundStockOrderItem, 'id' | 'quantity' | 'product_id' | 'product_variant_id'>
      >;
    },
    calculation: RefundCalculationResult,
  ): Promise<RefundPreviewResult> {
    const back = await this.unitsAlreadyBackByRoute(
      this.prisma as unknown as Prisma.TransactionClient,
      {
        orderId: order.id,
        storeId: order.store_id,
        items: calculation.items ?? [],
        orderItems: order.order_items,
      },
    );
    if (back.size === 0) return calculation;
    return {
      ...calculation,
      items: calculation.items.map((item) => {
        const { min, max } = back.get(item.order_item_id) ?? { min: 0, max: 0 };
        return min < max ? { ...item, route_return: { min, max } } : item;
      }),
    };
  }

  /**
   * QUI-1359 — stock of a gateway refund completed by hand, rebuilt from its own
   * rows. Every line was already delivered: `createRefund` rejects a gateway
   * refund of undelivered lines, so there is nothing to cancel here.
   */
  private async movePendingGatewayStock(
    tx: Prisma.TransactionClient,
    input: {
      orderId: number;
      storeId: number;
      organizationId: number;
      userId: number;
      refund: {
        id: number;
        reason: string | null;
        refund_items: Array<{
          id: number;
          order_item_id: number;
          quantity: number;
          inventory_action: string | null;
          location_id: number | null;
          reason: string | null;
          stock_units_consumed: number | null;
        }>;
      };
      postCommit: DishRefundPostCommit;
    },
  ): Promise<void> {
    const { orderId, refund } = input;
    const rows = refund.refund_items;
    // A line cancelled since then already settled its own stock.
    const orderItems = await tx.order_items.findMany({
      where: {
        order_id: orderId,
        id: { in: rows.map((row) => row.order_item_id) },
        cancelled_at: null,
      },
      include: {
        products: { select: { id: true, track_inventory: true, product_type: true, is_combo: true } },
        product_variants: { select: { id: true } },
      },
    });
    await this.moveRefundStock(tx, {
      orderId,
      storeId: input.storeId,
      organizationId: input.organizationId,
      refundId: refund.id,
      reason: refund.reason ?? '',
      userId: input.userId,
      items: rows.map((row) => ({
        order_item_id: row.order_item_id,
        quantity: row.quantity,
        inventory_action: row.inventory_action ?? 'no_return',
        location_id: row.location_id ?? undefined,
        reason: row.reason ?? undefined,
      })),
      orderItems,
      stockUnitsByOrderItem: new Map(
        rows.map((row) => [row.order_item_id, row.stock_units_consumed ?? row.quantity]),
      ),
      refundItemIdByOrderItem: new Map(rows.map((row) => [row.order_item_id, row.id])),
      postCommit: input.postCommit,
    });
  }

  /** The refund closes with its stock untouched; the order shows a notice. */
  private logStockLeftPending(orderId: number, refundId: number | undefined, cause: unknown): void {
    this.logger.error(
      `Refund #${refundId} (order #${orderId}): stock could not move, closing the money without it: ${errorText(cause)}`,
      cause instanceof Error ? cause.stack : undefined,
    );
  }

  /** Best-effort KDS events and costs collected by `moveRefundStock`. */
  private async drainDishPostCommit(
    postCommit: DishRefundPostCommit,
    ctx: {
      orderId: number;
      orderNumber: string;
      organizationId: number | null | undefined;
      storeId: number;
      refundId: number;
      restockedAt: Date | null | undefined;
      userId: number | null | undefined;
    },
  ): Promise<void> {
    const { orderId, storeId, refundId, userId } = ctx;
    const restockedCost = returnedTotal(postCommit.restockedExits);
    if (restockedCost > 0 && ctx.organizationId) {
      const event: RefundRestockCostEvent = {
        refund_id: refundId,
        order_id: orderId,
        order_number: ctx.orderNumber,
        organization_id: ctx.organizationId,
        store_id: storeId,
        total_cost: restockedCost,
        cost_exits: postCommit.restockedExits,
        restocked_at: ctx.restockedAt ?? new Date(),
        user_id: userId ?? undefined,
      };
      try {
        this.eventEmitter.emit(REFUND_RESTOCK_COST_EVENT, event);
      } catch (error) {
        this.logger.error(
          `Refund #${refundId}: restocked cost ${event.total_cost} could not be announced: ${errorText(error)}`,
        );
      }
    }
    const kds = this.kitchenFireService;
    for (const ticketId of postCommit.cancelledTicketIds) {
      try {
        await kds?.emitTicketCancelledEvent(ticketId);
      } catch (error) {
        this.logger.error(
          `Refund #${refundId}: post-commit ticket.cancelled SSE for ticket #${ticketId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    for (const ticketId of postCommit.updatedTicketIds) {
      try {
        await kds?.emitTicketUpdatedEvent(ticketId);
      } catch (error) {
        this.logger.error(
          `Refund #${refundId}: post-commit ticket.updated SSE for ticket #${ticketId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    for (const job of postCommit.reclassJobs) {
      if (!this.autoEntryService) {
        this.logger.error(
          `AutoEntryService no disponible: reclass ${job.disposition} de ` +
            `ítem #${job.order_item_id} (refund #${refundId}, costo ${job.total_cost}) ` +
            `requiere conciliación desde audit_logs`,
        );
        continue;
      }
      try {
        await this.autoEntryService.onPreparedDishDisposition({
          order_id: orderId,
          order_item_id: job.order_item_id,
          refund_item_id: job.refund_item_id,
          organization_id: job.organization_id,
          store_id: storeId,
          disposition: job.disposition,
          total_cost: job.total_cost,
          disposed_at: ctx.restockedAt ?? new Date(),
          user_id: userId ?? undefined,
          ...(job.cost_exits ? { cost_exits: job.cost_exits } : {}),
        });
      } catch (error) {
        this.logger.error(
          `Refund #${refundId}: COGS reclass (${job.disposition}) ` +
            `for item #${job.order_item_id} failed, reconcile from audit_logs ` +
            `order_item.refund_dish_disposition: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /** QUI-1359 — one gateway refund at a time: the second click never reaches it. */
  private assertNoGatewayRefundInProgress(
    refundMethod: string,
    payments:
      | ReadonlyArray<{ store_payment_method?: { system_payment_method?: { type: string } | null } | null }>
      | null
      | undefined,
    refunds: ReadonlyArray<{ state: string; refund_method?: string | null }> | null | undefined,
  ): void {
    if (refundMethod !== 'original_payment') return;
    const throughGateway = (payments ?? []).some((p) =>
      awaitsExternalReversal(refundMethod, p.store_payment_method?.system_payment_method?.type),
    );
    const inProgress = (refunds ?? []).some(
      (r) =>
        r.refund_method === 'original_payment' &&
        (OPEN_GATEWAY_REFUND_STATES as string[]).includes(r.state),
    );
    if (throughGateway && inProgress) {
      throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_IN_PROGRESS_001);
    }
  }

  /**
   * QUI-1359 — the gateway may have returned the money after its answer was lost.
   * Before closing that refund by hand, ask it. If it did return it, the refund keeps
   * that record and can only be completed as gateway; if the payment is still
   * approved, it cannot be completed as returned by the gateway, and closing it any
   * other way waits until `late_void_until`. The refund of a cancelled sale is never
   * `failed` while its money is still held: nothing could return it afterwards.
   */
  private async assertGatewayAgrees(
    refund: {
      id: number; order_id: number; store_id: number; open: OpenGatewayRefund; ofCancelledSale: boolean;
    },
    payment: RefundLeg | undefined,
    targetState: 'completed' | 'failed',
    throughGateway: boolean,
  ): Promise<void> {
    // Freeing the balance (or paying through another channel) waits: the gateway may
    // still void the payment. It always expires, so nothing stays stuck.
    const assertWaitIsOver = () => {
      if (targetState === 'failed' && refund.ofCancelledSale) {
        throw new VendixHttpException(ErrorCodes.REFUND_CANCELLED_UNRETURNED_001);
      }
      const minutes = throughGateway ? 0 : minutesUntil(refund.open.late_void_until);
      if (minutes === 0) return;
      throw new VendixHttpException(
        ErrorCodes.REFUND_GATEWAY_WAIT_001,
        `${ErrorCodes.REFUND_GATEWAY_WAIT_001.devMessage} ${waitText(minutes)}`,
        { retry_at: refund.open.late_void_until },
      );
    };
    if (!payment || refundPaymentType(payment) !== 'wompi') return assertWaitIsOver();
    // The gateway's own notice settles it, even if it cannot be asked now.
    const noticed = readVoidNoticedAt(payment.gateway_response) !== null;
    // Online checkouts were approved without Wompi's id: without it there is nobody to ask.
    const transactionId = noticed || !lacksGatewayTransactionId(payment.transaction_id)
      ? payment.transaction_id
      : await this.paymentGatewayService.ensureWompiTransactionId(payment).catch(() => null);
    if (!noticed && !transactionId) return assertWaitIsOver();
    const reversed =
      noticed || (await this.paymentGatewayService.wasPaymentReversed(transactionId!));
    if (reversed !== true) assertWaitIsOver();
    if (reversed === false) {
      if (!throughGateway) return;
      // A cancelled sale has nothing to retry: marking it «Fallido» would only lose track of it.
      throw new VendixHttpException(
        refund.ofCancelledSale
          ? ErrorCodes.REFUND_GATEWAY_STILL_APPROVED_002
          : ErrorCodes.REFUND_GATEWAY_STILL_APPROVED_001,
      );
    }
    if (reversed && throughGateway) return;
    if (reversed === null) {
      // `failed` frees the money to be returned again, so it needs the answer.
      // Completing it does not: it stays as the way out if the gateway never answers.
      if (targetState === 'completed') return;
      throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_UNCHECKED_001);
    }
    const { count } = await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, refund.order_id, refund.store_id);
      // Read again: the gateway's notice may have been saved while it was being asked.
      const current = await tx.refunds.findFirst({
        where: { id: refund.id, order_id: refund.order_id },
        select: { gateway_response: true },
      });
      return tx.refunds.updateMany({
        where: { id: refund.id, order_id: refund.order_id, state: { in: OPEN_GATEWAY_REFUND_STATES } },
        data: {
          gateway_response: {
            ...readOpenGatewayRefund(current?.gateway_response),
            awaiting_gateway: false,
            gateway_reversed: true,
          } as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
    });
    // Somebody else closed it meanwhile: the person has to look at it again.
    if (count === 0) throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
    throw new VendixHttpException(
      targetState === 'failed'
        ? ErrorCodes.REFUND_GATEWAY_REVERSED_001
        : ErrorCodes.REFUND_GATEWAY_CHANNEL_001,
    );
  }

  /** QUI-1359 — rejects, before writing anything, what the gateway cannot return. */
  private assertGatewayCanReturn(
    ...args: Parameters<RefundFlowService['gatewayReturnBlock']>
  ): void {
    const [payments, paymentType, calculation] = args;
    const block = this.gatewayReturnBlock(...args);
    if (block) throw new VendixHttpException(block);
    // What Wompi gives back is what the refund must record.
    const cash = Number(calculation.cash_refund ?? calculation.total_refund);
    if (
      paymentType === 'wompi' &&
      Math.round(Number(payments[0].amount ?? 0) * 100) !== Math.round(cash * 100)
    ) {
      throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_FULL_ONLY_001);
    }
  }

  /**
   * QUI-1359 — why the gateway cannot return this refund, or `null` if it can.
   * Wompi voids the whole payment and takes no amount: asking it for part of the
   * sale would give the customer all of it. What is being returned decides that
   * (`returns_whole_payment`), never how close the amount gets.
   */
  private gatewayReturnBlock(
    payments: ReadonlyArray<{
      id: number;
      state: string;
      transaction_id?: string | null;
      gateway_reference?: string | null;
      amount?: unknown;
      gateway_response?: unknown;
    }>,
    paymentType: string | null,
    calculation: RefundCalculationResult,
    refunds: Parameters<typeof usedAddiRefund>[1],
  ) {
    const transactionId =
      paymentType === 'wompi'
        ? knownWompiTransactionId(payments[0])
        : payments[0]?.transaction_id;
    if (!transactionId) return ErrorCodes.REFUND_GATEWAY_NOT_FOUND_001;
    if (paymentType === 'wompi') {
      if (payments.some(paidWithoutCardOnWompi)) return ErrorCodes.REFUND_GATEWAY_CARD_ONLY_001;
      if (payments.length > 1 || !calculation.returns_whole_payment) {
        return ErrorCodes.REFUND_GATEWAY_FULL_ONLY_001;
      }
    }
    // `reversePaymentWithProcessor` only takes a payment that is still whole.
    // QUI-1406 — except Addi's: what went back another way does not use its only refund.
    if (paymentType === 'addi' && usedAddiRefund(payments[0].id, refunds)) {
      return ErrorCodes.REFUND_ADDI_ONCE_001;
    }
    if (
      payments[0].state !== 'succeeded' &&
      !(paymentType === 'addi' && payments[0].state === 'partially_refunded')
    ) {
      return ErrorCodes.REFUND_GATEWAY_PAYMENT_STATE_001;
    }
    return null;
  }

  /**
   * QUI-1359 — `returnSerialsForRefund` rejects a serial that stopped being sold
   * (its status can be edited by hand). Checked before asking for the money.
   */
  private async assertSerialsCanReturn(
    order: { id: number; store_id: number; order_items: RefundStockOrderItem[] },
    items: RefundStockItem[],
  ): Promise<void> {
    const orderItems = order.order_items;
    let backByRoute: Awaited<ReturnType<typeof this.unitsAlreadyBackByRoute>> | null = null;
    const blocked: string[] = [];
    for (const item of items) {
      if (item.inventory_action === 'no_return') continue;
      const line = orderItems.find((oi) => oi.id === item.order_item_id);
      // Same lines that `moveRefundStock` leaves out of the serial step.
      if (!line?.products) continue;
      if (line.products.product_type === 'prepared' && line.skip_kds !== true) continue;
      if (!lineConsumesOwnStock(line) && line.inventory_committed !== true) continue;
      if (!(await this.serialEnforcement.isSerialized(line.products.id))) continue;
      const links = await this.prisma.sales_document_serials.findMany({
        where: { document_item_type: 'order_item', document_item_id: line.id },
        orderBy: { id: 'asc' },
        take: item.quantity,
        select: { serial: { select: { serial_number: true, status: true } } },
      });
      const unsold = links
        .filter(({ serial }) => serial.status !== 'sold' && serial.status !== 'returned')
        .map(({ serial }) => serial.serial_number);
      if (unsold.length === 0) continue;
      // QUI-1376 — the ones the delivery route brought back do not block it.
      backByRoute ??= await this.unitsAlreadyBackByRoute(
        this.prisma as unknown as Prisma.TransactionClient,
        { orderId: order.id, storeId: order.store_id, items, orderItems },
      );
      const back = backByRoute.get(line.id);
      if (unsold.length > (back ? back.restocked + back.discarded : 0)) {
        blocked.push(...unsold);
      }
    }
    if (blocked.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.REFUND_GATEWAY_SERIAL_001,
        `${ErrorCodes.REFUND_GATEWAY_SERIAL_001.devMessage} Serial: ${blocked.join(', ')}.`,
        { serial_numbers: blocked },
      );
    }
  }

  /**
   * QUI-1359 — asks the gateway for the money of an already claimed refund, with
   * no transaction open. A rejection leaves the refund `failed` (it frees the
   * ceiling, so it can be retried); payment, order and stock never moved.
   */
  private async requestGatewayReversal(
    order: any,
    refund: { id: number },
    request: { amount: number; cash: number; userId?: number | null },
  ): Promise<GatewayReversalOutcome> {
    const outcome = await this.dispatchRefundProcessor(order, refund, request.cash, {
      deferClose: true,
    }).catch((error: unknown) => {
      // Only saving the answer throws. The refund stays reserved: it is closed by hand.
      this.logger.error(
        `Refund #${refund.id} (order #${order.id}): the gateway rejection could not be saved: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_NOT_CLOSED_001, undefined, {
        refund_id: refund.id,
      });
    });
    if (outcome.status !== 'failed') return outcome;
    try {
      await this.orderHistoryService?.record(this.prisma, {
        orderId: order.id,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id ?? null,
        type: 'refund_resolved',
        paymentId: order.payments?.[0]?.id ?? null,
        amount: request.amount.toString(),
        actorUserId: request.userId ?? undefined,
        payload: {
          refund_id: refund.id,
          target_state: 'failed',
          resolution_notes: outcome.message ?? null,
        },
      });
    } catch (error) {
      this.logger.error(
        `Refund #${refund.id}: rejection could not be written to the order history: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const base = ErrorCodes.REFUND_GATEWAY_REJECTED_001.devMessage;
    throw new VendixHttpException(
      ErrorCodes.REFUND_GATEWAY_REJECTED_001,
      outcome.message ? `${base} Motivo: ${outcome.message}` : base,
      { refund_id: refund.id },
    );
  }

  /**
   * QUI-1359 — the gateway neither confirmed nor rejected the refund: it stays
   * `processing` and nothing else moves, not even stock. `manuallyResolveRefund`
   * does all of it if a person completes the refund, and none if it failed.
   */
  private async parkGatewayRefund(
    order: { id: number; store_id: number; order_number?: string | null },
    refundId: number,
    payment: { id: number; amount?: unknown },
    reversal: GatewayReversalOutcome,
  ) {
    const orderId = order.id;
    try {
      const { parked, returned } = await this.prisma.$transaction(async (tx) => {
        // Same lock as `recordGatewayVoid`: the notice is either saved already and
        // read here, or it finds the refund parked and tells the store itself.
        await lockOrderLifecycle(tx, orderId, order.store_id);
        const returned = await lockRefundAndReadVoidNotice(tx, refundId);
        const parked = await tx.refunds.update({
          where: { id: refundId, state: 'processing' },
          data: {
            gateway_response: {
              ...(returned
                ? { gateway_reversed: true, void_noticed_at: new Date().toISOString() }
                : { awaiting_gateway: true, ...lateVoidWait() }),
              stock_pending: true,
              message: reversal.message ?? null,
              gateway: reversal.gatewayResponse ?? null,
            } as Prisma.InputJsonValue,
            updated_at: new Date(),
          },
          include: {
            refund_items: { include: { order_items: true } },
            users: { select: { id: true, first_name: true, last_name: true } },
          },
        });
        return { parked, returned };
      });
      if (returned) this.announceGatewayVoid(order, payment, refundId, 'to_close');
      return parked;
    } catch (error) {
      this.logger.error(
        `Refund #${refundId} (order #${orderId}): the unconfirmed gateway answer could not be saved: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new VendixHttpException(
        ErrorCodes.REFUND_GATEWAY_NOT_CLOSED_001,
        undefined,
        { refund_id: refundId },
      );
    }
  }

  /**
   * QUI-1359 — the gateway says it returned a payment that Vendix still holds as
   * received (Wompi `VOIDED`). It keeps that record in the refund it belongs to and
   * tells the store, so nobody returns the money again. The notice alone never moves
   * the payment, the order or the stock: a person completes the refund. In the books
   * it only takes out the surplus of that payment (QUI-1360), when no open refund will.
   *
   *  - refund already closed through the gateway → nothing to say.
   *  - open refund → from now on it can only be completed as gateway.
   *  - «Fallido» → reopened, so it holds its balance and a second refund does not fit.
   *    Only if nothing else was returned meanwhile; otherwise it is just reported.
   *  - returned through another channel → the customer may have the money twice.
   *  - no refund of that payment → the record stays in the payment's `gateway_response`.
   */
  async recordGatewayVoid(input: {
    paymentId: number;
    orderId: number;
    storeId: number;
  }): Promise<void> {
    const { paymentId, orderId, storeId } = input;
    const save = async (tx: Prisma.TransactionClient, retries: number): Promise<NoticedVoid | null> => {
      const locked = await lockOrderLifecycle(tx, orderId, storeId);
      const order = await tx.orders.findFirst({
        where: { id: orderId, store_id: storeId },
        select: {
          id: true,
          store_id: true,
          order_number: true,
          customer_id: true,
          payment_form: true,
          stores: { select: { organization_id: true } },
          payments: {
            select: {
              id: true, state: true, amount: true, withheld_amount: true, gateway_response: true,
              store_payment_method_id: true,
            },
          },
          refunds: {
            select: {
              id: true, state: true, amount: true, payment_id: true, refund_method: true,
              gateway_response: true, refund_items: { select: { id: true } },
            },
          },
        },
      });
      const payment = order?.payments.find((p) => p.id === paymentId);
      if (!order || !payment) return null;
      const own = order.refunds
        .filter((r) => r.payment_id === paymentId)
        .sort((a, b) => b.id - a.id);
      const asksGateway = (r: { refund_method: string | null }) =>
        r.refund_method === 'original_payment' || r.refund_method === RefundPayoutChannel.GATEWAY;
      if (own.some((r) => r.state === 'completed' && asksGateway(r))) return null;

      const isLive = (r: { state: string }) => r.state !== 'failed' && r.state !== 'cancelled';
      const open = own.find((r) => isLive(r) && r.state !== 'completed' && asksGateway(r));
      const failed = own.find((r) => r.state === 'failed' && asksGateway(r));
      const elsewhere = own.find((r) => r.state === 'completed');
      const target = open ?? failed ?? elsewhere;
      if (!target) return this.noteVoidWithoutRefund(tx, order, payment);

      const saved = readOpenGatewayRefund(target.gateway_response);
      const answering =
        !!open && !!saved.answer_due_at && Date.parse(saved.answer_due_at) > Date.now();
      const otherLive = order.refunds.filter(isLive);
      const reopens =
        target === failed &&
        ['succeeded', 'captured'].includes(payment.state) &&
        !['cancelled', 'refunded'].includes(locked.state) &&
        !otherLive.some((r) => r.payment_id === paymentId) &&
        toCents(target.amount) === settledCents(payment) &&
        otherLive.reduce((sum, r) => sum + toCents(r.amount), toCents(target.amount)) <=
          receivedCents(order.payments);
      // The request that asked for it is still running: it closes the refund itself,
      // and if it cannot, it finds this record and tells the store.
      const holdsBalance = !!open || reopens;
      const alreadyTold =
        !!saved.void_noticed_at ||
        // Told before that refund existed: whoever paid it out confirmed knowing it.
        (!holdsBalance && readVoidNoticedAt(payment.gateway_response) !== null);
      const { count } = await tx.refunds.updateMany({
        where: { id: target.id, order_id: orderId, state: target.state },
        data: {
          ...(reopens ? { state: refunds_state_enum.processing } : {}),
          gateway_response: {
            // A plain-text answer (`{"error":…}` as string) has no fields to keep.
            ...(typeof target.gateway_response === 'string'
              ? { message: target.gateway_response }
              : saved),
            awaiting_gateway: false,
            gateway_reversed: true,
            ...(reopens && target.refund_items.length > 0 ? { stock_pending: true } : {}),
            ...(answering || alreadyTold ? {} : { void_noticed_at: new Date().toISOString() }),
          } as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
      if (count === 0) {
        // The refund changed after it was read: decide again with what it is now. If it
        // never settles, the record stays in the payment and the store is told.
        this.logger.warn(
          `Refund #${target.id} (order #${orderId}) changed while its void notice was being saved; ${retries} retries left`,
        );
        return retries > 0 ? save(tx, retries - 1) : this.noteVoidWithoutRefund(tx, order, payment);
      }
      // Nothing reserves what is left of this payment: the next refund must ask first.
      if (!holdsBalance && payment.state !== 'refunded') await this.noteVoidOnPayment(tx, paymentId);
      const outcome: GatewayVoidNoticedEvent['outcome'] =
        holdsBalance ? 'to_close' : elsewhere ? 'paid_twice' : 'failed';
      return { order, payment, refundId: target.id, reopens, outcome, tell: !answering && !alreadyTold };
    };
    const noticed = await this.prisma.$transaction((tx) => save(tx, 2));
    if (!noticed) return;
    if (noticed.reopens && noticed.refundId) await this.refreshLineCacheBestEffort(orderId, noticed.refundId);
    if (noticed.tell) {
      this.announceGatewayVoid(noticed.order, noticed.payment, noticed.refundId, noticed.outcome);
      // QUI-1360 — with a refund to close, its closing takes the surplus out instead.
      if (noticed.outcome !== 'to_close') {
        this.emitSurplusReturned(noticed.order, noticed.payment, 'original_payment', null);
      }
    }
  }

  /**
   * The voided payment has no refund of its own (it was voided from the gateway's panel,
   * or the refund is linked to another payment). Told once: the record in the payment
   * silences repeated notices and changes nothing else of it.
   */
  private async noteVoidWithoutRefund<
    O extends {
      payments: Array<{ state: string; amount: unknown; withheld_amount?: unknown }>;
      refunds: Array<{ state: string; amount: unknown }>;
    },
    P extends { id: number; amount: unknown; withheld_amount?: unknown },
  >(tx: Prisma.TransactionClient, order: O, payment: P) {
    if (!(await this.noteVoidOnPayment(tx, payment.id))) return null;
    // Another payment's refund already returned part of this one.
    const returned = order.refunds
      .filter((r) => r.state === 'completed')
      .reduce((sum, r) => sum + toCents(r.amount), 0);
    const outcome: GatewayVoidNoticedEvent['outcome'] =
      returned + settledCents(payment) > receivedCents(order.payments) ? 'paid_twice' : 'no_refund';
    return { order, payment, refundId: null, reopens: false, outcome, tell: true };
  }

  /** Keeps the notice in the payment. `false`: it was already there. */
  private async noteVoidOnPayment(tx: Prisma.TransactionClient, paymentId: number): Promise<boolean> {
    // Its `gateway_response` also keeps the recognized sale: read it under the row lock.
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`;
    const row = await tx.payments.findUnique({
      where: { id: paymentId },
      select: { gateway_response: true },
    });
    const saved = row?.gateway_response;
    const fields =
      saved && typeof saved === 'object' && !Array.isArray(saved)
        ? saved
        : saved == null ? {} : { message: saved };
    if ('void_noticed_at' in fields) return false;
    await tx.payments.update({
      where: { id: paymentId },
      data: {
        gateway_response: {
          ...fields, void_noticed_at: new Date().toISOString(),
        } as Prisma.InputJsonObject,
      },
    });
    return true;
  }

  private announceGatewayVoid(
    order: { id: number; store_id: number; order_number?: string | null },
    payment: { id: number; amount?: unknown },
    refundId: number | null,
    outcome: GatewayVoidNoticedEvent['outcome'],
  ): void {
    this.logger.warn(
      `Refund ${refundId ? `#${refundId}` : '(none)'} (order #${order.id}): the gateway already returned payment ${payment.id} (${outcome})`,
    );
    const event: GatewayVoidNoticedEvent = {
      store_id: order.store_id,
      order_id: order.id,
      order_number: order.order_number ?? null,
      payment_id: payment.id,
      refund_id: refundId,
      amount: Number(payment.amount ?? 0),
      outcome,
    };
    this.eventEmitter.emit(GATEWAY_VOID_NOTICED_EVENT, event);
  }

  /**
   * QUI-1359 — the gateway returned the money but the close rolled back. The
   * refund stays `processing` (nobody can ask for the money twice) and says so,
   * so a person can close it. If somebody marked it `failed` meanwhile it is
   * reopened: the money did leave, and its ceiling must not be free. If somebody
   * completed it meanwhile, it is treated as a notice: through another channel the
   * customer may have the money twice, and the store is told.
   */
  private async failGatewayRefundClose(
    order: { id: number; store_id: number },
    refundId: number,
    paymentId: number,
    reversal: GatewayReversalOutcome,
    cause: unknown,
  ): Promise<never> {
    const orderId = order.id;
    this.logger.error(
      `Refund #${refundId} (order #${orderId}): gateway answered '${reversal.status}' but the refund could not be closed: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause instanceof Error ? cause.stack : undefined,
    );
    const save = (db: Prisma.TransactionClient) =>
      db.refunds.updateMany({
        where: { id: refundId, state: { in: ['processing', 'failed'] } },
        data: {
          state: 'processing',
          gateway_response: {
            gateway_reversed: true,
            stock_pending: true,
            message: reversal.message ?? null,
            gateway_refund_id: reversal.refundId ?? null,
            gateway: reversal.gatewayResponse ?? null,
          } as Prisma.InputJsonValue,
          updated_at: new Date(),
        },
      });
    try {
      const { count } = await this.prisma
        .$transaction(async (tx) => {
          await lockOrderLifecycle(tx, orderId, order.store_id);
          return save(tx);
        })
        // A busy order may be why the close failed: the record matters more than the lock.
        .catch(() => save(this.prisma as unknown as Prisma.TransactionClient));
      if (count > 0) await this.refreshLineCacheBestEffort(orderId, refundId);
      else await this.recordGatewayVoid({ paymentId, orderId, storeId: order.store_id });
    } catch (error) {
      this.logger.error(
        `Refund #${refundId}: gateway answer could not be saved: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw new VendixHttpException(
      ErrorCodes.REFUND_GATEWAY_NOT_CLOSED_001,
      undefined,
      { refund_id: refundId },
    );
  }

  /**
   * CP-REFUND-FLOW-REDESIGN paso 6 — dish branch of `createRefund`, in-tx.
   *
   * Disposition for one `prepared` line (stock-mode `skip_kds` lines never
   * reach here — the retail path owns them). Owner rule (2026-09-28): a
   * dish admits ANY of the three inventory actions whether or not it was
   * already fired to the kitchen (`inventory_consumed_at_fire`) — e.g. two
   * identical orders entered by mistake, one refunded, its ingredients go
   * back to stock:
   *   - `restock` ⇒ reverses EXACTLY the recorded consumption transactions
   *     for this line (sign +, historical unit cost, cost layer recreated,
   *     COGS reclass reuse DR 1435 / CR 6135). For a fired dish those
   *     transactions are the fire's BOM leaves; for a non-fired one, the
   *     payment/delivery consumption. The recorded transaction is the
   *     source of truth (same canon as
   *     `OrderFlowService.disposeConsumedPreparedLeaves`: never restock the
   *     sold dish). Re-exploding the CURRENT recipe here would restock
   *     QUI-655 exclusions and post-fire recipe edits as phantom stock, and
   *     would fabricate leaves for recipe-less fires, so the reversal is
   *     sourcing-ledger, not re-derivation.
   *   - `write_off` (motivo required) ⇒ no stock movement at all (a leaf
   *     `damage` move would subtract twice — the consumption already
   *     happened); the booked COGS is reclassed to loss post-commit
   *     (DR 5295 / CR 6135) with full traceability in `audit_logs`.
   *   - `no_return` ⇒ skipped by the caller, never reaches here.
   *   `fired` is kept in the audit metadata for traceability only.
   *   - partial quantities converge exactly across cumulative partials: this
   *     refund reverses `round(consumed × cumAfter/sold) − round(consumed ×
   *     cumBefore/sold)` per leaf, where the cumulative counts come from the
   *     `refund_items` ledger (which already includes this refund's rows).
   *   - KDS: this line's ticket items cancel in-tx (item-level — sibling
   *     lines on the same ticket keep cooking); SSE (`ticket.cancelled` /
   *     `ticket.updated`) and the COGS reclass (`onPreparedDishDisposition`,
   *     existing lane, no new mapping keys) run post-commit via `postCommit`.
   *     QUI-1419 — each refund posts the cost of what IT moved, keyed by its
   *     own `refund_items.id`; the parts add up exactly to the line's cost.
   *     Parts refunded before that rule have no entry: they are posted, each
   *     with its own destination, when the line closes.
   *
   * Never touches the anti-double-discount invariant: no flag is flipped
   * here, so a later payment still skips fired lines (`flag=true`) and
   * committed lines exactly as before.
   */
  private async processDishRefundLine(
    tx: Prisma.TransactionClient,
    input: {
      orderId: number;
      storeId: number;
      organizationId: number | null | undefined;
      refundId: number;
      orderReason: string;
      item: RefundStockItem;
      line: RefundStockOrderItem;
      soldQuantity: number;
      fired: boolean;
      userId: number | null | undefined;
      postCommit: DishRefundPostCommit;
    },
  ): Promise<void> {
    const {
      orderId, storeId, organizationId, refundId, item, line, soldQuantity, fired,
      userId, postCommit,
    } = input;
    const orderItemId = item.order_item_id;
    const refundQty = Number(item.quantity ?? 0);
    const disposition: 'reuse' | 'waste' =
      item.inventory_action === 'restock' ? 'reuse' : 'waste';

    // 1. Validation. Fired dishes admit restock too (owner rule 2026-09-28):
    // the reuse branch reverses the fire's recorded BOM leaves. Plain
    // BadRequest messages — no new error codes.
    const motivo = (item.reason?.trim() || input.orderReason?.trim() || '');
    if (disposition === 'waste' && !motivo) {
      throw new BadRequestException(
        `Order item #${orderItemId} is a dish write-off: a reason (motivo) is required.`,
      );
    }
    if (organizationId == null) {
      throw new InternalServerErrorException(
        `Refund #${refundId}: organization unknown, dish disposition for ` +
          `item #${orderItemId} cannot be audited`,
      );
    }
    const kds = this.kitchenFireService;
    if (!kds) {
      throw new InternalServerErrorException(
        'KitchenFireService no disponible en RefundFlowService (revisar imports de OrderFlowModule)',
      );
    }

    // 2. Recorded consumption for this line (fire leaves, or the own-stock
    // sale for non-restaurant/legacy paths). Empty for recipe-less fires
    // and never-consumed lines: both correctly reverse to nothing.
    const consumed = await this.dishConsumption(tx, orderId, orderItemId);
    const fullConsumedCost = consumed.reduce(
      (sum, ct) => sum + Math.abs(Number(ct.total_cost ?? 0)),
      0,
    );

    // 3. Cumulative line coverage from the ledger (this refund's rows were
    // inserted in step 2 of this same tx, so they are already included).
    // Release-853 (paso 7): filtrado por `REFUND_LEDGER_STATES` — sin el
    // filtro, un refund `failed` previo inflaba `cumAfter` y el prorrateo
    // reponía insumos de más (o encolaba un reclass indebido).
    const { ledger, cumAfter } =
      soldQuantity > 0 && refundQty > 0
        ? await this.dishCoverage(tx, orderItemId, soldQuantity, refundId)
        : { ledger: [] as DishLedgerRow[], cumAfter: refundQty };
    const cumBefore = Math.max(0, cumAfter - refundQty);
    const fullCovered = soldQuantity > 0 && cumAfter >= soldQuantity;

    // 4. Reuse: reverse the recorded consumption at historical cost,
    // pro-rated to this refund's incremental share. No order_item_id on the
    // reversal (same Restrict reason as cancelOrderItem); cumulative
    // partials converge through the ledger math above, not through tags.
    const reversedLeaves: Array<{
      product_id: number;
      quantity: number;
      unit_cost: number;
    }> = [];
    // QUI-1419 — los insumos de una unidad repuesta vuelven al costo de su reposición.
    const replacedExits: CostExit[] = [];
    let replacedSaleCost = 0;
    if (disposition === 'reuse' && soldQuantity > 0 && refundQty > 0 && consumed.length > 0) {
      const parts = await returnedParts(tx, line, refundQty, refundId);
      const replacedShare =
        parts.reduce((sum, part) => sum + (part.is_sale ? 0 : part.units), 0) / refundQty;
      for (const ct of consumed) {
        const consumedQty = Math.abs(ct.quantity_change);
        const reverseQty = leafUnits(consumedQty, cumBefore, cumAfter, soldQuantity);
        if (reverseQty <= 0) continue;
        const historicalTotal = Math.abs(Number(ct.total_cost ?? 0));
        const saleUnitCost = Number(
          ct.unit_cost ?? (consumedQty > 0 ? historicalTotal / consumedQty : 0),
        );
        const { unit_cost: unitCost, by_part } = await returnedLeafCost(tx, parts, ct, saleUnitCost);
        parts.forEach((part, index) => {
          if (!part.is_sale) addReturnedCost(replacedExits, part.exit, by_part[index] * reverseQty);
        });
        replacedSaleCost += saleUnitCost * reverseQty * replacedShare;
        const locationId =
          await this.stockLevelManager.getDefaultLocationForProduct(
            ct.product_id,
            ct.product_variant_id ?? undefined,
            tx,
          );
        await restockLeafAtCost(tx, this.stockLevelManager, organizationId, unitCost, {
          product_id: ct.product_id,
          variant_id: ct.product_variant_id ?? undefined,
          location_id: locationId,
          quantity_change: reverseQty,
          reason:
            `Refund #${refundId} restock plato (orden #${orderId} ítem #${orderItemId})` +
            (motivo ? `: ${motivo}` : ''),
          source_module: 'dish_refund',
          create_movement: true,
          validate_availability: false,
        });
        reversedLeaves.push({
          product_id: ct.product_id,
          quantity: reverseQty,
          unit_cost: unitCost,
        });
      }
    }

    // 5. KDS cancel in-tx (item-level; SSE post-commit via `postCommit`).
    const { cancelledTicketIds, updatedTicketIds } =
      await kds.cancelTicketItemsForRefund(tx, orderId, [orderItemId]);
    for (const id of cancelledTicketIds) {
      if (!postCommit.cancelledTicketIds.includes(id)) {
        postCommit.cancelledTicketIds.push(id);
      }
    }
    for (const id of updatedTicketIds) {
      if (!postCommit.updatedTicketIds.includes(id)) {
        postCommit.updatedTicketIds.push(id);
      }
    }

    // QUI-1419 — the cost of what this refund moved, after what the earlier ones did.
    const refundItemId = ledger.find((row) => row.refund_id === refundId)?.id;
    const earlier =
      consumed.length > 0 && refundItemId != null
        ? await this.earlierDishParts(tx, line, ledger, refundId)
        : [];
    const costs =
      refundItemId != null
        ? dishPartCosts(consumed, soldQuantity, [
            ...earlier,
            {
              refund_item_id: refundItemId,
              destination: disposition,
              refunded_qty: refundQty,
              cumulative_refunded_qty: cumAfter,
              replaced_exits: replacedExits,
              replaced_sale_cost: replacedSaleCost,
            },
          ])
        : [];
    const bookedCost = costs.at(-1) ?? 0;

    // 6. Audit (same family as cancelOrderItem's prepared_disposition).
    const requestId = RequestContextService.getRequestId();
    await tx.audit_logs.create({
      data: {
        user_id: userId ?? null,
        organization_id: organizationId,
        store_id: storeId,
        action: 'order_item.refund_dish_disposition',
        resource: AuditResource.ORDERS,
        resource_id: orderId,
        request_id: requestId && requestId.length <= 100 ? requestId : null,
        metadata: {
          order_id: orderId,
          order_item_id: orderItemId,
          refund_id: refundId,
          reason: motivo || null,
          destination: disposition,
          fired,
          refunded_qty: refundQty,
          cumulative_refunded_qty: cumAfter,
          consumed_cost: fullConsumedCost,
          reversed_leaves: reversedLeaves,
          booked_cost: bookedCost,
          ...(replacedExits.length > 0
            ? { replaced_exits: replacedExits, replaced_sale_cost: replacedSaleCost }
            : {}),
        } as unknown as Prisma.InputJsonValue,
      },
    });

    // 7. COGS reclass of this part (reuse: DR 1435 / CR 6135 symmetric
    // reversal; waste: DR 5295 / CR 6135, COGS a pérdida) and, when the line
    // closes, of the earlier parts that never had one.
    if (refundItemId == null) {
      this.logger.error(
        `Refund #${refundId}: no refund line for item #${orderItemId}, its dish cost was not booked`,
      );
      return;
    }
    const parts = fullCovered ? unbookedParts(earlier, costs) : [];
    if (bookedCost > 0) {
      parts.push({
        refund_item_id: refundItemId, destination: disposition,
        cost: bookedCost, replaced_exits: replacedExits,
      });
    }
    await this.queueDishParts(tx, { line, organizationId, parts, postCommit });
  }

  /** What the line consumed, without what partial cancellations already settled. */
  private async dishConsumption(
    tx: Prisma.TransactionClient,
    orderId: number,
    orderItemId: number,
  ) {
    const consumedRows = await tx.inventory_transactions.findMany({
      where: { order_item_id: orderItemId, quantity_change: { lt: 0 } },
      select: {
        product_id: true,
        product_variant_id: true,
        quantity_change: true,
        unit_cost: true,
        total_cost: true,
      },
    });
    // QUI-1333 — unidades canceladas antes (cancelación parcial) ya
    // reutilizaron o mermaron su parte: lo consumido que corresponde a las
    // unidades que quedan en la línea es el neto.
    const partialAudits = consumedRows.length > 0 && tx.audit_logs?.findMany
      ? await tx.audit_logs.findMany({
          where: {
            // r3 MAJOR-2 — `resource` primero: el índice es
            // `[resource, resource_id, created_at]`.
            resource: AuditResource.ORDERS,
            resource_id: orderId,
            action: PARTIAL_DISPOSITION_ACTION,
            metadata: { path: ['order_item_id'], equals: orderItemId },
          },
          select: { metadata: true },
        })
      : [];
    return netConsumedOfPartialDispositions(
      consumedRows,
      disposedLeavesFromAudits(partialAudits ?? []),
    );
  }

  /**
   * Units of the line already returned, this refund included. A refund registered later
   * (it may still wait for its gateway) takes its place after this one, so two refunds
   * never count the same units.
   */
  private async dishCoverage(
    tx: Prisma.TransactionClient,
    orderItemId: number,
    soldQuantity: number,
    refundId: number,
  ): Promise<{ ledger: DishLedgerRow[]; cumAfter: number }> {
    const ledger = await tx.refund_items.findMany({
      where: {
        order_item_id: orderItemId,
        refunds: { state: { in: [...REFUND_LEDGER_STATES] } },
      },
      select: { id: true, refund_id: true, quantity: true, inventory_action: true },
    });
    const upToThis = ledger.filter((row) => row.refund_id <= refundId);
    const refunded = upToThis.reduce((sum, row) => sum + Number(row.quantity ?? 0), 0);
    // QUI-1402 — los insumos de estas unidades ya volvieron por una decisión, a su costo.
    const decidedUnits = Math.min(
      Math.max(0, soldQuantity - refunded),
      decidedNotRefunded(
        await restockedDecisionUnits(tx, orderItemId, REFUND_LEDGER_STATES), upToThis,
      ),
    );
    return { ledger, cumAfter: refunded + decidedUnits };
  }

  /** QUI-1419 — what the other valid refunds of the line moved, in the order they did. */
  private async earlierDishParts(
    tx: Prisma.TransactionClient,
    line: Pick<RefundStockOrderItem, 'id' | 'order_id'>,
    ledger: readonly DishLedgerRow[],
    refundId: number,
  ): Promise<DishRefundPart[]> {
    const audits =
      (await tx.audit_logs.findMany?.({
        where: {
          resource: AuditResource.ORDERS,
          resource_id: line.order_id,
          action: 'order_item.refund_dish_disposition',
          metadata: { path: ['order_item_id'], equals: line.id },
        },
        select: { metadata: true },
        orderBy: { id: 'asc' },
      })) ?? [];
    return audits.flatMap(({ metadata }) => {
      const part = metadata as unknown as
        | (Omit<DishRefundPart, 'refund_item_id'> & { refund_id: number })
        | null;
      const row = ledger.find(({ refund_id }) => refund_id === part?.refund_id);
      return part && row && row.refund_id !== refundId ? [{ ...part, refund_item_id: row.id }] : [];
    });
  }

  /**
   * QUI-1419 — a refund whose goods do not come back moves no cost, but it may close the
   * line: the earlier parts without an entry are posted then.
   */
  private async queueEarlierDishParts(
    tx: Prisma.TransactionClient,
    input: {
      line: RefundStockOrderItem;
      refundId: number;
      organizationId: number | null | undefined;
      postCommit: DishRefundPostCommit;
    },
  ): Promise<void> {
    const { line, refundId, organizationId, postCommit } = input;
    const sold = Number(line.quantity ?? 0);
    if (organizationId == null || !(sold > 0) || !tx.audit_logs?.findMany) return;
    const { ledger, cumAfter } = await this.dishCoverage(tx, line.id, sold, refundId);
    if (cumAfter < sold) return;
    const earlier = await this.earlierDishParts(tx, line, ledger, refundId);
    if (earlier.every((part) => part.booked_cost != null)) return;
    const consumed = await this.dishConsumption(tx, line.order_id, line.id);
    const parts = unbookedParts(earlier, dishPartCosts(consumed, sold, earlier));
    await this.queueDishParts(tx, { line, organizationId, parts, postCommit });
  }

  private async queueDishParts(
    tx: Prisma.TransactionClient,
    input: {
      line: RefundStockOrderItem;
      organizationId: number;
      parts: readonly DishPartToBook[];
      postCommit: DishRefundPostCommit;
    },
  ): Promise<void> {
    const { line, organizationId, parts, postCommit } = input;
    // Lo que vuelve regresa el costo de la salida que lo sacó; lo repuesto, el de su reposición.
    const sale = parts.some((part) => part.destination === 'reuse') ? await saleExit(tx, line) : null;
    for (const { refund_item_id, destination, cost, replaced_exits } of parts) {
      postCommit.reclassJobs.push({
        refund_item_id,
        order_item_id: line.id,
        organization_id: organizationId,
        disposition: destination,
        total_cost: cost,
        ...(destination === 'reuse'
          ? { cost_exits: dishPartExits(cost, sale?.exit ?? null, replaced_exits) }
          : {}),
      });
    }
  }

  /**
   * QUI-431 — Return the serials of a refunded line of a serialized product,
   * inside the refund transaction (`tx`).
   *
   * No-op for non-serialized products (the enforcement service short-circuits).
   *
   * Steps:
   *  1. Find the serials that were `sold` on the ORIGINAL order_item via the
   *     polymorphic junction (`sales_document_serials`, type='order_item'),
   *     limited to `qty` (the refunded quantity for partial returns).
   *  2. For each: `returnSerial(reenterStock)` — `sold → returned` and, when
   *     `reenterStock` is true, `returned → in_stock` so it rejoins the
   *     sellable pool (it retains its location_id from the sale).
   *  3. Persist the CSV snapshot on the refund_item and link each serial to the
   *     refund_item document via the junction (type='refund_item').
   */
  private async returnSerialsForRefund(
    tx: any,
    product_id: number,
    order_item_id: number,
    refund_item_id: number | undefined,
    qty: number,
    reenterStock: boolean,
    /** Some serials of the line are back already: take only those still sold. */
    onlySold = false,
  ): Promise<void> {
    if (!(await this.serialEnforcement.isSerialized(product_id, tx))) {
      return;
    }

    // Serials sold on the original order_item (FIFO so partial returns are
    // deterministic). The junction is the strong link captured at sale time.
    const links = await tx.sales_document_serials.findMany({
      where: {
        document_item_type: 'order_item',
        document_item_id: order_item_id,
        ...(onlySold ? { serial: { status: 'sold' } } : {}),
      },
      orderBy: { id: 'asc' },
      take: qty,
    });
    if (links.length === 0) return;

    const returnedSerialNumbers: string[] = [];
    for (const link of links) {
      const serial = await this.serialNumbers.returnSerial(
        link.serial_number_id,
        reenterStock,
        tx,
      );
      if (serial?.serial_number) {
        returnedSerialNumbers.push(serial.serial_number);
      }

      // Strong link to the refund document line. The unique constraint on
      // (serial_number_id, document_item_type, document_item_id) throws
      // P2002 if the serial was already linked to THIS refund_item (e.g., a
      // previous attempt that rolled back the transaction but left the link
      // behind, or a re-submit of the same wizard). Swallow P2002 to keep
      // the refund idempotent — the serial is still correctly accounted for
      // because `returnSerial` already mutated its state to `returned`/`in_stock`.
      // Re-throw any other Prisma error.
      if (refund_item_id != null) {
        try {
          await this.serialNumbers.linkToDocument(
            link.serial_number_id,
            'refund_item',
            refund_item_id,
            tx,
          );
        } catch (err: any) {
          if (err?.code === 'P2002') {
            this.logger.warn(
              `Serial #${link.serial_number_id} already linked to refund_item #${refund_item_id} — skipping duplicate link (idempotent retry).`,
            );
          } else {
            throw err;
          }
        }
      }
    }

    // Immutable snapshot on the refund line (CSV of serial_number strings).
    if (refund_item_id != null && returnedSerialNumbers.length > 0) {
      await tx.refund_items.updateMany({
        where: { id: refund_item_id },
        data: { serial_numbers_snapshot: returnedSerialNumbers.join(', ') },
      });
    }
  }

  /**
   * Dispatch the `original_payment` reversal to the corresponding payment
   * processor SYNCHRONOUSLY and persist the outcome on the refund row.
   *
   * Historia:
   *   - Pre-PR-576: esta función no existía. Los refunds `original_payment`
   *     sobre pago por gateway se marcaban `completed` en la tx sin reversar
   *     nada en Wompi/cash_on_delivery/etc. (bug crítico).
   *   - PR-576: introdujo esta función con el patrón "emit +
   *     listener round-trip". El listener del processor promovía a
   *     `completed` o rechazaba con `failed`. Sin listener, el refund
   *     quedaba `pending_approval` para intervención manual — muchos
   *     refunds se atascaron ahí indefinidamente.
   *   - W2-A (refund-gateway-fix): la rama emite-en-proceso. Llamamos
   *     `PaymentGatewayService.reversePaymentWithProcessor` directamente,
   *     mapeamos `RefundResult.status` → `refunds_state_enum`, y
   *     actualizamos el refund row con el estado terminal (o
   *     `processing` cuando la pasarela sigue trabajando). Esto le
   *     devuelve control al usuario sincrónicamente y elimina el limbo.
   *
   * Devuelve `{ status: 'completed' | 'failed' | 'processing', message? }`.
   *
   *   - `completed` → el caller emite `refund.completed` para que la
   *     contabilidad registre la reversión exitosa.
   *   - `failed` → el intento terminó sin éxito; el caller NO emite
   *     `refund.completed`, igual que en la resolución manual fallida.
   *   - `processing` → el processor reportó `pending` o no había
   *     processor reversible que llamar; el caller NO emite y el
   *     refund queda en `processing`/`pending_approval` para
   *     reconciliación posterior (webhook del gateway, intervención
   *     manual del operador, o el próximo reintento).
   */
  private async dispatchRefundProcessor(
    order: any,
    completedRefund: any,
    amount: number,
    /** QUI-1359 — only a rejection is saved here; the caller closes the rest. */
    options: { deferClose?: boolean } = {},
  ): Promise<GatewayReversalOutcome> {
    // Step 2 follow-up: `partially_refunded` stays in play so a second
    // `original_payment` gateway refund still auto-dispatches instead of
    // parking as manual `processing`.
    const activePayment = order.payments?.find(
      (p: any) =>
        p.state === 'succeeded' ||
        p.state === 'pending' ||
        p.state === 'partially_refunded',
    );

    if (!activePayment) {
      this.logger.warn(
        `Refund #${completedRefund.id}: no active payment found, leaving pending for manual operator intervention.`,
      );
      return { status: 'processing', message: 'No active payment on the order' };
    }

    const systemMethodType = isDepositAdvancePayment(activePayment.transaction_id)
      ? undefined
      : activePayment.store_payment_method?.system_payment_method?.type;
    const transactionId = activePayment.transaction_id;

    if (!transactionId) {
      this.logger.warn(
        `Refund #${completedRefund.id}: payment has no transaction_id (method=${systemMethodType ?? 'unknown'}), leaving pending.`,
      );
      return { status: 'processing', message: 'Payment has no gateway transaction_id' };
    }

    // Sólo llamamos al processor real para gateways reversibles por API.
    // Para cualquier otro canal (cash, bank_transfer, store_credit, voucher,
    // wallet, etc.) la promesa se cumplió en la tx y no corresponde tocar
    // aquí. Devolverse con `processing` y dejar el refund row intacto
    // (seguirá en `pending_approval` para intervención manual si el
    // operador eligió un canal no-gateway, o en `completed` si la tx ya
    // lo cerró).
    const reversible = (API_REVERSIBLE_REFUND_PROCESSORS as readonly string[]).includes(
      systemMethodType,
    );
    if (!reversible) {
      return {
        status: 'processing',
        message: `${systemMethodType ?? 'unknown'} requires manual operator intervention`,
      };
    }

    // Llamada síncrona al processor. Wompi / PayPal / Stripe reversan la
    // transacción en la pasarela y devuelven `RefundResult` con
    // `status ∈ {'succeeded', 'failed', 'pending'}`. Si la pasarela
    // lanzó una excepción (red caída, credenciales inválidas, etc.), la
    // capturamos y marcamos el refund como `failed` — preferimos
    // honrar la verdad ("no pudimos reversar") antes que fingir éxito.
    // Same locks as `recordGatewayVoid` (the order, then the refund, read again once
    // locked): a rejection never overwrites the gateway's own notice that it did return
    // it, nor a refund that somebody already closed. `false`: nothing was saved.
    const saveAnswer = async (data: Prisma.refundsUncheckedUpdateManyInput): Promise<boolean> => {
      if (data.state === refunds_state_enum.completed) {
        // The money left: nothing outranks this answer, nor should it wait for a lock.
        await this.prisma.refunds.update({ where: { id: completedRefund.id }, data });
        return true;
      }
      return this.prisma.$transaction(async (tx) => {
        await lockOrderLifecycle(tx, order.id, order.store_id);
        if (await lockRefundAndReadVoidNotice(tx, completedRefund.id)) return false;
        const { count } = await tx.refunds.updateMany({
          where: { id: completedRefund.id, state: { in: OPEN_GATEWAY_REFUND_STATES } },
          data,
        });
        if (count === 0) {
          this.logger.warn(
            `Refund #${completedRefund.id} (order #${order.id}) was no longer open: the gateway answer '${String(data.state)}' was not saved`,
          );
        }
        return count > 0;
      });
    };
    let result;
    try {
      result = await this.paymentGatewayService.reversePaymentWithProcessor(
        transactionId,
        amount,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Refund #${completedRefund.id}: reversePaymentWithProcessor threw — ${message}`,
        err instanceof Error ? err.stack : undefined,
      );
      const saved = await saveAnswer({
        state: refunds_state_enum.failed,
        gateway_response: JSON.stringify({ error: message }),
        processed_at: null,
        updated_at: new Date(),
      });
      if (!saved) return { status: 'processing', message };
      // Release-853 (paso 7): al caer a `failed` el refund sale del ledger
      // — el caché por línea se re-agrega sin él (best-effort post-commit:
      // el dinero ya se movió y el caché nunca revienta la respuesta).
      await this.refreshLineCacheBestEffort(order.id, completedRefund.id);
      this.emitRefundFailed(order, completedRefund.id);
      return { status: 'failed', message };
    }

    // REFUND_STATE: RefundResult.status (proveniente del processor) →
    // refunds_state_enum (columna Prisma). Mismo mapa que el
    // `closeRefundClaim` del gateway usa (convención de
    // dominio: succeeded→completed, failed→failed, pending→processing).
    const REFUND_STATE: Record<typeof result.status, refunds_state_enum> = {
      succeeded: refunds_state_enum.completed,
      failed: refunds_state_enum.failed,
      pending: refunds_state_enum.processing,
    };
    const newState = REFUND_STATE[result.status] ?? refunds_state_enum.processing;
    if (options.deferClose && newState !== refunds_state_enum.failed) {
      return {
        status: newState === refunds_state_enum.completed ? 'completed' : 'processing',
        message: result.message,
        refundId: result.refundId,
        gatewayResponse: result.gatewayResponse,
      };
    }

    // Persistimos el resultado en el refund row ya committed.
    // `refund_transaction_id` lleva el id que la pasarela devolvió
    // (ej. `wo-refund-abc-123`) para reconciliación con el webhook.
    // `gateway_response` lleva la respuesta cruda para auditorías
    // (Prisma.JsonNull si el processor no devolvió nada — sin esto,
    // escribir `undefined` fallaría la validación de tipo).
    const saved = await saveAnswer({
      state: newState,
      refund_transaction_id: result.refundId ?? null,
      gateway_response:
        result.gatewayResponse !== undefined
          ? (result.gatewayResponse as any)
          : Prisma.JsonNull,
      processed_at: result.status === 'succeeded' ? new Date() : null,
      updated_at: new Date(),
    });
    if (!saved) {
      return { status: 'processing', message: result.message, gatewayResponse: result.gatewayResponse };
    }
    if (newState === refunds_state_enum.failed) {
      await this.refreshLineCacheBestEffort(order.id, completedRefund.id);
      this.emitRefundFailed(order, completedRefund.id);
    }

    this.logger.log(
      `Refund #${completedRefund.id}: processor returned status=${result.status}, persisted state=${newState}`,
    );

    // Traducimos al vocabulario del refund-flow (completed / failed /
    // processing) para que el caller decida si emite `refund.completed`.
    const terminal: Record<typeof result.status, 'completed' | 'failed' | 'processing'> = {
      succeeded: 'completed',
      failed: 'failed',
      pending: 'processing',
    };
    return {
      status: terminal[result.status],
      message: result.message,
    };
  }

  /** QUI-1383 — libera lo que esperaba a este reembolso (la nota de una entrega parcial). */
  private emitRefundFailed(order: { id: number; store_id: number }, refundId: number): void {
    this.eventEmitter.emit('refund.failed', {
      refund_id: refundId,
      order_id: order.id,
      store_id: order.store_id,
    });
  }

  /**
   * Release-853 (paso 7) — re-agregación best-effort del caché de cobertura
   * tras una caída a `failed` fuera de tx (dispatch de pasarela). El refund
   * ya cambió de estado y el dinero ya se movió: si el re-agregado falla
   * se loguea para reconciliación del operador y la próxima creación o
   * resolve lo repara (el helper es idempotente). Nunca lanza.
   */
  private async refreshLineCacheBestEffort(
    orderId: number,
    refundId: number,
  ): Promise<void> {
    try {
      await this.coverageService?.recomputeLineCache(this.prisma, orderId);
    } catch (error) {
      this.logger.error(
        `Refund #${refundId} (order #${orderId}): line-cache recompute after failed transition failed, reconcile from refund_items ledger: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * B18 — actor al que se atribuye el movimiento de caja de un refund sin
   * usuario (ver `MovementsService.resolveSaleActor`: sin scope, filtrado por
   * tienda). Un fallo de lectura no tumba el refund ya committed: `null` y el
   * movimiento se encola para revisión.
   */
  private async resolveSaleActor(
    storeId: number,
    orderId: number,
    paymentIds: (number | null)[],
  ): Promise<SaleActor | null> {
    try {
      return await this.movementsService.resolveSaleActor({
        store_id: storeId,
        order_id: orderId,
        payment_ids: paymentIds,
      });
    } catch (error) {
      this.logger.error(
        `Order #${orderId}: sale actor lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * Tramos (pago + método real + monto) en los que se asienta un refund
   * completado. Un solo pago (o un método explícito distinto de
   * `original_payment`): un tramo con el monto íntegro. Varios pagos con
   * `original_payment`: reparto con `allocateRefundAcrossPayments`, cuya
   * capacidad por pago descuenta lo ya devuelto según el libro de caja.
   */
  /**
   * QUI-893 — capacidad restante por pago (monto − movimientos `refund` ya
   * asentados), la misma lectura de `buildRefundMovementTramos`, solo cuando el
   * reparto aplica (`original_payment` con varios pagos). Si la lectura falla
   * se devuelve `undefined`: el gate asume capacidad (conservador).
   */
  private async remainingRefundCapacity(
    refundMethod: string,
    payments: ReadonlyArray<{ id: number; amount?: unknown }>,
  ): Promise<number[] | undefined> {
    if (refundMethod !== 'original_payment' || payments.length <= 1) {
      return undefined;
    }
    try {
      const rows = await this.prisma.cash_register_movements.groupBy({
        by: ['payment_id'],
        where: { type: 'refund', payment_id: { in: payments.map((p) => p.id) } },
        _sum: { amount: true },
      });
      const refunded = new Map<number, number>(
        rows
          .filter((r) => r.payment_id != null)
          .map(
            (r) =>
              [r.payment_id as number, Number(r._sum.amount ?? 0)] as [
                number,
                number,
              ],
          ),
      );
      return payments.map(
        (p) => Number(p.amount ?? 0) - (refunded.get(p.id) ?? 0),
      );
    } catch {
      return undefined;
    }
  }

  /**
   * QUI-1397 — una tienda sin caja abierta, o que no registra los pagos que no son
   * efectivo, no deja movimientos. Lo que ya se devolvió se lee entonces de los
   * abonos a la billetera y de los reembolsos anteriores: nunca vuelve a la billetera
   * más de lo que se pagó con ella, ni sale otra vez el efectivo ya devuelto.
   */
  private async countEarlierRefunds(
    db: Prisma.TransactionClient | StorePrismaService,
    input: { orderId: number; refundId: number; total: number },
    payments: { id: number; type: string | null; amount: number }[],
    alreadyRefunded: Map<number, number>,
  ): Promise<void> {
    const wallet = payments.filter((p) => p.type === 'wallet').sort((a, b) => a.id - b.id);
    if (!wallet.length) return;
    const client = db as Prisma.TransactionClient;
    const refunds = await client.refunds.findMany({
      where: { order_id: input.orderId, payment_id: { in: payments.map((p) => p.id) } },
      select: {
        id: true, payment_id: true, state: true, refund_method: true, amount: true,
        withholding_reversed: true, interest_refund: true,
      },
    });
    if (!refunds.length) return;
    // «Billetera del cliente» sobre otro pago también abona, pero no devuelve este.
    const walletIds = new Set(wallet.map((p) => p.id));
    const credits = await client.wallet_transactions.findMany({
      where: {
        type: 'credit', state: 'completed', reference_type: 'refund',
        reference_id: {
          in: refunds
            .filter(
              (row) =>
                row.refund_method !== 'store_credit' ||
                (row.payment_id != null && walletIds.has(row.payment_id)),
            )
            .map((row) => row.id),
        },
      },
      select: { amount: true },
    });
    let left = credits.reduce((sum, row) => sum + toCents(row.amount), 0);
    for (const payment of wallet) {
      const credited = Math.min(left, toCents(payment.amount));
      left -= credited;
      alreadyRefunded.set(
        payment.id,
        Math.max(alreadyRefunded.get(payment.id) ?? 0, fromCents(credited)),
      );
    }

    // Lo que devolvieron los anteriores sin dejar rastro por pago salió en el mismo orden.
    const earlier = refunds
      .filter((row) => row.id !== input.refundId && row.state === 'completed')
      .reduce(
        (sum, row) =>
          sum + toCents(row.amount ?? 0) - toCents(row.withholding_reversed ?? 0) +
          interestRefundCents(row),
        0,
      );
    const known = payments.reduce((sum, p) => sum + toCents(alreadyRefunded.get(p.id) ?? 0), 0);
    const capacity = (p: { id: number; amount: number }) =>
      Math.max(0, toCents(p.amount) - toCents(alreadyRefunded.get(p.id) ?? 0));
    const room = payments.reduce((sum, p) => sum + capacity(p), 0) - toCents(input.total);
    const untraced = Math.min(earlier - known, room);
    if (untraced <= 0) return;
    const { tramos } = allocateRefundAcrossPayments(
      fromCents(untraced),
      payments.map((p) => ({ payment_id: p.id, type: p.type, capacity: fromCents(capacity(p)) })),
    );
    for (const tramo of tramos) {
      alreadyRefunded.set(
        tramo.payment_id,
        fromCents(toCents(alreadyRefunded.get(tramo.payment_id) ?? 0) + toCents(tramo.amount)),
      );
    }
  }

  private async buildRefundMovementTramos(input: {
    refundMethod: string;
    effectiveChannel: EffectiveRefundChannel;
    channelPayments: { id: number; type: string | null; amount: number }[];
    linkedPaymentId: number | null;
    typeByPaymentId: Map<number, string | null>;
    total: number;
    refundId: number;
    orderId: number;
  },
  db?: Prisma.TransactionClient,
  ): Promise<{ payment_id: number | null; amount: number; method: string }[]> {
    const methodFor = (channel: EffectiveRefundChannel, type: string | null) =>
      channel === 'cash' ? 'cash' : resolveNonCashMovementMethod(type, channel);

    if (
      input.refundMethod === 'original_payment' &&
      input.channelPayments.length > 1
    ) {
      let alreadyRefunded = new Map<number, number>();
      try {
        const rows = await (db ?? this.prisma).cash_register_movements.groupBy({
          by: ['payment_id'],
          where: {
            type: 'refund',
            payment_id: { in: input.channelPayments.map((p) => p.id) },
          },
          _sum: { amount: true },
        });
        alreadyRefunded = new Map(
          rows
            .filter((r) => r.payment_id != null)
            .map((r) => [r.payment_id as number, Number(r._sum.amount ?? 0)]),
        );
        await this.countEarlierRefunds(
          db ?? this.prisma, input, input.channelPayments, alreadyRefunded,
        );
      } catch (error) {
        this.logger.error(
          `Refund #${input.refundId}: could not read prior refund movements per payment, allocating against full payment amounts: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const { tramos, unallocated } = allocateRefundAcrossPayments(
        input.total,
        input.channelPayments.map((p) => ({
          payment_id: p.id,
          type: p.type,
          capacity: p.amount - (alreadyRefunded.get(p.id) ?? 0),
        })),
      );
      if (unallocated > 0) {
        // B25 — antes solo se logueaba y ese monto quedaba fuera del libro de caja.
        this.logger.error(
          `Refund #${input.refundId}: ${unallocated} could not be allocated to any payment (capacity exhausted) — aborting before commit.`,
        );
        throw new VendixHttpException(
          ErrorCodes.REFUND_ALLOCATION_MISMATCH,
          `Refund #${input.refundId}: ${unallocated} of ${input.total} cannot be allocated to the order payments`,
        );
      }
      return tramos.map((t) => ({
        payment_id: t.payment_id,
        amount: t.amount,
        method: methodFor(
          resolveEffectiveRefundChannel('original_payment', t.type),
          t.type,
        ),
      }));
    }

    const payment_id = input.linkedPaymentId ?? input.channelPayments[0]?.id ?? null;
    const type =
      payment_id != null
        ? (input.typeByPaymentId.get(payment_id) ?? null)
        : null;
    return [
      {
        payment_id,
        amount: input.total,
        method: methodFor(input.effectiveChannel, type),
      },
    ];
  }

  /**
   * Asienta en el libro de caja los tramos NO efectivo de un refund
   * completado (idempotente por reference). Non-blocking: el refund ya está
   * committed. Sin sesión destino no se encola — log + audit_logs — y nunca
   * afecta al efectivo (`computeCashSummary` solo resta refunds `cash`).
   */
  private async recordNonCashRefundMovements(input: {
    organization_id: number | null;
    store_id: number;
    user_id: number;
    refund_id: number;
    order_id: number;
    tramos: { payment_id: number | null; amount: number; method: string }[];
  }): Promise<void> {
    if (input.tramos.length === 0) return;
    try {
      const settings = await this.settingsService.getSettings();
      if (!(settings as any)?.pos?.cash_register?.enabled) return;
      // QUI-893: "Registrar Pagos No Efectivo" off → the session only reflects cash.
      if (!tracksNonCashPayments(settings)) return;
    } catch (error) {
      this.logger.error(
        `Refund #${input.refund_id}: cannot read cash register settings, non-cash movement not recorded: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    for (const tramo of input.tramos) {
      try {
        const outcome = await this.movementsService.recordNonCashRefundMovement({
          store_id: input.store_id,
          user_id: input.user_id,
          refund_id: input.refund_id,
          order_id: input.order_id,
          payment_id: tramo.payment_id,
          amount: tramo.amount,
          payment_method: tramo.method,
        });
        if (outcome?.status === 'skipped') {
          await this.auditSkippedNonCashMovement(input, tramo, outcome.reason);
        }
      } catch (error) {
        this.logger.error(
          `Refund #${input.refund_id} (order #${input.order_id}): non-cash ` +
            `(${tramo.method}) cash movement failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async auditSkippedNonCashMovement(
    input: {
      organization_id: number | null;
      store_id: number;
      user_id: number;
      refund_id: number;
      order_id: number;
    },
    tramo: { payment_id: number | null; amount: number; method: string },
    reason: string,
  ): Promise<void> {
    try {
      await this.prisma.audit_logs.create({
        data: {
          user_id: input.user_id,
          organization_id: input.organization_id,
          store_id: input.store_id,
          action: 'refund.non_cash_movement_skipped',
          resource: AuditResource.ORDERS,
          resource_id: input.order_id,
          metadata: {
            refund_id: input.refund_id,
            order_id: input.order_id,
            payment_id: tramo.payment_id,
            payment_method: tramo.method,
            amount: tramo.amount,
            reason,
          } as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      this.logger.error(
        `Refund #${input.refund_id}: audit of skipped non-cash movement failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * CP-REFUND-FLOW-REDESIGN paso 4 — entrega durable del movimiento de caja
   * del refund. Reemplaza al best-effort silencioso: cada camino devuelve
   * un aviso explícito que viaja en la respuesta (`recorded` / `pending` /
   * `skipped`), y `pending` siempre deja fila en el outbox. Non-blocking
   * para el refund (ya committed): hasta el fallo del propio outbox se
   * degrada a `pending` con log, nunca lanza.
   */
  private async recordRefundCashRegisterMovement(input: {
    organization_id: number | null | undefined;
    store_id: number;
    /** `null` (B18): no actor at all; the durable queues it for review. */
    user_id: number | null;
    refund_id: number;
    order_id: number;
    payment_id: number | null;
    amount: number | Prisma.Decimal;
    channel: string;
    /** B18: sin usuario real el movimiento va siempre al outbox. */
    force_outbox?: boolean;
    /** R3 #5: constancia del actor de respaldo (creador de la orden). */
    actor_note?: string;
  }): Promise<RefundCashMovementNotice> {
    try {
      const settings = await this.settingsService.getSettings();
      const cr_settings = (settings as any)?.pos?.cash_register;
      if (!cr_settings?.enabled) {
        this.logger.warn(
          `Refund #${input.refund_id} (order #${input.order_id}): cash register ` +
            `module disabled — no cash movement to deliver (skipped).`,
        );
        return { status: 'skipped', reason: 'cash_register_disabled' };
      }
      if (input.organization_id == null) {
        this.logger.error(
          `Refund #${input.refund_id} (order #${input.order_id}): cannot ` +
            `deliver cash movement — organization unknown, outbox row unwritable.`,
        );
        return { status: 'pending', failure_id: null, reason: 'unknown_organization' };
      }

      // La sesión destino la resuelve el durable con la cascada de
      // compensación (sesión de la venta, operador, mismo registro); sin
      // destino escribe al outbox en vez de retornar en silencio.
      return await this.movementsService.recordRefundCashMovementDurable({
        organization_id: input.organization_id,
        store_id: input.store_id,
        user_id: input.user_id,
        refund_id: input.refund_id,
        order_id: input.order_id,
        payment_id: input.payment_id,
        amount: Number(input.amount),
        channel: input.channel,
        force_outbox: input.force_outbox,
        actor_note: input.actor_note,
      });
    } catch (error) {
      // Non-critical: don't fail the refund if movement recording fails —
      // but say so explicitly instead of swallowing it.
      this.logger.error(
        `Refund #${input.refund_id} (order #${input.order_id}): cash movement ` +
          `delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        status: 'pending',
        failure_id: null,
        reason: 'delivery_error',
      };
    }
  }

  async getOrderRefunds(orderId: number) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { id: true },
    });

    if (!order) {
      throw new NotFoundException(`Order #${orderId} not found`);
    }

    return this.prisma.refunds.findMany({
      where: { order_id: orderId },
      include: {
        refund_items: {
          include: {
            order_items: true,
            inventory_locations: {
              select: { id: true, name: true, code: true },
            },
          },
        },
        users: {
          select: { id: true, first_name: true, last_name: true, email: true },
        },
      },
      orderBy: { created_at: 'desc' },
    });
  }

  /**
   * refund-gateway-fix (W2-B) — cierre MANUAL de un refund que el flujo
   * automático no terminó (processor colgado, refund legacy sin processor,
   * reversión confirmada por canal externo).
   *
   * Por qué existe esta vía:
   *   El plan CP-refund-gateway-dispatch-fix documenta el caso de la tienda
   *   Nails Estilo Alai: un refund de $20K quedó en `pending_approval`
   *   indefinidamente porque el processor no emitió el evento de
   *   aprobación. Antes de este método no había escape — la fila quedaba
   *   ahí para siempre, contando contra `REFUND_PENDING_STATES` y
   *   distorsionando la tarjeta "Por reembolsar" del dashboard.
   *
   * Reglas de aceptación (ver plan B.2 / ERR-01..ERR-03):
   *  1. El refund debe pertenecer al `orderId` (ERR-02 si no).
   *     Esto cubre IDOR entre tiendas: si una tienda mete el `refundId`
   *     de OTRA tienda, devuelve 404 con código explícito — no leakeamos
   *     la existencia del refund ajeno.
   *  2. El refund debe estar en estado NO terminal
   *     (`requested | pending_approval | approved | processing`).
   *     Cerrar uno ya cerrado corrompería la contabilidad y rompería
   *     `REFUND_PENDING_STATES` (ERR-01).
   *  3. `resolution_notes` debe llegar no-vacío. El DTO ya lo exige con
   *     `@IsNotEmpty()`, pero re-verificamos defensivamente porque un
   *     bypass del class-validator no debería poder saltarse la auditoría.
   *  4. Sólo `target_state='completed'` emite `refund.completed` —
   *     `failed` NO mueve dinero, así que el asiento contable
   *     apropiado es uno de cancelación (lo cubre `cash-settlement` /
   *     rutas), no la reversión. El listener cache-invalidation SÍ
   *     necesita dispararse — pero `accounting-events.listener`
   *     sólo escucha `refund.completed`, así que emitirla en un
   *     `failed` generaría un asiento de reversión incorrecto.
   *
   * Payload del emit (canónico, mismo shape que usa `createRefund`):
   *   `accounting-events.listener.ts:577` y
   *   `financial-analytics-cache-invalidation.listener.ts:52` consumen
   *   `refund.completed` — cambiar el shape los rompería en silencio.
   *   Por eso este método REPLICA el bloque de emit existente, sólo
   *   intercambiando el `result` por el update manual.
   *
   * CP-REFUND-FLOW-REDESIGN paso 5 — normalización al contrato ordinario:
   *   un `completed` manual aplica los mismos side-effects que un
   *   `completed` ordinario (pagos con semántica multi-pago del paso 2,
   *   orden a `refunded` al cubrir el acumulado, wallet vía
   *   `creditForRefund`, caja vía `recordRefundCashRegisterMovement`
   *   durable del paso 4) y emite `refund.completed` con los campos
   *   canónicos (montos, `tax_breakdown`, `refund_method`,
   *   `effective_channel`). Dos lados quedan explícitamente manuales
   *   (escape hatch de la Business decision): (1) el asiento contable
   *   sigue en el carril durable `manual_refund_delivery_v1` — el
   *   listener ordinario lo salta por el marcador `manual_durable`, así
   *   que el carril único anti-doble-reversa refund-vs-NC queda intacto
   *   y ningún consumidor recibe un doble post; (2) inventario y caché
   *   de cobertura NO se re-aplican porque ya se escribieron en la
   *   creación del refund (re-mover stock duplicaría unidades) y los
   *   refunds sin ítems (cancelación) no tienen nada que aplicar.
   *   Excepción (QUI-1359): un refund de pasarela sin confirmar
   *   (`gateway_response.stock_pending`) todavía no movió inventario; se
   *   mueve aquí al completarlo, y nunca si se marca `failed`. Si no se
   *   puede mover, se completa igual y queda `stock_pending` como aviso.
   */
  async manuallyResolveRefund(
    orderId: number,
    refundId: number,
    targetState: 'completed' | 'failed',
    resolutionNotes: string,
    userId: number,
    payoutReference?: string,
    payoutChannel?: RefundPayoutChannel,
    /** Salió por el datáfono del cobro: se guarda como «Pago original» y no va a la billetera. */
    byCardTerminal = false,
  ) {
    const payoutMethod = byCardTerminal ? 'original_payment' : payoutChannel;
    const trimmedNotes =
      typeof resolutionNotes === 'string' ? resolutionNotes.trim() : '';
    if (!trimmedNotes) {
      throw new BadRequestException(
        'resolution_notes is required for manual refund resolution',
      );
    }
    const reference = typeof payoutReference === 'string' ? payoutReference.trim() : '';
    if (
      targetState === 'completed' &&
      (!reference || reference.length > 255 ||
        !Object.values(RefundPayoutChannel).includes(payoutChannel as RefundPayoutChannel))
    ) {
      throw new VendixHttpException(ErrorCodes.REF_PAYOUT_REQUIRED_001);
    }

    // QUI-893 — gate único de caja antes de la tx: completar un reembolso
    // pagado en efectivo saca billetes del cajón de quien lo resuelve.
    if (targetState === 'completed' && payoutChannel === RefundPayoutChannel.CASH) {
      await this.sessionsService.assertSessionForSales(userId);
    }

    // refunds has no `stores` relation. The scoped order read establishes the
    // real store and organization; the refund lookup remains bound to orderId.
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        coupon_id: true,
        id: true,
        store_id: true,
        // Paso 5: estado + cliente + piernas de pago para los side-effects
        // ordinarios (promoción de orden/pagos, wallet). `order_number`
        // alimenta `order.status_changed` como en `createRefund`.
        state: true,
        customer_id: true,
        order_number: true,
        payment_form: true,
        payments: {
          select: {
            id: true,
            state: true,
            amount: true,
            store_payment_method_id: true,
            paid_at: true,
            transaction_id: true,
            gateway_reference: true,
            gateway_response: true,
            store_payment_method: {
              select: { system_payment_method: { select: { type: true } } },
            },
          },
        },
        grand_total: true,
        shipping_cost: true,
        shipping_tax_amount: true,
        shipping_tax_type: true,
        stores: { select: { organization_id: true } },
        order_items: {
          select: {
            order_item_taxes: { select: { tax_type: true, tax_amount: true } },
          },
        },
        refunds: {
          where: { state: 'completed' },
          select: {
            id: true,
            amount: true,
            shipping_refund: true,
            order_discount_amount: true,
            refund_items: REFUND_ITEMS_NET_SELECT,
          },
        },
      },
    });
    if (!order?.stores?.organization_id) {
      throw new NotFoundException(`Order #${orderId} not found`);
    }
    const refund = await this.prisma.refunds.findFirst({
      where: { id: refundId, order_id: orderId },
      include: {
        refund_items: {
          select: {
            id: true,
            order_item_id: true,
            quantity: true,
            inventory_action: true,
            location_id: true,
            reason: true,
            stock_units_consumed: true,
            refund_amount: true,
            tax_amount: true,
            order_items: {
              select: {
                cancelled_at: true,
                order_item_taxes: { select: { tax_type: true, tax_amount: true } },
              },
            },
          },
        },
      },
    });
    if (!refund || refund.order_id !== orderId) {
      throw new NotFoundException(`Refund #${refundId} not found`);
    }

    const nonterminalStates: refunds_state_enum[] = [
      refunds_state_enum.requested,
      refunds_state_enum.pending_approval,
      refunds_state_enum.approved,
      refunds_state_enum.processing,
    ];
    if (!nonterminalStates.includes(refund.state)) {
      throw new VendixHttpException(
        ErrorCodes.REF_RESOLUTION_CONFLICT_001,
        `Refund #${refundId} is already in terminal state '${refund.state}' and cannot be resolved again`,
      );
    }
    const openGateway = readOpenGatewayRefund(refund.gateway_response);
    // QUI-1359 — while the gateway answers, that request closes the refund:
    // closing it by hand now could hide a refund that did go out.
    const assertGatewayIsNotAnswering = (open: OpenGatewayRefund) => {
      if (!open.answer_due_at || Date.parse(open.answer_due_at) <= Date.now()) return;
      throw new VendixHttpException(
        ErrorCodes.REFUND_GATEWAY_ANSWERING_001,
        `${ErrorCodes.REFUND_GATEWAY_ANSWERING_001.devMessage} ${waitText(minutesUntil(open.answer_due_at))}`,
        { retry_at: open.answer_due_at },
      );
    };
    assertGatewayIsNotAnswering(openGateway);
    const throughGateway =
      targetState === 'completed' && payoutChannel === RefundPayoutChannel.GATEWAY;
    // Nor a cancellation left for a person to pay out: somebody may have voided the
    // payment in Wompi's panel meanwhile, and paying it here would be the second time.
    if (
      openGateway.awaiting_gateway === true ||
      (openGateway.manual_payout_required === true && openGateway.gateway_reversed !== true)
    ) {
      await this.assertGatewayAgrees(
        {
          id: refundId, order_id: orderId, store_id: order.store_id, open: openGateway,
          ofCancelledSale:
            openGateway.manual_payout_required === true ||
            isCancellationRefundPlaceholder(refund.refund_transaction_id),
        },
        order.payments.find((p) => p.id === refund.payment_id),
        targetState,
        throughGateway,
      );
    }
    const assertClosesReturnedMoney = (open: OpenGatewayRefund) => {
      if (open.gateway_reversed !== true || throughGateway) return;
      // The money did leave: `failed` would free the ceiling to return it twice.
      // And it left through the gateway: any other channel would record (or credit
      // to the wallet) a second payout that never happened.
      throw new VendixHttpException(
        targetState === 'failed'
          ? ErrorCodes.REFUND_GATEWAY_REVERSED_001
          : ErrorCodes.REFUND_GATEWAY_CHANNEL_001,
      );
    };
    assertClosesReturnedMoney(openGateway);
    const movesPendingStock =
      targetState === 'completed' &&
      openGateway.stock_pending === true &&
      // A cancelled order already settled its stock.
      order.state !== 'cancelled';
    const dishPostCommit: DishRefundPostCommit = {
      cancelledTicketIds: [],
      updatedTicketIds: [],
      reclassJobs: [],
      restockedExits: [],
    };
    if (
      targetState === 'completed' &&
      refund.refund_transaction_id &&
      refund.refund_transaction_id !== reference &&
      !isCancellationRefundPlaceholder(refund.refund_transaction_id)
    ) {
      // A gateway refund ID may already occupy this unique column. Never
      // overwrite it with a different manual payout reference. ADR-12
      // placeholders are the deliberate exception: they are deterministic
      // no-dup keys, not gateway ids, so the real payout reference replaces
      // them — otherwise no cancellation refund could ever close manually.
      throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
    }

    // Paso 5 — cobertura acumulada en decimales exactos: lo ya completado
    // (cargado en el select de arriba) más este refund cubre el total de la
    // orden con tolerancia de 1¢, igual que el techo del paso 1.
    const orderGrandTotal = new Prisma.Decimal(order.grand_total as any);
    const priorCompletedTotal = (order.refunds ?? []).reduce(
      (acc, row) => acc.plus(new Prisma.Decimal(row.amount as any)),
      new Prisma.Decimal(0),
    );
    // La venta se canceló con esta devolución pendiente y luego se reactivó: el
    // reembolso es del cobro anterior. No reembolsa la venta que sigue viva ni toca
    // el pago con que se volvió a cobrar.
    const returnsEarlierCharge =
      order.state !== 'cancelled' &&
      isCancellationRefundPlaceholder(refund.refund_transaction_id) &&
      // El de un abono de Cartera no enlaza ningún pago.
      (refund.ar_payment_id != null ||
        order.payments.find((p) => p.id === refund.payment_id)?.state === 'cancelled');
    // Valor pre-tx (lectura sin lock): se RECALCULA bajo el lock dentro de
    // la tx de abajo (release-853, paso 7) — un resolve concurrente puede
    // completar otro parcial entre ambas lecturas y dejarlo viejo.
    let isFullRefund = !returnsEarlierCharge && !refund.order_effect && priorCompletedTotal
      .plus(new Prisma.Decimal(refund.amount as any))
      // Lo devuelto antes de entregar ya bajó `grand_total`: no cubre el resto.
      .minus(refundedOnCancelledLines([...(order.refunds ?? []), refund]).amount)
      .greaterThanOrEqualTo(orderGrandTotal.minus(0.01));
    // La orden sólo se promueve desde estados reembolsables: una orden
    // `cancelled` (cancelación ADR-12/efectivo) conserva su estado — el
    // `refunded` ordinario nunca pisa una cancelación.
    let willPromoteOrder =
      targetState === 'completed' &&
      isFullRefund &&
      REFUNDABLE_STATES.includes(order.state);
    // Piernas liquidadas con el mismo predicado del paso 2: una pierna
    // `partially_refunded` sigue en juego para promoverse a `refunded`.
    // QUI-1359 — una devolución por pasarela solo toca el pago que se cobró, nunca un
    // intento en línea que sigue pendiente (igual que su cierre automático).
    const settledLegs =
      openGateway.awaiting_gateway || openGateway.gateway_reversed
        ? selectRefundChannelPayments(order.payments)
        : selectRefundableLegs(order.payments);

    const newState = targetState === 'completed'
      ? refunds_state_enum.completed
      : refunds_state_enum.failed;
    const processedAt = newState === refunds_state_enum.completed
      ? new Date()
      : refund.processed_at ?? null;
    const updateData: Prisma.refundsUncheckedUpdateManyInput & {
      gateway_response?: Prisma.InputJsonObject;
    } = {
      state: newState,
      resolved_by_user_id: userId,
      resolution_notes: trimmedNotes,
      processed_at: processedAt,
      updated_at: new Date(),
      ...(targetState === 'completed' ? {
        refund_transaction_id: reference,
        refund_method: payoutMethod!,
      } : {}),
      ...(movesPendingStock ? {
        gateway_response: {
          ...openGateway, awaiting_gateway: false, stock_pending: false,
        } as Prisma.InputJsonObject,
      } : {}),
    };
    let deliveryId: number | null = null;
    let voidsCreditSale = false;
    let stockFailure: { cause: unknown } | null = null;
    const runResolveTx = () => this.prisma.$transaction(async (tx) => {
        // Serialize two manual completions for the same order, so the prior
        // shipping/tip allocation snapshot has a deterministic predecessor.
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} AND store_id = ${order.store_id} FOR UPDATE`;
        // The gateway's own notice may have arrived since the first read.
        const current = await tx.refunds.findFirst({
          where: { id: refundId, order_id: orderId },
          select: { gateway_response: true },
        });
        const currentGateway = readOpenGatewayRefund(current?.gateway_response);
        assertClosesReturnedMoney(currentGateway);
        // Somebody may have asked the gateway again while this request was asking it:
        // what was checked above no longer holds, and both could pay the customer.
        assertGatewayIsNotAnswering(currentGateway);
        if (!throughGateway && !isDeepStrictEqual(currentGateway, openGateway)) {
          throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
        }
        const prior = await tx.refunds.findMany({
          where: { order_id: orderId, state: 'completed' },
          select: {
            id: true, amount: true, order_discount_amount: true,
            refund_items: REFUND_ITEMS_NET_SELECT,
          },
        });
        // Release-853 (paso 7) — `is_full_refund` bajo el lock: la lectura
        // pre-tx pudo quedar vieja si otro resolve concurrente completó un
        // parcial en el medio. Sólo `completed` cubre (un `failed`/`pending`
        // no movió dinero y no promueve pagos ni orden a `refunded`).
        // QUI-1397 — si la persona eligió qué pasa con el pedido, solo se cierra cuando
        // el descuento lo deja en $0.
        const chosen = refund.order_effect && !returnsEarlierCharge
          ? await readReturnedMoneyOrder(tx, orderId)
          : null;
        isFullRefund = chosen
          ? refund.order_effect === 'discount' &&
            // El sobrante de un abono nunca pagó la venta: no la cierra.
            closesWholeSale(chosen, toCents(refund.amount) - surplusReturned(chosen, refund))
          : !returnsEarlierCharge && prior
          .reduce(
            (acc, row) => acc.plus(new Prisma.Decimal((row.amount as any) ?? 0)),
            new Prisma.Decimal(0),
          )
          .plus(new Prisma.Decimal(refund.amount as any))
          .minus(refundedOnCancelledLines([...prior, refund]).amount)
          .greaterThanOrEqualTo(orderGrandTotal.minus(0.01));
        willPromoteOrder =
          targetState === 'completed' &&
          isFullRefund &&
          REFUNDABLE_STATES.includes(order.state);
        // El dinero ya salió: sin desglose se cierra igual y su asiento queda por revisar.
        // Si lo que falló fue la base, la transacción ya no sirve: no se cierra y se puede repetir.
        const notSplit = (error: unknown): null => {
          this.logger.error(`Refund #${refundId}: its sale could not be split: ${errorText(error)}`);
          return null;
        };
        // QUI-1397 — devolución de un cobro sin productos: se lee antes de completarla.
        const chargeOnly =
          targetState === 'completed' && !returnsEarlierCharge && returnsChargeOnly(refund);
        const owed = chargeOnly ? await readOwedSale(tx, orderId).catch(notSplit) : null;
        const claim = await tx.refunds.updateMany({
          where: {
            id: refundId, order_id: orderId,
            state: { in: nonterminalStates },
          },
          data: updateData,
        });
        if (claim.count !== 1) throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
        // Plan order-truth-and-invoice-tz — Paso 6. Resolución manual del
        // refund (completed o failed); el `state_changed` de la orden (si
        // esta rama promueve) se registra junto a esa escritura, más abajo.
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: order.store_id,
          organizationId: order.stores.organization_id,
          type: 'refund_resolved',
          paymentId: refund.payment_id ?? null,
          amount: refund.amount.toString(),
          actorUserId: userId,
          payload: {
            refund_id: refundId,
            target_state: targetState,
            resolution_notes: trimmedNotes,
            payout_reference: targetState === 'completed' ? reference : null,
            payout_channel: targetState === 'completed' ? payoutMethod : null,
          },
        });
        if (targetState === 'completed') {
          if (movesPendingStock && !stockFailure) {
            await this.movePendingGatewayStock(tx, {
              orderId,
              storeId: order.store_id,
              organizationId: order.stores.organization_id,
              userId,
              refund,
              postCommit: dishPostCommit,
            }).catch((cause: unknown) => {
              stockFailure = { cause };
              throw cause;
            });
          }

          // QUI-1359 — la devolución de un abono (sin productos) que se cierra a mano
          // deja la venta a crédito igual que si la pasarela confirmara al momento.
          const itemlessOrder = refund.refund_items.length === 0
            ? await tx.orders.findFirst({
                where: { id: orderId },
                include: {
                  payments: true,
                  refunds: { include: { refund_items: REFUND_ITEMS_NET_SELECT } },
                },
              })
            : null;
          const abono = itemlessOrder ? await creditAbonoRefund(tx, itemlessOrder, refund) : null;
          if (abono) {
            isFullRefund = false;
            willPromoteOrder = false;
          } else if (chargeOnly && itemlessOrder && !chosen) {
            // QUI-1397 — nadie eligió: otro pago puede seguir cubriendo la venta. Se cierra
            // solo si ya no queda dinero, como cuando la pasarela confirma. Los abonos que un crédito
            // recibió en Cartera no están en sus pagos: ahí además debe cubrir el total.
            isFullRefund =
              moneyLeftInPaymentsCents(itemlessOrder) <= 0 &&
              (order.payment_form !== '2' || isFullRefund);
            willPromoteOrder = isFullRefund && REFUNDABLE_STATES.includes(order.state);
          }
          const returnedPaymentId =
            chargeOnly && itemlessOrder && isPaymentReturned(itemlessOrder, refund.payment_id)
              ? refund.payment_id
              : null;

          // Paso 5 — side-effects ordinarios de pago/orden, atómicos con el
          // claim. Idempotentes para refunds atascados (la creación ya los
          // aplicó con los mismos valores) y correctivos para piernas de
          // cancelación (ADR-12), que nacen sin tocar pagos. Un parcial sin
          // `payment_id` vinculado no atribuye pierna: se salta antes que
          // marcar un pago ajeno.
          if (isFullRefund) {
            for (const leg of settledLegs) {
              if (leg.id === returnedPaymentId) continue;
              await tx.payments.update({
                where: { id: leg.id },
                data: { state: fullyRefundedLegState(leg), updated_at: new Date() },
              });
            }
          } else {
            const linkedPaymentId = refund.payment_id;
            if (
              linkedPaymentId != null &&
              linkedPaymentId !== returnedPaymentId &&
              settledLegs.some((leg) => leg.id === linkedPaymentId)
            ) {
              await tx.payments.update({
                where: { id: linkedPaymentId },
                data: {
                  state: abono?.paymentReturned ? 'refunded' : 'partially_refunded',
                  updated_at: new Date(),
                },
              });
            }
          }
          // Sale entero de la tienda, también el que había quedado por conciliar.
          if (returnedPaymentId != null) {
            await tx.payments.update({
              where: { id: returnedPaymentId },
              data: { state: 'refunded', updated_at: new Date() },
            });
          }
          if (willPromoteOrder) {
            await tx.orders.update({
              where: { id: orderId },
              data: { state: 'refunded', updated_at: new Date() },
            });
            await this.orderHistoryService?.record(tx, {
              orderId,
              storeId: order.store_id,
              organizationId: order.stores.organization_id,
              type: 'state_changed',
              fromState: order.state,
              toState: 'refunded',
            });
          } else if (itemlessOrder) {
            await addReturnedChargeToBalance(tx, itemlessOrder, refundId);
          }
          if (order.coupon_id) await releaseReturnedLoyaltyRewardInTx(tx, orderId);
          const returnedCharge = owed && refund.payment_id != null
            ? await settleReturnedCharge(
                tx,
                { ...refund, payment_id: refund.payment_id },
                owed,
              ).catch(notSplit)
            : null;
          const forgiven = chosen
            ? await applyOrderEffect(tx, { order_id: orderId, refund_id: refundId })
            : null;
          if (forgiven) {
            await this.orderHistoryService?.record(tx, {
              orderId,
              storeId: order.store_id,
              organizationId: order.stores.organization_id,
              type: 'refund_discounted',
              paymentId: refund.payment_id ?? null,
              amount: fromCents(forgiven.cents).toString(),
              actorUserId: refund.order_effect_by_user_id ?? userId,
              payload: { refund_id: refundId, reason: refund.order_effect_reason, later: false },
            });
          }
          const charge = forgiven?.after ?? returnedCharge;
          const payload: ManualRefundDeliveryPayload = {
            version: 1, refund_id: refundId, order_id: orderId,
            organization_id: order.stores.organization_id,
            store_id: order.store_id, user_id: userId,
            payout_channel: payoutChannel!,
            prior_refund_ids: prior.map((row) => row.id),
            ...(charge ? { returned_charge: charge } : {}),
          };
          const delivery = await tx.accounting_entry_failures.create({ data: {
            organization_id: payload.organization_id,
            store_id: payload.store_id,
            handler_key: MANUAL_REFUND_DELIVERY_KEY,
            source_type: MANUAL_REFUND_DELIVERY_SOURCE,
            source_id: refundId,
            event_payload: payload as unknown as Prisma.InputJsonValue,
            error_message: 'PENDING_DELIVERY: manual refund accounting not yet posted',
          } });
          deliveryId = delivery.id;
        } else {
          // Release-853 (paso 7) — rama `failed`: el refund sale del ledger
          // en este mismo claim, así que el caché por línea se re-agrega
          // sin él (las líneas que quedan sin ledger vuelven a 0). En-tx
          // bajo el lock de la orden: si el re-agregado falla, el resolve
          // entero revierte en vez de dejar caché y ledger descuadrados.
          await this.coverageService?.recomputeLineCache(tx, orderId);
          const current = await tx.orders.findFirst({
            where: { id: orderId },
            select: { state: true, payment_form: true },
          });
          voidsCreditSale = isCancelledCreditSale(current);
        }
        // Completing may move the whole order's stock, like the ordinary close.
      }, { timeout: 20_000, maxWait: 5_000 });
    try {
      await runResolveTx().catch((error: unknown) => {
        if (!stockFailure) throw error;
        // It may be a passing lock: once more before closing without the stock.
        stockFailure = null;
        clearDishPostCommit(dishPostCommit);
        return runResolveTx();
      }).catch((error: unknown) => {
        if (!stockFailure) throw error;
        // QUI-1359 — the money left: stock that cannot move never blocks closing it.
        this.logStockLeftPending(orderId, refundId, error);
        clearDishPostCommit(dishPostCommit);
        updateData.gateway_response = {
          ...openGateway,
          awaiting_gateway: false,
          stock_pending: true,
          stock_error: errorText(error),
        } as Prisma.InputJsonObject;
        return runResolveTx();
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.REF_RESOLUTION_CONFLICT_001);
      }
      throw error;
    }
    await this.drainDishPostCommit(dishPostCommit, {
      orderId,
      orderNumber: order.order_number,
      organizationId: order.stores.organization_id,
      storeId: order.store_id,
      refundId,
      restockedAt: processedAt,
      userId,
    });
    if (targetState === 'failed') this.emitRefundFailed(order, refundId);
    // QUI-1361 — al cancelar el crédito, la reversa dejó esta parte para el
    // asiento del reembolso, que ya no llegará: contabilidad la completa.
    if (voidsCreditSale) {
      this.eventEmitter.emit('credit_sale.voided', {
        order_id: orderId,
        order_number: order.order_number,
        organization_id: order.stores.organization_id,
        store_id: order.store_id,
        user_id: userId,
      });
    }
    const updatedRefund = { ...refund, ...updateData };
    // Paso 5 — `payoutChannel` es un canal directo (cash/bank_transfer/
    // store_credit/gateway): el resolver lo mapea uno-a-uno sin necesitar
    // el tipo del pago original.
    const effectiveChannel =
      deliveryId !== null
        ? resolveEffectiveRefundChannel(payoutChannel!, null)
        : null;
    let cash_movement: RefundCashMovementNotice | undefined;
    let wallet_credited: boolean | undefined;
    if (deliveryId !== null) {
      // The row survives a process crash here; the retry worker also sweeps
      // stranded rows. A journal failure cannot undo a real-world payout.
      try { await this.manualRefundDelivery.deliver(deliveryId); }
      catch (error) {
        this.logger.error(`Refund #${refundId} accounting delivery #${deliveryId} remains unresolved: ${error}`);
        try { await this.manualRefundDelivery.enqueue(deliveryId); }
        catch (queueError) { this.logger.error(`Refund #${refundId} delivery retry could not be queued: ${queueError}`); }
      }
      // Paso 5 — emit canónico: los mismos campos que `createRefund`
      // (montos, desglose, método, canal efectivo) reconstruidos de la fila
      // persistida. El marcador `manual_durable` se conserva para que el
      // listener ordinario NO postee un segundo asiento: el carril único
      // sigue siendo la delivery durable de arriba.
      const fiscal = this.buildManualResolveFiscalPayload(order, refund);
      // QUI-576 (regla A) — el dinero que se paga es el NETO: el valor
      // documental (`refunds.amount`) menos la retención sufrida que este
      // reembolso reversa (`refunds.withholding_reversed`). Sin retención es
      // `fiscal.amount` intacto. El asiento lo postea la entrega durable.
      const payoutAmount = new Prisma.Decimal(fiscal.amount)
        .minus(new Prisma.Decimal(refund.withholding_reversed ?? 0))
        .toDecimalPlaces(2)
        .toNumber();
      const manualTipAmount = refundTipCents(refund) / 100;
      try {
        this.eventEmitter.emit('refund.completed', {
          refund_id: refundId, order_id: orderId,
          organization_id: order.stores.organization_id, store_id: order.store_id,
          amount: payoutAmount,
          subtotal: fiscal.subtotal,
          tax: fiscal.tax,
          tax_amount: fiscal.tax_amount,
          tax_breakdown: fiscal.tax_breakdown,
          shipping: fiscal.shipping,
          is_full_refund: isFullRefund,
          user_id: userId,
          refund_method: payoutMethod!,
          effective_channel: effectiveChannel!,
          accounting_delivery: 'manual_durable',
          ...(manualTipAmount > 0 ? { tip_amount: manualTipAmount } : {}),
        });
      } catch (error) {
        this.logger.error(`Refund #${refundId} cache invalidation event failed: ${error}`);
      }
      this.emitSurplusReturnedByHand(order, refund, payoutChannel!, userId);

      if (willPromoteOrder) {
        try {
          this.eventEmitter.emit('order.status_changed', {
            store_id: order.store_id,
            organization_id: order.stores.organization_id,
            order_id: orderId,
            order_number: order.order_number,
            old_state: order.state,
            new_state: 'refunded',
          });
        } catch (error) {
          this.logger.error(`Refund #${refundId} order status event failed: ${error}`);
        }
      }

      // Paso 5 — wallet vía el mismo `creditForRefund` durable del paso 4.
      // Non-blocking como en el ordinario: el refund ya está committed.
      if (
        payoutChannel === RefundPayoutChannel.STORE_CREDIT &&
        !byCardTerminal &&
        order.customer_id
      ) {
        try {
          await this.walletService.creditForRefund(
            order.customer_id,
            payoutAmount,
            { refund_id: refundId, order_id: orderId, user_id: userId },
          );
          this.logger.log(
            `Wallet credited: customer=${order.customer_id} amount=${payoutAmount} refund=#${refundId} (manual resolve)`,
          );
        } catch (e) {
          wallet_credited = false;
          this.logger.error(
            `Failed to credit wallet for manually resolved refund #${refundId} (customer=${order.customer_id}): ${e?.message ?? e}`,
          );
          await this.auditCancellationRefundIssue(
            { id: orderId, store_id: order.store_id }, refundId,
            refund.payment_id != null ? [refund.payment_id] : [], 'wallet_credit_failed', e,
          );
        }
      }

      // Paso 5 — caja vía el helper durable compartido del paso 4. Sólo
      // cuando el canal efectivo es `cash` (misma compuerta del ordinario);
      // la respuesta lleva el aviso explícito igual que `createRefund`.
      if (userId && effectiveChannel === 'cash') {
        cash_movement = await this.recordRefundCashRegisterMovement({
          organization_id: order.stores.organization_id,
          store_id: order.store_id,
          user_id: userId,
          refund_id: refundId,
          order_id: orderId,
          payment_id: refund.payment_id ?? null,
          amount: payoutAmount,
          channel: effectiveChannel,
        });
      } else if (userId && effectiveChannel) {
        // Reembolso no efectivo completado a mano: rastro en el libro de caja
        // con el método real del pago (idempotente; sin evento contable, el
        // asiento ya va por la delivery durable).
        const linkedPayment = (order.payments ?? []).find(
          (p) => p.id === refund.payment_id,
        );
        await this.recordNonCashRefundMovements({
          organization_id: order.stores.organization_id,
          store_id: order.store_id,
          user_id: userId,
          refund_id: refundId,
          order_id: orderId,
          tramos: [
            {
              payment_id: refund.payment_id ?? null,
              amount: payoutAmount,
              method: resolveNonCashMovementMethod(
                (linkedPayment && isDepositAdvancePayment(linkedPayment.transaction_id)
                  ? null
                  : linkedPayment?.store_payment_method?.system_payment_method?.type) ??
                  null,
                effectiveChannel,
              ),
            },
          ],
        });
      }
    }
    this.logger.log(
      `Refund #${refundId} (order #${orderId}) manually resolved to '${newState}' by user #${userId}: "${trimmedNotes.slice(0, 80)}${trimmedNotes.length > 80 ? '…' : ''}"`,
    );
    return {
      ...updatedRefund,
      ...(cash_movement === undefined ? {} : { cash_movement }),
      // Solo viaja si el saldo no entró a la billetera, para que la pantalla lo diga.
      ...(wallet_credited === undefined ? {} : { wallet_credited }),
    };
  }

  /**
   * QUI-1360 — el reembolso se cerró a mano y con él volvió el pago COMPLETO: su
   * sobrante sale del saldo a favor, igual que si la pasarela confirmara al momento.
   * El asiento es uno por pago, así que repetirlo no lo duplica. A la billetera no
   * sale nada: ahí sigue siendo saldo a favor del cliente.
   */
  private emitSurplusReturnedByHand(
    order: Parameters<typeof surplusReturnedWithPayment>[0] & {
      stores?: { organization_id: number | null } | null;
      payments: Array<Parameters<typeof surplusReturnedWithPayment>[1]>;
    },
    refund: Omit<Parameters<typeof paymentFullyReturned>[1][number], 'state' | 'refund_method'>,
    channel: RefundPayoutChannel,
    userId: number,
  ): void {
    const payment = (order.payments ?? []).find((row) => row.id === refund.payment_id);
    if (!payment) return;
    const closed = { ...refund, state: refunds_state_enum.completed, refund_method: channel };
    if (!paymentFullyReturned(payment, [closed])) return;
    const byGateway =
      channel === RefundPayoutChannel.GATEWAY || readVoidNoticedAt(payment.gateway_response) !== null;
    if (!byGateway && channel === RefundPayoutChannel.STORE_CREDIT) return;
    this.emitSurplusReturned(
      order,
      payment,
      byGateway ? 'original_payment' : channel === RefundPayoutChannel.CASH ? 'cash' : 'bank_transfer',
      userId,
    );
  }

  private emitSurplusReturned(
    order: Parameters<typeof surplusReturnedWithPayment>[0] & {
      stores?: { organization_id: number | null } | null;
    },
    payment: Parameters<typeof surplusReturnedWithPayment>[1],
    method: Parameters<typeof surplusReturnedWithPayment>[2],
    userId: number | null,
  ): void {
    const event = surplusReturnedWithPayment(
      { ...order, organization_id: order.stores?.organization_id },
      payment,
      method,
      userId,
    );
    if (!event) return;
    try {
      this.eventEmitter.emit(CREDIT_SURPLUS_RESOLVED_EVENT, event);
    } catch (error) {
      this.logger.error(`Payment #${payment.id} surplus event failed: ${error}`);
    }
  }

  /**
   * CP-REFUND-FLOW-REDESIGN paso 5 — reconstruye los montos canónicos del
   * emit `refund.completed` desde la fila persistida del refund (misma
   * derivación que el bloque de emit de `createRefund`, sin re-consultar:
   * todo viene de los selects ya cargados). Las filas tipadas se toman de
   * los ítems del refund cuando existen y de la orden en caso contrario
   * (refunds de cancelación sin ítems). El impuesto del envío usa la misma
   * fórmula determinista de `RefundCalculationService.calculate` sobre la
   * copia congelada de la orden (`shipping_refund` es BRUTO).
   */
  private buildManualResolveFiscalPayload(
    order: {
      shipping_cost: Prisma.Decimal | number;
      shipping_tax_amount: Prisma.Decimal | number;
      shipping_tax_type: string | null;
      order_items?: {
        order_item_taxes?: {
          tax_type?: string | null;
          tax_amount?: Prisma.Decimal | number | null;
        }[] | null;
      }[] | null;
      refunds?: {
        shipping_refund?: Prisma.Decimal | number | null;
      }[] | null;
    },
    refund: {
      amount: Prisma.Decimal | number;
      subtotal_refund?: Prisma.Decimal | number | null;
      tax_refund?: Prisma.Decimal | number | null;
      shipping_refund?: Prisma.Decimal | number | null;
      refund_items?: {
        order_items?: {
          order_item_taxes?: {
            tax_type?: string | null;
            tax_amount?: Prisma.Decimal | number | null;
          }[] | null;
        } | null;
      }[] | null;
    },
  ): {
    amount: number;
    subtotal: number;
    tax: number;
    tax_amount: number;
    tax_breakdown: TaxBreakdownItem[];
    shipping: number;
  } {
    const productTax = Number(refund.tax_refund ?? 0);
    const itemTaxRows = (refund.refund_items ?? []).flatMap(
      (item) => item.order_items?.order_item_taxes ?? [],
    );
    const orderTaxRows = (order.order_items ?? []).flatMap(
      (item) => item.order_item_taxes ?? [],
    );
    // B1 gate step 10: buildTaxBreakdown exige tax_amount presente; la
    // normalización vive en el borde (filas ?? 0 se ignoran igual adentro).
    const taxRows = (itemTaxRows.length > 0 ? itemTaxRows : orderTaxRows).map(
      (row) => ({ ...row, tax_amount: row.tax_amount ?? 0 }),
    );
    const tax_breakdown = scaleBreakdownToTotal(
      buildTaxBreakdown(taxRows),
      productTax,
    );
    const shippingRefundCents = Math.round(
      Number(refund.shipping_refund ?? 0) * 100,
    );
    const shippingCostCents = Math.round(Number(order.shipping_cost ?? 0) * 100);
    const shippingTaxCents = Math.round(
      Number(order.shipping_tax_amount ?? 0) * 100,
    );
    let shippingTaxRefund = 0;
    if (
      shippingRefundCents > 0 &&
      shippingCostCents > 0 &&
      shippingTaxCents > 0
    ) {
      const proportional = (cents: number) =>
        Math.round((shippingTaxCents * cents) / shippingCostCents);
      let priorCents = 0;
      let priorTaxCents = 0;
      for (const row of order.refunds ?? []) {
        const cents = Math.round(Number(row.shipping_refund ?? 0) * 100);
        if (cents <= 0) continue;
        priorCents += cents;
        priorTaxCents += proportional(cents);
      }
      const remaining = Math.max(0, shippingTaxCents - priorTaxCents);
      shippingTaxRefund =
        (priorCents + shippingRefundCents >= shippingCostCents
          ? remaining
          : Math.min(remaining, proportional(shippingRefundCents))) / 100;
    }
    const shippingTaxType =
      shippingTaxRefund > 0 ? (order.shipping_tax_type ?? null) : null;
    if (shippingTaxRefund > 0 && shippingTaxType) {
      if (tax_breakdown.length === 0 && productTax > 0) {
        tax_breakdown.push({ tax_type: 'iva', tax_amount: productTax });
      }
      tax_breakdown.push({
        tax_type: shippingTaxType as TaxBreakdownItem['tax_type'],
        tax_amount: shippingTaxRefund,
      });
    }
    const tax =
      Math.round(productTax * 100 + shippingTaxRefund * 100) / 100;
    return {
      amount: Number(refund.amount ?? 0),
      subtotal: Number(refund.subtotal_refund ?? 0),
      tax,
      tax_amount: tax,
      tax_breakdown,
      shipping: Number(refund.shipping_refund ?? 0),
    };
  }

  /**
   * REFUND OVERHAUL — resolve the canonical "main warehouse" for a store.
   * Mirrors the fallback chain in `LocationsService.getDefaultLocation`:
   *   1. `stores.default_location_id` (operator-pinned)
   *   2. any active warehouse for the store
   *   3. any active location for the store
   *   4. org-level central warehouse
   * Returns null if no usable location exists (caller should throw a clear
   * error rather than silently fall back to a random location).
   */
  private async resolveDefaultLocation(storeId: number): Promise<number | null> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { default_location_id: true, organization_id: true },
    });
    if (!store) return null;

    if (store.default_location_id) {
      const active = await this.prisma.inventory_locations.findFirst({
        where: { id: store.default_location_id, is_active: true },
        select: { id: true },
      });
      if (active) return active.id;
    }

    const fallback = await this.prisma.inventory_locations.findFirst({
      where: {
        is_active: true,
        OR: [
          { store_id: storeId },
          { organization_id: store.organization_id, store_id: null },
        ],
      },
      orderBy: [{ is_default: 'desc' }, { id: 'asc' }],
      select: { id: true },
    });
    return fallback?.id ?? null;
  }
}
