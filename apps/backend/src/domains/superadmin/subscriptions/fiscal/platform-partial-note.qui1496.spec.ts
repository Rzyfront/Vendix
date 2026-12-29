import { inclusiveNoteLineTotal } from '../../../../common/money-kernel/inclusive-note-line';
import { dianSum } from '../../../../common/money-kernel/dian-money';
import { PlatformCreditNotesService } from './platform-credit-notes.service';
import { SubscriptionFiscalService } from './subscription-fiscal.service';

/**
 * QUI-1496 — la nota crédito parcial de una factura con impuesto incluido
 * devuelve el valor elegido. Corre con el motor real de la factura; sólo se
 * simulan la base de datos y la emisión. No se llama a la DIAN.
 */
type Tax = { tax_type: string; rate: number; is_inclusive: boolean };
type Item = {
  description: string;
  quantity: number;
  unit_price: number;
  discount_amount?: number;
  taxes?: Tax[];
};
type NoteItem = {
  description: string;
  quantity: number;
  unit_price: number;
  source_position?: number;
};

const IVA_IN: Tax = { tax_type: 'IVA', rate: 0.19, is_inclusive: true };
const IVA_EX: Tax = { tax_type: 'IVA', rate: 0.19, is_inclusive: false };
const INC_IN: Tax = { tax_type: 'INC', rate: 0.08, is_inclusive: true };

const engine: any = Object.create(SubscriptionFiscalService.prototype);
const cents = (v: unknown) => Math.round(Number(v) * 100);

/** Factura aceptada y sus notas, en memoria. */
function invoice(items: Item[]) {
  const issued = engine.computePlatformInvoiceTotals({ items });
  const notes: any[] = [];
  const requests: any[] = [];
  const original = {
    id: 5,
    document_number: 'FV5',
    cufe: 'cufe-5',
    issue_date: '2026-12-01',
    total: issued.payable,
    currency: 'COP',
    provider_data: {
      items: issued.lineItems,
      taxes: issued.lineItems.flatMap((l: any) => l.taxes ?? []),
      subtotal_amount: issued.subtotal,
      tax_amount: issued.taxTotal,
      discount_amount: issued.discountTotal,
    },
    lines: issued.snapshotItems,
    customer: null,
    tax_breakdown: issued.taxBreakdown,
    counterpart_account_code: null,
  };
  const fiscal = {
    loadPlatformNoteOriginal: async () => original,
    sumCreditedNotes: async () => notes.map((n) => n.payable),
    listCreditedNoteLines: async () => notes.flatMap((n) => n.snapshotItems),
    listPlatformNotes: async () => [],
    computePlatformInvoiceTotals: (dto: unknown) => engine.computePlatformInvoiceTotals(dto),
    issuePlatformNote: async ({ computation, request_items, request_key }: any) => {
      notes.push(computation);
      requests.push({ request_items, request_key });
      return { transmission_id: notes.length };
    },
  };
  const row = {
    id: 5,
    document_type: 'sales_invoice',
    source_type: 'platform_invoice',
    document_number: 'FV5',
    cufe: 'cufe-5',
    dian_status: 'accepted',
  };
  const svc = new PlatformCreditNotesService(
    { withoutScope: () => ({ fiscal_transmissions: { findFirst: async () => row } }) } as any,
    {
      requirePlatformContext: async () => ({ organization_id: 1, accounting_entity_id: 9 }),
    } as any,
    fiscal as any,
    { log: async () => undefined } as any,
    {} as any,
  );
  const send = async (note_items: NoteItem[], type: 'credit' | 'debit' = 'credit') => {
    const dto: any = {
      related_invoice_id: 5,
      note_concept_code: '1',
      reason: 'Corrección',
      items: note_items,
      request_key: 'clave-1',
    };
    await (type === 'credit' ? svc.createCreditNote(dto, 1) : svc.createDebitNote(dto, 1));
    return notes[notes.length - 1];
  };
  /** Lo que hace la pantalla: parte de las líneas que entrega el servidor. */
  const credit = async (quantities: Record<number, number>) => {
    const { lines } = await svc.getNotesOverview(5);
    const chosen = Object.entries(quantities).map(([position, quantity]) => ({
      line: lines[Number(position) - 1],
      quantity,
    }));
    const estimated = dianSum(
      chosen.map(({ line, quantity }) =>
        inclusiveNoteLineTotal(
          { quantity, unit_price: line.unit_price },
          line.inclusive!.taxes,
          line.inclusive,
        ),
      ),
    );
    const note = await send(
      chosen.map(({ line, quantity }) => ({
        description: line.description,
        quantity,
        unit_price: line.unit_price,
        source_position: line.inclusive!.source_position,
      })),
    );
    return { note, estimated };
  };
  return { svc, notes, requests, issued, send, credit };
}

/** Una sola cifra en XML, PDF y contabilidad. */
function expectSameFigure(note: any, total: string) {
  expect(note.payable).toBe(total);
  expect(dianSum([note.subtotal, note.taxTotal])).toBe(total);
  expect(dianSum(note.lineItems.map((l: any) => l.total_amount))).toBe(total);
  expect(
    dianSum(
      note.snapshotItems.flatMap((l: any) => [
        l.line_total,
        ...l.taxes.map((t: any) => t.tax_amount),
      ]),
    ),
  ).toBe(total);
  expect(dianSum([note.subtotal, ...note.taxBreakdown.map((t: any) => t.amount)])).toBe(total);
  const currency = 'COP';
  expect(() =>
    engine.assertPlatformTotalsCoherent({
      currency,
      items: note.lineItems,
      taxes: note.lineItems.flatMap((l: any) => l.taxes ?? []),
      subtotal_amount: note.subtotal,
      tax_amount: note.taxTotal,
      discount_amount: note.discountTotal,
      total_amount: note.payable,
    }),
  ).not.toThrow();
}

const HOURS: Item = {
  description: 'Horas de soporte',
  quantity: 4,
  unit_price: 40000,
  taxes: [IVA_IN],
};

describe('Nota crédito parcial con impuesto incluido (QUI-1496)', () => {
  it('la pantalla recibe el precio cobrado, no el que se firmó sin IVA', async () => {
    const { svc, issued } = invoice([HOURS]);
    expect(issued.snapshotItems[0].unit_price).toBeCloseTo(33613.445, 3);
    const { lines } = await svc.getNotesOverview(5);
    expect(lines[0].unit_price).toBe(40000);
    expect(lines[0].inclusive).toMatchObject({ source_position: 1, discount_amount: 0 });
  });

  it('las líneas completas de $160.000 salen por $160.000,00', async () => {
    const { credit } = invoice([HOURS]);
    const { note, estimated } = await credit({ 1: 4 });
    expectSameFigure(note, '160000.00');
    expect([note.subtotal, note.taxTotal]).toEqual(['134453.78', '25546.22']);
    expect(estimated).toBe('160000.00');
  });

  it('1 de 4 horas de $40.000 sale por $40.000,00', async () => {
    const { credit } = invoice([HOURS]);
    const { note, estimated } = await credit({ 1: 1 });
    expectSameFigure(note, '40000.00');
    expect(estimated).toBe('40000.00');
  });

  it.each<[string, Item[], Array<Record<number, number>>]>([
    ['4 horas de a una', [HOURS], [{ 1: 1 }, { 1: 1 }, { 1: 1 }, { 1: 1 }]],
    ['1 + 3 horas', [HOURS], [{ 1: 1 }, { 1: 3 }]],
    [
      'descuento que no reparte exacto',
      [{ ...HOURS, quantity: 3, discount_amount: 10000 }],
      [{ 1: 1 }, { 1: 1 }, { 1: 1 }],
    ],
    [
      'cantidades y precio con decimales',
      [{ ...HOURS, quantity: 2.5, unit_price: 64000.01 }],
      [{ 1: 0.3333 }, { 1: 0.6667 }, { 1: 1.5 }],
    ],
    [
      'precio de 4 decimales',
      [{ ...HOURS, quantity: 1000, unit_price: 1.2345 }],
      [{ 1: 333 }, { 1: 333 }, { 1: 334 }],
    ],
    [
      'dos líneas, con consumo incluido',
      [
        { description: 'A', quantity: 3, unit_price: 17, taxes: [INC_IN] },
        { description: 'B', quantity: 2, unit_price: 20, discount_amount: 3, taxes: [INC_IN] },
      ],
      [{ 1: 1 }, { 1: 2, 2: 1 }, { 2: 1 }],
    ],
  ])('varias notas completan la factura sin pasarse: %s', async (_name, items, parts) => {
    const { credit, notes, issued } = invoice(items);
    for (const part of parts) {
      const { note, estimated } = await credit(part);
      expectSameFigure(note, estimated);
      const credited = notes.reduce((sum, n) => sum + cents(n.payable), 0);
      expect(credited).toBeLessThanOrEqual(cents(issued.payable));
    }
    expect(dianSum(notes.map((n) => n.payable))).toBe(issued.payable);
    await expect(credit({ 1: 1 })).rejects.toMatchObject({
      errorCode: 'INVOICING_CREDIT_NOTE_001',
    });
  });

  it('barrido: la línea completa y las partes cierran con cualquier precio y descuento', async () => {
    for (let k = 1; k <= 150; k++) {
      const quantity = (k % 7) + 2;
      const unit_price = 1000 * k + (k % 100) / 100;
      const discount_amount = k % 3 === 0 ? 137.77 + k : 0;
      const items = [{ ...HOURS, quantity, unit_price, discount_amount }];

      const full = invoice(items);
      expect((await full.credit({ 1: quantity })).note.payable).toBe(full.issued.payable);

      const parts = invoice(items);
      for (let n = 0; n < quantity; n++) {
        const { note, estimated } = await parts.credit({ 1: 1 });
        expect(note.payable).toBe(estimated);
      }
      expect(dianSum(parts.notes.map((n) => n.payable))).toBe(parts.issued.payable);
    }
  });

  it('un precio escrito a mano se devuelve tal cual, aunque la factura tenga descuento', async () => {
    const { send } = invoice([{ ...HOURS, discount_amount: 10000 }]);
    const note = await send([
      { description: 'Ajuste', quantity: 1, unit_price: 5000, source_position: 1 },
    ]);
    expectSameFigure(note, '5000.00');
  });

  it('una nota previa con otro precio no altera la siguiente', async () => {
    const { send, credit } = invoice([HOURS]);
    await send([{ description: 'Ajuste', quantity: 3, unit_price: 100, source_position: 1 }]);
    expectSameFigure((await credit({ 1: 1 })).note, '40000.00');
  });

  it('repetir el pedido ajusta el centavo, pero lo pedido sigue siendo lo mismo', async () => {
    const { credit, notes, requests } = invoice([
      { ...HOURS, quantity: 2, unit_price: 1000, discount_amount: 100.01 },
    ]);
    await credit({ 1: 1 });
    await credit({ 1: 1 });
    expect(notes.map((n) => n.payable)).toEqual(['950.00', '949.99']);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[0].request_key).toBe('clave-1');
  });

  it('no ofrece la línea de regalo y las demás conservan su posición', async () => {
    const gift = { ...HOURS, description: 'Regalo', quantity: 1, unit_price: 50000 };
    const { svc, send, issued } = invoice([{ ...gift, discount_amount: 50000 }, HOURS]);
    expect(issued.payable).toBe('160000.00');
    const { lines } = await svc.getNotesOverview(5);
    expect(lines).toHaveLength(1);
    // La pantalla toma de aquí los impuestos de una línea agregada a mano.
    expect(lines[0].inclusive).toMatchObject({ source_position: 2, taxes: [IVA_IN] });
    const note = await send([
      { description: 'Horas', quantity: 4, unit_price: 40000, source_position: 2 },
    ]);
    expectSameFigure(note, '160000.00');
  });

  it('rechaza una línea que no es de la factura o que viene repetida', async () => {
    const line = { description: 'Horas', quantity: 1, unit_price: 40000 };
    const { send, notes } = invoice([HOURS]);
    await expect(send([{ ...line, source_position: 9 }])).rejects.toMatchObject({
      errorCode: 'INVOICING_VALIDATE_001',
    });
    await expect(
      send([
        { ...line, source_position: 1 },
        { ...line, source_position: 1 },
      ]),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_VALIDATE_001' });
    expect(notes).toHaveLength(0);
  });

  it('la nota débito cobra el valor escrito, con el impuesto adentro', async () => {
    const { send } = invoice([HOURS]);
    const note = await send(
      [{ description: 'Intereses', quantity: 1, unit_price: 160000 }],
      'debit',
    );
    expectSameFigure(note, '160000.00');
  });

  it('con IVA adicional nada cambia: mismo precio, mismo cálculo', async () => {
    const { svc, send } = invoice([{ ...HOURS, taxes: [IVA_EX] }]);
    const { lines } = await svc.getNotesOverview(5);
    expect(lines[0]).toMatchObject({ unit_price: 40000, tax_rate: 19, inclusive: null });
    const note = await send([{ description: 'Horas', quantity: 1, unit_price: 40000 }]);
    expectSameFigure(note, '47600.00');
    expect(note.snapshotItems[0]).not.toHaveProperty('source_position');
  });
});
