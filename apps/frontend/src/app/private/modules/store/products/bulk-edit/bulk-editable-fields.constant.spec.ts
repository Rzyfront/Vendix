import {
  findBulkEditableField,
  getVisibleBulkEditGroups,
} from './bulk-editable-fields.constant';
import {
  coerceBulkEditValue,
  countChangedConfigurations,
  extractPriceAdjustments,
} from './products-bulk-edit-page.component';
import { describeBulkFailure } from './bulk-confirm-modal.component';
import { priceOpFamily } from './bulk-edit-field-control.component';
import {
  KDS_DEFAULT_OPTION_VALUE,
  type BulkEditFieldContext,
} from './bulk-edit.interface';

function keysOf(ctx: BulkEditFieldContext, groupKey?: string): string[] {
  return getVisibleBulkEditGroups(ctx)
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
      describeBulkFailure('PROD_VALIDATE_001', 'La validacion del producto fallo.'),
    ).toBe(curated);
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
