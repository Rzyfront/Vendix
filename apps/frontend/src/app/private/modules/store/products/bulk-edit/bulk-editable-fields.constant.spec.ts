import { HttpClient, provideHttpClient } from '@angular/common/http';
import { EMPTY } from 'rxjs';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import {
  BULK_APPLY_SESSION_ENDED_MESSAGE,
  BULK_APPLY_UNCONFIRMED_MESSAGE,
  ProductsBulkEditService,
  buildApplyFallback,
  mergeApplyResults,
} from './products-bulk-edit.service';
import {
  findBulkEditableField,
  getVisibleBulkEditGroups,
  lockTaxField,
  TAX_FIELD_LOCKED_REASON,
} from './bulk-editable-fields.constant';
import {
  buildChangesForm,
  clearRelativeAdjustmentValues,
  coerceBulkEditValue,
  countChangedConfigurations,
  extractPriceAdjustments,
  extractServiceDuration,
  findInvalidPriceAdjustments,
  findInvalidRoundTo,
  hasMissingBulkBrand,
  hasInvalidBulkDuration,
  hasMissingBulkCategories,
} from './products-bulk-edit-page.component';
import { describeBulkFailure } from './bulk-confirm-modal.component';
import {
  BulkEditFieldControlComponent,
  priceOpFamily,
} from './bulk-edit-field-control.component';
import { BulkChangesPanelComponent } from './bulk-changes-panel.component';
import {
  getBulkEditCatalogGroups,
  isMissingBulkBrand,
  isMissingBulkCategories,
  isValidOptionalRoundTo,
  isValidRelativeAdjustmentValue,
} from './bulk-editable-fields.constant';
import type { BulkEditableField } from './bulk-edit.interface';
import {
  KDS_DEFAULT_OPTION_VALUE,
  type BulkEditFieldContext,
} from './bulk-edit.interface';

function keysOf(
  ctx: Omit<BulkEditFieldContext, 'kitchenMode'> & Partial<BulkEditFieldContext>,
  groupKey?: string,
): string[] {
  return getVisibleBulkEditGroups({ kitchenMode: 'hybrid', ...ctx })
    .filter((group) => !groupKey || group.key === groupKey)
    .flatMap((group) => group.fields.map((field) => field.key as string));
}

describe('bulk-editable-fields registry (QUI-752)', () => {
  it('prepared + restaurant incluye kds_id', () => {
    const keys = keysOf({
      targetType: 'prepared',
      industries: ['restaurant'],
    });
    expect(keys).toContain('kds_id');
  });

  it('physical y prepared (QUI-1278 punto 15) + restaurant incluyen kds_id y kds_delivery; service no', () => {
    const physical = keysOf({ targetType: 'physical', industries: ['restaurant'] });
    expect(physical).toContain('kds_id');
    expect(physical).toContain('kds_delivery');
    expect(physical).toContain('paper_delivery');
    const prepared = keysOf({ targetType: 'prepared', industries: ['restaurant'] });
    expect(prepared).toContain('kds_delivery');
    const service = keysOf({ targetType: 'service', industries: ['restaurant'] });
    expect(service).not.toContain('kds_delivery');
    const retail = keysOf({ targetType: 'physical', industries: ['retail'] });
    expect(retail).not.toContain('kds_delivery');
    expect(retail).not.toContain('paper_delivery');
  });

  it('QUI-1518: Física solo ofrece la comanda, Virtual solo el KDS, Híbrida las dos', () => {
    const offered = { physical: ['paper_delivery'], virtual: ['kds_delivery'], hybrid: ['kds_delivery', 'paper_delivery'] };
    for (const kitchenMode of ['physical', 'virtual', 'hybrid'] as const) {
      const ctx = { targetType: 'physical' as const, industries: ['restaurant'], kitchenMode };
      const delivery = (keys: string[]) => keys.filter((key) => key.endsWith('_delivery')).sort();
      expect(delivery(keysOf(ctx))).withContext(kitchenMode).toEqual(offered[kitchenMode]);
      // Lo que pinta la página: tampoco deshabilitada con motivo.
      const shown = getBulkEditCatalogGroups(ctx).flatMap((group) => group.fields.map((field) => field.key as string));
      expect(delivery(shown)).withContext(kitchenMode).toEqual(offered[kitchenMode]);
    }
  });

  it('prepared sin industria restaurant no incluye kds_id', () => {
    const keys = keysOf({ targetType: 'prepared', industries: ['retail'] });
    expect(keys).not.toContain('kds_id');
  });

  it('service incluye buffer_minutes e is_eligible_for_home_service y no offer_loose_unit', () => {
    const keys = keysOf({ targetType: 'service', industries: ['retail'] });
    expect(keys).toContain('buffer_minutes');
    expect(keys).toContain('is_eligible_for_home_service');
    expect(keys).not.toContain('offer_loose_unit');
  });

  it('physical incluye offer_loose_unit', () => {
    const keys = keysOf({ targetType: 'physical', industries: ['retail'] });
    expect(keys).toContain('offer_loose_unit');
  });

  it('el grupo replenishment contiene los 4 umbrales', () => {
    const keys = keysOf(
      { targetType: 'physical', industries: ['retail'] },
      'replenishment',
    );
    expect(keys).toEqual([
      'min_stock_level',
      'max_stock_level',
      'reorder_point',
      'reorder_quantity',
    ]);
  });

  it('replenishment en servicio contiene solo min_stock_level', () => {
    expect(
      keysOf({ targetType: 'service', industries: ['retail'] }, 'replenishment'),
    ).toEqual(['min_stock_level']);
  });

  it('account_code vive en el grupo accounting para cualquier tipo', () => {
    for (const targetType of ['physical', 'service', 'prepared'] as const) {
      expect(
        keysOf({ targetType, industries: ['restaurant', 'service'] }, 'accounting'),
      ).toEqual(['account_code']);
    }
  });

  describe('coerceBulkEditValue', () => {
    const field = (key: Parameters<typeof findBulkEditableField>[0]) =>
      findBulkEditableField(key)!;

    it('deja pasar null en umbrales vacíos', () => {
      for (const key of [
        'min_stock_level',
        'max_stock_level',
        'reorder_point',
        'reorder_quantity',
      ] as const) {
        expect(coerceBulkEditValue(field(key), '')).toBeNull();
        expect(coerceBulkEditValue(field(key), 5)).toBe(5);
      }
    });

    it('kds_id: sentinela → null, id → número, vacío → omitido', () => {
      expect(
        coerceBulkEditValue(field('kds_id'), KDS_DEFAULT_OPTION_VALUE),
      ).toBeNull();
      expect(coerceBulkEditValue(field('kds_id'), '7')).toBe(7);
      expect(coerceBulkEditValue(field('kds_id'), null)).toBeUndefined();
    });

    it('kds_delivery y paper_delivery: inherit → null, yes → true, no → false', () => {
      for (const key of ['kds_delivery', 'paper_delivery'] as const) {
        expect(coerceBulkEditValue(field(key), 'inherit')).withContext(key).toBeNull();
        expect(coerceBulkEditValue(field(key), 'yes')).withContext(key).toBe(true);
        expect(coerceBulkEditValue(field(key), 'no')).withContext(key).toBe(false);
        expect(coerceBulkEditValue(field(key), null)).withContext(key).toBeUndefined();
      }
    });

    it('account_code: vacío → null, código → string', () => {
      expect(coerceBulkEditValue(field('account_code'), '')).toBeNull();
      expect(coerceBulkEditValue(field('account_code'), null)).toBeNull();
      expect(coerceBulkEditValue(field('account_code'), '413550')).toBe('413550');
    });

    it('tax_category_action: envía el flag incluido marcado en el chip', () => {
      expect(
        coerceBulkEditValue(field('tax_category_action'), {
          mode: 'replace',
          ids: [19],
          inclusive: { 19: true },
        }),
      ).toEqual({ mode: 'replace', ids: [19], tax_inclusive_map: { '19': true } });
    });

    it('price_tier_action: { mode, ids } → payload sin duplicados ni basura', () => {
      expect(
        coerceBulkEditValue(field('price_tier_action'), {
          mode: 'add',
          ids: ['7', 7, 8, 0, 'x'],
        }),
      ).toEqual({ mode: 'add', ids: [7, 8] });
      expect(
        coerceBulkEditValue(field('price_tier_action'), {
          mode: 'remove',
          ids: [3],
        }),
      ).toEqual({ mode: 'remove', ids: [3] });
    });

    it('price_tier_action: sin tarifas o con modo inválido no se envía', () => {
      expect(
        coerceBulkEditValue(field('price_tier_action'), { mode: 'replace', ids: [] }),
      ).toBeUndefined();
      expect(
        coerceBulkEditValue(field('price_tier_action'), { mode: 'merge', ids: [1] }),
      ).toBeUndefined();
    });
  });

  it('la sección price_tiers ofrece el selector de tarifas junto al interruptor', () => {
    const keys = keysOf({ targetType: 'physical', industries: ['retail'] }, 'price_tiers');
    expect(keys).toEqual(['has_multiple_price_tiers', 'price_tier_action']);
    expect(findBulkEditableField('price_tier_action')?.control).toBe('price-tier-action');
  });
});

describe('QUI-753 — categorías y marca', () => {
  const field = (key: Parameters<typeof findBulkEditableField>[0]) =>
    findBulkEditableField(key)!;

  it('el grupo classification ofrece categorías y marca para cualquier tipo', () => {
    for (const targetType of ['physical', 'service', 'prepared'] as const) {
      expect(
        keysOf({ targetType, industries: ['restaurant', 'service'] }, 'classification'),
      ).toEqual(['category_action', 'brand_action']);
    }
  });

  it('category_action: modo explícito y ids limpios; sin ids no se envía', () => {
    expect(
      coerceBulkEditValue(field('category_action'), {
        mode: 'replace',
        ids: ['3', 3, 4],
      }),
    ).toEqual({ mode: 'replace', ids: [3, 4] });
    expect(
      coerceBulkEditValue(field('category_action'), { mode: 'add', ids: [] }),
    ).toBeUndefined();
  });

  it('brand_action: set exige marca; clear viaja sin id', () => {
    expect(
      coerceBulkEditValue(field('brand_action'), { mode: 'set', id: '8' }),
    ).toEqual({ mode: 'set', id: 8 });
    expect(
      coerceBulkEditValue(field('brand_action'), { mode: 'set', id: null }),
    ).toBeUndefined();
    expect(
      coerceBulkEditValue(field('brand_action'), { mode: 'clear', id: 8 }),
    ).toEqual({ mode: 'clear' });
  });
});

// Review #1482 r6 P3-4: «Asignar marca» sin marca no se omite en silencio.
describe('QUI-753 — «Asignar marca» sin marca elegida', () => {
  it('isMissingBulkBrand: «Asignar» exige una marca válida; «Quitar» no', () => {
    expect(isMissingBulkBrand({ mode: 'set', id: null })).toBeTrue();
    expect(isMissingBulkBrand({ mode: 'set', id: '' })).toBeTrue();
    expect(isMissingBulkBrand({ mode: 'set', id: 0 })).toBeTrue();
    expect(isMissingBulkBrand({ mode: 'set', id: 7 })).toBeFalse();
    expect(isMissingBulkBrand({ mode: 'set', id: '7' })).toBeFalse();
    expect(isMissingBulkBrand({ mode: 'clear', id: null })).toBeFalse();
  });

  it('hasMissingBulkBrand solo bloquea con «Marca» activa y disponible', () => {
    const form = { brand_action: { mode: 'set', id: null }, is_sellable: false };
    const all = new Set(['brand_action', 'is_sellable']);
    expect(hasMissingBulkBrand(all, all, form)).toBeTrue();
    expect(hasMissingBulkBrand(new Set(['is_sellable']), all, form)).toBeFalse();
    expect(
      hasMissingBulkBrand(all, new Set(['is_sellable']), form),
    ).toBeFalse();
    expect(
      hasMissingBulkBrand(all, all, {
        ...form,
        brand_action: { mode: 'set', id: 3 },
      }),
    ).toBeFalse();
  });

  it('el control avisa «Elige una marca» bajo el selector hasta elegir una', () => {
    const form = buildChangesForm();
    TestBed.configureTestingModule({ imports: [BulkEditFieldControlComponent] });
    TestBed.overrideComponent(BulkEditFieldControlComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(BulkEditFieldControlComponent);
    fixture.componentRef.setInput(
      'field',
      findBulkEditableField('brand_action') as BulkEditableField,
    );
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    const component = fixture.componentInstance;

    expect(component.brandRequiredError()).toBe('Elige una marca');
    form.get(['brand_action', 'id'])!.setValue(5);
    expect(component.brandRequiredError()).toBeNull();
    form.get(['brand_action', 'id'])!.setValue(null);
    form.get(['brand_action', 'mode'])!.setValue('clear');
    expect(component.brandRequiredError()).toBeNull();
    form.get(['brand_action', 'mode'])!.setValue('set');
    fixture.componentRef.setInput('active', false);
    fixture.detectChanges();
    expect(component.brandRequiredError()).toBeNull();
    fixture.destroy();
  });
});

// Review #1482 r7 P3-2: «Categorías» activo sin categorías no se omite en silencio.
describe('QUI-753 — «Categorías» sin ninguna categoría elegida', () => {
  it('isMissingBulkCategories: los tres modos exigen al menos una categoría válida', () => {
    for (const mode of ['add', 'remove', 'replace']) {
      expect(isMissingBulkCategories({ mode, ids: [] })).toBeTrue();
      expect(isMissingBulkCategories({ mode, ids: [0, null, ''] })).toBeTrue();
      expect(isMissingBulkCategories({ mode, ids: [4] })).toBeFalse();
      expect(isMissingBulkCategories({ mode, ids: ['4'] })).toBeFalse();
    }
    expect(isMissingBulkCategories(null)).toBeTrue();
  });

  it('hasMissingBulkCategories solo bloquea con «Categorías» activa y disponible', () => {
    const form = { category_action: { mode: 'replace', ids: [] }, is_sellable: false };
    const all = new Set(['category_action', 'is_sellable']);
    expect(hasMissingBulkCategories(all, all, form)).toBeTrue();
    expect(hasMissingBulkCategories(new Set(['is_sellable']), all, form)).toBeFalse();
    expect(
      hasMissingBulkCategories(all, new Set(['is_sellable']), form),
    ).toBeFalse();
    expect(
      hasMissingBulkCategories(all, all, {
        ...form,
        category_action: { mode: 'replace', ids: [2] },
      }),
    ).toBeFalse();
  });

  it('el control avisa «Elige al menos una categoría» bajo el selector hasta elegir una', () => {
    const form = buildChangesForm();
    TestBed.configureTestingModule({ imports: [BulkEditFieldControlComponent] });
    TestBed.overrideComponent(BulkEditFieldControlComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(BulkEditFieldControlComponent);
    fixture.componentRef.setInput(
      'field',
      findBulkEditableField('category_action') as BulkEditableField,
    );
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    const component = fixture.componentInstance;

    expect(component.categoriesRequiredError()).toBe(
      'Elige al menos una categoría',
    );
    form.get(['category_action', 'ids'])!.setValue([3]);
    expect(component.categoriesRequiredError()).toBeNull();
    form.get(['category_action', 'ids'])!.setValue([]);
    expect(component.categoriesRequiredError()).toBe(
      'Elige al menos una categoría',
    );
    fixture.componentRef.setInput('active', false);
    fixture.detectChanges();
    expect(component.categoriesRequiredError()).toBeNull();
    fixture.destroy();
  });
});

describe('QUI-754 — extractPriceAdjustments', () => {
  const ops = (over: Record<string, unknown> = {}) => ({
    base_price: { op: 'set', round_to: null },
    cost_price: { op: 'set', round_to: null },
    sale_price: { op: 'set', round_to: null },
    profit_margin: { op: 'set', round_to: null },
    ...over,
  });

  it('«Fijar» deja el valor absoluto tal cual (sin regresión)', () => {
    const payload: Record<string, unknown> = { base_price: 1500 };
    extractPriceAdjustments(payload, ops());
    expect(payload).toEqual({ base_price: 1500 });
  });

  it('una operación relativa viaja como instrucción, nunca como resultado', () => {
    const payload: Record<string, unknown> = { base_price: 8, cost_price: 900 };
    extractPriceAdjustments(
      payload,
      ops({ base_price: { op: 'increase_pct', round_to: 100 } }),
    );
    expect(payload).toEqual({
      cost_price: 900,
      price_adjustments: {
        base_price: { op: 'increase_pct', value: 8, round_to: 100 },
      },
    });
  });

  it('valor vacío o cero con operación relativa no se envía', () => {
    const payload: Record<string, unknown> = { sale_price: 0 };
    extractPriceAdjustments(
      payload,
      ops({ sale_price: { op: 'decrease_amount', round_to: null } }),
    );
    expect(payload).toEqual({});
  });

  it('el registro marca como ajustables exactamente los cuatro precios', () => {
    for (const key of ['base_price', 'cost_price', 'sale_price', 'profit_margin'] as const) {
      expect(findBulkEditableField(key)?.adjustable).toBe(true);
    }
    expect(findBulkEditableField('weight')?.adjustable).toBeUndefined();
  });
});

// Regresiones de la review del PR #1482.
describe('QUI-754 — redondeo antes de validar (f)', () => {
  const ops = (over: Record<string, unknown> = {}) => ({
    base_price: { op: 'increase_pct', round_to: null },
    ...over,
  });

  it('un valor que redondea a 0 (0,004) no viaja', () => {
    const payload: Record<string, unknown> = { base_price: 0.004 };
    extractPriceAdjustments(payload, ops());
    expect(payload).toEqual({});
  });

  it('un redondeo que redondea a 0 (0,004) no viaja; el ajuste sí', () => {
    const payload: Record<string, unknown> = { base_price: 10 };
    extractPriceAdjustments(
      payload,
      ops({ base_price: { op: 'increase_pct', round_to: 0.004 } }),
    );
    expect(payload).toEqual({
      price_adjustments: { base_price: { op: 'increase_pct', value: 10 } },
    });
  });

  it('0,005 redondea a 0,01 y sí viaja', () => {
    const payload: Record<string, unknown> = { base_price: 0.005 };
    extractPriceAdjustments(payload, ops());
    expect(payload).toEqual({
      price_adjustments: { base_price: { op: 'increase_pct', value: 0.01 } },
    });
  });
});

describe('QUI-754 — contador del encabezado', () => {
  it('cada precio ajustado cuenta como una configuración', () => {
    expect(
      countChangedConfigurations({
        state: 'active',
        price_adjustments: {
          base_price: { op: 'increase_pct', value: 5 },
          cost_price: { op: 'decrease_amount', value: 100 },
        },
      }),
    ).toBe(3);
    expect(countChangedConfigurations({})).toBe(0);
  });
});

describe('QUI-754 — familia de la operación de precio', () => {
  it('fijar, % y monto son familias distintas; subir y bajar comparten', () => {
    expect(priceOpFamily('set')).toBe('set');
    expect(priceOpFamily('increase_pct')).toBe(priceOpFamily('decrease_pct'));
    expect(priceOpFamily('increase_amount')).toBe('amount');
    expect(priceOpFamily('increase_pct')).not.toBe(priceOpFamily('increase_amount'));
  });
});

// Review #1482 r3 P3-4 — comportamiento real del componente (sin plantilla:
// solo el efecto que sigue a los FormControl).
describe('QUI-754 — control de precio ajustable', () => {
  function mount(form = buildChangesForm()) {
    TestBed.configureTestingModule({ imports: [BulkEditFieldControlComponent] });
    TestBed.overrideComponent(BulkEditFieldControlComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(BulkEditFieldControlComponent);
    fixture.componentRef.setInput(
      'field',
      findBulkEditableField('base_price') as BulkEditableField,
    );
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    return { fixture, form };
  }

  it('al cambiar entre fijar, % y monto el número escrito se borra', () => {
    const { fixture, form } = mount();
    const value = form.get('base_price')!;
    const op = form.get(['price_adjustments', 'base_price', 'op'])!;

    value.setValue(15000);
    op.setValue('increase_pct');
    expect(value.value).toBeNull();

    value.setValue(10);
    op.setValue('decrease_pct'); // misma familia: se conserva
    expect(value.value).toBe(10);

    op.setValue('increase_amount');
    expect(value.value).toBeNull();

    value.setValue(500);
    op.setValue('set');
    expect(value.value).toBeNull();
    fixture.destroy();
  });

  it('avisa «Escribe un valor mayor que 0» con operación relativa sin valor válido', () => {
    const { fixture, form } = mount();
    const component = fixture.componentInstance;
    form.get(['price_adjustments', 'base_price', 'op'])!.setValue('increase_pct');
    expect(component.relativeValueError()).toBe('Escribe un valor mayor que 0');
    form.get('base_price')!.setValue(-5);
    expect(component.relativeValueError()).toBe('Escribe un valor mayor que 0');
    form.get('base_price')!.setValue(8);
    expect(component.relativeValueError()).toBeNull();
    form.get(['price_adjustments', 'base_price', 'op'])!.setValue('set');
    expect(component.relativeValueError()).toBeNull();
    fixture.destroy();
  });

  // Review #1482 r5 P3-1: un redondeo inválido no se descarta en silencio.
  it('avisa bajo el redondeo cuando es 0 o negativo, y no con vacío o válido', () => {
    const { fixture, form } = mount();
    const component = fixture.componentInstance;
    const roundTo = form.get(['price_adjustments', 'base_price', 'round_to'])!;
    form.get(['price_adjustments', 'base_price', 'op'])!.setValue('increase_pct');
    form.get('base_price')!.setValue(10);
    expect(component.roundToError()).toBeNull();

    roundTo.setValue(-100);
    expect(component.roundToError()).toBe(
      'El redondeo debe ser mayor que 0 o quedar vacío',
    );
    roundTo.setValue(0);
    expect(component.roundToError()).toBe(
      'El redondeo debe ser mayor que 0 o quedar vacío',
    );
    roundTo.setValue(100);
    expect(component.roundToError()).toBeNull();
    roundTo.setValue(null);
    expect(component.roundToError()).toBeNull();

    roundTo.setValue(-1);
    form.get(['price_adjustments', 'base_price', 'op'])!.setValue('set');
    expect(component.roundToError()).toBeNull();
    fixture.destroy();
  });

  it('desactivar el precio en el panel lo devuelve a «Fijar» y borra el número', () => {
    const form = buildChangesForm();
    TestBed.configureTestingModule({ imports: [BulkChangesPanelComponent] });
    TestBed.overrideComponent(BulkChangesPanelComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(BulkChangesPanelComponent);
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('activeFields', new Set(['base_price']));
    fixture.detectChanges();

    form.get(['price_adjustments', 'base_price'])!.setValue({
      op: 'increase_pct',
      round_to: 100,
    });
    form.get('base_price')!.setValue(10);

    fixture.componentInstance.onFieldActiveChange('base_price', false);

    expect(form.get(['price_adjustments', 'base_price'])!.value).toEqual({
      op: 'set',
      round_to: null,
    });
    expect(form.get('base_price')!.value).toBeNull();
    expect(fixture.componentInstance.activeFields().has('base_price')).toBeFalse();
    fixture.destroy();
  });
});

// Review #1482 r3 P3-2 y P3-3.
describe('QUI-754 — valor relativo inválido y reconfirmación', () => {
  it('isValidRelativeAdjustmentValue exige un número ≥ 0,01', () => {
    expect(isValidRelativeAdjustmentValue(8)).toBeTrue();
    expect(isValidRelativeAdjustmentValue('0.01')).toBeTrue();
    expect(isValidRelativeAdjustmentValue(null)).toBeFalse();
    expect(isValidRelativeAdjustmentValue('')).toBeFalse();
    expect(isValidRelativeAdjustmentValue(0)).toBeFalse();
    expect(isValidRelativeAdjustmentValue(-3)).toBeFalse();
    expect(isValidRelativeAdjustmentValue(0.004)).toBeFalse();
  });

  it('findInvalidPriceAdjustments solo marca precios activos con operación relativa y sin valor válido', () => {
    const form = {
      base_price: null,
      cost_price: 0,
      sale_price: null,
      profit_margin: 5,
      price_adjustments: {
        base_price: { op: 'increase_pct', round_to: null },
        cost_price: { op: 'decrease_amount', round_to: null },
        sale_price: { op: 'set', round_to: null },
        profit_margin: { op: 'increase_amount', round_to: null },
      },
    };
    const all = new Set(['base_price', 'cost_price', 'sale_price', 'profit_margin']);
    expect(findInvalidPriceAdjustments(all, all, form)).toEqual([
      'base_price',
      'cost_price',
    ]);
    // Inactivo o no disponible para el tipo: no bloquea.
    expect(
      findInvalidPriceAdjustments(new Set(['profit_margin']), all, form),
    ).toEqual([]);
    expect(
      findInvalidPriceAdjustments(all, new Set(['sale_price']), form),
    ).toEqual([]);
  });

  it('isValidOptionalRoundTo acepta vacío o ≥ 0,01 y rechaza 0, negativos y < 0,01', () => {
    expect(isValidOptionalRoundTo(null)).toBeTrue();
    expect(isValidOptionalRoundTo('')).toBeTrue();
    expect(isValidOptionalRoundTo(100)).toBeTrue();
    expect(isValidOptionalRoundTo(0.01)).toBeTrue();
    expect(isValidOptionalRoundTo(0)).toBeFalse();
    expect(isValidOptionalRoundTo(-100)).toBeFalse();
    expect(isValidOptionalRoundTo(0.004)).toBeFalse();
  });

  it('findInvalidRoundTo solo marca precios activos con operación relativa y redondeo inválido', () => {
    const form = {
      base_price: 10,
      cost_price: 5,
      sale_price: 100,
      profit_margin: 5,
      price_adjustments: {
        base_price: { op: 'increase_pct', round_to: -100 },
        cost_price: { op: 'decrease_amount', round_to: null },
        sale_price: { op: 'set', round_to: 0 },
        profit_margin: { op: 'increase_amount', round_to: 0 },
      },
    };
    const all = new Set(['base_price', 'cost_price', 'sale_price', 'profit_margin']);
    expect(findInvalidRoundTo(all, all, form)).toEqual([
      'base_price',
      'profit_margin',
    ]);
    expect(findInvalidRoundTo(new Set(['cost_price']), all, form)).toEqual([]);
    expect(findInvalidRoundTo(all, new Set(['sale_price']), form)).toEqual([]);
  });

  it('tras aplicar se borra el número de los ajustes relativos y «Fijar» queda intacto', () => {
    const form = buildChangesForm();
    form.get(['price_adjustments', 'base_price', 'op'])!.setValue('increase_pct');
    form.get('base_price')!.setValue(10);
    form.get('cost_price')!.setValue(900);

    expect(clearRelativeAdjustmentValues(form)).toBeTrue();
    expect(form.get('base_price')!.value).toBeNull();
    expect(form.get(['price_adjustments', 'base_price', 'op'])!.value).toBe(
      'increase_pct',
    );
    expect(form.get('cost_price')!.value).toBe(900);
    // Nada que borrar la segunda vez.
    expect(clearRelativeAdjustmentValues(form)).toBeFalse();
  });
});

describe('Edición masiva — motivo de un fallo', () => {
  it('PROD_VALIDATE_001 muestra el mensaje real del backend, no el de variantes', () => {
    const message =
      'Estas categorías están archivadas y no se pueden asignar: Vieja';
    expect(describeBulkFailure('PROD_VALIDATE_001', message)).toBe(message);
  });

  it('PROD_SALE_PRICE_001 muestra el mensaje con los valores', () => {
    const message =
      'El precio de oferta (800) debe ser mayor que 0 y menor que el precio base (700).';
    expect(describeBulkFailure('PROD_SALE_PRICE_001', message)).toBe(message);
  });

  it('PROD_VALIDATE_001 sin frase presentable cae al texto curado', () => {
    const curated = describeBulkFailure('PROD_VALIDATE_001');
    expect(curated).toContain('variantes');
    expect(describeBulkFailure('PROD_VALIDATE_001', 'Validation failed')).toBe(
      curated,
    );
    expect(
      describeBulkFailure('PROD_VALIDATE_001', 'La validación del producto falló.'),
    ).toBe(curated);
  });

  // Review #1482 r4 P2-1: el aviso de la guardia de ajustes llega a la fila,
  // no el genérico «El recurso ya existe o esta en conflicto.».
  it('SYS_CONFLICT_001 muestra el aviso de volver a previsualizar', () => {
    const message =
      'El precio de este producto cambió mientras se aplicaba el ajuste. Vuelve a previsualizar.';
    expect(describeBulkFailure('SYS_CONFLICT_001', message)).toBe(message);
  });

  it('un código no sobrecargado conserva su texto curado', () => {
    const curated = describeBulkFailure('PROD_HAS_RESERVATIONS_001');
    expect(
      describeBulkFailure(
        'PROD_HAS_RESERVATIONS_001',
        'Cannot modify product with active stock reservations. Release reservations first.',
      ),
    ).toBe(curated);
  });
});

// Review #1482 r2 P2-1 — un lote caído con ajustes relativos no se puede dar por
// fallido: el backend escribe producto por producto y pudo aplicar parte.
describe('QUI-754 — lote de aplicación caído', () => {
  const http502 = { status: 502, error: { message: 'Bad Gateway' } };

  it('con ajustes relativos, las filas quedan sin confirmar y no como fallidas', () => {
    const result = buildApplyFallback(
      [1, 2],
      http502,
      { price_adjustments: { base_price: { op: 'increase_pct', value: 10 } } },
      (id) => `P${id}`,
    );
    expect(result).toEqual({
      total: 2,
      successful: 0,
      failed: 0,
      unconfirmed: 2,
      results: [
        { id: 1, name: 'P1', status: 'unknown', message: BULK_APPLY_UNCONFIRMED_MESSAGE },
        { id: 2, name: 'P2', status: 'unknown', message: BULK_APPLY_UNCONFIRMED_MESSAGE },
      ],
    });
    expect(BULK_APPLY_UNCONFIRMED_MESSAGE).toBe(
      'No se pudo confirmar si se aplicó; revisa los precios antes de reintentar',
    );
  });

  it('sin ajustes relativos («Fijar», marca…), sigue siendo un fallo llano', () => {
    const result = buildApplyFallback([7], http502, { base_price: 1000 });
    expect(result.failed).toBe(1);
    expect(result.unconfirmed).toBeUndefined();
    expect(result.results[0].status).toBe('error');
    expect(result.results[0].message).not.toBe(BULK_APPLY_UNCONFIRMED_MESSAGE);
  });

  it('red caída (status 0) con ajustes relativos: también sin confirmar', () => {
    const result = buildApplyFallback([3], { status: 0 }, {
      price_adjustments: { sale_price: { op: 'decrease_pct', value: 5 } },
    });
    expect(result.unconfirmed).toBe(1);
    expect(result.results[0].status).toBe('unknown');
  });

  it('un 4xx es un rechazo previo a escribir: fallo llano con su motivo aunque haya ajustes', () => {
    const http400 = {
      status: 400,
      error: { message: 'No puedes fijar y ajustar el mismo campo' },
    };
    const result = buildApplyFallback([4, 5], http400, {
      price_adjustments: { base_price: { op: 'increase_pct', value: 10 } },
    });
    expect(result.failed).toBe(2);
    expect(result.unconfirmed).toBeUndefined();
    expect(result.results.map((row) => row.status)).toEqual(['error', 'error']);
    expect(result.results[0].message).not.toBe(BULK_APPLY_UNCONFIRMED_MESSAGE);
  });

  // Review #1482 r4 P3-4: solo los 4xx de validación previa son un rechazo
  // seguro; un 408/499 de un proxy puede llegar con el lote ya a medias.
  [400, 401, 403, 404, 409, 422, 429].forEach((status) => {
    it(`un ${status} es un rechazo previo a escribir`, () => {
      const result = buildApplyFallback([1], { status }, {
        price_adjustments: { base_price: { op: 'increase_pct', value: 10 } },
      });
      expect(result.results[0].status).toBe('error');
      expect(result.unconfirmed).toBeUndefined();
    });
  });

  [408, 499, 418].forEach((status) => {
    it(`un ${status} con ajustes relativos queda sin confirmar`, () => {
      const result = buildApplyFallback([1, 2], { status }, {
        price_adjustments: { base_price: { op: 'increase_pct', value: 10 } },
      });
      expect(result.unconfirmed).toBe(2);
      expect(result.failed).toBe(0);
      expect(result.results.map((row) => row.status)).toEqual([
        'unknown',
        'unknown',
      ]);
      expect(result.results[0].message).toBe(BULK_APPLY_UNCONFIRMED_MESSAGE);
    });
  });

  it('un objeto de ajustes vacío no cuenta como ajuste relativo', () => {
    const result = buildApplyFallback([7], http502, { price_adjustments: {} });
    expect(result.results[0].status).toBe('error');
  });

  it('el informe combinado suma las filas sin confirmar y solo las declara si existen', () => {
    const ok = { total: 1, successful: 1, failed: 0, results: [{ id: 1, name: 'A', status: 'ok' as const }] };
    const fallen = buildApplyFallback([2], http502, {
      price_adjustments: { cost_price: { op: 'decrease_amount', value: 5 } },
    });
    expect(mergeApplyResults([ok, fallen])).toEqual(
      jasmine.objectContaining({
        total: 2,
        successful: 1,
        failed: 0,
        unconfirmed: 1,
      }),
    );
    expect('unconfirmed' in mergeApplyResults([ok])).toBeFalse();
  });

  describe('applyInBatches', () => {
    let service: ProductsBulkEditService;
    let httpMock: HttpTestingController;

    beforeEach(() => {
      TestBed.configureTestingModule({
        providers: [provideHttpClient(), provideHttpClientTesting()],
      });
      service = TestBed.inject(ProductsBulkEditService);
      httpMock = TestBed.inject(HttpTestingController);
    });

    afterEach(() => httpMock.verify());

    it('un 502 en un lote con +10 % deja sus filas sin confirmar', () => {
      let received: ReturnType<typeof mergeApplyResults> | undefined;
      service
        .applyInBatches(
          [1, 2],
          { price_adjustments: { base_price: { op: 'increase_pct', value: 10 } } },
          (id) => `P${id}`,
        )
        .subscribe((result) => (received = result));

      httpMock
        .expectOne((req) => req.url.endsWith('/store/products/bulk-edit'))
        .flush({ message: 'Bad Gateway' }, { status: 502, statusText: 'Bad Gateway' });

      expect(received?.failed).toBe(0);
      expect(received?.unconfirmed).toBe(2);
      expect(received?.results.map((row) => row.status)).toEqual([
        'unknown',
        'unknown',
      ]);
      expect(received?.results[0].message).toBe(BULK_APPLY_UNCONFIRMED_MESSAGE);
    });
  });

  function applyWithEmptyResponse(
    changes: Parameters<ProductsBulkEditService['applyInBatches']>[1],
  ): ReturnType<typeof mergeApplyResults> | undefined {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [{ provide: HttpClient, useValue: { post: () => EMPTY } }],
    });
    const service = TestBed.inject(ProductsBulkEditService);
    let received: ReturnType<typeof mergeApplyResults> | undefined;
    service
      .applyInBatches([1, 2], changes, (id) => `P${id}`)
      .subscribe((result) => (received = result));
    return received;
  }

  // Review #1482 r3, pregunta abierta 3: sesión terminada a mitad del apply.
  it('un lote con valores absolutos que el interceptor corta sin respuesta sale como fallido, no desaparece', () => {
    const received = applyWithEmptyResponse({ is_sellable: false });

    expect(received?.total).toBe(2);
    expect(received?.failed).toBe(2);
    expect(received?.unconfirmed ?? 0).toBe(0);
    expect(received?.results.map((row) => row.status)).toEqual(['error', 'error']);
    expect(received?.results[0]).toEqual(
      jasmine.objectContaining({ name: 'P1', message: BULK_APPLY_SESSION_ENDED_MESSAGE }),
    );
  });

  // Review #1482 r5, P2-1: «no se aplicó» no puede afirmarse con ajuste relativo.
  it('un lote con +10 % que el interceptor corta sin respuesta queda sin confirmar', () => {
    const received = applyWithEmptyResponse({
      price_adjustments: { base_price: { op: 'increase_pct', value: 10 } },
    });

    expect(received?.total).toBe(2);
    expect(received?.failed).toBe(0);
    expect(received?.unconfirmed).toBe(2);
    expect(received?.results.map((row) => row.status)).toEqual(['unknown', 'unknown']);
    expect(received?.results[0]).toEqual(
      jasmine.objectContaining({ name: 'P1', message: BULK_APPLY_UNCONFIRMED_MESSAGE }),
    );
  });
});

// QUI-1122 — regla de Rafael: duración = número ENTERO ≥ 1 + unidad, sin conversiones.
describe('QUI-1122 — duración en la edición masiva', () => {
  const durationField = () =>
    findBulkEditableField('service_duration_minutes') as BulkEditableField;

  it('el campo pide número + unidad y el formulario arranca en minutos', () => {
    expect(durationField().control).toBe('duration');
    expect(buildChangesForm().get('service_duration_minutes')!.value).toEqual({
      amount: null,
      unit: 'minute',
    });
  });

  it('2 + Horas viaja como 120 minutos con la unidad hour', () => {
    const payload: Record<string, unknown> = {
      service_duration_minutes: coerceBulkEditValue(durationField(), {
        amount: '2',
        unit: 'hour',
      }),
    };
    extractServiceDuration(payload);
    expect(payload).toEqual({
      service_duration_minutes: 120,
      service_duration_unit: 'hour',
    });
  });

  it('«1,5», 1.5, 0 o vacío no viajan ni se redondean y bloquean «Aplicar»', () => {
    const all = new Set(['service_duration_minutes']);
    for (const amount of ['1,5', '1.5', 1.5, '0', '', null]) {
      const raw = { amount, unit: 'hour' };
      expect(coerceBulkEditValue(durationField(), raw)).toBeUndefined();
      expect(
        hasInvalidBulkDuration(all, all, { service_duration_minutes: raw }),
      ).toBeTrue();
    }
    expect(
      hasInvalidBulkDuration(all, all, {
        service_duration_minutes: { amount: '3', unit: 'day' },
      }),
    ).toBeFalse();
    // Sin activar el campo (o sin aplicar al tipo) no bloquea.
    expect(
      hasInvalidBulkDuration(new Set(), all, {
        service_duration_minutes: { amount: '1,5', unit: 'hour' },
      }),
    ).toBeFalse();
  });

  it('el control muestra el mensaje en español bajo el número', () => {
    const form = buildChangesForm();
    TestBed.configureTestingModule({ imports: [BulkEditFieldControlComponent] });
    TestBed.overrideComponent(BulkEditFieldControlComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(BulkEditFieldControlComponent);
    fixture.componentRef.setInput('field', durationField());
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    const component = fixture.componentInstance;

    expect(component.durationError()).toBe('');
    form.get(['service_duration_minutes', 'amount'])!.setValue('1,5');
    expect(component.durationError()).toBe(
      'La duración debe ser un número entero mayor que 0',
    );
    form.get(['service_duration_minutes', 'amount'])!.setValue('90');
    expect(component.durationError()).toBe('');
    fixture.destroy();
  });
});

describe('T37.5 — impuestos en la edición masiva', () => {
  const groups = () =>
    getVisibleBulkEditGroups({ targetType: 'physical', industries: ['retail'], kitchenMode: 'virtual' });
  const taxField = (approver: boolean) =>
    lockTaxField(groups(), approver)
      .flatMap((group) => group.fields)
      .find((field) => field.key === 'tax_category_action')!;

  it('sin permiso solo se bloquea lo que cambia impuestos; con permiso todo sigue igual', () => {
    expect(
      lockTaxField(groups(), false)
        .flatMap((group) => group.fields)
        .filter((field) => field.lockedReason)
        .map((field) => field.key),
    ).toEqual([
      'tax_category_action',
      'iva_excluded',
      'fiscal_category_code',
    ]);
    expect(lockTaxField(groups(), true)).toEqual(groups());
  });

  it('el campo bloqueado no se activa y dice quién puede', () => {
    TestBed.configureTestingModule({ imports: [BulkEditFieldControlComponent] });
    const fixture = TestBed.createComponent(BulkEditFieldControlComponent);
    fixture.componentRef.setInput('form', buildChangesForm());
    fixture.componentRef.setInput('active', false);
    fixture.componentRef.setInput('field', taxField(false));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const check = () => host.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(check().disabled).toBeTrue();
    expect(host.textContent).toContain(TAX_FIELD_LOCKED_REASON);
    fixture.componentRef.setInput('field', taxField(true));
    fixture.detectChanges();
    expect(check().disabled).toBeFalse();
    expect(host.textContent).not.toContain(TAX_FIELD_LOCKED_REASON);
    fixture.destroy();
  });
});
