import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, booking_status_enum } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { ServiceDepositsService } from '../service-deposits/service-deposits.service';
import type { ServiceDepositPaymentReceived } from '../service-deposits/service-deposits.service';
import { toCents } from '../service-deposits/utils/service-deposit-math';
import { publicPaymentUrl, resolveStorePublicOrigin } from '../../../common/utils/store-public-origin.util';
import { PaymentRequestsService, gatewayOfLink } from '../payment-requests/payment-requests.service';
import type { PaymentRequestPaidEvent } from '../payment-requests/payment-requests.service';
import { PaymentLinksService } from '../payment-links/payment-links.service';
import { ShippingTaxService } from '../shipping/services/shipping-tax.service';
import { SettingsService } from '../settings/settings.service';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { RentalPrepayService, prepayCancelReason } from './rental-prepay/rental-prepay.service';
import { resolveEffectiveRefundChannel } from '../orders/order-flow/services/refund-channel.util';
import { buildPaymentReceivedEvents } from '../payments/utils/payment-received-event.util';
import { buildOrderSaleTaxPayload } from '../payments/utils/order-sale-tax-payload.util';
import {
  buildSessionTaxedLine,
  writeSessionOrderTotals,
} from '../service-sessions/utils/session-order-lines.util';
import type { BookingDepositDto, DepositDecisionDto } from './dto';
import { withStationTerms } from '../service-stations/booking-offer/booking-offer.util';
import { releasePlanSeatsForBookingInTx } from './service-plans/service-plan-seats.util';
import { BOOKING_ORDER_PAID_SELECT, bookingOrderPaid } from './booking-order-paid.util';
import {
  formatMoneyEs,
  STATION_CHARGE_SELECT,
  stationBookingCharge,
  stationDepositMinimumCents,
  stationDepositTerms,
  type StationDepositTerms,
  type StationBookingCharge,
} from '../service-stations/station-booking-charge.util';

type Tx = Prisma.TransactionClient;

/** Name of the fixed invoice line that keeps a retained deposit (D12, A2). */
export const RESERVATION_FEE_LINE_NAME = 'Gastos de reserva';
export const RESERVATION_FEE_LINE_KIND = 'reservation_fee';

/**
 * Paquete estaciones: amount a late cancellation retains of `heldAmount` under the station rule.
 * `all` (default, previous behavior) retains everything; `percent` that share (half-up to cents);
 * `amount` that value. Never more than what is held.
 */
export function lateCancelRetention(
  station: { cancel_retention_mode?: string | null; cancel_retention_value?: Prisma.Decimal | number | string | null } | null | undefined,
  heldAmount: number,
): number {
  const held = Math.max(0, Math.round(heldAmount * 100));
  const value = station?.cancel_retention_value == null ? null : Number(station.cancel_retention_value);
  let cents = held;
  if (station?.cancel_retention_mode === 'percent' && value != null) cents = Math.round((held * value) / 100);
  else if (station?.cancel_retention_mode === 'amount' && value != null) cents = Math.round(value * 100);
  return Math.min(held, Math.max(0, cents)) / 100;
}
const PAYMENT_REQUEST_PURPOSE = 'service_deposit';
/** Statuses that still allow a deposit decision. */
const DECIDABLE_STATUSES: string[] = ['pending', 'confirmed', 'arriving', 'attending'];

export interface BookingDepositBlock {
  required: number | null;
  received: number;
  balance: number;
  pending_request: {
    payment_request_id: number;
    amount: number;
    status: string;
    expires_at: Date | null;
  } | null;
  decision_due_at: Date | null;
  /** S4: `order` = the money was paid on the booking order (rental charge); absent = consumable deposit. */
  source?: 'order';
  /** QUI-1283: station rules the detail needs to explain the deposit; absent when the station asks none. */
  terms?: StationDepositTerms & { policy: 'optional' | 'required' };
}

/**
 * Deposit side of a station booking: taking it (desk or payment link), holding
 * the slot while it is unpaid, deciding what happens with it (retain, refund,
 * credit) and showing it on the booking detail. It never calls back into
 * `ReservationsService` (that one depends on this service).
 *
 * Nothing here charges or closes anything on its own (D4): every money movement
 * is an explicit action of the administrator.
 */
/** Who cancels a booking: staff decides what happens with collected money; a customer cannot (D7). */
export type BookingCancelActor = 'staff' | 'customer';

/** Avisos de `cancelOrder` (p. ej. la pasarela no devolvió el dinero). */
const orderCancelWarnings = (cancelled: unknown): string[] =>
  (cancelled as { warnings?: string[] } | null | undefined)?.warnings ?? [];

@Injectable()
export class ReservationDepositsService {
  private readonly logger = new Logger(ReservationDepositsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly deposits: ServiceDepositsService,
    private readonly paymentRequests: PaymentRequestsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly moduleRef: ModuleRef,
    private readonly allocationCoordinator: ServiceAllocationCoordinator,
  ) {}

  // ---------------------------------------------------------------- helpers

  /** Lazy lookup: these services live in modules that must not be imported here (DI cycles). */
  private lazy<T>(token: new (...args: never[]) => T): T | null {
    try {
      return this.moduleRef.get(token, { strict: false });
    } catch {
      return null;
    }
  }

  /**
   * Single cash gate (S14) for every money movement a staff member makes on a booking: when the cash register
   * is mandatory the acting user needs an open session (CASH_SESSION_REQUIRED_001). Creating a booking or
   * adding products never calls it.
   */
  async assertCashGate(): Promise<void> {
    const sessions = this.lazy(SessionsService);
    if (!sessions) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    await sessions.assertSessionForSales(RequestContextService.getUserId() ?? undefined);
  }

  paymentPath(publicToken: string): string {
    return `/pagar/${publicToken}`;
  }

  /** Absolute payment page on the store's public domain (null without one): what the admin shares. */
  async paymentUrl(storeId: number, publicToken: string): Promise<string | null> {
    return publicPaymentUrl(await resolveStorePublicOrigin(this.prisma, storeId), this.paymentPath(publicToken));
  }

  private requireStoreId(): number {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store_id;
  }

  /** The station that holds (or held) the booking and its deposit rules. */
  async stationRulesOfBooking(client: Pick<Tx, 'service_allocations'>, storeId: number, bookingId: number) {
    const allocation = await client.service_allocations.findFirst({
      where: { store_id: storeId, booking_id: bookingId },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        state: true,
        start_at: true,
        expires_at: true,
        station_terms: true,
        station: {
          select: {
            id: true,
            deposit_policy: true,
            deposit_amount: true,
            hold_minutes: true,
            cancel_refund_hours: true,
            leftover_policy: true,
            accumulates_consumption: true,
            reservation_fee_tax_category_id: true,
            // QUI-1166: the charge rule reads the "cobro para reservar" too.
            booking_prepay_mode: true,
            booking_prepay_percent: true,
            booking_prepay_amount: true,
            // Paquete estaciones: deposit minimum by percent and partial late-cancel retention.
            deposit_amount_mode: true,
            deposit_percent: true,
            cancel_retention_mode: true,
            cancel_retention_value: true,
          },
        },
      },
    });
    if (!allocation) return null;
    // QUI-1413: the booking keeps the rules it was made with, even if the station changed them later.
    const { station_terms, ...rest } = allocation;
    return rest.station ? { ...rest, station: withStationTerms(rest.station, station_terms) } : rest;
  }

  /** Admin alert, best effort: a notification must never break the money flow. */
  private async alertAdmin(storeId: number, type: string, title: string, body: string, data: Record<string, unknown>) {
    try {
      const notifications = this.lazy(NotificationsService);
      await notifications?.createAndBroadcast(storeId, type, title, body, data);
    } catch (err: unknown) {
      this.logger.warn(`Admin alert not sent: ${err instanceof Error ? err.message : err}`);
    }
  }

  // ------------------------------------------------------------ read model

  /** Announces the desk deposit received; call it after the booking transaction committed. */
  announceDeposit(started: { event: Parameters<ServiceDepositsService['announceReceived']>[0] } | null | undefined): void {
    if (started) this.deposits.announceReceived(started.event);
  }

  /** `deposit` block of the booking detail; null when the booking never had one. */
  async summary(bookingId: number, decisionDueAt: Date | null): Promise<BookingDepositBlock | null> {
    const store_id = this.requireStoreId();
    const [rows, allocation] = await Promise.all([
      this.prisma.service_deposits.findMany({
        where: { store_id, booking_id: bookingId, kind: 'received', status: 'pending' },
        select: { amount: true, payment_request_id: true },
      }),
      this.stationRulesOfBooking(this.prisma, store_id, bookingId),
    ]);
    const balance = await this.deposits.balanceOf({ bookingId });
    const policy = allocation?.station.deposit_policy ?? 'none';
    const pendingRow = rows.find((row) => row.payment_request_id != null) ?? null;
    if (policy === 'none' && balance.received === 0 && !pendingRow) return null;
    // QUI-1166: with a rental price the deposit is the minimum payment of the rental (the `prepay` block);
    // there is no consumable deposit to show unless one was already taken (bookings made before the rule).
    if (balance.received === 0 && !pendingRow && (await this.chargeOf(store_id, bookingId, allocation?.station ?? null)).mode === 'rental') {
      // S4: a no-show whose money was paid on the booking order shows it here, so the decision is guided too.
      const onOrder = decisionDueAt ? await this.lazy(RentalPrepayService)?.receivedCharge(store_id, bookingId) : null;
      if (!onOrder || onOrder.orderState === 'cancelled') return null;
      const paid = onOrder.receivedCents / 100;
      return { required: null, received: paid, balance: paid, pending_request: null, decision_due_at: decisionDueAt, source: 'order' };
    }
    const request = pendingRow?.payment_request_id
      ? await this.prisma.payment_requests.findFirst({
          where: { id: pendingRow.payment_request_id },
          select: { id: true, status: true, expires_at: true },
        })
      : null;
    return {
      required: policy !== 'none' ? await this.requiredDepositOf(store_id, bookingId, allocation?.station ?? null) : null,
      received: balance.received,
      balance: balance.balance,
      pending_request:
        pendingRow && request
          ? {
              payment_request_id: request.id,
              amount: Number(pendingRow.amount),
              status: request.status,
              expires_at: request.expires_at,
            }
          : null,
      decision_due_at: decisionDueAt,
      ...(policy !== 'none' ? { terms: { policy, ...stationDepositTerms(allocation?.station) } } : {}),
    };
  }

  // ------------------------------------------------ charge to reserve

  /**
   * Paquete estaciones: least consumable deposit the booking asks (fixed, or a percent of its frozen quote).
   * Null when the station sets no minimum (no fixed amount and nothing to take a percent of).
   */
  private async requiredDepositOf(
    storeId: number,
    bookingId: number,
    station: Parameters<typeof stationDepositMinimumCents>[0],
  ): Promise<number | null> {
    if (!station) return null;
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id: storeId },
      select: { quoted_amount: true },
    });
    const cents = stationDepositMinimumCents(station, booking?.quoted_amount ?? null);
    return cents > 0 || station.deposit_amount != null ? cents / 100 : null;
  }

  /** QUI-1166: the station rule applied to the booking's frozen quote. */
  private async chargeOf(
    storeId: number,
    bookingId: number,
    station: Parameters<typeof stationBookingCharge>[0],
  ): Promise<StationBookingCharge> {
    if (!station) return stationBookingCharge(null, null);
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id: storeId },
      select: { quoted_amount: true },
    });
    return stationBookingCharge(station, booking?.quoted_amount ?? null);
  }

  /**
   * QUI-1166: what the station asks this booking to have paid to be reserved and how much is in. `rental`
   * counts the payments of the booking's order; `consumable` the deposit received. A consumable deposit taken
   * before the rule (a rental station) still counts, so those bookings keep working.
   */
  async chargeStatus(bookingId: number): Promise<StationBookingCharge & { paid_cents: number; met: boolean }> {
    const storeId = this.requireStoreId();
    const allocation = await this.stationRulesOfBooking(this.prisma, storeId, bookingId);
    const charge = await this.chargeOf(storeId, bookingId, allocation?.station ?? null);
    if (charge.mode === 'none') return { ...charge, paid_cents: 0, met: true };
    const deposit = await this.deposits.balanceOf({ bookingId });
    let paidCents = toCents(deposit.received);
    if (charge.mode === 'rental') {
      const booking = await this.prisma.bookings.findFirst({ where: { id: bookingId, store_id: storeId }, select: { order_id: true } });
      const order = booking?.order_id != null
        ? await this.prisma.orders.findFirst({
            where: { id: booking.order_id, store_id: storeId },
            select: { state: true, ...BOOKING_ORDER_PAID_SELECT },
          })
        : null;
      if (order && order.state !== 'cancelled') paidCents += bookingOrderPaid(order).minimumCents;
    }
    return { ...charge, paid_cents: paidCents, met: paidCents >= charge.min_cents };
  }

  /** QUI-1166: «Confirmar» and «Iniciar» never reserve a station booking without its deposit. */
  async assertChargeMet(bookingId: number, action: 'confirmar' | 'iniciar'): Promise<void> {
    const status = await this.chargeStatus(bookingId);
    if (status.met) return;
    const missing = formatMoneyEs(status.min_cents - status.paid_cents);
    throw new VendixHttpException(
      ErrorCodes.STATION_BOOKING_021,
      status.mode === 'rental'
        ? `Esta estación exige un anticipo de ${formatMoneyEs(status.min_cents)} del alquiler. Falta ${missing}: regístralo con «Registrar pago» antes de ${action}.`
        : `Esta estación exige un anticipo de ${formatMoneyEs(status.min_cents)}. Falta ${missing}: regístralo con «Registrar anticipo» antes de ${action}.`,
    );
  }

  /**
   * QUI-1166 «Registrar anticipo»: the consumable deposit of a booking ($0 rental) received at the desk after it
   * was created (the customer did not pay the link, or pays on arrival). Same ledger as the desk deposit of
   * the booking form: wallet credit + 2805. Cancels the open link, and once the minimum is in the pending
   * booking and its held slot are confirmed.
   */
  async receiveInPerson(
    bookingId: number,
    dto: { amount: number; method?: string; store_payment_method_id?: number; bank_account_id?: number; request_id: string },
  ): Promise<BookingDepositBlock | null> {
    const storeId = this.requireStoreId();
    const userId = RequestContextService.getUserId() ?? null;
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id: storeId },
      select: { id: true, status: true, customer_id: true },
    });
    if (!booking) throw new VendixHttpException(ErrorCodes.RENTAL_PREPAY_005);
    if (!['pending', 'confirmed', 'arriving', 'attending'].includes(booking.status)) {
      throw new VendixHttpException(ErrorCodes.RENTAL_PREPAY_004);
    }
    if (!booking.customer_id) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_008);
    const status = await this.chargeStatus(bookingId);
    if (status.mode !== 'consumable') {
      throw new VendixHttpException(
        ErrorCodes.STATION_BOOKING_002,
        status.mode === 'rental'
          ? 'En esta estación el anticipo es el pago mínimo del alquiler: regístralo con «Registrar pago».'
          : 'Esta estación no exige anticipo.',
      );
    }
    const missingCents = Math.max(0, status.min_cents - status.paid_cents);
    if (toCents(dto.amount) < missingCents) {
      throw new VendixHttpException(
        ErrorCodes.STATION_BOOKING_003,
        `El anticipo mínimo que falta es ${formatMoneyEs(missingCents)}.`,
      );
    }
    await this.assertCashGate();
    const received = await this.prisma.$transaction(async (tx) => {
      await this.cancelPendingInTx(tx, storeId, bookingId);
      const done = await this.deposits.receiveInTx(tx, {
        store_id: storeId,
        customer_id: booking.customer_id,
        booking_id: bookingId,
        amount: dto.amount,
        method: dto.method ?? 'cash',
        store_payment_method_id: dto.store_payment_method_id ?? null,
        bank_account_id: dto.bank_account_id ?? null,
        in_person_only: true,
        request_id: dto.request_id,
        user_id: userId,
      });
      // The minimum is in: the pending booking and the slot held for its payment are reserved.
      await tx.service_allocations.updateMany({
        where: { store_id: storeId, booking_id: bookingId, state: { in: ['held', 'payment_pending'] } },
        data: { state: 'confirmed', expires_at: null, updated_at: new Date() },
      });
      await tx.bookings.updateMany({
        where: { id: bookingId, store_id: storeId, status: 'pending' },
        data: { status: booking_status_enum.confirmed, expires_at: null, updated_at: new Date() },
      });
      return done;
    });
    this.announceDeposit(received.event ? { event: received.event } : null);
    const detail = await this.prisma.bookings.findFirst({ where: { id: bookingId }, select: { deposit_decision_due_at: true } });
    return this.summary(bookingId, detail?.deposit_decision_due_at ?? null);
  }

  // ------------------------------------------------- take it with a booking

  /**
   * Inside the booking transaction, after the slot was allocated: validates the
   * station rules against `deposit` and takes it. Returns what the caller emits
   * or answers after commit, or null when the booking carries no deposit.
   */
  async startInTx(
    tx: Tx,
    args: {
      storeId: number;
      bookingId: number;
      customerId: number | null | undefined;
      stationId: number;
      deposit?: BookingDepositDto | null;
      userId: number | null;
      /** False for a booking created by a POS sale: the deposit must not become a payment of that sale. */
      attachToOrder?: boolean;
    },
  ): Promise<{
    mode: 'desk' | 'link';
    publicToken: string | null;
    event: Parameters<ServiceDepositsService['announceReceived']>[0];
  } | null> {
    const station = await tx.service_stations.findFirst({
      where: { id: args.stationId, store_id: args.storeId },
      select: { ...STATION_CHARGE_SELECT, hold_minutes: true, name: true },
    });
    const policy = station?.deposit_policy ?? 'none';
    const deposit = args.deposit;
    // QUI-1166: with a rental price the deposit is the minimum payment of the rental, collected on the booking's
    // order ("Cobrar ahora" / "Enviar enlace" of the charge to reserve). Without it the booking stays pending:
    // it cannot be confirmed nor started (STATION_BOOKING_021).
    const quoted = await tx.bookings.findFirst({ where: { id: args.bookingId }, select: { quoted_amount: true } });
    if (stationBookingCharge(station, quoted?.quoted_amount ?? null).mode === 'rental') {
      if (deposit) {
        throw new VendixHttpException(
          ErrorCodes.STATION_BOOKING_022,
          'En esta estación el anticipo es el pago mínimo del alquiler: regístralo con «Cobrar ahora» o «Enviar enlace».',
        );
      }
      return null;
    }
    if (!deposit) {
      if (policy === 'required') throw new VendixHttpException(ErrorCodes.STATION_BOOKING_001);
      return null;
    }
    if (policy === 'none') throw new VendixHttpException(ErrorCodes.STATION_BOOKING_002);
    if (!args.customerId) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_008);
    // The configured value is the MINIMUM: a fixed amount or a percent of the booking quote (paquete estaciones).
    if (toCents(deposit.amount) < stationDepositMinimumCents(station, quoted?.quoted_amount ?? null)) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_003);
    }

    if (deposit.mode === 'desk') {
      const received = await this.deposits.receiveInTx(tx, {
        store_id: args.storeId,
        customer_id: args.customerId,
        booking_id: args.bookingId,
        amount: deposit.amount,
        method: deposit.method ?? 'cash',
        store_payment_method_id: deposit.store_payment_method_id ?? null,
        bank_account_id: deposit.bank_account_id ?? null,
        // POS sale: the deposit is its own charge, never a payment of the sale order the booking hangs from.
        attach_to_order: args.attachToOrder ?? true,
        // A desk deposit is taken in person on every channel (D3): never a gateway, link or cash-on-delivery method.
        in_person_only: true,
        request_id: deposit.request_id,
        user_id: args.userId,
      });
      // The money is in: the booking is reserved right away.
      await tx.bookings.update({
        where: { id: args.bookingId },
        data: { status: booking_status_enum.confirmed, updated_at: new Date() },
      });
      return { mode: 'desk', publicToken: null, event: received.event };
    }

    const link = await this.openLinkInTx(tx, {
      storeId: args.storeId,
      bookingId: args.bookingId,
      customerId: args.customerId,
      amount: deposit.amount,
      method: deposit.method ?? 'wompi',
      storePaymentMethodId: deposit.store_payment_method_id ?? null,
      requestId: deposit.request_id,
      holdMinutes: station?.hold_minutes ?? 30,
      description: `Anticipo de reserva en ${station?.name ?? 'la estación'}`,
      userId: args.userId,
    });
    return { mode: 'link', publicToken: link.publicToken, event: null };
  }

  /**
   * Holds the slot as `payment_pending` until `now + hold_minutes` (D11) and
   * opens the payment request plus its pending ledger row.
   */
  async openLinkInTx(
    tx: Tx,
    args: {
      storeId: number;
      bookingId: number;
      customerId: number;
      amount: number;
      method: string;
      storePaymentMethodId: number | null;
      requestId: string;
      holdMinutes: number;
      description: string;
      userId: number | null;
    },
  ): Promise<{ publicToken: string; paymentRequestId: number; expiresAt: Date }> {
    // A key already used by another booking is rejected before any write or payment request (M-2a).
    await this.deposits.assertRequestFreeInTx(tx, {
      store_id: args.storeId,
      request_id: args.requestId,
      booking_id: args.bookingId,
    });
    const expiresAt = new Date(Date.now() + args.holdMinutes * 60_000);
    await tx.service_allocations.updateMany({
      where: { store_id: args.storeId, booking_id: args.bookingId, state: { in: ['held', 'confirmed'] } },
      data: { state: 'payment_pending', expires_at: expiresAt, updated_at: new Date() },
    });
    await tx.bookings.update({
      where: { id: args.bookingId },
      data: { expires_at: expiresAt, updated_at: new Date() },
    });
    const { request, publicToken } = await this.paymentRequests.createInTx(tx, {
      purpose: PAYMENT_REQUEST_PURPOSE,
      amount: args.amount,
      description: args.description,
      expires_at: expiresAt,
      created_by_user_id: args.userId,
    });
    await this.deposits.createPendingInTx(tx, {
      store_id: args.storeId,
      customer_id: args.customerId,
      booking_id: args.bookingId,
      amount: args.amount,
      method: args.method,
      store_payment_method_id: args.storePaymentMethodId,
      payment_request_id: request.id,
      request_id: args.requestId,
      user_id: args.userId,
    });
    return { publicToken, paymentRequestId: request.id, expiresAt };
  }

  /**
   * Ecommerce hold of a station that requires a deposit (S3, A12): the slot is
   * held as `payment_pending` and a payment request opens. Null when the
   * station asks for no mandatory deposit (the plain hold applies).
   */
  async startHoldInTx(
    tx: Tx,
    args: { storeId: number; bookingId: number; customerId: number; stationId: number; userId: number | null },
  ): Promise<{ publicToken: string; expiresAt: Date; amount: number } | null> {
    const station = await tx.service_stations.findFirst({
      where: { id: args.stationId, store_id: args.storeId },
      select: { ...STATION_CHARGE_SELECT, hold_minutes: true, name: true },
    });
    if (station?.deposit_policy !== 'required') return null;
    // Paquete estaciones: the minimum, fixed or a percent of the booking quote; nothing to collect → plain hold.
    const booking = await tx.bookings.findFirst({ where: { id: args.bookingId, store_id: args.storeId }, select: { quoted_amount: true } });
    const minimumCents = stationDepositMinimumCents(station, booking?.quoted_amount ?? null);
    if (minimumCents <= 0) return null;
    const amount = minimumCents / 100;
    const link = await this.openLinkInTx(tx, {
      storeId: args.storeId,
      bookingId: args.bookingId,
      customerId: args.customerId,
      amount,
      method: 'wompi',
      storePaymentMethodId: null,
      requestId: `hold:${args.bookingId}`,
      holdMinutes: station.hold_minutes ?? 30,
      description: `Anticipo de reserva en ${station.name}`,
      userId: args.userId,
    });
    return { publicToken: link.publicToken, expiresAt: link.expiresAt, amount };
  }

  /** New public link of a booking whose deposit request is still pending. */
  async rotateLink(bookingId: number): Promise<{ payment_path: string; payment_url: string | null; payment_request_id: number }> {
    const store_id = this.requireStoreId();
    const pending = await this.prisma.service_deposits.findFirst({
      where: { store_id, booking_id: bookingId, kind: 'received', status: 'pending', payment_request_id: { not: null } },
      select: { payment_request_id: true },
    });
    if (!pending?.payment_request_id) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_007);
    const requestId = pending.payment_request_id;
    const { publicToken } = await this.prisma.$transaction((tx) => this.paymentRequests.rotateTokenInTx(tx, requestId));
    return {
      payment_path: this.paymentPath(publicToken),
      payment_url: await this.paymentUrl(store_id, publicToken),
      payment_request_id: requestId,
    };
  }

  // ------------------------------------------------------------ payment paid

  /**
   * `payment_request.paid` of a booking deposit: claims the pending ledger row,
   * credits the wallet, confirms the booking and its allocation. A payment that
   * arrives after the hold was released (late Wompi, A9) tries to take the same
   * slot back in its own transaction; if that fails the money stays as wallet
   * credit and the administrator is told.
   */
  async settlePaidRequest(event: PaymentRequestPaidEvent): Promise<void> {
    const storeId = event.store_id;
    const row = await this.prisma.service_deposits.findFirst({
      where: { store_id: storeId, payment_request_id: event.payment_request_id, kind: 'received' },
      select: { id: true, status: true, booking_id: true, customer_id: true },
    });
    if (!row?.booking_id) return; // another consumer's request
    const bookingId = row.booking_id;
    const method = event.method === 'wompi' || event.method === 'addi' ? event.method : event.method === 'transfer' ? 'bank_transfer' : 'cash';

    const outcome = await this.prisma.$transaction(async (tx) => {
      const booking = await tx.bookings.findFirst({
        where: { id: bookingId, store_id: storeId },
        select: { id: true, status: true },
      });
      const allocation = await this.stationRulesOfBooking(tx, storeId, bookingId);
      if (!booking) return null;
      const holdAlive =
        booking.status !== 'cancelled' &&
        !!allocation &&
        ['payment_pending', 'confirmed'].includes(allocation.state);

      // A released hold cancelled the row: the money still arrived, so revive it to complete it.
      await tx.service_deposits.updateMany({
        where: { id: row.id, status: 'cancelled' },
        data: { status: 'pending', updated_at: new Date() },
      });
      await tx.service_deposits.updateMany({
        where: { id: row.id, status: 'pending' },
        data: { method, updated_at: new Date() },
      });
      const completed = await this.deposits.completePendingInTx(tx, {
        deposit_id: row.id,
        store_id: storeId,
        user_id: event.confirmed_by_user_id ?? null,
      });
      if (!completed.claimed) return { claimed: false as const, holdAlive, event: null };

      if (holdAlive) {
        await tx.service_allocations.updateMany({
          where: { store_id: storeId, booking_id: bookingId, state: 'payment_pending' },
          data: { state: 'confirmed', expires_at: null, updated_at: new Date() },
        });
        await tx.bookings.updateMany({
          where: { id: bookingId, status: 'pending' },
          data: { status: booking_status_enum.confirmed, expires_at: null, updated_at: new Date() },
        });
      }
      return { claimed: true as const, holdAlive, event: completed.event };
    });

    if (!outcome?.claimed) return;
    this.deposits.announceReceived(outcome.event);
    if (outcome.holdAlive) {
      this.eventEmitter.emit('booking.deposit_paid', { store_id: storeId, booking_id: bookingId });
      return;
    }
    await this.retakeSlotAfterLatePayment(storeId, bookingId);
  }

  /** Late payment: same slot again, in its own transaction (a failed statement aborts a shared one). */
  private async retakeSlotAfterLatePayment(storeId: number, bookingId: number): Promise<void> {
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id: storeId },
      select: {
        id: true,
        booking_number: true,
        product_id: true,
        product_variant_id: true,
        provider_id: true,
        date: true,
        end_date: true,
        start_time: true,
        end_time: true,
        is_open_ended: true,
      },
    });
    const previous = await this.stationRulesOfBooking(this.prisma, storeId, bookingId);
    let retaken = false;
    if (booking && previous) {
      try {
        await this.prisma.$transaction(async (tx) => {
          await this.allocationCoordinator.allocateBooking(tx, {
            storeId,
            bookingId,
            productId: booking.product_id,
            productVariantId: booking.product_variant_id,
            stationId: previous.station.id,
            providerId: booking.provider_id,
            date: booking.date.toISOString().slice(0, 10),
            startTime: booking.start_time,
            endTime: booking.is_open_ended ? undefined : booking.end_time,
            endDate: booking.end_date ? booking.end_date.toISOString().slice(0, 10) : null,
            isOpenEnded: booking.is_open_ended,
            state: 'confirmed',
            excludeBookingId: bookingId,
          });
          await tx.bookings.update({
            where: { id: bookingId },
            data: { status: booking_status_enum.confirmed, expires_at: null, updated_at: new Date() },
          });
        });
        retaken = true;
      } catch (err: unknown) {
        this.logger.warn(
          `Late deposit of booking ${bookingId}: slot not available again (${err instanceof Error ? err.message : err})`,
        );
      }
    }
    await this.alertAdmin(
      storeId,
      'payment_received',
      retaken ? 'Anticipo recibido fuera de plazo' : 'Anticipo recibido, el horario ya no está libre',
      retaken
        ? `La reserva ${booking?.booking_number ?? bookingId} recuperó su horario con el pago tardío.`
        : `El cliente pagó el anticipo de la reserva ${booking?.booking_number ?? bookingId} después de vencer el apartado y el horario ya no está disponible. El dinero quedó como saldo a favor del cliente.`,
      { booking_id: bookingId, retaken, flow_variant: 'late_payment' },
    );
  }

  // ------------------------------------------------------------- hold expiry

  /**
   * Releases the unpaid holds past `expires_at`: cancels the booking, the
   * pending ledger rows and the payment requests. A request awaiting the
   * administrator's confirmation of a receipt is left alone (A9).
   */
  async expireOverdueHolds(now = new Date()): Promise<number> {
    const store_id = this.requireStoreId();
    const rows = await this.prisma.service_deposits.findMany({
      where: {
        store_id,
        kind: 'received',
        status: 'pending',
        booking_id: { not: null },
        payment_request_id: { not: null },
        booking: { status: 'pending', expires_at: { lt: now } },
      },
      select: { id: true, booking_id: true, payment_request_id: true },
      take: 100,
    });
    let released = 0;
    for (const row of rows) {
      const request = await this.prisma.payment_requests.findFirst({
        where: { id: row.payment_request_id! },
        select: {
          id: true,
          status: true,
          payment_link_id: true,
          payment_link: { select: { wompi_link_id: true } },
          purpose: true,
          amount: true,
          paid_at: true,
          transfer_submitted_at: true,
          confirmed_by_user_id: true,
        },
      });
      if (!request || request.status === 'awaiting_confirmation') continue;
      if (request.status === 'paid') {
        // The money arrived but its settlement failed (the paid listener only logs it):
        // settle it again on every tick, never cancel a booking the customer paid (A9).
        await this.retrySettlement(store_id, request);
        continue;
      }
      const bookingId = row.booking_id!;
      try {
        const claimed = await this.prisma.$transaction(async (tx) => {
          const booking = await tx.bookings.updateMany({
            where: { id: bookingId, store_id, status: 'pending', expires_at: { lt: now } },
            data: { status: booking_status_enum.cancelled, expires_at: null, updated_at: now },
          });
          if (booking.count !== 1) return false;
          await this.allocationCoordinator.releaseBooking(tx, store_id, bookingId, 'expired');
          // A plan hold on an event gives its seats back (same claim, same transaction).
          await releasePlanSeatsForBookingInTx(tx, bookingId);
          await tx.service_deposits.updateMany({
            where: { id: row.id, status: 'pending' },
            data: { status: 'cancelled', updated_at: now },
          });
          // `expired` (not cancelled): a Wompi payment already in flight can still settle it (A9).
          await tx.payment_requests.updateMany({
            where: { id: request.id, status: 'pending' },
            data: { status: 'expired', updated_at: now },
          });
          return true;
        });
        if (!claimed) continue;
        released += 1;
        if (request.payment_link_id) {
          try {
            await this.lazy(PaymentLinksService)?.deactivate(request.payment_link_id);
          } catch (err: unknown) {
            this.logger.warn(`Payment link ${request.payment_link_id} not deactivated: ${err instanceof Error ? err.message : err}`);
          }
        }
        this.eventEmitter.emit('booking.hold_expired', { store_id, booking_id: bookingId });
      } catch (err: unknown) {
        this.logger.error(`Hold of booking ${bookingId} not released: ${err instanceof Error ? err.message : err}`);
      }
    }
    return released;
  }

  /** The user when they still have an open cash session in the store, otherwise null. */
  private async userWithOpenDrawer(store_id: number, userId: number | null): Promise<number | null> {
    if (!userId) return null;
    const session = await this.prisma.cash_register_sessions.findFirst({
      where: { store_id, status: 'open', opened_by: userId },
      select: { id: true },
    });
    return session ? userId : null;
  }

  /** Settles a paid deposit request again; a failure waits for the next tick. */
  private async retrySettlement(
    store_id: number,
    request: {
      id: number;
      purpose: string;
      amount: Prisma.Decimal | number;
      paid_at: Date | null;
      payment_link_id: number | null;
      payment_link?: { wompi_link_id: string } | null;
      transfer_submitted_at: Date | null;
      confirmed_by_user_id?: number | null;
    },
  ): Promise<void> {
    try {
      await this.settlePaidRequest({
        store_id,
        payment_request_id: request.id,
        purpose: request.purpose,
        amount: Number(request.amount),
        method: request.transfer_submitted_at ? 'transfer' : request.payment_link_id ? gatewayOfLink(request.payment_link) : 'manual',
        paid_at: request.paid_at ?? new Date(),
        // The drawer of whoever confirmed the transfer, as the first settlement would have used (S14). A
        // closed drawer would fail this retry on every tick: then it settles without a cash movement.
        confirmed_by_user_id: await this.userWithOpenDrawer(store_id, request.confirmed_by_user_id ?? null),
      });
    } catch (err: unknown) {
      this.logger.error(
        `Paid deposit request ${request.id} still not settled: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // --------------------------------------------------------------- no-show

  /**
   * Auto-no-show guard: a booking with a deposit balance never closes alone.
   * It gets `deposit_decision_due_at` (once) and the administrator is told.
   * Returns true when the booking was deferred.
   */
  async deferNoShowIfDeposit(bookingId: number): Promise<boolean> {
    const store_id = this.requireStoreId();
    const balance = await this.deposits.balanceOf({ bookingId });
    // S4: money paid on the booking order (rental charge) is decided the same way as a consumable deposit.
    const onOrder = balance.balance > 0 ? null : await this.lazy(RentalPrepayService)?.receivedCharge(store_id, bookingId);
    const onOrderAmount = onOrder && onOrder.orderState !== 'cancelled' ? onOrder.receivedCents / 100 : 0;
    if (balance.balance <= 0 && onOrderAmount <= 0) return false;
    const claimed = await this.prisma.bookings.updateMany({
      where: { id: bookingId, store_id, deposit_decision_due_at: null },
      data: { deposit_decision_due_at: new Date(), updated_at: new Date() },
    });
    if (claimed.count === 1) {
      await this.alertAdmin(
        store_id,
        'booking_no_show',
        'Anticipo por decidir',
        onOrderAmount > 0
          ? 'Una reserva con un pago en su orden no se presentó: decide si retienes todo o parte, reagendas, devuelves o dejas saldo a favor.'
          : 'Una reserva con anticipo no se presentó: decide si retienes el anticipo, reagendas, devuelves o dejas saldo a favor.',
        { booking_id: bookingId, balance: onOrderAmount > 0 ? onOrderAmount : balance.balance },
      );
    }
    return true;
  }

  // ----------------------------------------------------- close with deposit

  /**
   * Closes the booking in the caller's transaction: slot released, status set, and the open "cobro para
   * reservar" request cancelled. Returns the Wompi links to deactivate after commit (`deactivateLinks`).
   */
  private async closeBookingInTx(tx: Tx, storeId: number, bookingId: number, target: 'cancelled' | 'no_show'): Promise<number[]> {
    const linkIds = (await this.lazy(RentalPrepayService)?.cancelOpenRequestsInTx(tx, storeId, bookingId)) ?? [];
    await this.allocationCoordinator.releaseBooking(tx, storeId, bookingId, target === 'cancelled' ? 'cancelled' : 'released');
    await tx.bookings.update({
      where: { id: bookingId },
      data: { status: target as booking_status_enum, expires_at: null, deposit_decision_due_at: null, updated_at: new Date() },
    });
    return linkIds;
  }

  /**
   * Cancels the unpaid deposit rows and requests of a booking being closed.
   * A transfer receipt waiting for confirmation is real money in the bank: it is
   * never cancelled here (`markPaid` would refuse it afterwards) and it blocks the
   * close with 409 until the administrator confirms or rejects it (A9, M-5).
   */
  private async cancelPendingInTx(tx: Tx, storeId: number, bookingId: number) {
    const pending = await tx.service_deposits.findMany({
      where: { store_id: storeId, booking_id: bookingId, kind: 'received', status: 'pending' },
      select: { id: true, payment_request_id: true },
    });
    const requestIds = pending.map((row) => row.payment_request_id).filter((id): id is number => id != null);
    if (requestIds.length) {
      const awaiting = await tx.payment_requests.findMany({
        where: { id: { in: requestIds }, status: 'awaiting_confirmation' },
        select: { id: true },
      });
      if (awaiting.length) {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_DEPOSIT_010,
          'El cliente envió un comprobante que está por confirmar. Confírmalo o recházalo en Reservas → Cobros antes de cancelar.',
        );
      }
    }
    for (const row of pending) {
      await tx.service_deposits.updateMany({ where: { id: row.id, status: 'pending' }, data: { status: 'cancelled', updated_at: new Date() } });
      if (row.payment_request_id) {
        await tx.payment_requests.updateMany({
          where: { id: row.payment_request_id, status: 'pending' },
          data: { status: 'cancelled', updated_at: new Date() },
        });
      }
    }
    return pending.length;
  }

  /**
   * Cancel (A1). Returns null when the booking has nothing to decide (the plain
   * cancel then runs). With money received on the rental order the administrator
   * must decide (`cancelWithPrepay`). With a deposit balance: before the station's
   * refund window the leftover is refunded or credited and the booking is cancelled
   * in one transaction; inside the window only a retention is possible.
   */
  async cancelWithDeposit(
    bookingId: number,
    options: { leftover_action?: 'refund' | 'credit' | 'retain'; refund_method?: string; request_id?: string },
    actor: BookingCancelActor = 'staff',
  ): Promise<{ closed: true; emitted?: boolean; warnings?: string[] } | null> {
    const store_id = this.requireStoreId();
    const prepayClosed = await this.cancelWithPrepay(store_id, bookingId, options, actor);
    if (prepayClosed) return prepayClosed;
    const [balance, pendingCount] = await Promise.all([
      this.deposits.balanceOf({ bookingId }),
      this.prisma.service_deposits.count({ where: { store_id, booking_id: bookingId, kind: 'received', status: 'pending' } }),
    ]);
    if (balance.balance <= 0 && pendingCount === 0) return null;
    if (balance.balance <= 0) {
      // Only an unpaid request: cancel it with the booking, but only when the booking can be cancelled
      // (otherwise the state machine answers and the requests stay as they were).
      const current = await this.prisma.bookings.findFirst({ where: { id: bookingId, store_id }, select: { status: true } });
      if (!current || !DECIDABLE_STATUSES.includes(current.status)) return null;
      await this.prisma.$transaction((tx) => this.cancelPendingInTx(tx, store_id, bookingId));
      return null;
    }

    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id },
      select: { id: true, status: true, customer_id: true },
    });
    if (!booking || !DECIDABLE_STATUSES.includes(booking.status)) return null; // the state machine answers
    const allocation = await this.stationRulesOfBooking(this.prisma, store_id, bookingId);
    const refundable = this.isRefundable(allocation);
    if (options.leftover_action === 'retain') {
      // Retaining is only for a late cancel (the same window that forbids returning it).
      if (refundable) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_017);
      await this.decide(bookingId, {
        action: 'retain',
        request_id: options.request_id ?? `cancel:${bookingId}`,
        retain_amount: lateCancelRetention(allocation?.station, balance.balance),
      });
      return { closed: true, emitted: true };
    }
    if (!refundable) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_004);

    const action = options.leftover_action ?? 'credit';
    await this.moveLeftoverAndClose(store_id, booking, action, 'cancelled', {
      request_id: options.request_id ?? `cancel:${bookingId}`,
      refund_method: options.refund_method,
    });
    return { closed: true };
  }

  /** Before the station's `cancel_refund_hours`: the money may still go back (refund or credit). */
  private isRefundable(allocation: { start_at: Date; station: { cancel_refund_hours: number | null } } | null): boolean {
    const hours = allocation?.station.cancel_refund_hours;
    return hours != null && !!allocation && allocation.start_at.getTime() - Date.now() >= hours * 3_600_000;
  }

  /**
   * Cancel of a booking whose rental order received money (S3): the decision `leftover_action` is
   * mandatory (409 STATION_BOOKING_012) and follows the deposit window rule (`isRefundable`): before it
   * the money is refunded or credited, after it only retained (409 STATION_BOOKING_017 otherwise).
   *
   * - refund: `OrderFlowService.cancelOrder` cancels the rental order and returns every received leg
   *   by its own method (cash leaves the drawer, a gateway is reversed). No refund method is chosen
   *   here (400 STATION_BOOKING_018) unless the booking also holds a deposit balance.
   * - credit / retain: the order is cancelled keeping the gateway funds (`keepGatewayFunds`), then each
   *   received leg is taken in as a deposit of the booking with its own method and amount (cash nets to
   *   zero in the drawer of whoever cancels) and the balance is released as the customer's credit or
   *   billed as "Gastos de reserva". A leg paid with the customer's credit goes back to that credit with
   *   the order cancel and is not taken in again.
   *
   * The order flow owns its own transaction, so the order cancel runs first and the ledger plus
   * `closeBookingInTx` run after it. The cancel reason (`prepayCancelReason`) records the action: a retry
   * finds the order cancelled by this flow, skips the cancel and the window rule, and resumes the same
   * action (another one answers 409 STATION_BOOKING_019). Ledger rows are keyed per payment.
   */
  private async cancelWithPrepay(
    storeId: number,
    bookingId: number,
    options: { leftover_action?: 'refund' | 'credit' | 'retain'; refund_method?: string; request_id?: string },
    actor: BookingCancelActor,
  ): Promise<{ closed: true; emitted?: boolean; warnings?: string[] } | null> {
    const prepay = this.lazy(RentalPrepayService);
    if (!prepay) return null;
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id: storeId },
      select: { id: true, status: true, customer_id: true, booking_number: true },
    });
    if (!booking || !DECIDABLE_STATUSES.includes(booking.status)) return null;
    const received = await prepay.receivedCharge(storeId, bookingId);
    if (!received) return null;
    // Collected money is the store's decision (refund, credit or retain) and moves through a staff drawer:
    // the customer cannot cancel it alone (D7).
    if (actor === 'customer') throw new VendixHttpException(ErrorCodes.STATION_BOOKING_020);

    const action = options.leftover_action;
    if (!action) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_012);
    // The order was already cancelled by this flow: the money moved under that decision.
    const resumed = received.orderState === 'cancelled';
    if (resumed && received.cancelledAction !== action) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_019);
    if (!resumed) {
      const allocation = await this.stationRulesOfBooking(this.prisma, storeId, bookingId);
      const refundable = this.isRefundable(allocation);
      if (refundable ? action === 'retain' : action !== 'retain') {
        throw new VendixHttpException(ErrorCodes.STATION_BOOKING_017);
      }
    }
    if (action !== 'refund' && !booking.customer_id) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_008);
    const ledger = await this.deposits.balanceOf({ bookingId });
    // The paid legs go back by their own method; a chosen method would be ignored (B2).
    if (action === 'refund' && options.refund_method && ledger.balance <= 0) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_018);
    }

    // Single cash gate (S14): the order cancel and the ledger intake are cash-flow movements of the user
    // who cancels, so they need their own open session when the register is on.
    if (!resumed || action !== 'refund') await this.assertCashGate();
    const requestId = options.request_id ?? `cancel-prepay:${bookingId}`;
    let warnings: string[] = [];
    if (!resumed) {
      const orderFlow = this.lazy(OrderFlowService);
      if (!orderFlow) throw new VendixHttpException(ErrorCodes.RENTAL_PREPAY_004);
      const cancelled = await orderFlow.cancelOrder(
        received.orderId,
        { reason: prepayCancelReason(booking.booking_number, action) },
        false,
        { keepGatewayFunds: action !== 'refund' },
      );
      warnings = orderCancelWarnings(cancelled);
    }

    if (action === 'refund') {
      if (ledger.balance > 0) {
        await this.moveLeftoverAndClose(storeId, booking, 'refund', 'cancelled', {
          request_id: requestId,
          refund_method: options.refund_method,
        });
      } else {
        await this.closeAfterPrepay(storeId, bookingId);
      }
      return { closed: true, ...(warnings.length > 0 ? { warnings } : {}) };
    }

    const userId = RequestContextService.getUserId() ?? null;
    const intake = received.legs.filter((leg) => resolveEffectiveRefundChannel('original_payment', leg.methodType) !== 'store_credit');
    const announced = await this.prisma.$transaction(async (tx) => {
      const events: Array<Parameters<ServiceDepositsService['announceReceived']>[0]> = [];
      for (const leg of intake) {
        const taken = await this.deposits.receiveInTx(tx, {
          store_id: storeId,
          customer_id: booking.customer_id,
          booking_id: bookingId,
          amount: leg.cents / 100,
          method: leg.methodType ?? 'bank_transfer',
          store_payment_method_id: leg.storePaymentMethodId,
          bank_account_id: leg.bankAccountId ?? null,
          // The money already came in on the booking order: there is no account to choose again.
          skip_bank_account_check: true,
          request_id: `cancel-prepay:${bookingId}:received:${leg.paymentId}`,
          user_id: userId,
        });
        // Money already paid on the booking order, now held as a deposit: not a new payment of the customer.
        if (taken.created && taken.event) events.push({ ...taken.event, origin: 'prepay_reclassification' });
      }
      return events;
    });
    for (const event of announced) this.deposits.announceReceived(event);
    // Only legs paid with the customer's credit: the order cancel already returned them to it.
    if (!intake.length && ledger.balance <= 0) {
      await this.closeAfterPrepay(storeId, bookingId);
      return { closed: true };
    }
    if (action === 'credit') {
      await this.moveLeftoverAndClose(storeId, booking, 'credit', 'cancelled', { request_id: requestId });
      return { closed: true };
    }
    const lateRules = (await this.stationRulesOfBooking(this.prisma, storeId, bookingId))?.station;
    const heldNow = await this.deposits.balanceOf({ bookingId });
    await this.decide(bookingId, { action: 'retain', request_id: requestId, retain_amount: lateCancelRetention(lateRules, heldNow.balance) });
    return { closed: true, emitted: true };
  }

  /** Closes the booking whose money already left with the order cancel. */
  private async closeAfterPrepay(storeId: number, bookingId: number): Promise<void> {
    const linkIds = await this.prisma.$transaction((tx) => this.closeBookingInTx(tx, storeId, bookingId, 'cancelled'));
    await this.lazy(RentalPrepayService)?.deactivateLinks(linkIds);
  }

  /** Refund / credit the whole balance and close the booking, atomically; events after commit. */
  private async moveLeftoverAndClose(
    storeId: number,
    booking: { id: number; customer_id: number | null },
    action: 'refund' | 'credit',
    target: 'cancelled' | 'no_show',
    options: { request_id: string; refund_method?: string; store_payment_method_id?: number },
  ) {
    if (!booking.customer_id) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_008);
    // Refunding hands money back from the acting user's drawer; credit and retain move no cash.
    if (action === 'refund') await this.assertCashGate();
    const userId = RequestContextService.getUserId() ?? null;
    let linkIds: number[] = [];
    const refunded = await this.prisma.$transaction(async (tx) => {
      const base = {
        store_id: storeId,
        customer_id: booking.customer_id!,
        booking_id: booking.id,
        request_id: options.request_id,
        user_id: userId,
      };
      let event: Parameters<ServiceDepositsService['announceRefunded']>[0] = null;
      if (action === 'refund') {
        const refund = await this.deposits.refundInTx(tx, {
          ...base,
          method: options.refund_method ?? 'cash',
          store_payment_method_id: options.store_payment_method_id ?? null,
        });
        event = refund.event;
      } else {
        await this.deposits.releaseInTx(tx, base);
      }
      await this.cancelPendingInTx(tx, storeId, booking.id);
      linkIds = await this.closeBookingInTx(tx, storeId, booking.id, target);
      return event;
    });
    await this.lazy(RentalPrepayService)?.deactivateLinks(linkIds);
    this.deposits.announceRefunded(refunded);
  }

  // --------------------------------------------------------------- decision

  /**
   * S17 decision over the deposit of a booking that did not show up (or was
   * cancelled late): `retain` bills it as the fixed "Gastos de reserva" line and
   * marks the no-show; `refund` / `credit` return it and cancel the booking.
   * `reschedule` is handled by `ReservationsService` (it owns the move).
   */
  async decide(bookingId: number, dto: DepositDecisionDto): Promise<{ action: DepositDecisionDto['action']; warnings?: string[] }> {
    const store_id = this.requireStoreId();
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id },
      select: {
        id: true,
        status: true,
        customer_id: true,
        booking_number: true,
        date: true,
        start_time: true,
        customer: { select: { first_name: true, last_name: true } },
        product: { select: { name: true } },
      },
    });
    if (!booking) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_005);
    if (!DECIDABLE_STATUSES.includes(booking.status)) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_006);
    let balance = await this.deposits.balanceOf({ bookingId });
    if (balance.balance <= 0) {
      // S4: the money of the no-show was paid on the booking order (rental charge): it is taken off the order first.
      const warnings: string[] = [];
      const prepaid = await this.takePrepayForDecision(store_id, booking, dto, warnings);
      if (prepaid === 'none') throw new VendixHttpException(ErrorCodes.STATION_BOOKING_005);
      if (prepaid === 'closed') {
        this.emitClosed('booking.cancelled', store_id, booking);
        return { action: dto.action, ...(warnings.length > 0 ? { warnings } : {}) };
      }
      balance = await this.deposits.balanceOf({ bookingId });
      if (balance.balance <= 0) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_005);
    }

    if (dto.action === 'refund' || dto.action === 'credit') {
      await this.moveLeftoverAndClose(store_id, booking, dto.action, 'cancelled', {
        request_id: dto.request_id,
        refund_method: dto.refund_method,
        store_payment_method_id: dto.store_payment_method_id,
      });
      this.emitClosed('booking.cancelled', store_id, booking);
      return { action: dto.action };
    }
    if (dto.action !== 'retain') throw new VendixHttpException(ErrorCodes.STATION_BOOKING_009);
    if (!booking.customer_id) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_008);

    const station = (await this.stationRulesOfBooking(this.prisma, store_id, bookingId))?.station;
    // Paquete estaciones: `retain_amount` retains part of the deposit (capped at what is held); absent = all.
    const retainedAmount = dto.retain_amount != null
      ? Math.min(balance.balance, Math.round(dto.retain_amount * 100) / 100)
      : balance.balance;
    if (!(retainedAmount > 0)) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_009);
    const taxes = this.lazy(ShippingTaxService);
    const currency = (await this.lazy(SettingsService)?.getStoreCurrency()) ?? 'COP';
    const userId = RequestContextService.getUserId() ?? null;

    let closeLinkIds: number[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const order = await tx.orders.create({
        data: {
          store_id,
          created_by_user_id: userId,
          customer_id: booking.customer_id,
          order_number: `RSV-${booking.id}`,
          state: 'finished',
          channel: 'pos',
          delivery_type: 'direct_delivery',
          currency,
          subtotal_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          discount_amount: 0,
          grand_total: 0,
          total_paid: 0,
          remaining_balance: 0,
          updated_at: now,
        },
        select: { id: true },
      });
      // Tax of the fee line is always inclusive; no category = no tax until the accountant decides (A3).
      const rows = taxes
        ? await taxes.taxRowsForCategory(tx, {
            tax_category_id: station?.reservation_fee_tax_category_id ?? null,
            tax_is_inclusive: true,
            store_id,
          })
        : [];
      await tx.order_items.create({
        data: {
          order_id: order.id,
          product_id: null,
          product_name: RESERVATION_FEE_LINE_NAME,
          quantity: 1,
          item_type: 'service',
          service_line_kind: RESERVATION_FEE_LINE_KIND,
          updated_at: now,
          ...buildSessionTaxedLine(retainedAmount, 1, rows),
        },
      });
      await writeSessionOrderTotals(tx, order.id, now);
      const applied = await this.deposits.applyToOrderInTx(tx, {
        store_id,
        order_id: order.id,
        booking_id: booking.id,
        user_id: userId,
        strict: true,
      });
      // Paquete estaciones: a partial retention leaves the rest as the customer's credit.
      if (retainedAmount < balance.balance) {
        await this.deposits.releaseInTx(tx, {
          store_id,
          customer_id: booking.customer_id!,
          booking_id: booking.id,
          request_id: `${dto.request_id}:release`,
          user_id: userId,
        });
      }
      closeLinkIds = await this.closeBookingInTx(tx, store_id, booking.id, 'no_show');
      return { orderId: order.id, paymentsReceived: applied.payments_received };
    });
    await this.lazy(RentalPrepayService)?.deactivateLinks(closeLinkIds);
    await this.emitPaymentReceived(result.orderId, result.paymentsReceived, currency, userId);
    await this.invoiceFeeOrder(result.orderId);
    this.emitClosed('booking.no_show', store_id, booking);
    return { action: 'retain' };
  }

  /**
   * S4: no-show of a booking whose money was paid on its order (rental charge). Same mechanics as a late cancel
   * (`cancelWithPrepay`), without the refund window: refund = the order is cancelled and every leg goes back by
   * its own method (the booking closes as cancelled); credit / retain = the order is cancelled keeping the funds
   * and each leg is taken in as a deposit of the booking, so the regular decision (credit, total or partial
   * retention) runs on it. A retry finds the order cancelled by this flow and resumes.
   */
  private async takePrepayForDecision(
    storeId: number,
    booking: { id: number; customer_id: number | null; booking_number: string },
    dto: DepositDecisionDto,
    /** Se llena con los avisos de cancelar la orden, para quien decide. */
    warnings: string[],
  ): Promise<'none' | 'closed' | 'taken'> {
    const prepay = this.lazy(RentalPrepayService);
    const received = prepay ? await prepay.receivedCharge(storeId, booking.id) : null;
    if (!received) return 'none';
    const action: 'refund' | 'credit' | 'retain' | null =
      dto.action === 'refund' || dto.action === 'credit' || dto.action === 'retain' ? dto.action : null;
    if (!action) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_009);
    const resumed = received.orderState === 'cancelled';
    if (resumed && received.cancelledAction !== action) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_019);
    if (action !== 'refund' && !booking.customer_id) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_008);
    await this.assertCashGate();
    if (!resumed) {
      const orderFlow = this.lazy(OrderFlowService);
      if (!orderFlow) throw new VendixHttpException(ErrorCodes.RENTAL_PREPAY_004);
      const cancelled = await orderFlow.cancelOrder(
        received.orderId,
        { reason: prepayCancelReason(booking.booking_number, action) },
        false,
        { keepGatewayFunds: action !== 'refund' },
      );
      warnings.push(...orderCancelWarnings(cancelled));
    }
    if (action === 'refund') {
      await this.closeAfterPrepay(storeId, booking.id);
      return 'closed';
    }
    const userId = RequestContextService.getUserId() ?? null;
    const intake = received.legs.filter((leg) => resolveEffectiveRefundChannel('original_payment', leg.methodType) !== 'store_credit');
    const announced = await this.prisma.$transaction(async (tx) => {
      const events: Array<Parameters<ServiceDepositsService['announceReceived']>[0]> = [];
      for (const leg of intake) {
        const taken = await this.deposits.receiveInTx(tx, {
          store_id: storeId,
          customer_id: booking.customer_id,
          booking_id: booking.id,
          amount: leg.cents / 100,
          method: leg.methodType ?? 'bank_transfer',
          store_payment_method_id: leg.storePaymentMethodId,
          bank_account_id: leg.bankAccountId ?? null,
          skip_bank_account_check: true,
          request_id: `cancel-prepay:${booking.id}:received:${leg.paymentId}`,
          user_id: userId,
        });
        // Money already paid on the booking order, now held as a deposit: not a new payment of the customer.
        if (taken.created && taken.event) events.push({ ...taken.event, origin: 'prepay_reclassification' });
      }
      return events;
    });
    for (const event of announced) this.deposits.announceReceived(event);
    if (!intake.length) {
      // Only legs paid with the customer's credit: the order cancel already returned them to it.
      await this.closeAfterPrepay(storeId, booking.id);
      return 'closed';
    }
    return 'taken';
  }

  /**
   * After the booking order exists (it is created once the booking committed): the deposit received with the
   * booking becomes a payment of that order (S1). No-op for a wallet deposit or a booking without an order.
   */
  async attachToBookingOrder(bookingId: number): Promise<void> {
    const storeId = this.requireStoreId();
    const userId = RequestContextService.getUserId() ?? null;
    await this.prisma.$transaction((tx) => this.deposits.attachToTargetOrderInTx(tx, storeId, { booking_id: bookingId }, userId));
  }

  /**
   * A station booking completed without opening its station: the deposit paid on the booking order is
   * recognized against it before the order is invoiced (the part the order needs gets its `applied` row and its
   * deferred `payment.received`); what exceeds the order goes to the customer's credit. Without this the order
   * would be invoiced with a deposit still held and refundable. Returns false when it could not run: the caller
   * must not invoice then. No-op (true) for a wallet deposit, no deposit held or an order taken by a session.
   * `deposit_order_id`: the order this deposit paid, when staff received the money: the screen prints its ticket.
   */
  async recognizeOnCompletion(
    storeId: number,
    bookingId: number,
  ): Promise<{ recognized: boolean; deposit_order_id?: number }> {
    const userId = RequestContextService.getUserId() ?? null;
    try {
      const booking = await this.prisma.bookings.findFirst({
        where: { id: bookingId, store_id: storeId },
        select: { id: true, order_id: true, customer_id: true },
      });
      if (!booking?.order_id) return { recognized: true };
      const orderId = booking.order_id;
      const order = await this.prisma.orders.findFirst({
        where: { id: orderId, store_id: storeId },
        select: { service_session_id: true, state: true, currency: true },
      });
      if (!order || order.service_session_id != null || ['cancelled', 'finished', 'refunded'].includes(order.state)) {
        return { recognized: true };
      }
      const received = await this.prisma.$transaction(async (tx) => {
        const held = await this.deposits.balanceOfInTx(tx, { store_id: storeId, bookingId });
        if (held.balance <= 0 || !(await this.deposits.onOrderModeOf(tx, storeId, { booking_id: bookingId }))) return [];
        const applied = await this.deposits.applyToOrderInTx(tx, {
          store_id: storeId,
          order_id: orderId,
          booking_id: bookingId,
          user_id: userId,
        });
        const after = await this.deposits.balanceOfInTx(tx, { store_id: storeId, bookingId });
        if (after.balance > 0) {
          const customerId = booking.customer_id ?? (await this.deposits.depositCustomerInTx(tx, storeId, { booking_id: bookingId }));
          await this.deposits.releaseInTx(tx, {
            store_id: storeId,
            customer_id: customerId,
            booking_id: bookingId,
            request_id: `complete:${bookingId}:release`,
            user_id: userId,
          });
        }
        return applied.payments_received;
      });
      await this.emitPaymentReceived(orderId, received, order.currency ?? 'COP', userId);
      const printable = received.length > 0 && (await this.lastPaidByDeskDeposit(storeId, orderId));
      return { recognized: true, ...(printable && { deposit_order_id: orderId }) };
    } catch (error) {
      this.logger.error(`[booking completed] deposit of booking=${bookingId} not recognized: ${(error as Error).message}`);
      return { recognized: false };
    }
  }

  /**
   * The last payment of the order is a deposit staff received: no charge printed its ticket yet. A later desk
   * payment already printed it, and a deposit the customer paid online prints none. Never throws: the deposit is
   * already recognized.
   */
  private async lastPaidByDeskDeposit(storeId: number, orderId: number): Promise<boolean> {
    try {
      const last = await this.prisma.payments.findFirst({
        where: { order_id: orderId, state: { in: ['succeeded', 'captured'] }, orders: { store_id: storeId } },
        orderBy: { id: 'desc' },
        select: { gateway_response: true },
      });
      const deposit = (last?.gateway_response as { service_deposit?: { collected_online?: boolean } } | null)
        ?.service_deposit;
      return !!deposit && deposit.collected_online !== true;
    } catch (error) {
      this.logger.warn(`[booking completed] ticket of order=${orderId} not resolved: ${(error as Error).message}`);
      return false;
    }
  }

  /**
   * The fee order is born paid: hand it to the POS invoice emitter. The
   * decision is already committed, so an emitter failure is only logged (the
   * invoice can be issued later from the order).
   */
  private async invoiceFeeOrder(orderId: number): Promise<void> {
    try {
      await this.lazy(OrderFlowService)?.invoicePaidReservationFeeOrder(orderId);
    } catch (error) {
      this.logger.error(`[reservation fee invoice] order=${orderId}: ${(error as Error).message}`);
    }
  }

  /** `payment.received` of the fee order (wallet method books DR 2805), after commit. */
  private async emitPaymentReceived(
    orderId: number,
    received: ServiceDepositPaymentReceived[],
    currency: string,
    userId: number | null,
  ) {
    if (!received.length) return;
    const order = await this.prisma.orders.findFirst({ where: { id: orderId } });
    if (!order) return;
    const items = await this.prisma.order_items.findMany({
      where: { order_id: orderId, cancelled_at: null },
      select: {
        total_price: true,
        quantity: true,
        tax_amount_item: true,
        weight: true,
        price_unit_quantity: true,
        item_type: true,
        order_item_taxes: { select: { tax_type: true, tax_amount: true, tax_rate: true } },
      },
    });
    const sale_tax = buildOrderSaleTaxPayload({
      product_tax_rows: items.flatMap((item) =>
        (item.order_item_taxes || []).map((tax) => ({ ...tax, taxable_amount: Number(item.total_price || 0) })),
      ),
      order,
      order_items: items,
    });
    for (const one of received) {
      for (const payload of buildPaymentReceivedEvents({
        order: one.order,
        sale_tax,
        payments: [one.payment],
        currency,
        user_id: userId,
      })) {
        this.eventEmitter.emit('payment.received', payload);
      }
    }
  }

  /** Same payload shape as `ReservationsService.cancel` / `noShow`: the listener prints every field. */
  private emitClosed(
    event: 'booking.cancelled' | 'booking.no_show',
    storeId: number,
    booking: {
      id: number;
      booking_number: string;
      date?: Date | string | null;
      start_time?: string | null;
      customer?: { first_name: string | null; last_name: string | null } | null;
      product?: { name: string | null } | null;
    },
  ) {
    this.eventEmitter.emit(event, {
      store_id: storeId,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      customer_name:
        `${booking.customer?.first_name ?? ''} ${booking.customer?.last_name ?? ''}`.trim() || 'Cliente',
      service_name: booking.product?.name ?? 'Servicio',
      date:
        booking.date instanceof Date ? booking.date.toISOString().split('T')[0] : String(booking.date ?? '').split('T')[0],
      start_time: booking.start_time,
    });
  }
}
