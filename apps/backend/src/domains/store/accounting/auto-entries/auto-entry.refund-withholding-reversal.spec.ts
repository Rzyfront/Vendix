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

  const build = () => {
    const prisma = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      withoutScope: jest.fn().mockReturnValue({
        accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    };
    const mapping = {
      getMapping: jest.fn(async (_org: number, key: string) =>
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
});
