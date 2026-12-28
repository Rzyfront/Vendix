import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { CustomerFlowSenderService } from '../../../template-flows/customer-flow-sender.service';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { S3Service } from '@common/services/s3.service';
import { localDateString, resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { EmailService } from '../../../../../email/email.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  PaymentRequestPaidEvent,
  PaymentRequestPayMethod,
  PaymentRequestsService,
  gatewayOfLink,
} from '../../../payment-requests/payment-requests.service';
import type {
  PaymentRequestCancelledEvent,
  PaymentRequestRejectedEvent,
} from '../../../../ecommerce/payment-requests/interfaces/payment-request-events.interface';
import {
  canCollectOnPage,
  listOnlinePageMethods,
  onlyAddiCollects,
} from '../../../../ecommerce/checkout/utils/online-payment-methods.util';
import { mergeStoreSettingsWithDefaults } from '../../../settings/defaults/default-store-settings';
import { LODGING_AMENITIES } from '../../unit-types/lodging-media';
import { asPolicySnapshot } from '../../rates/lodging-cancellation-penalty';
import { AddiPaymentsService } from '../../../payments/services/addi-payments.service';
import { LodgingReservationsService } from '../reservations.service';
import { stayNights } from '../stay-dates';
import { storeRnt } from '../../compliance/rnt';
import { BookingSearchDto, CreateBookingHoldDto } from './booking-engine.dto';
import {
  amountDueNow,
  bookingConfirmationEmail,
  bookingHoldMinutes,
  formatHoldDeadline,
  holdExpiry,
  policyText,
  receiptRejectedEmail,
} from './booking-engine-text';
import { findGuestDomain, guestBaseUrl } from '../precheckin/precheckin-link';
import {
  LODGING_HOLD_PURPOSE_PREFIX,
  lodgingHoldPurpose,
  reservationIdFromLodgingPurpose,
} from './lodging-hold-purpose';

/**
 * The Wompi link and the hold end at the same moment; a payment made in the
 * last minute can confirm a little later. The hold is released only this
 * long after it expires, so a late webhook still finds it.
 */
export const HOLD_PAYMENT_GRACE_MS = 5 * 60_000;

/**
 * QUI-1063 (r2) — a payment claimed this recently is still being settled by
 * its own process (event or webhook): retries leave it alone so the
 * confirmation and its email are never sent twice.
 */
export const SETTLE_RETRY_GRACE_MS = 60_000;

/** History line of a web booking waiting for its payment. */
export const WEB_HOLD_REASON = 'Reserva web: pendiente de pago en línea';
export const WEB_HOLD_EXPIRED_REASON = 'Reserva web vencida sin pago';
const WEB_HOLD_REPLACED_REASON = 'Reserva web reemplazada por una nueva del mismo huésped';

/**
 * QUI-1063 — `method` of the reservation payment while the guest has not
 * chosen how to pay on the store's payment page; it becomes `wompi_link` or
 * `bank_transfer` when the page settles it.
 */
export const PAYMENT_PAGE_METHOD = 'payment_request';

/** Reservation payment `method` of each way the payment page settles. */
const PAID_METHOD: Record<PaymentRequestPayMethod, string> = {
  wompi: 'wompi_link',
  addi: 'addi',
  transfer: 'bank_transfer',
  manual: 'manual',
};

/** Payload of `lodging.reservation_payment.received` (DR bank / CR 2805). */
export interface ReservationPaymentReceivedEvent {
  store_id: number;
  reservation_payment_id: number;
  reservation_number: string;
  amount: number;
  customer_id: number;
}

interface HotelSettings {
  check_in_time: string;
  check_out_time: string;
  hold_minutes: number;
  currency: string;
  /** H4.3 — printed on the voucher and the booking engine; null when unset. */
  rnt_number: string | null;
}

/** A room type as the traveler sees it in the search results. */
export interface BookableRoomType {
  id: number;
  name: string;
  description: string | null;
  bed_config: string | null;
  max_adults: number;
  max_children: number;
  max_occupancy: number;
  /** Signed photo URLs. */
  images: string[];
  amenities: Array<{ code: string; label: string }>;
  available: number;
  bookable: boolean;
  unavailable_reason: string | null;
  rate_plan: { id: number; name: string } | null;
  total_amount: string;
  nightly_average: string;
  amount_due_now: string;
  deposit_percent: string;
  cancellation_policy: string | null;
}

const AMENITY_LABELS = new Map<string, string>(LODGING_AMENITIES.map((a) => [a.code, a.label]));

/** S8 — shown to the guest when the store's payment page could not collect the amount. */
export const ONLINE_PAYMENT_UNAVAILABLE =
  'Esta reserva en línea no está disponible por ahora: el hotel aún no tiene un medio de pago en línea activo.';

/** QUI-1063 — a stay whose amount due now is zero has nothing for the payment page to collect. */
export const NOTHING_TO_COLLECT_ONLINE =
  'Esta habitación no tiene un valor para pagar en línea. Contacta al hotel para reservarla.';

/** QUI-1063 — "Pagar" on a hold that can no longer be paid (paid, expired or under review meanwhile). */
export const RESUME_UNAVAILABLE =
  'Esta reserva ya no tiene un pago pendiente. Recarga para ver su estado.';

/** QUI-1063c (decision 9) — a guest whose receipt is under review cannot book again meanwhile. */
export const RECEIPT_IN_REVIEW_BLOCKS_NEW_HOLD =
  'Ya tienes una reserva con el comprobante de pago en revisión. Espera a que el hotel la confirme o la rechace antes de hacer otra reserva.';

/** QUI-1063c (decision 10) — history reason of a hold whose payment request the store cancelled. */
export const WEB_HOLD_REQUEST_CANCELLED_REASON =
  'Reserva web liberada: el hotel canceló la solicitud de pago';

/** QUI-1063 — traveler status of a hold whose transfer receipt the store is checking. */
export type WebPaymentStatus = 'pending' | 'awaiting_confirmation' | 'completed' | 'cancelled';

/**
 * Hospitality Suite (H6.6) — the hotel's own booking engine in the
 * storefront.
 *
 * The traveler searches dates and guests and sees each room type with its
 * photos, total and policy, priced like the desk (default rate plan, or the
 * room type base price) and filtered by availability and restrictions (H2.3).
 * "Reservar" holds one room as a `tentative` reservation for
 * `hospitality.booking_hold_minutes` and opens the store's payment page
 * (`payment_requests`, purpose `lodging_hold:<id>`) for the deposit (or the
 * whole stay when the plan asks none), with the same methods as the rest of
 * the online store (QUI-1063): Wompi, or a bank transfer whose receipt the
 * store confirms.
 *
 * The payment is a DIRECT payment of the reservation (owner decision D3),
 * never a deposit: it lives in `lodging_reservation_payments`, not in the
 * wallet. When the page is paid (`payment_request.paid`: Wompi, or the
 * transfer confirmed) the reservation is confirmed, the payment booked DR
 * bank / CR 2805 and the guest emailed; the check-out applies it to the
 * folio. An unpaid hold expires and frees its nights
 * (`BookingHoldExpiryJob`); a receipt under review keeps it until the store
 * decides. Holds created before QUI-1063 still settle by their Wompi link
 * (`payment_link.paid`).
 */
@Injectable()
export class LodgingBookingEngineService {
  private readonly logger = new Logger(LodgingBookingEngineService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly reservations: LodgingReservationsService,
    private readonly paymentRequests: PaymentRequestsService,
    private readonly s3: S3Service,
    private readonly email: EmailService,
    private readonly eventEmitter: EventEmitter2,
    private readonly storeContextRunner: StoreContextRunner,
    private readonly customerFlows: CustomerFlowSenderService,
    // Lazy: payments must not be imported here (DI cycles).
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  // ------------------------------------------------------------------ hotel

  /** H4.3 — what the booking engine shows before any search: the hotel's RNT and hours. */
  async hotelInfo() {
    const settings = await this.loadSettings(this.requireStoreId());
    return {
      rnt_number: settings.rnt_number,
      check_in_time: settings.check_in_time,
      check_out_time: settings.check_out_time,
    };
  }

  // ---------------------------------------------------------------- search

  /**
   * Room types that fit the guests, with price, policy and availability.
   * Desk callers (Vexi, H9) pass the guest so their allotment counts, as in
   * the reservation form, and skip signing the photos they do not show.
   */
  async search(dto: BookingSearchDto, options: { customer_id?: number; with_images?: boolean } = {}) {
    const with_images = options.with_images ?? true;
    const store_id = this.requireStoreId();
    const nights = stayNights(dto.arrival_date, dto.departure_date);
    await this.assertNotPast(store_id, dto.arrival_date);
    const settings = await this.loadSettings(store_id);
    const children = dto.children ?? 0;
    const plan_id = await this.defaultPlanId();

    const types = await this.prisma.lodging_unit_types.findMany({
      where: {
        is_active: true,
        max_adults: { gte: dto.adults },
        max_children: { gte: children },
        max_occupancy: { gte: dto.adults + children },
      },
      select: {
        id: true,
        name: true,
        description: true,
        bed_config: true,
        max_adults: true,
        max_children: true,
        max_occupancy: true,
        images: true,
        amenities: true,
      },
      orderBy: [{ sort_order: 'asc' }, { name: 'asc' }],
    });

    const room_types: BookableRoomType[] = [];
    for (const type of types) {
      const quote = await this.quoteType(type.id, dto, plan_id, options.customer_id);
      if (!quote) continue;
      const total = new Prisma.Decimal(quote.total_amount);
      const percent = new Prisma.Decimal(quote.deposit_percent);
      const reason =
        quote.restrictions.length > 0
          ? quote.restrictions.join('. ')
          : quote.available < 1
            ? 'Sin disponibilidad para esas fechas'
            : null;
      room_types.push({
        id: type.id,
        name: type.name,
        description: type.description,
        bed_config: type.bed_config,
        max_adults: type.max_adults,
        max_children: type.max_children,
        max_occupancy: type.max_occupancy,
        images: with_images
          ? (await Promise.all(type.images.map((key) => this.s3.signUrl(key)))).filter(
              (url): url is string => !!url,
            )
          : [],
        amenities: type.amenities.map((code) => ({ code, label: AMENITY_LABELS.get(code) ?? code })),
        available: Math.max(0, quote.available),
        bookable: reason === null,
        unavailable_reason: reason,
        rate_plan: quote.rate_plan,
        total_amount: total.toFixed(2),
        nightly_average: total.div(nights.length).toDecimalPlaces(2).toFixed(2),
        amount_due_now: amountDueNow(total, percent).toFixed(2),
        deposit_percent: percent.toString(),
        cancellation_policy: policyText(asPolicySnapshot(quote.cancellation_policy)),
      });
    }
    return {
      arrival_date: dto.arrival_date,
      departure_date: dto.departure_date,
      nights: nights.length,
      check_in_time: settings.check_in_time,
      check_out_time: settings.check_out_time,
      hold_minutes: settings.hold_minutes,
      currency: settings.currency,
      room_types,
    };
  }

  // ------------------------------------------------------------------ hold

  /**
   * "Reservar": holds one room as tentative and opens its payment page
   * (QUI-1063). A guest keeps one web hold: a previous unpaid one is
   * released; while a previous one's transfer receipt is under review no new
   * hold is created (QUI-1063c, decision 9).
   */
  async hold(customer_id: number, dto: CreateBookingHoldDto) {
    const store_id = this.requireStoreId();
    stayNights(dto.arrival_date, dto.departure_date);
    await this.assertNotPast(store_id, dto.arrival_date);

    const previous = await this.prisma.lodging_reservations.findMany({
      where: { customer_id, status: 'tentative', hold_expires_at: { not: null } },
      select: { id: true },
    });
    // QUI-1063c (decision 9) — one web booking under review at a time: the
    // store is checking that guest's money, a second hold must wait for it.
    if (previous.length > 0) {
      const inReview = await this.prisma.payment_requests.findFirst({
        where: {
          store_id,
          purpose: { in: previous.map(({ id }) => lodgingHoldPurpose(id)) },
          status: 'awaiting_confirmation',
        },
        select: { id: true },
      });
      if (inReview) {
        throw new VendixHttpException(
          ErrorCodes.PAYMENT_REQUEST_AWAITING_CONFIRMATION,
          RECEIPT_IN_REVIEW_BLOCKS_NEW_HOLD,
        );
      }
    }
    const settings = await this.loadSettings(store_id);

    const quote = await this.quoteType(dto.unit_type_id, dto, await this.defaultPlanId());
    if (!quote) throw new VendixHttpException(ErrorCodes.LODGING_UNIT_TYPE_FIND_001);
    // Without a method the payment page can collect, the hold could never be
    // paid: fail before creating it or releasing the guest's previous one.
    const quoted = amountDueNow(
      new Prisma.Decimal(quote.total_amount),
      new Prisma.Decimal(quote.deposit_percent),
    );
    if (!quoted.gt(0)) {
      throw new VendixHttpException(ErrorCodes.LODGING_BOOKING_001, NOTHING_TO_COLLECT_ONLINE);
    }
    await this.assertPayableOnline(Number(quoted));

    for (const { id } of previous) {
      if (await this.releaseWebHold(id, WEB_HOLD_REPLACED_REASON)) continue;
      // QUI-1063c (P3-2) — the guest sent that hold's receipt between the
      // check above and its release: it is kept, so no second hold is made.
      if (await this.requestInReview(store_id, id)) {
        throw new VendixHttpException(
          ErrorCodes.PAYMENT_REQUEST_AWAITING_CONFIRMATION,
          RECEIPT_IN_REVIEW_BLOCKS_NEW_HOLD,
        );
      }
    }

    const expires_at = holdExpiry(new Date(), settings.hold_minutes);
    // Availability, capacity and restrictions are checked again under the
    // store sale lock: a full type fails here with its own message.
    const reservation = await this.reservations.create(
      {
        arrival_date: dto.arrival_date,
        departure_date: dto.departure_date,
        customer_id,
        notes: dto.notes,
        rooms: [
          {
            unit_type_id: dto.unit_type_id,
            adults: dto.adults,
            children: dto.children ?? 0,
            rate_plan_id: quote.rate_plan?.id,
          },
        ],
      },
      { expires_at, reason: WEB_HOLD_REASON },
    );
    const room = reservation.rooms[0];
    const amount = amountDueNow(
      new Prisma.Decimal(reservation.total_amount),
      new Prisma.Decimal(room.deposit_percent),
    );

    // The amount charged is the created reservation's: if its price moved
    // since the quote, the payment page must still be able to collect it.
    if (!amount.eq(quoted)) {
      try {
        if (!amount.gt(0)) {
          throw new VendixHttpException(ErrorCodes.LODGING_BOOKING_001, NOTHING_TO_COLLECT_ONLINE);
        }
        await this.assertPayableOnline(Number(amount));
      } catch (err: unknown) {
        await this.releaseWebHold(reservation.id, 'No se pudo iniciar el pago en línea', 'cancelled');
        throw err;
      }
    }

    // The payment page and the reservation payment open together.
    let publicToken: string | undefined;
    try {
      publicToken = await this.prisma.$transaction(async (tx) => {
        const opened = await this.paymentRequests.createInTx(tx, {
          purpose: lodgingHoldPurpose(reservation.id),
          amount,
          description: `Reserva ${reservation.reservation_number} · ${room.unit_type.name}`,
          expires_at,
          currency: settings.currency,
        });
        await tx.lodging_reservation_payments.create({
          data: {
            store_id,
            reservation_id: reservation.id,
            status: 'pending',
            amount,
            method: PAYMENT_PAGE_METHOD,
          },
        });
        return opened.publicToken;
      });
    } catch (err: unknown) {
      this.logger.warn(
        `Booking ${reservation.reservation_number}: payment page failed: ${err instanceof Error ? err.message : err}`,
      );
    }
    if (!publicToken) {
      // Nothing could have been paid on a page that never opened.
      await this.releaseWebHold(reservation.id, 'No se pudo iniciar el pago en línea', 'cancelled');
      throw new VendixHttpException(
        ErrorCodes.LODGING_BOOKING_001,
        'No pudimos iniciar el pago en línea. Intenta de nuevo o contacta al hotel.',
      );
    }
    return {
      reservation_id: reservation.id,
      reservation_number: reservation.reservation_number,
      hold_expires_at: expires_at,
      amount_due: amount.toFixed(2),
      /** Storefront route of the payment page (`/pagar/<token>`). */
      payment_path: paymentPath(publicToken),
      /** Kept for older storefronts: the payment now happens on the payment page. */
      checkout_url: null,
    };
  }

  // ------------------------------------------------------- traveler status

  /** The traveler's own web reservation (other customers' ones are 404). */
  async findForCustomer(id: number, customer_id: number) {
    let reservation = await this.findCustomerReservation(id, customer_id);
    // QUI-1063 (r2) — a hold whose page is paid but whose settlement failed is
    // finished on this poll, so the traveler (and the desk) do not wait for the job.
    if (reservation?.status === 'tentative' && (await this.settlePaidRequest(reservation.id))) {
      reservation = await this.findCustomerReservation(id, customer_id);
    }
    if (!reservation) throw new VendixHttpException(ErrorCodes.LODGING_BOOKING_FIND_001);
    const arrival = reservation.arrival_date.toISOString().slice(0, 10);
    const departure = reservation.departure_date.toISOString().slice(0, 10);
    const payment = reservation.online_payments[0] ?? null;
    const open = reservation.status === 'tentative' && payment?.status === 'pending';
    // QUI-1063 — a hold paid on the payment page: resumable, or waiting for the receipt review.
    // Read-only: the token is rotated only by `resumePayment` (an explicit POST), never by a poll.
    const page = payment?.method === PAYMENT_PAGE_METHOD ? await this.pageState(reservation.id) : null;
    const payment_status: WebPaymentStatus | null = open && page?.awaiting
      ? 'awaiting_confirmation'
      : ((payment?.status as WebPaymentStatus | undefined) ?? null);
    return {
      id: reservation.id,
      reservation_number: reservation.reservation_number,
      status: reservation.status,
      arrival_date: arrival,
      departure_date: departure,
      nights: stayNights(arrival, departure).length,
      room_type: reservation.rooms.map((room) => room.unit_type.name).join(', '),
      adults: reservation.rooms.reduce((sum, room) => sum + room.adults, 0),
      children: reservation.rooms.reduce((sum, room) => sum + room.children, 0),
      total_amount: new Prisma.Decimal(reservation.total_amount).toFixed(2),
      amount_due: payment ? new Prisma.Decimal(payment.amount).toFixed(2) : '0.00',
      paid_amount:
        payment?.status === 'completed' ? new Prisma.Decimal(payment.amount).toFixed(2) : '0.00',
      payment_status,
      hold_expires_at: reservation.hold_expires_at,
      checkout_url: open ? (payment?.payment_link?.checkout_url ?? null) : null,
      /** The payment page can be resumed (`POST reservations/:id/payment`); false once paid, expired or under review. */
      can_resume: open && (page?.can_resume ?? false),
      /** Why the store rejected the transfer receipt, when it did (informative). */
      rejection_reason: page?.rejection_reason ?? null,
      /** QUI-1063c (P3-6) — the hotel's time zone: the deadline is shown in it, with its day. */
      timezone: await resolveStoreTimezone(this.prisma, this.requireStoreId()),
    };
  }

  /** The traveler's reservation as `findForCustomer` shows it. */
  private findCustomerReservation(id: number, customer_id: number) {
    return this.prisma.lodging_reservations.findFirst({
      where: { id, customer_id },
      select: {
        id: true,
        reservation_number: true,
        status: true,
        arrival_date: true,
        departure_date: true,
        total_amount: true,
        hold_expires_at: true,
        rooms: {
          where: { cancelled_at: null },
          select: { adults: true, children: true, unit_type: { select: { name: true } } },
          orderBy: { id: 'asc' },
        },
        online_payments: {
          select: {
            status: true,
            amount: true,
            method: true,
            payment_link: { select: { checkout_url: true } },
          },
          orderBy: { id: 'desc' },
          take: 1,
        },
      },
    });
  }

  /**
   * QUI-1063 — "Pagar" on the traveler's status: issues a fresh token of the
   * hold's still-pending payment page (only its hash is stored, so the old
   * link stops working) and returns its path. Only the traveler's own hold.
   */
  async resumePayment(id: number, customer_id: number): Promise<{ payment_path: string }> {
    const reservation = await this.prisma.lodging_reservations.findFirst({
      where: { id, customer_id },
      select: {
        id: true,
        status: true,
        online_payments: { select: { status: true, method: true }, orderBy: { id: 'desc' }, take: 1 },
      },
    });
    if (!reservation) throw new VendixHttpException(ErrorCodes.LODGING_BOOKING_FIND_001);
    const payment = reservation.online_payments[0];
    const page =
      reservation.status === 'tentative' &&
      payment?.status === 'pending' &&
      payment.method === PAYMENT_PAGE_METHOD
        ? await this.pageState(reservation.id)
        : null;
    if (!page?.can_resume || page.request_id == null) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_INVALID_STATE, RESUME_UNAVAILABLE);
    }
    const request_id = page.request_id;
    try {
      const { publicToken } = await this.prisma.$transaction((tx) =>
        this.paymentRequests.rotateTokenInTx(tx, request_id),
      );
      return { payment_path: paymentPath(publicToken) };
    } catch {
      // Paid or under review meanwhile.
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_INVALID_STATE, RESUME_UNAVAILABLE);
    }
  }

  /** QUI-1063c — the hold's transfer receipt is under the store's review. */
  private async requestInReview(store_id: number, reservation_id: number): Promise<boolean> {
    const row = await this.prisma.payment_requests.findFirst({
      where: { store_id, purpose: lodgingHoldPurpose(reservation_id), status: 'awaiting_confirmation' },
      select: { id: true },
    });
    return !!row;
  }

  /**
   * The hold's payment page as the traveler sees it (read-only): resumable
   * while its request is pending and in time, `awaiting` while a receipt is
   * under review, and the store's rejection reason when it gave one.
   */
  private async pageState(reservation_id: number): Promise<{
    request_id: number | null;
    awaiting: boolean;
    can_resume: boolean;
    rejection_reason: string | null;
  } | null> {
    const store_id = this.requireStoreId();
    const request = await this.prisma.payment_requests.findFirst({
      where: { store_id, purpose: lodgingHoldPurpose(reservation_id) },
      select: { id: true, status: true, expires_at: true, rejection_reason: true },
      orderBy: { id: 'desc' },
    });
    if (!request) return null;
    // Past its deadline the page would only say "expired".
    const inTime = !request.expires_at || request.expires_at > new Date();
    return {
      request_id: request.id,
      awaiting: request.status === 'awaiting_confirmation',
      can_resume: request.status === 'pending' && inTime,
      rejection_reason: request.status === 'paid' ? null : (request.rejection_reason ?? null),
    };
  }

  // ---------------------------------------------------------------- payment

  /** Wompi confirmed a payment link: complete the reservation it pays. */
  @OnEvent('payment_link.paid')
  async onPaymentLinkPaid(event: {
    payment_link_id: number;
    store_id: number;
    transaction_id?: string | null;
  }) {
    try {
      await this.storeContextRunner.runInStoreContext(event.store_id, () =>
        this.completePayment(event.payment_link_id, event.transaction_id ?? null),
      );
    } catch (err: unknown) {
      this.logger.error(
        `Reservation payment for link ${event.payment_link_id} failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Holds created before QUI-1063 (their own Wompi link). Idempotent: a
   * repeated webhook finds the payment already completed. A link of a
   * payment page (QUI-1063) has no reservation payment row: it settles by
   * `payment_request.paid` instead.
   */
  async completePayment(payment_link_id: number, transaction_id: string | null): Promise<boolean> {
    const pending = await this.prisma.lodging_reservation_payments.findFirst({
      where: { payment_link_id, status: { in: ['pending', 'cancelled'] } },
      select: PAYMENT_SELECT,
    });
    if (!pending) return false;
    return this.settlePayment(pending, {
      transaction_id,
      method: 'wompi_link',
      confirmReason: (paid) => `Pago en línea recibido ${paid} (Wompi)`,
    });
  }

  /**
   * QUI-1063c (decision 10) — the store cancelled the hold's payment request:
   * the room is freed now, not when the old deadline passes. Emitted with
   * `emitAsync`, so the cancel answers once the hold is released.
   */
  @OnEvent('payment_request.cancelled')
  async onPaymentRequestCancelled(event: PaymentRequestCancelledEvent): Promise<void> {
    const reservation_id = reservationIdFromLodgingPurpose(event.purpose);
    if (reservation_id == null) return;
    try {
      await this.storeContextRunner.runInStoreContext(event.store_id, () =>
        this.releaseWebHold(reservation_id, WEB_HOLD_REQUEST_CANCELLED_REASON, 'cancelled'),
      );
    } catch (err: unknown) {
      this.logger.error(
        `Releasing the hold ${reservation_id} of cancelled payment request ${event.payment_request_id} failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * QUI-1063c (P2-1) — the store rejected the hold's transfer receipt: the
   * guest is emailed the reason, until when (day and time in the hotel's
   * time zone) the room stays held and the link to send another receipt.
   * Never throws: the rejection is already committed.
   */
  @OnEvent('payment_request.rejected')
  async onPaymentRequestRejected(event: PaymentRequestRejectedEvent): Promise<void> {
    const reservation_id = reservationIdFromLodgingPurpose(event.purpose);
    if (reservation_id == null) return;
    try {
      await this.storeContextRunner.runInStoreContext(event.store_id, () =>
        this.sendReceiptRejected(reservation_id, event),
      );
    } catch (err: unknown) {
      this.logger.error(
        `Rejected-receipt email of reservation ${reservation_id} (payment request ${event.payment_request_id}) failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** The hold's payment page was paid (Wompi, or the transfer confirmed by the store). */
  @OnEvent('payment_request.paid')
  async onPaymentRequestPaid(event: PaymentRequestPaidEvent): Promise<void> {
    if (reservationIdFromLodgingPurpose(event.purpose) == null) return;
    try {
      await this.storeContextRunner.runInStoreContext(event.store_id, () =>
        this.completeRequestPayment(event),
      );
    } catch (err: unknown) {
      this.logger.error(
        `Reservation payment of payment request ${event.payment_request_id} failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * QUI-1063 — settles the reservation payment of a paid `lodging_hold:<id>`
   * request, exactly like a paid Wompi link. Idempotent (a repeated event
   * finds it completed); a payment that lands after the hold was released is
   * recorded and flagged for refund.
   */
  async completeRequestPayment(event: PaymentRequestPaidEvent): Promise<boolean> {
    const reservation_id = reservationIdFromLodgingPurpose(event.purpose);
    if (reservation_id == null) return false;
    const pending = await this.prisma.lodging_reservation_payments.findFirst({
      where: { reservation_id, method: PAYMENT_PAGE_METHOD, status: { in: ['pending', 'cancelled'] } },
      select: PAYMENT_SELECT,
      orderBy: { id: 'desc' },
    });
    if (!pending) {
      this.logger.warn(
        `Payment request ${event.payment_request_id} paid but reservation ${reservation_id} has no open web payment (repeated event?)`,
      );
      return false;
    }
    const transfer = event.method === 'transfer';
    return this.settlePayment(pending, {
      // Wompi's own transaction id when the page was paid by Wompi (reconciliation, refunds).
      transaction_id: event.transaction_id ?? `payment_request:${event.payment_request_id}`,
      payment_link_id: event.payment_link_id ?? null,
      method: PAID_METHOD[event.method] ?? event.method,
      confirmReason: (paid) =>
        transfer ? `Transferencia confirmada ${paid}` : `Pago en línea recibido ${paid} (Wompi)`,
    });
  }

  /**
   * Shared by both payment paths. The payment is recorded even when the
   * hold already expired or was replaced (its payment `cancelled`): then the
   * reservation stays cancelled and its history tells the desk to refund it.
   */
  private async settlePayment(
    pending: PendingWebPayment,
    paidBy: {
      transaction_id: string | null;
      /** QUI-1063 — the payment page's Wompi link, copied to the reservation payment. */
      payment_link_id?: number | null;
      method: string;
      confirmReason: (paid: string) => string;
    },
  ): Promise<boolean> {
    const store_id = this.requireStoreId();
    const now = new Date();
    // QUI-1063 (r2, P3-1) — the hold may be released between the read and the
    // claim (`pending` → `cancelled`): read the row once more and claim it as it is now.
    let current: PendingWebPayment = pending;
    for (let attempt = 0; ; attempt += 1) {
      const claimed = await this.prisma.lodging_reservation_payments.updateMany({
        where: { id: current.id, status: current.status },
        data: {
          status: 'completed',
          method: paidBy.method,
          paid_at: now,
          transaction_id: paidBy.transaction_id?.slice(0, 255) ?? null,
          ...(paidBy.payment_link_id != null ? { payment_link_id: paidBy.payment_link_id } : {}),
          updated_at: now,
        },
      });
      if (claimed.count === 1) break;
      if (attempt > 0) return false;
      const fresh = await this.prisma.lodging_reservation_payments.findFirst({
        where: { id: pending.id, status: { in: ['pending', 'cancelled', 'completed'] } },
        select: PAYMENT_SELECT,
      });
      if (!fresh) return false;
      if (fresh.status === 'completed') {
        // Another process claimed it: it (or a later retry) finishes the confirmation.
        await this.finishPaidHold(fresh.reservation.id, now);
        return true;
      }
      current = fresh;
    }

    const { reservation } = current;
    const amount = Number(current.amount);
    this.eventEmitter.emit('lodging.reservation_payment.received', {
      store_id,
      reservation_payment_id: current.id,
      reservation_number: reservation.reservation_number,
      amount,
      customer_id: reservation.customer_id,
    } satisfies ReservationPaymentReceivedEvent);

    await this.finishConfirmation(current, { claimed: true, confirmReason: paidBy.confirmReason });
    return true;
  }

  /**
   * QUI-1063 (r2, P2-1) — the step after a payment is recorded: confirms the
   * still-tentative hold and emails the guest. Idempotent: `confirmHold`
   * moves the hold out of `tentative` atomically, so only one caller
   * confirms and emails.
   *
   * `claimed` (the caller just recorded the payment): when the hold is no
   * longer tentative its history says why — the desk confirmed it by hand
   * (the payment counts, the guest is emailed) or it was cancelled (refund
   * it). A retry (`claimed: false`) only finishes a hold that is still
   * tentative and does nothing otherwise.
   */
  private async finishConfirmation(
    payment: PendingWebPayment,
    options: { claimed: boolean; confirmReason: (paid: string) => string },
  ): Promise<void> {
    const store_id = this.requireStoreId();
    const { reservation } = payment;
    const amount = Number(payment.amount);
    const settings = await this.loadSettings(store_id);
    const paidText = formatMoney(amount, settings.currency);
    const confirmed = await this.reservations.confirmHold(reservation.id, options.confirmReason(paidText));
    if (!confirmed) {
      if (!options.claimed) return;
      const current = await this.prisma.lodging_reservations.findFirst({
        where: { id: reservation.id },
        select: { status: true },
      });
      // The desk may have confirmed the hold by hand: the stay stands and
      // the payment counts for it; only a cancelled one is owed back.
      const lost = !current || current.status === 'cancelled' || current.status === 'no_show';
      if (current) {
        await this.prisma.lodging_reservation_events.create({
          data: {
            store_id,
            reservation_id: reservation.id,
            from_status: current.status,
            to_status: current.status,
            reason: lost
              ? `Pago en línea recibido ${paidText} con la reserva ya cancelada o vencida: devuélvelo al huésped o crea la reserva de nuevo`
              : options.confirmReason(paidText),
            user_id: null,
          },
        });
      }
      if (lost) {
        this.logger.warn(`Payment ${payment.id} arrived for reservation ${reservation.id} no longer held`);
        return;
      }
    }
    await this.sendConfirmation(reservation.id, store_id, settings, amount);
  }

  /**
   * QUI-1063 (r2, P2-1) — a hold still `tentative` whose online payment is
   * already `completed` (its confirmation failed after the payment was
   * recorded): confirms it without recording the payment again. A payment
   * claimed in the last `SETTLE_RETRY_GRACE_MS` is left to its own process.
   * True when it confirmed the hold.
   */
  private async finishPaidHold(reservation_id: number, now: Date = new Date()): Promise<boolean> {
    const payment = await this.prisma.lodging_reservation_payments.findFirst({
      where: {
        reservation_id,
        status: { in: ['completed'] },
        paid_at: { lt: new Date(now.getTime() - SETTLE_RETRY_GRACE_MS) },
        reservation: { status: 'tentative' },
      },
      select: { ...PAYMENT_SELECT, method: true },
      orderBy: { id: 'desc' },
    });
    if (!payment) return false;
    const method = payment.method;
    await this.finishConfirmation(payment, {
      claimed: false,
      confirmReason: (paid) =>
        method === PAID_METHOD.transfer
          ? `Transferencia confirmada ${paid}`
          : `Pago en línea recibido ${paid}${method === PAID_METHOD.wompi ? ' (Wompi)' : method === PAID_METHOD.addi ? ' (Addi)' : ''}`,
    });
    return true;
  }

  // ----------------------------------------------------------------- expiry

  /**
   * Unpaid web holds whose time ran out free their nights. Returns how many.
   * A hold whose transfer receipt is under review never expires (QUI-1063):
   * the store confirms it (paid) or rejects it; a late rejection gives the
   * guest a short window to resend (QUI-1063c, `lodging-hold-resubmit.ts`)
   * and the hold is released only after it. A hold whose payment page is already
   * paid is never released either: its settlement is retried here
   * (`releaseWebHold` → `settlePaidRequest`), and a hold whose payment is
   * recorded but not yet confirmed is confirmed first (r2, `finishPaidHold`).
   * The count leaves those out.
   */
  async expireHolds(now: Date = new Date()): Promise<number> {
    // QUI-1063 (r2, P2-1) — paid holds whose confirmation failed: finish them, never release them.
    const paidHolds = await this.prisma.lodging_reservation_payments.findMany({
      where: {
        status: 'completed',
        paid_at: { lt: new Date(now.getTime() - SETTLE_RETRY_GRACE_MS) },
        reservation: { status: 'tentative' },
      },
      select: { reservation_id: true },
    });
    const reservationIds = [...new Set<number>(paidHolds.map((p) => Number(p.reservation_id)))];
    for (const reservation_id of reservationIds) {
      try {
        await this.finishPaidHold(reservation_id, now);
      } catch (err: unknown) {
        this.logger.error(
          `Finishing the paid hold ${reservation_id} failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    const inReview = await this.prisma.payment_requests.findMany({
      where: {
        store_id: this.requireStoreId(),
        purpose: { startsWith: LODGING_HOLD_PURPOSE_PREFIX },
        status: 'awaiting_confirmation',
      },
      select: { purpose: true },
    });
    const kept = inReview
      .map((r) => reservationIdFromLodgingPurpose(r.purpose))
      .filter((id): id is number => id != null);
    const cutoff = new Date(now.getTime() - HOLD_PAYMENT_GRACE_MS);
    const expired = await this.prisma.lodging_reservations.findMany({
      where: {
        status: 'tentative',
        hold_expires_at: { lt: cutoff },
        // A payment already confirmed wins over the clock.
        online_payments: { none: { status: 'completed' } },
        ...(kept.length > 0 ? { id: { notIn: kept } } : {}),
      },
      select: { id: true },
    });
    let released = 0;
    for (const { id } of expired) {
      // QUI-1063c (P3-1) — the deadline is checked again in the release's
      // transaction: a late rejection may have just extended it.
      if (await this.releaseWebHold(id, WEB_HOLD_EXPIRED_REASON, 'expired', cutoff)) released += 1;
    }
    return released;
  }

  /**
   * Cancels the hold (no penalty), its pending payment and its link. Its
   * payment page closes with it (`LodgingReservationsService.releaseHold`)
   * as `expired` — expiry or replacement by a new hold — so a Wompi payment
   * still in flight settles late and is flagged for refund; `cancelled` only
   * when the page never opened. A hold whose receipt is under review, or
   * whose page is already paid (settled here if the first try failed), is
   * kept (false).
   */
  private async releaseWebHold(
    reservation_id: number,
    reason: string,
    request_status: 'cancelled' | 'expired' = 'expired',
    expired_before?: Date,
  ): Promise<boolean> {
    if (await this.settlePaidRequest(reservation_id)) return false;
    const released = await this.reservations.releaseHold(reservation_id, reason, {
      request_status,
      ...(expired_before ? { expired_before } : {}),
    });
    if (!released) return false;
    const pending = await this.prisma.lodging_reservation_payments.findMany({
      where: { reservation_id, status: 'pending' },
      select: { id: true, payment_link_id: true },
    });
    if (pending.length === 0) return true;
    const now = new Date();
    await this.prisma.lodging_reservation_payments.updateMany({
      where: { id: { in: pending.map((p) => p.id) }, status: 'pending' },
      data: { status: 'cancelled', updated_at: now },
    });
    const linkIds = pending.map((p) => p.payment_link_id).filter((id): id is number => id != null);
    if (linkIds.length > 0) {
      // The Wompi link expires with the hold; this keeps the store's list honest.
      await this.prisma.payment_links.updateMany({
        where: { id: { in: linkIds }, status: 'active' },
        data: { status: 'cancelled', updated_at: now },
      });
    }
    return true;
  }

  /**
   * QUI-1063 (P2-4) — `payment_request.paid` is emitted once: when its
   * settlement failed, the reservation payment is still `pending` with the
   * money received. Settles it again (idempotent) and reports the hold as
   * paid (true) so it is never released. False when its page is not paid.
   * r2 (P2-1): when the payment was recorded but the confirmation failed,
   * only the confirmation is finished (`finishPaidHold`).
   */
  private async settlePaidRequest(reservation_id: number): Promise<boolean> {
    const store_id = this.requireStoreId();
    const request = await this.prisma.payment_requests.findFirst({
      where: { store_id, purpose: lodgingHoldPurpose(reservation_id), status: 'paid' },
      select: {
        id: true,
        purpose: true,
        amount: true,
        paid_at: true,
        payment_link_id: true,
        transfer_submitted_at: true,
        confirmed_by_user_id: true,
        payment_link: { select: { status: true, transaction_id: true, wompi_link_id: true } },
      },
      orderBy: { id: 'desc' },
    });
    if (!request) return false;
    const online = request.payment_link?.status === 'paid';
    const method: PaymentRequestPayMethod = online
      ? gatewayOfLink(request.payment_link)
      : request.transfer_submitted_at
        ? 'transfer'
        : 'manual';
    try {
      const settled = await this.completeRequestPayment({
        store_id,
        payment_request_id: request.id,
        purpose: request.purpose,
        amount: Number(request.amount),
        method,
        paid_at: request.paid_at ?? new Date(),
        confirmed_by_user_id: request.confirmed_by_user_id,
        ...(online
          ? { payment_link_id: request.payment_link_id, transaction_id: request.payment_link?.transaction_id ?? null }
          : {}),
      });
      // r2 (P2-1) — already recorded, but the hold is still tentative: only confirm it.
      if (!settled) await this.finishPaidHold(reservation_id);
    } catch (err: unknown) {
      this.logger.error(
        `Retrying the payment of reservation ${reservation_id} failed: ${err instanceof Error ? err.message : err}`,
      );
    }
    return true;
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Desk quote of one room of the type, priced with the default plan; a
   * type the plan does not price falls back to its base price. Null when
   * the type cannot be sold online (missing, inactive or too small).
   */
  private async quoteType(
    unit_type_id: number,
    dto: BookingSearchDto,
    plan_id: number | undefined,
    customer_id?: number,
  ) {
    const input = {
      unit_type_id,
      ...(customer_id ? { customer_id } : {}),
      arrival_date: dto.arrival_date,
      departure_date: dto.departure_date,
      adults: dto.adults,
      children: dto.children ?? 0,
    };
    try {
      return await this.reservations.quote({ ...input, rate_plan_id: plan_id });
    } catch (err: unknown) {
      const code = errorCode(err);
      if (plan_id != null && code === ErrorCodes.LODGING_RATE_PLAN_UNPRICED_001.code) {
        return this.reservations.quote(input);
      }
      if (
        code === ErrorCodes.LODGING_UNIT_TYPE_FIND_001.code ||
        code === ErrorCodes.LODGING_RESERVATION_TYPE_001.code ||
        code === ErrorCodes.LODGING_RESERVATION_CAPACITY_001.code
      ) {
        return null;
      }
      throw err;
    }
  }

  /** QUI-1063 — the store's payment page must be able to collect `amount` (Wompi or transfer). */
  private async assertPayableOnline(amount: number): Promise<void> {
    const methods = await listOnlinePageMethods(this.prisma, amount);
    // QUI-1406: with nothing else to pay with, Addi has to take this amount.
    const addiRefuses = async () => {
      const addi = this.moduleRef?.get(AddiPaymentsService, { strict: false });
      return !(await addi?.availability(this.requireStoreId(), amount))?.available;
    };
    if (!canCollectOnPage(methods) || (onlyAddiCollects(methods) && (await addiRefuses()))) {
      throw new VendixHttpException(ErrorCodes.LODGING_BOOKING_001, ONLINE_PAYMENT_UNAVAILABLE);
    }
  }

  private async defaultPlanId(): Promise<number | undefined> {
    const plan = await this.prisma.lodging_rate_plans.findFirst({
      where: { is_default: true, is_active: true },
      select: { id: true },
    });
    return plan?.id;
  }

  /** The traveler cannot book a night that already passed (store date). */
  private async assertNotPast(store_id: number, arrival_date: string): Promise<void> {
    const today = localDateString(new Date(), await resolveStoreTimezone(this.prisma, store_id));
    if (arrival_date < today) {
      throw new VendixHttpException(
        ErrorCodes.LODGING_BOOKING_001,
        'La llegada no puede ser una fecha pasada',
      );
    }
  }

  private async loadSettings(store_id: number): Promise<HotelSettings> {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    const settings = mergeStoreSettingsWithDefaults(row?.settings);
    const hospitality = (settings?.hospitality ?? {}) as {
      check_in_time?: string;
      check_out_time?: string;
      booking_hold_minutes?: number;
      rnt_number?: string;
    };
    return {
      check_in_time: hospitality.check_in_time || '15:00',
      check_out_time: hospitality.check_out_time || '12:00',
      hold_minutes: bookingHoldMinutes(hospitality.booking_hold_minutes),
      currency: settings?.general?.currency || 'COP',
      rnt_number: storeRnt(hospitality),
    };
  }

  /** QUI-1063c (P2-1) — only a hold still waiting for its payment is told to resend. */
  private async sendReceiptRejected(
    reservation_id: number,
    event: PaymentRequestRejectedEvent,
  ): Promise<void> {
    const reservation = await this.prisma.lodging_reservations.findFirst({
      where: { id: reservation_id, status: 'tentative' },
      select: {
        id: true,
        reservation_number: true,
        customer_id: true,
        customer: { select: { email: true, first_name: true } },
        store: { select: { name: true } },
      },
    });
    const to = reservation?.customer?.email;
    if (!reservation || !to) return;
    // QUI-1196: flow gate, then the store template (QUI-1131) or the fixed email.
    const outcome = await this.customerFlows.send({
      storeId: event.store_id,
      flow_key: 'lodging_receipt_rejected',
      recipient: { customer_id: reservation.customer_id, email: to },
      context: {
        customer_id: reservation.customer_id,
        lodging_reservation_id: reservation.id,
        extra: { booking: { number: reservation.reservation_number } },
      },
    });
    if (outcome && !outcome.send_default_email) return;
    const [timezone, domain] = await Promise.all([
      resolveStoreTimezone(this.prisma, event.store_id),
      findGuestDomain(this.prisma, event.store_id),
    ]);
    const message = receiptRejectedEmail({
      guest_name: reservation.customer?.first_name?.trim() || 'huésped',
      store_name: reservation.store?.name ?? 'el hotel',
      reservation_number: reservation.reservation_number,
      reason: event.rejection_reason,
      deadline: event.expires_at ? formatHoldDeadline(new Date(event.expires_at), timezone) : null,
      status_url: domain
        ? `${guestBaseUrl(domain.hostname)}/${RESERVATION_STATUS_PATH}/${reservation.id}`
        : null,
    });
    const result = await this.email.sendEmail(to, message.subject, message.html, message.text, undefined, {
      outbound_log: {
        store_id: event.store_id,
        origin: 'notification',
        origin_key: 'lodging_receipt_rejected',
        ...(reservation.customer_id ? { customer_id: reservation.customer_id } : {}),
      },
    });
    if (!result.success) {
      this.logger.error(`Rejected-receipt email of reservation ${reservation_id} not sent: ${result.error}`);
    }
  }

  /** Never throws: a failed email must not undo a confirmed payment. */
  private async sendConfirmation(
    reservation_id: number,
    store_id: number,
    settings: HotelSettings,
    paid: number,
  ): Promise<void> {
    try {
      const reservation = await this.prisma.lodging_reservations.findFirst({
        where: { id: reservation_id },
        select: {
          reservation_number: true,
          arrival_date: true,
          departure_date: true,
          total_amount: true,
          customer_id: true,
          customer: { select: { email: true, first_name: true } },
          store: { select: { name: true } },
          rooms: {
            where: { cancelled_at: null },
            select: {
              adults: true,
              children: true,
              cancellation_policy_snapshot: true,
              unit_type: { select: { name: true } },
            },
            orderBy: { id: 'asc' },
          },
        },
      });
      const to = reservation?.customer.email;
      if (!reservation || !to) return;
      const arrival = reservation.arrival_date.toISOString().slice(0, 10);
      const departure = reservation.departure_date.toISOString().slice(0, 10);
      // QUI-1196: flow gate, then the store template (QUI-1131) or the fixed email.
      const outcome = await this.customerFlows.send({
        storeId: store_id,
        flow_key: 'lodging_booking_confirmation',
        recipient: { customer_id: reservation.customer_id, email: to },
        context: {
          customer_id: reservation.customer_id,
          lodging_reservation_id: reservation_id,
          extra: {
            booking: {
              number: reservation.reservation_number,
              service: reservation.rooms.map((r) => r.unit_type.name).join(', '),
              date: arrival,
            },
          },
        },
      });
      if (outcome && !outcome.send_default_email) return;
      const total = Number(reservation.total_amount);
      const room = reservation.rooms[0];
      const message = bookingConfirmationEmail({
        guest_name: reservation.customer.first_name?.trim() || 'Hola',
        store_name: reservation.store?.name ?? 'el hotel',
        reservation_number: reservation.reservation_number,
        arrival_date: arrival,
        departure_date: departure,
        nights: stayNights(arrival, departure).length,
        room_type: reservation.rooms.map((r) => r.unit_type.name).join(', '),
        adults: room?.adults ?? 1,
        children: room?.children ?? 0,
        total: formatMoney(total, settings.currency),
        paid: formatMoney(paid, settings.currency),
        balance: formatMoney(Math.max(0, total - paid), settings.currency),
        check_in_time: settings.check_in_time,
        check_out_time: settings.check_out_time,
        policy: policyText(asPolicySnapshot(room?.cancellation_policy_snapshot)),
        rnt_number: settings.rnt_number,
      });
      const result = await this.email.sendEmail(to, message.subject, message.html, message.text, undefined, {
        outbound_log: {
          store_id,
          origin: 'notification',
          origin_key: 'lodging_booking_confirmation',
          ...(reservation.customer_id ? { customer_id: reservation.customer_id } : {}),
        },
      });
      if (!result.success) {
        this.logger.error(`Booking confirmation for reservation ${reservation_id} not sent: ${result.error}`);
      }
    } catch (err: unknown) {
      this.logger.error(
        `Booking confirmation for reservation ${reservation_id} (store ${store_id}) failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private requireStoreId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store_id;
  }
}

const PAYMENT_SELECT = {
  id: true,
  status: true,
  amount: true,
  reservation: { select: { id: true, reservation_number: true, customer_id: true } },
} satisfies Prisma.lodging_reservation_paymentsSelect;

type PendingWebPayment = Prisma.lodging_reservation_paymentsGetPayload<{ select: typeof PAYMENT_SELECT }>;

/** Storefront route of the traveler's reservation status (storefront and Booking page). */
export const RESERVATION_STATUS_PATH = 'hotel/reserva';

/** Storefront route of the payment page, same as the service bookings. */
function paymentPath(publicToken: string): string {
  return `/pagar/${publicToken}`;
}

function errorCode(err: unknown): string | undefined {
  if (!(err instanceof HttpException)) return undefined;
  const code = (err as { errorCode?: unknown }).errorCode;
  return typeof code === 'string' ? code : undefined;
}

function formatMoney(amount: number, currency: string): string {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(amount);
}
