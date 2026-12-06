import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { booking_status_enum } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { localDateString, resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { AvailabilityService } from './availability.service';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';
import { ServicePlansService } from './service-plans/service-plans.service';
import { occupyingBookingWhere } from './booking-occupancy.util';
import type { OrderEventType } from '../orders/order-history/order-history.types';
import {
  LATE_PAYMENT_BOOKINGS_EVENT,
  LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT,
  LATE_PAYMENT_ORDER_ALERTED_KEY,
  LATE_PAYMENT_ORDER_NOT_REOPENED_EVENT,
  LATE_PAYMENT_UNAVAILABLE_KEY,
  LatePaymentBookingsEvent,
} from './late-payment-bookings.events';

export * from './late-payment-bookings.events';

const AUTO_RELEASED_EVENT_TYPE: OrderEventType = 'bookings_auto_released';
/** Same event every normal confirmation emits (staff, customer link, deposits). */
const BOOKING_CONFIRMED_EVENT = 'booking.confirmed';

export type LateBookingOutcome = 'reactivated' | 'unavailable' | 'skipped';

/**
 * «El pago gana siempre»: a gateway payment approved after its bookings were
 * released by an AUTOMATIC path (abandoned-plan job, automatic order cancel on
 * a failed payment), as written to the order history (`bookings_auto_released`),
 * gets each of those bookings back when its slot / station / plan seats are still free,
 * with the same server checks and conditional seat claim a new booking uses.
 * A booking brought back emits `booking.confirmed` once, after its commit, so
 * it behaves like any confirmed booking (notification, plan tasks, forms).
 * Otherwise the booking stays cancelled, the order stays paid and the admin
 * gets a panel alert. Runs once per payment approval: the webhook only emits
 * after winning the payment compare-and-swap, so a repeated webhook never
 * reaches this listener again. Never throws (the money already entered).
 */
@Injectable()
export class LatePaymentBookingsService {
  private readonly logger = new Logger(LatePaymentBookingsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly storeContextRunner: StoreContextRunner,
    private readonly eventEmitter: EventEmitter2,
    private readonly availability: AvailabilityService,
    private readonly allocationCoordinator: ServiceAllocationCoordinator,
    private readonly servicePlans: ServicePlansService,
  ) {}

  @OnEvent(LATE_PAYMENT_BOOKINGS_EVENT, { async: true })
  async handle(event: LatePaymentBookingsEvent): Promise<void> {
    try {
      await this.storeContextRunner.runInStoreContext(event.store_id, () => this.recover(event));
    } catch (error: unknown) {
      this.logger.error(
        `Late payment ${event.payment_id} (order ${event.order_id}): booking recovery failed: ${
          error instanceof Error ? error.message : error
        }`,
      );
    }
  }

  async recover(event: LatePaymentBookingsEvent): Promise<Record<number, LateBookingOutcome>> {
    const order = await this.prisma.orders.findFirst({
      where: { id: event.order_id },
      select: {
        id: true,
        order_number: true,
        state: true,
        users: { select: { first_name: true, last_name: true } },
        bookings: {
          where: { store_id: event.store_id, status: booking_status_enum.cancelled },
          select: { id: true, cart_item_id: true, product_id: true, product_variant_id: true },
          orderBy: { id: 'asc' },
        },
        order_items: {
          where: { cancelled_at: null },
          select: { id: true, product_id: true, product_variant_id: true },
        },
      },
    });
    if (!order) return {};
    // A booking removed in the order editor or cancelled on purpose by the
    // customer/admin is never brought back: only the automatic releases.
    const released = await this.autoReleasedBookingIds(order.id);
    // Cancelled on purpose while its order line is still sold: the customer
    // paid for it, so the admin is told («cancelada por el equipo»). A booking
    // whose line was removed (`PUT /items`) is not part of what was paid.
    const byTeam = order.bookings
      .filter((b) => !released.has(b.id) && hasActiveLine(b, order.order_items))
      .map((b) => b.id);
    order.bookings = order.bookings.filter((b) => released.has(b.id));
    const customerName =
      `${order.users?.first_name ?? ''} ${order.users?.last_name ?? ''}`.trim() || 'Cliente';

    const marker = await this.paymentMarker(event.payment_id);
    const known = new Set(Array.isArray(marker[LATE_PAYMENT_UNAVAILABLE_KEY]) ? (marker[LATE_PAYMENT_UNAVAILABLE_KEY] as number[]) : []);

    if (!event.order_reopened && order.state === 'cancelled') {
      // A replayed approval on an order that is still cancelled is told only once.
      if (marker[LATE_PAYMENT_ORDER_ALERTED_KEY] === true) return {};
      this.logger.warn(
        `Late payment ${event.payment_id}: order ${order.id} is still cancelled; admin alerted`,
      );
      this.eventEmitter.emit(LATE_PAYMENT_ORDER_NOT_REOPENED_EVENT, {
        store_id: event.store_id,
        order_id: order.id,
        order_number: order.order_number,
        payment_id: event.payment_id,
        customer_name: customerName,
      });
      await this.markUnavailable(event.payment_id, order.bookings.map((b) => b.id), true);
      return Object.fromEntries(order.bookings.map((b) => [b.id, 'unavailable' as const]));
    }

    const outcomes: Record<number, LateBookingOutcome> = {};
    const unavailable: number[] = [];
    // Business day in the store timezone: a 7 p.m. Bogotá appointment is still today.
    const today = order.bookings.length
      ? localDateString(new Date(), await resolveStoreTimezone(this.prisma, event.store_id))
      : '';
    for (const { id } of order.bookings) {
      const outcome = await this.reactivate(event.store_id, id, today, customerName);
      outcomes[id] = outcome.result;
      if (outcome.result === 'reactivated') {
        this.logger.log(`Late payment ${event.payment_id}: booking ${id} reactivated (order ${order.id})`);
      } else if (outcome.result === 'unavailable') {
        // Already reported for this payment: never a second alert.
        if (known.has(id)) continue;
        unavailable.push(id);
        this.logger.warn(
          `Late payment ${event.payment_id}: booking ${id} has no slot left (${outcome.reason}); order ${order.id} stays paid, admin alerted`,
        );
        this.eventEmitter.emit(LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT, {
          store_id: event.store_id,
          order_id: order.id,
          order_number: order.order_number,
          payment_id: event.payment_id,
          booking_id: id,
          booking_number: outcome.booking?.booking_number ?? '',
          customer_name: customerName,
          service_name: outcome.booking?.service_name ?? 'Servicio',
          date: outcome.booking?.date ?? '',
          start_time: outcome.booking?.start_time ?? '',
        });
      }
    }
    for (const id of byTeam) {
      outcomes[id] = 'unavailable';
      // Already reported for this payment: never a second alert.
      if (known.has(id)) continue;
      const booking = await this.bookingSummary(id);
      unavailable.push(id);
      this.logger.warn(
        `Late payment ${event.payment_id}: booking ${id} was cancelled by the team; order ${order.id} stays paid, admin alerted`,
      );
      this.eventEmitter.emit(LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT, {
        store_id: event.store_id,
        order_id: order.id,
        order_number: order.order_number,
        payment_id: event.payment_id,
        booking_id: id,
        booking_number: booking?.booking_number ?? '',
        customer_name: customerName,
        service_name: booking?.service_name ?? 'Servicio',
        date: booking?.date ?? '',
        start_time: booking?.start_time ?? '',
        reason: 'cancelled_by_team',
      });
    }
    await this.markUnavailable(event.payment_id, unavailable);
    return outcomes;
  }

  private async bookingSummary(
    bookingId: number,
  ): Promise<{ booking_number: string; service_name: string; date: string; start_time: string } | null> {
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId },
      select: { booking_number: true, date: true, start_time: true, product: { select: { name: true } } },
    });
    if (!booking) return null;
    return {
      booking_number: booking.booking_number,
      service_name: booking.product?.name ?? 'Servicio',
      date: toDateOnly(booking.date),
      start_time: booking.start_time,
    };
  }

  /**
   * Claims one cancelled booking back to `confirmed` in a single transaction:
   * plan seats with the conditional UPDATE of #1510, the station with the
   * allocation coordinator, the provider slot with the reschedule check.
   * Any rejection rolls everything back and reports `unavailable`.
   */
  private async reactivate(
    storeId: number,
    bookingId: number,
    today: string,
    orderCustomerName: string,
  ): Promise<{
    result: LateBookingOutcome;
    reason?: string;
    booking?: { booking_number: string; service_name: string; date: string; start_time: string };
  }> {
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, status: booking_status_enum.cancelled },
      select: {
        id: true,
        booking_number: true,
        product_id: true,
        product_variant_id: true,
        provider_id: true,
        date: true,
        start_time: true,
        end_time: true,
        end_date: true,
        departure_id: true,
        pax_adults: true,
        pax_children: true,
        customer_id: true,
        customer: { select: { first_name: true, last_name: true } },
        product: { select: { name: true, requires_station: true } },
      },
    });
    if (!booking) return { result: 'skipped' };
    const date = toDateOnly(booking.date);
    const endDate = booking.end_date ? toDateOnly(booking.end_date) : null;
    const summary = {
      booking_number: booking.booking_number,
      service_name: booking.product?.name ?? 'Servicio',
      date,
      start_time: booking.start_time,
    };
    // An appointment whose day already passed is not brought back (the slot is gone):
    // the admin re-books or refunds. Date-only in the store timezone, so the same day is still recovered.
    if (date < today) return { result: 'unavailable', reason: 'date passed', booking: summary };
    try {
      // A plan with an event: its capacity is the event seats. Anything else keeps the
      // provider/slot check the reschedule uses (excluding this same booking).
      if (booking.departure_id == null && !booking.product?.requires_station) {
        const free = await this.availability.isSlotAvailable(
          booking.product_id,
          date,
          booking.start_time,
          booking.end_time,
          booking.provider_id ?? undefined,
          booking.id,
          endDate,
        );
        if (!free) return { result: 'unavailable', reason: 'slot taken', booking: summary };
      }
      const claimed = await this.prisma.$transaction(async (tx) => {
        const claim = await tx.bookings.updateMany({
          where: { id: booking.id, store_id: storeId, status: booking_status_enum.cancelled },
          data: { status: booking_status_enum.confirmed, expires_at: null, updated_at: new Date() },
        });
        if (claim.count !== 1) return false;
        // Same in-transaction recount `create` does for the provider (serializable):
        // a booking that took the slot after the availability check wins.
        if (booking.departure_id == null && !booking.product?.requires_station && booking.provider_id != null) {
          const providerBooked = await tx.bookings.count({
            where: {
              id: { not: booking.id },
              store_id: storeId,
              provider_id: booking.provider_id,
              date: booking.date,
              start_time: booking.start_time,
              end_time: booking.end_time,
              // QUI-1151: same occupancy rule as availability and booking creation.
              ...occupyingBookingWhere(),
            },
          });
          if (providerBooked > 0) throw new Error('slot taken');
        }
        const pax = (booking.pax_adults ?? 0) + (booking.pax_children ?? 0);
        if (booking.departure_id != null && pax > 0) {
          await this.servicePlans.reserveSeatsInTx(tx, {
            storeId,
            productId: booking.product_id,
            departureId: booking.departure_id,
            pax,
          });
        }
        if (booking.product?.requires_station) {
          const previous = await tx.service_allocations.findFirst({
            where: { store_id: storeId, booking_id: booking.id },
            orderBy: { id: 'desc' },
            select: { station_id: true },
          });
          if (previous?.station_id == null) throw new Error('no previous station');
          await this.allocationCoordinator.allocateBooking(tx, {
            storeId,
            bookingId: booking.id,
            productId: booking.product_id,
            productVariantId: booking.product_variant_id,
            stationId: previous.station_id,
            providerId: booking.provider_id,
            date,
            startTime: booking.start_time,
            endTime: booking.end_time,
            endDate,
            excludeBookingId: booking.id,
          });
        }
        return true;
      }, { isolationLevel: 'Serializable' });
      if (!claimed) return { result: 'skipped' };
      // After the commit, and only for the delivery that won the claim above:
      // a repeated webhook or a concurrent return finds it confirmed and skips.
      this.emitConfirmed({
        store_id: storeId,
        booking_id: booking.id,
        booking_number: booking.booking_number,
        product_id: booking.product_id,
        customer_id: booking.customer_id,
        customer_name:
          `${booking.customer?.first_name ?? ''} ${booking.customer?.last_name ?? ''}`.trim() || orderCustomerName,
        service_name: summary.service_name,
        date,
        start_time: booking.start_time,
      });
      return { result: 'reactivated', booking: summary };
    } catch (error: unknown) {
      // A serialization failure (P2034) means a concurrent booking won the slot.
      const serialization = (error as { code?: string } | null)?.code === 'P2034';
      return {
        result: 'unavailable',
        reason: serialization ? 'slot taken (concurrent booking)' : error instanceof Error ? error.message : String(error),
        booking: summary,
      };
    }
  }

  /** A failing listener never undoes nor stops the recovery (the booking is already committed). */
  private emitConfirmed(payload: Record<string, unknown>): void {
    try {
      this.eventEmitter.emit(BOOKING_CONFIRMED_EVENT, payload);
    } catch (error: unknown) {
      this.logger.error(
        `booking.confirmed of reactivated booking ${payload.booking_id} failed: ${
          error instanceof Error ? error.message : error
        }`,
      );
    }
  }

  /** Bookings of the order released by an automatic path (order history `bookings_auto_released`). */
  private async autoReleasedBookingIds(orderId: number): Promise<Set<number>> {
    const events = await this.prisma.order_events.findMany({
      where: { order_id: orderId, event_type: AUTO_RELEASED_EVENT_TYPE },
      select: { payload: true },
    });
    const ids = new Set<number>();
    for (const { payload } of events) {
      const list = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>).booking_ids : null;
      if (Array.isArray(list)) for (const id of list) if (typeof id === 'number') ids.add(id);
    }
    return ids;
  }

  /** Records on the payment the bookings it could not get back (customer message). */
  private async markUnavailable(paymentId: number, bookingIds: number[], orderAlerted = false): Promise<void> {
    if (bookingIds.length === 0 && !orderAlerted) return;
    const prior = await this.paymentMarker(paymentId);
    const known = Array.isArray(prior[LATE_PAYMENT_UNAVAILABLE_KEY]) ? (prior[LATE_PAYMENT_UNAVAILABLE_KEY] as number[]) : [];
    await this.prisma.payments.update({
      where: { id: paymentId },
      data: {
        gateway_response: {
          ...prior,
          [LATE_PAYMENT_UNAVAILABLE_KEY]: [...new Set([...known, ...bookingIds])],
          ...(orderAlerted ? { [LATE_PAYMENT_ORDER_ALERTED_KEY]: true } : {}),
        },
        updated_at: new Date(),
      },
    });
  }

  private async paymentMarker(paymentId: number): Promise<Record<string, unknown>> {
    const payment = await this.prisma.payments.findFirst({
      where: { id: paymentId },
      select: { gateway_response: true },
    });
    const response = payment?.gateway_response;
    return response && typeof response === 'object' && !Array.isArray(response) ? (response as Record<string, unknown>) : {};
  }
}

/**
 * The order line that sold the booking is still on the order: its own line
 * (`cart-<order_item_id>`, written by the POS and the order editor) or, for a
 * booking that names no line (ecommerce), a live line of its product/variant.
 */
function hasActiveLine(
  booking: { cart_item_id: string | null; product_id: number; product_variant_id: number | null },
  lines: ReadonlyArray<{ id: number; product_id: number | null; product_variant_id: number | null }>,
): boolean {
  const own = /^cart-(\d+)$/.exec(booking.cart_item_id ?? '');
  if (own) return lines.some((line) => line.id === Number(own[1]));
  return lines.some(
    (line) =>
      line.product_id === booking.product_id &&
      (line.product_variant_id ?? null) === (booking.product_variant_id ?? null),
  );
}

function toDateOnly(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}
