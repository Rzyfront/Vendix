import type { PopProductConfigResult } from '../interfaces/pop-cart.interface';
import {
  configResultCartFields,
  previewLineUnits,
  variantPurchaseUnitCost,
} from './config-result-cart-fields.util';

describe('configResultCartFields (QUI-978)', () => {
  it('lleva la unidad de compra y la de inventario elegidas a la línea', () => {
    const result: PopProductConfigResult = {
      quantity: 1000,
      unit_cost: 20000,
      purchase_uom_id: 2,
      stock_uom_id: 1,
    };
    expect(configResultCartFields(result)).toEqual({
      purchase_uom_id: 2,
      stock_uom_id: 1,
    });
  });

  it('conserva la configuración de venta y la presentación del modal', () => {
    const result: PopProductConfigResult = {
      quantity: 1,
      unit_cost: 1,
      purchase_uom_id: 2,
      stock_uom_id: 1,
      contentPerPackage: 250,
      sale_unit_config: {
        sale_uoms: [{ uom_id: 2, is_principal: true }],
        scale_code: null,
        pricing_type: 'weight',
        stock_uom_id: 1,
        purchase_uom_id: 2,
      },
      sale_unit_tier: { sale_unit_name: 'Bulto' },
    };
    const fields = configResultCartFields(result);
    expect(fields.contentPerPackage).toBe(250);
    expect(fields.sale_unit_config?.purchase_uom_id).toBe(2);
    expect(fields.sale_unit_tier?.sale_unit_name).toBe('Bulto');
  });

  it('sin unidades en el resultado no agrega claves (la línea queda como siempre)', () => {
    expect(configResultCartFields({ quantity: 1, unit_cost: 5 })).toEqual({});
  });

  it('un null explícito viaja (el modal limpió la unidad)', () => {
    expect(
      configResultCartFields({
        quantity: 1,
        unit_cost: 5,
        purchase_uom_id: null,
        stock_uom_id: null,
      }),
    ).toEqual({ purchase_uom_id: null, stock_uom_id: null });
  });
});

describe('previewLineUnits (QUI-978)', () => {
  it('manda las unidades de la línea a la vista previa', () => {
    expect(previewLineUnits({ purchase_uom_id: 2, stock_uom_id: 1 })).toEqual({
      purchase_uom_id: 2,
      stock_uom_id: 1,
    });
  });

  it('la sección «Unidad de venta» tocada gana (como al crear la orden)', () => {
    expect(
      previewLineUnits({
        purchase_uom_id: null,
        stock_uom_id: 1,
        sale_unit_config: { purchase_uom_id: 3, stock_uom_id: 1 },
      }),
    ).toEqual({ purchase_uom_id: 3, stock_uom_id: 1 });
  });

  it('sin unidades no manda nada (el DTO no acepta null)', () => {
    expect(previewLineUnits({ purchase_uom_id: null, stock_uom_id: null })).toEqual({});
  });
});

describe('variantPurchaseUnitCost (QUI-978)', () => {
  it('escala variant.cost_price ($/g) al costo por unidad de compra ($/kg, factor 1000)', () => {
    expect(
      variantPurchaseUnitCost(
        { cost_price: 20 },
        { unit_cost: 25000, purchase_to_stock_factor: 1000 },
      ),
    ).toBe(20000);
  });

  it('usa contentPerPackage si no viene purchase_to_stock_factor (envase → masa)', () => {
    expect(
      variantPurchaseUnitCost(
        { cost_price: 12.5 },
        { unit_cost: 0, contentPerPackage: 500 },
      ),
    ).toBe(6250);
  });

  it('sin factor o con factor 1 conserva variant.cost_price (producto simple o misma unidad)', () => {
    expect(
      variantPurchaseUnitCost({ cost_price: 15000 }, { unit_cost: 12000 }),
    ).toBe(15000);
    expect(
      variantPurchaseUnitCost(
        { cost_price: 20 },
        { unit_cost: 25, purchase_to_stock_factor: 1 },
      ),
    ).toBe(20);
  });

  it('sin cost_price en la variante cae a result.unit_cost (ya en unidad de compra)', () => {
    expect(
      variantPurchaseUnitCost(
        { cost_price: undefined },
        { unit_cost: 20000, purchase_to_stock_factor: 1000 },
      ),
    ).toBe(20000);
    expect(
      variantPurchaseUnitCost(
        { cost_price: 0 },
        { unit_cost: 20000, purchase_to_stock_factor: 1000 },
      ),
    ).toBe(20000);
  });
});
