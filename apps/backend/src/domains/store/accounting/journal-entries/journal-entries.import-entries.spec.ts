import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { JournalEntriesService, insertLinesAtOnce } from './journal-entries.service';

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('JournalEntriesService.importEntries (u0-06 characterization)', () => {
  const STORE_CTX = {
    organization_id: 1,
    store_id: 70,
    app_type: 'STORE_ADMIN',
    user_id: 9,
    is_super_admin: false,
    is_owner: true,
  } as any;
  const ORG_CTX = { ...STORE_CTX, app_type: 'ORG_ADMIN' } as any;
  const run = <T>(ctx: any, fn: () => Promise<T>) =>
    RequestContextService.run(ctx, fn);

  const PERIOD = {
    id: 3,
    name: 'Diciembre 2026',
    status: 'open',
    accounting_entity_id: 5,
    start_date: new Date('2026-12-01T00:00:00.000Z'),
    end_date: new Date('2026-12-31T00:00:00.000Z'),
  };
  const ACCOUNTS = [
    { id: 1, code: '1105', name: 'Caja', accepts_entries: true, is_active: true },
    { id: 2, code: '4135', name: 'Ventas', accepts_entries: true, is_active: true },
  ];

  function build(
    overrides: { period?: any; accounts?: any[]; latest?: any } = {},
  ) {
    const tx = {
      accounting_entries: {
        create: jest.fn(async ({ data }: any) => ({ id: 900, ...data })),
      },
      accounting_entry_lines: {
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const prisma: any = {
      tx,
      $transaction: jest.fn((cb: any) => cb(tx)),
      fiscal_periods: {
        findMany: jest
          .fn()
          .mockResolvedValue(
            overrides.period === null ? [] : [overrides.period ?? PERIOD],
          ),
      },
      chart_of_accounts: {
        findMany: jest.fn().mockResolvedValue(overrides.accounts ?? ACCOUNTS),
      },
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue(overrides.latest ?? null),
      },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    prisma.withoutScope = () => prisma;
    const fiscalScope: any = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }),
    };
    return { prisma, fiscalScope, service: new JournalEntriesService(prisma, fiscalScope) };
  }

  const line = (account_id: number, debit: number, credit: number, extra = {}) => ({
    account_id,
    description: null,
    debit_amount: debit,
    credit_amount: credit,
    ...extra,
  });
  const entry = (over: any = {}) => ({
    reference: 'A-001',
    fiscal_period_id: 3,
    entry_date: '2026-12-10',
    description: 'Venta',
    lines: [line(1, 100, 0), line(2, 0, 100)],
    ...over,
  });
  const year = new Date().getFullYear();

  describe('happy path', () => {
    it('writes draft manual entries with lines and returns the counters', async () => {
      const { service, prisma, fiscalScope } = build();
      const result = await run(STORE_CTX, () =>
        service.importEntries([
          entry({
            lines: [
              line(1, 100.5, 0, { description: 'Caja', third_party_tax_id: '900' }),
              line(2, 0, 100.5),
            ],
          }),
        ]),
      );

      // Every field of today is pinned exactly. The only extra key tolerated is
      // `entry_id`, which the approved plan (§6.1, u3-10) adds to the result.
      expect(result).toHaveLength(1);
      const { entry_id, ...legacyFields } = result[0] as typeof result[0] & {
        entry_id?: unknown;
      };
      expect(legacyFields).toEqual({
        reference: 'A-001',
        entry_number: `AE-${year}-000001`,
        entry_date: '2026-12-10',
        total_debit: 100.5,
        total_credit: 100.5,
        line_count: 2,
      });
      expect([undefined, 900]).toContain(entry_id);
      expect(fiscalScope.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({
        organization_id: 1,
        store_id: 70,
      });
      expect(prisma.chart_of_accounts.findMany).toHaveBeenCalledWith({
        where: { id: { in: [1, 2] }, accounting_entity_id: 5 },
      });
      const data = prisma.tx.accounting_entries.create.mock.calls[0][0].data;
      expect(data).toEqual(
        expect.objectContaining({
          organization_id: 1,
          store_id: 70,
          accounting_entity_id: 5,
          entry_number: `AE-${year}-000001`,
          entry_type: 'manual',
          status: 'draft',
          fiscal_period_id: 3,
          entry_date: new Date('2026-12-10T00:00:00.000Z'),
          description: 'Venta',
          created_by_user_id: 9,
        }),
      );
      expect(Number(data.total_debit)).toBe(100.5);
      expect(Number(data.total_credit)).toBe(100.5);
      // No source columns are written by this path.
      // Pins the persisted effect (no value), not the key's absence: an
      // `undefined` value is ignored by Prisma and writes the same row.
      expect(data.source_type ?? null).toBeNull();
      expect(data.source_id ?? null).toBeNull();

      const lines = prisma.tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
      expect(lines).toHaveLength(2);
      expect(lines[0]).toEqual(
        expect.objectContaining({
          entry_id: 900,
          account_id: 1,
          description: 'Caja',
          store_id: 70,
          third_party_document_type: null,
          third_party_tax_id: '900',
          third_party_dv: null,
          third_party_name: null,
        }),
      );
      expect(Number(lines[0].debit_amount)).toBe(100.5);
      expect(Number(lines[0].credit_amount)).toBe(0);
      expect(Number(lines[1].debit_amount)).toBe(0);
      expect(Number(lines[1].credit_amount)).toBe(100.5);
      expect(lines[1].account_id).toBe(2);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('numbers several entries sequentially after the latest entry number', async () => {
      const { service, prisma } = build({
        latest: { entry_number: `AE-${year}-000007` },
      });
      const result = await run(STORE_CTX, () =>
        service.importEntries([entry(), entry({ reference: 'A-002' })]),
      );
      expect(result.map((r) => [r.reference, r.entry_number])).toEqual([
        ['A-001', `AE-${year}-000008`],
        ['A-002', `AE-${year}-000009`],
      ]);
      expect(prisma.tx.accounting_entries.create).toHaveBeenCalledTimes(2);
      expect(prisma.tx.accounting_entry_lines.createMany).toHaveBeenCalledTimes(2);
      // The sequence is scoped to the organization, the accounting entity and
      // the year prefix; losing a filter would number against another entity.
      expect(prisma.accounting_entries.findFirst).toHaveBeenCalledWith({
        where: {
          organization_id: 1,
          accounting_entity_id: 5,
          entry_number: { startsWith: `AE-${year}-` },
        },
        orderBy: { entry_number: 'desc' },
      });
      expect(prisma.fiscal_periods.findMany).toHaveBeenCalledWith({
        where: { id: { in: [3] } },
      });
    });

    it('ORG_ADMIN context writes the entry without a store', async () => {
      const { service, prisma, fiscalScope } = build();
      await run(ORG_CTX, () => service.importEntries([entry()]));
      expect(fiscalScope.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({
        organization_id: 1,
        store_id: null,
      });
      expect(prisma.tx.accounting_entries.create.mock.calls[0][0].data.store_id).toBeNull();
      expect(
        prisma.tx.accounting_entry_lines.createMany.mock.calls[0][0].data[0].store_id,
      ).toBeNull();
    });
  });

  describe('invalid entries (all or nothing, nothing written)', () => {
    // Each rejection pins the message AND the error code (the handler rethrows
    // VendixHttpException as is, so the code reaches Vex unchanged).
    const expectRejected = async (
      entries: any[],
      message: string,
      opts: Parameters<typeof build>[0] = {},
      errorCode = 'ACC_VALIDATE_001',
    ) => {
      const { service, prisma } = build(opts);
      await expect(
        run(STORE_CTX, () => service.importEntries(entries)),
      ).rejects.toMatchObject({ message, errorCode });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.tx.accounting_entries.create).not.toHaveBeenCalled();
      expect(prisma.tx.accounting_entry_lines.createMany).not.toHaveBeenCalled();
    };

    it('empty list', async () => {
      await expectRejected([], 'No hay asientos para importar.');
    });

    it('unbalanced entry', async () => {
      await expectRejected(
        [entry({ lines: [line(1, 100, 0), line(2, 0, 90)] })],
        'Asiento A-001: no cuadra (débitos 100.00, créditos 90.00).',
      );
    });

    it('unknown account', async () => {
      await expectRejected(
        [entry({ lines: [line(1, 100, 0), line(99, 0, 100)] })],
        'Asiento A-001: una de sus cuentas no existe en el plan de cuentas.',
        {},
        'ACC_FIND_001',
      );
    });

    it('account that does not accept entries', async () => {
      await expectRejected(
        [entry()],
        'Asiento A-001: la cuenta 4135 Ventas no acepta movimientos.',
        {
          accounts: [
            ACCOUNTS[0],
            { ...ACCOUNTS[1], accepts_entries: false },
          ],
        },
      );
    });

    it('inactive account', async () => {
      await expectRejected(
        [entry()],
        'Asiento A-001: la cuenta 1105 Caja no acepta movimientos.',
        { accounts: [{ ...ACCOUNTS[0], is_active: false }, ACCOUNTS[1]] },
      );
    });

    it('period that does not exist', async () => {
      await expectRejected(
        [entry()],
        'Asiento A-001: no existe el período contable de su fecha.',
        { period: null },
        'ACC_FIND_003',
      );
    });

    it('closed period', async () => {
      await expectRejected(
        [entry()],
        'Asiento A-001: el período Diciembre 2026 no está abierto.',
        { period: { ...PERIOD, status: 'closed' } },
      );
    });

    it('period of another accounting entity', async () => {
      await expectRejected(
        [entry()],
        'Asiento A-001: el período Diciembre 2026 no es de la contabilidad de esta tienda.',
        { period: { ...PERIOD, accounting_entity_id: 99 } },
      );
    });

    it('date outside the period', async () => {
      await expectRejected(
        [entry({ entry_date: '2027-01-05' })],
        'Asiento A-001: la fecha 2027-01-05 no cae dentro del período Diciembre 2026.',
      );
    });

    it('single line', async () => {
      await expectRejected(
        [entry({ lines: [line(1, 100, 0)] })],
        'Asiento A-001: necesita al menos dos líneas.',
      );
    });

    it('negative amount', async () => {
      await expectRejected(
        [entry({ lines: [line(1, -100, 0), line(2, 0, 100)] })],
        'Asiento A-001: los valores van en positivo, en débito o en crédito.',
      );
    });

    it('line with both sides or none', async () => {
      const msg =
        'Asiento A-001: cada línea lleva valor en débito o en crédito, no en los dos ni en ninguno.';
      await expectRejected([entry({ lines: [line(1, 50, 50), line(2, 0, 0)] })], msg);
      await expectRejected([entry({ lines: [line(1, 0, 0), line(2, 0, 100)] })], msg);
    });

    it('one bad entry rejects the whole batch before any write', async () => {
      await expectRejected(
        [entry(), entry({ reference: 'A-002', lines: [line(1, 10, 0), line(2, 0, 5)] })],
        'Asiento A-002: no cuadra (débitos 10.00, créditos 5.00).',
      );
    });

    // importEntries has no amount ceiling of its own: the only limit is the
    // column precision, Decimal(12, 2) (max 9,999,999,999.99), which the real
    // database enforces on write and the mocked one cannot. This pins the
    // largest amount the columns accept. Unrelated to Q26, which keeps the
    // «El balance supera el máximo de un asiento» error of another path.
    it('has no amount ceiling of its own: the largest Decimal(12,2) amount passes validation', async () => {
      const { service } = build();
      const huge = 9999999999.99;
      const result = await run(STORE_CTX, () =>
        service.importEntries([
          entry({ lines: [line(1, huge, 0), line(2, 0, huge)] }),
        ]),
      );
      expect(result[0].total_debit).toBe(huge);
    });
  });

  describe('duplicates', () => {
    it('does not dedupe by reference: the same reference twice creates two entries with consecutive numbers', async () => {
      const { service, prisma } = build();
      const result = await run(STORE_CTX, () =>
        service.importEntries([entry(), entry()]),
      );
      expect(result.map((r) => [r.reference, r.entry_number])).toEqual([
        ['A-001', `AE-${year}-000001`],
        ['A-001', `AE-${year}-000002`],
      ]);
      expect(prisma.tx.accounting_entries.create).toHaveBeenCalledTimes(2);
    });

    it('the reference is not persisted: only the generated entry_number is written', async () => {
      const { service, prisma } = build();
      await run(STORE_CTX, () => service.importEntries([entry()]));
      const data = prisma.tx.accounting_entries.create.mock.calls[0][0].data;
      expect(JSON.stringify(data)).not.toContain('A-001');
    });
  });

  describe('lines of a big entry, in one statement (u5-51)', () => {
    const lines = (extra: object = {}) =>
      Array.from({ length: 3 }, (_, i) => ({
        entry_id: 7, account_id: 1, description: null, store_id: 70,
        debit_amount: new Prisma.Decimal(1), credit_amount: new Prisma.Decimal(0), ...(i === 2 ? extra : {}),
      }));
    const insert = (extra?: object) => {
      const tx = { $executeRaw: jest.fn().mockResolvedValue(3) };
      return { tx, done: insertLinesAtOnce(tx as any, 7, lines(extra) as any) };
    };

    it('a field with a value that the statement does not write: a clear error and nothing written', async () => {
      const { tx, done } = insert({ cost_center: 'Norte' });
      await expect(done).rejects.toThrow(/entry #7 brings «cost_center»/);
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('the same field without a value, and the ones importEntries sends, are written as today', async () => {
      const { tx, done } = insert({ cost_center: null, third_party_id: 4, third_party_type: 'customer', third_party_dv: '7' });
      await done;
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });
  });
});
