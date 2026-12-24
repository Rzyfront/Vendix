import { mixedInvoiceExcludedBase } from './tax-declaration-draft.service';

const item = (total: number, tax: number, iva_excluded: boolean) => ({
  tax_amount: String(tax),
  total_amount: String(total),
  iva_excluded,
});

describe('excluidos dentro de una factura con impuestos (QUI-1208)', () => {
  it('suma solo lo marcado excluido, no lo exento ni lo que nadie marcó', () => {
    const invoice_items = [
      item(1190, 190, false),
      item(1000, 0, false),
      item(2000, 0, true),
    ];
    expect(mixedInvoiceExcludedBase({ invoice_items }).toNumber()).toBe(2000);
  });

  it('una factura sin nada marcado declara lo mismo que antes', () => {
    const invoice_items = [item(1190, 190, false), item(50, 0, false)];
    expect(mixedInvoiceExcludedBase({ invoice_items }).toNumber()).toBe(0);
  });
});
