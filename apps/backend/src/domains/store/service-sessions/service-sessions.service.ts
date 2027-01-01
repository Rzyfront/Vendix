import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { entity_type_enum, order_items, payments_state_enum, Prisma } from '@prisma/client';
import { filter } from 'rxjs';
import { resolveStationUsageRules, stationNeedsProvider } from '../service-stations/station-usage-rules.util';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { markPaymentApplied } from '../../../common/errors/mark-payment-applied.util';
import { ShippingTaxService } from '../shipping/services/shipping-tax.service';
import {
  CatalogPriceProduct,
  CatalogPriceVariant,
  resolveCatalogUnitPrice,
  resolveFullTaxRowsByProductId,
} from '../orders/utils/catalog-line-pricing.util';
import {
  addSessionExtensionLine,
  buildSessionGrossTaxedLine,
  buildSessionTaxedLine,
  computeSessionOrderTotals,
  ensureSessionRentalLine,
  priceRentalBlocks,
  readSessionRentalSnapshot,
  RENTAL_LINE_KIND,
  RENTAL_LINE_PREFIX,
  rentalBlocksPlanned,
  reserveSessionLineStock,
  SessionRentalColumns,
  snapshotHasTimeRate,
  writeSessionOrderTotals,
} from './utils/session-order-lines.util';
import { RESERVATION_FEE_LINE_KIND, RESERVATION_FEE_LINE_NAME } from '../reservations/reservation-deposits.service';
import {
  formatMoneyEs,
  nonConsumptionGrossCents,
  planSettlement,
  reservationFeeGrossCents,
  SessionLeftoverPolicy,
  syncReservationFeeLine,
  writeDepositBudget,
} from './utils/session-deposit.util';
import { ModuleRef } from '@nestjs/core';
import { CustomerFlowSenderService } from '../template-flows/customer-flow-sender.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { ServiceDepositsService, isDepositAdvancePayment } from '../service-deposits/service-deposits.service';
import type { ServiceDepositPaymentReceived, ServiceDepositReceivedEvent, ServiceDepositRefundedEvent } from '../service-deposits/service-deposits.service';
import { lastPaidByDeskDeposit } from '../service-deposits/utils/desk-deposit-ticket.util';
import { applicableCents, centsToAmount, toCents } from '../service-deposits/utils/service-deposit-math';
import { getSettledOrderAmount } from '../payments/services/payment-validator.service';
import { BOOKING_ORDER_MONEY, BOOKING_ORDER_PAID_SELECT, bookingOrderPaid, paymentsKept } from '../reservations/booking-order-paid.util';
import { cashMethodLabel } from '../cash-registers/sessions/sales-by-method.util';
import { buildSessionCharge, paymentMethodLabel, type ChargePaymentSource } from './utils/session-charge.util';
import { termsBelongTo, termsOfManualService, termsPricingMode, termsRateWindows, withStationTerms } from '../service-stations/booking-offer/booking-offer.util';
import { STATION_CHARGE_SELECT, depositCoveredValueCents, stationBookingCharge, stationDepositMinimumCents, type StationBookingCharge } from '../service-stations/station-booking-charge.util';
import { isPresentialPosSale } from '../invoicing/pos/presential-pos-sale';
import { rentalPrepayPurpose } from '../reservations/rental-prepay/rental-prepay.service';
import { isOrderLineCartItemId } from '../reservations/order-line-cart-item.util';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import { loadAutoDeliveryStore, recordAddedLines, requestAutoDelivery } from '../kitchen-fire/auto-delivery.util';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { recordItemPriceOverrides } from '../orders/order-history/item-price-override.util';
import { buildPaymentReceivedEvents } from '../payments/utils/payment-received-event.util';
import { buildOrderSaleTaxPayload } from '../payments/utils/order-sale-tax-payload.util';
import { assertSaleNatureProducts } from '../products/services/product-usage-nature.util';
import { RequestContextService } from '../../../common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { daysBetweenDateStrings, localTimeString, resolveStoreTimezone } from '../../../common/utils/store-timezone.util';
import { addDaysToDateString, ClockWindow, coversSpan, windowsForDate } from '../../../common/utils/schedule-window.util';
import { ACTIVE_ALLOCATION_STATES, NEXT_RESERVATION_SELECT, toNextReservation } from './utils/next-reservation.util';
import { BusinessHoursService } from '../reservations/business-hours/business-hours.service';
import { ServiceAllocationCoordinator } from '../reservations/service-allocation-coordinator.service';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import { ServiceSessionAccessService } from '../../ecommerce/service-sessions/service-session-access.service';
import { EmailService } from '../../../email/email.service';
import { SettingsService } from '../settings/settings.service';
import { AddSessionItemDto, CancelServiceSessionDto, DepositQuoteQueryDto, OpenServiceSessionDto, ServiceIntakeValueDto, ServiceSessionDepositDto, ServiceSessionTransitionDto, SettleServiceSessionDto } from './dto/service-session.dto';
import { TemplatesService } from '../data-collection/templates.service';
import { buildEntityQueries, EntityContext, resolveEntityId } from '../data-collection/utils/entity-resolver.util';
import { ReissueServiceSessionLinkDto } from './dto/reissue-service-session-link.dto';
import { lockOrderLifecycle } from '../orders/order-flow/order-lifecycle-lock.util';
import { ACTIVE_SERVICE_SESSION_STATUSES } from './utils/session-status.util';
import { readDeliveredCancelGate } from '../orders/order-flow/utils/delivered-cancel-gate.util';
import { SETTLED_PAYMENT_STATES } from '../orders/order-flow/order-cancellation-policy.util';
import { ROUTE_WRITE_OFF_WHERE } from '../orders/order-flow/order-action-policy.util';
import { LOCKING_INVOICE_WHERE } from '../orders/utils/invoice-lock.util';
import { LINE_CHARGED_TEXT, LINE_INVOICED_TEXT, LINE_PARTLY_PAID_TEXT } from '../tables/utils/table-line-remove-block.util';
import { isServedLine, PRODUCED_VOID_REASON, removeBlockedReason, SERVED_LINE_WHERE, ServedLineCandidate, servedLineReason } from './utils/served-line.util';
import { PRODUCTION_SALE_CANCELLED_EVENT, requestProductionSaleSync } from '../production/production-sale-sync';
import { resolveLineDestinations } from '../orders/utils/line-destination.loader';
import { storeIsRestaurant } from '../../../common/helpers/industry-capabilities.helper';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import { ALLOCATION_OF_OCCUPYING_BOOKING, BOOKING_ORDER_NOT_CANCELLED } from '../reservations/booking-occupancy.util';

const ACTIVE_ALLOCATIONS = ACTIVE_ALLOCATION_STATES;
const ACTIVE_SESSION_STATUSES = ACTIVE_SERVICE_SESSION_STATUSES;

/** Key of a production order of a sale: one per product + variant (`@@unique([order_id, product_id, product_variant_id])`). */
const productionKey = (productId: number | null, variantId: number | null | undefined) => `${productId ?? ''}:${variantId ?? ''}`;

/** The retained part of a cancelled attention's deposit, invoiced after the commit. */
type RetainedDeposit = { orderId: number; paymentsReceived: ServiceDepositPaymentReceived[] };

/** D9: progress texts of an attention whose account was cancelled from Órdenes. */
export const ORDER_CANCELLED_TEXT = 'La cuenta se canceló desde la orden.';
export const ORDER_CANCELLED_DEPOSIT_CREDIT_TEXT = 'La cuenta se canceló desde la orden; el anticipo quedó como saldo a favor del cliente.';
export const ORDER_CANCELLED_DEPOSIT_PENDING_TEXT = 'La cuenta se canceló desde la orden; identifica al cliente y decide el anticipo con «Cancelar atención».';
/** Rental-order states that can still be cancelled with the session (nothing shipped, nothing finished). */
const OPEN_RENTAL_ORDER_STATES = ['draft', 'created', 'pending_payment'] as const;
/**
 * QUI-1166: booking-order states a session can take as its own account. `pending_payment` is a charge in
 * flight (gateway, cash on delivery or a credit sale) and keeps the previous flow.
 */
const MERGEABLE_BOOKING_ORDER_STATES = ['draft', 'created'] as const;
/**
 * States of a POS sale that sold the booked service and that «Iniciar» keeps as it is (the attention opens its own
 * account): closed, paid and waiting for the kitchen or a later handover (`processing`), or open on credit with
 * lines of its own. Never merged into a sale that already charged what it sold.
 */
const KEPT_POS_SALE_STATES = ['created', 'processing', 'finished', 'delivered'] as const;

/**
 * QUI-1166: a line the booking brought to the order it gave the session (kept when the session is cancelled):
 * the booked rental line (`rental`, with its product) or the booked product's line without a kind. Session
 * lines (consumption, extension, the station's own «Alquiler» block line without product) are not.
 */
function isBookedLine(
  line: { product_id: number | null; service_line_kind: string | null },
  bookedProductId: number | null,
): boolean {
  if (line.product_id == null) return false;
  if (line.service_line_kind === RENTAL_LINE_KIND) return true;
  return line.service_line_kind == null && bookedProductId != null && line.product_id === bookedProductId;
}
/**
 * Paquete estaciones: cents of the rental a walk-in is expected to pay (the base of a percent deposit). The
 * planned blocks over the snapshot (one block for a fixed-price station); 0 without a time rate.
 */
function plannedRentalCents(
  snapshot: ReturnType<typeof readSessionRentalSnapshot>,
  pricingMode: string | null | undefined,
  startAt: Date,
  plannedMinutes: number,
  tz: string | null,
): number {
  if (!snapshotHasTimeRate(snapshot)) return 0;
  const blocks = pricingMode === 'fixed' ? 1 : rentalBlocksPlanned(plannedMinutes, snapshot.block_minutes);
  return priceRentalBlocks(snapshot, startAt, blocks, tz).totalCents;
}

/** Payment rows whose money is still on its way (gateway not settled yet). */
const IN_FLIGHT_PAYMENT_STATES = ['pending', 'authorized'];

/**
 * Paid and owed amounts of a separate rental order, from its settled payments and refunds. Its stored
 * `remaining_balance`/`total_paid` are not maintained for booking orders (`OrdersService.create`
 * leaves the schema default 0), so an unpaid booking would otherwise read as settled.
 */
function rentalOrderBalance(row: Parameters<typeof bookingOrderPaid>[0] & Required<Pick<Parameters<typeof bookingOrderPaid>[0], 'payments' | 'refunds' | 'tip_amount'>> & { state: string }) {
  const { paidCents, owedCents } = bookingOrderPaid(row);
  return { paidCents, owedCents: row.state === 'cancelled' ? 0 : owedCents };
}
/** Order whose payments the charge summary lists. */
type ChargeOrderSource = Omit<Parameters<typeof bookingOrderPaid>[0], 'payments'> & {
  payments: Array<ChargePaymentSource & { withheld_amount: Prisma.Decimal | number | string }>;
};
/** QUI-1169: payment columns the charge summary reads (paid, state and method). */
const CHARGE_PAYMENT_SELECT = {
  id: true,
  order_id: true,
  amount: true,
  withheld_amount: true,
  state: true,
  paid_at: true,
  created_at: true,
  gateway_response: true,
  // QUI-1210: a deposit advance does not make the account «charged» (internal, not projected).
  transaction_id: true,
  store_payment_method: { select: { display_name: true, system_payment_method: { select: { display_name: true, type: true } } } },
  // QUI-1195: a transfer (deposit or payment) shows the account it went to.
  bank_account: { select: { name: true, bank_name: true, account_number: true } },
} satisfies Prisma.paymentsSelect;
const ITEM_SESSION_STATUSES = ACTIVE_SERVICE_SESSION_STATUSES;
/**
 * QUI-1192: what a station line needs to show its service state, same shape as the table
 * session read (`table-sessions.service.ts` findOne): who delivered it and its KDS rows, most
 * recent first.
 */
const SESSION_ITEM_SERVICE_STATE_INCLUDE = {
  products: { select: { product_type: true } },
  delivered_by_user: { select: { id: true, first_name: true, last_name: true } },
  // QUI-1440: a line with a per-line add-on is only cancelled whole.
  order_item_options: { select: { scope: true } },
  kitchen_ticket_items: {
    orderBy: { id: 'desc' },
    select: {
      id: true,
      status: true,
      kitchen_ticket_id: true,
      is_delivery_only: true,
      kitchen_ticket: {
        select: { id: true, status: true, daily_number: true, fired_at: true, kds: { select: { name: true } } },
      },
    },
  },
} satisfies Prisma.order_itemsInclude;
/** Reintentos de un walk-in sin estación cuando otra atención le gana la estación elegida. */
const MAX_WALK_IN_PICK_RETRIES = 3;
/** A session whose deposit policy is one of these carries a consumable deposit (S4). */
const DEPOSIT_POLICIES = ['optional', 'required'];

/** Thrown inside a transaction to read the settlement preview and roll everything back. */
class SettlementPreviewRollback extends Error {
  constructor(readonly preview: Record<string, unknown>) {
    super('settlement-preview');
  }
}

export type IntakeField = {
  id: number;
  store_id: number;
  entity_type: string;
  field_type: string;
  label: string;
  is_active: boolean;
};
export type IntakeItem = { metadata_field_id: number; is_required: boolean; sort_order: number; metadata_field: IntakeField };
export type IntakeTemplate = { id: number; name: string; sections?: IntakeSection[]; tabs?: Array<{ sections?: IntakeSection[] }> };
export type IntakeSection = { items?: IntakeItem[]; child_sections?: IntakeSection[] };
export type IntakeValueColumns = { value_text: string | null; value_number: number | null; value_date: Date | null; value_bool: boolean | null };
export type PreparedIntake = { templateId: number; entries: Array<{ field: IntakeField; columns: IntakeValueColumns }> } | null;
export type StoredMetadataValue = { field_id: number; entity_type: string; value_text: string | null; value_number: Prisma.Decimal | null; value_date: Date | null; value_bool: boolean | null; value_json: Prisma.JsonValue | null };

export type PriceRow = { sale_price?: Prisma.Decimal | number | null; is_on_sale?: boolean | null };

/**
 * Precio publicado con la misma escalera que la mesa y el POS: oferta de la variante →
 * precio propio de la variante → oferta del producto → precio base. QUI-1090 (r3 P1-A):
 * delega en la función común, que multiplica la tarifa de un servicio `per_hour` por sus horas.
 */
function catalogUnitPrice(
  product: CatalogPriceProduct,
  variant?: CatalogPriceVariant | null,
): number {
  return resolveCatalogUnitPrice(product, variant);
}

/** Fin previsto de un walk-in: el indicado si es futuro; si no, ahora + duración del servicio (o 60 min). */
function walkInPlannedEnd(plannedEndAt: string | undefined, durationMinutes: number | null | undefined, now: Date): Date {
  const parsedEnd = plannedEndAt ? new Date(plannedEndAt) : null;
  if (parsedEnd && !isNaN(parsedEnd.getTime()) && parsedEnd > now) return parsedEnd;
  return new Date(now.getTime() + (durationMinutes ?? 60) * 60_000);
}

/** Account order figures the settlement plan reads. */
type SettlementOrderInput = { grand_total: Prisma.Decimal; tip_amount: Prisma.Decimal | null; total_paid?: Prisma.Decimal | null; order_items: Array<{ service_line_kind: string | null; cancelled_at: Date | null; final_unit_price: Prisma.Decimal; quantity: number }> };

/** QUI-1198: the private access link is not stored (protected content). */
function serviceSessionLinkOutboundLog(storeId: number) {
  return {
    store_id: storeId,
    origin: 'notification' as const,
    origin_key: 'service_session_link',
    protected_content: true,
  };
}

@Injectable()
export class ServiceSessionsService {
  private readonly logger = new Logger(ServiceSessionsService.name);
  private eventId = 0;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly notifications: NotificationsSseService,
    private readonly settings: SettingsService,
    private readonly businessHours: BusinessHoursService,
    private readonly sessionAccess: ServiceSessionAccessService,
    private readonly email: EmailService,
    private readonly allocationCoordinator: ServiceAllocationCoordinator,
    private readonly templates: TemplatesService,
    private readonly stockLevelManager: StockLevelManager,
    private readonly stockValidator: StockValidatorService,
    private readonly sellableStockAllocator: SellableStockAllocator,
    private readonly shippingTax: ShippingTaxService,
    private readonly deposits: ServiceDepositsService,
    private readonly orderFlow: OrderFlowService,
    private readonly eventEmitter: EventEmitter2,
    private readonly moduleRef: ModuleRef,
    // QUI-1196: the store may send the access link with its own template.
    private readonly customerFlows: CustomerFlowSenderService,
    private readonly orderHistory: OrderHistoryService,
    // QUI-1366 — opcional solo para los specs; el módulo siempre lo provee.
    @Optional() private readonly kitchenFire?: KitchenFireService,
  ) {}

  /**
   * Single cash gate (S14) for a money movement a staff member makes on a session (deposit at opening, top-up,
   * refund of the leftover). Adding items or consumption never calls it. Resolved lazily to avoid a DI cycle;
   * a missing gate service fails closed.
   */
  private async assertCashGate(userId: number | undefined): Promise<void> {
    let sessions: SessionsService | null = null;
    try {
      sessions = this.moduleRef.get(SessionsService, { strict: false });
    } catch {
      sessions = null;
    }
    if (!sessions) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    await sessions.assertSessionForSales(userId);
  }

  async open(dto: OpenServiceSessionDto) {
    return this.openAttempt(dto, []);
  }

  /**
   * `excludedStationIds`: estaciones elegidas automáticamente que otra atención ganó entre
   * la elección (fuera de la transacción) y la escritura; el walk-in toma la siguiente libre.
   */
  private async openAttempt(dto: OpenServiceSessionDto, excludedStationIds: number[]) {
    const { storeId, userId } = this.requireContext();
    if (dto.deposit) await this.assertCashGate(userId);
    // Walk-in sin estación: se asigna una elegible más abajo (necesita el servicio).
    if (dto.booking_id ? Boolean(dto.station_id) : !dto.station_id && !dto.product_id) {
      throw new VendixHttpException(ErrorCodes.STATION_009, 'Indica una reserva o una estación para walk-in.');
    }

    const now = new Date();
    const booking = dto.booking_id
      ? await this.prisma.bookings.findFirst({ where: { id: dto.booking_id, store_id: storeId }, include: { customer: { select: { email: true } } } })
      : null;
    if (dto.booking_id && !booking) throw new VendixHttpException(ErrorCodes.STATION_001);
    if (booking && !['confirmed', 'arriving', 'in_progress'].includes(booking.status)) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'La reserva no está lista para iniciar atención.');
    }

    const bookingAllocation = booking
      ? await this.prisma.service_allocations.findFirst({
          where: { store_id: storeId, booking_id: booking.id, state: { in: ACTIVE_ALLOCATIONS } },
        })
      : null;
    if (booking && await this.prisma.service_sessions.findFirst({
      where: { store_id: storeId, booking_id: booking.id, status: { in: ACTIVE_SESSION_STATUSES } },
      select: { id: true },
    })) {
      throw new VendixHttpException(ErrorCodes.STATION_005);
    }
    if (booking && (!bookingAllocation || !['confirmed', 'in_service'].includes(bookingAllocation.state))) {
      throw new VendixHttpException(ErrorCodes.STATION_001, 'La reserva no tiene una asignación confirmada.');
    }

    const contactEmail = (booking?.customer?.email ?? dto.contact_email)?.trim().toLowerCase() || null;
    const providerId = bookingAllocation?.provider_id ?? dto.provider_id ?? null;
    // QUI-1167: a walk-in on a station marked `service_optional` may open with no service
    // (only the space and its consumptions). The station is checked below, once loaded.
    const productId: number | null = booking?.product_id ?? dto.product_id ?? null;
    if (booking && dto.product_variant_id) {
      throw new VendixHttpException(ErrorCodes.STATION_009, 'La variante solo se elige en un walk-in; la reserva ya la define.');
    }
    const autoPicked = !bookingAllocation && !dto.station_id;
    // Without a station, the early guard above guarantees a service to pick one with.
    const stationId = bookingAllocation?.station_id ?? dto.station_id ?? await this.pickWalkInStation(storeId, productId!, providerId, dto.planned_end_at, now, excludedStationIds, dto.product_variant_id);
    // QUI-1413: a booking of the station's own service is attended with the conditions it was made with,
    // even if the station stopped taking bookings since then.
    const bookingTerms = termsBelongTo(bookingAllocation?.station_terms, booking?.product_id) ? bookingAllocation!.station_terms : null;
    // A service linked by hand keeps its catalog price and tax: only the station rules were frozen for it.
    const ownServiceTerms = termsOfManualService(bookingTerms) ? null : bookingTerms;
    const liveStation = await this.prisma.service_stations.findFirst({
      where: { id: stationId, store_id: storeId, ...(bookingTerms ? {} : { status: 'active' as const }), capacity: 1 },
      select: {
        id: true,
        name: true,
        booking_product_id: true,
        // deposit_policy / deposit_amount come with STATION_CHARGE_SELECT below.
        deposit_exhausted_policy: true,
        leftover_policy: true,
        rental_billing_mode: true,
        rental_charge_timing: true,
        rental_block_minutes: true,
        rental_block_price: true,
        rental_tax_category_id: true,
        rental_tax_is_inclusive: true,
        ...STATION_CHARGE_SELECT,
        service_optional: true,
        provider_optional: true,
        accumulates_consumption: true,
        pricing_mode: true,
        booking_only: true,
        rental_at_start_same_account: true,
      },
    });
    const station = liveStation && withStationTerms(liveStation, bookingTerms);
    // Paquete estaciones: a booking-only station is never opened as a walk-in.
    if (station && !booking && station.booking_only) {
      throw new VendixHttpException(ErrorCodes.STATION_001, 'Esta estación solo se usa con reserva. Agéndala desde Reservas.');
    }
    if (!productId) {
      // Service usage rule of the station (QUI-1167); the station is only ever service-optional by choice.
      // A station with no linked service at all is used for its space only (cava / mesa VIP): it can never
      // demand a service it does not offer, so the walk-in opens without one instead of a dead-end 400.
      const linkedService = station && !station.service_optional
        ? await this.prisma.service_station_services.findFirst({
            where: {
              store_id: storeId,
              station_id: stationId,
              // Its own booking service is the station itself, not one the walk-in must choose.
              ...(station.booking_product_id ? { product_id: { not: station.booking_product_id } } : {}),
            },
            select: { id: true },
          })
        : null;
      if (!station || resolveStationUsageRules(station, { hasActiveProviders: false, hasServices: Boolean(linkedService) }).service_required) {
        throw new VendixHttpException(ErrorCodes.STATION_001, 'El walk-in requiere un servicio.');
      }
      if (dto.product_variant_id) throw new VendixHttpException(ErrorCodes.STATION_009, 'La variante necesita un servicio.');
      // Provider rule of the same station (QUI-1167 P2-3): a staffed station that does not allow working
      // without a responsible person needs one. Only on this new no-service path; a walk-in with a service
      // keeps the rule it always had (the POS opens those without a provider).
      if (!booking && !providerId && !station.provider_optional) {
        const activeStaff = await this.prisma.service_station_providers.findFirst({
          where: { store_id: storeId, station_id: stationId, provider: { is_active: true } },
          select: { id: true },
        });
        if (stationNeedsProvider(resolveStationUsageRules(station, { hasActiveProviders: Boolean(activeStaff) }), null)) {
          throw new VendixHttpException(ErrorCodes.STATION_001, 'Esta estación exige un responsable. Elige quién la atiende.');
        }
      }
    }
    const [stationService, product] = !productId ? [null, null] : await Promise.all([
      this.prisma.service_station_services.findFirst({ where: { store_id: storeId, station_id: stationId, product_id: productId } }),
      this.prisma.products.findFirst({ where: { id: productId, store_id: storeId }, select: { id: true, name: true, base_price: true, sale_price: true, is_on_sale: true, product_type: true, service_pricing_type: true, state: true, booking_mode: true, service_duration_minutes: true, buffer_minutes: true, rental_pricing_mode: true } }),
    ]);
    if (!station || (productId && product?.product_type !== 'service')) {
      throw new VendixHttpException(ErrorCodes.STATION_001);
    }
    // Walk-in duration variant (S2): its duration wins over the product's, its price over the product's.
    const variant = dto.product_variant_id && productId
      ? await this.prisma.product_variants.findFirst({
          where: { id: dto.product_variant_id, product_id: productId },
          select: { id: true, name: true, sku: true, price_override: true, sale_price: true, is_on_sale: true, service_duration_minutes: true, service_pricing_type: true },
        })
      : null;
    if (dto.product_variant_id && !variant) {
      throw new VendixHttpException(ErrorCodes.PRODUCT_VARIANT_MISMATCH, 'La variante no pertenece al producto.');
    }
    // El servicio tiene que estar asignado a la estación (reserva o walk-in) y,
    // para un walk-in, activo en el catálogo.
    if (product && ((!stationService && !bookingTerms) || (!bookingAllocation && product.state !== 'active'))) {
      throw new VendixHttpException(ErrorCodes.STATION_001, 'El servicio no está activo para esta estación.');
    }
    const customerId = booking?.customer_id ?? dto.customer_id ?? null;
    // Un cliente elegido a mano debe pertenecer a esta tienda (el de la reserva ya viene de ella).
    if (!booking && dto.customer_id) {
      const customer = await this.prisma.users.findFirst({
        where: { id: dto.customer_id, store_users: { some: { store_id: storeId } } },
        select: { id: true },
      });
      if (!customer) throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
    }
    // Consumable deposit (S4): the station rules are copied onto the session; a `required`
    // policy needs an identified customer and the minimum already held or received now.
    const depositPolicy = station.deposit_policy ?? 'none';
    if (dto.deposit && !DEPOSIT_POLICIES.includes(depositPolicy)) {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_011, 'Esta estación no maneja anticipo.');
    }
    if ((depositPolicy === 'required' || dto.deposit) && !customerId) {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002, 'Identifica al cliente para recibir el anticipo.');
    }
    const heldCents = booking && depositPolicy === 'required' ? toCents((await this.deposits.balanceOf({ bookingId: booking.id })).balance) : 0;
    // QUI-1166: when the station has a rental price, the deposit of a booking is the minimum payment of that
    // rental, paid on the booking's order. The consumable wallet check stays for a $0 rental, a walk-in and a
    // booking that already holds a wallet deposit (legacy).
    const bookingCharge = booking && heldCents === 0 && !dto.deposit ? stationBookingCharge(station, booking.quoted_amount) : null;
    const chargesRental = bookingCharge?.mode === 'rental';
    if (chargesRental) {
      await this.assertBookingRentalPaid(storeId, booking!.order_id, bookingCharge!);
    }
    // Required intake items are enforced on walk-in reception (the reservation flow may
    // have collected them earlier through a data-collection submission).
    const intake = await this.prepareIntake(productId, stationId, dto.intake_values, { enforceRequired: !booking, customerId, bookingId: booking?.id ?? null });
    if (providerId) {
      if (bookingAllocation) {
        const [stationProvider, providerService, provider] = await Promise.all([
          this.prisma.service_station_providers.findFirst({ where: { store_id: storeId, station_id: stationId, provider_id: providerId } }),
          this.prisma.provider_services.findFirst({ where: { provider_id: providerId, product_id: productId } }),
          this.prisma.service_providers.findFirst({ where: { id: providerId, store_id: storeId, is_active: true } }),
        ]);
        if (!stationProvider || !providerService || !provider) throw new VendixHttpException(ErrorCodes.STATION_001);
      } else {
        // Walk-in: el técnico debe estar activo, asignado a ESTA estación, con horario
        // que cubra este momento y sin otra atención o reserva que se cruce.
        const [provider, stationProvider] = await Promise.all([
          this.prisma.service_providers.findFirst({ where: { id: providerId, store_id: storeId, is_active: true }, select: { id: true } }),
          this.prisma.service_station_providers.findFirst({ where: { store_id: storeId, station_id: stationId, provider_id: providerId }, select: { id: true } }),
        ]);
        if (!provider || !stationProvider) {
          throw new VendixHttpException(ErrorCodes.STATION_001, 'El técnico no está asignado a esta estación.');
        }
        const walkInEnd = dto.planned_end_at ? new Date(dto.planned_end_at) : new Date(Date.now() + 45 * 60_000);
        const [assessment] = await this.assessProviders(stationId, walkInEnd, [providerId]);
        if (assessment && assessment.status !== 'available') {
          throw new VendixHttpException(ErrorCodes.STATION_001, `No se puede asignar a ${assessment.display_name}: ${assessment.detail}.`);
        }
      }
    } else if (bookingAllocation && product?.booking_mode === 'provider_required') {
      throw new VendixHttpException(ErrorCodes.STATION_001, 'Selecciona un proveedor compatible.');
    }

    const startAt = now;
    let plannedEnd: Date;
    if (bookingAllocation) {
      plannedEnd = bookingAllocation.end_at;
      if (!plannedEnd || plannedEnd <= startAt) {
        throw new VendixHttpException(ErrorCodes.STATION_009);
      }
    } else {
      plannedEnd = walkInPlannedEnd(dto.planned_end_at, variant?.service_duration_minutes ?? product?.service_duration_minutes, now);
      if (plannedEnd <= now) {
        throw new VendixHttpException(ErrorCodes.STATION_009);
      }
    }

    // S18: the station rate and its windows are copied onto the session; a later change of the
    // station never reprices an open session. A station without the new columns = legacy session.
    const hasTimeRate = (station.rental_block_minutes ?? 0) > 0 && Number(station.rental_block_price ?? 0) > 0;
    const windowRows = station.rental_billing_mode && hasTimeRate
      ? termsRateWindows(bookingTerms) ?? await this.prisma.service_station_rate_windows.findMany({
          where: { store_id: storeId, station_id: stationId, is_active: true },
          orderBy: [{ weekday: 'asc' }, { block_order: 'asc' }],
          select: { weekday: true, start_time: true, end_time: true, block_price: true },
        })
      : [];
    const windowsSnapshot = windowRows.map((w) => ({ weekday: w.weekday, start_time: w.start_time, end_time: w.end_time, block_price: Number(w.block_price) }));
    const snapshotColumns: {
      rental_billing_mode?: 'elapsed' | 'planned';
      rental_charge_timing?: 'at_start' | 'at_end';
      rental_block_minutes?: number | null;
      rental_block_price?: Prisma.Decimal | null;
      rate_windows_snapshot?: Prisma.InputJsonValue;
    } = station.rental_billing_mode
      ? {
          // Paquete estaciones: a fixed-price station charges one block, never the clock (planned + rental_flat).
          rental_billing_mode: station.pricing_mode === 'fixed' ? 'planned' : station.rental_billing_mode,
          rental_charge_timing: station.rental_charge_timing ?? 'at_end',
          rental_block_minutes: station.rental_block_minutes ?? null,
          rental_block_price: station.rental_block_price ?? null,
          rate_windows_snapshot: windowsSnapshot,
        }
      : {};
    const rentalSnapshot = readSessionRentalSnapshot(snapshotColumns);
    const tz = windowsSnapshot.length ? await resolveStoreTimezone(this.prisma, storeId) : null;
    const plannedMinutes = Math.max(1, Math.round((plannedEnd.getTime() - startAt.getTime()) / 60_000));
    // QUI-1413: the booking is charged the way it was accepted, even if the station started or stopped charging since.
    const rentalPricingMode = bookingTerms ? termsPricingMode(bookingTerms) : product?.rental_pricing_mode;
    const isRentalProduct = !!rentalPricingMode;
    // Product line price: the variant/catalog price, or for `station_rate` the window-aware quote (qty 1).
    // A booking with frozen terms never reads the published price: it is the one of today.
    let productUnitPrice = ownServiceTerms ? centsToAmount(toCents(booking!.quoted_amount)) : product ? catalogUnitPrice(product, variant) : 0;
    const isStationRate = rentalPricingMode === 'station_rate';
    // A frozen booking quote is a gross (station tax already inside), not a published price.
    let productPriceIsGross = false;
    if (isStationRate) {
      if (!snapshotHasTimeRate(rentalSnapshot)) {
        throw new VendixHttpException(ErrorCodes.STATION_009, 'La estación no tiene tarifa por tiempo configurada.');
      }
      // A booking is charged at its frozen quote: the block-multiple rule applied when it was quoted, not at
      // check-in (arriving late must not break it). Without a frozen amount, re-quote the booked span.
      const frozenCents = booking ? toCents(booking.quoted_amount) : 0;
      if (booking && frozenCents > 0) {
        productUnitPrice = centsToAmount(frozenCents);
        productPriceIsGross = true;
      } else {
        const quoteStart = booking && bookingAllocation?.start_at ? bookingAllocation.start_at : startAt;
        const quoteMinutes = booking
          ? Math.round((plannedEnd.getTime() - quoteStart.getTime()) / 60_000)
          : (variant?.service_duration_minutes ?? product?.service_duration_minutes ?? 0);
        // Paquete estaciones: a fixed-price station charges one block, whatever the time (same as its quote).
        const fixedPrice = station.pricing_mode === 'fixed';
        if (!fixedPrice && (!quoteMinutes || quoteMinutes <= 0 || quoteMinutes % rentalSnapshot.block_minutes !== 0)) {
          throw new VendixHttpException(ErrorCodes.STATION_009, 'La duración debe ser un múltiplo del bloque de tarifa de la estación.');
        }
        const quoteBlocks = fixedPrice ? 1 : quoteMinutes / rentalSnapshot.block_minutes;
        productUnitPrice = priceRentalBlocks(rentalSnapshot, quoteStart, quoteBlocks, tz).totalCents / 100;
      }
    }
    const productLineName = !product ? '' : variant ? `${product.name} - ${variant.name || variant.sku}` : product.name;
    // H-2: a station_rate rental is taxed with the station's rental tax (the one its quote used), never the product's.
    const productLinePricing = async (tx: Prisma.TransactionClient) => {
      if (isStationRate) {
        const rows = await this.shippingTax.taxRowsForCategory(tx, {
          tax_category_id: station.rental_tax_category_id ?? null,
          tax_is_inclusive: station.rental_tax_is_inclusive ?? true,
          store_id: storeId,
        });
        return productPriceIsGross ? buildSessionGrossTaxedLine(productUnitPrice, 1, rows) : buildSessionTaxedLine(productUnitPrice, 1, rows);
      }
      // It was free when it was booked: the tax its service has today does not reach it.
      if (ownServiceTerms) return buildSessionTaxedLine(productUnitPrice, 1, []);
      const taxRows = await resolveFullTaxRowsByProductId(tx, [product!.id]);
      return buildSessionTaxedLine(productUnitPrice, 1, taxRows.get(product!.id) ?? []);
    };
    // Consumable deposit minimum (S4 / paquete estaciones): the configured value is the MINIMUM. A fixed amount,
    // or a percent of the expected account (booking quote, or service plus planned rental of a walk-in).
    const depositBase = booking
      ? booking.quoted_amount
      : centsToAmount(toCents(productUnitPrice) + (!isRentalProduct ? plannedRentalCents(rentalSnapshot, station.pricing_mode, startAt, plannedMinutes, tz) : 0));
    const requiredDepositCents = depositPolicy !== 'none' && !chargesRental ? stationDepositMinimumCents(station, depositBase) : 0;
    if (!chargesRental && depositPolicy === 'required' && heldCents + toCents(dto.deposit?.amount) < requiredDepositCents) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_DEPOSIT_008,
        `Esta estación exige un anticipo de ${formatMoneyEs(requiredDepositCents)} para iniciar la atención.`,
      );
    }
    // Paquete estaciones (S3): the rental charged `at_start` now lives on the session's own account. Only a booking
    // order that already holds the rental and cannot be taken (paid online / billed) stays as the rental order.
    const rentalAtStart = rentalSnapshot?.charge_timing === 'at_start' && (isRentalProduct || snapshotHasTimeRate(rentalSnapshot));
    // P2-1: a station configured before the package keeps its rental «al abrir» on its own order (`SVC-<id>-R`)
    // until the store turns on «en la misma cuenta» (`rental_at_start_same_account`).
    const rentalOwnOrder = rentalAtStart && !station.rental_at_start_same_account;
    // Paquete estaciones (cierre) S3: the deposit lives on the account for every new session, except a booking
    // that already holds wallet deposits (received before the change): that attention keeps the previous flow.
    const depositOnOrder = !(booking && (await this.deposits.bookingHoldsWalletDepositsInTx(this.prisma, storeId, booking.id)));

    const currency = await this.settings.getStoreCurrency();
    let depositEvent: ServiceDepositReceivedEvent | null = null;
    let result: { id: number; order_id: number | null; rental_order_id: number | null; station_id: number; booking_id: number | null; status: string; access_token: string; access_token_id: number; access_expires_at: Date; email_delivery_status: string; access_url: string | null };
    try {
      result = await this.prisma.$transaction(async (tx) => {
      let orderId = booking?.order_id ?? null;
      let rentalOrderId: number | null = null;
      let bookingHoldsRental = false;
      // Hotfix: a closed POS sale holding the booked service stays as is; the attention gets its own account.
      let keepsSaleOrder = false;
      // QUI-1166: one order per reservation. A presential booking order that is still open (`draft`/`created`),
      // holds only this booking, has no live invoice and no charge in flight is taken by the session as ITS
      // order: the rental (and what was paid for it), the consumption and the balance live together. It goes back
      // to `draft` for the session. Any other booking order keeps the previous flow (rental order + SVC account).
      let takesBookingOrder = false;
      let bookingOrderBalance: { paidCents: number; owedCents: number } | null = null;
      let chargeInFlight = false;
      let bookingOrderChannel: string | null = null;
      if (orderId) {
        const order = await tx.orders.findFirst({
          where: { id: orderId, store_id: storeId },
          select: {
            id: true,
            state: true,
            service_session_id: true,
            channel: true,
            created_by_user_id: true,
            delivery_type: true,
            ...BOOKING_ORDER_PAID_SELECT,
          },
        });
        // A booking order that already holds the rental line (paid online) is the RENTAL order of the
        // session (S11): it never takes `service_session_id`, and the consumption gets its own order.
        // The reservation writers (admin booking, prepay link, checkout) create the line through the orders
        // service without a kind, so a line of the booked rental product also counts as the rental line.
        const rentalLine = order
          ? await tx.order_items.findFirst({
              where: {
                order_id: orderId,
                cancelled_at: null,
                OR: [{ service_line_kind: RENTAL_LINE_KIND }, ...(isRentalProduct ? [{ product_id: productId, service_line_kind: null }] : [])],
              },
              select: { id: true, service_line_kind: true },
            })
          : null;
        bookingHoldsRental = !!rentalLine;
        bookingOrderChannel = order?.channel ?? null;
        const takeable = order ? await this.bookingOrderTakeable(tx, storeId, order, booking!.id, booking!.product_id) : 'no';
        takesBookingOrder = takeable === 'yes';
        chargeInFlight = takeable === 'charge_in_flight';
        // The stored `total_paid`/`remaining_balance` of a booking order are not maintained by `OrdersService.create`:
        // the session account starts from its settled payments, the same rule the separate rental order was closed by.
        if (takesBookingOrder) bookingOrderBalance = rentalOrderBalance(order!);
        if (bookingHoldsRental && takesBookingOrder) {
          if (rentalLine!.service_line_kind !== RENTAL_LINE_KIND) {
            await tx.order_items.updateMany({ where: { id: rentalLine!.id, order_id: orderId }, data: { service_line_kind: RENTAL_LINE_KIND } });
          }
        } else if (bookingHoldsRental) {
          // A rental order takes nothing else, so any live state is valid (paid online, or `created` by a prepay link).
          if (order!.state === 'cancelled' || order!.service_session_id) {
            throw new VendixHttpException(ErrorCodes.STATION_006, 'La orden vinculada no está disponible para esta atención.');
          }
          if (rentalLine!.service_line_kind !== RENTAL_LINE_KIND) {
            await tx.order_items.updateMany({ where: { id: rentalLine!.id, order_id: orderId }, data: { service_line_kind: RENTAL_LINE_KIND } });
          }
          rentalOrderId = orderId;
          orderId = null;
        } else if (order && !takesBookingOrder && !chargeInFlight && (await this.isKeptPosSaleOrder(tx, order, booking!.cart_item_id))) {
          // Hotfix (reserva cobrada en el POS): the booking was sold as a line of a POS sale that is already closed
          // (or holds other lines): that sale stays as it is (never reopened) and the attention opens its own
          // account. The sold service line is not added again and the booking keeps pointing at its sale; the
          // deposit paid on the sale moves to the new account below (`moveToOrderInTx`).
          keepsSaleOrder = true;
          orderId = null;
        } else if (!order || !(['draft', 'processing'].includes(order.state) || takesBookingOrder) || order.service_session_id) {
          throw new VendixHttpException(
            ErrorCodes.STATION_006,
            chargeInFlight
              ? 'La reserva tiene un cobro en curso (enlace de pago abierto o pago por confirmar). Espera a que se complete o anúlalo antes de iniciar.'
              : 'La orden vinculada no está disponible para esta atención.',
          );
        }
      }

      const session = await tx.service_sessions.create({
        data: {
          store_id: storeId, station_id: stationId, product_id: productId, booking_id: booking?.id ?? null, order_id: orderId, contact_email: contactEmail, status: 'open', opened_at: now, updated_at: now,
          ...snapshotColumns,
          accumulates_consumption: station.accumulates_consumption ?? true,
          deposit_on_order: depositOnOrder,
          ...(snapshotColumns.rental_billing_mode != null && station.pricing_mode === 'fixed' ? { rental_flat: true } : {}),
          ...(rentalOrderId ? { rental_order_id: rentalOrderId } : {}),
          // A rental-mode booking paid its deposit on the order: no consumable deposit rules on the session, unless the
          // station is in «recargar» mode (QUI-1189): then the rules are copied so the consumption is capped at what
          // the customer already paid (the booking prepayment plus the deposits) and can be recharged.
          ...(station.deposit_policy && (!chargesRental || station.deposit_exhausted_policy === 'recharge')
            ? {
                deposit_policy: station.deposit_policy,
                // A priced booking already satisfied the requirement with its rental prepayment rule: no «Requerido» amount.
                deposit_required_amount: chargesRental ? null : requiredDepositCents > 0 ? centsToAmount(requiredDepositCents) : (station.deposit_amount ?? null),
                deposit_exhausted_policy: station.deposit_exhausted_policy,
                leftover_policy: station.leftover_policy,
              }
            : {}),
        },
      });

      if (bookingAllocation) {
        await this.allocationCoordinator.transferBookingToSession(tx, {
          storeId,
          bookingId: booking!.id,
          allocationId: bookingAllocation.id,
          sessionId: session.id,
          startAt,
        });
      }

      if (!orderId) {
        const orderNumber = `SVC-${session.id}`;
        const order = await tx.orders.create({
          data: {
            store_id: storeId,
            created_by_user_id: userId ?? null,
            customer_id: customerId,
            order_number: orderNumber,
            state: 'draft',
            // Presential consumption (A11 / D6): an online booking's session order is still a POS order.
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
            service_session_id: session.id,
            updated_at: now,
          },
          select: { id: true },
        });
        orderId = order.id;
        await tx.service_sessions.updateMany({ where: { id: session.id, store_id: storeId }, data: { order_id: orderId } });
        // The booking keeps pointing at the order that holds its rental line.
        if (booking && !bookingHoldsRental && !keepsSaleOrder) await tx.bookings.updateMany({ where: { id: booking.id, store_id: storeId }, data: { order_id: orderId } });

        // The rental product line goes to the rental order (at_start) or is already on the booking's order
        // (or on the POS sale that sold it: `keepsSaleOrder`).
        if (product && !bookingHoldsRental && !keepsSaleOrder && !(rentalOwnOrder && isRentalProduct)) {
          // El servicio entra con SU impuesto (incluido o sumado según se configuró).
          const pricing = await productLinePricing(tx);
          await tx.order_items.create({
            data: {
              order_id: orderId,
              service_session_id: session.id,
              product_id: product.id,
              ...(variant ? { product_variant_id: variant.id } : {}),
              product_name: productLineName,
              quantity: 1,
              item_type: 'service',
              ...(isRentalProduct ? { service_line_kind: RENTAL_LINE_KIND } : {}),
              updated_at: now,
              ...pricing,
            },
          });
          await this.recalcOrderTotals(tx, orderId, now);
        }
      } else {
        const linked = await tx.orders.updateMany({
          where: {
            id: orderId,
            store_id: storeId,
            state: { in: takesBookingOrder ? [...MERGEABLE_BOOKING_ORDER_STATES] : ['draft', 'processing'] },
            service_session_id: null,
          },
          data: {
            service_session_id: session.id,
            updated_at: now,
            ...(takesBookingOrder && bookingOrderBalance
              ? {
                  state: 'draft' as const,
                  total_paid: centsToAmount(bookingOrderBalance.paidCents),
                  remaining_balance: centsToAmount(bookingOrderBalance.owedCents),
                }
              : {}),
            // S2: an online booking order consumed in the store goes to the presential lane (same rule as a QR table).
            ...(takesBookingOrder && bookingOrderChannel === 'ecommerce' ? { delivery_type: 'dine_in' as const } : {}),
          },
        });
        if (linked.count !== 1) throw new VendixHttpException(ErrorCodes.STATION_006);
      }

      // S11 / D5 `at_start` (paquete estaciones S3): the planned rental is charged on the SAME account from the
      // opening, so the deposit and the consumption cover it too. A rental product line is already the rental
      // (added above), and a booking order that holds the rental keeps it (taken or as the rental order).
      if (rentalOwnOrder && !rentalOrderId && !(takesBookingOrder && bookingHoldsRental)) {
        rentalOrderId = await this.createAtStartRentalOrder(tx, {
          storeId, sessionId: session.id, userId: userId ?? null, customerId, currency, now,
          station, rentalSnapshot, startAt, plannedMinutes, tz,
          productLine: isRentalProduct && product ? { productId: product.id, variantId: variant?.id ?? null, name: productLineName, pricing: await productLinePricing(tx) } : null,
        });
      }
      if (rentalAtStart && !rentalOwnOrder && !isRentalProduct && !rentalOrderId && !bookingHoldsRental && snapshotHasTimeRate(rentalSnapshot)) {
        const blocks = station.pricing_mode === 'fixed' ? 1 : rentalBlocksPlanned(plannedMinutes, rentalSnapshot.block_minutes);
        const priced = priceRentalBlocks(rentalSnapshot, startAt, blocks, tz);
        const taxRows = await this.shippingTax.taxRowsForCategory(tx, {
          tax_category_id: station.rental_tax_category_id ?? null,
          tax_is_inclusive: station.rental_tax_is_inclusive ?? true,
          store_id: storeId,
        });
        await tx.order_items.create({
          data: {
            order_id: orderId!,
            service_session_id: session.id,
            product_id: null,
            product_name: `${RENTAL_LINE_PREFIX}${station.name}`,
            quantity: priced.quantity,
            item_type: 'service',
            service_line_kind: RENTAL_LINE_KIND,
            updated_at: now,
            ...buildSessionTaxedLine(priced.unitPrice, priced.quantity, taxRows),
          },
        });
        await this.recalcOrderTotals(tx, orderId!, now);
      }

      // Tie pre-existing booking lines to this service session as well. The
      // composite FK then prevents a line from being attached to another
      // session than its owning order.
      await tx.order_items.updateMany({
        where: { order_id: orderId, service_session_id: null },
        data: { service_session_id: session.id, updated_at: now },
      });

      if (!bookingAllocation) {
        await this.allocationCoordinator.allocateSession(tx, {
          storeId,
          sessionId: session.id,
          stationId,
          providerId,
          startAt,
          endAt: plannedEnd,
        });
      }

      if (booking) {
        const checkedIn = await tx.bookings.updateMany({
          where: { id: booking.id, store_id: storeId, status: { in: ['confirmed', 'arriving', 'in_progress'] } },
          data: { status: 'in_progress', checked_in_at: booking.checked_in_at ?? now, updated_at: now },
        });
        if (checkedIn.count !== 1) throw new VendixHttpException(ErrorCodes.STATION_006);
      }

      // S5: the deposits of the booking now belong to the session too; S4: the deposit
      // received while opening; S8: recharge mode caps the account at what was received.
      if (booking) await this.deposits.linkBookingToSessionInTx(tx, booking.id, session.id, storeId);
      if (dto.deposit) {
        const received = await this.deposits.receiveInTx(tx, {
          store_id: storeId,
          customer_id: customerId,
          booking_id: booking?.id ?? null,
          session_id: session.id,
          amount: dto.deposit.amount,
          method: dto.deposit.method,
          store_payment_method_id: dto.deposit.store_payment_method_id ?? null,
          bank_account_id: dto.deposit.bank_account_id ?? null,
          in_person_only: true,
          request_id: dto.deposit.request_id,
          user_id: userId ?? null,
        });
        depositEvent = received.event;
      }
      // The booking deposit paid on the booking order (or not on any order yet) becomes a payment of this account.
      if (depositOnOrder && DEPOSIT_POLICIES.includes(depositPolicy)) {
        await this.deposits.moveToOrderInTx(tx, { store_id: storeId, booking_id: booking?.id ?? null, session_id: session.id, order_id: orderId!, user_id: userId ?? null });
      }
      if (DEPOSIT_POLICIES.includes(depositPolicy) && station.deposit_exhausted_policy === 'recharge') {
        const held = await this.deposits.balanceOfInTx(tx, { store_id: storeId, sessionId: session.id, bookingId: booking?.id ?? null });
        // QUI-1189: a booking session is capped by the item check; its budget row only covers what the account owes.
        const budgetCents = await this.depositBudgetCentsInTx(tx, storeId, { id: session.id, booking_id: booking?.id ?? null, rental_order_id: rentalOrderId, deposit_policy: depositPolicy }, orderId, held);
        if (budgetCents != null) {
          await writeDepositBudget(tx, { storeId, sessionId: session.id, orderId: orderId!, amountCents: budgetCents, currency });
        }
      }

      if (dto.subject) {
        await tx.service_subjects.create({ data: { store_id: storeId, session_id: session.id, subject_type: dto.subject.subject_type, label: dto.subject.label, metadata: dto.subject.metadata as Prisma.InputJsonValue | undefined } });
      }
        await this.persistIntake(tx, storeId, intake, { service_session_id: session.id, customer_id: customerId, booking_id: booking?.id ?? null, order_id: orderId });
        await this.writeProgress(tx, storeId, session.id, 'opened', userId ?? null, 'Atención iniciada');
        const access = await this.sessionAccess.createAccessToken(tx, storeId, session.id, new Date(Math.max(plannedEnd.getTime() + 24 * 60 * 60 * 1000, Date.now() + 24 * 60 * 60 * 1000)));
        if (contactEmail) {
          await tx.service_session_email_deliveries.create({
            data: { store_id: storeId, session_id: session.id, token_id: access.token_id, idempotency_key: `service-session-token:${access.token_id}`, recipient: contactEmail, status: 'pending' },
          });
        }
        return { id: session.id, order_id: orderId, rental_order_id: rentalOrderId, station_id: stationId, booking_id: booking?.id ?? null, status: 'open', access_token: access.token, access_token_id: access.token_id, access_expires_at: access.expires_at, email_delivery_status: contactEmail ? 'pending' : 'no_email', access_url: null };
      });
    } catch (error) {
      if (autoPicked && excludedStationIds.length < MAX_WALK_IN_PICK_RETRIES && this.isStationTaken(error)) {
        return this.openAttempt(dto, [...excludedStationIds, stationId]);
      }
      if (this.isUniqueConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_005);
      throw error;
    }

    this.deposits.announceReceived(depositEvent);
    if (contactEmail) result.email_delivery_status = await this.sendAccessEmail(storeId, result);
    result.access_url = await this.buildAccessUrl(storeId, result.access_token);

    this.emit(storeId, result.id, 'opened', { status: 'open' });
    delete (result as Partial<typeof result>).access_token_id;
    return result;
  }

  /**
   * Walk-in sin estación: elige una estación elegible para [ahora, fin previsto). Sin
   * ninguna, mantiene el error de siempre (falta indicar la estación).
   */
  private async pickWalkInStation(storeId: number, productId: number, providerId: number | null, plannedEndAt: string | undefined, now: Date, excludedStationIds: number[] = [], variantId?: number) {
    const product = await this.prisma.products.findFirst({ where: { id: productId, store_id: storeId }, select: { service_duration_minutes: true } });
    const variant = variantId
      ? await this.prisma.product_variants.findFirst({ where: { id: variantId, product_id: productId }, select: { service_duration_minutes: true } })
      : null;
    const stationId = await this.allocationCoordinator.pickStation(this.prisma, {
      storeId,
      productId,
      providerId,
      startAt: now,
      endAt: walkInPlannedEnd(plannedEndAt, variant?.service_duration_minutes ?? product?.service_duration_minutes, now),
      requireIdle: true,
      ...(excludedStationIds.length ? { excludeStationIds: excludedStationIds } : {}),
    });
    if (!stationId) throw new VendixHttpException(ErrorCodes.STATION_009, 'Indica una reserva o una estación para walk-in.');
    return stationId;
  }

  /**
   * Disponibilidad del personal para iniciar una atención YA en una estación:
   * - `no_schedule`: no tiene ningún horario configurado.
   * - `off_schedule`: tiene horario, pero hoy/ahora no trabaja (o tiene excepción).
   * - `busy`: ya está en otra atención o tiene una reserva que se cruza.
   * - `available`: se puede asignar.
   * Sin `providerIds` evalúa el personal asignado a la estación.
   */
  async assessProviders(stationId: number, plannedEnd: Date, providerIds?: number[]) {
    const { storeId } = this.requireContext();
    const now = new Date();
    const ids = providerIds ?? (await this.prisma.service_station_providers.findMany({
      where: { store_id: storeId, station_id: stationId },
      select: { provider_id: true },
    })).map((row) => row.provider_id);
    if (!ids.length) return [];
    const timezone = await resolveStoreTimezone(this.prisma, storeId);
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(now).map((part) => [part.type, part.value]),
    ) as Record<string, string>;
    const localDate = `${parts.year}-${parts.month}-${parts.day}`;
    const weekday = new Date(`${localDate}T00:00:00.000Z`).getUTCDay();
    const nowMinutes = Number(parts.hour) * 60 + Number(parts.minute);
    const endParts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(plannedEnd).map((part) => [part.type, part.value]),
    ) as Record<string, string>;
    const endMinutes = Math.max(nowMinutes + 1, Number(endParts.hour) * 60 + Number(endParts.minute));
    const toMinutes = (hhmm: string) => {
      const [h, m] = hhmm.split(':').map(Number);
      return h * 60 + m;
    };

    const [providers, schedules, exceptions, allocations, bookings] = await Promise.all([
      this.prisma.service_providers.findMany({ where: { id: { in: ids }, store_id: storeId }, select: { id: true, display_name: true, is_active: true, allows_concurrent_services: true } }),
      this.businessHours.loadProviderBlocks(ids),
      this.prisma.provider_exceptions.findMany({ where: { provider_id: { in: ids }, date: new Date(`${localDate}T00:00:00.000Z`) }, select: { provider_id: true, is_unavailable: true, custom_start_time: true, custom_end_time: true } }),
      this.prisma.service_allocations.findMany({
        where: {
          store_id: storeId, provider_id: { in: ids }, state: { in: ACTIVE_ALLOCATIONS },
          start_at: { lt: plannedEnd }, end_at: { gt: now },
          OR: [{ expires_at: null }, { expires_at: { gt: now } }],
          // QUI-1151: the allocation of a cancelled booking or of a cancelled order is free.
          AND: [ALLOCATION_OF_OCCUPYING_BOOKING],
        },
        select: { provider_id: true, station_id: true, session_id: true, booking_id: true },
      }),
      this.prisma.bookings.findMany({
        where: { store_id: storeId, provider_id: { in: ids }, date: new Date(`${localDate}T00:00:00.000Z`), status: { in: ['pending', 'confirmed', 'arriving', 'in_progress', 'attending'] }, AND: [BOOKING_ORDER_NOT_CANCELLED] },
        select: { provider_id: true, start_time: true, end_time: true },
      }),
    ]);
    const stationNames = new Map(
      (await this.prisma.service_stations.findMany({ where: { store_id: storeId, id: { in: [...new Set(allocations.map((a) => a.station_id))] } }, select: { id: true, name: true } }))
        .map((station) => [station.id, station.name]),
    );

    return providers.map((provider) => {
      const base = { provider_id: provider.id, display_name: provider.display_name };
      if (!provider.is_active) return { ...base, status: 'inactive' as const, detail: 'Inactivo' };
      const own = schedules.filter((s) => s.provider_id === provider.id);
      if (!own.length) return { ...base, status: 'no_schedule' as const, detail: 'No tiene horario configurado' };
      const exception = exceptions.find((e) => e.provider_id === provider.id);
      if (exception?.is_unavailable && !exception.custom_start_time) {
        return { ...base, status: 'off_schedule' as const, detail: 'Hoy no trabaja (excepción de horario)' };
      }
      const byWeekday = new Map<number, ClockWindow[]>();
      for (const s of own) {
        const list = byWeekday.get(s.day_of_week) ?? [];
        list.push({ start_time: s.start_time, end_time: s.end_time });
        byWeekday.set(s.day_of_week, list);
      }
      if (exception?.custom_start_time && exception.custom_end_time) {
        byWeekday.set(weekday, [{ start_time: exception.custom_start_time, end_time: exception.custom_end_time }]);
      }
      const spans = windowsForDate(byWeekday, weekday);
      if (!spans.some((s) => nowMinutes >= s.startMin && nowMinutes < s.endMin)) {
        return { ...base, status: 'off_schedule' as const, detail: spans.length ? 'Fuera de su horario en este momento' : 'Hoy no trabaja según su horario' };
      }
      // QUI-1168: a provider that attends simultaneous services is never busy here; it can be the
      // responsible person of several stations at once (the station occupancy is checked apart).
      if (provider.allows_concurrent_services === true) return { ...base, status: 'available' as const, detail: null };
      const allocation = allocations.find((a) => a.provider_id === provider.id);
      if (allocation) {
        const where = stationNames.get(allocation.station_id) ?? 'otra estación';
        return { ...base, status: 'busy' as const, detail: allocation.session_id ? `Atendiendo en ${where}` : `Reservado en ${where}` };
      }
      const booking = bookings.find((b) => b.provider_id === provider.id && toMinutes(b.start_time) < endMinutes && toMinutes(b.end_time) > nowMinutes);
      if (booking) return { ...base, status: 'busy' as const, detail: `Tiene una reserva de ${booking.start_time} a ${booking.end_time}` };
      return { ...base, status: 'available' as const, detail: null };
    });
  }

  /**
   * Formulario de recepción de la atención: el configurado en la estación manda; si la
   * estación no tiene, el vinculado explícitamente al servicio (sin fallback a la default).
   */
  private async resolveIntakeTemplate(productId: number | null | undefined, stationId?: number | null): Promise<IntakeTemplate | null> {
    const { storeId } = this.requireContext();
    if (stationId) {
      const station = await this.prisma.service_stations.findFirst({
        where: { id: stationId, store_id: storeId },
        select: { intake_template_id: true },
      });
      if (station?.intake_template_id) {
        const template = await this.templates.getActiveTemplateById(station.intake_template_id);
        if (template) return template as unknown as IntakeTemplate;
      }
    }
    if (!productId) return null;
    return (await this.templates.getLinkedTemplateForProduct(productId)) as IntakeTemplate | null;
  }

  async getIntakeTemplate(productId: number | undefined, stationId?: number) {
    this.requireContext();
    return { template: await this.resolveIntakeTemplate(productId, stationId) };
  }

  /** Valores actuales del perfil del cliente para los campos `customer` del formulario de recepción. */
  async getIntakePrefill(productId: number | undefined, customerId: number, stationId?: number) {
    const { storeId } = this.requireContext();
    const template = await this.resolveIntakeTemplate(productId, stationId);
    if (!template) return { values: [] };
    const customerFields = this.collectIntakeItems(template)
      .map((item) => item.metadata_field)
      .filter((field) => field.entity_type === 'customer' && field.store_id === storeId);
    if (!customerFields.length) return { values: [] };
    const fieldById = new Map(customerFields.map((field) => [field.id, field]));
    const rows = await this.prisma.entity_metadata_values.findMany({
      where: { store_id: storeId, entity_type: 'customer', entity_id: customerId, field_id: { in: [...fieldById.keys()] } },
      select: { field_id: true, entity_type: true, value_text: true, value_number: true, value_date: true, value_bool: true, value_json: true },
    });
    return {
      values: rows.map((row) => ({ field_id: row.field_id, value: this.readStoredValue(fieldById.get(row.field_id)!.field_type, row) })),
    };
  }

  private collectIntakeItems(template: IntakeTemplate): IntakeItem[] {
    const items: IntakeItem[] = [];
    const walk = (sections?: IntakeSection[]) => {
      for (const section of sections ?? []) {
        items.push(...(section.items ?? []));
        walk(section.child_sections);
      }
    };
    for (const tab of template.tabs ?? []) walk(tab.sections);
    walk(template.sections);
    return items;
  }

  /**
   * Valida `intake_values` contra la plantilla vinculada y los convierte a columnas de
   * entity_metadata_values con el mismo mapeo por field_type del formulario de recolección
   * (number→value_number, checkbox→value_bool, date→value_date, resto→value_text).
   */
  private async prepareIntake(
    productId: number | null,
    stationId: number,
    values: ServiceIntakeValueDto[] | undefined,
    options: { enforceRequired: boolean; customerId: number | null; bookingId: number | null },
  ): Promise<PreparedIntake> {
    const { storeId } = this.requireContext();
    const submitted = values ?? [];
    const template = await this.resolveIntakeTemplate(productId, stationId);
    if (!template) {
      if (submitted.length) {
        throw new VendixHttpException(ErrorCodes.STATION_013, 'Este servicio no tiene campos de recepción configurados.');
      }
      return null;
    }
    const items = this.collectIntakeItems(template).filter((item) => item.metadata_field?.is_active !== false && item.metadata_field?.store_id === storeId);
    const itemByField = new Map(items.map((item) => [item.metadata_field_id, item]));
    const valueByField = new Map<number, ServiceIntakeValueDto['value']>();
    for (const entry of submitted) {
      if (!itemByField.has(entry.field_id)) {
        throw new VendixHttpException(ErrorCodes.STATION_013, 'La atención incluye campos que no están configurados para el servicio.');
      }
      if (valueByField.has(entry.field_id)) {
        throw new VendixHttpException(ErrorCodes.STATION_013, `El campo "${itemByField.get(entry.field_id)!.metadata_field.label}" está repetido.`);
      }
      valueByField.set(entry.field_id, entry.value ?? null);
    }

    const entries: Array<{ field: IntakeField; columns: IntakeValueColumns }> = [];
    const missingRequired: IntakeItem[] = [];
    for (const item of items) {
      const field = item.metadata_field;
      const columns = this.toValueColumns(field, valueByField.get(field.id));
      if (columns) entries.push({ field, columns });
      // Una casilla obligatoria sin marcar se trata como no respondida.
      const answered = columns !== null && columns.value_bool !== false;
      if (!answered && item.is_required && options.enforceRequired) missingRequired.push(item);
    }

    if (missingRequired.length) {
      // Un campo de cliente/reserva obligatorio ya guardado en el perfil cuenta como respondido.
      const storedRows = await this.findStoredValues(storeId, missingRequired.map((item) => item.metadata_field), {
        customer_id: options.customerId,
        booking_id: options.bookingId,
      });
      const answered = new Set(storedRows.filter((row) => ![null, false].includes(this.readStoredValue(itemByField.get(row.field_id)!.metadata_field.field_type, row) as null | false)).map((row) => row.field_id));
      const firstMissing = missingRequired.find((item) => !answered.has(item.metadata_field_id));
      if (firstMissing) {
        throw new VendixHttpException(ErrorCodes.STATION_007, `El campo "${firstMissing.metadata_field.label}" es obligatorio para este servicio.`);
      }
    }
    return { templateId: template.id, entries };
  }

  private toValueColumns(field: IntakeField, raw: ServiceIntakeValueDto['value'] | undefined): IntakeValueColumns | null {
    const empty: IntakeValueColumns = { value_text: null, value_number: null, value_date: null, value_bool: null };
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string' && !raw.trim()) return null;
    switch (field.field_type) {
      case 'number': {
        const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
        if (typeof raw === 'boolean' || !Number.isFinite(parsed)) {
          throw new VendixHttpException(ErrorCodes.STATION_013, `El campo "${field.label}" debe ser numérico.`);
        }
        return { ...empty, value_number: parsed };
      }
      case 'checkbox': {
        if (raw === true || raw === 'true') return { ...empty, value_bool: true };
        if (raw === false || raw === 'false') return { ...empty, value_bool: false };
        throw new VendixHttpException(ErrorCodes.STATION_013, `El campo "${field.label}" debe ser verdadero o falso.`);
      }
      case 'date': {
        const date = typeof raw === 'string' ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) ? `${raw.trim()}T00:00:00.000Z` : raw.trim()) : null;
        if (!date || Number.isNaN(date.getTime())) {
          throw new VendixHttpException(ErrorCodes.STATION_013, `El campo "${field.label}" debe ser una fecha válida.`);
        }
        return { ...empty, value_date: date };
      }
      default:
        return { ...empty, value_text: String(raw).trim() };
    }
  }

  private async persistIntake(tx: Prisma.TransactionClient, storeId: number, intake: PreparedIntake, ctx: EntityContext) {
    if (!intake) return;
    const now = new Date();
    for (const { field, columns } of intake.entries) {
      const entityId = resolveEntityId(field.entity_type, ctx);
      if (!entityId) {
        this.logger.warn(`Intake field ${field.id} (${field.entity_type}) skipped: no entity in session ${ctx.service_session_id}`);
        continue;
      }
      const entityType = field.entity_type as entity_type_enum;
      // tx no aplica scope: el campo ya se validó contra la plantilla de esta tienda y
      // store_id se fija explícitamente al crear.
      await tx.entity_metadata_values.upsert({
        where: { field_id_entity_type_entity_id: { field_id: field.id, entity_type: entityType, entity_id: entityId } },
        create: { store_id: storeId, field_id: field.id, entity_type: entityType, entity_id: entityId, ...columns },
        update: { ...columns, updated_at: now },
      });
    }
  }

  private async findStoredValues(storeId: number, fields: IntakeField[], ctx: EntityContext): Promise<StoredMetadataValue[]> {
    const queries = buildEntityQueries(ctx);
    if (!queries.length || !fields.length) return [];
    return this.prisma.entity_metadata_values.findMany({
      where: {
        store_id: storeId,
        field_id: { in: fields.map((field) => field.id) },
        OR: queries.map((q) => ({ entity_type: q.entityType as entity_type_enum, entity_id: q.entityId })),
      },
      select: { field_id: true, entity_type: true, value_text: true, value_number: true, value_date: true, value_bool: true, value_json: true },
    });
  }

  private readStoredValue(fieldType: string, row: StoredMetadataValue): unknown {
    switch (fieldType) {
      case 'number':
        return row.value_number !== null ? Number(row.value_number) : null;
      case 'checkbox':
        return row.value_bool;
      case 'date':
        return row.value_date ? row.value_date.toISOString().slice(0, 10) : null;
      default:
        return row.value_text ?? (row.value_json as unknown) ?? null;
    }
  }

  private async buildIntakeSummary(session: { id: number; station_id: number; product_id: number | null; booking_id: number | null; order_id: number | null }, customerId: number | null) {
    const { storeId } = this.requireContext();
    const template = await this.resolveIntakeTemplate(session.product_id, session.station_id);
    if (!template) return null;
    const fields = this.collectIntakeItems(template).map((item) => item.metadata_field).filter((field) => field.store_id === storeId);
    const ctx: EntityContext = { service_session_id: session.id, customer_id: customerId, booking_id: session.booking_id, order_id: session.order_id };
    const rows = await this.findStoredValues(storeId, fields, ctx);
    return {
      template_id: template.id,
      template_name: template.name,
      answers: fields.map((field) => {
        const entityId = resolveEntityId(field.entity_type, ctx);
        const row = entityId ? rows.find((r) => r.field_id === field.id && r.entity_type === field.entity_type) : undefined;
        return { field_id: field.id, label: field.label, field_type: field.field_type, entity_type: field.entity_type, value: row ? this.readStoredValue(field.field_type, row) : null };
      }),
    };
  }

  private async buildAccessUrl(storeId: number, token: string): Promise<string | null> {
    try {
      const domain = await this.prisma.domain_settings.findFirst({
        where: { store_id: storeId, app_type: 'STORE_ECOMMERCE', status: 'active' },
        select: { hostname: true },
      }) ?? await this.prisma.domain_settings.findFirst({
        where: { store_id: storeId, is_primary: true, status: 'active' },
        select: { hostname: true },
      });
      return domain?.hostname ? `https://${domain.hostname}/seguimiento-servicio/${encodeURIComponent(token)}` : null;
    } catch {
      return null;
    }
  }

  private async sendAccessEmail(storeId: number, issued: { id: number; access_token_id: number; access_token: string }): Promise<string> {
    try {
      return await this.sendAccessEmailAttempt(storeId, issued);
    } catch (error) {
      // Opening an attention must remain successful if the mail provider or
      // delivery bookkeeping is unavailable after the session transaction.
      try {
        await this.prisma.service_session_email_deliveries.updateMany({
          where: { store_id: storeId, session_id: issued.id, token_id: issued.access_token_id, status: { in: ['pending', 'sending'] } },
          data: {
            status: 'failed',
            last_error: (error instanceof Error ? error.message : 'Email delivery failed').slice(0, 500),
            updated_at: new Date(),
          },
        });
      } catch {
        this.logger.error(`Failed to persist service-session email failure state (store ${storeId}, session ${issued.id}); token and recipient omitted.`);
      }
      return 'failed';
    }
  }

  private async sendAccessEmailAttempt(storeId: number, issued: { id: number; access_token_id: number; access_token: string }): Promise<string> {
    const claimed = await this.prisma.service_session_email_deliveries.updateMany({
      where: { store_id: storeId, session_id: issued.id, token_id: issued.access_token_id, status: 'pending' },
      data: { status: 'sending', attempt_count: { increment: 1 }, updated_at: new Date() },
    });
    if (claimed.count !== 1) return 'already_attempted';
    const delivery = await this.prisma.service_session_email_deliveries.findFirst({
      where: { store_id: storeId, session_id: issued.id, token_id: issued.access_token_id },
      select: { id: true, recipient: true },
    });
    if (!delivery) return 'failed';
    const url = await this.buildAccessUrl(storeId, issued.access_token);
    if (!url) {
      await this.prisma.service_session_email_deliveries.updateMany({ where: { id: delivery.id, store_id: storeId }, data: { status: 'failed', last_error: 'No active ecommerce domain', updated_at: new Date() } });
      return 'failed';
    }
    // QUI-1196 (D39): a store template of «Acceso a la sesión de servicio»
    // that carries {{service_session.url}} replaces the default email; any
    // other template, or none, keeps it. The booking of the session and its
    // customer fill the `booking.*` and `customer.*` tokens the flow offers.
    // If the template path cannot be read, the default email still goes out:
    // the delivery never stays in `sending` waiting for the reconciliation.
    let templated: Awaited<ReturnType<CustomerFlowSenderService['send']>> | null = null;
    try {
      const session = await this.prisma.service_sessions.findFirst({
        where: { id: issued.id, store_id: storeId },
        select: { booking_id: true, booking: { select: { customer_id: true } } },
      });
      templated = await this.customerFlows.send({
        storeId,
        flow_key: 'service_session_link',
        recipient: { email: delivery.recipient },
        context: {
          customer_id: session?.booking?.customer_id ?? null,
          booking_id: session?.booking_id ?? null,
          extra: { service_session: { url } },
        },
        outbound_log: { origin: 'notification', origin_key: 'service_session_link', protected_content: true },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Service-session template lookup failed (store ${storeId}, session ${issued.id}): ${message}; default email sent.`);
    }
    let result: Awaited<ReturnType<EmailService['sendEmail']>>;
    if (templated?.email?.sent) {
      result = { success: true, messageId: templated.email.provider_message_id };
    } else {
      const sent = await this.sendDefaultAccessEmail(storeId, issued.id, delivery, url);
      if (!sent) return 'failed';
      result = sent;
    }
    if (!result.success) this.logger.warn(`Service-session email provider returned failure (store ${storeId}, session ${issued.id}); token and recipient omitted.`);
    await this.prisma.service_session_email_deliveries.updateMany({
      where: { id: delivery.id, store_id: storeId, status: 'sending' },
      data: { status: result.success ? 'sent' : 'failed', provider_message_id: result.messageId ?? null, last_error: result.success ? null : (result.error || 'Email provider failed').slice(0, 500), sent_at: result.success ? new Date() : null, updated_at: new Date() },
    });
    return result.success ? 'sent' : 'failed';
  }

  /**
   * Default access email of the session. `null` when the provider threw: the
   * delivery is already marked failed.
   */
  private async sendDefaultAccessEmail(
    storeId: number,
    sessionId: number,
    delivery: { id: number; recipient: string },
    url: string,
  ): Promise<Awaited<ReturnType<EmailService['sendEmail']>> | null> {
    const store = await this.prisma.stores.findFirst({ where: { id: storeId }, select: { name: true } });
    const name = store?.name || 'el servicio técnico';
    const ordersUrl = `${new URL(url).origin}/account/orders`;
    const safeName = name.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
    try {
      return await this.email.sendEmail(
      delivery.recipient,
      `Seguimiento de tu servicio en ${name}`,
      `<p>Tu atención en <strong>${safeName}</strong> ya está en curso.</p><p><a href="${url}">Consultar progreso y aprobar cambios</a></p><p>Si tienes cuenta en la tienda, también la ves en <a href="${ordersUrl}">Mis pedidos</a> al iniciar sesión.</p><p>Este enlace es privado y temporal. No lo compartas con otras personas.</p>`,
      `Tu atención en ${name} ya está en curso. Consulta el progreso y aprueba cambios en: ${url}\nSi tienes cuenta, también la ves en Mis pedidos: ${ordersUrl}\nEste enlace es privado y temporal.`,
      undefined,
      { outbound_log: serviceSessionLinkOutboundLog(storeId) },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Email provider failed';
      this.logger.warn(`Service-session email delivery failed (store ${storeId}, session ${sessionId}); token and recipient omitted.`);
      await this.prisma.service_session_email_deliveries.updateMany({ where: { id: delivery.id, store_id: storeId, status: 'sending' }, data: { status: 'failed', last_error: message.slice(0, 500), updated_at: new Date() } });
      return null;
    }
  }

  async reissueAccessLink(id: number, dto: ReissueServiceSessionLinkDto) {
    const { storeId, userId } = this.requireContext();
    if (dto.identity_verified !== true) throw new VendixHttpException(ErrorCodes.STATION_009, 'Confirma la verificación de identidad antes de reemitir.');
    const session = await this.findOne(id);
    if (!ACTIVE_SESSION_STATUSES.includes(session.status) || !session.contact_email) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención debe estar activa y tener email de contacto guardado.');
    }
    const existing = await this.prisma.service_session_email_deliveries.findFirst({
      where: { store_id: storeId, session_id: id, idempotency_key: dto.idempotency_key },
      select: { status: true },
    });
    if (existing) return { id, email_delivery_status: existing.status, idempotent_replay: true };

    const allocation = await this.prisma.service_allocations.findFirst({
      where: { store_id: storeId, session_id: id, state: 'in_service' },
      select: { end_at: true },
    });
    const expiresAt = new Date(Math.max((allocation?.end_at?.getTime() ?? Date.now()) + 24 * 60 * 60 * 1000, Date.now() + 24 * 60 * 60 * 1000));
    let issued!: { token: string; token_id: number };
    try {
      await this.prisma.$transaction(async (tx) => {
        const access = await this.sessionAccess.createAccessToken(tx, storeId, id, expiresAt);
        issued = { token: access.token, token_id: access.token_id };
        await tx.service_session_email_deliveries.create({
          data: {
            store_id: storeId,
            session_id: id,
            token_id: access.token_id,
            idempotency_key: dto.idempotency_key,
            recipient: session.contact_email!,
            status: 'pending',
          },
        });
        const proof = { verification_method: dto.verification_method, verification_note: dto.verification_note.trim(), verified_by: userId ?? null, token_id: access.token_id } as Prisma.InputJsonValue;
        await tx.service_progress_events.create({
          data: { store_id: storeId, session_id: id, event_type: 'access_link_reissued', actor_user_id: userId ?? null, public_text: null, order_event_id: null, metadata: proof },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        const replay = await this.prisma.service_session_email_deliveries.findFirst({
          where: { store_id: storeId, session_id: id, idempotency_key: dto.idempotency_key },
          select: { status: true },
        });
        if (replay) return { id, email_delivery_status: replay.status, idempotent_replay: true };
      }
      throw error;
    }
    const emailStatus = await this.sendAccessEmail(storeId, { id, access_token_id: issued.token_id, access_token: issued.token });
    return { id, access_token: issued.token, access_url: await this.buildAccessUrl(storeId, issued.token), access_expires_at: expiresAt, email_delivery_status: emailStatus, idempotent_replay: false };
  }


  async transition(id: number, dto: ServiceSessionTransitionDto) {
    if (dto.action === 'change_provider') {
      this.requireContext();
      await this.findOne(id);
      return this.changeProvider(id, dto.provider_id);
    }
    return (await this.runTransition(id, dto, false)).updated;
  }

  /**
   * D9 (Rafael, 2026-12-08): an account cancelled from the ORDER (Órdenes, like a table) is reflected on its
   * attention: the attention is cancelled and the station released, even when something was served (the order
   * already decided its inventory with the table rules; `assertNothingServedBeforeVoid` lets a cancelled account
   * through). Same transition as «Cancelar» (allocations, tokens, booking, rental order, progress, live event).
   * A deposit still held (one that is not a payment of the order: those block the order cancel) is left as the
   * customer's credit, the reversible option of «Cancelar atención» that neither refunds nor retains money
   * (decision taken, review r5). Without an identified customer the money cannot move: the attention stays open,
   * its timeline and page say so and the station decides it. Called after the order commit
   * (`order.status_changed`); returns the attention id it cancelled, if any.
   */
  async voidForCancelledOrder(orderId: number): Promise<number | null> {
    const { storeId, userId } = this.requireContext();
    const session = await this.prisma.service_sessions.findFirst({
      where: { store_id: storeId, order_id: orderId, status: { in: ACTIVE_SESSION_STATUSES } },
      select: { id: true },
    });
    if (!session) return null;
    const account = await this.prisma.orders.findFirst({ where: { id: orderId, store_id: storeId }, select: { state: true } });
    if (account?.state !== 'cancelled') return null;
    const detail = await this.findOne(session.id);
    if (detail.deposit && !detail.deposit.settled_at && toCents(detail.deposit.balance) > 0) {
      if (await this.depositCustomerOf(storeId, session.id, orderId)) {
        const cancel: CancelServiceSessionDto = {
          request_id: `order-cancelled-${orderId}`,
          deposit_action: 'credit',
          public_text: ORDER_CANCELLED_DEPOSIT_CREDIT_TEXT,
        };
        await this.cancelSession(session.id, cancel, detail);
        return session.id;
      }
      await this.prisma.$transaction((tx) =>
        this.writeProgress(tx, storeId, session.id, 'order_cancelled', userId ?? null, ORDER_CANCELLED_DEPOSIT_PENDING_TEXT),
      );
      this.emit(storeId, session.id, 'order_cancelled', { order_id: orderId, deposit_pending: true });
      return null;
    }
    const transition: ServiceSessionTransitionDto = { action: 'cancel', public_text: ORDER_CANCELLED_TEXT };
    await this.runTransition(session.id, transition, false);
    return session.id;
  }

  /**
   * D9: a line of the attention's account cancelled from the ORDER (before or after delivery, table rules) is the
   * same row the attention shows («Cancelado · No se cobra»); this leaves it on the timeline and tells the open
   * screens (attention page, board) live. Called after the order commit (`order.item_cancelled`).
   */
  async announceItemCancelledFromOrder(
    orderId: number,
    orderItemId: number,
    /** QUI-1333 — cancelación parcial: unidades canceladas (ausente = línea entera). */
    unitsCancelled?: number,
  ): Promise<number | null> {
    const { storeId, userId } = this.requireContext();
    const session = await this.prisma.service_sessions.findFirst({
      where: { store_id: storeId, order_id: orderId, status: { in: ACTIVE_SESSION_STATUSES } },
      select: { id: true },
    });
    if (!session) return null;
    const item = await this.prisma.order_items.findFirst({ where: { id: orderItemId, order_id: orderId }, select: { product_name: true } });
    const productName = item?.product_name ?? 'un ítem';
    const message =
      unitsCancelled != null && unitsCancelled > 0
        ? `Se cancel${unitsCancelled === 1 ? 'ó' : 'aron'} ${unitsCancelled} de ${productName} desde la orden`
        : `Se canceló ${productName} desde la orden`;
    await this.prisma.$transaction((tx) =>
      this.writeProgress(tx, storeId, session.id, 'item_cancelled', userId ?? null, message),
    );
    this.emit(storeId, session.id, 'item_cancelled', { order_id: orderId, item_id: orderItemId });
    return session.id;
  }

  /**
   * Admin close that leaves the account receivable: same close as `transition`
   * (rental line, allocations released, booking completed) but a pending balance
   * does not block it. The order is neither finished nor cancelled.
   */
  async closePending(id: number) {
    const { updated, balancePending } = await this.runTransition(id, { action: 'close' } as ServiceSessionTransitionDto, true);
    return { ...updated, balance_pending: balancePending };
  }

  /** What the separate rental order (S11) still owes, read-only. */
  private async rentalOwedCents(storeId: number, session: { rental_order_id?: number | null }): Promise<number> {
    const rentalOrderId = session.rental_order_id ?? null;
    if (!rentalOrderId) return 0;
    const rental = await this.prisma.orders.findFirst({
      where: { id: rentalOrderId, store_id: storeId },
      select: { state: true, ...BOOKING_ORDER_PAID_SELECT },
    });
    if (!rental || rental.state === 'cancelled') return 0;
    return rentalOrderBalance(rental).owedCents;
  }

  /**
   * QUI-1192 / D9 (Rafael, 2026-12-08): the STATION cannot void an account that already served something. A line
   * sent to the kitchen or handed to the customer is a fact (a KDS ticket, stock already consumed); same predicate
   * as removing a line (a line cancelled from the order or by the kitchen is out of the account: `cancelled_at`
   * excludes it). What was served is cancelled from the ORDER (whole order or the line), like a table, with the
   * table's inventory rules; an account already cancelled there has nothing left to protect, so the attention
   * follows it (`voidForCancelledOrder`). Checked before any deposit move and again under the order lock.
   */
  private async assertNothingServedBeforeVoid(client: Prisma.TransactionClient | StorePrismaService, orderId: number | null | undefined) {
    const reason = await this.servedVoidBlockReason(client, orderId);
    if (reason) throw new VendixHttpException(ErrorCodes.STATION_006, reason);
  }

  /**
   * Reviews r6-r8: the void (and the deposit move of «Cancelar atención», same transaction) re-checks «nothing
   * served» under the order lock. Fire and «Entregar» take the same lock (order → payments → stock), so a dish fired
   * or delivered meanwhile either commits first and is seen here, or waits and finds the account voided.
   */
  private async lockAndAssertNothingServed(tx: Prisma.TransactionClient, storeId: number, orderId: number | null | undefined) {
    if (!orderId) return;
    await lockOrderLifecycle(tx, orderId, storeId);
    await this.assertNothingServedBeforeVoid(tx, orderId);
  }

  /** Product + variant keys of the account's production orders that already produced (finished goods for it). */
  private async producedProductionKeys(client: Prisma.TransactionClient | StorePrismaService, orderId: number): Promise<Set<string>> {
    const rows = await client.production_orders.findMany({
      where: { order_id: orderId, status: { in: ['completed', 'partially_completed'] } },
      select: { product_id: true, product_variant_id: true },
    });
    return new Set(rows.map((row) => productionKey(row.product_id, row.product_variant_id)));
  }

  /**
   * Why the station cannot cancel / mark no-show this account (the rule of `assertNothingServedBeforeVoid`), or
   * null. `findOne` returns it as `void_blocked_reason` so the attention page shows the backend's own reason
   * instead of re-implementing the rule. `loaded` (the account `findOne` already read: state and lines with their
   * KDS rows) avoids re-reading them; the same predicate runs in memory.
   */
  private async servedVoidBlockReason(
    client: Prisma.TransactionClient | StorePrismaService,
    orderId: number | null | undefined,
    loaded?: { state: string; order_items: ServedLineCandidate[]; produced_keys: Set<string> },
  ): Promise<string | null> {
    if (!orderId) return null;
    const state = loaded ? loaded.state : (await client.orders.findFirst({ where: { id: orderId }, select: { state: true } }))?.state;
    if (state === 'cancelled') return null;
    // One rule (`utils/served-line.util.ts`): in memory on the lines `findOne` loaded, or the same filter in the DB.
    const served = loaded
      ? (loaded.order_items.find(isServedLine) ?? null)
      : await client.order_items.findFirst({
          where: { order_id: orderId, ...SERVED_LINE_WHERE },
          select: { product_name: true, delivered_at: true },
        });
    if (served) return servedLineReason(served);
    // A production order that already produced for this account holds finished goods for it (same as served).
    // Orders not started yet are cancelled with the account (PRODUCTION_SALE_CANCELLED after the transition).
    const produced = loaded
      ? loaded.produced_keys.size > 0
      : !!(await client.production_orders.findFirst({
          where: { order_id: orderId, status: { in: ['completed', 'partially_completed'] } },
          select: { id: true },
        }));
    if (produced) return PRODUCED_VOID_REASON;
    return null;
  }

  /**
   * `settleDepositInTx` («Cancelar atención» with a held deposit) moves the money inside the void transaction,
   * after the order lock and the «nothing served» re-check, so both commit or neither does.
   */
  private async runTransition(
    id: number,
    dto: ServiceSessionTransitionDto,
    allowPendingBalance: boolean,
    settleDepositInTx?: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    // `settle` confirma aparte: si el cierre falla después, el error dice que el anticipo sí se aplicó.
    let depositOrderId: number | null = null;
    try {
      return await this.applyTransition(id, dto, allowPendingBalance, settleDepositInTx, (orderId) => {
        depositOrderId = orderId;
      });
    } catch (error) {
      if (depositOrderId) markPaymentApplied(error, depositOrderId);
      throw error;
    }
  }

  /** Pasos de {@link runTransition}; `onDepositApplied` avisa que hay ticket que sacar. */
  private async applyTransition(
    id: number,
    dto: ServiceSessionTransitionDto,
    allowPendingBalance: boolean,
    settleDepositInTx: ((tx: Prisma.TransactionClient) => Promise<void>) | undefined,
    onDepositApplied: (orderId: number) => void,
  ) {
    const { storeId, userId } = this.requireContext();
    let balancePending = 0;
    /** El cierre aplicó un anticipo a la cuenta: la pantalla saca el ticket de esa orden. */
    let depositCollected: { order_id: number; applied: number; no_ticket?: true } | null = null;
    let existing = await this.findOne(id);
    const terminal = ['close', 'cancel', 'no_show'].includes(dto.action);
    const nextStatus = dto.action === 'pause' ? 'paused' : dto.action === 'resume' ? 'open' : dto.action === 'close' ? 'closed' : dto.action === 'cancel' ? 'cancelled' : 'no_show';
    const allowed = dto.action === 'pause' ? existing.status === 'open'
      : dto.action === 'resume' ? existing.status === 'paused'
      : terminal && ACTIVE_SESSION_STATUSES.includes(existing.status);
    if (!allowed) throw new VendixHttpException(ErrorCodes.STATION_006);
    if (dto.action === 'cancel' || dto.action === 'no_show') await this.assertNothingServedBeforeVoid(this.prisma, existing.order_id);
    // Paquete estaciones (cierre): a deposit paid on the account that the account fully uses needs no decision:
    // closing recognizes it (same settlement, nothing to return). A leftover still asks to «Liquidar».
    if (dto.action === 'close' && existing.deposit && !existing.deposit.settled_at && toCents(existing.deposit.balance) > 0) {
      const mode = await this.prisma.service_sessions.findFirst({ where: { id, store_id: storeId }, select: { deposit_on_order: true } });
      if (mode?.deposit_on_order) {
        const preview = (await this.getSettlement(id)) as { leftover?: number; to_collect?: number };
        if (toCents(preview.leftover ?? 0) === 0) {
          // P2-2: with a balance still owed (account or rental order) «Cerrar» is rejected below; settling first
          // would leave the attention open with its deposit already recognized. Only «Dejar por cobrar» goes on.
          if (!allowPendingBalance && (toCents(preview.to_collect ?? 0) > 0 || (await this.rentalOwedCents(storeId, existing as { rental_order_id?: number | null })) > 0)) {
            throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención tiene saldo pendiente; registra el pago antes de finalizar.');
          }
          const settled = await this.settle(id, { request_id: `close-${id}` } as SettleServiceSessionDto);
          if ('applied' in settled && Number(settled.applied) > 0 && existing.order_id) {
            depositCollected = {
              order_id: existing.order_id,
              applied: Number(settled.applied),
              ...('no_ticket' in settled && { no_ticket: true as const }),
            };
            if (!depositCollected.no_ticket) onDepositApplied(depositCollected.order_id);
          }
          existing = await this.findOne(id);
        }
      }
    }
    // P3-1: cancelling or marking no-show with a deposit still held goes through «Cancelar atención», which decides
    // the deposit first (refund, credit or retain); the plain transition would leave the money undecided.
    if (!settleDepositInTx && (dto.action === 'cancel' || dto.action === 'no_show') && existing.deposit && !existing.deposit.settled_at && toCents(existing.deposit.balance) > 0) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_DEPOSIT_010,
        'La atención tiene un anticipo sin decidir: usa «Cancelar atención» para devolverlo, dejarlo como saldo a favor o retenerlo.',
      );
    }
    // S12: a deposit still held must be settled (applied, refunded or credited) before closing.
    if (dto.action === 'close' && existing.deposit && !existing.deposit.settled_at && toCents(existing.deposit.balance) > 0) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_DEPOSIT_010,
        'La atención tiene un anticipo sin liquidar; liquídalo antes de cerrarla.',
      );
    }

    // Alquiler por bloque de la estación: se carga en su propia transacción antes de validar
    // el saldo, para que sobreviva al 409 y el pago que se registre después lo incluya.
    if (dto.action === 'close' && existing.order_id) {
      await this.prisma.$transaction(async (tx) => {
        const order = await lockOrderLifecycle(tx, existing.order_id!, storeId);
        if (order.state === 'draft') await this.addRentalLine(tx, storeId, existing, existing.order_id!);
      });
    }
    const rentalOrderId = (existing as { rental_order_id?: number | null }).rental_order_id ?? null;
    let returnedBookingOrderId: number | null = null;
    let voidedOrderId: number | null = null;
    let closesSale = false;

    const updated = await this.prisma.$transaction(async (tx) => {
      // D9 (reviews r7-r8): voiding re-checks «nothing served» under the order lock whatever the order state
      // (deliveries take the same lock), and a held deposit moves only after that, in this same transaction.
      if (dto.action === 'cancel' || dto.action === 'no_show') await this.lockAndAssertNothingServed(tx, storeId, existing.order_id);
      if (settleDepositInTx) await settleDepositInTx(tx);
      // Regla de negocio: la estación no se libera hasta cobrar la cuenta.
      // Cerrar con saldo pendiente se rechaza (409); el cobro vive en la orden.
      if (dto.action === 'close' && (existing.order_id || rentalOrderId)) {
        let remaining = 0;
        let customerId: number | null = null;
        if (existing.order_id) {
          const locked = await lockOrderLifecycle(tx, existing.order_id, storeId);
          if (locked.state !== 'cancelled') {
            const totals = await tx.orders.findFirst({
              where: { id: existing.order_id, store_id: storeId },
              select: { remaining_balance: true, customer_id: true },
            });
            remaining += Number(totals?.remaining_balance ?? 0);
            customerId = totals?.customer_id ?? null;
          }
        }
        // S11: the rental paid on its own order counts too. An unpaid rental never blocks OPENING, it blocks closing.
        if (rentalOrderId) {
          const lockedRental = await lockOrderLifecycle(tx, rentalOrderId, storeId);
          if (lockedRental.state !== 'cancelled') {
            const rentalTotals = await tx.orders.findFirst({
              where: { id: rentalOrderId, store_id: storeId },
              select: { customer_id: true, ...BOOKING_ORDER_PAID_SELECT },
            });
            if (rentalTotals) {
              remaining += centsToAmount(rentalOrderBalance({ ...rentalTotals, state: lockedRental.state }).owedCents);
            }
            customerId = customerId ?? rentalTotals?.customer_id ?? null;
          }
        }
        if (remaining > 0 && allowPendingBalance) {
          if (!customerId) {
            throw new VendixHttpException(
              ErrorCodes.STATION_015,
              'Para dejar la cuenta por cobrar, la atención debe tener un cliente identificado.',
            );
          }
          balancePending = remaining;
        } else if (remaining > 0) {
          throw new VendixHttpException(
            ErrorCodes.STATION_006,
            'La atención tiene saldo pendiente; registra el pago antes de finalizar.',
          );
        }
      }
      const claimed = await tx.service_sessions.updateMany({
        where: { id, store_id: storeId, status: existing.status },
        data: { status: nextStatus, closed_at: terminal ? new Date() : null, updated_at: new Date() },
      });
      if (claimed.count !== 1) throw new VendixHttpException(ErrorCodes.STATION_006);
      if (terminal) {
        await tx.service_allocations.updateMany({ where: { store_id: storeId, session_id: id, state: { in: ACTIVE_ALLOCATIONS } }, data: { state: dto.action === 'cancel' ? 'cancelled' : 'released', expires_at: null, updated_at: new Date() } });
        await tx.service_session_tokens.updateMany({ where: { store_id: storeId, session_id: id, revoked_at: null }, data: { revoked_at: new Date() } });
        if (dto.action === 'close' && existing.order_id) {
          await this.ensureChargeBudget(tx, storeId, id, existing.order_id);
          // QUI-1440: a product cancelled during the attention may have left the account fully paid without a charge
          // closing it (the attention was still open to add more): the sale closes with the attention.
          closesSale = await this.orderFlow.markSaleReadyToCloseInTx(
            tx, { id: existing.order_id, store_id: storeId }, { from: 'account_close' },
          );
        }
        // Cancelar o no-show: la cuenta no se cobrará, así que el stock reservado vuelve
        // a estar disponible y la orden en borrador se cancela (una ya cobrada no se toca).
        if (dto.action !== 'close' && existing.order_id) {
          const order = await lockOrderLifecycle(tx, existing.order_id, storeId);
          if (order.state === 'draft') {
            await this.assertNothingServedBeforeVoid(tx, existing.order_id);
            await this.stockLevelManager.releaseReservationsByReference('order', existing.order_id, 'cancelled', tx);
            // QUI-1166: the booking order the session took keeps the rental and what was paid for it, like the
            // separate rental order did (the refund/credit flows own that money): only what the session added is
            // voided and the order leaves the open-account state. Without a payment it is cancelled as always.
            if (await this.isPaidBookingOrder(tx, storeId, existing.order_id, existing.booking_id ?? null, id)) {
              await this.returnBookingOrder(tx, storeId, existing.order_id, id, existing.product_id ?? null);
              returnedBookingOrderId = existing.order_id;
            } else {
              await tx.orders.updateMany({ where: { id: existing.order_id, store_id: storeId, state: 'draft' }, data: { state: 'cancelled', updated_at: new Date() } });
              voidedOrderId = existing.order_id;
            }
          }
        }
        // S11/S17: the rental order is cancelled with the session only while nothing was paid on it and it is
        // still open; a rental with a payment stays as it is (the refund/credit flows own that money).
        if (dto.action !== 'close' && rentalOrderId) {
          const rental = await lockOrderLifecycle(tx, rentalOrderId, storeId);
          const rentalTotals = await tx.orders.findFirst({
            where: { id: rentalOrderId, store_id: storeId },
            select: { payments: { select: { amount: true, withheld_amount: true, state: true } } },
          });
          // Money received, even if part of it was given back: that order keeps its own history.
          const rentalPaidCents = rentalTotals ? toCents(getSettledOrderAmount(rentalTotals)) : 0;
          if ((OPEN_RENTAL_ORDER_STATES as readonly string[]).includes(rental.state) && rentalPaidCents === 0) {
            await this.stockLevelManager.releaseReservationsByReference('order', rentalOrderId, 'cancelled', tx);
            await tx.orders.updateMany({ where: { id: rentalOrderId, store_id: storeId, state: { in: [...OPEN_RENTAL_ORDER_STATES] } }, data: { state: 'cancelled', updated_at: new Date() } });
          }
        }
        if (existing.booking_id) {
          const bookingStatus = dto.action === 'no_show' ? 'no_show' : dto.action === 'cancel' ? 'cancelled' : 'completed';
          await tx.bookings.updateMany({ where: { id: existing.booking_id, store_id: storeId, status: { in: ['confirmed', 'arriving', 'in_progress', 'attending'] } }, data: { status: bookingStatus, updated_at: new Date() } });
        }
      }
      const eventType = dto.action === 'close' ? 'closed' : dto.action === 'cancel' ? 'cancelled' : dto.action === 'no_show' ? 'no_show' : dto.action === 'pause' ? 'paused' : 'resumed';
      await this.writeProgress(tx, storeId, id, eventType, userId ?? null, dto.public_text ?? null);
      return { id, status: nextStatus, closed_at: terminal ? new Date() : null };
    });
    if (closesSale && existing.order_id) await this.orderFlow.closeMarkedSale(existing.order_id);
    // QUI-1192: production orders not started for the voided account are cancelled with it (same event as
    // `cancelOrder`); the guard above already refused an account whose production finished. Best-effort.
    if (voidedOrderId) {
      await requestProductionSaleSync(this.eventEmitter, this.logger, { order_id: voidedOrderId, store_id: storeId }, PRODUCTION_SALE_CANCELLED_EVENT);
    }
    // S2: a booking order kept as the rental order of the session (taken by nobody) is invoiced once the session
    // closes, no longer when it was fully paid before the visit; idempotent and a no-op while a balance is owed.
    if (dto.action === 'close' && rentalOrderId && existing.booking_id) {
      const ownBooking = await this.prisma.bookings.findFirst({ where: { id: existing.booking_id, store_id: storeId, order_id: rentalOrderId }, select: { id: true } });
      if (ownBooking) {
        try {
          await this.orderFlow.invoicePaidBookingRentalOrder(rentalOrderId);
        } catch (error) {
          this.logger.error(`Invoicing the booking order ${rentalOrderId} of session ${id} failed: ${(error as Error).message}`);
        }
      }
    }
    if (returnedBookingOrderId) {
      // QUI-1166: a payment that completed the booking order during the session was not invoiced (the session
      // account is invoiced when settled). Given back as the booking order, it is invoiced like the separate
      // rental order was when fully paid; idempotent, and a no-op while a balance is still owed.
      try {
        await this.orderFlow.invoicePaidBookingRentalOrder(returnedBookingOrderId);
      } catch (error) {
        this.logger.error(`Invoicing the booking order ${returnedBookingOrderId} of session ${id} failed: ${(error as Error).message}`);
      }
    }
    this.emit(storeId, id, dto.action === 'resume' ? 'resumed' : dto.action === 'pause' ? 'paused' : nextStatus, { status: nextStatus });
    // QUI-1366 — sin atención abierta, la barra vuelve a poder entregar lo ya listo.
    if (terminal && existing.order_id) await this.kitchenFire?.emitOpenDeliveryTicketsOfOrder(existing.order_id);
    return { updated: { ...updated, ...depositCollected }, balancePending };
  }

  /**
   * P2-1 (flujo anterior): the rental charged «al abrir» on its OWN order (`SVC-<id>-R`, channel pos), for a station
   * that did not turn on «en la misma cuenta». It never gets `service_session_id` (readers assume one order per
   * session) and the session account never gets the rental line. Same lines as before the package.
   */
  private async createAtStartRentalOrder(
    tx: Prisma.TransactionClient,
    args: {
      storeId: number;
      sessionId: number;
      userId: number | null;
      customerId: number | null;
      currency: string;
      now: Date;
      station: { name: string; pricing_mode: string | null; rental_tax_category_id: number | null; rental_tax_is_inclusive: boolean | null };
      rentalSnapshot: ReturnType<typeof readSessionRentalSnapshot>;
      startAt: Date;
      plannedMinutes: number;
      tz: string | null;
      productLine: { productId: number; variantId: number | null; name: string; pricing: Record<string, unknown> } | null;
    },
  ): Promise<number> {
    const { storeId, now, station, rentalSnapshot } = args;
    const rentalOrder = await tx.orders.create({
      data: {
        store_id: storeId,
        created_by_user_id: args.userId,
        customer_id: args.customerId,
        order_number: `SVC-${args.sessionId}-R`,
        state: 'draft',
        channel: 'pos',
        delivery_type: 'direct_delivery',
        currency: args.currency,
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
    if (args.productLine) {
      await tx.order_items.create({
        data: {
          order_id: rentalOrder.id,
          service_session_id: null,
          product_id: args.productLine.productId,
          ...(args.productLine.variantId ? { product_variant_id: args.productLine.variantId } : {}),
          product_name: args.productLine.name,
          quantity: 1,
          item_type: 'service',
          service_line_kind: RENTAL_LINE_KIND,
          updated_at: now,
          ...(args.productLine.pricing as object),
        } as Prisma.order_itemsUncheckedCreateInput,
      });
    } else if (snapshotHasTimeRate(rentalSnapshot)) {
      const blocks = station.pricing_mode === 'fixed' ? 1 : rentalBlocksPlanned(args.plannedMinutes, rentalSnapshot.block_minutes);
      const priced = priceRentalBlocks(rentalSnapshot, args.startAt, blocks, args.tz);
      const taxRows = await this.shippingTax.taxRowsForCategory(tx, {
        tax_category_id: station.rental_tax_category_id ?? null,
        tax_is_inclusive: station.rental_tax_is_inclusive ?? true,
        store_id: storeId,
      });
      await tx.order_items.create({
        data: {
          order_id: rentalOrder.id,
          service_session_id: null,
          product_id: null,
          product_name: `${RENTAL_LINE_PREFIX}${station.name}`,
          quantity: priced.quantity,
          item_type: 'service',
          service_line_kind: RENTAL_LINE_KIND,
          updated_at: now,
          ...buildSessionTaxedLine(priced.unitPrice, priced.quantity, taxRows),
        },
      });
    }
    await this.recalcOrderTotals(tx, rentalOrder.id, now);
    await tx.service_sessions.updateMany({ where: { id: args.sessionId, store_id: storeId }, data: { rental_order_id: rentalOrder.id } });
    return rentalOrder.id;
  }

  /**
   * QUI-1166: a booking of a station with a rental price must have paid, on its order, at least the minimum
   * the station asks (deposit or "cobro para reservar") before the session opens.
   */
  private async assertBookingRentalPaid(storeId: number, orderId: number | null, charge: StationBookingCharge) {
    const order = orderId
      ? await this.prisma.orders.findFirst({
          where: { id: orderId, store_id: storeId },
          select: { state: true, ...BOOKING_ORDER_PAID_SELECT },
        })
      : null;
    const paidCents = order && order.state !== 'cancelled' ? bookingOrderPaid(order).minimumCents : 0;
    if (paidCents < charge.min_cents) {
      throw new VendixHttpException(
        ErrorCodes.STATION_BOOKING_021,
        `La reserva aún no tiene el anticipo de ${formatMoneyEs(charge.min_cents)} que exige la estación (pagado: ${formatMoneyEs(paidCents)}). Regístralo con «Registrar pago» antes de iniciar.`,
      );
    }
  }

  /**
   * QUI-1166: whether «Iniciar» can take the booking order as the session account. It must be a presential sale
   * with immediate handover (the session account is invoiced, and its stock committed, as a POS sale), still open
   * (`draft`/`created`), free, holding only this booking, not billed, and with no charge in flight: an open payment
   * link or request, a receipt to confirm, or a gateway payment not settled yet. Otherwise the previous flow stays.
   */
  private async bookingOrderTakeable(
    tx: Prisma.TransactionClient,
    storeId: number,
    order: {
      id: number;
      state: string;
      service_session_id: number | null;
      channel: string | null;
      created_by_user_id: number | null;
      delivery_type: string | null;
      payments: ReadonlyArray<{ state: string }>;
    },
    bookingId: number,
    /** QUI-1167: null for a booking without a service (only its station rental line is its own). */
    productId: number | null,
  ): Promise<'yes' | 'no' | 'charge_in_flight'> {
    // S2 (una sola cuenta): a booking paid online is consumed in the store too, so its order (channel ecommerce,
    // nothing to ship) is taken like a presential one; «Iniciar» moves it to the presential lane (`dine_in`).
    const onlineBookingOrder = order.channel === 'ecommerce' && order.delivery_type !== 'home_delivery';
    if (
      order.service_session_id ||
      !(MERGEABLE_BOOKING_ORDER_STATES as readonly string[]).includes(order.state) ||
      !(onlineBookingOrder || (isPresentialPosSale(order) && ['direct_delivery', 'dine_in'].includes(order.delivery_type ?? '')))
    ) {
      return 'no';
    }
    const [otherBooking, foreignLine] = await Promise.all([
      tx.bookings.findFirst({ where: { store_id: storeId, order_id: order.id, id: { not: bookingId } }, select: { id: true } }),
      tx.order_items.findFirst({
        where: productId == null
          ? { order_id: order.id, cancelled_at: null, OR: [{ product_id: { not: null } }, { service_line_kind: { not: RENTAL_LINE_KIND } }, { service_line_kind: null }] }
          : { order_id: order.id, cancelled_at: null, OR: [{ product_id: null }, { product_id: { not: productId } }] },
        select: { id: true },
      }),
    ]);
    if (otherBooking || foreignLine || (await this.hasLiveInvoice(tx, order.id))) return 'no';
    if ((order.payments ?? []).some((payment) => IN_FLIGHT_PAYMENT_STATES.includes(payment.state))) return 'charge_in_flight';
    const [openRequest, openLink] = await Promise.all([
      tx.payment_requests.findFirst({
        where: { store_id: storeId, purpose: rentalPrepayPurpose(bookingId), status: { in: ['pending', 'awaiting_confirmation'] } },
        select: { id: true },
      }),
      tx.payment_links.findFirst({ where: { store_id: storeId, order_id: order.id, status: 'active' }, select: { id: true } }),
    ]);
    return openRequest || openLink ? 'charge_in_flight' : 'yes';
  }

  /**
   * Whether the booking order is a presential POS sale that sold the booked service as one of its lines
   * (`cart_item_id = cart-<line>`, line still live) and that «Iniciar» cannot take as the account: closed
   * (`finished`/`delivered`), paid and in the kitchen (`processing` with nothing owed) or open on credit with other
   * lines (`created`). That sale is
   * never reopened nor re-linked: the attention opens its own account. A sale taken by another attention, voided,
   * refunded or with its charge still pending (`pending_payment`) keeps STATION_006.
   */
  private async isKeptPosSaleOrder(
    tx: Prisma.TransactionClient,
    order: Parameters<typeof rentalOrderBalance>[0] & { id: number; service_session_id: number | null; channel: string | null; created_by_user_id: number | null; delivery_type: string | null },
    cartItemId: string | null | undefined,
  ): Promise<boolean> {
    if (order.service_session_id || !(KEPT_POS_SALE_STATES as readonly string[]).includes(order.state) || !isPresentialPosSale(order)) return false;
    // `processing` is kept only once the sale is paid (kitchen or later handover); with a balance it keeps the
    // previous rule (the attention takes it as its account).
    if (order.state === 'processing' && rentalOrderBalance(order).owedCents > 0) return false;
    if (!isOrderLineCartItemId(cartItemId)) return false;
    const soldLine = await tx.order_items.findFirst({
      where: { id: Number(cartItemId!.slice('cart-'.length)), order_id: order.id, cancelled_at: null },
      select: { id: true },
    });
    return !!soldLine;
  }

  /** An invoice that is not cancelled, voided or rejected: the order is already billed and takes nothing else. */
  private async hasLiveInvoice(tx: Prisma.TransactionClient, orderId: number): Promise<boolean> {
    const invoice = await tx.invoices.findFirst({
      where: { order_id: orderId, status: { notIn: ['cancelled', 'voided', 'rejected'] } },
      select: { id: true },
    });
    return !!invoice;
  }

  /**
   * QUI-1166: a cancelled / no-show session gives the paid booking order back as it was before «Iniciar», the
   * same result the separate rental order had in develop: the booked lines (and the money paid for them) stay,
   * only what the session added is voided (its stock was released by the caller), the totals go back to the
   * booked lines, and the order leaves the session (no `service_session_id`, so a later charge or refund of its
   * money is a plain booking-order operation) and `draft` (open account) for `created`.
   *
   * «Iniciar» sealed every line of the order with the session id, so the booked lines are told apart by what the
   * seal keeps: the rental line (`service_line_kind = 'rental'`, marked when the order was taken) or, for a priced
   * service that is not a rental product, the line of the booked product without a kind. Every line is detached
   * from the session BEFORE the order is: the composite FK `order_items_service_session_fkey`
   * (`order_id, service_session_id` → `orders.id, service_session_id`, ON UPDATE NO ACTION) rejects an order that
   * leaves its session while a line still points at the pair.
   */
  private async returnBookingOrder(
    tx: Prisma.TransactionClient,
    storeId: number,
    orderId: number,
    sessionId: number,
    bookedProductId: number | null,
  ) {
    const now = new Date();
    const sessionLines = await tx.order_items.findMany({
      where: { order_id: orderId, service_session_id: sessionId },
      select: { id: true, product_id: true, service_line_kind: true, cancelled_at: true },
    });
    const addedBySession = sessionLines
      .filter((line) => !line.cancelled_at && !isBookedLine(line, bookedProductId))
      .map((line) => line.id);
    if (addedBySession.length > 0) {
      await tx.order_items.updateMany({
        where: { id: { in: addedBySession }, order_id: orderId, cancelled_at: null },
        data: { cancelled_at: now, updated_at: now },
      });
    }
    if (sessionLines.length > 0) {
      await tx.order_items.updateMany({
        where: { order_id: orderId, service_session_id: sessionId },
        data: { service_session_id: null, updated_at: now },
      });
    }
    if (addedBySession.length > 0) await writeSessionOrderTotals(tx, orderId, now);
    await tx.orders.updateMany({
      where: { id: orderId, store_id: storeId, state: 'draft', service_session_id: sessionId },
      data: { state: 'created', service_session_id: null, updated_at: now },
    });
  }

  /**
   * QUI-1166: the session order is the booking's own order (not the session account `SVC-<session>`) and already
   * has a settled payment: cancel / no-show must never cancel it with that money inside. Its lines are not looked
   * at here: «Iniciar» sealed all of them with the session id.
   */
  private async isPaidBookingOrder(
    tx: Prisma.TransactionClient,
    storeId: number,
    orderId: number,
    bookingId: number | null,
    sessionId: number,
  ): Promise<boolean> {
    if (!bookingId) return false;
    const booking = await tx.bookings.findFirst({ where: { id: bookingId, store_id: storeId }, select: { order_id: true } });
    if (booking?.order_id !== orderId) return false;
    const order = await tx.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { order_number: true, payments: { select: { amount: true, withheld_amount: true, state: true } } },
    });
    if (!order || order.order_number === `SVC-${sessionId}`) return false;
    return getSettledOrderAmount(order).greaterThan(0);
  }

  /**
   * El cobro (`flow/pay`) exige un presupuesto vigente que cubra el total. Una atención
   * sin presupuesto pactado (walk-in sin tope) recibe como base el total de su cuenta:
   * no hay un tope del cliente que respetar. Un presupuesto existente NUNCA se sube aquí,
   * porque es el límite que el cliente autorizó; devuelve si cubre o no el total.
   */
  private async ensureChargeBudget(tx: Prisma.TransactionClient, storeId: number, sessionId: number, orderId: number) {
    // Serializa las versiones del presupuesto (@@unique session_id+version): prepare-charge,
    // close y la carga de ítems pueden llegar a la vez. El lock es reentrante en la misma tx.
    await lockOrderLifecycle(tx, orderId, storeId);
    const [order, budget] = await Promise.all([
      tx.orders.findFirst({ where: { id: orderId, store_id: storeId }, select: { grand_total: true, tip_amount: true, currency: true } }),
      tx.service_budgets.findFirst({ where: { store_id: storeId, session_id: sessionId }, orderBy: { version: 'desc' }, select: { amount: true, currency: true, version: true, is_system: true } }),
    ]);
    if (!order) return { covered: false };
    const authorized = new Prisma.Decimal(order.grand_total).minus(order.tip_amount ?? 0);
    // Sin tope pactado (o con el base del sistema): el base sigue al total de la cuenta.
    if (!budget || budget.is_system) {
      if (!budget || !authorized.equals(budget.amount)) {
        await tx.service_budgets.create({
          data: { store_id: storeId, session_id: sessionId, version: (budget?.version ?? 0) + 1, amount: authorized, currency: order.currency ?? (await this.settings.getStoreCurrency()), approved_at: null, is_system: true },
        });
      }
      return { covered: true };
    }
    return { covered: budget.currency === order.currency && !authorized.greaterThan(budget.amount) };
  }

  /** Agrega o recalcula (si no hay pago) la línea de alquiler por bloque y recalcula la cuenta. */
  private async addRentalLine(
    tx: Prisma.TransactionClient,
    storeId: number,
    session: { id: number; station_id: number; opened_at: Date; rental_order_id: number | null; rental_flat?: boolean | null } & SessionRentalColumns,
    orderId: number,
  ) {
    const now = new Date();
    const snapshot = readSessionRentalSnapshot(session);
    // `at_start` (paquete estaciones S3): the planned rental line is added to this same account at the opening, so
    // it is never added again here. A rental held on its own order (`rental_order_id`: `at_start`, or a booking order that already carries the
    // rental line) is never charged again on the consumption order, whatever the timing.
    if (snapshot?.charge_timing === 'at_start' || session.rental_order_id) return;
    let plannedMinutes: number | null = null;
    let tz: string | null = null;
    if (snapshot) {
      if (!snapshotHasTimeRate(snapshot)) return;
      // Paquete estaciones: a fixed-price session is one block, whatever the allocation or the clock.
      if (session.rental_flat) plannedMinutes = snapshot.block_minutes;
      else if (snapshot.billing_mode === 'planned') plannedMinutes = await this.plannedBaseMinutes(tx, storeId, session.id);
      if (snapshot.windows.length) tz = await resolveStoreTimezone(this.prisma, storeId);
    }
    const terms = await this.sessionTerms(tx, storeId, session.id);
    const changed = await ensureSessionRentalLine(tx, {
      storeId,
      sessionId: session.id,
      orderId,
      stationId: session.station_id,
      openedAt: session.opened_at,
      now,
      snapshot,
      plannedMinutes,
      tz,
      terms,
    }, this.shippingTax);
    if (changed) await this.recalcOrderTotals(tx, orderId, now);
  }

  /**
   * Minutes the allocation covered WITHOUT paid extensions: end - start minus the minutes of every
   * charged `extended` event. Paid extensions have their own line, so the planned rental never repeats them.
   */
  private async plannedBaseMinutes(tx: Prisma.TransactionClient, storeId: number, sessionId: number): Promise<number | null> {
    const allocation = await tx.service_allocations.findFirst({
      where: { store_id: storeId, session_id: sessionId, state: 'in_service' },
      select: { start_at: true, end_at: true },
    });
    if (!allocation) return null;
    const events = await tx.service_progress_events.findMany({
      where: { store_id: storeId, session_id: sessionId, event_type: 'extended' },
      select: { metadata: true },
    });
    const charged = events.reduce((sum, event) => {
      const minutes = Number((event.metadata as { extension_minutes?: number } | null)?.extension_minutes ?? 0);
      return sum + (Number.isFinite(minutes) ? minutes : 0);
    }, 0);
    return Math.max(0, (allocation.end_at.getTime() - allocation.start_at.getTime()) / 60_000 - charged);
  }

  /** S11: leaves the separate rental order of an `at_start` session ready for the normal POS payment flow. */
  async prepareRentalCharge(id: number) {
    const { storeId } = this.requireContext();
    const session = await this.findOne(id);
    const rentalOrderId = (session as { rental_order_id?: number | null }).rental_order_id ?? null;
    if (!rentalOrderId) throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención no tiene un alquiler por cobrar.');
    await this.prisma.$transaction(async (tx) => {
      const order = await lockOrderLifecycle(tx, rentalOrderId, storeId);
      if (order.state === 'draft') await this.recalcOrderTotals(tx, rentalOrderId, new Date());
    });
    return { order_id: rentalOrderId };
  }

  /**
   * Deja la cuenta lista para "Registrar pago" sin cerrar la atención. Solo calcula: no mueve dinero
   * (QUI-1169 r1). El anticipo retenido se aplica al confirmar el pago (`applyHeldDepositOnCharge`).
   */
  async prepareCharge(id: number) {
    const { storeId } = this.requireContext();
    const session = await this.findOne(id);
    if (!session.order_id) throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención aún no tiene cuenta para cobrar.');
    const { covered } = await this.prisma.$transaction(async (tx) => {
      // El alquiler por bloque entra en el cobro, para que el cierre no quede con saldo.
      const order = await lockOrderLifecycle(tx, session.order_id!, storeId);
      if (order.state === 'draft') await this.addRentalLine(tx, storeId, session, session.order_id!);
      // El cobro parte del total recalculado (base + order_item_taxes), no del último
      // total persistido: una propuesta aprobada suma líneas a la orden.
      await this.recalcOrderTotals(tx, session.order_id!, new Date());
      await this.refreshBookingDepositBudgetInTx(tx, storeId, session, session.order_id!);
      return this.ensureChargeBudget(tx, storeId, id, session.order_id!);
    });
    if (!covered) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_BUDGET_001,
        'El total de la cuenta supera el presupuesto que autorizó el cliente. Ajusta el presupuesto antes de cobrar.',
        { session_id: id, order_id: session.order_id },
      );
    }
    return { order_id: session.order_id, deposit_covers_all: await this.depositCoversAccount(storeId, session) };
  }

  /**
   * Paquete estaciones (S4): the consumable deposit still held covers the whole remaining account. «Cobrar» then
   * closes the account with the leftover policy (`settle`) instead of opening a payment with nothing to collect.
   */
  private async depositCoversAccount(
    storeId: number,
    session: { id: number; order_id: number | null; rental_order_id?: number | null; booking_id: number | null; deposit_policy?: string | null; settled_at?: Date | null },
  ): Promise<boolean> {
    if (!session.order_id || session.settled_at || !session.deposit_policy || !DEPOSIT_POLICIES.includes(session.deposit_policy)) return false;
    const held = await this.deposits.balanceOf({ sessionId: session.id, bookingId: session.booking_id });
    const heldCents = toCents(held.balance);
    if (heldCents <= 0) return false;
    const order = await this.prisma.orders.findFirst({
      where: { id: session.order_id, store_id: storeId },
      select: BOOKING_ORDER_PAID_SELECT,
    });
    if (!order) return false;
    // A session opened before the package with its rental on a separate order (`SVC-<id>-R`) still owes that
    // order: the close checks both, so an unpaid rental order keeps the regular «Cobrar» path.
    if (session.rental_order_id) {
      const rentalOrder = await this.prisma.orders.findFirst({
        where: { id: session.rental_order_id, store_id: storeId },
        select: BOOKING_ORDER_PAID_SELECT,
      });
      if (rentalOrder && bookingOrderPaid(rentalOrder).owedCents > 0) return false;
    }
    const { owedCents } = bookingOrderPaid(order);
    // The part already paid on the account is inside `owedCents`; only the free rest of the deposit covers more.
    const onOrderCents = await this.deposits.onOrderCents({ sessionId: session.id, bookingId: session.booking_id }, session.order_id);
    return heldCents - onOrderCents >= owedCents;
  }

  /**
   * QUI-1169 r1: single routine that applies the consumable deposit still held in the ledger to the session
   * account when the account is actually charged: `flow/pay` and credit abonos, whether the cashier charges from
   * the session page, Órdenes or the POS. Runs under the order lock and is capped by the ledger balance and the
   * order remaining, so a peso of the deposit is never applied twice (a second call finds nothing held or nothing
   * owed). No-op for an order without a session, a session without deposit, a settled session or nothing held.
   * When the deposit covers the whole account nothing is applied and `SERVICE_DEPOSIT_010` asks to settle, so the
   * cashier never charges money the customer already paid.
   */
  /**
   * QUI-1169 r3: read-only twin of `applyHeldDepositOnCharge`. Returns what would be applied now (same caps:
   * ledger balance, order remaining and wallet availability) and raises the same `SERVICE_DEPOSIT_010` /
   * `SERVICE_DEPOSIT_002`, without moving money, so `flow/pay` can validate the whole charge (cash session,
   * tenders, amounts) before the deposit is applied.
   */
  async previewHeldDepositOnCharge(orderId: number): Promise<{ applicable: number }> {
    const { storeId } = this.requireContext();
    const none = { applicable: 0 };
    const session = await this.prisma.service_sessions.findFirst({
      where: { store_id: storeId, order_id: orderId },
      select: { id: true, booking_id: true, deposit_policy: true, settled_at: true, deposit_on_order: true },
    });
    if (!session || session.settled_at || !session.deposit_policy || !DEPOSIT_POLICIES.includes(session.deposit_policy)) return none;
    // Paquete estaciones (cierre): the deposit is already a payment of the account; the charge collects the rest.
    if (session.deposit_on_order) return none;
    const held = await this.deposits.balanceOf({ sessionId: session.id, bookingId: session.booking_id });
    const heldCents = toCents(held.balance);
    if (heldCents <= 0) return none;
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { customer_id: true, ...BOOKING_ORDER_PAID_SELECT },
    });
    if (!order) return none;
    const { owedCents } = bookingOrderPaid(order);
    if (owedCents <= 0) return none;
    if (heldCents >= owedCents) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_DEPOSIT_010,
        'El anticipo cubre toda la cuenta: no hay saldo por cobrar. Usa «Liquidar» en el panel del anticipo de la atención.',
        { session_id: session.id, order_id: orderId },
      );
    }
    if (!order.customer_id) {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002, 'Identifica al cliente para descontar el anticipo del cobro.');
    }
    const wallet = await this.prisma.wallets.findFirst({
      where: { store_id: storeId, customer_id: order.customer_id },
      select: { balance: true, held_balance: true },
    });
    if (!wallet) return none;
    const cents = applicableCents({
      balance_cents: heldCents,
      remaining_cents: owedCents,
      available_cents: toCents(wallet.balance) - toCents(wallet.held_balance),
    });
    return { applicable: cents > 0 ? centsToAmount(cents) : 0 };
  }

  async applyHeldDepositOnCharge(orderId: number): Promise<{ applied: number }> {
    const { storeId, userId } = this.requireContext();
    const none = { applied: 0 };
    const session = await this.prisma.service_sessions.findFirst({
      where: { store_id: storeId, order_id: orderId },
      select: { id: true, booking_id: true, deposit_policy: true, settled_at: true, deposit_on_order: true },
    });
    if (!session || session.settled_at || !session.deposit_policy || !DEPOSIT_POLICIES.includes(session.deposit_policy)) return none;
    if (session.deposit_on_order) return none;
    const outcome = await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, orderId, storeId);
      const live = await tx.service_sessions.findFirst({ where: { id: session.id, store_id: storeId }, select: { settled_at: true } });
      if (live?.settled_at) return null;
      const held = await this.deposits.balanceOfInTx(tx, { store_id: storeId, sessionId: session.id, bookingId: session.booking_id });
      const heldCents = toCents(held.balance);
      if (heldCents <= 0) return null;
      const order = await tx.orders.findFirst({
        where: { id: orderId, store_id: storeId },
        select: { customer_id: true, currency: true, ...BOOKING_ORDER_PAID_SELECT },
      });
      if (!order) return null;
      const { owedCents } = bookingOrderPaid(order);
      if (owedCents <= 0) return null;
      if (heldCents >= owedCents) {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_DEPOSIT_010,
          'El anticipo cubre toda la cuenta: no hay saldo por cobrar. Usa «Liquidar» en el panel del anticipo de la atención.',
          { session_id: session.id, order_id: orderId },
        );
      }
      if (!order.customer_id) {
        throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002, 'Identifica al cliente para descontar el anticipo del cobro.');
      }
      const applied = await this.deposits.applyToOrderInTx(tx, {
        store_id: storeId,
        order_id: orderId,
        booking_id: session.booking_id,
        session_id: session.id,
        user_id: userId ?? null,
      });
      return { amount: applied.amount, paymentsReceived: applied.payments_received, currency: order.currency };
    });
    if (!outcome?.paymentsReceived.length) return none;
    await this.emitDepositPaymentReceived(orderId, outcome.paymentsReceived, outcome.currency ?? (await this.settings.getStoreCurrency()), userId ?? null);
    this.emit(storeId, session.id, 'deposit_applied', { order_id: orderId });
    return { applied: outcome.amount };
  }

  private async changeProvider(id: number, providerId?: number) {
    const { storeId, userId } = this.requireContext();
    if (!providerId) throw new VendixHttpException(ErrorCodes.STATION_001, 'Selecciona un proveedor.');
    const session = await this.findOne(id);
    if (!ACTIVE_SESSION_STATUSES.includes(session.status)) throw new VendixHttpException(ErrorCodes.STATION_006);
    const allocation = await this.prisma.service_allocations.findFirst({ where: { store_id: storeId, session_id: id, state: 'in_service' } });
    if (!allocation) throw new VendixHttpException(ErrorCodes.STATION_006);
    const timezone = await resolveStoreTimezone(this.prisma, storeId);
    const [compatible, activeProvider, schedule, exceptionRows] = await Promise.all([
      this.prisma.service_station_providers.findFirst({ where: { store_id: storeId, station_id: allocation.station_id, provider_id: providerId } }),
      this.prisma.service_providers.findFirst({ where: { id: providerId, store_id: storeId, is_active: true } }),
      this.businessHours.loadProviderBlocks([providerId]),
      this.prisma.provider_exceptions.findMany({ where: { provider_id: providerId }, select: { date: true, is_unavailable: true, custom_start_time: true, custom_end_time: true } }),
    ]);
    // A session without a service (QUI-1167) only needs a provider of the station.
    const serviceCompatibility = session.product_id
      ? await this.prisma.provider_services.findFirst({ where: { provider_id: providerId, product_id: session.product_id } })
      : true;
    const localParts = (date: Date) => {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
      return Object.fromEntries(parts.map((part) => [part.type, part.value])) as Record<string, string>;
    };
    const localNow = localParts(new Date());
    const localEnd = localParts(new Date(allocation.end_at));
    const localDate = `${localNow.year}-${localNow.month}-${localNow.day}`;
    const localEndDate = `${localEnd.year}-${localEnd.month}-${localEnd.day}`;
    const exception = exceptionRows.find((row) => row.date.toISOString().slice(0, 10) === localDate);
    const nextDate = addDaysToDateString(localDate, 1);
    const nextException = exceptionRows.find((row) => row.date.toISOString().slice(0, 10) === nextDate);
    const weekday = new Date(`${localDate}T00:00:00.000Z`).getUTCDay();
    const nextWeekday = (weekday + 1) % 7;
    const byWeekday = new Map<number, ClockWindow[]>();
    for (const window of schedule) {
      const list = byWeekday.get(window.day_of_week) ?? [];
      list.push({ start_time: window.start_time, end_time: window.end_time });
      byWeekday.set(window.day_of_week, list);
    }
    if (exception?.custom_start_time && exception.custom_end_time) {
      byWeekday.set(weekday, [{ start_time: exception.custom_start_time, end_time: exception.custom_end_time }]);
    }
    if (nextException?.is_unavailable && !nextException.custom_start_time) {
      byWeekday.set(nextWeekday, []);
    } else if (nextException?.custom_start_time && nextException.custom_end_time) {
      byWeekday.set(nextWeekday, [{ start_time: nextException.custom_start_time, end_time: nextException.custom_end_time }]);
    }
    const dayDiff = daysBetweenDateStrings(localDate, localEndDate);
    const nowMinutes = Number(localNow.hour) * 60 + Number(localNow.minute);
    const endMinutes = dayDiff * 1440 + Number(localEnd.hour) * 60 + Number(localEnd.minute);
    const insideSchedule =
      dayDiff >= 0 &&
      dayDiff <= 1 &&
      coversSpan(byWeekday, weekday, nowMinutes, endMinutes);
    if (!compatible || !activeProvider || !serviceCompatibility || exception?.is_unavailable || !insideSchedule) {
      throw new VendixHttpException(ErrorCodes.STATION_001, 'El proveedor no está habilitado para este servicio y horario.');
    }
    const result = await this.prisma.$transaction(async (tx) => {
      try {
        const updated = await tx.service_allocations.updateMany({
          where: { id: allocation.id, store_id: storeId, session_id: id, provider_id: allocation.provider_id },
          // QUI-1168: the allocation follows the new provider's simultaneous-services setting.
          data: { provider_id: providerId, provider_concurrent: activeProvider.allows_concurrent_services === true, updated_at: new Date() },
        });
        if (updated.count !== 1) throw new VendixHttpException(ErrorCodes.STATION_006);
        if (session.booking_id) {
          await tx.bookings.updateMany({ where: { id: session.booking_id, store_id: storeId }, data: { provider_id: providerId, updated_at: new Date() } });
        }
      } catch (error) {
        if (this.isExclusionConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_003);
        throw error;
      }
      await this.writeProgress(tx, storeId, id, 'provider_changed', userId ?? null, 'Proveedor de atención actualizado');
      return { id, provider_id: providerId };
    });
    this.emit(storeId, id, 'provider_changed', result);
    return result;
  }

  async extend(id: number, plannedEndAt: Date) {
    const { storeId, userId } = this.requireContext();
    const session = await this.findOne(id);
    if (!ACTIVE_SESSION_STATUSES.includes(session.status) || Number.isNaN(plannedEndAt.getTime())) throw new VendixHttpException(ErrorCodes.STATION_006);
    const now = new Date();
    // S10: only a `planned` session with a time rate charges the added time, in the same transaction.
    // Paquete estaciones: a fixed-price session (`rental_flat`) charges its block once; extending never adds blocks.
    const snapshot = readSessionRentalSnapshot(session);
    const flat = (session as { rental_flat?: boolean | null }).rental_flat === true;
    const chargeSnapshot = !flat && snapshot?.billing_mode === 'planned' && snapshotHasTimeRate(snapshot) && session.order_id ? snapshot : null;
    if (session.settled_at) throw this.settledDepositError();
    const tz = chargeSnapshot && chargeSnapshot.windows.length ? await resolveStoreTimezone(this.prisma, storeId) : null;
    const result = await this.prisma.$transaction(async (tx) => {
      if (chargeSnapshot) {
        // Order lock BEFORE the session row (settle takes them in that order), then re-read settled_at under it.
        const order = await lockOrderLifecycle(tx, session.order_id!, storeId);
        if (order.state !== 'draft') {
          throw new VendixHttpException(ErrorCodes.STATION_006, 'La cuenta ya fue cobrada; no se puede extender el tiempo con cobro.');
        }
        const live = await tx.service_sessions.findFirst({ where: { id, store_id: storeId }, select: { settled_at: true } });
        if (live?.settled_at) throw this.settledDepositError();
      }
      const claimed = await tx.service_sessions.updateMany({
        where: { id, store_id: storeId, status: { in: ACTIVE_SESSION_STATUSES } },
        data: { updated_at: now },
      });
      if (claimed.count !== 1) throw new VendixHttpException(ErrorCodes.STATION_006);
      const allocation = await tx.service_allocations.findFirst({ where: { store_id: storeId, session_id: id, state: 'in_service' } });
      if (!allocation || plannedEndAt <= allocation.end_at || plannedEndAt <= now) throw new VendixHttpException(ErrorCodes.STATION_009);
      // QUI-1151: an allocation of a cancelled booking or order in the added time is released
      // (it no longer occupies) instead of blocking the extension or failing with 23P01.
      await this.allocationCoordinator.releaseNonOccupyingAllocations(tx, {
        storeId,
        stationId: allocation.station_id,
        providerId: allocation.provider_id,
        startAt: allocation.start_at,
        endAt: plannedEndAt,
        excludeAllocationId: allocation.id,
      });
      const conflict = await tx.service_allocations.findFirst({
        where: {
          store_id: storeId,
          id: { not: allocation.id },
          state: { in: ACTIVE_ALLOCATIONS },
          start_at: { lt: plannedEndAt },
          end_at: { gt: allocation.start_at },
          // QUI-1168: a provider that attends simultaneous services only extends against the station.
          OR: [{ station_id: allocation.station_id }, ...(allocation.provider_id && !allocation.provider_concurrent ? [{ provider_id: allocation.provider_id }] : [])],
          AND: [ALLOCATION_OF_OCCUPYING_BOOKING],
        },
        orderBy: { start_at: 'asc' },
        select: { id: true, start_at: true },
      });
      if (conflict) {
        const timezone = await resolveStoreTimezone(this.prisma, storeId);
        const from = localTimeString(conflict.start_at, timezone).slice(0, 5);
        throw allocation.provider_id && !allocation.provider_concurrent
          ? new VendixHttpException(ErrorCodes.STATION_003, `El especialista tiene otra reserva desde las ${from}.`)
          : new VendixHttpException(ErrorCodes.STATION_002, `La estación tiene otra reserva desde las ${from}.`);
      }
      try {
        await tx.service_allocations.updateMany({ where: { id: allocation.id, store_id: storeId, session_id: id }, data: { end_at: plannedEndAt, updated_at: now } });
      } catch (error) {
        if (this.isExclusionConflict(error)) throw new VendixHttpException(ErrorCodes.STATION_008);
        throw error;
      }
      await tx.service_session_tokens.updateMany({
        where: { store_id: storeId, session_id: id, revoked_at: null, expires_at: { gt: now } },
        data: { expires_at: new Date(plannedEndAt.getTime() + 24 * 60 * 60 * 1000) },
      });
      let charged: { extra_minutes: number; blocks: number; total_cents: number } | null = null;
      if (chargeSnapshot) {
        charged = await addSessionExtensionLine(tx, {
          storeId,
          sessionId: id,
          orderId: session.order_id!,
          stationId: allocation.station_id,
          snapshot: chargeSnapshot,
          oldEnd: allocation.end_at,
          newEnd: plannedEndAt,
          tz,
          now,
          terms: allocation.station_terms,
        }, this.shippingTax);
        if (charged) await this.recalcOrderTotals(tx, session.order_id!, now);
      }
      await this.writeProgress(tx, storeId, id, 'extended', userId ?? null, 'Tiempo de atención extendido', charged ? { extension_minutes: charged.extra_minutes } : undefined);
      return { id, planned_end_at: plannedEndAt };
    });
    this.emit(storeId, id, 'extended', result);
    return result;
  }

  async findOne(id: number) {
    const { storeId } = this.requireContext();
    const session = await this.prisma.service_sessions.findFirst({
      where: { id, store_id: storeId },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.STATION_004, 'Sesión de servicio no encontrada en esta tienda.');
    }
    const [subjects, allocations, recentEvents, order, store] = await Promise.all([
      this.prisma.service_subjects.findMany({ where: { store_id: storeId, session_id: id }, orderBy: { created_at: 'asc' } }),
      this.prisma.service_allocations.findMany({ where: { store_id: storeId, session_id: id }, orderBy: { created_at: 'asc' } }),
      this.prisma.service_progress_events.findMany({
        where: { store_id: storeId, session_id: id },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: 101,
      }),
      session.order_id
        ? this.prisma.orders.findFirst({
            where: { id: session.order_id, store_id: storeId },
            include: {
              order_items: {
                orderBy: { id: 'asc' },
                include: SESSION_ITEM_SERVICE_STATE_INCLUDE,
              },
              // QUI-1170: el panel de resumen muestra cuánto se pagó y con qué método.
              // QUI-1169: the same rows feed the charge summary and the pre-bill (superset select).
              payments: {
                orderBy: { id: 'asc' },
                select: CHARGE_PAYMENT_SELECT,
              },
              // QUI-1397: only for the charge summary (not projected).
              refunds: BOOKING_ORDER_MONEY.refunds,
              // QUI-1440: only for `readDeliveredCancelGate` (not projected).
              _count: {
                select: {
                  invoices: { where: LOCKING_INVOICE_WHERE },
                  order_events: { where: ROUTE_WRITE_OFF_WHERE },
                },
              },
              users: {
                select: { id: true, first_name: true, last_name: true, email: true, phone: true, document_number: true },
              },
            },
          })
        : null,
      this.prisma.stores.findFirst({ where: { id: storeId }, select: { industries: true } }),
    ]);
    const eventsHaveOlder = recentEvents.length > 100;
    const progressEvents = recentEvents.slice(0, 100).reverse();
    // The order keeps the `payments` shape QUI-1170 exposes; the extra columns only feed the charge summary.
    // QUI-995 / review r8: which production lines already produced (their trash is disabled with the reason, and
    // the account cannot be voided from the station); read only when the account has production lines.
    const producedKeys = order?.order_items.some((line) => line.fulfillment_destination === 'production')
      ? await this.producedProductionKeys(this.prisma, order.id)
      : new Set<string>();
    // Review r11: the service the attention was opened with IS the attention (it ends with «Cerrar»), not an item
    // to hand over: the first live service line of that product, without a rental/extension kind.
    const mainServiceLineId =
      order?.order_items.find(
        (line) => line.item_type === 'service' && !line.service_line_kind && !line.cancelled_at && session.product_id != null && line.product_id === session.product_id,
      )?.id ?? null;
    // QUI-1210: a charged account (settled, left draft or holds a settled payment) is only refunded from the order
    // detail. A deposit advance is not a charge of the lines: it keeps the account editable, as before.
    const accountCharged =
      !!session.settled_at ||
      (!!order &&
        (order.state !== 'draft' ||
          (order.payments ?? []).some(
            (payment) => SETTLED_PAYMENT_STATES.has(payment.state) && !isDepositAdvancePayment(payment.transaction_id),
          )));
    // QUI-1458: only a drink at the bar depends on «Entregas automáticas»; without one, nothing is read.
    const autoDelivery = order?.order_items.some((line) => line.kitchen_ticket_items?.some((row) => row.is_delivery_only === true))
      ? (await loadAutoDeliveryStore(this.prisma, storeId)) != null
      : false;
    // QUI-1440: a delivered line is cancelled while the account still has a balance.
    const deliveredCancel = order ? await readDeliveredCancelGate(this.prisma, order) : null;
    const partlyPaid = accountCharged && deliveredCancel === 'available';
    const normalizedOrder = order
      ? (({ users, payments, refunds: _refunds, _count: _counted, ...orderData }) => ({
          ...orderData,
          delivered_cancel: deliveredCancel,
          order_items: orderData.order_items.map((line) => {
            const produced = line.fulfillment_destination === 'production' && producedKeys.has(productionKey(line.product_id, line.product_variant_id));
            // The trash shows the API's own reason (same function `removeItem` throws).
            const invoiced = deliveredCancel === 'invoiced' && !!line.delivered_at && !line.cancelled_at;
            const blocked = invoiced ? LINE_INVOICED_TEXT : removeBlockedReason(line, produced, accountCharged, autoDelivery);
            return { ...line, produced, remove_blocked_reason: partlyPaid && blocked === LINE_CHARGED_TEXT ? LINE_PARTLY_PAID_TEXT : blocked, is_main_service: line.id === mainServiceLineId };
          }),
          payments: payments?.map((payment) => ({
            id: payment.id,
            amount: payment.amount,
            state: payment.state,
            created_at: payment.created_at,
            store_payment_method: payment.store_payment_method
              ? {
                  display_name: payment.store_payment_method.display_name,
                  system_payment_method: payment.store_payment_method.system_payment_method
                    ? { display_name: payment.store_payment_method.system_payment_method.display_name }
                    : null,
                }
              : null,
            // The full account number never leaves the backend: the cashier only needs to recognize the account.
            bank_account: payment.bank_account
              ? {
                  name: payment.bank_account.name,
                  bank_name: payment.bank_account.bank_name,
                  account_last4: payment.bank_account.account_number ? String(payment.bank_account.account_number).slice(-4) : null,
                }
              : null,
          })),
          customer: users
            ? (({ document_number, ...customer }) => ({ ...customer, identification_number: document_number }))(users)
            : null,
        }))(order)
      : null;
    const intake = await this.buildIntakeSummary(session, order?.customer_id ?? null);
    const ownAllocation = allocations.find((row) => row.state === 'in_service')
      ?? allocations.find((row) => ACTIVE_ALLOCATIONS.includes(row.state));
    const nextRow = ownAllocation
      ? await this.prisma.service_allocations.findFirst({
          where: { store_id: storeId, station_id: session.station_id, id: { not: ownAllocation.id }, state: { in: ACTIVE_ALLOCATIONS }, start_at: { gt: ownAllocation.start_at } },
          orderBy: { start_at: 'asc' },
          select: NEXT_RESERVATION_SELECT,
        })
      : null;
    const plannedEnd = allocations.find((row) => row.state === 'in_service')?.end_at ?? null;
    const deposit = await this.buildDepositSummary(session, order, session.order_id ?? null);
    // S11: "Alquiler $100.000 (pagado) · Consumos $85.000 · Por cobrar $85.000".
    const rentalOrder = session.rental_order_id
      ? await this.prisma.orders.findFirst({
          where: { id: session.rental_order_id, store_id: storeId },
          select: { id: true, state: true, ...BOOKING_ORDER_PAID_SELECT, payments: { select: CHARGE_PAYMENT_SELECT } },
        })
      : null;
    const rentalBalance = rentalOrder ? rentalOrderBalance(rentalOrder) : null;
    const rental = rentalOrder && rentalBalance
      ? {
          order_id: rentalOrder.id,
          total: Number(rentalOrder.grand_total),
          paid: centsToAmount(rentalBalance.paidCents),
          remaining: centsToAmount(rentalBalance.owedCents),
        }
      : null;
    const consumption = order
      ? {
          order_id: order.id,
          total: Number(order.grand_total),
          paid: Number(order.total_paid),
          remaining: order.state === 'cancelled' ? 0 : Number(order.remaining_balance),
        }
      : null;
    const toCollect = Math.round(((consumption?.remaining ?? 0) + (rental?.remaining ?? 0)) * 100) / 100;
    const charge = await this.buildChargeSummary(storeId, session, { order, rentalOrder, deposit, consumption, rental, toCollect });
    return {
      ...session,
      deposit,
      rental,
      consumption,
      to_collect: toCollect,
      charge,
      subjects,
      allocations,
      progress_events: progressEvents,
      events_have_older: eventsHaveOlder,
      order: normalizedOrder,
      intake,
      planned_end_at: plannedEnd ? plannedEnd.toISOString() : null,
      next_reservation: toNextReservation(nextRow),
      // QUI-1192: the kitchen flow (fire → KDS → ready) only exists where the table has it.
      kitchen_enabled: storeIsRestaurant(store?.industries),
      // D9: why «Cancelar atención» / no-show is refused (something served), from the same rule the API applies.
      void_blocked_reason: ACTIVE_SESSION_STATUSES.includes(session.status)
        ? await this.servedVoidBlockReason(this.prisma, session.order_id, order ? { ...order, produced_keys: producedKeys } : undefined)
        : null,
    };
  }

  /**
   * QUI-1169: what the customer already paid (rental deposit, applied consumable deposit, partial payments,
   * each with its method), the consumable deposit still held, and the balance the cashier collects:
   * consumption + rental − deposit − payments. `null` without an account.
   */
  private async buildChargeSummary(
    storeId: number,
    session: { id: number; booking_id: number | null; opened_at: Date | null; settled_at: Date | null },
    parts: {
      order: ChargeOrderSource | null;
      rentalOrder: ChargeOrderSource | null;
      deposit: { received: number; prepaid?: number; balance: number; on_order?: number; leftover_policy?: string | null } | null;
      consumption: { total: number; remaining: number } | null;
      rental: { total: number; remaining: number } | null;
      toCollect: number;
    },
  ) {
    if (!parts.consumption && !parts.rental) return null;
    // The part of the deposit already paid on the account is one of its payments («Anticipo» line), not held money.
    const heldCents = parts.deposit && !session.settled_at ? Math.max(0, toCents(parts.deposit.balance) - toCents(parts.deposit.on_order ?? 0)) : 0;
    const depositMethods = parts.deposit && toCents(parts.deposit.received) > 0 ? await this.depositMethodLabels(storeId, session) : [];
    return buildSessionCharge({
      openedAt: session.opened_at ?? null,
      totalCents: toCents(parts.consumption?.total ?? 0) + toCents(parts.rental?.total ?? 0),
      owedCents: toCents(parts.toCollect),
      // A payment shows what is left of it after a refund, so total − paid is what is due.
      payments: [...(parts.order ? paymentsKept(parts.order) : []), ...(parts.rentalOrder ? paymentsKept(parts.rentalOrder) : [])],
      depositHeldCents: heldCents,
      depositMethods,
      depositCoverableCents: toCents(parts.consumption?.remaining ?? 0),
      reservationFeeCents:
        heldCents > 0 && parts.deposit?.leftover_policy === 'minimum_spend'
          ? // Same basis as the settlement (`planSettlement` gets the ledger's received): the booking prepayment
            // counted inside `received` for the «recargar» check is a payment of the account, never deposit money.
            Math.max(0, toCents(parts.deposit.received) - toCents(parts.deposit.prepaid ?? 0) - toCents(parts.consumption?.total ?? 0))
          : 0,
    });
  }

  /** How the consumable deposit was received ("Efectivo", "Nequi"...), distinct and in order. */
  private async depositMethodLabels(storeId: number, session: { id: number; booking_id: number | null }): Promise<string[]> {
    const receipts = await this.prisma.service_deposits.findMany({
      where: {
        store_id: storeId,
        kind: 'received',
        status: 'completed',
        OR: [{ session_id: session.id }, ...(session.booking_id != null ? [{ booking_id: session.booking_id }] : [])],
      },
      orderBy: { id: 'asc' },
      select: { method: true, store_payment_method_id: true },
    });
    const methodIds = [...new Set(receipts.map((row) => row.store_payment_method_id).filter((id): id is number => id != null))];
    const storeMethods = methodIds.length
      ? await this.prisma.store_payment_methods.findMany({
          where: { id: { in: methodIds }, store_id: storeId },
          select: { id: true, display_name: true, system_payment_method: { select: { display_name: true, type: true } } },
        })
      : [];
    const byId = new Map<number, string | null>(storeMethods.map((row) => [row.id, paymentMethodLabel({ store_payment_method: row })]));
    const labels = new Set<string>();
    for (const row of receipts) {
      const storeLabel = row.store_payment_method_id != null ? byId.get(row.store_payment_method_id) : null;
      const label = storeLabel ?? (row.method ? cashMethodLabel(String(row.method)) : null);
      if (label) labels.add(label);
    }
    return [...labels];
  }

  /**
   * Consumable deposit of the session (S8/S9): what was required and received, what the
   * account has consumed and what is left to consume. `null` for a session without deposit
   * (legacy or policy `none`), so the admin screens keep their old behavior.
   */
  private async buildDepositSummary(
    session: { id: number; booking_id: number | null; rental_order_id?: number | null; deposit_policy: string | null; deposit_required_amount: Prisma.Decimal | null; deposit_exhausted_policy: string | null; leftover_policy: string | null; settled_at: Date | null },
    order: { grand_total: Prisma.Decimal; tip_amount: Prisma.Decimal | null; total_paid?: Prisma.Decimal | null; order_items: Array<{ service_line_kind: string | null; cancelled_at: Date | null; final_unit_price: Prisma.Decimal; quantity: number }> } | null,
    orderId: number | null,
  ) {
    if (!session.deposit_policy || !DEPOSIT_POLICIES.includes(session.deposit_policy)) return null;
    const balance = await this.deposits.balanceOf({ sessionId: session.id, bookingId: session.booking_id });
    // Paquete estaciones (cierre): a deposit paid on the account is already in `total_paid`; it is the deposit here.
    const onOrderCents = orderId ? await this.deposits.onOrderCents({ sessionId: session.id, bookingId: session.booking_id }, orderId) : 0;
    // QUI-1189: the same figures the «recargar» check uses (a booking prepayment counts as received).
    const figures = await this.depositFiguresNow(this.prisma, this.requireContext().storeId, session, orderId, order, balance, onOrderCents);
    const availableCents = figures.plan.leftover_cents;
    return {
      required: Number(session.deposit_required_amount ?? 0),
      received: centsToAmount(figures.receivedCents),
      /** Booking prepayment counted inside `received` (0 unless a booking session in «recargar» mode). */
      prepaid: centsToAmount(figures.prepaidCents),
      applied: balance.applied,
      /** Part of the deposit already registered as a payment of the account (Órdenes and Cartera show it paid). */
      on_order: centsToAmount(onOrderCents),
      balance: balance.balance,
      // Once settled the deposit was applied, refunded or credited: nothing is left to consume.
      remaining_for_consumption: session.settled_at ? 0 : centsToAmount(availableCents),
      policy: session.deposit_policy,
      exhausted_policy: session.deposit_exhausted_policy,
      leftover_policy: session.leftover_policy,
      settled_at: session.settled_at,
    };
  }

  /**
   * What the deposit still leaves if the account were settled now: the leftover of `planSettlement`, fed with the same
   * inputs `prepareSettlementTx` uses (account base, payments already on the order, ledger balance). No fee: the
   * available amount is the room before any "Gastos de reserva" is charged.
   */
  private settlementPlanNow(
    order: { grand_total: Prisma.Decimal; tip_amount: Prisma.Decimal | null; total_paid?: Prisma.Decimal | null; order_items: Array<{ service_line_kind: string | null; cancelled_at: Date | null; final_unit_price: Prisma.Decimal; quantity: number }> } | null,
    balance: { received: number; balance: number },
    onOrderCents = 0,
    extraPaidCents = 0,
  ) {
    const consumption = order ? this.consumptionCents(order) : 0;
    return planSettlement({
      consumption_cents: consumption,
      paid_cents: Math.max(0, toCents(order?.total_paid) - onOrderCents) + extraPaidCents,
      received_cents: toCents(balance.received),
      balance_cents: toCents(balance.balance),
      leftover_policy: null,
    });
  }

  /**
   * Amount of the account the deposit is charged against, in cents: rental + extension + products, taxes in,
   * no tip, no "Gastos de reserva" line. It is the same base the settlement applies the deposit to
   * (`prepareSettlementTx`), so the available amount shown matches the leftover a settlement would leave.
   * Also the base of the recharge guard.
   */
  private consumptionCents(order: { grand_total: Prisma.Decimal; tip_amount: Prisma.Decimal | null; order_items: Array<{ service_line_kind: string | null; cancelled_at: Date | null; final_unit_price: Prisma.Decimal; quantity: number }> }): number {
    const feeCents = order.order_items
      .filter((item) => item.service_line_kind === 'reservation_fee' && !item.cancelled_at)
      .reduce((sum, item) => sum + toCents(item.final_unit_price) * Number(item.quantity ?? 1), 0);
    return Math.max(0, toCents(order.grand_total) - toCents(order.tip_amount) - feeCents);
  }

  async listActive(cursor?: number) {
    const { storeId } = this.requireContext();
    const page = await this.prisma.service_sessions.findMany({
      where: {
        store_id: storeId,
        status: { in: ACTIVE_SESSION_STATUSES as any },
        ...(cursor ? { id: { lt: cursor } } : {}),
      },
      orderBy: { id: 'desc' },
      take: 101,
    });
    const hasMore = page.length > 100;
    const sessions = page.slice(0, 100);
    if (!sessions.length) return { items: [], next_cursor: null };
    const ids = sessions.map((session) => session.id);
    const stationIds = [...new Set(sessions.map((session) => session.station_id))];
    const productIds = [...new Set(sessions.map((session) => session.product_id).filter((id): id is number => id !== null))];
    const [stations, products, subjects, allocations, orders] = await Promise.all([
      this.prisma.service_stations.findMany({ where: { store_id: storeId, id: { in: stationIds } }, select: { id: true, name: true } }),
      this.prisma.products.findMany({ where: { store_id: storeId, id: { in: productIds } }, select: { id: true, name: true } }),
      this.prisma.service_subjects.findMany({ where: { store_id: storeId, session_id: { in: ids } }, orderBy: { created_at: 'asc' } }),
      this.prisma.service_allocations.findMany({ where: { store_id: storeId, session_id: { in: ids }, state: { in: ACTIVE_ALLOCATIONS } }, orderBy: { created_at: 'desc' } }),
      this.prisma.orders.findMany({
        where: { store_id: storeId, service_session_id: { in: ids } },
        select: { id: true, service_session_id: true, order_number: true, state: true, grand_total: true, subtotal_amount: true, remaining_balance: true },
      }),
    ]);
    const stationById = new Map(stations.map((row) => [row.id, row.name]));
    const productById = new Map(products.map((row) => [row.id, row.name]));
    const orderBySessionId = new Map<number | null, (typeof orders)[number]>(orders.map((o) => [o.service_session_id, o]));
    const items = sessions.map((session) => {
      const ord = orderBySessionId.get(session.id);
      return {
        ...session,
        station_name: stationById.get(session.station_id) ?? 'Estación',
        product_name: session.product_id ? (productById.get(session.product_id) ?? 'Servicio') : 'Sin servicio',
        subject: subjects.find((row) => row.session_id === session.id) ?? null,
        allocation: allocations.find((row) => row.session_id === session.id) ?? null,
        order: ord
          ? {
              id: ord.id,
              order_number: ord.order_number,
              // D9: an open attention over a cancelled account waits for the deposit decision (board badge).
              state: ord.state,
              grand_total: Number(ord.grand_total),
              subtotal_amount: Number(ord.subtotal_amount),
              remaining_balance: Number(ord.remaining_balance),
            }
          : null,
      };
    });
    return { items, next_cursor: hasMore ? sessions[sessions.length - 1].id : null };
  }

  async addItem(sessionId: number, dto: AddSessionItemDto) {
    const result = await this.addItems(sessionId, [dto]);
    return { item: result.items[0], order_id: result.order_id, grand_total: result.grand_total };
  }

  /** Carga varias líneas a la cuenta de la atención en UNA transacción (botón "Cargar a estación" del POS). */
  async addItemsBulk(sessionId: number, items: AddSessionItemDto[]) {
    return this.addItems(sessionId, items);
  }

  private async addItems(sessionId: number, dtos: AddSessionItemDto[]) {
    const { storeId, userId } = this.requireContext();
    const found = await this.prisma.service_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
      select: { id: true, status: true, order_id: true, rental_order_id: true, booking_id: true, settled_at: true, accumulates_consumption: true },
    });
    if (!found || !ITEM_SESSION_STATUSES.includes(found.status)) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención no está activa.');
    }
    if (found.settled_at) throw this.settledDepositError();
    // Paquete estaciones: a station that does not accumulate consumption takes nothing on its account.
    if (found.accumulates_consumption === false) {
      throw new VendixHttpException(
        ErrorCodes.STATION_006,
        'Esta estación no acumula consumos: cobra los productos en una venta aparte.',
      );
    }
    const session = { id: found.id, order_id: found.order_id, rental_order_id: found.rental_order_id, booking_id: found.booking_id };
    const now = new Date();

    const added = await this.prisma.$transaction(async (tx) => {
      if (session.order_id) {
        const order = await lockOrderLifecycle(tx, session.order_id, storeId);
        if (order.state !== 'draft') {
          throw new VendixHttpException(ErrorCodes.STATION_006, 'La cuenta ya fue cobrada; no se pueden agregar ítems.');
        }
      }
      // Re-chequeo bajo el lock: un cierre que confirmó entre la lectura y la tx no recibe líneas.
      const live = await tx.service_sessions.findFirst({
        where: { id: session.id, store_id: storeId },
        select: { status: true, settled_at: true, deposit_policy: true, deposit_exhausted_policy: true },
      });
      if (!live || !ITEM_SESSION_STATUSES.includes(live.status)) {
        throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención no está activa.');
      }
      if (live.settled_at) throw this.settledDepositError();
      const items: order_items[] = [];
      for (const dto of dtos) {
        items.push(await this.addItemTx(tx, storeId, userId ?? null, session, dto, now));
      }
      const orderId = session.order_id!;
      // QUI-1357: motivo, valor y persona de cada precio cambiado, en la misma transacción.
      await recordItemPriceOverrides(this.orderHistory, tx, {
        orderId,
        storeId,
        organizationId: RequestContextService.getContext()?.organization_id ?? null,
        origin: 'service_station',
        items,
      });
      const totals = await this.recalcOrderTotals(tx, orderId, now);
      // S8: in recharge mode the consumption cannot pass what the customer has deposited.
      if (live.deposit_exhausted_policy === 'recharge' && live.deposit_policy && DEPOSIT_POLICIES.includes(live.deposit_policy)) {
        const held = await this.deposits.balanceOfInTx(tx, { store_id: storeId, sessionId: session.id, bookingId: session.booking_id });
        // QUI-1189: what a booking already paid on the account (prepayment) counts as received.
        // Same base as the deposit summary (`remaining_for_consumption`) and the settlement: rental and extension
        // lines count (the settlement applies the deposit to them); the tip does not.
        const [orderTip, lines] = await Promise.all([
          tx.orders.findFirst({ where: { id: orderId }, select: { tip_amount: true, total_paid: true } }),
          tx.order_items.findMany({
            where: { order_id: orderId, cancelled_at: null },
            select: { service_line_kind: true, cancelled_at: true, final_unit_price: true, quantity: true },
          }),
        ]);
        const figures = await this.depositFiguresNow(
          tx,
          storeId,
          { ...session, deposit_policy: live.deposit_policy, deposit_exhausted_policy: live.deposit_exhausted_policy },
          orderId,
          { grand_total: new Prisma.Decimal(totals.grand_total), tip_amount: orderTip?.tip_amount ?? null, total_paid: orderTip?.total_paid ?? null, order_items: lines },
          held,
          await this.deposits.onOrderCentsInTx(tx, storeId, { session_id: session.id, booking_id: session.booking_id }, orderId),
        );
        // Account still owed after the deposit: the same plan the settlement would produce.
        const shortfallCents = figures.plan.to_collect_cents;
        if (figures.gateActive && shortfallCents > 0) {
          throw new VendixHttpException(
            ErrorCodes.SERVICE_DEPOSIT_007,
            `El consumo supera el anticipo recibido (${formatMoneyEs(figures.receivedCents)}) por ${formatMoneyEs(shortfallCents)}. Recarga el anticipo para continuar.`,
            { received_amount: centsToAmount(figures.receivedCents), shortfall_amount: centsToAmount(shortfallCents) },
          );
        }
      }
      // QUI-1458: with «Entregas automáticas» a drink controlled by the bar reaches its screen when it is added,
      // like the table; its «Listo» is what delivers it. Turned off, the station works as before.
      let barTicketIds: number[] = [];
      let barItemIds: number[] = [];
      const autoDelivery = await loadAutoDeliveryStore(tx, storeId);
      if (autoDelivery) {
        const sent = await this.kitchenFire?.sendDeliveryLinesInTx(tx, storeId, orderId, {
          orderItemIds: items.map((item) => item.id),
        });
        barTicketIds = sent?.createdTicketIds ?? [];
        barItemIds = sent?.orderItemIds ?? [];
        // Who added it: «Deshacer» only works for that person.
        await recordAddedLines(this.orderHistory, tx, { storeId, orderId, origin: 'service_station' }, items);
      }
      return {
        order_id: orderId,
        grand_total: totals.grand_total,
        // The screen offers «Deshacer» only for what did not go to the bar.
        items: items.map((item) => (barItemIds.includes(item.id) ? { ...item, sent_to_bar: true } : item)),
        barTicketIds,
        settings: autoDelivery?.settings ?? null,
      };
    });
    const { barTicketIds, settings: storeSettings, ...result } = added;

    // QUI-1192: like the table (QUI-995), appended production lines need their production order. Best-effort.
    if (result.items.some((item) => item.fulfillment_destination === 'production')) {
      await requestProductionSaleSync(this.eventEmitter, this.logger, { order_id: result.order_id });
    }
    this.emit(storeId, sessionId, 'item_added', { order_id: result.order_id, grand_total: result.grand_total, items_count: result.items.length });
    await this.kitchenFire?.emitDeliveryTicketsAfterCommit(storeId, barTicketIds);
    // QUI-1458: in the background; what is not prepared is delivered once added.
    if (result.order_id) {
      requestAutoDelivery(this.eventEmitter, {
        store_id: storeId,
        order_id: result.order_id,
        order_item_ids: result.items.map((item) => item.id),
        trigger: 'added',
        settings: storeSettings,
      });
    }
    return result;
  }

  /**
   * Réplica del chequeo del POS (`PaymentsService.hasActivePermission` + `requireActivePermission`):
   * el helper del POS es privado, así que se lee del contexto, que ya trae solo permisos activos.
   */
  private requirePosPriceOverridePermission(): void {
    const ctx = RequestContextService.getContext();
    const roles = ctx?.roles || [];
    const allowed =
      ctx?.is_super_admin === true ||
      roles.includes('super_admin') ||
      roles.includes('SUPER_ADMIN') ||
      (ctx?.permissions || []).includes('store:pos:price_override');
    if (!allowed) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'No tienes permiso para realizar esta operación en POS.',
      );
    }
  }

  /**
   * Agrega una línea dentro de una transacción abierta. Crea la orden SVC-{id} si la
   * atención aún no tiene una (muta `session.order_id`). No recalcula totales: lo hace el llamador.
   */
  private async addItemTx(
    tx: Prisma.TransactionClient,
    storeId: number,
    userId: number | null,
    session: { id: number; order_id: number | null; booking_id?: number | null },
    dto: AddSessionItemDto,
    now: Date,
  ) {
    const product = await tx.products.findFirst({
      where: { id: dto.product_id, store_id: storeId },
    });
    if (!product) {
      throw new VendixHttpException(ErrorCodes.PROD_FIND_001, 'Producto no encontrado.');
    }
    // Insumo y Uso interno nunca se cargan a la cuenta: mismo guard que el POS.
    assertSaleNatureProducts([product]);
    const qty = Math.max(1, Number(dto.quantity || 1));
    // Variante: debe ser del producto, y un producto con variantes exige elegir una.
    const variant = dto.product_variant_id
      ? await tx.product_variants.findFirst({
          where: { id: dto.product_variant_id, product_id: product.id },
          select: { id: true, name: true, sku: true, price_override: true, is_on_sale: true, sale_price: true, track_inventory_override: true, service_pricing_type: true, service_duration_minutes: true },
        })
      : null;
    if (dto.product_variant_id && !variant) {
      throw new VendixHttpException(ErrorCodes.PRODUCT_VARIANT_MISMATCH, 'La variante no pertenece al producto.');
    }
    if (!variant && (await tx.product_variants.count({ where: { product_id: product.id } })) > 0) {
      throw new VendixHttpException(ErrorCodes.PRODUCT_VARIANT_MISMATCH, `Elige la variante de ${product.name}.`);
    }
    // Un precio escrito a mano se trata como el precio publicado del producto: el
    // impuesto se despeja o se suma según la configuración de ESE producto.
    const catalogPrice = catalogUnitPrice(product, variant);
    const unitPrice = dto.unit_price != null ? Number(dto.unit_price) : catalogPrice;
    // Mismo guard que el POS: cambiar el precio publicado exige que el producto lo permita.
    const priceOverridden = dto.unit_price != null && Math.round(unitPrice * 100) !== Math.round(catalogPrice * 100);
    if (priceOverridden && !product.allow_pos_price_override) {
      throw new VendixHttpException(
        ErrorCodes.POS_PRICE_OVERRIDE_NOT_ALLOWED_001,
        `El producto "${product.name}" no permite editar el precio en POS.`,
      );
    }
    // Mismo permiso que el POS (payments.service requireActivePermission): editar el precio exige
    // además `store:pos:price_override` del usuario actual.
    if (priceOverridden) this.requirePosPriceOverridePermission();
    const lineName = variant ? `${product.name} - ${variant.name || variant.sku}` : product.name;
    const tracksInventory = variant?.track_inventory_override ?? product.track_inventory;
    const lineTaxRows = (await resolveFullTaxRowsByProductId(tx, [product.id])).get(product.id) ?? [];

    if (!session.order_id) {
      const currency = await this.settings.getStoreCurrency();
      const booking = session.booking_id
        ? await tx.bookings.findFirst({ where: { id: session.booking_id, store_id: storeId }, select: { customer_id: true } })
        : null;
      const newOrder = await tx.orders.create({
        data: {
          store_id: storeId,
          created_by_user_id: userId,
          customer_id: booking?.customer_id ?? null,
          order_number: `SVC-${session.id}`,
          state: 'draft',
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
          service_session_id: session.id,
          updated_at: now,
        },
        select: { id: true },
      });
      session.order_id = newOrder.id;
      await tx.service_sessions.updateMany({ where: { id: session.id, store_id: storeId }, data: { order_id: newOrder.id } });
    }
    const orderId = session.order_id;

    // QUI-1192: same fulfillment matrix as a table line (QUI-999). A kitchen dish keeps
    // `skip_kds=false` and waits for «Enviar a cocina»; stock/production lines skip the KDS.
    // Outside restaurants the resolver returns null and the columns keep their defaults.
    const [lineDestination] = await resolveLineDestinations(
      tx,
      storeId,
      [{ product_id: product.id, product_variant_id: variant?.id ?? null, quantity: qty, requested: null }],
      { orderId },
    );

    // Same rule as the table (`table-sessions.service.ts`): a production line is made to order, its production
    // order consumes the inputs, so the finished good is not reserved here.
    if (tracksInventory && product.product_type === 'physical' && lineDestination?.destination !== 'production') {
      await reserveSessionLineStock(
        {
          stockValidator: this.stockValidator,
          sellableStockAllocator: this.sellableStockAllocator,
          stockLevelManager: this.stockLevelManager,
        },
        tx,
        {
          storeId,
          productId: product.id,
          variantId: variant?.id ?? null,
          lineName,
          quantity: qty,
          orderId,
          actorUserId: userId,
        },
      );
    }

    const item = await tx.order_items.create({
      data: {
        order_id: orderId,
        service_session_id: session.id,
        inventory_consumed_at_fire: false,
        ...(lineDestination?.destination
          ? { skip_kds: lineDestination.skip_kds, fulfillment_destination: lineDestination.destination }
          : {}),
        product_id: product.id,
        product_variant_id: variant?.id ?? null,
        product_name: lineName,
        description: dto.description || null,
        notes: dto.notes?.trim() || null,
        quantity: qty,
        item_type: product.product_type === 'physical' ? 'physical' : 'service',
        is_price_overridden: priceOverridden,
        // QUI-1357: por qué, quién y desde qué precio (el final lleva el impuesto, igual que el cobrado).
        ...(priceOverridden
          ? {
              price_override_reason: dto.price_override_reason?.trim() || null,
              price_overridden_by_user_id: userId,
              catalog_unit_price: new Prisma.Decimal(catalogPrice),
              catalog_final_price: buildSessionTaxedLine(catalogPrice, 1, lineTaxRows).final_unit_price,
            }
          : {}),
        updated_at: now,
        ...buildSessionTaxedLine(unitPrice, qty, lineTaxRows),
      },
    });

    await this.writeProgress(tx, storeId, session.id, 'item_added', userId, `Se agregó ${qty}x ${lineName} a la cuenta`);
    return item;
  }

  /**
   * Totales de la cuenta SVC con el mismo criterio que la cuenta de mesa:
   * subtotal = suma de bases, IVA = suma de `order_item_taxes` (o `tax_amount_item`
   * por unidad si la línea no tiene desglose), total = subtotal + IVA - descuento + propina.
   */
  private async recalcOrderTotals(tx: Prisma.TransactionClient, orderId: number, now: Date) {
    const totals = await writeSessionOrderTotals(tx, orderId, now);
    // Un presupuesto base del sistema (no fijado por nadie) acompaña al total para que
    // cobrar nunca choque contra un "tope" que el cliente no puso.
    if (totals.service_session_id && totals.store_id) {
      await this.ensureChargeBudget(tx, totals.store_id, totals.service_session_id, orderId);
    }
    return { subtotal: totals.subtotal, tax_amount: totals.tax, grand_total: totals.grandTotal };
  }

  async removeItem(sessionId: number, itemId: number) {
    const { storeId, userId } = this.requireContext();
    const session = await this.prisma.service_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
    });
    if (!session || !session.order_id) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'Atención no encontrada.');
    }
    if (!ITEM_SESSION_STATUSES.includes(session.status)) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención no está activa.');
    }
    // QUI-1210: removing from a charged account says where to go (refund), keeping the error codes.
    if (session.settled_at) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_009, LINE_CHARGED_TEXT);
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      // Con la orden bloqueada: si ya se cobró (dejó de ser borrador) la cuenta no se edita.
      const order = await lockOrderLifecycle(tx, session.order_id!, storeId);
      if (order.state !== 'draft') {
        throw new VendixHttpException(ErrorCodes.STATION_006, LINE_CHARGED_TEXT);
      }
      // Settle takes the same lock: re-read so a settlement committed after the first read freezes the lines.
      const live = await tx.service_sessions.findFirst({ where: { id: session.id, store_id: storeId }, select: { settled_at: true } });
      if (live?.settled_at) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_009, LINE_CHARGED_TEXT);
      const settledPayments = await tx.payments.findMany({ where: { order_id: session.order_id!, state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] } }, select: { transaction_id: true } });
      // A deposit advance is not a charge of the lines (see `findOne`).
      if (settledPayments.some((payment) => !isDepositAdvancePayment(payment.transaction_id))) {
        throw new VendixHttpException(ErrorCodes.STATION_006, LINE_CHARGED_TEXT);
      }
      // Se lee bajo el lock: dos borrados simultáneos dan "no encontrado", no un P2025.
      const item = await tx.order_items.findFirst({
        where: { id: itemId, order_id: session.order_id! },
        include: {
          products: { select: { product_type: true, track_inventory: true } },
          product_variants: { select: { track_inventory_override: true } },
          kitchen_ticket_items: { select: { id: true, status: true, is_delivery_only: true } },
        },
      });
      if (!item) {
        throw new VendixHttpException(ErrorCodes.ORD_ITEM_NOTES_NOT_FOUND_001, 'Ítem no encontrado en la orden.');
      }
      // QUI-1192: a line that already reached the kitchen or the customer is a fact; deleting it would orphan
      // its KDS ticket or erase a delivery. Same rule as the table (`canRemoveItem` blocks delivered lines); a
      // cancelled line stays as the record. A production line whose production order already produced holds
      // finished goods for this account (one production order per product + variant of the sale).
      const produced =
        item.fulfillment_destination === 'production' && !!item.product_id
          ? !!(await tx.production_orders.findFirst({
              where: {
                order_id: session.order_id!,
                product_id: item.product_id,
                product_variant_id: item.product_variant_id ?? null,
                status: { in: ['completed', 'partially_completed'] },
              },
              select: { id: true },
            }))
          : false;
      // QUI-1458: same rule as `findOne`; the setting is read only for a drink at the bar.
      const autoDelivery = item.kitchen_ticket_items.some((row) => row.is_delivery_only === true)
        && (await loadAutoDeliveryStore(tx, storeId)) != null;
      const blocked = removeBlockedReason(item, produced, false, autoDelivery);
      if (blocked) throw new VendixHttpException(ErrorCodes.STATION_006, blocked);
      const done = async () => {
        const totals = await this.recalcOrderTotals(tx, session.order_id!, now);
        await this.writeProgress(tx, storeId, session.id, 'item_removed', userId ?? null, `Se eliminó ${item.product_name} de la cuenta`);
        return { deleted: true, itemId, grand_total: totals.grand_total, production: item.fulfillment_destination === 'production' };
      };
      // QUI-1458: a drink waiting at the bar leaves like on the table: its row is cancelled, its reservation is
      // released and the line stays as cancelled (the bar ticket points to it).
      if (item.kitchen_ticket_items.length > 0) {
        const account = await tx.orders.findFirst({
          where: { id: session.order_id!, store_id: storeId },
          select: { id: true, store_id: true, stores: { select: { organization_id: true } } },
        });
        // Same rule as the order, the table and the item changes (QUI-1440).
        await this.orderFlow.assertMayCancelReopenedDelivery(tx, session.order_id!, [itemId]);
        const cancelEffects = await this.orderFlow.cancelOrderItemInTx(tx, {
          order: account,
          orderItemId: itemId,
          reason: 'Quitado de la cuenta de la estación',
          skipTotalsRecalc: true,
        });
        return { ...(await done()), cancelEffects };
      }
      const tracked = item.products?.product_type === 'physical'
        && (item.product_variants?.track_inventory_override ?? item.products?.track_inventory);
      // Review r6: a production line reserved nothing (made to order, like the table): releasing here would free a
      // sibling stock line's reservation of the same product.
      if (item.product_id && tracked && item.fulfillment_destination !== 'production') {
        // Solo las unidades de ESTA línea: una línea hermana del mismo producto conserva su reserva.
        await this.stockLevelManager.releaseReservationQuantity(
          'order', session.order_id!, item.product_id, item.product_variant_id, Number(item.quantity), 'cancelled', tx, { newestFirst: true },
        );
      }

      // order_item_taxes cae en cascada con la línea.
      await tx.order_items.delete({ where: { id: itemId } });
      return { ...(await done()), cancelEffects: null };
    });

    // QUI-1192: like every write point (QUI-995), the sync heals the production order of a removed line. Best-effort.
    const { production, cancelEffects, ...removed } = result;
    if (cancelEffects) {
      await this.orderFlow.runOrderItemCancelEffectsAfterCommit(session.order_id, itemId, storeId, cancelEffects);
    }
    if (production) {
      await requestProductionSaleSync(this.eventEmitter, this.logger, { order_id: session.order_id });
    }
    this.emit(storeId, sessionId, 'item_removed', { item_id: itemId, grand_total: removed.grand_total });
    return removed;
  }

  /**
   * QUI-1192: «Entregar» from the station, the station twin of `TableSessionsService.markItemDelivered`.
   * Validates only what is the station's own (active attention, the line is on ITS account and is a product,
   * not the rental time) and delegates the rest to the shared seam `OrderFlowService.deliverOrderItem`:
   * idempotency, kitchen readiness gate, stock commit and the `delivered_at` / `delivered_by_user_id` stamp.
   */
  async deliverItem(sessionId: number, itemId: number) {
    const { storeId, userId } = this.requireContext();
    const session = await this.prisma.service_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
      select: { id: true, status: true, order_id: true },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.STATION_004, 'Sesión de servicio no encontrada en esta tienda.');
    }
    if (!ITEM_SESSION_STATUSES.includes(session.status)) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención no está activa.');
    }
    const item = session.order_id
      ? await this.prisma.order_items.findFirst({
          where: { id: itemId, order_id: session.order_id },
          select: { id: true, product_name: true, quantity: true, service_line_kind: true, cancelled_at: true, delivered_at: true },
        })
      : null;
    if (!item) {
      throw new VendixHttpException(ErrorCodes.ORD_ITEM_NOTES_NOT_FOUND_001, 'Ítem no encontrado en la cuenta de esta atención.');
    }
    if (item.service_line_kind) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'El tiempo de la estación no se entrega: solo los productos de la cuenta.');
    }
    if (item.cancelled_at) {
      throw new VendixHttpException(ErrorCodes.STATION_006, `${item.product_name} fue cancelado; no se puede entregar.`);
    }
    await this.orderFlow.deliverOrderItem(session.order_id!, itemId, { from: 'station' });
    await this.logItemDelivered(storeId, userId ?? null, sessionId, session.order_id!, item);
    return this.findOne(sessionId);
  }

  /** QUI-1458: a line delivered by «Entregas automáticas» shows on the attention like one delivered by hand. */
  async announceItemAutoDelivered(orderId: number, orderItemId: number): Promise<void> {
    const { storeId, userId } = this.requireContext();
    const session = await this.prisma.service_sessions.findFirst({
      where: { store_id: storeId, order_id: orderId, status: { in: ACTIVE_SESSION_STATUSES } },
      select: { id: true },
    });
    if (!session) return;
    const item = await this.prisma.order_items.findFirst({
      where: { id: orderItemId, order_id: orderId, delivered_at: { not: null } },
      select: { id: true, product_name: true, quantity: true },
    });
    if (item) await this.logItemDelivered(storeId, userId ?? null, session.id, orderId, item);
  }

  private async logItemDelivered(
    storeId: number,
    userId: number | null,
    sessionId: number,
    orderId: number,
    item: { id: number; product_name: string; quantity: unknown },
  ): Promise<void> {
    const itemId = item.id;
    // One timeline entry per delivered line: decided under the order lock from the events already written, so two
    // simultaneous «Entregar» never log twice and a retry after a failed entry still logs it. Best-effort: the
    // delivery already happened, a failed log never turns it into an error for the operator.
    try {
      const logged = await this.prisma.$transaction(async (tx) => {
        await lockOrderLifecycle(tx, orderId, storeId);
        const existingEvent = await tx.service_progress_events.findFirst({
          where: { store_id: storeId, session_id: sessionId, event_type: 'item_delivered', metadata: { path: ['order_item_id'], equals: itemId } },
          select: { id: true },
        });
        if (existingEvent) return false;
        await this.writeProgress(tx, storeId, sessionId, 'item_delivered', userId, `Se entregó ${Number(item.quantity)}x ${item.product_name}`, { order_item_id: itemId });
        return true;
      });
      if (logged) this.emit(storeId, sessionId, 'item_delivered', { order_id: orderId, item_id: itemId });
    } catch (error) {
      this.logger.error(`Item ${itemId} of session ${sessionId} was delivered but its timeline entry failed: ${(error as Error).message}`);
    }
  }

  async publicProgress(id: number) {
    const { storeId } = this.requireContext();
    const session = await this.prisma.service_sessions.findFirst({
      where: { id, store_id: storeId },
      select: { id: true, status: true },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.STATION_004, 'Sesión de servicio no encontrada en esta tienda.');
    }
    const recentEvents = await this.prisma.service_progress_events.findMany({
      where: { store_id: storeId, session_id: id },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: 101,
      select: { id: true, event_type: true, public_text: true, created_at: true },
    });
    const hasOlderEvents = recentEvents.length > 100;
    const events = recentEvents.slice(0, 100).reverse();
    return {
      session_id: session.id,
      status: session.status,
      events: events.map((event) => ({ type: event.event_type, text: event.public_text, created_at: event.created_at })),
      events_have_older: hasOlderEvents,
    };
  }

  streamForStore(storeId: number) {
    const subject = this.notifications.getOrCreate(storeId);
    return {
      observable: subject.asObservable().pipe(filter((event) => event.type === 'service_session.progress')),
      unsubscribe: () => this.notifications.unsubscribe(storeId),
    };
  }

  private async writeProgress(tx: Prisma.TransactionClient, storeId: number, sessionId: number, type: string, actorUserId: number | null, publicText: string | null, metadata?: Prisma.InputJsonValue) {
    await tx.service_progress_events.create({ data: { store_id: storeId, session_id: sessionId, event_type: type, actor_user_id: actorUserId, public_text: publicText, ...(metadata ? { metadata } : {}) } });
  }

  private emit(storeId: number, sessionId: number, type: string, data: Record<string, unknown>) {
    this.notifications.push(storeId, {
      id: ++this.eventId,
      type: 'service_session.progress',
      title: 'Atención actualizada',
      body: type,
      data: { session_id: sessionId, event_type: type, ...data },
      created_at: new Date().toISOString(),
    });
  }

  private isExclusionConflict(error: unknown) {
    if (!error || typeof error !== 'object') return false;
    const value = error as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { code?: string } } }; cause?: { code?: string } };
    return value.code === '23P01' || value.meta?.code === '23P01' || value.meta?.driverAdapterError?.cause?.code === '23P01' || value.cause?.code === '23P01';
  }

  /** La estación quedó ocupada por otra atención concurrente (doble ocupación impedida por la base). */
  private isStationTaken(error: unknown) {
    if (this.isUniqueConflict(error)) return true;
    return error instanceof VendixHttpException && ['STATION_002', 'STATION_008'].includes(error.errorCode);
  }

  private isUniqueConflict(error: unknown) {
    return !!error && typeof error === 'object' && (error as { code?: string }).code === 'P2002';
  }

  /**
   * Room for consumption that money paid for the attention outside the deposit ledger leaves (QUI-1189, D5 revised):
   * what was paid for the attention (non-deposit payments of the booking order taken as the account, and the settled
   * prepayment of the separate rental order, deposit advances excluded: the ledger counts those) MINUS what the
   * rental itself costs. A prepayment that only covers the rental gives no room: consuming requires a recharge.
   * - Booking order as the account: `paidTowardsAccountCents` = its non-deposit payments; the plan keeps the rental
   *   in the account, so the unpaid part of the rental is owed before any consumption (settlement does the same).
   * - Separate rental order: only the excess of its prepayment over its own total (`rentalExcessCents`) pays for
   *   consumption of the account order.
   * - `excessCents` (what the summary and the error details show as received besides the ledger) = payments of the
   *   account above its booked cost (rental lines and everything the order held before the session opened: a POS
   *   sale may carry other products) plus the rental-order excess.
   */
  private async consumptionRoomInTx(
    client: Pick<Prisma.TransactionClient, 'orders' | 'payments' | 'order_items' | 'service_sessions'>,
    storeId: number,
    session: { id: number; booking_id: number | null; rental_order_id?: number | null; created_at?: Date | null },
    orderId: number | null,
  ): Promise<{ paidCents: number; paidTowardsAccountCents: number; excessCents: number; bookedCostCents: number }> {
    let accountPaidCents = 0;
    let bookedCostCents = 0;
    if (orderId != null) {
      const order = await client.orders.findFirst({ where: { id: orderId, store_id: storeId }, select: { total_paid: true } });
      const onOrder = await this.deposits.onOrderCentsInTx(client, storeId, { session_id: session.id, booking_id: session.booking_id }, orderId);
      accountPaidCents = Math.max(0, toCents(order?.total_paid) - onOrder);
      const [opened, lines] = await Promise.all([
        session.created_at ? Promise.resolve({ created_at: session.created_at }) : client.service_sessions.findFirst({ where: { id: session.id, store_id: storeId }, select: { created_at: true } }),
        client.order_items.findMany({
          where: { order_id: orderId, cancelled_at: null },
          select: { service_line_kind: true, final_unit_price: true, quantity: true, created_at: true },
        }),
      ]);
      const openedAt = opened?.created_at ?? null;
      bookedCostCents = (lines ?? [])
        .filter((line) => line.service_line_kind !== 'reservation_fee')
        .filter((line) => line.service_line_kind === RENTAL_LINE_KIND || (openedAt != null && (line.created_at == null || line.created_at <= openedAt)))
        .reduce((sum, line) => sum + toCents(line.final_unit_price) * Number(line.quantity ?? 1), 0);
    }
    let rentalPaidCents = 0;
    let rentalExcessCents = 0;
    if (session.rental_order_id != null && session.rental_order_id !== orderId) {
      const rental = await client.orders.findFirst({
        where: { id: session.rental_order_id, store_id: storeId },
        select: { state: true, ...BOOKING_ORDER_PAID_SELECT, payments: { select: { ...BOOKING_ORDER_MONEY.payments.select, transaction_id: true } } },
      });
      if (rental && rental.state !== 'cancelled') {
        rentalPaidCents = bookingOrderPaid({ ...rental, payments: rental.payments.filter((payment) => !isDepositAdvancePayment(payment.transaction_id)) }).paidCents;
        rentalExcessCents = Math.max(0, rentalPaidCents - toCents(rental.grand_total));
      }
    }
    return {
      paidCents: accountPaidCents + rentalPaidCents,
      paidTowardsAccountCents: accountPaidCents + rentalExcessCents,
      excessCents: Math.max(0, accountPaidCents - bookedCostCents) + rentalExcessCents,
      bookedCostCents,
    };
  }

  /**
   * QUI-1189: a booking session in «recargar» mode raises its deposit cap to what the account legitimately owes
   * now (booked cost + deposits + excess payments) before charging, so a payment registered on the account after
   * the last deposit never leaves «Cobrar» blocked by a stale cap. Raise only; never creates a cap.
   */
  private async refreshBookingDepositBudgetInTx(
    tx: Prisma.TransactionClient,
    storeId: number,
    session: { id: number; booking_id: number | null; rental_order_id?: number | null; deposit_policy?: string | null; deposit_exhausted_policy?: string | null },
    orderId: number,
  ): Promise<void> {
    if (!session.booking_id || session.deposit_exhausted_policy !== 'recharge' || !DEPOSIT_POLICIES.includes(session.deposit_policy ?? 'none')) return;
    const held = await this.deposits.balanceOfInTx(tx, { store_id: storeId, sessionId: session.id, bookingId: session.booking_id });
    const budgetCents = await this.depositBudgetCentsInTx(tx, storeId, session, orderId, held);
    if (budgetCents == null) return;
    const order = await tx.orders.findFirst({ where: { id: orderId, store_id: storeId }, select: { currency: true } });
    await writeDepositBudget(tx, {
      storeId,
      sessionId: session.id,
      orderId,
      amountCents: budgetCents,
      currency: order?.currency ?? (await this.settings.getStoreCurrency()),
      raiseOnly: true,
      onlyIfCapped: true,
    });
  }

  /**
   * Amount of the non-system `service_budgets` cap of a «recargar» session, or `null` when no cap must be written.
   * Walk-in: what the ledger received. Booking session: the consumption cap is enforced by the `addItems` check
   * (`depositFiguresNow`), so the budget row must never block charging the account: it is written only when that
   * gate is active and covers everything the account legitimately owes (booked cost of the account + deposits
   * received + payments above the booked cost). QUI-1189 r6 P1-1.
   */
  private async depositBudgetCentsInTx(
    tx: Pick<Prisma.TransactionClient, 'orders' | 'payments' | 'order_items' | 'service_sessions'>,
    storeId: number,
    session: { id: number; booking_id: number | null; rental_order_id?: number | null; deposit_policy?: string | null },
    orderId: number | null,
    held: { received: number },
  ): Promise<number | null> {
    if (!session.booking_id) {
      const cents = toCents(held.received);
      return cents > 0 ? cents : null;
    }
    const room = await this.consumptionRoomInTx(tx, storeId, session, orderId);
    const receivedCents = toCents(held.received) + room.excessCents;
    const gateActive = receivedCents > 0 || session.deposit_policy === 'required';
    if (!gateActive) return null;
    const cents = room.bookedCostCents + receivedCents;
    return cents > 0 ? cents : null;
  }

  /**
   * The deposit figures of a session, one place for the «recargar» check, the budget and the summary (QUI-1189):
   * `receivedCents` = deposits received + the room a booking prepayment leaves after paying its rental (booking
   * sessions in «recargar» mode only) and the plan of what the account still owes. `gateActive` = there is
   * something to cap against, with the same origin rule as a walk-in of the station: deposits received (> 0), or a
   * `required` deposit policy (met through the booking prepayment). Optional policy + no deposit = no cap.
   */
  private async depositFiguresNow(
    client: Pick<Prisma.TransactionClient, 'orders' | 'payments' | 'order_items' | 'service_sessions'>,
    storeId: number,
    session: { id: number; booking_id: number | null; rental_order_id?: number | null; deposit_policy?: string | null; deposit_exhausted_policy?: string | null },
    orderId: number | null,
    order: SettlementOrderInput | null,
    held: { received: number; balance: number },
    onOrderCents: number,
  ): Promise<{ receivedCents: number; prepaidCents: number; gateActive: boolean; plan: ReturnType<typeof planSettlement> }> {
    const counts = !!session.booking_id && session.deposit_exhausted_policy === 'recharge';
    if (!counts) {
      const plan = this.settlementPlanNow(order, held, onOrderCents, 0);
      return { receivedCents: toCents(held.received), prepaidCents: 0, gateActive: toCents(held.received) > 0, plan };
    }
    const room = await this.consumptionRoomInTx(client, storeId, session, orderId);
    const plan = planSettlement({
      consumption_cents: order ? this.consumptionCents(order) : 0,
      paid_cents: room.paidTowardsAccountCents,
      received_cents: toCents(held.received),
      balance_cents: toCents(held.balance),
      leftover_policy: null,
    });
    const receivedCents = toCents(held.received) + room.excessCents;
    return { receivedCents, prepaidCents: room.excessCents, gateActive: receivedCents > 0 || session.deposit_policy === 'required', plan };
  }

  /** S4/S9: top-up of the consumable deposit of an active session (`POST :id/deposits`). */
  async addDeposit(sessionId: number, dto: ServiceSessionDepositDto) {
    const { storeId, userId } = this.requireContext();
    await this.assertCashGate(userId);
    const session = await this.prisma.service_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
      select: { id: true, status: true, order_id: true, rental_order_id: true, booking_id: true, deposit_policy: true, deposit_exhausted_policy: true, settled_at: true },
    });
    if (!session || !ITEM_SESSION_STATUSES.includes(session.status)) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención no está activa.');
    }
    if (!session.deposit_policy || !DEPOSIT_POLICIES.includes(session.deposit_policy)) {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_011, 'Esta atención no maneja anticipo.');
    }
    if (session.settled_at) throw this.settledDepositError();
    if (!session.order_id) throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención aún no tiene cuenta.');
    const orderId = session.order_id;

    let event: ServiceDepositReceivedEvent | null = null;
    const created = await this.prisma.$transaction(async (tx) => {
      const locked = await lockOrderLifecycle(tx, orderId, storeId);
      const live = await tx.service_sessions.findFirst({ where: { id: sessionId, store_id: storeId }, select: { settled_at: true } });
      if (live?.settled_at) throw this.settledDepositError();
      if (locked.state !== 'draft') {
        throw new VendixHttpException(ErrorCodes.STATION_006, 'La cuenta ya fue cobrada; no se puede recargar el anticipo.');
      }
      const order = await tx.orders.findFirst({ where: { id: orderId, store_id: storeId }, select: { customer_id: true, currency: true } });
      if (!order?.customer_id) {
        throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002, 'Identifica al cliente para recibir el anticipo.');
      }
      const received = await this.deposits.receiveInTx(tx, {
        store_id: storeId,
        customer_id: order.customer_id,
        booking_id: session.booking_id,
        session_id: sessionId,
        amount: dto.amount,
        method: dto.method,
        store_payment_method_id: dto.store_payment_method_id ?? null,
        bank_account_id: dto.bank_account_id ?? null,
        in_person_only: true,
        request_id: dto.request_id,
        user_id: userId ?? null,
      });
      event = received.event;
      // S8: in the same transaction as each receive, the cap follows the total received.
      if (session.deposit_exhausted_policy === 'recharge') {
        const held = await this.deposits.balanceOfInTx(tx, { store_id: storeId, sessionId, bookingId: session.booking_id });
        const budgetCents = await this.depositBudgetCentsInTx(tx, storeId, { id: sessionId, booking_id: session.booking_id, rental_order_id: session.rental_order_id, deposit_policy: session.deposit_policy }, orderId, held);
        if (budgetCents != null) {
          await writeDepositBudget(tx, { storeId, sessionId, orderId, amountCents: budgetCents, currency: order.currency ?? (await this.settings.getStoreCurrency()) });
        }
      }
      return received.created;
    });

    this.deposits.announceReceived(event);
    this.emit(storeId, sessionId, 'deposit_received', { created });
    return { created, deposit: (await this.findOne(sessionId)).deposit };
  }

  /**
   * Settlement preview (`GET :id/settlement`). Runs the exact settlement steps that do not
   * move money (final rental line, "Gastos de reserva" line) and rolls them back, so the
   * numbers are the ones `settle` will produce.
   */
  async getSettlement(sessionId: number) {
    const { storeId } = this.requireContext();
    const session = await this.requireSettleableSession(storeId, sessionId);
    if (session.settled_at) return this.settledSnapshot(storeId, session);
    try {
      await this.prisma.$transaction(async (tx) => {
        const prep = await this.prepareSettlementTx(tx, storeId, session);
        throw new SettlementPreviewRollback(this.settlementPreview(session, prep));
      });
    } catch (error) {
      if (error instanceof SettlementPreviewRollback) return error.preview;
      throw error;
    }
    throw new VendixHttpException(ErrorCodes.STATION_006);
  }

  /**
   * S12: one transaction with the order locked. Final rental line, "Gastos de reserva" line
   * (minimum spend), deposit applied to the account, leftover refunded or kept as credit,
   * recharge cap raised to the final total, `settled_at`. After commit: events and, with the
   * account covered, the invoicing seam. Idempotent once `settled_at` is set.
   */
  async settle(sessionId: number, dto: SettleServiceSessionDto) {
    const { storeId, userId } = this.requireContext();
    const session = await this.requireSettleableSession(storeId, sessionId);
    if (session.settled_at) return this.settledSnapshot(storeId, session);
    const orderId = session.order_id!;

    let refundEvent: ServiceDepositRefundedEvent | null = null;
    let paymentsReceived: ServiceDepositPaymentReceived[] = [];
    const outcome = await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, orderId, storeId);
      const live = await tx.service_sessions.findFirst({ where: { id: sessionId, store_id: storeId }, select: { settled_at: true } });
      if (live?.settled_at) return null;
      const prep = await this.prepareSettlementTx(tx, storeId, session);
      if (!prep.customerId && toCents(prep.balance.received) > 0) {
        throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002, 'Identifica al cliente para liquidar el anticipo.');
      }
      let appliedCents = 0;
      if (prep.plan.apply_cents > 0) {
        const applied = await this.deposits.applyToOrderInTx(tx, {
          store_id: storeId,
          order_id: orderId,
          booking_id: session.booking_id,
          session_id: sessionId,
          user_id: userId ?? null,
        });
        appliedCents = toCents(applied.amount);
        paymentsReceived = applied.payments_received;
      }
      const after = await this.deposits.balanceOfInTx(tx, { store_id: storeId, sessionId, bookingId: session.booking_id });
      const leftoverCents = toCents(after.balance);
      let leftoverAction: 'refund' | 'credit' | null = null;
      if (leftoverCents > 0) {
        leftoverAction = dto.leftover_action ?? 'credit';
        const move = {
          store_id: storeId,
          customer_id: prep.customerId!,
          booking_id: session.booking_id,
          session_id: sessionId,
          user_id: userId ?? null,
        };
        if (leftoverAction === 'refund') {
          // Money leaves the drawer: the acting user needs an open session when the register is mandatory.
          await this.assertCashGate(userId);
          const refunded = await this.deposits.refundInTx(tx, {
            ...move,
            method: dto.refund_method ?? 'cash',
            store_payment_method_id: dto.store_payment_method_id ?? null,
            request_id: `${dto.request_id}:refund`,
          });
          refundEvent = refunded.event;
        } else {
          await this.deposits.releaseInTx(tx, { ...move, request_id: `${dto.request_id}:release` });
        }
      }
      // A10: "Liquidar" counts as the approval that raises an existing recharge cap to the final total.
      const final = await computeSessionOrderTotals(tx, orderId);
      if (session.deposit_exhausted_policy === 'recharge') {
        await writeDepositBudget(tx, {
          storeId,
          sessionId,
          orderId,
          // The cap is compared without the tip (`ensureChargeBudget`, `payOrder`).
          amountCents: toCents(final.grandTotal) - toCents(final.tip),
          currency: prep.currency,
          raiseOnly: true,
          onlyIfCapped: true,
        });
      }
      const settledAt = new Date();
      const claimed = await tx.service_sessions.updateMany({
        where: { id: sessionId, store_id: storeId, settled_at: null },
        data: { settled_at: settledAt, updated_at: settledAt },
      });
      if (claimed.count !== 1) throw this.settledDepositError();
      return {
        settled_at: settledAt,
        invoice_total: centsToAmount(toCents(final.grandTotal)),
        fee: centsToAmount(prep.plan.fee_cents),
        applied: centsToAmount(appliedCents),
        leftover: { amount: centsToAmount(leftoverCents), action: leftoverAction },
        remaining_to_collect: final.remaining,
        covered: toCents(final.remaining) === 0 && toCents(final.grandTotal) > 0,
        currency: prep.currency,
      };
    });
    if (!outcome) return this.settledSnapshot(storeId, { ...session, settled_at: new Date() });

    this.deposits.announceRefunded(refundEvent);
    await this.emitDepositPaymentReceived(orderId, paymentsReceived, outcome.currency, userId ?? null);
    if (outcome.covered) {
      // The account is fully paid by the deposit: promote it and run the invoice emitter. With a
      // balance left, the cashier collects through the normal payment flow, which already invoices.
      try {
        await this.orderFlow.settlePaidServiceSessionOrder(orderId, userId ?? undefined);
      } catch (error) {
        this.logger.error(`Settling the paid account of session ${sessionId} failed: ${(error as Error).message}`);
      }
    }
    this.emit(storeId, sessionId, 'deposit_settled', { order_id: orderId });
    const { currency: _currency, covered: _covered, ...result } = outcome;
    // Paid online, or a later charge already printed it: the screen prints no ticket.
    const noTicket = toCents(result.applied) > 0 && !(await this.lastPaidByDeskDeposit(storeId, orderId));
    return {
      session_id: sessionId,
      order_id: orderId,
      already_settled: false,
      ...result,
      ...(noTicket && { no_ticket: true as const }),
      deposit: (await this.findOne(sessionId)).deposit,
    };
  }

  /** The deposit just applied is what paid the order and staff received it. Never throws: the settlement is already done. */
  private async lastPaidByDeskDeposit(storeId: number, orderId: number): Promise<boolean> {
    try {
      return await lastPaidByDeskDeposit(this.prisma, storeId, orderId);
    } catch (error) {
      this.logger.warn(`Ticket of order ${orderId} not resolved: ${(error as Error).message}`);
      return false;
    }
  }

  /**
   * Paquete estaciones (S5): cancels an attention from the screen, deciding first what happens with the
   * consumable deposit still held. refund = it leaves the drawer by the chosen method; credit = it stays as the
   * customer's credit; retain = `retain_amount` (default all) is billed as "Gastos de reserva" on its own paid
   * order (same flow as a retained booking deposit) and the rest stays as credit. The money moves first and the
   * session is cancelled after: a retry finds nothing held and only cancels.
   */
  /** `loaded`: the attention the caller just read (`voidForCancelledOrder`), so it is not read twice. */
  async cancelSession(sessionId: number, dto: CancelServiceSessionDto, loaded?: Awaited<ReturnType<ServiceSessionsService['findOne']>>) {
    const { storeId, userId } = this.requireContext();
    const session = loaded ?? (await this.findOne(sessionId));
    if (!ACTIVE_SESSION_STATUSES.includes(session.status)) throw new VendixHttpException(ErrorCodes.STATION_006);
    await this.assertNothingServedBeforeVoid(this.prisma, session.order_id);
    const held = await this.deposits.balanceOf({ sessionId, bookingId: session.booking_id ?? null });
    const heldCents = session.settled_at ? 0 : toCents(held.balance);
    // D9 (review r7): the deposit moves in the SAME transaction that voids the attention, after the order lock and
    // the «nothing served» re-check: a line sent to the kitchen meanwhile rolls back both, never money without void.
    let settleDepositInTx: ((tx: Prisma.TransactionClient) => Promise<void>) | undefined;
    let refundEvent: ServiceDepositRefundedEvent | null = null;
    let retained: RetainedDeposit | null = null;
    let currency: string | null = null;
    if (heldCents > 0) {
      if (!dto.deposit_action) {
        throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_010, 'Decide qué pasa con el anticipo antes de cancelar.');
      }
      const customerId = await this.depositCustomerOf(storeId, sessionId, session.order_id ?? null);
      if (!customerId) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002, 'Identifica al cliente para mover el anticipo.');
      const move = { store_id: storeId, customer_id: customerId, booking_id: session.booking_id ?? null, session_id: sessionId, user_id: userId ?? null };
      if (dto.deposit_action === 'retain') {
        const retainCents = Math.min(heldCents, dto.retain_amount != null ? toCents(dto.retain_amount) : heldCents);
        if (retainCents <= 0) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_004);
        const storeCurrency = await this.settings.getStoreCurrency();
        currency = storeCurrency;
        settleDepositInTx = async (tx) => {
          retained = await this.retainDepositInTx(tx, storeId, sessionId, move, heldCents, retainCents, storeCurrency, dto.request_id);
        };
      } else {
        if (dto.deposit_action === 'refund') await this.assertCashGate(userId);
        settleDepositInTx = async (tx) => {
          if (dto.deposit_action === 'refund') {
            const refunded = await this.deposits.refundInTx(tx, {
              ...move,
              method: dto.refund_method ?? 'cash',
              store_payment_method_id: dto.store_payment_method_id ?? null,
              request_id: `${dto.request_id}:refund`,
            });
            refundEvent = refunded.event;
          } else {
            await this.deposits.releaseInTx(tx, { ...move, request_id: `${dto.request_id}:release` });
          }
          await tx.service_sessions.updateMany({ where: { id: sessionId, store_id: storeId, settled_at: null }, data: { settled_at: new Date(), updated_at: new Date() } });
        };
      }
    }
    const transition: ServiceSessionTransitionDto = { action: 'cancel', public_text: dto.public_text };
    let updated: { id: number; status: string; closed_at: Date | null };
    try {
      ({ updated } = await this.runTransition(sessionId, transition, false, settleDepositInTx));
    } catch (error) {
      // A concurrent «Retener» (double click) created SVC-<id>-G first and cancels the attention: same as a retry,
      // answer with the attention it left cancelled; only a still-open attention is an error.
      if (dto.deposit_action !== 'retain' || !this.isUniqueConflict(error)) throw error;
      const now = await this.prisma.service_sessions.findFirst({ where: { id: sessionId, store_id: storeId }, select: { id: true, status: true, closed_at: true } });
      if (now?.status !== 'cancelled') {
        throw new VendixHttpException(ErrorCodes.STATION_006, 'El anticipo se está reteniendo en otra pantalla; actualiza la atención.');
      }
      return now;
    }
    if (settleDepositInTx && dto.deposit_action === 'refund') this.deposits.announceRefunded(refundEvent);
    if (retained && currency) await this.afterDepositRetained(sessionId, retained, currency, userId ?? null);
    return updated;
  }

  /** Customer whose wallet holds the session deposit: the account's customer, else the deposit rows'. */
  private async depositCustomerOf(storeId: number, sessionId: number, orderId: number | null): Promise<number | null> {
    const order = orderId ? await this.prisma.orders.findFirst({ where: { id: orderId, store_id: storeId }, select: { customer_id: true } }) : null;
    if (order?.customer_id) return order.customer_id;
    const row = await this.prisma.service_deposits.findFirst({
      where: { store_id: storeId, session_id: sessionId, kind: 'received', status: 'completed' },
      select: { customer_id: true },
    });
    return row?.customer_id ?? null;
  }

  /** QUI-1413: the station as the booking behind this session accepted it; a walk-in has no frozen terms. */
  private async withSessionTerms<T extends object>(tx: Prisma.TransactionClient, storeId: number, sessionId: number, station: T | null | undefined): Promise<T | null> {
    if (!station) return null;
    return withStationTerms(station, await this.sessionTerms(tx, storeId, sessionId));
  }

  /** Conditions frozen by the booking behind this session; undefined or null when there are none. */
  private async sessionTerms(tx: Prisma.TransactionClient, storeId: number, sessionId: number): Promise<unknown> {
    const allocation = await tx.service_allocations.findFirst({
      where: { store_id: storeId, session_id: sessionId },
      orderBy: { id: 'desc' },
      select: { station_terms: true },
    });
    return allocation?.station_terms;
  }

  /**
   * Retained part of the deposit of a cancelled attention: a finished order `SVC-<id>-G` with one
   * "Gastos de reserva" line (tax of the station fee, always inclusive), paid by the deposit and invoiced like the
   * reservation fee order. What is not retained stays as the customer's credit.
   */
  private async retainDepositInTx(
    tx: Prisma.TransactionClient,
    storeId: number,
    sessionId: number,
    move: { store_id: number; customer_id: number; booking_id: number | null; session_id: number; user_id: number | null },
    heldCents: number,
    retainCents: number,
    currency: string,
    requestId: string,
  ): Promise<RetainedDeposit | null> {
    const now = new Date();
    const orderNumber = `SVC-${sessionId}-G`;
    const existing = await tx.orders.findFirst({ where: { store_id: storeId, order_number: orderNumber }, select: { id: true } });
    if (existing) return null; // a retry: the retention already happened
    const live = await tx.service_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
      select: { station: { select: { reservation_fee_tax_category_id: true } } },
    });
    const station = await this.withSessionTerms(tx, storeId, sessionId, live?.station);
    const order = await tx.orders.create({
      data: {
        store_id: storeId,
        created_by_user_id: move.user_id,
        customer_id: move.customer_id,
        order_number: orderNumber,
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
    const rows = await this.shippingTax.taxRowsForCategory(tx, {
      tax_category_id: station?.reservation_fee_tax_category_id ?? null,
      tax_is_inclusive: true,
      store_id: storeId,
    });
    await tx.order_items.create({
      data: {
        order_id: order.id,
        product_id: null,
        product_name: RESERVATION_FEE_LINE_NAME,
        quantity: 1,
        item_type: 'service',
        service_line_kind: RESERVATION_FEE_LINE_KIND,
        updated_at: now,
        ...buildSessionTaxedLine(centsToAmount(retainCents), 1, rows),
      },
    });
    await writeSessionOrderTotals(tx, order.id, now);
    const applied = await this.deposits.applyToOrderInTx(tx, {
      store_id: storeId,
      order_id: order.id,
      booking_id: move.booking_id,
      session_id: sessionId,
      user_id: move.user_id,
      strict: true,
    });
    if (retainCents < heldCents) {
      await this.deposits.releaseInTx(tx, { ...move, request_id: `${requestId}:release` });
    }
    await tx.service_sessions.updateMany({ where: { id: sessionId, store_id: storeId, settled_at: null }, data: { settled_at: now, updated_at: now } });
    return { orderId: order.id, paymentsReceived: applied.payments_received };
  }

  /** Post-commit of a retained deposit: payment-received events and the invoice of `SVC-<id>-G` (best-effort). */
  private async afterDepositRetained(sessionId: number, retained: RetainedDeposit, currency: string, userId: number | null) {
    await this.emitDepositPaymentReceived(retained.orderId, retained.paymentsReceived, currency, userId);
    try {
      await this.orderFlow.invoicePaidReservationFeeOrder(retained.orderId);
    } catch (error) {
      this.logger.error(`Invoicing the retained deposit order ${retained.orderId} of session ${sessionId} failed: ${(error as Error).message}`);
    }
  }

  /**
   * Paquete estaciones: least deposit a walk-in must leave to open this station with this service (the
   * configured value is always a minimum). Same base as the opening: service price plus planned rental.
   */
  async depositQuote(query: DepositQuoteQueryDto) {
    const { storeId } = this.requireContext();
    const station = await this.prisma.service_stations.findFirst({
      where: { id: query.station_id, store_id: storeId },
      select: {
        ...STATION_CHARGE_SELECT,
        leftover_policy: true,
        rental_at_start_same_account: true,
        pricing_mode: true,
        rental_billing_mode: true,
        rental_charge_timing: true,
        rental_block_minutes: true,
        rental_block_price: true,
      },
    });
    if (!station) throw new VendixHttpException(ErrorCodes.STATION_001);
    const policy = station.deposit_policy ?? 'none';
    if (!DEPOSIT_POLICIES.includes(policy)) return { policy, minimum_amount: 0 };
    const [product, variant] = await Promise.all([
      query.product_id
        ? this.prisma.products.findFirst({
            where: { id: query.product_id, store_id: storeId },
            select: { id: true, base_price: true, sale_price: true, is_on_sale: true, service_pricing_type: true, service_duration_minutes: true, rental_pricing_mode: true },
          })
        : null,
      query.product_variant_id && query.product_id
        ? this.prisma.product_variants.findFirst({
            where: { id: query.product_variant_id, product_id: query.product_id, product: { store_id: storeId } },
            select: { price_override: true, sale_price: true, is_on_sale: true, service_duration_minutes: true, service_pricing_type: true },
          })
        : null,
    ]);
    const now = new Date();
    const durationMinutes = variant?.service_duration_minutes ?? product?.service_duration_minutes ?? null;
    const plannedMinutes = Math.max(1, Math.round((walkInPlannedEnd(undefined, durationMinutes, now).getTime() - now.getTime()) / 60_000));
    // Uniform rate (no windows): the quote is a guide; the opening applies the exact rule.
    const snapshot = readSessionRentalSnapshot({
      rental_billing_mode: station.rental_billing_mode,
      rental_charge_timing: station.rental_charge_timing,
      rental_block_minutes: station.rental_block_minutes,
      rental_block_price: station.rental_block_price,
      rate_windows_snapshot: [],
    });
    let productCents = 0;
    if (product?.rental_pricing_mode === 'station_rate') {
      if (snapshotHasTimeRate(snapshot)) {
        // Paquete estaciones: a fixed-price station charges one block whatever the duration (same as the opening).
        const blocks = station.pricing_mode === 'fixed' ? 1 : durationMinutes ? Math.max(1, Math.ceil(durationMinutes / snapshot.block_minutes)) : 0;
        productCents = blocks > 0 ? priceRentalBlocks(snapshot, now, blocks, null).totalCents : 0;
      }
    } else if (product) {
      productCents = toCents(catalogUnitPrice(product as CatalogPriceProduct, variant as CatalogPriceVariant | null));
    }
    const rentalCents = product?.rental_pricing_mode ? 0 : plannedRentalCents(snapshot, station.pricing_mode, now, plannedMinutes, null);
    return {
      policy,
      minimum_amount: centsToAmount(stationDepositMinimumCents(station, centsToAmount(productCents + rentalCents))),
      // QUI-1283: only to explain the deposit (display): the expected account and the part of it the deposit pays.
      total_amount: centsToAmount(productCents + rentalCents),
      covered_amount: centsToAmount(
        depositCoveredValueCents({
          leftover_policy: station.leftover_policy,
          product_cents: productCents,
          product_is_rental: !!product?.rental_pricing_mode,
          rental_cents: rentalCents,
          rental_on_own_order: station.rental_charge_timing === 'at_start' && !station.rental_at_start_same_account,
        }),
      ),
    };
  }

  private async requireSettleableSession(storeId: number, sessionId: number) {
    const session = await this.prisma.service_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
      select: {
        id: true, status: true, order_id: true, rental_order_id: true, booking_id: true, station_id: true, opened_at: true, deposit_policy: true, deposit_exhausted_policy: true, leftover_policy: true, settled_at: true,
        rental_billing_mode: true, rental_charge_timing: true, rental_block_minutes: true, rental_block_price: true, rate_windows_snapshot: true, rental_flat: true,
      },
    });
    if (!session) throw new VendixHttpException(ErrorCodes.STATION_004, 'Sesión de servicio no encontrada en esta tienda.');
    if (!session.deposit_policy || !DEPOSIT_POLICIES.includes(session.deposit_policy)) {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_011, 'Esta atención no maneja anticipo.');
    }
    if (!session.settled_at && !ITEM_SESSION_STATUSES.includes(session.status)) {
      throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención no está activa.');
    }
    if (!session.order_id) throw new VendixHttpException(ErrorCodes.STATION_006, 'La atención aún no tiene cuenta.');
    return session;
  }

  /**
   * Lines first, money after: final rental line, then the "Gastos de reserva" line for a
   * minimum-spend leftover (gross exactly the leftover), then the totals. The order is
   * locked by the caller. Nothing here moves money.
   */
  private async prepareSettlementTx(
    tx: Prisma.TransactionClient,
    storeId: number,
    session: { id: number; booking_id: number | null; station_id: number; opened_at: Date; order_id: number | null; rental_order_id: number | null; leftover_policy: string | null } & SessionRentalColumns,
  ) {
    const orderId = session.order_id!;
    const locked = await lockOrderLifecycle(tx, orderId, storeId);
    const draft = locked.state === 'draft';
    if (draft) await this.addRentalLine(tx, storeId, session, orderId);
    const balance = await this.deposits.balanceOfInTx(tx, { store_id: storeId, sessionId: session.id, bookingId: session.booking_id });
    const order = await tx.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { customer_id: true, currency: true, total_paid: true },
    });
    const currency = order?.currency ?? (await this.settings.getStoreCurrency());
    const before = await computeSessionOrderTotals(tx, orderId);
    const consumptionCents = toCents(before.grandTotal) - (await reservationFeeGrossCents(tx, orderId, session.id));
    // Question 6: the rental and extension lines are billed but never count towards the minimum spend; nor does the tip.
    const minimumBasisCents = Math.max(0, consumptionCents - toCents(before.tip) - (await nonConsumptionGrossCents(tx, orderId)));
    // A paid or closed account cannot grow lines: its leftover is only refunded or credited.
    const leftoverPolicy = draft ? (session.leftover_policy as SessionLeftoverPolicy | null) : null;
    // Same `planSettlement` the summary and the recharge guard run (`settlementPlanNow`), here with the live lines and the fee policy.
    // Paquete estaciones (cierre): the deposit paid on the account is the deposit, not another payment.
    const onOrderCents = await this.deposits.onOrderCentsInTx(tx, storeId, { session_id: session.id, booking_id: session.booking_id }, orderId);
    const paidCents = Math.max(0, toCents(order?.total_paid) - onOrderCents);
    const plan = planSettlement({
      consumption_cents: consumptionCents,
      paid_cents: paidCents,
      received_cents: toCents(balance.received),
      minimum_basis_cents: minimumBasisCents,
      balance_cents: toCents(balance.balance),
      leftover_policy: leftoverPolicy,
    });
    if (draft) {
      const live = await tx.service_stations.findFirst({
        where: { id: session.station_id, store_id: storeId },
        select: { reservation_fee_tax_category_id: true },
      });
      const station = await this.withSessionTerms(tx, storeId, session.id, live);
      const changed = await syncReservationFeeLine(
        tx,
        {
          storeId,
          sessionId: session.id,
          orderId,
          taxCategoryId: station?.reservation_fee_tax_category_id ?? null,
          feeCents: plan.fee_cents,
          now: new Date(),
        },
        this.shippingTax,
      );
      if (changed) await this.recalcOrderTotals(tx, orderId, new Date());
    }
    return { plan, balance, consumptionCents, customerId: order?.customer_id ?? null, currency, paidCents };
  }

  private settlementPreview(
    session: { id: number; order_id: number | null; leftover_policy: string | null },
    prep: { plan: ReturnType<typeof planSettlement>; balance: { received: number; balance: number }; consumptionCents: number; currency: string; paidCents: number },
  ) {
    const leftover = prep.plan.leftover_cents;
    return {
      session_id: session.id,
      order_id: session.order_id,
      already_settled: false,
      settled_at: null,
      currency: prep.currency,
      leftover_policy: session.leftover_policy,
      consumption: centsToAmount(prep.consumptionCents),
      deposit_received: prep.balance.received,
      deposit_balance: prep.balance.balance,
      fee: centsToAmount(prep.plan.fee_cents),
      invoice_total: centsToAmount(prep.plan.invoice_cents),
      paid: centsToAmount(prep.paidCents),
      apply: centsToAmount(prep.plan.apply_cents),
      to_collect: centsToAmount(prep.plan.to_collect_cents),
      leftover: centsToAmount(leftover),
      leftover_actions: leftover > 0 ? ['refund', 'credit'] : [],
    };
  }

  /** Replay of a settle (or preview) on a session already settled: current state, nothing written. */
  private async settledSnapshot(storeId: number, session: { id: number; order_id: number | null; settled_at: Date | null }) {
    const order = session.order_id
      ? await this.prisma.orders.findFirst({ where: { id: session.order_id, store_id: storeId }, select: { grand_total: true, total_paid: true } })
      : null;
    const remaining = Math.max(0, toCents(order?.grand_total) - toCents(order?.total_paid));
    return {
      session_id: session.id,
      order_id: session.order_id,
      already_settled: true,
      settled_at: session.settled_at,
      invoice_total: centsToAmount(toCents(order?.grand_total)),
      paid: centsToAmount(toCents(order?.total_paid)),
      remaining_to_collect: centsToAmount(remaining),
      deposit: (await this.findOne(session.id)).deposit,
    };
  }

  /** `payment.received` of the deposit applied to the account (wallet method books DR 2805), after commit. */
  private async emitDepositPaymentReceived(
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
      for (const payload of buildPaymentReceivedEvents({ order: one.order, sale_tax, payments: [one.payment], currency, user_id: userId })) {
        this.eventEmitter.emit('payment.received', payload);
      }
    }
  }

  private settledDepositError() {
    return new VendixHttpException(
      ErrorCodes.SERVICE_DEPOSIT_009,
      'El anticipo ya fue liquidado; la cuenta no admite más cambios.',
    );
  }

  private requireContext() {
    const context = RequestContextService.getContext();
    if (!context?.store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return { storeId: context.store_id, userId: context.user_id };
  }
}
