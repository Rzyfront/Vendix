import { ProviderNamePipe } from '../../../../../../../shared/pipes/provider-name/provider-name.pipe';
import { Component, input, output, signal, computed, inject, DestroyRef } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { HttpClient, HttpParams } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import type { FreeProvidersAtTime } from '../../../interfaces/reservation.interface';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  SpinnerComponent,
  StepsLineComponent,
  StepsLineItem,
} from '../../../../../../../shared/components';
import { ReservationsService } from '../../../services/reservations.service';
import { ServicePlansService } from '../../../../products/services/service-plans.service';
import { ToastService } from '../../../../../../../shared/components';
import { environment } from '../../../../../../../../environments/environment';
import { debounceTime, Subject, switchMap, of, forkJoin, catchError, Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { formatArrivalTime, isDateOnlyBookingService } from '../../../utils/service-duration.util';
import { BookingSchedulerModalComponent } from '../../../../../../../shared/components/booking-scheduler-modal/booking-scheduler-modal.component';
import { extractApiErrorMessage } from '../../../../../../../core/utils/api-error-handler';
import {
  needsPosConfigurator,
  schedulerPayloadToCreateBooking,
  type SchedulerBookingPayload,
} from '../../../utils/scheduler-booking.util';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { BookingPriceEditComponent } from '../../../../../../../shared/components/booking-scheduler-modal/booking-price-edit.component';
import {
  bookingPriceEditFields,
  canOverrideBookingPrice,
  type BookingPriceEdit,
} from '../../../../../../../shared/utils/booking-price-edit.util';
import { panelClock } from '../../../../../../../shared/utils/panel-reading.util';

@Component({
  selector: 'app-quick-book-from-slot-modal',
  standalone: true,
  imports: [ProviderNamePipe, FormsModule, ModalComponent, ButtonComponent, IconComponent, SpinnerComponent, StepsLineComponent,
    DecimalPipe, BookingSchedulerModalComponent, BookingPriceEditComponent,
  ],
  templateUrl: './quick-book-from-slot-modal.component.html',
  styleUrls: ['./quick-book-from-slot-modal.component.scss'],
})
export class QuickBookFromSlotModalComponent {
  private http = inject(HttpClient);
  private reservationsService = inject(ReservationsService);
  private toastService = inject(ToastService);
  private plansService = inject(ServicePlansService);
  private authFacade = inject(AuthFacade);

  // Inputs
  readonly isOpen = input<boolean>(false);
  readonly prefilledDate = input<string>('');
  readonly prefilledTime = input<string>('');

  // Outputs
  readonly closed = output<void>();
  readonly created = output<void>();

  // State
  currentStep = signal(0);
  services = signal<any[]>([]);
  serviceSearch = signal('');
  selectedService = signal<any>(null);
  loadingServices = signal(false);

  readonly filteredServices = computed(() => {
    const all = this.services();
    const query = this.serviceSearch().toLowerCase().trim();
    if (!query) return all.slice(0, 5);
    return all.filter(s => s.name?.toLowerCase().includes(query));
  });

  readonly hasMoreServices = computed(() => {
    return !this.serviceSearch() && this.services().length > 5;
  });

  // Provider selection
  providers = signal<any[]>([]);
  selectedProvider = signal<any>(null);
  loadingProviders = signal(false);
  skipAvailability = signal(false);

  /**
   * QUI-1157 — who is free at the tapped time, read with the rule the booking is
   * saved with. null while unknown, for a service booked by date, or when the
   * read failed: then every professional of the service is offered, as before.
   */
  freeCheck = signal<FreeProvidersAtTime | null>(null);
  private readonly freeProviderIds = computed<Set<number> | null>(() => {
    const check = this.freeCheck();
    return check?.checked ? new Set(check.providers.map((p) => p.id)) : null;
  });
  /**
   * Professionals offered: only the free ones. Booking without checking the
   * availability keeps offering all of them, the busy ones marked «Ocupado».
   */
  readonly visibleProviders = computed(() => {
    const free = this.freeProviderIds();
    if (!free || this.skipAvailability()) return this.providers();
    return this.providers().filter((p) => free.has(p.id));
  });
  /** Nobody is free at the tapped time: said before the form, and it cannot continue. */
  readonly nobodyFree = computed(
    () => this.freeProviderIds()?.size === 0 && !this.skipAvailability(),
  );

  customerSearch = signal('');
  customers = signal<any[]>([]);
  selectedCustomer = signal<any>(null);
  searchingCustomers = signal(false);
  notes = signal('');
  submitting = signal(false);

  // QUI-976 — frequent-customers suggestions (same backend source as POS).
  topCustomers = signal<any[]>([]);
  loadingTopCustomers = signal(false);
  showingTopSuggestions = computed(
    () =>
      this.customerSearch().trim().length < 2 &&
      !this.searchingCustomers() &&
      !this.selectedCustomer(),
  );
  private destroyRef = inject(DestroyRef);

  /**
   * QUI-1090 D / P1-2: a service booked by date (one day or more, free booking, no station)
   * starts on the clicked date and the clicked hour is ignored; any other mode keeps the hour.
   */
  readonly isDaysService = computed(() => isDateOnlyBookingService(this.selectedService()));
  readonly arrivalLabel = computed(() => formatArrivalTime(this.selectedService()));

  /**
   * QUI-1165: a group package is configured with the POS configurator
   * (`app-booking-scheduler-modal`): people by type, event, server price, professional,
   * notes and location. It opens prefilled with the tapped day and hour; any other
   * service keeps the quick steps below.
   */
  readonly configuratorService = signal<any>(null);
  /** Package whose plan the server is confirming (`is_plan`) before the configurator opens. */
  readonly checkingPlanId = signal<number | null>(null);
  readonly configuratorPrefill = computed(() => ({
    date: this.prefilledDate(),
    ...(this.prefilledTime() ? { start_time: this.prefilledTime() } : {}),
  }));

  /**
   * QUI-1165: the agenda edits the booking price with the POS cart rule: the service allows
   * price editing (`allow_pos_price_override`) and the user holds `store:pos:price_override`
   * (or is super admin). The server checks it again (QUI-1158). Without it, nothing is offered.
   */
  readonly canEditPrice = computed(() =>
    canOverrideBookingPrice(
      this.selectedService(),
      this.authFacade.userPermissions(),
      this.authFacade.userRoles(),
    ),
  );
  /** Price edited in the confirmation step of a simple appointment; null charges the catalog. */
  readonly priceEdit = signal<BookingPriceEdit | null>(null);
  /** What a simple appointment charges without an edit (taxes included), as the catalog lists it. */
  readonly catalogPrice = computed<number>(() => {
    const service = this.selectedService();
    const price = Number(service?.final_price ?? service?.base_price ?? 0);
    return Number.isFinite(price) ? price : 0;
  });

  onPriceEdit(edit: BookingPriceEdit | null): void {
    this.priceEdit.set(edit);
  }

  /** The service list marks the ones that open the POS configurator. */
  isConfiguredService(service: any): boolean {
    return needsPosConfigurator(service);
  }

  readonly wizardSteps: StepsLineItem[] = [
    { label: 'Servicio' },
    { label: 'Detalles' },
    { label: 'Confirmación' },
  ];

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
    // Defense in depth: if the parent bypassed the date check (or this
    // modal is ever opened from another caller with a stale input), refuse
    // to render with a past date. Better than letting the user fill the
    // form and only learn at submit time that the slot is in the past.
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (this.prefilledDate() && this.prefilledDate() < today) {
      this.toastService.warning(
        'No puedes agendar en un horario que ya pasó.',
      );
      this.closed.emit();
      return;
    }
    this.currentStep.set(0);
    this.selectedService.set(null);
    this.selectedCustomer.set(null);
    this.serviceSearch.set('');
    this.notes.set('');
    // QUI-976 — refresh frequent customers on every open.
    this.topCustomers.set([]);
    this.customerSearch.set('');
    this.customers.set([]);
    this.providers.set([]);
    this.freeCheck.set(null);
    this.selectedProvider.set(null);
    this.skipAvailability.set(false);
    this.configuratorService.set(null);
    this.checkingPlanId.set(null);
    this.priceEdit.set(null);
    this.loadServices();
  }

  onClose(): void {
    this.closed.emit();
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

  selectService(service: any): void {
    if (this.checkingPlanId() === service?.id) return;
    this.selectedService.set(service);
    this.configuratorService.set(null);
    // P3-1: a check still running for another service must not block tapping it again.
    this.checkingPlanId.set(null);
    // An edit belongs to the service it was made on.
    this.priceEdit.set(null);
    if (!needsPosConfigurator(service)) {
      this.startQuickSteps(service);
      return;
    }
    // The product list omits `rental_pricing_mode`: the server flag `is_plan` decides, as
    // in «Nueva reserva». A station rented at its own rate keeps the quick steps.
    this.checkingPlanId.set(service.id);
    this.plansService
      .get(service.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (plan) => {
          if (this.selectedService()?.id !== service.id) return;
          this.checkingPlanId.set(null);
          if (plan?.is_plan === true) {
            this.configuratorService.set({ ...service, is_plan: true });
            return;
          }
          this.startQuickSteps(service);
        },
        error: (err) => {
          if (this.selectedService()?.id !== service.id) return;
          this.checkingPlanId.set(null);
          this.selectedService.set(null);
          this.toastService.error(extractApiErrorMessage(err) || 'No se pudo cargar el paquete');
        },
      });
  }

  private startQuickSteps(service: any): void {
    this.loadProviders(service.id);
    this.currentStep.set(1);
  }

  /** Closing the POS configurator returns to the service list. */
  onConfiguratorCancelled(): void {
    if (this.submitting()) return;
    this.configuratorService.set(null);
    this.selectedService.set(null);
  }

  /**
   * QUI-1165: what the POS configurator confirmed becomes the booking. The server creates
   * its order at the plan price, as for the POS line. On error the configurator stays
   * open with the choices made.
   */
  onConfiguratorScheduled(payload: SchedulerBookingPayload): void {
    if (this.submitting()) return;
    const dto = schedulerPayloadToCreateBooking({
      ...payload,
      product_id: payload.product_id ?? this.configuratorService()?.id,
    });
    if (!dto) {
      this.toastService.error('Elige el cliente de la reserva.');
      return;
    }
    this.submitting.set(true);
    this.reservationsService.createReservation(dto).subscribe({
      next: () => {
        this.submitting.set(false);
        this.configuratorService.set(null);
        this.toastService.success('Reserva creada exitosamente');
        this.created.emit();
      },
      error: (err) => {
        this.submitting.set(false);
        this.toastService.error(extractApiErrorMessage(err) || 'Error al crear la reserva');
      },
    });
  }

  private loadProviders(productId: number): void {
    this.loadingProviders.set(true);
    this.freeCheck.set(null);
    forkJoin({
      providers: this.reservationsService.getProvidersForService(productId),
      free: this.freeProvidersCheck(productId),
    }).subscribe({
      next: ({ providers, free }) => {
        this.providers.set(providers);
        this.freeCheck.set(free);
        this.loadingProviders.set(false);
      },
      error: () => this.loadingProviders.set(false),
    });
  }

  /**
   * QUI-1157 — who is free at the tapped time (same start and end the booking is
   * sent with). A service booked by date has no time to check, and a failed read
   * offers everyone, as before: saving still checks the agenda.
   */
  private freeProvidersCheck(productId: number): Observable<FreeProvidersAtTime | null> {
    const date = this.prefilledDate();
    const start = this.prefilledTime();
    const end = this.getEndTime();
    if (this.isDaysService() || !date || !start || !end) return of(null);
    return this.reservationsService
      .getFreeProvidersAt(productId, date, start, end)
      .pipe(catchError(() => of(null)));
  }

  /** The professional is busy at the tapped time (only known when the agenda is checked). */
  isBusyProvider(provider: any): boolean {
    const free = this.freeProviderIds();
    return !!free && !!provider && !free.has(provider.id);
  }

  /**
   * Back to checking the availability: a busy professional picked while booking
   * without checking is no longer offered, so «Cualquiera» is picked instead.
   */
  toggleSkipAvailability(): void {
    this.skipAvailability.set(!this.skipAvailability());
    if (!this.skipAvailability() && this.isBusyProvider(this.selectedProvider())) {
      this.selectedProvider.set(null);
    }
  }

  selectProvider(provider: any): void {
    this.selectedProvider.set(provider);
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

  getInitials(customer: any): string {
    const first = customer?.first_name?.[0] || '';
    const last = customer?.last_name?.[0] || '';
    return (first + last).toUpperCase() || '?';
  }

  goBack(): void {
    if (this.currentStep() > 0) {
      this.currentStep.set(this.currentStep() - 1);
    }
  }

  goToConfirmation(): void {
    if (this.selectedCustomer() && !this.nobodyFree()) {
      this.currentStep.set(2);
    }
  }

  getEndTime(): string {
    const time = this.prefilledTime();
    if (!time || !time.includes(':')) return '';
    const duration = this.selectedService()?.service_duration_minutes || 60;
    const [h, m] = time.split(':').map(Number);
    if (isNaN(h) || isNaN(m)) return '';
    const totalMin = h * 60 + m + duration;
    const endH = Math.floor(totalMin / 60) % 24;
    const endM = totalMin % 60;
    return `${endH.toString().padStart(2, '0')}:${endM.toString().padStart(2, '0')}`;
  }

  getServiceEndTime(service: any): string {
    const time = this.prefilledTime();
    if (!time || !time.includes(':')) return '';
    const duration = service?.service_duration_minutes || 60;
    const [h, m] = time.split(':').map(Number);
    if (isNaN(h) || isNaN(m)) return '';
    const totalMin = h * 60 + m + duration;
    const endH = Math.floor(totalMin / 60) % 24;
    const endM = totalMin % 60;
    return `${endH.toString().padStart(2, '0')}:${endM.toString().padStart(2, '0')}`;
  }

  formatTime(time: string): string {
    if (!time || !time.includes(':')) return '--:--';
    const [hours, minutes] = time.split(':').map(Number);
    if (isNaN(hours) || isNaN(minutes)) return '--:--';
    const ampm = hours >= 12 ? 'PM' : 'AM';
    const h = hours % 12 || 12;
    return panelClock(time, `${h}:${minutes.toString().padStart(2, '0')} ${ampm}`);
  }

  formatDate(date: string): string {
    if (!date) return '--';
    const d = new Date(date + 'T12:00:00');
    const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    return `${days[d.getDay()]} ${d.getDate()} ${months[d.getMonth()]}`;
  }

  submit(): void {
    if (!this.selectedService() || !this.selectedCustomer()) return;

    this.submitting.set(true);
    // A day-long service sends no time: the backend derives it (arrival time when configured).
    const times = this.isDaysService()
      ? {}
      : { start_time: this.prefilledTime(), end_time: this.getEndTime() };
    this.reservationsService.createReservation({
      customer_id: this.selectedCustomer().id,
      product_id: this.selectedService().id,
      date: this.prefilledDate(),
      ...times,
      notes: this.notes() || undefined,
      channel: 'pos',
      provider_id: this.selectedProvider()?.id || undefined,
      skip_availability_check: this.skipAvailability() || undefined,
      // QUI-1165: only an authorized edit travels; without it the body is unchanged.
      ...bookingPriceEditFields(this.canEditPrice() ? this.priceEdit() : null),
    }).subscribe({
      next: () => {
        this.toastService.success('Reserva creada exitosamente');
        this.submitting.set(false);
        this.created.emit();
      },
      error: (err) => {
        const msg = err?.error?.message?.message || err?.error?.message || 'Error al crear la reserva';
        this.toastService.error(msg);
        this.submitting.set(false);
      },
    });
  }
}
