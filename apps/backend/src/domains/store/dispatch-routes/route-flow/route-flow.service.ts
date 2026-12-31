import {
  Injectable,
  NotFoundException,
  BadRequestException,
  HttpException,
  Logger,
} from '@nestjs/common';
import {
  Prisma,
  dispatch_note_reason_enum,
  dispatch_note_status_enum,
  dispatch_route_partial_collection_enum,
  dispatch_route_status_enum,
  dispatch_route_stop_status_enum,
  sales_document_item_type_enum,
} from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { resolveCustomerSnapshotName } from '../../../../common/helpers/customer-display-name.helper';
import { RequestContextService } from '@common/context/request-context.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  CashSettlementService,
  PaymentReceivedInput,
} from './cash-settlement.service';
import { PdfExportService } from './pdf-export.service';
import {
  OrderFlowService,
  type DispatchCodPaymentResult,
} from '../../orders/order-flow/order-flow.service';
import { assertCreditSaleTakesPayments } from '../../orders/order-flow/credit-sale-closed.util';
import { lockOrderLifecycle } from '../../orders/order-flow/order-lifecycle-lock.util';
import {
  CloseDispatchRouteDto,
  QuickCloseDto,
  QuickClosePreviewDto,
  QuickCloseStopDto,
  ReleaseStopDto,
  ReorderStopsDto,
  SettleStopDto,
  VoidDispatchRouteDto,
} from '../dto';
import {
  aggregateArticleExits,
  aggregateRouteTotals,
  deriveStopIsPrepaid,
  derivePendingAmount,
} from '../utils/route-stop-calc';
import {
  STOP_NOTE_ITEMS_SELECT,
  STOP_RETURN_NOTE_SELECT,
} from '../utils/route-stop-includes';
import { DispatchNoteFlowService } from '../../dispatch-notes/dispatch-note-flow/dispatch-note-flow.service';
import { DispatchNumberGenerator } from '../../dispatch-notes/utils/dispatch-number-generator';
import { buildCustomerReturnNoteData } from '../../dispatch-notes/utils/customer-return-note.builder';
import { scaledNoteLineBase } from '../../taxes/utils/final-price.util';
import {
  MIXED_PAYMENT_METHOD,
  breakdownLines,
} from '../utils/stop-payment-breakdown';
import { computeCashCollected } from '../../analytics/analytics-metrics.contract';
import {
  PRINT_DEFAULTS,
  type PrintDocumentConfig,
  type PrintingSettings,
} from '../../settings/interfaces/store-settings.interface';
// F-222 — comparación de dinero en centavos enteros (no `Math.abs` en floats).
import { differsByAtLeastCents } from '@common/money-kernel';
import {
  ExpectedDriverOpts,
  assertExpectedDriverInTx,
  emitCarrierRouteUpdated,
} from '../utils/carrier-route-guard';
import {
  refreshDispatchRouteTotals,
  withLiveRouteTotals,
} from '../utils/release-note-stops';
import {
  QUICK_CLOSE_REJECT_REASON,
  QUICK_CLOSE_RELEASE_REASON,
  QuickCloseRow,
  QuickCloseSummary,
  cardDueAfterReturns,
  declaredCashFromReceived,
  fromCents,
  nextOrderBalance,
  noteLineTotal,
  quickCloseToken,
  refundOfReturned,
  returnedUnitsByLine,
  summarizeQuickClose,
  toCents as moneyToCents,
  undeliveredLineCents,
} from '../utils/quick-close.util';
import {
  ROUTE_PDF_INCLUDE,
  type RouteWithPayableStops,
  withDerivedStops,
} from '../utils/route-sheet.util';
import { OPEN_RETURN_NOTE_WHERE } from '../../invoicing/credit-notes/undelivered-return.util';
import {
  REFUND_OF_ORDER_SELECT,
  isMoneyApartFromReturns,
} from '../undelivered-returns/undelivered-return-money.util';
import { activeStopWhere, isActiveStop } from '../utils/active-stop';
import { loadLineSerials } from '../utils/line-serials.util';
import {
  type SerialNote,
  assignMissingSerials,
  findMissingSerialLines,
  stopsNeedSerials,
} from '../utils/route-missing-serials.util';
import type { ConfirmDispatchNoteItemSerialsDto } from '../../dispatch-notes/dto/confirm-dispatch-note.dto';
import {
  CARD_TERMINAL_DUE_ORDER_SELECT,
  resolveCardTerminalDue,
  resolveNoteCardTerminalDue,
} from '../utils/card-terminal-due';
import { isAnnexedReplacementNote } from '../../dispatch-notes/utils/return-replacement.util';
import { DispatchNoteDeliveredEvent } from '../../dispatch-notes/types/dispatch-note-delivered-event.type';
import {
  CloseEffectsInput,
  PendingEffectsRow,
  SettleEffectsInput,
  claimEffectStep,
  finishEffects,
  pendingEffects,
} from '../utils/route-effects.util';

/** Campos de la orden de una parada que deciden si todavía se le cobra. */
type LinkedOrderRef =
  | { state?: string | null; payment_form?: string | null; credit_type?: string | null }
  | null
  | undefined;

const CLOSED_CREDIT_STOP_MESSAGE =
  'Esta venta a crédito está cancelada o reembolsada: no se puede recaudar. Marca la parada como rechazada.';

/**
 * Stop read used by the settle validation: the dispatch note with its live
 * payment signals (derived prepaid / pending), order credit form and the
 * customer's withholding-agent flag.
 */
const SETTLE_STOP_INCLUDE = {
  dispatch_note: {
    select: {
      // QUI-1127 fase 2: spot a $0 replacement annexed to its order.
      reason: true,
      related_dispatch_id: true,
      id: true,
      dispatch_number: true,
      grand_total: true,
      customer_id: true,
      // QUI-1127: customer snapshot + restock location for the return note a
      // partial delivery generates.
      customer_name: true,
      customer_tax_id: true,
      dispatch_location_id: true,
      sales_order_id: true,
      // Current remisión status — drives the idempotent transition to
      // 'delivered' (and confirmed-on-the-fly for draft) in
      // markDispatchNoteDeliveredInTx.
      status: true,
      // COD link: the real orders.id whose state the route drives. Needed
      // for the `live` order_state_update_mode (advance to delivered here).
      order_id: true,
      // Live payment signals so the prepaid gate is DERIVED (never the
      // frozen stop.is_prepaid boolean).
      needs_collection: true,
      sales_order: { select: { id: true, order_number: true, status: true } },
      invoice: { select: { payment_date: true } },
      order: {
        select: {
          // Datáfono still to be charged: only words the rejection message.
          ...CARD_TERMINAL_DUE_ORDER_SELECT,
          // Credit rule at settle: only an installments plan may be
          // delivered with less than the total (see `prepareSettle`).
          payment_form: true,
          credit_type: true,
        },
      },
      // For withholding-agent validation: a retenedor cliente must
      // arrive at 'delivered' WITH a populated withholding_breakdown,
      // otherwise the fiscal accounting will not balance.
      customer: { select: { is_withholding_agent: true } },
      // QUI-1127: lines the partial delivery refers to (ownership, quantity
      // cap, proration of the return lines).
      dispatch_note_items: {
        select: {
          id: true,
          product_id: true,
          product_variant_id: true,
          location_id: true,
          lot_serial: true,
          sales_order_item_id: true,
          ordered_quantity: true,
          dispatched_quantity: true,
          unit_price: true,
          discount_amount: true,
          tax_amount: true,
          total_price: true,
        },
      },
    },
  },
};

/**
 * The stop as `StorePrismaService` returns it. Its scoped client is untyped
 * (`any`), exactly like the inline read this replaced; the full Prisma payload
 * type is avoided on purpose (it exhausts the heap of the per-file type-check).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SettleStopRecord = any;

/**
 * Post-commit payload of `dispatch_note.delivered` emitted by the route settle
 * (origin 'route_settle'). This path does NOT auto-print the dispatch ticket;
 * see DispatchNoteDeliveredEvent for the asymmetry (QUI-750).
 */
type DeliveredNotePayload = DispatchNoteDeliveredEvent;

/** One validated undelivered line of a partial delivery (QUI-1127). */
interface PartialReturnLine {
  dispatch_note_item_id: number;
  product_id: number;
  product_variant_id: number | null;
  location_id: number | null;
  lot_serial: string | null;
  sales_order_item_id: number | null;
  ordered_quantity: number;
  undelivered_quantity: number;
  unit_price: number;
  /** Original discount/tax prorated to the undelivered units (cents-rounded). */
  discount_amount: number;
  tax_amount: number;
  /** Value before discount and tax when it is not `unit_price × units`. */
  line_base?: number;
  reason: string;
  reason_note?: string;
  disposition: 'restock' | 'discard';
  disposition_reason?: string;
  /** Serials that come back with the line (only lines dispatched with them). */
  serial_ids?: number[];
}

/** Validated partial-delivery data of a settle (QUI-1127). */
interface PartialSettlePlan {
  collection_mode: dispatch_route_partial_collection_enum;
  /** The order is still to be charged with the datáfono: what came back leaves
   * that pending payment, like it leaves the balance of a contra entrega. */
  from_card: boolean;
  /** Σ line total × undelivered / dispatched, cents-rounded per line. */
  undelivered_amount: number;
  lines: PartialReturnLine[];
  /** Header reason of the return note. */
  return_reason: dispatch_note_reason_enum;
}

/** Result of the writes of one settle, consumed post-commit. */
interface AppliedSettle {
  updated_stop: SettleStopRecord;
  deliveredEventPayload: DeliveredNotePayload | null;
  /** Tickets de cocina entregados al confirmar un borrador en la parada. */
  kitchen_ticket_ids: number[];
}

/** A validated settle of ONE stop, ready to be written in a transaction. */
interface PreparedStopSettle {
  kind: 'settle';
  route_id: number;
  stop_id: number;
  store_id: number;
  user_id: number | undefined;
  dto: SettleStopDto;
  stop: SettleStopRecord;
  from_status: dispatch_route_stop_status_enum;
  stopIsPrepaid: boolean;
  net: number;
  collected: number;
  anticipo: number;
  change: number;
  withholding: number;
  paymentInput: PaymentReceivedInput | null;
  /** Present only for `result: 'partial'`. */
  partial: PartialSettlePlan | null;
  /**
   * Quick close only: most that the undelivered value may take off the order
   * balance. Several stops of one order settle in ONE transaction there, so the
   * live balance still includes what the previous stops collected.
   */
  write_off_cap?: number;
  /**
   * Several stops saved in ONE transaction: partial stops whose turn comes
   * after this one. Its payment splits the sale as it was before them, like
   * settling stop by stop.
   */
  later_partial_stop_ids?: number[];
  /** History row that notes the post-commit work (see `route-effects.util`). */
  history_id?: number;
  /** Set when that work is being finished after a restart: steps already done. */
  resumed_steps?: Record<string, boolean>;
}

/** Work started after a commit: what is still running and whether it all ran. */
class PostCommitWork {
  complete = true;
  private readonly running: Promise<unknown>[] = [];
  /** A listener that fails keeps its own trace; here it only has to finish. */
  readonly track = (work: unknown): void => {
    this.running.push(Promise.resolve(work).catch(() => undefined));
  };
  async settled(): Promise<boolean> {
    await Promise.all(this.running);
    return this.complete;
  }
}

/** Fills `later_partial_stop_ids` of plans written together, in their order. */
function markLaterPartials(
  plans: ReadonlyArray<PreparedStopSettle | PreparedStopRelease>,
): void {
  const later: number[] = [];
  for (const plan of [...plans].reverse()) {
    if (plan.kind !== 'settle') continue;
    if (later.length > 0) plan.later_partial_stop_ids = [...later];
    if (plan.partial) later.push(plan.stop_id);
  }
}

/** A validated release of ONE stop, ready to be written in a transaction. */
interface PreparedStopRelease {
  kind: 'release';
  route_id: number;
  stop_id: number;
  store_id: number;
  user_id: number | undefined;
  from_status: dispatch_route_stop_status_enum;
  reason: string;
}

type PreparedSettleResult =
  | PreparedStopSettle
  | { kind: 'idempotent'; stop: SettleStopRecord };

/** One item of {@link RouteFlowService.settleStopsAtomically}. */
export type AtomicStopItem =
  | { kind: 'settle'; stop_id: number; dto: SettleStopDto }
  | { kind: 'release'; stop_id: number; reason: string };

/** Quick close: the settle read plus what the table shows. */
const QUICK_CLOSE_STOP_INCLUDE = {
  dispatch_note: {
    select: {
      ...SETTLE_STOP_INCLUDE.dispatch_note.select,
      order: {
        select: {
          ...SETTLE_STOP_INCLUDE.dispatch_note.select.order.select,
          order_number: true,
        },
      },
      customer: {
        select: {
          is_withholding_agent: true,
          legal_name: true,
          first_name: true,
          last_name: true,
        },
      },
      // The settle fields too: without the order line, what comes back cannot be
      // matched to the sale (payment split, invoice, refund).
      dispatch_note_items: {
        ...STOP_NOTE_ITEMS_SELECT,
        select: {
          ...SETTLE_STOP_INCLUDE.dispatch_note.select.dispatch_note_items.select,
          ...STOP_NOTE_ITEMS_SELECT.select,
        },
      },
    },
  },
  // What a partial settled before (detailed path) already sent back.
  return_dispatch_note: {
    select: {
      dispatch_note_items: {
        orderBy: { id: 'asc' as const },
        select: {
          product_id: true,
          product_variant_id: true,
          unit_price: true,
          dispatched_quantity: true,
        },
      },
    },
  },
};

/** Result of computing a quick close: what is shown and what would be written. */
interface QuickCloseComputation {
  route: { id: number; route_number: string; status: string; notes: string | null };
  rows: QuickCloseRow[];
  summary: QuickCloseSummary;
  token: string;
  plans: Array<PreparedStopSettle | PreparedStopRelease>;
  /** Live balance each order had when the plans were computed. */
  initial_balances: Map<number, number>;
  /** Balance each order will have once every stop's payment is applied. */
  final_balances: Map<number, number>;
}

/** How long the quick close waits for the post-commit effects before answering. */
const QUICK_CLOSE_EFFECTS_WAIT_MS = 20_000;

/** Figures of a closed route, needed by the post-commit effects. */
interface ClosedRouteTotals {
  total_collected: number;
  total_changes: number;
  total_withholdings: number;
  total_credit: number;
  cash_variance: number;
}

const ROUTE_INCLUDE = {
  vehicle: true,
  driver_user: {
    select: { id: true, first_name: true, last_name: true, document_number: true },
  },
  origin_location: { select: { id: true, name: true, code: true } },
  // D11: caja/responsable contra la que se asentó el recaudo al cerrar.
  settlement_cash_session: {
    select: { id: true, register: { select: { id: true, name: true } } },
  },
  settlement_cash_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  stops: {
    orderBy: { stop_sequence: 'asc' as const },
    include: {
      // QUI-1127: customer-return remisión generated by a partial delivery.
      return_dispatch_note: STOP_RETURN_NOTE_SELECT,
      dispatch_note: {
        select: {
          // QUI-1127 fase 2: spot a $0 replacement annexed to its order.
          reason: true,
          related_dispatch_id: true,
          id: true,
          dispatch_number: true,
          customer_id: true,
          customer_name: true,
          // Live name fallback for legacy notes whose snapshot is blank.
          customer: {
            select: { legal_name: true, first_name: true, last_name: true },
          },
          grand_total: true,
          status: true,
          sales_order_id: true,
          // Where its serials are, for lines without a location.
          dispatch_location_id: true,
          // QUI-1127: remisión lines for the partial-delivery editor.
          dispatch_note_items: STOP_NOTE_ITEMS_SELECT,
          // COD link: the real orders.id whose state/balance the route drives.
          order_id: true,
          // needs_collection + invoice.payment_date + order.remaining_balance
          // feed the DERIVED is_prepaid (never trust the frozen stop boolean).
          needs_collection: true,
          // Delivery-address snapshot for the planilla per-stop address + the
          // dispatch-time address gate.
          customer_address: true,
          sales_order: { select: { id: true, order_number: true, status: true } },
          invoice: { select: { payment_date: true } },
          // Live payment status of a regular order (remaining_balance) drives
          // the derived prepaid resolution; the snapshot is the address fallback.
          order: {
            select: {
              id: true,
              ...CARD_TERMINAL_DUE_ORDER_SELECT,
              payment_form: true,
              credit_type: true,
              shipping_address_snapshot: true,
              // Live shipping-address relation: 3rd fallback for the per-stop
              // address (legacy remisiones created before the snapshot exist
              // with customer_address = null).
              addresses_orders_shipping_address_idToaddresses: {
                select: {
                  address_line1: true,
                  address_line2: true,
                  city: true,
                  state_province: true,
                  country_code: true,
                  postal_code: true,
                },
              },
            },
          },
        },
      },
    },
  },
};

/**
 * Post-commit payload emitted as `dispatch_note.confirmed` for a dispatch_note
 * that was auto-confirmed (draft → confirmed) while assembling/dispatching a
 * route. The reservation listener (`handleConfirmed`) reserves stock on this
 * event, so it MUST be emitted AFTER the transaction commits (once the note's
 * 'confirmed' status is persisted). Shape mirrors what `dispatch()` emitted
 * inline before the helper extraction.
 */
export interface ConfirmedNotePayload {
  dispatch_note_id: number;
  dispatch_number: string;
  store_id: number;
  sales_order_id: number | null;
  order_id: number | null;
  /** Tableros por poner al día: no viaja en el evento. */
  kitchen_ticket_ids?: number[];
  /** Reposición anexa: no lleva platos ni tiquete de la orden. No viaja en el evento. */
  annexed?: boolean;
}

/** Remisiones de órdenes que se acaban de confirmar: la pantalla imprime su tiquete. */
export function confirmedOrderNotes(
  payloads: ReadonlyArray<ConfirmedNotePayload>,
): Array<{ id: number; order_id: number }> {
  return payloads.flatMap(({ dispatch_note_id: id, order_id, annexed }) =>
    order_id != null && !annexed ? [{ id, order_id }] : [],
  );
}

/**
 * Minimal dispatch_note shape consumed by {@link RouteFlowService.confirmDraftNotesInTx}.
 * Any richer note object (e.g. the `stop.dispatch_note` include) is structurally
 * assignable — only these fields are read.
 */
export interface ConfirmableNote {
  id: number;
  dispatch_number: string;
  status: string;
  sales_order_id: number | null;
  order_id: number | null;
  reason?: string | null;
  related_dispatch_id?: number | null;
}

/** Lo que hay que saber de una parada para poner al día su orden. */
interface ReconcilableStop {
  dispatch_note_id: number;
  dispatch_note?: {
    order_id?: number | null;
    reason?: string | null;
    related_dispatch_id?: number | null;
  } | null;
}

@Injectable()
export class RouteFlowService {
  /**
   * Order the route must reconcile for this stop, or null. A $0 replacement
   * annexed to the original order (QUI-1127 fase 2) never moves that order.
   */
  private async reconcilableOrderId(stop: ReconcilableStop): Promise<number | null> {
    const oid = stop.dispatch_note?.order_id;
    if (typeof oid !== 'number') return null;
    if (await this.isAnnexedReplacementStop(stop)) return null;
    return oid;
  }

  /**
   * Las órdenes de estas paradas van en una ruta que ya salió: cada una se pone
   * al día una vez, después del commit. Las reposiciones anexas no mueven la orden.
   */
  async reconcileOrdersOnRoad(
    stops: ReadonlyArray<ReconcilableStop>,
    store_id: number,
  ): Promise<void> {
    const order_ids = new Set<number>();
    for (const stop of stops) {
      const order_id = await this.reconcilableOrderId(stop);
      if (typeof order_id === 'number') order_ids.add(order_id);
    }
    for (const order_id of order_ids) {
      await this.orderFlowService.reconcileOrderFromDispatch(order_id, store_id);
    }
  }

  /** Cheap prefilter on the loaded note, then the exact query. */
  private async isAnnexedReplacementStop(
    stop: {
      dispatch_note_id: number;
      dispatch_note?: { reason?: string | null; related_dispatch_id?: number | null } | null;
    },
    client: Parameters<typeof isAnnexedReplacementNote>[0] = this.prisma,
  ): Promise<boolean> {
    const note = stop.dispatch_note;
    if (note?.reason !== 'replacement_shipment' || !note.related_dispatch_id) {
      return false;
    }
    return isAnnexedReplacementNote(client, stop.dispatch_note_id);
  }

  private readonly logger = new Logger(RouteFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly cashSettlement: CashSettlementService,
    private readonly pdfExport: PdfExportService,
    private readonly orderFlowService: OrderFlowService,
    // QUI-1127: partial delivery creates (tx) and receives (post-commit) a
    // customer-return remisión through the regular dispatch-note services.
    private readonly dispatchNoteFlow: DispatchNoteFlowService,
    private readonly dispatchNumberGenerator: DispatchNumberGenerator,
  ) {}

  private getStoreId(): number {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store_id;
  }

  private async getRoute(id: number, store_id: number) {
    const route = await this.prisma.dispatch_routes.findFirst({
      where: { id, store_id },
      include: ROUTE_INCLUDE,
    });
    if (!route) throw new NotFoundException(`Ruta #${id} no encontrada`);
    return this.withDerivedStopPrepaid(route);
  }

  /**
   * Same tenant-scoped read as {@link getRoute} but with {@link
   * ROUTE_PDF_INCLUDE} so the returned stops carry their dispatch_note LINES.
   * Used exclusively by {@link generatePdf} to build the consolidated
   * article-exit page without inflating the regular route response.
   */
  private async getRouteForPdf(id: number, store_id: number) {
    const route = await this.prisma.dispatch_routes.findFirst({
      where: { id, store_id },
      include: ROUTE_PDF_INCLUDE,
    });
    if (!route) throw new NotFoundException(`Ruta #${id} no encontrada`);
    const [live] = await withLiveRouteTotals(this.prisma, [route]);
    return this.withDerivedStopPrepaid(live);
  }

  /**
   * Overwrite each stop's `is_prepaid` with the value DERIVED from the linked
   * note/order live payment state. The persisted `dispatch_route_stops.is_prepaid`
   * is frozen at stop creation and must NOT be trusted on read — a paid order
   * keeps `false` and would be charged again. Every read path (totals, close
   * cash filter, settle gate, PDF, route response) consumes the result of
   * `getRoute`, so deriving here keeps all of them consistent.
   */
  private withDerivedStopPrepaid<R extends RouteWithPayableStops>(route: R): R {
    return withDerivedStops(route);
  }

  /**
   * Whether a stop carries a usable delivery address. Checks, in order: the
   * remisión's `customer_address` snapshot, the order's
   * `shipping_address_snapshot` fallback, and the order's live shipping-address
   * relation (3rd fallback for legacy remisiones created before the snapshot).
   * This MUST mirror the PDF's address-resolution chain so the dispatch gate
   * never blocks a stop whose address the planilla would happily render. A JSON
   * blob (or the live address row) counts when it has a non-empty
   * `address_line1` (or legacy `line1`/`address`) string.
   */
  private stopHasDeliveryAddress(
    customerAddress: Prisma.JsonValue | null | undefined,
    orderSnapshot: Prisma.JsonValue | null | undefined,
    liveAddress?: Prisma.JsonValue | Record<string, unknown> | null,
  ): boolean {
    return (
      this.jsonAddressHasLine(customerAddress) ||
      this.jsonAddressHasLine(orderSnapshot) ||
      this.jsonAddressHasLine(liveAddress as Prisma.JsonValue)
    );
  }

  /** True when a JSON address blob carries a non-empty address line. */
  private jsonAddressHasLine(value: Prisma.JsonValue | null | undefined): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const a = value as Record<string, unknown>;
    const line1 = a.address_line1 ?? a.line1 ?? a.address;
    return typeof line1 === 'string' && line1.trim().length > 0;
  }

  /**
   * Transition the linked dispatch_note → 'delivered' inside the settle
   * transaction, mirroring the canonical `DispatchNoteFlowService.deliver`
   * field writes (delivered_by_user_id, delivered_at, actual_delivery_date).
   *
   * Idempotent: if the note is already past 'confirmed'
   * (delivered/invoiced/voided) it is a no-op and returns `null` so the caller
   * does NOT re-emit the `dispatch_note.delivered` event. A note still in
   * 'draft' is confirmed-on-the-fly (sets confirmed_at/confirmed_by_user_id)
   * to honor the VALID_TRANSITIONS contract (draft → ... → delivered).
   *
   * Returns the post-commit event payload (or null), so the caller can emit
   * `dispatch_note.delivered` AFTER the transaction commits — the listener
   * re-reads the note and must see status:'delivered' already persisted before
   * it fires the inventory primitive.
   *
   * Second emitter of `dispatch_note.delivered` (origin 'route_settle'). Unlike
   * the post-sale path, settling a route stop does NOT auto-print the dispatch
   * ticket and `print_dispatch_ticket_auto_on_postventa` does not apply here
   * (QUI-750, see DispatchNoteDeliveredEvent).
   */
  private async markDispatchNoteDeliveredInTx(
    tx: Prisma.TransactionClient,
    note: {
      id: number;
      dispatch_number: string;
      status: string;
      sales_order_id: number | null;
      order_id: number | null;
    },
    store_id: number,
    user_id: number | undefined,
  ): Promise<DeliveredNotePayload | null> {
    // Terminal / already-delivered states: no re-transition, no re-emit.
    if (
      note.status === 'delivered' ||
      note.status === 'invoiced' ||
      note.status === 'voided'
    ) {
      return null;
    }

    await tx.dispatch_notes.update({
      where: { id: note.id },
      data: {
        status: 'delivered',
        delivered_by_user_id: user_id,
        delivered_at: new Date(),
        actual_delivery_date: new Date(),
        updated_at: new Date(),
        // A note still in 'draft' must be confirmed-on-the-fly so the
        // draft → confirmed → delivered invariant holds end-to-end.
        ...(note.status === 'draft'
          ? { confirmed_at: new Date(), confirmed_by_user_id: user_id }
          : {}),
      },
    });

    return {
      dispatch_note_id: note.id,
      dispatch_number: note.dispatch_number,
      store_id,
      sales_order_id: note.sales_order_id,
      order_id: note.order_id,
      origin: 'route_settle',
    };
  }

  /**
   * Confirm-on-the-fly every dispatch_note still in 'draft' among `notes`,
   * INSIDE the given transaction, mirroring the exact field writes `dispatch()`
   * performed inline (status → 'confirmed', confirmed_by_user_id, confirmed_at,
   * updated_at). Notes already past 'draft' are skipped (idempotent).
   *
   * Returns the list of `dispatch_note.confirmed` payloads that MUST be emitted
   * AFTER the transaction commits via {@link emitConfirmedNotes} — the
   * reservation listener (`handleConfirmed`) re-reads the note and must see the
   * persisted 'confirmed' status before it fires the stock-reservation
   * primitive. This method deliberately does NOT reserve stock itself: the
   * `dispatch_note.confirmed` event is the single source of that side effect.
   */
  async confirmDraftNotesInTx(
    tx: Prisma.TransactionClient,
    notes: ReadonlyArray<ConfirmableNote>,
    user_id: number | undefined,
    store_id: number,
  ): Promise<ConfirmedNotePayload[]> {
    const payloads: ConfirmedNotePayload[] = [];
    const drafts = notes.filter((note) => note.status === 'draft');
    const served_orders = new Set<number>();
    for (const note of drafts) {
      // Los borradores de una orden entregan sus platos a la vez: uno repartido
      // entre dos remisiones de esta planilla sale completo.
      let kitchen_ticket_ids: number[] = [];
      if (note.order_id == null || !served_orders.has(note.order_id)) {
        const together = drafts
          .filter((other) => note.order_id != null && other.order_id === note.order_id && other.id !== note.id)
          .map((other) => other.id);
        kitchen_ticket_ids = await this.dispatchNoteFlow.deliverDraftDishesInTx(tx, {
          id: note.id,
          order_id: note.order_id,
          store_id,
          ...(together.length > 0 && { together }),
        });
        if (note.order_id != null) served_orders.add(note.order_id);
      }
      await tx.dispatch_notes.update({
        where: { id: note.id },
        data: {
          status: 'confirmed',
          confirmed_by_user_id: user_id,
          confirmed_at: new Date(),
          updated_at: new Date(),
        },
      });
      payloads.push({
        dispatch_note_id: note.id,
        dispatch_number: note.dispatch_number,
        store_id,
        sales_order_id: note.sales_order_id,
        order_id: note.order_id,
        kitchen_ticket_ids,
        annexed: note.reason === 'replacement_shipment' && note.related_dispatch_id != null,
      });
    }
    return payloads;
  }

  /**
   * Emit one `dispatch_note.confirmed` per payload. MUST be called AFTER the
   * transaction that produced them commits, so the reservation listener sees the
   * note's 'confirmed' status already persisted. No-op for an empty list.
   */
  emitConfirmedNotes(payloads: ReadonlyArray<ConfirmedNotePayload>): void {
    for (const { kitchen_ticket_ids, annexed: _annexed, ...payload } of payloads) {
      this.eventEmitter.emit('dispatch_note.confirmed', payload);
      this.announceKitchen(kitchen_ticket_ids);
    }
  }

  private announceKitchen(ticket_ids: number[] | undefined): void {
    if (ticket_ids?.length) void this.dispatchNoteFlow.announceKitchen(ticket_ids);
  }

  /**
   * Confirms the drafts of `notes` that may be confirmed without asking. The
   * ones whose serials are missing stay in draft: they are asked for when the
   * route leaves. With `serials` (a route already on the road) they are bound
   * now, or `SERIAL_REQUIRED_001` says which ones are missing.
   */
  async confirmPlannedNotesInTx(
    tx: Prisma.TransactionClient,
    notes: ReadonlyArray<ConfirmableNote & SerialNote>,
    user_id: number | undefined,
    store_id: number,
    serials?: { item_serials?: ConfirmDispatchNoteItemSerialsDto[] },
  ): Promise<ConfirmedNotePayload[]> {
    const missing = await findMissingSerialLines(
      tx,
      notes.map((dispatch_note) => ({ status: 'pending', dispatch_note })),
      'leaving',
    );
    if (serials) {
      await assignMissingSerials(
        tx,
        this.dispatchNoteFlow,
        missing,
        serials.item_serials,
      );
    }
    const waiting = new Set(serials ? [] : missing.map((l) => l.dispatch_note_id));
    return this.confirmDraftNotesInTx(
      tx,
      notes.filter((note) => !waiting.has(note.id)),
      user_id,
      store_id,
    );
  }

  /**
   * Transition a route: draft → dispatched.
   * Locks the stops (no more add/remove) and sets dispatch_started_at.
   */
  async dispatch(
    id: number,
    opts?: ExpectedDriverOpts,
    item_serials?: ConfirmDispatchNoteItemSerialsDto[],
  ) {
    const store_id = this.getStoreId();
    const user_id = RequestContextService.getContext()?.user_id;
    const route = await this.getRoute(id, store_id);

    if (route.status !== 'draft') {
      throw new BadRequestException(
        `Solo se puede despachar una ruta en estado 'draft' (actual: '${route.status}')`,
      );
    }
    if (route.stops.length === 0) {
      throw new BadRequestException('La ruta no tiene paradas');
    }

    // Conductor obligatorio al despachar (regla del plan: si interno, driver_user_id;
    // si externo, external_driver_name + external_driver_id_number).
    if (route.is_primary_driver_external) {
      if (!route.external_driver_name || !route.external_driver_id_number) {
        throw new BadRequestException(
          'Conductor externo requiere nombre y cédula antes de despachar',
        );
      }
    } else if (!route.driver_user_id) {
      throw new BadRequestException(
        'Conductor interno requiere driver_user_id antes de despachar',
      );
    }

    // D2: any user with the dispatch permission (controller guard) may
    // dispatch, not only the responsible. When someone else dispatches, the
    // responsible's journey is tracked only after they sync their location
    // (see RouteTrackingService.getTracking `is_responsible_linked`).

    // Per-stop delivery-address gate (defense in depth): sub-task 2 already
    // blocks createFromOrder/createFromSalesOrder when the order has no address,
    // but legacy remisiones (created before this rule) may still lack one. We
    // require every stop to carry a delivery address (customer_address snapshot
    // or the order's shipping_address_snapshot fallback) before dispatching.
    const stopsWithoutAddress = route.stops.filter(
      (stop) =>
        !this.stopHasDeliveryAddress(
          stop.dispatch_note?.customer_address,
          stop.dispatch_note?.order?.shipping_address_snapshot,
          stop.dispatch_note?.order
            ?.addresses_orders_shipping_address_idToaddresses,
        ),
    );
    if (stopsWithoutAddress.length > 0) {
      const numbers = stopsWithoutAddress
        .map((s) => s.dispatch_note?.dispatch_number || `#${s.dispatch_note_id}`)
        .join(', ');
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_STOP_NO_ADDRESS,
        `Las siguientes remisiones no tienen dirección de entrega: ${numbers}`,
        { dispatch_numbers: numbers },
      );
    }

    // Accumulate confirm-on-dispatch payloads so we can emit
    // `dispatch_note.confirmed` AFTER the transaction commits (the reservation
    // listener re-reads the note and must see status:'confirmed' persisted).
    let confirmedEventPayloads: ConfirmedNotePayload[] = [];

    const updated = await this.prisma.$transaction(async (tx) => {
      await assertExpectedDriverInTx(tx, id, store_id, opts);
      // Two taps at once would bind the serials twice: the second one waits here
      // and finds the route already out.
      if (stopsNeedSerials(route.stops)) {
        const [locked] = await tx.$queryRaw<{ status: string }[]>`
          SELECT status FROM dispatch_routes
          WHERE id = ${id} AND store_id = ${store_id}
          FOR UPDATE
        `;
        if (locked?.status !== 'draft') {
          throw new BadRequestException(
            `Solo se puede despachar una ruta en estado 'draft' (actual: '${locked?.status}')`,
          );
        }
      }
      const updated_route = await tx.dispatch_routes.update({
        where: { id },
        data: {
          status: 'dispatched',
          dispatch_started_at: new Date(),
          dispatched_by_user_id: user_id,
          updated_at: new Date(),
        },
        include: ROUTE_INCLUDE,
      });

      // Reserve-invariant: every DISPATCHED remisión must be at least
      // 'confirmed' so its stock reservation exists (handleConfirmed reserves
      // only standalone notes). This makes the anti double-deduction gate
      // consistent: by the time a stop settles to 'delivered', the note has a
      // reservation to consume. If all notes already arrive confirmed, no-op.
      // Reuses the SAME mechanism as route create/addStops.
      // Units with serial never leave without saying which ones they are.
      // Una parada liberada ya no va en esta ruta: su remisión sigue como estaba.
      const leaving = updated_route.stops.filter(isActiveStop);
      await assignMissingSerials(
        tx,
        this.dispatchNoteFlow,
        await findMissingSerialLines(tx, leaving, 'leaving'),
        item_serials,
      );
      const notes: ConfirmableNote[] = leaving
        .map((stop) => stop.dispatch_note)
        .filter((note): note is NonNullable<typeof note> => !!note);
      confirmedEventPayloads = await this.confirmDraftNotesInTx(
        tx,
        notes,
        user_id,
        store_id,
      );

      return updated_route;
    });

    // Post-commit: emit one `dispatch_note.confirmed` per note confirmed above
    // so the reservation listener sees the persisted 'confirmed' status.
    this.emitConfirmedNotes(confirmedEventPayloads);

    this.eventEmitter.emit('dispatch_route.dispatched', {
      route_id: id,
      route_number: updated.route_number,
      store_id,
      user_id,
      stops_count: updated.stops.length,
    });
    emitCarrierRouteUpdated(this.eventEmitter, store_id, updated, 'dispatched');

    // COD: reconcile each linked order's state from the dispatch AFTER the
    // transaction commits (the reconciler re-reads the persisted route/note
    // state). The route is now `dispatched` (OPEN) holding confirmed notes, so
    // the reconciler derives `processing → shipped` and caps there. Single
    // source of truth: no direct `orders.state` write from the route.
    await this.reconcileOrdersOnRoad(updated.stops, store_id);

    this.logger.log(`Planilla #${id} despachada con ${updated.stops.length} paradas`);
    return {
      ...this.withDerivedStopPrepaid(updated),
      confirmed_dispatch_notes: confirmedOrderNotes(confirmedEventPayloads),
    };
  }

  /**
   * Mark a stop as in_progress (start settling in the field).
   */
  async startStop(id: number, stopId: number, opts?: ExpectedDriverOpts) {
    const store_id = this.getStoreId();
    const route = await this.getRoute(id, store_id);
    const stop = await this.prisma.dispatch_route_stops.findFirst({
      where: { id: stopId, route_id: id },
    });
    if (!stop) throw new NotFoundException(`Parada #${stopId} no encontrada`);
    if (!['dispatched', 'in_transit'].includes(route.status)) {
      throw new BadRequestException(
        `No se puede iniciar liquidación en ruta en estado '${route.status}'`,
      );
    }
    if (stop.status !== 'pending') {
      throw new BadRequestException(
        `La parada está en estado '${stop.status}', solo se puede iniciar desde 'pending'`,
      );
    }

    // Auto-transition route to in_transit on first start
    const route_update =
      route.status === 'dispatched'
        ? { status: 'in_transit' as const, updated_at: new Date() }
        : { updated_at: new Date() };

    const started = await this.prisma.$transaction(async (tx) => {
      await assertExpectedDriverInTx(tx, id, store_id, opts);
      const updated_stop = await tx.dispatch_route_stops.update({
        where: { id: stopId },
        data: { status: 'in_progress', updated_at: new Date() },
      });
      await tx.dispatch_routes.update({
        where: { id },
        data: route_update,
      });
      await tx.dispatch_route_stop_history.create({
        data: {
          stop_id: stopId,
          action: 'start',
          from_status: 'pending',
          to_status: 'in_progress',
        },
      });
      return updated_stop;
    });
    // Post-commit, like settle/release: notify the assigned carrier.
    emitCarrierRouteUpdated(this.eventEmitter, store_id, route, 'stop_updated');
    return started;
  }

  /**
   * Settle a stop with result + amounts.
   * Emits payment / credit / refund / withholding events via CashSettlementService.
   *
   * Three phases (shared with {@link settleStopsAtomically}):
   *   1. `prepareSettle`   — reads + every business validation, NO writes.
   *   2. `applySettleInTx` — the writes, inside the caller's transaction.
   *   3. `emitSettleSideEffects` — post-commit events (cash/AR/inventory).
   */
  async settleStop(
    id: number,
    stopId: number,
    dto: SettleStopDto,
    opts?: ExpectedDriverOpts,
  ) {
    const store_id = this.getStoreId();
    const user_id = RequestContextService.getContext()?.user_id;
    const route = await this.getRoute(id, store_id);
    const prepared = await this.prepareSettle(route, stopId, dto, store_id, user_id);
    if (prepared.kind === 'idempotent') return prepared.stop;

    const applied = await this.prisma.$transaction(async (tx) => {
      await assertExpectedDriverInTx(tx, id, store_id, opts);
      return this.applySettleInTx(tx, prepared);
    });
    this.announceKitchen(applied.kitchen_ticket_ids);
    await this.emitSettleSideEffects(prepared, applied.deliveredEventPayload);
    emitCarrierRouteUpdated(this.eventEmitter, store_id, route, 'stop_updated');
    const collected_order_id = this.collectedOrderId(prepared);
    return collected_order_id == null
      ? applied.updated_stop
      : { ...applied.updated_stop, collected_order_id };
  }

  /**
   * Orden en la que la parada registra dinero recibido (no la retención sola):
   * con ella la pantalla saca el ticket de venta.
   */
  private collectedOrderId(plan: PreparedStopSettle): number | null {
    const order_id = plan.stop.dispatch_note.order_id;
    return plan.paymentInput && plan.paymentInput.amount > 0 && order_id != null
      ? order_id
      : null;
  }

  /**
   * Validate a settle WITHOUT writing anything. Throws the same errors the
   * settle always threw (status gate, partial disabled, withholding agent,
   * collection mismatch, prepaid with collection). Returns either the
   * idempotent answer (stop already delivered and asked delivered again) or a
   * plan that {@link applySettleInTx} writes inside a transaction.
   */
  private async prepareSettle(
    route: { id: number; status: string },
    stopId: number,
    dto: SettleStopDto,
    store_id: number,
    user_id: number | undefined,
    /** Stop already read with at least {@link SETTLE_STOP_INCLUDE}. */
    preloaded?: SettleStopRecord,
  ): Promise<PreparedSettleResult> {
    const id = route.id;
    const stop =
      preloaded ??
      (await this.prisma.dispatch_route_stops.findFirst({
        where: { id: stopId, route_id: id },
        include: SETTLE_STOP_INCLUDE,
      }));
    if (!stop) throw new NotFoundException(`Parada #${stopId} no encontrada`);
    if (!['dispatched', 'in_transit'].includes(route.status)) {
      throw new BadRequestException(
        `No se puede liquidar una parada en ruta en estado '${route.status}'`,
      );
    }

    // Retry / double submit of an already delivered stop: idempotent answer
    // with the persisted stop. No second payment, no events, no error.
    if (
      (stop.status === 'delivered' && dto.result === 'delivered') ||
      (stop.status === 'partial' && dto.result === 'partial')
    ) {
      this.logger.log(
        `Parada #${stopId} ya entregada: reintento ignorado (idempotente)`,
      );
      return { kind: 'idempotent', stop };
    }

    if (
      stop.status === 'released' ||
      stop.status === 'delivered' ||
      stop.status === 'partial'
    ) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_STOP_ALREADY_SETTLED,
        `La parada ya está '${stop.status}'`,
      );
    }

    // QUI-1130: a rejected stop no longer reserves its remisión, so the note
    // may already sit on an active stop of another planilla. Re-settling the
    // rejected stop as delivered would put two active stops on one remisión
    // (the partial unique index rejects it with a 500) and deliver it twice.
    if (stop.status === 'rejected' && isActiveStop({ status: dto.result })) {
      const other_active = await this.prisma.dispatch_route_stops.findFirst({
        where: {
          dispatch_note_id: stop.dispatch_note_id,
          id: { not: stop.id },
          ...activeStopWhere(),
        },
        select: { route: { select: { route_number: true } } },
      });
      if (other_active) {
        throw new VendixHttpException(
          ErrorCodes.DSP_ROUTE_STOP_CONFLICT_001,
          `La remisión ya está en la planilla ${other_active.route.route_number}. Libérala allí antes de cambiar el resultado de esta parada.`,
          { stop_id: stop.id, reason: 'note_replanned_after_rejection' },
        );
      }
    }

    // QUI-1127: 'partial' (entrega parcial) is accepted. Its items are
    // validated below (after the prepaid derivation); `partial_items` with any
    // other result is a 400 here, before any other rule.
    if (dto.result !== 'partial' && dto.partial_items?.length) {
      throw this.partialInvalid(
        'partial_items solo se envía con result "partial" (entrega parcial).',
      );
    }

    // DERIVED prepaid for this stop from the live note/order payment state.
    // Never trust the persisted (frozen) stop.is_prepaid for the COD logic.
    const stopIsPrepaid = deriveStopIsPrepaid(stop);
    // QUI-1127 fase 2 — a stop that owes nothing (a $0 replacement remisión:
    // no order, no invoice, grand_total 0) is treated like a prepaid one for
    // the withholding guard and the partial collection choice: there is no
    // payment to withhold from nor a value to split. Only a $0 note reaches
    // here as non-prepaid with nothing pending.
    const stopOwesNothing = stopIsPrepaid || derivePendingAmount(stop) <= 0;

    // Withholding-agent guard: if the customer is a retenedor, the operator
    // must register the breakdown (retefuente / reteiva / reteica) and the
    // withholding_amount must match the sum of the breakdown. The frontend
    // also enforces this in the settle modal but the backend is the source
    // of truth — a retenedor with no withholding line item would leave the
    // fiscal accounting unbalanced.
    //
    // NO aplica a una parada prepagada: la retención se practica sobre el pago,
    // y ese pago ya ocurrió fuera de la ruta (con su propia retención, si la
    // hubo). Exigir aquí un desglose sería exigir recaudo sobre una orden
    // saldada — el modal de liquidación ya oculta los campos cuando la parada
    // es prepaga (`isWithholdingAgent() && !isPrepaid()`), así que sin esta
    // condición el backend rechazaba con 400 lo que la UI dejaba confirmar.
    const isWithholdingAgent = !!stop.dispatch_note.customer?.is_withholding_agent;
    const withholdingAmount = Number(dto.withholding_amount || 0);
    const breakdown = dto.withholding_breakdown as
      | { retefuente?: number; reteiva?: number; reteica?: number }
      | undefined;
    const breakdownSum =
      Number(breakdown?.retefuente || 0) +
      Number(breakdown?.reteiva || 0) +
      Number(breakdown?.reteica || 0);
    if (
      isWithholdingAgent &&
      (dto.result === 'delivered' || dto.result === 'partial') &&
      !stopOwesNothing
    ) {
      if (withholdingAmount <= 0 || !breakdown || breakdownSum <= 0) {
        throw new BadRequestException(
          `El cliente es agente retenedor: la liquidación requiere un desglose de retención (retefuente / reteiva / reteica) con suma > 0.`,
        );
      }
      // Allow a 1-cent rounding tolerance on the breakdown sum vs the
      // declared withholding_amount.
      // F-222: MISMO umbral que el `> 0.01` original (tolera 1 centavo), pero
      // medido en centavos enteros: `>= 2` ¢. Ver ADR-16.
      if (differsByAtLeastCents(breakdownSum, withholdingAmount, 2)) {
        throw new BadRequestException(
          `El desglose de retención (${breakdownSum}) no coincide con el monto retenido (${withholdingAmount}).`,
        );
      }
    }

    // Validate amounts
    const net = Number(stop.dispatch_note.grand_total);
    dto = this.normalizePaymentBreakdown(dto);
    const collected = Number(dto.collected_amount || 0);
    const withholding = Number(dto.withholding_amount || 0);
    const anticipo = Number(dto.anticipo_amount || 0);
    const change = Number(dto.change_amount || 0);
    const total_paid = collected + anticipo;
    // What is REALLY still owed on this stop at settle time (live order
    // balance capped by the remisión total; 0 when the order is already paid).
    const pendingAmount = derivePendingAmount(stop);
    const toCents = (value: number) => Math.round(value * 100);

    // QUI-1127: validate the undelivered lines and value the return.
    const partial =
      dto.result === 'partial'
        ? await this.withReturnedSerials(
            this.preparePartial(dto, stop, stopOwesNothing),
            dto,
          )
        : null;

    // Ya pagada: no se cobra NADA sobre ella, sea cual sea el resultado
    // (entregada, rechazada o liberada). Un recaudo o una retención > 0 se
    // rechaza: nada de pagos extra silenciosos ni de cobrar dos veces.
    if (stopIsPrepaid && toCents(total_paid + withholding) > 0) {
      // Datáfono pendiente: la orden NO está pagada, pero su cobro se registra
      // en la orden (confirma el pago pendiente), nunca como recaudo de ruta.
      const cardDue = resolveNoteCardTerminalDue(stop.dispatch_note);
      if (cardDue > 0) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_ROUTE_STOP_CARD_TERMINAL_DUE,
          `Esta orden se cobra con datáfono (faltan ${cardDue}): registra el cobro con «Registrar pago» en la orden y deja el recaudo de la ruta en 0.`,
        );
      }
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_STOP_ALREADY_PAID,
        dto.result === 'delivered' || dto.result === 'partial'
          ? `Esta orden ya está pagada: no hay nada que recaudar (recibiste ${total_paid + withholding}). Entrégala con recaudo 0.`
          : `Esta orden ya está pagada: no se registra cobro sobre ella (recibiste ${total_paid + withholding}).`,
      );
    }

    // QUI-1376 — lo que no se entrega no se cobra: un rechazo o una liberación
    // con dinero creaba un pago que el cierre de caja nunca recibía.
    if (
      dto.result !== 'delivered' &&
      dto.result !== 'partial' &&
      toCents(total_paid + withholding) > 0
    ) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_COLLECTION_MISMATCH,
        'Esta remisión no se entregó: deja el recaudo en 0. Si el cliente recibió algo, usa «Entrega parcial».',
      );
    }

    // QUI-1361 — una venta a crédito cancelada o reembolsada conserva su saldo en
    // la orden, pero ya no se cobra: nada de recaudo en la ruta.
    const linkedOrder = stop.dispatch_note.order as LinkedOrderRef;
    if (
      !stopOwesNothing &&
      (toCents(total_paid + withholding) > 0 ||
        ((dto.result === 'delivered' || dto.result === 'partial') &&
          linkedOrder?.credit_type !== 'installments'))
    ) {
      assertCreditSaleTakesPayments(linkedOrder, CLOSED_CREDIT_STOP_MESSAGE);
    }

    if (dto.result === 'delivered' || dto.result === 'partial') {
      // QUI-1127: what must be collected. 'delivered' (and a partial that
      // collects the whole order, mode 'full') owes the live pending amount; a
      // partial 'delivered_only' owes it minus the value of the undelivered
      // lines. Every rule below is shared verbatim with 'delivered'.
      const expectedAmount =
        partial?.collection_mode === 'delivered_only'
          ? Math.max(
              0,
              Math.round((pendingAmount - partial.undelivered_amount) * 100) /
                100,
            )
          : pendingAmount;
      // El cobro debe cubrir lo que realmente se debe (saldo vivo de la orden)
      // — salvo que la parada esté prepagada, en cuyo caso el dinero ya entró
      // antes del despacho y exigir recaudo aquí lo cobraría dos veces.
      // `stopIsPrepaid` es DERIVADO del saldo vivo de la orden (ver
      // `resolveIsPrepaid`), no de la bandera congelada de la remisión.
      //
      // Excepción: una orden a crédito (payment_form '2') con plan de cuotas
      // (credit_type 'installments') se entrega con cualquier recaudo (incluso
      // 0): lo cobrado abona las cuotas/CxC y el saldo sigue en cartera.
      // Contra entrega y crédito libre (credit_type 'free' o null) exigen el
      // saldo completo. La comparación es en centavos enteros.
      const orderRef = stop.dispatch_note.order as
        | { payment_form?: string | null; credit_type?: string | null }
        | null
        | undefined;
      const isInstallmentsCredit =
        orderRef?.payment_form === '2' && orderRef?.credit_type === 'installments';
      // `change_amount` (vuelto) es solo informativo: se guarda y suma en los
      // totales de la ruta, pero NO se descuenta de `collected_amount` (lo
      // recaudado es lo que se aplica a la orden). La exactitud se mide sobre
      // recaudo + anticipo + retención.
      const settledCents = toCents(total_paid + withholding);
      const pendingCents = toCents(expectedAmount);
      if (!stopIsPrepaid && !isInstallmentsCredit && settledCents !== pendingCents) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_ROUTE_COLLECTION_MISMATCH,
          settledCents < pendingCents
            ? `Para entregar una orden contra entrega o a crédito libre el recaudo debe cubrir el saldo pendiente: recaudo + anticipo + retención (${total_paid + withholding}) es menor que lo que se debe (${expectedAmount}). Solo el crédito por cuotas permite entregar con saldo.`
            : `El recaudo + anticipo + retención (${total_paid + withholding}) supera el saldo pendiente (${expectedAmount}). Recauda exactamente el saldo pendiente.`,
        );
      }
      if (!stopIsPrepaid && isInstallmentsCredit && settledCents > pendingCents) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_ROUTE_COLLECTION_MISMATCH,
          `El recaudo + anticipo + retención (${total_paid + withholding}) supera el saldo pendiente (${expectedAmount}).`,
        );
      }
    }

    // Contra entrega y crédito libre: el pago es total o no hay entrega. El
    // crédito por cuotas puede entregarse con saldo, pero la entrega sigue
    // siendo `delivered` (la entrega parcial es `partial`, QUI-1127). La liquidación NO
    // escribe `credit_amount` — la columna existe con `@default(0)` y toda fila
    // nueva queda en 0. `anticipo_amount` deja de funcionar como pago parcial.
    // Las columnas y los valores `partial` de los enums se conservan en el
    // schema (quitarlos sería una migración destructiva) y solo sobreviven en
    // los caminos de LECTURA, para no volver no-terminales las paradas
    // liquidadas antes de esta regla. Ver `SETTLED_RESULTS` en route-stop-calc.

    // A collection is also registered when only the customer's withholding
    // settles the balance (collected 0, W > 0): without it the order kept owing.
    const paymentInput: PaymentReceivedInput | null = !stopIsPrepaid &&
      (collected > 0 || anticipo > 0 || withholding > 0)
      ? {
          store_id,
          organization_id: undefined,
          route_id: id,
          stop_id: stopId,
          dispatch_note_id: stop.dispatch_note_id,
          customer_id: stop.dispatch_note.customer_id,
          sales_order_id: stop.dispatch_note.sales_order_id,
          amount: collected + anticipo,
          payment_method: dto.payment_method || 'cash',
          user_id,
          withholding_breakdown: dto.withholding_breakdown,
        }
      : null;
    // D8: el recaudo en ruta NO exige ni registra caja. El movimiento de caja
    // se asienta al cerrar la planilla (`close` → recordRouteCloseMovements).

    return {
      kind: 'settle',
      route_id: id,
      stop_id: stopId,
      store_id,
      user_id,
      dto,
      stop,
      from_status: stop.status,
      stopIsPrepaid,
      net,
      collected,
      anticipo,
      change,
      withholding,
      paymentInput,
      partial,
    };
  }

  /**
   * Recaudo combinado: las partes suman lo recaudado. Con un solo medio queda
   * como un cobro normal de ese medio.
   */
  private normalizePaymentBreakdown(dto: SettleStopDto): SettleStopDto {
    const { payment_breakdown, ...rest } = dto;
    if (!payment_breakdown) return dto;
    const lines = breakdownLines(payment_breakdown);
    if (lines.length === 0) return rest;
    if (lines.length === 1) return { ...rest, payment_method: lines[0].method };
    const cents = (value: unknown) => Math.round(Number(value || 0) * 100);
    const total = lines.reduce((sum, line) => sum + cents(line.amount), 0);
    if (total !== cents(dto.collected_amount) || cents(dto.anticipo_amount) > 0) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_COLLECTION_MISMATCH,
        `Lo recibido por cada medio de pago (${total / 100}) debe sumar el recaudo (${
          cents(dto.collected_amount) / 100 + cents(dto.anticipo_amount) / 100
        }).`,
      );
    }
    return {
      ...rest,
      payment_method: MIXED_PAYMENT_METHOD,
      payment_breakdown: Object.fromEntries(
        lines.map((line) => [line.method, line.amount]),
      ),
    };
  }

  private partialInvalid(message: string, details?: Record<string, unknown>) {
    return new VendixHttpException(
      ErrorCodes.DISPATCH_ROUTE_PARTIAL_INVALID,
      message,
      details,
    );
  }

  /**
   * Validate the undelivered lines of a partial delivery and value them
   * (QUI-1127). Pure: no writes. Rules (all 400 `DISPATCH_ROUTE_PARTIAL_INVALID`):
   * at least one item, no duplicates, items of THIS stop's remisión, quantity
   * within the dispatched one, not everything undelivered (that is a rejection),
   * a reason to discard, and a collection mode unless the stop is prepaid.
   */
  private preparePartial(
    dto: SettleStopDto,
    stop: SettleStopRecord,
    stopIsPrepaid: boolean,
  ): PartialSettlePlan {
    const items = dto.partial_items ?? [];
    if (items.length === 0) {
      throw this.partialInvalid(
        'Una entrega parcial requiere indicar al menos un ítem no entregado.',
      );
    }
    const noteItems: Array<{
      id: number;
      product_id: number;
      product_variant_id: number | null;
      location_id: number | null;
      lot_serial?: string | null;
      sales_order_item_id?: number | null;
      ordered_quantity: number | null;
      dispatched_quantity: number;
      unit_price: unknown;
      discount_amount: unknown;
      tax_amount: unknown;
      total_price: unknown;
    }> = stop.dispatch_note?.dispatch_note_items ?? [];
    const byId = new Map(noteItems.map((it) => [it.id, it]));

    const seen = new Set<number>();
    const lines: PartialReturnLine[] = [];
    let undeliveredCents = 0;
    for (const item of items) {
      if (seen.has(item.dispatch_note_item_id)) {
        throw this.partialInvalid(
          `El ítem #${item.dispatch_note_item_id} viene repetido en la entrega parcial.`,
        );
      }
      seen.add(item.dispatch_note_item_id);
      const line = byId.get(item.dispatch_note_item_id);
      if (!line) {
        throw this.partialInvalid(
          `El ítem #${item.dispatch_note_item_id} no pertenece a la remisión de esta parada.`,
        );
      }
      const dispatched = Number(line.dispatched_quantity);
      const qty = Number(item.undelivered_quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        throw this.partialInvalid(
          `La cantidad no entregada del ítem #${line.id} debe ser un entero mayor a 0.`,
        );
      }
      if (qty > dispatched) {
        throw this.partialInvalid(
          `La cantidad no entregada del ítem #${line.id} (${qty}) supera la cantidad despachada (${dispatched}).`,
        );
      }
      const disposition_reason = item.disposition_reason?.trim();
      if (item.disposition === 'discard' && !disposition_reason) {
        throw this.partialInvalid(
          `Indica el motivo para desechar el ítem #${line.id}.`,
        );
      }
      const unit_price = Number(line.unit_price ?? 0);
      const discount = Number(line.discount_amount ?? 0);
      const tax = Number(line.tax_amount ?? 0);
      const ratio = qty / dispatched;
      const backCents = undeliveredLineCents(line, qty);
      undeliveredCents += backCents;
      const discountBack = Math.round(discount * ratio * 100) / 100;
      let taxBack = Math.round(tax * ratio * 100) / 100;
      // Sold by weight, volume or dozen: the price is not the one of a dispatched
      // unit, so the line is worth its part of the remisión.
      const line_base =
        scaledNoteLineBase({ ...line, quantity: dispatched }) != null
          ? Math.round(backCents + (discountBack - taxBack) * 100) / 100
          : undefined;
      // The rounding cent goes to the tax, so the return note is worth exactly
      // what stops being collected.
      const drift =
        backCents -
        Math.round((unit_price * qty - discountBack + taxBack) * 100);
      if (line_base === undefined && tax > 0 && Math.abs(drift) <= 2) {
        taxBack = Math.max(Math.round(taxBack * 100) + drift, 0) / 100;
      }
      lines.push({
        dispatch_note_item_id: line.id,
        product_id: line.product_id,
        product_variant_id: line.product_variant_id,
        location_id: line.location_id,
        lot_serial: line.lot_serial ?? null,
        sales_order_item_id: line.sales_order_item_id ?? null,
        ordered_quantity: qty,
        undelivered_quantity: qty,
        unit_price,
        discount_amount: discountBack,
        tax_amount: taxBack,
        ...(line_base !== undefined ? { line_base } : {}),
        reason: item.reason,
        reason_note: item.reason_note?.trim() || undefined,
        disposition: item.disposition,
        disposition_reason,
      });
    }

    // Everything undelivered is a rejection, not a partial delivery.
    const allUndelivered =
      noteItems.length > 0 &&
      noteItems.every((it) => {
        const l = lines.find((x) => x.dispatch_note_item_id === it.id);
        return !!l && l.undelivered_quantity === Number(it.dispatched_quantity);
      });
    if (allUndelivered) {
      throw this.partialInvalid(
        'No se entregó ningún ítem: marca la parada como rechazada en lugar de entrega parcial.',
      );
    }

    // A prepaid stop owes nothing: the collection choice is moot ('full').
    // Not so with a pending datáfono payment: nobody has paid yet, so what came
    // back is not charged. A credit sale keeps its whole debt.
    const from_card =
      stopIsPrepaid &&
      stop.dispatch_note?.order?.payment_form !== '2' &&
      resolveNoteCardTerminalDue(stop.dispatch_note) > 0;
    let collection_mode = dto.partial_collection_mode;
    if (stopIsPrepaid) {
      collection_mode = from_card ? 'delivered_only' : 'full';
    } else if (!collection_mode) {
      throw this.partialInvalid(
        'Elige el recaudo de la entrega parcial: total de la orden o solo lo entregado.',
      );
    }
    // A credit sale (payment_form '2') already booked the receivable and the
    // revenue for the whole order: 'delivered_only' would lower what is
    // collected while the cartera keeps charging the undelivered value. Until
    // the receivable adjustment exists, credit partials collect the full order
    // (the replacement of phase 2 covers the customer).
    const isCreditOrder =
      (stop.dispatch_note?.order as { payment_form?: string | null } | null | undefined)
        ?.payment_form === '2';
    if (!stopIsPrepaid && isCreditOrder && collection_mode === 'delivered_only') {
      throw this.partialInvalid(
        'En una venta a crédito la entrega parcial recauda el total de la orden: «Recaudar solo lo entregado» no aplica porque la cartera del cliente mantiene la deuda completa.',
      );
    }

    const reasons = lines.map((l) => l.reason);
    const return_reason: dispatch_note_reason_enum = reasons.includes('damaged')
      ? 'defective'
      : reasons.includes('wrong_item')
        ? 'wrong_item'
        : 'cancellation';

    return {
      collection_mode: collection_mode as dispatch_route_partial_collection_enum,
      from_card,
      undelivered_amount: undeliveredCents / 100,
      lines,
      return_reason,
    };
  }

  /**
   * Lines dispatched with serials: which ones come back (QUI-1376). The whole
   * line brings back all of them; part of it needs the user's choice, because
   * nobody else knows which unit the customer kept.
   */
  private async withReturnedSerials(
    partial: PartialSettlePlan,
    dto: SettleStopDto,
  ): Promise<PartialSettlePlan> {
    const links = await this.prisma.sales_document_serials.findMany({
      where: {
        document_item_type: sales_document_item_type_enum.dispatch_note_item,
        document_item_id: {
          in: partial.lines.map((l) => l.dispatch_note_item_id),
        },
      },
      select: {
        document_item_id: true,
        serial_number_id: true,
        serial: {
          select: { serial_number: true, products: { select: { name: true } } },
        },
      },
    });
    if (links.length === 0) return partial;
    return {
      ...partial,
      lines: partial.lines.map((line) => {
        const own = links.filter(
          (link) => link.document_item_id === line.dispatch_note_item_id,
        );
        if (own.length === 0) return line;
        const asked = new Set(
          dto.partial_items?.find(
            (item) => item.dispatch_note_item_id === line.dispatch_note_item_id,
          )?.serial_number_ids ?? [],
        );
        const back =
          line.undelivered_quantity >= own.length
            ? own
            : own.filter((link) => asked.has(link.serial_number_id));
        if (back.length !== Math.min(line.undelivered_quantity, own.length)) {
          throw this.partialInvalid(
            `De «${own[0].serial.products?.name ?? 'un producto'}» vuelve solo una parte y sus unidades tienen serial: hay que elegir cuáles vuelven (${line.undelivered_quantity}).`,
          );
        }
        return {
          ...line,
          serial_ids: back.map((link) => link.serial_number_id),
          lot_serial: back
            .map((link) => link.serial.serial_number)
            .join(', ')
            .slice(0, 100),
        };
      }),
    };
  }

  /**
   * Writes of a prepared settle, inside the caller's transaction. Returns the
   * updated stop and the `dispatch_note.delivered` payload to emit AFTER the
   * transaction commits (`null` ⇒ no transition, no emit).
   */
  private async applySettleInTx(
    tx: Prisma.TransactionClient,
    plan: PreparedStopSettle,
    /** The quick close refreshes the totals ONCE, after its last stop. */
    refreshTotals = true,
  ): Promise<AppliedSettle> {
    const { dto, stop } = plan;
    await this.lockOpenRouteInTx(tx, plan.route_id, plan.store_id);

    // QUI-1361 — con la orden bloqueada: si alguien canceló la venta a crédito
    // mientras se liquidaba la parada, no se registra el recaudo.
    const creditOrder = stop.dispatch_note as {
      order_id?: number | null;
      order?: LinkedOrderRef;
    };
    if (
      plan.paymentInput &&
      creditOrder.order_id != null &&
      creditOrder.order?.payment_form === '2'
    ) {
      const { state } = await lockOrderLifecycle(tx, creditOrder.order_id, plan.store_id);
      assertCreditSaleTakesPayments({ state, payment_form: '2' }, CLOSED_CREDIT_STOP_MESSAGE);
    } else if (plan.paymentInput && creditOrder.order_id != null) {
      await this.assertBalanceStillOwedInTx(tx, plan, creditOrder.order_id);
    }

    // QUI-1127: a partial delivery creates its customer-return remisión in the
    // SAME transaction (and links it to the stop below), so a failure rolls the
    // whole settle back instead of leaving a stop without its return.
    const returnNote = plan.partial
      ? await this.createPartialReturnNoteInTx(tx, plan, plan.partial)
      : null;

    const orderId = (stop.dispatch_note as { order_id?: number | null })
      .order_id;
    if (plan.partial?.from_card && returnNote && orderId != null) {
      const discounted =
        await this.orderFlowService.discountPendingCardPaymentInTx(tx, {
          orderId,
          storeId: plan.store_id,
          stopId: plan.stop_id,
          dispatchNoteId: stop.dispatch_note_id,
          amount: plan.partial.undelivered_amount,
          userId: plan.user_id,
          payload: {
            return_dispatch_note_id: returnNote.id,
            return_dispatch_number: returnNote.dispatch_number,
            route_id: plan.route_id,
          },
        });
      // Paid in the meantime: the goods that came back are already paid.
      if (!(discounted > 0)) {
        plan.partial = { ...plan.partial, collection_mode: 'full' };
      }
    }

    // Conditional write: only if the stop is STILL in the status validated by
    // `prepareSettle`. A concurrent settle (another tab, the manual flow, a
    // repeated stop_id in a batch) leaves count 0 → ALREADY_SETTLED, which
    // aborts the transaction (nothing applied, no second payment).
    const guard = await tx.dispatch_route_stops.updateMany({
      where: {
        id: plan.stop_id,
        route_id: plan.route_id,
        status: plan.from_status,
      },
      data: {
        status: dto.result,
        result: dto.result,
        collected_amount: plan.collected,
        anticipo_amount: plan.anticipo,
        change_amount: plan.change,
        withholding_amount: plan.withholding,
        withholding_breakdown: dto.withholding_breakdown as any,
        payment_method: dto.payment_method,
        ...(dto.payment_breakdown
          ? {
              payment_breakdown: {
                ...dto.payment_breakdown,
              } as Prisma.InputJsonObject,
            }
          : {}),
        notes: dto.notes,
        ...(plan.partial && returnNote
          ? {
              partial_collection_mode: plan.partial.collection_mode,
              undelivered_amount: plan.partial.undelivered_amount,
              return_dispatch_note_id: returnNote.id,
            }
          : {}),
        settled_at: new Date(),
        settled_by_user_id: plan.user_id,
        updated_at: new Date(),
      },
    });
    if (guard.count === 0) this.throwStopChanged(plan.stop_id);

    // QUI-1127: «Recaudar solo lo entregado» — the customer does not owe the
    // undelivered value (it came back on the return), so it leaves the order
    // balance here, atomically with the stop. The route payment applied
    // post-commit then settles the rest and the order can reach `finished`.
    if (
      plan.partial?.collection_mode === 'delivered_only' &&
      returnNote &&
      !plan.stopIsPrepaid &&
      orderId != null &&
      // QUI-1127 fase 2: a $0 replacement annexed to the order owes nothing.
      !(await this.isAnnexedReplacementStop(stop, tx))
    ) {
      await this.orderFlowService.writeOffUndeliveredBalanceInTx(tx, {
        orderId,
        storeId: plan.store_id,
        amount: Math.min(
          plan.partial.undelivered_amount,
          plan.write_off_cap ?? Infinity,
        ),
        userId: plan.user_id,
        payload: {
          dispatch_note_id: stop.dispatch_note_id,
          return_dispatch_note_id: returnNote.id,
          return_dispatch_number: returnNote.dispatch_number,
          route_id: plan.route_id,
          stop_id: plan.stop_id,
        },
      });
    }

    const updated_stop = await tx.dispatch_route_stops.findFirst({
      where: { id: plan.stop_id },
    });

    // Keep parent totals in sync so the detail page reflects live "Recaudado".
    if (refreshTotals) await this.refreshRouteTotals(tx, plan.route_id);

    // NOTE: the linked COD order state is NOT written here. `settleStop`
    // emits `dispatch_note.delivered` post-commit (see emitSettleSideEffects);
    // its listener (`handleDelivered`) drives the single reconciler
    // (`OrderFlowService.reconcileOrderFromDispatch`). This keeps the order
    // state a derived read of the persisted route/note state — no parallel
    // `orders.state` writer lives in the route.

    // Sync the remisión with the route close-out: a stop settled as delivered
    // (pago total) drives its dispatch_note → 'delivered' (idempotent).
    // rejected/released do NOT deliver the note. The event is emitted AFTER
    // the tx commits.
    // QUI-1127: a partial stop also delivered goods, so its remisión is
    // delivered too (stock leaves for the whole note; the return brings back
    // the restocked units).
    let deliveredEventPayload: DeliveredNotePayload | null = null;
    let kitchen_ticket_ids: number[] = [];
    if (dto.result === 'delivered' || dto.result === 'partial') {
      // Una remisión que salió en borrador se confirma aquí: entrega sus platos.
      if (stop.dispatch_note.status === 'draft') {
        kitchen_ticket_ids = await this.dispatchNoteFlow.deliverDraftDishesInTx(tx, {
          id: stop.dispatch_note.id,
          order_id: stop.dispatch_note.order_id ?? null,
          store_id: plan.store_id,
        });
      }
      deliveredEventPayload = await this.markDispatchNoteDeliveredInTx(
        tx,
        stop.dispatch_note as any,
        plan.store_id,
        plan.user_id,
      );
    }

    const history = await tx.dispatch_route_stop_history.create({
      data: {
        stop_id: plan.stop_id,
        action: 'settle',
        from_status: plan.from_status,
        to_status: dto.result,
        // Motivo del rechazo (opcional en el flujo manual; obligatorio en la
        // carga con IA). Mismo campo `reason` que usa la liberación.
        ...(dto.reason ? { reason: dto.reason } : {}),
        metadata: {
          collected_amount: plan.collected,
          anticipo_amount: plan.anticipo,
          change_amount: plan.change,
          withholding_amount: plan.withholding,
          payment_method: dto.payment_method,
          ...(plan.partial && returnNote
            ? {
                partial_collection_mode: plan.partial.collection_mode,
                undelivered_amount: plan.partial.undelivered_amount,
                return_dispatch_note_id: returnNote.id,
              }
            : {}),
          effects: pendingEffects(
            this.settleEffectsInput(plan, deliveredEventPayload),
          ),
        } as Prisma.InputJsonObject,
      },
    });
    plan.history_id = history?.id;

    return {
      updated_stop,
      deliveredEventPayload,
      kitchen_ticket_ids,
    };
  }

  /** What {@link emitSettleSideEffects} needs, to repeat it after a restart. */
  private settleEffectsInput(
    plan: PreparedStopSettle,
    delivered: DeliveredNotePayload | null,
  ): SettleEffectsInput {
    const { stop, dto, partial, paymentInput } = plan;
    return {
      result: dto.result,
      user_id: plan.user_id ?? null,
      dispatch_note_id: stop.dispatch_note_id,
      customer_id: stop.dispatch_note.customer_id,
      sales_order_id: stop.dispatch_note.sales_order_id ?? null,
      order_id: stop.dispatch_note.order_id ?? null,
      prepaid: plan.stopIsPrepaid,
      net: plan.net,
      collected: plan.collected,
      withholding: plan.withholding,
      withholding_breakdown:
        (dto.withholding_breakdown as Record<string, number> | undefined) ?? null,
      payment_breakdown: dto.payment_breakdown
        ? { ...dto.payment_breakdown }
        : null,
      payment: paymentInput
        ? { amount: paymentInput.amount, method: paymentInput.payment_method }
        : null,
      partial: partial
        ? {
            collection_mode: partial.collection_mode,
            undelivered_amount: partial.undelivered_amount,
          }
        : null,
      later_partial_stop_ids: plan.later_partial_stop_ids ?? null,
      delivered,
    };
  }

  /**
   * Create (inside the settle transaction) the customer-return remisión of the
   * undelivered lines: inbound, subtype customer_return, `related_dispatch_id`
   * = the stop's remisión, status `confirmed`, one line per undelivered item
   * with its reason and restock/discard destination. The data mapping is the
   * one `DispatchNotesService.createReturn` uses.
   */
  private async createPartialReturnNoteInTx(
    tx: Prisma.TransactionClient,
    plan: PreparedStopSettle,
    partial: PartialSettlePlan,
  ): Promise<{ id: number; dispatch_number: string }> {
    const note = plan.stop.dispatch_note;
    // One shared location → header (the received listener restocks there);
    // several → null so each line restocks at its own original location.
    const lineLocations = new Set(
      partial.lines
        .map((l) => l.location_id)
        .filter((id): id is number => id != null),
    );
    const restock_location_id =
      lineLocations.size === 1
        ? [...lineLocations][0]
        : lineLocations.size === 0
          ? (note.dispatch_location_id ?? null)
          : null;

    const dispatch_number = await this.dispatchNumberGenerator.generateNextNumber(
      plan.store_id,
      tx,
    );
    const now = new Date();
    const created = await tx.dispatch_notes.create({
      data: {
        ...buildCustomerReturnNoteData({
          store_id: plan.store_id,
          dispatch_number,
          status: dispatch_note_status_enum.confirmed,
          reason: partial.return_reason,
          customer_id: note.customer_id,
          customer_name: note.customer_name ?? null,
          customer_tax_id: note.customer_tax_id ?? null,
          related_dispatch_id: note.id,
          restock_location_id,
          notes: `Devolución por entrega parcial de la remisión ${note.dispatch_number} (parada #${plan.stop_id} de la planilla #${plan.route_id}).`,
          created_by_user_id: plan.user_id,
          lines: partial.lines.map((l) => ({
            product_id: l.product_id,
            product_variant_id: l.product_variant_id,
            location_id: l.location_id,
            lot_serial: l.lot_serial,
            sales_order_item_id: l.sales_order_item_id,
            ordered_quantity: l.ordered_quantity,
            dispatched_quantity: l.undelivered_quantity,
            unit_price: l.unit_price,
            discount_amount: l.discount_amount,
            tax_amount: l.tax_amount,
            line_base: l.line_base,
            return_reason: l.reason,
            return_reason_note: l.reason_note,
            return_disposition: l.disposition,
            disposition_reason: l.disposition_reason,
          })),
        }),
        confirmed_at: now,
        confirmed_by_user_id: plan.user_id,
      },
      select: {
        id: true,
        dispatch_number: true,
        dispatch_note_items: { select: { id: true }, orderBy: { id: 'asc' } },
      },
    });
    // Los seriales que vuelven pasan a la línea de la devolución: así la entrega
    // no los marca vendidos y al recibirla regresan a bodega.
    for (const [index, line] of partial.lines.entries()) {
      if (!line.serial_ids?.length) continue;
      await tx.sales_document_serials.updateMany({
        where: {
          document_item_type: sales_document_item_type_enum.dispatch_note_item,
          document_item_id: line.dispatch_note_item_id,
          serial_number_id: { in: line.serial_ids },
        },
        data: { document_item_id: created.dispatch_note_items[index].id },
      });
    }
    return created;
  }

  /**
   * Post-commit side effects of a settle: payment / refund / withholding events
   * (only for non-prepaid stops, DERIVED prepaid) and the remisión-delivered
   * event that drives the inventory primitive.
   *
   * The stop is already committed when this runs: each event is isolated (see
   * {@link runPostCommit}) so a failing listener neither skips the others nor
   * turns a committed settle into an error for the user.
   */
  private async emitSettleSideEffects(
    plan: PreparedStopSettle,
    deliveredEventPayload: DeliveredNotePayload | null,
    /**
     * Quick close: the route closes right after, so each listener must finish
     * before the next step (payment applied → stock out → order finished).
     */
    awaitListeners = false,
  ): Promise<boolean> {
    const { stop, dto, store_id, user_id } = plan;
    const work = new PostCommitWork();
    const id = plan.route_id;
    const stopId = plan.stop_id;
    const { withholding, net } = plan;

    // Emit domain events to drive accounting / AR / notifications.
    // Only for non-prepaid stops with actual collection (DERIVED prepaid).
    if (!plan.stopIsPrepaid) {
      const paymentInput = plan.paymentInput;
      if (paymentInput) {
        await this.runPostCommit(plan, work, 'payment.received', () =>
          this.registerAndAnnounceCollection(plan, paymentInput, work, awaitListeners),
        );
      }
      // No hay rama de venta a crédito: una parada entregada está cobrada al
      // 100% (o es prepaga), así que la liquidación nunca genera
      // `accounts_receivable` ni emite `credit_sale.created`.
      if (withholding > 0) {
        // Withholding suffered by the store: persist withholding_calculations
        // (role='suffered'). Fall back to retefuente if the breakdown is absent.
        await this.runPostCommit(plan, work, 'withholding', () =>
          this.cashSettlement.emitWithholding({
            store_id,
            organization_id: undefined, // resolved in cashSettlement
            route_id: id,
            stop_id: stopId,
            dispatch_note_id: stop.dispatch_note_id,
            customer_id: stop.dispatch_note.customer_id,
            sales_order_id: stop.dispatch_note.sales_order_id,
            order_id: stop.dispatch_note.order_id ?? null,
            net_amount:
              plan.partial?.collection_mode === 'delivered_only'
                ? Math.round((net - plan.partial.undelivered_amount) * 100) /
                  100
                : net,
            breakdown: this.withholdingBreakdownOf(plan),
            user_id,
            history_id: plan.history_id,
          }),
        );
      }
    }

    // Post-commit: drive the remisión-delivered listener (inventory primitive).
    // MUST be after the $transaction so the note's 'delivered' status is already
    // committed when the listener re-reads it.
    if (deliveredEventPayload) {
      await this.runPostCommit(plan, work, 'dispatch_note.delivered', async () => {
        const listeners = this.emitTracked(
          work,
          'dispatch_note.delivered',
          deliveredEventPayload,
        );
        if (awaitListeners) await listeners;
      });
    }

    // QUI-1127: the customer-return remisión stays `confirmed` (goods still on
    // the vehicle) and is received when the route closes — see
    // `receivePartialReturnsAfterClose`.

    this.logger.log(
      `Parada #${stopId} liquidada: result=${dto.result} collected=${plan.collected} withholding=${withholding}`,
    );

    // Finishing after a restart: the note is closed once the order state, which
    // comes after every stop, is done too.
    if (plan.resumed_steps) return work.settled();
    const closing = this.closeEffectsNote(plan.history_id, work);
    if (awaitListeners) await closing;
    return work.complete;
  }

  /** Emits and keeps track of the listeners. Test doubles may only have `emit`. */
  private emitTracked(
    work: PostCommitWork,
    event: string,
    payload: object,
  ): Promise<unknown> {
    const listeners = Promise.resolve(
      typeof this.eventEmitter.emitAsync === 'function'
        ? this.eventEmitter.emitAsync(event, payload)
        : this.eventEmitter.emit(event, payload),
    );
    work.track(listeners);
    return listeners;
  }

  /** Never rejects: an open note is worked again by `RouteEffectsJob`. */
  private async closeEffectsNote(
    history_id: number | undefined,
    work: PostCommitWork,
  ): Promise<void> {
    if (!(await work.settled()) || history_id == null) return;
    try {
      await finishEffects(this.prisma, history_id);
    } catch (err) {
      this.logger.warn(
        `No se pudo cerrar la nota de efectos #${history_id}; el repaso la revisará: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * An event without its payment cannot be recognized by the listeners, so it is
   * noted BEFORE sending it: after a restart it is not sent twice.
   */
  private async mayAnnounceUnregistered(
    plan: PreparedStopSettle,
    step: string,
  ): Promise<boolean> {
    if (plan.resumed_steps?.[step]) return false;
    if (plan.history_id == null) return true;
    try {
      return await claimEffectStep(this.prisma, plan.history_id, step);
    } catch (err) {
      if (plan.resumed_steps) throw err;
      return true;
    }
  }

  /**
   * Registra el recaudo de la parada en la orden y, con el pago ya creado,
   * emite `payment.received` (QUI-1376). El asiento y la comisión se atan al
   * `payment_id`: sin él, el segundo recaudo de la tienda se tomaba por
   * repetido y se perdía. Si el registro falla, el evento sale sin pago y el
   * puente (`PaymentFromDispatchRouteListener`, idempotente) lo reintenta.
   */
  private async registerAndAnnounceCollection(
    plan: PreparedStopSettle,
    paymentInput: PaymentReceivedInput,
    work: PostCommitWork,
    /** Cierre rápido: el siguiente paso espera a que terminen los listeners. */
    awaitListeners = false,
  ): Promise<void> {
    const key = `dispatch_route_stop:${plan.stop_id}`;
    const lines = breakdownLines(plan.dto.payment_breakdown);
    // Un pago por medio; la retención es una sola y va con el primero.
    const payments =
      lines.length > 1
        ? lines.map((line, index) => ({
            ...paymentInput,
            amount: line.amount,
            payment_method: line.method,
            ...(index > 0
              ? {
                  withholding_breakdown: undefined,
                  correlation_key: `${key}:${line.method}`,
                }
              : {}),
          }))
        : [paymentInput];

    const resumed = plan.resumed_steps != null;
    for (const [index, payment] of payments.entries()) {
      const unregisteredStep = `announced_${index}`;
      let registered: DispatchCodPaymentResult | null = null;
      try {
        registered = await this.orderFlowService.applyDispatchCodPayment({
          storeId: plan.store_id,
          dispatchNoteId: payment.dispatch_note_id,
          stopId: plan.stop_id,
          amount: payment.amount,
          correlationKey: payment.correlation_key ?? key,
          currency: 'COP',
          paymentMethod: payment.payment_method,
          collectedByUserId: plan.user_id ?? null,
          track: work.track,
          ...(resumed ? { resume: true } : {}),
          ...(plan.later_partial_stop_ids
            ? { laterPartialStopIds: plan.later_partial_stop_ids }
            : {}),
          ...(index === 0 && plan.withholding > 0
            ? {
                withholdingAmount: plan.withholding,
                withholdingBreakdown: this.withholdingBreakdownOf(plan),
              }
            : {}),
        });
      } catch (err) {
        work.complete = false;
        this.logger.error(
          `Ruta #${plan.route_id} parada #${plan.stop_id}: no se pudo registrar el pago en la orden; lo reintenta el evento: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err instanceof Error ? err.stack : undefined,
        );
      }
      if (registered?.already_registered) continue;
      // Otro pago saldó la orden un instante antes: no hay venta que asentar.
      if (registered && !(registered.amount + registered.withheld > 0)) continue;
      if (registered) {
        // It already went out without its payment: contabilidad booked it.
        if (plan.resumed_steps?.[unregisteredStep]) continue;
      } else if (!(await this.mayAnnounceUnregistered(plan, unregisteredStep))) {
        continue;
      }
      await this.cashSettlement.emitPaymentReceived(
        { ...payment, ...(registered ? { registered } : {}) },
        {
          cashMovementHandled: true,
          track: work.track,
          ...(resumed ? { replayed: true } : {}),
          ...(awaitListeners ? { awaitListeners } : {}),
        },
      );
    }
    // Con el saldo de la orden ya abonado: lo pagado antes de la ruta deja de
    // contarse como pendiente de recaudo.
    await this.refreshRouteTotals(this.prisma, plan.route_id);
  }

  /** El motivo del cierre se agrega a las notas de la ruta; no las reemplaza. */
  private closingNotes(
    current: string | null | undefined,
    closing: string | null | undefined,
  ): string | null {
    const added = closing?.trim();
    if (!added) return current ?? null;
    return current?.trim() ? `${current.trim()}\nCierre: ${added}` : added;
  }

  /** Desglose de la retención de la parada; sin él, todo es retefuente. */
  private withholdingBreakdownOf(plan: PreparedStopSettle): {
    retefuente?: number;
    reteiva?: number;
    reteica?: number;
  } {
    const breakdown = plan.dto.withholding_breakdown as
      | { retefuente?: number; reteiva?: number; reteica?: number }
      | undefined;
    const total =
      Number(breakdown?.retefuente || 0) +
      Number(breakdown?.reteiva || 0) +
      Number(breakdown?.reteica || 0);
    return breakdown && total > 0
      ? breakdown
      : { retefuente: plan.withholding };
  }

  /**
   * Run ONE post-commit side effect of a settle. The stop is already committed,
   * so a failure is logged for follow-up instead of propagated (same policy as
   * the batch in {@link settleStopsAtomically}).
   */
  private async runPostCommit(
    plan: PreparedStopSettle,
    work: PostCommitWork,
    event: string,
    fn: () => unknown,
  ): Promise<void> {
    try {
      await fn();
    } catch (err) {
      work.complete = false;
      this.logger.error(
        `Ruta #${plan.route_id} parada #${plan.stop_id}: falló el evento post-commit '${event}' (la parada SÍ quedó liquidada): ${
          err instanceof Error ? err.message : String(err)
        }`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }

  /**
   * Release a stop so its dispatch_note can be reassigned to another route.
   * Valid in dispatched, in_transit, settling. Not in closed/voided.
   */
  async releaseStop(
    id: number,
    stopId: number,
    dto: ReleaseStopDto,
    opts?: ExpectedDriverOpts,
  ) {
    const store_id = this.getStoreId();
    const user_id = RequestContextService.getContext()?.user_id;
    const route = await this.getRoute(id, store_id);
    const plan = await this.prepareRelease(route, stopId, dto.reason, user_id);

    const updated = await this.prisma.$transaction(async (tx) => {
      await assertExpectedDriverInTx(tx, id, store_id, opts);
      return this.applyReleaseInTx(tx, plan);
    });
    emitCarrierRouteUpdated(this.eventEmitter, store_id, route, 'stop_updated');

    this.logger.log(`Parada #${stopId} liberada para reasignación: ${dto.reason}`);
    return updated;
  }

  /** Validate a release WITHOUT writing anything (see {@link releaseStop}). */
  private async prepareRelease(
    route: { id: number; status: string },
    stopId: number,
    reason: string,
    user_id: number | undefined,
    preloaded?: SettleStopRecord,
  ): Promise<PreparedStopRelease> {
    const stop =
      preloaded ??
      (await this.prisma.dispatch_route_stops.findFirst({
        where: { id: stopId, route_id: route.id },
      }));
    if (!stop) throw new NotFoundException(`Parada #${stopId} no encontrada`);
    if (['closed', 'voided'].includes(route.status)) {
      throw new BadRequestException(
        `No se puede liberar una parada en ruta '${route.status}'`,
      );
    }
    if (['released', 'delivered', 'partial'].includes(stop.status)) {
      throw new BadRequestException(`La parada ya está '${stop.status}'`);
    }
    return {
      kind: 'release',
      route_id: route.id,
      stop_id: stopId,
      store_id: this.getStoreId(),
      user_id,
      from_status: stop.status,
      reason,
    };
  }

  /**
   * El saldo se revisa otra vez con la orden bloqueada: si el cliente pagó en
   * línea mientras se liquidaba la parada, no se le cobra de nuevo (QUI-1376).
   */
  private async assertBalanceStillOwedInTx(
    tx: Prisma.TransactionClient,
    plan: PreparedStopSettle,
    order_id: number,
  ): Promise<void> {
    await lockOrderLifecycle(tx, order_id, plan.store_id);
    const order = await tx.orders.findFirst({
      where: { id: order_id, store_id: plan.store_id },
      select: { remaining_balance: true },
    });
    if (order?.remaining_balance == null) return;
    const cents = (value: unknown) => Math.round(Number(value || 0) * 100);
    const undelivered =
      plan.partial?.collection_mode === 'delivered_only'
        ? cents(plan.partial.undelivered_amount)
        : 0;
    const owed = Math.max(cents(order.remaining_balance) - undelivered, 0);
    if (cents(plan.collected + plan.anticipo + plan.withholding) <= owed) return;
    throw new VendixHttpException(
      ErrorCodes.DISPATCH_ROUTE_COLLECTION_MISMATCH,
      `El saldo de esta orden cambió mientras la liquidabas: ahora se deben ${owed / 100}. Actualiza la ruta y revisa el recaudo.`,
    );
  }

  /**
   * Bloquea la planilla y comprueba que sigue en ruta: liquidar mientras otro
   * equipo la cierra o la anula dejaba cobros fuera del cuadre (QUI-1376).
   * Mismo orden de bloqueo que `close`: primero la planilla.
   */
  private async lockOpenRouteInTx(
    tx: Prisma.TransactionClient,
    route_id: number,
    store_id: number,
  ): Promise<void> {
    const [route] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM dispatch_routes
      WHERE id = ${route_id} AND store_id = ${store_id}
      FOR UPDATE
    `;
    if (route && ['closed', 'voided'].includes(route.status)) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_STOP_ALREADY_SETTLED,
        route.status === 'closed'
          ? 'La planilla ya se cerró en otro equipo. Recárgala para ver cómo quedó.'
          : 'La planilla ya se anuló en otro equipo. Recárgala para ver cómo quedó.',
      );
    }
  }

  /**
   * The stop is no longer in the status that was validated (settled or
   * released meanwhile). Thrown INSIDE the transaction so it rolls back.
   */
  private throwStopChanged(stopId: number): never {
    throw new VendixHttpException(
      ErrorCodes.DISPATCH_ROUTE_STOP_ALREADY_SETTLED,
      `La parada #${stopId} cambió de estado mientras se liquidaba (ya fue liquidada o liberada). No se aplicó ningún cambio; recarga la planilla.`,
    );
  }

  /** Writes of a prepared release, inside the caller's transaction. */
  private async applyReleaseInTx(
    tx: Prisma.TransactionClient,
    plan: PreparedStopRelease,
    refreshTotals = true,
  ) {
    await this.lockOpenRouteInTx(tx, plan.route_id, plan.store_id);
    // Same conditional write as the settle (see applySettleInTx).
    const guard = await tx.dispatch_route_stops.updateMany({
      where: {
        id: plan.stop_id,
        route_id: plan.route_id,
        status: plan.from_status,
      },
      data: {
        status: 'released',
        result: 'released',
        released_at: new Date(),
        updated_at: new Date(),
      },
    });
    if (guard.count === 0) this.throwStopChanged(plan.stop_id);
    const updated_stop = await tx.dispatch_route_stops.findFirst({
      where: { id: plan.stop_id },
    });
    await tx.dispatch_route_stop_history.create({
      data: {
        stop_id: plan.stop_id,
        action: 'release',
        from_status: plan.from_status,
        to_status: 'released',
        reason: plan.reason,
        released_by: plan.user_id,
      },
    });

    // Released stops drop out of pending; refresh aggregates so the detail
    // page re-computes the "A cobrar" / variance projections live.
    if (refreshTotals) await this.refreshRouteTotals(tx, plan.route_id);

    return updated_stop;
  }

  /**
   * Batch settle/release of several stops of ONE route, all-or-nothing (used by
   * the AI route-sheet confirm).
   *
   * 1. Every item is validated first with the same rules as the single-stop
   *    endpoints (`prepareSettle` / `prepareRelease`). If ANY item fails, the
   *    method throws `DISPATCH_ROUTE_BATCH_INVALID` (400) with the per-stop
   *    errors and NOTHING has been written.
   * 2. All writes — plus the caller's `extraWrites` (e.g. the scan metadata of
   *    the route) — run in ONE transaction: a failure in the middle rolls back
   *    every stop.
   * 3. Only after the commit are the post-commit events emitted.
   */
  async settleStopsAtomically(
    id: number,
    items: ReadonlyArray<AtomicStopItem>,
    extraWrites?: (tx: Prisma.TransactionClient) => Promise<void>,
    /** Salida opcional: se llena con las órdenes en las que entró dinero. */
    collected_order_ids?: Set<number>,
  ): Promise<Array<{ stop_id: number; result: string }>> {
    const store_id = this.getStoreId();
    const user_id = RequestContextService.getContext()?.user_id;
    const route = await this.getRoute(id, store_id);

    // A stop may appear ONCE: a repeated stop_id would be settled twice (two
    // payments, two `dispatch_note.delivered`). The conditional write also
    // stops it inside the tx; this gives the clear 400 before writing.
    const seen = new Set<number>();
    const duplicated = new Set<number>();
    for (const item of items) {
      if (seen.has(item.stop_id)) duplicated.add(item.stop_id);
      seen.add(item.stop_id);
    }
    if (duplicated.size > 0) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_BATCH_INVALID,
        `No se aplicó ningún cambio: la parada ${[...duplicated]
          .map((id) => `#${id}`)
          .join(', ')} viene repetida en el lote.`,
        { duplicated_stop_ids: [...duplicated] },
      );
    }

    const plans: Array<PreparedStopSettle | PreparedStopRelease> = [];
    const errors: Array<{ stop_id: number; message: string }> = [];
    // Balance each order is left with by the previous items of the batch: two
    // remisiones of one order never collect the same debt twice (QUI-1376).
    const balances = new Map<number, number>();
    for (const item of items) {
      try {
        if (item.kind === 'release') {
          plans.push(
            await this.prepareRelease(route, item.stop_id, item.reason, user_id),
          );
        } else {
          const { stop, dto } = await this.readBatchStop(route.id, item, balances);
          const prepared = await this.prepareSettle(
            route,
            item.stop_id,
            dto,
            store_id,
            user_id,
            stop,
          );
          // Already delivered and asked delivered again: nothing to write.
          if (prepared.kind === 'idempotent') continue;
          plans.push(prepared);
          const order_id = stop?.dispatch_note?.order_id;
          const balance = this.balanceAfterSettle(prepared);
          if (order_id != null && balance != null) balances.set(order_id, balance);
        }
      } catch (err) {
        // Only business validation errors (4xx) are collected per stop; an
        // unexpected failure (DB down, bug) propagates as it is.
        if (!(err instanceof HttpException)) throw err;
        errors.push({ stop_id: item.stop_id, message: err.message });
      }
    }

    if (errors.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_BATCH_INVALID,
        `No se aplicó ningún cambio: ${errors.length} parada(s) no pasaron la validación. ${errors
          .map((e) => `Parada #${e.stop_id}: ${e.message}`)
          .join(' | ')}`,
        { errors } as any,
      );
    }

    markLaterPartials(plans);
    const delivered = await this.prisma.$transaction(
      async (tx) => {
        const payloads: Array<AppliedSettle | null> = [];
        for (const plan of plans) {
          if (plan.kind === 'release') {
            await this.applyReleaseInTx(tx, plan);
            payloads.push(null);
          } else {
            payloads.push(await this.applySettleInTx(tx, plan));
          }
        }
        if (extraWrites) await extraWrites(tx);
        return payloads;
      },
      // A route sheet carries tens of stops; each settle does a few writes
      // plus the totals refresh, so the default 5 s would abort big sheets.
      { timeout: 60_000, maxWait: 10_000 },
    );

    // Post-commit side effects, in the same order as the writes. The stops
    // are already committed: one failing emit must not skip the events of the
    // others (nor turn a committed confirm into an error), so each is isolated
    // and logged for follow-up.
    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];
      if (plan.kind === 'settle') {
        const order_id = this.collectedOrderId(plan);
        if (order_id != null) collected_order_ids?.add(order_id);
        this.announceKitchen(delivered[i]?.kitchen_ticket_ids);
        try {
          await this.emitSettleSideEffects(
            plan,
            delivered[i]?.deliveredEventPayload ?? null,
          );
        } catch (err) {
          this.logger.error(
            `[settleStopsAtomically] Ruta #${id} parada #${plan.stop_id}: falló un evento post-commit (la parada SÍ quedó liquidada): ${
              err instanceof Error ? err.message : String(err)
            }`,
            err instanceof Error ? err.stack : undefined,
          );
        }
      } else {
        this.logger.log(
          `Parada #${plan.stop_id} liberada para reasignación: ${plan.reason}`,
        );
      }
    }
    if (plans.length > 0) {
      emitCarrierRouteUpdated(this.eventEmitter, store_id, route, 'stop_updated');
    }

    return plans.map((p) => ({
      stop_id: p.stop_id,
      result: p.kind === 'release' ? 'released' : p.dto.result,
    }));
  }

  /** A stop of the batch, read with the balance the previous items left. */
  private async readBatchStop(
    route_id: number,
    item: Extract<AtomicStopItem, { kind: 'settle' }>,
    balances: ReadonlyMap<number, number>,
  ): Promise<{ stop: SettleStopRecord | undefined; dto: SettleStopDto }> {
    const read: SettleStopRecord | null =
      await this.prisma.dispatch_route_stops.findFirst({
        where: { id: item.stop_id, route_id },
        include: SETTLE_STOP_INCLUDE,
      });
    // Not found: `prepareSettle` answers it.
    if (!read) return { stop: undefined, dto: item.dto };
    const stop = this.withOrderBalance(read, balances);
    const paid_by_batch =
      (item.dto.result === 'delivered' || item.dto.result === 'partial') &&
      !deriveStopIsPrepaid(read) &&
      deriveStopIsPrepaid(stop);
    return {
      stop,
      dto: paid_by_batch ? { ...item.dto, payment_method: 'prepaid' } : item.dto,
    };
  }

  /**
   * Balance of the order once this settle is applied (`null`: unknown), from
   * the balance its plan was prepared with. Also caps the write-off of a
   * partial delivery to that balance: the payments of a batch or a quick close
   * reach the order after every stop is written.
   */
  private balanceAfterSettle(plan: PreparedStopSettle): number | null {
    const balance = plan.stop.dispatch_note?.order?.remaining_balance;
    if (balance == null) return null;
    const live = Math.max(Number(balance), 0);
    const written_off =
      plan.partial?.collection_mode === 'delivered_only'
        ? Math.min(plan.partial.undelivered_amount, live)
        : 0;
    if (written_off > 0) plan.write_off_cap = written_off;
    return nextOrderBalance(live, {
      written_off,
      collected: plan.paymentInput ? plan.paymentInput.amount : 0,
      withholding: plan.paymentInput ? plan.withholding : 0,
    });
  }

  /**
   * Reorder the stops of a route by rewriting their `stop_sequence`.
   *
   * State gate: only routes in `draft` or `dispatched` can be reordered — the
   * same "editable" window `addStops` uses (once a route is in_transit/settling
   * the field order is fixed). A route in any other state raises the existing
   * `DSP_ROUTE_NOT_EDITABLE_001` (HTTP 409).
   *
   * Tenant-isolated like the rest of the domain: the route is loaded with a
   * `{ id, store_id }` filter (dispatch_routes is NOT auto-scoped) so a route
   * from another store yields a 404. Validates that every `stopId` belongs to
   * the route and that the requested `sequence` values are unique before
   * persisting all updates inside one `$transaction`. Returns the refreshed
   * route (same shape as the other flow endpoints).
   */
  async reorderStops(
    id: number,
    dto: ReorderStopsDto,
    opts?: ExpectedDriverOpts,
  ) {
    const store_id = this.getStoreId();

    const route = await this.prisma.dispatch_routes.findFirst({
      where: { id, store_id },
      select: {
        id: true,
        route_number: true,
        status: true,
        is_carrier_route: true,
        driver_user_id: true,
        is_primary_driver_external: true,
      },
    });
    if (!route) throw new NotFoundException(`Ruta #${id} no encontrada`);

    // State guard: draft / dispatched siempre. Vendix Repartos (B7): las rutas
    // CARRIER admiten además `in_transit` (el repartidor reordena sus paradas
    // en recorrido, "Aplicar orden óptimo" del mapa). Las rutas admin conservan
    // el gate original (draft/dispatched).
    const REORDERABLE_STATES: dispatch_route_status_enum[] =
      route.is_carrier_route
        ? ['draft', 'dispatched', 'in_transit']
        : ['draft', 'dispatched'];
    if (!REORDERABLE_STATES.includes(route.status)) {
      throw new VendixHttpException(
        ErrorCodes.DSP_ROUTE_NOT_EDITABLE_001,
        `No se pueden reordenar las paradas de una ruta en estado '${route.status}'`,
      );
    }

    // Unique target sequences (two stops cannot claim the same position).
    const sequences = dto.order.map((o) => o.sequence);
    if (new Set(sequences).size !== sequences.length) {
      throw new BadRequestException(
        'Las secuencias de las paradas deben ser únicas',
      );
    }

    // No duplicate stopId in the payload.
    const stopIds = dto.order.map((o) => o.stopId);
    if (new Set(stopIds).size !== stopIds.length) {
      throw new BadRequestException('Hay stopId duplicados en la solicitud');
    }

    // Every stopId must belong to THIS route (the route is already tenant-scoped
    // above, so route_id membership is the isolation boundary for the stops).
    const routeStops = await this.prisma.dispatch_route_stops.findMany({
      where: { route_id: id },
      select: { id: true },
    });
    const routeStopIds = new Set(routeStops.map((s) => s.id));
    const foreign = stopIds.filter((sid) => !routeStopIds.has(sid));
    if (foreign.length > 0) {
      throw new BadRequestException(
        `Las paradas ${foreign.join(', ')} no pertenecen a la ruta #${id}`,
      );
    }

    // Persist all sequence changes atomically. There is no UNIQUE constraint on
    // (route_id, stop_sequence) (only an index), so a straight batch update
    // needs no temp-negative two-phase trick.
    await this.prisma.$transaction(async (tx) => {
      await assertExpectedDriverInTx(tx, id, store_id, opts);
      for (const o of dto.order) {
        await tx.dispatch_route_stops.update({
          where: { id: o.stopId },
          data: { stop_sequence: o.sequence, updated_at: new Date() },
        });
      }
    });
    emitCarrierRouteUpdated(this.eventEmitter, store_id, route, 'reordered');

    this.logger.log(
      `Planilla #${id}: reordenadas ${dto.order.length} parada(s)`,
    );
    return this.getRoute(id, store_id);
  }


  /**
   * Recompute and persist the parent `dispatch_routes` aggregate columns
   * (total_collected, total_to_collect, total_prepaid, total_credit,
   * total_withholdings, total_changes) from the current stop set.
   *
   * Called from `settleStop`, `releaseStop` and `close` so the parent stays in
   * sync with the live stop data, enabling the detail page to render real
   * "Recaudado / A cobrar" totals during the route.
   *
   * No-op when the route is closed/voided (its totals are final).
   */
  /**
   * Recompute and persist the parent `dispatch_routes` aggregate columns
   * (total_collected, total_to_collect, total_prepaid, total_credit,
   * total_withholdings, total_changes) from the current stop set.
   *
   * Accepts either a Prisma `TransactionClient` (so it composes with the
   * settle/release transaction) or the regular `StorePrismaService` (so
   * unit tests can pass a jest mock without mocking the tx). Internally it
   * only uses the `dispatch_routes` and `dispatch_route_stops` clients; both
   * Prisma clients expose the same shape for those models.
   */
  private async refreshRouteTotals(
    prismaClient: Prisma.TransactionClient | StorePrismaService,
    route_id: number,
    orderBalances?: ReadonlyMap<number, number>,
  ): Promise<void> {
    // QUI-1130 — single owner in utils/release-note-stops so the remisión
    // flow (void / off-route delivery) refreshes the same aggregates.
    await refreshDispatchRouteTotals(prismaClient, route_id, orderBalances);
  }

  /**
   * Close the route. Aggregates totals, computes cash_variance, fires
   * settlement events. Marks the route as 'closed'.
   */
  async close(
    id: number,
    dto: CloseDispatchRouteDto,
    opts?: ExpectedDriverOpts,
  ) {
    const store_id = this.getStoreId();
    const user_id = RequestContextService.getContext()?.user_id;
    const route = await this.getRoute(id, store_id);

    if (route.status === 'closed') {
      throw new VendixHttpException(ErrorCodes.DISPATCH_ROUTE_ALREADY_CLOSED);
    }
    if (!['dispatched', 'in_transit'].includes(route.status)) {
      throw new BadRequestException(
        `No se puede cerrar una ruta en estado '${route.status}'`,
      );
    }

    // Validate all stops are in terminal state
    const non_terminal = route.stops.filter(
      (s) => !['delivered', 'partial', 'rejected', 'released'].includes(s.status),
    );
    if (non_terminal.length > 0) {
      throw new BadRequestException(
        `Hay ${non_terminal.length} parada(s) sin liquidar. Liquida o libera todas las paradas antes de cerrar.`,
      );
    }

    // D9: caja obligatoria cuando la tienda la exige (400 antes de abrir la tx).
    const cash_required = await this.cashSettlement.isCashRegisterRequired();
    const session_id = dto.cash_register_session_id;
    if (cash_required && !session_id) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_CASH_SESSION_REQUIRED,
      );
    }

    const closed = await this.prisma.$transaction(async (tx) => {
      // QUI-660: conductor esperado bajo el mismo lock de fila (no-op sin opts).
      await assertExpectedDriverInTx(tx, id, store_id, opts);
      return this.closeRouteInTx(tx, id, dto, store_id, user_id);
    });
    const { updated } = closed;
    await this.emitCloseSideEffects(closed, store_id, user_id);
    return this.withDerivedStopPrepaid(updated);
  }

  /**
   * Writes of the close, inside the caller's transaction: locks the route,
   * re-checks it, books the collection in the cash session and closes. Shared
   * by {@link close} and {@link quickClose}.
   */
  private async closeRouteInTx(
    tx: Prisma.TransactionClient,
    id: number,
    dto: CloseDispatchRouteDto,
    store_id: number,
    user_id: number | undefined,
    /** Quick close: order balances once its stops are paid (not stored yet). */
    orderBalances?: ReadonlyMap<number, number>,
  ) {
    const session_id = dto.cash_register_session_id;
    const declared_cash = Number(dto.declared_cash);
    // D11: lock de la ruta + re-chequeo de estado bajo lock (doble envío).
    const locked = await tx.$queryRaw<{ id: number; status: string }[]>`
      SELECT id, status FROM dispatch_routes
      WHERE id = ${id} AND store_id = ${store_id}
      FOR UPDATE
    `;
    if (locked.length !== 1) {
      throw new NotFoundException(`Ruta #${id} no encontrada`);
    }
    const locked_status = locked[0].status;
    if (locked_status === 'closed') {
      throw new VendixHttpException(ErrorCodes.DISPATCH_ROUTE_ALREADY_CLOSED);
    }
    if (!['dispatched', 'in_transit'].includes(locked_status)) {
      throw new BadRequestException(
        `No se puede cerrar una ruta en estado '${locked_status}'`,
      );
    }

    // Paradas re-leídas bajo lock para que totales y movimientos no usen un
    // snapshot previo a la liquidación concurrente de una parada.
    const fresh = this.withDerivedStopPrepaid<{
      route_number: string;
      notes: string | null;
      stops: SettleStopRecord[];
    }>(
      await tx.dispatch_routes.findFirstOrThrow({
        where: { id, store_id },
        include: ROUTE_INCLUDE,
      }),
    );
    const non_terminal = fresh.stops.filter(
      (s) =>
        !['delivered', 'partial', 'rejected', 'released'].includes(s.status),
    );
    if (non_terminal.length > 0) {
      throw new BadRequestException(
        `Hay ${non_terminal.length} parada(s) sin liquidar. Liquida o libera todas las paradas antes de cerrar.`,
      );
    }

    // A route that left before serials were asked for: the units that stayed out
    // are named here, so stock and serials match. Those that came back stay in.
    await assignMissingSerials(
      tx,
      this.dispatchNoteFlow,
      await findMissingSerialLines(tx, fresh.stops, 'closing'),
      dto.item_serials,
    );

    // Same pure aggregator the live-updates use, so close-time totals match
    // the per-stop refresh in `settleStop`/`releaseStop` byte-for-byte.
    const agg = aggregateRouteTotals(fresh.stops);
    const { total_collected, total_changes, total_withholdings, total_credit } =
      agg;
    // cash_variance = declared_cash - cash collected (fórmula única en el
    // contrato de analytics; solo efectivo de paradas no prepagas).
    const cash_variance =
      Math.round((declared_cash - computeCashCollected(fresh.stops)) * 100) /
      100;

    let settlement_cash_user_id: number | undefined;
    if (session_id) {
      const sessions = await tx.$queryRaw<{ id: number; opened_by: number }[]>`
        SELECT id, opened_by FROM cash_register_sessions
        WHERE id = ${session_id} AND store_id = ${store_id} AND status = 'open'
        FOR UPDATE
      `;
      if (sessions.length !== 1) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_ROUTE_CASH_SESSION_INVALID,
        );
      }
      settlement_cash_user_id = Number(sessions[0].opened_by);
      // B20: el efectivo del recaudo entra al cajón de quien liquida; la
      // sesión de otro usuario no puede recibirlo.
      if (!user_id || settlement_cash_user_id !== Number(user_id)) {
        throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
      }
      await this.cashSettlement.recordRouteCloseMovements(tx, {
        store_id,
        route_id: id,
        route_number: fresh.route_number,
        session_id,
        responsible_user_id: settlement_cash_user_id as number,
        cash_variance,
        stops: fresh.stops,
      });
    }

    // «A cobrar» y «prepagado» quedan con el saldo vivo del cierre.
    await this.refreshRouteTotals(tx, id, orderBalances);
    const updated_route = await tx.dispatch_routes.update({
      where: { id },
      data: {
        status: 'closed',
        closed_at: new Date(),
        closed_by_user_id: user_id,
        total_collected,
        total_changes,
        total_withholdings,
        total_credit,
        declared_cash,
        cash_variance,
        notes: this.closingNotes(fresh.notes, dto.notes),
        ...(session_id
          ? {
              settlement_cash_session_id: session_id,
              settlement_cash_user_id,
              cash_settled_at: new Date(),
            }
          : {}),
        updated_at: new Date(),
      },
      include: ROUTE_INCLUDE,
    });

    const totals: ClosedRouteTotals = {
      total_collected,
      total_changes,
      total_withholdings,
      total_credit,
      cash_variance,
    };
    // The note hangs from the last stop: a route has no history of its own.
    const last_stop = updated_route.stops[updated_route.stops.length - 1];
    const history = last_stop
      ? await tx.dispatch_route_stop_history.create({
          data: {
            stop_id: last_stop.id,
            action: 'close',
            from_status: last_stop.status,
            to_status: last_stop.status,
            metadata: {
              effects: pendingEffects({ ...totals, user_id: user_id ?? null }),
            },
          },
        })
      : null;
    return { updated: updated_route, totals, history_id: history?.id };
  }

  /** Post-commit effects of the close (events, order state, returns). */
  private async emitCloseSideEffects(
    {
      updated,
      totals,
      history_id,
    }: Awaited<ReturnType<RouteFlowService['closeRouteInTx']>>,
    store_id: number,
    user_id: number | undefined,
    /** Finishing after a restart: nobody is looking at the route anymore. */
    resumed = false,
  ): Promise<void> {
    const work = new PostCommitWork();
    const id = updated.id;
    const {
      total_collected,
      total_changes,
      total_withholdings,
      total_credit,
      cash_variance,
    } = totals;

    // Conductor/responsable del faltante: interno (driver_user_id) o externo.
    // El asiento de faltante (CxC 1365) usa este id/etiqueta como tercero.
    const driver_label = updated.is_primary_driver_external
      ? updated.external_driver_name || undefined
      : undefined;

    // Emit route.closed event
    void this.emitTracked(work, 'dispatch_route.closed', {
      route_id: id,
      route_number: updated.route_number,
      store_id,
      user_id,
      driver_user_id: updated.driver_user_id ?? undefined,
      driver_label,
      total_collected,
      total_changes,
      total_withholdings,
      total_credit,
      cash_variance,
    });
    if (!resumed) {
      emitCarrierRouteUpdated(this.eventEmitter, store_id, updated, 'closed');
    }

    // Plan Despacho Economía — FASE 5 paso 16. Cálculo del costo del ejecutor.
    // Se emite en post-commit (fuera de la tx) para no romper el cuadre de caja
    // si algo del cálculo falla — `dispatch_route.closed` ya se emitió arriba.
    await this.maybeEmitRouteSettlement(updated, store_id, user_id, work, resumed);

    // COD: reconcile each linked order whose stop was ENTREGADA, AFTER the
    // transaction commits. The route is now `closed` (NOT open), so the
    // reconciler is no longer capped and derives `delivered → finished` (the
    // remaining balance is already 0 from the per-stop recaudo at settle).
    // rejected/released stops do NOT reconcile. Single source of truth: no
    // direct `orders.state` write from the route.
    const finishedOrderIds: number[] = [];
    for (const stop of updated.stops) {
      // QUI-1127: a partial stop delivered goods too.
      if (stop.result !== 'delivered' && stop.result !== 'partial') continue;
      const oid = await this.reconcilableOrderId(stop);
      if (typeof oid === 'number' && !finishedOrderIds.includes(oid)) {
        finishedOrderIds.push(oid);
      }
    }
    for (const order_id of finishedOrderIds) {
      await this.orderFlowService.reconcileOrderFromDispatch(order_id, store_id);
    }

    if (!(await this.receivePartialReturnsAfterClose(updated.stops, id))) {
      work.complete = false;
    }

    this.logger.log(
      `Planilla #${id} cerrada. Recaudado=${total_collected} Variance=${cash_variance}`,
    );
    const closing = this.closeEffectsNote(history_id, work);
    if (resumed) await closing;
  }

  /**
   * QUI-1376 — quick close, step 1: compute every figure of closing the route
   * with these choices, WITHOUT writing. The screen shows this answer as it is.
   */
  async previewQuickClose(id: number, dto: QuickClosePreviewDto) {
    const store_id = this.getStoreId();
    const user_id = RequestContextService.getContext()?.user_id;
    const { route, rows, summary, token } = await this.computeQuickClose(
      id,
      dto.stops ?? [],
      store_id,
      user_id,
    );
    return {
      route: { id: route.id, route_number: route.route_number, status: route.status },
      stops: rows,
      summary,
      token,
    };
  }

  /**
   * Rows, totals and write plans of a quick close. Every pending stop is
   * prepared by the SAME `prepareSettle` / `prepareRelease` of the detailed
   * path, in route order, against the order balance the previous stops of this
   * route would have left (the detailed path settles them one by one).
   */
  private async computeQuickClose(
    id: number,
    choices: ReadonlyArray<QuickCloseStopDto>,
    store_id: number,
    user_id: number | undefined,
  ): Promise<QuickCloseComputation> {
    const route = await this.prisma.dispatch_routes.findFirst({
      where: { id, store_id },
      select: { id: true, route_number: true, status: true, notes: true },
    });
    if (!route) throw new NotFoundException(`Ruta #${id} no encontrada`);
    if (route.status === 'closed') {
      throw new VendixHttpException(ErrorCodes.DISPATCH_ROUTE_ALREADY_CLOSED);
    }
    if (!['dispatched', 'in_transit'].includes(route.status)) {
      throw new BadRequestException(
        `No se puede cerrar una ruta en estado '${route.status}'`,
      );
    }
    const stops: SettleStopRecord[] =
      await this.prisma.dispatch_route_stops.findMany({
        where: { route_id: id },
        orderBy: [{ stop_sequence: 'asc' }, { id: 'asc' }],
        include: QUICK_CLOSE_STOP_INCLUDE,
      });

    const choiceById = new Map<number, QuickCloseStopDto>();
    for (const choice of choices) {
      if (choiceById.has(choice.stop_id)) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_ROUTE_BATCH_INVALID,
          `La parada #${choice.stop_id} viene repetida.`,
        );
      }
      choiceById.set(choice.stop_id, choice);
    }
    const foreign = choices.filter(
      (c) => !stops.some((s) => s.id === c.stop_id),
    );
    if (foreign.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_QUICK_CLOSE_STALE,
        'La ruta cambió: hay remisiones que ya no están en ella. Revisa la tabla de nuevo.',
      );
    }

    const initial_balances = new Map<number, number>();
    const balances = new Map<number, number>();
    for (const stop of stops) {
      const order_id = stop.dispatch_note?.order_id;
      const balance = stop.dispatch_note?.order?.remaining_balance;
      if (order_id != null && balance != null && !balances.has(order_id)) {
        initial_balances.set(order_id, Number(balance));
        balances.set(order_id, Number(balance));
      }
    }

    const serials = await loadLineSerials(
      this.prisma,
      stops.flatMap((stop) =>
        (stop.dispatch_note?.dispatch_note_items ?? []).map(
          (line: { id: number }) => line.id,
        ),
      ),
    );
    const rows: QuickCloseRow[] = [];
    const plans: QuickCloseComputation['plans'] = [];
    for (const stop of stops) {
      if (['delivered', 'partial', 'rejected', 'released'].includes(stop.status)) {
        rows.push(this.registeredQuickCloseRow(stop));
        continue;
      }
      const { row, plan, order_balance } = await this.prepareQuickCloseStop(
        route,
        this.withOrderBalance(stop, balances),
        choiceById.get(stop.id),
        store_id,
        user_id,
      );
      for (const item of row.items) {
        const own = serials.get(item.id);
        if (own) item.serials = own;
      }
      rows.push(row);
      if (!plan) continue;
      plans.push(plan);
      const order_id = stop.dispatch_note?.order_id;
      if (order_id != null && order_balance != null) {
        balances.set(order_id, order_balance);
      }
    }

    await this.assignReturnedMoney(stops, rows, initial_balances);

    return {
      route,
      rows,
      summary: summarizeQuickClose(rows),
      token: quickCloseToken(route, rows),
      plans,
      initial_balances,
      // The close reads the totals with every stop already paid.
      final_balances: balances,
    };
  }

  /**
   * Sets `refund_due`, `credit_undiscounted` and the datáfono figures of every
   * row. Per ORDER, not per remisión: an advance belongs to the order, so
   * rejecting one remisión while another one collects its full value leaves money
   * to give back. The close neither refunds nor adjusts the receivable. It does
   * take a partial delivery off the pending datáfono payment; a rejected
   * remisión stays in it, because it may go out again.
   */
  private async assignReturnedMoney(
    stops: ReadonlyArray<SettleStopRecord>,
    rows: ReadonlyArray<QuickCloseRow>,
    initial_balances: ReadonlyMap<number, number>,
  ): Promise<void> {
    const facts = await this.readRegisteredReturns(stops);
    const groups = new Map<
      string,
      {
        owed: number;
        /** Datáfono payment pending on the order. */
        card_due: number;
        is_credit: boolean;
        rows: QuickCloseRow[];
        lines: Array<{ row: QuickCloseRow; returned: number; written_off: number }>;
      }
    >();
    rows.forEach((row, i) => {
      const stop = stops[i];
      const note = stop.dispatch_note;
      const is_credit = note.order?.payment_form === '2';
      const quick = row.source === 'quick';
      const balance =
        note.order_id != null ? initial_balances.get(note.order_id) : undefined;
      const key = balance !== undefined ? `order:${note.order_id}` : `stop:${stop.id}`;
      let group = groups.get(key);
      if (!group) {
        const card_due = resolveCardTerminalDue(note.order);
        group = {
          owed:
            balance !== undefined
              ? moneyToCents(balance) + moneyToCents(card_due)
              : // Without an order balance the remisión answers for itself.
                quick || row.action !== 'deliver'
                ? moneyToCents(derivePendingAmount(stop))
                : 0,
          card_due,
          is_credit,
          rows: [],
          lines: [],
        };
        groups.set(key, group);
      }
      group.rows.push(row);
      // A stop registered before already took its money and its withholding off
      // the order balance: only the ones settled here still have to.
      if (quick) {
        group.owed -=
          moneyToCents(row.collected_amount) + moneyToCents(row.withholding_amount);
      }
      const returned = quick
        ? row.action === 'reject'
          ? row.grand_total
          : row.action === 'deliver'
            ? row.undelivered_amount
            : 0
        : this.registeredReturnedValue(stop, row, facts);
      if (!(returned > 0)) return;
      group.lines.push({
        row,
        returned,
        written_off:
          !quick && stop.partial_collection_mode === 'delivered_only'
            ? (facts.written_off.get(stop.id) ?? returned)
            : 0,
      });
    });

    for (const [key, group] of groups) {
      const { owed, card_due, is_credit, lines } = group;
      // What the store already gave back for the registered returns.
      const refunded = facts.refunded.get(key) ?? 0;
      const refunds = refundOfReturned(lines, fromCents(Math.max(owed, 0)) + refunded);
      lines.forEach(({ row, returned }, i) => {
        row.refund_due = refunds[i];
        if (is_credit && !(card_due > 0)) {
          row.credit_undiscounted = fromCents(
            Math.max(moneyToCents(returned) - moneyToCents(refunds[i]), 0),
          );
        }
      });
      if (!(card_due > 0)) continue;
      const returned = new Map(
        lines.map((l) => [
          l.row,
          // Already out of the pending payment when it was registered.
          fromCents(moneyToCents(l.returned) - moneyToCents(l.written_off)),
        ]),
      );
      cardDueAfterReturns(
        group.rows.map((row) => ({
          due: row.card_due_amount,
          returned: returned.get(row) ?? 0,
          refund: row.refund_due,
        })),
        card_due,
      ).forEach(({ due, undiscounted, covered }, i) => {
        const row = group.rows[i];
        row.card_due_amount = due;
        const leaves_with_close =
          row.source === 'quick' && row.action === 'deliver' && !is_credit;
        row.card_undiscounted = leaves_with_close ? 0 : undiscounted;
        row.already_paid = fromCents(
          moneyToCents(row.already_paid) + moneyToCents(covered),
        );
      });
    }
  }

  /** Value a stop settled before (detailed path) gave back to the store. */
  private registeredReturnedValue(
    stop: SettleStopRecord,
    row: QuickCloseRow,
    { replaced, owed_again }: {
      replaced: ReadonlySet<number>;
      owed_again: ReadonlyMap<number, number>;
    },
  ): number {
    if (row.action === 'reject') {
      // A rejected remisión may have been delivered later by another way.
      return ['delivered', 'invoiced'].includes(stop.dispatch_note.status)
        ? 0
        : row.grand_total;
    }
    if (stop.status !== 'partial' || replaced.has(stop.return_dispatch_note_id)) {
      return 0;
    }
    // «Recaudar el total»: the operator charged it on purpose, to send the
    // missing goods later. Prepaid and credit stops never had that choice, and
    // money given back later as «lo sigue debiendo» does not make one up.
    const order_id = stop.dispatch_note.order_id;
    const again = owed_again.get(order_id) ?? 0;
    const was_prepaid =
      row.is_prepaid ||
      (again > 0 &&
        deriveStopIsPrepaid(
          this.withOrderBalance(
            stop,
            new Map([[order_id, Number(stop.dispatch_note.order?.remaining_balance ?? 0) - again]]),
          ),
        ));
    const chose_full =
      stop.partial_collection_mode === 'full' &&
      !was_prepaid &&
      stop.dispatch_note.order?.payment_form !== '2';
    return chose_full ? 0 : row.undelivered_amount;
  }

  /**
   * What happened to the returns of the stops settled before: balance written
   * off by stop, money already refunded by order, returns the store answered
   * with a replacement (those goods are owed, not their money), and money given
   * back without products that the order owes again (QUI-1397).
   */
  private async readRegisteredReturns(stops: ReadonlyArray<SettleStopRecord>) {
    const written_off = new Map<number, number>();
    const refunded = new Map<string, number>();
    const replaced = new Set<number>();
    const owed_again = new Map<number, number>();
    const settled = stops.filter((s) => ['partial', 'rejected'].includes(s.status));
    const settledAt = new Map<number, Date>();
    for (const stop of settled) {
      const order_id = stop.dispatch_note.order_id;
      if (order_id == null || !stop.settled_at) continue;
      const first = settledAt.get(order_id);
      if (!first || stop.settled_at < first) settledAt.set(order_id, stop.settled_at);
    }
    const order_ids = [...settledAt.keys()];
    const return_ids = settled
      .map((s) => s.return_dispatch_note_id)
      .filter((id): id is number => id != null);

    if (order_ids.length > 0) {
      const [adjustments, refunds] = await Promise.all([
        this.prisma.order_events.findMany({
          where: { order_id: { in: order_ids }, event_type: 'balance_adjusted' },
          select: { amount: true, payload: true },
        }),
        this.prisma.refunds.findMany({
          where: {
            order_id: { in: order_ids },
            state: { notIn: ['failed', 'cancelled'] },
          },
          select: { ...REFUND_OF_ORDER_SELECT, order_id: true, requested_at: true },
        }),
      ]);
      const return_note_ids = await this.readReturnNoteIds(refunds, return_ids);
      for (const event of adjustments) {
        const stop_id = (event.payload as { stop_id?: number } | null)?.stop_id;
        if (stop_id != null) written_off.set(stop_id, Number(event.amount ?? 0));
      }
      for (const refund of refunds) {
        const since = settledAt.get(refund.order_id);
        if (!since || !refund.requested_at || refund.requested_at < since) continue;
        if (isMoneyApartFromReturns(refund, return_note_ids)) {
          if (refund.order_effect === 'owed' && refund.state === 'completed') {
            owed_again.set(
              refund.order_id,
              (owed_again.get(refund.order_id) ?? 0) + Number(refund.amount),
            );
          }
          continue;
        }
        const key = `order:${refund.order_id}`;
        refunded.set(key, (refunded.get(key) ?? 0) + Number(refund.amount));
      }
    }
    if (return_ids.length > 0) {
      const replacements = await this.prisma.dispatch_notes.findMany({
        where: {
          related_dispatch_id: { in: return_ids },
          reason: 'replacement_shipment',
          status: { not: 'voided' },
        },
        select: { related_dispatch_id: true },
      });
      for (const note of replacements) replaced.add(note.related_dispatch_id);
    }
    return { written_off, refunded, replaced, owed_again };
  }

  /** Live credit notes of these returns; only a refund left as a discount needs them. */
  private async readReturnNoteIds(
    refunds: ReadonlyArray<{ order_effect: string | null }>,
    return_ids: number[],
  ): Promise<Set<number>> {
    if (return_ids.length === 0 || !refunds.some((r) => r.order_effect === 'discount')) {
      return new Set();
    }
    const returns = await this.prisma.dispatch_notes.findMany({
      where: {
        id: { in: return_ids },
        return_resolution: { is: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } } },
      },
      select: { return_resolution: { select: { credit_note_id: true } } },
    });
    return new Set(returns.flatMap((note) => note.return_resolution?.credit_note_id ?? []));
  }

  /** The stop as the detailed path would read it now, with this order balance. */
  private withOrderBalance(
    stop: SettleStopRecord,
    balances: ReadonlyMap<number, number>,
  ): SettleStopRecord {
    const note = stop.dispatch_note;
    const balance = note?.order_id != null ? balances.get(note.order_id) : undefined;
    if (balance === undefined) return stop;
    return {
      ...stop,
      dispatch_note: {
        ...note,
        order: { ...note.order, remaining_balance: balance },
      },
    };
  }

  /** Fields of a quick-close row that do not depend on the choice. */
  private baseQuickCloseRow(stop: SettleStopRecord) {
    const note = stop.dispatch_note;
    return {
      stop_id: stop.id as number,
      stop_sequence: stop.stop_sequence as number,
      dispatch_note_id: stop.dispatch_note_id as number,
      dispatch_number: note.dispatch_number as string,
      order_number: (note.order?.order_number ??
        note.sales_order?.order_number ??
        null) as string | null,
      customer_name:
        resolveCustomerSnapshotName(note.customer_name, note.customer) ?? '',
      grand_total: Number(note.grand_total ?? 0),
      is_installments:
        note.order?.payment_form === '2' &&
        note.order?.credit_type === 'installments',
    };
  }

  private quickCloseItems(
    stop: SettleStopRecord,
    undelivered: ReadonlyMap<number, number>,
  ): QuickCloseRow['items'] {
    return (stop.dispatch_note.dispatch_note_items ?? []).map(
      (line: SettleStopRecord) => {
        const dispatched = Number(line.dispatched_quantity);
        const back = undelivered.get(line.id) ?? 0;
        const product = line.product?.name ?? `Producto #${line.product_id}`;
        const variant = line.product_variant?.name ?? line.product_variant?.sku;
        return {
          id: line.id,
          name: variant ? `${product} · ${variant}` : product,
          sku: line.product_variant?.sku ?? line.product?.sku ?? null,
          dispatched_quantity: dispatched,
          undelivered_quantity: back,
          delivered_quantity: dispatched - back,
          total: noteLineTotal(line),
          undelivered_amount: fromCents(undeliveredLineCents(line, back)),
        };
      },
    );
  }

  /** Row of a stop settled before (detailed path): shown as it was recorded. */
  private registeredQuickCloseRow(stop: SettleStopRecord): QuickCloseRow {
    const base = this.baseQuickCloseRow(stop);
    const delivered = stop.status === 'delivered' || stop.status === 'partial';
    const is_prepaid = deriveStopIsPrepaid(stop);
    const undelivered_amount = Number(stop.undelivered_amount ?? 0);
    const collected =
      Number(stop.collected_amount ?? 0) + Number(stop.anticipo_amount ?? 0);
    const withholding = Number(stop.withholding_amount ?? 0);
    const card_due = resolveNoteCardTerminalDue(stop.dispatch_note);
    const written_off =
      stop.partial_collection_mode === 'delivered_only' ? undelivered_amount : 0;
    const is_credit = stop.dispatch_note.order?.payment_form === '2';
    return {
      ...base,
      source: 'registered',
      action: delivered
        ? 'deliver'
        : stop.status === 'rejected'
          ? 'reject'
          : 'release',
      delivered_amount: delivered
        ? fromCents(moneyToCents(base.grand_total) - moneyToCents(undelivered_amount))
        : 0,
      undelivered_amount,
      already_paid:
        !delivered || (is_credit && !is_prepaid)
          ? 0
          : fromCents(
              Math.max(
                moneyToCents(base.grand_total) -
                  moneyToCents(collected) -
                  moneyToCents(withholding) -
                  moneyToCents(written_off) -
                  moneyToCents(card_due),
                0,
              ),
            ),
      collected_amount: delivered && !is_prepaid ? collected : 0,
      max_collected: collected,
      withholding_amount: withholding,
      payment_method:
        !stop.payment_method || stop.payment_method === 'prepaid'
          ? 'cash'
          : stop.payment_method,
      ...(stop.payment_breakdown
        ? { payment_breakdown: stop.payment_breakdown }
        : {}),
      is_prepaid,
      needs_withholding: false,
      card_due_amount: delivered ? card_due : 0,
      // These need the whole order: see `assignReturnedMoney`.
      refund_due: 0,
      credit_undiscounted: 0,
      card_undiscounted: 0,
      items: this.quickCloseItems(
        stop,
        returnedUnitsByLine(
          stop.dispatch_note.dispatch_note_items ?? [],
          stop.return_dispatch_note?.dispatch_note_items ?? [],
        ),
      ),
      error: null,
    };
  }

  /**
   * One pending stop with the user's choice: the row to show and the plan to
   * write. A rule that fails is reported on the row (`error`) and gives no plan.
   */
  private async prepareQuickCloseStop(
    route: { id: number; status: string },
    stop: SettleStopRecord,
    choice: QuickCloseStopDto | undefined,
    store_id: number,
    user_id: number | undefined,
  ): Promise<{
    row: QuickCloseRow;
    plan: PreparedStopSettle | PreparedStopRelease | null;
    /** Order balance once this stop's payment is applied. */
    order_balance: number | null;
  }> {
    const action = choice?.action ?? 'deliver';
    const note = stop.dispatch_note;
    const base = this.baseQuickCloseRow(stop);
    const is_prepaid = deriveStopIsPrepaid(stop);
    const pending = derivePendingAmount(stop);
    const card_due = resolveNoteCardTerminalDue(note);
    const is_credit = note.order?.payment_form === '2';

    const undelivered = new Map<number, number>();
    if (action === 'deliver') {
      for (const item of choice?.items ?? []) {
        if (item.undelivered_quantity > 0) {
          undelivered.set(item.dispatch_note_item_id, item.undelivered_quantity);
        }
      }
    }
    const is_partial = undelivered.size > 0;
    const items = this.quickCloseItems(stop, undelivered);
    const undelivered_amount = fromCents(
      items.reduce((acc, i) => acc + moneyToCents(i.undelivered_amount), 0),
    );

    // What the driver must bring. A credit sale keeps its whole debt in
    // cartera, so its partial collects like a complete delivery.
    const owes_nothing = is_prepaid || pending <= 0;
    const delivered_only = is_partial && !owes_nothing && !is_credit;
    const expected = delivered_only
      ? fromCents(
          Math.max(moneyToCents(pending) - moneyToCents(undelivered_amount), 0),
        )
      : owes_nothing
        ? 0
        : pending;
    const needs_withholding =
      action === 'deliver' && !!note.customer?.is_withholding_agent && !owes_nothing;
    const breakdown = needs_withholding ? choice?.withholding_breakdown : undefined;
    const withholding = fromCents(
      moneyToCents(breakdown?.retefuente) +
        moneyToCents(breakdown?.reteiva) +
        moneyToCents(breakdown?.reteica),
    );
    const max_collected = fromCents(
      Math.max(moneyToCents(expected) - moneyToCents(withholding), 0),
    );
    const collected =
      base.is_installments && choice?.collected_amount !== undefined
        ? choice.collected_amount
        : max_collected;
    const method = choice?.payment_method ?? 'cash';

    const delivering = action === 'deliver';
    const row: QuickCloseRow = {
      ...base,
      source: 'quick',
      action,
      delivered_amount: delivering
        ? fromCents(moneyToCents(base.grand_total) - moneyToCents(undelivered_amount))
        : 0,
      undelivered_amount,
      already_paid: delivering
        ? fromCents(
            Math.max(
              moneyToCents(base.grand_total) -
                moneyToCents(pending) -
                moneyToCents(card_due),
              0,
            ),
          )
        : 0,
      collected_amount: delivering ? collected : 0,
      max_collected: delivering ? max_collected : 0,
      withholding_amount: delivering ? withholding : 0,
      payment_method: method,
      is_prepaid,
      needs_withholding,
      card_due_amount: delivering ? card_due : 0,
      // These need the whole order: see `assignReturnedMoney`.
      refund_due: 0,
      credit_undiscounted: 0,
      card_undiscounted: 0,
      items,
      error: null,
    };

    try {
      if (action === 'release') {
        const plan = await this.prepareRelease(
          route,
          stop.id,
          QUICK_CLOSE_RELEASE_REASON,
          user_id,
          stop,
        );
        return { row, plan, order_balance: null };
      }
      const dto: SettleStopDto = !delivering
        ? {
            result: 'rejected',
            collected_amount: 0,
            change_amount: 0,
            payment_method: 'cash',
            reason: QUICK_CLOSE_REJECT_REASON,
          }
        : {
            result: is_partial ? 'partial' : 'delivered',
            collected_amount: collected,
            change_amount: 0,
            payment_method: owes_nothing ? 'prepaid' : method,
            ...(is_partial
              ? {
                  partial_items: [...undelivered].map(
                    ([dispatch_note_item_id, undelivered_quantity]) => ({
                      dispatch_note_item_id,
                      undelivered_quantity,
                      serial_number_ids: choice?.items?.find(
                        (i) => i.dispatch_note_item_id === dispatch_note_item_id,
                      )?.serial_number_ids,
                      reason: 'rejected_by_customer' as const,
                      disposition: 'restock' as const,
                    }),
                  ),
                  partial_collection_mode: delivered_only
                    ? ('delivered_only' as const)
                    : ('full' as const),
                }
              : {}),
            ...(withholding > 0
              ? {
                  withholding_amount: withholding,
                  withholding_breakdown: {
                    ...(breakdown?.retefuente ? { retefuente: breakdown.retefuente } : {}),
                    ...(breakdown?.reteiva ? { reteiva: breakdown.reteiva } : {}),
                    ...(breakdown?.reteica ? { reteica: breakdown.reteica } : {}),
                  },
                }
              : {}),
          };
      const plan = await this.prepareSettle(
        route,
        stop.id,
        dto,
        store_id,
        user_id,
        stop,
      );
      if (plan.kind === 'idempotent') {
        return { row, plan: null, order_balance: null };
      }
      return { row, plan, order_balance: this.balanceAfterSettle(plan) };
    } catch (err) {
      if (!(err instanceof HttpException)) throw err;
      row.error = err.message;
      return { row, plan: null, order_balance: null };
    }
  }

  /**
   * QUI-1376 — quick close, step 2: settle or release every pending stop AND
   * close the route in ONE transaction. All or nothing.
   *
   * - Same writes as the detailed path (`applySettleInTx`, `applyReleaseInTx`,
   *   `closeRouteInTx`) and same post-commit effects, in the same order.
   * - Repeated or simultaneous confirmations serialize on the route row: the
   *   second one finds it closed and answers `already_closed` writing nothing.
   * - `preview_token` must match what the server computes now; otherwise 409
   *   and nothing is written: the user never confirms figures they did not see.
   */
  async quickClose(id: number, dto: QuickCloseDto) {
    const store_id = this.getStoreId();
    const user_id = RequestContextService.getContext()?.user_id;
    const alreadyClosed = async () => {
      const route = await this.getRoute(id, store_id);
      return { already_closed: true, route };
    };

    let computed: QuickCloseComputation;
    try {
      computed = await this.computeQuickClose(id, dto.stops ?? [], store_id, user_id);
    } catch (err) {
      if (this.isAlreadyClosedError(err)) return alreadyClosed();
      throw err;
    }
    const { route, rows, summary, plans } = computed;

    const invalid = rows.filter((r) => r.error);
    if (invalid.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_BATCH_INVALID,
        `No se cerró la ruta ni se guardó ningún cambio. ${invalid
          .map((r) => `${r.dispatch_number} (${r.customer_name}): ${r.error}`)
          .join(' | ')}`,
        { errors: invalid.map((r) => ({ stop_id: r.stop_id, message: r.error })) },
      );
    }
    if (computed.token !== dto.preview_token) this.throwQuickCloseStale();

    const declared = declaredCashFromReceived(dto.received_total, summary);
    if (!declared) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_QUICK_CLOSE_DIFFERENCE,
        `El faltante supera el efectivo esperado (${summary.expected_cash}). Si una transferencia o un datáfono no llegó, corrige esa remisión en la tabla.`,
      );
    }
    const reason = dto.difference_reason?.trim();
    if (declared.difference !== 0 && !reason) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_QUICK_CLOSE_DIFFERENCE,
        'Escribe el motivo de la diferencia antes de cerrar la ruta.',
      );
    }
    if (
      !dto.cash_register_session_id &&
      (await this.cashSettlement.isCashRegisterRequired())
    ) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_CASH_SESSION_REQUIRED,
      );
    }
    const difference_note =
      declared.difference !== 0
        ? `${declared.difference > 0 ? 'Sobrante' : 'Faltante'}: ${reason}`
        : undefined;
    const closeDto: CloseDispatchRouteDto = {
      declared_cash: declared.declared_cash,
      cash_register_session_id: dto.cash_register_session_id,
      // The close appends it to the notes the route already had.
      notes: difference_note,
      item_serials: dto.item_serials,
    };
    const rowByStop = new Map(rows.map((r) => [r.stop_id, r]));

    // Before writing: each settle notes it for the work after the commit.
    markLaterPartials(plans);
    let result: Awaited<ReturnType<RouteFlowService['closeRouteInTx']>>;
    let applied: Array<AppliedSettle | null>;
    try {
      ({ result, applied } = await this.prisma.$transaction(
        async (tx) => {
          await this.lockQuickClose(tx, id, store_id, computed);
          const applied: Array<AppliedSettle | null> = [];
          for (const plan of plans) {
            try {
              if (plan.kind === 'release') {
                await this.applyReleaseInTx(tx, plan, false);
                applied.push(null);
              } else {
                applied.push(await this.applySettleInTx(tx, plan, false));
              }
            } catch (err) {
              this.throwQuickCloseStopFailed(rowByStop.get(plan.stop_id), err);
            }
          }
          const result = await this.closeRouteInTx(
            tx,
            id,
            closeDto,
            store_id,
            user_id,
            computed.final_balances,
          );
          return { result, applied };
        },
        // Same limits as `settleStopsAtomically`: only writes happen inside.
        { timeout: 60_000, maxWait: 10_000 },
      ));
    } catch (err) {
      if (this.isAlreadyClosedError(err)) return alreadyClosed();
      throw err;
    }

    const effects = this.runQuickCloseEffects(
      plans,
      applied,
      result,
      store_id,
      user_id,
    );
    // Everything is committed. A long route keeps applying its effects after
    // the answer instead of leaving the user waiting (or a proxy timing out).
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      effects,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, QUICK_CLOSE_EFFECTS_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);

    const collected_order_ids = new Set<number>();
    for (const plan of plans) {
      const order_id =
        plan.kind === 'settle' ? this.collectedOrderId(plan) : null;
      if (order_id != null) collected_order_ids.add(order_id);
    }
    return {
      already_closed: false,
      route: this.withDerivedStopPrepaid(result.updated),
      collected_order_ids: [...collected_order_ids],
    };
  }

  /**
   * Post-commit effects of the quick close, in the order the detailed path
   * produces them: each stop (payment, then stock), then the route close.
   * Never rejects: the route is already closed.
   */
  private async runQuickCloseEffects(
    plans: QuickCloseComputation['plans'],
    applied: Array<AppliedSettle | null>,
    result: Awaited<ReturnType<RouteFlowService['closeRouteInTx']>>,
    store_id: number,
    user_id: number | undefined,
  ): Promise<void> {
    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];
      if (plan.kind === 'release') continue;
      this.announceKitchen(applied[i]?.kitchen_ticket_ids);
      const payload = applied[i]?.deliveredEventPayload ?? null;
      await this.emitSettleSideEffects(
        plan,
        // The route is already closed, so the order would reach `finished` on
        // its FIRST delivered remisión, before the stock of the others leaves.
        // The close reconciles every order once, below.
        payload ? { ...payload, defer_order_reconcile: true } : null,
        true,
      );
    }
    try {
      await this.emitCloseSideEffects(result, store_id, user_id);
    } catch (err) {
      this.logger.error(
        `[quickClose] Ruta #${result.updated.id}: falló un efecto posterior al cierre (la ruta SÍ quedó cerrada): ${
          err instanceof Error ? err.message : String(err)
        }`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }

  private isAlreadyClosedError(err: unknown): boolean {
    return (
      err instanceof VendixHttpException &&
      err.errorCode === ErrorCodes.DISPATCH_ROUTE_ALREADY_CLOSED.code
    );
  }

  private throwQuickCloseStale(): never {
    throw new VendixHttpException(
      ErrorCodes.DISPATCH_ROUTE_QUICK_CLOSE_STALE,
      'La ruta cambió mientras la revisabas (otra persona registró algo o entró un pago). No se guardó nada: revisa la tabla y vuelve a cerrar.',
    );
  }

  /** Names the remisión that stopped the close. Thrown inside the tx. */
  private throwQuickCloseStopFailed(
    row: QuickCloseRow | undefined,
    err: unknown,
  ): never {
    const label = row
      ? `la remisión ${row.dispatch_number} (${row.customer_name})`
      : 'una remisión';
    if (!(err instanceof HttpException)) {
      this.logger.error(
        `[quickClose] Falló ${label}: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
    }
    const why =
      err instanceof HttpException
        ? err.message
        : 'ocurrió un error al guardarla. Inténtalo de nuevo';
    throw new VendixHttpException(
      ErrorCodes.DISPATCH_ROUTE_QUICK_CLOSE_FAILED,
      `No se cerró la ruta ni se guardó ningún cambio por ${label}: ${why}`,
    );
  }

  /**
   * First statements of the quick-close transaction: lock the route, then the
   * orders it collects, and require both as they were when the figures were
   * computed (a payment approved meanwhile must not be collected twice).
   */
  private async lockQuickClose(
    tx: Prisma.TransactionClient,
    id: number,
    store_id: number,
    computed: QuickCloseComputation,
  ): Promise<void> {
    const locked = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM dispatch_routes
      WHERE id = ${id} AND store_id = ${store_id}
      FOR UPDATE
    `;
    if (locked[0]?.status === 'closed') {
      throw new VendixHttpException(ErrorCodes.DISPATCH_ROUTE_ALREADY_CLOSED);
    }
    if (locked[0]?.status !== computed.route.status) this.throwQuickCloseStale();

    const order_ids = [...computed.initial_balances.keys()];
    if (order_ids.length === 0) return;
    const orders = await tx.$queryRaw<
      { id: number; remaining_balance: Prisma.Decimal | null }[]
    >`
      SELECT id, remaining_balance FROM orders
      WHERE store_id = ${store_id} AND id IN (${Prisma.join(order_ids)})
      ORDER BY id
      FOR UPDATE
    `;
    const unchanged =
      orders.length === order_ids.length &&
      orders.every(
        (o) =>
          moneyToCents(o.remaining_balance) ===
          moneyToCents(computed.initial_balances.get(Number(o.id))),
      );
    if (!unchanged) this.throwQuickCloseStale();
  }

  /**
   * QUI-1127 — when the truck comes back (route close), receive the
   * customer-return remisión of every partial stop so the
   * `dispatch_note.received` listener restocks the non-discarded lines. Until
   * then the goods are on the vehicle and must not be sellable.
   *
   * Post-commit and isolated per return: a failure leaves that return
   * `confirmed` (receivable from Remisiones) and never fails the close. A
   * return already received/voided by hand is skipped.
   */
  private async receivePartialReturnsAfterClose(
    stops: Array<{
      id: number;
      result?: string | null;
      return_dispatch_note?: { id: number; status: string } | null;
    }>,
    route_id: number,
  ): Promise<boolean> {
    let received = true;
    for (const stop of stops) {
      const ret = stop.return_dispatch_note;
      if (stop.result !== 'partial' || !ret || ret.status !== 'confirmed') {
        continue;
      }
      try {
        await this.dispatchNoteFlow.receive(ret.id);
      } catch (error) {
        received = false;
        this.logger.error(
          `[close] Planilla #${route_id} parada #${stop.id}: no se pudo recibir la devolución #${ret.id} (queda confirmada; recíbela desde Remisiones): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return received;
  }

  /**
   * QUI-1376 — finishes, once, what the server did not get to do after saving
   * these settles and the close of ONE route (`RouteEffectsJob`). Every step
   * recognizes what was already done, so nothing is charged, booked or announced
   * twice. Runs inside the store context of the route.
   */
  async resumePendingEffects(
    route_id: number,
    rows: ReadonlyArray<PendingEffectsRow>,
  ): Promise<void> {
    const store_id = this.getStoreId();
    const route = await this.getRoute(route_id, store_id);
    const finished: number[] = [];
    /** Order → who settled it. */
    const orders = new Map<number, number | null>();
    for (const row of rows) {
      if (row.action !== 'settle') continue;
      const input = row.input as SettleEffectsInput;
      const stop = route.stops.find((s: { id: number }) => s.id === row.stop_id);
      // Undone meanwhile: applying it now would charge what no longer exists.
      if (route.status === 'voided' || stop?.status !== input.result) {
        this.logger.warn(
          `Ruta #${route_id} parada #${row.stop_id}: ya no está como se liquidó; no se retoman sus efectos`,
        );
        await finishEffects(this.prisma, row.id, 'skipped');
        continue;
      }
      const complete = await this.asSettlingUser(input.user_id, () =>
        this.resumeSettle(row, input),
      );
      if (!complete) continue;
      finished.push(row.id);
      if (input.delivered) {
        const order_id = await this.reconcilableOrderId(stop);
        if (order_id != null) orders.set(order_id, input.user_id);
      }
    }
    // The order goes last: it reaches `finished` with its payments and stock in.
    for (const [order_id, user_id] of orders) {
      await this.asSettlingUser(user_id, () =>
        this.orderFlowService.reconcileOrderFromDispatch(order_id, store_id),
      );
    }
    for (const id of finished) await finishEffects(this.prisma, id);

    const close = rows.find((row) => row.action === 'close');
    if (!close) return;
    if (route.status !== 'closed') {
      await finishEffects(this.prisma, close.id, 'skipped');
      return;
    }
    const { user_id, ...totals } = close.input as CloseEffectsInput;
    await this.asSettlingUser(user_id, () =>
      this.emitCloseSideEffects(
        { updated: route, totals, history_id: close.id },
        store_id,
        user_id ?? undefined,
        true,
      ),
    );
  }

  /** Same person as in the original request, so every record keeps its author. */
  private asSettlingUser<T>(user_id: number | null, fn: () => Promise<T>): Promise<T> {
    const context = RequestContextService.getContext();
    return context && user_id != null
      ? RequestContextService.runIsolated({ ...context, user_id }, fn)
      : fn();
  }

  private async isUnpaidUndoneSale(
    row: PendingEffectsRow,
    order_id: number | null,
  ): Promise<boolean> {
    if (order_id == null) return false;
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id, store_id: row.store_id },
      select: { state: true },
    });
    if (order?.state !== 'cancelled' && order?.state !== 'refunded') return false;
    const key = `dispatch_route_stop:${row.stop_id}`;
    const paid = await this.prisma.payments.findFirst({
      where: {
        order_id,
        OR: [
          { gateway_reference: key },
          { gateway_reference: { startsWith: `${key}:` } },
        ],
      },
      select: { id: true },
    });
    if (paid) return false;
    this.logger.error(
      `Ruta #${row.route_id} parada #${row.stop_id}: la orden #${order_id} está ${order.state} y el recaudo no alcanzó a registrarse; hay que revisarlo a mano`,
    );
    return true;
  }

  /** Rebuilds the settle from its note and runs its effects again. */
  private async resumeSettle(
    row: PendingEffectsRow,
    input: SettleEffectsInput,
  ): Promise<boolean> {
    const user_id = input.user_id ?? undefined;
    const withholding_breakdown = input.withholding_breakdown ?? undefined;
    // The sale was undone while its payment was missing: nothing to charge.
    const undone = await this.isUnpaidUndoneSale(row, input.order_id);
    const paymentInput: PaymentReceivedInput | null = input.payment && !undone
      ? {
          store_id: row.store_id,
          route_id: row.route_id,
          stop_id: row.stop_id,
          dispatch_note_id: input.dispatch_note_id,
          customer_id: input.customer_id,
          sales_order_id: input.sales_order_id,
          amount: input.payment.amount,
          payment_method: input.payment.method,
          user_id,
          withholding_breakdown,
        }
      : null;
    const plan: PreparedStopSettle = {
      kind: 'settle',
      route_id: row.route_id,
      stop_id: row.stop_id,
      store_id: row.store_id,
      user_id,
      dto: {
        result: input.result,
        withholding_breakdown,
        payment_breakdown: input.payment_breakdown ?? undefined,
      } as SettleStopDto,
      stop: {
        dispatch_note_id: input.dispatch_note_id,
        dispatch_note: {
          customer_id: input.customer_id,
          sales_order_id: input.sales_order_id,
          order_id: input.order_id,
        },
      },
      from_status: 'pending',
      stopIsPrepaid: input.prepaid,
      net: input.net,
      collected: input.collected,
      anticipo: 0,
      change: 0,
      withholding: undone ? 0 : input.withholding,
      paymentInput,
      partial: input.partial
        ? {
            collection_mode: input.partial
              .collection_mode as dispatch_route_partial_collection_enum,
            undelivered_amount: input.partial.undelivered_amount,
            from_card: false,
            lines: [],
            return_reason: dispatch_note_reason_enum.cancellation,
          }
        : null,
      ...(input.later_partial_stop_ids
        ? { later_partial_stop_ids: input.later_partial_stop_ids }
        : {}),
      history_id: row.id,
      resumed_steps: row.steps,
    };
    return this.emitSettleSideEffects(
      plan,
      input.delivered
        ? { ...input.delivered, defer_order_reconcile: true, replayed: true }
        : null,
      true,
    );
  }

  /** D12: opciones del cierre — ¿caja obligatoria? + sesiones abiertas de quien liquida (B20). */
  async getCloseOptions(id: number) {
    const store_id = this.getStoreId();
    await this.getRoute(id, store_id); // 404 si no es de la tienda
    const user_id = RequestContextService.getContext()?.user_id;
    const [cash_required, sessions] = await Promise.all([
      this.cashSettlement.isCashRegisterRequired(),
      this.cashSettlement.listOpenSessions(store_id, user_id),
    ]);
    return { cash_required, sessions };
  }

  /**
   * Plan Despacho Economía — FASE 5 paso 16.
   * Calcula el costo del ejecutor y emite `dispatch_route.settlement` cuando
   * el costo es > 0. Reglas:
   *   - Interno con sueldo (driver_user_id sin `is_primary_driver_external`):
   *     costo 0 — la nómina no es parte del modelo.
   *   - Externo (carrier | third_party_provider | vehículo externo): el método
   *     define `generates_transport_cost`. Si es `none`, costo 0.
   *     Si es `per_route`, `gross_cost = settlement_rate` (vehicle) o el monto
   *     convenido (carrier — se negocia, default `0` si no hay nada).
   *     Si es `per_delivery`, `gross_cost = settlement_rate × entregas_que_cuentan`.
   *
   * El cálculo se hace best-effort: si algo falla, la ruta sigue cerrada y el
   * evento simplemente no se emite (con log warn).
   */
  private async maybeEmitRouteSettlement(
    route: any,
    store_id: number,
    user_id: number | undefined,
    work: PostCommitWork,
    resumed: boolean,
  ): Promise<void> {
    try {
      const carrier_id = route.external_carrier_supplier_id ?? null;
      const vehicle_id = route.vehicle_id ?? null;
      let gross_cost = 0;
      let settlement_type: 'none' | 'per_delivery' | 'per_route' = 'none';
      let deliveries_count = 0;

      if (vehicle_id) {
        const vehicle = await this.prisma.vehicles.findFirst({
          where: { id: vehicle_id, store_id },
        });
        if (vehicle && vehicle.settlement_type && vehicle.settlement_type !== 'none') {
          settlement_type = vehicle.settlement_type;
          const rate = Number(vehicle.settlement_rate || 0);
          if (vehicle.settlement_type === 'per_route') {
            gross_cost = rate;
          } else if (vehicle.settlement_type === 'per_delivery') {
            // Cuentan: delivered. rejected/released no cuentan. `partial` se
            // acepta solo por LECTURA de paradas históricas liquidadas antes de
            // la regla "sin pago parcial"; ninguna parada nueva puede tenerlo.
            deliveries_count = (route.stops ?? []).filter(
              (s: any) =>
                s.result === 'delivered' || s.result === 'partial',
            ).length;
            gross_cost = rate * deliveries_count;
          }
        }
      } else if (carrier_id) {
        // Carrier externo. La tarifa en v1 se negocia fuera del sistema: si el
        // método define `generates_transport_cost=per_route`, usamos el
        // settlement_rate del VEHÍCULO REFERENCIADO POR EL MÉTODO si existe;
        // si no, 0 (operación manual posterior). Por ahora, sólo emitimos si
        // el método marca costo.
        const method_id = route.shipping_method_id ?? null;
        if (method_id) {
          const method = await this.prisma.shipping_methods.findFirst({
            where: { id: method_id, is_system: false },
          });
          if (
            method &&
            method.generates_transport_cost &&
            method.generates_transport_cost !== 'none'
          ) {
            settlement_type = method.generates_transport_cost;
            if (settlement_type === 'per_route') {
              const def_vehicle = method.default_vehicle_id
                ? await this.prisma.vehicles.findFirst({
                    where: { id: method.default_vehicle_id, store_id },
                  })
                : null;
              gross_cost = Number(def_vehicle?.settlement_rate || 0);
            } else {
              deliveries_count = (route.stops ?? []).filter(
                (s: any) =>
                  s.result === 'delivered' || s.result === 'partial',
              ).length;
              const def_vehicle = method.default_vehicle_id
                ? await this.prisma.vehicles.findFirst({
                    where: { id: method.default_vehicle_id, store_id },
                  })
                : null;
              const rate = Number(def_vehicle?.settlement_rate || 0);
              gross_cost = rate * deliveries_count;
            }
          }
        }
      }

      // No emitir cuando el costo es 0 — la ruta cerrada sin costo no genera
      // CxP ni retención.
      if (gross_cost <= 0) return;

      void this.emitTracked(work, 'dispatch_route.settlement', {
        ...(resumed ? { replayed: true } : {}),
        route_id: route.id,
        route_number: route.route_number,
        store_id,
        organization_id:
          route.stores?.organization_id ??
          RequestContextService.getContext()?.organization_id,
        transporter_supplier_id: carrier_id,
        gross_cost,
        deliveries_count,
        settlement_type,
        user_id,
      });
    } catch (err: any) {
      this.logger.warn(
        `Planilla #${route.id} cerrada, pero el cálculo del costo falló: ${err?.message}. No se emite settlement.`,
      );
    }
  }

  /**
   * Void a route. Frees dispatch_notes (so they can be reassigned to another
   * planilla) by releasing any stops that are not yet in a terminal state.
   * Settled stops are NOT auto-released because the cash movements /
   * withholding calculations linked to them have already hit the ledger and
   * a manual adjustment is required to reverse them.
   */
  async void(id: number, dto: VoidDispatchRouteDto) {
    const store_id = this.getStoreId();
    const user_id = RequestContextService.getContext()?.user_id;
    const route = await this.getRoute(id, store_id);
    if (route.status === 'closed') {
      throw new BadRequestException(
        'No se puede anular una ruta cerrada. Solicita una nota de ajuste manual.',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lockOpenRouteInTx(tx, id, store_id);
      // Auto-release stops that are still in non-terminal states (pending or
      // in_progress) so their dispatch_notes can be reassigned. Settled stops
      // stay as-is because reversing their cash/AR impact requires manual
      // accounting entries outside the scope of an "anular".
      const releasable = await tx.dispatch_route_stops.findMany({
        where: { route_id: id, status: { in: ['pending', 'in_progress'] } },
        select: { id: true, status: true },
      });
      for (const stop of releasable) {
        await tx.dispatch_route_stops.update({
          where: { id: stop.id },
          data: {
            status: 'released',
            result: 'released',
            released_at: new Date(),
            notes: dto.notes
              ? `Anulada ruta: ${dto.reason}. ${dto.notes}`
              : `Anulada ruta: ${dto.reason}`,
            updated_at: new Date(),
          },
        });
        await tx.dispatch_route_stop_history.create({
          data: {
            stop_id: stop.id,
            action: 'void',
            from_status: stop.status,
            to_status: 'released',
            reason: dto.reason,
            released_by: user_id,
          },
        });
      }

      const updated_route = await tx.dispatch_routes.update({
        where: { id },
        data: {
          status: 'voided',
          voided_at: new Date(),
          voided_by_user_id: user_id,
          void_reason: dto.reason,
          notes: dto.notes ?? route.notes,
          updated_at: new Date(),
        },
        include: ROUTE_INCLUDE,
      });

      return updated_route;
    });

    this.eventEmitter.emit('dispatch_route.voided', {
      route_id: id,
      route_number: updated.route_number,
      store_id,
      user_id,
      reason: dto.reason,
    });
    emitCarrierRouteUpdated(this.eventEmitter, store_id, updated, 'voided');

    this.logger.log(`Planilla #${id} anulada: ${dto.reason}`);
    return this.withDerivedStopPrepaid(updated);
  }

  async generatePdf(id: number): Promise<Buffer> {
    const store_id = this.getStoreId();
    const route = await this.getRouteForPdf(id, store_id);
    // Consolidated goods-out summary (sum of dispatched_quantity per product
    // across all non-released stops) rendered as the last PDF page.
    const articles = aggregateArticleExits(route.stops);
    const print_config = await this.readPrintConfig(store_id);
    return this.pdfExport.generate(route, articles, print_config);
  }

  /**
   * Reads `receipts.printing.dispatch_route` for the store — the paper the
   * planilla is printed on. Same tenant-safe shape as
   * {@link readOrderStateUpdateMode} in OrderFlowService: `findFirst` (never
   * `findUnique`, which breaks under the scope merge) and a total fallback, so
   * a missing settings row or a read failure prints the default sheet instead
   * of failing the download.
   *
   * Scope is the STORE: printing is not inherited from the organization.
   */
  private async readPrintConfig(
    store_id: number,
  ): Promise<PrintDocumentConfig> {
    const fallback = PRINT_DEFAULTS.dispatch_route;
    try {
      const row = await this.prisma.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      });
      const settings = (row?.settings ?? {}) as {
        receipts?: { printing?: PrintingSettings };
      };
      const config = settings.receipts?.printing?.dispatch_route;
      if (!config) return fallback;
      // The builder re-validates the format and clamps the margin; passing the
      // stored values through keeps a single validation point.
      return { ...fallback, ...config };
    } catch (error) {
      this.logger.warn(
        `No se pudo leer la configuración de impresión de la tienda #${store_id}; se usa el formato por defecto: ${
          (error as Error).message
        }`,
      );
      return fallback;
    }
  }
}
