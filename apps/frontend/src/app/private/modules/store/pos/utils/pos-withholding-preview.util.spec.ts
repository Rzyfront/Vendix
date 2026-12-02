import type { CartItem } from '../models/cart.model';
import { buildWithholdingPreviewItems } from './pos-withholding-preview.util';

/** Línea mínima del carrito: sólo los campos que lee el agrupador. */
const line = (overrides: {
  unitPrice: number;
  quantity?: number;
  taxAmount?: number;
  productType?: string | null;
  itemType?: 'product' | 'custom';
}): CartItem =>
  ({
    quantity: overrides.quantity ?? 1,
    unitPrice: overrides.unitPrice,
    taxAmount: overrides.taxAmount ?? 0,
    itemType: overrides.itemType ?? 'product',
    product: { product_type: overrides.productType ?? 'physical' },
  }) as unknown as CartItem;

describe('buildWithholdingPreviewItems (QUI-576)', () => {
  it('carrito vacío o sin base: []', () => {
    expect(buildWithholdingPreviewItems([], 0)).toEqual([]);
    expect(buildWithholdingPreviewItems([line({ unitPrice: 0 })], 0)).toEqual([]);
  });

  it('sólo `service` es servicio; físico, preparado e ítem libre son bienes', () => {
    const result = buildWithholdingPreviewItems(
      [
        line({ unitPrice: 1000, quantity: 2, productType: 'physical' }),
        line({ unitPrice: 500, productType: 'prepared' }),
        line({ unitPrice: 300, itemType: 'custom', productType: 'service' }),
        line({ unitPrice: 4000, productType: 'service' }),
      ],
      0,
    );

    expect(result).toEqual([
      { product_type: null, base: 2800, ivaAmount: 0 },
      { product_type: 'service', base: 4000, ivaAmount: 0 },
    ]);
  });

  it('reparte el impuesto post-descuento por el peso pre-descuento; el último toma el residuo al centavo', () => {
    const result = buildWithholdingPreviewItems(
      [
        line({ unitPrice: 10000, taxAmount: 1900, productType: 'physical' }),
        line({ unitPrice: 10000, taxAmount: 1000, productType: 'service' }),
      ],
      // Impuesto del resumen tras un descuento global.
      2610.01,
    );

    const tax = result.map((row) => row.ivaAmount);
    expect(tax[0]).toBe(1710.01);
    expect(tax[1]).toBe(900);
    expect(Math.round((tax[0] + tax[1]) * 100)).toBe(261001);
  });
});
