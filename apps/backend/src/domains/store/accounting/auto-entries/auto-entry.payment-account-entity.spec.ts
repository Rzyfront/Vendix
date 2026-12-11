import { AutoEntryService } from './auto-entry.service';

/**
 * r4 H5 — Como contador de una tienda con fiscalidad propia (STORE), si el
 * medio de pago o la cuenta bancaria apuntan a una cuenta que solo existe en el
 * plan de otra entidad de la organización, el cobro se contabiliza en la cuenta
 * del mapeo de mi plan (no queda el asiento en la bandeja de fallos).
 *
 * Igual que las categorías: la cuenta de la entidad se valida en el plan de la
 * entidad del asiento (`accounting_entity_id`), no en toda la organización.
 */
describe('AutoEntryService · cuenta del medio de pago y del banco por entidad del asiento (r4 H5)', () => {
  const ENTRY_ENTITY = 25;
  const SIBLING_ENTITY = 26;

  const build = (opts: {
    /** Accounts of the organization: code → entity id (null = legacy row). */
    accounts: Array<{ code: string; accounting_entity_id: number | null }>;
    method_code?: string;
    bank_chart?: { code: string; accounting_entity_id: number | null };
  }) => {
    const chartFindFirst = jest.fn(async ({ where }: any) => {
      const row = opts.accounts.find(
        (a) =>
          a.code === where.code &&
          (where.accounting_entity_id === undefined ||
            a.accounting_entity_id === where.accounting_entity_id),
      );
      return row
        ? { code: row.code, name: 'Cuenta', is_active: true, accepts_entries: true, id: 1 }
        : null;
    });
    const base = {
      chart_of_accounts: { findFirst: chartFindFirst },
      store_payment_methods: {
        findFirst: jest.fn().mockResolvedValue(
          opts.method_code
            ? { custom_config: { accounting: { account_code: opts.method_code } } }
            : null,
        ),
      },
      bank_accounts: {
        findFirst: jest.fn().mockResolvedValue(
          opts.bank_chart
            ? {
                chart_account: {
                  ...opts.bank_chart,
                  accepts_entries: true,
                  is_active: true,
                },
              }
            : null,
        ),
      },
    };
    const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
    // Scoped client = organization-wide reads (the pre-r4 check used it).
    const prisma = { withoutScope: () => base, chart_of_accounts: { findFirst: chartFindFirst } };
    const service = new AutoEntryService(
      prisma as any,
      {} as any,
      {
        resolveAccountingEntityForFiscal: jest
          .fn()
          .mockResolvedValue({ id: ENTRY_ENTITY }),
      } as any,
      {} as any,
      failures as any,
    );
    // The mapping line of the payment method (step 3 of the cascade).
    jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockImplementation(async (...args: any[]) => ({
        account_code: args[1] === 'payment.received.bank' ? '111005' : '110505',
        description: args[2],
        debit_amount: args[3],
        credit_amount: args[4],
      }));
    return { service, chartFindFirst, failures };
  };

  const counterpart = (service: AutoEntryService, settlement: any) =>
    (service as any).resolveInvoiceCounterpartLine({
      organization_id: 7,
      store_id: 70,
      amount: 1000,
      description: 'Cobro',
      settlement,
    });

  it('medio de pago con cuenta solo en la entidad hermana → mapeo del medio de pago', async () => {
    const { service } = build({
      accounts: [{ code: '110510', accounting_entity_id: SIBLING_ENTITY }],
      method_code: '110510',
    });
    const line = await counterpart(service, {
      payment_method: 'bank_transfer',
      store_payment_method_id: 3,
    });
    expect(line.account_code).toBe('111005');
  });

  it('medio de pago con cuenta en la entidad del asiento → esa cuenta', async () => {
    const { service, chartFindFirst } = build({
      accounts: [{ code: '110510', accounting_entity_id: ENTRY_ENTITY }],
      method_code: '110510',
    });
    const line = await counterpart(service, {
      payment_method: 'bank_transfer',
      store_payment_method_id: 3,
    });
    expect(line.account_code).toBe('110510');
    expect(chartFindFirst.mock.calls[0][0].where).toMatchObject({
      organization_id: 7,
      code: '110510',
      accounting_entity_id: ENTRY_ENTITY,
    });
  });

  it('cuenta bancaria enlazada a una cuenta de la entidad hermana → mapeo del medio de pago', async () => {
    const { service } = build({
      accounts: [{ code: '111010', accounting_entity_id: SIBLING_ENTITY }],
      bank_chart: { code: '111010', accounting_entity_id: SIBLING_ENTITY },
    });
    const line = await counterpart(service, {
      payment_method: 'bank_transfer',
      bank_account_id: 12,
    });
    expect(line.account_code).toBe('111005');
  });

  it('cuenta bancaria enlazada a una cuenta de la entidad del asiento → esa cuenta', async () => {
    const { service } = build({
      accounts: [{ code: '111010', accounting_entity_id: ENTRY_ENTITY }],
      bank_chart: { code: '111010', accounting_entity_id: ENTRY_ENTITY },
    });
    const line = await counterpart(service, {
      payment_method: 'bank_transfer',
      bank_account_id: 12,
    });
    expect(line.account_code).toBe('111010');
  });
  /**
   * r9 H4 — Como contador, quiero que el cobro a un banco enlazado a una
   * cuenta heredada sin entidad no termine en OTRA fila con el mismo código
   * (la de mi contabilidad), que la conciliación no encuentra: si el plan del
   * asiento tiene su propia cuenta con ese código, va al mapeo con aviso.
   */
  it('r9 H4: banco enlazado a una fila heredada cuyo código ya existe en la entidad → mapeo con aviso', async () => {
    const { service, failures } = build({
      accounts: [
        { code: '111010', accounting_entity_id: null },
        { code: '111010', accounting_entity_id: ENTRY_ENTITY },
      ],
      bank_chart: { code: '111010', accounting_entity_id: null },
    });
    const line = await (service as any).resolveInvoiceCounterpartLine({
      organization_id: 7,
      store_id: 70,
      amount: 1000,
      description: 'Cobro',
      settlement: { payment_method: 'bank_transfer', bank_account_id: 12 },
      source_id: 502,
    });
    expect(line.account_code).toBe('111005');
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({ source_id: 502, cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK' }),
    );
  });

  it('r9 H4: banco enlazado a una fila heredada sin par en la entidad → esa cuenta', async () => {
    const { service, failures } = build({
      accounts: [{ code: '111010', accounting_entity_id: null }],
      bank_chart: { code: '111010', accounting_entity_id: null },
    });
    const line = await counterpart(service, {
      payment_method: 'bank_transfer',
      bank_account_id: 12,
    });
    expect(line.account_code).toBe('111010');
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });

  /**
   * r8 H9 — Como contador, si la cuenta del banco o del medio de pago no se
   * pudo usar, quiero verlo en la bandeja (no solo en el log del servidor).
   */
  it('r8 H9: banco o medio de pago con cuenta no usable dejan aviso en la bandeja', async () => {
    const bank = build({
      accounts: [{ code: '111010', accounting_entity_id: SIBLING_ENTITY }],
      bank_chart: { code: '111010', accounting_entity_id: SIBLING_ENTITY },
    });
    await (bank.service as any).resolveInvoiceCounterpartLine({
      organization_id: 7,
      store_id: 70,
      amount: 1000,
      description: 'Cobro',
      settlement: { payment_method: 'bank_transfer', bank_account_id: 12 },
      source_id: 501,
    });
    expect(bank.failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_id: 501,
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
        source_type: 'payment.received.bank.fallback',
        detail: expect.stringContaining('111010 de la cuenta bancaria #12'),
      }),
    );

    const method = build({
      accounts: [{ code: '110510', accounting_entity_id: SIBLING_ENTITY }],
      method_code: '110510',
    });
    await (method.service as any).resolveInvoiceCounterpartLine({
      organization_id: 7,
      store_id: 70,
      amount: 1000,
      description: 'Cobro',
      settlement: { payment_method: 'bank_transfer', store_payment_method_id: 3 },
      source_id: 502,
    });
    expect(method.failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_id: 502,
        detail: expect.stringContaining('110510 del método de pago #3'),
      }),
    );

    // A usable account leaves no notice.
    const ok = build({
      accounts: [{ code: '111010', accounting_entity_id: ENTRY_ENTITY }],
      bank_chart: { code: '111010', accounting_entity_id: ENTRY_ENTITY },
    });
    await (ok.service as any).resolveInvoiceCounterpartLine({
      organization_id: 7,
      store_id: 70,
      amount: 1000,
      description: 'Cobro',
      settlement: { payment_method: 'bank_transfer', bank_account_id: 12 },
      source_id: 503,
    });
    expect(ok.failures.recordSkip).not.toHaveBeenCalled();
  });
});
