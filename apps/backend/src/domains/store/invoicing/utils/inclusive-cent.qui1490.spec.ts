import { create } from 'xmlbuilder2';
import { Prisma } from '@prisma/client';
import { InvoiceFlowService } from '../invoice-flow/invoice-flow.service';
import { UblCommonBuilder, type UblDocumentLine } from '../providers/dian-direct/xml/ubl-common.builder';
import { DianTotalsValidator } from '../providers/dian-direct/xml/dian-totals.validator';
import { UBL_NAMESPACES } from '../providers/dian-direct/xml/xml-namespaces';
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

    // 3 × $50.000 con $10.000 de descuento: truncado, 3.333,33 × 3 deja un
    // centavo y la tercera nota se rechazaba por 46666.67 contra 46666.66.
    describe('con descuento, nota por nota', () => {
      const [saved] = new InvoiceCalculatorService().calculate({
        items: [{ quantity: 3, unit_price: 50000, discount_amount: 10000, is_inclusive: true, taxes: [{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }] }],
      }).lines;
      const discounted = {
        ...source,
        invoice_items: [
          {
            ...source.invoice_items[0],
            quantity: D(3),
            unit_price: D(50000),
            discount_amount: D(10000),
            tax_amount: D(saved.tax_amount),
            total_amount: D(saved.total_amount),
          },
        ],
        invoice_taxes: [
          { ...source.invoice_taxes[0], taxable_amount: D(saved.line_extension_amount), tax_amount: D(saved.tax_amount) },
        ],
        subtotal_amount: D(saved.line_extension_amount),
        discount_amount: D(10000),
        tax_amount: D(saved.tax_amount),
        total_amount: D(saved.total_amount),
      } as unknown as NoteSourceInvoiceSnapshot;
      const note = (
        quantity: number,
        prior: { notes: number; quantity: number; discount: string },
        unit_price = 50000,
        discount_amount?: number,
      ) => {
        const r = recalculateNote(
          new InvoiceCalculatorService(),
          discounted,
          [{ source_invoice_item_id: 501, quantity, unit_price, ...(discount_amount === undefined ? {} : { discount_amount }) }],
          {
            remaining_lines: new Map([
              [501, { remaining_quantity: D(3 - prior.quantity), prior_notes: prior.notes, prior_discount: D(prior.discount) }],
            ]),
          },
        );
        return [r.resolved_lines[0].item.discount_amount.toFixed(2), r.total_amount.toFixed(2)];
      };

      it('la última nota toma el descuento que falta y cierra en $140.000', () => {
        expect(note(1, { notes: 0, quantity: 0, discount: '0' })).toEqual(['3333.33', '46666.67']);
        expect(note(1, { notes: 1, quantity: 1, discount: '3333.33' })).toEqual(['3333.33', '46666.67']);
        expect(note(1, { notes: 2, quantity: 2, discount: '6666.66' })).toEqual(['3333.34', '46666.66']);
      });

      it('un borrador olvidado no cambia la nota que cierra lo ya emitido', () => {
        const r = recalculateNote(
          new InvoiceCalculatorService(),
          discounted,
          [{ source_invoice_item_id: 501, quantity: 1, unit_price: 50000 }],
          {
            remaining_lines: new Map([
              [501, {
                remaining_quantity: D(1),
                prior_notes: 2,
                prior_discount: D('6666.66'),
                drafts: { notes: 1, quantity: D(1), discount: D('3333.34') },
              }],
            ]),
          },
        );
        expect(r.total_amount.toFixed(2)).toBe('46666.66');
      });

      it('si una nota previa llevó otro descuento, prorratea como antes', () => {
        expect(note(2, { notes: 1, quantity: 1, discount: '0' })[0]).toBe('6666.66');
      });

      it('otro precio o un descuento escrito a mano mandan', () => {
        const prior = { notes: 2, quantity: 2, discount: '6666.66' };
        expect(note(1, prior, 40000)[0]).toBe('3333.33');
        expect(note(1, prior, 50000, 5000)[0]).toBe('5000.00');
      });
    });

    // `base × (1 + tarifa)` no siempre redondea al precio (1 × $12.000 con IVA
    // 19 % da 12000.01): la nota por líneas se rechazaba como improbable.
    it('la nota por líneas acepta cualquier valor que el motor guardó', () => {
      const calculator = new InvoiceCalculatorService();
      const failures: string[] = [];
      const check = (quantity: number, unit_price: number, rates: typeof RATES) => {
        const saved = calculator.calculate({
          items: [
            {
              quantity,
              unit_price,
              is_inclusive: true,
              taxes: rates.map((r) => ({ tax_name: r.name, tax_rate: r.rate, tax_type: r.tax_type })),
            },
          ],
        });
        const [saved_line] = saved.lines;
        const invoice = {
          ...source,
          invoice_items: [
            {
              ...source.invoice_items[0],
              quantity: D(quantity),
              unit_price: D(unit_price),
              tax_amount: D(saved_line.tax_amount),
              total_amount: D(saved_line.total_amount),
            },
          ],
          invoice_taxes: saved_line.taxes.map((tax) => ({
            ...source.invoice_taxes[0],
            tax_name: tax.tax_name,
            tax_type: tax.tax_type,
            tax_rate: D(tax.tax_rate),
            taxable_amount: D(tax.taxable_amount),
            tax_amount: D(tax.tax_amount),
          })),
          subtotal_amount: D(saved.totals.total_before_tax),
          tax_amount: D(saved.totals.tax_amount),
          total_amount: D(saved.totals.total_amount),
        } as NoteSourceInvoiceSnapshot;
        const id = `${quantity} x ${unit_price} (${rates.map((r) => r.name).join(' + ')})`;
        try {
          const note = recalculateNote(calculator, invoice, [
            { source_invoice_item_id: 501, quantity, unit_price },
          ]);
          if (!note.total_amount.equals(saved.totals.total_amount)) failures.push(id);
        } catch {
          failures.push(id);
        }
      };
      for (let gross = 10_000; gross <= 300_000; gross += 1_000) {
        for (const rates of [...RATES.map((r) => [r]), [RATES[0], RATES[2]]]) {
          check(1, gross, rates);
          check(((gross / 1_000) * 137) / 10_000, gross + 990, rates);
        }
      }
      expect(failures).toEqual([]);
    });

    // Venta: base e impuesto aparte, con el centavo en la cuota.
    it('la nota por líneas de una venta anula la línea completa', () => {
      const calculator = new InvoiceCalculatorService();
      const failures: string[] = [];
      for (const rates of [...RATES.map((r) => [r]), [RATES[0], RATES[2]]]) {
        for (let gross = 10_000; gross <= 300_000; gross += 1_000) {
          const settled = settleLineGross(
            D(gross),
            rates.map((r) => ({ tax_name: r.name, tax_rate: r.rate / 100, tax_type: r.tax_type })),
            D(gross),
          )!;
          const tax_amount = D(gross).minus(settled.base);
          const invoice = {
            ...source,
            invoice_items: [
              { ...source.invoice_items[0], quantity: D(1), unit_price: settled.base, tax_amount, total_amount: D(gross), is_inclusive: null },
            ],
            invoice_taxes: rates.map((r, index) => ({
              ...source.invoice_taxes[0],
              tax_name: r.name,
              tax_type: r.tax_type,
              tax_rate: D(r.rate),
              taxable_amount: settled.base,
              tax_amount: settled.amounts[index],
              is_inclusive: false,
            })),
            subtotal_amount: settled.base,
            tax_amount,
            total_amount: D(gross),
          } as NoteSourceInvoiceSnapshot;
          const note = recalculateNote(
            calculator,
            invoice,
            [{ source_invoice_item_id: 501, quantity: 1, unit_price: settled.base.toNumber() }],
            { copy_full_line_tax: true },
          );
          if (!note.total_amount.equals(gross) || !note.tax_amount.equals(tax_amount)) failures.push(`${gross} ${rates.length}`);
        }
      }
      expect(failures).toEqual([]);
    });

    it('un precio que no corresponde a la base guardada sigue rechazado', () => {
      const tampered = {
        ...source,
        invoice_items: [{ ...source.invoice_items[0], unit_price: D(40001) }],
      } as NoteSourceInvoiceSnapshot;
      expect(() =>
        recalculateNote(new InvoiceCalculatorService(), tampered, [
          { source_invoice_item_id: 501, quantity: 1, unit_price: 40001 },
        ]),
      ).toThrow();
    });
  });

  // Factura guardada por el motor → líneas como las emite la tienda → XML → las
  // reglas de totales de la DIAN. Nada se envía.
  describe('el XML pasa el validador de totales', () => {
    const violationsOf = (items: Array<{ quantity: number; unit_price: number }>, rate: (typeof RATES)[number]) => {
      const saved = new InvoiceCalculatorService().calculate({
        items: items.map((item) => ({
          ...item,
          is_inclusive: true,
          taxes: [{ tax_name: rate.name, tax_rate: rate.rate, tax_type: rate.tax_type }],
        })),
      });
      const cleared = (InvoiceFlowService.prototype as any).resolveInclusiveLineOverrides.call(
        {
          resolveEmittedPriceUnitQuantity: () => undefined,
          logger: { warn: (message: string) => { throw new Error(message); } },
        },
        {
          invoice_items: items.map((item, index) => ({
            ...item,
            id: index + 1,
            discount_amount: 0,
            is_inclusive: true,
            tax_amount: saved.lines[index].tax_amount,
          })),
          invoice_taxes: saved.lines.flatMap((line, index) =>
            line.taxes.map((tax) => ({ ...tax, invoice_item_id: index + 1 })),
          ),
        },
      ) as Map<number, { unit_price: string; discount_amount: string }>;
      const lines: UblDocumentLine[] = saved.lines.map((line, index) => ({
        description: `Línea ${index + 1}`,
        quantity: String(items[index].quantity),
        ...cleared.get(index + 1)!,
        tax_amount: line.tax_amount,
        total_amount: line.total_amount,
        taxes: line.taxes,
      }));
      const doc = create({ version: '1.0', encoding: 'UTF-8' }).ele(UBL_NAMESPACES.INVOICE, 'Invoice', {
        'xmlns:cac': UBL_NAMESPACES.CAC,
        'xmlns:cbc': UBL_NAMESPACES.CBC,
        'xmlns:ext': UBL_NAMESPACES.EXT,
      });
      UblCommonBuilder.buildTaxTotals(doc, saved.header_taxes, 'COP');
      UblCommonBuilder.buildLegalMonetaryTotal(
        doc,
        { tax_amount: saved.totals.tax_amount, items: lines, taxes: saved.header_taxes, discount_amount: '0.00' },
        'COP',
      );
      UblCommonBuilder.buildInvoiceLines(doc, lines, saved.header_taxes, 'COP');
      const xml = doc.end({ prettyPrint: false });
      expect(xml).toContain(`<cbc:PayableAmount currencyID="COP">${saved.totals.total_amount}</cbc:PayableAmount>`);
      return DianTotalsValidator.validate(xml).violations.map((v) => `${v.rule}: ${v.message}`);
    };

    it.each([
      [4, 40000],
      [2, 80000],
      [1, 160000],
      [1.3333, 45990],
    ])('%s × $%s con IVA 19 %% incluido', (quantity, unit_price) => {
      expect(violationsOf([{ quantity, unit_price }], RATES[0])).toEqual([]);
    });

    it.each(RATES)('30 líneas de $160.000 con $name', (rate) => {
      expect(violationsOf(Array.from({ length: 30 }, () => ({ quantity: 4, unit_price: 40000 })), rate)).toEqual([]);
    });
  });
});
