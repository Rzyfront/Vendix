import { AutoEntryService } from './auto-entry.service';

describe('AutoEntryService · anticipo consumible de estaciones', () => {
  const CODES: Record<string, string> = {
    'service_deposit.cash': '1105',
    'service_deposit.bank': '1110',
    'service_deposit.customer_advance': '2805',
    'service_deposit.refund_cash': '1105',
    'service_deposit.refund_bank': '1110',
  };

  const build = (bank: any = null) => {
    const mapping = {
      resolveForPosting: jest.fn(async (_o: number, key: string) =>
        CODES[key] ? { account_code: CODES[key], source: 'default' } : null,
      ),
    };
    const service = new AutoEntryService(
      {
        withoutScope: () => ({
          bank_accounts: { findFirst: jest.fn(async () => bank) },
          service_deposits: { findMany: jest.fn(async () => []) },
        }),
      } as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, create, mapping };
  };

  const base = {
    deposit_id: 51,
    organization_id: 1,
    store_id: 3,
    amount: 400000,
    booking_id: 70,
    session_id: null,
    customer: { id: 9, type: 'customer' as const },
  };

  it('recibir el anticipo en efectivo va a 2805 y no a ingresos: DR caja / CR 2805', async () => {
    const { service, create } = build();

    await service.onServiceDepositReceived({ ...base, payment_method_type: 'cash' });

    const arg = create.mock.calls[0][0] as any;
    expect(arg.source_type).toBe('service_deposit.received');
    expect(arg.source_id).toBe(51);
    const [dr, cr] = arg.lines;
    expect(dr).toMatchObject({ account_code: '1105', debit_amount: 400000, credit_amount: 0 });
    expect(cr).toMatchObject({ account_code: '2805', debit_amount: 0, credit_amount: 400000 });
    expect(arg.lines).toHaveLength(2);
    const debits = arg.lines.reduce((s: number, l: any) => s + l.debit_amount, 0);
    const credits = arg.lines.reduce((s: number, l: any) => s + l.credit_amount, 0);
    expect(debits).toBe(credits);
  });

  it('Wompi, tarjeta o transferencia entran al banco', async () => {
    const { service, create } = build();

    await service.onServiceDepositReceived({ ...base, payment_method_type: 'wompi' });

    expect((create.mock.calls[0][0] as any).lines[0].account_code).toBe('1110');
  });

  it('r6 P3-2: un anticipo por transferencia con cuenta bancaria debita la cuenta PUC de ESE banco (como los pagos)', async () => {
    const { service, create } = build({ chart_account: { code: '111005', accepts_entries: true, is_active: true } });

    await service.onServiceDepositReceived({ ...base, payment_method_type: 'bank_transfer', bank_account_id: 8 });

    const [dr, cr] = (create.mock.calls[0][0] as any).lines;
    expect(dr).toMatchObject({ account_code: '111005', debit_amount: 400000, credit_amount: 0 });
    expect(cr).toMatchObject({ account_code: '2805', credit_amount: 400000 });
  });

  it('r6 P3-2: sin cuenta PUC contabilizable en ese banco cae al mapeo genérico service_deposit.bank', async () => {
    const { service, create } = build({ chart_account: { code: '111005', accepts_entries: false, is_active: true } });

    await service.onServiceDepositReceived({ ...base, payment_method_type: 'bank_transfer', bank_account_id: 8 });

    expect((create.mock.calls[0][0] as any).lines[0].account_code).toBe('1110');
  });

  it('S9: un banco vinculado a una cuenta que no es de caja/bancos (519595) cae al mapeo', async () => {
    const { service, create } = build({ chart_account: { code: '519595', accepts_entries: true, is_active: true } });

    await service.onServiceDepositReceived({ ...base, payment_method_type: 'bank_transfer', bank_account_id: 8 });

    expect((create.mock.calls[0][0] as any).lines[0].account_code).toBe('1110');
  });

  it('el anticipo de una sesión se describe con la sesión', async () => {
    const { service, create } = build();

    await service.onServiceDepositReceived({ ...base, booking_id: null, session_id: 8, payment_method_type: 'cash' });

    expect((create.mock.calls[0][0] as any).description).toContain('sesión 8');
  });

  it('devolver el anticipo en efectivo es el asiento inverso: DR 2805 / CR caja, con su propia fuente', async () => {
    const { service, create } = build();

    await service.onServiceDepositRefunded({ ...base, deposit_id: 52, payment_method_type: 'cash' });

    const arg = create.mock.calls[0][0] as any;
    expect(arg.source_type).toBe('service_deposit.refunded');
    expect(arg.source_id).toBe(52);
    const [dr, cr] = arg.lines;
    expect(dr).toMatchObject({ account_code: '2805', debit_amount: 400000, credit_amount: 0 });
    expect(cr).toMatchObject({ account_code: '1105', debit_amount: 0, credit_amount: 400000 });
  });

  it('devolver por transferencia sale del banco', async () => {
    const { service, create } = build();

    await service.onServiceDepositRefunded({ ...base, payment_method_type: 'bank_transfer' });

    expect((create.mock.calls[0][0] as any).lines[1].account_code).toBe('1110');
  });

  it('P2-1: recibir por transferencia al banco X y devolver por transferencia pega a la cuenta PUC de X en ambos lados', async () => {
    const bank = { chart_account: { code: '111005', accepts_entries: true, is_active: true } };
    const { service, create } = build(bank);

    await service.onServiceDepositReceived({ ...base, payment_method_type: 'bank_transfer', bank_account_id: 8 });
    await service.onServiceDepositRefunded({ ...base, deposit_id: 52, payment_method_type: 'bank_transfer', bank_account_id: 8 });

    const [recv, ref] = create.mock.calls.map((c) => c[0] as any);
    expect(recv.lines[0]).toMatchObject({ account_code: '111005', debit_amount: 400000 });
    expect(ref.lines[0]).toMatchObject({ account_code: '2805', debit_amount: 400000 });
    expect(ref.lines[1]).toMatchObject({ account_code: '111005', debit_amount: 0, credit_amount: 400000 });
  });

  it('P2-1: sin cuenta bancaria (o sin PUC contabilizable) la devolución cae al mapeo genérico refund_bank', async () => {
    const { service, create } = build();
    await service.onServiceDepositRefunded({ ...base, payment_method_type: 'bank_transfer', bank_account_id: null });
    expect((create.mock.calls[0][0] as any).lines[1].account_code).toBe('1110');

    const noPuc = build({ chart_account: { code: '111005', accepts_entries: false, is_active: true } });
    await noPuc.service.onServiceDepositRefunded({ ...base, payment_method_type: 'bank_transfer', bank_account_id: 8 });
    expect((noPuc.create.mock.calls[0][0] as any).lines[1].account_code).toBe('1110');
  });
});
