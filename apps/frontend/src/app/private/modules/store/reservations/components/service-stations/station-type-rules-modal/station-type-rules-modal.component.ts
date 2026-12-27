import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, model, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  SpinnerComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { extractApiErrorMessage } from '../../../../../../../core/utils/api-error-handler';
import {
  StationRentalRules,
  StationRules,
  ServiceStationsService,
  StationTypeRules,
  StationTypeRulesBody,
} from '../service-stations.service';
import { STATION_TYPE_LABELS } from '../station-type-labels';
import {
  DEFAULT_STATION_RULES,
  StationRulesFormComponent,
  stationRulesError,
  stationRulesFrom,
  stationRulesPayload,
} from '../station-rules-form/station-rules-form.component';
import {
  DEFAULT_RENTAL_RULES,
  StationRentalFormComponent,
  stationRentalError,
  stationRentalFrom,
  stationRentalPayload,
} from '../station-rental-form/station-rental-form.component';

/** Builds the template body (S2 keys only) from the two form values. */
export function typeRulesBody(rules: StationRules, rental: StationRentalRules): StationTypeRulesBody {
  const r = stationRulesPayload(rules);
  const t = stationRentalPayload(rental);
  return {
    deposit_policy: r.deposit_policy,
    deposit_amount_mode: r.deposit_amount_mode,
    deposit_amount: r.deposit_amount,
    deposit_percent: r.deposit_percent,
    deposit_exhausted_policy: r.deposit_exhausted_policy,
    leftover_policy: r.leftover_policy,
    accumulates_consumption: r.accumulates_consumption,
    booking_only: r.booking_only,
    booking_duration_mode: r.booking_duration_mode,
    hold_minutes: r.hold_minutes,
    cancel_refund_hours: r.cancel_refund_hours,
    cancel_retention_mode: r.cancel_retention_mode,
    cancel_retention_value: r.cancel_retention_value,
    pricing_mode: t.pricing_mode,
    rental_billing_mode: t.rental_billing_mode,
    rental_charge_timing: t.rental_charge_timing,
    rental_at_start_same_account: t.rental_at_start_same_account,
    booking_prepay_mode: t.booking_prepay_mode,
    booking_prepay_percent: t.booking_prepay_percent,
    booking_prepay_amount: t.booking_prepay_amount,
  };
}

/** "Reglas por tipo" (S2): edits the rule template of a station type and applies it to the stations that follow it. */
@Component({
  selector: 'app-station-type-rules-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    ModalComponent,
    SelectorComponent,
    SpinnerComponent,
    StationRulesFormComponent,
    StationRentalFormComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Reglas por tipo de estación"
      subtitle="Una plantilla de reglas por tipo; las estaciones que la usan se actualizan al guardar"
      size="xl-mid"
    >
      @if (loading()) {
        <div class="py-10 flex flex-col items-center gap-3 text-[var(--color-text-secondary)]">
          <app-spinner size="md" />
          <p class="text-xs">Cargando reglas…</p>
        </div>
      } @else {
        <div class="space-y-4">
          <app-selector
            label="Tipo de estación"
            placeholder="Selecciona el tipo"
            [options]="typeOptions"
            [ngModel]="selectedType()"
            (ngModelChange)="selectType($event)"
          />

          @if (selectedType()) {
            <p
              class="flex items-start gap-1.5 text-xs text-[var(--color-text-secondary)] p-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]"
            >
              <app-icon name="info" [size]="14" class="shrink-0 mt-px text-[var(--color-primary)]" />
              <span>
                Al guardar, las reglas se copian a las estaciones de este tipo que usan las reglas del tipo
                ({{ inheritingCount() }} ahora).
              </span>
            </p>

            <app-station-rules-form [(value)]="rules" [templateMode]="true" />
            <app-station-rental-form
              [(value)]="rental"
              [templateMode]="true"
              [bookingDurationMode]="rules().booking_duration_mode"
            />
          }
        </div>
      }

      <div slot="footer" class="flex items-center justify-end gap-2.5">
        <app-button variant="secondary" (clicked)="isOpen.set(false)">Cerrar</app-button>
        <app-button variant="primary" [loading]="saving()" [disabled]="!selectedType() || loading()" (clicked)="save()">
          Guardar reglas
        </app-button>
      </div>
    </app-modal>
  `,
})
export class StationTypeRulesModalComponent {
  private readonly api = inject(ServiceStationsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  /** Fires after the rules were saved so the page reloads its stations. */
  readonly saved = output<void>();

  readonly typeOptions: SelectorOption[] = Object.entries(STATION_TYPE_LABELS).map(([value, label]) => ({ value, label }));

  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly selectedType = signal<string>('');
  readonly templates = signal<StationTypeRules[]>([]);
  readonly rules = signal<StationRules>(DEFAULT_STATION_RULES);
  readonly rental = signal<StationRentalRules>(DEFAULT_RENTAL_RULES);

  readonly inheritingCount = computed(
    () => this.templates().find((t) => t.station_type === this.selectedType())?.inheriting_count ?? 0,
  );

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => this.load());
    });
  }

  selectType(type: string): void {
    this.selectedType.set(type);
    const saved = this.templates().find((t) => t.station_type === type)?.rules;
    const rules = saved ?? {};
    // A saved template only holds some keys: the rest start from the defaults.
    this.rules.set(stationRulesFrom({ ...DEFAULT_STATION_RULES, ...rules }));
    // P2-1: a template saved before «misma cuenta» existed keeps the separate rental order of its heirs; a new
    // template starts from the default of a new station (P3-1).
    const legacy = saved && Object.keys(saved).length > 0 ? { rental_at_start_same_account: false } : {};
    this.rental.set(stationRentalFrom({ ...DEFAULT_RENTAL_RULES, ...legacy, ...rules }));
  }

  save(): void {
    const type = this.selectedType();
    if (!type || this.saving()) return;
    const error = stationRulesError(this.rules()) ?? stationRentalError(this.rental());
    if (error) {
      this.toast.error(error);
      return;
    }
    this.saving.set(true);
    this.api
      .saveTypeRules(type, typeRulesBody(this.rules(), this.rental()))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.saving.set(false);
          const n = Number(result.applied_to) || 0;
          this.toast.success(`Reglas guardadas y aplicadas a ${n} ${n === 1 ? 'estación' : 'estaciones'}.`);
          const pending = result.not_refreshed ?? [];
          if (pending.length) {
            this.toast.warning(`No se pudo actualizar el servicio de reserva de: ${pending.join(', ')}. Abre la estación y guárdala de nuevo.`);
          }
          this.saved.emit();
          this.load();
        },
        error: (error: unknown) => {
          this.saving.set(false);
          this.toast.error(extractApiErrorMessage(error) || 'No fue posible guardar las reglas del tipo.');
        },
      });
  }

  private load(): void {
    this.loading.set(true);
    this.api
      .getTypeRules()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (templates) => {
          this.templates.set(templates);
          this.loading.set(false);
          const type = this.selectedType();
          if (type) this.selectType(type);
        },
        error: (error: unknown) => {
          this.templates.set([]);
          this.loading.set(false);
          this.toast.error(extractApiErrorMessage(error) || 'No fue posible cargar las reglas por tipo.');
        },
      });
  }
}
