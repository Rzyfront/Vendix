import { providerDisplayName } from '../../../../../../shared/utils/provider-display-name';
import { Component, Injector, input, output, signal, computed, inject, DestroyRef, effect, untracked } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { HttpClient, HttpParams } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  SpinnerComponent,
  StepsLineComponent,
  StepsLineItem,
  ToggleComponent,
  InputComponent,
  SelectorComponent,
} from '../../../../../../shared/components';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { isGroupPackage, isMultiDayPlan, planDaysOf } from '../../../../../../shared/utils/service-rules.util';
import { isBookedPlan } from '../../../../../../shared/utils/plan-quote.util';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { ReservationsService } from '../../services/reservations.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { BookingPriceEditComponent } from '../../../../../../shared/components/booking-scheduler-modal/booking-price-edit.component';
import {
  bookingPriceEditFields,
  canOverrideBookingPrice,
  type BookingPriceEdit,
} from '../../../../../../shared/utils/booking-price-edit.util';
import { SeriesBase, SeriesFormComponent, seriesSummary } from './series-form/series-form.component';
import { BookingSeriesResult } from '../../services/reservations.service';
import { AvailabilitySlot, Booking, BookingDepositInput, CreateBookingDto, CreateStationOnlyBookingDto, RegisterPrepayPaymentInput } from '../../interfaces/reservation.interface';
import { ServiceStationsService, ServiceStation, StationBookingCharge, StationRentalQuote } from '../service-stations/service-stations.service';
import { CalendarDayViewComponent, FreeSlot } from '../calendar/calendar-day-view/calendar-day-view.component';
import { bookingDaySpan } from '../calendar/booking-day-span.util';
import { environment } from '../../../../../../../environments/environment';
import { debounceTime, distinctUntilChanged, Subject, switchMap, of, forkJoin, finalize, map, catchError, tap, Observable, firstValueFrom } from 'rxjs';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import type { PlanQuote, PlanQuoteBody } from '../../../../../../shared/utils/plan-quote.util';
import { bookingPaymentUrl, providerConflictWarning } from '../../utils/booking-display.util';
import {
  AGENDA_ENTRY_STEP_MINUTES,
  isLongServiceSpan,
  windowSpan,
} from '../../../../../../shared/utils/schedule-window.util';
import {
  arrivalTimeLabel,
  isDateOnlyBookingService,
  isHybridBooking,
  isProviderOptional,
  usesServiceSlots,
} from '../../utils/service-duration.util';
import { ServicePlan, ServicePlansService } from '../../../products/services/service-plans.service';
import {
  computePlanEndDate,
  planPriceFailureMessage,
  planPriceSummary,
  resolvePlanPackagePrice,
} from '../../utils/plan-pricing.util';
import { PaymentMethodsService } from '../../../settings/payments/services/payment-methods.service';
import { PaymentMethodState, StorePaymentMethod } from '../../../settings/payments/interfaces/payment-methods.interface';
import {
  DepositMethodChoice,
  defaultDepositMethod,
  storePaymentMethodRows,
  toDepositMethodChoices,
} from '../service-stations/open-session-deposit/deposit-payment-methods.util';

/**
 * QUI-1123 — a service of a full day or more (mirror of the backend `MULTI_DAY_MIN_MINUTES`):
 * the backend imposes its end, exactly N x 24 h after the entry.
 */
const MULTI_DAY_SERVICE_MINUTES = 1440;

/** Professional of a calendar booking (the row id, or the included provider). */
const bookingProviderId = (b: Booking): number | undefined => b.provider_id ?? b.provider?.id;

/**
 * QUI-1157 — mirror of the backend occupancy rule (`booking-occupancy.util.ts`):
 * a cancelled booking, or one whose order was cancelled, does not occupy anyone.
 */
const occupiesAgenda = (b: Booking): boolean =>
  b.status !== 'cancelled' && b.order?.state !== 'cancelled';

@Component({
  selector: 'app-reservation-form-modal',
  standalone: true,
  imports: [
    FormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    SpinnerComponent,
    StepsLineComponent,
    ToggleComponent,
    InputComponent,
    SelectorComponent,
    CalendarDayViewComponent,
    SeriesFormComponent,
    DecimalPipe,
    DatePipe,
    CurrencyPipe,
    BookingPriceEditComponent,
  ],
  templateUrl: './reservation-form-modal.component.html',
  styleUrls: ['./reservation-form-modal.component.scss'],
})
export class ReservationFormModalComponent {
  private http = inject(HttpClient);
  private reservationsService = inject(ReservationsService);
  private serviceStationsService = inject(ServiceStationsService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private destroyRef = inject(DestroyRef);
  private paymentMethodsApi = inject(PaymentMethodsService);
  private plansService = inject(ServicePlansService);
  // Resolved on demand: only the plan summary needs the tenant currency.
  private injector = inject(Injector);

  // Inputs / Outputs
  readonly isOpen = input<boolean>(false);
  readonly closed = output<void>();
  readonly created = output<any>();
  readonly initialProduct = input<any>(null);
  readonly initialCustomer = input<any>(null);
  readonly posMode = input(false);

  readonly selectedVariant = computed(
    () => this.initialProduct()?.selected_variant ?? null,
  );

  // Wizard
  currentStep = signal(0);

  // Services
  services = signal<any[]>([]);
  serviceSearch = signal('');
  selectedService = signal<any>(null);
  loadingServices = signal(false);
  stations = signal<ServiceStation[]>([]);
  selectedStation = signal<ServiceStation | null>(null);
  loadingStations = signal(false);

  // Date & Channel
  selectedDate = signal('');
  selectedChannel = signal('pos');

  // Providers
  providers = signal<any[]>([]);
  selectedProvider = signal<any>(null);
  loadingProviders = signal(false);
  isFreeBooking = signal(false);
  /** Ticket B (agenda híbrida): provider optional like free booking, but validated when chosen. */
  isHybrid = signal(false);
  /** Ticket B: the slot grid with free hours applies (hybrid, or free with seats). */
  readonly showsServiceSlots = computed(() => usesServiceSlots(this.selectedService()));
  /** Free booking ignores the optional provider for slots; a hybrid one follows it. */
  readonly ignoresProvider = computed(() => this.isFreeBooking() && !this.isHybrid());

  // Slots
  availableSlots = signal<AvailabilitySlot[]>([]);
  selectedSlot = signal<AvailabilitySlot | null>(null);
  loadingSlots = signal(false);
  // Calendar view (replaces the flat slot grid): busy bookings + free overlay.
  bookingsByDate = signal<Record<string, Booking[]>>({});
  freeSlotsByDate = signal<Record<string, FreeSlot[]>>({});

  // Time (manual or from slot)
  startTime = signal('');
  endTime = signal('');
  skipAvailabilityCheck = signal(false);

  // Provider schedule blocks (for validation)
  /** S19: every slot the availability endpoint returned (free and booked), keyed by date. */
  rawSlotsByDate = signal<Record<string, AvailabilitySlot[]>>({});
  providerScheduleBlocks = signal<Array<{ day_of_week: number; start_time: string; end_time: string }>>([]);

  // Customer
  customerSearch = signal('');
  customers = signal<any[]>([]);
  selectedCustomer = signal<any>(null);
  searchingCustomers = signal(false);

  // QUI-976 — frequent-customers suggestions (same backend source as POS).
  topCustomers = signal<any[]>([]);
  loadingTopCustomers = signal(false);
  showingTopSuggestions = computed(
    () =>
      this.customerSearch().trim().length < 2 &&
      !this.searchingCustomers() &&
      !this.selectedCustomer(),
  );

  // Agenda directa (sin proveedor ni horario específico)
  directBooking = signal(false);

  // QUI-1167: station-only path («Sin servicio»): uses a station marked «Usar sin servicio» from now on.
  // Never a future booking: scheduling ahead always needs a service (Rafael, 6-dic).
  readonly stationOnly = signal(false);
  private readonly allStations = signal<ServiceStation[]>([]);
  readonly stationOnlyStationId = signal<number | null>(null);
  readonly stationOnlyProviderId = signal('');
  /** The choice is offered only when the store has at least one active station that can be used without a service. */
  readonly serviceOptionalStations = computed(() =>
    this.allStations().filter((station) => station.status === 'active' && station.service_optional === true),
  );
  readonly stationOnlyStation = computed(
    () => this.serviceOptionalStations().find((station) => station.id === this.stationOnlyStationId()) ?? null,
  );
  readonly stationOnlyStationOptions = computed(() =>
    this.serviceOptionalStations().map((station) => ({ value: station.id, label: station.name })),
  );
  private readonly stationOnlyActiveProviders = computed(() =>
    (this.stationOnlyStation()?.providers ?? []).flatMap((entry) =>
      entry.provider && entry.provider.is_active ? [{ id: entry.provider_id, name: entry.provider.display_name }] : [],
    ),
  );
  readonly stationOnlyProviderLabel = computed(
    () => this.stationOnlyProviderOptions().find((option) => option.value === this.stationOnlyProviderId())?.label ?? '',
  );
  readonly stationOnlyProviderRequired = computed(() => {
    const station = this.stationOnlyStation();
    if (!station) return false;
    return (
      station.usage_rules?.provider_required === true ||
      (!station.provider_optional && this.stationOnlyActiveProviders().length > 0)
    );
  });
  readonly stationOnlyProviderOptions = computed(() => [
    ...(this.stationOnlyProviderRequired() ? [] : [{ value: '', label: 'Sin asignar' }]),
    ...this.stationOnlyActiveProviders().map((provider) => ({ value: String(provider.id), label: provider.name })),
  ]);
  /** Message when the picked time range does not fit the station's rental block; null when it is fine. */
  readonly stationOnlyBlockError = computed(() => {
    const block = Number(this.stationOnlyStation()?.rental_block_minutes ?? 0);
    const start = this.startTime();
    const end = this.endTime();
    if (!(block > 0) || !start || !end) return null;
    const toMinutes = (value: string) => {
      const [h = '0', m = '0'] = value.split(':');
      return Number(h) * 60 + Number(m);
    };
    let duration = toMinutes(end) - toMinutes(start);
    if (duration <= 0) duration += 24 * 60;
    return duration % block === 0 ? null : `La duración debe ser un múltiplo de ${block} minutos (bloque de la estación).`;
  });
  readonly stationOnlyCanContinue = computed(
    () =>
      !!this.stationOnlyStation() &&
      this.selectedDate() === this.todayString &&
      !!this.startTime() &&
      !!this.endTime() &&
      this.stationOnlyBlockError() === null &&
      (!this.stationOnlyProviderRequired() || !!this.stationOnlyProviderId()),
  );

  // Notes & Submit
  notes = signal('');
  submitting = signal(false);

  // Deposit of the chosen station (S15): `desk` = received now, `link` = payment page + held slot.
  readonly depositPolicy = computed(() => this.selectedStation()?.deposit_policy ?? 'none');
  readonly depositMinimum = computed(() => Number(this.selectedStation()?.deposit_amount ?? 0));
  readonly depositMode = signal<'none' | 'desk' | 'link'>('none');
  readonly depositAmount = signal(0);
  readonly depositMethod = signal<'cash' | 'bank_transfer' | 'card'>('cash');
  readonly depositMethodOptions = [
    { value: 'cash', label: 'Efectivo' },
    { value: 'bank_transfer', label: 'Transferencia' },
    { value: 'card', label: 'Tarjeta' },
  ];
  private depositRequestId = '';

  // "Cobro para reservar" of the chosen station: "Cobrar ahora" creates the booking, then registers the payment.
  readonly stationCharges = computed(
    () => this.requiresStation() && ((this.selectedStation()?.booking_prepay_mode ?? 'none') !== 'none' || !!this.rentalCharge()),
  );
  readonly chargeNow = signal(false);
  readonly prepayChoices = signal<DepositMethodChoice[]>([]);
  private readonly prepayRows = signal<StorePaymentMethod[]>([]);
  readonly prepayMethodId = signal<number | null>(null);
  readonly prepayAccountId = signal<number | null>(null);
  readonly prepayMethodOptions = computed(() => this.prepayChoices().map((c) => ({ value: c.id, label: c.label })));
  readonly prepayAccountOptions = computed(() => {
    const choice = this.prepayChoices().find((c) => c.id === this.prepayMethodId());
    if (!choice || choice.type !== 'bank_transfer') return [];
    const row = this.prepayRows().find((r) => Number(r.id) === choice.id);
    const accounts = (row?.custom_config?.['accounts'] ?? []) as Array<{ id?: number; bank_name?: string; account_number?: string }>;
    return accounts
      .filter((a) => Number.isInteger(Number(a.id)) && Number(a.id) > 0)
      .map((a) => ({ value: Number(a.id), label: [a.bank_name, a.account_number].filter(Boolean).join(' · ') || `Cuenta ${a.id}` }));
  });
  readonly chargeNowInvalid = computed(
    () =>
      this.chargeNow() &&
      (this.prepayMethodId() == null ||
        (this.prepayAccountOptions().length > 0 && this.prepayAccountId() == null) ||
        this.prepayAmountInvalid()),
  );

  /**
   * QUI-1166: rental of the chosen start and what reserving it asks. With a rental price (`rental`) the deposit is
   * the minimum payment of that rental, charged on the booking's order: «Cobrar ahora» (from the minimum up to the
   * whole rental) or a payment link, never as a consumable deposit. Other modes keep the deposit panel as before.
   */
  readonly stationQuote = signal<StationRentalQuote | null>(null);
  readonly rentalCharge = computed<StationBookingCharge | null>(() => {
    const charge = this.stationQuote()?.charge;
    return this.requiresStation() && charge?.mode === 'rental' ? charge : null;
  });
  /** Amount of «Cobrar ahora» on a rental charge. */
  readonly prepayAmount = signal<number | null>(null);
  readonly prepayAmountInvalid = computed(() => {
    const charge = this.rentalCharge();
    if (!charge || !this.chargeNow()) return false;
    const amount = Number(this.prepayAmount());
    return !(amount > 0) || amount < charge.min_amount || (charge.max_amount != null && amount > charge.max_amount);
  });
  /** A required deposit that is the rental minimum and is not charged now: the booking hands over the payment link. */
  readonly rentalSendsLink = computed(() => !!this.rentalCharge() && !this.chargeNow() && this.depositPolicy() === 'required');
  /** Payment link of the rental charge handed over after creating (amount of the link). */
  readonly linkedPrepayAmount = signal<number | null>(null);

  /** Only stations that charge to reserve are quoted; a failed quote keeps the previous behaviour. */
  private readonly stationQuoteLoader = effect((onCleanup) => {
    const station = this.selectedStation();
    const productId = Number(this.selectedService()?.id ?? 0);
    const variantId = this.selectedVariant()?.id ?? null;
    const date = this.selectedDate().slice(0, 10);
    const start = this.startTime();
    const charges = station?.deposit_policy === 'required' || (station?.booking_prepay_mode ?? 'none') !== 'none';
    untracked(() => this.stationQuote.set(null));
    if (!this.requiresStation() || !station?.id || !charges || !(productId > 0) || !date || !start) return;
    const sub = this.serviceStationsService
      .getRentalQuote(station.id, { product_id: productId, variant_id: variantId, date, start_time: start })
      .subscribe({
        next: (quote) => {
          this.stationQuote.set(quote);
          if (quote.charge.mode === 'rental') this.prepayAmount.set(quote.charge.min_amount);
        },
        error: () => this.stationQuote.set(null),
      });
    onCleanup(() => sub.unsubscribe());
  });

  // ---- Plan / paquete (QUI-1060) ----
  readonly planDetail = signal<ServicePlan | null>(null);
  readonly loadingPlan = signal(false);
  /** Modo `both`: true = evento programado, false = fecha libre. */
  readonly planUseDeparture = signal(true);
  readonly planDepartureId = signal<number | null>(null);
  readonly paxAdults = signal(1);
  readonly paxChildren = signal(0);

  /** Service rule fields of the selected package, with the stored days of the plan (legacy rows). */
  private readonly planRuleFields = computed(() => {
    const service = this.selectedService();
    return {
      service_pricing_type: service?.service_pricing_type ?? null,
      service_duration_minutes: service?.service_duration_minutes ?? null,
      service_duration_unit: service?.service_duration_unit ?? null,
      plan_duration_days: this.planDetail()?.plan_duration_days ?? service?.plan_duration_days ?? null,
    };
  });
  /** Package in any duration unit (days, hours or minutes): booked as a plan with people and a group price. */
  readonly isPlan = computed(
    () =>
      isGroupPackage(this.selectedService()) &&
      isBookedPlan({ is_plan: !!this.planDetail()?.is_plan }, this.selectedVariant()),
  );
  /** Package of one or more days: departure date, return date, no time slot. */
  readonly isMultiDayPlanBooking = computed(() => this.isPlan() && isMultiDayPlan(this.planRuleFields()));
  readonly planDays = computed(() => planDaysOf(this.planRuleFields()) ?? 0);
  readonly planMode = computed(() => this.planDetail()?.plan_departure_mode ?? 'on_demand');
  /** La reserva usa un evento programado (modo fixed, o both con el interruptor en «Evento programado»). */
  readonly planUsesDeparture = computed(
    () => this.isPlan() && (this.planMode() === 'fixed' || (this.planMode() === 'both' && this.planUseDeparture())),
  );
  readonly openDepartures = computed(() =>
    (this.planDetail()?.departures ?? []).filter((d) => d.status === 'open' && d.seats_available > 0),
  );
  readonly departureOptions = computed(() =>
    this.openDepartures().map((d) => ({
      value: d.id,
      label: `${this.formatDate(d.departure_date)}${d.departure_time ? ` ${d.departure_time}` : ''} · ${d.seats_available} ${d.seats_available === 1 ? 'cupo' : 'cupos'}`,
    })),
  );
  readonly selectedDeparture = computed(
    () => this.openDepartures().find((d) => d.id === this.planDepartureId()) ?? null,
  );
  /**
   * The plan needs no time step: a multi-day plan takes the whole days; an hourly plan on a
   * departure with a departure time starts at that time. Otherwise the normal time step runs.
   */
  readonly planBooksByDate = computed(
    () =>
      this.isPlan() &&
      (this.isMultiDayPlanBooking() || (this.planUsesDeparture() && !!this.selectedDeparture()?.departure_time)),
  );
  readonly planTotalPax = computed(() => (Number(this.paxAdults()) || 0) + (Number(this.paxChildren()) || 0));
  /** Ticket A: a package of N days ends N × 24 h after its entry (departure + N, same time). */
  readonly planReturnDate = computed(() => {
    const date = this.selectedDate();
    return this.isMultiDayPlanBooking() && date ? computePlanEndDate(date, this.planDays()) : '';
  });
  /**
   * PR #1701 r2 (P2-1): entry hour the desk picks for a package of days booked on a free
   * date when the service has no arrival time ('' = 00:00, as before).
   */
  readonly planEntryInput = signal('');
  /** The package of days asks its entry hour: free date and no arrival time configured. */
  readonly planAsksEntryTime = computed(
    () => this.isMultiDayPlanBooking() && !this.planUsesDeparture() && !this.arrivalTime(),
  );
  /**
   * Entry (and end) time of a package of days: the service arrival time, else the hour
   * picked on a free date, else 00:00 (as the backend).
   */
  readonly planEntryTime = computed(
    () => this.arrivalTime() ?? ((this.planAsksEntryTime() && this.planEntryInput()) || '00:00'),
  );
  /**
   * PR #1701 r2 (P1-1): a package of days on a free date whose service requires a
   * professional keeps the guide busy for its N × 24 h: the desk picks one or leaves it to
   * the automatic assignment (the backend assigns a free one and checks the agenda). An
   * event package (departure) keeps booking without a professional.
   */
  readonly planNeedsProvider = computed(
    () => this.isMultiDayPlanBooking() && !this.isFreeBooking() && !this.planUsesDeparture(),
  );
  readonly planProviderOptions = computed(() => [
    { value: '', label: 'Asignar automáticamente' },
    ...this.providers().map((provider) => ({ value: String(provider.id), label: providerDisplayName(provider) })),
  ]);
  readonly planPrice = computed(() => {
    const plan = this.planDetail();
    const service = this.selectedService();
    return resolvePlanPackagePrice({
      adults: Number(this.paxAdults()) || 0,
      children: Number(this.paxChildren()) || 0,
      departureOverride: this.planUsesDeparture() ? this.selectedDeparture()?.price_override : null,
      basePrice: plan?.base_price ?? service?.base_price,
      priceMode: plan?.plan_price_mode ?? service?.plan_price_mode,
      minPax: plan?.plan_min_pax,
      maxPax: plan?.plan_max_pax,
    });
  });
  /**
   * Server quote of the plan (`POST /store/service-plans/:id/quote`): same resolution the
   * booking and its order use, with the chosen variant, sale price, event price and taxes.
   * The local `planPrice` only validates the group instantly; the price shown is this one.
   */
  readonly planQuote = signal<PlanQuote | null>(null);
  readonly planQuoteError = signal<string | null>(null);
  /**
   * r4 P2-1: the local check only validates the group (minimum/maximum). A plan whose own
   * base price is 0 is still priced by the server (variant or sale price), so `no_price`
   * does not block: the quote decides.
   */
  readonly planGroupValid = computed(() => {
    const result = this.planPrice();
    return result.ok || result.reason === 'no_price';
  });
  /** A price can be shown: the server quote, or the local one while it answers. */
  readonly planHasPrice = computed(() => this.planQuote() != null || this.planPrice().ok);
  private readonly planQuoteRequest = computed<{ key: string; pid: number; body: PlanQuoteBody } | null>(() => {
    if (!this.isPlan() || !this.planGroupValid()) return null;
    const pid = Number(this.selectedService()?.id);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    const departureId = this.planUsesDeparture() ? this.planDepartureId() : null;
    if (this.planUsesDeparture() && departureId == null) return null;
    const date = this.selectedDate() || undefined;
    const variantId = this.selectedVariant()?.id ?? null;
    const body: PlanQuoteBody = {
      ...(date ? { date } : {}),
      ...(departureId != null ? { departure_id: departureId } : {}),
      pax_adults: Number(this.paxAdults()) || 0,
      pax_children: Number(this.paxChildren()) || 0,
      ...(variantId ? { product_variant_id: Number(variantId) } : {}),
    };
    return { key: JSON.stringify([pid, body]), pid, body };
  });
  private readonly planQuoteSub = toObservable(this.planQuoteRequest)
    .pipe(
      distinctUntilChanged((a, b) => (a?.key ?? '') === (b?.key ?? '')),
      tap(() => {
        this.planQuote.set(null);
        this.planQuoteError.set(null);
      }),
      switchMap((req) =>
        req === null
          ? of(null)
          : this.plansService.quote(req.pid, req.body).pipe(
              map((quote) => ({ quote: quote ?? null, error: null as string | null })),
              catchError((err) =>
                of({ quote: null, error: extractApiErrorMessage(err) || 'No se pudo calcular el precio del plan.' }),
              ),
            ),
      ),
      takeUntilDestroyed(),
    )
    .subscribe((result) => {
      if (result === null) return;
      this.planQuote.set(result.quote);
      this.planQuoteError.set(result.error);
    });

  /** Price shown for the plan: the server total with taxes; 0 when none applies. */
  readonly planPriceValue = computed(() => {
    const quote = this.planQuote();
    if (quote) return Number(quote.final_price ?? quote.price);
    const result = this.planPrice();
    return result.ok ? result.price : 0;
  });
  /** Server line text («Tour (4 personas × $850.000)»); the local summary until it answers. */
  readonly planPriceText = computed(() => {
    const quote = this.planQuote();
    if (quote?.label) return quote.label;
    const result = this.planPrice();
    return result.ok ? planPriceSummary(result, (value) => this.injector.get(CurrencyFormatService).format(value)) : '';
  });
  /**
   * QUI-1158 pulido: what the booking's order charges without an edit (taxes included):
   * the server quote of a plan, or the catalog price of a simple service. Null while a plan
   * has no quote yet, so nothing can be edited against an unknown price.
   */
  readonly chargedPrice = computed<number | null>(() => {
    if (this.isPlan()) return this.planQuote() ? this.planPriceValue() : null;
    const service = this.selectedService();
    const price = Number(service?.final_price ?? service?.base_price ?? 0);
    return Number.isFinite(price) ? price : 0;
  });
  /**
   * QUI-1158 pulido: «Nueva reserva» edits the price with the calendar rule (QUI-1165): the
   * service allows price editing and the user holds `store:pos:price_override`; the server
   * checks it again. Not in the POS (its cart edits the line) nor for a station rental
   * (the booking has no order to charge it on).
   */
  readonly canEditPrice = computed(() => {
    const service = this.selectedService();
    if (this.posMode() || this.requiresStation() || this.chargedPrice() === null) return false;
    // Only a service that allows editing needs the session (resolved on demand).
    if (service?.allow_pos_price_override !== true) return false;
    const auth = this.injector.get(AuthFacade);
    return canOverrideBookingPrice(service, auth.userPermissions(), auth.userRoles());
  });
  /** Edit and the service, group and price it was made for: changing any discards it. */
  private readonly priceEditState = signal<{ key: string; edit: BookingPriceEdit } | null>(null);
  private readonly priceEditKey = computed(() =>
    JSON.stringify([
      this.selectedService()?.id ?? null,
      this.chargedPrice(),
      this.isPlan() ? [this.paxAdults(), this.paxChildren(), this.planDepartureId()] : null,
    ]),
  );
  readonly priceEdit = computed<BookingPriceEdit | null>(() => {
    const state = this.priceEditState();
    return state && state.key === this.priceEditKey() ? state.edit : null;
  });

  onPriceEdit(edit: BookingPriceEdit | null): void {
    this.priceEditState.set(edit ? { key: this.priceEditKey(), edit } : null);
  }

  /** Visible hint when the chosen date already passed (plans only). */
  readonly planPastDateMessage = computed(() =>
    this.isPlan() && this.selectedDate() && this.selectedDate() < this.todayString
      ? 'Esa fecha ya pasó. Elige hoy o una fecha futura.'
      : null,
  );
  /** Why the plan cannot be booked yet (price, seats); null when it can. */
  readonly planBlockReason = computed<string | null>(() => {
    if (!this.isPlan()) return null;
    const price = this.planPrice();
    if (!price.ok && price.reason !== 'no_price') {
      const plan = this.planDetail();
      return planPriceFailureMessage(price.reason, this.planTotalPax(), plan?.plan_min_pax, plan?.plan_max_pax);
    }
    const departure = this.selectedDeparture();
    if (this.planUsesDeparture() && departure && this.planTotalPax() > departure.seats_available) {
      return `Solo quedan ${departure.seats_available} ${departure.seats_available === 1 ? 'cupo' : 'cupos'} en este evento.`;
    }
    // The server refused the quote (closed day, event no longer open, ...): same answer as the booking.
    return this.planQuoteError();
  });
  /** Servicio normal de varios días: la fecha fin se calcula sola (N x 24 h). Los de horas no cambian. */
  readonly isMultiDayService = computed(
    () => this.selectedService()?.service_duration_unit === 'day' && !this.isPlan() && !this.loadingPlan(),
  );

  /**
   * Duration in minutes of what is booked (0 when unknown): the chosen variant first, then
   * the service — same precedence as the backend availability (`variant ?? product`).
   */
  private readonly serviceDurationMinutes = computed(() => {
    for (const source of [this.selectedVariant(), this.selectedService()]) {
      const value = Number(source?.service_duration_minutes);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return 0;
  });

  /**
   * QUI-1123 r3/r4 (Rafael): every service keeps its grid and also gets an entry every 30 min
   * (30 and 60 min services included), so its spans may overlap (the backend returns both
   * grids, merged). A package on a free agenda follows the same rule; a package booked by
   * date or on a fixed departure time has no time step.
   */
  readonly usesEntryStep = computed(() => !this.planBooksByDate());

  /**
   * QUI-1155: services of 12 h or more only need their ENTRY inside the professional's
   * hours (they run past the closing time by design); shorter ones fit whole.
   */
  readonly isLongService = computed(
    () => isLongServiceSpan(this.serviceDurationMinutes()) && !this.planBooksByDate(),
  );

  /**
   * Row height of the day grid: the 30 min entry step, or the duration of a shorter service
   * (QUI-1123 r4: a 15 or 20 min service keeps its 15 or 20 min rows); the duration only for
   * a package booked by date or on a fixed departure time.
   */
  readonly calendarSlotMinutes = computed(() => {
    const duration = this.serviceDurationMinutes() || 30;
    return this.usesEntryStep() ? Math.min(AGENDA_ENTRY_STEP_MINUTES, duration) : duration;
  });

  /**
   * QUI-1123: end of the booking, exactly the service duration after the entry time
   * (start time, else the arrival time, else 00:00): a service of N days ends N x 24 h
   * later. Read-only; the backend derives the same end and ignores another one.
   */
  private readonly computedEnd = computed<{ date: string; time: string; daysLater: number } | null>(() => {
    const date = (this.selectedDate() || '').split('T')[0];
    const duration = this.serviceDurationMinutes();
    if (!date || !duration || this.isPlan() || this.loadingPlan()) return null;
    const startRef = this.startTime() || this.arrivalTime() || '00:00';
    const [h = 0, m = 0] = startRef.split(':').map(Number);
    const total = (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0) + duration;
    const daysLater = Math.floor(total / 1440);
    const base = new Date(`${date}T00:00:00Z`);
    if (isNaN(base.getTime())) return null;
    base.setUTCDate(base.getUTCDate() + daysLater);
    const minutes = total % 1440;
    return {
      date: base.toISOString().slice(0, 10),
      time: this.minutesToTime(minutes),
      daysLater,
    };
  });

  /**
   * QUI-1123 r1 P1-1: a station rental priced by time (`station_rate`) chooses its own
   * end, any multiple of its block (e.g. a one-day block rented for three days).
   */
  readonly isStationRate = computed(
    () => this.requiresStation() && this.selectedService()?.rental_pricing_mode === 'station_rate',
  );
  /** End date picked by hand for a `station_rate` rental of several days; empty = derived by the backend. */
  readonly stationEndDate = signal('');
  /**
   * QUI-1123: the end comes from the duration (N x 24 h) and the backend imposes it:
   * services of a full day or more, except `station_rate` rentals.
   */
  readonly endFromDuration = computed(
    () => this.serviceDurationMinutes() >= MULTI_DAY_SERVICE_MINUTES && !this.isStationRate() && !this.isPlan(),
  );

  /**
   * End date (YYYY-MM-DD) sent as `end_date`: the one picked for a `station_rate` rental,
   * else the one computed from the duration (QUI-1123); empty when unknown.
   */
  readonly endDate = computed(() =>
    this.isStationRate() ? this.stationEndDate() : (this.computedEnd()?.date ?? ''),
  );
  /** End time (HH:mm): the chosen one for a `station_rate` rental, else computed from the duration. */
  readonly computedEndTime = computed(() =>
    this.isStationRate() ? this.endTime() || this.getEndTime() : (this.computedEnd()?.time ?? ''),
  );
  /** Whole days between the entry date and the end (picked or computed). */
  private readonly endDaysLater = computed(() => {
    const picked = this.isStationRate() ? this.stationEndDate() : '';
    if (!picked) return this.computedEnd()?.daysLater ?? 0;
    const start = Date.parse(`${(this.selectedDate() || '').split('T')[0]}T00:00:00Z`);
    const end = Date.parse(`${picked}T00:00:00Z`);
    return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.round((end - start) / 86_400_000)) : 0;
  });
  /** End day shown in the hints: the picked one, else the computed one. */
  private readonly shownEndDate = computed(
    () => (this.isStationRate() && this.stationEndDate()) || this.computedEnd()?.date || '',
  );

  /**
   * QUI-1090 F8 / P1-2: a service booked by date (one day or more, free booking, no
   * station; `isDateOnlyBookingService`) asks only the start date. With a provider or a
   * station the time step, the slots and the availability check stay as before, and
   * «Reservar ahora» follows the hourly path.
   */
  readonly isDaysService = computed(
    () => isDateOnlyBookingService(this.selectedService()) && !this.isPlan() && !this.loadingPlan(),
  );
  /** Arrival time (HH:mm) configured on the service, shown instead of a time picker. */
  readonly arrivalTime = computed(() => arrivalTimeLabel(this.selectedService()));

  /** QUI-1090 F9: in free booking the provider is optional; chosen at step 0 or left unassigned. */
  readonly freeProviderOptions = computed(() => [
    { value: '', label: 'Sin asignar' },
    ...this.providers().map((provider) => ({ value: String(provider.id), label: providerDisplayName(provider) })),
  ]);

  private readonly planLoader = effect(() => {
    const service = this.selectedService();
    untracked(() => this.loadPlan(service));
  });

  /** The hint is shown when the end is not after the start: the booking then ends the next day (S21). */
  readonly endsNextDay = computed(() => {
    const start = this.startTime();
    const end = this.endTime();
    return !!start && !!end && end <= start;
  });
  /**
   * Hint for bookings that end on another day: the real end day when it is 2+ days later
   * (services of several days, QUI-1123), «el día siguiente» for the overnight case.
   */
  readonly endDayHint = computed<string | null>(() => {
    if (this.endDaysLater() >= 2) return `termina el ${this.formatDate(this.shownEndDate())}`;
    if (this.endDaysLater() === 1 || this.endsNextDay()) return 'termina el día siguiente';
    return null;
  });
  /** Booking created with a payment link: the modal stays open to hand the link over. */
  readonly linkedBooking = signal<Booking | null>(null);
  readonly paymentUrl = signal<string | null>(null);
  readonly rotatingLink = signal(false);

  /** Hold expiry of the unpaid deposit, shown next to the link. */
  readonly holdExpiresAt = computed(() => this.linkedBooking()?.deposit?.pending_request?.expires_at ?? null);

  readonly depositInvalid = computed(() => {
    // QUI-1166: with a rental price the deposit is the rental minimum («Cobro para reservar»), not this panel.
    if (this.rentalCharge()) return false;
    if (!this.requiresStation() || this.depositMode() === 'none') return this.depositPolicy() === 'required';
    const amount = this.depositAmount();
    return !(amount > 0) || amount < this.depositMinimum();
  });

  private readonly stationDepositDefaults = effect(() => {
    const station = this.selectedStation();
    untracked(() => {
      const policy = station?.deposit_policy ?? 'none';
      this.depositAmount.set(Number(station?.deposit_amount ?? 0));
      this.depositMode.set(policy === 'required' ? 'link' : 'none');
    });
  });

  // Repetir (S19): when on, the series form creates the bookings instead of the single "Crear Reserva".
  repeating = signal(false);
  readonly seriesBase = computed<SeriesBase | null>(() => {
    const service = this.selectedService();
    const customer = this.selectedCustomer();
    const end = this.endTime() || this.getEndTime();
    if (!service || !customer || !this.selectedDate() || !this.startTime() || !end) return null;
    return {
      customer_id: customer.id,
      product_id: service.id,
      product_variant_id: this.selectedVariant()?.id || undefined,
      station_id: this.requiresStation() ? this.selectedStation()?.id : undefined,
      provider_id: this.selectedProvider()?.id || undefined,
      start_date: this.selectedDate(),
      start_time: this.startTime(),
      end_time: end,
      notes: this.notes() || undefined,
      channel: this.selectedChannel(),
    };
  });

  // Channel options
  readonly channelOptions = [
    { value: 'pos', label: 'POS' },
    { value: 'ecommerce', label: 'E-commerce' },
    { value: 'whatsapp', label: 'WhatsApp' },
  ];

  // Computed signals
  readonly wizardSteps = computed<StepsLineItem[]>(() => {
    if (this.stationOnly()) return [{ label: 'Estación' }, { label: 'Cliente' }, { label: 'Confirmación' }];
    if (this.planBooksByDate()) {
      return [{ label: 'Servicio' }, { label: 'Cliente' }, { label: 'Confirmación' }];
    }
    const days = this.isDaysService();
    if (this.isFreeBooking()) {
      return [
        { label: 'Servicio' },
        ...(days ? [] : [{ label: 'Horario' }]),
        { label: 'Cliente' },
        { label: 'Confirmación' },
      ];
    }
    return [
      { label: 'Servicio' },
      { label: 'Proveedor' },
      ...(days ? [] : [{ label: 'Horario' }]),
      { label: 'Cliente' },
      { label: 'Confirmación' },
    ];
  });

  readonly totalSteps = computed(() => this.wizardSteps().length);

  readonly filteredServices = computed(() => {
    const all = this.services();
    const query = this.serviceSearch().toLowerCase().trim();
    if (!query) return all.slice(0, 5);
    return all.filter(s => s.name?.toLowerCase().includes(query));
  });

  readonly requiresStation = computed(() => this.selectedService()?.requires_station === true);
  readonly compatibleStations = computed(() => {
    const serviceId = this.selectedService()?.id;
    const providerId = this.selectedProvider()?.id;
    return this.stations().filter((station) =>
      station.status === 'active' &&
      station.services?.some((entry) => entry.product_id === serviceId) &&
      (!providerId || station.providers?.some((entry) => entry.provider_id === providerId)),
    );
  });
  /**
   * Servicio que se presta en estación: solo los proveedores asignados a alguna
   * estación activa que ofrece ese servicio (Configurar estación → Proveedores).
   */
  readonly visibleProviders = computed(() => {
    const all = this.providers();
    if (!this.requiresStation()) return all;
    const serviceId = this.selectedService()?.id;
    const allowed = new Set(
      this.stations()
        .filter((station) => station.status === 'active' && station.services?.some((entry) => entry.product_id === serviceId))
        .flatMap((station) => station.providers?.map((entry) => entry.provider_id) ?? []),
    );
    return all.filter((provider) => allowed.has(provider.id));
  });
  readonly stationOptions = computed(() => this.compatibleStations().map((station) => ({ value: station.id, label: station.name })));

  readonly hasMoreServices = computed(() => {
    return !this.serviceSearch() && this.services().length > 5;
  });

  // Dynamic step numbers
  // Un plan salta proveedor y horario: Servicio → Cliente → Confirmación.
  readonly providerStep = computed(() => (this.stationOnly() || this.planBooksByDate() || this.isFreeBooking() ? -1 : 1));
  /** Plans and day-long services have no time step (QUI-1090 F8). */
  readonly slotStep = computed(() =>
    this.stationOnly() || this.planBooksByDate() || this.isDaysService() ? -1 : this.isFreeBooking() ? 1 : 2,
  );
  readonly customerStep = computed(() => (this.providerStep() >= 0 ? 1 : 0) + (this.slotStep() >= 0 ? 1 : 0) + 1);
  readonly confirmStep = computed(() => this.customerStep() + 1);

  /**
   * Free slots for the SELECTED day only. The wizard's step 3 (Horario)
   * now renders a single-day view, so we filter at the component level
   * instead of asking the user to pick from a 7-day grid.
   *
   * Past-time filter: when the selected day is TODAY, drop any slot
   * whose start time is already in the past. The backend hands us the
   * full day-availability (it doesn't know that "now" is 15:24 and
   * 10:00 is long gone) and the user must not be allowed to book into
   * the past. For future days we keep every slot — a "10:00 AM"
   * tomorrow is still bookable. We do NOT filter `dayBookings` because
   * those carry their own expired → "VENCIDA" treatment via
   * `isBookingExpired()` in the day-view.
   *
   * We re-read `new Date()` on every evaluation instead of caching
   * `todayString` once: the modal can sit open across the midnight
   * boundary or stay open while the user picks a new date. Caching
   * "today" at init would let stale slots slip through the filter.
   */
  readonly dayFreeSlots = computed<FreeSlot[]>(() => {
    const rawDate = this.selectedDate();
    if (!rawDate) return [];
    const date = rawDate.split('T')[0];
    const slots = this.freeSlotsByDate()[date] || [];
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (date !== today) return slots;
    return slots.filter((s) => {
      const [h, m] = s.start.split(':').map(Number);
      return h * 60 + m > now.getHours() * 60 + now.getMinutes();
    });
  });

  /**
   * Bookings for the SELECTED day only. Used to render the busy blocks
   * (red) on top of the day-view.
   */
  readonly dayBookings = computed<Booking[]>(() => {
    const date = this.selectedDate();
    if (!date) return [];
    return this.bookingsByDate()[date] || [];
  });

  /**
   * Total free slots for the selected day. Drives the empty-state
   * message when no slots are available — without this, the day-view
   * shows an empty grid and the user has no idea why.
   */
  readonly freeSlotsCount = computed(() => this.dayFreeSlots().length);

  /**
   * Unavailable slots for the selected day — gaps in the provider's
   * working schedule (outside their blocks, including lunch breaks).
   * Rendered as red blocks in the day-view so the user sees at a glance
   * which times are off-limits. Returns `[]` when:
   *   - No provider selected ("Cualquiera" — we don't know whose schedule
   *     applies until backend assignment happens)
   *   - No schedule loaded yet for the selected provider
   *
   * Each gap is split into `slotMinutes`-sized chunks so the visual
   * granularity matches free-slots and bookings — the eye can scan the
   * day in uniform rows.
   */
  readonly unavailableSlots = computed<FreeSlot[]>(() => {
    const date = this.selectedDate();
    const blocks = this.providerScheduleBlocks();
    if (!date) return [];

    // QUI-1155: long services list an entry every 30 min, so the gaps are chunked at the
    // entry step, not at the duration (same rows as the day grid).
    const slotMinutes = this.calendarSlotMinutes();
    const dayOfWeek = new Date(date + 'T12:00:00').getDay();

    // Fallback "Cualquiera": sin proveedor seleccionado no hay
    // `providerScheduleBlocks` cargados, pero el backend ya nos devolvió
    // los slots reales via `dayFreeSlots()`. Pintamos como ROJO los huecos
    // entre [DAY_START, primer slot real], entre slots reales, y entre
    // [último slot real, DAY_END]. Así el operador ve a simple vista que
    // una franja como 7-9 AM está cerrada (p.ej. la tienda abre a las 9)
    // aunque él haya dejado "Cualquiera" como proveedor.
    if (!blocks.length) {
      const freeSlots = this.dayFreeSlots();
      if (!freeSlots.length) return [];
      const DAY_START = 7 * 60;
      const DAY_END = 22 * 60;
      return this.computeGapsAroundFreeSlots(freeSlots, DAY_START, DAY_END, slotMinutes);
    }

    // Provider path (existing logic).

    // Convert schedule blocks for this day-of-week into minute ranges sorted by start.
    // An end at or before the start ends the next day, like the backend: "2PM - 12AM"
    // closes at midnight (840–1440), and PR #1667 r3 P1-B «24 horas» (00:00–00:00 →
    // 0–1440) and night shifts (18:00–06:00 → 1080–1800) read as real spans, plus the
    // previous day's night shift that spills past midnight: it covers the morning until
    // it ends, so the day's red edge starts there.
    const daySpans = this.providerSpansForDay(blocks, dayOfWeek);
    const sortedBlocks = daySpans.filter((span) => !span.spill);
    const spillEnd = Math.max(0, ...daySpans.filter((span) => span.spill).map((span) => span.end));

    const DAY_START = 7 * 60;
    const DAY_END = 22 * 60;

    // If the provider doesn't work this day at all, use the SAME gap logic
    // as the "Cualquiera" fallback above: paint ROJO only the gaps between
    // the free slots the backend actually returned (via storeWindow /
    // genericSlots), not the entire day. The previous "split entire day
    // into red slots" approach double-painted over the green free-slot
    // overlay — because the green block is rgba(34,197,94,0.16), the red
    // "NO DISPONIBLE" label showed through, making the same slot read as
    // both "DISPONIBLE" and "NO DISPONIBLE" at once.
    //
    // If the backend returned zero free slots (store closed / no capacity),
    // we fall back to marking the whole day red — this preserves the
    // legacy behavior so the operator still sees "this day is dead" instead
    // of an empty grid that hides WHY nothing is available.
    if (!sortedBlocks.length) {
      const freeSlots = this.dayFreeSlots();
      if (!freeSlots.length) {
        return this.splitRangeIntoSlots(DAY_START, DAY_END, slotMinutes);
      }
      return this.computeGapsAroundFreeSlots(freeSlots, DAY_START, DAY_END, slotMinutes);
    }

    // Build the GAPS between blocks + day edges — these are the times the
    // provider is NOT working, regardless of whether the gap is before the
    // first block, between blocks, or after the last block.
    // Separamos los huecos en dos categorías porque llevan tratamientos
    // visuales distintos:
    //   * edgeGaps  → antes del primer bloque / después del último
    //                 (la tienda aún no abrió o ya cerró). Se pintan rojo
    //                 SIEMPRE — son un hecho del horario, no del reloj.
    //                 "8 AM cuando el store abre 9" debe verse rojo aunque
    //                 ya sean las 11 AM del día (es un hecho histórico:
    //                 a las 8 AM el local estaba cerrado).
    //   * midGaps   → entre bloques (almuerzo / split-shift). Para HOY se
    //                 filtran los ya pasados para no ensuciar la vista.
    const edgeGaps: { start: number; end: number }[] = [];
    const midGaps: { start: number; end: number }[] = [];
    const openFrom = Math.max(DAY_START, spillEnd);
    if (sortedBlocks[0].start > openFrom) {
      edgeGaps.push({ start: openFrom, end: sortedBlocks[0].start });
    }
    for (let i = 0; i < sortedBlocks.length - 1; i++) {
      if (sortedBlocks[i + 1].start > sortedBlocks[i].end) {
        midGaps.push({ start: sortedBlocks[i].end, end: sortedBlocks[i + 1].start });
      }
    }
    const lastBlock = sortedBlocks[sortedBlocks.length - 1];
    if (lastBlock.end < DAY_END) {
      edgeGaps.push({ start: lastBlock.end, end: DAY_END });
    }

    const edgeSlots = edgeGaps.flatMap((g) => this.splitRangeIntoSlots(g.start, g.end, slotMinutes));
    const midSlotsAll = midGaps.flatMap((g) => this.splitRangeIntoSlots(g.start, g.end, slotMinutes));

    // Past-time filter: aplica SOLO a midGaps (huecos intermedios como
    // almuerzos). Los edgeGaps (antes de apertura / después de cierre)
    // permanecen rojos siempre — son un hecho del horario, no del reloj.
    //
    // Normalize `date` a YYYY-MM-DD: `selectedDate()` viene como string
    // local, pero `date` aquí puede llegar con sufijo "T00:00:00.000Z"
    // por otra ruta de código; lo recortamos para comparar de forma
    // confiable contra `today` (también YYYY-MM-DD).
    const todayDate = date.split('T')[0];
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (todayDate !== today) return [...edgeSlots, ...midSlotsAll];
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const midSlots = midSlotsAll.filter((s) => {
      const [h, m] = s.start.split(':').map(Number);
      return h * 60 + m > nowMinutes;
    });
    return [...edgeSlots, ...midSlots];
  });

  /**
   * Given the free slots the backend returned for the day, return the
   * gaps between them and the day edges (DAY_START..DAY_END) split into
   * `step`-minute chunks. Those gaps are what we paint as red
   * "NO DISPONIBLE" — the inverse projection of "where there's no
   * availability".
   *
   * Shared by the "Cualquiera" fallback (no provider selected) and the
   * "provider without blocks for this day" path. Before this helper
   * existed, each path duplicated the gap-computation logic AND the
   * provider path took a shortcut (mark the whole day red) that caused
   * the green free-slot overlay to show a red "NO DISPONIBLE" label
   * bleeding through, making the same slot read as both DISPONIBLE and
   * NO DISPONIBLE.
   */
  private computeGapsAroundFreeSlots(
    freeSlots: FreeSlot[],
    dayStart: number,
    dayEnd: number,
    step: number,
  ): FreeSlot[] {
    const freeAsRanges = freeSlots
      .map((s) => ({ start: this.timeToMinutes(s.start), end: this.timeToMinutes(s.end) }))
      .filter((r) => r.end > r.start)
      .sort((a, b) => a.start - b.start);
    if (!freeAsRanges.length) return [];

    const gaps: { start: number; end: number }[] = [];
    if (freeAsRanges[0].start > dayStart) {
      gaps.push({ start: dayStart, end: freeAsRanges[0].start });
    }
    for (let i = 0; i < freeAsRanges.length - 1; i++) {
      if (freeAsRanges[i + 1].start > freeAsRanges[i].end) {
        gaps.push({ start: freeAsRanges[i].end, end: freeAsRanges[i + 1].start });
      }
    }
    const last = freeAsRanges[freeAsRanges.length - 1];
    if (last.end < dayEnd) {
      gaps.push({ start: last.end, end: dayEnd });
    }
    return gaps.flatMap((g) => this.splitRangeIntoSlots(g.start, g.end, step));
  }

  /**
   * Split a minute range [start, end) into consecutive `step`-minute slots.
   * Used by `unavailableSlots` to chunk gaps into uniform visual rows that
   * match the free-slot and booking-block granularity.
   */
  private splitRangeIntoSlots(start: number, end: number, step: number): FreeSlot[] {
    const slots: FreeSlot[] = [];
    for (let t = start; t + step <= end; t += step) {
      slots.push({
        start: this.minutesToTime(t),
        end: this.minutesToTime(t + step),
      });
    }
    return slots;
  }

  /**
   * Inverse of `timeToMinutes`. Returns "HH:mm" for a minute-of-day count.
   */
  private minutesToTime(minutes: number): string {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  /**
   * Formats a "HH:mm" wall-clock string into the user-facing 12-hour
   * label ("8:00 AM"). Used in toast messages so the operator can see
   * exactly which slot they tried to book. Mirrors the day-view's own
   * `formatTime` so the labels match between the slot grid and the toast.
   */
  private formatTime12h(time: string): string {
    const [hStr = '0', mStr = '0'] = (time ?? '').split(':');
    const h = Number(hStr);
    const m = Number(mStr);
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
  }

  readonly canGoNext = computed(() => {
    const step = this.currentStep();
    // QUI-1167: station-only path; the customer step is optional.
    if (this.stationOnly()) return step === 0 ? this.stationOnlyCanContinue() : step === this.customerStep();
    // Step 0: Service + Date required AND date must not be in the past.
    // String comparison works for "YYYY-MM-DD" (lexicographic == chronological)
    // and avoids Date-parsing timezone surprises.
    if (step === 0) {
      if (!this.selectedService() || !this.selectedDate()) return false;
      if (this.loadingPlan()) return false;
      if (this.isPlan()) {
        if (this.planUsesDeparture() && !this.selectedDeparture()) return false;
        if (this.planBlockReason() !== null) return false;
        if (this.planBooksByDate()) return this.selectedDate() >= this.todayString;
      }
      if (this.requiresStation() && !this.selectedStation()) return false;
      if (this.isStationRate() && this.stationEndDate() && this.stationEndDate() < this.selectedDate()) return false;
      return this.selectedDate() >= this.todayString;
    }
    // Provider step (only in provider mode)
    if (step === this.providerStep()) {
      return !this.requiresStation() || !!this.selectedStation();
    }
    // Slot step
    if (step === this.slotStep()) return !!this.startTime() && !!this.endTime();
    // Customer step
    if (step === this.customerStep()) return !!this.selectedCustomer();
    return false;
  });

  private searchSubject = new Subject<string>(); // LEGÍTIMO — debounceTime+switchMap customer search stream

  constructor() {
    // Debounced customer search
    this.searchSubject.pipe(
      debounceTime(300),
      switchMap(query => {
        if (query.length < 2) return of([]);
        this.searchingCustomers.set(true);
        const params = new HttpParams().set('search', query).set('limit', '5');
        return this.http.get<any>(`${environment.apiUrl}/store/customers`, { params });
      }),
      takeUntilDestroyed(),
    ).subscribe({
      next: (response) => {
        const data = response?.data || response || [];
        this.customers.set(Array.isArray(data) ? data : []);
        this.searchingCustomers.set(false);
      },
      error: () => this.searchingCustomers.set(false),
    });
  }

  onOpen(): void {
    this.currentStep.set(0);
    this.priceEditState.set(null);
    this.services.set([]);
    this.serviceSearch.set('');
    this.selectedService.set(null);
    this.stations.set([]);
    this.selectedStation.set(null);
    this.loadingStations.set(false);
    this.selectedDate.set('');
    this.stationEndDate.set('');
    this.planDetail.set(null);
    this.planUseDeparture.set(true);
    this.planDepartureId.set(null);
    this.paxAdults.set(1);
    this.paxChildren.set(0);
    this.selectedChannel.set('pos');
    this.providers.set([]);
    this.selectedProvider.set(null);
    this.isFreeBooking.set(false);
    this.availableSlots.set([]);
    this.selectedSlot.set(null);
    this.startTime.set('');
    this.endTime.set('');
    this.skipAvailabilityCheck.set(false);
    this.customerSearch.set('');
    this.customers.set([]);
    this.selectedCustomer.set(null);
    this.notes.set('');
    this.submitting.set(false);
    this.linkedBooking.set(null);
    this.paymentUrl.set(null);
    this.linkedPrepayAmount.set(null);
    this.prepayAmount.set(null);
    this.depositMode.set('none');
    this.depositAmount.set(0);
    this.depositMethod.set('cash');
    this.chargeNow.set(false);
    this.prepayAccountId.set(null);
    this.depositRequestId = crypto.randomUUID();
    this.repeating.set(false);
    this.directBooking.set(false);
    this.stationOnly.set(false);
    this.stationOnlyStationId.set(null);
    this.stationOnlyProviderId.set('');
    this.allStations.set([]);
    this.providerScheduleBlocks.set([]);
    this.rawSlotsByDate.set({});
    this.topCustomers.set([]);
    this.loadTopCustomers();
    if (this.initialProduct()) {
      const product = this.initialProduct();
      this.selectedService.set(product);
      this.isFreeBooking.set(isProviderOptional(product.booking_mode));
      this.isHybrid.set(isHybridBooking(product.booking_mode));
      if (isProviderOptional(product.booking_mode)) this.loadFreeProviders(product.id);
      if (product.requires_station) this.loadStations();
      // Auto-set today's date para el flujo desde POS
      const today = new Date();
      const yyyy = today.getFullYear();
      const mm = String(today.getMonth() + 1).padStart(2, '0');
      const dd = String(today.getDate()).padStart(2, '0');
      this.selectedDate.set(`${yyyy}-${mm}-${dd}`);
      // No cargar lista de servicios — el producto ya viene pre-seleccionado
    } else {
      this.loadServices();
      this.loadServiceOptionalStations();
    }

    // Auto-set cliente si viene pre-seleccionado desde la orden del POS
    if (this.initialCustomer()) {
      this.selectedCustomer.set(this.initialCustomer());
    }
  }

  onClose(): void {
    // The booking already exists: closing after the link was handed over still refreshes the lists.
    if (this.linkedBooking()) this.finishLinked();
    else this.closed.emit();
  }

  finishLinked(): void {
    this.created.emit(this.selectedCustomer());
  }

  generatePaymentLink(): void {
    const booking = this.linkedBooking();
    if (!booking || this.rotatingLink()) return;
    this.rotatingLink.set(true);
    // QUI-1166: the link of a rental minimum is the "cobro para reservar" link, not a deposit request.
    const link$ = this.linkedPrepayAmount() != null
      ? this.reservationsService.openPrepayLink(booking.id)
      : this.reservationsService.rotateDepositLink(booking.id);
    link$
      .pipe(finalize(() => this.rotatingLink.set(false)), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.paymentUrl.set(bookingPaymentUrl(result));
          this.toastService.success('Enlace de pago generado');
        },
        error: (err) => this.toastService.error(extractApiErrorMessage(err)),
      });
  }

  copyPaymentLink(): void {
    const url = this.paymentUrl();
    if (!url) return;
    navigator.clipboard
      .writeText(url)
      .then(() => this.toastService.success('Enlace copiado'))
      .catch(() => this.toastService.error('No se pudo copiar el enlace'));
  }

  sharePaymentLink(): void {
    const url = this.paymentUrl();
    if (!url) return;
    if (navigator.share) navigator.share({ title: 'Pago del anticipo', url }).catch(() => undefined);
    else this.copyPaymentLink();
  }

  loadServices(): void {
    this.loadingServices.set(true);
    const params = new HttpParams()
      .set('product_type', 'service')
      .set('requires_booking', 'true')
      .set('limit', '50');

    this.http.get<any>(`${environment.apiUrl}/store/products`, { params })
      .subscribe({
        next: (res) => {
          this.services.set(res?.data || []);
          this.loadingServices.set(false);
        },
        error: () => this.loadingServices.set(false),
      });
  }

  /** Loads the departures and price tiers when the selected service is a package. */
  private loadPlan(service: any): void {
    this.planDetail.set(null);
    this.planDepartureId.set(null);
    if (service?.service_pricing_type !== 'package' || !service?.id) {
      this.loadingPlan.set(false);
      return;
    }
    this.loadingPlan.set(true);
    this.plansService
      .get(service.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (plan) => {
          if (this.selectedService()?.id !== service.id) return;
          this.planDetail.set(plan);
          // Adults start at the plan minimum so the first price shown is bookable.
          this.paxAdults.set(Math.max(1, Number(plan.plan_min_pax) || 1));
          this.paxChildren.set(0);
          this.loadingPlan.set(false);
        },
        error: (err) => {
          if (this.selectedService()?.id !== service.id) return;
          this.loadingPlan.set(false);
          this.toastService.error(extractApiErrorMessage(err));
        },
      });
  }

  selectDeparture(value: string | number | null): void {
    const id = value == null || value === '' ? null : Number(value);
    this.planDepartureId.set(id);
    const departure = this.openDepartures().find((d) => d.id === id);
    this.selectedDate.set(departure?.departure_date ?? '');
  }

  setPlanUseDeparture(useDeparture: boolean): void {
    this.planUseDeparture.set(useDeparture);
    this.planDepartureId.set(null);
    this.selectedDate.set('');
  }

  setPax(kind: 'adults' | 'children', value: unknown): void {
    const n = Math.max(kind === 'adults' ? 1 : 0, Math.floor(Number(value)) || 0);
    if (kind === 'adults') this.paxAdults.set(n);
    else this.paxChildren.set(n);
  }

  selectService(service: any): void {
    this.stationEndDate.set('');
    this.selectedService.set(service);
    this.isFreeBooking.set(isProviderOptional(service.booking_mode));
    this.isHybrid.set(isHybridBooking(service.booking_mode));
    this.selectedStation.set(null);
    this.stations.set([]);
    this.selectedProvider.set(null);
    this.providers.set([]);
    if (service.requires_station) this.loadStations();
    this.planEntryInput.set('');
    // F9 (free/hybrid booking) and PR #1701 r2 (a package may need its guide on step 0).
    if (isProviderOptional(service.booking_mode) || service.service_pricing_type === 'package') {
      this.loadFreeProviders(service.id);
    }
  }

  /** QUI-1167: stations are read once on open to know whether «Sin servicio» is offered. */
  private loadServiceOptionalStations(): void {
    this.serviceStationsService
      .list(1, 100)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => this.allStations.set(result?.data ?? []),
        error: () => this.allStations.set([]),
      });
  }

  enterStationOnly(): void {
    this.selectedService.set(null);
    this.isFreeBooking.set(false);
    this.isHybrid.set(false);
    this.selectedStation.set(null);
    this.stations.set([]);
    this.selectedProvider.set(null);
    this.providers.set([]);
    this.stationOnlyStationId.set(null);
    this.stationOnlyProviderId.set('');
    // Rafael (6-dic): without a service the station is only used from now on (like opening a
    // table); a future booking always needs a service. Date is today and the start is now.
    this.selectedDate.set(this.todayString);
    this.startTime.set(this.nowHHmm());
    this.endTime.set('');
    this.stationOnly.set(true);
  }

  /** Minutes of tolerance for «now» in the station-only path (mirror of the backend rule). */
  private static readonly STATION_ONLY_START_TOLERANCE_MINUTES = 15;

  private nowHHmm(): string {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  /** True when the station-only start is today and no later than the tolerance from now. */
  private stationOnlyStartsNow(): boolean {
    if (this.selectedDate() !== this.todayString || !this.startTime()) return false;
    const toMinutes = (value: string) => {
      const [h = '0', m = '0'] = value.split(':');
      return Number(h) * 60 + Number(m);
    };
    return (
      toMinutes(this.startTime()) <=
      toMinutes(this.nowHHmm()) + ReservationFormModalComponent.STATION_ONLY_START_TOLERANCE_MINUTES
    );
  }

  exitStationOnly(): void {
    this.stationOnly.set(false);
    this.stationOnlyStationId.set(null);
    this.stationOnlyProviderId.set('');
    this.currentStep.set(0);
  }

  onStationOnlyStationChange(value: unknown): void {
    this.stationOnlyStationId.set(value == null || value === '' ? null : Number(value));
    this.stationOnlyProviderId.set('');
  }

  /** F9: providers offered (optionally) in free booking; none is the default («Sin asignar»). */
  private loadFreeProviders(productId: number): void {
    this.reservationsService
      .getProvidersForService(productId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (providers) => {
          if (this.selectedService()?.id === productId) this.providers.set(providers ?? []);
        },
        error: () => this.providers.set([]),
      });
  }

  onFreeProviderChange(value: unknown): void {
    const provider = this.providers().find((entry) => String(entry.id) === String(value ?? '')) ?? null;
    this.selectProvider(provider);
    // Ticket B: in a hybrid service the free hours depend on the chosen provider.
    if (this.isHybrid() && this.currentStep() === this.slotStep()) {
      this.selectedSlot.set(null);
      this.loadAvailableSlots();
    }
  }

  private loadStations(): void {
    this.loadingStations.set(true);
    this.serviceStationsService.list(1, 100).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (result) => this.stations.set(result?.data ?? []),
      error: () => this.stations.set([]),
    }).add(() => this.loadingStations.set(false));
  }

  selectStation(stationId: number | string | null): void {
    const station = this.compatibleStations().find((item) => item.id === Number(stationId)) ?? null;
    // S18: re-picking the station already selected must keep the chosen time.
    if (station && station.id === this.selectedStation()?.id) return;

    this.selectedStation.set(station);
    this.availableSlots.set([]);
    this.freeSlotsByDate.set({});
    this.rawSlotsByDate.set({});
    this.selectedSlot.set(null);
    this.startTime.set('');
    this.endTime.set('');

    // S18: a different station invalidates the time. When the user is already past the
    // time step, send them back to it with that station's slots instead of letting the
    // confirmation fail on a missing time.
    if (station && this.currentStep() > this.slotStep()) {
      this.currentStep.set(this.slotStep());
      this.loadAvailableSlots();
    }
  }

  nextStep(): void {
    if (!this.canGoNext()) return;

    const step = this.currentStep();

    if (this.stationOnly()) {
      if (step === 0 && !this.stationOnlyStartsNow()) {
        this.toastService.warning(
          'Sin servicio solo puedes usar la estación desde ahora. Para agendar a futuro, elige un servicio.',
        );
        return;
      }
      this.currentStep.set(step + 1);
      return;
    }

    if (step === 0 && this.planBooksByDate()) {
      if (this.selectedDate() < this.todayString) {
        this.toastService.warning('No puedes reservar un evento que ya pasó. Elige hoy o una fecha futura.');
        return;
      }
      if (this.isMultiDayPlanBooking()) {
        // A plan of days has no time slot: it runs N × 24 h from its entry.
        this.startTime.set(this.planEntryTime());
        this.endTime.set('23:59');
      } else {
        // Hourly plan on a departure: starts at the departure time and lasts the service duration.
        this.startTime.set(this.selectedDeparture()?.departure_time ?? '');
        this.endTime.set(this.getEndTime());
      }
      this.currentStep.set(this.customerStep());
      return;
    }

    if (step === 0) {
      // Defense in depth: even if `canGoNext` somehow let a past date
      // through (e.g. user typed it after a date-picker paste), surface a
      // toast and refuse to advance.
      if (this.selectedDate() < this.todayString) {
        this.toastService.warning(
          'No puedes agendar en una fecha que ya pasó. Elige hoy o una fecha futura.',
        );
        return;
      }
      // Si la fecha elegida es HOY y la tienda ya cerró sus horarios
      // (todos los slots restantes son del pasado), no dejamos avanzar:
      // mostramos un toast claro para que el usuario elija otra fecha.
      if (this.selectedDate() === this.todayString && !this.isDaysService()) {
        this.guardTodayHasSlotsOrToast();
        return;
      }
      if (!this.isFreeBooking()) {
        this.loadingProviders.set(true);
        this.loadProvidersAndAdvance(step);
      } else {
        // free_booking no tiene providerStep — pero `loadAvailableSlots`
        // solía dispararse al cruzar de providerStep → slotStep. Para que
        // el day-view tenga `dayFreeSlots`/`bookingsByDate` al entrar al
        // grid (y el fallback de `unavailableSlots` pueda pintar rojo los
        // huecos antes de la apertura), cargamos availability/calendar
        // cuando llegamos al slotStep en modo free_booking.
        if (!this.isDaysService()) this.loadAvailableSlots();
        this.currentStep.set(step + 1);
      }
      return;
    }

    if (step === this.providerStep()) {
      if (!this.isDaysService()) this.loadAvailableSlots();
      this.currentStep.set(step + 1);
      return;
    }

    if (step === this.slotStep()) {
      // Block advancing when the picked start time is already in the past.
      if (
        this.startTime() &&
        this.isPastTime(this.selectedDate(), this.startTime())
      ) {
        this.toastService.warning(
          `La hora ${this.formatTime12h(this.startTime())} ya pasó.`,
        );
        return;
      }
      // Validate against provider schedule (lunch break, out of range)
      if (this.startTime() && this.endTime()) {
        const scheduleError = this.validateTimeAgainstProviderSchedule(
          this.selectedDate(), this.startTime(), this.endTime()
        );
        if (scheduleError) {
          this.toastService.warning(scheduleError);
          return;
        }
      }
      if (this.isFreeBooking()) {
        // For free booking, try loading slots if not already loaded
        if (this.availableSlots().length === 0 && !this.loadingSlots()) {
          this.loadAvailableSlots();
        }
      }
      this.currentStep.set(step + 1);
      return;
    }

    this.currentStep.set(step + 1);
  }

  prevStep(): void {
    if (this.currentStep() > 0) {
      this.currentStep.set(this.currentStep() - 1);
    }
  }

  loadProviders(): void {
    const productId = this.selectedService()?.id;
    const date = this.selectedDate();
    if (!productId) return;

    this.loadingProviders.set(true);
    this.reservationsService.getProvidersForService(productId)
      .pipe(
        switchMap((providers) => {
          if (!providers.length) return of([]);
          const dayOfWeek = new Date(date + 'T12:00:00').getDay();
          // Load schedule for each provider and filter by who works this day
          const checks = providers.map(p =>
            this.reservationsService.getProviderSchedule(p.id).pipe(
              map(blocks => ({
                provider: p,
                works: blocks.some(b => b.day_of_week === dayOfWeek && b.is_active)
              }))
            )
          );
          return forkJoin(checks);
        }),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingProviders.set(false)),
      )
      .subscribe({
        next: (results) => {
          const working = results.filter(r => r.works).map(r => r.provider);
          this.providers.set(working);
          if (working.length === 0) {
            this.toastService.warning('No hay proveedores disponibles este día (dia de descanso)');
          }
        },
        error: () => {
          this.providers.set([]);
        },
      });
  }

  /**
   * Guard anti-avance cuando el operador eligió HOY. Si el backend ya no
   * devuelve slots futuros para hoy (la tienda cerró sus horarios), no
   * dejamos seguir: mostramos un toast claro y abortamos. Si por el
   * contrario quedan slots, avanzamos igual que antes (provider → slots).
   */
  private guardTodayHasSlotsOrToast(): void {
    const productId = this.selectedService()?.id;
    const date = this.selectedDate();
    if (!productId) return;

    this.loadingProviders.set(true);
    this.reservationsService
      .getAvailability(productId, date, date)
      .pipe(
        catchError(() => of([] as AvailabilitySlot[])),
        finalize(() => this.loadingProviders.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (slots) => {
          const now = new Date();
          const nowMin = now.getHours() * 60 + now.getMinutes();
          const hasFuture = (slots ?? []).some((s) => {
            const [h, m] = (s.start_time ?? '').split(':').map(Number);
            return !Number.isNaN(h) && h * 60 + m > nowMin;
          });
          if (!hasFuture) {
            this.toastService.warning(
              'Hoy ya no hay horarios disponibles. Elige otra fecha.',
            );
            return;
          }
          if (!this.isFreeBooking()) {
            this.loadingProviders.set(true);
            this.loadProvidersAndAdvance(0);
          } else {
            // Aseguramos que el slot grid tenga datos al renderizar:
            // sin esto, `dayFreeSlots` queda vacío y las franjas previas
            // a la apertura (p.ej. 7-9 AM si el store abre 9) no se pintan
            // rojas.
            this.loadAvailableSlots();
            this.currentStep.set(1);
          }
        },
      });
  }

  private loadProvidersAndAdvance(currentStep: number): void {
    const productId = this.selectedService()?.id;
    const date = this.selectedDate();
    if (!productId) return;

    this.reservationsService.getProvidersForService(productId)
      .pipe(
        switchMap((providers) => {
          if (!providers.length) return of([]);
          const dayOfWeek = new Date(date + 'T12:00:00').getDay();
          const checks = providers.map(p =>
            this.reservationsService.getProviderSchedule(p.id).pipe(
              map(blocks => ({
                provider: p,
                works: blocks.some(b => b.day_of_week === dayOfWeek && b.is_active)
              }))
            )
          );
          return forkJoin(checks);
        }),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingProviders.set(false)),
      )
      .subscribe({
        next: (results) => {
          const working = results.filter(r => r.works).map(r => r.provider);
          this.providers.set(working);
          if (working.length === 0) {
            this.toastService.warning('No hay proveedores disponibles este día (dia de descanso)');
            // Do NOT advance — stay on current step
          } else {
            // Advance to provider step
            this.currentStep.set(currentStep + 1);
          }
        },
        error: () => {
          this.providers.set([]);
          this.loadingProviders.set(false);
        },
      });
  }

  selectProvider(provider: any | null): void {
    this.selectedProvider.set(provider);
    if (this.selectedStation() && !this.compatibleStations().some((station) => station.id === this.selectedStation()?.id)) {
      this.selectStation(null);
    }
    // S10: the provider's preferred station is preselected (still editable) when it can serve
    // this service; the backend falls back to auto-assignment if it is busy at booking time.
    const preferredStationId = provider?.default_station_id as number | null | undefined;
    if (this.requiresStation() && preferredStationId && !this.selectedStation()) {
      this.selectStation(preferredStationId);
    }
    // Load provider schedule for time validation. QUI-1090 (r3 P2-1): in free booking the
    // optional provider is only who attends; slots and validation keep the store's hours.
    if (provider?.id && !this.ignoresProvider()) {
      this.reservationsService.getProviderSchedule(provider.id).subscribe({
        next: (blocks) => this.providerScheduleBlocks.set(blocks || []),
        error: () => this.providerScheduleBlocks.set([]),
      });
    } else {
      this.providerScheduleBlocks.set([]);
    }
  }

  loadAvailableSlots(): void {
    const productId = this.selectedService()?.id;
    const date = this.selectedDate();
    if (!productId || !date) return;

    // QUI-1090 (r3 P2-1): free booking never filters slots by the optional provider (the
    // backend answers no slots for a provider in free booking), same as the detail modal.
    // Ticket B: a hybrid service filters by the chosen provider (their agenda) or,
    // without one, gets the service grid limited by its seats.
    const providerId = this.ignoresProvider() ? undefined : this.selectedProvider()?.id;
    const variantId = this.selectedVariant()?.id;

    // Step 3 (Horario) now shows a SINGLE day view, so we only need to
    // fetch availability + calendar for the selected date. No more
    // Monday-aligned week range. This drops the payload ~7× and lets
    // the user iterate fast when they change the date in step 1.
    this.loadingSlots.set(true);

    // forkJoin fires once when both requests complete; `finalize` turns off the
    // spinner reliably (success OR failure) without the brittle `setTimeout`.
    // Both observables are scoped to the component's DestroyRef so they
    // auto-unsubscribe if the modal closes mid-request.
    const availability = this.requiresStation()
      ? this.serviceStationsService.getAvailability(productId, date, date, providerId, variantId, this.selectedStation()?.id)
      : this.reservationsService.getAvailability(productId, date, date, providerId, variantId);

    forkJoin({
      availability,
      // The legacy calendar is product-wide and would paint bookings from
      // other stations as busy. Station availability already returns the
      // correct free slots, so omit that overlay for station-bound services.
      calendar: this.requiresStation()
        ? of({} as Record<string, Booking[]>)
        : this.calendarForSlots(date, productId, providerId),
    })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingSlots.set(false)),
      )
      .subscribe({
        next: ({ availability, calendar: byDate }) => {
          this.availableSlots.set(
            (availability ?? []).filter(s => s.total_available > 0),
          );
          this.freeSlotsByDate.set(this.groupAvailabilityByDate(availability ?? []));
          const raw: Record<string, AvailabilitySlot[]> = {};
          for (const slot of availability ?? []) {
            if (slot?.date) (raw[slot.date] ??= []).push(slot);
          }
          this.rawSlotsByDate.set(raw);
          this.bookingsByDate.set(byDate ?? {});
        },
        error: () => {
          this.availableSlots.set([]);
          this.freeSlotsByDate.set({});
          this.rawSlotsByDate.set({});
          this.bookingsByDate.set({});
        },
      });
  }

  /**
   * QUI-1157 — bookings drawn on the time step. Without a professional, this
   * service's bookings, as before. With one chosen, their bookings in ANY other
   * service are added too: they occupy that professional just the same, so the
   * time is seen busy instead of failing only when confirming.
   */
  private calendarForSlots(
    date: string,
    productId: number,
    providerId?: number,
  ): Observable<Record<string, Booking[]>> {
    if (!providerId) return this.reservationsService.getCalendar(date, date, productId);
    return this.reservationsService.getCalendar(date, date).pipe(
      map((byDate) => {
        const kept: Record<string, Booking[]> = {};
        for (const [day, list] of Object.entries(byDate ?? {})) {
          kept[day] = (list ?? []).filter(
            (b) =>
              b.product_id === productId ||
              (bookingProviderId(b) === providerId && occupiesAgenda(b)),
          );
        }
        return kept;
      }),
    );
  }

  /**
   * QUI-1157 — the chosen professional already has a booking (in any service)
   * over this time: said when the time is tapped, not when confirming.
   * «Agendar sin verificar disponibilidad» keeps its escape: a deliberate overbooking passes.
   */
  private chosenProviderBusyMessage(date: string, startTime: string, endTime: string): string | null {
    if (this.skipAvailabilityCheck()) return null;
    const provider = this.selectedProvider();
    if (!provider?.id || this.ignoresProvider() || this.requiresStation()) return null;
    const day = date.split('T')[0];
    const start = this.timeToMinutes(startTime);
    let end = this.timeToMinutes(endTime);
    // S21: an end at or before the start is on the next day (23:00 → 01:00).
    if (end <= start) end += 24 * 60;
    const busy = (this.bookingsByDate()[day] ?? []).some((b) => {
      if (bookingProviderId(b) !== provider.id || !occupiesAgenda(b)) return false;
      const span = bookingDaySpan(b, day);
      return this.timeToMinutes(span.start) < end && start < this.timeToMinutes(span.end);
    });
    if (!busy) return null;
    const name = providerDisplayName(provider) || 'El profesional';
    return `Ocupado: ${name} ya tiene una cita a esa hora. Elige otra hora.`;
  }

  /**
   * Build a `Record<YYYY-MM-DD, FreeSlot[]>` map from the flat availability
   * list. Each `AvailabilitySlot` already encodes the booking duration, so we
   * just trim to `HH:mm` strings and group. Only FREE slots are kept: the
   * endpoint also returns the booked ones (`is_booked`, no capacity), and a
   * long service entry booked by a later day (QUI-1155) has no booking on this
   * day's calendar to cover it, so it must not be painted «Disponible».
   */
  private groupAvailabilityByDate(
    slots: AvailabilitySlot[],
  ): Record<string, FreeSlot[]> {
    const out: Record<string, FreeSlot[]> = {};
    // QUI-1123 r4: every entry start of the day (free or booked), to clip each entry window
    // at the next entry (the grid of the service and the 30 min step interleave).
    const startsByDate: Record<string, number[]> = {};
    for (const slot of slots ?? []) {
      if (!slot?.date || !slot?.start_time) continue;
      (startsByDate[slot.date] ??= []).push(this.timeToMinutes(String(slot.start_time).substring(0, 5)));
    }
    for (const slot of slots ?? []) {
      if (!slot?.date || !slot?.start_time || !slot?.end_time) continue;
      if (this.isBookedSlot(slot)) continue;
      const start = String(slot.start_time).substring(0, 5);
      // QUI-1155 / QUI-1123 r3/r4: an entry on the step is only its START hour (the spans
      // overlap and may end on a later day), so the day grid paints the entry window: one
      // row, up to the next entry.
      const end = this.usesEntryStep()
        ? this.minutesToTime(this.entryWindowEnd(this.timeToMinutes(start), startsByDate[slot.date] ?? []))
        : String(slot.end_time).substring(0, 5);
      (out[slot.date] ??= []).push({ start, end });
    }
    return out;
  }

  selectSlot(slot: AvailabilitySlot): void {
    this.selectedSlot.set(slot);
    this.startTime.set(slot.start_time);
    this.endTime.set(slot.end_time);
  }

  /**
   * Bridge between the day-view's `slotClicked` event (which fires only for
   * the selected date) and the wizard's slot model. The day-view is locked
   * to `selectedDate()`, so the date-validation block from the old week-view
   * handler is gone — clicks on other days are physically impossible now.
   * We synthesize an `AvailabilitySlot`-like object so `selectSlot()` keeps
   * working unchanged.
   */
  onCalendarSlotPicked(event: { time: string }): void {
    const date = this.selectedDate();
    const time = event.time;

    // Block if the picked slot is already in the past. Mensaje concreto:
    // incluimos la hora exacta que el operador intentó seleccionar para
    // que entienda al instante qué slot fue y por qué no pasó.
    if (this.isPastTime(date, time)) {
      this.toastService.warning(
        `La hora ${this.formatTime12h(time)} ya pasó.`,
      );
      return;
    }

    // Validate against provider schedule (lunch break, out of range)
    const duration = this.serviceDurationMinutes() || 60;
    const [h, m] = time.split(':').map(Number);
    const endMin = h * 60 + m + duration;
    const endH = Math.floor(endMin / 60) % 24;
    const endM = endMin % 60;
    const endTime = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;

    const scheduleError = this.validateTimeAgainstProviderSchedule(date, time, endTime);
    if (scheduleError) {
      this.toastService.warning(scheduleError);
      return;
    }

    // Compute the service-aware end time so the next-step guard passes.
    this.startTime.set(time);
    this.endTime.set(endTime);

    // Build a synthetic slot matching the shape `selectSlot` expects.
    const synthetic: AvailabilitySlot = {
      date,
      start_time: time,
      end_time: endTime,
      total_available: 1,
    } as AvailabilitySlot;
    this.selectedSlot.set(synthetic);
  }

  /**
   * Manual time-input handler. Mirrors what `onCalendarSlotPicked` does for
   * the past-time check, but skips the date-change check (the date stays in
   * sync with step 1's `<input type="date">` and isn't editable here).
   */
  onStartTimeChange(time: string): void {
    if (!time || !this.selectedDate()) return;
    if (this.isPastTime(this.selectedDate(), time)) {
      this.toastService.warning(
        `La hora ${this.formatTime12h(time)} ya pasó.`,
      );
      return;
    }
    // Validate against provider schedule
    const duration = this.serviceDurationMinutes() || 60;
    const [h, m] = time.split(':').map(Number);
    const endMin = h * 60 + m + duration;
    const endTime = `${String(Math.floor(endMin / 60) % 24).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
    const scheduleError = this.validateTimeAgainstProviderSchedule(this.selectedDate(), time, endTime);
    if (scheduleError) {
      this.toastService.warning(scheduleError);
      return;
    }
    this.startTime.set(time);
    // QUI-1123: "Hora fin" is read-only when the duration imposes it; keep it in step.
    if (this.endFromDuration()) this.endTime.set(endTime);
  }

  /**
   * Returns true when `date` (YYYY-MM-DD) + `time` (HH:mm or HH:mm:ss) is
   * strictly in the past relative to `new Date()`.
   */
  isPastTime(date: string, time: string): boolean {
    if (!date || !time) return false;
    const now = new Date();
    const selected = new Date(`${date}T${time.length > 5 ? time : time + ':00'}`);
    return selected.getTime() < now.getTime();
  }

  /**
   * Validates if a time slot (start, end) is within the provider's schedule blocks
   * for the given day. Returns null if valid, or an error message if invalid.
   *
   * Fallback "Cualquiera": cuando NO hay proveedor seleccionado, no hay
   * `providerScheduleBlocks` cargados — pero el backend ya nos devolvió los
   * slots válidos del día via `dayFreeSlots()`. Si el horario elegido no
   * está dentro de ninguno de esos slots (p.ej. el operador picó 8:00 AM
   * cuando el store abre 9:00 AM), rechazamos la selección con un toast
   * claro. Sin este fallback, `onColumnClick` deja pasar cualquier horario
   * del rango visual 7-22 del day-view aunque esté fuera del horario real.
   */
  validateTimeAgainstProviderSchedule(date: string, startTime: string, endTime: string): string | null {
    const busyMessage = this.chosenProviderBusyMessage(date, startTime, endTime);
    if (busyMessage) return busyMessage;
    const blocks = this.providerScheduleBlocks();
    if (!blocks.length) {
      // S19: an hour inside a slot the backend returned as booked is "reservado", not closed.
      if (this.isBookedAt(date, this.timeToMinutes(startTime))) return 'Ese horario ya está reservado';
      // Fallback al catálogo de slots reales que devolvió el backend.
      const freeSlots = this.dayFreeSlots();
      if (freeSlots.length === 0) {
        return `No hay horarios disponibles para el día seleccionado`;
      }
      const startMin = this.timeToMinutes(startTime);
      const withinAny = freeSlots.some(
        (s) => startMin >= this.timeToMinutes(s.start) && startMin < this.timeToMinutes(s.end),
      );
      return withinAny
        ? null
        : `La hora ${this.formatTime12h(startTime)} está fuera del horario de atención`;
    }

    const dayOfWeek = new Date(date + 'T12:00:00').getDay();
    const spans = this.providerSpansForDay(blocks, dayOfWeek);
    if (!spans.length) return 'El proveedor no trabaja este día';

    const startMin = this.timeToMinutes(startTime);
    let endMin = this.timeToMinutes(endTime);
    // S21: an end at or before the start is on the next day (23:00 → 01:00).
    if (endMin <= startMin) endMin += 24 * 60;

    // QUI-1155: a long service runs past the working window by design, so only its START
    // has to fall inside a block (the backend checks the whole span is free); its end time
    // wraps past midnight and says nothing about the block.
    const long = this.isLongService();

    // Check if the slot falls within ANY block
    for (const span of spans) {
      if (startMin >= span.start && (long ? startMin < span.end : endMin <= span.end)) {
        // A long entry booked by a later day (overnight span) has no booking on this
        // day's calendar: the availability already marked it booked. A shorter service
        // keeps develop's rule (QUI-1123 r5): its real clashes come from the chosen
        // professional's agenda, which honours «Agendar sin verificar disponibilidad».
        if (long && this.isBookedAt(date, startMin)) return 'Ese horario ya está reservado';
        return null; // Valid - slot is within a block
      }
    }

    // Slot is not within any block - check if it's in a gap (lunch break) between two
    // blocks of this same day (the previous night's spill is not part of the day's shift).
    const own = spans.filter((span) => !span.spill);
    for (let i = 0; i < own.length - 1; i++) {
      const gapEnd = own[i].end;
      const gapStart = own[i + 1].start;
      if (startMin >= gapEnd && (long ? startMin < gapStart : endMin <= gapStart)) {
        return 'El proveedor está en hora de almuerzo/descanso en ese horario';
      }
    }

    return 'El horario seleccionado está fuera del horario del proveedor';
  }

  /**
   * Working spans of the provider on `dayOfWeek`, in minutes from 00:00 of that day and
   * sorted by start — the same reading as the backend (`windowSpan`, `windowsForDate`,
   * `continuousSpan`). PR #1667 r3 P1-B:
   *  - an end at or before the start ends the next day: `00:00–00:00` is the «24 horas»
   *    block (0–1440), `14:00–00:00` closes at midnight and `18:00–06:00` runs until 06:00
   *    of the next day (1080–1800);
   *  - a block that ends where the next day's block starts (24 h + 24 h, 17:00–04:00 +
   *    04:00–…) continues into it, so a slot may cross midnight;
   *  - the previous day's night shift adds its part after midnight (00:00–06:00), marked
   *    `spill`.
   */
  private providerSpansForDay(
    blocks: Array<{ day_of_week: number; start_time: string; end_time: string }>,
    dayOfWeek: number,
  ): Array<{ start: number; end: number; spill: boolean }> {
    const DAY = 24 * 60;
    const prevDay = (dayOfWeek + 6) % 7;
    const nextDay = (dayOfWeek + 1) % 7;
    const nextStarts = blocks.filter((b) => b.day_of_week === nextDay).map((b) => windowSpan(b));
    const spans: Array<{ start: number; end: number; spill: boolean }> = [];
    for (const b of blocks) {
      const span = windowSpan(b);
      if (b.day_of_week === dayOfWeek) {
        let end = span.endMin;
        if (end >= DAY) {
          for (const next of nextStarts) {
            if (next.startMin === end - DAY) end = Math.max(end, DAY + next.endMin);
          }
        }
        spans.push({ start: span.startMin, end: Math.min(end, 2 * DAY), spill: false });
      } else if (b.day_of_week === prevDay && span.endMin > DAY) {
        spans.push({ start: 0, end: span.endMin - DAY, spill: true });
      }
    }
    return spans.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  private timeToMinutes(time: string): number {
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  }

  /** A slot the availability returned without room (booked, or no capacity left). */
  private isBookedSlot(slot: AvailabilitySlot): boolean {
    return slot.is_booked === true || slot.total_available <= 0;
  }

  /**
   * Minutes of the day (from the slot's own day) whose pick belongs to `slot`: only its entry
   * window on the 30 min step (QUI-1155, QUI-1123 r3), whose span overlaps the next entries;
   * its whole span for a package booked by date or on a fixed departure time (an overnight
   * end counts on the next day).
   */
  private slotPickWindow(slot: AvailabilitySlot): { start: number; end: number } {
    const start = this.timeToMinutes(String(slot.start_time).substring(0, 5));
    if (this.usesEntryStep()) {
      const starts = (this.rawSlotsByDate()[slot.date] ?? []).map((s) =>
        this.timeToMinutes(String(s.start_time).substring(0, 5)),
      );
      return { start, end: this.entryWindowEnd(start, starts) };
    }
    const end = this.timeToMinutes(String(slot.end_time).substring(0, 5));
    return { start, end: end <= start ? end + 1440 : end };
  }

  /**
   * QUI-1123 r4 — end (minutes) of the entry window that starts at `start`: one row of the
   * day grid (`calendarSlotMinutes`), clipped at the next entry of `starts` and at midnight.
   */
  private entryWindowEnd(start: number, starts: number[]): number {
    const next = starts.filter((m) => m > start).reduce((min, m) => Math.min(min, m), Infinity);
    return Math.min(start + this.calendarSlotMinutes(), next, 1440);
  }

  /**
   * S19 / QUI-1155: the hour falls in a slot the availability returned as booked and no
   * free slot starts right there (in «Cualquiera» another professional may be free).
   */
  private isBookedAt(date: string, minute: number): boolean {
    const slots = this.rawSlotsByDate()[date.split('T')[0]] ?? [];
    const coveredByBooked = slots.some((s) => {
      if (!this.isBookedSlot(s)) return false;
      const { start, end } = this.slotPickWindow(s);
      return minute >= start && minute < end;
    });
    if (!coveredByBooked) return false;
    return !slots.some(
      (s) => !this.isBookedSlot(s) && this.timeToMinutes(String(s.start_time).substring(0, 5)) === minute,
    );
  }

  onCustomerSearch(query: string): void {
    this.customerSearch.set(query);
    this.searchSubject.next(query);
  }

  /** QUI-976 — lazy, idempotent top-3 load for the suggestions block. */
  loadTopCustomers(): void {
    if (this.topCustomers().length > 0 || this.loadingTopCustomers()) return;
    this.loadingTopCustomers.set(true);
    this.reservationsService
      .getTopCustomers(3)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          this.topCustomers.set(list ?? []);
          this.loadingTopCustomers.set(false);
        },
        error: () => {
          this.topCustomers.set([]);
          this.loadingTopCustomers.set(false);
        },
      });
  }

  selectCustomer(customer: any): void {
    this.selectedCustomer.set(customer);
    this.customers.set([]);
    this.customerSearch.set('');
  }

  clearCustomer(): void {
    this.selectedCustomer.set(null);
  }

  onChargeNowChange(value: boolean): void {
    this.chargeNow.set(value);
    this.prepayAccountId.set(null);
    if (!value || this.prepayChoices().length) return;
    this.paymentMethodsApi
      .getStorePaymentMethods({ state: PaymentMethodState.ENABLED, limit: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const rows = storePaymentMethodRows(res);
          const choices = toDepositMethodChoices(rows).filter(
            (c) => !['wompi', 'wallet', 'cash_on_delivery'].includes(c.type),
          );
          this.prepayRows.set(rows);
          this.prepayChoices.set(choices);
          if (this.prepayMethodId() == null) this.prepayMethodId.set(defaultDepositMethod(choices)?.id ?? null);
        },
        error: () => this.toastService.error('No fue posible cargar los medios de pago.'),
      });
  }

  onPrepayMethodChange(value: unknown): void {
    this.prepayMethodId.set(value == null || value === '' ? null : Number(value));
    this.prepayAccountId.set(null);
  }

  /** QUI-1167: books only the space of a station used without a service (no product, order or price). */
  private submitStationOnly(): void {
    const station = this.stationOnlyStation();
    if (!station || !this.selectedDate() || !this.startTime() || !this.endTime()) return;
    const customerId = Number(this.selectedCustomer()?.id) || 0;
    const providerId = Number(this.stationOnlyProviderId()) || 0;
    const dto: CreateStationOnlyBookingDto = {
      station_id: station.id,
      date: this.selectedDate(),
      start_time: this.startTime(),
      end_time: this.endTime(),
      channel: this.selectedChannel(),
      ...(customerId > 0 ? { customer_id: customerId } : {}),
      ...(providerId > 0 ? { provider_id: providerId } : {}),
      ...(this.notes() ? { notes: this.notes() } : {}),
    };
    this.submitting.set(true);
    this.saveReservation(dto, null, false);
  }

  submit(): void {
    if (this.stationOnly()) {
      this.submitStationOnly();
      return;
    }
    const service = this.selectedService();
    const customer = this.selectedCustomer();
    if (!service || !customer) return;

    this.submitting.set(true);

    const dto: CreateBookingDto = {
      customer_id: customer.id,
      product_id: service.id,
      product_variant_id: this.selectedVariant()?.id || undefined,
      date: this.selectedDate(),
      start_time: this.startTime(),
      end_time: this.endTime() || this.getEndTime(),
      channel: this.selectedChannel(),
      notes: this.notes() || undefined,
      provider_id: this.selectedProvider()?.id || undefined,
      station_id: this.requiresStation() ? this.selectedStation()?.id : undefined,
      skip_availability_check: this.skipAvailabilityCheck() || undefined,
      ...bookingPriceEditFields(this.canEditPrice() ? this.priceEdit() : null),
    };

    if (this.isPlan()) {
      if (this.isMultiDayPlanBooking()) {
        dto.start_time = this.planEntryTime();
        dto.end_time = '23:59';
      }
      // PR #1701 r2: only a package that keeps its guide busy sends one (none = automatic).
      if (!this.planNeedsProvider()) delete dto.provider_id;
      dto.pax_adults = Number(this.paxAdults());
      dto.pax_children = Number(this.paxChildren()) || 0;
      if (this.planUsesDeparture() && this.planDepartureId() != null) {
        dto.departure_id = this.planDepartureId() as number;
      }
    } else if (this.isDaysService()) {
      // F8: the backend derives start/end time (arrival time when configured).
      delete dto.start_time;
      delete dto.end_time;
      if (this.isMultiDayService() && this.endDate()) dto.end_date = this.endDate();
    } else if (this.isMultiDayService() && this.endDate()) {
      dto.end_date = this.endDate();
    }

    if (this.requiresStation() && this.depositMode() !== 'none' && !this.rentalCharge()) {
      const deposit: BookingDepositInput = {
        amount: this.depositAmount(),
        mode: this.depositMode() as 'desk' | 'link',
        request_id: this.depositRequestId || (this.depositRequestId = crypto.randomUUID()),
        ...(this.depositMode() === 'desk' ? { method: this.depositMethod() } : {}),
      };
      dto.deposit = deposit;
    }

    // QUI-649 — The backend's `POST /store/reservations` already auto-creates
    // the linked order atomically (see reservations.service.ts) when neither
    // `order_id` nor `skip_order_creation` is present. We removed
    // `...(this.posMode() && { skip_order_creation: true })` because it
    // created the orphan-reservation bug. POS bookings now always carry an
    // order — the same behaviour that ecommerce and admin flows already
    // relied on.

    const payNow = this.stationCharges() && this.chargeNow() && this.prepayMethodId() != null;
    const payment: RegisterPrepayPaymentInput | null = payNow
      ? {
          store_payment_method_id: this.prepayMethodId() as number,
          ...(this.prepayAccountId() != null ? { bank_account_id: this.prepayAccountId() as number } : {}),
          ...(this.rentalCharge() ? { amount: Number(this.prepayAmount()) } : {}),
          request_id: crypto.randomUUID(),
        }
      : null;
    const sendPrepayLink = !payment && this.rentalSendsLink();

    // QUI-1123 pulido: saving without checking the agenda keeps its permission to
    // overlap, but first says who the booking collides with (no collision, no warning).
    if (!this.skipAvailabilityCheck() || !dto.provider_id || this.isPlan()) {
      this.saveReservation(dto, payment, sendPrepayLink);
      return;
    }
    this.confirmProviderConflicts(dto, dto.provider_id).then((save) => {
      if (save) this.saveReservation(dto, payment, sendPrepayLink);
      else this.submitting.set(false);
    });
  }

  /**
   * QUI-1123 pulido — with «Agendar sin verificar disponibilidad» / «Reservar ahora» and a
   * professional, reads the professional's appointments the booking overlaps and asks to
   * confirm with «Juan ya tiene una cita de 10:00 a. m. a 11:00 a. m.; se guardará igual.».
   * Resolves true to save (no collision, or the read failed: as before).
   */
  private confirmProviderConflicts(dto: CreateBookingDto, providerId: number): Promise<boolean> {
    // A service booked by date sends no time: the backend starts it at the arrival time (or 00:00).
    const start = dto.start_time ?? arrivalTimeLabel(this.selectedService()) ?? '00:00';
    const end = dto.end_time ?? start;
    return firstValueFrom(
      this.reservationsService
        .getProviderConflictsAt(dto.product_id, providerId, dto.date, start, end, dto.product_variant_id)
        .pipe(catchError(() => of(null))),
    ).then((result) => {
      const warning = providerConflictWarning(result, dto.date);
      if (!warning) return true;
      return this.dialogService.confirm({
        title: 'El profesional ya tiene una cita',
        message: warning,
        confirmText: 'Guardar igual',
        cancelText: 'Volver',
      });
    });
  }

  private saveReservation(dto: CreateBookingDto | CreateStationOnlyBookingDto, payment: RegisterPrepayPaymentInput | null, sendPrepayLink: boolean): void {
    this.reservationsService.createReservation(dto).subscribe({
      next: (booking) => {
        // A payment link has to be handed to the customer before the modal closes (S15).
        if (booking?.payment_path) {
          this.submitting.set(false);
          this.linkedBooking.set(booking);
          this.paymentUrl.set(bookingPaymentUrl(booking));
          return;
        }
        if (payment && booking?.id) {
          this.reservationsService
            .registerPrepayPayment(booking.id, payment)
            .pipe(finalize(() => this.submitting.set(false)))
            .subscribe({
              next: () => {
                this.toastService.success('Reserva creada y cobro registrado');
                this.emitCreated(booking);
              },
              // The booking exists: say so, and leave the charge for "Registrar pago" in its detail.
              error: (err) => {
                this.toastService.warning(
                  `Reserva creada, pero el cobro no se registró: ${extractApiErrorMessage(err)}. Regístralo desde el detalle de la reserva.`,
                );
                this.emitCreated(booking);
              },
            });
          return;
        }
        if (sendPrepayLink && booking?.id) {
          this.handOverPrepayLink(booking);
          return;
        }
        this.submitting.set(false);
        this.toastService.success('Reserva creada exitosamente');
        this.emitCreated(booking);
      },
      error: (err) => {
        this.toastService.error(extractApiErrorMessage(err) || 'Error al crear la reserva');
        this.submitting.set(false);
      },
    });
  }

  /** QUI-1166: the booking waits for its rental minimum; the modal stays open to hand the payment link over. */
  private handOverPrepayLink(booking: Booking): void {
    this.reservationsService
      .openPrepayLink(booking.id)
      .pipe(finalize(() => this.submitting.set(false)), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.linkedPrepayAmount.set(result.amount ?? null);
          this.linkedBooking.set(booking);
          this.paymentUrl.set(bookingPaymentUrl(result));
        },
        // The booking exists: say so, and leave the link for its detail.
        error: (err) => {
          this.toastService.warning(
            `Reserva creada, pero no se generó el enlace de pago: ${extractApiErrorMessage(err)}. Genéralo desde el detalle de la reserva.`,
          );
          this.emitCreated(booking);
        },
      });
  }

  private emitCreated(booking: Booking): void {
    this.created.emit(this.posMode() ? { booking, customer: this.selectedCustomer() } : this.selectedCustomer());
  }

  onSeriesCreated(result: BookingSeriesResult): void {
    const message = seriesSummary(result);
    if (result.conflicts.length > 0) this.toastService.warning(message);
    else this.toastService.success(message);
    this.created.emit(this.selectedCustomer());
  }

  goDirectBooking(): void {
    const now = new Date();

    // Auto-set today's date si no está configurada
    if (!this.selectedDate()) {
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      this.selectedDate.set(`${yyyy}-${mm}-${dd}`);
    }

    if (this.isDaysService()) {
      this.skipAvailabilityCheck.set(true);
      this.directBooking.set(true);
      this.currentStep.set(this.customerStep());
      return;
    }

    // Hora actual como inicio
    const hours = now.getHours().toString().padStart(2, '0');
    const minutes = now.getMinutes().toString().padStart(2, '0');
    this.startTime.set(`${hours}:${minutes}`);

    // Hora fin calculada con duración del servicio
    const computedEnd = this.getEndTime();
    this.endTime.set(computedEnd || `${hours}:${minutes}`);

    this.skipAvailabilityCheck.set(true);
    this.directBooking.set(true);
    this.currentStep.set(this.customerStep());
  }

  // Helpers
  formatTime(time: string): string {
    if (!time || !time.includes(':')) return '--:--';
    const [hours, minutes] = time.split(':').map(Number);
    if (isNaN(hours) || isNaN(minutes)) return '--:--';
    const ampm = hours >= 12 ? 'PM' : 'AM';
    const h = hours % 12 || 12;
    return `${h}:${minutes.toString().padStart(2, '0')} ${ampm}`;
  }

  formatDate(date: string): string {
    if (!date) return '--';
    const d = new Date(date + 'T12:00:00');
    const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    return `${days[d.getDay()]} ${d.getDate()} ${months[d.getMonth()]}`;
  }

  getEndTime(): string {
    const time = this.startTime();
    if (!time || !time.includes(':')) return '';
    const duration = this.serviceDurationMinutes() || 60;
    const [h, m] = time.split(':').map(Number);
    if (isNaN(h) || isNaN(m)) return '';
    const totalMin = h * 60 + m + duration;
    const endH = Math.floor(totalMin / 60) % 24;
    const endM = totalMin % 60;
    return `${endH.toString().padStart(2, '0')}:${endM.toString().padStart(2, '0')}`;
  }

  getProviderDisplayName(provider: any): string {
    return providerDisplayName(provider) || 'Proveedor';
  }

  getProviderInitials(provider: any): string {
    const name = providerDisplayName(provider);
    if (!name) return '?';
    const parts = name.split(' ');
    return parts.map((p: string) => p[0]).slice(0, 2).join('').toUpperCase();
  }

  getChannelLabel(): string {
    return this.channelOptions.find(c => c.value === this.selectedChannel())?.label || this.selectedChannel();
  }

  /**
   * Today (calendar day, midnight) for the calendar view's default anchor.
   * Used when the wizard hasn't yet picked a date.
   */
  readonly today = (() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  })();

  /**
   * Today's date as a "YYYY-MM-DD" string in the user's local timezone.
   * Used as the `min` attribute on the date input and to validate that
   * `selectedDate()` is not in the past. String comparison (>=) works
   * lexicographically because YYYY-MM-DD sorts the same as dates.
   *
   * Computed lazily once per component lifetime. If the modal stays open
   * across midnight, this becomes stale — `nextStep` would still toast
   * for any date older than this snapshot, but a date between the
   * snapshot and "real today" wouldn't be flagged. Acceptable trade-off
   * because the modal is short-lived.
   */
  readonly todayString = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();

  /**
   * Helper used by the template: convert a `YYYY-MM-DD` string into a
   * `Date` anchored at midday to avoid TZ rollover artefacts.
   */
  parseAsDate(dateStr: string): Date {
    return new Date(dateStr + 'T12:00:00');
  }
}
