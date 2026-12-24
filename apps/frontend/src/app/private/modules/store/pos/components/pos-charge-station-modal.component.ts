import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { forkJoin } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  CustomerSelectComponent,
  type CustomerSelectOption,
  IconComponent,
  ModalComponent,
  SelectorComponent,
} from '../../../../../shared/components';
import { StationDepositLegendComponent } from '../../../../../shared/components/station-deposit-legend/station-deposit-legend.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../shared/pipes/currency';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import {
  ChargeCartToSessionResult,
  PosRentalPlan,
  PosServiceSession,
  PosServiceStationIntegrationService,
  formatRentalDuration,
} from '../services/pos-service-station-integration.service';
import {
  type DepositQuote,
  type ProviderAvailability,
  type ServiceStation,
  ServiceStationsService,
} from '../../reservations/components/service-stations/service-stations.service';
import {
  openDepositLegend,
  OpenSessionDepositValue,
  openCustomerError,
  openDepositError,
} from '../../reservations/components/service-stations/open-session-deposit/open-session-deposit.util';
import { DepositPaymentModalComponent } from '../../reservations/components/service-stations/deposit-payment-modal/deposit-payment-modal.component';
import {
  IntakeCustomerDefaults,
  SessionIntakeFormComponent,
} from '../../reservations/components/service-stations/session-intake-form/session-intake-form.component';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import type { CartItem } from '../models/cart.model';
import { STATION_QUOTE_RETRY_MESSAGE } from '../utils/pos-station-deposit.util';
import { PosServiceSessionPickerComponent } from './pos-service-session-picker.component';

/**
 * Active responsible people of a station, as selector options. With the availability of right now
 * (same query as Asignar), whoever cannot be assigned is disabled and shows the reason.
 */
export function stationProviderOptions(
  station: ServiceStation | null | undefined,
  availability?: ProviderAvailability[] | null,
): Array<{ value: number; label: string; disabled?: boolean; description?: string }> {
  return (station?.providers ?? [])
    .filter((p) => p.provider?.is_active)
    .map((p) => {
      const option = { value: Number(p.provider_id), label: p.provider!.display_name };
      const entry = availability?.find((a) => a.provider_id === option.value);
      if (!entry || entry.status === 'available') return option;
      const reason = entry.detail || 'No disponible en este momento';
      return { ...option, label: `${option.label} (${reason})`, disabled: true, description: reason };
    });
}

export interface StationChargedEvent {
  session: PosServiceSession;
  result: ChargeCartToSessionResult;
}

/**
 * "Cargar a estación" — gemelo del modal de mesas (`pos-open-table-modal`).
 * Lista las atenciones activas de las estaciones de servicio y carga el
 * carrito del POS a la cuenta (orden borrador SVC-{id}) de la elegida, en
 * lugar de cobrarlo ahora. El padre limpia el carrito al recibir `charged`.
 */
@Component({
  selector: 'app-pos-charge-station-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    ModalComponent,
    IconComponent,
    CurrencyPipe,
    FormsModule,
    SelectorComponent,
    CustomerSelectComponent,
    DepositPaymentModalComponent,
    PosServiceSessionPickerComponent,
    SessionIntakeFormComponent,
    StationDepositLegendComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="onModalChange($event)"
      (cancel)="onCancel()"
      [size]="'lg'"
      [showCloseButton]="true"
      title="Estaciones"
      [subtitle]="mode() === 'charge' ? 'Agrega el carrito a la cuenta abierta de una estación ocupada' : 'Abre una estación libre con cliente, plan y, si aplica, anticipo'"
    >
      <div
        slot="header"
        class="w-10 h-10 rounded-[var(--radius-lg)] bg-primary/10 flex items-center justify-center flex-shrink-0"
      >
        <app-icon name="warehouse" [size]="20" class="text-primary"></app-icon>
      </div>

      <div class="space-y-4">
        <div class="flex gap-2" role="tablist" aria-label="Acción en estaciones">
          <app-button
            [variant]="mode() === 'charge' ? 'primary' : 'secondary'"
            size="sm"
            (clicked)="setMode('charge')"
          >Cargar a una atención</app-button>
          <app-button
            [variant]="mode() === 'open' ? 'primary' : 'secondary'"
            size="sm"
            (clicked)="setMode('open')"
          >Abrir estación libre</app-button>
        </div>
      </div>

      @if (mode() === 'open') {
        <div class="space-y-4 mt-4">
          <app-selector
            label="Estación libre"
            placeholder="Selecciona la estación"
            [options]="stationOptions()"
            [ngModel]="stationId()"
            (ngModelChange)="onStation($event)"
            [helpText]="loadingOpen() ? 'Cargando estaciones…' : (stations().length === 0 ? 'No hay estaciones libres.' : '')"
          />
          @if (planOptions().length > 0) {
            <app-selector
              label="Servicio"
              [placeholder]="serviceRequired() ? 'Selecciona el servicio' : 'Sin servicio (solo la estación)'"
              [options]="planOptions()"
              [ngModel]="planId()"
              (ngModelChange)="onPlan($event)"
            />
          }
          @if (showProviderPicker()) {
            <app-selector
              label="Responsable"
              placeholder="Elige quién atiende la estación"
              [options]="providerOptions()"
              [ngModel]="providerId()"
              (ngModelChange)="onProvider($event)"
            />
          }
          @if (variantOptions().length > 0) {
            <app-selector
              label="Duración"
              placeholder="Selecciona la duración"
              [options]="variantOptions()"
              [ngModel]="variantId()"
              (ngModelChange)="onVariant($event)"
            />
          }
          <app-customer-select
            label="Cliente"
            [helpText]="customerHelp()"
            [selected]="customer()"
            (selectedChange)="customer.set($event)"
          />
          @if (selectedStation()) {
            <app-session-intake-form
              scope="all"
              [productId]="planId()"
              [stationId]="stationId()"
              [customerId]="customer()?.id ?? null"
              [customerDefaults]="customerDefaults()"
            />
          }
          @if (depositPolicy() !== 'none') {
            <section
              class="p-3.5 rounded-xl bg-[var(--color-background)] border border-[var(--color-border)]/80 space-y-3"
              aria-labelledby="pos-open-deposit-title"
              data-testid="pos-open-deposit"
            >
              <h4 id="pos-open-deposit-title" class="text-xs font-bold uppercase tracking-wider text-[var(--color-text-secondary)]">
                Anticipo de la estación
              </h4>
              <app-station-deposit-legend [legend]="depositLegend()" />
              @if (deposit(); as saved) {
                <p class="text-sm font-semibold flex items-center gap-1.5" data-testid="pos-open-deposit-saved">
                  <app-icon name="check-circle" [size]="16" class="text-[var(--color-success)]"></app-icon>
                  Anticipo registrado: {{ saved.amount | currency }}
                </p>
              }
              @if (depositQuoteFailed()) {
                <div class="flex items-center gap-2 flex-wrap" data-testid="pos-open-deposit-quote-error">
                  <p class="text-xs text-[var(--color-error)]">{{ quoteRetryMessage }}</p>
                  <app-button variant="secondary" size="sm" (clicked)="retryDepositQuote()">Reintentar</app-button>
                </div>
              }
              <app-button
                variant="secondary"
                size="sm"
                [disabled]="!customer()?.id || depositMinimum() == null"
                (clicked)="openDepositModal()"
              >{{ deposit() ? 'Cambiar anticipo' : 'Registrar anticipo' }}</app-button>
              @if (!customer()?.id) {
                <p class="text-xs text-[var(--color-error)]">Identifica al cliente para recibir el anticipo.</p>
              }
            </section>
          }
          <app-deposit-payment-modal
            [(open)]="depositModalOpen"
            [title]="depositLegend()?.title ?? 'Anticipo de la estación'"
            [subtitle]="selectedStation()?.name ?? null"
            [amount]="depositSuggested()"
            [minimum]="depositMinimum()"
            [customer]="customer()"
            submitLabel="Registrar anticipo"
            (confirmed)="onDepositConfirmed($event)"
          />
          @if (openBlockReason(); as reason) {
            <p class="text-xs text-[var(--color-error)]">{{ reason }}</p>
          }
        </div>
      } @else {
      <div class="space-y-4">
          <app-pos-service-session-picker
            [sessions]="sessions()"
            [loading]="loading()"
            [(selectedId)]="selectedId"
          ></app-pos-service-session-picker>

          @if (mapping().blocked.length > 0) {
            <div class="blocked-box">
              <div class="flex items-center gap-1.5 font-semibold">
                <app-icon name="circle-alert" [size]="14"></app-icon>
                Estas líneas no se pueden cargar a una estación:
              </div>
              <ul class="mt-1 list-disc pl-5">
                @for (b of mapping().blocked; track $index) {
                  <li>{{ b.name }}: {{ b.reason }}</li>
                }
              </ul>
              <div class="mt-1">Quítalas del carrito o cóbralas por separado.</div>
            </div>
          }

          @if (selectedSession(); as sel) {
            <div class="summary-box">
              <div class="summary-row">
                <span>Total actual · {{ sel.station_name }}</span>
                <span>{{ currentTotal() | currency }}</span>
              </div>
              <div class="summary-row">
                <span>+ Este carrito (con impuestos)</span>
                <span>{{ mapping().amount | currency }}</span>
              </div>
              <div class="summary-row total">
                <span>= Nuevo total</span>
                <span>{{ newTotal() | currency }}</span>
              </div>
            </div>
          }
        </div>
      }

      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="secondary" size="md" (clicked)="onCancel()">
          Cancelar
        </app-button>
        @if (mode() === 'open') {
          <app-button
            variant="primary"
            size="md"
            (clicked)="onOpen()"
            [disabled]="!canOpen() || submitting()"
          >
            <app-icon name="play" [size]="16" slot="icon"></app-icon>
            @if (submitting()) {
              Abriendo...
            } @else {
              Abrir estación
            }
          </app-button>
        } @else {
          <app-button
            variant="primary"
            size="md"
            (clicked)="onConfirm()"
            [disabled]="!canConfirm() || submitting()"
          >
            <app-icon name="warehouse" [size]="16" slot="icon"></app-icon>
            @if (submitting()) {
              Cargando...
            } @else {
              Cargar a la cuenta
            }
          </app-button>
        }
      </div>
    </app-modal>
  `,
  styles: [
    `
      .summary-box {
        border: 1px solid var(--color-border);
        border-radius: 12px;
        padding: 12px;
        background: var(--color-muted);
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 13px;
      }
      .summary-row {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        color: var(--color-text-secondary);
      }
      .summary-row.total {
        color: var(--color-text-primary);
        font-weight: 700;
        font-size: 15px;
        border-top: 1px solid var(--color-border);
        padding-top: 6px;
      }
      .blocked-box {
        font-size: 12px;
        color: var(--color-error);
        border: 1px solid rgba(239, 68, 68, 0.35);
        background: rgba(239, 68, 68, 0.06);
        border-radius: 10px;
        padding: 10px 12px;
      }
    `,
  ],
})
export class PosChargeStationModalComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly integration = inject(PosServiceStationIntegrationService);
  private readonly toastService = inject(ToastService);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly stationsApi = inject(ServiceStationsService);

  readonly isOpen = input<boolean>(false);
  readonly cartItems = input<CartItem[]>([]);
  /** Mode shown when the modal opens: 'open' when the cart is empty (nothing to charge). */
  readonly startMode = input<'charge' | 'open'>('charge');
  readonly isOpenChange = output<boolean>();
  readonly charged = output<StationChargedEvent>();
  /** Emitted with the new session id after a station is opened from the POS. */
  readonly opened = output<number>();

  readonly mode = signal<'charge' | 'open'>('charge');

  // --- Open a free station (S4) ---
  readonly stations = signal<ServiceStation[]>([]);
  readonly plans = signal<PosRentalPlan[]>([]);
  readonly loadingOpen = signal(false);
  readonly stationId = signal<number | null>(null);
  readonly planId = signal<number | null>(null);
  readonly variantId = signal<number | null>(null);
  readonly customer = signal<CustomerSelectOption | null>(null);
  readonly deposit = signal<OpenSessionDepositValue | null>(null);
  /** Minimum of the deposit quote for the chosen station and service. */
  readonly depositMinimum = signal<number | null>(null);
  /** The deposit quote could not be read: no deposit is registered until a retry loads it. */
  readonly depositQuoteFailed = signal(false);
  private readonly quoteNonce = signal(0);
  readonly quoteRetryMessage = STATION_QUOTE_RETRY_MESSAGE;
  readonly depositModalOpen = signal(false);
  readonly providerId = signal<number | null>(null);
  /** Staff availability of the chosen station right now; null when unknown (the list stays as is). */
  readonly providerAvailability = signal<ProviderAvailability[] | null>(null);

  readonly selectedStation = computed<ServiceStation | null>(
    () => this.stations().find((s) => s.id === this.stationId()) ?? null,
  );
  readonly stationOptions = computed(() =>
    // A "solo con reserva" station is never opened as walk-in.
    this.stations()
      .filter((s) => !s.booking_only)
      .map((s) => ({ value: s.id, label: s.name })),
  );
  /** Plans the chosen station sells (its linked service products). */
  readonly stationPlans = computed<PosRentalPlan[]>(() => {
    const linked = new Set(
      (this.selectedStation()?.services ?? []).map((l) => Number(l.product_id)),
    );
    return this.plans().filter((p) => linked.has(p.id));
  });
  /**
   * QUI-1167: same station rule as Asignar, read from the backend (`usage_rules`, single source).
   * The flag fallback only covers a response without it.
   */
  readonly serviceRequired = computed(() => {
    const station = this.selectedStation();
    // A station with no linked service is used for its space only: it never demands one.
    return station?.usage_rules?.service_required ?? (!station?.service_optional && (station?.services?.length ?? 0) > 0);
  });
  /** QUI-1167: without a service, a staffed station may demand a responsible; the POS offers its active staff. */
  readonly providerRequired = computed(() => this.selectedStation()?.usage_rules?.provider_required === true);
  /** Active staff of the chosen station, offered when it is opened without a service and demands a responsible. */
  readonly providerOptions = computed(() =>
    stationProviderOptions(this.selectedStation(), this.providerAvailability()),
  );
  readonly showProviderPicker = computed(
    () => !this.serviceRequired() && !this.planId() && this.providerRequired() && this.providerOptions().length > 0,
  );
  readonly planOptions = computed(() => {
    const plans = this.stationPlans().map((p) => ({ value: p.id, label: p.name }));
    if (!plans.length || this.serviceRequired()) return plans;
    return [{ value: 0, label: 'Sin servicio' }, ...plans];
  });
  readonly selectedPlan = computed<PosRentalPlan | null>(
    () => this.stationPlans().find((p) => p.id === this.planId()) ?? null,
  );
  /** Only variants that carry a duration are offered as rental durations. */
  readonly variantOptions = computed(() =>
    (this.selectedPlan()?.variants ?? [])
      .filter((v) => (v.service_duration_minutes ?? 0) > 0)
      .map((v) => {
        const duration = formatRentalDuration(
          v.service_duration_minutes,
          v.service_duration_unit,
        );
        const price = v.price != null ? ` · ${this.currencyService.format(v.price)}` : '';
        return { value: v.id, label: `${v.name || duration}${v.name ? ` (${duration})` : ''}${price}` };
      }),
  );
  readonly depositPolicy = computed(() => this.selectedStation()?.deposit_policy ?? 'none');
  /** Amount the deposit modal opens with: the quoted minimum, else the station's fixed amount. */
  readonly depositSuggested = computed(
    () => this.depositMinimum() ?? Number(this.selectedStation()?.deposit_amount ?? 0),
  );
  /** Last quote read, only to explain the deposit (QUI-1283). */
  private readonly depositQuote = signal<DepositQuote | null>(null);
  readonly depositLegend = computed(() =>
    openDepositLegend(this.selectedStation(), this.depositQuote(), this.deposit()?.amount ?? this.depositSuggested()),
  );
  readonly customerHelp = computed(() =>
    (this.selectedStation()?.deposit_policy ?? 'none') !== 'none'
      ? 'Obligatorio para recibir un anticipo.'
      : 'Opcional.',
  );
  readonly openBlockReason = computed<string | null>(() => {
    const station = this.selectedStation();
    if (!station) return null;
    const customerError = openCustomerError(
      this.settingsFacade.pos()?.allow_anonymous_sales ?? false,
      this.customer()?.id,
    );
    if (customerError) return customerError;
    if (this.serviceRequired() && this.planId() == null) {
      return this.stationPlans().length
        ? 'Selecciona el servicio de la estación.'
        : 'Esta estación no tiene servicios para abrir desde el POS. Asígnalos en Configurar estación → Servicios.';
    }
    // Without a service, the backend applies the station's responsible-person rule (QUI-1167 P2-3).
    if (!this.serviceRequired() && !this.planId() && this.providerRequired() && this.providerId() == null) {
      const options = this.providerOptions();
      if (options.length && options.every((o) => o.disabled)) {
        return 'Esta estación exige un responsable y nadie de su personal está disponible en este momento.';
      }
      return options.length
        ? 'Esta estación exige un responsable: elige quién la atiende.'
        : 'Esta estación exige un responsable. Ábrela desde Reservas → Estaciones → Asignar para elegir quién la atiende.';
    }
    if (
      station.deposit_policy &&
      station.deposit_policy !== 'none' &&
      this.deposit() &&
      !this.customer()?.id
    ) {
      return 'Identifica al cliente para recibir el anticipo.';
    }
    return openDepositError(
      station,
      this.customer()?.id,
      this.deposit(),
      this.depositMinimum(),
      (amount) => this.currencyService.format(amount),
    );
  });
  /** Intake form of the chosen station/service (absent when it has no template). */
  private readonly intakeForm = viewChild(SessionIntakeFormComponent);
  /** Customer data that prefills the template's customer fields. */
  readonly customerDefaults = computed<IntakeCustomerDefaults | null>(() => {
    const c = this.customer();
    if (!c) return null;
    return {
      nombre_cliente:
        [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || c.name,
      numero_documento: c.document_number,
      telefono: c.phone,
      correo: c.email,
    };
  });
  /** Loaded and with every required intake field answered (or there is no form). */
  readonly intakeReady = computed(() => this.intakeForm()?.valid() ?? false);
  readonly canOpen = computed(
    () =>
      this.selectedStation() != null &&
      this.openBlockReason() == null &&
      this.intakeReady() &&
      (this.variantOptions().length === 0 || this.variantId() != null),
  );

  readonly sessions = signal<PosServiceSession[]>([]);
  readonly loading = signal(false);
  readonly submitting = signal(false);
  readonly selectedId = signal<number | null>(null);

  readonly mapping = computed(() =>
    this.integration.mapCartToLines(this.cartItems()),
  );

  readonly selectedSession = computed<PosServiceSession | null>(() => {
    const id = this.selectedId();
    if (id == null) return null;
    return this.sessions().find((s) => s.id === id) ?? null;
  });

  readonly currentTotal = computed(
    () => Number(this.selectedSession()?.order?.grand_total ?? 0) || 0,
  );
  readonly newTotal = computed(
    () => Math.round((this.currentTotal() + this.mapping().amount) * 100) / 100,
  );

  readonly canConfirm = computed(
    () =>
      this.selectedSession() != null &&
      this.mapping().lines.length > 0 &&
      this.mapping().blocked.length === 0,
  );

  constructor() {
    // A different station, service or variant is a new deposit attempt: quote its minimum again.
    effect((onCleanup) => {
      const station = this.selectedStation();
      const productId = this.planId();
      const variantId = this.variantId();
      this.quoteNonce();
      untracked(() => {
        this.deposit.set(null);
        this.depositQuote.set(null);
        this.depositMinimum.set(null);
        this.depositQuoteFailed.set(false);
      });
      if (!station || !station.deposit_policy || station.deposit_policy === 'none') return;
      const sub = this.stationsApi.getDepositQuote(station.id, productId, variantId).subscribe({
        next: (quote) => {
          this.depositQuote.set(quote);
          const minimum = Number(quote?.minimum_amount);
          this.depositMinimum.set(Number.isFinite(minimum) ? minimum : null);
          this.depositQuoteFailed.set(!Number.isFinite(minimum));
        },
        error: () => {
          this.depositMinimum.set(null);
          this.depositQuoteFailed.set(true);
        },
      });
      onCleanup(() => sub.unsubscribe());
    });
    effect(() => {
      if (this.isOpen()) {
        untracked(() => {
          this.sessions.set([]);
          this.selectedId.set(null);
          this.mode.set('charge');
          this.resetOpen();
          this.loadSessions();
          if (this.startMode() === 'open') this.setMode('open');
        });
      }
    });
  }

  retryDepositQuote(): void {
    this.quoteNonce.update((n) => n + 1);
  }

  openDepositModal(): void {
    // Without the quote the modal would open at the station's floor amount, not the real minimum.
    if (this.depositMinimum() == null) {
      if (this.depositQuoteFailed()) this.toastService.warning(STATION_QUOTE_RETRY_MESSAGE);
      return;
    }
    if (!this.customer()?.id) {
      this.toastService.warning('Identifica al cliente para recibir el anticipo.');
      return;
    }
    this.depositModalOpen.set(true);
  }

  onDepositConfirmed(deposit: OpenSessionDepositValue): void {
    this.deposit.set(deposit);
    this.depositModalOpen.set(false);
  }

  setMode(mode: 'charge' | 'open'): void {
    this.mode.set(mode);
    if (mode === 'open' && this.stations().length === 0) this.loadOpenData();
  }

  private resetOpen(): void {
    this.stations.set([]);
    this.stationId.set(null);
    this.planId.set(null);
    this.variantId.set(null);
    this.customer.set(null);
    this.deposit.set(null);
    this.providerId.set(null);
    this.providerAvailability.set(null);
  }

  private loadOpenData(): void {
    this.loadingOpen.set(true);
    forkJoin({
      stations: this.integration.listFreeStations(),
      plans: this.integration.listRentalPlans(),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ stations, plans }) => {
          this.stations.set(stations);
          this.plans.set(plans);
          this.loadingOpen.set(false);
        },
        error: (err) => {
          this.loadingOpen.set(false);
          this.toastService.error(extractApiErrorMessage(err));
        },
      });
  }

  onStation(raw: unknown): void {
    const id = Number(raw);
    this.stationId.set(Number.isInteger(id) && id > 0 ? id : null);
    this.planId.set(null);
    this.variantId.set(null);
    this.providerId.set(null);
    this.providerAvailability.set(null);
    const plans = this.stationPlans();
    // QUI-1167: a station used for its space only never gets a service preselected.
    if (plans.length === 1 && this.serviceRequired()) this.onPlan(plans[0].id);
    this.loadProviderAvailability();
  }

  /**
   * Same availability query as Reservas -> Estaciones -> Asignar (schedule, exceptions, other
   * sessions and bookings), so a responsible out of schedule is marked before confirming.
   * Window: now + 45 min, the backend default for a walk-in without planned end. On error the
   * list stays as is and the backend still validates on confirm.
   */
  private loadProviderAvailability(): void {
    const stationId = this.stationId();
    if (!stationId || !this.providerRequired() || this.providerOptions().length === 0) return;
    const plannedEnd = new Date(Date.now() + 45 * 60_000).toISOString();
    this.stationsApi
      .getProviderAvailability(stationId, plannedEnd)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          if (this.stationId() !== stationId) return;
          this.providerAvailability.set(list);
          const chosen = this.providerId();
          if (chosen && this.providerOptions().some((o) => o.value === chosen && o.disabled)) {
            this.providerId.set(null);
          }
        },
        error: () => {
          if (this.stationId() === stationId) this.providerAvailability.set(null);
        },
      });
  }

  onPlan(raw: unknown): void {
    const id = Number(raw);
    this.planId.set(Number.isInteger(id) && id > 0 ? id : null);
    this.variantId.set(null);
    const options = this.variantOptions();
    if (options.length === 1) this.variantId.set(options[0].value as number);
  }

  onProvider(raw: unknown): void {
    const id = Number(raw);
    this.providerId.set(Number.isInteger(id) && id > 0 ? id : null);
  }

  onVariant(raw: unknown): void {
    const id = Number(raw);
    this.variantId.set(Number.isInteger(id) && id > 0 ? id : null);
  }

  onOpen(): void {
    const station = this.selectedStation();
    if (!station || !this.canOpen()) return;
    const customer = this.customer();
    const deposit = station.deposit_policy !== 'none' ? this.deposit() : null;
    const intakeValues = this.intakeForm()?.entries() ?? [];
    this.submitting.set(true);
    this.integration
      .openSession({
        station_id: station.id,
        ...(this.planId() ? { product_id: this.planId()! } : {}),
        // Walk-in only: a variant never travels with a booking id.
        ...(this.variantId() ? { product_variant_id: this.variantId()! } : {}),
        ...(customer?.id ? { customer_id: customer.id } : {}),
        ...(this.showProviderPicker() && this.providerId() ? { provider_id: this.providerId()! } : {}),
        ...(deposit ? { deposit } : {}),
        ...(intakeValues.length ? { intake_values: intakeValues } : {}),
        subject: { subject_type: 'person', label: customer?.name || station.name },
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (session) => {
          this.submitting.set(false);
          this.toastService.success(`${station.name} abierta.`);
          this.opened.emit(session.id);
          this.isOpenChange.emit(false);
        },
        error: (err) => {
          this.submitting.set(false);
          this.toastService.error(extractApiErrorMessage(err));
        },
      });
  }

  private loadSessions(): void {
    this.loading.set(true);
    this.integration
      .listActiveSessions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.sessions.set(rows ?? []);
          if ((rows ?? []).length === 1) this.selectedId.set(rows[0].id);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.toastService.error(extractApiErrorMessage(err));
        },
      });
  }

  onModalChange(open: boolean): void {
    if (!open) this.isOpenChange.emit(false);
  }

  onCancel(): void {
    this.isOpenChange.emit(false);
  }

  onConfirm(): void {
    const session = this.selectedSession();
    const { lines, blocked } = this.mapping();
    if (!session || lines.length === 0) return;
    if (blocked.length > 0) {
      this.toastService.warning(
        `No se puede cargar: ${blocked.map((b) => b.name).join(', ')}`,
      );
      return;
    }

    this.submitting.set(true);
    this.integration
      .chargeCartToSession(session.id, lines)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.submitting.set(false);
          this.charged.emit({ session, result });
          this.isOpenChange.emit(false);
        },
        error: (err) => {
          this.submitting.set(false);
          this.toastService.error(
            err instanceof Error ? err.message : extractApiErrorMessage(err),
          );
          this.loadSessions();
        },
      });
  }
}
