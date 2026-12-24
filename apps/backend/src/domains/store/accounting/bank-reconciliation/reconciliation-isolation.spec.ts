import { ReconciliationService } from './reconciliation.service';
import { ReconciliationMatchingService } from './reconciliation-matching.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors';

describe('ReconciliationService & ReconciliationMatchingService isolation (QUI-1061)', () => {
  let reconciliationService: ReconciliationService;
  let matchingService: ReconciliationMatchingService;
  let prisma: any;
  let bankAccountsService: any;
  let fiscalScopeService: any;

  const setContext = (ctx: Record<string, any>) => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(ctx as any);
  };

  beforeEach(() => {
    prisma = {
      bank_reconciliations: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      bank_transactions: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        updateMany: jest.fn(),
      },
      bank_reconciliation_matches: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
      },
      accounting_entries: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
    };
    bankAccountsService = {
      findOne: jest.fn(),
    };
    fiscalScopeService = {
      getFiscalScope: jest.fn().mockResolvedValue('STORE'),
    };
    // QUI-1330: interruptor apagado, el flujo de siempre.
    const statement: any = { isEnabled: jest.fn().mockResolvedValue(false) };
    reconciliationService = new ReconciliationService(
      prisma,
      bankAccountsService,
      fiscalScopeService,
      statement,
    );
    matchingService = new ReconciliationMatchingService(
      prisma,
      reconciliationService,
      statement,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fails closed when organization_id is missing (never omits bank_account filter)', async () => {
    setContext({ store_id: 10 });

    await expect(reconciliationService.findAll({})).rejects.toMatchObject({
      errorCode: ErrorCodes.ORG_CONTEXT_001.code,
    });
    expect(prisma.bank_reconciliations.findMany).not.toHaveBeenCalled();
  });

  it('fails closed with store_id=0 when store_id is omitted in scope STORE', async () => {
    setContext({ organization_id: 1, roles: ['store_admin'] });
    prisma.bank_reconciliations.findMany.mockResolvedValue([]);

    await reconciliationService.findAll({});

    expect(prisma.bank_reconciliations.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bank_account: {
            organization_id: 1,
            OR: [
              { store_id: 0 },
              { store_id: null, available_in_all_stores: true },
              { store_id: null, store_assignments: { some: { store_id: 0 } } },
            ],
          },
        }),
      }),
    );
  });

  it('blocks Store B from autoMatch, manualMatch, and unmatch on Store A reconciliation', async () => {
    setContext({ store_id: 20, organization_id: 1, roles: ['store_admin'] });
    // Store B visibility predicate does not match Store A's reconciliation -> null
    prisma.bank_reconciliations.findFirst.mockResolvedValue(null);

    await expect(matchingService.autoMatch(99)).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_RECONCILIATION_NOT_FOUND.code,
    });
    await expect(
      matchingService.manualMatch(99, { bank_transaction_id: 500 }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_RECONCILIATION_NOT_FOUND.code,
    });
    await expect(matchingService.unmatch(99, 10)).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_RECONCILIATION_NOT_FOUND.code,
    });

    for (const call of prisma.bank_reconciliations.findFirst.mock.calls) {
      expect(call[0].where).toEqual({
        id: 99,
        bank_account: {
          organization_id: 1,
          OR: [
            { store_id: 20 },
            { store_id: null, available_in_all_stores: true },
            { store_id: null, store_assignments: { some: { store_id: 20 } } },
          ],
        },
      });
    }
  });

  it('manualMatch requires transaction to belong to the reconciliation bank_account_id', async () => {
    setContext({ store_id: 10, organization_id: 1, roles: ['store_admin'] });
    prisma.bank_reconciliations.findFirst.mockResolvedValue({
      id: 15,
      bank_account_id: 100,
      status: 'in_progress',
      bank_account: { id: 100, store_id: 10, chart_account_id: 5 },
    });
    prisma.bank_transactions.findFirst.mockResolvedValue(null);

    await expect(
      matchingService.manualMatch(15, { bank_transaction_id: 888 }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_TRANSACTION_NOT_FOUND.code,
    });

    expect(prisma.bank_transactions.findFirst).toHaveBeenCalledWith({
      where: {
        id: 888,
        bank_account_id: 100,
      },
    });
  });

  it('blocks non-org store admin from creating, completing, removing, or matching reconciliations of org accounts in scope ORGANIZATION', async () => {
    fiscalScopeService.getFiscalScope.mockResolvedValue('ORGANIZATION');
    setContext({
      store_id: 20,
      organization_id: 1,
      is_owner: false,
      roles: ['store_admin'],
    });

    bankAccountsService.findOne.mockResolvedValue({
      id: 50,
      store_id: null,
      opening_balance: 0,
      can_edit: false,
    });

    await expect(
      reconciliationService.create({
        bank_account_id: 50,
        period_start: '2026-11-01',
        period_end: '2026-11-30',
        statement_balance: 1000,
      }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_ACCOUNT_ORG_MANAGED.code,
    });

    prisma.bank_reconciliations.findFirst.mockResolvedValue({
      id: 70,
      bank_account_id: 50,
      status: 'in_progress',
      difference: 0,
      bank_account: { id: 50, store_id: null, chart_account_id: 5 },
    });

    await expect(reconciliationService.complete(70)).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_ACCOUNT_ORG_MANAGED.code,
    });
    await expect(reconciliationService.remove(70)).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_ACCOUNT_ORG_MANAGED.code,
    });
    await expect(matchingService.autoMatch(70)).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_ACCOUNT_ORG_MANAGED.code,
    });
    await expect(matchingService.unmatch(70, 1)).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_ACCOUNT_ORG_MANAGED.code,
    });
  });

  it('recalculateBalance enforces bank_account visibility filter', async () => {
    setContext({ store_id: 20, organization_id: 1, roles: ['store_admin'] });
    prisma.bank_reconciliations.findFirst.mockResolvedValue(null);

    await expect(
      reconciliationService.recalculateBalance(99),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.BANK_RECONCILIATION_NOT_FOUND.code,
    });

    expect(prisma.bank_reconciliations.findFirst).toHaveBeenCalledWith({
      where: {
        id: 99,
        bank_account: {
          organization_id: 1,
          OR: [
            { store_id: 20 },
            { store_id: null, available_in_all_stores: true },
            { store_id: null, store_assignments: { some: { store_id: 20 } } },
          ],
        },
      },
    });
  });

  describe('F1 P1-2 · entries of the sister store never reach the reconciliation (fiscal_scope ORGANIZATION)', () => {
    // Organización D con un solo NIT: Norte (10) y Sur (20) comparten la
    // subcuenta de bancos 5. El scope global trae los asientos de la entidad;
    // el mock aplica el `where` como lo haría la base.
    const norteEntry = {
      id: 1,
      store_id: 10,
      entry_date: new Date('2026-11-05'),
      description: 'Consignación Norte',
      accounting_entry_lines: [
        { account_id: 5, debit_amount: 70, credit_amount: 0 },
      ],
    };
    const surEntry = {
      id: 2,
      store_id: 20,
      entry_date: new Date('2026-11-10'),
      description: 'Consignación Sur',
      accounting_entry_lines: [
        { account_id: 5, debit_amount: 300, credit_amount: 0 },
      ],
    };
    const applyStoreFilter = (where: any) =>
      [norteEntry, surEntry].filter((row) => {
        const parts: any[] = where?.AND ?? [];
        const storePart = parts.find((part) => 'store_id' in part);
        const idPart = where?.id ?? parts.find((part) => 'id' in part)?.id;
        if (typeof idPart === 'number' && row.id !== idPart) return false;
        return storePart ? row.store_id === storePart.store_id : true;
      });
    const reconciliation = {
      id: 15,
      bank_account_id: 100,
      status: 'in_progress',
      difference: 0,
      period_start: new Date('2026-11-01'),
      period_end: new Date('2026-11-30'),
      bank_account: { id: 100, store_id: 10, chart_account_id: 5 },
      matches: [],
    };

    beforeEach(() => {
      fiscalScopeService.getFiscalScope.mockResolvedValue('ORGANIZATION');
      setContext({
        store_id: 10,
        organization_id: 1,
        user_id: 3,
        roles: ['store_admin'],
      });
      bankAccountsService.findOne.mockResolvedValue({
        id: 100,
        store_id: 10,
        can_edit: true,
      });
      prisma.bank_reconciliations.findFirst.mockResolvedValue(reconciliation);
      prisma.bank_reconciliation_matches.findMany.mockResolvedValue([]);
      prisma.accounting_entries.findMany.mockImplementation(
        async ({ where }: any) => applyStoreFilter(where),
      );
      prisma.accounting_entries.count.mockImplementation(
        async ({ where }: any) => applyStoreFilter(where).length,
      );
      prisma.accounting_entries.findFirst = jest.fn(
        async ({ where }: any) => applyStoreFilter(where)[0] ?? null,
      );
      prisma.bank_reconciliation_matches.create.mockResolvedValue({ id: 9 });
      jest
        .spyOn(reconciliationService, 'recalculateBalance')
        .mockResolvedValue(undefined as any);
    });

    it('autoMatch of Norte never suggests the Sur entry, even when amount and date fit', async () => {
      prisma.bank_transactions.findMany.mockResolvedValue([
        {
          id: 50,
          type: 'credit',
          amount: 300,
          transaction_date: new Date('2026-11-10'),
          description: 'Consignación Sur',
        },
      ]);

      const result = await matchingService.autoMatch(15);

      expect(result.total_matched).toBe(0);
      expect(prisma.bank_reconciliation_matches.create).not.toHaveBeenCalled();
      const where = prisma.accounting_entries.findMany.mock.calls[0][0].where;
      expect(where.AND[1]).toEqual({ store_id: 10 });
    });

    it('findOne of Norte counts only its own unmatched entries', async () => {
      prisma.bank_transactions.count.mockResolvedValue(0);

      const result: any = await reconciliationService.findOne(15);

      expect(result.summary.unmatched_accounting).toBe(1);
      expect(
        prisma.accounting_entries.count.mock.calls[0][0].where.AND[1],
      ).toEqual({ store_id: 10 });
    });

    it('manualMatch of Norte with the Sur entry id answers as not found', async () => {
      prisma.bank_transactions.findFirst.mockResolvedValue({ id: 50 });

      await expect(
        matchingService.manualMatch(15, {
          bank_transaction_id: 50,
          accounting_entry_id: 2,
        }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.ACC_FIND_002.code });
      expect(prisma.bank_reconciliation_matches.create).not.toHaveBeenCalled();

      await matchingService.manualMatch(15, {
        bank_transaction_id: 50,
        accounting_entry_id: 1,
      });
      expect(prisma.bank_reconciliation_matches.create).toHaveBeenCalled();
    });

    it('fiscal_scope STORE: the entries where is the base one (no store fragment)', async () => {
      fiscalScopeService.getFiscalScope.mockResolvedValue('STORE');
      prisma.bank_transactions.findMany.mockResolvedValue([]);

      await matchingService.autoMatch(15);

      const where = prisma.accounting_entries.findMany.mock.calls[0][0].where;
      expect(where.AND).toBeUndefined();
      expect(where.status).toBe('posted');
    });
  });
});
