import { Prisma } from '@prisma/client';
import { InvoiceCalculatorService } from '../services/invoice-calculator.service';
import type { NoteSourceInvoiceSnapshot } from '../credit-notes/note-source-resolver.util';
import { recalculateNote } from '../credit-notes/recalculate-note.util';
import { absorbInclusiveLine, clearInclusiveLine, dianAmount, dianLineExtension } from './dian-money.util';
import { projectOrderInvoiceLines, settleLineGross } from './order-invoice-lines.util';

/**
 * QUI-1490 — un valor con impuesto incluido se factura exacto aunque la tarifa
 * no lo alcance: el centavo va a la cuota, con la MISMA regla en todos lados.
 */
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const RATES = [
  { name: 'IVA 19 %', rate: 19, tax_type: 'iva' },
  { name: 'IVA 5 %', rate: 5, tax_type: 'iva' },
  { name: 'INC 8 %', rate: 8, tax_type: 'inc' },
];
const solve = (gross: number, rate: number, tax_type: string) =>
  absorbInclusiveLine({
    gross,
    rates: [{ rate, rate_basis: 'percent', tax_type, is_inclusive: true }],
  });

describe('QUI-1490 · centavo del impuesto incluido', () => {
  it.each(RATES)('todos los miles de $10.000 a $1.000.000 cuadran con $name', ({ rate, tax_type }) => {
    const failures: string[] = [];
    for (let gross = 10_000; gross <= 1_000_000; gross += 1_000) {
      const r = solve(gross, rate, tax_type);
      const quota = r.quotas[0].quota;
      const truncated = D(dianAmount(r.base.times(rate).dividedBy(100)));
      const ok =
        r.closed_exactly &&
        r.base.plus(quota).equals(gross) &&
        // La línea que ya cuadraba conserva la cuota truncada; la otra lleva
        // un solo centavo y queda dentro de 1¢ del impuesto redondeado.
        quota.minus(truncated).equals(D(r.settled_cents).dividedBy(100)) &&
        r.settled_cents <= 1 &&
        quota.minus(r.base.times(rate).dividedBy(100).toDecimalPlaces(2)).abs().lessThanOrEqualTo(0.01) &&
        // El XML reconstruye la misma base desde el precio despejado.
        dianLineExtension({
          quantity: 4,
          ...clearInclusiveLine({ quantity: 4, unit_price: gross / 4, discount_amount: 0, taxable_base: r.base })!,
        }) === dianAmount(r.base);
      if (!ok) failures.push(String(gross));
    }
    expect(failures).toEqual([]);
  });

  it('da lo mismo que la factura de una venta', () => {
    const rows = [{ tax_name: 'IVA', tax_rate: 0.19, tax_type: 'iva', is_inclusive: true }];
    for (let gross = 10_000; gross <= 1_000_000; gross += 1_000) {
      const manual = solve(gross, 19, 'iva');
      const sale = settleLineGross(D(gross), rows, D(gross))!;
      expect([dianAmount(sale.base), dianAmount(sale.amounts[0])]).toEqual([
        dianAmount(manual.base),
        dianAmount(manual.quotas[0].quota),
      ]);
    }
  });

  it('la venta con descuento de orden sigue cerrando a lo cobrado', () => {
    const projection = projectOrderInvoiceLines(
      [
        {
          quantity: 1,
          total_price: 142857.14,
          tax_amount_item: 27142.85,
          order_item_taxes: [{ tax_name: 'IVA', tax_rate: 0.19, tax_amount: 27142.85, tax_type: 'iva', is_inclusive: true }],
        },
      ],
      9999.99,
    );
    expect(projection.error).toBeUndefined();
    const [line] = projection.lines;
    expect([line.base.toFixed(2), line.tax_total.toFixed(2)]).toEqual(['134453.78', '25546.22']);
  });

  it('varias líneas, decimales, descuento, dos tarifas y retención cierran al total escrito', () => {
    const result = new InvoiceCalculatorService().calculate({
      items: [
        { quantity: 4, unit_price: 40000, is_inclusive: true, taxes: [{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }] },
        { quantity: 2.5, unit_price: 64000, is_inclusive: true, taxes: [{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }] },
        {
          quantity: 1,
          unit_price: 3500,
          discount_amount: 500,
          is_inclusive: true,
          taxes: [
            { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' },
            { tax_name: 'INC', tax_rate: 8, tax_type: 'inc' },
          ],
        },
      ],
    });
    expect(result.divergences).toEqual([]);
    expect(result.totals.total_amount).toBe('323000.00');
    // Asiento: cliente = ingreso + impuestos, con el mismo centavo.
    expect(D(result.totals.total_before_tax).plus(result.totals.tax_amount).toFixed(2)).toBe('323000.00');
  });

  describe('nota crédito de una factura hecha a mano por $160.000', () => {
    const source = {
      id: 50,
      organization_id: 4,
      store_id: 8,
      accounting_entity_id: 12,
      invoice_items: [
        {
          id: 501,
          invoice_id: 50,
          product_id: 10,
          product_variant_id: null,
          description: 'Horas',
          quantity: D(4),
          unit_price: D(40000),
          discount_amount: D(0),
          tax_amount: D('25546.22'),
          total_amount: D(160000),
          is_inclusive: true,
          price_unit_quantity: 1,
          unit_code: 'NIU',
          account_code: null,
          stock_units_consumed: null,
          serial_numbers_snapshot: null,
          aiu_component: null,
          financial_source_line_id: null,
          applied_price_tier_name: null,
        },
      ],
      invoice_taxes: [
        {
          id: 1,
          invoice_id: 50,
          invoice_item_id: 501,
          tax_rate_id: 9,
          tax_name: 'IVA',
          tax_type: 'iva',
          tax_rate: D(19),
          taxable_amount: D('134453.78'),
          tax_amount: D('25546.22'),
          is_inclusive: true,
        },
      ],
      subtotal_amount: D('134453.78'),
      discount_amount: D(0),
      tax_amount: D('25546.22'),
      total_amount: D(160000),
    } as unknown as NoteSourceInvoiceSnapshot;
    const figures = (quantity?: number) => {
      const r = recalculateNote(
        new InvoiceCalculatorService(),
        source,
        quantity === undefined
          ? undefined
          : [{ source_invoice_item_id: 501, quantity, unit_price: 40000 }],
      );
      return [r.subtotal_amount, r.tax_amount, r.total_amount].map((v) => v.toFixed(2));
    };

    it('la nota total anula las mismas cifras', () => {
      expect(figures()).toEqual(['134453.78', '25546.22', '160000.00']);
    });

    it('la nota por líneas, con todas las unidades, también', () => {
      expect(figures(4)).toEqual(['134453.78', '25546.22', '160000.00']);
    });

    it('dos notas parciales (1 + 3) suman el total exacto', () => {
      expect(figures(1)[2]).toBe('40000.00');
      expect(figures(3)[2]).toBe('120000.00');
    });
  });
});
