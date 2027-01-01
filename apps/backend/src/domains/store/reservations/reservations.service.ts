import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  Optional,
} from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { booking_status_enum, booking_mode_enum, Prisma } from '@prisma/client';
import { getSettledOrderAmount } from '../payments/services/payment-validator.service';
import {
  addDaysToDateString,
  bookingEndDateFor,
  bookingInterval,
  bookingMinuteSpan,
  bookingsOverlappingRangeWhere,
  durationEnd,
  longServiceEnd,
  spansOverlap,
  toMinutes,
} from '@common/utils/schedule-window.util';
import {
  CreateBookingDto,
  RescheduleBookingDto,
  PanelRescheduleBookingDto,
  CancelBookingDto,
  DepositDecisionDto,
  BookingQueryDto,
  CalendarQueryDto,
} from './dto';
import { AvailabilityService, type AvailableProvider } from './availability.service';
import { OrdersService } from '../orders/orders.service';
import { resolveStoreTimezone, localDateString, localTimeString, zonedWallClockToUtc } from '@common/utils/store-timezone.util';
import { S3Service } from '@common/services/s3.service';
import {
  PriceResolverService,
  servicePricingFieldsOf,
} from '../products/services/price-resolver.service';
import { TablesService } from '../tables/tables.service';
import { TableSessionsService } from '../tables/table-sessions.service';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import { STATION_CHARGES_ONLINE_WHERE } from '../service-stations/station-online-charge.util';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';
import { BookingRequestValidator, SLOT_UNAVAILABLE_MESSAGE } from './booking-request-validator';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { isCancelledCreditSale } from '../orders/order-flow/credit-sale-closed.util';
import { storeSupportsBookingArrival } from '../../../common/helpers/industry-capabilities.helper';
import { assertSaleNatureProducts } from '../products/services/product-usage-nature.util';
import { ReservationDepositsService, type BookingCancelActor } from './reservation-deposits.service';
import { acceptedStationBooking } from '../service-stations/booking-offer/accepted-booking.util';
import { RentalQuoteService } from '../service-stations/rental-quote/rental-quote.service';
import type { RentalQuote } from '../service-stations/rental-quote/rental-quote.service';
import { RentalPrepayService } from './rental-prepay/rental-prepay.service';
import { ServiceDepositsService } from '../service-deposits/service-deposits.service';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import { SAFE_USER_SELECT } from '@common/utils/safe-user-select.util';
import { ServicePlansService, type PlanBookingResolution } from './service-plans/service-plans.service';
import {
  dayLongServiceMinutes,
  isDateOnlyBooking,
  isMultiDayPlan,
  isPlanSale,
  planDaysOf,
  planEndTime,
  planLineName,
  planResolutionAtEditedPrice,
  withVariantService,
  type PlanVariantFields,
} from './service-plans/service-plan-pricing.util';
import { releasePlanSeatsForBookingInTx, releasePlanSeatsInTx } from './service-plans/service-plan-seats.util';
import { occupyingBookingWhere } from './booking-occupancy.util';
import {
  isStationOnlyBooking,
  STATION_ONLY_BOOKING_UNSUPPORTED,
  BOOKING_SERVICE_REQUIRED,
} from './station-only-booking.util';
import { providerDisplayName } from './providers/provider-name.util';
import { markPlanLine } from '../orders/utils/plan-line-price.util';
import { BOOKING_STATUS_LABELS } from './reservations-export.service';
import { BOOKING_REMINDER_TIMES_MS, BOOKING_REMINDER_WINDOW_MS } from '../../../common/utils/booking-reminders.util';

/** A plan line is priced at the plan price as its shelf price (inclusive tax inside). */
function planLineItem<T extends { unit_price: number }>(
  planBooking: PlanBookingResolution | null | undefined,
  item: T,
): T {
  return planBooking ? markPlanLine(item, planBooking.price) : item;
}

/** Product fields a reschedule reads to keep the duration of a long service or package. */
const RESCHEDULE_DURATION_SELECT = {
  service_duration_minutes: true,
  service_duration_unit: true,
  service_pricing_type: true,
  plan_duration_days: true,
  rental_pricing_mode: true,
  requires_station: true,
} satisfies Prisma.productsSelect;

/**
 * u6-11 — a booking the importer brings from the previous system. Internal:
 * never read from an HTTP body.
 */
export interface ImportedBookingOptions {
  source?: 'import';
  /** `false` (`source: 'import'` only): no `booking.created` (messages) nor its Flujos trigger, and no reminder on the day of the load. */
  notify?: boolean;
  /** Status it is born with (`source: 'import'` only): the agenda of the store already had it. */
  status?: 'pending' | 'confirmed';
  /** Who booked, when it is not a customer of the store (`source: 'import'` only). */
  contact?: { name: string | null; phone: string | null; email: string | null };
}

/** `booking_reminder_logs.channel` of a reminder that is not sent because it was due on the day of the load. */
const IMPORT_REMINDER_CHANNEL = 'import';

@Injectable()
export class ReservationsService {
  private readonly logger = new Logger(ReservationsService.name);
  private readonly bookingRequestValidator: BookingRequestValidator;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly availabilityService: AvailabilityService,
    private readonly ordersService: OrdersService,
    private readonly s3Service: S3Service,
    private readonly eventEmitter: EventEmitter2,
    private readonly priceResolverService: PriceResolverService,
    private readonly tablesService: TablesService,
    private readonly tableSessionsService: TableSessionsService,
    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    private readonly orderHistory: OrderHistoryService,
    @Optional() private readonly allocationCoordinator?: ServiceAllocationCoordinator,
    // Deposit side of station bookings. Optional so bookings without a deposit keep working untouched.
    @Optional() private readonly reservationDeposits?: ReservationDepositsService,
    // Rental quote (T15): optional so every existing booking path stays untouched without it.
    @Optional() private readonly rentalQuote?: RentalQuoteService,
    // "Cobro para reservar" of the station (T15, S1): the online hold charge.
    @Optional() private readonly rentalPrepay?: RentalPrepayService,
    // Ledger of consumable deposits: the compensation of a failed order releases a received deposit to credit.
    @Optional() private readonly serviceDeposits?: ServiceDepositsService,
    // QUI-1060 modo Plan: salidas, cupos y precio por grupo. Optional: other services never touch it.
    @Optional() private readonly servicePlans?: ServicePlansService,
  ) {
    this.bookingRequestValidator = new BookingRequestValidator(availabilityService);
  }

  // Estado maquina de transiciones validas
  // Includes the appointment redesign states (arriving, attending) that the
  // smart queue and proximity notifications consume. Transitions added in
  // phase 1 of the redesign:
  //   confirmed → arriving   (client or staff check-in)
  //   arriving  → attending  (staff calls the customer)
  //   attending → in_progress (staff starts the service)
  // arriving/attending/in_progress all share the same exit paths as the
  // previous confirmed → {completed, cancelled, no_show}.
  private readonly VALID_TRANSITIONS: Record<string, string[]> = {
    pending: ['confirmed', 'cancelled'],
    confirmed: ['arriving', 'in_progress', 'completed', 'cancelled', 'no_show'],
    arriving: ['attending', 'in_progress', 'cancelled', 'no_show'],
    attending: ['in_progress', 'cancelled', 'no_show'],
    in_progress: ['completed'],
    completed: [],
    cancelled: [],
    no_show: [],
  };

  private readonly BOOKING_INCLUDE = {
    customer: {
      select: {
        id: true,
        first_name: true,
        last_name: true,
        email: true,
        phone: true,
      },
    },
    product: {
      select: {
        id: true,
        name: true,
        service_duration_minutes: true,
        base_price: true,
        is_consultation: true,
        requires_station: true,
        booking_mode: true,
        // Ticket B: the reschedule modal knows whether the service limits its seats.
        booking_slot_capacity: true,
        // QUI-1090 (B6): la reserva de un servicio de días informa la hora de llegada.
        service_arrival_time: true,
        consultation_template_id: true,
        preconsultation_template_id: true,
        product_images: {
          where: { is_main: true },
          select: { image_url: true },
          take: 1,
        },
      },
    },
    product_variants: {
      select: {
        id: true,
        name: true,
        sku: true,
        attributes: true,
        price_override: true,
        is_on_sale: true,
        sale_price: true,
        service_duration_minutes: true,
        buffer_minutes: true,
        preparation_time_minutes: true,
      },
    },
    provider: {
      select: {
        id: true,
        display_name: true,
        avatar_url: true,
        // QUI-972: the reschedule modal warns when the professional is inactive.
        is_active: true,
        employee: { select: { first_name: true, last_name: true } },
        user: { select: { first_name: true, last_name: true } },
      },
    },
    created_by: {
      select: { id: true, first_name: true, last_name: true },
    },
    // QUI-1063 — the booking's order as the detail shows it (total, paid, balance).
    order: {
      select: {
        id: true,
        order_number: true,
        state: true,
        grand_total: true,
        total_paid: true,
        remaining_balance: true,
      },
    },
    // S19: position badge "Serie i/n" (i comes from bookings.series_index).
    series: {
      select: { id: true, occurrences: true, frequency: true },
    },
  };

  /**
   * Normaliza un booking: extrae image_url de product_images al nivel de product
   * y firma la URL de S3 para que sea accesible desde el frontend
   */
  private async mapBooking(booking: any) {
    if (booking?.product?.product_images) {
      const mainImage = booking.product.product_images[0];
      booking.product.image_url = mainImage?.image_url || null;
      delete booking.product.product_images;
    }
    // Sign the product image URL if it's an S3 key
    if (booking?.product?.image_url) {
      booking.product.image_url = await this.s3Service.signUrl(
        booking.product.image_url,
      );
    }
    // Sign the provider avatar URL if it's an S3 key
    if (booking?.provider?.avatar_url) {
      booking.provider.avatar_url = await this.s3Service.signUrl(
        booking.provider.avatar_url,
      );
    }
    return booking;
  }

  private async mapBookings(bookings: any[]) {
    return Promise.all(bookings.map((b) => this.mapBooking(b)));
  }

  /**
   * Crea una nueva reserva
   */
  /**
   * `options.checkoutPlanLine`: internal store-cart checkout only (never an HTTP body). Its
   * plan bookings join (`order_id`) or are linked to (`skip_order_creation`) an order line the
   * checkout already priced as a plan. Any other caller books a plan with its own order.
   *
   * `options.createCustomer` (QUI-1095, storefront guest without an account): creates the
   * booking's customer. It runs only after every request and slot check passed, so a
   * refused booking leaves no guest customer behind.
   *
   * `options.requireFreeProvider` (QUI-1516, reservations from the chat): see
   * `BookingRequestCheck.requireFreeProvider`.
   *
   * `options.source: 'import'` (u6-11): see {@link ImportedBookingOptions}. Its professional is
   * always checked, also on a service that books freely; one that requires a professional only
   * enters without one when the store has nobody for it.
   */
  async create(
    input: CreateBookingDto,
    options: {
      checkoutPlanLine?: boolean;
      storefrontDirect?: boolean;
      createCustomer?: () => Promise<number>;
      requireFreeProvider?: boolean;
    } & ImportedBookingOptions = {},
  ) {
    const imported = options.source === 'import';
    const silent = imported && options.notify === false;
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new BadRequestException('No se encontro contexto de tienda');
    }
    // Rafael (6-dic, option B): the agenda only schedules and a booking always has a service, for
    // now or the future. Using a station without a service is opened from Stations or the POS
    // (walk-in, `ServiceSessionsService.open`), never as a booking. Existing bookings without a
    // service (`product_id` null) stay readable, cancellable and completable.
    if (input.product_id == null) {
      throw new BadRequestException(
        options.storefrontDirect || options.checkoutPlanLine
          ? 'Elige el servicio que quieres reservar.'
          : BOOKING_SERVICE_REQUIRED,
      );
    }
    const dto = input as CreateBookingDto & { product_id: number };

    // 1. Validar que el producto existe y requiere reserva
    const product = await this.prisma.products.findFirst({
      where: { id: dto.product_id },
      select: {
        id: true,
        name: true,
        requires_booking: true,
        requires_station: true,
        rental_pricing_mode: true,
        service_duration_minutes: true,
        booking_mode: true,
        booking_slot_capacity: true,
        base_price: true,
        is_on_sale: true,
        sale_price: true,
        track_inventory: true,
        usage_nature: true,
        is_ingredient: true,
        is_sellable: true,
        // QUI-1060 modo Plan
        service_pricing_type: true,
        plan_duration_days: true,
        plan_departure_mode: true,
        plan_min_pax: true,
        plan_max_pax: true,
        plan_price_mode: true,
        // QUI-1090: precio por hora (B8) y hora de llegada (B6).
        product_type: true,
        service_duration_unit: true,
        service_arrival_time: true,
        allow_pos_price_override: true,
      },
    });

    if (!product) {
      throw new NotFoundException('Producto/servicio no encontrado');
    }
    const priceOverride = this.resolveAuthorizedBookingPriceOverride(
      product,
      dto,
      options,
    );
    // Insumo y Uso interno nunca se venden: el cobro los rechazaría (422) y la
    // reserva quedaría trabada. Se valida aquí, antes de crear orden o reserva.
    assertSaleNatureProducts([product]);
    // QUI-1068: no booking starts before the store's local today (today is
    // allowed even if the hour already passed, for walk-in customers). Checked
    // before any write and regardless of skip_availability_check.
    const storeTimezone = await resolveStoreTimezone(this.prisma, store_id);
    const storeToday = localDateString(new Date(), storeTimezone);
    if (dto.date.slice(0, 10) < storeToday) {
      throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_PAST_DATE_001);
    }
    // QUI-1060: a multi-day booking never ends before it starts.
    if (dto.end_date && dto.end_date.slice(0, 10) < dto.date.slice(0, 10)) {
      throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_END_DATE_001);
    }
    // QUI-1060 modo Plan: a group package (any duration unit) resolves first: its
    // departure may fix the time of an hourly package, and its group size and price
    // come from the plan whatever the channel (panel, POS, online checkout).
    // Validate product_variant_id if provided
    let selectedVariant: {
      id: number;
      price_override: Prisma.Decimal | null;
      is_on_sale: boolean;
      sale_price: Prisma.Decimal | null;
      track_inventory_override: boolean | null;
      service_pricing_type: string | null;
      service_duration_minutes: number | null;
    } | null = null;
    if (dto.product_variant_id) {
      selectedVariant = await this.prisma.product_variants.findFirst({
        where: { id: dto.product_variant_id, product_id: dto.product_id },
        select: {
          id: true,
          price_override: true,
          is_on_sale: true,
          sale_price: true,
          track_inventory_override: true,
          service_pricing_type: true,
          service_duration_minutes: true,
        },
      });
      if (!selectedVariant) {
        throw new BadRequestException('La variante no pertenece al producto');
      }
    }

    let planBooking: PlanBookingResolution | null = null;
    if (isPlanSale(product, selectedVariant)) {
      // Release #1519 NO-GO P1-1: the storefront's direct booking (`POST /ecommerce/bookings`)
      // has no payment step, so its order would keep the seats unpaid and no job releases it.
      // Online, a plan is booked through the cart + checkout (or a hold with its payment page).
      if (options.storefrontDirect) {
        throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_029);
      }
      // r2 P3-2: a plan's seats are paid by its own server-priced line. Without an order
      // (`skip_order_creation`) or on an order whose line was not quoted as this plan
      // (`order_id`), seats would be taken with nothing charged for them.
      if ((dto.skip_order_creation || dto.order_id != null) && !options.checkoutPlanLine) {
        throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_030);
      }
      await this.assertOrderInStore(dto.order_id, store_id);
      planBooking = await this.resolvePlanBooking(product, dto, selectedVariant);
      this.applyPlanTimeSlot(product, planBooking, dto);
    }
    // QUI-1090 (B6): un servicio de días puede reservarse sin hora; el backend
    // la completa antes de cualquier validación que la use.
    this.applyTimelessStart(product, dto, dto.channel === 'ecommerce');
    // QUI-1089 / QUI-966: a booking only joins an order of this store.
    if (!planBooking) await this.assertOrderInStore(dto.order_id, store_id);
    // QUI-966: the customer and the table must belong to this store too.
    await this.assertBookingRefsInStore(dto, store_id, options);

    // S21: bookings can cross midnight (`end_time <= start_time` ends on D+1) and, on
    // station services, have no end at all (D9). Daytime bookings keep `end_date` null.
    const isOpenEnded = !!dto.is_open_ended;
    if (isOpenEnded && !product.requires_station) {
      throw new BadRequestException('Solo los servicios con estación admiten reservas sin hora de fin');
    }
    // QUI-1123: a service of N days runs exactly N x 24 h from its entry. Its end
    // comes from the duration, never from the end date/time the client sent (a
    // form "end date" read as inclusive used to leave one day of the service free).
    // A `station_rate` rental keeps the end the customer chose (`end_date` first).
    const longEnd = planBooking || isOpenEnded
      ? null
      : this.longServiceEndFor(product, selectedVariant, dto.date, dto.start_time, dto.end_time);
    const endTime = (longEnd?.fixed ? longEnd.endTime : null) ?? dto.end_time ?? dto.start_time;
    const endDateValue = planBooking && isMultiDayPlan(product)
      ? planBooking.endDate
      : isOpenEnded
      ? null
      : longEnd?.fixed
        ? longEnd.endDate
        : dto.end_date && dto.end_date.slice(0, 10) !== dto.date.slice(0, 10)
          ? dto.end_date.slice(0, 10)
          : longEnd?.endDate ?? bookingEndDateFor(dto.date.slice(0, 10), dto.start_time, endTime);

    if (!product.requires_booking) {
      throw new BadRequestException(
        'Este producto/servicio no requiere reserva',
      );
    }

    if (product.requires_station && !this.allocationCoordinator) {
      throw new VendixHttpException(ErrorCodes.STATION_012, 'No se pudo validar la asignación requerida para este servicio.');
    }
    if (options.storefrontDirect && product.requires_station) {
      await this.assertStationTakesUnpaidBooking(store_id, dto);
    }
    // S14: a deposit received at the desk is cash flow of the user who registers it. Creating the booking
    // alone needs no session; only the in-person deposit does, checked before anything is written.
    if (dto.deposit?.mode === 'desk') {
      await this.reservationDeposits?.assertCashGate();
    }
    if (dto.deposit && !product.requires_station) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_002);
    }

    // 2-4. Professional, slot and customer checks (QUI-1089: shared with the
    // bookings created with a POS order, see `BookingRequestValidator`).
    const { providerId: resolvedProviderId, availabilityChecked, serviceSlotChecked } =
      await this.bookingRequestValidator.resolveProviderAndSlot(this.prisma, {
        storeId: store_id,
        productId: dto.product_id,
        bookingMode: product.booking_mode,
        bookingSlotCapacity: product.booking_slot_capacity,
        providerId: dto.provider_id,
        customerId: dto.customer_id,
        date: dto.date,
        startTime: dto.start_time,
        endTime,
        endDate: endDateValue,
        skipAvailabilityCheck: dto.skip_availability_check,
        isOpenEnded,
        // Only a multi-day package skips the slot check; an hourly one keeps the normal flow.
        isPlan: !!planBooking && isMultiDayPlan(product),
        // Ticket A r2: without a departure, a package with a professional checks its agenda.
        planHasDeparture: planBooking?.departureId != null,
        requireFreeProvider: options.requireFreeProvider,
      });
    // An import has nobody in front to pick another hour: its professional is always checked.
    const shouldSkipAvailability = !availabilityChecked && !(imported && resolvedProviderId);
    if (imported && !resolvedProviderId && product.booking_mode === booking_mode_enum.provider_required) {
      await this.rejectWhenAllAreBusy(store_id, dto.product_id);
    }

    // QUI-1095: the guest customer is created only now, once the slot passed. A station
    // service also needs a free station: checked here without writing, the same as the
    // allocation inside the booking transaction.
    if (dto.customer_id == null && options.createCustomer) {
      if (product.requires_station) {
        await this.checkStationBeforeGuest({
          storeId: store_id,
          productId: dto.product_id,
          productVariantId: dto.product_variant_id,
          stationId: dto.station_id,
          providerId: resolvedProviderId,
          date: dto.date,
          startTime: dto.start_time,
          endTime: isOpenEnded ? undefined : endTime,
          endDate: endDateValue,
          isOpenEnded,
        });
      }
      dto.customer_id = await options.createCustomer();
    }

    // 5. Generar numero de reserva (QUI-966: regenerated if a concurrent booking took it).
    let booking_number = await this.generateBookingNumber(store_id, dto.date);

    // 6. Atomicidad (QUI-649) + fix de regresión post-PR-576:
    //
    //    Antes: la orden se creaba con `OrdersService.create()` DENTRO de la
    //    transacción serializable. Ese método escribe con `this.prisma`
    //    (autocommit, otra conexión), así que la fila commiteada por fuera
    //    no era visible al chequeo de FK de `tx.bookings.update` y la
    //    reserva respondía HTTP 500 cada vez.
    //
    //    Ahora: si la reserva debe auto-crear su orden, la creamos ANTES
    //    de abrir la transacción (autocommit, fila persistente y visible
    //    desde el inicio). El chequeo de FK dentro del tx ve la fila
    //    porque ya está commiteada. Si el tx falla, compensamos cancelando
    //    la orden creada con `OrdersService.cancel`, que libera su stock
    //    reservado y mantiene el invariante "reserva y orden nacen juntas
    //    o no nacen".
    //
    //    Cuando el cliente ya trae `dto.order_id` (lo creó el POS o el
    //    storefront antes de la reserva), no tocamos orders aquí: la
    //    reserva solo apunta a la fila existente.
    let preCreatedOrder: { id: number } | null = null;
    if (!dto.order_id && !dto.skip_order_creation && !product.requires_station) {
      const priceResult = this.priceResolverService.resolvePrice({
        product: {
          base_price: Number(product.base_price),
          is_on_sale: product.is_on_sale,
          sale_price:
            product.sale_price != null ? Number(product.sale_price) : null,
          track_inventory: product.track_inventory,
          ...servicePricingFieldsOf(product),
        },
        variant: selectedVariant
          ? {
              price_override:
                selectedVariant.price_override != null
                  ? Number(selectedVariant.price_override)
                  : null,
              is_on_sale: selectedVariant.is_on_sale,
              sale_price:
                selectedVariant.sale_price != null
                  ? Number(selectedVariant.sale_price)
                  : null,
              track_inventory_override:
                selectedVariant.track_inventory_override,
              service_pricing_type: selectedVariant.service_pricing_type ?? null,
              service_duration_minutes:
                selectedVariant.service_duration_minutes ?? null,
            }
          : undefined,
      });
      // QUI-1060 + QUI-1158: a plan is charged at its package price unless an authorized override applies.
      const catalogPrice = planBooking ? planBooking.price : priceResult.unitPrice;
      const price = priceOverride ? priceOverride.finalUnitPrice : catalogPrice;
      const lineProductName = planBooking
        ? planLineName(
            product.name || 'Servicio',
            priceOverride
              ? planResolutionAtEditedPrice(planBooking, price, catalogPrice)
              : planBooking,
          )
        : product.name || 'Servicio';
      const createdOrder = await this.ordersService.create(
        {
          customer_id: dto.customer_id,
          items: [
            planLineItem(planBooking, {
              product_id: dto.product_id,
              product_variant_id: dto.product_variant_id,
              product_name: lineProductName,
              quantity: 1,
              unit_price: price,
              total_price: price,
              ...(priceOverride
                ? {
                    final_unit_price: priceOverride.finalUnitPrice,
                    catalog_unit_price: catalogPrice,
                    is_price_overridden: true,
                    price_override_reason: priceOverride.reason,
                  }
                : {}),
            }),
          ],
          subtotal: price,
          total_amount: price,
          internal_notes: `Reserva ${booking_number} (orden creada antes de la reserva)`,
          channel: dto.channel || 'pos',
          skip_schedule_validation: true,
        } as any,
        context?.user_id,
      );
      preCreatedOrder = { id: createdOrder.id };
    }

    let booking: Awaited<ReturnType<typeof this.mapBooking>> | null = null;
    // The booking number the pre-created order's note was written with.
    const orderNoteBookingNumber = booking_number;
    let startedDeposit: Awaited<ReturnType<ReservationDepositsService['startInTx']>> = null;
    let rentalQuoted: RentalQuote | null = null;
    try {
      // QUI-966: simultaneous bookings abort each other (serializable conflict, or the
      // same max+1 booking number). The transaction is re-run with a fresh number, so the
      // loser either books or gets the slot's real 409 instead of a 500.
      booking = await this.withBookingWriteRetry(async (attempt) => {
        if (attempt > 1) booking_number = await this.generateBookingNumber(store_id, dto.date);
        // A rolled-back attempt must not leak its deposit or quote into the next one.
        startedDeposit = null;
        rentalQuoted = null;
        return this.prisma.$transaction(
        async (tx) => {
          // The pre-created order names the booking: keep it in sync with a regenerated number.
          if (preCreatedOrder && booking_number !== orderNoteBookingNumber) {
            await tx.orders.update({
              where: { id: preCreatedOrder.id },
              data: { internal_notes: `Reserva ${booking_number} (orden creada antes de la reserva)` },
            });
          }
          // Re-verificar disponibilidad dentro de la transaccion (si aplica)
          if (!shouldSkipAvailability && resolvedProviderId) {
            // QUI-966: any booking of the professional that OVERLAPS this one holds it
            // (10:00-11:00 and 10:30-11:30 used to pass when created at the same time).
            const day = dto.date.slice(0, 10);
            const span = bookingMinuteSpan(
              { date: day, end_date: endDateValue, start_time: dto.start_time, end_time: endTime },
              day,
            );
            const providerBookings = await tx.bookings.findMany({
              where: {
                provider_id: resolvedProviderId,
                // An open-ended booking has no end yet: the pre-check already judged it.
                is_open_ended: false,
                // QUI-1151: a cancelled booking or one of a cancelled order does not hold the slot.
                ...occupyingBookingWhere(),
                ...bookingsOverlappingRangeWhere(addDaysToDateString(day, -1), endDateValue ?? day),
              },
              select: { date: true, end_date: true, start_time: true, end_time: true },
            });
            const providerBooked = providerBookings.filter((other) =>
              spansOverlap(span, bookingMinuteSpan(other, day)),
            ).length;

            // QUI-1168 / Ticket B: a professional who attends simultaneous services
            // may hold two bookings at the very same time.
            const providerConcurrent =
              providerBooked > 0 &&
              (
                await tx.service_providers.findFirst({
                  where: { id: resolvedProviderId },
                  select: { allows_concurrent_services: true },
                })
              )?.allows_concurrent_services === true;
            if (providerBooked > 0 && !providerConcurrent) {
              throw new ConflictException(
                'El horario ya no está disponible (reservado por otro usuario)',
              );
            }
          }

          // Ticket B (P2-2): a booking that takes a seat of the service (free with
          // seats, or hybrid without a professional) re-reads the seats in this
          // serializable transaction, so two channels cannot take the last one.
          if (
            serviceSlotChecked &&
            !(await this.availabilityService.serviceHasSeat(
              tx,
              { id: dto.product_id, booking_slot_capacity: product.booking_slot_capacity },
              dto.date,
              dto.start_time,
              endTime,
              undefined,
              endDateValue,
            ))
          ) {
            throw new ConflictException(
              'El horario ya no está disponible (reservado por otro usuario)',
            );
          }

          const orderIdForBooking = dto.order_id ?? preCreatedOrder?.id ?? null;

          const created = await tx.bookings.create({
            data: {
              store_id,
              customer_id: dto.customer_id,
              product_id: dto.product_id,
              booking_number,
              date: new Date(dto.date),
              start_time: dto.start_time,
              end_time: endTime,
              // S21: a booking that crosses midnight ends on D+1; null = same day.
              end_date: endDateValue ? new Date(endDateValue) : null,
              // D9: no end yet; the coordinator fills end_time/end_date when it allocates.
              is_open_ended: isOpenEnded,
              // A station decides its own confirmation (its deposit): see below.
              status: imported && options.status === 'confirmed' && !product.requires_station
                ? booking_status_enum.confirmed
                : booking_status_enum.pending,
              ...(imported && options.contact
                ? {
                    contact_name: options.contact.name,
                    contact_phone: options.contact.phone,
                    contact_email: options.contact.email,
                  }
                : {}),
              channel: dto.channel || 'pos',
              // CP-POS-SVC-PERF-001 — cart-line anchor surfaced by the
              // POS scheduler so future re-orders can reattach the same
              // booking to its original cart row. Optional and persisted
              // verbatim.
              cart_item_id: dto.cart_item_id ?? null,
              notes: dto.notes,
              order_id: orderIdForBooking,
              table_id: dto.table_id ?? null,
              provider_id: resolvedProviderId,
              product_variant_id: dto.product_variant_id ?? null,
              created_by_user_id: context?.user_id,
              // Phase 1 of service-location feature: 'home' = technician
              // goes to the customer; 'shop' = customer goes to the local.
              // service_address_id is only meaningful when home.
              service_location_type: dto.service_location_type || 'shop',
              service_address_id:
                dto.service_location_type === 'home'
                  ? (dto.service_address_id ?? null)
                  : null,
              // QUI-1060 modo Plan: departure and group size (null on any other service).
              departure_id: planBooking?.departureId ?? null,
              pax_adults: planBooking?.paxAdults ?? null,
              pax_children: planBooking?.paxChildren ?? null,
              updated_at: new Date(),
            },
            include: this.BOOKING_INCLUDE,
          });

          // QUI-1060: the booking takes its seats in the same transaction (conditional
          // UPDATE): if it fails, neither the booking nor the seats are written.
          if (planBooking?.departureId != null) {
            await this.servicePlans!.reserveSeatsInTx(tx, {
              storeId: store_id,
              productId: dto.product_id,
              departureId: planBooking.departureId,
              pax: planBooking.totalPax,
            });
          }

          if (product.requires_station) {
            const allocated = await this.allocationCoordinator!.allocateBooking(tx, {
              storeId: store_id,
              bookingId: created.id,
              productId: dto.product_id,
              productVariantId: dto.product_variant_id,
              stationId: dto.station_id,
              providerId: resolvedProviderId,
              date: dto.date,
              startTime: dto.start_time,
              endTime: isOpenEnded ? undefined : endTime,
              endDate: endDateValue,
              isOpenEnded,
              excludeBookingId: created.id,
            });
            rentalQuoted = await this.quoteBookingInTx(tx, {
              bookingId: created.id,
              productId: dto.product_id,
              variantId: dto.product_variant_id,
              isOpenEnded,
              allocated,
              date: dto.date,
              startTime: dto.start_time,
              endTime: isOpenEnded ? undefined : endTime,
            });
            // The deposit rules need the station the slot landed on, so they run after allocating.
            if (this.reservationDeposits && allocated?.station_id != null) {
              startedDeposit = await this.reservationDeposits.startInTx(tx, {
                storeId: store_id,
                bookingId: created.id,
                customerId: dto.customer_id,
                stationId: allocated.station_id,
                deposit: dto.deposit,
                userId: context?.user_id ?? null,
              });
            }
          }

          // Flujos P1.1: booking.created in the same transaction
          if (silent) {
            await this.skipRemindersOfToday(tx, created, storeTimezone);
          } else {
            await recordTriggerEvent(tx, 'booking.created', {
              store_id: created.store_id,
              booking_id: created.id,
              booking_number: created.booking_number,
              customer_id: created.customer_id,
              date: created.date,
              start_time: created.start_time,
            });
          }

          // The open-ended end is only known after allocation (and a desk deposit confirms the booking): re-read it.
          const finalBooking = isOpenEnded || startedDeposit
            ? await tx.bookings.findFirst({ where: { id: created.id }, include: this.BOOKING_INCLUDE })
            : created;
          return await this.mapBooking(finalBooking ?? created);
        },
        { isolationLevel: 'Serializable' },
      );
      });
    } catch (caught) {
      let err = caught;
      // QUI-1060: two bookings racing for the last seat — the serializable transaction
      // aborts the loser; answer the seats error instead of a generic database error.
      if (planBooking?.departureId != null && this.isSerializationFailure(caught)) {
        err = new VendixHttpException(
          ErrorCodes.SERVICE_PLAN_008,
          'Otra reserva tomó los cupos de este evento al mismo tiempo: revisa los cupos y vuelve a intentar.',
        );
      } else if (this.isBookingWriteRace(caught)) {
        // QUI-966: still racing after the retries: a clear 409, never a 500.
        err = new VendixHttpException(ErrorCodes.SERVICE_BOOKING_CONCURRENCY_001);
      }
      // Compensar la orden pre-creada para preservar el invariante de
      // QUI-649: reserva y orden nacen juntas o no nacen. Si la
      // cancelación también falla (DB caída, lock), la orden queda en
      // 'created' huérfana — aceptable, mejor que el bug de "reserva
      // caída y orden persistida" que el plan repara.
      if (preCreatedOrder) {
        try {
          // OrdersService no expone `cancel()`. La cancelación es una
          // transición de estado que pasa por `update()` — el seam
          // `forceOrderState` interno libera las reservas de stock,
          // emite `order.cancelled` y deja la transición auditada.
          await this.ordersService.update(preCreatedOrder.id, {
            state: 'cancelled',
            internal_notes: `Compensación por fallo de reserva (booking_id=${preCreatedOrder.id}).`,
          } as any);
        } catch (cancelErr) {
          this.logger.error(
            `Failed to compensate order ${preCreatedOrder.id} after booking failed: ${cancelErr.message}`,
          );
        }
      }
      throw err;
    }

    // The deposit event goes out only once the booking and its ledger rows are committed.
    this.reservationDeposits?.announceDeposit(startedDeposit);

    // Station-required services need a committed booking allocation before
    // the order writer is allowed to persist the service line. OrdersService
    // validates and links this booking inside its own order transaction.
    if (product.requires_station && !dto.order_id && !dto.skip_order_creation && booking) {
      const priceResult = this.priceResolverService.resolvePrice({
        product: {
          base_price: Number(product.base_price), is_on_sale: product.is_on_sale,
          sale_price: product.sale_price != null ? Number(product.sale_price) : null,
          track_inventory: product.track_inventory,
          ...servicePricingFieldsOf(product),
        },
        variant: selectedVariant ? {
          price_override: selectedVariant.price_override != null ? Number(selectedVariant.price_override) : null,
          is_on_sale: selectedVariant.is_on_sale,
          sale_price: selectedVariant.sale_price != null ? Number(selectedVariant.sale_price) : null,
          track_inventory_override: selectedVariant.track_inventory_override,
          service_pricing_type: selectedVariant.service_pricing_type ?? null,
          service_duration_minutes: selectedVariant.service_duration_minutes ?? null,
        } : undefined,
      });
      // A station-rate rental is charged at its frozen quote; a group package uses the plan price;
      // an authorized override (QUI-1158) takes precedence over either catalog price.
      const quoteNow = rentalQuoted as RentalQuote | null;
      const catalogUnitPrice = planBooking
        ? planBooking.price
        : quoteNow?.pricing_mode === 'station_rate' ? quoteNow.amount : priceResult.unitPrice;
      const lineUnitPrice = priceOverride ? priceOverride.finalUnitPrice : catalogUnitPrice;
      const stationLineProductName = planBooking
        ? planLineName(
            product.name || 'Servicio',
            priceOverride
              ? planResolutionAtEditedPrice(planBooking, lineUnitPrice, catalogUnitPrice)
              : planBooking,
          )
        : product.name || 'Servicio';
      try {
        const createdOrder = await this.ordersService.create({
          customer_id: dto.customer_id,
          items: [planLineItem(planBooking, {
            product_id: dto.product_id,
            product_variant_id: dto.product_variant_id,
            booking_id: booking.id,
            product_name: stationLineProductName,
            quantity: 1,
            unit_price: lineUnitPrice,
            total_price: lineUnitPrice,
            ...(priceOverride
              ? {
                  final_unit_price: priceOverride.finalUnitPrice,
                  catalog_unit_price: catalogUnitPrice,
                  is_price_overridden: true,
                  price_override_reason: priceOverride.reason,
                }
              : {}),
          })],
          subtotal: lineUnitPrice,
          total_amount: lineUnitPrice,
          internal_notes: `Reserva ${booking_number}`,
          channel: dto.channel || 'pos',
          skip_schedule_validation: true,
        } as any, context?.user_id);
        booking = await this.findOne(booking.id);
        if (!booking.order_id && createdOrder?.id) {
          throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001, 'La orden no quedó vinculada a la reserva asignada.');
        }
        // S1: the deposit received with the booking is a payment of this order from now on (abonado in Órdenes).
        if (startedDeposit && this.reservationDeposits) {
          try {
            await this.reservationDeposits.attachToBookingOrder(booking.id);
          } catch (attachErr) {
            // The deposit stays held on the booking and reaches the account when the station opens.
            this.logger.error(`Deposit of booking ${booking.id} not attached to its order: ${(attachErr as Error).message}`);
          }
        }
      } catch (error) {
        try {
          await this.prisma.$transaction(async (tx) => {
            // A desk deposit is already received on this booking: it must not stay `completed` on a
            // cancelled one. It goes back to the customer as wallet credit (same rule as a refundable cancel).
            if (this.serviceDeposits && dto.customer_id) {
              const held = await this.serviceDeposits.balanceOfInTx(tx, { bookingId: booking!.id, store_id });
              if (held.balance > 0) {
                await this.serviceDeposits.releaseInTx(tx, {
                  store_id,
                  customer_id: dto.customer_id,
                  booking_id: booking!.id,
                  request_id: `booking-order-failed:${booking!.id}`,
                  user_id: context?.user_id ?? null,
                });
              }
            }
            await this.allocationCoordinator!.releaseBooking(tx, store_id, booking!.id, 'cancelled');
            // A plan booking took its event seats in the booking transaction; they go back
            // before the booking is cancelled, or the event loses them for good.
            await releasePlanSeatsForBookingInTx(tx, booking!.id);
            await tx.bookings.update({ where: { id: booking!.id }, data: { status: booking_status_enum.cancelled, updated_at: new Date() } });
          });
        } catch (compensationError) {
          this.logger.error(`Failed to release station booking ${booking.id} after order creation failed: ${compensationError instanceof Error ? compensationError.message : 'unknown error'}`);
        }
        throw error;
      }
    }

    // QUI-1063 — the order created here for the booking is charged through
    // the normal flow: its pending balance is its total (the schema default
    // 0 made it look settled). An order the POS/storefront brought is theirs.
    if (booking?.order_id && !dto.order_id && !dto.skip_order_creation) {
      if (await this.openBookingOrderBalance(booking.order_id)) booking = await this.findOne(booking.id);
    }

    // 7. Marcar la mesa como reservada si se asignó una tabla
    if (dto.table_id) {
      try {
        await this.prisma.tables.updateMany({
          where: { id: dto.table_id, store_id, status: 'available' },
          data: { status: 'reserved', updated_at: new Date() },
        });
      } catch {
        // No-op: la mesa puede no existir o estar en otro estado.
      }
      this.tablesService.announceTableChanged(store_id, dto.table_id);
    }

    if (imported && options.status === 'confirmed' && product.requires_station) {
      booking = await this.confirmImportedStation(booking);
    }

    // 7. Emitir evento
    if (!silent) this.eventEmitter.emit('booking.created', {
      store_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      // CP-POS-SVC-PERF-001 / HU-B + HU-C — anonymous sales carry
      // bookings without a linked customer; the event listener
      // doesn't need a name string when the booking is unattached.
      customer_name: booking.customer
        ? `${booking.customer.first_name} ${booking.customer.last_name}`
        : 'Consumidor Final',
      service_name: booking.product.name,
      date: dto.date,
      start_time: dto.start_time,
      channel: dto.channel || 'pos',
    });

    // The closure assigns it, so TypeScript narrowed it to `null`: read it through its declared type.
    const startedNow = startedDeposit as Awaited<ReturnType<ReservationDepositsService['startInTx']>>;
    if (startedNow && this.reservationDeposits) {
      return {
        ...booking,
        deposit: await this.reservationDeposits.summary(booking.id, null),
        // Only a `link` deposit has a payment page to hand over.
        payment_path: startedNow.publicToken
          ? this.reservationDeposits.paymentPath(startedNow.publicToken)
          : null,
        payment_url: startedNow.publicToken
          ? await this.reservationDeposits.paymentUrl(store_id, startedNow.publicToken)
          : null,
      };
    }
    return booking;
  }

  /**
   * u6-11 — the reminders of a booking just loaded that the job would send on
   * the day of the load, from now to midnight, are marked as done, so no
   * customer hears from the store that day; the ones of the following days go
   * out as always, and moving the booking takes the marks away
   * ({@link restoreReminders}). Both readings of the hour count: the job takes
   * it in the zone of the server.
   */
  private async skipRemindersOfToday(
    tx: Prisma.TransactionClient,
    booking: { id: number; store_id: number; date: Date; start_time: string },
    timezone: string,
  ): Promise<void> {
    const day = booking.date.toISOString().slice(0, 10);
    const at = (date: string, time: string): number => {
      const [year, month, dayOfMonth] = date.split('-').map(Number);
      const [hour, minute] = time.split(':').map(Number);
      return zonedWallClockToUtc(year, month, dayOfMonth, hour, minute, 0, 0, timezone).getTime();
    };
    const now = Date.now();
    const tomorrow = at(addDaysToDateString(localDateString(new Date(), timezone), 1), '00:00');
    const starts = [at(day, booking.start_time), new Date(`${day}T${booking.start_time}:00`).getTime()];
    // The job still sends one that was due half a turn ago.
    const due = Object.entries(BOOKING_REMINDER_TIMES_MS).filter(([, before]) =>
      starts.some((start) => start - before >= now - BOOKING_REMINDER_WINDOW_MS && start - before < tomorrow),
    );
    if (due.length === 0) return;
    await tx.booking_reminder_logs.createMany({
      data: due.map(([reminder_key]) => ({
        booking_id: booking.id,
        store_id: booking.store_id,
        reminder_key,
        channel: IMPORT_REMINDER_CHANNEL,
      })),
    });
  }

  /** u6-11 — a booking that moves has other reminders: the ones the import silenced were of the hour it had. */
  private async restoreReminders(tx: Prisma.TransactionClient, booking: { id: number; store_id: number }): Promise<void> {
    await tx.booking_reminder_logs.deleteMany({
      where: { booking_id: booking.id, store_id: booking.store_id, channel: IMPORT_REMINDER_CHANNEL },
    });
  }

  /**
   * u6-11 — a service that requires a professional got none: fine when the
   * store has none for it, refused when all of them are busy (the panel lets
   * the person see it and choose; an import cannot).
   */
  private async rejectWhenAllAreBusy(storeId: number, productId: number): Promise<void> {
    const offered = await this.prisma.provider_services.findMany({
      where: { product_id: productId, provider: { store_id: storeId } },
      select: { provider: { select: { is_active: true } } },
    });
    if (offered.some(({ provider }) => provider.is_active)) throw new ConflictException(SLOT_UNAVAILABLE_MESSAGE);
  }

  /** u6-11 — like `confirm`, without telling anybody; one whose station still asks for money stays pending. */
  private async confirmImportedStation<T extends { id: number }>(booking: T): Promise<T> {
    try {
      await this.reservationDeposits?.assertChargeMet(booking.id, 'confirmar');
      return (await this.transition(booking.id, 'confirmed')) as unknown as T;
    } catch (error) {
      // The booking is already in the agenda: it must reach the import as created.
      this.logger.warn(`Imported booking ${booking.id} stays pending: ${(error as Error).message}`);
      return booking;
    }
  }

  /**
   * u6-11 — undo of an import: the booking is cancelled and frees its hour,
   * without `booking.cancelled`, so the customer is not told about a mistake
   * of the load. The caller checks that nobody used it since.
   */
  async cancelImported(id: number): Promise<void> {
    await this.transition(id, 'cancelled');
  }

  /**
   * QUI-1090 (B6, P1-1/P1-2): «se reserva por fecha» es una sola regla,
   * `isDateOnlyBooking` (espejo del frontend): servicio de uno o más días, en
   * reserva libre y sin estación. Solo entonces la hora es opcional:
   *  - inicio = `service_arrival_time` del servicio, o 00:00 (la columna no
   *    admite NULL);
   *  - fin = inicio + duración (el `end_date` lo calcula el flujo de siempre).
   * Con `normalize` (canal online: reserva, hold y checkout) la hora que mande
   * el cliente se ignora y se aplica la misma regla.
   *
   * Cualquier otro servicio (horas, con profesional o con estación) conserva el
   * comportamiento de siempre: exige la hora de la franja elegida.
   */
  private applyTimelessStart(
    product: {
      service_duration_minutes: number | null;
      service_duration_unit?: string | null;
      service_pricing_type?: string | null;
      plan_duration_days: number | null;
      service_arrival_time?: string | null;
      booking_mode?: booking_mode_enum | null;
      requires_station?: boolean | null;
    },
    dto: { start_time?: string; end_time?: string },
    normalize = false,
  ): void {
    const byDate = isDateOnlyBooking(product);
    if (!byDate) {
      if (!dto.start_time) throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_START_TIME_001);
      return;
    }
    if (dto.start_time && !normalize) return;
    const durationMinutes = dayLongServiceMinutes(product) as number;
    const start = product.service_arrival_time ?? '00:00';
    dto.start_time = start;
    if (!dto.end_time || normalize) {
      const endMin = (toMinutes(start) + durationMinutes) % 1440;
      dto.end_time = `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
    }
  }

  /**
   * Hourly or minute-long package: it keeps the normal time-slot flow. A booking on a
   * departure that has a time starts then; the end is the start plus the service
   * duration (also when the caller sends no end).
   * Ticket A: a package of N days is booked by date and runs exactly N × 24 h from its
   * entry, like the POS: it enters at the service arrival time (else the time sent, else
   * 00:00) and ends on the plan end day (`planEndDate`, departure + N) at that same time.
   * The end time the client sends (the panel used to send 23:59) never counts.
   */
  private applyPlanTimeSlot(
    product: {
      service_duration_minutes?: number | null;
      service_pricing_type?: string | null;
      plan_duration_days?: number | null;
      service_duration_unit?: string | null;
      service_arrival_time?: string | null;
    },
    plan: PlanBookingResolution,
    dto: { start_time?: string; end_time?: string },
  ): void {
    if (isMultiDayPlan(product)) {
      dto.start_time = product.service_arrival_time ?? dto.start_time ?? '00:00';
      dto.end_time = dto.start_time;
      return;
    }
    if (plan.departureTime) dto.start_time = plan.departureTime;
    const minutes = Number(product.service_duration_minutes ?? 0);
    if (plan.departureTime || !dto.end_time) {
      const end = planEndTime(dto.start_time, minutes);
      if (end) dto.end_time = end;
    }
  }

  /**
   * QUI-1166 (P2-9) — the amount a storefront hold of this product freezes as `quoted_amount` when it
   * is sold as a plan (group size, price mode, departure override): the same `resolvePlanBooking` the
   * hold runs, so the public rental quote shows exactly what the prepay will charge. Null when the
   * product (or the chosen variant) is not a plan sale: the caller keeps the station-rate quote.
   * Read-only; validation errors of the plan (group size, departure) propagate to the caller.
   */
  async planHoldQuotedAmount(args: {
    product_id: number;
    product_variant_id?: number | null;
    date: string;
    departure_id?: number | null;
    pax_adults?: number | null;
    pax_children?: number | null;
  }): Promise<number | null> {
    const product = await this.prisma.products.findFirst({
      where: { id: args.product_id },
      select: {
        id: true,
        requires_booking: true,
        requires_station: true,
        rental_pricing_mode: true,
        service_duration_minutes: true,
        service_duration_unit: true,
        service_pricing_type: true,
        plan_duration_days: true,
        plan_departure_mode: true,
        plan_min_pax: true,
        plan_max_pax: true,
        plan_price_mode: true,
        base_price: true,
        is_on_sale: true,
        sale_price: true,
      },
    });
    if (!product) return null;
    const variant = args.product_variant_id
      ? await this.prisma.product_variants.findFirst({
          where: { id: args.product_variant_id, product_id: args.product_id },
          select: { id: true, service_pricing_type: true, price_override: true, is_on_sale: true, sale_price: true },
        })
      : null;
    if (!isPlanSale(product, variant)) return null;
    const plan = await this.resolvePlanBooking(
      product,
      {
        date: args.date,
        departure_id: args.departure_id ?? null,
        pax_adults: args.pax_adults ?? null,
        pax_children: args.pax_children ?? null,
      },
      variant,
    );
    return plan.price;
  }

  /**
   * QUI-1060 modo Plan: validates the plan booking (departure mode, open departure,
   * group size, package price, return date). Seats are taken later, inside the
   * booking transaction. A multi-day plan is never a station, open-ended or deposit
   * booking; an hourly package keeps the normal flow and only adds group size and price.
   */
  private async resolvePlanBooking(
    product: {
      id: number;
      requires_station: boolean | null;
      service_pricing_type: string | null;
      plan_duration_days: number | null;
      plan_departure_mode: 'fixed' | 'on_demand' | 'both' | null;
      plan_min_pax: number | null;
      plan_max_pax: number | null;
      plan_price_mode?: 'per_group' | 'per_person' | null;
      service_duration_minutes?: number | null;
      service_duration_unit?: string | null;
      base_price?: Prisma.Decimal | number | string | null;
      is_on_sale?: boolean | null;
      sale_price?: Prisma.Decimal | number | string | null;
    },
    dto: { date: string; end_date?: string | null; departure_id?: number | null; pax_adults?: number | null; pax_children?: number | null; is_open_ended?: boolean; deposit?: unknown },
    variant?: PlanVariantFields | null,
  ): Promise<PlanBookingResolution> {
    if (!this.servicePlans) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_001, 'No se pudo validar el plan de este servicio.');
    }
    if (isMultiDayPlan(product) && (product.requires_station || dto.is_open_ended || dto.deposit)) {
      throw new BadRequestException('Un plan por paquete no se reserva con estación, sin hora de fin ni con anticipo de estación.');
    }
    return this.servicePlans.resolveBooking(product, {
      date: dto.date,
      end_date: dto.end_date ?? null,
      departure_id: dto.departure_id ?? null,
      // No group sent: the minimum of the plan (or one adult).
      pax_adults: dto.pax_adults ?? product.plan_min_pax ?? null,
      pax_children: dto.pax_children ?? null,
      variant: variant ?? null,
    });
  }

  /** QUI-966: attempts of a booking write that loses a race with a simultaneous one. */
  private static readonly BOOKING_WRITE_ATTEMPTS = 5;

  /**
   * QUI-966 — re-runs a booking write that lost a race with a simultaneous one
   * (serializable conflict or repeated booking number), with a short random wait so
   * the racers spread out. Any other error, or the last attempt's, is rethrown.
   */
  private async withBookingWriteRetry<T>(run: (attempt: number) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run(attempt);
      } catch (err) {
        if (attempt >= ReservationsService.BOOKING_WRITE_ATTEMPTS || !this.isBookingWriteRace(err)) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.floor(Math.random() * 60)));
      }
    }
  }

  /** QUI-966: a write still racing after the retries becomes a clear 409, never a 500. */
  private asBookingConflict(err: unknown): unknown {
    return this.isBookingWriteRace(err) ? new VendixHttpException(ErrorCodes.SERVICE_BOOKING_CONCURRENCY_001) : err;
  }

  /** QUI-966: a serializable conflict or a repeated `bookings.booking_number`. */
  private isBookingWriteRace(err: unknown): boolean {
    return this.isSerializationFailure(err) || this.isBookingNumberClash(err);
  }

  /**
   * P2002 on `bookings.booking_number`. With the pg driver adapter the constraint
   * arrives in `meta.driverAdapterError.cause.constraint` instead of `meta.target`.
   */
  private isBookingNumberClash(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as {
      code?: unknown;
      message?: unknown;
      meta?: { target?: unknown; constraint?: unknown; driverAdapterError?: { cause?: { constraint?: unknown } } };
    };
    if (e.code !== 'P2002') return false;
    const named = JSON.stringify([e.meta?.target, e.meta?.constraint, e.meta?.driverAdapterError?.cause?.constraint]);
    return named.includes('booking_number') || (typeof e.message === 'string' && e.message.includes('booking_number'));
  }

  /** Postgres serialization failure (40001) as Prisma surfaces it (P2034, or a raw-query error). */
  private isSerializationFailure(err: unknown): boolean {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2034') return true;
      const meta = err.meta as { code?: string } | undefined;
      if (meta?.code === '40001') return true;
    }
    const message = err instanceof Error ? err.message : '';
    return message.includes('40001') || message.includes('could not serialize access');
  }

  /**
   * QUI-1060: a plan booking with an event (its seats belong to that event) is not
   * moved to another date: its seats would stay counted on the old event.
   * PR #1510 r5 P1-1 / Ticket A: a package at a free date (by hours, minutes or days)
   * holds no seats, so it is rescheduled keeping its people and price (the reschedule
   * only moves date and times) and the new date must be a business day, as when
   * booking. A package of N days keeps its N × 24 h (`rescheduleLongEnd`).
   */
  private async assertReschedulableBooking(
    booking: { product_id: number | null; departure_id?: number | null; pax_adults?: number | null },
    newDate: string,
  ): Promise<void> {
    // QUI-1167: a booking without a service is not rescheduled in place (no product to re-validate the slot).
    if (booking.product_id === null) throw new BadRequestException(STATION_ONLY_BOOKING_UNSUPPORTED);
    if (booking.departure_id != null) throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_016);
    if (booking.pax_adults == null) return;
    await this.servicePlans?.assertStoreOpenOn(booking.product_id, newDate.slice(0, 10));
  }

  /**
   * T15 (S2): freezes the booking's quote once the station is known. A `station_rate`
   * product is priced by the station's time rate at the booking start; any other
   * product keeps its catalog price. Stored as `quoted_amount`: the prepay and the
   * channels charge from it. Skipped when the end is open (the duration is unknown).
   */
  private async quoteBookingInTx(
    tx: Prisma.TransactionClient,
    args: {
      bookingId: number;
      productId: number;
      variantId?: number | null;
      isOpenEnded?: boolean;
      allocated: { station_id?: number | null; start_at?: Date; end_time?: string | null; end_date?: string | null } | null | undefined;
      date: string;
      startTime: string;
      endTime?: string;
    },
  ): Promise<RentalQuote | null> {
    const { allocated } = args;
    if (!this.rentalQuote || args.isOpenEnded || allocated?.station_id == null || !allocated.start_at) return null;
    // The booked span, overnight included: a free-duration station is priced by what was booked.
    const endTime = allocated.end_time ?? args.endTime;
    const span = endTime
      ? bookingMinuteSpan({ date: args.date, end_date: allocated.end_date ?? null, start_time: args.startTime, end_time: endTime }, args.date)
      : null;
    const quote = await this.rentalQuote.quote({
      productId: args.productId,
      variantId: args.variantId ?? null,
      stationId: allocated.station_id,
      startAt: allocated.start_at,
      minutes: span ? span.endMin - span.startMin : null,
    });
    await tx.bookings.update({
      where: { id: args.bookingId },
      data: { quoted_amount: quote.amount, updated_at: new Date() },
    });
    return quote;
  }

  /**
   * End of a booking moved to `date start→end`: a service of N days keeps its exact
   * `N x 24 h` (end time included, QUI-1123); other bookings keep the requested end
   * time and the legacy end day (D+1 when `end <= start`).
   */
  private async rescheduleEnd(
    booking: { id: number; store_id: number; product_id: number; product_variant_id?: number | null },
    date: string,
    startTime: string,
    endTime: string,
  ): Promise<{ endDate: string | null; endTime: string }> {
    const product = await this.prisma.products.findFirst({
      where: { id: booking.product_id },
      select: RESCHEDULE_DURATION_SELECT,
    });
    const long = product
      ? await this.rescheduleLongEnd(product, booking, date, startTime, endTime)
      : null;
    const end = long?.fixed ? long.endTime : endTime;
    return { endDate: long?.endDate ?? bookingEndDateFor(date.slice(0, 10), startTime, end), endTime: end };
  }

  /**
   * QUI-1123 — end of a service of a full day or more: exactly `N x 24 h` from its
   * entry (`longServiceEnd`). The variant duration wins over the product one.
   * - Fixed duration (`fixed: true`): always that end; the client end is ignored.
   * - `station_rate` rental (`fixed: false`): the customer chooses the end (any
   *   multiple of the block, priced by the booked span), so the derived end day only
   *   applies when the chosen end time is exactly `entry + duration` (like the POS).
   * Null for shorter services (legacy rule: D+1 when `end <= start`) and for a
   * `station_rate` end that does not match the duration.
   */
  private longServiceEndFor(
    product: { service_duration_minutes: number | null; rental_pricing_mode?: string | null },
    variant: { service_duration_minutes: number | null } | null | undefined,
    date: string,
    startTime: string | null | undefined,
    endTime: string | null | undefined,
  ): { endDate: string; endTime: string; fixed: boolean } | null {
    if (!startTime) return null;
    const duration = variant?.service_duration_minutes ?? product.service_duration_minutes ?? 60;
    const end = longServiceEnd(date, startTime, duration);
    if (!end) return null;
    if (product.rental_pricing_mode !== 'station_rate') return { ...end, fixed: true };
    return endTime?.slice(0, 5) === end.endTime ? { ...end, fixed: false } : null;
  }

  /**
   * Ticket A — end of a reschedule. A package of N days (`isMultiDayPlan`, variant
   * overrides applied) runs exactly N × 24 h from the new entry: it ends N days later
   * at the entry time, with the days of `planDaysOf` (so an old package with only
   * `plan_duration_days` and no duration in minutes also gets its full days). Any other
   * service keeps `longServiceEndFor` (QUI-1123).
   * QUI-1413: a booking with frozen station terms keeps the length it was made and paid with, whatever its
   * service lasts today.
   */
  private async rescheduleLongEnd(
    product: Prisma.productsGetPayload<{ select: typeof RESCHEDULE_DURATION_SELECT }>,
    booking: { id: number; store_id: number; product_id: number; product_variant_id?: number | null },
    date: string,
    startTime: string | null | undefined,
    endTime: string | null | undefined,
  ): Promise<{ endDate: string | null; endTime: string; fixed: boolean } | null> {
    const accepted = product.requires_station && startTime
      ? await acceptedStationBooking(this.prisma, { storeId: booking.store_id, productId: booking.product_id, bookingId: booking.id })
      : null;
    if (accepted?.minutes) {
      const own = durationEnd(date, startTime!, accepted.minutes);
      return { endDate: own.end_date, endTime: own.end_time, fixed: true };
    }
    const variantId = booking.product_variant_id;
    const variant = variantId
      ? await this.prisma.product_variants.findFirst({
          where: { id: variantId },
          select: { service_duration_minutes: true, service_duration_unit: true, service_pricing_type: true },
        })
      : null;
    const effective = withVariantService(product, variant);
    if (startTime && product.rental_pricing_mode !== 'station_rate' && isMultiDayPlan(effective)) {
      const end = longServiceEnd(date, startTime, (planDaysOf(effective) as number) * 24 * 60);
      if (end) return { ...end, fixed: true };
    }
    return this.longServiceEndFor(product, variant, date, startTime, endTime);
  }

  /** `longServiceEndFor` reading the variant duration by id. */
  private async durationLongServiceEnd(
    product: { service_duration_minutes: number | null; rental_pricing_mode?: string | null },
    variantId: number | null | undefined,
    date: string,
    startTime: string | null | undefined,
    endTime: string | null | undefined,
  ): Promise<{ endDate: string; endTime: string; fixed: boolean } | null> {
    const variant = variantId
      ? await this.prisma.product_variants.findFirst({
          where: { id: variantId },
          select: { service_duration_minutes: true },
        })
      : null;
    return this.longServiceEndFor(product, variant, date, startTime, endTime);
  }

  /**
   * QUI-1157 — professionals free for this exact booking (date, start, end), read
   * with the same rule `create` applies when it saves it: the professional's
   * schedule, the store hours and their bookings in ANY service, on the real
   * end day of the booking.
   *
   * `checked` is false when saving does not check the professional's agenda
   * (free booking, group package, or no active professional offers the
   * service): then any professional of the service can still be chosen and
   * `providers` is empty.
   */
  async getFreeProvidersForBooking(
    productId: number,
    date: string,
    startTime: string,
    endTime: string,
    productVariantId?: number | null,
  ): Promise<{ checked: boolean; providers: AvailableProvider[] }> {
    const product = await this.prisma.products.findFirst({
      where: { id: productId },
      select: {
        id: true,
        booking_mode: true,
        requires_booking: true,
        requires_station: true,
        rental_pricing_mode: true,
        product_type: true,
        service_pricing_type: true,
        service_duration_minutes: true,
        service_duration_unit: true,
        plan_duration_days: true,
      },
    });
    if (!product) {
      throw new NotFoundException('Producto/servicio no encontrado');
    }
    // Ticket B (agenda híbrida): a hybrid service validates the professional
    // the person chooses, so its free professionals are listed too.
    if (
      (product.booking_mode !== booking_mode_enum.provider_required &&
        product.booking_mode !== booking_mode_enum.hybrid) ||
      isPlanSale(product)
    ) {
      return { checked: false, providers: [] };
    }
    // Same fallback as `BookingRequestValidator`: with no active professional
    // the booking is saved without checking anyone's agenda.
    const activeProviders = await this.prisma.service_providers.count({
      where: { is_active: true, services: { some: { product_id: productId } } },
    });
    if (activeProviders === 0) return { checked: false, providers: [] };

    const day = date.slice(0, 10);
    // QUI-1123: the same end `create` saves — a service of N days ends exactly
    // N x 24 h after its entry; other services keep the legacy end day.
    // QUI-1123 pulido: the variant duration wins, like `create` (a 3-day variant ends on D+3).
    const variant = productVariantId
      ? await this.prisma.product_variants.findFirst({
          where: { id: productVariantId, product_id: productId },
          select: { service_duration_minutes: true },
        })
      : null;
    const long = this.longServiceEndFor(product, variant, day, startTime, endTime);
    const end = long?.fixed ? long.endTime : endTime;
    const endDate = long?.endDate ?? bookingEndDateFor(day, startTime, end);
    const providers = await this.availabilityService.getAvailableProvidersForSlot(
      productId,
      day,
      startTime,
      end,
      undefined,
      endDate,
    );
    return { checked: true, providers };
  }

  /**
   * QUI-1123 pulido — appointments of the professional that a booking about to be
   * saved with «Agendar sin verificar disponibilidad» / «Reservar ahora» overlaps.
   * Read only: saving keeps the permission to overlap; the screen only warns
   * «Juan ya tiene una cita de 10:00 a 11:00; se guardará igual» before saving.
   * The booking's end is the one `create` saves (a service of N days ends
   * N x 24 h after its entry; the variant duration wins). Cancelled, finished and
   * no-show bookings, and bookings of a cancelled order, do not count.
   */
  async getProviderConflictsForBooking(
    productId: number,
    providerId: number,
    date: string,
    startTime: string,
    endTime: string,
    productVariantId?: number | null,
  ): Promise<{
    provider_name: string | null;
    conflicts: Array<{
      id: number;
      booking_number: string;
      date: string;
      end_date: string | null;
      start_time: string;
      end_time: string;
      customer_name: string;
      service_name: string;
    }>;
  }> {
    const product = await this.prisma.products.findFirst({
      where: { id: productId },
      select: { id: true, service_duration_minutes: true, rental_pricing_mode: true },
    });
    if (!product) {
      throw new NotFoundException('Producto/servicio no encontrado');
    }
    const variant = productVariantId
      ? await this.prisma.product_variants.findFirst({
          where: { id: productVariantId, product_id: productId },
          select: { service_duration_minutes: true },
        })
      : null;
    const day = date.slice(0, 10);
    const long = this.longServiceEndFor(product, variant, day, startTime, endTime);
    const end = long?.fixed ? long.endTime : endTime;
    const endDate = long?.endDate ?? bookingEndDateFor(day, startTime, end);
    const span = bookingMinuteSpan({ date: day, end_date: endDate, start_time: startTime, end_time: end }, day);
    const provider = await this.prisma.service_providers.findFirst({
      where: { id: providerId },
      select: {
        display_name: true,
        user: { select: { first_name: true, last_name: true } },
        employee: { select: { first_name: true, last_name: true } },
      },
    });
    if (!provider) {
      throw new NotFoundException('Profesional no encontrado');
    }
    const candidates = await this.prisma.bookings.findMany({
      where: {
        provider_id: providerId,
        ...occupyingBookingWhere([booking_status_enum.completed, booking_status_enum.no_show]),
        // From the day before (an overnight booking spills into this one) up to the
        // booking's last day, plus multi-day ones still running.
        ...bookingsOverlappingRangeWhere(addDaysToDateString(day, -1), endDate ?? day),
      },
      select: {
        id: true,
        booking_number: true,
        date: true,
        end_date: true,
        start_time: true,
        end_time: true,
        product: { select: { name: true } },
        customer: { select: { first_name: true, last_name: true } },
      },
      orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
    });
    const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    const conflicts = candidates
      .filter((other) => spansOverlap(span, bookingMinuteSpan(other, day)))
      .map((other) => ({
        id: other.id,
        booking_number: other.booking_number,
        date: iso(other.date)!,
        end_date: iso(other.end_date),
        start_time: other.start_time,
        end_time: other.end_time,
        customer_name: [other.customer?.first_name, other.customer?.last_name].filter(Boolean).join(' '),
        service_name: other.product?.name ?? '',
      }));
    return { provider_name: providerDisplayName(provider) || null, conflicts };
  }

  /**
   * QUI-1158: validates an optional edited price on booking creation with the
   * same rule as the POS (`allow_pos_price_override` + `store:pos:price_override`).
   */
  private resolveAuthorizedBookingPriceOverride(
    product: { name?: string | null; allow_pos_price_override?: boolean | null },
    dto: CreateBookingDto,
    options: { storefrontDirect?: boolean },
  ): { finalUnitPrice: number; reason?: string } | null {
    if (dto.final_unit_price === undefined || dto.final_unit_price === null) {
      return null;
    }
    const parsed = Number(dto.final_unit_price);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'El precio editado debe ser un número válido.',
      );
    }
    if (options.storefrontDirect) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'No tienes permiso para realizar esta operación en POS.',
      );
    }
    if (!product.allow_pos_price_override) {
      throw new VendixHttpException(
        ErrorCodes.POS_PRICE_OVERRIDE_NOT_ALLOWED_001,
        `El producto "${product.name ?? 'Servicio'}" no permite editar el precio en POS.`,
      );
    }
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
    return {
      finalUnitPrice: Math.round((parsed + Number.EPSILON) * 100) / 100,
      reason: dto.price_override_reason?.trim() || undefined,
    };
  }

  /**
   * QUI-1089 / QUI-966 — the `order_id` a booking is created with (or linked
   * to) must belong to the store in context. A missing order and another
   * store's order get the same answer, so no other tenant is revealed.
   */
  private async assertOrderInStore(
    orderId: number | null | undefined,
    storeId: number,
  ): Promise<void> {
    if (orderId == null) return;
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { id: true },
    });
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.BOOKING_ORDER_STORE_001,
        'La orden indicada no pertenece a esta tienda.',
        { order_id: orderId },
      );
    }
  }

  /**
   * QUI-966 — a staff booking names its customer and table by id: both must
   * belong to the store in context (a missing one and another store's one get
   * the same 404). Storefront and checkout bookings take the customer from the
   * session or the guest form, so only their table is checked. The skip is
   * decided by the server-side `options` of those internal callers, never by
   * `dto.channel`, which any HTTP caller may set.
   */
  private async assertBookingRefsInStore(
    dto: { customer_id?: number | null; table_id?: number | null },
    storeId: number,
    options: { checkoutPlanLine?: boolean; storefrontDirect?: boolean } = {},
  ): Promise<void> {
    const customerFromSession = !!(options.storefrontDirect || options.checkoutPlanLine);
    if (dto.customer_id != null && !customerFromSession) {
      const membership = await this.prisma.store_users.findFirst({
        where: { store_id: storeId, user_id: dto.customer_id },
        select: { id: true },
      });
      if (!membership) {
        throw new NotFoundException('El cliente indicado no pertenece a esta tienda.');
      }
    }
    if (dto.table_id != null) {
      const table = await this.prisma.tables.findFirst({
        where: { id: dto.table_id, store_id: storeId },
        select: { id: true },
      });
      if (!table) {
        throw new NotFoundException('La mesa indicada no pertenece a esta tienda.');
      }
    }
  }

  /**
   * QUI-966 — the booking day may not be before the store's local today
   * (QUI-1068 rule, shared by create and reschedule).
   */
  async assertNotBeforeStoreToday(storeId: number, date: string): Promise<void> {
    const storeToday = localDateString(new Date(), await resolveStoreTimezone(this.prisma, storeId));
    if (date.slice(0, 10) < storeToday) {
      throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_PAST_DATE_001);
    }
  }

  /**
   * QUI-1413: the storefront's direct booking has no payment step, so a station that asks for money to book is
   * refused before any write (it may have started asking after the customer saw the hours). Same reading as the
   * checkout: the named station, or any active one that offers the service.
   */
  private async assertStationTakesUnpaidBooking(
    storeId: number,
    dto: { product_id: number; station_id?: number },
  ): Promise<void> {
    const charging = await this.prisma.service_stations.findFirst({
      where: {
        store_id: storeId,
        status: 'active',
        ...STATION_CHARGES_ONLINE_WHERE,
        ...(dto.station_id
          ? { id: dto.station_id }
          : { service_station_services_station_fkey: { some: { product_id: dto.product_id } } }),
      },
      select: { id: true },
    });
    if (charging) {
      throw new VendixHttpException(
        ErrorCodes.STATION_BOOKING_010,
        'Este horario ahora pide un pago para reservar. Vuelve a elegir la fecha para continuar.',
      );
    }
  }

  /**
   * QUI-1095: a station service refused for its station (none free, outside its hours, invalid
   * window) answers before a storefront guest's customer is written. Read-only: the real
   * allocation still runs, with the same rules, inside the booking transaction.
   */
  private async checkStationBeforeGuest(
    input: Parameters<ServiceAllocationCoordinator['checkBooking']>[1],
  ): Promise<void> {
    await this.prisma.$transaction((tx) => this.allocationCoordinator!.checkBooking(tx, input));
  }

  async hold(dto: {
    /** Absent only for a new storefront guest: `options.createCustomer` provides it (QUI-1095). */
    customer_id?: number;
    product_id: number;
    product_variant_id?: number;
    date: string;
    start_time: string;
    end_time: string;
    notes?: string;
    cart_item_id?: string;
    order_id?: number;
    station_id?: number;
    provider_id?: number;
    /** Modo Plan: personas del grupo y salida elegida. */
    pax_adults?: number;
    pax_children?: number;
    departure_id?: number;
    /** QUI-1166: amount chosen to pay online, between the station's minimum and the whole rental. */
    prepay_amount?: number;
  }, options: { createCustomer?: () => Promise<number> } = {}) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new BadRequestException('No se encontro contexto de tienda');
    }
    // QUI-1089 / QUI-966: a booking only joins an order of this store.
    await this.assertOrderInStore(dto.order_id, store_id);

    const product = await this.prisma.products.findFirst({
      where: { id: dto.product_id },
      select: {
        id: true,
        name: true,
        requires_booking: true,
        requires_station: true,
        rental_pricing_mode: true,
        booking_mode: true,
        booking_slot_capacity: true,
        service_duration_minutes: true,
        service_duration_unit: true,
        service_pricing_type: true,
        plan_duration_days: true,
        // Modo Plan: el hold valida grupo, salida y precio como una reserva.
        plan_departure_mode: true,
        plan_min_pax: true,
        plan_max_pax: true,
        plan_price_mode: true,
        base_price: true,
        is_on_sale: true,
        sale_price: true,
        // QUI-1090 (T1): un servicio de días se aparta sin hora.
        service_arrival_time: true,
      },
    });

    if (!product) {
      throw new NotFoundException('Producto/servicio no encontrado');
    }

    if (!product.requires_booking) {
      throw new BadRequestException(
        'Este producto/servicio no requiere reserva',
      );
    }
    // QUI-1060 modo Plan: the hold validates the group, departure and package price like a
    // booking and takes the seats; an hourly package then follows the normal slot flow.
    let planBooking: PlanBookingResolution | null = null;
    const holdVariant = dto.product_variant_id
      ? await this.prisma.product_variants.findFirst({
          where: { id: dto.product_variant_id, product_id: dto.product_id },
          select: { id: true, service_pricing_type: true, price_override: true, is_on_sale: true, sale_price: true },
        })
      : null;
    if (dto.product_variant_id && !holdVariant) {
      throw new BadRequestException('La variante no pertenece al producto');
    }
    if (isPlanSale(product, holdVariant)) {
      // A plan hold with no payment step (only a station can charge prepay or deposit) would keep
      // its seats with nothing to expire it: reject it before any write.
      if (!product.requires_station) {
        throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_029);
      }
      planBooking = await this.resolvePlanBooking(product, dto, holdVariant);
      this.applyPlanTimeSlot(product, planBooking, dto);
    }
    // QUI-1090 (T1): el hold es del canal online; misma normalización que `create`.
    this.applyTimelessStart(product, dto, true);
    if (product.requires_station && !this.allocationCoordinator) {
      throw new VendixHttpException(ErrorCodes.STATION_012, 'No se pudo validar la asignación requerida para este servicio.');
    }

    if (dto.provider_id) {
      // Same rule as create(): the technician must belong to this store, be
      // active and offer this service before it is persisted on the hold.
      const providerAssignment = await this.prisma.provider_services.findFirst({
        where: {
          provider_id: dto.provider_id,
          product_id: dto.product_id,
          provider: { store_id, is_active: true },
        },
        select: { id: true },
      });
      if (!providerAssignment) {
        throw new BadRequestException(
          'El proveedor especificado no ofrece este servicio o no esta activo',
        );
      }
    }

    const isFreeBooking =
      product.booking_mode === booking_mode_enum.free_booking;

    // QUI-1123: a service of N days holds exactly N x 24 h from its entry.
    const holdLongEnd = planBooking
      ? null
      : await this.durationLongServiceEnd(product, dto.product_variant_id, dto.date, dto.start_time, dto.end_time);
    if (holdLongEnd?.fixed) dto.end_time = holdLongEnd.endTime;
    const holdEndDate = planBooking && isMultiDayPlan(product)
      ? planBooking.endDate
      : holdLongEnd?.endDate ?? bookingEndDateFor(dto.date.slice(0, 10), dto.start_time, dto.end_time);

    // Ticket B: a free service with a capacity checks its seats (`isSlotAvailable`
    // answers true for one without a capacity); a hybrid one checks the chosen
    // professional, or the service capacity without one.
    const holdChecksSlot = !isFreeBooking || product.booking_slot_capacity != null;
    if (holdChecksSlot && !(planBooking && isMultiDayPlan(product))) {
      const isAvailable = await this.availabilityService.isSlotAvailable(
        dto.product_id,
        dto.date,
        dto.start_time,
        dto.end_time,
        product.booking_mode === booking_mode_enum.hybrid ? dto.provider_id ?? undefined : undefined,
        undefined,
        holdEndDate,
      );
      if (!isAvailable) {
        throw new ConflictException(SLOT_UNAVAILABLE_MESSAGE);
      }
    }
    // QUI-1095: a new guest's customer is created only once the slot (and, on a station
    // service, a free station: checked without writing) passed.
    if (dto.customer_id == null && options.createCustomer && product.requires_station) {
      await this.checkStationBeforeGuest({
        storeId: store_id,
        productId: dto.product_id,
        productVariantId: dto.product_variant_id,
        stationId: dto.station_id,
        providerId: dto.provider_id,
        date: dto.date,
        startTime: dto.start_time,
        endTime: dto.end_time,
        endDate: holdEndDate,
      });
    }
    const holdCustomerId = dto.customer_id ?? (await options.createCustomer?.());
    if (holdCustomerId == null) {
      throw new BadRequestException('La reserva necesita un cliente.');
    }
    const HOLD_DURATION_MINUTES = 15;
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + HOLD_DURATION_MINUTES);

    let holdDeposit: Awaited<ReturnType<ReservationDepositsService['startHoldInTx']>> = null;
    let holdPrepay: Awaited<ReturnType<RentalPrepayService['startHoldInTx']>> = null;
    // QUI-966 (P3-1): simultaneous holds may take the same max+1 booking number; the write is
    // re-run with a fresh number (and a clean payment step) instead of answering a 500.
    const booking = await this.withBookingWriteRetry(async () => {
      holdDeposit = null;
      holdPrepay = null;
      const booking_number = await this.generateBookingNumber(store_id, dto.date);
      return this.prisma.$transaction(async (tx) => {
        const created = await tx.bookings.create({
          data: {
          store_id,
          customer_id: holdCustomerId,
          product_id: dto.product_id,
          product_variant_id: dto.product_variant_id ?? null,
          booking_number,
          date: new Date(dto.date),
          start_time: dto.start_time,
          end_time: dto.end_time,
          end_date: holdEndDate ? new Date(holdEndDate) : null,
          status: booking_status_enum.pending,
          channel: 'ecommerce',
          // CP-POS-SVC-PERF-001 — cart-line anchor surfaced by the POS
          // scheduler so future re-orders can reattach the same booking
          // to its original cart row. Optional and persisted verbatim.
          cart_item_id: dto.cart_item_id ?? null,
          order_id: dto.order_id ?? null,
          provider_id: dto.provider_id ?? null,
          notes: dto.notes,
          expires_at: expiresAt,
          created_by_user_id: context?.user_id,
          departure_id: planBooking?.departureId ?? null,
          pax_adults: planBooking?.paxAdults ?? null,
          pax_children: planBooking?.paxChildren ?? null,
          updated_at: new Date(),
          },
          include: this.BOOKING_INCLUDE,
        });
        // Seats are taken in the same transaction as the hold; a cancel returns them.
        if (planBooking?.departureId != null) {
          await this.servicePlans!.reserveSeatsInTx(tx, {
            storeId: store_id,
            productId: dto.product_id,
            departureId: planBooking.departureId,
            pax: planBooking.totalPax,
          });
        }
        if (product.requires_station) {
          const allocated = await this.allocationCoordinator!.allocateBooking(tx, {
            storeId: store_id,
            bookingId: created.id,
            productId: dto.product_id,
            productVariantId: dto.product_variant_id,
            stationId: dto.station_id,
            providerId: dto.provider_id,
            date: dto.date,
            startTime: dto.start_time,
            endTime: dto.end_time,
            endDate: holdEndDate,
            expiresAt,
            state: 'held',
            excludeBookingId: created.id,
          });
          await this.quoteBookingInTx(tx, {
            bookingId: created.id,
            productId: dto.product_id,
            variantId: dto.product_variant_id,
            allocated,
            date: dto.date,
            startTime: dto.start_time,
            endTime: dto.end_time,
          });
          // r2 P1-1: a plan is charged at the server plan price (people, mode, departure
          // override), the same as the panel; the prepay and the rental order read it.
          if (planBooking) {
            await tx.bookings.update({
              where: { id: created.id },
              data: { quoted_amount: planBooking.price, updated_at: new Date() },
            });
          }
          // QUI-1166: one rule for every channel. With a rental price the deposit is the minimum payment of the
          // rental and it is paid on the booking's order (the "cobro para reservar" path); with a $0 rental the
          // deposit is consumable and goes through the deposit hold below (A12).
          if (this.rentalPrepay && allocated?.station_id != null) {
            holdPrepay = await this.rentalPrepay.startHoldInTx(tx, {
              storeId: store_id,
              bookingId: created.id,
              stationId: allocated.station_id,
              userId: context?.user_id ?? null,
              amount: dto.prepay_amount ?? null,
            });
          }
          // A station that requires a deposit holds the slot as `payment_pending` behind a payment page (A12).
          if (!holdPrepay && this.reservationDeposits && allocated?.station_id != null) {
            holdDeposit = await this.reservationDeposits.startHoldInTx(tx, {
              storeId: store_id,
              bookingId: created.id,
              customerId: holdCustomerId,
              stationId: allocated.station_id,
              userId: context?.user_id ?? null,
            });
          }
        }
        // A plan hold that got no payment step takes no seats: roll the whole hold back.
        if (planBooking && !holdPrepay && !holdDeposit) {
          throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_029);
        }
        return created;
      });
    }).catch((err: unknown) => {
      throw this.asBookingConflict(err);
    });

    const mapped = await this.mapBooking(booking);
    const prepayNow = holdPrepay as Awaited<ReturnType<RentalPrepayService['startHoldInTx']>>;
    if (prepayNow && this.rentalPrepay) {
      return {
        ...mapped,
        expires_at: prepayNow.expiresAt,
        payment_path: this.rentalPrepay.paymentPath(prepayNow.publicToken),
        prepay_amount: prepayNow.amount,
      };
    }
    const heldNow = holdDeposit as Awaited<ReturnType<ReservationDepositsService['startHoldInTx']>>;
    if (heldNow && this.reservationDeposits) {
      return {
        ...mapped,
        expires_at: heldNow.expiresAt,
        deposit: await this.reservationDeposits.summary(mapped.id, null),
        payment_path: this.reservationDeposits.paymentPath(heldNow.publicToken),
      };
    }
    return mapped;
  }

  async confirmHold(id: number) {
    const booking = await this.findOne(id);

    // QUI-1167: a booking without a service is always a station booking.
    const product = await this.stationFlagsOf(booking.product_id);
    if (product?.requires_station && !this.allocationCoordinator) {
      throw new VendixHttpException(ErrorCodes.STATION_012);
    }
    // A hold that waits for its deposit is confirmed by the payment, never by this call.
    if (product?.requires_station && this.reservationDeposits) {
      const waiting = await this.prisma.service_allocations.findFirst({
        where: { store_id: booking.store_id, booking_id: id, state: 'payment_pending' },
        select: { id: true },
      });
      if (waiting) {
        throw new VendixHttpException(
          ErrorCodes.STATION_011,
          'Esta reserva espera el pago del anticipo: se confirma cuando el pago se acredite.',
        );
      }
    }

    if (booking.expires_at && new Date(booking.expires_at) < new Date()) {
      if (!product?.requires_station) {
        // A plan hold returns its seats with the row. r5 P3-4: the delete is a conditional
        // claim, so two concurrent confirmations of the same expired hold do not end in a 500
        // (P2025) and only the one that deleted the row returns its seats.
        await this.prisma.$transaction(async (tx) => {
          const held = await tx.bookings.findFirst({
            where: { id },
            select: { store_id: true, departure_id: true, pax_adults: true, pax_children: true },
          });
          const { count } = await tx.bookings.deleteMany({ where: { id } });
          if (count === 1 && held) await releasePlanSeatsInTx(tx, held);
        });
        throw new BadRequestException(
          'La reserva temporal ha expirado. Por favor selecciona un horario nuevamente.',
        );
      }
      await this.prisma.$transaction(async (tx) => {
        await this.allocationCoordinator!.releaseBooking(tx, booking.store_id, id, 'expired');
        await tx.bookings.update({ where: { id }, data: { status: booking_status_enum.cancelled, expires_at: null, updated_at: new Date() } });
      });
      throw new VendixHttpException(ErrorCodes.STATION_011);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (product?.requires_station) {
        const allocation = await tx.service_allocations.findFirst({
          where: { store_id: booking.store_id, booking_id: id, state: 'held', expires_at: { gt: new Date() } },
          select: { id: true },
        });
        if (!allocation) throw new VendixHttpException(ErrorCodes.STATION_011);
        await tx.service_allocations.update({ where: { id: allocation.id }, data: { state: 'confirmed', expires_at: null, updated_at: new Date() } });
      }
      return this.mapBooking(await tx.bookings.update({ where: { id }, data: { expires_at: null, updated_at: new Date() }, include: this.BOOKING_INCLUDE }));
    });

    return updated;
  }

  /**
   * Asigna (o reasigna) una mesa a una reserva. Marca la mesa como
   * 'reserved' si estaba 'available'. NO toca el estado de la reserva.
   */
  async assignTable(bookingId: number, tableId: number) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new BadRequestException('No se encontro contexto de tienda');
    }
    const booking = await this.findOne(bookingId);
    if (booking.store_id !== store_id) {
      throw new NotFoundException('Reserva no encontrada');
    }
    const table = await this.tablesService.getById(tableId);
    if (table.store_id !== store_id) {
      throw new NotFoundException('Mesa no encontrada');
    }
    const updated = await this.mapBooking(
      await this.prisma.bookings.update({
        where: { id: bookingId },
        data: { table_id: tableId, updated_at: new Date() },
        include: this.BOOKING_INCLUDE,
      }),
    );
    if (table.status === 'available') {
      await this.prisma.tables.update({
        where: { id: tableId },
        data: { status: 'reserved', updated_at: new Date() },
      });
    }
    // La mesa anterior deja de mostrar la reserva.
    if (booking.table_id !== tableId) this.announceBookingTable(booking);
    this.tablesService.announceTableChanged(store_id, tableId);
    return updated;
  }

  /** QUI-1396 — el plano muestra las próximas reservas de cada mesa. */
  private announceBookingTable(booking: {
    store_id: number;
    table_id?: number | null;
  }): void {
    if (booking.table_id == null) return;
    try {
      this.tablesService.announceTableChanged(booking.store_id, booking.table_id);
    } catch (error: unknown) {
      // Lo guardado ya quedó: el aviso no puede tumbar la acción.
      this.logger.warn(
        `No se pudo avisar la mesa ${booking.table_id}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /**
   * Sienta una reserva: pending → confirmed → in_progress y abre
   * una table_session con el customer de la reserva. La mesa pasa
   * a 'occupied'.
   */
  async seatBooking(bookingId: number, tableId?: number) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new BadRequestException('No se encontro contexto de tienda');
    }
    const booking = await this.findOne(bookingId);
    if (booking.store_id !== store_id) {
      throw new NotFoundException('Reserva no encontrada');
    }
    const targetTableId = tableId ?? booking.table_id;
    if (!targetTableId) {
      throw new BadRequestException(
        'La reserva no tiene mesa asignada. Asigna una antes de sentar.',
      );
    }
    if (booking.status === 'pending') {
      await this.transition(bookingId, 'confirmed');
    }
    if (booking.status !== 'in_progress') {
      await this.start(bookingId);
    }
    const session = await this.tableSessionsService.openSession({
      table_id: targetTableId,
      customer_id: booking.customer_id,
    });
    return session;
  }

  /**
   * Lista paginada de reservas con filtros
   */
  async findAll(query: BookingQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      status,
      customer_id,
      product_id,
      channel,
      date_from,
      date_to,
      sort_by,
      sort_order,
    } = query;

    const skip = (page - 1) * limit;

    const where: Prisma.bookingsWhereInput = {
      ...(search && {
        OR: [
          { booking_number: { contains: search, mode: 'insensitive' as any } },
          { notes: { contains: search, mode: 'insensitive' as any } },
        ],
      }),
      ...(status && { status }),
      ...(customer_id && { customer_id }),
      ...(product_id && { product_id }),
      ...(channel && { channel }),
    };

    // QUI-1060 — la agenda de un día también debe traer las reservas de varios
    // días que ya empezaron: antes solo se filtraba por su día de SALIDA y la
    // reserva desaparecía de los días siguientes. Se combina con el `OR` de la
    // búsqueda en un `AND` para no pisarlo.
    if (date_from || date_to) {
      const overlap: Prisma.bookingsWhereInput = {
        OR: [
          {
            date: {
              ...(date_from && { gte: new Date(date_from) }),
              ...(date_to && { lte: new Date(date_to) }),
            },
          },
          // Multi-day bookings already running on `date_from` (with or without
          // `date_to`: an agenda filtered from a day on must list them too).
          ...(date_from
            ? [
                {
                  date: { lt: new Date(date_from) },
                  end_date: { gte: new Date(date_from) },
                } as Prisma.bookingsWhereInput,
              ]
            : []),
        ],
      };
      if (where.OR) {
        where.AND = [{ OR: where.OR }, overlap];
        delete where.OR;
      } else {
        Object.assign(where, overlap);
      }
    }

    let orderBy: any;
    if (sort_by) {
      orderBy = { [sort_by]: sort_order === 'desc' ? 'desc' : 'asc' };
    } else {
      orderBy = [{ date: 'asc' }, { start_time: 'asc' }];
    }

    const [data, total] = await Promise.all([
      this.prisma.bookings.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: this.BOOKING_INCLUDE,
      }),
      this.prisma.bookings.count({ where }),
    ]);

    return {
      data: await this.mapBookings(data),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Obtiene una reserva por ID
   */
  async findOne(id: number) {
    const booking = await this.prisma.bookings.findFirst({
      where: { id },
      include: this.BOOKING_INCLUDE,
    });

    if (!booking) {
      throw new NotFoundException('Reserva no encontrada');
    }

    return await this.mapBooking(booking);
  }

  /** `findOne` plus the `deposit` block (null when the booking never had a deposit). */
  async findOneDetail(id: number) {
    const booking = await this.findOne(id);
    const deposit = this.reservationDeposits
      ? await this.reservationDeposits.summary(id, booking.deposit_decision_due_at ?? null)
      : null;
    // What the "cobro para reservar" collected and still asks (null when the station charges nothing).
    const prepay = this.rentalPrepay ? await this.rentalPrepay.summary(id) : null;
    // QUI-1190: id of the station attention that is open for this booking («Ir a la estación»); null when none.
    const activeSession = await this.prisma.service_sessions.findFirst({
      where: { booking_id: id, status: { in: ['open', 'paused'] }, settled_at: null },
      select: { id: true },
      orderBy: { id: 'desc' },
    });
    return { ...booking, deposit, prepay, active_session_id: activeSession?.id ?? null };
  }

  /**
   * Confirma una reserva (pending -> confirmed)
   */
  async confirm(id: number) {
    // QUI-1166: «Confirmar» never reserves a station booking without the deposit its station asks.
    await this.reservationDeposits?.assertChargeMet(id, 'confirmar');
    const booking = await this.transition(id, 'confirmed');
    this.eventEmitter.emit('booking.confirmed', {
      store_id: booking.store_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      product_id: booking.product_id,
      customer_id: booking.customer_id,
      customer_name:
        `${booking.customer?.first_name ?? ''} ${booking.customer?.last_name ?? ''}`.trim() ||
        'Cliente',
      service_name: booking.product?.name ?? 'Servicio',
      date:
        booking.date instanceof Date
          ? booking.date.toISOString().split('T')[0]
          : String(booking.date).split('T')[0],
      start_time: booking.start_time,
    });
    return booking;
  }

  /**
   * Inicia una reserva (confirmed -> in_progress)
   */
  async start(id: number, dto: { provider_id?: number } = {}) {
    // QUI-1090 (B7): una reserva libre puede quedar sin prestador y recibirlo
    // (o cambiarlo) al iniciar. P2-5: el prestador se escribe en la misma
    // actualización condicional que cambia el estado; si la transición falla,
    // el prestador no queda cambiado.
    const extraData =
      dto.provider_id != null && (await this.assignProviderOnStart(id, dto.provider_id))
        ? { provider_id: dto.provider_id }
        : undefined;
    const booking = await this.transition(id, 'in_progress', extraData);
    this.eventEmitter.emit('booking.started', {
      store_id: booking.store_id,
      provider_id: booking.provider_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      customer_name:
        `${booking.customer?.first_name ?? ''} ${booking.customer?.last_name ?? ''}`.trim() ||
        'Cliente',
      service_name: booking.product?.name ?? 'Servicio',
      date:
        booking.date instanceof Date
          ? booking.date.toISOString().split('T')[0]
          : String(booking.date).split('T')[0],
      start_time: booking.start_time,
    });
    return booking;
  }

  /**
   * QUI-1090 (B7): asigna o cambia el prestador justo antes de iniciar. La
   * reserva debe poder pasar a `in_progress`; el resto de reglas son las de
   * `assignProvider`. Solo valida: devuelve si hay que escribir el prestador.
   */
  private async assignProviderOnStart(id: number, providerId: number): Promise<boolean> {
    const booking = await this.findOne(id);
    const allowed = this.VALID_TRANSITIONS[booking.status] || [];
    if (!allowed.includes('in_progress')) {
      throw new BadRequestException(`No se puede cambiar de "${booking.status}" a "in_progress"`);
    }
    return this.validateFreeBookingProvider(booking, providerId);
  }

  /**
   * QUI-1090 (S6): asigna, cambia o quita (`null`) el prestador de una reserva
   * ya creada sin reagendarla: no mueve fecha ni hora, no avisa al cliente y
   * no emite eventos de reagenda. Solo aplica a reservas libres sin estación y
   * que siguen abiertas (pendiente, confirmada, llegando, en atención o en
   * curso). Con profesional obligatorio o estación el prestador está atado a
   * la disponibilidad y se cambia reagendando.
   */
  async assignProvider(id: number, providerId: number | null) {
    const booking = await this.findOne(id);
    if (!this.PROVIDER_ASSIGNABLE_STATUSES.has(booking.status)) {
      throw new BadRequestException(
        `No se puede cambiar el prestador de una reserva en estado "${booking.status}".`,
      );
    }
    await this.applyFreeBookingProvider(booking, providerId);
    return this.findOne(id);
  }

  /** Estados en los que el prestador de una reserva libre se puede asignar o cambiar. */
  private readonly PROVIDER_ASSIGNABLE_STATUSES = new Set<string>([
    'pending',
    'confirmed',
    'arriving',
    'attending',
    'in_progress',
  ]);

  /**
   * Regla única de B7/S6: solo `free_booking` sin estación; el prestador debe
   * ofrecer el servicio y estar activo. `null` deja la reserva sin prestador.
   */
  private async applyFreeBookingProvider(
    booking: { id: number; product_id: number; provider_id: number | null },
    providerId: number | null,
  ): Promise<void> {
    if (!(await this.validateFreeBookingProvider(booking, providerId))) return;
    await this.prisma.bookings.update({
      where: { id: booking.id },
      data: { provider_id: providerId },
    });
  }

  /** Reglas de `applyFreeBookingProvider` sin escribir; true si el prestador cambia. */
  private async validateFreeBookingProvider(
    booking: { id: number; product_id: number | null; provider_id: number | null },
    providerId: number | null,
  ): Promise<boolean> {
    if (isStationOnlyBooking(booking)) throw new BadRequestException(STATION_ONLY_BOOKING_UNSUPPORTED);
    const product = await this.prisma.products.findFirst({
      where: { id: booking.product_id },
      select: { booking_mode: true, requires_station: true },
    });
    if (product?.booking_mode !== booking_mode_enum.free_booking || product.requires_station) {
      throw new BadRequestException(
        'El prestador de esta reserva se cambia reagendándola: solo las reservas libres lo asignan o cambian directamente.',
      );
    }
    if (booking.provider_id === providerId) return false;
    if (providerId != null) {
      const assignment = await this.prisma.provider_services.findFirst({
        where: { provider_id: providerId, product_id: booking.product_id },
        include: { provider: { select: { id: true, is_active: true } } },
      });
      if (!assignment || !assignment.provider.is_active) {
        throw new BadRequestException('El proveedor especificado no ofrece este servicio o no esta activo');
      }
    }
    return true;
  }

  /**
   * Cancela una reserva (pending|confirmed -> cancelled)
   */
  async cancel(id: number, options: CancelBookingDto = {}, actor: BookingCancelActor = 'staff') {
    // A booking with a deposit settles it (A1) before it is cancelled; without one this is a no-op.
    const closed = await this.reservationDeposits?.cancelWithDeposit(id, options, actor);
    // No money to decide: the open "cobro para reservar" request (and its Wompi link) goes with the booking.
    if (!closed) await this.cancelOpenPrepayRequests(id);
    const booking = closed ? await this.findOne(id) : await this.transition(id, 'cancelled');
    // QUI-1396 — el cierre con anticipo no pasa por `transition`, que es quien avisa.
    if (closed) this.announceBookingTable(booking);
    // QUI-1063 — its unpaid order leaves the charge queue as "Cancelada".
    await this.releaseBookingOrder(id, 'Reserva cancelada');
    // A retention closes the booking as a no-show and already announced it.
    if (closed?.emitted) return booking;
    this.eventEmitter.emit('booking.cancelled', {
      store_id: booking.store_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      customer_name:
        `${booking.customer?.first_name ?? ''} ${booking.customer?.last_name ?? ''}`.trim() ||
        'Cliente',
      service_name: booking.product?.name ?? 'Servicio',
      date:
        booking.date instanceof Date
          ? booking.date.toISOString().split('T')[0]
          : String(booking.date).split('T')[0],
      start_time: booking.start_time,
    });
    return closed?.warnings ? { ...booking, warnings: closed.warnings } : booking;
  }

  /**
   * QUI-1063 — pending balance of an order born for a booking = its total
   * minus what is already settled (credit orders keep their own plan).
   * The booking is already committed: a failure is logged, never thrown.
   * Returns whether it wrote the balance.
   */
  private async openBookingOrderBalance(orderId: number): Promise<boolean> {
    try {
      return await this.writeBookingOrderBalance(orderId);
    } catch (error: unknown) {
      this.logger.error(
        `Order ${orderId}: opening the booking balance failed: ${error instanceof Error ? error.message : error}`,
      );
      return false;
    }
  }

  private async writeBookingOrderBalance(orderId: number): Promise<boolean> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        state: true,
        grand_total: true,
        payment_form: true,
        remaining_balance: true,
        payments: { select: { amount: true, withheld_amount: true, state: true } },
      },
    });
    if (!order || order.payment_form === '2') return false;
    if (!['created', 'pending_payment', 'draft'].includes(order.state)) return false;
    const balance = Prisma.Decimal.max(
      0,
      new Prisma.Decimal(order.grand_total).toDecimalPlaces(2).minus(getSettledOrderAmount(order)),
    ).toDecimalPlaces(2);
    if (balance.equals(order.remaining_balance ?? 0)) return false;
    await this.prisma.orders.update({
      where: { id: order.id },
      data: { remaining_balance: balance, updated_at: new Date() },
    });
    return true;
  }

  /**
   * QUI-1063 — a cancelled booking: its order is cancelled (it stays in
   * Orders as "Cancelada", stock and allocation released by the order flow)
   * only when nothing was paid on it, nothing is pending on a gateway and no
   * other live booking shares it. Otherwise money or another booking is
   * involved and the desk decides from the order. A no-show never cancels the
   * order (desk or job, any payment method or channel): it only marks the
   * appointment and the desk decides; a no-show sibling also keeps the order.
   * Never fails the booking change: an error is logged.
   */
  private async releaseBookingOrder(bookingId: number, reason: string): Promise<void> {
    try {
      const booking = await this.prisma.bookings.findFirst({
        where: { id: bookingId },
        select: { order_id: true, status: true, product_id: true },
      });
      if (!booking?.order_id || booking.status !== 'cancelled') return;
      const order = await this.prisma.orders.findFirst({
        where: { id: booking.order_id },
        select: {
          id: true,
          state: true,
          service_session_id: true,
          order_items: { select: { product_id: true } },
          payments: {
            select: {
              amount: true,
              withheld_amount: true,
              state: true,
              transaction_id: true,
              gateway_reference: true,
              receipt_s3_key: true,
              store_payment_method: {
                select: { system_payment_method: { select: { processing_mode: true } } },
              },
            },
          },
        },
      });
      if (!order || !['created', 'pending_payment', 'draft'].includes(order.state)) return;
      if (order.service_session_id != null) return;
      const paid = Number(getSettledOrderAmount(order)) > 0;
      // A pending payment is "in flight" when something external backs it (gateway
      // transaction/reference, an uploaded receipt) or its method is paid online
      // (gateway or transfer, the customer may be paying right now). The offline
      // pending row ecommerce checkout writes (cash on delivery / at the store) is not.
      const inFlight = (p: (typeof order.payments)[number]) =>
        Boolean(p.transaction_id || p.gateway_reference || p.receipt_s3_key) ||
        p.store_payment_method?.system_payment_method?.processing_mode === 'ONLINE';
      const pending = order.payments.some((p) => p.state === 'pending' && inFlight(p));
      const sharedWith = await this.prisma.bookings.count({
        where: { order_id: order.id, id: { not: bookingId }, status: { not: 'cancelled' } },
      });
      // A mixed order (the booked service plus other products) is never cancelled
      // with the booking: the other lines are still sold.
      const otherLines = order.order_items.filter((item) => item.product_id !== booking.product_id).length;
      if (paid || pending || sharedWith > 0 || otherLines > 0) {
        this.logger.warn(
          `Booking ${bookingId}: order ${order.id} kept (paid=${paid}, pending=${pending}, shared=${sharedWith}, other_lines=${otherLines})`,
        );
        return;
      }
      // QUI-1151 — the order keeps the booking's own reason, not the PATCH default.
      await this.ordersService.update(order.id, { state: 'cancelled', reason } as any);
      // cancelOrder cancels every pending payment of the order in its own
      // transaction, so the offline pending row (cash on delivery / at the
      // store) dies with the order here.
      this.logger.log(`Booking ${bookingId}: order ${order.id} cancelled (${reason})`);
    } catch (error: unknown) {
      this.logger.error(
        `Booking ${bookingId}: cancelling its order failed: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /** Cancels the booking's open prepay request and deactivates its Wompi link; a no-op without one. */
  private async cancelOpenPrepayRequests(bookingId: number): Promise<void> {
    if (!this.rentalPrepay) return;
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;
    const linkIds = await this.prisma.$transaction((tx) => this.rentalPrepay!.cancelOpenRequestsInTx(tx, storeId, bookingId));
    await this.rentalPrepay.deactivateLinks(linkIds);
  }

  /**
   * Completa una reserva (confirmed|in_progress -> completed)
   */
  async complete(id: number) {
    const booking = await this.transition(id, 'completed');
    this.eventEmitter.emit('booking.completed', {
      store_id: booking.store_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      product_id: booking.product_id,
      customer_id: booking.customer_id,
      customer_name:
        `${booking.customer?.first_name ?? ''} ${booking.customer?.last_name ?? ''}`.trim() ||
        'Cliente',
      service_name: booking.product?.name ?? 'Servicio',
      date:
        booking.date instanceof Date
          ? booking.date.toISOString().split('T')[0]
          : String(booking.date).split('T')[0],
      start_time: booking.start_time,
    });
    return booking;
  }

  /**
   * Marca una reserva como no-show (confirmed -> no_show)
   */
  async noShow(id: number) {
    // With a deposit balance the booking stays confirmed until the administrator decides (S17).
    // QUI-966: nobody misses an appointment that has not started yet.
    await this.assertBookingStarted(id);
    if (await this.reservationDeposits?.deferNoShowIfDeposit(id)) return this.findOneDetail(id);
    const booking = await this.transition(id, 'no_show');
    // A no-show never cancels the order: the desk decides from it.
    this.eventEmitter.emit('booking.no_show', {
      store_id: booking.store_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      customer_name:
        `${booking.customer?.first_name ?? ''} ${booking.customer?.last_name ?? ''}`.trim() ||
        'Cliente',
      service_name: booking.product?.name ?? 'Servicio',
      date:
        booking.date instanceof Date
          ? booking.date.toISOString().split('T')[0]
          : String(booking.date).split('T')[0],
      start_time: booking.start_time,
    });
    return booking;
  }

  /** QUI-966: 400 while the booking's start (store timezone) is still in the future. */
  private async assertBookingStarted(id: number): Promise<void> {
    const booking = await this.findOne(id);
    const tz = await resolveStoreTimezone(this.prisma, booking.store_id);
    const { startAt } = bookingInterval(
      { date: booking.date, end_date: booking.end_date, start_time: booking.start_time, end_time: booking.end_time },
      tz,
    );
    if (Date.now() < startAt.getTime()) {
      throw new BadRequestException(
        'No se puede marcar como no asistió una cita que todavía no ha empezado.',
      );
    }
  }

  /**
   * Versión "silenciosa" de `noShow` para uso de background jobs.
   * Misma transición de estado (`pending|confirmed → no_show`) pero SIN
   * emitir `booking.no_show` — el cron AutoNoShowJob no debería mandar
   * notificación al operador por cada booking auto-archivada (el flood
   * de notificaciones sería peor que el problema original de stats).
   *
   * Si en el futuro se quiere notificar al operador cuando el cron
   * archiva N bookings, exponer un evento separado tipo
   * `booking.auto_archived` con `count` + `ids[]` y dejar que el
   * listener agrupe las notificaciones.
   */
  async archiveToNoShow(id: number): Promise<'archived' | 'deferred'> {
    // A booking with a deposit balance is never archived by a job: it waits for the administrator's decision.
    if (await this.reservationDeposits?.deferNoShowIfDeposit(id)) return 'deferred';
    await this.transition(id, 'no_show');
    // A no-show never cancels the order: the desk decides from it.
    return 'archived';
  }

  /**
   * S17: what happens with the deposit of a booking that did not show up.
   * `reschedule` moves the booking keeping its deposit rows; the rest is settled by the deposits service.
   */
  async decideDeposit(id: number, dto: DepositDecisionDto) {
    if (!this.reservationDeposits) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_005);
    if (dto.action !== 'reschedule') {
      const decided = await this.reservationDeposits.decide(id, dto);
      const detail = await this.findOneDetail(id);
      return decided?.warnings ? { ...detail, warnings: decided.warnings } : detail;
    }
    if (!dto.new_date || !dto.new_start_time || !dto.new_end_time) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_009);
    }
    const booking = await this.findOne(id);
    const detail = await this.reservationDeposits.summary(id, booking.deposit_decision_due_at ?? null);
    if (!detail || detail.balance <= 0) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_005);
    if (!['pending', 'confirmed'].includes(booking.status)) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_006);
    // QUI-966: moving the booking here follows the same "not before today" rule as reschedule.
    await this.assertNotBeforeStoreToday(booking.store_id, dto.new_date);
    await this.rescheduleDirectPath(id, booking, {
      date: dto.new_date,
      start_time: dto.new_start_time,
      end_time: dto.new_end_time,
    } as RescheduleBookingDto);
    await this.prisma.bookings.update({ where: { id }, data: { deposit_decision_due_at: null, updated_at: new Date() } });
    return this.findOneDetail(id);
  }

  /**
   * Reprograma una reserva a un nuevo horario.
   *
   * Appointment redesign phase 2 — el método respeta
   * `store_settings.settings.reservations.allow_direct_reschedule`:
   *
   *   * `true`  → comportamiento histórico: la reserva se mueve al
   *     instante y se emite `booking.rescheduled`. Es la ruta
   *     `reschedule_direct_path()`.
   *   * `false` → la reserva NO se mueve; se crea una fila
   *     `booking_reschedule_requests` con status `pending` y se emite
   *     `booking.reschedule_requested`. El admin debe aprobar o
   *     rechazar desde la cola. Es la ruta `requestReschedule()`.
   *
   * Para preservar paridad exacta con el comportamiento previo
   * (reschedule siempre directo), el default del setting es `true`.
   */
  /**
   * QUI-1090 (r3 P2-2): el panel re-agenda un servicio por fecha sin horas; el
   * inicio y el fin salen de `applyTimelessStart` (llegada o 00:00 + duración),
   * igual que al crear. Un servicio que no es por fecha sin horas → 400 humano.
   */
  async resolvePanelRescheduleTimes(
    id: number,
    dto: PanelRescheduleBookingDto,
  ): Promise<RescheduleBookingDto> {
    if (dto.start_time && dto.end_time) return dto as RescheduleBookingDto;
    const booking = await this.prisma.bookings.findFirst({
      where: { id },
      select: { product_id: true },
    });
    if (!booking) throw new NotFoundException('Reserva no encontrada');
    if (isStationOnlyBooking(booking)) throw new BadRequestException(STATION_ONLY_BOOKING_UNSUPPORTED);
    const product = await this.prisma.products.findFirst({
      where: { id: booking.product_id },
      select: {
        service_duration_minutes: true,
        service_duration_unit: true,
        service_pricing_type: true,
        plan_duration_days: true,
        service_arrival_time: true,
        booking_mode: true,
        requires_station: true,
      },
    });
    if (!product) throw new NotFoundException('Producto no encontrado');
    const times: { start_time?: string; end_time?: string } = {
      start_time: dto.start_time,
      end_time: dto.end_time,
    };
    this.applyTimelessStart(product, times);
    if (!times.start_time || !times.end_time) {
      throw new BadRequestException('Elige la hora de inicio y de fin.');
    }
    return { ...dto, start_time: times.start_time, end_time: times.end_time };
  }

  async reschedule(id: number, dto: RescheduleBookingDto) {
    const booking = await this.findOne(id);
    await this.assertReschedulableBooking(booking, dto.date);
    // QUI-966: a booking is not moved to a day before the store's today.
    await this.assertNotBeforeStoreToday(booking.store_id, dto.date);

    // Solo se pueden reprogramar reservas pendientes o confirmadas
    if (
      booking.status !== booking_status_enum.pending &&
      booking.status !== booking_status_enum.confirmed
    ) {
      throw new BadRequestException(
        `No se puede reprogramar una reserva en estado "${booking.status}"`,
      );
    }

    // Gate de política: si la tienda deshabilitó el reagendamiento directo,
    // enrutar a la ruta de aprobación y abortar acá.
    const allowDirect = await this.resolveAllowDirectReschedule(
      booking.store_id,
    );
    if (!allowDirect) {
      // Importante: NO mutar `bookings` en este branch. Sólo creamos la
      // solicitud y emitimos el evento. El booking-detail-modal del admin
      // mostrará el banner "Solicitud de reagenda pendiente".
      const newRequest = await this.requestReschedule(booking, dto, {
        requestedByCustomerId: booking.customer_id,
      });

      return this.findOne(id); // re-leer para devolver el booking SIN cambios
      // `newRequest` se ignora acá a propósito — el caller no necesita el
      // id de la solicitud; el ecommerce frontend va a recibir la 202 +
      // un header `X-Reschedule-Request-Id` que el controller inyecta.
      // (Ver `ecommerce-reservations.controller.reschedule`.)
    }

    // --- Reschedule directo (ruta legacy preservada) --------------------
    return this.rescheduleDirectPath(id, booking, dto);
  }

  /**
   * Lógica interna del reagendamiento directo (1 click). Extraída de
   * `reschedule()` para que `requestReschedule` también pueda reutilizar
   * la validación de slot/overlap sin duplicarla.
   */
  private async rescheduleDirectPath(
    id: number,
    booking: Awaited<ReturnType<ReservationsService['findOne']>>,
    dto: RescheduleBookingDto,
  ) {
    // QUI-1361 — reabrir el pedido desde aquí no devolvería la deuda de un
    // crédito cancelado: se rechaza antes de mover la cita.
    if (dto.reopen_order === true && booking.order_id) {
      const linked = await this.prisma.orders.findUnique({
        where: { id: booking.order_id },
        select: { state: true, payment_form: true },
      });
      if (isCancelledCreditSale(linked)) {
        throw new VendixHttpException(
          ErrorCodes.ORD_CREDIT_REACTIVATE_REQUIRED_001,
          'El pedido de esta reserva es a crédito y está cancelado. La tienda debe reactivarlo antes de cambiar la fecha.',
        );
      }
    }
    // QUI-972: the reschedule may move the booking to another
    // professional (e.g. the current one has no schedule). Same
    // assignment validation as creation.
    if (dto.provider_id != null) {
      const providerAssignment =
        await this.prisma.provider_services.findFirst({
          where: {
            provider_id: dto.provider_id,
            product_id: booking.product_id,
          },
          include: { provider: { select: { id: true, is_active: true } } },
        });
      if (!providerAssignment || !providerAssignment.provider.is_active) {
        throw new BadRequestException(
          'El proveedor especificado no ofrece este servicio o no esta activo',
        );
      }
    }
    const targetProviderId = dto.provider_id ?? booking.provider_id ?? undefined;
    const product = await this.prisma.products.findFirst({
      where: { id: booking.product_id },
      select: { booking_mode: true, ...RESCHEDULE_DURATION_SELECT },
    });
    // QUI-1060 / QUI-1123 / Ticket A: a service or package of N days keeps its full N x 24 h from the new entry.
    const rescheduleLongEnd = product
      ? await this.rescheduleLongEnd(product, booking, dto.date, dto.start_time, dto.end_time)
      : null;
    if (rescheduleLongEnd?.fixed) dto.end_time = rescheduleLongEnd.endTime;
    const rescheduleEndDate =
      rescheduleLongEnd?.endDate ?? bookingEndDateFor(dto.date.slice(0, 10), dto.start_time, dto.end_time);

    // Validar disponibilidad del nuevo slot (excluyendo la reserva actual)
    const isAvailable = await this.availabilityService.isSlotAvailable(
      booking.product_id,
      dto.date,
      dto.start_time,
      dto.end_time,
      targetProviderId,
      booking.id,
      rescheduleEndDate,
    );

    if (!isAvailable) {
      throw new ConflictException(
        'El nuevo horario solicitado no está disponible',
      );
    }

    // Validar que no haya superposicion para el cliente
    await this.availabilityService.validateNoOverlapForCustomer(
      booking.customer_id,
      dto.date,
      dto.start_time,
      dto.end_time,
      booking.id,
    );

    if (product?.requires_station && !this.allocationCoordinator) {
      throw new VendixHttpException(ErrorCodes.STATION_012);
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      if (product?.requires_station) {
        await this.allocationCoordinator!.releaseBooking(tx, booking.store_id, id, 'cancelled');
      }
      const saved = await tx.bookings.update({
        where: { id },
        data: {
          date: new Date(dto.date),
          start_time: dto.start_time,
          end_time: dto.end_time,
          end_date: rescheduleEndDate ? new Date(rescheduleEndDate) : null,
          is_open_ended: false,
          ...(dto.provider_id != null ? { provider_id: dto.provider_id } : {}),
          updated_at: new Date(),
        },
        include: this.BOOKING_INCLUDE,
      });
      await this.restoreReminders(tx, { id, store_id: booking.store_id });
      if (product?.requires_station) {
        const oldAllocation = await tx.service_allocations.findFirst({
          where: { store_id: booking.store_id, booking_id: id, state: 'cancelled' },
          select: { station_id: true, provider_id: true },
          orderBy: { id: 'desc' },
        });
        await this.allocationCoordinator!.allocateBooking(tx, {
          storeId: booking.store_id,
          bookingId: id,
          productId: booking.product_id,
          productVariantId: booking.product_variant_id,
          stationId: dto.station_id ?? oldAllocation?.station_id,
          providerId: targetProviderId ?? oldAllocation?.provider_id,
          date: dto.date,
          startTime: dto.start_time,
          endTime: dto.end_time,
          endDate: rescheduleEndDate,
          excludeBookingId: id,
        });
      }
      return this.mapBooking(saved);
    });
    this.announceBookingTable(booking);

    // Side-effect opcional: si el cliente lo pide (`reopen_order=true` desde
    // ecommerce) y el pedido asociado está cancelado, lo reactivamos a
    // `processing` (el cliente ya pagó y tiene booking, es el estado
    // correcto post-pago según VALID_TRANSITIONS del OrderFlowService).
    // Sin esto, el reschedule mueve la cita pero el pedido se queda
    // diciendo "Cancelado" — UX rota. El default `false` preserva el
    // comportamiento histórico del admin flow (no toca orders).
    if (dto.reopen_order === true && updated.order_id) {
      const order = await this.prisma.orders.findUnique({
        where: { id: updated.order_id },
        select: {
          id: true,
          state: true,
          store_id: true,
          order_number: true,
          stores: { select: { organization_id: true } },
        },
      });
      if (order && order.state === 'cancelled') {
        await this.prisma.orders.update({
          where: { id: order.id },
          data: { state: 'processing', updated_at: new Date() },
        });
        await this.orderHistory.record(this.prisma, {
          orderId: order.id,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id ?? undefined,
          type: 'state_changed',
          fromState: 'cancelled',
          toState: 'processing',
        });
        this.eventEmitter.emit('order.status_changed', {
          store_id: order.store_id,
          order_id: order.id,
          order_number: order.order_number,
          old_state: 'cancelled',
          new_state: 'processing',
        });
      }
    }

    this.eventEmitter.emit('booking.rescheduled', {
      store_id: updated.store_id,
      booking_id: updated.id,
      booking_number: updated.booking_number,
      new_date: dto.date,
      new_start_time: dto.start_time,
      new_end_time: dto.end_time,
    });

    return updated;
  }

  /**
   * Crea una solicitud de reagendamiento pendiente. NO muta `bookings`.
   * Valida la disponibilidad del slot solicitado antes de crear la fila
   * (un slot ya ocupado no debería siquiera generar una solicitud).
   *
   * Devuelve la fila creada para que el controller adjunte el id en un
   * header (`X-Reschedule-Request-Id`) y el frontend del ecommerce pueda
   * mostrar "Pendiente de aprobación" en la tarjeta del booking.
   */
  async requestReschedule(
    booking: Awaited<ReturnType<ReservationsService['findOne']>>,
    dto: { date: string; start_time: string; end_time: string; reason?: string },
    ctx: {
      requestedByUserId?: number;
      requestedByCustomerId?: number;
    },
  ) {
    await this.assertReschedulableBooking(booking, dto.date);
    // QUI-966: a reschedule request cannot ask for a day before the store's today.
    await this.assertNotBeforeStoreToday(booking.store_id, dto.date);
    // Si ya existe una solicitud PENDING para esta reserva, no dejamos
    // crear otra — el cliente debe cancelar la anterior primero.
    const existing = await this.prisma.booking_reschedule_requests.findFirst({
      where: { booking_id: booking.id, status: 'pending' },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        `Ya existe una solicitud de reagendamiento pendiente (#${existing.id}). Cancélala antes de pedir otra.`,
      );
    }

    // Misma validación de slot que el reschedule directo, para que la
    // solicitud NO se cree sobre un slot ya ocupado. Si el admin
    // aprueba después y algo cambió, la approval vuelve a chequear.
    // QUI-1123: a service of N days asks for its exact N x 24 h (end time included).
    const requestedEnd = await this.rescheduleEnd(booking, dto.date, dto.start_time, dto.end_time);
    const requestedEndTime = requestedEnd.endTime;
    const requestedEndDate = requestedEnd.endDate;
    const isAvailable = await this.availabilityService.isSlotAvailable(
      booking.product_id,
      dto.date,
      dto.start_time,
      requestedEndTime,
      booking.provider_id ?? undefined,
      booking.id,
      requestedEndDate,
    );
    if (!isAvailable) {
      throw new ConflictException(
        'El horario solicitado no está disponible',
      );
    }
    await this.availabilityService.validateNoOverlapForCustomer(
      booking.customer_id,
      dto.date,
      dto.start_time,
      requestedEndTime,
      booking.id,
    );

    const created = await this.prisma.booking_reschedule_requests.create({
      data: {
        store_id: booking.store_id,
        booking_id: booking.id,
        requested_date: new Date(dto.date),
        requested_start_time: dto.start_time,
        requested_end_time: requestedEndTime,
        requested_by_user_id: ctx.requestedByUserId ?? null,
        requested_by_customer_id: ctx.requestedByCustomerId ?? null,
        reason: dto.reason ?? null,
        status: 'pending',
      },
    });

    this.eventEmitter.emit('booking.reschedule_requested', {
      store_id: booking.store_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      request_id: created.id,
      requested_date: dto.date,
      requested_start_time: dto.start_time,
      requested_end_time: requestedEndTime,
      requested_by_customer_id: ctx.requestedByCustomerId ?? null,
      customer_name: `${booking.customer?.first_name ?? ''} ${booking.customer?.last_name ?? ''}`.trim(),
      service_name: booking.product?.name ?? '',
      reason: dto.reason ?? null,
    });

    return created;
  }

  /**
   * Aprueba una solicitud de reagendamiento pendiente. Aplica el cambio
   * sobre `bookings` (mueve la reserva al slot solicitado) y marca la
   * solicitud como `approved`.
   */
  async approveRescheduleRequest(
    requestId: number,
    ctx: { decidedByUserId: number; decisionReason?: string },
  ) {
    const request = await this.prisma.booking_reschedule_requests.findUnique({
      where: { id: requestId },
    });
    if (!request) {
      throw new NotFoundException(`Solicitud ${requestId} no encontrada`);
    }
    if (request.status !== 'pending') {
      throw new BadRequestException(
        `La solicitud ya está en estado "${request.status}"`,
      );
    }

    const booking = await this.findOne(request.booking_id);
    // QUI-966: a cancelled, completed or no-show booking is not moved by an old request.
    if (
      booking.status !== booking_status_enum.pending &&
      booking.status !== booking_status_enum.confirmed
    ) {
      const statusLabel = BOOKING_STATUS_LABELS[booking.status] ?? booking.status;
      // The request can never apply anymore: close it so it leaves the pending queue. Only while
      // still pending (P3-2): a decision taken at the same time by someone else is not overwritten.
      await this.prisma.booking_reschedule_requests.updateMany({
        where: { id: requestId, status: 'pending' },
        data: {
          status: 'cancelled',
          decided_by_user_id: ctx.decidedByUserId,
          decided_at: new Date(),
          decision_reason: `La reserva está en estado «${statusLabel}»`,
        },
      });
      throw new BadRequestException(
        `No se puede aprobar la reprogramación de una reserva en estado «${statusLabel}»`,
      );
    }
    // QUI-966: a request whose day already passed in the store is not applied late.
    await this.assertNotBeforeStoreToday(booking.store_id, this.formatDateOnly(request.requested_date));

    // Re-validar slot al momento de aprobar (entre la solicitud y la
    // aprobación algo pudo haber sido ocupado por otro canal).
    // QUI-1123: a service of N days keeps its exact N x 24 h; the end time of the
    // request is normalized too (a request saved before the fix may carry another one).
    const approvedEnd = await this.rescheduleEnd(
      booking,
      this.formatDateOnly(request.requested_date),
      request.requested_start_time,
      request.requested_end_time,
    );
    const approvedEndDate = approvedEnd.endDate;
    const approvedEndTime = approvedEnd.endTime;
    const isAvailable = await this.availabilityService.isSlotAvailable(
      booking.product_id,
      this.formatDateOnly(request.requested_date),
      request.requested_start_time,
      approvedEndTime,
      booking.provider_id ?? undefined,
      booking.id,
      approvedEndDate,
    );
    if (!isAvailable) {
      throw new ConflictException(
        'El horario solicitado ya no está disponible; rechaza la solicitud y pide al cliente elegir otro slot',
      );
    }

    const product = await this.prisma.products.findFirst({ where: { id: booking.product_id }, select: { requires_station: true } });
    if (product?.requires_station && !this.allocationCoordinator) throw new VendixHttpException(ErrorCodes.STATION_012);
    const updated = await this.prisma.$transaction(async (tx) => {
      if (product?.requires_station) await this.allocationCoordinator!.releaseBooking(tx, booking.store_id, booking.id, 'cancelled');
      const saved = await tx.bookings.update({
        where: { id: booking.id },
        data: { date: request.requested_date, start_time: request.requested_start_time, end_time: approvedEndTime, end_date: approvedEndDate ? new Date(approvedEndDate) : null, is_open_ended: false, updated_at: new Date() },
        include: this.BOOKING_INCLUDE,
      });
      await this.restoreReminders(tx, booking);
      if (product?.requires_station) {
        const previous = await tx.service_allocations.findFirst({ where: { store_id: booking.store_id, booking_id: booking.id, state: 'cancelled' }, orderBy: { id: 'desc' }, select: { station_id: true, provider_id: true } });
        await this.allocationCoordinator!.allocateBooking(tx, {
          storeId: booking.store_id, bookingId: booking.id, productId: booking.product_id,
          productVariantId: booking.product_variant_id, stationId: previous?.station_id,
          providerId: booking.provider_id ?? previous?.provider_id, date: this.formatDateOnly(request.requested_date),
          startTime: request.requested_start_time, endTime: approvedEndTime, endDate: approvedEndDate,
          excludeBookingId: booking.id,
        });
      }
      // QUI-966 (P3-2): approve only a request still pending; if someone decided it at the same
      // time, roll the move back instead of overwriting that decision.
      const { count } = await tx.booking_reschedule_requests.updateMany({
        where: { id: requestId, status: 'pending' },
        data: { status: 'approved', decided_by_user_id: ctx.decidedByUserId, decided_at: new Date(), decision_reason: ctx.decisionReason ?? null },
      });
      if (count !== 1) {
        throw new ConflictException('Otra persona ya decidió esta solicitud de reprogramación. Actualiza la lista.');
      }
      return this.mapBooking(saved);
    });
    this.announceBookingTable(booking);

    this.eventEmitter.emit('booking.rescheduled', {
      store_id: updated.store_id,
      booking_id: updated.id,
      booking_number: updated.booking_number,
      new_date: this.formatDateOnly(request.requested_date),
      new_start_time: request.requested_start_time,
      new_end_time: approvedEndTime,
      // The customer gets «Reprogramación aprobada»: not a second notice.
      via_request: true,
    });

    this.eventEmitter.emit('booking.reschedule_approved', {
      store_id: updated.store_id,
      booking_id: updated.id,
      booking_number: updated.booking_number,
      request_id: requestId,
      new_date: this.formatDateOnly(request.requested_date),
      new_start_time: request.requested_start_time,
      new_end_time: approvedEndTime,
      customer_id: booking.customer_id,
      decision_reason: ctx.decisionReason ?? null,
      // Appointment redesign phase 2 — propagated so the notifications
      // listener can send the email "From" this specific admin/staff
      // (instead of the generic store owner), so the customer sees the
      // real human who decided.
      decided_by_user_id: ctx.decidedByUserId,
    });

    return updated;
  }

  /**
   * Rechaza una solicitud de reagendamiento pendiente. NO muta `bookings`.
   */
  async rejectRescheduleRequest(
    requestId: number,
    ctx: { decidedByUserId: number; decisionReason: string },
  ) {
    if (!ctx.decisionReason || ctx.decisionReason.trim().length === 0) {
      throw new BadRequestException(
        'Debes proporcionar una razón para rechazar la solicitud',
      );
    }

    const request = await this.prisma.booking_reschedule_requests.findUnique({
      where: { id: requestId },
    });
    if (!request) {
      throw new NotFoundException(`Solicitud ${requestId} no encontrada`);
    }
    if (request.status !== 'pending') {
      throw new BadRequestException(
        `La solicitud ya está en estado "${request.status}"`,
      );
    }

    const booking = await this.findOne(request.booking_id);

    await this.prisma.booking_reschedule_requests.update({
      where: { id: requestId },
      data: {
        status: 'rejected',
        decided_by_user_id: ctx.decidedByUserId,
        decided_at: new Date(),
        decision_reason: ctx.decisionReason,
      },
    });

    this.eventEmitter.emit('booking.reschedule_rejected', {
      store_id: request.store_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      request_id: requestId,
      customer_id: booking.customer_id,
      decision_reason: ctx.decisionReason,
      // Appointment redesign phase 2 — see comment on approved event.
      decided_by_user_id: ctx.decidedByUserId,
    });

    return this.findOne(booking.id);
  }

  /**
   * Cancela una solicitud pendiente (cliente la retira, o admin la retira).
   */
  async cancelRescheduleRequest(
    requestId: number,
    ctx: { cancelledByUserId?: number },
  ) {
    const request = await this.prisma.booking_reschedule_requests.findUnique({
      where: { id: requestId },
    });
    if (!request) {
      throw new NotFoundException(`Solicitud ${requestId} no encontrada`);
    }
    if (request.status !== 'pending') {
      throw new BadRequestException(
        `La solicitud ya está en estado "${request.status}"`,
      );
    }

    await this.prisma.booking_reschedule_requests.update({
      where: { id: requestId },
      data: {
        status: 'cancelled',
        decided_at: new Date(),
        // Reusamos decided_by_user_id para registrar QUIÉN canceló (admin
        // o el customer via ecommerce). El customer cancel desde el
        // ecommerce path no setea decided_by_user_id — el audit queda
        // en el log de la propia request.
        decided_by_user_id: ctx.cancelledByUserId ?? null,
      },
    });

    const booking = await this.findOne(request.booking_id);
    this.eventEmitter.emit('booking.reschedule_cancelled', {
      store_id: request.store_id,
      booking_id: booking.id,
      booking_number: booking.booking_number,
      request_id: requestId,
      customer_id: booking.customer_id,
      cancelled_by_user_id: ctx.cancelledByUserId ?? null,
    });

    return this.findOne(booking.id);
  }

  /**
   * Lectura agente (O-51): solicitudes de reagendamiento de la tienda con la
   * reserva y los actores hidratados. Espejo del `findMany` del controller
   * (`listRescheduleRequests`), movido al service para que la tool no toque
   * Prisma directo (patrón T1). `storeId` explícito: fail-closed si falta.
   */
  async listRescheduleRequestsForAgent(storeId: number, status?: string) {
    const where: any = { store_id: storeId };
    if (status && status !== 'all') {
      where.status = status;
    }
    return this.prisma.booking_reschedule_requests.findMany({
      where,
      orderBy: { requested_at: 'desc' },
      take: 200,
      include: {
        booking: {
          select: {
            id: true,
            booking_number: true,
            date: true,
            start_time: true,
            end_time: true,
            customer: {
              select: {
                id: true,
                first_name: true,
                last_name: true,
                email: true,
                phone: true,
              },
            },
            product: { select: { id: true, name: true } },
            provider: { select: { id: true, display_name: true } },
          },
        },
        requested_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
        decided_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
      },
    });
  }

  /**
   * Lectura agente (O-51): UNA solicitud por id, acotada a la tienda. El
   * preview de approve/reject la usa para nombrar la reserva y el slot
   * solicitado; `null` cuando no existe o es de otra tienda.
   */
  async getRescheduleRequestForAgent(storeId: number, requestId: number) {
    return this.prisma.booking_reschedule_requests.findFirst({
      where: { id: requestId, store_id: storeId },
      include: {
        booking: {
          select: {
            id: true,
            booking_number: true,
            date: true,
            start_time: true,
            end_time: true,
            status: true,
            customer: {
              select: {
                id: true,
                first_name: true,
                last_name: true,
                email: true,
                phone: true,
              },
            },
            product: { select: { id: true, name: true } },
            provider: { select: { id: true, display_name: true } },
          },
        },
      },
    });
  }

  /**
   * Resuelve el flag `settings.reservations.allow_direct_reschedule`
   * para la tienda dueña de la reserva. Default `true` (comportamiento
   * legacy: reagendar = 1 click).
   *
   * Patrón defensivo, mismo que `AvailabilityService.getStoreWorkingDays`:
   * la columna `settings` es JSON sin schema enforcement, así que
   * toleramos valores faltantes / mal-tipos / fila inexistente.
   */
  private async resolveAllowDirectReschedule(
    storeId: number,
  ): Promise<boolean> {
    const DEFAULT_ALLOW_DIRECT_RESCHEDULE = true;

    const settingsRow = await this.prisma.store_settings.findUnique({
      where: { store_id: storeId },
      select: { settings: true },
    });

    const raw = (settingsRow?.settings as any)?.reservations
      ?.allow_direct_reschedule;
    if (typeof raw === 'boolean') return raw;
    return DEFAULT_ALLOW_DIRECT_RESCHEDULE;
  }

  /** Helper local: convierte `Date | string` a `YYYY-MM-DD`. */
  private formatDateOnly(value: Date | string): string {
    if (typeof value === 'string') return value.split('T')[0];
    return value.toISOString().split('T')[0];
  }

  /**
   * S20: "today" is the store's local civil day. `bookings.date` is date-only
   * (UTC midnight), so the local date string is parsed as a UTC midnight.
   */
  private async storeDayStart(): Promise<{ todayStart: Date }> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new BadRequestException('No se encontro contexto de tienda');
    }
    const tz = await resolveStoreTimezone(this.prisma, store_id);
    const localDate = localDateString(new Date(), tz);
    return { todayStart: new Date(`${localDate}T00:00:00Z`) };
  }

  /**
   * Obtiene estadisticas de reservas
   *
   * "Today" is the store's local day (`storeDayStart`), expressed as the UTC
   * midnight `bookings.date` (`@db.Date`) stores. Taking the UTC date of
   * "now" showed tomorrow after 19:00 in Bogotá (S20).
   */
  async getStats() {
    const { todayStart } = await this.storeDayStart();
    const todayEnd = new Date(todayStart);
    todayEnd.setUTCDate(todayEnd.getUTCDate() + 1);

    const thirtyDaysAgo = new Date(todayStart);
    thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);

    const [
      today_count,
      pending_count,
      confirmed_count,
      total_last_30,
      cancelled_last_30,
      no_show_last_30,
    ] = await Promise.all([
      this.prisma.bookings.count({
        where: { date: { gte: todayStart, lt: todayEnd } },
      }),
      this.prisma.bookings.count({
        where: { status: booking_status_enum.pending },
      }),
      this.prisma.bookings.count({
        where: { status: booking_status_enum.confirmed },
      }),
      this.prisma.bookings.count({
        where: { created_at: { gte: thirtyDaysAgo } },
      }),
      this.prisma.bookings.count({
        where: {
          status: booking_status_enum.cancelled,
          created_at: { gte: thirtyDaysAgo },
        },
      }),
      this.prisma.bookings.count({
        where: {
          status: booking_status_enum.no_show,
          created_at: { gte: thirtyDaysAgo },
        },
      }),
    ]);

    const cancellation_rate =
      total_last_30 > 0
        ? Math.round((cancelled_last_30 / total_last_30) * 10000) / 100
        : 0;

    const no_show_rate =
      total_last_30 > 0
        ? Math.round((no_show_last_30 / total_last_30) * 10000) / 100
        : 0;

    return {
      today_count,
      pending_count,
      confirmed_count,
      cancellation_rate,
      no_show_rate,
    };
  }

  /**
   * Obtiene las reservas de hoy ordenadas por hora de inicio
   *
   * The store's local day as the UTC-midnight range of `bookings.date`
   * (see getStats()).
   */
  async getToday() {
    const { todayStart } = await this.storeDayStart();
    const todayEnd = new Date(todayStart);
    todayEnd.setUTCDate(todayEnd.getUTCDate() + 1);

    const bookings = await this.prisma.bookings.findMany({
      where: {
        date: { gte: todayStart, lt: todayEnd },
      },
      orderBy: { start_time: 'asc' },
      include: this.BOOKING_INCLUDE,
    });
    return await this.mapBookings(bookings);
  }

  /**
   * Obtiene reservas agrupadas por fecha para vista de calendario
   */
  async getCalendar(query: CalendarQueryDto) {
    const range = { gte: new Date(query.date_from), lte: new Date(query.date_to) };
    // S21 / A14: an overnight booking also shows on the day it ends, so it is
    // fetched when either its start day or its end day is inside the range.
    // QUI-1060: a multi-day booking (plan) that covers the whole range is fetched too.
    const where: any = {
      OR: [{ date: range }, { end_date: range }, { date: { lt: range.gte }, end_date: { gt: range.lte } }],
    };

    if (query.product_id) where.product_id = query.product_id;
    if (query.status) where.status = query.status;

    const bookings = await this.mapBookings(
      await this.prisma.bookings.findMany({
        where,
        include: this.BOOKING_INCLUDE,
        orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
      }),
    );

    // Group by date string
    const grouped: Record<string, any[]> = {};
    const dayKey = (value: unknown) =>
      value instanceof Date ? value.toISOString().split('T')[0] : String(value).split('T')[0];
    const fromKey = dayKey(range.gte);
    const toKey = dayKey(range.lte);
    const inRange = (key: string) => key >= fromKey && key <= toKey;
    for (const booking of bookings) {
      const dateKey = dayKey(booking.date);
      const endKey = (booking as any).end_date ? dayKey((booking as any).end_date) : dateKey;
      // Every day the booking covers inside the range (start day, middle days of a
      // multi-day plan and end day). A same-day or overnight booking keeps 1-2 days.
      let key = dateKey < fromKey ? fromKey : dateKey;
      const last = endKey > toKey ? toKey : endKey;
      for (let guard = 0; key <= last && guard < 400; guard++) {
        if (!grouped[key]) grouped[key] = [];
        grouped[key].push(booking);
        key = addDaysToDateString(key, 1);
      }
    }

    return grouped;
  }

  async checkIn(id: number, source: 'customer' | 'staff') {
    const booking = await this.prisma.bookings.findUnique({
      where: { id },
      include: {
        customer: { select: SAFE_USER_SELECT },
        product: true,
        provider: true,
      },
    });

    if (!booking) throw new NotFoundException('Booking not found');

    // Staff arrival is a service/hospitality action whatever the entry point
    // (agenda, Consultas, Vexi). Customer self check-in from the online store
    // («Ya llegué») is not gated.
    if (source === 'staff') await this.assertArrivalIndustry(booking.store_id);

    // The appointment redesign accepts check-in from either 'confirmed' or
    // 'arriving' so staff can correct/refresh the timestamp without having to
    // walk the booking back to 'confirmed' first. Anything else (pending,
    // in_progress, completed, cancelled, no_show) is rejected.
    if (!['confirmed', 'arriving'].includes(booking.status as string)) {
      throw new BadRequestException(
        'Solo bookings confirmados o en arriving pueden hacer check-in',
      );
    }

    // Idempotency: if the customer already checked in, return the booking
    // untouched instead of throwing. Staff-driven check-ins (POS button) can
    // re-write the timestamp if they had to reset the queue position.
    if (booking.checked_in_at && source === 'customer') {
      this.logger.log(
        `checkIn idempotente (cliente duplicó): booking ${id} ya marcado a las ${booking.checked_in_at.toISOString()}`,
      );
      return booking;
    }

    const now = new Date();
    const targetStatus: booking_status_enum =
      booking.status === 'confirmed' ? 'arriving' : (booking.status as booking_status_enum);

    const updated = await this.prisma.bookings.update({
      where: { id },
      data: {
        checked_in_at: booking.checked_in_at ?? now,
        arrival_at: booking.arrival_at ?? now,
        status: targetStatus,
        updated_at: now,
      },
    });

    this.announceBookingTable(updated);

    this.eventEmitter.emit('booking.checked_in', {
      store_id: updated.store_id,
      booking_id: updated.id,
      booking_number: booking.booking_number,
      customer_name: `${booking.customer?.first_name} ${booking.customer?.last_name}`,
      service_name: booking.product?.name,
      provider_id: booking.provider_id,
      source,
    });

    // Only emit 'booking.arrival_recorded' when this call actually set a new
    // arrival_at (i.e. the booking wasn't already in the queue). Idempotent
    // re-marks from staff or duplicate customer check-ins would otherwise
    // churn the queue recalculation for no benefit.
    if (!booking.arrival_at) {
      const isoDay = booking.date instanceof Date
        ? booking.date.toISOString().split('T')[0]
        : String(booking.date).split('T')[0];
      this.eventEmitter.emit('booking.arrival_recorded', {
        store_id: updated.store_id,
        booking_id: updated.id,
        date: isoDay,
      });
    }

    this.logger.log(`Check-in registrado para booking ${id} por ${source}`);
    return updated;
  }

  /**
   * Explicit transition `confirmed → arriving`. Used by staff from the queue
   * panel when they want to flag a customer as "on site" without going through
   * the customer-facing checkIn flow (e.g. the customer checked in at the
   * front desk instead of via the ecommerce link).
   */
  async markArriving(id: number) {
    const booking = await this.findOne(id);
    await this.assertArrivalIndustry(booking.store_id);
    return this.transition(id, 'arriving');
  }

  /**
   * Staff arrival (check-in / mark-arriving) only exists in stores with the
   * `service` (attention queue) or `hospitality` (hotel check-in) industry:
   * any other store gets 403 BOOKING_ARRIVAL_INDUSTRY_001.
   */
  private async assertArrivalIndustry(storeId: number): Promise<void> {
    const store = await this.prisma.stores.findFirst({
      where: { id: storeId },
      select: { industries: true },
    });
    if (store && storeSupportsBookingArrival(store.industries)) return;
    throw new VendixHttpException(ErrorCodes.BOOKING_ARRIVAL_INDUSTRY_001, undefined, {
      store_id: storeId,
      industries: store?.industries ?? [],
    });
  }

  /**
   * Explicit transition `arriving → attending`. Used by staff from the queue
   * panel to flag "this customer is next, call them up to the chair".
   */
  async markAttending(id: number) {
    return this.transition(id, 'attending');
  }

  // --- Helpers privados ---

  /**
   * Ejecuta una transicion de estado validando la maquina de estados
   */
  private async transition(id: number, targetStatus: string, extraData?: { provider_id: number }) {
    const booking = await this.findOne(id);
    const allowed = this.VALID_TRANSITIONS[booking.status] || [];

    if (!allowed.includes(targetStatus)) {
      throw new BadRequestException(
        `No se puede cambiar de "${booking.status}" a "${targetStatus}"`,
      );
    }

    // QUI-1167: a booking without a service is always a station booking.
    const product = await this.stationFlagsOf(booking.product_id);
    if (product?.requires_station && !this.allocationCoordinator) {
      throw new VendixHttpException(ErrorCodes.STATION_012);
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      // QUI-1060: claim the transition with a conditional update on the status read
      // above. A concurrent change (another cancel, the confirmation link, the
      // auto-cancel job) makes this a no-op, so plan seats are given back only once.
      const claim = await tx.bookings.updateMany({
        where: { id, status: booking.status as booking_status_enum },
        data: { status: targetStatus as booking_status_enum, updated_at: new Date(), ...extraData },
      });
      if (claim.count !== 1) {
        throw new ConflictException('La reserva cambió de estado mientras se procesaba. Recarga e intenta de nuevo.');
      }
      if (targetStatus === 'cancelled') {
        await releasePlanSeatsForBookingInTx(tx, id);
      }
      if (product?.requires_station && ['cancelled', 'no_show', 'completed'].includes(targetStatus)) {
        await this.allocationCoordinator!.releaseBooking(tx, booking.store_id, id, targetStatus === 'cancelled' ? 'cancelled' : 'released');
      }
      if (product?.requires_station && targetStatus === 'confirmed') {
        // Same mechanism as confirmHold: a held allocation must not stay
        // held (and expire) once the booking is confirmed.
        const held = await tx.service_allocations.findFirst({
          where: { store_id: booking.store_id, booking_id: id, state: 'held' },
          select: { id: true, expires_at: true },
        });
        if (held) {
          if (held.expires_at && held.expires_at <= new Date()) throw new VendixHttpException(ErrorCodes.STATION_011);
          await tx.service_allocations.update({ where: { id: held.id }, data: { state: 'confirmed', expires_at: null, updated_at: new Date() } });
        }
        // A hold waiting for its deposit is confirmed by hand by the administrator (not expired yet).
        if (this.reservationDeposits) {
          await tx.service_allocations.updateMany({
            where: { store_id: booking.store_id, booking_id: id, state: 'payment_pending', expires_at: { gt: new Date() } },
            data: { state: 'confirmed', expires_at: null, updated_at: new Date() },
          });
        }
      }
      return this.mapBooking(await tx.bookings.findUniqueOrThrow({
        where: { id },
        include: this.BOOKING_INCLUDE,
      }));
    });

    this.announceBookingTable(booking);

    // Quien estaba en la cola y cambia a cualquier estado que la abandona
    // (atención, en curso, cancelada, no-show) deja de ocupar una posición: hay
    // que recalcular y avisar al nuevo primero. Antes solo lo hacía el check-in.
    if (booking.status === 'arriving' && targetStatus !== 'arriving' && updated?.date) {
      const isoDay = updated.date instanceof Date
        ? updated.date.toISOString().split('T')[0]
        : String(updated.date).split('T')[0];
      this.eventEmitter.emit('booking.arrival_recorded', {
        store_id: updated.store_id,
        booking_id: updated.id,
        date: isoDay,
      });
    }
    // S2 (una sola cuenta): the order of a station booking paid in full waits for the visit to be invoiced; a
    // booking completed without opening its station invoices it now (no-op while a balance is owed).
    // The deposit paid on that order is recognized first: never invoiced while still held and refundable.
    if (targetStatus === 'completed' && product?.requires_station && this.rentalPrepay) {
      const deposit: { recognized: boolean; deposit_order_id?: number } = this.reservationDeposits
        ? await this.reservationDeposits.recognizeOnCompletion(booking.store_id, id)
        : { recognized: true };
      if (deposit.recognized) await this.rentalPrepay.invoiceBookingOrderAfterVisit(booking.store_id, id);
      // El anticipo recibido por el personal pagó la orden: con ella la pantalla saca el ticket.
      if (deposit.deposit_order_id) return { ...updated, deposit_order_id: deposit.deposit_order_id };
    }

    return updated;
  }

  async deleteBooking(id: number) {
    const booking = await this.findOne(id);
    if (booking.status !== 'pending') throw new BadRequestException('Solo se pueden eliminar reservas en estado pendiente');
    const product = await this.stationFlagsOf(booking.product_id);
    if (product?.requires_station && !this.allocationCoordinator) throw new VendixHttpException(ErrorCodes.STATION_012);
    await this.prisma.$transaction(async (tx) => {
      // QUI-1060: only the transaction that still finds the booking pending removes it
      // and gives its plan seats back; a concurrent cancel or delete changes nothing.
      const claim = await tx.bookings.updateMany({
        where: { id, status: booking_status_enum.pending },
        data: { status: booking_status_enum.cancelled, expires_at: null, updated_at: new Date() },
      });
      if (claim.count !== 1) throw new BadRequestException('Solo se pueden eliminar reservas en estado pendiente');
      if (product?.requires_station) {
        await this.allocationCoordinator!.releaseBooking(tx, booking.store_id, id, 'cancelled');
      } else {
        // QUI-1060: the seats go back before the row (and its departure link) disappears.
        await releasePlanSeatsForBookingInTx(tx, id);
        await tx.bookings.delete({ where: { id } });
      }
    });
    this.announceBookingTable(booking);
  }

  /**
   * QUI-1167: whether a booking holds a station. A booking without a service (product_id null) only
   * exists on a station marked `service_optional`, so it is always a station booking.
   */
  private async stationFlagsOf(productId: number | null | undefined): Promise<{ requires_station: boolean | null } | null> {
    if (productId === null) return { requires_station: true };
    return this.prisma.products.findFirst({ where: { id: productId }, select: { requires_station: true } });
  }

  /**
   * Genera un numero de reserva unico: BKG-YYYYMMDD-XXXX
   */
  private async generateBookingNumber(
    store_id: number,
    date: string,
  ): Promise<string> {
    const targetDate = new Date(date);
    const year = targetDate.getUTCFullYear().toString();
    const month = (targetDate.getUTCMonth() + 1).toString().padStart(2, '0');
    const day = targetDate.getUTCDate().toString().padStart(2, '0');
    const prefix = `BKG-${year}${month}${day}-`;

    const lastBooking = await this.prisma.bookings.findFirst({
      where: {
        store_id,
        booking_number: { startsWith: prefix },
      },
      orderBy: { booking_number: 'desc' },
    });

    let sequence = 1;
    if (lastBooking) {
      const lastSequence = parseInt(lastBooking.booking_number.slice(-4));
      sequence = lastSequence + 1;
    }

    return `${prefix}${sequence.toString().padStart(4, '0')}`;
  }
}
