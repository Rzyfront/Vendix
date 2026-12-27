/**
 * Renderiza UN campo del registro de edición masiva (QUI-567).
 *
 * Es el único sitio del módulo que traduce `BulkEditControlType` a un
 * componente compartido concreto. Se extrae del panel de cambios por una razón
 * práctica: si el `@switch` de los 8 tipos de control viviera dentro del `@for`
 * de grupos del panel, el template del panel sería ilegible y cada ajuste de un
 * control obligaría a releerlo entero.
 *
 * Casi no tiene estado propio: el `FormGroup` y el conjunto de campos
 * activados viven en la página (`ProductsBulkEditPageComponent`), que es quien
 * necesita construir el payload final. Aquí solo se pinta el control y se
 * emite el toggle de activación.
 *
 * Excepción (F-028): el mapa inclusivo SÍ vive en el `FormGroup`, dentro del
 * grupo `tax_category_action` bajo la clave `inclusive`. Los chips lo leen y
 * escriben ahí para que viaje con el valor del formulario hasta
 * `coerceBulkEditValue`; las señales locales son solo espejo de vista.
 *
 * ## Activado ≠ tiene valor
 *
 * El contrato del backend es cerrado (`forbidNonWhitelisted: true`), pero eso
 * no es lo que hace peligroso mandar un campo de más: mandar `sale_price` sin
 * que el usuario lo haya pedido cambiaría 100 productos en silencio. Por eso la
 * casilla de activación es explícita por campo y el control solo se pinta
 * cuando está activada.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  BULK_TAX_INCLUSIVE_CONTROL,
  catalogInclusiveDefault,
  normalizeTaxInclusiveMap,
  withoutTaxFromMap,
  type TaxInclusiveMap,
} from '../utils/product-tax-inclusive.util';

import {
  IconComponent,
  InputButtonsComponent,
  InputComponent,
  MultiSelectorComponent,
  SelectorComponent,
  SettingToggleComponent,
  TaxInclusiveChipComponent,
  TextareaComponent,
  type InputButtonOption,
  type MultiSelectorOption,
  type SelectorOption,
} from '../../../../../shared/components/index';
import { parseDurationAmount } from '../../../../../shared/utils/service-rules.util';
import {
  BULK_BRAND_REQUIRED_MESSAGE,
  BULK_DURATION_INVALID_MESSAGE,
  BULK_DURATION_UNIT_OPTIONS,
  BULK_CATEGORIES_REQUIRED_MESSAGE,
  BULK_RELATIVE_VALUE_REQUIRED_MESSAGE,
  BULK_ROUND_TO_INVALID_MESSAGE,
  describeBulkEditIndustryRequirement,
  findBulkEditableField,
  isMissingBulkBrand,
  isMissingBulkCategories,
  isValidOptionalRoundTo,
  isValidRelativeAdjustmentValue,
} from './bulk-editable-fields.constant';
import type { BulkEditableField } from './bulk-edit.interface';
import type { TaxCategory } from '../interfaces';
import { AccountCodeSelectComponent } from '../components/account-code-select.component';
import { SaleUnitSectionComponent } from '../components/sale-unit-section/sale-unit-section.component';
import {
  emptySaleUnitState,
  fromProduct,
  type SaleUnitFormState,
  type SaleUnitPayload,
} from '../utils/sale-unit-form.util';
import type { UnitOfMeasure } from '../../inventory/services/uom.service';
import { REVENUE_ACCOUNT_PREFIXES } from '../../../../../shared/utils/account-prefixes';

@Component({
  selector: 'app-bulk-edit-field-control',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    RouterLink,
    IconComponent,
    InputComponent,
    SelectorComponent,
    MultiSelectorComponent,
    TaxInclusiveChipComponent,
    TextareaComponent,
    SettingToggleComponent,
    InputButtonsComponent,
    AccountCodeSelectComponent,
    SaleUnitSectionComponent,
  ],
  templateUrl: './bulk-edit-field-control.component.html',
})
export class BulkEditFieldControlComponent {
  /** Prefijos PUC de ingreso (41/42 sin 4175): fuente única en `shared/utils/account-prefixes`. */
  readonly revenueAccountPrefixes = REVENUE_ACCOUNT_PREFIXES;

  readonly conversionHelp =
    'Si un producto ya tiene inventario en otra unidad del mismo tipo (gramos y kilos), sus existencias, lotes y recetas se convierten. Sin marcar, no se cambian. Los que tienen inventario por pieza no pasan a peso, volumen ni medida. La vista previa dice cuáles y por qué.';

  /** Metadatos declarativos del campo. */
  readonly field = input.required<BulkEditableField>();
  /** `FormGroup` con un control por campo, creado una sola vez por la página. */
  readonly form = input.required<FormGroup>();
  /** `true` si el usuario marcó este campo para aplicarlo. */
  readonly active = input<boolean>(false);
  /** Opciones del catálogo dinámico que corresponda (`optionsRef`). */
  readonly dynamicOptions = input<readonly SelectorOption[]>([]);
  /** Catálogo completo de unidades, para «Unidad de venta». */
  readonly uomCatalog = input<readonly UnitOfMeasure[]>([]);
  /** Por qué unidad se escribe el costo; solo lo pinta «Precio de Costo». */
  readonly costUnitHelp = input<string>('');
  /** Catálogo completo de categorías de impuestos para chips interactivos. */
  readonly taxCategories = input<readonly TaxCategory[]>([]);
  /** `true` cuando el catálogo de tarifas ya respondió (estado vacío). */
  readonly priceTiersLoaded = input<boolean>(false);
  /**
   * `true` cuando el campo del que este depende (`dependsOn`) no está activado.
   * No bloquea nada — el backend no valida la dependencia — pero se avisa para
   * que el operador no active `sale_price` creyendo que activó la oferta.
   */
  readonly dependencyPending = input<boolean>(false);

  /** IDs de impuestos actualmente seleccionados (reactivo para los chips). */
  readonly selectedTaxIds = signal<number[]>([]);
  /**
   * Espejo de vista del control `inclusive` del FormGroup (fuente de verdad).
   * `true` = incluido, `false` = adicional; sin entrada rige el catálogo.
   */
  readonly taxInclusiveMap = signal<TaxInclusiveMap>({});

  constructor() {
    // P2-5 — `priceOp` y `actionMode` siguen al FormControl vía `valueChanges`.
    effect((onCleanup) => {
      const field = this.field();
      const form = this.form();
      this.active();
      const opControl = field.adjustable
        ? form.get(['price_adjustments', field.key, 'op'])
        : null;
      const modeControl = form.get([field.key, 'mode']);
      const valueControl = field.adjustable ? form.get(field.key) : null;
      const roundToControl = field.adjustable
        ? form.get(['price_adjustments', field.key, 'round_to'])
        : null;
      const defaultMode = field.key === 'brand_action' ? 'set' : 'add';
      const brandIdControl =
        field.key === 'brand_action' ? form.get([field.key, 'id']) : null;
      const categoryIdsControl =
        field.key === 'category_action' ? form.get([field.key, 'ids']) : null;
      const durationAmountControl =
        field.control === 'duration' ? form.get([field.key, 'amount']) : null;

      untracked(() => {
        this.priceOp.set(opControl?.value ?? 'set');
        this.actionMode.set(modeControl?.value ?? defaultMode);
        this.adjustValue.set(valueControl?.value ?? null);
        this.roundToValue.set(roundToControl?.value ?? null);
        this.brandId.set(brandIdControl?.value ?? null);
        this.categoryIds.set(categoryIdsControl?.value ?? null);
        this.durationAmount.set(durationAmountControl?.value ?? null);
      });

      const opSub = opControl?.valueChanges.subscribe((next: unknown) => {
        const previous = this.priceOp();
        const op = typeof next === 'string' && next ? next : 'set';
        this.priceOp.set(op);
        // P2-4 — cambiar de familia de unidad (fijar ↔ % ↔ monto) limpia el
        // número: 15000 en «Fijar» no puede volverse 15000 %.
        if (priceOpFamily(previous) !== priceOpFamily(op)) {
          form.get(field.key)?.setValue(null);
        }
      });
      const modeSub = modeControl?.valueChanges.subscribe((next: unknown) => {
        this.actionMode.set(
          typeof next === 'string' && next ? next : defaultMode,
        );
      });
      const valueSub = valueControl?.valueChanges.subscribe((next: unknown) =>
        this.adjustValue.set(next),
      );
      const roundToSub = roundToControl?.valueChanges.subscribe(
        (next: unknown) => this.roundToValue.set(next),
      );
      const brandIdSub = brandIdControl?.valueChanges.subscribe(
        (next: unknown) => this.brandId.set(next),
      );
      const categoryIdsSub = categoryIdsControl?.valueChanges.subscribe(
        (next: unknown) => this.categoryIds.set(next),
      );
      const durationAmountSub = durationAmountControl?.valueChanges.subscribe(
        (next: unknown) => this.durationAmount.set(next),
      );
      onCleanup(() => {
        durationAmountSub?.unsubscribe();
        opSub?.unsubscribe();
        modeSub?.unsubscribe();
        valueSub?.unsubscribe();
        roundToSub?.unsubscribe();
        brandIdSub?.unsubscribe();
        categoryIdsSub?.unsubscribe();
      });
    });

    // «Unidad de venta»: se pinta desde el formulario, así sobrevive a que el
    // buscador la esconda y se vacía al desactivarla.
    effect(() => {
      const field = this.field();
      if (field.control !== 'sale-units') return;
      const active = this.active();
      const catalog = this.uomCatalog();
      const value = this.form().get(field.key)?.value as SaleUnitPayload | null;
      untracked(() => {
        this.saleUnitUnset.set(!active || !value);
        this.saleUnitState.set(
          active ? fromProduct(value, catalog) : emptySaleUnitState(),
        );
      });
    });

    effect(() => {
      if (this.active() && this.field().key === 'tax_category_action') {
        const group = this.form().get(this.field().key) as FormGroup | null;
        const current = group?.get('ids')?.value;
        if (Array.isArray(current)) {
          untracked(() => this.selectedTaxIds.set(current.map(Number)));
        }
        // F-028: el control `inclusive` se crea aquí (el builder de la página
        // aún no lo conoce) y la señal se re-siembra desde él: al reactivar
        // el campo tras un reset, lo stale se descarta solo.
        const inclusive = this.ensureInclusiveControl(group);
        if (inclusive) {
          untracked(() =>
            this.taxInclusiveMap.set(
              normalizeTaxInclusiveMap(inclusive.value),
            ),
          );
        }
      }
    });
  }

  /**
   * Devuelve el control `inclusive` del grupo de la acción de impuestos,
   * creándolo si la página aún no lo declaró. Fuente de verdad del mapa:
   * todo toggle de chip escribe aquí para que el valor viaje con el
   * formulario hasta `coerceBulkEditValue` (vía `coerceBulkTaxAction`).
   */
  private ensureInclusiveControl(
    group: FormGroup | null,
  ): FormControl<TaxInclusiveMap | null> | null {
    if (!group) return null;
    let control = group.get(
      BULK_TAX_INCLUSIVE_CONTROL,
    ) as FormControl<TaxInclusiveMap | null> | null;
    if (!control) {
      control = new FormControl<TaxInclusiveMap | null>({});
      group.addControl(BULK_TAX_INCLUSIVE_CONTROL, control);
    }
    return control;
  }

  /** Escribe el mapa en el FormGroup (y espejea la señal de vista). */
  private writeInclusiveMap(next: TaxInclusiveMap): void {
    this.taxInclusiveMap.set(next);
    const group = this.form().get(this.field().key) as FormGroup | null;
    this.ensureInclusiveControl(group)?.setValue(next);
  }

  /** El usuario activó o desactivó el campo. */
  readonly activeChange = output<boolean>();

  /**
   * Opciones a pintar: estáticas del registro o del catálogo dinámico.
   *
   * Se copian a un arreglo mutable porque `app-selector` declara
   * `input<SelectorOption[]>` y un `readonly T[]` no es asignable a `T[]`; el
   * registro es `as const`, así que la copia es obligatoria, no cosmética.
   */
  readonly options = computed<SelectorOption[]>(() => {
    const field = this.field();
    if (field.optionsRef) {
      return [...this.dynamicOptions()];
    }
    return [...((field.options ?? []) as readonly SelectorOption[])];
  });

  /** `app-input-buttons` exige `value: string`, no `string | number`. */
  readonly buttonOptions = computed<InputButtonOption[]>(() =>
    this.options().map((option) => ({
      value: String(option.value),
      label: option.label,
    })),
  );

  /** Modos de operación para edición masiva de impuestos. */
  readonly taxActionModeOptions: InputButtonOption[] = [
    { value: 'add', label: 'Añadir' },
    { value: 'remove', label: 'Quitar' },
    { value: 'replace', label: 'Reemplazar' },
  ];

  /** Opciones de impuestos formateadas para `app-multi-selector`. */
  readonly multiSelectorTaxOptions = computed<MultiSelectorOption[]>(() =>
    this.options().map((option) => ({
      value: option.value,
      label: option.label,
    })),
  );

  /** Chips de impuestos seleccionados con estado de inclusión y botón de remoción rápida. */
  readonly selectedTaxChips = computed(() => {
    const ids = this.selectedTaxIds();
    const allTaxes = this.taxCategories();
    const map = this.taxInclusiveMap();

    return ids
      .map((id) => allTaxes.find((t) => t.id === id))
      .filter((t): t is TaxCategory => !!t)
      .map((tax) => {
        const rawRate = tax.rate ?? tax.tax_rates?.[0]?.rate ?? 0;
        const rate = parseFloat(String(rawRate));
        const finalRate = isNaN(rate) ? 0 : rate > 1 ? rate : rate * 100;
        const isInclusive =
          map[tax.id] !== undefined
            ? map[tax.id]
            : catalogInclusiveDefault(tax);

        return {
          id: tax.id,
          name: tax.name,
          rate: Math.round(finalRate * 100) / 100,
          inclusive: isInclusive,
          hint: isInclusive
            ? 'Impuesto configurado como incluido en el precio unitario.'
            : 'Impuesto configurado como adicional sobre el subtotal.',
        };
      });
  });

  onTaxIdsChange(values: (string | number)[]): void {
    const next = values.map(Number);
    this.selectedTaxIds.set(next);
    // F-032: el mapa vive acotado a la selección; desmarcar poda la entrada
    // (re-marcar vuelve al default del catálogo, no a un valor resucitado).
    const allowed = new Set(next);
    const pruned: TaxInclusiveMap = {};
    for (const [key, value] of Object.entries(this.taxInclusiveMap())) {
      const id = Number(key);
      if (allowed.has(id)) pruned[id] = value;
    }
    this.writeInclusiveMap(pruned);
  }

  setTaxInclusive(taxId: number, isInclusive: boolean): void {
    this.writeInclusiveMap({ ...this.taxInclusiveMap(), [taxId]: isInclusive });
  }

  removeTaxId(id: number): void {
    const next = this.selectedTaxIds().filter((val) => val !== id);
    this.selectedTaxIds.set(next);
    const group = this.form().get(this.field().key) as FormGroup | null;
    const idsCtrl = group?.get('ids');
    if (idsCtrl) {
      idsCtrl.setValue(next);
      idsCtrl.markAsDirty();
    }
    // F-032: quitar el impuesto borra también su entrada del mapa.
    this.writeInclusiveMap(withoutTaxFromMap(this.taxInclusiveMap(), id));
  }

  /** Modos de la marca (QUI-753). */
  readonly brandModeOptions: InputButtonOption[] = [
    { value: 'set', label: 'Asignar marca' },
    { value: 'clear', label: 'Quitar marca' },
  ];

  /**
   * Operaciones de un precio ajustable (QUI-754). «Fijar» es el comportamiento
   * de siempre. En el margen, que ya es un porcentaje, el monto son puntos.
   */
  readonly priceOpOptions = computed<InputButtonOption[]>(() => {
    const unit = this.field().key === 'profit_margin' ? 'puntos' : 'monto';
    return [
      { value: 'set', label: 'Fijar' },
      { value: 'increase_pct', label: 'Subir %' },
      { value: 'decrease_pct', label: 'Bajar %' },
      { value: 'increase_amount', label: `Subir ${unit}` },
      { value: 'decrease_amount', label: `Bajar ${unit}` },
    ];
  });

  /** Grupo `{ op, round_to }` del precio ajustable dentro del formulario. */
  readonly adjustmentGroup = computed<FormGroup | null>(() =>
    this.field().adjustable
      ? ((this.form().get(['price_adjustments', this.field().key]) as FormGroup | null) ??
        null)
      : null,
  );

  /**
   * Operación actual del precio ajustable (`set` = «Fijar»). Señal (zoneless +
   * OnPush): se alimenta de `valueChanges`, así que también refleja cambios
   * programáticos (`reset`, `setValue`).
   */
  readonly priceOp = signal<string>('set');

  readonly priceOpIsPercent = computed(
    () => priceOpFamily(this.priceOp()) === 'percent',
  );

  /** QUI-1122 — opciones de unidad de la duración (minutos, horas, días). */
  readonly durationUnitOptions: SelectorOption[] = BULK_DURATION_UNIT_OPTIONS.map(
    (option) => ({ value: option.value as string, label: option.label }),
  );

  /** QUI-1122 — espejo del número de la duración (texto crudo, alimentado por `valueChanges`). */
  readonly durationAmount = signal<unknown>(null);

  /** QUI-1122 — «1,5», 0 o negativos: mismo mensaje que el formulario individual. */
  readonly durationError = computed<string>(() => {
    const raw = this.durationAmount();
    if (!this.active() || raw === null || raw === undefined || String(raw).trim() === '') {
      return '';
    }
    return parseDurationAmount(raw) === null ? BULK_DURATION_INVALID_MESSAGE : '';
  });

  /** Espejo del número del precio ajustable (alimentado por `valueChanges`). */
  readonly adjustValue = signal<unknown>(null);

  /**
   * QUI-754 — con operación relativa, un valor vacío, 0 o negativo no viaja:
   * se avisa aquí y la página bloquea la aplicación.
   */
  readonly relativeValueError = computed<string | null>(() =>
    this.active() &&
    this.priceOp() !== 'set' &&
    !isValidRelativeAdjustmentValue(this.adjustValue())
      ? BULK_RELATIVE_VALUE_REQUIRED_MESSAGE
      : null,
  );

  /** Espejo del redondeo opcional del ajuste (alimentado por `valueChanges`). */
  readonly roundToValue = signal<unknown>(null);

  /**
   * QUI-754 (review r5 P3-1) — un redondeo escrito pero inválido (0, negativo
   * o < 0,01) se avisa bajo el campo; la página bloquea la aplicación.
   */
  readonly roundToError = computed<string | null>(() =>
    this.active() &&
    this.priceOp() !== 'set' &&
    !isValidOptionalRoundTo(this.roundToValue())
      ? BULK_ROUND_TO_INVALID_MESSAGE
      : null,
  );

  /** Espejo de la marca elegida (alimentado por `valueChanges`). */
  readonly brandId = signal<unknown>(null);

  /**
   * QUI-753 (review r6 P3-4) — «Asignar» activo sin marca elegida: se avisa
   * bajo el selector y la página bloquea la aplicación.
   */
  readonly brandRequiredError = computed<string | null>(() =>
    this.active() &&
    this.field().key === 'brand_action' &&
    isMissingBulkBrand({ mode: this.actionMode(), id: this.brandId() })
      ? BULK_BRAND_REQUIRED_MESSAGE
      : null,
  );

  /** Espejo de las categorías elegidas (alimentado por `valueChanges`). */
  readonly categoryIds = signal<unknown>(null);

  /**
   * QUI-753 (review r7 P3-2) — «Categorías» activo sin ninguna categoría
   * elegida: se avisa bajo el selector y la página bloquea la aplicación.
   */
  readonly categoriesRequiredError = computed<string | null>(() =>
    this.active() &&
    this.field().key === 'category_action' &&
    isMissingBulkCategories({ ids: this.categoryIds() })
      ? BULK_CATEGORIES_REQUIRED_MESSAGE
      : null,
  );

  /**
   * Modo actual de la acción relacional del campo (impuestos, tarifas,
   * categorías: add/remove/replace; marca: set/clear).
   */
  readonly actionMode = signal<string>('add');

  /** Etiqueta de la industria/capacidad que exige el campo (badge de motivo). */
  readonly industryRequirement = computed<string | null>(() =>
    describeBulkEditIndustryRequirement(this.field()),
  );

  /** Nombre del campo del que depende, ya humanizado para el aviso. */
  readonly dependsOnLabel = computed<string>(() => {
    const key = this.field().dependsOn;
    return key ? (findBulkEditableField(key)?.label ?? key) : '';
  });

  /** Estado de «Unidad de venta»; el valor que viaja vive en el formulario. */
  readonly saleUnitState = signal<SaleUnitFormState>(emptySaleUnitState());
  /** `true` hasta que la persona elige una unidad: activar no elige «Pieza». */
  readonly saleUnitUnset = signal(true);

  onSaleUnitCommitted(payload: SaleUnitPayload): void {
    this.form().get(this.field().key)?.setValue(payload);
    this.saleUnitUnset.set(false);
  }

  onToggleActive(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    this.activeChange.emit(Boolean(target?.checked));
  }
}

/** Familia de unidad de la operación de precio: valor fijo, % o monto. */
export function priceOpFamily(op: string): 'set' | 'percent' | 'amount' {
  if (op === 'increase_pct' || op === 'decrease_pct') return 'percent';
  if (op === 'increase_amount' || op === 'decrease_amount') return 'amount';
  return 'set';
}
