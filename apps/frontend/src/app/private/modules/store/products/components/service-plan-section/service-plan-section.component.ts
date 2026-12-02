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
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  PlanActivity,
  PlanDeparture,
  PlanDepartureMode,
  PlanDepartureStatus,
  PlanPaxPrice,
  ServicePlansService,
} from '../../services/service-plans.service';
import { ServicePlanItineraryComponent } from './service-plan-itinerary.component';
import { ServiceConfigBlockComponent } from '../service-config-block/service-config-block.component';
import { groupPricePreview, tierPricePerPerson } from '../../utils/service-config.util';

interface TierRow {
  min_pax: number | null;
  max_pax: number | null;
  price: number | null;
}

interface DepartureDraft {
  capacity: number | null;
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
  days: number | null;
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
 * del padre (`plan_*`); los tramos de precio y las salidas se guardan por su cuenta contra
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
            para agregar eventos, tramos e itinerario.
          </p>
          <app-button variant="primary" size="sm" (clicked)="saveRequested.emit()">
            <app-icon slot="icon" name="save" [size]="14"></app-icon>
            Guardar servicio
          </app-button>
        </div>
      }

      <div [formGroup]="form()" class="space-y-4">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          @if (derivedDays() != null) {
            <app-input
              label="Duración (días)"
              type="number"
              [ngModel]="derivedDays()"
              [ngModelOptions]="{ standalone: true }"
              [disabled]="true"
              helperText="Sale de la duración del servicio"
              customWrapperClass="!mt-0"
            ></app-input>
          } @else {
            <div class="space-y-1">
              <app-input
                label="Duración (días)"
                type="number"
                min="1"
                formControlName="plan_duration_days"
                placeholder="Ej. 3"
                customWrapperClass="!mt-0"
              ></app-input>
              <p class="text-xs text-warning">
                Define la duración del servicio en el bloque «Duración» para calcular los días del paquete.
              </p>
            </div>
          }
          <app-input
            label="Noches"
            type="number"
            min="0"
            [max]="effectiveDays() ?? undefined"
            formControlName="plan_duration_nights"
            placeholder="Ej. 2"
            [error]="nightsError() ?? undefined"
            customWrapperClass="!mt-0"
          ></app-input>
        </div>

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
          Guarda el servicio para cargar tramos de precio, eventos e itinerario.
        </p>
      } @else if (loading()) {
        <div class="flex items-center gap-2 text-sm text-text-secondary">
          <app-spinner size="sm" color="primary"></app-spinner>
          Cargando tramos, eventos e itinerario...
        </div>
      } @else {
        <!-- Precio por tamaño de grupo (F5) -->
        <div class="space-y-3 border-t border-border pt-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h4 class="text-sm font-medium text-text-primary">Precio por tamaño de grupo</h4>
            @if (tiersDirty()) {
              <app-badge variant="warning" size="xs">Tramos sin guardar</app-badge>
            }
          </div>
          <p class="text-xs text-text-secondary">
            El precio del paquete cambia según cuántas personas viajan: cada tramo es el precio total para un
            grupo de ese tamaño. Si no hay tramos, se cobra el precio base del servicio.
          </p>

          @for (tier of tiers(); track $index; let i = $index) {
            <div class="rounded-lg border border-border p-3 space-y-2">
              <div class="grid grid-cols-2 gap-2">
                <app-input
                  label="Desde (personas)"
                  type="number"
                  min="1"
                  [ngModel]="tier.min_pax"
                  (ngModelChange)="updateTier(i, 'min_pax', $event)"
                  [ngModelOptions]="{ standalone: true }"
                  customWrapperClass="!mt-0"
                ></app-input>
                <app-input
                  label="Hasta (personas)"
                  type="number"
                  min="1"
                  [ngModel]="tier.max_pax"
                  (ngModelChange)="updateTier(i, 'max_pax', $event)"
                  [ngModelOptions]="{ standalone: true }"
                  customWrapperClass="!mt-0"
                ></app-input>
              </div>
              <app-input
                label="Precio del paquete para el grupo"
                [currency]="true"
                [ngModel]="tier.price"
                (ngModelChange)="updateTier(i, 'price', $event)"
                [ngModelOptions]="{ standalone: true }"
                customWrapperClass="!mt-0"
              ></app-input>
              <div class="flex items-center justify-between gap-2 text-xs text-text-secondary">
                <span>
                  @if (perPerson(tier); as pp) {
                    Desde {{ pp | currency }} por persona (con {{ tier.max_pax }} personas)
                  } @else {
                    Completa el tramo para ver el precio por persona.
                  }
                </span>
                <app-button variant="ghost" size="sm" (clicked)="removeTier(i)" ariaLabel="Eliminar tramo">
                  <app-icon name="trash-2" [size]="14"></app-icon>
                </app-button>
              </div>
            </div>
          }

          @if (tiersError()) {
            <p class="text-xs text-error">{{ tiersError() }}</p>
          }

          <div class="flex flex-col sm:flex-row gap-2">
            <app-button variant="outline" size="sm" (clicked)="addTier()" [fullWidth]="true">
              <app-icon slot="icon" name="plus" [size]="14"></app-icon>
              Agregar tramo
            </app-button>
            @if (tiers().length > 0 || tiersDirty()) {
              <app-button
                variant="primary"
                size="sm"
                [fullWidth]="true"
                [disabled]="savingTiers() || !!tiersError() || packageUnsaved()"
                [loading]="savingTiers()"
                (clicked)="saveTiers()"
              >
                Guardar tramos
              </app-button>
            }
          </div>

          <!-- Vista previa de totales -->
          <div class="rounded-lg bg-surface-secondary p-3 space-y-2">
            <p class="text-xs font-medium text-text-primary">Vista previa: lo que paga el grupo</p>
            <ul class="grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs">
              @for (row of preview(); track row.pax) {
                <li class="flex items-center justify-between gap-2">
                  <span class="text-text-secondary">{{ row.pax }} {{ row.pax === 1 ? 'persona' : 'personas' }}</span>
                  @switch (row.status) {
                    @case ('ok') {
                      <span class="text-right text-text-primary">
                        {{ row.total | currency }}
                        <span class="text-text-secondary">({{ row.perPerson | currency }} c/u)</span>
                      </span>
                    }
                    @case ('below_min') {
                      <span class="text-text-secondary">Menos del mínimo</span>
                    }
                    @case ('above_max') {
                      <span class="text-text-secondary">Más del máximo</span>
                    }
                    @default {
                      <span class="text-warning">Sin tramo: no se puede reservar</span>
                    }
                  }
                </li>
              }
            </ul>
          </div>
        </div>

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
                      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <app-input
                          label="Cupo"
                          type="number"
                          min="1"
                          [ngModel]="draft().capacity"
                          (ngModelChange)="patchDraft({ capacity: toNumber($event) })"
                          [ngModelOptions]="{ standalone: true }"
                          customWrapperClass="!mt-0"
                        ></app-input>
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
          [durationDays]="effectiveDays()"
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

  /** Formulario del servicio; contiene los controles `plan_*`. */
  readonly form = input.required<FormGroup>();
  /** Id del servicio guardado; null al crear. */
  readonly productId = input<number | null>(null);
  /** Days derived from the service duration (F3); null when the service has no duration. */
  readonly derivedDays = input<number | null>(null);
  /** Service base price: charged when the package has no tiers (F5). */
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
  readonly planValues = signal<PlanFormValues>({ nights: null, days: null, minPax: null, maxPax: null });
  /** Package days: derived from the service duration, else the editable field. */
  readonly effectiveDays = computed(() => this.derivedDays() ?? this.planValues().days);
  readonly nightsError = computed(() => {
    const { nights } = this.planValues();
    const days = this.effectiveDays();
    return nights != null && days != null && nights > days ? 'Las noches no pueden superar los días del paquete.' : null;
  });
  readonly activities = signal<PlanActivity[]>([]);
  readonly showDepartures = computed(() => this.mode() === 'fixed' || this.mode() === 'both');

  // Tramos
  readonly tiers = signal<TierRow[]>([]);
  readonly tiersDirty = signal(false);
  readonly savingTiers = signal(false);
  readonly tiersError = computed(() => this.validateTiers(this.tiers()));
  readonly preview = computed(() =>
    groupPricePreview({
      tiers: this.tiers(),
      basePrice: this.basePrice(),
      minPax: this.planValues().minPax,
      maxPax: this.planValues().maxPax,
    }),
  );

  readonly packageSummary = computed(() => {
    const parts: string[] = [];
    const days = this.effectiveDays();
    const { nights, minPax, maxPax } = this.planValues();
    if (days) parts.push(`${days} ${days === 1 ? 'día' : 'días'}`);
    if (nights != null) parts.push(`${nights} ${nights === 1 ? 'noche' : 'noches'}`);
    const mode = this.mode();
    if (mode) parts.push(MODE_LABELS[mode]);
    if (minPax != null || maxPax != null) parts.push(`${minPax ?? 1}–${maxPax ?? '∞'} personas`);
    const tiers = this.tiers().length;
    if (tiers) parts.push(`${tiers} ${tiers === 1 ? 'tramo' : 'tramos'}`);
    return parts.length ? parts.join(' · ') : 'Define días, fechas y personas del paquete.';
  });
  readonly itinerarySummary = computed(() => {
    const days = this.effectiveDays();
    if (!days) return 'Sin días definidos todavía.';
    const count = this.activities().length;
    return `${days} ${days === 1 ? 'día' : 'días'} · ${count} ${count === 1 ? 'actividad' : 'actividades'}`;
  });

  // Eventos
  readonly departures = signal<PlanDeparture[]>([]);
  readonly newDate = signal('');
  readonly newCapacity = signal<number | null>(null);
  readonly newOverride = signal<number | null>(null);
  readonly savingDeparture = signal(false);
  readonly editingId = signal<number | null>(null);
  readonly draft = signal<DepartureDraft>({ capacity: null, price_override: null, status: 'open' });
  readonly canAddDeparture = computed(() => !!this.newDate() && Number(this.newCapacity()) >= 1);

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
      days: this.toNumber(form.get('plan_duration_days')?.value),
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
    this.tiers.set([]);
    this.departures.set([]);
    this.activities.set([]);
    this.tiersDirty.set(false);
  }

  private load(productId: number): void {
    this.loading.set(true);
    this.plansService
      .get(productId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (plan) => {
          this.tiers.set(plan.pax_prices.map((p) => ({ min_pax: p.min_pax, max_pax: p.max_pax, price: p.price })));
          this.departures.set(plan.departures);
          this.activities.set(plan.activities ?? []);
          this.tiersDirty.set(false);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.toast.error(extractApiErrorMessage(err));
        },
      });
  }

  // ---- Tramos ----

  addTier(): void {
    const rows = this.tiers();
    const last = rows[rows.length - 1];
    const min = last?.max_pax != null ? Number(last.max_pax) + 1 : 1;
    this.tiers.set([...rows, { min_pax: min, max_pax: null, price: null }]);
    this.tiersDirty.set(true);
  }

  removeTier(index: number): void {
    this.tiers.set(this.tiers().filter((_, i) => i !== index));
    this.tiersDirty.set(true);
  }

  updateTier(index: number, key: keyof TierRow, value: unknown): void {
    this.tiers.set(
      this.tiers().map((row, i) => (i === index ? { ...row, [key]: this.toNumber(value) } : row)),
    );
    this.tiersDirty.set(true);
  }

  private validateTiers(rows: TierRow[]): string | null {
    for (const row of rows) {
      if (row.min_pax == null || row.max_pax == null || row.price == null) {
        return 'Completa mínimo, máximo y precio de cada tramo.';
      }
      if (row.min_pax < 1) return 'El mínimo de personas debe ser al menos 1.';
      if (row.min_pax > row.max_pax) return 'En cada tramo el mínimo no puede superar al máximo.';
      if (row.price < 0) return 'El precio no puede ser negativo.';
    }
    const sorted = [...rows].sort((a, b) => (a.min_pax ?? 0) - (b.min_pax ?? 0));
    for (let i = 1; i < sorted.length; i++) {
      if ((sorted[i].min_pax ?? 0) <= (sorted[i - 1].max_pax ?? 0)) {
        return 'Los tramos no pueden solaparse.';
      }
    }
    return null;
  }

  saveTiers(): void {
    const productId = this.productId();
    if (!productId || this.tiersError() || this.packageUnsaved()) return;
    this.savingTiers.set(true);
    const payload: PlanPaxPrice[] = this.tiers().map((t) => ({
      min_pax: t.min_pax as number,
      max_pax: t.max_pax as number,
      price: t.price as number,
    }));
    this.plansService
      .replacePaxPrices(productId, payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (saved) => {
          this.tiers.set(saved.map((p) => ({ min_pax: p.min_pax, max_pax: p.max_pax, price: p.price })));
          this.tiersDirty.set(false);
          this.savingTiers.set(false);
          this.toast.success('Tramos de precio guardados');
        },
        error: (err) => {
          this.savingTiers.set(false);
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
    this.draft.set({ capacity: dep.capacity, price_override: dep.price_override, status: dep.status });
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

  perPerson(tier: TierRow): number | null {
    return tierPricePerPerson(tier);
  }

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
