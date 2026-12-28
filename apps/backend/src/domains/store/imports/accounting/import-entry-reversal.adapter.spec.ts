import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  JournalEntryFlowService,
  resolveVoidPlacement,
  tryResolveVoidPlacement,
} from '../../accounting/journal-entries/journal-entry-flow.service';
import {
  EntryReversalRollbackError,
  ImportEntryReversalAdapter,
  type EntryReversalAttempt,
  entryNumberLockKey,
  isEntryReversalRetryable,
  withEntryReversalRetry,
  REVERSAL_LINES_IN_MEMORY,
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
/** A real retry proof: only `withEntryReversalRetry` can mint one. */
let ATTEMPT: EntryReversalAttempt;
beforeAll(async () => {
  ATTEMPT = await withEntryReversalRetry(async (attempt) => attempt);
});
const ctxOf = (tx: unknown, attempt: EntryReversalAttempt = ATTEMPT) => ({
  tx: tx as never,
  revert_public_id: 'rv_test',
  now: new Date(),
  attempt,
});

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
  fiscal_period: {
    id: 1,
    name: 'Enero 2027',
    status: 'open',
    start_date: new Date('2027-01-01T00:00:00.000Z'),
    end_date: new Date('2027-01-31T23:59:59.999Z'),
  },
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
    // develop (QUI-1330): voidEntryWithReversal also reads approved adjustments.
    bank_reconciliation_adjustments: { findFirst: jest.fn(async () => null) },
    tax_declaration_drafts: { findFirst: jest.fn(async () => opts.declaration ?? null) },
    fiscal_periods: {
      findFirst: jest.fn(async () =>
        opts.open_period === undefined ? { id: 3, name: 'Marzo 2027' } : opts.open_period,
      ),
    },
    $executeRaw: jest.fn(async () => opts.lock_rows ?? 1),
    // Every way an entry can be reconciled is read in one statement (P5 of PERLA).
    $queryRaw: jest.fn(async () => [{ reconciliation_id: opts.match?.reconciliation_id ?? null }]),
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
  const input = { entry_id: 70, organization_id: ORG, accounting_entity_id: ENTITY, user_id: 9, run_number: 12 };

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
    // The numbering lock of the entity, then the row lock of the entry, both
    // scoped by organization, are taken before writing.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    const lockSql = tx.$executeRaw.mock.calls[0][0];
    expect(lockSql.sql).toContain('pg_advisory_xact_lock(hashtext(');
    expect(lockSql.sql).toContain('"organization_id" =');
    expect(lockSql.values).toEqual([entryNumberLockKey(ENTITY), ENTITY, ORG]);
    const rowSql = tx.$executeRaw.mock.calls[1][0];
    expect(rowSql.sql).toContain('FROM accounting_entries');
    expect(rowSql.sql).toContain('FOR UPDATE');
    expect(rowSql.sql).toContain('"organization_id" =');
    expect(rowSql.values).toEqual([70, ENTITY, ORG]);
    expect(tx.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
      tx.accounting_entries.update.mock.invocationCallOrder[0],
    );
  });

  it('an entry of more than 1,000 lines: the database copies them, they are neither read whole nor sent back (u5-37)', async () => {
    const [line] = baseEntry().accounting_entry_lines;
    const many = (n: number) => ({ ...baseEntry(), accounting_entry_lines: Array.from({ length: n }, () => line) });
    const copiesOf = (tx: any) => tx.$executeRaw.mock.calls.map(([q]: any) => q).filter((q: any) => q.sql.includes('INSERT INTO accounting_entry_lines'));

    const big = mockTx({ entry: many(REVERSAL_LINES_IN_MEMORY + 1), lock_rows: 50_000 });
    expect(await adapter.revert(input, ctxOf(big))).toMatchObject({ status: 'reverted', compensation: { ref_id: 71 } });
    expect(big.accounting_entries.findFirst.mock.calls[0][0].select.accounting_entry_lines.take).toBe(REVERSAL_LINES_IN_MEMORY + 1);
    expect(big.accounting_entry_lines.createMany).not.toHaveBeenCalled();
    const [copy, ...more] = copiesOf(big);
    expect(more).toEqual([]);
    expect(copy.values).toEqual(expect.arrayContaining([71, 70, ORG]));

    // At the limit, exactly as «Anular».
    const small = mockTx({ entry: many(REVERSAL_LINES_IN_MEMORY) });
    await adapter.revert(input, ctxOf(small));
    expect(small.accounting_entry_lines.createMany.mock.calls[0][0].data).toHaveLength(REVERSAL_LINES_IN_MEMORY);
    expect(copiesOf(small)).toEqual([]);

    // A copy that wrote nothing undoes the transaction: no reversal without its lines.
    const lost = mockTx({ entry: many(REVERSAL_LINES_IN_MEMORY + 1), lock_rows: 1 });
    await expect(adapter.revert(input, ctxOf(lost))).rejects.toThrow('lines of entry #70 copied');
  });

  it('«Anular» commits while the undo waits on the row lock (Read Committed): the read after the lock sees voided, no second reversal', async () => {
    const entry = baseEntry();
    const tx = mockTx({ entry });
    // «Anular» from the UI takes no numbering lock: only the row lock makes
    // the undo wait for it. Under Read Committed the next read then sees its
    // committed void and reversal.
    tx.$executeRaw.mockImplementation(async (query: { sql: string }) => {
      if (query.sql.includes('FOR UPDATE')) {
        entry.status = 'voided';
        tx.accounting_entries.findFirst.mockImplementation(async ({ where }: any) =>
          where.reversal_of_entry_id !== undefined ? { id: 88, status: 'posted' } : entry,
        );
      }
      return 1;
    });

    const result = await adapter.revert(input, ctxOf(tx));

    expect(result).toEqual({
      status: 'reverted',
      reason: 'already_reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: 88 },
    });
    expectNoWrites(tx);
    // The decision read comes after the row lock.
    const rowLockOrder = tx.$executeRaw.mock.invocationCallOrder[1];
    expect(tx.accounting_entries.findFirst.mock.invocationCallOrder.some((o: number) => o > rowLockOrder)).toBe(true);
  });

  it('row of the entry not found at lock time: not_found, nothing written', async () => {
    const tx = mockTx();
    tx.$executeRaw.mockImplementation(async (query: { sql: string }) =>
      query.sql.includes('FOR UPDATE') ? 0 : 1,
    );
    expect(await adapter.revert(input, ctxOf(tx))).toEqual({
      status: 'not_applicable',
      reason: 'not_found',
    });
    expectNoWrites(tx);
  });

  it('open period: the reversal date falls inside the fiscal period loaded with the entry (last day of the month)', async () => {
    // Cut-off on the last day of January while today is March: a reversal
    // dated today would fall outside the entry's period.
    const tx = mockTx({ entry: baseEntry({ entry_date: new Date('2027-01-31T00:00:00.000Z') }) });
    await adapter.revert(input, ctxOf(tx));

    // The period the adapter read with the entry (select of the first read).
    const firstRead = tx.accounting_entries.findFirst.mock.calls[0][0];
    expect(firstRead.select.fiscal_period.select).toEqual(
      expect.objectContaining({ id: true, start_date: true, end_date: true }),
    );
    const loaded = await tx.accounting_entries.findFirst.mock.results[0].value;
    const created = tx.accounting_entries.create.mock.calls[0][0].data;
    expect(created.fiscal_period_id).toBe(loaded.fiscal_period.id);
    expect(created.entry_date.getTime()).toBeGreaterThanOrEqual(loaded.fiscal_period.start_date.getTime());
    expect(created.entry_date.getTime()).toBeLessThanOrEqual(loaded.fiscal_period.end_date.getTime());
    expect(created.entry_date.getTime()).not.toBe(new Date('2027-03-10T15:00:00.000Z').getTime());
  });

  it('open period, stock entry of §9.4 (auto_inventory): same date, period, store and source document', async () => {
    const stockEntry = baseEntry({
      id: 90,
      entry_number: 'AE-2027-000020',
      entry_type: 'auto_inventory',
      description: 'Ajuste de inventario ADJ-00031',
      source_document_type: 'inventory_adjustment',
      source_document_id: 31,
      source_reference: 'ADJ-00031',
      entry_date: new Date('2027-02-03T00:00:00.000Z'),
      fiscal_period_id: 2,
      fiscal_period: {
        id: 2,
        name: 'Febrero 2027',
        status: 'open',
        start_date: new Date('2027-02-01T00:00:00.000Z'),
        end_date: new Date('2027-02-28T23:59:59.999Z'),
      },
    });
    const tx = mockTx({ entry: stockEntry });
    const result = await adapter.revert({ ...input, entry_id: 90 }, ctxOf(tx));

    expect(result.status).toBe('reverted');
    const created = tx.accounting_entries.create.mock.calls[0][0].data;
    expect(created).toEqual(
      expect.objectContaining({
        entry_type: 'auto_inventory',
        fiscal_period_id: 2,
        store_id: 2,
        reversal_of_entry_id: 90,
        source_document_type: 'inventory_adjustment',
        source_document_id: 31,
        source_reference: 'ADJ-00031',
      }),
    );
    expect(created.entry_date.getTime()).toBe(stockEntry.entry_date.getTime());
    const lines = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(lines.map((l: any) => [l.debit_amount, l.credit_amount])).toEqual([
      [0, 100],
      [100, 0],
    ]);
  });

  it('without a reason the reversal names the run by its number, never by its public_id', async () => {
    const tx = mockTx();
    await adapter.revert(input, ctxOf(tx));
    const created = tx.accounting_entries.create.mock.calls[0][0].data;
    expect(created.description).toBe(
      'Reversal of AE-2027-000010: Saldos iniciales Motivo: Reversión de importación #12',
    );
    expect(created.description).not.toContain('rv_test');
  });

  it('closed month of the current year: the reversal is dated with ctx.now of the undo, so preview and write agree', async () => {
    const tx = mockTx({
      entry: baseEntry({ fiscal_period: { id: 1, name: 'Enero 2027', status: 'closed' } }),
    });
    const now = new Date('2027-03-11T08:30:00.000Z');
    const preview = await adapter.check(input, { tx: tx as never, now });
    const result = await adapter.revert(input, { ...ctxOf(tx), now });

    expect(preview).toEqual({
      kind: 'revertible',
      placement: {
        fiscal_period_id: 3,
        entry_date: now,
        description_suffix: '(registrada en Marzo 2027: Enero 2027 está cerrado)',
      },
    });
    expect(result.status).toBe('reverted');
    const created = tx.accounting_entries.create.mock.calls[0][0].data;
    expect(created.entry_date).toEqual(now);
    expect(tx.fiscal_periods.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ start_date: { lte: now } }),
      }),
    );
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
    const message = (result as { message?: string }).message;
    expect(message).toContain('Requiere decisión del contador');
    expect(message).toContain('Noviembre 2026');
    // The undo history speaks of undoing, not of «Anular».
    expect(message).toBe(
      'Requiere decisión del contador: el asiento AE-2027-000010 es de Noviembre 2026, un mes cerrado de 2026. ' +
        'Deshacerlo cambiaría los estados financieros de ese año por $100. ' +
        'Registra el ajuste con un asiento manual en el periodo abierto.',
    );
    expect(message).not.toContain('Anular');
    expectNoWrites(tx);
  });

  it('closed month without an open period today: blocked period_closed with the undo copy, not «Anular»', async () => {
    const tx = mockTx({
      entry: baseEntry({ fiscal_period: { id: 1, name: 'Enero 2027', status: 'closing' } }),
      open_period: null,
    });
    const result = await adapter.revert(input, ctxOf(tx));
    expect(result).toEqual({
      status: 'blocked',
      reason: 'period_closed',
      message:
        'El mes Enero 2027 está cerrado y no hay un periodo abierto para hoy donde registrar la reversión ' +
        'del asiento AE-2027-000010. Crea o abre el periodo del mes actual y vuelve a deshacer.',
    });
    expectNoWrites(tx);
  });

  it('declaration presented covering the date (open month too): blocked declaration_presented with its reference', async () => {
    const tx = mockTx({
      declaration: {
        id: 501,
        declaration_type: 'vat',
        period_start: new Date('2027-01-01T00:00:00.000Z'),
        period_end: new Date('2027-02-28T00:00:00.000Z'),
      },
    });
    const result = await adapter.revert(input, ctxOf(tx));

    // Same facts as «Anular» gives: which declaration, its range and the amount.
    expect(result).toEqual({
      status: 'blocked',
      reason: 'declaration_presented',
      message:
        'La declaración de IVA del 01/01/2027 al 28/02/2027 ya se presentó y cubre la fecha del asiento ' +
        'AE-2027-000010. Deshacerlo cambiaría cifras ya declaradas por $100; ' +
        'corrige la declaración o registra el ajuste con un asiento manual en el periodo abierto.',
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
      select: { id: true, declaration_type: true, period_start: true, period_end: true },
    });
    expectNoWrites(tx);
  });

  it('entry without a fiscal period: blocked period_closed with its own text, not «mes cerrado», nothing written', async () => {
    const tx = mockTx({ entry: baseEntry({ fiscal_period_id: null, fiscal_period: null }) });
    const result = await adapter.revert(input, ctxOf(tx));
    expect(result).toEqual({
      status: 'blocked',
      reason: 'period_closed',
      message:
        'El asiento AE-2027-000010 no tiene periodo contable asignado, así que no hay dónde registrar su ' +
        'reversión sin cambiar la fecha. Registra el ajuste con un asiento manual.',
    });
    expectNoWrites(tx);
  });

  it('revert outside withEntryReversalRetry (no proof or a forged one): throws before reading or writing', async () => {
    const tx = mockTx();
    const { attempt: _omitted, ...withoutProof } = ctxOf(tx);
    await expect(adapter.revert(input, withoutProof as never)).rejects.toThrow(
      'must run inside withEntryReversalRetry',
    );
    const forged = { attempt: 1 } as unknown as EntryReversalAttempt;
    await expect(adapter.revert(input, ctxOf(tx, forged))).rejects.toThrow(
      'must run inside withEntryReversalRetry',
    );
    expect(tx.accounting_entries.findFirst).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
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

  it('la conciliación se completa entre la decisión y la escritura: pide revertir la transacción, con su motivo', async () => {
    const tx = mockTx();
    tx.bank_reconciliation_matches.findFirst.mockResolvedValue({ id: 4 });
    const error = await adapter.revert(input, ctxOf(tx)).catch((e) => e);
    expect(error).toBeInstanceOf(EntryReversalRollbackError);
    expect(error).toMatchObject({ reason: 'entry_reconciled', entry_id: 70 });
    expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  it('already reverted (voided with its reversal): reverted / already_reverted, no new reversal', async () => {
    const tx = mockTx({ entry: baseEntry({ status: 'voided' }), reversal: { id: 71, status: 'posted' } });
    const result = await adapter.revert(input, ctxOf(tx));

    expect(result).toEqual({
      status: 'reverted',
      reason: 'already_reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: 71 },
    });
    expect(tx.accounting_entries.findFirst).toHaveBeenCalledWith({
      where: { organization_id: ORG, reversal_of_entry_id: 70, source_type: 'reversal' },
      select: { id: true, status: true },
      orderBy: { id: 'asc' },
    });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expectNoWrites(tx);
  });

  /** Ledger with a chain of reversals; the writes of the adapter land in it. */
  function chainTx(statuses: string[], period: Record<string, unknown> = {}) {
    const rows: any[] = statuses.map((status, i) =>
      baseEntry({
        id: 70 + i,
        status,
        entry_number: `AE-2027-0000${10 + i}`,
        reversal_of_entry_id: i === 0 ? null : 69 + i,
        fiscal_period: { ...baseEntry().fiscal_period, ...period },
      }),
    );
    const tx = mockTx();
    tx.accounting_entries.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.entry_number?.startsWith) return null;
      if (where.reversal_of_entry_id !== undefined)
        return rows.find((r) => r.reversal_of_entry_id === where.reversal_of_entry_id) ?? null;
      return rows.find((r) => r.id === where.id && r.organization_id === where.organization_id) ?? null;
    });
    tx.accounting_entries.update.mockImplementation(async ({ where, data }: any) =>
      Object.assign(rows.find((r) => r.id === where.id), data),
    );
    tx.accounting_entries.create.mockImplementation(async ({ data }: any) => {
      const row = { ...baseEntry(), ...data, id: 70 + rows.length };
      rows.push(row);
      return row;
    });
    return { tx, rows };
  }

  it('§6.5.1 1.5: undo, restore and undo again always write over the live end of the chain, never the original', async () => {
    const { tx, rows } = chainTx(['posted']);
    const steps = [
      await adapter.revert(input, ctxOf(tx)),
      await adapter.revert(input, ctxOf(tx)), // idempotent
      await adapter.restore(input, ctxOf(tx)),
      await adapter.restore(input, ctxOf(tx)), // idempotent
      await adapter.revert(input, ctxOf(tx)),
    ];
    expect(steps.map((s: any) => [s.status, s.reason ?? null, s.compensation.ref_id])).toEqual([
      ['reverted', null, 71],
      ['reverted', 'already_reverted', 71],
      ['reverted', null, 72],
      ['reverted', 'already_reverted', 72],
      ['reverted', null, 73],
    ]);
    expect(rows.map((r) => [r.id, r.status, r.reversal_of_entry_id])).toEqual([
      [70, 'voided', null],
      [71, 'voided', 70],
      [72, 'voided', 71],
      [73, 'posted', 72],
    ]);
  });

  it('check follows the same chain: a restored entry is revertible, a reverted one is not', async () => {
    expect((await adapter.check(input, { tx: chainTx(['voided', 'voided', 'posted']).tx })).kind).toBe('revertible');
    expect(await adapter.check(input, { tx: chainTx(['voided', 'posted']).tx })).toEqual({
      kind: 'already_reverted',
      reversal_entry_id: 71,
    });
    expect((await adapter.checkRestore(input, { tx: chainTx(['voided', 'posted']).tx })).kind).toBe('revertible');
    expect((await adapter.checkRestore(input, { tx: chainTx(['posted']).tx })).kind).toBe('already_reverted');
  });

  it('open_period_only: a closed month of the current year blocks instead of dating the reversal today', async () => {
    const { tx } = chainTx(['posted'], { status: 'closed' });
    expect((await adapter.check(input, { tx })).kind).toBe('revertible');
    expect(await adapter.check({ ...input, open_period_only: true }, { tx })).toEqual(
      expect.objectContaining({ kind: 'blocked', reason: 'period_closed' }),
    );
    expect((await adapter.revert({ ...input, open_period_only: true }, ctxOf(tx))).status).toBe('blocked');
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

    // The entity is required: without it nothing is read nor written.
    const noEntity = mockTx();
    expect(
      await adapter.revert({ ...input, accounting_entity_id: 0 }, ctxOf(noEntity)),
    ).toEqual({ status: 'not_applicable', reason: 'not_found' });
    expect(noEntity.accounting_entries.findFirst).not.toHaveBeenCalled();
    expectNoWrites(noEntity);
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
    fiscal_period_id: 1,
    source_type: null,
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

  it('an explicit now (additive) dates the placement with it; without it, the current time as before', async () => {
    const now = new Date('2027-03-11T08:30:00.000Z');
    await expect(resolveVoidPlacement(closedEntry, reader(), now)).resolves.toEqual({
      ...expected,
      entry_date: now,
    });
    await expect(resolveVoidPlacement(closedEntry, reader())).resolves.toEqual(expected);
    await expect(tryResolveVoidPlacement(closedEntry, reader(), now)).resolves.toEqual({
      placement: { ...expected, entry_date: now },
    });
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
      bank_reconciliation_matches: { findFirst: jest.fn().mockResolvedValue(null) },
      bank_reconciliation_adjustments: { findFirst: jest.fn().mockResolvedValue(null) },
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


// ─── Numbering under concurrency (in-memory Serializable database) ─────────

const P2002 = 'P2002';
const P2034 = 'P2034';

interface TxState {
  /** Committed rows as of the first statement (Serializable snapshot). */
  snapshot: { entries: any[]; lines: any[]; versions: Map<number, number> } | null;
  updated: Map<number, any>;
  inserted: any[];
  lines: any[];
  releases: Array<() => void>;
}

/**
 * Small in-memory stand-in for Postgres under the undo's `Serializable`
 * transaction (§6.6, §9.5):
 * - the snapshot is taken by the first statement and every later read uses
 *   it, also after waiting for the advisory lock;
 * - writes stay private until commit (rollback = discard);
 * - updating a row another transaction committed after the snapshot, or
 *   inserting an `entry_number` (`accounting_entries_entity_number_uidx`)
 *   committed by a transaction the snapshot cannot see, fails with 40001
 *   (`P2034`), as Postgres does; a clash with a visible row is `P2002`;
 * - first committer wins: a commit that conflicts with an earlier one fails
 *   with `P2034`;
 * - advisory locks are held until the transaction ends, after its commit.
 * Every read and write yields so transactions interleave.
 */
class FakeDb {
  entries: any[] = [];
  lines: any[] = [];
  /** Codes of every failed transaction (none may reach the caller). */
  failures: string[] = [];
  private versions = new Map<number, number>();
  private nextId = 1000;
  private locks = new Map<string, Promise<void>>();
  /** Runs once before the next insert (another writer committing). */
  beforeInsert: (() => void) | null = null;
  /** Runs once before the next row lock (a writer without the numbering lock). */
  beforeRowLock: (() => void) | null = null;
  honorLocks = true;

  private tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  seed(entry: any) {
    this.entries.push(entry);
    this.versions.set(entry.id, 0);
  }

  async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const state: TxState = { snapshot: null, updated: new Map(), inserted: [], lines: [], releases: [] };
    try {
      const result = await fn(this.client(state));
      this.commit(state);
      return result;
    } catch (error) {
      this.failures.push((error as { code?: string }).code ?? 'error');
      throw error;
    } finally {
      state.releases.forEach((release) => release());
    }
  }

  private fail(code: string): never {
    throw Object.assign(new Error(code === P2034 ? 'could not serialize access' : 'Unique constraint failed'), { code });
  }

  private snapshotOf(state: TxState) {
    if (!state.snapshot) {
      state.snapshot = {
        entries: this.entries.map((row) => ({ ...row })),
        lines: [...this.lines],
        versions: new Map(this.versions),
      };
    }
    return state.snapshot;
  }

  private numberClash(row: any, data: any) {
    return row.accounting_entity_id === data.accounting_entity_id && row.entry_number === data.entry_number;
  }

  /** Synchronous: nothing interleaves inside a commit. */
  private commit(state: TxState) {
    const snapshot = state.snapshot;
    if (!snapshot) return;
    for (const id of state.updated.keys()) {
      if (this.versions.get(id) !== snapshot.versions.get(id)) this.fail(P2034);
    }
    for (const row of state.inserted) {
      if (this.entries.some((e) => this.numberClash(e, row))) this.fail(P2034);
    }
    for (const [id, data] of state.updated) {
      Object.assign(this.entries.find((e) => e.id === id), data);
      this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
    }
    for (const row of state.inserted) this.seed({ ...row });
    this.lines.push(...state.lines);
  }

  private matches(row: any, where: any): boolean {
    return Object.entries(where).every(([key, value]: [string, any]) => {
      if (value && typeof value === 'object' && 'startsWith' in value) {
        return String(row[key]).startsWith(value.startsWith);
      }
      return row[key] === value;
    });
  }

  private client(state: TxState) {
    const db = this;
    return {
      accounting_entries: {
        async findFirst({ where, orderBy }: any) {
          await db.tick();
          const snapshot = db.snapshotOf(state);
          const rows = [...snapshot.entries, ...state.inserted].filter((row) => db.matches(row, where));
          if (orderBy?.entry_number === 'desc') {
            rows.sort((a, b) => (a.entry_number < b.entry_number ? 1 : -1));
          } else {
            rows.sort((a, b) => a.id - b.id);
          }
          const row = rows[0];
          if (!row) return null;
          return {
            ...row,
            accounting_entry_lines: [...snapshot.lines, ...state.lines].filter((line) => line.entry_id === row.id),
          };
        },
        async update({ where, data }: any) {
          await db.tick();
          const snapshot = db.snapshotOf(state);
          // Committed by another transaction after our snapshot: 40001.
          if (db.versions.get(where.id) !== snapshot.versions.get(where.id)) db.fail(P2034);
          const row = snapshot.entries.find((e) => e.id === where.id);
          Object.assign(row, data);
          state.updated.set(where.id, { ...(state.updated.get(where.id) ?? {}), ...data });
          return { ...row };
        },
        async create({ data }: any) {
          await db.tick();
          const snapshot = db.snapshotOf(state);
          if (db.beforeInsert) {
            const hook = db.beforeInsert;
            db.beforeInsert = null;
            hook();
          }
          if (state.inserted.some((row) => db.numberClash(row, data))) db.fail(P2002);
          const committed = db.entries.find((row) => db.numberClash(row, data));
          if (committed) {
            const visible = snapshot.entries.some((row) => row.id === committed.id);
            db.fail(visible ? P2002 : P2034);
          }
          const row = { id: db.nextId++, ...data };
          state.inserted.push(row);
          return { ...row };
        },
      },
      accounting_entry_lines: {
        async createMany({ data }: any) {
          await db.tick();
          db.snapshotOf(state);
          state.lines.push(...data);
          return { count: data.length };
        },
      },
      bank_reconciliation_matches: { findFirst: async () => null },
      bank_reconciliation_adjustments: { findFirst: async () => null },
      tax_declaration_drafts: { findFirst: async () => null },
      fiscal_periods: { findFirst: async () => null },
      $queryRaw: async () => [{ reconciliation_id: null }],
      async $executeRaw(query: { sql: string; values: unknown[] }) {
        // A statement: it would take the snapshot if it were the first one.
        const snapshot = db.snapshotOf(state);
        if (query.sql.includes('FOR UPDATE')) {
          await db.tick();
          if (db.beforeRowLock) {
            const hook = db.beforeRowLock;
            db.beforeRowLock = null;
            hook();
          }
          const [entryId, entityId, orgId] = query.values as [number, number, number];
          const row = db.entries.find(
            (e) => e.id === entryId && e.accounting_entity_id === entityId && e.organization_id === orgId,
          );
          if (!row) return 0;
          // Row updated by a transaction committed after our snapshot: 40001.
          if (db.versions.get(entryId) !== snapshot.versions.get(entryId)) db.fail(P2034);
          return 1;
        }
        const [key, entityId, orgId] = query.values as [string, number, number];
        if (orgId !== ORG || entityId !== ENTITY) return 0;
        if (db.honorLocks) {
          const previous = db.locks.get(key) ?? Promise.resolve();
          let release!: () => void;
          const mine = new Promise<void>((resolve) => (release = resolve));
          db.locks.set(key, previous.then(() => mine));
          await previous;
          state.releases.push(release);
        }
        return 1;
      },
    };
  }
}

describe('ImportEntryReversalAdapter · numbering under concurrency (Serializable)', () => {
  const adapter = new ImportEntryReversalAdapter();
  const year = new Date().getFullYear();
  const number = (n: number) => `AE-${year}-${String(n).padStart(6, '0')}`;

  const seeded = (ids: number[] = [70, 80]) => {
    const db = new FakeDb();
    const period = { id: 1, name: 'Periodo', status: 'open' };
    ids.forEach((id, index) => {
      db.seed({
        ...baseEntry({ id, entry_number: number(40 + index) }),
        accounting_entry_lines: undefined,
        fiscal_period: period,
      });
      db.lines.push(
        { entry_id: id, account_id: 11, description: 'Caja', debit_amount: 100, credit_amount: 0, store_id: 2 },
        { entry_id: id, account_id: 12, description: null, debit_amount: 0, credit_amount: 100, store_id: 2 },
      );
    });
    return db;
  };

  const once = (db: FakeDb, entry_id: number, attempt: EntryReversalAttempt = ATTEMPT) =>
    db.transaction((tx) =>
      adapter.revert({ entry_id, organization_id: ORG, accounting_entity_id: ENTITY, user_id: 9, run_number: 12 }, ctxOf(tx, attempt)),
    );
  const revertIn = (db: FakeDb, entry_id: number, delays_ms: number[] = [0]) =>
    withEntryReversalRetry((attempt) => once(db, entry_id, attempt), { delays_ms });

  const reversalNumbers = (db: FakeDb) =>
    db.entries
      .filter((e) => e.source_type === 'reversal')
      .map((e) => e.entry_number)
      .sort();

  it('two concurrent reversals of the same entity: the snapshot predates the lock, the second attempt fails with P2034 and the retry gives consecutive numbers, never P2002', async () => {
    const db = seeded();
    const [a, b] = await Promise.all([revertIn(db, 70), revertIn(db, 80)]);

    expect(a.status).toBe('reverted');
    expect(b.status).toBe('reverted');
    expect(reversalNumbers(db)).toEqual([number(42), number(43)]);
    expect(db.entries.filter((e) => e.status === 'voided').map((e) => e.id).sort()).toEqual([70, 80]);
    // What really happened: one serialization failure absorbed by the retry.
    expect(db.failures).toEqual([P2034]);
  });

  it('without the retry the same interleaving surfaces P2034: the lock alone does not refresh the snapshot', async () => {
    const db = seeded();
    const results = await Promise.allSettled([once(db, 70), once(db, 80)]);

    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.code).toBe(P2034);
    expect(reversalNumbers(db)).toEqual([number(42)]);
    // The failed attempt left nothing behind.
    expect(db.entries.filter((e) => e.status === 'voided')).toHaveLength(1);
    expect(db.lines).toHaveLength(6);
  });

  it('three concurrent reversals need the retry budget: one retry may run out, the engine budget gets consecutive numbers', async () => {
    const short = seeded([70, 80, 90]);
    const results = await Promise.allSettled([70, 80, 90].map((id) => revertIn(short, id, [0])));
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected.length).toBeGreaterThan(0);
    expect(rejected.every((r) => r.reason.code === P2034)).toBe(true);

    const budget = seeded([70, 80, 90]);
    const done = await Promise.all([70, 80, 90].map((id) => revertIn(budget, id, [0, 0, 0])));
    expect(done.map((r) => r.status)).toEqual(['reverted', 'reverted', 'reverted']);
    expect(reversalNumbers(budget)).toEqual([number(43), number(44), number(45)]);
    expect(budget.failures.every((code) => code === P2034)).toBe(true);
  });

  it('a manual entry committed between the snapshot and the insert: P2034, one retry and the next number', async () => {
    const db = seeded();
    // Another writer (manual «Nuevo asiento», no lock) commits AE-…-000042
    // after our snapshot and before our insert.
    db.beforeInsert = () =>
      db.seed({ id: 999, organization_id: ORG, accounting_entity_id: ENTITY, entry_number: number(42), status: 'posted' });

    const result = await revertIn(db, 70);

    expect(result.status).toBe('reverted');
    expect((result as any).reversal_entry_number).toBe(number(43));
    expect(db.failures).toEqual([P2034]);
    const reversals = db.entries.filter((e) => e.source_type === 'reversal');
    expect(reversals).toHaveLength(1);
    expect(reversals[0].reversal_of_entry_id).toBe(70);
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
    expect(db.failures).toEqual([]);
  });

  it('«Anular» (no numbering lock) voids the entry after our snapshot: the row lock fails with P2034 and the retry returns already_reverted', async () => {
    const db = seeded();
    db.beforeRowLock = () => {
      const row = db.entries.find((e) => e.id === 70);
      row.status = 'voided';
      (db as any).versions.set(70, 1);
      db.seed({ id: 500, organization_id: ORG, accounting_entity_id: ENTITY, entry_number: number(42), status: 'posted', source_type: 'reversal', reversal_of_entry_id: 70 });
    };

    const result = await revertIn(db, 70);

    expect(result).toEqual({
      status: 'reverted',
      reason: 'already_reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: 500 },
    });
    expect(db.failures).toEqual([P2034]);
    expect(db.entries.filter((e) => e.source_type === 'reversal')).toHaveLength(1);
  });

  it('two concurrent undos of the same entry: the second fails with P2034 on the row lock and its retry returns already_reverted', async () => {
    const db = seeded();
    const [a, b] = await Promise.all([revertIn(db, 70), revertIn(db, 70)]);
    const reasons = [a, b].map((r) => (r as any).reason ?? 'new').sort();
    expect(reasons).toEqual(['already_reverted', 'new']);
    expect(db.entries.filter((e) => e.source_type === 'reversal')).toHaveLength(1);
    expect(db.failures).toEqual([P2034]);
  });
});

describe('withEntryReversalRetry', () => {
  it('a row lock that loses to another writer (raw query: P2010 with 40001) runs again too; any other raw error does not', async () => {
    const raw = (message: string) => Object.assign(new Error(`Raw query failed. ${message}`), { code: 'P2010' });
    const lost = jest.fn().mockRejectedValueOnce(raw('Code: `40001`. Message: `could not serialize access due to concurrent update`')).mockResolvedValue('ok');
    await expect(withEntryReversalRetry(lost)).resolves.toBe('ok');
    const broken = jest.fn().mockRejectedValue(raw('Code: `42703`. Message: `column does not exist`'));
    await expect(withEntryReversalRetry(broken)).rejects.toThrow('42703');
    expect([lost.mock.calls.length, broken.mock.calls.length]).toEqual([2, 1]);
  });

  it('retries once by default on P2002 or P2034 and propagates a second failure or any other error', async () => {
    const p2034 = Object.assign(new Error('serialization'), { code: P2034 });
    const once = jest.fn().mockRejectedValueOnce(p2034).mockResolvedValueOnce('ok');
    await expect(withEntryReversalRetry(once)).resolves.toBe('ok');
    expect(once).toHaveBeenCalledTimes(2);
    // Each attempt gets its own proof for `revert`, numbered from 1.
    expect(once.mock.calls.map(([proof]) => proof.attempt)).toEqual([1, 2]);
    expect(once.mock.calls[0][0]).not.toBe(once.mock.calls[1][0]);

    const p2002 = Object.assign(new Error('unique'), { code: P2002 });
    const twice = jest.fn().mockRejectedValue(p2002);
    await expect(withEntryReversalRetry(twice)).rejects.toBe(p2002);
    expect(twice).toHaveBeenCalledTimes(2);

    const other = new Error('boom');
    const never = jest.fn().mockRejectedValue(other);
    await expect(withEntryReversalRetry(never)).rejects.toBe(other);
    expect(never).toHaveBeenCalledTimes(1);

    expect(isEntryReversalRetryable({ code: 'P2025' })).toBe(false);
  });

  it('the engine budget: one attempt per delay plus the first, waiting each delay', async () => {
    jest.useFakeTimers();
    try {
      const p2034 = Object.assign(new Error('serialization'), { code: P2034 });
      const attempt = jest.fn().mockRejectedValue(p2034);
      const warn = jest.fn();
      const run = withEntryReversalRetry(attempt, { delays_ms: [2000, 4000], logger: { warn } });
      const settled = run.catch((error) => error);

      await jest.advanceTimersByTimeAsync(1999);
      expect(attempt).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(attempt).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(4000);
      expect(attempt).toHaveBeenCalledTimes(3);
      expect(await settled).toBe(p2034);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenLastCalledWith('import entry reversal: P2034, retry 2 of 2');
    } finally {
      jest.useRealTimers();
    }
  });
});
