import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  JournalEntryFlowService,
  resolveVoidPlacement,
  tryResolveVoidPlacement,
} from '../../accounting/journal-entries/journal-entry-flow.service';
import {
  ImportEntryReversalAdapter,
  entryNumberLockKey,
  isEntryReversalRetryable,
  withEntryReversalRetry,
} from './import-entry-reversal.adapter';

/**
 * u3-02 (§6.6): the importer's accounting undo is an adapter over
 * `voidEntryWithReversal`. Pins the decision (open, closed month of the year,
 * other year, declaration, reconciled, already reverted), the placement of
 * the reversal, the reads inside the caller's `tx` and the numbering under
 * concurrency.
 */

const ORG = 1;
const ENTITY = 77;
const ctxOf = (tx: unknown) => ({ tx: tx as never, revert_public_id: 'rv_test', now: new Date() });

const baseEntry = (overrides: Record<string, unknown> = {}) => ({
  id: 70,
  organization_id: ORG,
  store_id: 2,
  accounting_entity_id: ENTITY,
  entry_number: 'AE-2027-000010',
  entry_type: 'adjustment',
  status: 'posted',
  description: 'Saldos iniciales',
  entry_date: new Date('2027-01-15T00:00:00.000Z'),
  fiscal_period_id: 1,
  total_debit: 100,
  total_credit: 100,
  source_document_type: null,
  source_document_id: null,
  source_reference: null,
  fiscal_period: { id: 1, name: 'Enero 2027', status: 'open' },
  accounting_entry_lines: [
    {
      account_id: 11,
      description: 'Caja',
      debit_amount: 100,
      credit_amount: 0,
      third_party_id: 5,
      third_party_type: 'customer',
      third_party_name: 'Ana Pérez',
      third_party_tax_id: '52123456',
      third_party_dv: '7',
      third_party_document_type: 'CC',
      store_id: 2,
      cost_center_id: 9,
    },
    {
      account_id: 12,
      description: null,
      debit_amount: 0,
      credit_amount: 100,
      third_party_id: null,
      third_party_type: null,
      third_party_name: null,
      third_party_tax_id: null,
      third_party_dv: null,
      third_party_document_type: null,
      store_id: 2,
      cost_center_id: null,
    },
  ],
  ...overrides,
});

interface MockOpts {
  entry?: any;
  reversal?: any;
  match?: any;
  declaration?: any;
  open_period?: any;
  lock_rows?: number;
}

/** Mocked transaction client: one entry, its reversal lookup and the writes. */
function mockTx(opts: MockOpts = {}) {
  const entry = opts.entry === undefined ? baseEntry() : opts.entry;
  const tx: any = {
    accounting_entries: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.reversal_of_entry_id !== undefined) return opts.reversal ?? null;
        if (where.entry_number?.startsWith) return null; // numbering read
        if (!entry) return null;
        const matches =
          where.id === entry.id &&
          where.organization_id === entry.organization_id &&
          (where.accounting_entity_id === undefined ||
            where.accounting_entity_id === entry.accounting_entity_id);
        return matches ? entry : null;
      }),
      update: jest.fn(async () => ({ ...entry, status: 'voided' })),
      create: jest.fn(async ({ data }: any) => ({ id: 71, ...data })),
    },
    accounting_entry_lines: { createMany: jest.fn(async () => ({ count: 2 })) },
    bank_reconciliation_matches: { findFirst: jest.fn(async () => opts.match ?? null) },
    tax_declaration_drafts: { findFirst: jest.fn(async () => opts.declaration ?? null) },
    fiscal_periods: {
      findFirst: jest.fn(async () =>
        opts.open_period === undefined ? { id: 3, name: 'Marzo 2027' } : opts.open_period,
      ),
    },
    $executeRaw: jest.fn(async () => opts.lock_rows ?? 1),
  };
  return tx;
}

const expectNoWrites = (tx: any) => {
  expect(tx.accounting_entries.update).not.toHaveBeenCalled();
  expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  expect(tx.accounting_entry_lines.createMany).not.toHaveBeenCalled();
};

describe('ImportEntryReversalAdapter', () => {
  const adapter = new ImportEntryReversalAdapter();
  const input = { entry_id: 70, organization_id: ORG, accounting_entity_id: ENTITY, user_id: 9 };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(new Date('2027-03-10T15:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('open period: voids the original and books the reversal on its same date and period, copying third parties', async () => {
    const tx = mockTx();
    const result = await adapter.revert(
      { ...input, reason: 'Reversión de importación #12' },
      ctxOf(tx),
    );

    expect(result).toEqual({
      status: 'reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: 71 },
      reversal_entry_number: 'AE-2027-000001',
    });
    expect(tx.accounting_entries.update).toHaveBeenCalledWith({
      where: { id: 70 },
      data: { status: 'voided' },
    });
    const created = tx.accounting_entries.create.mock.calls[0][0].data;
    const original = baseEntry();
    // Same date and same period as the original: the balance at the cut-off
    // stops showing what was undone.
    expect(created.entry_date.getTime()).toBe(original.entry_date.getTime());
    expect(created.fiscal_period_id).toBe(original.fiscal_period_id);
    expect(created).toEqual(
      expect.objectContaining({
        source_type: 'reversal',
        source_id: 70,
        reversal_of_entry_id: 70,
        accounting_entity_id: ENTITY,
        organization_id: ORG,
        status: 'posted',
        created_by_user_id: 9,
        description: 'Reversal of AE-2027-000010: Saldos iniciales Motivo: Reversión de importación #12',
      }),
    );
    const lines = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(lines[0]).toEqual(
      expect.objectContaining({
        account_id: 11,
        debit_amount: 0,
        credit_amount: 100,
        third_party_id: 5,
        third_party_type: 'customer',
        third_party_name: 'Ana Pérez',
        third_party_tax_id: '52123456',
        third_party_dv: '7',
        third_party_document_type: 'CC',
        store_id: 2,
        cost_center_id: 9,
      }),
    );
    expect(lines[1]).toEqual(
      expect.objectContaining({ account_id: 12, debit_amount: 100, credit_amount: 0 }),
    );
    // The numbering lock of the entity is taken before writing.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const lockSql = tx.$executeRaw.mock.calls[0][0];
    expect(lockSql.sql).toContain('pg_advisory_xact_lock(hashtext(');
    expect(lockSql.sql).toContain('"organization_id" =');
    expect(lockSql.values).toEqual([entryNumberLockKey(ENTITY), ENTITY, ORG]);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.accounting_entries.update.mock.invocationCallOrder[0],
    );
  });

  it('open period: the reversal date falls inside the original fiscal period', async () => {
    const period = {
      id: 1,
      start: new Date('2027-01-01T00:00:00.000Z'),
      end: new Date('2027-01-31T23:59:59.999Z'),
    };
    const tx = mockTx();
    await adapter.revert(input, ctxOf(tx));
    const created = tx.accounting_entries.create.mock.calls[0][0].data;
    expect(created.fiscal_period_id).toBe(period.id);
    expect(created.entry_date.getTime()).toBeGreaterThanOrEqual(period.start.getTime());
    expect(created.entry_date.getTime()).toBeLessThanOrEqual(period.end.getTime());
  });

  it('closed month of the current year without declaration: the reversal is booked in the open period of today', async () => {
    const tx = mockTx({
      entry: baseEntry({ fiscal_period: { id: 1, name: 'Enero 2027', status: 'closed' } }),
    });
    const result = await adapter.revert(input, ctxOf(tx));

    expect(result.status).toBe('reverted');
    const created = tx.accounting_entries.create.mock.calls[0][0].data;
    expect(created.fiscal_period_id).toBe(3);
    expect(created.entry_date).toEqual(new Date('2027-03-10T15:00:00.000Z'));
    expect(created.description).toContain('(registrada en Marzo 2027: Enero 2027 está cerrado)');
    // The open period is read inside the caller's transaction.
    expect(tx.fiscal_periods.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ accounting_entity_id: ENTITY, status: 'open' }),
      }),
    );
  });

  it('closed month of another year: blocked period_closed with the accountant text, nothing written', async () => {
    const tx = mockTx({
      entry: baseEntry({
        entry_date: new Date('2026-11-20T00:00:00.000Z'),
        fiscal_period: { id: 1, name: 'Noviembre 2026', status: 'closed' },
      }),
    });
    const result = await adapter.revert(input, ctxOf(tx));

    expect(result).toEqual(
      expect.objectContaining({ status: 'blocked', reason: 'period_closed' }),
    );
    expect((result as { message?: string }).message).toContain('Requiere decisión del contador');
    expectNoWrites(tx);
  });

  it('closed month without an open period today: blocked period_closed', async () => {
    const tx = mockTx({
      entry: baseEntry({ fiscal_period: { id: 1, name: 'Enero 2027', status: 'closing' } }),
      open_period: null,
    });
    const result = await adapter.revert(input, ctxOf(tx));
    expect(result).toEqual(expect.objectContaining({ status: 'blocked', reason: 'period_closed' }));
    expectNoWrites(tx);
  });

  it('declaration presented covering the date (open month too): blocked declaration_presented with its reference', async () => {
    const tx = mockTx({ declaration: { id: 501 } });
    const result = await adapter.revert(input, ctxOf(tx));

    expect(result).toEqual({
      status: 'blocked',
      reason: 'declaration_presented',
      ref: { ref_table: 'tax_declaration_drafts', ref_id: 501 },
    });
    expect(tx.tax_declaration_drafts.findFirst).toHaveBeenCalledWith({
      where: {
        organization_id: ORG,
        accounting_entity_id: ENTITY,
        status: { in: ['submitted', 'accepted', 'paid'] },
        period_start: { lte: baseEntry().entry_date },
        period_end: { gte: new Date('2027-01-15T00:00:00.000Z') },
      },
      select: { id: true },
    });
    expectNoWrites(tx);
  });

  it('entry matched in a bank reconciliation: blocked entry_reconciled', async () => {
    const tx = mockTx({ match: { id: 4, reconciliation_id: 33 } });
    const result = await adapter.revert(input, ctxOf(tx));
    expect(result).toEqual({
      status: 'blocked',
      reason: 'entry_reconciled',
      ref: { ref_table: 'bank_reconciliations', ref_id: 33 },
    });
    expectNoWrites(tx);
  });

  it('already reverted (voided with its reversal): reverted / already_reverted, no new reversal', async () => {
    const tx = mockTx({ entry: baseEntry({ status: 'voided' }), reversal: { id: 71 } });
    const result = await adapter.revert(input, ctxOf(tx));

    expect(result).toEqual({
      status: 'reverted',
      reason: 'already_reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: 71 },
    });
    expect(tx.accounting_entries.findFirst).toHaveBeenCalledWith({
      where: { organization_id: ORG, reversal_of_entry_id: 70, source_type: 'reversal' },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expectNoWrites(tx);
  });

  it('voided without a reversal: blocked changed_after_import', async () => {
    const tx = mockTx({ entry: baseEntry({ status: 'voided' }), reversal: null });
    const result = await adapter.revert(input, ctxOf(tx));
    expect(result).toEqual({ status: 'blocked', reason: 'changed_after_import' });
    expectNoWrites(tx);
  });

  it('draft entry: blocked entry_pending', async () => {
    const tx = mockTx({ entry: baseEntry({ status: 'draft' }) });
    const result = await adapter.revert(input, ctxOf(tx));
    expect(result).toEqual({ status: 'blocked', reason: 'entry_pending' });
    expectNoWrites(tx);
  });

  it('entry of another organization or entity: not_applicable / not_found, nothing written', async () => {
    const otherOrg = mockTx();
    expect(await adapter.revert({ ...input, organization_id: 2 }, ctxOf(otherOrg))).toEqual({
      status: 'not_applicable',
      reason: 'not_found',
    });
    expectNoWrites(otherOrg);

    const otherEntity = mockTx();
    expect(
      await adapter.revert({ ...input, accounting_entity_id: 78 }, ctxOf(otherEntity)),
    ).toEqual({ status: 'not_applicable', reason: 'not_found' });
    expectNoWrites(otherEntity);
  });

  it('entity not of the organization at lock time: not_found, nothing written', async () => {
    const tx = mockTx({ lock_rows: 0 });
    const result = await adapter.revert(input, ctxOf(tx));
    expect(result).toEqual({ status: 'not_applicable', reason: 'not_found' });
    expectNoWrites(tx);
  });

  it('check() decides without writing nor locking', async () => {
    const tx = mockTx();
    const decision = await adapter.check(input, { tx: tx as never });
    expect(decision).toEqual({
      kind: 'revertible',
      placement: {
        fiscal_period_id: 1,
        entry_date: baseEntry().entry_date,
        description_suffix: '',
      },
    });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expectNoWrites(tx);
  });
});

// ─── resolveVoidPlacement / tryResolveVoidPlacement (Risk 3) ───────────────

describe('resolveVoidPlacement with db = tx and without db', () => {
  const closedEntry = {
    entry_number: 'MAN-2027-000010',
    entry_date: new Date('2027-01-15T00:00:00.000Z'),
    accounting_entity_id: ENTITY,
    total_debit: 100,
    fiscal_period: { name: 'Enero 2027', status: 'closed' },
  };
  const reader = (open_period: any = { id: 3, name: 'Marzo 2027' }, declaration: any = null) => ({
    tax_declaration_drafts: { findFirst: jest.fn().mockResolvedValue(declaration) },
    fiscal_periods: { findFirst: jest.fn().mockResolvedValue(open_period) },
  });
  const expected = {
    fiscal_period_id: 3,
    entry_date: new Date('2027-03-10T15:00:00.000Z'),
    description_suffix: '(registrada en Marzo 2027: Enero 2027 está cerrado)',
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(new Date('2027-03-10T15:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('service method with db = tx reads inside the transaction, never through the scoped client', async () => {
    const prisma = reader();
    const tx = reader();
    const service = new JournalEntryFlowService(prisma as never, {} as never);

    await expect(service.resolveVoidPlacement(closedEntry, tx)).resolves.toEqual(expected);
    expect(tx.fiscal_periods.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.tax_declaration_drafts.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.fiscal_periods.findFirst).not.toHaveBeenCalled();
    expect(prisma.tax_declaration_drafts.findFirst).not.toHaveBeenCalled();
  });

  it('service method without db reads through the scoped client, as before', async () => {
    const prisma = reader();
    const service = new JournalEntryFlowService(prisma as never, {} as never);

    await expect(service.resolveVoidPlacement(closedEntry)).resolves.toEqual(expected);
    expect(prisma.fiscal_periods.findFirst).toHaveBeenCalledWith({
      where: {
        accounting_entity_id: ENTITY,
        status: 'open',
        start_date: { lte: new Date('2027-03-10T15:00:00.000Z') },
        end_date: { gte: new Date('2027-03-10T00:00:00.000Z') },
      },
      select: { id: true, name: true },
    });
  });

  it('open period returns null without reading', async () => {
    const tx = reader();
    await expect(
      resolveVoidPlacement({ ...closedEntry, fiscal_period: { name: 'Enero 2027', status: 'open' } }, tx),
    ).resolves.toBeNull();
    expect(tx.fiscal_periods.findFirst).not.toHaveBeenCalled();
  });

  it('the exported function still throws ACC_CONFLICT_001 like «Anular»', async () => {
    await expect(
      resolveVoidPlacement({ ...closedEntry, entry_date: new Date('2026-06-01T00:00:00.000Z') }, reader()),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ACC_CONFLICT_001.code });
  });

  it('tryResolveVoidPlacement returns the blocks instead of throwing', async () => {
    await expect(tryResolveVoidPlacement(closedEntry, reader())).resolves.toEqual({
      placement: expected,
    });

    const otherYear = await tryResolveVoidPlacement(
      { ...closedEntry, entry_date: new Date('2026-06-01T00:00:00.000Z') },
      reader(),
    );
    expect(otherYear).toEqual(
      expect.objectContaining({ blocked: 'closed_period_other_year' }),
    );
    expect(otherYear.blocked && otherYear.message).toContain('Requiere decisión del contador');

    const declared = await tryResolveVoidPlacement(
      closedEntry,
      reader(undefined, {
        declaration_type: 'vat',
        period_start: new Date('2027-01-01T00:00:00.000Z'),
        period_end: new Date('2027-02-28T00:00:00.000Z'),
      }),
    );
    expect(declared).toEqual(expect.objectContaining({ blocked: 'declaration_presented' }));

    await expect(tryResolveVoidPlacement(closedEntry, reader(null))).resolves.toEqual(
      expect.objectContaining({ blocked: 'no_open_period' }),
    );
  });

  it('tryResolveVoidPlacement rethrows any other error', async () => {
    const boom = new Error('db down');
    const db = {
      tax_declaration_drafts: { findFirst: jest.fn().mockRejectedValue(boom) },
      fiscal_periods: { findFirst: jest.fn() },
    };
    await expect(tryResolveVoidPlacement(closedEntry, db)).rejects.toBe(boom);

    const other = new VendixHttpException(ErrorCodes.ACC_CONFLICT_001, 'x', { reason: 'other' });
    const db2 = {
      tax_declaration_drafts: { findFirst: jest.fn().mockRejectedValue(other) },
      fiscal_periods: { findFirst: jest.fn() },
    };
    await expect(tryResolveVoidPlacement(closedEntry, db2)).rejects.toBe(other);
  });

  it('«Anular» from the UI still books a closed month in the open period (void unchanged)', async () => {
    const entry = { ...baseEntry({ entry_number: 'MAN-2027-000010' }), fiscal_period: { id: 1, name: 'Enero 2027', status: 'closed' } };
    const tx: any = {
      accounting_entries: {
        update: jest.fn().mockResolvedValue({ ...entry, status: 'voided' }),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 71, entry_number: 'AE-2027-000001' }),
      },
      accounting_entry_lines: { createMany: jest.fn() },
    };
    const prisma: any = {
      ...reader(),
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(entry) },
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    };
    const service = new JournalEntryFlowService(prisma, {
      getFiscalScope: jest.fn().mockResolvedValue('STORE'),
    } as never);

    await RequestContextService.run(
      { user_id: 9, organization_id: ORG, store_id: 2, is_owner: false, is_super_admin: false },
      () => service.void(70),
    );
    expect(prisma.fiscal_periods.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        fiscal_period_id: 3,
        entry_date: new Date('2027-03-10T15:00:00.000Z'),
      }),
    });
  });
});

// ─── Numbering under concurrency (in-memory database) ──────────────────────

/**
 * Small in-memory stand-in for Postgres: per-transaction undo log (rollback
 * on error), advisory locks held until the transaction ends, the unique
 * index `accounting_entries_entity_number_uidx` (P2002) and an async yield in
 * every read and write so two transactions interleave.
 */
class FakeDb {
  entries: any[] = [];
  lines: any[] = [];
  private nextId = 1000;
  private locks = new Map<string, Promise<void>>();
  /** Runs once before the next insert (to simulate another writer). */
  beforeInsert: (() => void) | null = null;
  honorLocks = true;

  private tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  seed(entry: any) {
    this.entries.push(entry);
  }

  async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const undo: Array<() => void> = [];
    const releases: Array<() => void> = [];
    const tx = this.client(undo, releases);
    try {
      return await fn(tx);
    } catch (error) {
      undo.reverse().forEach((u) => u());
      throw error;
    } finally {
      releases.forEach((r) => r());
    }
  }

  private matches(row: any, where: any): boolean {
    return Object.entries(where).every(([key, value]: [string, any]) => {
      if (value && typeof value === 'object' && 'startsWith' in value) {
        return String(row[key]).startsWith(value.startsWith);
      }
      return row[key] === value;
    });
  }

  private client(undo: Array<() => void>, releases: Array<() => void>) {
    const db = this;
    return {
      accounting_entries: {
        async findFirst({ where, orderBy }: any) {
          await db.tick();
          const rows = db.entries.filter((row) => db.matches(row, where));
          if (orderBy?.entry_number === 'desc') {
            rows.sort((a, b) => (a.entry_number < b.entry_number ? 1 : -1));
          } else {
            rows.sort((a, b) => a.id - b.id);
          }
          const row = rows[0];
          if (!row) return null;
          return {
            ...row,
            accounting_entry_lines: db.lines.filter((line) => line.entry_id === row.id),
          };
        },
        async update({ where, data }: any) {
          await db.tick();
          const row = db.entries.find((e) => e.id === where.id);
          const before = { ...row };
          Object.assign(row, data);
          undo.push(() => Object.assign(row, before));
          return { ...row };
        },
        async create({ data }: any) {
          await db.tick();
          if (db.beforeInsert) {
            const hook = db.beforeInsert;
            db.beforeInsert = null;
            hook();
          }
          const clash = db.entries.some(
            (e) =>
              e.accounting_entity_id === data.accounting_entity_id &&
              e.entry_number === data.entry_number,
          );
          if (clash) {
            throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
          }
          const row = { id: db.nextId++, ...data };
          db.entries.push(row);
          undo.push(() => db.entries.splice(db.entries.indexOf(row), 1));
          return { ...row };
        },
      },
      accounting_entry_lines: {
        async createMany({ data }: any) {
          await db.tick();
          db.lines.push(...data);
          undo.push(() => data.forEach((line: any) => db.lines.splice(db.lines.indexOf(line), 1)));
          return { count: data.length };
        },
      },
      bank_reconciliation_matches: { findFirst: async () => null },
      tax_declaration_drafts: { findFirst: async () => null },
      fiscal_periods: { findFirst: async () => null },
      async $executeRaw(query: { values: unknown[] }) {
        const [key, entityId, orgId] = query.values as [string, number, number];
        const exists = db.entries.length >= 0 && orgId === ORG && entityId === ENTITY;
        if (!exists) return 0;
        if (db.honorLocks) {
          const previous = db.locks.get(key) ?? Promise.resolve();
          let release!: () => void;
          const mine = new Promise<void>((resolve) => (release = resolve));
          db.locks.set(key, previous.then(() => mine));
          await previous;
          releases.push(release);
        }
        return 1;
      },
    };
  }
}

describe('ImportEntryReversalAdapter · numbering under concurrency', () => {
  const adapter = new ImportEntryReversalAdapter();
  const year = new Date().getFullYear();
  const number = (n: number) => `AE-${year}-${String(n).padStart(6, '0')}`;

  const seeded = () => {
    const db = new FakeDb();
    const period = { id: 1, name: 'Periodo', status: 'open' };
    for (const id of [70, 80]) {
      db.seed({
        ...baseEntry({ id, entry_number: number(id === 70 ? 40 : 41) }),
        accounting_entry_lines: undefined,
        fiscal_period: period,
      });
      db.lines.push(
        { entry_id: id, account_id: 11, description: 'Caja', debit_amount: 100, credit_amount: 0, store_id: 2 },
        { entry_id: id, account_id: 12, description: null, debit_amount: 0, credit_amount: 100, store_id: 2 },
      );
    }
    return db;
  };

  const revertIn = (db: FakeDb, entry_id: number) =>
    withEntryReversalRetry(() =>
      db.transaction((tx) =>
        adapter.revert({ entry_id, organization_id: ORG, user_id: 9 }, ctxOf(tx)),
      ),
    );

  it('two concurrent reversals of the same entity get consecutive numbers without P2002', async () => {
    const db = seeded();
    const [a, b] = await Promise.all([revertIn(db, 70), revertIn(db, 80)]);

    expect(a.status).toBe('reverted');
    expect(b.status).toBe('reverted');
    const reversals = db.entries
      .filter((e) => e.source_type === 'reversal')
      .map((e) => e.entry_number)
      .sort();
    expect(reversals).toEqual([number(42), number(43)]);
    expect(db.entries.filter((e) => e.status === 'voided').map((e) => e.id).sort()).toEqual([70, 80]);
  });

  it('control: without the lock the same interleaving collides on the number', async () => {
    const db = seeded();
    db.honorLocks = false;
    const results = await Promise.allSettled([
      db.transaction((tx) => adapter.revert({ entry_id: 70, organization_id: ORG }, ctxOf(tx))),
      db.transaction((tx) => adapter.revert({ entry_id: 80, organization_id: ORG }, ctxOf(tx))),
    ]);
    expect(results.some((r) => r.status === 'rejected' && (r.reason as any).code === 'P2002')).toBe(true);
  });

  it('a manual entry numbered between the read and the insert: one retry and the next number', async () => {
    const db = seeded();
    // Another writer (manual «Nuevo asiento», no lock) takes AE-…-000042
    // right before our insert.
    db.beforeInsert = () =>
      db.seed({ id: 999, organization_id: ORG, accounting_entity_id: ENTITY, entry_number: number(42), status: 'posted' });

    const result = await revertIn(db, 70);

    expect(result.status).toBe('reverted');
    expect((result as any).reversal_entry_number).toBe(number(43));
    const reversals = db.entries.filter((e) => e.source_type === 'reversal');
    expect(reversals).toHaveLength(1);
    expect(reversals[0].reversal_of_entry_id).toBe(70);
    // The failed attempt left nothing behind (rolled back).
    expect(db.lines.filter((l) => l.entry_id === reversals[0].id)).toHaveLength(2);
    expect(db.lines).toHaveLength(6);
  });

  it('repeating the undo does not create another reversal', async () => {
    const db = seeded();
    const first = await revertIn(db, 70);
    const second = await revertIn(db, 70);

    expect(first.status).toBe('reverted');
    expect(second).toEqual({
      status: 'reverted',
      reason: 'already_reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: (first as any).compensation.ref_id },
    });
    expect(db.entries.filter((e) => e.source_type === 'reversal')).toHaveLength(1);
  });

  it('two concurrent undos of the same entry create a single reversal', async () => {
    const db = seeded();
    const [a, b] = await Promise.all([revertIn(db, 70), revertIn(db, 70)]);
    const reasons = [a, b].map((r) => (r as any).reason ?? 'new').sort();
    expect(reasons).toEqual(['already_reverted', 'new']);
    expect(db.entries.filter((e) => e.source_type === 'reversal')).toHaveLength(1);
  });
});

describe('withEntryReversalRetry', () => {
  it('retries once on P2002 or P2034 and propagates a second failure or any other error', async () => {
    const p2034 = Object.assign(new Error('serialization'), { code: 'P2034' });
    const once = jest.fn().mockRejectedValueOnce(p2034).mockResolvedValueOnce('ok');
    await expect(withEntryReversalRetry(once)).resolves.toBe('ok');
    expect(once).toHaveBeenCalledTimes(2);

    const p2002 = Object.assign(new Error('unique'), { code: 'P2002' });
    const twice = jest.fn().mockRejectedValue(p2002);
    await expect(withEntryReversalRetry(twice)).rejects.toBe(p2002);
    expect(twice).toHaveBeenCalledTimes(2);

    const other = new Error('boom');
    const never = jest.fn().mockRejectedValue(other);
    await expect(withEntryReversalRetry(never)).rejects.toBe(other);
    expect(never).toHaveBeenCalledTimes(1);

    expect(isEntryReversalRetryable({ code: 'P2025' })).toBe(false);
  });
});
