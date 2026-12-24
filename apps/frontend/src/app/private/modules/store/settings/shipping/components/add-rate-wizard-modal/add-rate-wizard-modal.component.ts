import {Component, ChangeDetectionStrategy, OnInit, inject, input, output, signal, computed, DestroyRef} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { startWith } from 'rxjs';

import {
  FormArray,
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import {
  DistanceTier,
  ShippingZone,
  ShippingZoneWithRates,
  ShippingRate,
  ShippingRateType,
  CreateRateDto,
  UpdateRateDto,
  ShippingRateTaxOptions,
} from '../../interfaces/shipping-zones.interface';
import { StoreShippingMethod } from '../../interfaces/shipping-methods.interface';
import { coverageLabel, zoneMethodNames } from '../../utils/shipping-zones.util';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import { ZoneModalComponent } from '../zone-modal/zone-modal.component';
import {
  ModalComponent,
  InputComponent,
  IconComponent,
  ButtonComponent,
  ToastService,
  StepsLineComponent,
  SettingToggleComponent,
  SelectorComponent,
} from '../../../../../../../shared/components/index';
import { SelectorOption } from '../../../../../../../shared/components/selector/selector.component';
import { StepsLineItem } from '../../../../../../../shared/components/steps-line/steps-line.component';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { resolveInclusiveClearing } from '@money-kernel/dian-money';

/** Modo del impuesto de la tarifa (paso 15a): incluido o agregado. */
export type ShippingTaxMode = 'inclusive' | 'exclusive';

/**
 * Vista previa informativa del impuesto de la tarifa («Cliente paga $X»).
 * Replica la matemática de `resolveShippingCharge` del backend (el cálculo
 * único "precio de tarifa → bruto" del cotizador) con el MISMO kernel
 * (`resolveInclusiveClearing`, truncado DIAN — 10.000 al 19 % ⇒ 1.596,63
 * incluido, 1.900 agregado). Solo orienta: el cálculo que se factura lo hace
 * el backend al vender.
 */
export interface ShippingTaxPreview {
  /** Precio configurado (bruto en incluido, base en agregado). */
  cost: number;
  /** Base neta. */
  base: number;
  /** Cuota del impuesto. */
  tax: number;
  /** Lo que paga el cliente (bruto). */
  gross: number;
  /** «IVA 19%» — etiqueta con porcentaje. */
  label: string;
  /** «IVA» — tipo sin porcentaje, para «10.000 + IVA 1.900». */
  type_label: string;
  mode: ShippingTaxMode;
}

export function computeShippingTaxPreview(
  cost: number,
  rate_percent: number | null | undefined,
  label: string | null,
  type_label: string | null,
  tax_is_inclusive = true,
): ShippingTaxPreview | null {
  if (!label || !type_label || rate_percent == null || !(Number(rate_percent) > 0)) return null;
  if (!Number.isFinite(cost) || cost <= 0) return null;
  const price_cents = Math.round(cost * 100);
  if (price_cents <= 0) return null;
  const price = price_cents / 100;
  // Misma llamada que `resolveShippingCharge`: fracción explícita; la cuota
  // se TRUNCA (DIAN), no se redondea hacia arriba.
  const inclusive = tax_is_inclusive !== false;
  const clearing = resolveInclusiveClearing(price, [
    {
      rate: Number(rate_percent) / 100,
      rate_basis: 'fraction',
      is_inclusive: inclusive,
    },
  ]);
  if (clearing.invalid_inputs.length > 0) return null;
  const tax_cents = Math.round(
    (clearing.rates[0]?.amount.toNumber() ?? 0) * 100,
  );
  if (!(tax_cents > 0)) return null;
  const tax = tax_cents / 100;
  if (inclusive) {
    const base_cents = price_cents - tax_cents;
    if (base_cents <= 0) return null;
    return {
      cost: price,
      base: base_cents / 100,
      tax,
      gross: price,
      label,
      type_label,
      mode: 'inclusive',
    };
  }
  return {
    cost: price,
    base: price,
    tax,
    gross: (price_cents + tax_cents) / 100,
    label,
    type_label,
    mode: 'exclusive',
  };
}

/** El selector trabaja con `number`; `null` es «Sin impuesto». */
export function toTaxCategoryId(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Fila cruda del editor de tiers (los inputs number pueden entregar texto). */
export interface DistanceTierRowInput {
  from_km: unknown;
  to_km: unknown;
  price: unknown;
}

/**
 * Parsea un campo de tier: número finito, `null` cuando está vacío y se
 * permite (`to_km` abierto), o `undefined` cuando es inválido/ausente.
 */
function toTierNumber(
  value: unknown,
  allowEmpty = false,
): number | null | undefined {
  if (value === null || value === undefined || value === '') {
    return allowEmpty ? null : undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Valida la escala de distancia: rangos crecientes, contiguos (sin huecos ni
 * traslapes), primera escala desde 0 y `to_km` abierto solo al final.
 * Pura para poder unit-testearla. Retorna el error en español o null.
 */
export function validateDistanceTiers(
  rows: DistanceTierRowInput[],
): string | null {
  if (rows.length === 0) return null;
  const tiers: DistanceTier[] = [];
  for (let i = 0; i < rows.length; i++) {
    const n = i + 1;
    const from = toTierNumber(rows[i].from_km);
    const to = toTierNumber(rows[i].to_km, true);
    const price = toTierNumber(rows[i].price);
    if (typeof from !== 'number' || from < 0) {
      return `Escala ${n}: el "desde" debe ser un número mayor o igual a 0`;
    }
    if (to === undefined || (to !== null && typeof to !== 'number')) {
      return `Escala ${n}: el "hasta" debe ser un número o quedar vacío (sin límite)`;
    }
    if (to !== null && to <= from) {
      return `Escala ${n}: el "hasta" debe ser mayor que el "desde"`;
    }
    if (typeof price !== 'number' || price < 0) {
      return `Escala ${n}: el precio debe ser un número mayor o igual a 0`;
    }
    tiers.push({ from_km: from, to_km: to, price });
  }
  const sorted = [...tiers].sort((a, b) => a.from_km - b.from_km);
  if (sorted[0].from_km !== 0) {
    return 'La primera escala debe empezar en 0 km';
  }
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (prev.to_km === null) {
      return 'Solo la última escala puede quedar sin límite';
    }
    if (curr.from_km < prev.to_km) {
      return `Las escalas se traslapan en ${curr.from_km} km`;
    }
    if (curr.from_km > prev.to_km) {
      return `Hay un hueco sin cubrir entre ${prev.to_km} y ${curr.from_km} km`;
    }
  }
  return null;
}

/** Parsea filas ya validadas a `DistanceTier[]` ordenados por `from_km`. */
export function parseDistanceTiers(
  rows: DistanceTierRowInput[],
): DistanceTier[] {
  return rows
    .map((r) => ({
      from_km: Number(r.from_km),
      to_km:
        r.to_km === null || r.to_km === undefined || r.to_km === ''
          ? null
          : Number(r.to_km),
      price: Number(r.price),
    }))
    .sort((a, b) => a.from_km - b.from_km);
}

interface DistanceTierFormControls {
  from_km: FormControl<number | null>;
  to_km: FormControl<number | null>;
  price: FormControl<number | null>;
}

@Component({
  selector: 'app-add-rate-wizard-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    StepsLineComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SettingToggleComponent,
    SelectorComponent,
    CurrencyPipe,
    ZoneModalComponent
],
  templateUrl: './add-rate-wizard-modal.component.html',
  styleUrls: ['./add-rate-wizard-modal.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AddRateWizardModalComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private shippingService = inject(ShippingMethodsService);
  private fb = inject(FormBuilder);
  private toastService = inject(ToastService);

  // ─── Inputs ───

  /** Método fijo de la tarifa. `null` ⇒ se elige entre `methods`. */
  method_id = input<number | null>(null);
  /** Métodos de la tienda, para elegir uno y saber si cobra por distancia. */
  methods = input<StoreShippingMethod[]>([]);
  /** Zona ya elegida al agregar una tarifa desde esa zona. */
  preselected_zone_id = input<number | null>(null);
  existing_zones = input<ShippingZone[]>([]);
  edit_rate = input<ShippingRate | null>(null);
  /** El editor de tiers solo se muestra si el método cobra por distancia. */
  method_distance_enabled = input<boolean>(false);

  // ─── Outputs ───

  close = output<void>();
  saved = output<void>();
  /** Se emite al editar una zona desde el wizard para que el padre recargue. */
  zones_changed = output<void>();

  // ─── State ───

  current_step = signal<number>(0);
  selected_zone_id = signal<number | null>(null);
  selected_method_id = signal<number | null>(null);
  show_zone_creation = signal<boolean>(false);
  is_saving = signal<boolean>(false);
  is_loading_zones = signal<boolean>(false);
  zones_list = signal<ShippingZone[]>([]);
  /** Zona abierta en `<app-zone-modal mode="edit">` (fuera del modal principal). */
  editing_zone = signal<ShippingZone | null>(null);

  // ─── Impuesto del envío ───

  tax_options = signal<ShippingRateTaxOptions | null>(null);
  is_loading_tax_options = signal<boolean>(false);
  tax_options_error = signal<string | null>(null);

  // ─── Steps config ───

  steps: StepsLineItem[] = [
    { label: 'Zona de envío' },
    { label: 'Configurar tarifa' },
  ];

  // ─── Rate type options ───

  rate_types: { value: string; label: string; icon: string; description: string }[] = [
    { value: 'flat', label: 'Tarifa plana', icon: 'tag', description: 'Costo fijo por envío' },
    { value: 'weight_based', label: 'Por peso', icon: 'package', description: 'Varía según el peso' },
    { value: 'price_based', label: 'Por precio', icon: 'dollar-sign', description: 'Varía según el monto' },
    { value: 'free', label: 'Gratis', icon: 'sparkles', description: 'Sin costo de envío' },
  ];

  // ─── Form ───

  rate_form = this.fb.group({
    type: ['flat' as string, Validators.required],
    base_cost: [0, [Validators.required, Validators.min(0)]],
    per_unit_cost: [null as number | null],
    min_val: [null as number | null],
    max_val: [null as number | null],
    free_shipping_threshold: [null as number | null],
    is_active: [true],
    name: [''],
    tax_category_id: [null as number | null],
    // Paso 15a — modo del impuesto: true = incluido (default), false =
    // agregado. En tarifas nuevas se preselecciona desde la categoría.
    tax_is_inclusive: [true as boolean],
    tiers: this.fb.array<FormGroup<DistanceTierFormControls>>([]),
  });

  /** Filas del editor de escala por distancia. */
  get tiersArray(): FormArray<FormGroup<DistanceTierFormControls>> {
    return this.rate_form.get('tiers') as FormArray<
      FormGroup<DistanceTierFormControls>
    >;
  }

  /** Puente zoneless del valor del formulario (los `computed` lo leen). */
  private readonly form_value = toSignal(
    this.rate_form.valueChanges.pipe(startWith(this.rate_form.getRawValue())),
    { initialValue: this.rate_form.getRawValue() },
  );

  // ─── Computed ───

  can_proceed_step1 = computed(() => this.selected_zone_id() !== null);
  is_edit_mode = computed(() => this.edit_rate() !== null);

  selected_zone = computed<ShippingZone | null>(
    () => this.zones_list().find((z) => z.id === this.selected_zone_id()) ?? null,
  );

  /** Método al que pertenece (o pertenecerá) la tarifa. */
  target_method_id = computed<number | null>(
    () => this.edit_rate()?.shipping_method_id ?? this.method_id() ?? this.selected_method_id(),
  );

  needs_method = computed(() => !this.is_edit_mode() && this.method_id() === null);

  method_options = computed<SelectorOption[]>(() =>
    this.methods().map((m) => ({
      value: m.id,
      label: m.is_active ? m.name : `${m.name} (apagado)`,
    })),
  );

  /** La escala de km solo aplica si el método cobra por distancia. */
  distance_enabled = computed(
    () =>
      this.method_distance_enabled() ||
      (this.methods().find((m) => m.id === this.target_method_id())
        ?.distance_pricing_enabled ??
        false),
  );

  /** La zona ya tiene otra tarifa de este método. */
  zoneHasMethodRate(zone: ShippingZone): boolean {
    const method_id = this.target_method_id();
    const rates = (zone as Partial<ShippingZoneWithRates>).shipping_rates ?? [];
    return rates.some(
      (r) => r.shipping_method_id === method_id && r.id !== this.edit_rate()?.id,
    );
  }

  is_free_type = computed(() => this.form_value().type === 'free');

  tax_selector_options = computed<SelectorOption[]>(() => {
    const options: SelectorOption[] = [
      // `SelectorOption.value` no admite null en su tipo, pero el <select>
      // nativo usa [ngValue] y compara por identidad: null es «Sin impuesto».
      { value: null as unknown as number, label: 'Sin impuesto' },
    ];
    const categories = this.tax_options()?.categories ?? [];
    for (const c of categories) {
      const tax_label = this.shippingService.getRateTaxLabel(c);
      const base = tax_label ? `${c.name} (${tax_label})` : c.name;
      options.push({
        value: c.id,
        label: c.eligible ? base : `${base} — ${c.reason || 'No disponible'}`,
        disabled: !c.eligible,
        description: c.eligible ? undefined : c.reason,
      });
    }
    // La tarifa en edición puede traer una categoría que ya no aparece en el
    // catálogo: se conserva visible para no perder la selección en silencio.
    const current = this.edit_rate()?.tax_category;
    if (current && !categories.some((c) => c.id === current.id)) {
      const tax_label = this.shippingService.getRateTaxLabel(current);
      options.push({
        value: current.id,
        label: tax_label ? `${current.name} (${tax_label})` : current.name,
      });
    }
    return options;
  });

  selected_tax = computed<{
    rate_percent: number | null;
    label: string | null;
    type_label: string;
    is_inclusive: boolean | null;
  } | null>(() => {
    const id = toTaxCategoryId(this.form_value().tax_category_id);
    if (id === null) return null;
    const option = this.tax_options()?.categories.find((c) => c.id === id);
    if (option) {
      return {
        rate_percent: option.rate_percent,
        label: this.shippingService.getRateTaxLabel(option),
        type_label: (option.tax_type ?? '').toUpperCase(),
        is_inclusive: option.is_inclusive ?? null,
      };
    }
    const current = this.edit_rate()?.tax_category;
    if (current && current.id === id) {
      return {
        rate_percent: current.rate_percent,
        label: this.shippingService.getRateTaxLabel(current),
        type_label: (current.tax_type ?? '').toUpperCase(),
        // La lectura de la tarifa no trae el modo de la categoría: sin pista.
        is_inclusive: null,
      };
    }
    return null;
  });

  /** Hay categoría elegida (aunque las opciones aún no carguen): se muestra el modo. */
  has_tax_category = computed(
    () => toTaxCategoryId(this.form_value().tax_category_id) !== null,
  );

  /** Modo leído del formulario (default incluido). */
  is_inclusive_mode = computed(
    () => this.form_value().tax_is_inclusive !== false,
  );

  tax_preview = computed<ShippingTaxPreview | null>(() => {
    const tax = this.selected_tax();
    if (!tax || this.is_free_type()) return null;
    return computeShippingTaxPreview(
      Number(this.form_value().base_cost),
      tax.rate_percent,
      tax.label,
      tax.type_label,
      this.form_value().tax_is_inclusive !== false,
    );
  });

  /**
   * Aviso cuando la categoría es «Adicional» en impuestos pero la tarifa está
   * en Incluido: el impuesto se descontará del precio en vez de sumarse.
   */
  tax_mode_mismatch = computed<string | null>(() => {
    const tax = this.selected_tax();
    if (!tax || this.is_free_type()) return null;
    if (tax.is_inclusive !== false) return null;
    if (!this.is_inclusive_mode()) return null;
    return 'Esta categoría es «Adicional» en impuestos, pero la tarifa está en Incluido: el impuesto se descontará del precio en vez de sumarse.';
  });

  tax_suggestion = computed(() => this.tax_options()?.suggestion?.message ?? null);
  tax_warnings = computed(() => this.tax_options()?.warnings ?? []);

  /** Error vivo de la escala (null = válida o vacía). Gratis no usa escala. */
  tiers_error = computed<string | null>(() => {
    if (!this.distance_enabled() || this.is_free_type()) return null;
    const rows = (this.form_value().tiers ??
      []) as unknown as DistanceTierRowInput[];
    return validateDistanceTiers(rows);
  });

  // ─── Dynamic labels (extracted from rates-modal) ───

  get minLabel(): string {
    const type = this.rate_form.get('type')?.value;
    if (type === 'weight_based') return 'Peso Mínimo';
    if (type === 'price_based' || type === 'free') return 'Compra Mínima';
    return 'Valor Mínimo';
  }

  get maxLabel(): string {
    const type = this.rate_form.get('type')?.value;
    if (type === 'weight_based') return 'Peso Máximo';
    if (type === 'price_based' || type === 'free') return 'Compra Máxima';
    return 'Valor Máximo';
  }

  get strategySummary(): string {
    const values = this.rate_form.value;
    const type = values.type as ShippingRateType;
    const base = values.base_cost || 0;
    const variable = values.per_unit_cost || 0;
    // `app-input` deja '' al vaciar el campo: también es «sin límite».
    const bound = (value: unknown) => (value === '' || value === undefined ? null : value);
    const min = bound(values.min_val);
    const max = bound(values.max_val);
    const free = values.free_shipping_threshold;

    let text = '';

    if (type === 'free') {
      text = 'El envío será totalmente <strong>gratuito</strong>';
    } else {
      text = `Se cobrará un costo base de <strong>$${base}</strong>`;
      // Solo «Por peso» cobra un costo variable (igual que el cotizador).
      if (type === 'weight_based' && variable > 0) {
        text += ` más <strong>$${variable}</strong> por cada kg adicional`;
      }
    }

    // «Tarifa plana» no tiene condición: el cotizador ignora mínimo y máximo.
    if (type !== 'flat' && (min !== null || max !== null)) {
      const unit = type === 'weight_based' ? 'kg' : '$';
      const minText = min !== null ? `${unit}${min}` : 'el inicio';
      const maxText = max !== null ? `${unit}${max}` : 'el infinito';
      text += `, siempre que el pedido esté entre <strong>${minText}</strong> y <strong>${maxText}</strong>`;
    }

    if (
      free !== null &&
      free !== undefined &&
      (free as unknown) !== '' &&
      !isNaN(Number(free)) &&
      Number(free) >= 0
    ) {
      text +=
        Number(free) === 0
          ? `. Además, el envío será <strong>gratis</strong>`
          : `. Además, será <strong>gratis</strong> si la compra supera los <strong>$${free}</strong>`;
    }

    if (
      this.distance_enabled() &&
      type !== 'free' &&
      this.tiersArray.length > 0 &&
      !this.tiers_error()
    ) {
      const n = this.tiersArray.length;
      text += `. Con cobro por distancia rige la escala de <strong>${n} tramo${n === 1 ? '' : 's'}</strong>`;
    }

    return text + '.';
  }

  // ─── Lifecycle ───

  ngOnInit(): void {
    this.zones_list.set(this.existing_zones());
    const preselected = this.preselected_zone_id();
    if (preselected !== null) {
      this.selected_zone_id.set(preselected);
      this.current_step.set(1);
    }
    this.loadTaxOptions();

    // Paso 15a — en tarifas NUEVAS el modo se preselecciona desde la
    // categoría (`is_inclusive`); al editar manda lo guardado y nunca se
    // toca. Sin pista (null/sin categoría) se deja lo que haya.
    this.rate_form.controls.tax_category_id.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((id) => {
        if (this.is_edit_mode()) return;
        const category = this.tax_options()?.categories.find(
          (c) => c.id === toTaxCategoryId(id),
        );
        const hint = category?.is_inclusive;
        if (typeof hint === 'boolean') {
          this.rate_form.controls.tax_is_inclusive.setValue(hint);
        }
      });

    const rate = this.edit_rate();
    if (rate) {
      this.selected_zone_id.set(rate.shipping_zone_id);
      this.rate_form.patchValue({
        type: rate.type,
        base_cost: Number(rate.base_cost),
        per_unit_cost: rate.per_unit_cost != null ? Number(rate.per_unit_cost) : null,
        min_val: rate.min_val != null ? Number(rate.min_val) : null,
        max_val: rate.max_val != null ? Number(rate.max_val) : null,
        free_shipping_threshold:
          rate.free_shipping_threshold != null
            ? Number(rate.free_shipping_threshold)
            : null,
        is_active: rate.is_active,
        name: rate.name || '',
        tax_category_id: rate.tax_category?.id ?? rate.tax_category_id ?? null,
        tax_is_inclusive: rate.tax_is_inclusive ?? true,
      });
      this.tiersArray.clear();
      for (const t of rate.distance_tiers ?? []) {
        this.tiersArray.push(this.newTierGroup(t));
      }
      this.current_step.set(1);
      // La lista del padre puede no traer la zona de la tarifa en edición.
      if (!this.zones_list().some((z) => z.id === rate.shipping_zone_id)) {
        this.reloadZones();
      }
    }
  }

  loadTaxOptions(): void {
    this.is_loading_tax_options.set(true);
    this.tax_options_error.set(null);
    this.shippingService
      .getRateTaxOptions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (options) => {
          this.tax_options.set(options);
          this.is_loading_tax_options.set(false);
        },
        error: () => {
          this.tax_options_error.set(
            'No se pudieron cargar los impuestos. Puedes guardar la tarifa sin impuesto.',
          );
          this.is_loading_tax_options.set(false);
        },
      });
  }

  // ─── Actions ───

  selectMethod(value: string | number | null): void {
    this.selected_method_id.set(value === null || value === '' ? null : Number(value));
  }

  selectZone(zoneId: number): void {
    this.selected_zone_id.set(zoneId);
  }

  goToStep(step: number): void {
    this.current_step.set(step);
  }

  selectRateType(type: string): void {
    // Tocar el tipo ya elegido no borra las condiciones de la tarifa.
    if (type === this.rate_form.controls.type.value) return;
    this.rate_form.patchValue({ type });
    if (type === 'free') {
      this.rate_form.patchValue({
        base_cost: 0,
        per_unit_cost: null,
        min_val: null,
        max_val: null,
        free_shipping_threshold: null,
      });
    }
  }

  /** Paso 15a — el comerciante elige si el impuesto va incluido o agregado. */
  selectTaxMode(inclusive: boolean): void {
    this.rate_form.patchValue({ tax_is_inclusive: inclusive });
  }

  // ─── Escala por distancia ───

  private newTierGroup(
    tier?: {
      from_km: number | null;
      to_km: number | null;
      price: number | null;
    } | null,
  ): FormGroup<DistanceTierFormControls> {
    return this.fb.group<DistanceTierFormControls>({
      from_km: new FormControl<number | null>(tier?.from_km ?? null),
      to_km: new FormControl<number | null>(tier?.to_km ?? null),
      price: new FormControl<number | null>(tier?.price ?? null),
    });
  }

  /**
   * Agrega una escala. El "desde" se prellena para mantener contigüidad: 0 si
   * es la primera, o el "hasta" de la anterior.
   */
  addTier(): void {
    let from: number | null = null;
    if (this.tiersArray.length === 0) {
      from = 0;
    } else {
      const prevTo = this.tiersArray.at(this.tiersArray.length - 1).get('to_km')
        ?.value;
      from =
        prevTo !== null && prevTo !== undefined && (prevTo as unknown) !== ''
          ? Number(prevTo)
          : null;
      if (from !== null && !Number.isFinite(from)) from = null;
    }
    this.tiersArray.push(
      this.newTierGroup({ from_km: from, to_km: null, price: null }),
    );
  }

  removeTier(index: number): void {
    this.tiersArray.removeAt(index);
  }

  /**
   * Tiers para el DTO: escala parseada si hay filas, `[]` para limpiar la
   * escala previa en edición, u omitido (precio plano intacto).
   */
  private buildTiersDto(): { distance_tiers?: DistanceTier[] | null } {
    const rows = this.tiersArray.getRawValue() as unknown as DistanceTierRowInput[];
    const parsed = parseDistanceTiers(rows);
    if (parsed.length > 0) return { distance_tiers: parsed };
    if (
      this.is_edit_mode() &&
      (this.edit_rate()?.distance_tiers?.length ?? 0) > 0
    ) {
      return { distance_tiers: [] };
    }
    return {};
  }

  readonly coverageLabel = coverageLabel;

  // ─── Editar zona desde el wizard ───

  openZoneEdit(zone: ShippingZone, event: Event): void {
    event.stopPropagation();
    for (const notice of this.zoneEditNotices(zone)) {
      this.toastService.show({ variant: 'warning', description: notice, duration: 6000 });
    }
    this.editing_zone.set(zone);
  }

  /** Avisos antes de editar una zona compartida o copiada del sistema. */
  zoneEditNotices(zone: ShippingZone): string[] {
    const notices: string[] = [];
    const usage = zone._count?.shipping_rates ?? 0;
    // Si la usan otros métodos, la ventana de zona ya dice cuáles.
    if (usage > 1 && this.zoneUsedBy(zone).length === 0) {
      notices.push(`Esta zona la usan ${usage} tarifas: los cambios aplican a todas.`);
    }
    if (zone.source_type === 'system_copy') {
      notices.push(
        'Esta zona es copia de una zona del sistema: si la sincronizas con el sistema, se sobrescribirán tus cambios.',
      );
    }
    return notices;
  }

  /** Métodos que usan la zona, si alguno no es el de esta tarifa. */
  zoneUsedBy(zone: ShippingZone): string[] {
    const rates = (zone as Partial<ShippingZoneWithRates>).shipping_rates ?? [];
    const method_id = this.target_method_id();
    return rates.some((r) => r.shipping_method_id !== method_id)
      ? zoneMethodNames({ ...zone, shipping_rates: rates })
      : [];
  }

  onZoneEdited(): void {
    this.reloadZones();
    this.zones_changed.emit();
  }

  /** Recarga las zonas conservando la zona elegida. */
  reloadZones(): void {
    this.is_loading_zones.set(true);
    this.shippingService.getStoreZonesWithRates().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (zones) => {
        this.zones_list.set(zones);
        this.is_loading_zones.set(false);
      },
      error: () => {
        this.is_loading_zones.set(false);
      },
    });
  }

  /** La zona nueva queda elegida y el padre se entera: ya existe aunque se cancele la tarifa. */
  onZoneCreated(zone: ShippingZone): void {
    this.show_zone_creation.set(false);
    this.zones_list.update((zones) => [...zones.filter((z) => z.id !== zone.id), zone]);
    this.selected_zone_id.set(zone.id);
    this.reloadZones();
    this.zones_changed.emit();
  }

  onSubmit(): void {
    // Nunca en silencio: cada motivo por el que no se guarda se dice.
    const zone_id = this.selected_zone_id();
    if (!zone_id) {
      this.current_step.set(0);
      this.toastService.show({ variant: 'error', description: 'Elige la zona de la tarifa' });
      return;
    }
    const method_id = this.target_method_id();
    if (!method_id) {
      this.toastService.show({ variant: 'error', description: 'Elige el método de envío' });
      return;
    }

    this.is_saving.set(true);

    const values = this.rate_form.value;

    const parseNullableNumber = (val: any): number | null => {
      if (val === null || val === undefined || val === '' || isNaN(Number(val))) {
        return null;
      }
      return Number(val);
    };

    // F-008/ADR-04 — 0 = envío gratis explícito (backend `>= 0`); null = sin
    // umbral; negativo = inválido con error visible (antes 0 y negativos se
    // coaccionaban a null en silencio).
    const parseThresholdOrNull = (val: any): number | null => parseNullableNumber(val);

    const freeThreshold = parseThresholdOrNull(values.free_shipping_threshold);
    if (freeThreshold !== null && freeThreshold < 0) {
      this.toastService.show({
        variant: 'error',
        description: 'El umbral de envío gratis debe ser un número mayor o igual a 0',
      });
      this.is_saving.set(false);
      return;
    }
    // Solo «Por peso» lo cobra: en los demás tipos no se guarda.
    const perUnitCost =
      values.type === 'weight_based' ? parseNullableNumber(values.per_unit_cost) : null;
    const minVal = parseNullableNumber(values.min_val);
    const maxVal = parseNullableNumber(values.max_val);
    const nameVal =
      values.name && typeof values.name === 'string' && values.name.trim().length > 0
        ? values.name.trim()
        : null;

    // F-014 — misma línea que el resto del método: parse explícito y error
    // visible si no es número. `Number(...) || 0` convertía `NaN`/`''` en 0
    // silencioso y un tipeo inválido se volvía "gratis".
    const baseCost = parseNullableNumber(values.base_cost);
    if (baseCost === null || baseCost < 0) {
      this.toastService.show({
        variant: 'error',
        description: 'El costo base debe ser un número válido mayor o igual a 0',
      });
      this.is_saving.set(false);
      return;
    }

    // Escala por distancia: rangos crecientes, sin huecos ni traslapes.
    // Gratis no cobra envío: no lleva escala (igual que el impuesto).
    const useTiers =
      this.distance_enabled() && values.type !== 'free';
    // Validación directa del FormArray (no del computed) para no depender
    // del timing del puente `form_value` en el momento del submit.
    const tiersError = useTiers
      ? validateDistanceTiers(
          this.tiersArray.getRawValue() as unknown as DistanceTierRowInput[],
        )
      : null;
    if (tiersError) {
      this.toastService.show({ variant: 'error', description: tiersError });
      this.is_saving.set(false);
      return;
    }

    const dto: CreateRateDto = {
      shipping_zone_id: zone_id,
      shipping_method_id: method_id,
      name: nameVal,
      type: (values.type as ShippingRateType) || 'flat',
      base_cost: baseCost,
      per_unit_cost: perUnitCost,
      min_val: minVal,
      max_val: maxVal,
      free_shipping_threshold: freeThreshold,
      is_active: values.is_active ?? true,
      // Gratis no cobra envío: no hay impuesto que llevar.
      tax_category_id:
        values.type === 'free' ? null : toTaxCategoryId(values.tax_category_id),
      // Paso 15a — el modo viaja siempre (sin impuesto es inerte).
      tax_is_inclusive: values.tax_is_inclusive !== false,
      // Release-853 paso 11 — pasar a `free` limpia la escala previa: se
      // envía `[]` (el backend la persiste como NULL).
      ...(useTiers
        ? this.buildTiersDto()
        : values.type === 'free'
          ? { distance_tiers: [] }
          : {}),
    };

    const obs = this.is_edit_mode()
      ? this.shippingService.updateRate(this.edit_rate()!.id, dto as UpdateRateDto)
      : this.shippingService.createRate(dto);

    obs.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.toastService.show({
          variant: 'success',
          description: this.is_edit_mode() ? 'Tarifa actualizada' : 'Tarifa creada exitosamente',
        });
        this.is_saving.set(false);
        this.saved.emit();
        this.close.emit();
      },
      error: (err: unknown) => {
        const message = err instanceof Error ? err.message : '';
        this.toastService.show({
          variant: 'error',
          description:
            message && message !== 'An unknown error occurred'
              ? `Error al guardar la tarifa: ${message}`
              : 'Error al guardar la tarifa',
        });
        this.is_saving.set(false);
      },
    });
  }
}
