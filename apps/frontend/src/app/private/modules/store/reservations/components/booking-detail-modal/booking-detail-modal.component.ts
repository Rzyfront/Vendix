import { providerDisplayName } from '../../../../../../shared/utils/provider-display-name';
import { ProviderNamePipe } from '../../../../../../shared/pipes/provider-name/provider-name.pipe';
import {Component, input, output, signal, computed, inject, effect, DestroyRef, Injector} from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgClass } from '@angular/common';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ModalComponent, IconComponent, SpinnerComponent, TooltipComponent } from '../../../../../../shared/components';
import { ToastService } from '../../../../../../shared/components';
import { StationDepositLegendComponent } from '../../../../../../shared/components/station-deposit-legend/station-deposit-legend.component';
import { stationDepositLegend } from '../../../../../../shared/utils/station-deposit-legend.util';
import { ReservationsService } from '../../services/reservations.service';
import { DataCollectionSubmissionsService } from '../../../data-collection/services/data-collection-submissions.service';
import { Booking, BookingDeposit, BookingOrderSummary, BookingPrepay, BookingStatus, AvailabilitySlot, ProviderDateInfo, ServiceProvider } from '../../interfaces/reservation.interface';
import { BookingDepositDialogComponent } from './booking-deposit-dialog/booking-deposit-dialog.component';
import { RegisterPrepayDialogComponent } from './register-prepay-dialog/register-prepay-dialog.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { finalize } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { bookingMultiDaySpan, bookingPaymentUrl, bookingSeriesLabel } from '../../utils/booking-display.util';
import { bookingContactDifferences, bookingCustomerName, bookingCustomerPhone } from '../calendar/booking-stack.util';
import { ProductsService } from '../../../products/services/products.service';
import { Product } from '../../../products/interfaces/product.interface';
import { ServicePlansService, PlanBookingItinerary, PlanBookingTask } from '../../../products/services/service-plans.service';
import { isPlanBooking } from '../../utils/plan-receipt.util';
import { isHybridBooking } from '../../utils/service-duration.util';
import { arrivalActionLabel, industryAllowsArrival, industryAllowsCheckIn, industryAllowsQueueCall } from '../../utils/booking-industry-actions.util';
import {
  planTaskOwnerLabel,
  planTaskStatusClass,
  planTaskStatusLabel,
  sortPlanTasks,
} from '../../utils/plan-tasks.util';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { windowMinutes } from '../../../../../../shared/utils/schedule-window.util';
import { formatItineraryDate, formatPlanEnd } from '../../../../../../shared/utils/plan-itinerary.util';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';
import { panelClock } from '../../../../../../shared/utils/panel-reading.util';
import { PanelClockPipe } from '../../../../../../shared/pipes/panel-clock.pipe';

/** Reading the stations module (sessions) needs this permission; same one the sessions API asks for. */
const STATIONS_ACCESS_PERMISSION = 'store:reservations:read';
/** panel_ui key of «Estaciones de Servicio» (/admin/services/stations). */
const STATIONS_MODULE_KEY = 'orders_service_stations';

const ORDER_STATE_LABELS: Record<string, string> = {
  draft: 'Borrador',
  created: 'Creada',
  pending_payment: 'Pago pendiente',
  processing: 'Procesando',
  shipped: 'Enviada',
  delivered: 'Entregada',
  cancelled: 'Cancelada',
  refunded: 'Reembolsada',
  finished: 'Finalizada',
};

/** QUI-972: why the targeted professional cannot take the rescheduled booking. */
export type RescheduleProviderIssue = 'inactive' | 'no_schedule' | 'no_slots';

@Component({
  selector: 'app-booking-detail-modal',
  standalone: true,
  imports: [PanelClockPipe, PanelDatePipe, AppImageDirective, ProviderNamePipe, FormsModule, ModalComponent, IconComponent, SpinnerComponent, TooltipComponent, BookingDepositDialogComponent, RegisterPrepayDialogComponent,
    CurrencyPipe,
    NgClass,
    StationDepositLegendComponent,
  ],
  templateUrl: './booking-detail-modal.component.html',
  styleUrls: ['./booking-detail-modal.component.scss'],
})
export class BookingDetailModalComponent {
  /** "Serie i/n" badge of a recurring booking (S19). */
  protected readonly seriesLabel = bookingSeriesLabel;
  /** Guest booking: typed contact first, then the profile's (never copied onto it). */
  protected readonly customerName = bookingCustomerName;
  protected readonly customerPhone = bookingCustomerPhone;
  protected readonly contactDifferences = computed(() => bookingContactDifferences(this.booking()));
  protected readonly contactDiffTooltip = computed(() =>
    ['Datos escritos al reservar sin sesión. La ficha del cliente no se cambió.', ...this.contactDifferences()].join(' · '),
  );
  private destroyRef = inject(DestroyRef);
  private reservationsService = inject(ReservationsService);
  private submissionsService = inject(DataCollectionSubmissionsService);
  private toastService = inject(ToastService);
  private router = inject(Router);
  private plansService = inject(ServicePlansService);
  private http = inject(HttpClient);
  private productsService = inject(ProductsService);
  private injector = inject(Injector);

  readonly isOpen = input<boolean>(false);
  readonly booking = input<Booking | null>(null);

  readonly closed = output<void>();
  readonly confirmed = output<Booking>();
  readonly cancelled = output<Booking>();
  readonly completed = output<Booking>();
  readonly noShow = output<Booking>();
  readonly started = output<Booking>();
  readonly rescheduled = output<void>();
  readonly notesUpdated = output<void>();
  readonly checkedIn = output<Booking>();

  // Image fallback tracking
  imageErrors = signal<Record<number, boolean>>({});

  // Data collection & prediagnosis
  submission = signal<any>(null);
  showIntakeData = signal(false);
  prediagnosisHtml = signal('');

  // Edit mode — single toggle for notes
  editing = signal(false);
  notesValue = signal('');
  internalNotesValue = signal('');
  savingNotes = signal(false);

  // Inline reschedule state
  rescheduling = signal(false);
  dates = signal<ProviderDateInfo[]>([]);
  selectedDate = signal('');
  slots = signal<AvailabilitySlot[]>([]);
  selectedSlot = signal<AvailabilitySlot | null>(null);
  loadingDates = signal(false);
  loadingSlots = signal(false);
  submittingReschedule = signal(false);
  // QUI-972: the professional the reschedule targets (may differ from
  // the booking's when the current one has no schedule).
  rescheduleProviderId = signal<number | null>(null);
  serviceProviders = signal<ServiceProvider[]>([]);
  providersLoading = signal(false);
  // Why the targeted professional cannot take the booking; null = they can
  // (or it is unknown yet / free-booking skips the provider path).
  providerIssue = signal<RescheduleProviderIssue | null>(null);

  /** QUI-972: other active professionals of the service the booking can move to. */
  alternativeProviders = computed(() => {
    const currentId = this.booking()?.provider_id ?? null;
    return this.serviceProviders().filter((p) => p.id !== currentId);
  });

  /** The booking moves to another professional than the one it has now. */
  switchedProvider = computed(() => {
    const target = this.rescheduleProviderId();
    return target != null && target !== (this.booking()?.provider_id ?? null);
  });

  /**
   * QUI-972: show the professional picker when the current one cannot take
   * the booking or the user already switched (so they can switch again or
   * go back), and there is someone else to pick.
   */
  showProviderPicker = computed(
    () =>
      (!this.isFreeBooking() &&
        (this.providerIssue() !== null || this.switchedProvider()) &&
        this.alternativeProviders().length > 0) ||
      // Ticket B (agenda híbrida): the professional is optional, so it can always be chosen.
      (this.isHybrid() && this.serviceProviders().length > 0),
  );

  providerIssueMessage = computed(() => {
    const issue = this.providerIssue();
    const name = this.rescheduleProviderName() || 'Este profesional';
    switch (issue) {
      case 'inactive':
        return `${name} está inactivo`;
      case 'no_schedule':
        return `${name} no tiene horario configurado`;
      case 'no_slots':
        return `${name} no tiene horarios disponibles para este servicio en los próximos 30 días`;
      default:
        return '';
    }
  });

  /** What to do when no other professional can take the booking. */
  providerIssueHint = computed(() => {
    const issue = this.providerIssue();
    if (!issue) return '';
    if (this.showProviderPicker()) return 'Elige otro profesional para reagendar.';
    if (issue === 'inactive') {
      return 'Actívalo en Reservas → Profesionales o asigna otro profesional activo a este servicio.';
    }
    return 'Configura su horario en Reservas → Configuración de horarios o asigna otro profesional a este servicio.';
  });

  isFreeBooking = computed(
    () => this.booking()?.product?.booking_mode === 'free_booking',
  );

  /**
   * Ticket B (agenda híbrida): with a professional the reschedule follows their
   * agenda; without one («Sin profesional») the service seats and store hours.
   */
  isHybrid = computed(() => isHybridBooking(this.booking()?.product?.booking_mode));

  rescheduleProviderName = computed(() => {
    const id = this.rescheduleProviderId();
    if (id == null) return '';
    const fromList = this.serviceProviders().find((p) => p.id === id);
    if (fromList) return providerDisplayName(fromList);
    const b = this.booking();
    if (b?.provider_id === id) {
      return providerDisplayName(b.provider);
    }
    return '';
  });

  statusLabel = computed(() => {
    const status = this.booking()?.status;
    const map: Record<BookingStatus, string> = {
      pending: 'Pendiente',
      confirmed: 'Confirmada',
      arriving: 'En sala',
      attending: 'Atendiendo',
      in_progress: 'En progreso',
      completed: 'Completada',
      cancelled: 'Cancelada',
      no_show: 'No asistió',
    };
    return status ? map[status] ?? status : '';
  });

  statusColor = computed(() => {
    const status = this.booking()?.status;
    const map: Record<BookingStatus, string> = {
      pending: 'status-pending',
      confirmed: 'status-confirmed',
      arriving: 'status-arriving',
      attending: 'status-attending',
      in_progress: 'status-in-progress',
      completed: 'status-completed',
      cancelled: 'status-cancelled',
      no_show: 'status-no-show',
    };
    return status ? map[status] ?? '' : '';
  });

  statusAccent = computed(() => {
    const status = this.booking()?.status;
    const map: Record<BookingStatus, string> = {
      pending: 'var(--color-warning)',
      confirmed: 'var(--color-info)',
      arriving: 'var(--color-success)',
      attending: 'var(--color-primary)',
      in_progress: 'var(--color-primary)',
      completed: 'var(--color-success)',
      cancelled: 'var(--color-error)',
      no_show: 'var(--color-neutral)',
    };
    return status ? map[status] ?? 'var(--color-primary)' : 'var(--color-primary)';
  });

  channelLabel = computed(() => {
    const channel = this.booking()?.channel;
    const map: Record<string, string> = {
      pos: 'Punto de venta',
      ecommerce: 'E-commerce',
      whatsapp: 'WhatsApp',
      agent: 'Agente AI',
      marketplace: 'Marketplace',
    };
    return channel ? map[channel] ?? channel : '';
  });

  channelIcon = computed(() => {
    const channel = this.booking()?.channel;
    const map: Record<string, string> = {
      pos: 'monitor',
      ecommerce: 'globe',
      whatsapp: 'message-circle',
      agent: 'bot',
      marketplace: 'store',
    };
    return channel ? map[channel] ?? 'globe' : 'globe';
  });

  isTerminal = computed(() => {
    const status = this.booking()?.status;
    return status === 'completed' || status === 'cancelled' || status === 'no_show';
  });

  /**
   * Check-in button is enabled for `confirmed` (will transition to arriving)
   * and for `arriving` (idempotent re-mark by staff), only in stores with the
   * service (queue arrival) or hospitality (hotel check-in) industry.
   */
  canCheckIn = computed(() => {
    const status = this.booking()?.status;
    if (status !== 'confirmed' && status !== 'arriving') return false;
    return industryAllowsArrival(this.storeIndustries());
  });

  /** «Check-in» with hospitality, «Registrar llegada» in a service store. */
  checkInLabel = computed(() => arrivalActionLabel(this.storeIndustries()));
  private isHotelCheckIn = computed(() => industryAllowsCheckIn(this.storeIndustries()));

  /** Resolved lazily (like the stations access) so specs without arrival never need the auth store. */
  private storeIndustries(): string[] {
    return this.injector.get(AuthFacade).storeIndustries();
  }

  /**
   * Manual "mark attending" button for staff once the customer is on
   * site. Distinct from check-in so the staff can flag "this customer is
   * next" without auto-starting the service.
   */
  canMarkAttending = computed(() => {
    const status = this.booking()?.status;
    // The chair call belongs to the attention queue of service stores.
    return status === 'arriving' && industryAllowsQueueCall(this.storeIndustries());
  });

  /// True while a check-in PATCH is in flight (button shows spinner).
  checkingIn = signal(false);
  /// True while a complete PATCH is in flight.
  completing = signal(false);

  canReschedule = computed(() => {
    const booking = this.booking();
    // A station-only booking (no service) cannot be moved or re-assigned: it is cancelled and created again.
    if (booking?.product_id === null) return false;
    const status = booking?.status;
    return status === 'pending' || status === 'confirmed';
  });

  isConsultation = computed(() => {
    return !!this.booking()?.product?.is_consultation;
  });

  showConsultationButton = computed(() => {
    const status = this.booking()?.status;
    return this.isConsultation() && (status === 'confirmed' || status === 'in_progress' || status === 'completed');
  });

  consultationButtonLabel = computed(() => {
    const status = this.booking()?.status;
    if (status === 'in_progress') return 'Atender Consulta';
    if (status === 'completed') return 'Ver Consulta';
    return 'Iniciar Consulta';
  });

  // Deposit (S15 / S17): loaded from the detail endpoint, which carries the `deposit` block.
  deposit = signal<BookingDeposit | null>(null);
  depositDialog = signal<'cancel' | 'decide' | null>(null);
  depositLinkUrl = signal<string | null>(null);
  depositLinkBusy = signal(false);

  // "Cobrar para reservar" (S15): payment link of the station's prepay.
  prepayLinkUrl = signal<string | null>(null);
  prepayAmount = signal<number | null>(null);
  prepayBusy = signal(false);
  /** `prepay` block of the detail endpoint: what was paid and what is left to collect. */
  prepay = signal<BookingPrepay | null>(null);
  registerPaymentOpen = signal(false);
  /** QUI-1166: which in-person charge the dialog registers: the rental prepay or the consumable deposit. */
  registerKind = signal<'prepay' | 'deposit'>('prepay');

  /** The charge has money on it: show "Pagado" and ask what happens with it when cancelling. */
  hasPrepayPaid = computed(() => (this.prepay()?.paid_amount ?? 0) > 0);

  /** Something is still left to collect (also true while the block is unknown, the backend decides). */
  prepayHasRemaining = computed(() => {
    const block = this.prepay();
    return !block || block.remaining > 0;
  });

  /**
   * A station booking that can still be prepaid: pending or confirmed, with no deposit link waiting
   * for payment. Whether the station charges a prepay, or it is already paid, is answered by the backend.
   */
  canRequestPrepay = computed(() => {
    const b = this.booking();
    if (!b || !(b.station_id || b.product?.requires_station)) return false;
    if (b.status !== 'pending' && b.status !== 'confirmed') return false;
    if (!this.prepayHasRemaining()) return false;
    return !this.pendingDepositRequest();
  });

  /**
   * QUI-1166 «Registrar pago»: a pending, confirmed or «En sala» (arriving) booking whose order still owes part
   * of the rental. The minimum is required (also to «Iniciar»); once met, the rest can still be paid here (up to `payable_max`).
   */
  canRegisterPrepay = computed(() => {
    const b = this.booking();
    const block = this.prepay();
    if (!b || !block || !['pending', 'confirmed', 'arriving'].includes(b.status)) return false;
    return Math.max(block.payable_max ?? 0, block.remaining) > 0;
  });

  /** QUI-1166 «Registrar anticipo»: the consumable deposit ($0 rental) the station asks and is not fully received. */
  canRegisterDeposit = computed(() => {
    const b = this.booking();
    const dep = this.deposit();
    if (!b || !dep || dep.required == null || dep.received >= dep.required) return false;
    return ['pending', 'confirmed', 'arriving', 'attending'].includes(b.status);
  });

  /** The booking is still to be served: what reserving asks is explained only then. */
  private readonly explainsDeposit = computed(() =>
    ['pending', 'confirmed', 'arriving', 'attending'].includes(this.booking()?.status ?? ''),
  );

  /** QUI-1283: legend of the consumable deposit, with the amount of the open link or the one received. */
  readonly depositLegend = computed(() => {
    const dep = this.deposit();
    if (!dep?.terms || !this.explainsDeposit()) return null;
    return stationDepositLegend({
      mode: 'consumable',
      amount: dep.pending_request?.amount ?? Math.max(dep.required ?? 0, dep.received),
      optional: dep.terms.policy === 'optional',
      leftoverPolicy: dep.terms.leftover_policy,
      accumulatesConsumption: dep.terms.accumulates_consumption,
      audience: 'staff',
    });
  });

  /** QUI-1283: legend of the charge that is part of the price of the booking. */
  readonly prepayLegend = computed(() => {
    const block = this.prepay();
    const minimum = block?.min_amount ?? 0;
    if (!block || !(minimum > 0) || !this.explainsDeposit()) return null;
    const amount = Math.max(minimum, block.pending_request?.amount ?? 0);
    return stationDepositLegend({
      mode: 'rental',
      amount,
      total: block.order_total,
      balance: block.order_total - Math.max(amount, block.paid_amount),
      audience: 'staff',
    });
  });

  openRegisterCharge(kind: 'prepay' | 'deposit'): void {
    this.registerKind.set(kind);
    this.registerPaymentOpen.set(true);
  }

  /** Money is on the booking: cancelling it or a no-show needs an explicit decision. */
  hasDepositBalance = computed(() => (this.deposit()?.balance ?? 0) > 0);

  /** The deposit is still unpaid: the slot is held until `expires_at`. */
  pendingDepositRequest = computed(() => this.deposit()?.pending_request ?? null);

  /** "Decidir anticipo": a paid deposit on a booking that already should have started (or the cron deferred it). */
  canDecideDeposit = computed(() => {
    const b = this.booking();
    const dep = this.deposit();
    if (!b || !dep || dep.balance <= 0) return false;
    if (!['pending', 'confirmed', 'arriving', 'attending'].includes(b.status)) return false;
    return !!dep.decision_due_at || this.hasStarted(b);
  });

  // --- Order of the booking (normal payment flow) and extra charges ---
  /** `order` block of the detail endpoint; null when the booking has no order. */
  order = signal<BookingOrderSummary | null>(null);
  /** The detail finished loading, so a missing order is a real "no order". */
  orderLoaded = signal(false);
  /**
   * Order of a booking with money already on it.
   *
   * `remaining_balance` is only refreshed when a payment is applied, so an
   * order that never received money keeps it at 0 and the block read
   * "no hay saldo pendiente" on an order nobody had paid. The live figures are
   * derived from `grand_total − total_paid` (both maintained by every payment
   * path); the stored column is never read here.
   */
  orderTotal = computed(() => this.toNumber(this.order()?.grand_total));
  orderPaid = computed(() => this.toNumber(this.order()?.total_paid));
  /** Anulled orders owe nothing: a cancelled/refunded order must not ask to collect. */
  orderClosed = computed(() => ['cancelled', 'refunded'].includes(this.order()?.state ?? ''));
  orderPending = computed(() => {
    if (!this.order() || this.orderClosed()) return 0;
    const pending = Math.round((this.orderTotal() - this.orderPaid()) * 100) / 100;
    return pending > 0 ? pending : 0;
  });
  /** Fully paid (and not annulled): the block offers "Ver orden" only, no collection. */
  orderIsPaid = computed(
    () => !!this.order() && !this.orderClosed() && this.orderTotal() > 0 && this.orderPending() <= 0,
  );
  orderBadgeLabel = computed(() => {
    const state = this.order()?.state;
    if (!state) return '';
    if (this.orderIsPaid()) return 'Pagada';
    return ORDER_STATE_LABELS[state] ?? state;
  });
  /** Charges only while the order is still open for edits. */
  canAddCharge = computed(() => {
    const state = this.order()?.state;
    return !!state && ['created', 'pending_payment', 'draft'].includes(state);
  });
  chargeOpen = signal(false);
  chargeProducts = signal<Product[]>([]);
  chargeProductId = signal<number | null>(null);
  chargeQuantity = signal(1);
  chargeBusy = signal(false);
  /** Only products the booking can take: services or items without inventory. */
  chargeOptions = computed(() =>
    this.chargeProducts().filter((p) => p.product_type === 'service' || !p.track_inventory),
  );
  canSubmitCharge = computed(
    () => this.chargeProductId() !== null && this.chargeQuantity() >= 1 && !this.chargeBusy(),
  );

  /** QUI-1060 F3: tareas del CRM de una reserva de plan; vacío oculta la sección. */
  readonly planTasks = signal<PlanBookingTask[]>([]);
  protected readonly taskStatusLabel = planTaskStatusLabel;
  protected readonly taskStatusClass = planTaskStatusClass;
  protected readonly taskOwnerLabel = planTaskOwnerLabel;
  /** S15: group, return date and public itinerary of a plan booking; null hides the section. */
  readonly planItinerary = signal<PlanBookingItinerary | null>(null);
  protected readonly itineraryDate = formatItineraryDate;
  protected planEnd(date: string | null | undefined, time: string | null | undefined): string {
    return formatPlanEnd(date, time, panelClock);
  }
  /** «4 adultos y 2 niños»; empty when the booking has no group. */
  readonly planPaxLabel = computed(() => {
    const b = this.booking();
    const adults = b?.pax_adults ?? 0;
    const children = b?.pax_children ?? 0;
    const parts: string[] = [];
    if (adults) parts.push(`${adults} ${adults === 1 ? 'adulto' : 'adultos'}`);
    if (children) parts.push(`${children} ${children === 1 ? 'niño' : 'niños'}`);
    return parts.join(' y ');
  });
  /** QUI-1123 pulido: a booking of 24 h or more reads with its return day and days, not minutes. */
  readonly multiDaySpan = computed(() => bookingMultiDaySpan(this.booking()));
  /** Return date of a multi-day plan booking (itinerary first, else the booking end date). */
  readonly planReturnDate = computed(() => {
    const b = this.booking();
    const end = this.planItinerary()?.end_date ?? b?.end_date ?? null;
    return end && b && end.slice(0, 10) !== b.date.slice(0, 10) ? end : null;
  });

  private bookingEffect = effect(() => {
    const b = this.booking();
    if (b?.id) {
      this.loadSubmission(b.id);
      this.loadDeposit(b);
      this.loadPlanTasks(b);
      this.loadPlanItinerary(b);
    } else {
      this.planItinerary.set(null);
      this.planTasks.set([]);
      this.submission.set(null);
      this.prediagnosisHtml.set('');
      this.deposit.set(null);
    }
  });

  private loadPlanItinerary(b: Booking): void {
    this.planItinerary.set(null);
    if (!isPlanBooking(b)) return;
    const id = b.id;
    this.plansService
      .getBookingItinerary(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (itinerary) => {
          if (this.booking()?.id !== id) return;
          this.planItinerary.set(itinerary);
        },
        error: () => this.planItinerary.set(null),
      });
  }

  private loadPlanTasks(b: Booking): void {
    this.planTasks.set([]);
    if (!isPlanBooking(b)) return;
    const id = b.id;
    this.plansService
      .getBookingTasks(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          // Respuesta tardía de otra reserva: se descarta.
          if (this.booking()?.id !== id) return;
          this.planTasks.set(sortPlanTasks(list ?? []));
        },
        // Sin permiso o error de red: la sección simplemente no aparece.
        error: () => this.planTasks.set([]),
      });
  }

  openPlanTask(taskId: number): void {
    this.closed.emit();
    this.router.navigate(['/admin/customers/tasks'], { queryParams: { task: taskId } });
  }

  onOpen(): void {
    const b = this.booking();
    this.editing.set(false);
    this.notesValue.set(b?.notes || '');
    this.internalNotesValue.set(b?.internal_notes || '');
    this.savingNotes.set(false);
    this.rescheduling.set(false);
    this.selectedDate.set('');
    this.selectedSlot.set(null);
    this.slots.set([]);
    this.submittingReschedule.set(false);
  }

  toggleEdit(): void {
    if (this.editing()) {
      const b = this.booking();
      this.notesValue.set(b?.notes || '');
      this.internalNotesValue.set(b?.internal_notes || '');
      this.editing.set(false);
    } else {
      this.editing.set(true);
    }
  }

  saveNotes(): void {
    const b = this.booking();
    if (!b) return;

    this.savingNotes.set(true);
    this.reservationsService.updateNotes(b.id, {
      notes: this.notesValue(),
      internal_notes: this.internalNotesValue(),
    })
      .pipe(finalize(() => this.savingNotes.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => {
          this.editing.set(false);
          this.notesUpdated.emit();
          this.toastService.success('Notas actualizadas');
        },
        error: () => {
          this.toastService.error('Error al guardar las notas');
        },
      });
  }

  // --- Inline Reschedule ---

  startReschedule(): void {
    const b = this.booking();
    this.rescheduling.set(true);
    this.rescheduleProviderId.set(b?.provider_id ?? null);
    this.providerIssue.set(null);
    this.serviceProviders.set([]);
    this.loadServiceProviders();
    if (this.isFreeBooking()) {
      // QUI-972: free-booking services follow store hours, not any
      // professional — skip the provider path entirely (the backend
      // answers [] when a provider filter meets free-booking).
      this.generateFallbackDates();
      return;
    }
    this.loadProviderDates();
  }

  cancelReschedule(): void {
    this.rescheduling.set(false);
    this.selectedDate.set('');
    this.selectedSlot.set(null);
    this.slots.set([]);
    this.rescheduleProviderId.set(null);
    this.providerIssue.set(null);
  }

  private loadServiceProviders(): void {
    const b = this.booking();
    if (!b?.product_id) return;
    this.providersLoading.set(true);
    this.reservationsService
      .getProvidersForService(b.product_id)
      .pipe(finalize(() => this.providersLoading.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (providers) => this.serviceProviders.set(providers ?? []),
        error: () => this.serviceProviders.set([]),
      });
  }

  /** `null` = «Sin profesional» (Ticket B: only a hybrid booking without a professional offers it). */
  selectRescheduleProvider(providerId: number | null): void {
    if (this.rescheduleProviderId() === providerId) return;
    this.rescheduleProviderId.set(providerId);
    this.providerIssue.set(null);
    this.selectedDate.set('');
    this.selectedSlot.set(null);
    this.slots.set([]);
    this.dates.set([]);
    this.loadProviderDates();
  }

  private loadProviderDates(): void {
    const providerId = this.rescheduleProviderId();
    const b = this.booking();
    if (!providerId) {
      this.generateFallbackDates();
      return;
    }

    // QUI-972: an inactive professional cannot take the booking (the
    // reschedule endpoint rejects them); say so instead of empty dates.
    if (providerId === b?.provider_id && b?.provider?.is_active === false) {
      this.providerIssue.set('inactive');
      this.dates.set([]);
      this.slots.set([]);
      return;
    }

    this.loadingDates.set(true);
    const today = new Date();
    const endDate = new Date(today);
    endDate.setDate(today.getDate() + 30);
    const dateFrom = this.formatDateISO(today);
    const dateTo = this.formatDateISO(endDate);

    // QUI-1100: `b.id` keeps the booking from filling its own day (a 12 h
    // tour with a single guide), so that day stays selectable.
    this.reservationsService
      .getProviderDates(providerId, dateFrom, dateTo, b?.product_id ?? undefined, b?.id)
      .pipe(finalize(() => this.loadingDates.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (providerDates) => {
          const list = providerDates ?? [];
          // `available_slot_count` (sent with product_id) counts real slots
          // for the service duration; older APIs only report has_schedule.
          const knowsSlots = list.some((d) => d.available_slot_count !== undefined);
          const availableDates = this.withOwnBookingDate(
            list.filter(
              (d) => d.has_schedule && (!knowsSlots || (d.available_slot_count ?? 0) > 0),
            ),
            dateTo,
          );
          if (!list.some((d) => d.has_schedule)) {
            this.providerIssue.set('no_schedule');
          } else if (availableDates.length === 0) {
            this.providerIssue.set('no_slots');
          } else {
            this.providerIssue.set(null);
          }
          this.dates.set(availableDates);
          this.slots.set([]);
          if (availableDates.length > 0) {
            this.selectDate(this.initialRescheduleDate(availableDates));
          }
        },
        error: () => this.generateFallbackDates(),
      });
  }

  private generateFallbackDates(): void {
    const dates: ProviderDateInfo[] = [];
    const today = new Date();
    for (let i = 0; i < 14; i++) {
      const d = new Date(today);
      d.setDate(today.getDate() + i);
      dates.push({
        date: this.formatDateISO(d),
        day_of_week: d.getDay(),
        has_schedule: true,
        booking_count: 0,
        bookings: [],
      });
    }
    const withOwn = this.withOwnBookingDate(dates, dates[dates.length - 1].date);
    this.dates.set(withOwn);
    if (withOwn.length > 0) {
      this.selectDate(this.initialRescheduleDate(withOwn));
    }
  }

  /** QUI-1100: the booking's own day (`YYYY-MM-DD`). */
  private ownBookingDate(): string {
    return String(this.booking()?.date ?? '').slice(0, 10);
  }

  /** QUI-1100: the reschedule keeps the booking's own professional (or has none). */
  private keepsOwnProvider(): boolean {
    const b = this.booking();
    if (!b) return false;
    return this.isFreeBooking() || this.rescheduleProviderId() === (b.provider_id ?? null);
  }

  /**
   * QUI-1100: the booking's own day is always offered with its own
   * professional, even when it falls after the loaded window (`rangeEnd`).
   * Days inside the window keep the server's answer.
   */
  private withOwnBookingDate(dates: ProviderDateInfo[], rangeEnd: string): ProviderDateInfo[] {
    const own = this.ownBookingDate();
    if (!own || own <= rangeEnd || !this.keepsOwnProvider()) return dates;
    if (dates.some((d) => d.date === own)) return dates;
    const [y, m, d] = own.split('-').map(Number);
    return [
      ...dates,
      { date: own, day_of_week: new Date(y, m - 1, d).getDay(), has_schedule: true, booking_count: 0, bookings: [] },
    ];
  }

  /** QUI-1100: open on the booking's own day when it is offered, so its time shows as «Actual». */
  private initialRescheduleDate(dates: ProviderDateInfo[]): string {
    const own = this.ownBookingDate();
    const offered = this.keepsOwnProvider() && dates.some((d) => d.date === own);
    return offered ? own : dates[0].date;
  }

  /** QUI-1100: the slot is the booking's current time with its own professional. */
  isCurrentSlot(slot: AvailabilitySlot): boolean {
    const b = this.booking();
    if (!b || !this.keepsOwnProvider()) return false;
    return (
      slot.date === this.ownBookingDate() &&
      slot.start_time === b.start_time &&
      slot.end_time === b.end_time
    );
  }

  selectDate(date: string): void {
    this.selectedDate.set(date);
    this.selectedSlot.set(null);
    this.loadSlots(date);
  }

  private loadSlots(date: string): void {
    const b = this.booking();
    if (!b || b.product_id === null) return;

    this.loadingSlots.set(true);
    // QUI-972: free-booking uses store hours (no provider filter); other
    // modes use the targeted professional (possibly just switched).
    const providerId = this.isFreeBooking()
      ? undefined
      : (this.rescheduleProviderId() ?? undefined);
    // QUI-1100: the booking being rescheduled keeps its own time selectable.
    this.reservationsService.getAvailability(b.product_id, date, date, providerId, undefined, undefined, b.id)
      .pipe(finalize(() => this.loadingSlots.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (slots) => this.slots.set(slots.filter(s => s.total_available > 0)),
        error: () => this.slots.set([]),
      });
  }

  selectSlot(slot: AvailabilitySlot): void {
    this.selectedSlot.set(slot);
  }

  getSelectedDateBookings(): Array<{
    id: number;
    start_time: string;
    end_time: string;
    status: string;
    customer_name: string;
    service_name: string;
  }> {
    const selected = this.selectedDate();
    const dateInfo = this.dates().find((d) => d.date === selected);
    return dateInfo?.bookings || [];
  }

  submitReschedule(): void {
    const slot = this.selectedSlot();
    const b = this.booking();
    if (!slot || !b) return;

    // QUI-1100: the same time with the same professional is not a reschedule;
    // calling the server would notify the customer of a change that never happened.
    if (this.isCurrentSlot(slot)) {
      this.toastService.info('La reserva ya está en ese horario. No se hicieron cambios.');
      this.cancelReschedule();
      return;
    }

    this.submittingReschedule.set(true);
    const targetProviderId = this.isFreeBooking() ? undefined : (this.rescheduleProviderId() ?? undefined);
    this.reservationsService.rescheduleReservation(b.id, {
      date: slot.date,
      start_time: slot.start_time,
      end_time: slot.end_time,
      // QUI-972: only send when the professional actually changed.
      ...(targetProviderId != null && targetProviderId !== b.provider_id
        ? { provider_id: targetProviderId }
        : {}),
    })
      .pipe(finalize(() => this.submittingReschedule.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => {
          this.toastService.success('Reserva reagendada exitosamente');
          this.rescheduling.set(false);
          this.rescheduled.emit();
        },
        error: (err) => {
          // QUI-1100: say why the server refused (busy professional, inactive, …).
          this.toastService.error(
            extractApiErrorMessage(err) || 'Error al reagendar. El horario no está disponible.',
          );
        },
      });
  }

  // --- Consultation Navigation ---

  goToConsultation(): void {
    const b = this.booking();
    if (!b) return;
    this.closed.emit();
    this.router.navigate(['/admin/consultations', b.id, 'attend']);
  }

  // --- Check-in / Mark attending (appointment redesign) ---

  /**
   * POST PATCH /:id/check-in (server marks `arrival_at`, transitions to
   * `arriving`, and broadcasts `booking.arrival_recorded` so the smart
   * queue refreshes + notifies the next-in-line customer).
   */
  checkIn(): void {
    const b = this.booking();
    if (!b || this.checkingIn() || !this.canCheckIn()) return;
    this.checkingIn.set(true);
    this.reservationsService.checkInReservation(b.id)
      .pipe(finalize(() => this.checkingIn.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.checkedIn.emit(updated);
          this.toastService.success(`${this.isHotelCheckIn() ? 'Check-in registrado' : 'Llegada registrada'}. Cliente en cola.`);
        },
        error: (error) => {
          // A coded rejection (e.g. 403 BOOKING_ARRIVAL_INDUSTRY_001) says why; anything else keeps the generic text.
          this.toastService.error(error?.error?.error_code ? extractApiErrorMessage(error) : this.isHotelCheckIn() ? 'No se pudo registrar el check-in' : 'No se pudo registrar la llegada');
        },
      });
  }

  /**
   * PATCH /:id/mark-attending. The staff is calling this customer to the
   * chair; the queue listener fires `appointment_queued` to the customer.
   */
  markAttending(): void {
    const b = this.booking();
    if (!b || this.checkingIn()) return;
    this.checkingIn.set(true);
    this.reservationsService.markAttending(b.id)
      .pipe(finalize(() => this.checkingIn.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.checkedIn.emit(updated);
          this.toastService.success('Cliente llamado a la silla');
        },
        error: () => {
          this.toastService.error('No se pudo marcar como atendiendo');
        },
      });
  }

  /** Start the booking service from the detail modal. */
  startBooking(): void {
    const b = this.booking();
    if (!b) return;
    if (b.product?.requires_station || b.product_id === null) {
      this.checkingIn.set(true);
      this.http.post<any>(`${environment.apiUrl}/store/service-sessions`, { booking_id: b.id })
        .pipe(finalize(() => this.checkingIn.set(false)), takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (response) => {
            const token = response?.data?.access_token;
            const url = response?.data?.access_url || (token ? `${window.location.origin}/seguimiento-servicio/${encodeURIComponent(token)}` : '');
            if (response?.data?.email_delivery_status === 'sent') this.toastService.success('Enlace de seguimiento enviado al correo del cliente.');
            else if (response?.data?.email_delivery_status === 'failed') this.toastService.error('No se pudo enviar el correo; copia el enlace temporal para compartirlo.');
            if (url && navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(url).then(
                () => this.toastService.success('Atención iniciada. Enlace de seguimiento copiado.'),
                () => window.prompt('Atención iniciada. Copia el enlace temporal para compartirlo con el cliente:', url),
              );
            } else if (url) {
              window.prompt('Atención iniciada. Copia el enlace temporal para compartirlo con el cliente:', url);
            }
            this.started.emit(b);
          },
          error: (error) => {
            this.toastService.error(error?.error?.message || 'No se pudo iniciar la atención. Verifica que la reserva tenga estación asignada.');
            this.offerMissingCharge(error?.error?.error_code);
          },
        });
      return;
    }
    this.checkingIn.set(true);
    this.reservationsService.startReservation(b.id)
      .pipe(finalize(() => this.checkingIn.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.started.emit(updated);
        },
        error: () => {
          this.toastService.error('Error al iniciar el servicio');
        },
      });
  }

  /**
   * QUI-1166: «Iniciar» refused because the station's deposit is missing; open the in-person charge so the
   * cashier registers it right there (rental minimum → «Registrar pago», $0 rental → «Registrar anticipo»).
   */
  private offerMissingCharge(code: string | undefined): void {
    if (code !== 'STATION_BOOKING_021' && code !== 'SERVICE_DEPOSIT_008') return;
    if (this.canRegisterPrepay() && (this.prepay()?.remaining ?? 0) > 0) this.openRegisterCharge('prepay');
    else if (this.canRegisterDeposit()) this.openRegisterCharge('deposit');
  }

  /** Complete the booking service from the detail modal. */
  completeBooking(): void {
    const b = this.booking();
    if (!b) return;
    this.completing.set(true);
    this.reservationsService.completeReservation(b.id)
      .pipe(finalize(() => this.completing.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.completed.emit(updated);
        },
        error: () => {
          this.toastService.error('Error al completar el servicio');
        },
      });
  }

  // --- Data Collection ---

  private loadSubmission(bookingId: number) {
    this.submissionsService.getByBooking(bookingId).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (data) => {
        this.submission.set(data);
        if (data?.ai_prediagnosis) {
          this.prediagnosisHtml.set(data.ai_prediagnosis);
        }
      },
      error: () => this.submission.set(null),
    });
  }

  // --- «Ir a la estación» (QUI-1190) ---

  /** Open station session of the booking, from the detail endpoint (the list payload may carry it too). */
  private detailSessionId = signal<number | null>(null);
  activeSessionId = computed<number | null>(() => {
    const id = this.detailSessionId() ?? this.booking()?.active_session_id ?? null;
    return typeof id === 'number' && id > 0 ? id : null;
  });

  /** The user may enter the stations module; resolved lazily so bookings without a session never need the auth store. */
  private canEnterStations(): boolean {
    const auth = this.injector.get(AuthFacade);
    const roles = auth.userRoles();
    const hasPermission =
      auth.userPermissions().includes(STATIONS_ACCESS_PERMISSION) ||
      roles.includes('super_admin') ||
      roles.includes('SUPER_ADMIN');
    if (!hasPermission) return false;
    // Same visibility the sidebar applies to the stations entry (user/store panel_ui, industry).
    return this.injector.get(MenuFilterService).canSeeKey(STATIONS_MODULE_KEY, 'sidebar').allowed;
  }

  /** Only while the attention is open: a closed or charged one has no session to open. */
  showStationAccess = computed(() => {
    const b = this.booking();
    if (!b || this.activeSessionId() == null || this.isTerminal() || this.rescheduling()) return false;
    return this.canEnterStations();
  });

  goToStation(): void {
    const id = this.activeSessionId();
    if (id == null) return;
    this.closed.emit();
    void this.router.navigate(['/admin/services/stations/session', id]);
  }

  // --- Deposit (S15 / S17) ---

  private loadDeposit(b: Booking): void {
    this.depositLinkUrl.set(null);
    this.prepayLinkUrl.set(null);
    this.prepayAmount.set(null);
    this.prepay.set(b.prepay ?? null);
    this.deposit.set(b.deposit ?? null);
    this.detailSessionId.set(null);
    this.order.set(b.order && b.order.state ? b.order : null);
    this.orderLoaded.set(false);
    this.chargeOpen.set(false);
    this.reservationsService
      .getReservation(b.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          this.deposit.set(detail?.deposit ?? null);
          this.detailSessionId.set(detail?.active_session_id ?? null);
          this.prepay.set(detail?.prepay ?? null);
          this.order.set(detail?.order ?? null);
          this.orderLoaded.set(true);
        },
        error: () => this.deposit.set(b.deposit ?? null),
      });
  }

  protected toNumber(value: number | string | null | undefined): number {
    const parsed = Number(value ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /** Opens the inline "Agregar cargo" form and loads the catalog once. */
  openCharge(): void {
    this.chargeProductId.set(null);
    this.chargeQuantity.set(1);
    this.chargeOpen.set(true);
    if (this.chargeProducts().length > 0) return;
    this.productsService
      .getProducts({ limit: 100, state: 'active' as Product['state'], is_sellable: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (page) => this.chargeProducts.set(page.data ?? []),
        error: () => this.toastService.error('No se pudieron cargar los productos'),
      });
  }

  onChargeProductChange(value: string | number | null): void {
    this.chargeProductId.set(value ? Number(value) : null);
  }

  onChargeQuantityChange(value: string | number): void {
    this.chargeQuantity.set(Math.max(0, Math.trunc(Number(value) || 0)));
  }

  /** Posts the charge and refreshes the order block with the answered detail. */
  submitCharge(): void {
    const b = this.booking();
    const productId = this.chargeProductId();
    if (!b || productId === null || !this.canSubmitCharge()) return;
    this.chargeBusy.set(true);
    this.reservationsService
      .addCharge(b.id, { product_id: productId, quantity: this.chargeQuantity() })
      .pipe(finalize(() => this.chargeBusy.set(false)), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          this.order.set(detail?.order ?? this.order());
          this.deposit.set(detail?.deposit ?? this.deposit());
          this.prepay.set(detail?.prepay ?? this.prepay());
          this.chargeOpen.set(false);
          this.toastService.success('Cargo agregado');
        },
        error: (err) => this.toastService.error(extractApiErrorMessage(err) || 'No se pudo agregar el cargo'),
      });
  }

  /** Normal payment flow: the order detail page. */
  goToOrder(): void {
    const id = this.order()?.id;
    if (!id) return;
    this.closed.emit();
    this.router.navigate(['/admin/orders', id]);
  }

  /** Date-only strings are read as local calendar parts, never through `new Date('YYYY-MM-DD')` (UTC shift). */
  private hasStarted(b: Booking): boolean {
    const [y, m, d] = (b.date ?? '').slice(0, 10).split('-').map(Number);
    const [hh, mm] = (b.start_time ?? '').split(':').map(Number);
    if (!y || !m || !d || Number.isNaN(hh) || Number.isNaN(mm)) return false;
    return new Date(y, m - 1, d, hh, mm).getTime() <= Date.now();
  }

  /** Cancel asks what happens with the deposit first when there is money on the booking. */
  requestCancel(b: Booking): void {
    if (this.hasDepositBalance() || this.hasPrepayPaid()) this.depositDialog.set('cancel');
    else this.cancelled.emit(b);
  }

  /** "Registrar pago" saved: the parent reloads and closes (same exit as a deposit decision). */
  onPrepayPaymentRegistered(): void {
    this.registerPaymentOpen.set(false);
    this.rescheduled.emit();
  }

  onDepositDialogDone(): void {
    this.depositDialog.set(null);
    // The parent closes this modal and reloads its lists on `rescheduled`.
    this.rescheduled.emit();
  }

  generateDepositLink(): void {
    const b = this.booking();
    if (!b || this.depositLinkBusy()) return;
    this.depositLinkBusy.set(true);
    this.reservationsService
      .rotateDepositLink(b.id)
      .pipe(finalize(() => this.depositLinkBusy.set(false)), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.depositLinkUrl.set(bookingPaymentUrl(result));
          this.toastService.success('Enlace de pago generado');
        },
        error: (err) => this.toastService.error(extractApiErrorMessage(err)),
      });
  }

  copyDepositLink(): void {
    const url = this.depositLinkUrl();
    if (!url) return;
    navigator.clipboard
      .writeText(url)
      .then(() => this.toastService.success('Enlace copiado'))
      .catch(() => this.toastService.error('No se pudo copiar el enlace'));
  }

  shareDepositLink(): void {
    const url = this.depositLinkUrl();
    if (!url) return;
    if (navigator.share) {
      navigator.share({ title: 'Pago del anticipo', url }).catch(() => undefined);
    } else {
      this.copyDepositLink();
    }
  }

  generatePrepayLink(): void {
    const b = this.booking();
    if (!b || this.prepayBusy()) return;
    this.prepayBusy.set(true);
    this.reservationsService
      .openPrepayLink(b.id)
      .pipe(finalize(() => this.prepayBusy.set(false)), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.prepayLinkUrl.set(bookingPaymentUrl(result));
          this.prepayAmount.set(result.amount ?? null);
          this.toastService.success('Enlace de pago generado');
        },
        // RENTAL_PREPAY_001..005 carry their own Spanish message.
        error: (err) => this.toastService.error(extractApiErrorMessage(err) || 'No fue posible generar el enlace de pago.'),
      });
  }

  copyPrepayLink(): void {
    const url = this.prepayLinkUrl();
    if (!url) return;
    navigator.clipboard
      .writeText(url)
      .then(() => this.toastService.success('Enlace copiado'))
      .catch(() => this.toastService.error('No se pudo copiar el enlace'));
  }

  sharePrepayLink(): void {
    const url = this.prepayLinkUrl();
    if (!url) return;
    if (navigator.share) {
      navigator.share({ title: 'Pago para reservar', url }).catch(() => undefined);
    } else {
      this.copyPrepayLink();
    }
  }

  copyIntakeLink() {
    const token = this.submission()?.token;
    if (token) {
      const url = `${window.location.origin}/preconsulta/${token}`;
      navigator.clipboard.writeText(url);
    }
  }

  // --- Image fallback ---

  onImageError(productId: number): void {
    this.imageErrors.update(errors => ({ ...errors, [productId]: true }));
  }

  // --- Formatters ---

  formatDate(date: string): string {
    const d = this.parseDate(date);
    const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const months = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    return `${days[d.getDay()]}, ${d.getDate()} de ${months[d.getMonth()]} ${d.getFullYear()}`;
  }

  formatDateShort(date: string): string {
    const d = this.parseDate(date);
    const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    return `${days[d.getDay()]} ${d.getDate()}`;
  }

  private parseDate(date: string): Date {
    // Handle both "2026-03-28" and "2026-03-28T00:00:00.000Z" formats
    const dateStr = date.includes('T') ? date.split('T')[0] : date;
    return new Date(dateStr + 'T12:00:00');
  }

  formatTime(time: string): string {
    const [hours, minutes] = time.split(':').map(Number);
    const ampm = hours >= 12 ? 'PM' : 'AM';
    const h = hours % 12 || 12;
    return panelClock(time, `${h}:${minutes.toString().padStart(2, '0')} ${ampm}`);
  }

  getDurationMinutes(): number {
    const b = this.booking();
    if (!b) return 0;
    // 22:00 → 01:00 ends the next day (S21): the shared kernel counts past midnight.
    return windowMinutes({ start_time: b.start_time.slice(0, 5), end_time: b.end_time.slice(0, 5) });
  }

  private formatDateISO(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}
