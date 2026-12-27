import { Injectable, Logger, Optional } from '@nestjs/common';
import { orderLineCartItemId } from './order-line-cart-item.util';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import {
  addDaysToDateString,
  bookingEndDateFor,
  bookingMinuteSpan,
  bookingsOverlappingRangeWhere,
  durationEnd,
  isLongServiceSpan,
  spansOverlap,
  toMinutes,
} from '@common/utils/schedule-window.util';
import { dayLongServiceMinutes, isDateOnlyBooking } from '@common/utils/service-rules.util';
import { assertSaleNatureProducts } from '../products/services/product-usage-nature.util';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import { AvailabilityService } from './availability.service';
import { BookingRequestValidator } from './booking-request-validator';
import { isMultiDayPlan, isPlanSale, planEndTime, type PlanVariantFields } from './service-plans/service-plan-pricing.util';
import { ServicePlansService, type PlanBookingResolution } from './service-plans/service-plans.service';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';
import { releasePlanSeatsForBookingInTx } from './service-plans/service-plan-seats.util';
import { BOOKING_ORDER_NOT_CANCELLED } from './booking-occupancy.util';
import { toCents, DEPOSIT_NOT_IN_PERSON_METHODS, NOT_IN_PERSON_DEPOSIT_MESSAGE } from '../service-deposits/utils/service-deposit-math';
import type { ServiceDepositReceivedEvent } from '../service-deposits/service-deposits.service';
import { BOOKING_ORDER_PAID_SELECT, bookingOrderPaid } from './booking-order-paid.util';
import { acceptedStationBooking } from '../service-stations/booking-offer/accepted-booking.util';
import {
  formatMoneyEs,
  STATION_CHARGE_SELECT,
  stationBookingCharge,
} from '../service-stations/station-booking-charge.util';

/**
 * QUI-1089 — schedule of a service line, configured in the POS cart and sent
 * with the order (same shape as the editor's `booking` block, C.4).
 */
/** QUI-1193 — station deposit collected in person with the POS sale (`items[].booking.deposit`). */
export interface PosBookingDepositBlock {
  amount: number;
  /** Canonical method type: cash, bank_transfer, card... */
  method: string;
  store_payment_method_id?: number | null;
  bank_account_id?: number | null;
  request_id: string;
}

export interface OrderLineBookingBlock {
  station_id?: number | null;
  provider_id?: number | null;
  date?: string;
  start_time?: string;
  end_time?: string;
  notes?: string | null;
  service_location_type?: 'shop' | 'home';
  /** Modo Plan: personas del grupo y salida elegida (por defecto: mínimo del plan, 0 niños). */
  pax_adults?: number | null;
  pax_children?: number | null;
  departure_id?: number | null;
  /** QUI-1193: only the POS sale route reads it (it passes `depositEvents` to `createForOrder`). */
  deposit?: PosBookingDepositBlock | null;
}

export interface OrderLineBookingInput {
  orderItemId: number;
  productId: number;
  productVariantId: number | null;
  booking: OrderLineBookingBlock;
}

/**
 * QUI-1166 — what the sale settles now, for the station deposit rule of the cart: `full` (a cash sale pays
 * the whole order), or cents (the initial payment of a credit sale, 0 for a saved draft). Absent: the
 * settled payments the order already has (editing the items of an existing order).
 */
export type CartPaidNow = 'full' | number;

export interface CancelOrderBookingsResult {
  /** Bookings cancelled (allocation released). */
  cancelled: number[];
  /** Bookings left active because they hold a deposit (`skipWithDeposit`). */
  keptWithDeposit: Array<{ id: number; booking_number: string }>;
}

/** Postgres deadlock (40P01), raw or wrapped by Prisma. */
export function isDeadlockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  if (e.code === '40P01' || e.meta?.code === '40P01') return true;
  return typeof e.message === 'string' && /40P01|deadlock detected/i.test(e.message);
}

/** States that still hold the provider's time. */
const PROVIDER_BUSY_STATES = [
  'pending',
  'confirmed',
  'in_progress',
  'arriving',
  'attending',
] as const;

/** States in which a booking of an order still holds its slot and can be cancelled with it. */
const CANCELLABLE_WITH_ORDER_STATES = ['pending', 'confirmed'] as const;

/** QUI-1151 — the line a booking cancelled with its order keeps in its internal notes. */
function cancelledWithOrderNote(reason?: string, orderNumber?: string | null): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  const order = orderNumber ? ` ${orderNumber}` : '';
  return `Cancelada con la orden${order}. Motivo: ${trimmed}`;
}

function appendNoteLine(existing: string | null | undefined, line: string): string {
  const current = existing?.trimEnd();
  return current ? `${current}\n${line}` : line;
}

/** Columns the domain rules read from the scheduled product. */
const PLAN_VARIANT_SELECT = {
  id: true,
  service_pricing_type: true,
  price_override: true,
  is_on_sale: true,
  sale_price: true,
} as const;

const BOOKABLE_PRODUCT_SELECT = {
  id: true,
  name: true,
  requires_booking: true,
  requires_station: true,
  rental_pricing_mode: true,
  booking_mode: true,
  // Ticket B: seats of the service without a professional (null = no limit).
  booking_slot_capacity: true,
  usage_nature: true,
  is_ingredient: true,
  is_sellable: true,
  service_pricing_type: true,
  plan_duration_days: true,
  // Modo Plan: grupo, salida y precio del paquete.
  plan_departure_mode: true,
  plan_min_pax: true,
  plan_max_pax: true,
  plan_price_mode: true,
  base_price: true,
  is_on_sale: true,
  sale_price: true,
  // QUI-1090: a service booked by date derives its times from these.
  service_duration_minutes: true,
  service_duration_unit: true,
  service_arrival_time: true,
} as const;

export { orderLineCartItemId };

/**
 * QUI-1089 — creates the bookings of an order's service lines INSIDE the
 * transaction that persists those lines (POS checkout `POST /payments/pos`
 * and `PUT /orders/:id/items`; the editor uses the same rule). Any failure
 * (missing data, a rule of the reservations domain, station or provider
 * taken) throws, so the caller's transaction rolls back the order, its lines
 * and every booking together. The same domain rules as `POST
 * /store/reservations` apply (`BookingRequestValidator`).
 */
@Injectable()
export class OrderLineBookingsService {
  private readonly logger = new Logger(OrderLineBookingsService.name);
  private readonly requestValidator: BookingRequestValidator;

  constructor(
    private readonly allocationCoordinator: ServiceAllocationCoordinator,
    availability: AvailabilityService,
    private readonly eventEmitter: EventEmitter2,
    // Modo Plan: grupo, salida, cupos y precio del paquete. Opcional para instanciar sin DI (specs).
    @Optional() private readonly servicePlans?: ServicePlansService,
    // QUI-1193: lazy lookup of the deposit services (they live in modules that must not be imported here).
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {
    this.requestValidator = new BookingRequestValidator(availability);
  }

  /** Checks the fields every line booking needs, before any write. */
  assertBlock(booking: OrderLineBookingBlock, productId: number | null | undefined): void {
    // A plan block (it carries a group or a departure) may omit the time: a multi-day plan is
    // date-only and a departure fixes the time of an hourly package.
    const isPlanBlock = booking.pax_adults != null || booking.pax_children != null || booking.departure_id != null;
    if (!booking.date || (!isPlanBlock && (!booking.start_time || !booking.end_time))) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_INVALID,
        isPlanBlock ? 'El plan requiere la fecha de salida.' : 'El servicio requiere fecha, hora de inicio y hora de fin.',
        { stage: 'booking_validation', product_id: productId ?? null },
      );
    }
  }

  /** `bookings.customer_id` is NOT NULL: scheduling needs a customer. */
  assertCustomer(customerId: number | null | undefined, hasBookings: boolean): void {
    if (hasBookings && !customerId) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_REQUIRES_CUSTOMER,
        'Para agendar un servicio la orden requiere un cliente asignado.',
        { stage: 'booking_validation' },
      );
    }
  }

  async createForOrder(
    tx: Prisma.TransactionClient,
    input: {
      storeId: number;
      orderId: number;
      customerId: number | null | undefined;
      lines: OrderLineBookingInput[];
      paidNow?: CartPaidNow;
      /**
       * QUI-1193: when given, a station line may carry a consumable deposit (`booking.deposit`); the events of
       * the deposits received are pushed here to announce AFTER the sale commits (`announceDeposits`).
       */
      depositEvents?: ServiceDepositReceivedEvent[];
    },
  ): Promise<number[]> {
    if (input.lines.length === 0) return [];
    this.assertCustomer(input.customerId, true);
    try {
      // P2-2: serialize concurrent sales of the same professional and day
      // before checking their agenda. All keys first, in a fixed order, so two
      // sales never wait on each other in opposite order. r2 P2-1: a line
      // without professional may be auto-assigned any active professional of
      // its service, so all of them are locked here too (never later).
      const lockBlocks = await this.withAutoAssignCandidates(tx, input.storeId, input.lines);
      await this.lockProviderDays(tx, input.storeId, lockBlocks);
      const ids: number[] = [];
      // QUI-1166: the station deposits of every line of the sale add up against what it pays now.
      const charges = { requiredCents: 0 };
      for (const line of input.lines) {
        ids.push(await this.createOne(tx, { ...input, customerId: input.customerId!, line, charges }));
      }
      return ids;
    } catch (error: unknown) {
      // r2 P2-1: Postgres aborts one of two crossing sales with 40P01; the
      // cashier gets the same clear 409 as a taken slot, never a 500.
      if (isDeadlockError(error)) {
        throw new VendixHttpException(
          ErrorCodes.POS_BOOKING_SLOT_TAKEN,
          'Otra venta estaba agendando al mismo profesional. Intenta de nuevo.',
          { stage: 'booking_create' },
        );
      }
      throw error;
    }
  }

  /**
   * Lock blocks of the sale: each line with its professional, and each line
   * without one once per active professional that could be auto-assigned.
   */
  private async withAutoAssignCandidates(
    tx: Prisma.TransactionClient,
    storeId: number,
    lines: OrderLineBookingInput[],
  ): Promise<OrderLineBookingBlock[]> {
    const blocks: OrderLineBookingBlock[] = [];
    for (const line of lines) {
      blocks.push(line.booking);
      if (line.booking.provider_id) continue;
      const candidates = await tx.provider_services.findMany({
        where: { product_id: line.productId, provider: { store_id: storeId } },
        include: { provider: { select: { id: true, is_active: true } } },
      });
      for (const candidate of candidates) {
        if (candidate.provider.is_active) {
          blocks.push({ ...line.booking, provider_id: candidate.provider.id });
        }
      }
    }
    return blocks;
  }

  /**
   * Server resolution of a plan line (group, departure, package price). `null` for a sale that
   * is not a booked group package (also a variant that overrides the pricing type), so callers
   * price the line the ordinary way. The unit price is the chosen variant's, if any.
   */
  async quotePlanLine(
    client: Prisma.TransactionClient,
    input: {
      storeId: number;
      productId: number;
      productVariantId?: number | null;
      block: OrderLineBookingBlock;
      /** Units of the line: a plan line is one booking, so exactly 1 (r2 P3-1). */
      quantity?: unknown;
    },
  ): Promise<(PlanBookingResolution & { productName: string }) | null> {
    const product = await client.products.findFirst({
      where: { id: input.productId, store_id: input.storeId },
      select: BOOKABLE_PRODUCT_SELECT,
    });
    if (!product) return null;
    const variant = input.productVariantId
      ? await client.product_variants.findFirst({
          where: { id: input.productVariantId, product_id: input.productId },
          select: PLAN_VARIANT_SELECT,
        })
      : null;
    if (!isPlanSale(product, variant)) return null;
    if (input.quantity !== undefined && Number(input.quantity) !== 1) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_INVALID,
        'Cada plan agendado es una sola unidad: para otro grupo agrega otra línea con su reserva.',
        { stage: 'booking_validation', product_id: product.id },
      );
    }
    return { ...(await this.resolvePlan(product, input.block, variant)), productName: product.name };
  }

  private async resolvePlan(
    product: Parameters<ServicePlansService['resolveBooking']>[0],
    block: OrderLineBookingBlock,
    variant?: PlanVariantFields | null,
  ): Promise<PlanBookingResolution> {
    if (!this.servicePlans) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_001, 'No se pudo validar el plan de este servicio.');
    }
    if (!block.date) {
      throw new VendixHttpException(ErrorCodes.POS_BOOKING_INVALID, 'El plan requiere la fecha de salida.', {
        stage: 'booking_validation',
        product_id: product.id,
      });
    }
    return this.servicePlans.resolveBooking(product, {
      date: block.date,
      departure_id: block.departure_id ?? null,
      // No group sent: the minimum of the plan (or one adult), no children.
      pax_adults: block.pax_adults ?? product.plan_min_pax ?? null,
      pax_children: block.pax_children ?? null,
      variant: variant ?? null,
    });
  }

  /** Hourly or minute-long package: a departure with a time starts then; the end is start + duration. */
  private applyHourlyPlanSlot(
    product: { service_duration_minutes: number | null },
    plan: PlanBookingResolution,
    block: OrderLineBookingBlock,
  ): void {
    if (plan.departureTime) block.start_time = plan.departureTime;
    if (plan.departureTime || !block.end_time) {
      const end = planEndTime(block.start_time, product.service_duration_minutes);
      if (end) block.end_time = end;
    }
  }

  /**
   * QUI-1155 / QUI-1123 (PR #1667 r3 P1-A) — a long service (12 h or more) runs
   * exactly its duration from the entry, possibly several days; the end clock the
   * cart sends cannot say on which day it lands, so the server derives it from the
   * duration (the variant's first), like `ReservationsService`. Without a station
   * the end is always entry + duration. A station service keeps the end the cashier
   * chose (a free-duration station rents any multiple of its block) and only gets
   * the derived day when that end matches the duration. Returns the `end_date`.
   */
  private longServiceEnd(
    product: { requires_station: boolean | null; service_duration_minutes: number | null },
    variantDuration: number | null | undefined,
    b: OrderLineBookingBlock,
    endDate: string | null,
  ): string | null {
    const duration = Number(variantDuration ?? product.service_duration_minutes ?? 0);
    if (!isLongServiceSpan(duration)) return endDate;
    const exact = durationEnd(b.date!, b.start_time!, duration);
    if (!product.requires_station) b.end_time = exact.end_time;
    return b.end_time === exact.end_time ? exact.end_date : endDate;
  }

  /**
   * QUI-1123 pulido — POS «Editar orden» (`PUT /store/orders/:id/editor`) creates or reschedules
   * a booking with the same slot rules as a POS sale (`createOne`): a service of N days ends
   * N × 24 h after the entry (the variant's duration wins) and the slot and the professional are
   * checked. `excludeBookingId`: the booking being rescheduled does not collide with itself.
   * Adjusts `b.end_time` of a long service (not of a station rental, like `createOne`); returns
   * the day the booking ends (null: same day) and the professional the checks resolved.
   */
  async resolveEditorSlot(
    tx: Prisma.TransactionClient,
    input: {
      storeId: number;
      productId: number;
      productVariantId: number | null;
      customerId: number | null;
      booking: OrderLineBookingBlock;
      excludeBookingId?: number;
    },
  ): Promise<{ endDate: string | null; providerId: number | null }> {
    const { storeId, productId, booking: b, excludeBookingId } = input;
    let endDate = bookingEndDateFor(b.date!, b.start_time!, b.end_time!);
    const product = await tx.products.findFirst({
      where: { id: productId, store_id: storeId },
      select: BOOKABLE_PRODUCT_SELECT,
    });
    if (!product) return { endDate, providerId: b.provider_id ?? null };
    const variant = input.productVariantId
      ? await tx.product_variants.findFirst({
          where: { id: input.productVariantId, product_id: productId },
          select: { service_duration_minutes: true },
        })
      : null;
    // QUI-1413: a booking with frozen station terms is moved with the length it was made with.
    const accepted = excludeBookingId && product.requires_station
      ? await acceptedStationBooking(tx, { storeId, productId, bookingId: excludeBookingId })
      : null;
    if (accepted?.minutes) {
      const own = durationEnd(b.date!, b.start_time!, accepted.minutes);
      b.end_time = own.end_time;
      endDate = own.end_date;
    } else {
      endDate = this.longServiceEnd(product, variant?.service_duration_minutes, b, endDate);
    }
    const { providerId } = await this.requestValidator.resolveProviderAndSlot(tx, {
      storeId,
      productId,
      bookingMode: product.booking_mode,
      bookingSlotCapacity: product.booking_slot_capacity,
      providerId: b.provider_id ?? null,
      customerId: input.customerId,
      date: b.date!,
      startTime: b.start_time!,
      endTime: b.end_time!,
      endDate,
      excludeBookingId,
      isProviderFree: product.requires_station
        ? undefined
        : async (candidateId) =>
            !(await this.findProviderConflict(tx, storeId, { ...b, provider_id: candidateId }, endDate, excludeBookingId)),
    });
    if (!product.requires_station && providerId) {
      await this.lockProviderDays(tx, storeId, [{ ...b, provider_id: providerId }]);
      await this.assertProviderFree(tx, storeId, { ...b, provider_id: providerId }, endDate, excludeBookingId);
    }
    return { endDate, providerId };
  }

  async createOne(
    tx: Prisma.TransactionClient,
    input: {
      storeId: number;
      orderId: number;
      customerId: number;
      line: OrderLineBookingInput;
      paidNow?: CartPaidNow;
      charges?: { requiredCents: number };
      depositEvents?: ServiceDepositReceivedEvent[];
    },
  ): Promise<number> {
    const { storeId, orderId, customerId, line } = input;
    const b = { ...line.booking };
    this.assertBlock(b, line.productId);
    const product = await tx.products.findFirst({
      where: { id: line.productId, store_id: storeId },
      select: BOOKABLE_PRODUCT_SELECT,
    });
    if (!product) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    // Same rules as `ReservationsService.create`, in the same order.
    assertSaleNatureProducts([product]);
    // QUI-1060 modo Plan: the server resolves group, departure and package price (the cart price
    // never counts); the booking stores them and takes the seats below.
    const variant = line.productVariantId
      ? await tx.product_variants.findFirst({
          where: { id: line.productVariantId, product_id: line.productId },
          // QUI-1123: the variant duration decides the end of a service of N days.
          select: { ...PLAN_VARIANT_SELECT, service_duration_minutes: true },
        })
      : null;
    if (line.productVariantId && !variant) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_INVALID,
        'La variante no pertenece al servicio agendado.',
        { stage: 'booking_validation', product_id: line.productId },
      );
    }
    const plan = isPlanSale(product, variant) ? await this.resolvePlan(product, b, variant) : null;
    if (plan && !isMultiDayPlan(product)) this.applyHourlyPlanSlot(product, plan, b);
    if (!product.requires_booking) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_INVALID,
        'Este producto/servicio no requiere reserva.',
        { stage: 'booking_validation', product_id: line.productId },
      );
    }
    if (product.requires_station && !b.station_id) {
      throw new VendixHttpException(ErrorCodes.STATION_012);
    }
    // QUI-1166: the cart applies the station deposit rule of the agenda and the online store.
    const cartCharge = product.requires_station
      ? await this.assertCartStationCharge(tx, {
          storeId,
          orderId,
          stationId: b.station_id!,
          orderItemId: line.orderItemId,
          paidNow: input.paidNow,
          charges: input.charges ?? { requiredCents: 0 },
          deposit: input.depositEvents ? b.deposit ?? null : null,
          // Only the POS sale route passes `depositEvents`: any other channel (order editor, drafts) cannot collect it.
          collectsDeposit: !!input.depositEvents,
        })
      : { quotedCents: null, consumableDeposit: null };
    const quotedCents = cartCharge.quotedCents;
    // QUI-1090 (B6, P1-1/P1-2): a service booked by date (one or more days, free
    // booking, no station) ignores the time the cart sends: it starts at the
    // service's arrival time (or 00:00) and lasts its duration, possibly several
    // days. Same rule as `ReservationsService.applyTimelessStart`.
    if (plan && isMultiDayPlan(product)) {
      // A multi-day package is date-only: it starts at the arrival time (or 00:00) and returns on its last day.
      const start = product.service_arrival_time ?? '00:00';
      b.start_time = start;
      b.end_time = start;
      b.date = plan.date;
    }
    if (!b.start_time || !b.end_time) this.assertBlock({ ...b, pax_adults: null, pax_children: null, departure_id: null }, line.productId);
    let endDate = plan && isMultiDayPlan(product) ? plan.endDate : bookingEndDateFor(b.date!, b.start_time!, b.end_time!);
    if (!plan && isDateOnlyBooking(product)) {
      const start = product.service_arrival_time ?? '00:00';
      const endMin = toMinutes(start) + (dayLongServiceMinutes(product) as number);
      const endOfDay = endMin % 1440;
      b.start_time = start;
      b.end_time = `${String(Math.floor(endOfDay / 60)).padStart(2, '0')}:${String(endOfDay % 60).padStart(2, '0')}`;
      const days = Math.floor(endMin / 1440);
      endDate = days >= 1 ? addDaysToDateString(b.date!.slice(0, 10), days) : null;
    } else if (!(plan && isMultiDayPlan(product))) {
      // QUI-1123: the variant duration wins (a 3-day variant of a 2-day service ends on D+3).
      endDate = this.longServiceEnd(product, plan ? null : variant?.service_duration_minutes, b, endDate);
    }
    const { providerId } = await this.requestValidator.resolveProviderAndSlot(tx, {
      storeId,
      productId: line.productId,
      bookingMode: product.booking_mode,
      bookingSlotCapacity: product.booking_slot_capacity,
      providerId: b.provider_id ?? null,
      customerId,
      date: b.date!,
      startTime: b.start_time!,
      endTime: b.end_time!,
      endDate,
      // Only a multi-day package skips the slot check; an hourly one keeps the normal flow.
      isPlan: !!plan && isMultiDayPlan(product),
      // Ticket A r2: without a departure, a package with a professional checks its agenda.
      planHasDeparture: plan?.departureId != null,
      // r2 P2-2: the auto-assigned professional must also be free of the
      // bookings this same sale already created (read with the transaction).
      isProviderFree: product.requires_station
        ? undefined
        : async (candidateId) =>
            !(await this.findProviderConflict(tx, storeId, { ...b, provider_id: candidateId }, endDate)),
    });
    if (!product.requires_station && providerId) {
      // Every candidate professional was locked by `createForOrder`.
      await this.assertProviderFree(tx, storeId, { ...b, provider_id: providerId }, endDate);
    }

    const created = await tx.bookings.create({
      data: {
        store_id: storeId,
        customer_id: customerId,
        product_id: line.productId,
        product_variant_id: line.productVariantId ?? null,
        order_id: orderId,
        // Same anchor the POS reads back (`assignOrderBookingsToLines`).
        cart_item_id: orderLineCartItemId(line.orderItemId),
        provider_id: providerId,
        date: new Date(b.date!),
        start_time: b.start_time!,
        end_time: b.end_time!,
        // S21: a booking that crosses midnight ends on D+1; null = same day.
        end_date: endDate ? new Date(endDate) : null,
        notes: b.notes ?? null,
        service_location_type: b.service_location_type ?? 'shop',
        departure_id: plan?.departureId ?? null,
        pax_adults: plan?.paxAdults ?? null,
        pax_children: plan?.paxChildren ?? null,
        channel: 'pos',
        status: 'confirmed',
        // QUI-1166: a station that charges to reserve freezes the rental of the line, like the agenda.
        ...(quotedCents != null ? { quoted_amount: new Prisma.Decimal(quotedCents).div(100) } : {}),
        booking_number: await this.nextBookingNumber(tx, storeId, b.date!),
      },
      select: { id: true, store_id: true, booking_number: true, customer_id: true, date: true, start_time: true },
    });
    // Seats of the departure: same transaction, so a full departure rolls back the sale.
    if (plan?.departureId != null) {
      await this.servicePlans!.reserveSeatsInTx(tx, {
        storeId,
        productId: line.productId,
        departureId: plan.departureId,
        pax: plan.totalPax,
      });
    }
    if (product.requires_station) {
      // Throws STATION_008 when the station was taken meanwhile.
      await this.allocationCoordinator.allocateBooking(tx, {
        storeId,
        bookingId: created.id,
        productId: line.productId,
        productVariantId: line.productVariantId ?? null,
        stationId: b.station_id!,
        providerId,
        date: b.date!,
        startTime: b.start_time!,
        endTime: b.end_time!,
        endDate,
        excludeBookingId: created.id,
      });
    }
    // QUI-1193: the consumable deposit of the station is received with the booking, in the sale's transaction
    // (a failure rolls the sale back: the booking is never confirmed without its deposit).
    if (cartCharge.consumableDeposit) {
      // Loaded on demand: the deposit services import the order flow, which imports this file (import cycle).
      const { ReservationDepositsService } = await import('./reservation-deposits.service');
      const deposits = this.resolveOptional(ReservationDepositsService);
      if (!deposits) throw new VendixHttpException(ErrorCodes.POS_BOOKING_INVALID, 'No se pudo registrar el anticipo de la estación. Intenta de nuevo.', { stage: 'booking_validation' });
      const started = await deposits.startInTx(tx, {
        storeId,
        bookingId: created.id,
        customerId,
        stationId: b.station_id!,
        deposit: {
          mode: 'desk',
          amount: cartCharge.consumableDeposit.amount,
          method: cartCharge.consumableDeposit.method,
          store_payment_method_id: cartCharge.consumableDeposit.store_payment_method_id ?? undefined,
          bank_account_id: cartCharge.consumableDeposit.bank_account_id ?? undefined,
          request_id: cartCharge.consumableDeposit.request_id,
        },
        userId: RequestContextService.getUserId() ?? null,
        attachToOrder: false,
      });
      if (started?.event) input.depositEvents?.push(started.event);
    }
    // Flujos P1.1: same outbox row `ReservationsService.create` writes.
    await recordTriggerEvent(tx, 'booking.created', {
      store_id: created.store_id,
      booking_id: created.id,
      booking_number: created.booking_number,
      customer_id: created.customer_id,
      date: created.date,
      start_time: created.start_time,
    });
    return created.id;
  }

  /**
   * QUI-1166 — the station deposit rule in the POS cart. A rental with a minimum deposit needs the sale to pay
   * at least the minimum of all its station lines. QUI-1193: a $0 rental with a consumable deposit is booked only
   * when the line carries the deposit collected in person (`deposit`, at least the station minimum): the booking
   * receives it after it is allocated. Returns the rental cents the booking freezes as its quote (null when the
   * station asks nothing) and the deposit to receive, if any.
   */
  private async assertCartStationCharge(
    tx: Prisma.TransactionClient,
    args: {
      storeId: number;
      orderId: number;
      stationId: number;
      orderItemId: number;
      paidNow: CartPaidNow | undefined;
      charges: { requiredCents: number };
      deposit: PosBookingDepositBlock | null;
      collectsDeposit: boolean;
    },
  ): Promise<{ quotedCents: number | null; consumableDeposit: PosBookingDepositBlock | null }> {
    const [station, item] = await Promise.all([
      tx.service_stations.findFirst({ where: { id: args.stationId, store_id: args.storeId }, select: STATION_CHARGE_SELECT }),
      tx.order_items.findFirst({ where: { id: args.orderItemId, order_id: args.orderId }, select: { final_unit_price: true, quantity: true } }),
    ]);
    const rentalCents = item ? toCents(item.final_unit_price) * Number(item.quantity ?? 1) : 0;
    const charge = stationBookingCharge(station, rentalCents / 100);
    if (charge.mode === 'none') return { quotedCents: null, consumableDeposit: null };
    if (charge.mode === 'consumable') {
      const { deposit } = args;
      if (!deposit) {
        throw new VendixHttpException(
          ErrorCodes.STATION_BOOKING_023,
          args.collectsDeposit
            ? `Cobra el anticipo de la estación (${formatMoneyEs(charge.min_cents)}) en el POS antes de agendarla.`
            : `Esta estación exige un anticipo de ${formatMoneyEs(charge.min_cents)} para agendarla: agéndala desde Reservas o ábrela desde Estaciones.`,
          { stage: 'booking_validation' },
        );
      }
      // Cheap pre-check on the method the client sent, before any booking is written. The rule itself (D3) lives in
      // `ServiceDepositsService.receiveInTx`, which re-checks it on the store method's resolved type: same code/message.
      if (DEPOSIT_NOT_IN_PERSON_METHODS.includes(deposit.method)) {
        throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_014, NOT_IN_PERSON_DEPOSIT_MESSAGE);
      }
      if (toCents(deposit.amount) < charge.min_cents) {
        throw new VendixHttpException(
          ErrorCodes.STATION_BOOKING_023,
          `El anticipo de la estación es de ${formatMoneyEs(charge.min_cents)} y se cobraron ${formatMoneyEs(toCents(deposit.amount))}. Falta ${formatMoneyEs(charge.min_cents - toCents(deposit.amount))}: cobra el anticipo completo en el POS antes de agendarla.`,
          { stage: 'booking_validation' },
        );
      }
      return { quotedCents: null, consumableDeposit: deposit };
    }
    if (args.deposit) {
      throw new VendixHttpException(
        ErrorCodes.STATION_BOOKING_022,
        'En esta estación el anticipo es el pago mínimo del alquiler: cóbralo con la venta, no como un anticipo aparte.',
        { stage: 'booking_validation' },
      );
    }
    args.charges.requiredCents += charge.min_cents;
    if (args.paidNow === 'full') return { quotedCents: rentalCents, consumableDeposit: null };
    const paidCents =
      args.paidNow ??
      bookingOrderPaid(
        (await tx.orders.findFirst({
          where: { id: args.orderId, store_id: args.storeId },
          select: BOOKING_ORDER_PAID_SELECT,
        })) ?? { payments: [] },
      ).minimumCents;
    if (paidCents < args.charges.requiredCents) {
      throw new VendixHttpException(
        ErrorCodes.STATION_BOOKING_021,
        `Esta estación exige un anticipo de ${formatMoneyEs(charge.min_cents)} del alquiler: cobra la venta en el acto (efectivo, tarjeta o transferencia) o registra un abono inicial de al menos ${formatMoneyEs(args.charges.requiredCents)}. Un cobro por pasarela, enlace o contra entrega no asienta el anticipo.`,
        { stage: 'booking_validation' },
      );
    }
    return { quotedCents: rentalCents, consumableDeposit: null };
  }

  /** A provider loaded through ModuleRef, or null when it cannot be resolved (`get` throws when it is unknown). */
  private resolveOptional<T>(token: new (...args: never[]) => T): T | null {
    try {
      return this.moduleRef?.get(token, { strict: false }) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Hotfix (reserva cobrada en el POS): the station deposits a POS sale received become payments of that sale
   * order when the sale is only the $0 reservation (rule: the deposit is always a payment of the reservation's
   * order), in the sale's transaction and AFTER the sale's own payment, so the sale charges what it sells and its
   * state machine is untouched. Same advance payments
   * (`RSV-<booking>-ADVANCE-n`) the agenda uses; «Iniciar» moves them to the attention account (`moveToOrderInTx`).
   */
  async attachSaleDepositsInTx(
    tx: Prisma.TransactionClient,
    input: { storeId: number; orderId: number; events: ServiceDepositReceivedEvent[]; userId: number | null },
  ): Promise<void> {
    const bookingIds = [...new Set(input.events.map((event) => event.booking_id).filter((id): id is number => id != null))];
    if (bookingIds.length === 0) return;
    // Only a sale with no money of its own (it sells the $0 booked service: «Reservar y cobrar $0») is the
    // reservation's order. A sale that also sells something keeps its own money apart: the advance would lower the
    // balance its credit/abono receivable is born with and block refunding its products from Órdenes. There the
    // deposit stays in the ledger (`on_order`) and becomes a payment of the attention account at «Iniciar».
    // Business decision (option A, 9-dic, Quickss specialist on Rafael's instruction): mixed sales keep this
    // behavior; a dedicated RSV- order for the advance (option C) is a follow-up task, not part of this hotfix.
    const sale = await tx.orders.findFirst({ where: { id: input.orderId, store_id: input.storeId }, select: { grand_total: true } });
    if (!sale || toCents(sale.grand_total) > 0) return;
    const { ServiceDepositsService } = await import('../service-deposits/service-deposits.service');
    const deposits = this.resolveOptional(ServiceDepositsService);
    if (!deposits) {
      throw new VendixHttpException(ErrorCodes.POS_BOOKING_INVALID, 'No se pudo registrar el anticipo de la estación como pago de la venta. Intenta de nuevo.', { stage: 'booking_validation' });
    }
    for (const bookingId of bookingIds) {
      await deposits.moveToOrderInTx(tx, { store_id: input.storeId, booking_id: bookingId, order_id: input.orderId, user_id: input.userId });
    }
  }

  /** QUI-1193: announces the deposits a POS sale received, after the sale committed. */
  async announceDeposits(events: ServiceDepositReceivedEvent[]): Promise<void> {
    if (events.length === 0) return;
    const { ServiceDepositsService } = await import('../service-deposits/service-deposits.service');
    const deposits = this.resolveOptional(ServiceDepositsService);
    if (!deposits) {
      // The sale already committed: never throw, but the 2805 entry of these deposits would be lost silently.
      this.logger.error(
        `ServiceDepositsService no disponible: no se contabilizaron los anticipos #${events.map((e) => e.deposit_id).join(', #')}`,
      );
      return;
    }
    for (const event of events) deposits.announceReceived(event);
  }

  /**
   * QUI-1089 (P1-1) — cancels the bookings of an order that still hold their
   * slot (`pending`/`confirmed`) and releases their station/professional
   * allocations, inside the caller's transaction. `keepBookingIds` are the
   * bookings the order keeps (lines retained by `PUT /items`).
   * `unclaimedLines`: kept lines that name no booking (a caller that does not
   * round-trip `booking_id`, e.g. the AI `update_order_items` tool); each one
   * keeps one booking WITHOUT station of its product/variant. Station lines
   * always name their booking (SERVICE_BOOKING_001), so they never claim.
   * `skipWithDeposit` (order cancellation only) keeps a booking with deposit
   * movements: its money is settled from the booking
   * (`ReservationsService.cancel`), and it is returned in `keptWithDeposit` so
   * the caller warns the operator. Its station/professional allocation is
   * still released (QUI-1151): a booking of a cancelled order does not occupy.
   * `rejectWithDeposit` (r2 P1, `PUT /items`) throws ORDER_BOOKING_HAS_DEPOSIT
   * instead, before anything is cancelled.
   * `cancelReason` (QUI-1151, order cancellation): the order's reason is
   * written on each cancelled booking's internal notes, so the booking tells
   * why it was cancelled (bookings have no reason column of their own).
   */
  async cancelOrderBookings(
    tx: Prisma.TransactionClient,
    input: {
      storeId: number;
      orderId: number;
      keepBookingIds?: Iterable<number>;
      unclaimedLines?: ReadonlyArray<{ product_id?: number | null; product_variant_id?: number | null }>;
      skipWithDeposit?: boolean;
      rejectWithDeposit?: boolean;
      cancelReason?: string;
      orderNumber?: string | null;
    },
  ): Promise<CancelOrderBookingsResult> {
    const keep = new Set(input.keepBookingIds ?? []);
    const active = await tx.bookings.findMany({
      where: {
        store_id: input.storeId,
        order_id: input.orderId,
        status: { in: [...CANCELLABLE_WITH_ORDER_STATES] },
      },
      select: {
        id: true,
        booking_number: true,
        product_id: true,
        product_variant_id: true,
        internal_notes: true,
        product: { select: { requires_station: true } },
      },
      orderBy: { id: 'asc' },
    });
    const notesById = new Map(active.map((booking) => [booking.id, booking.internal_notes]));
    const reasonLine = cancelledWithOrderNote(input.cancelReason, input.orderNumber);
    const claims = [...(input.unclaimedLines ?? [])];
    let toCancel = active
      .filter((booking) => {
        if (keep.has(booking.id)) return false;
        // QUI-1167: a booking without a service is a station booking.
        if (booking.product_id === null || booking.product?.requires_station) return true;
        const at = claims.findIndex(
          (line) =>
            line.product_id === booking.product_id &&
            (line.product_variant_id ?? null) === (booking.product_variant_id ?? null),
        );
        if (at < 0) return true;
        claims.splice(at, 1);
        return false;
      })
      .map((booking) => booking.id);
    const keptWithDeposit: CancelOrderBookingsResult['keptWithDeposit'] = [];
    if (toCancel.length > 0 && (input.skipWithDeposit || input.rejectWithDeposit)) {
      const withDeposit = await tx.service_deposits.findMany({
        where: { store_id: input.storeId, booking_id: { in: toCancel } },
        select: { booking_id: true },
      });
      const held = new Set(withDeposit.map((d) => d.booking_id));
      const heldRows = active.filter((booking) => held.has(booking.id));
      if (heldRows.length > 0 && input.rejectWithDeposit) {
        const numbers = heldRows.map((booking) => booking.booking_number).join(', ');
        throw new VendixHttpException(
          ErrorCodes.ORDER_BOOKING_HAS_DEPOSIT,
          `La reserva ${numbers} tiene anticipo; cancélala desde Reservas.`,
          { stage: 'booking_cancel', booking_ids: heldRows.map((booking) => booking.id) },
        );
      }
      if (heldRows.length > 0) {
        this.logger.warn(
          `Order ${input.orderId}: bookings ${[...held].join(',')} kept (deposit to settle from the booking)`,
        );
      }
      for (const booking of heldRows) {
        keptWithDeposit.push({ id: booking.id, booking_number: booking.booking_number });
        // QUI-1151: the booking stays (its deposit is settled from Reservas) but the
        // cancelled order no longer occupies its station or professional. The deposit
        // and the booking status are left untouched.
        await this.allocationCoordinator.releaseBooking(tx, input.storeId, booking.id, 'released');
      }
      toCancel = toCancel.filter((id) => !held.has(id));
    }
    const cancelled: number[] = [];
    for (const bookingId of toCancel) {
      // Claim the transition on the state read above: a concurrent cancel (panel,
      // confirmation link, expiry job) makes this a no-op, so plan seats go back
      // to their departure exactly once (releasePlanSeatsForBookingInTx contract).
      const claim = await tx.bookings.updateMany({
        where: { id: bookingId, store_id: input.storeId, status: { in: [...CANCELLABLE_WITH_ORDER_STATES] } },
        data: {
          status: 'cancelled',
          updated_at: new Date(),
          ...(reasonLine ? { internal_notes: appendNoteLine(notesById.get(bookingId), reasonLine) } : {}),
        },
      });
      if (claim.count !== 1) continue;
      await this.allocationCoordinator.releaseBooking(tx, input.storeId, bookingId, 'cancelled');
      await releasePlanSeatsForBookingInTx(tx, bookingId);
      cancelled.push(bookingId);
    }
    return { cancelled, keptWithDeposit };
  }

  /**
   * Re-points the bookings the order keeps to the order lines recreated by
   * `PUT /items`, so their `cart_item_id` keeps naming a live line.
   */
  async relinkKeptBookings(
    tx: Prisma.TransactionClient,
    input: { storeId: number; orderId: number; links: Array<{ bookingId: number; orderItemId: number }> },
  ): Promise<void> {
    for (const link of input.links) {
      await tx.bookings.updateMany({
        where: { id: link.bookingId, store_id: input.storeId, order_id: input.orderId },
        data: { cart_item_id: orderLineCartItemId(link.orderItemId) },
      });
    }
  }

  /**
   * QUI-1396 — avisa al plano las mesas de las reservas canceladas junto con
   * su orden. Solo tras guardar la transacción; nunca lanza.
   */
  async announceCancelledTables(bookingIds: number[], db: Pick<Prisma.TransactionClient, 'bookings'>): Promise<void> {
    if (bookingIds.length === 0) return;
    try {
      const rows = await db.bookings.findMany({
        where: { id: { in: bookingIds }, table_id: { not: null } },
        select: { store_id: true, table_id: true },
      });
      if (rows.length === 0) return;
      const { TablesService } = await import('../tables/tables.service');
      const tables = this.resolveOptional(TablesService);
      for (const row of rows) {
        if (row.table_id != null) tables?.announceTableChanged(row.store_id, row.table_id);
      }
    } catch (error: unknown) {
      this.logger.warn(
        `Table change not announced for bookings ${bookingIds.join(',')}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /**
   * `booking.created` (notification "Nueva Reserva") for bookings created in
   * a transaction that has COMMITTED. Never throws: the sale is already done.
   */
  async announceCreated(bookingIds: number[], db: Pick<Prisma.TransactionClient, 'bookings'>): Promise<void> {
    if (bookingIds.length === 0) return;
    try {
      const rows = await db.bookings.findMany({
        where: { id: { in: bookingIds } },
        select: {
          id: true,
          store_id: true,
          booking_number: true,
          date: true,
          start_time: true,
          channel: true,
          customer: { select: { first_name: true, last_name: true } },
          product: { select: { name: true } },
        },
      });
      for (const booking of rows) {
        this.eventEmitter.emit('booking.created', {
          store_id: booking.store_id,
          booking_id: booking.id,
          booking_number: booking.booking_number,
          customer_name: booking.customer
            ? `${booking.customer.first_name} ${booking.customer.last_name}`
            : 'Consumidor Final',
          service_name: booking.product?.name,
          date: booking.date.toISOString().slice(0, 10),
          start_time: booking.start_time,
          channel: booking.channel ?? 'pos',
        });
      }
    } catch (error: unknown) {
      this.logger.error(
        `booking.created not announced for ${bookingIds.join(',')}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /**
   * Transaction-scoped lock per (store, professional, day) for every day the
   * slots touch (an overnight slot also locks D+1). Released on commit.
   */
  private async lockProviderDays(
    tx: Prisma.TransactionClient,
    storeId: number,
    blocks: OrderLineBookingBlock[],
  ): Promise<void> {
    const keys = new Set<string>();
    for (const b of blocks) {
      if (!b.provider_id || !b.date || !b.start_time || !b.end_time) continue;
      const day = b.date.slice(0, 10);
      keys.add(`booking_provider:${storeId}:${b.provider_id}:${day}`);
      const endDay = bookingEndDateFor(day, b.start_time, b.end_time);
      if (endDay) keys.add(`booking_provider:${storeId}:${b.provider_id}:${endDay}`);
    }
    for (const key of [...keys].sort()) {
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', key);
    }
  }

  /**
   * The professional may have been booked between scheduling and charging.
   * Compares real spans: a slot that crosses midnight, and bookings of the
   * previous day that spill into this one, are seen.
   */
  private async assertProviderFree(
    tx: Prisma.TransactionClient,
    storeId: number,
    b: OrderLineBookingBlock,
    endDate?: string | null,
    excludeBookingId?: number,
  ): Promise<void> {
    if (await this.findProviderConflict(tx, storeId, b, endDate, excludeBookingId)) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_SLOT_TAKEN,
        'El profesional ya tiene una cita en ese horario. Elige otro horario.',
        { stage: 'booking_create', date: b.date, start_time: b.start_time },
      );
    }
  }

  /**
   * Active booking of the professional overlapping the slot (read with `tx`).
   * `endDate` is the day the slot ends (QUI-1123: a service of 2 days ends on
   * D+2); without it, D+1 when the slot crosses midnight.
   */
  private async findProviderConflict(
    tx: Prisma.TransactionClient,
    storeId: number,
    b: OrderLineBookingBlock,
    endDate?: string | null,
    excludeBookingId?: number,
  ): Promise<boolean> {
    const day = b.date!.slice(0, 10);
    const span = bookingMinuteSpan(
      { date: day, end_date: endDate ?? null, start_time: b.start_time!, end_time: b.end_time! },
      day,
    );
    if (span.endMin <= span.startMin) return false;
    // QUI-1168: a provider that attends simultaneous services never conflicts.
    const provider = await tx.service_providers.findFirst({
      where: { id: b.provider_id!, store_id: storeId },
      select: { allows_concurrent_services: true },
    });
    if (provider?.allows_concurrent_services === true) return false;
    const scanTo = endDate ?? bookingEndDateFor(day, b.start_time!, b.end_time!) ?? day;
    const candidates = await tx.bookings.findMany({
      where: {
        store_id: storeId,
        provider_id: b.provider_id!,
        ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
        status: { in: [...PROVIDER_BUSY_STATES] },
        // QUI-1151: a booking of a cancelled order does not hold the professional.
        AND: [BOOKING_ORDER_NOT_CANCELLED],
        // Bookings starting from the day before (they may spill past midnight)
        // up to the slot's last day, plus multi-day ones still running.
        ...bookingsOverlappingRangeWhere(addDaysToDateString(day, -1), scanTo),
      },
      select: { id: true, date: true, end_date: true, start_time: true, end_time: true },
    });
    return candidates.some((other) => spansOverlap(span, bookingMinuteSpan(other, day)));
  }

  /** Per-day `BKG-YYYYMMDD-NNNN`, same format as the reservations module. */
  private async nextBookingNumber(
    tx: Prisma.TransactionClient,
    storeId: number,
    date: string,
  ): Promise<string> {
    const target = new Date(date);
    const prefix = `BKG-${target.getUTCFullYear()}${String(target.getUTCMonth() + 1).padStart(2, '0')}${String(target.getUTCDate()).padStart(2, '0')}-`;
    const last = await tx.bookings.findFirst({
      where: { store_id: storeId, booking_number: { startsWith: prefix } },
      orderBy: { booking_number: 'desc' },
      select: { booking_number: true },
    });
    const sequence = last ? parseInt(last.booking_number.slice(-4), 10) + 1 : 1;
    return `${prefix}${String(sequence).padStart(4, '0')}`;
  }
}

type SubmittedLine = {
  product_id?: number | null;
  product_variant_id?: number | null;
  booking?: OrderLineBookingBlock | null;
};
type PersistedLine = { id: number; product_id: number | null; product_variant_id: number | null };

/**
 * Order row created for each submitted line (index-aligned, null when none).
 * Rows of the same product/variant are paired in creation order (ascending
 * id): the order writers create the rows one by one in the order of the
 * submitted lines, so two identical services keep one row each.
 */
export function pairLinesToOrderItems(
  lines: ReadonlyArray<SubmittedLine>,
  orderItems: ReadonlyArray<PersistedLine>,
): Array<number | null> {
  const keyOf = (productId: number | null | undefined, variantId: number | null | undefined) =>
    `${productId ?? 'null'}:${variantId ?? 'null'}`;
  const rowsByKey = new Map<string, number[]>();
  for (const row of [...orderItems].sort((a, b) => a.id - b.id)) {
    const key = keyOf(row.product_id, row.product_variant_id);
    rowsByKey.set(key, [...(rowsByKey.get(key) ?? []), row.id]);
  }
  const seenByKey = new Map<string, number>();
  return lines.map((line) => {
    const key = keyOf(line.product_id, line.product_variant_id);
    const seen = seenByKey.get(key) ?? 0;
    seenByKey.set(key, seen + 1);
    return rowsByKey.get(key)?.[seen] ?? null;
  });
}

/**
 * Pairs every submitted line that carries a `booking` with the order row
 * created for it (see `pairLinesToOrderItems`).
 */
export function matchLineBookingsToOrderItems(
  lines: ReadonlyArray<SubmittedLine>,
  orderItems: ReadonlyArray<PersistedLine>,
): OrderLineBookingInput[] {
  const orderItemIds = pairLinesToOrderItems(lines, orderItems);
  const result: OrderLineBookingInput[] = [];
  lines.forEach((line, index) => {
    if (!line.booking) return;
    const orderItemId = orderItemIds[index];
    if (orderItemId == null || !line.product_id) {
      throw new VendixHttpException(
        ErrorCodes.POS_BOOKING_INVALID,
        'No se encontró la línea del servicio agendado en la orden.',
        { stage: 'booking_create', product_id: line.product_id ?? null },
      );
    }
    result.push({
      orderItemId,
      productId: line.product_id,
      productVariantId: line.product_variant_id ?? null,
      booking: line.booking,
    });
  });
  return result;
}
