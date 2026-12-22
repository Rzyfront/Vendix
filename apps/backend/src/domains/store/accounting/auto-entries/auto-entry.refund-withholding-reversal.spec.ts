import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-576 (P0-2, regla A) — devolución de una venta POS de contado a un
 * cliente agente retenedor.
 *
 * Venta: 100.000 (84.034 + IVA 15.966). El cliente retuvo 2.689,09
 * (retefuente 2.100,85 + reteica 588,24) y pagó 97.310,91.
 *
 * Al devolver, sale de caja el NETO y la retención sufrida se reversa en
 * proporción (CR 1355xx):
 *   DR ingreso + DR IVA (bruto) = CR caja (neto) + CR 1355xx (reversa).
 */
describe('AutoEntryService.onRefundCompleted — reversa de retención sufrida (QUI-576 P0-2)', () => {
  const MAPPINGS: Record<string, string> = {
    'refund.completed.revenue': '417501',
    'refund.completed.vat_payable': '240802',
    'refund.completed.cash': '110505',
    'refund.completed.bank_transfer': '111005',
    'withholding.suffered.retefuente_receivable': '135515',
    'withholding.suffered.reteiva_receivable': '135517',
    'withholding.suffered.reteica_receivable': '135518',
    'withholding.practiced.retefuente_payable': '236525',
  };

  // Carril NC: una nota crédito POS ya posteada reversó `noteTotal` contra la
  // cuenta de caja 110505; `refundRows` son los refunds completados de la orden.
  type Lane = {
    noteTotal: number;
    refundRows: Array<{
      id: number;
      amount: number;
      subtotal_refund: number;
      tax_refund: number;
      shipping_refund: number;
    }>;
  };

  const build = (lane?: Lane) => {
    const prisma = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      withoutScope: jest.fn().mockReturnValue({
        accounting_entries: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue(
            lane
              ? [
                  {
                    id: 900,
                    total_credit: lane.noteTotal,
                    accounting_entry_lines: [
                      { credit_amount: lane.noteTotal, account: { code: '110505' } },
                    ],
                  },
                ]
              : [],
          ),
        },
        invoices: {
          findMany: jest.fn().mockResolvedValue(lane ? [{ id: 9 }] : []),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        refunds: { findMany: jest.fn().mockResolvedValue(lane?.refundRows ?? []) },
        return_orders: { findMany: jest.fn().mockResolvedValue([]) },
        order_events: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    };
    const mapping = {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        MAPPINGS[key] ? { account_code: MAPPINGS[key], source: 'default' } : null,
      ),
    };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, create };
  };

  // El concepto trae la cuenta del RETENEDOR (2365/2368): la sufrida la ignora
  // y va por su mapping de activo, igual que en `payment.received`.
  const suffered = (
    type: 'retefuente' | 'reteiva' | 'reteica',
    concept_code: string,
    amount: number,
    account_code: string,
  ) => ({
    withholding_type: type,
    concept_code,
    rate: 0,
    base: 0,
    amount,
    role: 'suffered' as const,
    account_role: `withholding.suffered.${type}_receivable`,
    account_code,
  });

  const cents = (n: number) => Math.round(n * 100);
  const totals = (lines: any[]) => ({
    debit: lines.reduce((sum, line) => sum + cents(line.debit_amount), 0),
    credit: lines.reduce((sum, line) => sum + cents(line.credit_amount), 0),
  });
  const postedLines = (create: jest.SpyInstance) =>
    (create.mock.calls[0][0] as any).lines.filter(Boolean);

  it('la devolución debita la cuenta de devoluciones de su clave aunque el producto declare cuenta de ingreso', async () => {
    const { service, create } = build();
    const refund_items = {
      findMany: jest.fn().mockResolvedValue([
        {
          refund_amount: 100000,
          tax_amount: 15966,
          order_items: {
            products: { account_code: '414010', product_categories: [] },
            product_variants: null,
          },
        },
      ]),
    };
    (service as any).prisma.withoutScope = jest.fn().mockReturnValue({
      ...(service as any).prisma.withoutScope(),
      refund_items,
    });

    await service.onRefundCompleted({
      refund_id: 72,
      organization_id: 6,
      store_id: 10,
      amount: 100000,
      tax_amount: 15966,
      subtotal: 84034,
      shipping: 0,
      effective_channel: 'cash',
      refund_method: 'cash',
    });

    const lines = postedLines(create);
    expect(lines).toContainEqual(
      expect.objectContaining({ account_code: '417501', debit_amount: 84034, credit_amount: 0 }),
    );
    expect(lines.find((l: any) => l.account_code === '414010')).toBeUndefined();
    expect(refund_items.findMany).not.toHaveBeenCalled();
  });

  it('devolución total: CR caja 97.310,91 + CR 135515/135518 2.689,09 = DR ingreso + DR IVA 100.000', async () => {
    const { service, create } = build();

    await service.onRefundCompleted({
      refund_id: 71,
      organization_id: 6,
      store_id: 10,
      amount: 97310.91,
      tax_amount: 15966,
      subtotal: 84034,
      shipping: 0,
      effective_channel: 'cash',
      refund_method: 'cash',
      withholding_reversal: [
        suffered('retefuente', 'RETCOMP-025', 2100.85, '2365'),
        suffered('reteica', 'RETEICABOG-966', 588.24, '2368'),
      ] as any,
    });

    const lines = postedLines(create);
    expect(totals(lines)).toEqual({ debit: cents(100000), credit: cents(100000) });
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '417501', debit_amount: 84034 }),
        expect.objectContaining({ account_code: '240802', debit_amount: 15966 }),
        expect.objectContaining({ account_code: '135515', credit_amount: 2100.85 }),
        expect.objectContaining({ account_code: '135518', credit_amount: 588.24 }),
        expect.objectContaining({ account_code: '110505', credit_amount: 97310.91 }),
      ]),
    );
    expect(
      lines.some((line: any) => ['2365', '2368'].includes(line.account_code)),
    ).toBe(false);
  });

  it('devolución parcial (mitad): cuadra al centavo con la reversa proporcional', async () => {
    const { service, create } = build();
    // Mitad de la venta: 42.017 + IVA 7.983 = 50.000. Reversa 1.344,55
    // (1.050,43 + 294,12); sale de caja 48.655,45.
    await service.onRefundCompleted({
      refund_id: 72,
      organization_id: 6,
      store_id: 10,
      amount: 48655.45,
      tax_amount: 7983,
      subtotal: 42017,
      shipping: 0,
      effective_channel: 'cash',
      withholding_reversal: [
        suffered('retefuente', 'RETCOMP-025', 1050.43, '2365'),
        suffered('reteica', 'RETEICABOG-966', 294.12, '2368'),
      ] as any,
    });

    const lines = postedLines(create);
    expect(totals(lines)).toEqual({ debit: cents(50000), credit: cents(50000) });
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '417501', debit_amount: 42017 }),
        expect.objectContaining({ account_code: '240802', debit_amount: 7983 }),
        expect.objectContaining({ account_code: '135515', credit_amount: 1050.43 }),
        expect.objectContaining({ account_code: '135518', credit_amount: 294.12 }),
        expect.objectContaining({ account_code: '110505', credit_amount: 48655.45 }),
      ]),
    );
  });

  it('sin retención: asiento histórico (DR ingreso + DR IVA = CR caja por amount), sin líneas 1355', async () => {
    const { service, create } = build();

    await service.onRefundCompleted({
      refund_id: 73,
      organization_id: 6,
      store_id: 10,
      amount: 100000,
      tax_amount: 15966,
      subtotal: 84034,
      shipping: 0,
      effective_channel: 'cash',
    });

    const lines = postedLines(create);
    expect(lines).toEqual([
      expect.objectContaining({ account_code: '417501', debit_amount: 84034, credit_amount: 0 }),
      expect.objectContaining({ account_code: '240802', debit_amount: 15966, credit_amount: 0 }),
      expect.objectContaining({ account_code: '110505', debit_amount: 0, credit_amount: 100000 }),
    ]);
  });

  it('withholding_reversal vacío se comporta igual que ausente', async () => {
    const a = build();
    const b = build();
    const base = {
      refund_id: 74,
      organization_id: 6,
      store_id: 10,
      amount: 100000,
      tax_amount: 15966,
      subtotal: 84034,
      shipping: 0,
      effective_channel: 'bank_transfer',
    };
    await a.service.onRefundCompleted(base);
    await b.service.onRefundCompleted({ ...base, withholding_reversal: [] });
    expect(b.create.mock.calls[0][0]).toEqual(a.create.mock.calls[0][0]);
  });

  // ---------------------------------------------------------------------
  // P1-1 — cancelación de una orden pagada con retención
  // ---------------------------------------------------------------------
  describe('cancelación de orden pagada con retención (P1-1)', () => {
    // Lo que la venta debitó a cada 1355xx (payment.received).
    const SALE_135515 = 2100.85;
    const SALE_135518 = 588.24;
    const creditTo = (lines: any[], code: string) =>
      lines
        .filter((l) => l.account_code === code)
        .reduce((sum, l) => sum + cents(l.credit_amount), 0);

    it('cancelación total: amount neto 97.310,91, bruto completo; la 1355 queda en cero y cuadra al centavo', async () => {
      const { service, create } = build();

      await service.onRefundCompleted({
        refund_id: 80,
        order_id: 500,
        organization_id: 6,
        store_id: 10,
        amount: 97310.91,
        tax_amount: 15966,
        subtotal: 84034,
        shipping: 0,
        effective_channel: 'cash',
        refund_method: 'cash',
        withholding_reversal: [
          suffered('retefuente', 'RETCOMP-025', SALE_135515, '2365'),
          suffered('reteica', 'RETEICABOG-966', SALE_135518, '2368'),
        ] as any,
      });

      const lines = postedLines(create);
      const t = totals(lines);
      expect(t.debit).toBe(t.credit);
      expect(t.debit).toBe(cents(100000));
      // Acreditado a cada 1355xx == lo que la venta debitó => saldo cero.
      expect(creditTo(lines, '135515')).toBe(cents(SALE_135515));
      expect(creditTo(lines, '135518')).toBe(cents(SALE_135518));
      expect(creditTo(lines, '110505')).toBe(cents(97310.91));
      expect(
        lines.some((l: any) => /^(2365|2367|2368)/.test(l.account_code)),
      ).toBe(false);
    });

    it('cancelación parcial de un tramo (60.000 de 100.000): cada tramo cuadra y, sumados, dejan la 1355 en cero', async () => {
      const first = build();
      await first.service.onRefundCompleted({
        refund_id: 81,
        order_id: 500,
        organization_id: 6,
        store_id: 10,
        amount: 58386.55,
        tax_amount: 9579.83,
        subtotal: 50420.17,
        shipping: 0,
        effective_channel: 'cash',
        withholding_reversal: [
          suffered('retefuente', 'RETCOMP-025', 1260.51, '2365'),
          suffered('reteica', 'RETEICABOG-966', 352.94, '2368'),
        ] as any,
      });
      const second = build();
      await second.service.onRefundCompleted({
        refund_id: 82,
        order_id: 500,
        organization_id: 6,
        store_id: 10,
        amount: 38924.36,
        tax_amount: 6386.17,
        subtotal: 33613.83,
        shipping: 0,
        effective_channel: 'cash',
        withholding_reversal: [
          suffered('retefuente', 'RETCOMP-025', 840.34, '2365'),
          suffered('reteica', 'RETEICABOG-966', 235.3, '2368'),
        ] as any,
      });

      const l1 = postedLines(first.create);
      const l2 = postedLines(second.create);
      expect(totals(l1)).toEqual({ debit: cents(60000), credit: cents(60000) });
      expect(totals(l2)).toEqual({ debit: cents(40000), credit: cents(40000) });
      expect(creditTo(l1, '135515') + creditTo(l2, '135515')).toBe(cents(SALE_135515));
      expect(creditTo(l1, '135518') + creditTo(l2, '135518')).toBe(cents(SALE_135518));
    });
  });

  // ---------------------------------------------------------------------
  // P2-4 — carril nota crédito (la NC ya reversó la venta por el bruto)
  // ---------------------------------------------------------------------
  describe('carril NC con retención (P2-4)', () => {
    const noWithholdingPayable = (lines: any[]) =>
      lines.every((l: any) => !/^(2365|2367|2368)/.test(l.account_code));

    it('devolución total por el mismo canal (caja): DR 110505 bruto = CR 1355xx + CR 110505 neto', async () => {
      const { service, create } = build({
        noteTotal: 100000,
        refundRows: [
          { id: 90, amount: 100000, subtotal_refund: 84034, tax_refund: 15966, shipping_refund: 0 },
        ],
      });

      const result: any = await service.onRefundCompleted({
        refund_id: 90,
        order_id: 501,
        organization_id: 6,
        store_id: 10,
        amount: 97310.91,
        tax_amount: 15966,
        subtotal: 84034,
        shipping: 0,
        effective_channel: 'cash',
        refund_method: 'cash',
        withholding_reversal: [
          suffered('retefuente', 'RETCOMP-025', 2100.85, '2365'),
          suffered('reteica', 'RETEICABOG-966', 588.24, '2368'),
        ] as any,
      });

      expect(result?.skipped).toBeUndefined();
      expect(create.mock.calls[0][0]).toEqual(
        expect.objectContaining({ source_type: 'refund.reclassification' }),
      );
      const lines = postedLines(create);
      expect(totals(lines)).toEqual({ debit: cents(100000), credit: cents(100000) });
      expect(lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ account_code: '110505', debit_amount: 100000 }),
          expect.objectContaining({ account_code: '135515', credit_amount: 2100.85 }),
          expect.objectContaining({ account_code: '135518', credit_amount: 588.24 }),
          expect.objectContaining({ account_code: '110505', credit_amount: 97310.91 }),
        ]),
      );
      expect(noWithholdingPayable(lines)).toBe(true);
    });

    it('devolución parcial (mitad) por banco: reclasifica el bruto, devuelve el neto por 111005 y reversa 1355xx', async () => {
      const { service, create } = build({
        noteTotal: 50000,
        refundRows: [
          { id: 91, amount: 50000, subtotal_refund: 42017, tax_refund: 7983, shipping_refund: 0 },
        ],
      });

      await service.onRefundCompleted({
        refund_id: 91,
        order_id: 501,
        organization_id: 6,
        store_id: 10,
        amount: 48655.45,
        tax_amount: 7983,
        subtotal: 42017,
        shipping: 0,
        effective_channel: 'bank_transfer',
        refund_method: 'bank_transfer',
        withholding_reversal: [
          suffered('retefuente', 'RETCOMP-025', 1050.43, '2365'),
          suffered('reteica', 'RETEICABOG-966', 294.12, '2368'),
        ] as any,
      });

      const lines = postedLines(create);
      expect(totals(lines)).toEqual({ debit: cents(50000), credit: cents(50000) });
      expect(lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ account_code: '110505', debit_amount: 50000 }),
          expect.objectContaining({ account_code: '135515', credit_amount: 1050.43 }),
          expect.objectContaining({ account_code: '135518', credit_amount: 294.12 }),
          expect.objectContaining({ account_code: '111005', credit_amount: 48655.45 }),
        ]),
      );
      expect(noWithholdingPayable(lines)).toBe(true);
    });
  });
});
