import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1159 — el abono inicial de una venta a crédito se contabiliza por el
 * mismo carril que un abono a cuota (DR caja/banco / CR CxC). Cuando el abono
 * fue una transferencia con cuenta de destino, el débito va a la cuenta PUC de
 * ESE banco (mismo orden de resolución que la contrapartida de la factura).
 */
describe('AutoEntryService.onInstallmentPaymentReceived — abono inicial con cuenta bancaria (QUI-1159)', () => {
  const CODES: Record<string, string> = {
    'payment.received.cash': '110505',
    'payment.received.bank': '111005',
    'installment_payment.received.accounts_receivable': '130505',
  };

  const build = (opts: {
    methodName: string;
    bankChart?: { code: string; accepts_entries: boolean; is_active: boolean } | null;
  }) => {
    const mapping = {
      resolveForPosting: jest.fn(async (_o: number, key: string) =>
        CODES[key] ? { account_code: CODES[key], source: 'default' } : null,
      ),
    };
    const bankFindFirst = jest.fn().mockResolvedValue(
      opts.bankChart === undefined ? null : { chart_account: opts.bankChart },
    );
    const prisma = {
      store_payment_methods: {
        findUnique: jest.fn().mockResolvedValue({
          system_payment_method: { name: opts.methodName },
        }),
      },
      withoutScope: () => ({ bank_accounts: { findFirst: bankFindFirst } }),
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
    return { service, create, bankFindFirst };
  };

  const base = {
    credit_id: 42,
    installment_id: 0,
    payment_id: 901,
    amount: 500000,
    store_id: 1,
    organization_id: 7,
    store_payment_method_id: 3,
    credit_number: 'ORD-42',
    installment_number: 0,
    customer_id: 9,
    order_id: 42,
  };

  const linesOf = (create: jest.SpyInstance) =>
    (create.mock.calls[0][0] as any).lines.filter(Boolean);

  it('transferencia con cuenta contabilizable: DR la cuenta PUC del banco / CR CxC, balanceado', async () => {
    const { service, create, bankFindFirst } = build({
      methodName: 'bank_transfer',
      bankChart: { code: '11100510', accepts_entries: true, is_active: true },
    });

    await service.onInstallmentPaymentReceived({
      ...base,
      bank_account_id: 12,
      description: 'Abono inicial - Venta a crédito ORD-42',
    });

    expect(bankFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 12, organization_id: 7 } }),
    );
    const arg = create.mock.calls[0][0] as any;
    expect(arg.source_type).toBe('installment_payment');
    expect(arg.source_id).toBe(901);
    expect(arg.description).toBe('Abono inicial - Venta a crédito ORD-42');
    expect(linesOf(create)).toEqual([
      expect.objectContaining({ account_code: '11100510', debit_amount: 500000, credit_amount: 0 }),
      expect.objectContaining({ account_code: '130505', debit_amount: 0, credit_amount: 500000 }),
    ]);
  });

  it('cuenta bancaria sin PUC contabilizable: cae a la cuenta del medio de pago (Bancos)', async () => {
    const { service, create } = build({
      methodName: 'bank_transfer',
      bankChart: { code: '1110', accepts_entries: false, is_active: true },
    });

    await service.onInstallmentPaymentReceived({ ...base, bank_account_id: 12 });

    expect(linesOf(create)[0]).toEqual(
      expect.objectContaining({ account_code: '111005', debit_amount: 500000 }),
    );
  });

  it('efectivo sin cuenta: igual que antes (DR Caja), sin consultar bancos', async () => {
    const { service, create, bankFindFirst } = build({ methodName: 'cash' });

    await service.onInstallmentPaymentReceived(base);

    expect(bankFindFirst).not.toHaveBeenCalled();
    const arg = create.mock.calls[0][0] as any;
    expect(arg.description).toBe('Abono cuota #0 - Crédito ORD-42');
    expect(linesOf(create)).toEqual([
      expect.objectContaining({ account_code: '110505', debit_amount: 500000 }),
      expect.objectContaining({ account_code: '130505', credit_amount: 500000 }),
    ]);
  });
});
