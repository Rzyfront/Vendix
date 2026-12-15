import { AutoEntryService } from './auto-entry.service';

/**
 * r4 H5 / r8 H9 / r9 H4 — Como contador de una tienda con fiscalidad propia
 * (STORE), si la cuenta bancaria de un cobro apunta a una cuenta que solo
 * existe en el plan de otra entidad de la organización (o a una fila heredada
 * que mi plan duplica), el cobro se contabiliza en la cuenta del mapeo del
 * medio de pago y el aviso queda en la bandeja de fallos (no solo en el log).
 *
 * La cuenta se valida en el plan de la entidad del asiento
 * (`accounting_entity_id`), no en toda la organización.
 */
describe('AutoEntryService.resolveBankAccountChartCode · cuenta del banco por entidad del asiento (r4 H5, r8 H9, r9 H4)', () => {
  const ENTRY_ENTITY = 25;
  const SIBLING_ENTITY = 26;
  const NOTICE = {
    mapping_key: 'payment.received.bank',
    source_id: 502,
    description: 'Cobro',
  };

  const build = (opts: {
    /** Accounts of the organization: code → entity id (null = legacy row). */
    accounts: Array<{ code: string; accounting_entity_id: number | null }>;
    bank_chart?: {
      code: string;
      accounting_entity_id: number | null;
      accepts_entries?: boolean;
    };
  }) => {
    const base = {
      chart_of_accounts: {
        findFirst: jest.fn(async ({ where }: any) =>
          opts.accounts.find(
            (a) =>
              a.code === where.code &&
              (where.accounting_entity_id === undefined ||
                a.accounting_entity_id === where.accounting_entity_id),
          )
            ? { id: 1 }
            : null,
        ),
      },
      bank_accounts: {
        findFirst: jest.fn().mockResolvedValue(
          opts.bank_chart
            ? {
                chart_account: {
                  accepts_entries: true,
                  is_active: true,
                  ...opts.bank_chart,
                },
              }
            : null,
        ),
      },
    };
    const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
    const service = new AutoEntryService(
      { withoutScope: () => base } as any,
      {} as any,
      {
        resolveAccountingEntityForFiscal: jest
          .fn()
          .mockResolvedValue({ id: ENTRY_ENTITY }),
      } as any,
      {} as any,
      failures as any,
    );
    const resolve = (notice: typeof NOTICE | undefined = NOTICE) =>
      (service as any).resolveBankAccountChartCode(12, 7, 70, notice) as Promise<
        string | null
      >;
    return { resolve, failures };
  };

  it('cuenta bancaria enlazada a una cuenta de la entidad hermana → null (cae al mapeo) con aviso', async () => {
    const { resolve, failures } = build({
      accounts: [{ code: '111010', accounting_entity_id: SIBLING_ENTITY }],
      bank_chart: { code: '111010', accounting_entity_id: SIBLING_ENTITY },
    });
    expect(await resolve()).toBeNull();
    // r8 H9: never silent, the tray says the bank's account was not used.
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_id: 502,
        source_type: 'payment.received.bank.fallback',
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
        detail: expect.stringContaining('111010 de la cuenta bancaria #12'),
      }),
    );
  });

  it('cuenta bancaria enlazada a una cuenta de la entidad del asiento → esa cuenta, sin aviso', async () => {
    const { resolve, failures } = build({
      accounts: [{ code: '111010', accounting_entity_id: ENTRY_ENTITY }],
      bank_chart: { code: '111010', accounting_entity_id: ENTRY_ENTITY },
    });
    expect(await resolve()).toBe('111010');
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });

  it('r9 H4: banco enlazado a una fila heredada cuyo código ya existe en la entidad → null con aviso', async () => {
    const { resolve, failures } = build({
      accounts: [
        { code: '111010', accounting_entity_id: null },
        { code: '111010', accounting_entity_id: ENTRY_ENTITY },
      ],
      bank_chart: { code: '111010', accounting_entity_id: null },
    });
    expect(await resolve()).toBeNull();
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_id: 502,
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
      }),
    );
  });

  it('r9 H4: banco enlazado a una fila heredada sin par en la entidad → esa cuenta, sin aviso', async () => {
    const { resolve, failures } = build({
      accounts: [{ code: '111010', accounting_entity_id: null }],
      bank_chart: { code: '111010', accounting_entity_id: null },
    });
    expect(await resolve()).toBe('111010');
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });

  it('r8 H9: una cuenta enlazada que no acepta movimientos deja aviso y cae al mapeo', async () => {
    const { resolve, failures } = build({
      accounts: [{ code: '111010', accounting_entity_id: ENTRY_ENTITY }],
      bank_chart: {
        code: '111010',
        accounting_entity_id: ENTRY_ENTITY,
        accepts_entries: false,
      },
    });
    expect(await resolve()).toBeNull();
    expect(failures.recordSkip).toHaveBeenCalledTimes(1);
  });

  it('sin cuenta contable enlazada decide el mapeo, sin aviso', async () => {
    const { resolve, failures } = build({ accounts: [] });
    expect(await resolve()).toBeNull();
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });
});
