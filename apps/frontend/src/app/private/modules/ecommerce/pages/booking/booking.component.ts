import {
  Component,
  OnInit,
  DestroyRef,
  signal,
  computed,
  inject,
  ChangeDetectionStrategy,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { EMPTY, of } from 'rxjs';
import { catchError, distinctUntilChanged, map, switchMap } from 'rxjs/operators';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';

import {
  EcommerceBookingService,
  AvailabilitySlot,
  RentalQuote,
} from '../../services/ecommerce-booking.service';
import {
  CatalogService,
  ProductDetail,
  ProductVariantDetail,
  PublicServicePlan,
} from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { StoreUiService } from '../../services/store-ui.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StepsLineComponent } from '../../../../../shared/components/steps-line/steps-line.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { toLocalDateString } from '../../../../../shared/utils/date.util';
import {
  endsOnLaterDayLabel,
  entryEndDate,
  freeEntryClockSlots,
} from '../../../../../shared/utils/schedule-window.util';
import {
  PlanQuote,
  isBookedPlan,
  planBookingFields,
  planPaxError,
  planPaxLimits,
  planPaxRangeText,
  toPaxCount,
} from '../../../../../shared/utils/plan-quote.util';
import { formatItineraryDate, formatPlanEnd } from '../../../../../shared/utils/plan-itinerary.util';
import { formatDurationUnit } from '../../../../../shared/utils/duration-unit.util';
import {
  bookingTimes,
  arrivalTimeLabel,
  formatArrivalTime,
  isDateOnlyBookingService,
} from '../../../store/reservations/utils/service-duration.util';
import { StationDepositLegendComponent } from '../../../../../shared/components/station-deposit-legend/station-deposit-legend.component';
import { stationDepositLegend } from '../../../../../shared/utils/station-deposit-legend.util';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';

import { BookingCalendarComponent } from '../../components/booking/booking-calendar/booking-calendar.component';
import {
  ProviderSelectorComponent,
  BookingProvider,
} from '../../components/booking/provider-selector/provider-selector.component';
import { SlotGridComponent, BookingSlot } from '../../components/booking/slot-grid/slot-grid.component';
import {
  ServiceLocationSelectorComponent,
  ServiceLocation,
} from '../../components/booking/service-location-selector/service-location-selector.component';

@Component({
  selector: 'app-booking',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterModule,
    StepsLineComponent,
    ButtonComponent,
    InputComponent,
    IconComponent,
    ServiceLocationSelectorComponent,
    CurrencyPipe,
    BookingCalendarComponent,
    ProviderSelectorComponent,
    SlotGridComponent,
    StationDepositLegendComponent,
  ],
  templateUrl: './booking.component.html',
  styleUrls: ['./booking.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BookingComponent implements OnInit {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private bookingService = inject(EcommerceBookingService);
  private catalogService = inject(CatalogService);
  private cartService = inject(CartService);
  private authFacade = inject(AuthFacade);
  private toast = inject(ToastService);
  private storeUiService = inject(StoreUiService);
  private tenantFacade = inject(TenantFacade);

  private destroyRef = inject(DestroyRef);

  constructor() {
    // QUI-1155 pulido: the entries of a free booking come from the server (store hours and the
    // variant duration, the same rule as the POS); the synthetic grid only backs a failed call.
    toObservable(
      computed(() => {
        const date = this.selectedDate();
        if (!date || !this.usesSyntheticSlots() || this.isDaysService()) return null;
        return `${this.productId()}|${date.split('T')[0]}|${this.selectedVariantId() ?? ''}`;
      }),
    )
      .pipe(
        distinctUntilChanged(),
        switchMap((key) => {
          this.freeBookingServerSlots.set(null);
          if (!key) {
            this.freeBookingSlotsLoading.set(false);
            return EMPTY;
          }
          const [productId, date, variantId] = key.split('|');
          this.freeBookingSlotsLoading.set(true);
          return this.bookingService
            .getAvailability(Number(productId), date, date, variantId ? Number(variantId) : undefined)
            .pipe(
              map((response: { data?: AvailabilitySlot[] } | AvailabilitySlot[]) => {
                const list = Array.isArray(response) ? response : response?.data;
                if (!Array.isArray(list)) return null;
                return list
                  .filter((slot) => String(slot.date ?? date).slice(0, 10) === date && !!slot.start_time)
                  // Ticket B (P2-1): a service with seats only offers the hours with a free seat.
                  .filter((slot) => slot.unlimited === true || slot.total_available == null || slot.total_available > 0)
                  .map((slot) => ({ time: slot.start_time, endTime: slot.end_time }));
              }),
              catchError(() => of(null)),
            );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((slots) => {
        this.freeBookingServerSlots.set(slots);
        this.freeBookingSlotsLoading.set(false);
      });

    // Quote once station, date and start time are chosen; switchMap drops stale calls.
    toObservable(
      computed(() => {
        const slot = this.selectedSlot();
        const date = this.selectedDate();
        const stationId = slot?.station_id;
        // QUI-1166: a slot that charges to reserve is quoted too, so the amount shows before paying.
        if (!(this.isStationRate() || this.chargesOnline()) || !slot || !date || !stationId) return null;
        const variantId = this.selectedVariantId();
        // QUI-1166 (P2-9): a plan is charged on its package price for the chosen group and event,
        // so the quote carries the same selection the hold sends.
        const plan = this.isPlan()
          ? `${toPaxCount(this.paxAdults())}:${toPaxCount(this.paxChildren())}:${this.departureId() ?? ''}`
          : '';
        return `${this.productId()}|${stationId}|${date.split('T')[0]}|${slot.start_time}|${variantId ?? ''}|${plan}`;
      }),
    )
      .pipe(
        distinctUntilChanged(),
        switchMap((key) => {
          this.rentalQuote.set(null);
          this.payFullRental.set(false);
          if (!key) {
            this.rentalQuoting.set(false);
            return EMPTY;
          }
          const [productId, stationId, date, startTime, variantId, plan] = key.split('|');
          const [adults, children, departure] = plan ? plan.split(':') : [];
          this.rentalQuoting.set(true);
          return this.bookingService
            .getRentalQuote(
              Number(productId),
              Number(stationId),
              date,
              startTime,
              variantId ? Number(variantId) : undefined,
              plan
                ? {
                    pax_adults: Number(adults),
                    pax_children: Number(children),
                    ...(departure ? { departure_id: Number(departure) } : {}),
                  }
                : undefined,
            )
            .pipe(catchError(() => of(null)));
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((quote) => {
        this.rentalQuote.set(quote);
        this.rentalQuoting.set(false);
      });

    // Plan quote: the server prices people + date (+ event); switchMap drops stale calls.
    toObservable(
      computed(() => {
        const date = this.selectedDate();
        if (!this.isPlan() || !date || this.paxError() !== null) return null;
        return [
          this.productId(),
          date.split('T')[0],
          toPaxCount(this.paxAdults()),
          toPaxCount(this.paxChildren()),
          this.departureId() ?? '',
          this.selectedVariantId() ?? '',
        ].join('|');
      }),
    )
      .pipe(
        distinctUntilChanged(),
        switchMap((key) => {
          this.planQuote.set(null);
          this.planQuoteError.set(null);
          if (!key) {
            this.planQuoting.set(false);
            return EMPTY;
          }
          const [productId, date, adults, children, departure, variant] = key.split('|');
          this.planQuoting.set(true);
          return this.catalogService
            .quotePlan(Number(productId), {
              date,
              pax_adults: Number(adults),
              pax_children: Number(children),
              ...(departure ? { departure_id: Number(departure) } : {}),
              ...(variant ? { product_variant_id: Number(variant) } : {}),
            })
            .pipe(
              catchError((err) => {
                this.planQuoteError.set(
                  extractApiErrorMessage(err) || 'No se pudo calcular el precio del plan.',
                );
                return of(null);
              }),
            );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((quote) => {
        this.planQuote.set(quote);
        this.planQuoting.set(false);
      });
  }

  // State
  currentStep = signal(0);
  loading = signal(true);
  submitting = signal(false);
  errorMessage = signal('');

  // Product
  product = signal<ProductDetail | null>(null);
  productId = signal<number>(0);

  // Variant selection
  readonly variants = signal<ProductVariantDetail[]>([]);
  readonly selectedVariantId = signal<number | null>(null);
  readonly selectedVariant = computed(() => {
    const id = this.selectedVariantId();
    if (!id) return null;
    return this.variants().find((v) => v.id === id) ?? null;
  });

  /** Minutes and unit of the chosen option; a variant overrides the product, a null unit reads as minutes. */
  private readonly durationSource = computed(() => {
    const variant = this.selectedVariant();
    const product = this.product();
    if (variant?.service_duration_minutes) {
      return { minutes: variant.service_duration_minutes, unit: variant.service_duration_unit ?? null };
    }
    return {
      minutes: product?.service_duration_minutes ?? null,
      unit: product?.service_duration_unit ?? null,
    };
  });
  readonly durationLabel = computed(() => {
    const { minutes, unit } = this.durationSource();
    return formatDurationUnit(minutes, unit);
  });

  /**
   * QUI-1090 F8 / P1-1: a service booked by date (one day or more, free booking, no
   * station) has no slots; the customer picks the start date only. With a provider or
   * a station the time step stays, as before (single rule: `isDateOnlyBookingService`).
   */
  readonly isDaysService = computed(() => {
    const { minutes, unit } = this.durationSource();
    const product = this.product();
    return isDateOnlyBookingService({
      service_duration_minutes: minutes,
      service_duration_unit: unit,
      service_pricing_type: this.selectedVariant()?.service_pricing_type ?? product?.service_pricing_type ?? null,
      plan_duration_days: product?.plan_duration_days ?? null,
      booking_mode: product?.booking_mode ?? null,
      requires_station: product?.requires_station ?? null,
    });
  });
  /** Arrival time told to the customer on day-long services («6:00 a. m.»), when configured. */
  readonly arrivalTime = computed(() => formatArrivalTime(this.product()));

  readonly isStationRate = computed(() => this.product()?.rental_pricing_mode === 'station_rate');

  // --- Group package (plan): people, event, itinerary and the server quote ---
  readonly plan = signal<PublicServicePlan | null>(null);
  /** Plan with the chosen variant: a variant priced per hour is a normal service (same as the server). */
  readonly isPlan = computed(
    () => isBookedPlan(this.product(), this.selectedVariant()),
  );
  readonly paxAdults = signal(1);
  readonly paxChildren = signal(0);
  readonly selectedDepartureId = signal<number | null>(null);
  readonly planQuote = signal<PlanQuote | null>(null);
  readonly planQuoting = signal(false);
  readonly planQuoteError = signal<string | null>(null);
  readonly paxLimits = computed(() =>
    planPaxLimits(this.plan()?.min_pax ?? null, this.plan()?.max_pax ?? null),
  );
  readonly paxRangeText = computed(() => {
    const { min, max } = this.paxLimits();
    return planPaxRangeText(min, max);
  });
  readonly paxError = computed(() => {
    if (!this.isPlan()) return null;
    const { min, max } = this.paxLimits();
    return planPaxError(this.paxAdults(), this.paxChildren(), min, max);
  });
  readonly totalPax = computed(() => toPaxCount(this.paxAdults()) + toPaxCount(this.paxChildren()));
  /** Fixed events with seats left (the plan may also be booked on demand). */
  readonly planDepartures = computed(() => {
    const plan = this.plan();
    if (!plan || plan.departure_mode === 'on_demand') return [];
    return plan.departures.filter((d) => d.seats_available > 0);
  });
  /** The plan can be booked on any date unless it only runs on fixed events. */
  readonly planAllowsOwnDate = computed(() => this.plan()?.departure_mode !== 'fixed');
  /** The chosen event only counts while the selected date is its date. */
  readonly departureId = computed(() => {
    const id = this.selectedDepartureId();
    const date = this.selectedDate()?.split('T')[0];
    if (!id || !date) return null;
    return this.planDepartures().some(
      (d) => d.id === id && d.departure_date.slice(0, 10) === date,
    )
      ? id
      : null;
  });

  /**
   * Departure time (HH:mm) of the chosen event, when it has one: the booking starts then
   * (the server stores that time), so a station/provider slot must start at that time too.
   */
  readonly eventDepartureTime = computed<string | null>(() => {
    const id = this.departureId();
    if (id == null) return null;
    const time = this.planDepartures().find((d) => d.id === id)?.departure_time;
    return time ? String(time).slice(0, 5) : null;
  });

  /** Variant chips: "4 horas · $120.000". A station-rate price depends on the schedule, so it is not shown here. */
  readonly variantChips = computed(() =>
    this.variants().map((variant) => ({
      variant,
      label:
        formatDurationUnit(variant.service_duration_minutes, variant.service_duration_unit) ||
        variant.name ||
        variant.sku,
      price: !this.isStationRate() && variant.price_override ? variant.final_price : null,
    })),
  );

  // Public quote for station-rate rentals (needs station, date and start time).
  readonly rentalQuote = signal<RentalQuote | null>(null);
  readonly rentalQuoting = signal(false);

  // Step 1 — Date
  selectedDate = signal<string | null>(null);

  // Step 2 — Provider
  selectedProvider = signal<BookingProvider | null>(null);
  readonly providerId = computed(() => this.selectedProvider()?.id ?? null);

  // Step 3 — Slot
  selectedSlot = signal<BookingSlot | AvailabilitySlot | null>(null);

  // Free-booking fallback (when product has no provider scheduling).
  isFreeBooking = signal(false);
  /**
   * Synthetic 08:00-18:00 grid of a free-booking service. A station rental never uses it:
   * its slots come from the station and store hours (S21) and carry the `station_id`
   * the rental quote and the booking need.
   */
  readonly usesSyntheticSlots = computed(() => this.isFreeBooking() && !this.product()?.requires_station);

  /**
   * The chosen station requires a deposit or a payment to book (A12): the slot is held and
   * paid on its payment page. The cart would sell it without that money, so checkout refuses it.
   */
  readonly chargesOnline = computed(
    () => !this.usesSyntheticSlots() && this.selectedSlot()?.charges_online === true,
  );

  /** QUI-1413: the station asks nothing to book: it is booked here, without the checkout, and paid at the store. */
  readonly paysAtStore = computed(
    () => !this.usesSyntheticSlots() && this.selectedSlot()?.pays_at_store === true,
  );
  /** What is left to pay at the store; null while the price of the hour is unknown. */
  readonly payAtStoreAmount = computed<number | null>(() =>
    this.isStationRate() ? (this.rentalQuote()?.amount ?? null) : Number(this.product()?.final_price ?? 0),
  );

  /** QUI-1166: what reserving the chosen slot asks, shown before «Reservar y pagar». */
  readonly onlineCharge = computed(() => {
    const charge = this.chargesOnline() ? this.rentalQuote()?.charge : null;
    return charge && charge.mode !== 'none' ? charge : null;
  });
  /** With a rental price the customer pays the deposit (minimum) or the whole rental now. */
  readonly canPayFullRental = computed(() => {
    const charge = this.onlineCharge();
    return charge?.mode === 'rental' && charge.max_amount != null && charge.max_amount > charge.min_amount;
  });
  readonly payFullRental = signal(false);
  /** QUI-1283: name, amount and sentence of what is paid now; null when the station asks nothing. */
  readonly chargeLegend = computed(() => {
    const charge = this.onlineCharge();
    if (!charge) return null;
    return stationDepositLegend({
      mode: charge.mode,
      amount: this.canPayFullRental() && this.payFullRental() ? charge.max_amount : charge.min_amount,
      total: charge.max_amount,
      leftoverPolicy: charge.leftover_policy,
      accumulatesConsumption: charge.accumulates_consumption,
    });
  });
  freeBookingTime = signal<string | null>(null);
  freeBookingEndTime = signal<string | null>(null);
  /**
   * QUI-1155 / QUI-1123 r3: a free booking has no professional, so the entry is free — like
   * the backend, every service gets an entry every 30 min inside the window; one longer than
   * an hour runs its whole duration from it (the end time wraps past midnight), one of an
   * hour or less still ends inside the window.
   */
  readonly freeBookingSlots = computed(
    () =>
      this.freeBookingServerSlots() ??
      // Ticket B (P2-1): a service with seats never falls back to hours nobody checked.
      (this.seatLimited() ? [] : freeEntryClockSlots(this.durationSource().minutes || 60)),
  );
  /** Ticket B (P2-1): booked without a professional against the service seats. */
  readonly seatLimited = computed(() => {
    const product = this.product();
    return product?.booking_mode === 'hybrid' || product?.booking_slot_capacity != null;
  });
  /** Entries the server offers for the chosen date (null while loading, or when the call failed). */
  readonly freeBookingServerSlots = signal<Array<{ time: string; endTime: string }> | null>(null);
  readonly freeBookingSlotsLoading = signal(false);

  /**
   * `freeBookingSlots` filtered to hide past start times when the
   * selected day is today. Without this, the synthetic slot list
   * (which starts at 08:00 and walks forward) would still let the
   * customer pick 10:00 AM at 4 PM. We normalize `selectedDate` to
   * YYYY-MM-DD because some call sites forward Prisma's ISO-timestamp
   * shape, others a date-only string.
   */
  readonly visibleFreeBookingSlots = computed(() => {
    const rawDate = this.selectedDate();
    const date = rawDate ? rawDate.split('T')[0] : '';
    const today = toLocalDateString(new Date());
    if (date !== today) return this.freeBookingSlots();
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    return this.freeBookingSlots().filter((s) => {
      const [h, m] = s.time.split(':').map(Number);
      return h * 60 + m > nowMinutes;
    });
  });

  // Steps config — 4 steps when the service has providers, 3 when free_booking
  // (skip the Profesional step because free_booking has no provider assignment).
  readonly steps = computed(() => {
    const horario = this.isDaysService() ? [] : [{ label: 'Horario' }];
    if (this.isFreeBooking()) {
      return [{ label: 'Fecha' }, ...horario, { label: 'Confirmar' }];
    }
    return [{ label: 'Fecha' }, { label: 'Profesional' }, ...horario, { label: 'Confirmar' }];
  });

  // Step 3 — Customer details
  isLoggedIn = signal(false);
  currentUser = signal<any>(null);
  guestName = signal('');
  guestEmail = signal('');
  guestPhone = signal('');
  /**
   * The store lets visitors book (and pay) without logging in
   * (`ecommerce.checkout.allow_guest_booking`, opt-in: absent means off).
   */
  readonly guestBookingEnabled = computed(
    () =>
      !this.isLoggedIn() &&
      this.tenantFacade.getCurrentDomainConfig()?.customConfig?.ecommerce?.checkout
        ?.allow_guest_booking === true,
  );
  /** Missing/invalid contact data of a visitor, shown under the form (null = ready). */
  readonly guestContactError = computed<string | null>(() => {
    if (!this.guestBookingEnabled()) return null;
    if (!this.guestName().trim()) return 'Escribe tu nombre.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.guestEmail().trim())) {
      return 'Escribe un correo válido.';
    }
    if (!this.guestPhone().trim()) return 'Escribe tu teléfono.';
    return null;
  });
  readonly guestContactTouched = signal(false);
  bookingNotes = signal('');

  // Service location (where the technician will perform the work)
  readonly serviceLocation = signal<ServiceLocation | null>(null);
  readonly customerAddresses = signal<any[]>([]);
  readonly storeAddress = signal<any | null>(null);
  readonly selectedAddressId = signal<number | null>(null);
  /**
   * From the store's service config. When false, the ecommerce
   * booking flow hides the 'A domicilio' option.
   */
  readonly offerHomeService = signal<boolean>(true);
  /**
   * Appointment redesign phase 2 — per-product home-service
   * eligibility. When false, hides the 'A domicilio' option for THIS
   * product only (e.g. "Tintura" no va a domicilio aunque la tienda
   * sí ofrezca el servicio en otros productos).
   */
  readonly productEligibleForHomeService = signal<boolean>(true);

  // Confirmation
  bookingResult = signal<any>(null);

  ngOnInit(): void {
    const idParam = this.route.snapshot.paramMap.get('productId');
    if (!idParam) {
      this.router.navigate(['/']);
      return;
    }

    this.productId.set(Number(idParam));
    const variantId = Number(
      this.route.snapshot.queryParamMap.get('variant_id'),
    );
    if (Number.isFinite(variantId) && variantId > 0) {
      this.selectedVariantId.set(variantId);
    }

    // Check auth state
    this.authFacade.isAuthenticated$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((auth) => {
        this.isLoggedIn.set(auth);
      });
    this.authFacade.user$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((user) => {
      this.currentUser.set(user);
      if (user) {
        this.guestName.set(
          `${user.first_name || ''} ${user.last_name || ''}`.trim(),
        );
        this.guestEmail.set(user.email || '');
        this.guestPhone.set(user.phone || '');
      }
    });

    this.loadProduct();
    this.loadServiceLocation();
  }

  /**
   * Preload the customer's saved addresses and the store's primary
   * address so the "Dónde quieres que se preste el servicio?" selector
   * in step 4 (Confirmar) has data ready.
   */
  private loadServiceLocation(): void {
    this.bookingService.getCustomerAddresses().subscribe({
      next: (list) => {
        const safeList = list ?? [];
        this.customerAddresses.set(safeList);
        // Auto-pick the primary address when the user hasn't yet chosen
        // one. The user might have just set a new address as Principal
        // in Mi Cuenta → Mis Direcciones before opening this flow, and
        // we want that selection to flow through without forcing them
        // to click a radio button. Only acts when nothing is selected
        // yet, so an in-progress booking isn't disturbed.
        if (this.selectedAddressId() == null) {
          const primary = safeList.find((a) => a?.is_primary);
          if (primary?.id != null) {
            this.selectedAddressId.set(primary.id);
          }
        }
      },
    });
    this.bookingService.getStoreAddress().subscribe({
      next: (addr) => this.storeAddress.set(addr ?? null),
    });
    this.bookingService.getStoreServices(this.productId()).subscribe({
      next: (svc) => {
        this.offerHomeService.set(svc.offer_home_service);
        this.productEligibleForHomeService.set(
          svc.offer_home_service_for_product ?? svc.offer_home_service,
        );
        // If the store doesn't offer home service OR the product is
        // not eligible, force-pick 'shop' (the only legal value) and
        // clear any previously-picked home address so the booking
        // can't be saved against a disabled option.
        const showHome = svc.offer_home_service &&
          (svc.offer_home_service_for_product ?? true);
        if (!showHome) {
          this.serviceLocation.set('shop');
          if (this.selectedAddressId() != null) {
            this.selectedAddressId.set(null);
          }
        }
      },
    });
  }

  onServiceLocationChange(value: ServiceLocation): void {
    this.serviceLocation.set(value);
  }

  onServiceAddressChange(id: number | null): void {
    this.selectedAddressId.set(id);
  }

  /**
   * Comprime una dirección del cliente a una etiqueta corta legible
   * para mostrar en el resumen del checkout. El modelo real del
   * ecommerce varía entre despliegues (street_line, address_line_1,
   * complement, city, neighborhood), así que armamos el texto con los
   * campos que estén poblados y caemos con gracia al `id` si no
   * encontramos nada.
   */
  private formatAddressLabel(addr: any): string {
    if (!addr || typeof addr !== 'object') return 'Dirección guardada';
    const parts: string[] = [];
    const tryKeys = [
      ['street_line_1', 'street_line_2'],
      ['address_line_1', 'address_line_2'],
      ['street', 'complement'],
    ];
    for (const [a, b] of tryKeys) {
      if (addr[a]) parts.push(String(addr[a]));
      if (addr[b]) parts.push(String(addr[b]));
      if (parts.length) break;
    }
    if (addr.city) parts.push(String(addr.city));
    else if (addr.neighborhood) parts.push(String(addr.neighborhood));
    if (parts.length) return parts.filter(Boolean).join(', ');
    return addr.label
      ? String(addr.label)
      : `Dirección #${addr.id ?? ''}`.trim();
  }

  // --- Data loading ---

  private loadProduct(): void {
    this.loading.set(true);
    this.catalogService
      .getProductBySlug(this.productId().toString())
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.product.set(response.data);
            this.variants.set(response.data.variants ?? []);
            if (!this.selectedVariantId() && response.data.variants?.length) {
              this.selectedVariantId.set(response.data.variants[0].id);
            }
            // Ticket B (P2-1): online, a hybrid service is booked without a
            // professional (its seats decide the hours), like a free one.
            this.isFreeBooking.set(
              response.data.booking_mode === 'free_booking' ||
                response.data.booking_mode === 'hybrid',
            );
            if (isBookedPlan(response.data)) {
              this.loadPlan();
            }
          }
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
          this.toast.error('No se pudo cargar el servicio', 'Error');
        },
      });
  }

  /** Public plan sheet: min/max people, events with seats and itinerary. */
  private loadPlan(): void {
    this.catalogService
      .getServicePlan(this.productId())
      .pipe(
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((plan) => {
        this.plan.set(plan);
        // r4 P3-3: start at the plan minimum, never overwrite people the visitor already typed.
        if (!this.paxTouched) this.paxAdults.set(this.paxLimits().min);
      });
  }

  /** True once the visitor changed the people: the plan sheet no longer resets them. */
  private paxTouched = false;

  onPaxAdultsChange(value: unknown): void {
    this.paxTouched = true;
    this.paxAdults.set(toPaxCount(value));
  }

  onPaxChildrenChange(value: unknown): void {
    this.paxTouched = true;
    this.paxChildren.set(toPaxCount(value));
  }

  formatPlanDate(date: string): string {
    return formatItineraryDate(date);
  }

  /**
   * Ticket A: end of a package of N days, N × 24 h after its entry, so «Termina» shows
   * date and time. PR #1701 r2 (P2-2): the entry is the one the booking is saved with —
   * the service arrival time, else the time picked (slot or free time), else 00:00.
   */
  formatPlanEnd(date: string): string {
    return formatPlanEnd(date, arrivalTimeLabel(this.product()) ?? this.pickedStartTime() ?? '00:00');
  }

  /** Start time the booking sends (same choice as `confirmBooking`); null when it sends none. */
  private pickedStartTime(): string | null {
    if (this.isDaysService()) return null;
    const time = this.usesSyntheticSlots() ? this.freeBookingTime() : this.selectedSlot()?.start_time;
    return time ? String(time).slice(0, 5) : null;
  }

  /** Picking an event fixes its date (and its start time when it has one). */
  onDepartureSelected(departure: { id?: number; departure_date: string; departure_time?: string | null }): void {
    if (this.paxError() !== null) {
      this.toast.error(this.paxError()!);
      return;
    }
    const date = departure.departure_date.slice(0, 10);
    this.onDateSelected(date, true);
    this.selectedDepartureId.set(departure.id ?? null);
    const time = departure.departure_time;
    if (time && !this.isDaysService() && this.usesSyntheticSlots()) {
      const duration = this.durationSource().minutes || 60;
      const [h, m] = time.split(':').map(Number);
      const end = h * 60 + m + duration;
      this.freeBookingTime.set(time);
      this.freeBookingEndTime.set(
        `${String(Math.floor(end / 60) % 24).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`,
      );
      this.currentStep.set(this.confirmStep);
    }
  }

  // --- Variant selection ---

  onVariantSelected(variant: ProductVariantDetail): void {
    this.selectedVariantId.set(variant.id);
    this.selectedDate.set(null);
    this.selectedProvider.set(null);
    this.selectedSlot.set(null);
  }

  // --- Step navigation ---

  /**
   * When the service is `free_booking`, the step indices shift: Fecha=0,
   * Horario=1, Confirmar=2. When the service requires a provider, Fecha=0,
   * Profesional=1, Horario=2, Confirmar=3.
   */
  get profesionalStep(): number {
    return this.isFreeBooking() ? 1 : 1; // always 1 — Profesional is step 1
    // When free_booking, the step indicator shows 3 steps and step 1 is
    // Horario. We hide the Profesional section via @if (currentStep() === 1
    // && !isFreeBooking()).
  }

  get horarioStep(): number {
    return this.isFreeBooking() ? 1 : 2;
  }

  get confirmStep(): number {
    return (this.isFreeBooking() ? 1 : 2) + (this.isDaysService() ? 0 : 1);
  }

  // --- Step 1: Date selection ---

  onDateSelected(date: string, keepDeparture = false): void {
    if (this.isPastDate(date)) return;
    if (this.isPlan() && this.paxError() !== null) {
      this.toast.error(this.paxError()!);
      return;
    }
    if (!keepDeparture) this.selectedDepartureId.set(null);
    // QUI-1095: a new choice drops the notice of the refused attempt (e.g. slot taken).
    this.errorMessage.set('');
    this.selectedDate.set(date);
    this.selectedSlot.set(null);
    this.freeBookingTime.set(null);
    this.freeBookingEndTime.set(null);
    // Skip Profesional step when free_booking (no provider scheduling).
    // A day-long free service has no time step either: straight to confirm.
    this.currentStep.set(this.isFreeBooking() && this.isDaysService() ? this.confirmStep : 1);
  }

  // --- Step 2: Provider selection ---

  onProviderSelected(provider: BookingProvider): void {
    this.selectedProvider.set(provider);
    this.selectedSlot.set(null);
    this.errorMessage.set('');
    this.currentStep.set(this.isDaysService() ? this.confirmStep : 2);
  }

  // --- Step 3: Slot selection ---

  onSlotSelected(slot: BookingSlot): void {
    const eventTime = this.eventDepartureTime();
    if (eventTime && String(slot.start_time).slice(0, 5) !== eventTime) {
      this.toast.error(`Este evento sale a las ${this.formatTime(eventTime)}: elige ese horario.`);
      return;
    }
    this.selectedSlot.set(slot);
    this.errorMessage.set('');
    this.currentStep.set(this.confirmStep);
  }

  selectFreeBookingTime(slot: { time: string; endTime: string }): void {
    const eventTime = this.eventDepartureTime();
    if (eventTime && slot.time.slice(0, 5) !== eventTime) {
      this.toast.error(`Este evento sale a las ${this.formatTime(eventTime)}: elige ese horario.`);
      return;
    }
    this.freeBookingTime.set(slot.time);
    this.freeBookingEndTime.set(slot.endTime);
    this.errorMessage.set('');
    this.currentStep.set(2);
  }

  // --- Step 4: Confirm ---

  confirmBooking(): void {
    const isGuest = this.guestBookingEnabled();
    if (!this.isLoggedIn() && !isGuest) {
      this.errorMessage.set('Debes iniciar sesión para reservar');
      return;
    }
    if (isGuest) {
      // A visitor has no saved addresses: the service is always at the establishment.
      this.serviceLocation.set('shop');
    }

    // The customer must pick where the service will be performed before
    // we can persist the booking. This blocks the submit and surfaces a
    // toast so the user knows what to do.
    if (this.serviceLocation() == null) {
      this.toast.error('Elige dónde quieres que se presente el servicio');
      return;
    }

    const date = this.selectedDate();
    if (!date) return;

    if (this.isPlan() && (this.paxError() !== null || !this.planQuote())) {
      this.toast.error(this.paxError() ?? 'Espera el precio del plan para continuar.');
      return;
    }

    // QUI-1090 F3-1: a day-long service carries no time. The hold and the checkout
    // accept it without one and the backend books the whole days; the arrival time
    // is only shown to the customer.
    let startTime: string | undefined;
    let endTime: string | undefined;

    if (this.isDaysService()) {
      startTime = undefined;
      endTime = undefined;
    } else if (this.usesSyntheticSlots()) {
      startTime = this.freeBookingTime()!;
      endTime = this.freeBookingEndTime()!;
      if (!startTime || !endTime) return;
    } else {
      const slot = this.selectedSlot();
      if (!slot) return;
      startTime = slot.start_time;
      endTime = slot.end_time;
      if (this.product()?.requires_station && !slot.station_id) {
        this.toast.error('Selecciona un horario con estación disponible');
        return;
      }
    }

    if (this.chargesOnline() || this.paysAtStore()) {
      // The booking is created here, so a visitor gives the contact data now.
      if (isGuest) {
        this.guestContactTouched.set(true);
        if (this.guestContactError()) return;
      }
      if (this.paysAtStore()) this.bookWithoutPayment(date, startTime!, endTime!);
      else this.holdAndPay(date, startTime, endTime);
      return;
    }

    // Without an online charge a visitor follows the same cart → checkout path
    // as a customer: the checkout asks the contact data and the payment method
    // (including paying at the establishment) and may include products.

    const variantId = this.selectedVariantId();
    const bookingSelection: Record<string, any> = {
      product_id: this.productId(),
      date,
      ...bookingTimes(startTime, endTime),
    };
    if (variantId) {
      bookingSelection['product_variant_id'] = variantId;
    }
    const stationId = this.selectedSlot()?.station_id;
    if (stationId) bookingSelection['station_id'] = stationId;
    const notes = this.bookingNotes().trim();
    if (notes) bookingSelection['notes'] = notes;
    // Persistimos también el proveedor seleccionado (cuando aplica) para
    // que el resumen del checkout pueda mostrarlo al lado de la fecha
    // y el horario, sin obligar al cliente a re-picar.
    const providerId = this.providerId();
    if (providerId) {
      bookingSelection['provider_id'] = providerId;
    }
    const provider = this.selectedProvider();
    if (provider?.display_name) {
      bookingSelection['provider_name'] = provider.display_name;
    }
    // Group package: people and event travel with the selection; the server prices them.
    if (this.isPlan()) {
      Object.assign(bookingSelection, this.planSelectionFields());
    }
    // Persist the service-location choice so the checkout (which calls
    // /ecommerce/reservations/ POST) can forward it.
    const svcLocation = this.serviceLocation();
    if (svcLocation) {
      bookingSelection['service_location_type'] = svcLocation;
    }
    if (svcLocation === 'home' && this.selectedAddressId() != null) {
      bookingSelection['service_address_id'] = this.selectedAddressId();
      // Componemos una etiqueta legible para mostrar en el resumen del
      // checkout (sin obligar al cliente a recordar qué dirección tenía
      // guardada). Probamos varios campos porque el modelo del
      // ecommerce no es uniforme en todos los despliegues.
      const address = this.customerAddresses().find(
        (a: any) => a?.id === this.selectedAddressId(),
      );
      if (address) {
        bookingSelection['service_address_label'] =
          this.formatAddressLabel(address);
      }
    }
    // Merge into `pending_bookings` keyed by product_id (and optionally
    // product_variant_id) so múltiples servicios reservados en paralelo
    // — uno confirmado y otro pendiente, o varios en el carrito — no se
    // pisan entre sí. Antes era un único `pending_booking` que se
    // sobreescribía al confirmar el segundo servicio.
    this.savePendingBooking(bookingSelection);

    const product = this.product();
    const variant = this.selectedVariant();
    if (product) {
      // One unit per booking: re-booking a line already in the cart keeps it at 1 and only
      // replaces its `pending_bookings` entry (r4 P1-2). New lines go through `addProduct`.
      const result = this.cartService.addBookedService(
        product.id,
        variant?.id,
        variant
          ? { name: variant.name, sku: variant.sku, price: variant.final_price }
          : undefined,
      );
      if (result) {
        result.subscribe(() => {
          this.router.navigate(['/checkout']);
        });
      } else {
        this.router.navigate(['/checkout']);
      }
    } else {
      this.router.navigate(['/checkout']);
    }
  }

  /** `pax_adults`, `pax_children` and `departure_id` of the plan being booked. */
  private planSelectionFields(): { pax_adults: number; pax_children: number; departure_id?: number } {
    return {
      ...planBookingFields({
        pax_adults: toPaxCount(this.paxAdults()),
        pax_children: toPaxCount(this.paxChildren()),
        departure_id: this.departureId(),
      }),
    } as { pax_adults: number; pax_children: number; departure_id?: number };
  }

  /** Contact data to send when the visitor has no session; undefined for a customer. */
  private guestContact() {
    if (!this.guestBookingEnabled()) return undefined;
    return {
      name: this.guestName().trim(),
      email: this.guestEmail().trim(),
      phone: this.guestPhone().trim(),
    };
  }

  /** Books the slot right away; what it costs is paid at the store. */
  private bookWithoutPayment(date: string, startTime: string, endTime: string): void {
    if (this.submitting()) return;
    const location = this.serviceLocation();
    this.submitting.set(true);
    this.errorMessage.set('');
    this.bookingService
      .createBooking({
        product_id: this.productId(),
        product_variant_id: this.selectedVariantId() ?? undefined,
        station_id: this.selectedSlot()?.station_id,
        provider_id: this.providerId() ?? undefined,
        date,
        start_time: startTime,
        end_time: endTime,
        notes: this.bookingNotes().trim() || undefined,
        service_location_type: location ?? undefined,
        service_address_id: location === 'home' ? (this.selectedAddressId() ?? undefined) : undefined,
        guest: this.guestContact(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.submitting.set(false);
          this.bookingResult.set({ ...response.data, date: String(response.data.date).slice(0, 10) });
        },
        error: (err) => {
          this.submitting.set(false);
          this.errorMessage.set(extractApiErrorMessage(err));
        },
      });
  }

  /** Holds the slot and opens its payment page; the booking is confirmed by that payment. */
  private holdAndPay(date: string, startTime?: string, endTime?: string): void {
    const slot = this.selectedSlot();
    this.submitting.set(true);
    this.errorMessage.set('');
    this.bookingService
      .holdBooking({
        product_id: this.productId(),
        product_variant_id: this.selectedVariantId() ?? undefined,
        station_id: slot?.station_id,
        provider_id: this.providerId() ?? undefined,
        date,
        ...bookingTimes(startTime, endTime),
        ...(this.isPlan() ? this.planSelectionFields() : {}),
        notes: this.bookingNotes().trim() || undefined,
        guest: this.guestContact(),
        ...(this.canPayFullRental() && this.payFullRental()
          ? { prepay_amount: this.onlineCharge()!.max_amount as number }
          : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const path = response.data?.payment_path;
          if (path) {
            this.router.navigateByUrl(path);
            return;
          }
          this.submitting.set(false);
          this.toast.error('No se pudo abrir el pago de la reserva. Intenta de nuevo.');
        },
        error: (err) => {
          this.submitting.set(false);
          this.errorMessage.set(extractApiErrorMessage(err));
        },
      });
  }

  /**
   * Persiste la selección de booking en sessionStorage como entrada
   * de un Map keyed por `${product_id}:${variant_id}` para que
   * múltiples reservas en paralelo no se pisen entre sí. El checkout
   * (`checkout.component.ts → restorePendingBooking`) itera este Map
   * y popula `bookingSelections` con cada entry.
   *
   * Si la entry existente para este product/variant está corrupta, la
   * sobreescribimos sin romper las demás.
   */
  private savePendingBooking(bookingSelection: Record<string, any>): void {
    try {
      const raw = sessionStorage.getItem('pending_bookings');
      const map: Record<string, Record<string, any>> = raw
        ? JSON.parse(raw)
        : {};
      const key = `${bookingSelection['product_id']}:${
        bookingSelection['product_variant_id'] ?? 'base'
      }`;
      map[key] = bookingSelection;
      sessionStorage.setItem('pending_bookings', JSON.stringify(map));
    } catch {
      // Si el JSON está corrupto, sobreescribimos con un Map limpio.
      const key = `${bookingSelection['product_id']}:${
        bookingSelection['product_variant_id'] ?? 'base'
      }`;
      sessionStorage.setItem(
        'pending_bookings',
        JSON.stringify({ [key]: bookingSelection }),
      );
    }
  }

  goToStep(step: number): void {
    if (step < this.currentStep()) {
      this.currentStep.set(step);
    }
  }

  goBack(): void {
    const step = this.currentStep();
    if (step > 0) {
      this.currentStep.set(step - 1);
    } else {
      this.router.navigate(['/']);
    }
  }

  goHome(): void {
    this.router.navigate(['/']);
  }

  goToMyReservations(): void {
    this.router.navigate(['/account/reservations']);
  }

  goToLogin(): void {
    this.storeUiService.openLoginModal();
  }

  // --- Helpers ---

  formatDateISO(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  /**
   * QUI-1155 pulido: «termina mañana 3:00 a. m.» when the chosen entry ends on a later day.
   * The server end day of a slot wins; a free entry ends `duration` after its start.
   */
  endsOnLabel(startTime: string | null | undefined, endTime: string | null | undefined, endDate?: string | null): string | null {
    const date = this.selectedDate()?.split('T')[0];
    if (!date || !startTime || !endTime) return null;
    const minutes = this.durationSource().minutes || 60;
    return endsOnLaterDayLabel(date, endDate ?? entryEndDate(date, startTime, minutes), endTime);
  }

  formatTime(time: string): string {
    const [hours, minutes] = time.split(':');
    const h = parseInt(hours, 10);
    const suffix = h >= 12 ? 'p. m.' : 'a. m.';
    const displayH = h > 12 ? h - 12 : h === 0 ? 12 : h;
    return `${displayH}:${minutes} ${suffix}`;
  }

  formatDateDisplay(dateStr: string): string {
    const date = new Date(dateStr + 'T12:00:00');
    const days = [
      'Domingo',
      'Lunes',
      'Martes',
      'Miércoles',
      'Jueves',
      'Viernes',
      'Sábado',
    ];
    const months = [
      'Enero',
      'Febrero',
      'Marzo',
      'Abril',
      'Mayo',
      'Junio',
      'Julio',
      'Agosto',
      'Septiembre',
      'Octubre',
      'Noviembre',
      'Diciembre',
    ];
    return `${days[date.getDay()]} ${date.getDate()} de ${months[date.getMonth()]}`;
  }

  isPastDate(dateStr: string): boolean {
    const date = new Date(dateStr + 'T00:00:00');
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return date < today;
  }
}
