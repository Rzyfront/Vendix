import {
  CreateCreditNoteDto,
  CreateDebitNoteDto,
  InvoiceItem,
  InvoiceNoteContextLine,
} from '../../interfaces/invoice.interface';
import { buildNoteItems, buildNotePayload, estimateLine, noteTotals } from './invoice-note-payload.util';

const source: InvoiceItem = {
  id: 41,
  invoice_id: 7,
  product_name: 'Producto fuente',
  quantity: 2,
  unit_price: 100,
  discount_amount: 10,
  tax_amount: 1.27,
  total_amount: 7.94,
  unit_code: 'KGM',
  price_unit_quantity: 12,
};

const context: InvoiceNoteContextLine = {
  source_invoice_item_id: 41,
  description: 'Producto fuente',
  quantity: 2,
  unit_price: 100,
  discount_amount: 10,
  unit_code: 'KGM',
  price_unit_quantity: 12,
  is_inclusive: false,
  taxes: [{
    tax_name: 'IVA', tax_type: 'iva', tax_rate: 19,
    rate_basis: 'percent', is_inclusive: false,
  }],
  remaining_quantity: 2,
  remaining_base: 6.67,
  remaining_total: 7.94,
};

describe('invoice-note-payload.util', () => {
  it('builds minimal explicit note lines without fiscal or catalog fields', () => {
    const items = buildNoteItems([{
      item: source,
      quantity: 1.5,
      unit_price: 120,
      discount_amount: 7,
      unit_code: 'LTR',
      context,
    }]);

    expect(items).toEqual([{
      source_invoice_item_id: 41,
      quantity: 1.5,
      unit_price: 120,
      discount_amount: 7,
      unit_code: 'LTR',
    }]);
    expect('taxes' in items[0]).toBeFalse();
    expect('tax_amount' in items[0]).toBeFalse();
    expect('product_id' in items[0]).toBeFalse();
    expect('description' in items[0]).toBeFalse();
    expect('price_unit_quantity' in items[0]).toBeFalse();
  });

  it('estimates with captured taxes and treats an explicit discount as replacement', () => {
    const result = estimateLine({
      item: source,
      quantity: 1,
      unit_price: 20,
      discount_amount: 2,
      context: { ...context, price_unit_quantity: 1, taxes: [{ ...context.taxes[0], tax_rate: 10 }] },
    });
    expect(result).toEqual({
      quantity: 1, unit_price: 20, discount_amount: 2,
      tax_amount: 1.8, base: 18, total: 19.8,
    });
  });

  it('omits an unmodified prorated default so the server owns the effective allowance', () => {
    const [line] = buildNoteItems([{
      item: source,
      quantity: 0.5,
      context,
      discount_overridden: false,
    }]);
    expect('discount_amount' in line).toBeFalse();
  });

  it('estimates pack pricing using the captured price-unit divisor', () => {
    const selection = {
      item: source,
      quantity: 2,
      context: {
        ...context,
        price_unit_quantity: 12,
        taxes: [{ ...context.taxes[0], tax_rate: 19 }],
      },
    };

    expect(estimateLine(selection)).toEqual({
      quantity: 2, unit_price: 100, discount_amount: 10,
      // Truncado a centavos, como guarda el servidor (6.6666… ⇒ 6.66).
      tax_amount: 1.26, base: 6.66, total: 7.92,
    });
    expect(noteTotals([selection])).toEqual({ subtotal: 16.66, discount: 10, tax: 1.26, total: 7.92 });
  });

  // QUI-1490 — la pantalla enseña el mismo impuesto que guarda el servidor.
  for (const [quantity, unit_price, base, tax_amount, total] of [
    [1, 2000, 1680.68, 319.32, 2000],
    [4, 40000, 134453.78, 25546.22, 160000],
    [1.3333, 45990, 51528.12, 9790.34, 61318.46],
  ]) {
    it(`${quantity} × $${unit_price} con IVA 19 % incluido da las cifras del servidor`, () => {
      const selection = {
        item: { ...source, quantity, unit_price, discount_amount: 0 },
        quantity,
        context: {
          ...context,
          quantity,
          unit_price,
          discount_amount: 0,
          price_unit_quantity: 1,
          is_inclusive: true,
          taxes: [{ ...context.taxes[0], is_inclusive: true }],
        },
      };
      expect(estimateLine(selection)).toEqual({ quantity, unit_price, discount_amount: 0, tax_amount, base, total });
      expect(noteTotals([selection]).tax).toBe(tax_amount);
    });
  }

  it('la nota que cierra la línea usa el descuento restante que informa el servidor', () => {
    const closing = {
      ...context, quantity: 3, unit_price: 50000, discount_amount: 10000, price_unit_quantity: 1,
      remaining_quantity: 1, closing_discounts: [{ quantity: '1', discount_amount: '3333.34' }],
      is_inclusive: true, taxes: [{ ...context.taxes[0], is_inclusive: true }],
    };
    const item = { ...source, quantity: 3, unit_price: 50000, discount_amount: 10000 };
    const estimate = (extra: { unit_price?: number; discount_amount?: number } = {}) =>
      estimateLine({ item, quantity: 1, context: closing, ...extra });
    expect(estimate().discount_amount).toBe(3333.34);
    expect(estimate().total).toBe(46666.66);
    expect(estimate({ unit_price: 40000 }).discount_amount).toBe(3333.33);
    expect(estimate({ discount_amount: 5000 }).discount_amount).toBe(5000);
    expect(estimateLine({ item, quantity: 1, context: { ...closing, closing_discounts: [] } }).total).toBe(46666.67);
  });

  it('la línea completa de una venta muestra el impuesto que copia el servidor', () => {
    const sale = {
      ...context, quantity: 1, unit_price: 134453.78, discount_amount: 0, price_unit_quantity: 1,
      full_line_tax: '25546.22',
    };
    const item = { ...source, quantity: 1, unit_price: 134453.78, discount_amount: 0 };
    expect(estimateLine({ item, quantity: 1, context: sale }).total).toBe(160000);
    expect(estimateLine({ item, quantity: 1, unit_price: 100, context: sale }).tax_amount).toBe(19);
    expect(estimateLine({ item, quantity: 1, discount_amount: 53.78, context: sale }).tax_amount).toBe(25536);
  });

  it('la última nota de una venta muestra el impuesto que queda por acreditar', () => {
    const sale = {
      ...context, quantity: 2, unit_price: 131932.77, discount_amount: 0, price_unit_quantity: 1,
      remaining_quantity: 1, closing_discounts: [{ quantity: '1', discount_amount: '0', tax_amount: '25067.24' }],
    };
    const item = { ...source, quantity: 2, unit_price: 131932.77, discount_amount: 0 };
    expect(estimateLine({ item, quantity: 1, context: sale }).total).toBe(157000.01);
    expect(estimateLine({ item, quantity: 1, unit_price: 100, context: sale }).tax_amount).toBe(19);
    expect(estimateLine({ item, quantity: 1, discount_amount: 32.77, context: sale }).tax_amount).toBe(25061);
  });

  it('omits all line amounts for total notes and keeps both note DTOs source-only', () => {
    const payload = buildNotePayload({
      invoice: { id: 7 } as never,
      scope: 'total',
      conceptCode: '1',
      conceptLabel: 'Anulación',
      reason: 'Corrección',
      selections: [{ item: source, quantity: 2 }],
    });
    expect('items' in payload).toBeFalse();
    expect('taxes' in payload).toBeFalse();

    const credit: CreateCreditNoteDto = { related_invoice_id: 7, items: buildNoteItems([{ item: source, quantity: 1 }]) };
    const debit: CreateDebitNoteDto = { related_invoice_id: 7, items: buildNoteItems([{ item: source, quantity: 1 }]) };
    expect(credit.items?.[0].source_invoice_item_id).toBe(41);
    expect(debit.items?.[0].source_invoice_item_id).toBe(41);
  });
});
