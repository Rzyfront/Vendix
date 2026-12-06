import {
  Injectable,
  NotFoundException,
  BadRequestException,
  HttpException,
  Logger,
} from '@nestjs/common';
import {
  Prisma,
  dispatch_route_status_enum,
  dispatch_route_stop_status_enum,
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
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import {
  CloseDispatchRouteDto,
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
import { DispatchNoteDeliveredEvent } from '../../dispatch-notes/types/dispatch-note-delivered-event.type';

/**
 * Stop read used by the settle validation: the dispatch note with its live
 * payment signals (derived prepaid / pending), order credit form and the
 * customer's withholding-agent flag.
 */
const SETTLE_STOP_INCLUDE = {
  dispatch_note: {
    select: {
      id: true,
      dispatch_number: true,
      grand_total: true,
      customer_id: true,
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
          remaining_balance: true,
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
}

/** A validated release of ONE stop, ready to be written in a transaction. */
interface PreparedStopRelease {
  kind: 'release';
  route_id: number;
  stop_id: number;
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
      dispatch_note: {
        select: {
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
              remaining_balance: true,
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
 * PDF-only include: a clone of {@link ROUTE_INCLUDE} that additionally pulls the
 * dispatch_note LINES (`dispatch_note_items`) so the PDF can build the
 * consolidated "DETALLE DE SALIDA DE ARTÍCULOS" page (sum of
 * `dispatched_quantity` per product across the route).
 *
 * Kept separate from `ROUTE_INCLUDE` on purpose so the plain
 * `GET /store/dispatch-routes/:id` response is NOT inflated with line items.
 * The lines are nested under the already-scoped `dispatch_routes` query, so no
 * extra model registration in `StorePrismaService` is required.
 */
const ROUTE_PDF_INCLUDE = {
  vehicle: true,
  driver_user: {
    select: { id: true, first_name: true, last_name: true, document_number: true },
  },
  origin_location: { select: { id: true, name: true, code: true } },
  stops: {
    orderBy: { stop_sequence: 'asc' as const },
    include: {
      dispatch_note: {
        select: {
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
          order_id: true,
          needs_collection: true,
          customer_address: true,
          sales_order: { select: { id: true, order_number: true, status: true } },
          invoice: { select: { payment_date: true } },
          order: {
            select: {
              id: true,
              remaining_balance: true,
              payment_form: true,
              credit_type: true,
              shipping_address_snapshot: true,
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
          // PDF-only: lines feed the consolidated article-exit detail page.
          dispatch_note_items: {
            select: {
              product_id: true,
              product_variant_id: true,
              ordered_quantity: true,
              dispatched_quantity: true,
              product: {
                select: {
                  name: true,
                  sku: true,
                  barcode: true,
                  stock_unit: true,
                },
              },
              product_variant: { select: { sku: true, name: true } },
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
}

@Injectable()
export class RouteFlowService {
  private readonly logger = new Logger(RouteFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly cashSettlement: CashSettlementService,
    private readonly pdfExport: PdfExportService,
    private readonly orderFlowService: OrderFlowService,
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
    return this.withDerivedStopPrepaid(route);
  }

  /**
   * Overwrite each stop's `is_prepaid` with the value DERIVED from the linked
   * note/order live payment state. The persisted `dispatch_route_stops.is_prepaid`
   * is frozen at stop creation and must NOT be trusted on read — a paid order
   * keeps `false` and would be charged again. Every read path (totals, close
   * cash filter, settle gate, PDF, route response) consumes the result of
   * `getRoute`, so deriving here keeps all of them consistent.
   */
  private withDerivedStopPrepaid<
    R extends {
      stops: Array<{
        is_prepaid: boolean;
        dispatch_note?: {
          grand_total?: unknown;
          customer_name?: string | null;
          customer?: {
            legal_name?: string | null;
            first_name?: string | null;
            last_name?: string | null;
          } | null;
          needs_collection?: boolean | null;
          invoice?: { payment_date: Date | null } | null;
          order?: { remaining_balance: Prisma.Decimal | null } | null;
        } | null;
      }>;
    },
  >(route: R): R {
    return {
      ...route,
      stops: route.stops.map((stop) => ({
        ...stop,
        is_prepaid: deriveStopIsPrepaid(stop),
        // Live amount still to collect (see `derivePendingAmount`).
        pending_amount: derivePendingAmount(stop),
        dispatch_note: stop.dispatch_note
          ? {
              ...stop.dispatch_note,
              customer_name: resolveCustomerSnapshotName(
                stop.dispatch_note.customer_name,
                stop.dispatch_note.customer,
              ),
            }
          : stop.dispatch_note,
      })),
    };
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
    for (const note of notes) {
      if (note.status !== 'draft') continue;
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
    for (const payload of payloads) {
      this.eventEmitter.emit('dispatch_note.confirmed', payload);
    }
  }

  /**
   * Transition a route: draft → dispatched.
   * Locks the stops (no more add/remove) and sets dispatch_started_at.
   */
  async dispatch(id: number, opts?: ExpectedDriverOpts) {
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
      const notes: ConfirmableNote[] = updated_route.stops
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
    const dispatchedOrderIds: number[] = [];
    for (const stop of updated.stops) {
      const oid = stop.dispatch_note?.order_id;
      if (typeof oid === 'number' && !dispatchedOrderIds.includes(oid)) {
        dispatchedOrderIds.push(oid);
      }
    }
    for (const order_id of dispatchedOrderIds) {
      await this.orderFlowService.reconcileOrderFromDispatch(order_id, store_id);
    }

    this.logger.log(`Planilla #${id} despachada con ${updated.stops.length} paradas`);
    return this.withDerivedStopPrepaid(updated);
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
    await this.emitSettleSideEffects(prepared, applied.deliveredEventPayload);
    emitCarrierRouteUpdated(this.eventEmitter, store_id, route, 'stop_updated');
    return applied.updated_stop;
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
  ): Promise<PreparedSettleResult> {
    const id = route.id;
    const stop = await this.prisma.dispatch_route_stops.findFirst({
      where: { id: stopId, route_id: id },
      include: SETTLE_STOP_INCLUDE,
    });
    if (!stop) throw new NotFoundException(`Parada #${stopId} no encontrada`);
    if (!['dispatched', 'in_transit'].includes(route.status)) {
      throw new BadRequestException(
        `No se puede liquidar una parada en ruta en estado '${route.status}'`,
      );
    }

    // Retry / double submit of an already delivered stop: idempotent answer
    // with the persisted stop. No second payment, no events, no error.
    if (stop.status === 'delivered' && dto.result === 'delivered') {
      this.logger.log(
        `Parada #${stopId} ya entregada: reintento ignorado (idempotente)`,
      );
      return { kind: 'idempotent', stop };
    }

    if (stop.status === 'released' || stop.status === 'delivered') {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_STOP_ALREADY_SETTLED,
        `La parada ya está '${stop.status}'`,
      );
    }

    // No hay entregas parciales / crédito en ruta: el pago es TOTAL o no hay
    // pago. Entregada ⇒ pagada al 100% (o prepaga). Resultados válidos:
    // 'delivered', 'rejected', 'released'. 'partial' queda deshabilitado.
    if ((dto.result as string) === 'partial') {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_PARTIAL_DISABLED,
        "Las entregas parciales no están habilitadas en ruta: el pago debe ser total. Marca la parada como entregada (pago completo) o rechazada.",
      );
    }

    // DERIVED prepaid for this stop from the live note/order payment state.
    // Never trust the persisted (frozen) stop.is_prepaid for the COD logic.
    const stopIsPrepaid = deriveStopIsPrepaid(stop);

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
    if (isWithholdingAgent && dto.result === 'delivered' && !stopIsPrepaid) {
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
    const collected = Number(dto.collected_amount || 0);
    const withholding = Number(dto.withholding_amount || 0);
    const anticipo = Number(dto.anticipo_amount || 0);
    const change = Number(dto.change_amount || 0);
    const total_paid = collected + anticipo;
    // What is REALLY still owed on this stop at settle time (live order
    // balance capped by the remisión total; 0 when the order is already paid).
    const pendingAmount = derivePendingAmount(stop);
    const toCents = (value: number) => Math.round(value * 100);

    // Ya pagada: no se cobra NADA sobre ella, sea cual sea el resultado
    // (entregada, rechazada o liberada). Un recaudo o una retención > 0 se
    // rechaza: nada de pagos extra silenciosos ni de cobrar dos veces.
    if (stopIsPrepaid && toCents(total_paid + withholding) > 0) {
      throw new VendixHttpException(
        ErrorCodes.DISPATCH_ROUTE_STOP_ALREADY_PAID,
        dto.result === 'delivered'
          ? `Esta orden ya está pagada: no hay nada que recaudar (recibiste ${total_paid + withholding}). Entrégala con recaudo 0.`
          : `Esta orden ya está pagada: no se registra cobro sobre ella (recibiste ${total_paid + withholding}).`,
      );
    }

    if (dto.result === 'delivered') {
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
      const pendingCents = toCents(pendingAmount);
      if (!stopIsPrepaid && !isInstallmentsCredit && settledCents !== pendingCents) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_ROUTE_COLLECTION_MISMATCH,
          settledCents < pendingCents
            ? `Para entregar una orden contra entrega o a crédito libre el recaudo debe cubrir el saldo pendiente: recaudo + anticipo + retención (${total_paid + withholding}) es menor que lo que se debe (${pendingAmount}). Solo el crédito por cuotas permite entregar con saldo.`
            : `El recaudo + anticipo + retención (${total_paid + withholding}) supera el saldo pendiente (${pendingAmount}). Recauda exactamente el saldo pendiente.`,
        );
      }
      if (!stopIsPrepaid && isInstallmentsCredit && settledCents > pendingCents) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_ROUTE_COLLECTION_MISMATCH,
          `El recaudo + anticipo + retención (${total_paid + withholding}) supera el saldo pendiente (${pendingAmount}).`,
        );
      }
    }

    // Contra entrega y crédito libre: el pago es total o no hay entrega. El
    // crédito por cuotas puede entregarse con saldo, pero la entrega sigue
    // siendo `delivered` (nunca `partial`). La liquidación NO
    // escribe `credit_amount` — la columna existe con `@default(0)` y toda fila
    // nueva queda en 0. `anticipo_amount` deja de funcionar como pago parcial.
    // Las columnas y los valores `partial` de los enums se conservan en el
    // schema (quitarlos sería una migración destructiva) y solo sobreviven en
    // los caminos de LECTURA, para no volver no-terminales las paradas
    // liquidadas antes de esta regla. Ver `SETTLED_RESULTS` en route-stop-calc.

    // Credit orders also register a collection when only the customer's
    // withholding settles part of the balance (collected 0, W > 0).
    const isCreditOrderStop =
      (stop.dispatch_note.order as { payment_form?: string | null } | null | undefined)
        ?.payment_form === '2';
    const paymentInput: PaymentReceivedInput | null = !stopIsPrepaid &&
      (collected > 0 || anticipo > 0 || (isCreditOrderStop && withholding > 0))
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
  ) {
    const { dto, stop } = plan;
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
        notes: dto.notes,
        settled_at: new Date(),
        settled_by_user_id: plan.user_id,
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
        } as any,
      },
    });

    // Keep parent totals in sync so the detail page reflects live "Recaudado".
    await this.refreshRouteTotals(tx, plan.route_id);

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
    let deliveredEventPayload: DeliveredNotePayload | null = null;
    if (dto.result === 'delivered') {
      deliveredEventPayload = await this.markDispatchNoteDeliveredInTx(
        tx,
        stop.dispatch_note as any,
        plan.store_id,
        plan.user_id,
      );
    }

    return { updated_stop, deliveredEventPayload };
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
  ): Promise<void> {
    const { stop, dto, store_id, user_id } = plan;
    const id = plan.route_id;
    const stopId = plan.stop_id;
    const { change, withholding, net } = plan;

    // Emit domain events to drive accounting / AR / notifications.
    // Only for non-prepaid stops with actual collection (DERIVED prepaid).
    if (!plan.stopIsPrepaid) {
      const paymentInput = plan.paymentInput;
      if (paymentInput) {
        await this.runPostCommit(plan, 'payment.received', () =>
          this.cashSettlement.emitPaymentReceived(paymentInput, {
            cashMovementHandled: true,
          }),
        );
      }
      // No hay rama de venta a crédito: una parada entregada está cobrada al
      // 100% (o es prepaga), así que la liquidación nunca genera
      // `accounts_receivable` ni emite `credit_sale.created`.
      if (change > 0) {
        await this.runPostCommit(plan, 'refund.completed', () =>
          this.cashSettlement.emitRefundCompleted({
            store_id,
            route_id: id,
            stop_id: stopId,
            dispatch_note_id: stop.dispatch_note_id,
            sales_order_id: stop.dispatch_note.sales_order_id,
            amount: change,
            user_id,
            reason: 'Cambio/devolución en ruta',
          }),
        );
      }
      if (withholding > 0) {
        // Withholding suffered by the store: persist withholding_calculations
        // (role='suffered'). Fall back to retefuente if the breakdown is absent.
        const breakdown =
          (dto.withholding_breakdown as {
            retefuente?: number;
            reteiva?: number;
            reteica?: number;
          }) || {};
        const hasBreakdown =
          Number(breakdown.retefuente || 0) +
            Number(breakdown.reteiva || 0) +
            Number(breakdown.reteica || 0) >
          0;
        await this.runPostCommit(plan, 'withholding', () =>
          this.cashSettlement.emitWithholding({
            store_id,
            organization_id: undefined, // resolved in cashSettlement
            route_id: id,
            stop_id: stopId,
            dispatch_note_id: stop.dispatch_note_id,
            customer_id: stop.dispatch_note.customer_id,
            sales_order_id: stop.dispatch_note.sales_order_id,
            net_amount: net,
            breakdown: hasBreakdown ? breakdown : { retefuente: withholding },
            user_id,
          }),
        );
      }
    }

    // Post-commit: drive the remisión-delivered listener (inventory primitive).
    // MUST be after the $transaction so the note's 'delivered' status is already
    // committed when the listener re-reads it.
    if (deliveredEventPayload) {
      await this.runPostCommit(plan, 'dispatch_note.delivered', () => {
        this.eventEmitter.emit('dispatch_note.delivered', deliveredEventPayload);
      });
    }

    this.logger.log(
      `Parada #${stopId} liquidada: result=${dto.result} collected=${plan.collected} withholding=${withholding}`,
    );
  }

  /**
   * Run ONE post-commit side effect of a settle. The stop is already committed,
   * so a failure is logged for follow-up instead of propagated (same policy as
   * the batch in {@link settleStopsAtomically}).
   */
  private async runPostCommit(
    plan: PreparedStopSettle,
    event: string,
    fn: () => unknown,
  ): Promise<void> {
    try {
      await fn();
    } catch (err) {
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
  ): Promise<PreparedStopRelease> {
    const stop = await this.prisma.dispatch_route_stops.findFirst({
      where: { id: stopId, route_id: route.id },
    });
    if (!stop) throw new NotFoundException(`Parada #${stopId} no encontrada`);
    if (['closed', 'voided'].includes(route.status)) {
      throw new BadRequestException(
        `No se puede liberar una parada en ruta '${route.status}'`,
      );
    }
    if (['released', 'delivered'].includes(stop.status)) {
      throw new BadRequestException(`La parada ya está '${stop.status}'`);
    }
    return {
      kind: 'release',
      route_id: route.id,
      stop_id: stopId,
      user_id,
      from_status: stop.status,
      reason,
    };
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
  ) {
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
    await this.refreshRouteTotals(tx, plan.route_id);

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
    for (const item of items) {
      try {
        if (item.kind === 'release') {
          plans.push(
            await this.prepareRelease(route, item.stop_id, item.reason, user_id),
          );
        } else {
          const prepared = await this.prepareSettle(
            route,
            item.stop_id,
            item.dto,
            store_id,
            user_id,
          );
          // Already delivered and asked delivered again: nothing to write.
          if (prepared.kind !== 'idempotent') plans.push(prepared);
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

    const delivered = await this.prisma.$transaction(
      async (tx) => {
        const payloads: Array<DeliveredNotePayload | null> = [];
        for (const plan of plans) {
          if (plan.kind === 'release') {
            await this.applyReleaseInTx(tx, plan);
            payloads.push(null);
          } else {
            const applied = await this.applySettleInTx(tx, plan);
            payloads.push(applied.deliveredEventPayload);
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
        try {
          await this.emitSettleSideEffects(plan, delivered[i]);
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
  ): Promise<void> {
    const route = await prismaClient.dispatch_routes.findFirst({
      where: { id: route_id },
      select: { status: true },
    });
    if (!route) return;
    if (route.status === 'closed' || route.status === 'voided') return;

    const stops = await prismaClient.dispatch_route_stops.findMany({
      where: { route_id },
      select: {
        status: true,
        is_prepaid: true,
        collected_amount: true,
        anticipo_amount: true,
        change_amount: true,
        withholding_amount: true,
        credit_amount: true,
        dispatch_note: {
          select: {
            grand_total: true,
            // Live payment signals so is_prepaid is DERIVED, not the frozen
            // persisted boolean (mirrors getRoute / withDerivedStopPrepaid).
            needs_collection: true,
            invoice: { select: { payment_date: true } },
            order: { select: { remaining_balance: true } },
          },
        },
      },
    });

    // Prisma returns Decimal columns — normalise to number so the pure helper
    // (which expects number | string | null) accepts them.
    const totals = aggregateRouteTotals(
      stops.map((s) => ({
        is_prepaid: deriveStopIsPrepaid(s),
        collected_amount: s.collected_amount == null ? 0 : Number(s.collected_amount),
        anticipo_amount: s.anticipo_amount == null ? 0 : Number(s.anticipo_amount),
        change_amount: s.change_amount == null ? 0 : Number(s.change_amount),
        withholding_amount: s.withholding_amount == null ? 0 : Number(s.withholding_amount),
        credit_amount: s.credit_amount == null ? 0 : Number(s.credit_amount),
        dispatch_note_grand_total:
          s.dispatch_note?.grand_total == null ? 0 : Number(s.dispatch_note.grand_total),
      })),
    );

    await prismaClient.dispatch_routes.update({
      where: { id: route_id },
      data: {
        total_collected: totals.total_collected,
        total_to_collect: totals.total_to_collect,
        total_prepaid: totals.total_prepaid,
        // `total_credit` es un espejo denormalizado de `credit_amount` de las
        // paradas, que la liquidación ya no escribe: para toda ruta nueva vale
        // 0. Se conserva para que el espejo siga coherente con
        // `aggregateRouteTotals` y para no alterar las rutas históricas
        // (todas cerradas) que sí acumularon crédito antes de la regla.
        total_credit: totals.total_credit,
        total_withholdings: totals.total_withholdings,
        total_changes: totals.total_changes,
        updated_at: new Date(),
      },
    });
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

    const declared_cash = Number(dto.declared_cash);
    let total_collected = 0;
    let total_changes = 0;
    let total_withholdings = 0;
    let total_credit = 0;
    let cash_variance = 0;

    const updated = await this.prisma.$transaction(async (tx) => {
      // QUI-660: conductor esperado bajo el mismo lock de fila (no-op sin opts).
      await assertExpectedDriverInTx(tx, id, store_id, opts);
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
      const fresh = this.withDerivedStopPrepaid(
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

      // Same pure aggregator the live-updates use, so close-time totals match
      // the per-stop refresh in `settleStop`/`releaseStop` byte-for-byte.
      const agg = aggregateRouteTotals(fresh.stops);
      total_collected = agg.total_collected;
      total_changes = agg.total_changes;
      total_withholdings = agg.total_withholdings;
      total_credit = agg.total_credit;
      // cash_variance = declared_cash - cash collected (fórmula única en el
      // contrato de analytics; solo efectivo de paradas no prepagas).
      cash_variance = declared_cash - computeCashCollected(fresh.stops);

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
          stops: fresh.stops,
        });
      }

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
          notes: dto.notes ?? fresh.notes,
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

      return updated_route;
    });

    // Conductor/responsable del faltante: interno (driver_user_id) o externo.
    // El asiento de faltante (CxC 1365) usa este id/etiqueta como tercero.
    const driver_label = updated.is_primary_driver_external
      ? updated.external_driver_name || undefined
      : undefined;

    // Emit route.closed event
    this.eventEmitter.emit('dispatch_route.closed', {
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
    emitCarrierRouteUpdated(this.eventEmitter, store_id, updated, 'closed');

    // Plan Despacho Economía — FASE 5 paso 16. Cálculo del costo del ejecutor.
    // Se emite en post-commit (fuera de la tx) para no romper el cuadre de caja
    // si algo del cálculo falla — `dispatch_route.closed` ya se emitió arriba.
    await this.maybeEmitRouteSettlement(updated, store_id, user_id);

    // COD: reconcile each linked order whose stop was ENTREGADA, AFTER the
    // transaction commits. The route is now `closed` (NOT open), so the
    // reconciler is no longer capped and derives `delivered → finished` (the
    // remaining balance is already 0 from the per-stop recaudo at settle).
    // rejected/released stops do NOT reconcile. Single source of truth: no
    // direct `orders.state` write from the route.
    const finishedOrderIds: number[] = [];
    for (const stop of updated.stops) {
      if (stop.result !== 'delivered') continue;
      const oid = stop.dispatch_note?.order_id;
      if (typeof oid === 'number' && !finishedOrderIds.includes(oid)) {
        finishedOrderIds.push(oid);
      }
    }
    for (const order_id of finishedOrderIds) {
      await this.orderFlowService.reconcileOrderFromDispatch(order_id, store_id);
    }

    this.logger.log(
      `Planilla #${id} cerrada. Recaudado=${total_collected} Variance=${cash_variance}`,
    );
    return this.withDerivedStopPrepaid(updated);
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
    user_id?: number,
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

      this.eventEmitter.emit('dispatch_route.settlement', {
        route_id: route.id,
        route_number: route.route_number,
        store_id,
        organization_id: route.stores?.organization_id,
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
      // Auto-release stops that are still in non-terminal states (pending or
      // in_progress) so their dispatch_notes can be reassigned. Settled stops
      // stay as-is because reversing their cash/AR impact requires manual
      // accounting entries outside the scope of an "anular".
      const releasable = route.stops.filter(
        (s) => s.status === 'pending' || s.status === 'in_progress',
      );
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
