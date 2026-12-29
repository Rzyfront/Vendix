import 'reflect-metadata';
import { Prisma } from '@prisma/client';
import { mockRequestContext } from '../../../../testing/prisma-mock';
import { PaymentsService } from '../../payments/payments.service';
import { resolveLineTotals } from '../../taxes/utils/tax-inclusive-math.util';
import { InvoiceCalculatorService } from '../services/invoice-calculator.service';
import { DIAN_MONETARY_TOLERANCE } from '../utils/dian-money.util';
import { projectOrderInvoiceLines } from '../utils/order-invoice-lines.util';
import { CreditNoteBalanceService } from './credit-note-balance.service';
import { CreditNotesService } from './credit-notes.service';
import type { CreateInvoiceNoteItemDto } from './dto/create-invoice-note-item.dto';
import type { NoteSourceInvoiceSnapshot } from './note-source-resolver.util';
import { recalculateNote, type RecalculatedNote } from './recalculate-note.util';

/**
 * QUI-1490 — la caja guarda el impuesto por unidad × cantidad y
 * `discount_amount = 0`, así que la factura de la venta se separa de
 * `base × tarifa` en centavos que crecen con las unidades. La nota por líneas
 * tiene que anularla exacta igual. Caja, factura, saldo y nota usan el código
 * real; solo la base de datos es de mentira.
 */
const D = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value);
const ZERO = D(0);
const LINE_ID = 501;
const SOURCE_ID = 50;

const IVA19 = { name: 'IVA 19 %', rate: 19, tax_type: 'iva' };
const IVA5 = { name: 'IVA 5 %', rate: 5, tax_type: 'iva' };
const INC8 = { name: 'INC 8 %', rate: 8, tax_type: 'inc' };
type Rate = typeof IVA19;
/** Las notas nacen en borrador y se validan después, en ese orden. */
type Drafts = 'same_order' | 'reverse' | undefined;
const RATE_SETS: Rate[][] = [[IVA19], [IVA5], [INC8], [IVA19, INC8]];

const pos = Object.create(PaymentsService.prototype);
pos.logger = { warn: () => undefined, error: () => undefined };
pos.taxes_service = { resolveLineTotals };

/** La línea de la orden, armada por la propia caja. */
function posLine(quantity: number, unit_gross: number, rates: Rate[]) {
  const taxInfo = pos.invertDeclaredGross(
    {
      taxes: rates.map((rate, index) => ({
        tax_rate_id: index + 1,
        name: rate.name,
        rate: rate.rate / 100,
        tax_type: rate.tax_type,
        is_inclusive: true,
      })),
    },
    unit_gross,
  );
  const item = pos.buildOrderItemSnapshot({
    item: {},
    productName: 'Producto',
    itemType: 'physical',
    quantity,
    lineUnits: quantity,
    unitBasePrice: taxInfo.base,
    finalUnitPrice: unit_gross,
    taxInfo,
    costPrice: null,
    catalogUnitPrice: null,
    catalogFinalPrice: null,
    isPriceOverridden: false,
  });
  pos.retaxPosOrderItemsAfterDiscount([item], 0);
  return { ...item, order_item_taxes: item.order_item_taxes.create };
}

/** La factura aceptada de esa orden (`createFromOrder`: base aparte, `is_inclusive` falso). */
function invoiceOf(item: any, rates: Rate[]) {
  const { lines, error } = projectOrderInvoiceLines([item], 0);
  if (error) throw new Error(error.code);
  const [line] = lines;
  const total_amount = line.base.plus(line.tax_total);
  return {
    id: SOURCE_ID,
    organization_id: 1,
    store_id: 100,
    accounting_entity_id: 3,
    invoice_type: 'sales_invoice',
    status: 'accepted',
    transmission_status: 'accepted',
    dian_status: 'accepted',
    related_invoice_id: null,
    credit_limit_reserved_at: null,
    sent_at: null,
    accepted_at: new Date('2026-12-28T12:00:00Z'),
    operation_type: null,
    profile_snapshot: null,
    subtotal_amount: line.base,
    discount_amount: line.discount,
    tax_amount: line.tax_total,
    total_amount,
    invoice_items: [
      {
        id: LINE_ID,
        invoice_id: SOURCE_ID,
        source_invoice_item_id: null as number | null,
        product_id: 10,
        product_variant_id: null,
        description: 'Producto',
        quantity: D(item.quantity),
        unit_price: D(item.unit_price),
        discount_amount: line.discount,
        tax_amount: line.tax_total,
        total_amount,
        is_inclusive: false,
        price_unit_quantity: null,
        unit_code: 'NIU',
        account_code: null,
        stock_units_consumed: null,
        serial_numbers_snapshot: null,
        aiu_component: null,
        financial_source_line_id: null,
        applied_price_tier_name: null,
      },
    ],
    // Una tarifa se guarda en la cabecera; varias, por línea.
    invoice_taxes: rates.map((rate, index) => ({
      invoice_item_id: rates.length > 1 ? LINE_ID : null,
      tax_rate_id: index + 1,
      tax_name: rate.name,
      tax_type: rate.tax_type,
      tax_rate: D(rate.rate),
      taxable_amount: line.base,
      tax_amount: line.tax_amounts[index],
      is_inclusive: false,
    })),
  };
}
type Invoice = ReturnType<typeof invoiceOf>;
const saleOf = (quantity: number, unit_gross: number, rates: Rate[]) =>
  invoiceOf(posLine(quantity, unit_gross, rates), rates);

function noteRow(id: number, status: string, note: RecalculatedNote) {
  return {
    id,
    organization_id: 1,
    store_id: 100,
    accounting_entity_id: 3,
    invoice_type: 'credit_note',
    status,
    transmission_status: 'draft',
    dian_status: 'pending',
    related_invoice_id: SOURCE_ID,
    credit_limit_reserved_at: null,
    sent_at: null,
    accepted_at: null,
    subtotal_amount: note.subtotal_amount,
    discount_amount: note.discount_amount,
    tax_amount: note.tax_amount,
    total_amount: note.total_amount,
    invoice_items: note.items.map((item, index) => ({ ...item, id: id * 10 + index, invoice_id: id })),
    invoice_taxes: note.taxes.map((tax) => ({
      ...tax,
      invoice_item_id: tax.line_index === undefined ? null : id * 10 + tax.line_index,
    })),
  };
}

function shop(invoice: Invoice) {
  const notes: ReturnType<typeof noteRow>[] = [];
  const prisma: any = {
    invoices: { findFirst: async () => invoice, findMany: async () => notes },
    fiscal_transmissions: { findMany: async () => [], findFirst: async () => null },
    dispatch_route_stops: { findFirst: async () => ({ dispatch_note: { order_id: 1 } }) },
  };
  prisma.withoutScope = () => prisma;
  const calculator = new InvoiceCalculatorService();
  const balance = new CreditNoteBalanceService(prisma);
  const service: any = Object.create(CreditNotesService.prototype);
  Object.assign(service, { prisma, calculator, credit_note_balance: balance });

  const assertFits = async (note: RecalculatedNote, own_id?: number) =>
    (balance as any).assertCandidateWithinRemaining(
      SOURCE_ID,
      note.candidate,
      await balance.remaining(SOURCE_ID, own_id),
    );
  /** Lo que hace `createNote`: recalcula con el saldo y comprueba el tope. */
  const create = async (quantity: number, status = 'validated') => {
    const items: CreateInvoiceNoteItemDto[] = [
      { source_invoice_item_id: LINE_ID, quantity, unit_price: Number(invoice.invoice_items[0].unit_price) },
    ];
    const note = recalculateNote(calculator, invoice as unknown as NoteSourceInvoiceSnapshot, items, {
      copy_full_line_tax: true,
      remaining_lines: await service.closingBalance(invoice),
    });
    await assertFits(note);
    notes.push(noteRow(900 + notes.length, status, note));
    return note;
  };
  return {
    service,
    balance,
    create,
    /** Crea las notas y, si nacen en borrador, las valida después en el orden pedido. */
    async credit(parts: number[], drafts?: Drafts) {
      const made: RecalculatedNote[] = [];
      for (const part of parts) made.push(await create(part, drafts ? 'draft' : 'validated'));
      if (drafts) {
        const order = notes.map((_, index) => index);
        for (const index of drafts === 'reverse' ? order.reverse() : order) {
          await assertFits(made[index], notes[index].id);
          notes[index].status = 'validated';
        }
      }
      return made;
    },
  };
}

const figures = (note: RecalculatedNote) =>
  [note.subtotal_amount, note.tax_amount, note.total_amount].map((value) => value.toFixed(2));

/** Vacío si las notas anulan la factura exacta; si no, qué quedó mal. */
async function problemOf(invoice: Invoice, parts: number[], drafts?: Drafts) {
  const { credit, balance } = shop(invoice);
  let made: RecalculatedNote[];
  try {
    made = await credit(parts, drafts);
  } catch (error) {
    return `rechazada: ${(error as Error).message}`;
  }
  for (const field of ['subtotal_amount', 'tax_amount', 'total_amount'] as const) {
    const sum = made.reduce((acc, note) => acc.plus(note[field]), ZERO);
    if (!sum.equals(invoice[field])) return `${field}: ${sum} de ${invoice[field]}`;
  }
  // Cada cuota de la nota pasa la misma holgura que la DIAN aplica (FAX07).
  for (const tax of made.flatMap((note) => note.calculated.lines[0].taxes)) {
    const drift = D(tax.tax_amount).minus(D(tax.taxable_amount).times(tax.tax_rate).dividedBy(100));
    if (drift.abs().greaterThan(DIAN_MONETARY_TOLERANCE)) return `FAX07: ${drift}`;
  }
  return (await balance.credited(SOURCE_ID)).fully_credited ? '' : 'queda saldo';
}

describe('QUI-1490 · nota por líneas de una venta de caja', () => {
  beforeEach(() => mockRequestContext());
  afterEach(() => jest.restoreAllMocks());

  it('la caja guarda impuesto por unidad × cantidad, y la factura lo copia', () => {
    const item = posLine(4, 40_000, [IVA19]);
    expect(item).toMatchObject({ unit_price: 33613.45, total_price: 134453.8, discount_amount: 0 });
    expect(item.order_item_taxes[0].tax_amount).toBe(25546.2);
    const invoice = invoiceOf(item, [IVA19]);
    expect([invoice.subtotal_amount, invoice.tax_amount, invoice.total_amount].map((v) => v.toFixed(2))).toEqual([
      '134453.80',
      '25546.20',
      '160000.00',
    ]);
  });

  it.each<[number, number, string[] | undefined]>([
    [4, 40_000, ['134453.80', '25546.20', '160000.00']],
    [10, 12_000, undefined],
  ])('línea completa: %s × $%s', async (quantity, unit_gross, expected) => {
    const invoice = saleOf(quantity, unit_gross, [IVA19]);
    const [note] = await shop(invoice).credit([quantity]);
    expect(figures(note)).toEqual(
      expected ?? [invoice.subtotal_amount, invoice.tax_amount, invoice.total_amount].map((v) => v.toFixed(2)),
    );
  });

  it.each<[string, Drafts]>([
    ['emitida', undefined],
    ['en borrador', 'same_order'],
    ['en borrador, validadas al revés', 'reverse'],
  ])('5 × $12.000 en 3 + 2 y de a una, la primera %s', async (_name, drafts) => {
    const invoice = saleOf(5, 12_000, [IVA19]);
    expect(await problemOf(invoice, [3, 2], drafts)).toBe('');
    expect(await problemOf(invoice, [1, 1, 1, 1, 1], drafts)).toBe('');
  });

  it.each(RATE_SETS.map((rates) => [rates.map((rate) => rate.name).join(' + '), rates] as const))(
    'precios en miles, de 2 a 150 unidades, con %s: sin rechazos ni centavos sobrantes',
    async (_name, rates) => {
      const failures: string[] = [];
      for (let unit_gross = 1_000; unit_gross <= 200_000; unit_gross += unit_gross < 50_000 ? 1_000 : 7_000) {
        for (const quantity of [2, 3, 4, 5, 10, 50, 150]) {
          const invoice = saleOf(quantity, unit_gross, rates);
          const halves = [Math.ceil(quantity / 2), Math.floor(quantity / 2)];
          const cases: Array<[number[], Drafts]> = [
            [[quantity], undefined],
            [halves, undefined],
            [halves, 'reverse'],
            [[quantity - 1, 1], undefined],
            ...(quantity <= 5 ? [[Array<number>(quantity).fill(1), undefined] as [number[], Drafts]] : []),
          ];
          for (const [parts, drafts] of cases) {
            const problem = await problemOf(invoice, parts, drafts);
            if (problem) failures.push(`${parts.join('+')} × ${unit_gross}: ${problem}`);
          }
        }
      }
      expect(failures).toEqual([]);
    },
    60_000,
  );

  it('150 unidades de a una también cierran', async () => {
    for (const unit_gross of [1_000, 12_000, 40_000, 157_000]) {
      expect(await problemOf(saleOf(150, unit_gross, [IVA19]), Array<number>(150).fill(1))).toBe('');
    }
  }, 60_000);

  it('la venta de la tienda en línea (`discount_amount` NULL) sigue cerrando', async () => {
    const failures: string[] = [];
    for (const rates of RATE_SETS) {
      for (let unit_gross = 1_000; unit_gross <= 60_000; unit_gross += 1_000) {
        for (const quantity of [2, 4, 5, 10]) {
          const invoice = invoiceOf({ ...posLine(quantity, unit_gross, rates), discount_amount: null }, rates);
          for (const parts of [[quantity], [quantity - 1, 1]]) {
            const problem = await problemOf(invoice, parts);
            if (problem) failures.push(`${parts.join('+')} × ${unit_gross}: ${problem}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('la entrega parcial de ruta que devuelve lo último cierra igual', async () => {
    const invoice = saleOf(5, 12_000, [IVA19]);
    const { service, create, balance } = shop(invoice);
    const first = await create(3);
    const unit_price = Number(invoice.invoice_items[0].unit_price);
    service.undeliveredReturns = async () => [
      {
        id: 70,
        replaced: false,
        credit_note: null,
        dispatch_note: { dispatch_number: 'RM-1' },
        items: [{ order_item_id: 1, product_name: 'Producto', quantity: 2 }],
        proposal: {
          invoice: { id: SOURCE_ID },
          items: [{ source_invoice_item_id: LINE_ID, quantity: 2, unit_price }],
        },
      },
    ];
    const dto = await service.withUndeliveredItems({ related_invoice_id: SOURCE_ID, return_dispatch_note_id: 70 });
    const preview = await service.previewNote(SOURCE_ID, dto.items);
    expect(first.total_amount.plus(preview.total_amount).toFixed(2)).toBe(invoice.total_amount.toFixed(2));
    const note = await create(dto.items[0].quantity);
    expect(note.total_amount.toNumber()).toBe(preview.total_amount);
    expect((await balance.credited(SOURCE_ID)).fully_credited).toBe(true);
  });

  describe('límite: la holgura de ±$2,00 con que se valida la factura', () => {
    const taxed = (tax: Prisma.Decimal.Value) => {
      const invoice = saleOf(4, 40_000, [IVA19]);
      const total_amount = invoice.subtotal_amount.plus(tax);
      return {
        ...invoice,
        tax_amount: D(tax),
        total_amount,
        invoice_items: [{ ...invoice.invoice_items[0], tax_amount: D(tax), total_amount }],
        invoice_taxes: [{ ...invoice.invoice_taxes[0], tax_amount: D(tax) }],
      };
    };

    // 134.453,80 × 19 % = 25.546,22.
    it('una cuota a $2,00 se copia; a $2,01 es un dato incoherente y se recalcula', async () => {
      const [copied] = await shop(taxed('25548.22')).credit([4]);
      expect(copied.tax_amount.toFixed(2)).toBe('25548.22');
      const [recalculated] = await shop(taxed('25548.23')).credit([4]);
      expect(recalculated.tax_amount.toFixed(2)).toBe('25546.22');
    });

    it('nunca acredita más que lo facturado', async () => {
      await expect(shop(taxed('25544.21')).credit([4])).rejects.toThrow();
      await expect(shop(saleOf(5, 12_000, [IVA19])).credit([3, 3])).rejects.toThrow();
    });
  });
});
