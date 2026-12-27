import { HttpErrorResponse } from '@angular/common/http';
import type { BatchCreateAdjustmentsRequest } from '../interfaces';
import {
  buildInventoryControlPrompt,
  InventoryControlOffItem,
  readInventoryControlOff,
  withInventoryControlEnabled,
} from './inventory-control-prompt';

const agua: InventoryControlOffItem = {
  product_id: 1,
  product_variant_id: null,
  name: 'Agua',
  can_enable: true,
  reason: null,
};
const combo: InventoryControlOffItem = {
  product_id: 2,
  product_variant_id: null,
  name: 'Combo picnic',
  can_enable: false,
  reason: 'es un combo: no lleva existencias propias',
};

const httpError = (code: string, items: unknown) =>
  new HttpErrorResponse({
    status: 409,
    error: {
      success: false,
      error_code: code,
      message: 'x',
      details: { items },
    },
  });

describe('inventory-control-prompt', () => {
  it('lee los productos apagados y no confunde otros errores', () => {
    expect(
      readInventoryControlOff(httpError('INV_ADJ_CONTROL_OFF_001', [agua])),
    ).toEqual([agua]);
    expect(readInventoryControlOff(httpError('INV_STOCK_002', [agua]))).toEqual(
      [],
    );
    expect(readInventoryControlOff(new Error('red'))).toEqual([]);
  });

  it('nombra los productos y explica qué cambia antes de encender', () => {
    const prompt = buildInventoryControlPrompt([agua]);
    if (!('confirm' in prompt)) throw new Error('debía pedir confirmación');
    expect(prompt.confirm.title).toBe('Este producto no maneja inventario');
    expect(prompt.confirm.message).toContain('Agua');
    expect(prompt.confirm.message).toContain(
      'cada venta descuenta existencias',
    );
  });

  it('no ofrece encender lo que no lleva existencias: dice cuál y por qué', () => {
    const prompt = buildInventoryControlPrompt([agua, combo]);
    if (!('blocked' in prompt)) throw new Error('debía bloquear');
    expect(prompt.blocked).toContain('Combo picnic es un combo');
    expect(prompt.blocked).not.toContain('Agua');
  });

  it('enciende solo lo reportado, distinguiendo la variante', () => {
    const dto: BatchCreateAdjustmentsRequest = {
      location_id: 7,
      items: [
        { product_id: 1, type: 'count_variance' as const, quantity_after: 5 },
        {
          product_id: 3,
          product_variant_id: 30,
          type: 'count_variance' as const,
          quantity_after: 5,
        },
        {
          product_id: 3,
          product_variant_id: 31,
          type: 'count_variance' as const,
          quantity_after: 5,
        },
      ],
    };
    const result = withInventoryControlEnabled(dto, [
      agua,
      { ...agua, product_id: 3, product_variant_id: 31, name: 'Camisa - M' },
    ]);
    expect(result.items.map((item) => item.enable_inventory_control)).toEqual([
      true,
      undefined,
      true,
    ]);
    expect(
      dto.items.some((item) => 'enable_inventory_control' in item),
    ).toBeFalse();
  });
});
