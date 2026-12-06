import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormGroup, FormsModule, ReactiveFormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
  SpinnerComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  PlanActivity,
  PlanDeparture,
  PlanDepartureMode,
  PlanDepartureStatus,
  PlanPriceMode,
  ServicePlansService,
} from '../../services/service-plans.service';
import { ServicePlanItineraryComponent } from './service-plan-itinerary.component';
import { ServiceConfigBlockComponent } from '../service-config-block/service-config-block.component';
import { groupPricePreview } from '../../utils/service-config.util';
import {
  planPriceSummary,
  resolvePlanPackagePrice,
} from '../../../reservations/utils/plan-pricing.util';

interface DepartureDraft {
  capacity: number | null;
  departure_time: string;
  price_override: number | null;
  status: PlanDepartureStatus;
}

const STATUS_LABELS: Record<PlanDepartureStatus, string> = {
  open: 'Abierta',
  closed: 'Cerrada',
  cancelled: 'Cancelada',
};

interface PlanFormValues {
  nights: number | null;
  priceMode: PlanPriceMode;
  minPax: number | null;
  maxPax: number | null;
}

const MODE_LABELS: Record<PlanDepartureMode, string> = {
  fixed: 'Fechas fijas',
  on_demand: 'Fecha libre',
  both: 'Fechas fijas y fecha libre',
};

/**
 * Sección «Plan / paquete» del formulario de servicio (QUI-1060), rediseñada en los bloques
 * «Paquete / eventos» e «Itinerario» (QUI-1090). Los campos del plan viven en el formulario
 * del padre (`plan_*`); las salidas se guardan por su cuenta contra
 * `/store/service-plans` y solo se gestionan con el servicio ya guardado como paquete.
 */
@Component({
  selector: 'app-service-plan-section',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    ReactiveFormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    SpinnerComponent,
    TextareaComponent,
    CurrencyPipe,
    ServicePlanItineraryComponent,
    ServiceConfigBlockComponent,
    BadgeComponent,
  ],
  template: `
    <!-- Bloque 4 · Paquete / eventos (QUI-1090 F1) -->
    <app-service-config-block step="4" title="Paquete / eventos" [summary]="packageSummary()" blockId="service-block-package">
      @if (hasUnsavedChanges()) {
        <app-badge blockBadge variant="warning" size="xs">Cambios sin guardar</app-badge>
      } @else if (productId()) {
        <app-badge blockBadge variant="success" size="xs">Guardado</app-badge>
      }

      @if (packageUnsaved() && productId()) {
        <div
          class="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-text-primary space-y-2"
          role="status"
        >
          <p>
            El servicio guardado todavía no es un paquete. Guarda el servicio con tipo de cobro «Paquete»
            para agregar eventos e itinerario.
          </p>
          <app-button variant="primary" size="sm" (clicked)="saveRequested.emit()">
            <app-icon slot="icon" name="save" [size]="14"></app-icon>
            Guardar servicio
          </app-button>
        </div>
      }

      <div [formGroup]="form()" class="space-y-4">
        @if (isMultiDay()) {
          <app-input
            label="Noches"
            type="number"
            min="0"
            [max]="packageDays() ?? undefined"
            formControlName="plan_duration_nights"
            placeholder="Ej. 2"
            [error]="nightsError() ?? undefined"
            customWrapperClass="!mt-0"
          ></app-input>
        }

        <div class="space-y-2">
          <app-selector
            label="Eventos"
            [options]="departureModeOptions"
            formControlName="plan_departure_mode"
            placeholder="¿Cómo se eligen las fechas?"
            customWrapperClass="!mt-0"
          ></app-selector>
          <ul class="space-y-1 text-xs text-text-secondary">
            @for (opt of departureModeHelp; track opt.value) {
              <li [class.font-semibold]="mode() === opt.value" [class.text-text-primary]="mode() === opt.value">
                {{ opt.text }}
              </li>
            }
          </ul>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <app-input
            label="Mínimo de personas"
            type="number"
            min="1"
            formControlName="plan_min_pax"
            customWrapperClass="!mt-0"
          ></app-input>
          <app-input
            label="Máximo de personas"
            type="number"
            min="1"
            formControlName="plan_max_pax"
            customWrapperClass="!mt-0"
          ></app-input>
        </div>
        <div class="space-y-2">
          <app-selector
            label="¿Cómo se cobra el plan?"
            [options]="priceModeOptions()"
            formControlName="plan_price_mode"
            customWrapperClass="!mt-0"
          ></app-selector>
          <p class="text-xs text-text-secondary" data-test="price-example">{{ priceExample() }}</p>
          @if (legacyTierCount() > 0) {
            <p class="rounded-lg border border-warning/40 bg-warning/10 p-2 text-xs text-text-primary" data-test="legacy-tiers">
              Este plan tenía precios por tamaño de grupo ({{ legacyTierCount() }}
              {{ legacyTierCount() === 1 ? 'tramo' : 'tramos' }}) que ya no se usan: ahora se cobra con el
              precio del servicio y el modo elegido. Revisa ese precio antes de vender.
            </p>
          }
        </div>

        <div class="rounded-lg bg-surface-secondary p-3 space-y-2">
          <p class="text-xs font-medium text-text-primary">Vista previa: lo que paga el grupo</p>
          <ul class="grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs">
            @for (row of preview(); track row.pax) {
              <li class="flex items-center justify-between gap-2">
                <span class="text-text-secondary">{{ row.pax }} {{ row.pax === 1 ? 'persona' : 'personas' }}</span>
                @switch (row.status) {
                  @case ('ok') {
                    @if (row.total === 0) {
                      <span class="text-right text-text-primary">Sin costo</span>
                    } @else {
                      <span class="text-right text-text-primary">
                        {{ row.total | currency }}
                        <span class="text-text-secondary">({{ row.perPerson | currency }} c/u)</span>
                      </span>
                    }
                  }
                  @case ('below_min') {
                    <span class="text-text-secondary">Menos del mínimo</span>
                  }
                  @case ('above_max') {
                    <span class="text-text-secondary">Más del máximo</span>
                  }
                  @default {
                    <span class="text-warning">Sin precio: no se puede reservar</span>
                  }
                }
              </li>
            }
          </ul>
        </div>

        <app-textarea
          label="Incluye"
          formControlName="plan_includes"
          placeholder="Qué incluye el plan..."
          customWrapperClass="!mt-0"
        ></app-textarea>
        <app-textarea
          label="No incluye"
          formControlName="plan_excludes"
          placeholder="Qué no incluye el plan..."
          customWrapperClass="!mt-0"
        ></app-textarea>
        <app-textarea
          label="Recomendaciones"
          formControlName="plan_recommendations"
          placeholder="Recomendaciones para el viajero..."
          customWrapperClass="!mt-0"
        ></app-textarea>
      </div>

      @if (!productId()) {
        <p class="text-xs text-text-secondary">
          Guarda el servicio para cargar eventos e itinerario.
        </p>
      } @else if (loading()) {
        <div class="flex items-center gap-2 text-sm text-text-secondary">
          <app-spinner size="sm" color="primary"></app-spinner>
          Cargando eventos e itinerario...
        </div>
      } @else {
        <!-- Eventos programados -->
        @if (showDepartures()) {
          <div class="space-y-3 border-t border-border pt-3">
            <h4 class="text-sm font-medium text-text-primary">Fechas fijas</h4>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <app-input
                label="Fecha del evento"
                type="date"
                [min]="todayString"
                [ngModel]="newDate()"
                (ngModelChange)="newDate.set($event)"
                [ngModelOptions]="{ standalone: true }"
                customWrapperClass="!mt-0"
              ></app-input>
              <app-input
                label="Cupo"
                type="number"
                min="1"
                [ngModel]="newCapacity()"
                (ngModelChange)="newCapacity.set($event)"
                [ngModelOptions]="{ standalone: true }"
                customWrapperClass="!mt-0"
              ></app-input>
              @if (hourly()) {
                <app-input
                  label="Hora de salida"
                  type="time"
                  [ngModel]="newTime()"
                  (ngModelChange)="newTime.set($event)"
                  [ngModelOptions]="{ standalone: true }"
                  helperText="Hora en que sale el paquete; la hora de fin se calcula con la duración."
                  customWrapperClass="!mt-0"
                ></app-input>
              }
              <app-input
                class="sm:col-span-2"
                label="Precio especial (opcional)"
                [currency]="true"
                [ngModel]="newOverride()"
                (ngModelChange)="newOverride.set($event)"
                [ngModelOptions]="{ standalone: true }"
                customWrapperClass="!mt-0"
              ></app-input>
            </div>
            <app-button
              variant="primary"
              size="sm"
              [fullWidth]="true"
              [disabled]="!canAddDeparture() || savingDeparture() || packageUnsaved()"
              [loading]="savingDeparture()"
              (clicked)="addDeparture()"
            >
              <app-icon slot="icon" name="plus" [size]="14"></app-icon>
              Agregar evento
            </app-button>

            @if (departures().length === 0) {
              <p class="text-xs text-text-secondary">No hay eventos próximos.</p>
            } @else {
              <ul class="space-y-2">
                @for (dep of departures(); track dep.id) {
                  <li class="rounded-lg border border-border p-3 text-sm space-y-2">
                    <div class="flex items-center justify-between gap-2">
                      <span class="font-medium text-text-primary">{{ formatDate(dep.departure_date) }}</span>
                      <span class="text-xs text-text-secondary">{{ statusLabel(dep.status) }}</span>
                    </div>
                    @if (editingId() === dep.id) {
                      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <app-input
                          label="Cupo"
                          type="number"
                          min="1"
                          [ngModel]="draft().capacity"
                          (ngModelChange)="patchDraft({ capacity: toNumber($event) })"
                          [ngModelOptions]="{ standalone: true }"
                          customWrapperClass="!mt-0"
                        ></app-input>
                        @if (hourly()) {
                          <app-input
                            label="Hora de salida"
                            type="time"
                            [ngModel]="draft().departure_time"
                            (ngModelChange)="patchDraft({ departure_time: $event ?? '' })"
                            [ngModelOptions]="{ standalone: true }"
                            customWrapperClass="!mt-0"
                          ></app-input>
                        }
                        <app-input
                          label="Precio especial"
                          [currency]="true"
                          [ngModel]="draft().price_override"
                          (ngModelChange)="patchDraft({ price_override: toNumber($event) })"
                          [ngModelOptions]="{ standalone: true }"
                          customWrapperClass="!mt-0"
                        ></app-input>
                        <app-selector
                          label="Estado"
                          [options]="statusOptions"
                          [ngModel]="draft().status"
                          (ngModelChange)="patchDraft({ status: $event })"
                          [ngModelOptions]="{ standalone: true }"
                          customWrapperClass="!mt-0"
                        ></app-selector>
                      </div>
                      <div class="flex flex-wrap justify-end gap-2">
                        <app-button variant="ghost" size="sm" (clicked)="editingId.set(null)">Cancelar</app-button>
                        <app-button
                          variant="primary"
                          size="sm"
                          [disabled]="savingDeparture()"
                          [loading]="savingDeparture()"
                          (clicked)="saveDeparture(dep)"
                        >
                          Guardar
                        </app-button>
                      </div>
                    } @else {
                      <div class="flex items-end justify-between gap-2">
                        <dl class="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-text-secondary">
                          <dt>Cupo</dt>
                          <dd class="text-text-primary">{{ dep.capacity }}</dd>
                          @if (dep.departure_time) {
                            <dt>Hora de salida</dt>
                            <dd class="text-text-primary">{{ dep.departure_time }}</dd>
                          }
                          <dt>Vendidos</dt>
                          <dd class="text-text-primary">{{ dep.seats_sold }}</dd>
                          <dt>Disponibles</dt>
                          <dd class="text-text-primary">{{ dep.seats_available }}</dd>
                          <dt>Precio especial</dt>
                          <dd class="text-text-primary">
                            @if (dep.price_override != null) {
                              {{ dep.price_override | currency }}
                            } @else {
                              —
                            }
                          </dd>
                        </dl>
                        <app-button
                          variant="ghost"
                          size="sm"
                          [disabled]="packageUnsaved()"
                          (clicked)="startEdit(dep)"
                          ariaLabel="Editar evento"
                        >
                          <app-icon name="edit" [size]="14"></app-icon>
                        </app-button>
                      </div>
                    }
                  </li>
                }
              </ul>
            }
          </div>
        }
      }
    </app-service-config-block>

    <!-- Bloque 5 · Itinerario (QUI-1090 F1/F7) -->
    <app-service-config-block step="5" title="Itinerario" [summary]="itinerarySummary()" blockId="service-block-itinerary">
      @if (!productId() || packageUnsaved()) {
        <p class="text-xs text-text-secondary">
          Guarda el servicio como «Paquete» para armar el itinerario día por día.
        </p>
      } @else if (!loading()) {
        <app-service-plan-itinerary
          [productId]="productId()!"
          [durationDays]="itineraryDays()"
          [(activities)]="activities"
        ></app-service-plan-itinerary>
      }
    </app-service-config-block>
  `,
})
export class ServicePlanSectionComponent implements OnInit {
  private readonly plansService = inject(ServicePlansService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly currencyFormat = inject(CurrencyFormatService);

  /** Formulario del servicio; contiene los controles `plan_*`. */
  readonly form = input.required<FormGroup>();
  /** Id del servicio guardado; null al crear. */
  readonly productId = input<number | null>(null);
  /** Package days (S3 `planDaysOf`); null when the package is shorter than one day or has no duration. */
  readonly packageDays = input<number | null>(null);
  /** Package shorter than one day (hours or minutes): one itinerary day and departures with a time. */
  readonly hourly = input(false);
  /** Service base price: the unit price of the plan (per person or per package). */
  readonly basePrice = input<number | null>(null);
  /** The form says «Paquete» but the saved service does not (F6). */
  readonly packageUnsaved = input(false);
  /** The service form has changes not saved yet (F6 chip). */
  readonly hasUnsavedChanges = input(false);
  /** «Guardar servicio» pressed: the page scrolls to its save button (never saves by itself). */
  readonly saveRequested = output<void>();

  readonly departureModeOptions: SelectorOption[] = [
    { value: 'fixed', label: 'Fechas fijas' },
    { value: 'on_demand', label: 'Fecha libre' },
    { value: 'both', label: 'Ambos' },
  ];
  readonly departureModeHelp: { value: PlanDepartureMode; text: string }[] = [
    { value: 'fixed', text: 'Fechas fijas: el paquete sale en fechas que tú defines, con cupo.' },
    { value: 'on_demand', text: 'Fecha libre: el cliente elige el día.' },
    { value: 'both', text: 'Ambos: fechas fijas y también fecha libre.' },
  ];
  readonly statusOptions: SelectorOption[] = [
    { value: 'open', label: STATUS_LABELS.open },
    { value: 'closed', label: STATUS_LABELS.closed },
    { value: 'cancelled', label: STATUS_LABELS.cancelled },
  ];

  readonly loading = signal(false);
  readonly mode = signal<PlanDepartureMode | null>(null);
  /** Plan fields of the parent form, live (ReactiveForms values are not signals). */
  readonly planValues = signal<PlanFormValues>({ nights: null, priceMode: 'per_person', minPax: null, maxPax: null });
  /** Only a package of one or more days has nights, return date and a day-by-day itinerary. */
  readonly isMultiDay = computed(() => (this.packageDays() ?? 0) >= 1);
  /** Itinerary days: the package days, or a single day with hours for an hourly package. */
  readonly itineraryDays = computed(() => this.packageDays() ?? (this.hourly() ? 1 : null));
  readonly nightsError = computed(() => {
    const { nights } = this.planValues();
    const days = this.packageDays();
    return nights != null && days != null && nights > days ? 'Las noches no pueden superar los días del paquete.' : null;
  });
  readonly activities = signal<PlanActivity[]>([]);
  /** r2 P2-2: legacy group-size prices saved before the simple config; they no longer price anything. */
  readonly legacyTierCount = signal(0);
  readonly showDepartures = computed(() => this.mode() === 'fixed' || this.mode() === 'both');

  /** The two ways to charge the plan; the package option states the people range it covers. */
  readonly priceModeOptions = computed<SelectorOption[]>(() => {
    const { minPax, maxPax } = this.planValues();
    const range =
      maxPax != null ? `mismo valor de ${minPax ?? 1} a ${maxPax} personas` : `mismo valor para cualquier número de personas`;
    return [
      { value: 'per_person', label: 'Precio por persona' },
      { value: 'per_group', label: `Precio por paquete completo (${range})` },
    ];
  });
  /** Live example of what the current price mode charges, built from the service base price. */
  readonly priceExample = computed(() => {
    const base = this.basePrice();
    if (base == null || base <= 0) return 'Define el precio del servicio en el bloque «Cobro» para ver un ejemplo.';
    const { minPax, maxPax, priceMode } = this.planValues();
    const money = (v: number) => this.currencyFormat.format(v);
    if (priceMode === 'per_person') {
      const sample = Math.min(Math.max(4, minPax ?? 1), maxPax ?? Number.MAX_SAFE_INTEGER);
      const result = resolvePlanPackagePrice({ adults: sample, children: 0, basePrice: base, priceMode });
      return result.ok ? planPriceSummary(result, money) : '';
    }
    const from = minPax ?? 1;
    return maxPax != null
      ? `De ${from} a ${maxPax} personas: ${money(base)}`
      : `Para cualquier número de personas: ${money(base)}`;
  });
  readonly preview = computed(() =>
    groupPricePreview({
      basePrice: this.basePrice(),
      priceMode: this.planValues().priceMode,
      minPax: this.planValues().minPax,
      maxPax: this.planValues().maxPax,
    }),
  );

  readonly packageSummary = computed(() => {
    const parts: string[] = [];
    const days = this.packageDays();
    const { nights, minPax, maxPax, priceMode } = this.planValues();
    if (days) parts.push(`${days} ${days === 1 ? 'día' : 'días'}`);
    else if (this.hourly()) parts.push('Por horas');
    if (days && nights != null) parts.push(`${nights} ${nights === 1 ? 'noche' : 'noches'}`);
    const mode = this.mode();
    if (mode) parts.push(MODE_LABELS[mode]);
    if (minPax != null || maxPax != null) parts.push(`${minPax ?? 1}–${maxPax ?? '∞'} personas`);
    parts.push(priceMode === 'per_person' ? 'Precio por persona' : 'Precio por paquete');
    return parts.join(' · ');
  });
  readonly itinerarySummary = computed(() => {
    const days = this.packageDays();
    const count = this.activities().length;
    const activities = `${count} ${count === 1 ? 'actividad' : 'actividades'}`;
    if (!days) return this.hourly() ? `Por horas · ${activities}` : 'Sin duración definida todavía.';
    return `${days} ${days === 1 ? 'día' : 'días'} · ${activities}`;
  });

  // Eventos
  readonly departures = signal<PlanDeparture[]>([]);
  readonly newDate = signal('');
  readonly newCapacity = signal<number | null>(null);
  readonly newOverride = signal<number | null>(null);
  readonly savingDeparture = signal(false);
  readonly editingId = signal<number | null>(null);
  readonly draft = signal<DepartureDraft>({ capacity: null, departure_time: '', price_override: null, status: 'open' });
  readonly newTime = signal('');
  readonly canAddDeparture = computed(
    () => !!this.newDate() && Number(this.newCapacity()) >= 1 && (!this.hourly() || !!this.newTime()),
  );

  readonly todayString = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();

  constructor() {
    effect(() => {
      const id = this.productId();
      // A service not saved as a package has no plan yet: loading it would only surface SERVICE_PLAN_001.
      const unsaved = this.packageUnsaved();
      untracked(() => (id && !unsaved ? this.load(id) : this.reset()));
    });
  }

  ngOnInit(): void {
    const form = this.form();
    const readPlan = (): PlanFormValues => ({
      nights: this.toNumber(form.get('plan_duration_nights')?.value),
      priceMode: form.get('plan_price_mode')?.value === 'per_person' ? 'per_person' : 'per_group',
      minPax: this.toNumber(form.get('plan_min_pax')?.value),
      maxPax: this.toNumber(form.get('plan_max_pax')?.value),
    });
    this.planValues.set(readPlan());
    form.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.planValues.set(readPlan()));
    const control = this.form().get('plan_departure_mode');
    if (!control) return;
    this.mode.set((control.value as PlanDepartureMode | null) ?? null);
    control.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => this.mode.set((value as PlanDepartureMode | null) ?? null));
  }

  private reset(): void {
    this.departures.set([]);
    this.activities.set([]);
    this.legacyTierCount.set(0);
  }

  private load(productId: number): void {
    this.loading.set(true);
    this.plansService
      .get(productId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (plan) => {
          this.departures.set(plan.departures);
          this.activities.set(plan.activities ?? []);
          this.legacyTierCount.set(plan.pax_prices?.length ?? 0);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.toast.error(extractApiErrorMessage(err));
        },
      });
  }

  // ---- Eventos ----

  addDeparture(): void {
    const productId = this.productId();
    if (!productId || !this.canAddDeparture() || this.packageUnsaved()) return;
    this.savingDeparture.set(true);
    this.plansService
      .createDeparture(productId, {
        departure_date: this.newDate(),
        capacity: Number(this.newCapacity()),
        price_override: this.newOverride() != null ? Number(this.newOverride()) : null,
        ...(this.hourly() ? { departure_time: this.newTime() } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (created) => {
          this.departures.set(
            [...this.departures(), created].sort((a, b) => a.departure_date.localeCompare(b.departure_date)),
          );
          this.newDate.set('');
          this.newCapacity.set(null);
          this.newOverride.set(null);
          this.newTime.set('');
          this.savingDeparture.set(false);
          this.toast.success('Evento agregado');
        },
        error: (err) => {
          this.savingDeparture.set(false);
          this.toast.error(extractApiErrorMessage(err));
        },
      });
  }

  startEdit(dep: PlanDeparture): void {
    this.draft.set({
      capacity: dep.capacity,
      departure_time: dep.departure_time ?? '',
      price_override: dep.price_override,
      status: dep.status,
    });
    this.editingId.set(dep.id);
  }

  patchDraft(patch: Partial<DepartureDraft>): void {
    this.draft.set({ ...this.draft(), ...patch });
  }

  saveDeparture(dep: PlanDeparture): void {
    const productId = this.productId();
    const draft = this.draft();
    if (!productId || !draft.capacity || draft.capacity < 1) return;
    this.savingDeparture.set(true);
    this.plansService
      .updateDeparture(productId, dep.id, {
        capacity: draft.capacity,
        price_override: draft.price_override,
        status: draft.status,
        ...(this.hourly() ? { departure_time: draft.departure_time || null } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.departures.set(this.departures().map((d) => (d.id === dep.id ? { ...d, ...updated } : d)));
          this.editingId.set(null);
          this.savingDeparture.set(false);
          this.toast.success('Evento actualizado');
        },
        error: (err) => {
          this.savingDeparture.set(false);
          this.toast.error(extractApiErrorMessage(err));
        },
      });
  }

  // ---- Helpers ----

  toNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  statusLabel(status: PlanDepartureStatus): string {
    return STATUS_LABELS[status] ?? status;
  }

  formatDate(date: string): string {
    if (!date) return '--';
    const [y, m, d] = date.split('-');
    return `${d}/${m}/${y}`;
  }
}
