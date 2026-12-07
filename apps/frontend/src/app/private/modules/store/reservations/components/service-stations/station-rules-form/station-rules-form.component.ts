import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IconComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
  ToggleComponent,
} from '../../../../../../../shared/components';
import { StationCancelRetentionMode, StationDepositPolicy, StationRules } from '../service-stations.service';

/**
 * Defaults applied to a new station. Booking duration starts free (the schema default is
 * still `fixed`, so a station row that lacks the field keeps `fixed`).
 */
export const DEFAULT_STATION_RULES: StationRules = {
  deposit_policy: 'none',
  deposit_amount: null,
  deposit_amount_mode: 'fixed',
  deposit_percent: null,
  accumulates_consumption: true,
  booking_only: false,
  deposit_exhausted_policy: 'overflow',
  leftover_policy: 'refund_or_credit',
  booking_duration_mode: 'free',
  hold_minutes: 30,
  open_end_block_minutes: 360,
  cancel_refund_hours: null,
  cancel_retention_mode: 'all',
  cancel_retention_value: null,
  inherits_type_rules: false,
  reservation_fee_tax_category_id: null,
};

/** Builds the form value from a station row (missing fields fall back to the defaults). */
type StationRulesSource = Partial<Omit<StationRules, 'deposit_amount' | 'deposit_percent' | 'cancel_retention_value'>> & {
  deposit_amount?: number | string | null;
  deposit_percent?: number | string | null;
  cancel_retention_value?: number | string | null;
};

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function stationRulesFrom(station: StationRulesSource | null | undefined): StationRules {
  const amount = station?.deposit_amount;
  return {
    deposit_policy: station?.deposit_policy ?? DEFAULT_STATION_RULES.deposit_policy,
    deposit_amount: amount == null ? null : Number(amount),
    deposit_amount_mode: station?.deposit_amount_mode ?? DEFAULT_STATION_RULES.deposit_amount_mode,
    deposit_percent: toNumberOrNull(station?.deposit_percent),
    accumulates_consumption: station?.accumulates_consumption ?? DEFAULT_STATION_RULES.accumulates_consumption,
    booking_only: station?.booking_only ?? DEFAULT_STATION_RULES.booking_only,
    deposit_exhausted_policy: station?.deposit_exhausted_policy ?? DEFAULT_STATION_RULES.deposit_exhausted_policy,
    leftover_policy: station?.leftover_policy ?? DEFAULT_STATION_RULES.leftover_policy,
    // Editing keeps the stored value; only a new station (no row) starts free.
    booking_duration_mode: station
      ? (station.booking_duration_mode ?? 'fixed')
      : DEFAULT_STATION_RULES.booking_duration_mode,
    hold_minutes: station?.hold_minutes ?? DEFAULT_STATION_RULES.hold_minutes,
    open_end_block_minutes: station?.open_end_block_minutes ?? DEFAULT_STATION_RULES.open_end_block_minutes,
    cancel_refund_hours: station?.cancel_refund_hours ?? null,
    cancel_retention_mode: station?.cancel_retention_mode ?? DEFAULT_STATION_RULES.cancel_retention_mode,
    cancel_retention_value: toNumberOrNull(station?.cancel_retention_value),
    inherits_type_rules: station?.inherits_type_rules ?? DEFAULT_STATION_RULES.inherits_type_rules,
    reservation_fee_tax_category_id: station?.reservation_fee_tax_category_id ?? null,
  };
}

/** Payload fragment: no amount/percent without a policy, percent only in percent mode, retention value only when it applies. */
export function stationRulesPayload(rules: StationRules): StationRules {
  const hasDeposit = rules.deposit_policy !== 'none';
  const percent = hasDeposit && rules.deposit_amount_mode === 'percent';
  return {
    ...rules,
    deposit_amount: hasDeposit ? rules.deposit_amount : null,
    deposit_amount_mode: hasDeposit ? rules.deposit_amount_mode : 'fixed',
    deposit_percent: percent ? rules.deposit_percent : null,
    cancel_retention_value: rules.cancel_retention_mode === 'all' ? null : rules.cancel_retention_value,
  };
}

/** Returns an error message when the rules cannot be saved, null otherwise. */
export function stationRulesError(rules: StationRules): string | null {
  if (rules.deposit_policy !== 'none') {
    if (rules.deposit_amount_mode === 'percent') {
      const percent = Number(rules.deposit_percent);
      if (!(percent >= 0.01 && percent <= 100)) return 'El porcentaje del anticipo debe estar entre 0,01 y 100.';
    } else if (!(Number(rules.deposit_amount) > 0)) {
      return 'Indica el monto del anticipo.';
    }
  }
  if (rules.cancel_retention_mode === 'percent') {
    const value = Number(rules.cancel_retention_value);
    if (!(value >= 0.01 && value <= 100)) return 'El porcentaje que se retiene debe estar entre 0,01 y 100.';
  }
  if (rules.cancel_retention_mode === 'amount' && !(Number(rules.cancel_retention_value) > 0)) {
    return 'Indica el monto que se retiene al cancelar fuera de plazo.';
  }
  if (!(rules.hold_minutes >= 1)) return 'Los minutos de apartado deben ser al menos 1.';
  if (!(rules.open_end_block_minutes >= 1)) return 'El bloqueo de una reserva sin fin debe ser de al menos 1 minuto.';
  return null;
}

function toPositiveInt(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

function toNullablePositiveInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? n : null;
}

/** "Reglas de uso y anticipo" section of the station create/edit forms (S1). */
@Component({
  selector: 'app-station-rules-form',
  standalone: true,
  imports: [FormsModule, InputComponent, SelectorComponent, ToggleComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: '../station-form-section.scss',
  template: `
    <section class="station-section" aria-labelledby="station-rules-title">
      <div class="station-section__head">
        <h4 id="station-rules-title" class="station-section__title">Reglas de uso y anticipo</h4>
        <p class="station-section__hint">
          Cada atención copia estas reglas al abrirse; cambiarlas no altera las atenciones abiertas.
        </p>
      </div>

      @if (!templateMode()) {
        <div class="flex items-center justify-between gap-3">
          <div>
            <span class="text-xs font-bold text-[var(--color-text-primary)]">Usar las reglas del tipo de estación</span>
            <p class="text-xs text-[var(--color-text-secondary)] mt-0.5">
              Las reglas de anticipo, tarifa, reserva y cancelación siguen la plantilla del tipo.
            </p>
          </div>
          <app-toggle
            [checked]="value().inherits_type_rules"
            ariaLabel="Usar las reglas del tipo de estación"
            (changed)="patch({ inherits_type_rules: $event })"
          />
        </div>
        @if (locked()) {
          <p
            class="flex items-start gap-1.5 text-xs text-[var(--color-text-secondary)] p-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-background)]"
          >
            <app-icon name="info" [size]="14" class="shrink-0 mt-px text-[var(--color-primary)]" />
            <span>Estas reglas vienen del tipo {{ typeName() }}. Desactiva para personalizar esta estación.</span>
          </p>
        }
      }

      <app-selector
        label="Anticipo"
        [options]="depositPolicyOptions"
        [disabled]="locked()"
        [ngModel]="value().deposit_policy"
        (ngModelChange)="setDepositPolicy($event)"
      />

      @if (hasDeposit()) {
        <div class="station-section__grid">
          <app-selector
            label="El anticipo se define como"
            [options]="depositModeOptions"
            [disabled]="locked()"
            [ngModel]="value().deposit_amount_mode"
            (ngModelChange)="patch({ deposit_amount_mode: $event })"
          />
          @if (isPercentDeposit()) {
            <app-input
              label="Porcentaje del anticipo (%)"
              type="number"
              min="0.01"
              max="100"
              step="0.01"
              [disabled]="locked()"
              [ngModel]="value().deposit_percent"
              (ngModelChange)="patch({ deposit_percent: toNumberOrNull($event) })"
              placeholder="Ej. 30"
            />
          }
        </div>
        <app-input
          [label]="isPercentDeposit() ? 'Mínimo fijo (opcional)' : 'Monto del anticipo'"
          [currency]="true"
          [disabled]="locked()"
          [ngModel]="value().deposit_amount"
          (ngModelChange)="patch({ deposit_amount: $event === '' || $event == null ? null : +$event })"
          placeholder="Ej. 400000"
          helperText="El monto es el mínimo: el cliente puede dejar ese valor o más."
        />
        <app-selector
          label="Cuando se agota"
          [options]="exhaustedOptions"
          [disabled]="locked()"
          [ngModel]="value().deposit_exhausted_policy"
          (ngModelChange)="patch({ deposit_exhausted_policy: $event })"
        />
        <app-selector
          label="Si sobra al cerrar"
          [options]="leftoverOptions"
          [disabled]="locked()"
          [ngModel]="value().leftover_policy"
          (ngModelChange)="patch({ leftover_policy: $event })"
        />
      }

      <div class="flex items-center justify-between gap-3">
        <div>
          <span class="text-xs font-bold text-[var(--color-text-primary)]">Acumula consumos</span>
          <p class="text-xs text-[var(--color-text-secondary)] mt-0.5">
            Apagado, la atención no acepta consumos: los productos se cobran en una venta aparte.
          </p>
        </div>
        <app-toggle
          [checked]="value().accumulates_consumption"
          [disabled]="locked()"
          ariaLabel="Acumula consumos"
          (changed)="patch({ accumulates_consumption: $event })"
        />
      </div>

      <div class="flex items-center justify-between gap-3">
        <div>
          <span class="text-xs font-bold text-[var(--color-text-primary)]">Solo con reserva</span>
          <p class="text-xs text-[var(--color-text-secondary)] mt-0.5">
            Encendido, la estación no se abre sin reserva: se agenda desde Reservas.
          </p>
        </div>
        <app-toggle
          [checked]="value().booking_only"
          [disabled]="locked()"
          ariaLabel="Solo con reserva"
          (changed)="patch({ booking_only: $event })"
        />
      </div>

      <app-selector
        label="Duración de reserva"
        [options]="durationOptions"
        [disabled]="locked()"
        [ngModel]="value().booking_duration_mode"
        (ngModelChange)="patch({ booking_duration_mode: $event })"
      />

      <div class="station-section__grid station-section__grid--3">
        <app-input
          label="Minutos de apartado"
          type="number"
          [disabled]="locked()"
          [ngModel]="value().hold_minutes"
          (ngModelChange)="patch({ hold_minutes: toPositiveInt($event, 30) })"
        />
        @if (!templateMode()) {
          <app-input
            label="Bloqueo de una reserva sin fin (min)"
            type="number"
            [ngModel]="value().open_end_block_minutes"
            (ngModelChange)="patch({ open_end_block_minutes: toPositiveInt($event, 360) })"
          />
        }
        <app-input
          label="Horas para cancelar con devolución"
          type="number"
          [disabled]="locked()"
          [ngModel]="value().cancel_refund_hours"
          (ngModelChange)="patch({ cancel_refund_hours: toNullablePositiveInt($event) })"
          placeholder="Vacío = sin devolución"
          helperText="Vacío = sin devolución (fuera de plazo siempre)"
        />
      </div>

      <div class="station-section__grid">
        <app-selector
          label="Fuera de plazo se retiene"
          [options]="retentionOptions"
          [disabled]="locked()"
          [ngModel]="value().cancel_retention_mode"
          (ngModelChange)="setRetentionMode($event)"
        />
        @if (value().cancel_retention_mode === 'percent') {
          <app-input
            label="Porcentaje que se retiene (%)"
            type="number"
            min="0.01"
            max="100"
            step="0.01"
            [disabled]="locked()"
            [ngModel]="value().cancel_retention_value"
            (ngModelChange)="patch({ cancel_retention_value: toNumberOrNull($event) })"
            placeholder="Ej. 50"
          />
        } @else if (value().cancel_retention_mode === 'amount') {
          <app-input
            label="Monto que se retiene"
            [currency]="true"
            [disabled]="locked()"
            [ngModel]="value().cancel_retention_value"
            (ngModelChange)="patch({ cancel_retention_value: toNumberOrNull($event) })"
            placeholder="Ej. 20000"
          />
        }
      </div>

      @if (hasMinimumSpend() && !templateMode()) {
        <app-selector
          label="Impuesto de Gastos de reserva (opcional)"
          [options]="taxOptions()"
          [ngModel]="value().reservation_fee_tax_category_id"
          (ngModelChange)="patch({ reservation_fee_tax_category_id: toTaxId($event) })"
          [helpText]="taxLoading() ? 'Cargando impuestos…' : 'Sin impuesto, la línea se factura tal cual.'"
        />
      }
    </section>
  `,
})
export class StationRulesFormComponent {
  /** Two-way bound form value. */
  readonly value = model.required<StationRules>();
  /** "Sin impuesto" + the tax category options built by the parent. */
  readonly taxOptions = input<SelectorOption[]>([]);
  readonly taxLoading = input(false);
  /** Name of the station type shown in the "viene del tipo" note; null falls back to a generic wording. */
  readonly typeLabel = input<string | null>(null);
  /** Template editor (S2): hides the per-station fields and the "usar reglas del tipo" switch. */
  readonly templateMode = input(false);

  readonly depositPolicyOptions: SelectorOption[] = [
    { value: 'none', label: 'Sin anticipo' },
    { value: 'optional', label: 'Opcional' },
    { value: 'required', label: 'Obligatorio' },
  ];
  readonly exhaustedOptions: SelectorOption[] = [
    { value: 'recharge', label: 'Pedir recarga' },
    { value: 'overflow', label: 'Cobrar el excedente al final' },
  ];
  readonly depositModeOptions: SelectorOption[] = [
    { value: 'fixed', label: 'Monto fijo' },
    { value: 'percent', label: 'Porcentaje' },
  ];
  readonly retentionOptions: SelectorOption[] = [
    { value: 'all', label: 'Todo' },
    { value: 'percent', label: 'Porcentaje' },
    { value: 'amount', label: 'Monto' },
  ];
  readonly leftoverOptions: SelectorOption[] = [
    { value: 'refund_or_credit', label: 'Devolver o dejar como saldo a favor' },
    { value: 'minimum_spend', label: 'Consumo mínimo (se factura como Gastos de reserva)' },
  ];
  readonly durationOptions: SelectorOption[] = [
    { value: 'fixed', label: 'Fija (inicio y fin)' },
    { value: 'free', label: 'Libre (solo inicio)' },
  ];

  /** Fields covered by the type template are read-only while the station follows it. */
  readonly locked = computed(() => !this.templateMode() && this.value().inherits_type_rules);
  readonly typeName = computed(() => this.typeLabel() ?? 'de la estación');
  readonly isPercentDeposit = computed(() => this.value().deposit_amount_mode === 'percent');
  readonly hasDeposit = computed(() => this.value().deposit_policy !== 'none');
  readonly hasMinimumSpend = computed(() => this.hasDeposit() && this.value().leftover_policy === 'minimum_spend');

  protected readonly toPositiveInt = toPositiveInt;
  protected readonly toNullablePositiveInt = toNullablePositiveInt;
  protected readonly toNumberOrNull = toNumberOrNull;

  setRetentionMode(mode: StationCancelRetentionMode): void {
    this.patch({ cancel_retention_mode: mode, cancel_retention_value: null });
  }

  patch(change: Partial<StationRules>): void {
    this.value.update((current) => ({ ...current, ...change }));
  }

  setDepositPolicy(policy: StationDepositPolicy): void {
    this.patch({ deposit_policy: policy, ...(policy === 'none' ? { deposit_amount: null } : {}) });
  }

  toTaxId(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
}
