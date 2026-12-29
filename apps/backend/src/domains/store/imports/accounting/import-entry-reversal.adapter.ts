import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  formatMoney,
  presentedDeclarationLabel,
  presentedDeclarationWhere,
  tryResolveVoidPlacement,
  voidEntryWithReversal,
  type VoidPlacement,
} from '../../accounting/journal-entries/journal-entry-flow.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from '../common/import-tenant-sql';
import type { RevertBlockReason } from '../contracts/imports-contract';
import type { RevertCtx } from '../contracts/import-target-handler.types';
import { entryReversalChain, type EntryChainLink } from './entry-reversal-chain';

/**
 * Accounting undo of the importer (odd/tasks/importador-universal.md §6.6,
 * u3-02). The header of the reversal is always written by
 * `voidEntryWithReversal`, the same function behind «Anular» and the payroll
 * revert, so it sets `source_type = 'reversal'` and `reversal_of_entry_id`,
 * and runs in the caller's transaction. That function writes the lines too,
 * with their third parties, cost centers and stores, except those of an entry
 * of more than {@link REVERSAL_LINES_IN_MEMORY}: {@link copyReversedLines}
 * writes them here, and must bring every column the void brings (a test
 * compares both with the columns the table really has). The rest of the
 * adapter only decides, without throwing and before any write, whether the
 * entry can be reverted and where the reversal is booked.
 * It never resolves accounts (CONTRATO-CONTABLE).
 *
 * Used by the handlers that post entries: stock adjustments (u3-05), opening
 * balances (u3-10), historical entries (u3-11) and opening AR/AP (u3-12).
 */

/** Tenant and actor of the undo; every read carries `organization_id`. */
export interface ImportEntryReversalInput {
  entry_id: number;
  organization_id: number;
  /**
   * Entity of the entry (from the item or effect, §6.6). Required: with one
   * entity per store, the organization alone does not pin the entry. A
   * mismatch is `not_found`.
   */
  accounting_entity_id: number;
  /** User who requested the undo; stays as creator of the reversal. */
  user_id?: number | null;
  /**
   * Per-store number of the run being undone (`import_runs.number`, the «#123»
   * of «Importación #123»). Builds the default reason «Reversión de
   * importación #N» (§6.6 step 5); never the `public_id` UUID, which the
   * accountant cannot read.
   */
  run_number: number;
  /** Overrides the default reason in the reversal description («Motivo: …»). */
  reason?: string | null;
  /**
   * §6.5.1 point 1.2: the entry must be in an `open` period. Without it a
   * closed month of the current year is reversed with today's date (P-FQ6.2 B).
   */
  open_period_only?: boolean;
  /**
   * PERLA-U311 N1: the reversal goes to the period and the date of the
   * ORIGINAL, whatever month its chain went through, and that month has to be
   * open (`undoPlaces` says when it is this and when the last one's).
   */
  at_original?: boolean;
}

/** Decision of the read-only check (also the preview of u3-13). */
export type ImportEntryReversalCheck =
  | { kind: 'revertible'; placement: VoidPlacement }
  | { kind: 'already_reverted'; reversal_entry_id: number }
  | {
      kind: 'blocked';
      reason: RevertBlockReason;
      /** Accountant-facing text of P-FQ6.2 B, when the block comes from it. */
      message?: string;
      ref?: { ref_table: string; ref_id: number };
    }
  | { kind: 'not_found' };

/** Outcome of `revert`, in the vocabulary of `import_run_items` (§4.6). */
export type ImportEntryReversalResult =
  | {
      status: 'reverted';
      /** `already_reverted` when a previous undo (or «Anular») did it. */
      reason?: 'already_reverted';
      /** Goes to `compensated_by_ref_id` of the `accounting_entry` effect. */
      compensation: { ref_table: 'accounting_entries'; ref_id: number };
      reversal_entry_number?: string;
    }
  | {
      status: 'blocked';
      reason: RevertBlockReason;
      message?: string;
      ref?: { ref_table: string; ref_id: number };
    }
  | { status: 'not_applicable'; reason: 'not_found' };

/**
 * What the caller wants of the effect of `entry_id`: out (`revert`), or
 * counted again after a reversal (`restore`, §6.5.1 point 1.4).
 */
type ReversalGoal = 'revert' | 'restore';

/** Most times `write` follows a chain that moved while it waited for the lock. */
const MAX_CHAIN_MOVES = 3;

/** P-FQ6.2 B blocks mapped to the importer's closed list (§6.6 step 4). */
const PLACEMENT_BLOCKS: Record<string, RevertBlockReason> = {
  closed_period_other_year: 'period_closed',
  no_open_period: 'period_closed',
  declaration_presented: 'declaration_presented',
};

/**
 * Bank reconciliation, in ANY state, that holds the entry `entry` (SQL of its
 * id): crossed with a movement, one of the entries crossed with a single
 * movement, or an approved adjustment. `NULL` = none. The only condition of
 * the preview, of the undo and of the initial stock of the historical entries.
 */
export const entryReconciliationSql = (entry: Prisma.Sql): Prisma.Sql => Prisma.sql`(
  SELECT br."reconciliation_id" FROM (
    SELECT m."reconciliation_id" FROM "bank_reconciliation_matches" m WHERE m."accounting_entry_id" = ${entry}
    UNION ALL
    SELECT m."reconciliation_id" FROM "bank_reconciliation_match_items" mi
      JOIN "bank_reconciliation_matches" m ON m."id" = mi."match_id" WHERE mi."accounting_entry_id" = ${entry}
    UNION ALL
    SELECT j."reconciliation_id" FROM "bank_reconciliation_adjustments" j
      WHERE j."accounting_entry_id" = ${entry} AND j."status" = 'approved'
  ) br ORDER BY br."reconciliation_id" LIMIT 1)`;

/**
 * The void found, once the entry was already marked, that it can no longer be
 * undone: whoever opened the transaction must roll it back. The undo engine
 * leaves the record blocked with `reason`.
 */
export class EntryReversalRollbackError extends Error {
  constructor(
    readonly reason: RevertBlockReason,
    readonly entry_id: number,
  ) {
    super(`Import entry reversal rolled back: ${reason}`);
    this.name = 'EntryReversalRollbackError';
  }
}

/** A reconciliation completed between the decision and the write (QUI-1330). */
const isEntryReconciled = (error: unknown): boolean =>
  error instanceof VendixHttpException && error.errorCode === ErrorCodes.ACC_ENTRY_RECONCILED.code;

/** Prisma errors after which the whole item transaction is retried. */
const RETRYABLE_CODES = new Set(['P2002', 'P2034']);

/**
 * Most lines of an entry this adapter reads into memory. A bigger one (an
 * opening balance goes up to 50,000) is reversed the same way, but the
 * database copies its lines ({@link copyReversedLines}): reading them three
 * times and sending them back took hundreds of MiB and several seconds with
 * the numbering lock taken, which every other load and undo of the entity
 * waits for (u5-37).
 */
export const REVERSAL_LINES_IN_MEMORY = 1_000;

const ENTRY_SELECT = {
  id: true,
  organization_id: true,
  store_id: true,
  accounting_entity_id: true,
  entry_number: true,
  entry_type: true,
  status: true,
  description: true,
  entry_date: true,
  fiscal_period_id: true,
  total_debit: true,
  total_credit: true,
  source_type: true,
  source_document_type: true,
  source_document_id: true,
  source_reference: true,
  fiscal_period: {
    select: { id: true, name: true, status: true, start_date: true, end_date: true },
  },
  accounting_entry_lines: {
    select: {
      account_id: true,
      description: true,
      debit_amount: true,
      credit_amount: true,
      third_party_id: true,
      third_party_type: true,
      third_party_name: true,
      third_party_tax_id: true,
      third_party_dv: true,
      third_party_document_type: true,
      store_id: true,
      cost_center_id: true,
    },
    orderBy: { id: 'asc' as const },
    // One more than the limit: enough to know that it is a big one.
    take: REVERSAL_LINES_IN_MEMORY + 1,
  },
} as const;

/** Entry shape `voidEntryWithReversal` takes (shared with «Anular»). */
type VoidableEntry = Parameters<typeof voidEntryWithReversal>[1];

type LoadedEntry = Omit<VoidableEntry, 'accounting_entity_id'> & {
  organization_id: number;
  /** Nullable in the schema; `decide` blocks an entry without it. */
  accounting_entity_id: number | null;
  status: string;
  source_type: string | null;
  entry_date: Date;
  fiscal_period: {
    id: number;
    name: string;
    status: string;
    start_date: Date;
    end_date: Date;
  } | null;
};

/** True for the errors after which the caller retries its transaction. */
export function isEntryReversalRetryable(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  // A raw query (the row locks) reports the same conflict as `P2010` with the text of Postgres.
  if (code === 'P2010') return /could not serialize|deadlock detected/i.test(String(message ?? ''));
  return typeof code === 'string' && RETRYABLE_CODES.has(code);
}

declare const ATTEMPT_BRAND: unique symbol;

/**
 * Proof that the caller runs `revert` inside `withEntryReversalRetry`. Only
 * `withEntryReversalRetry` mints it (one per attempt) and `revert` refuses to
 * run without one, so a consumer that forgets the retry fails on its first
 * test instead of marking items as `error` under concurrency in production.
 */
export type EntryReversalAttempt = {
  /** 1 for the first attempt, 2 for the first retry, … */
  readonly attempt: number;
  readonly [ATTEMPT_BRAND]: true;
};

/** Context of `revert`: the item's context plus the retry proof. */
export type EntryReversalCtx = RevertCtx & { attempt: EntryReversalAttempt };

const MINTED_ATTEMPTS = new WeakSet<object>();

function mintAttempt(attempt: number): EntryReversalAttempt {
  const token = Object.freeze({ attempt }) as EntryReversalAttempt;
  MINTED_ATTEMPTS.add(token);
  return token;
}

export interface EntryReversalRetryOptions {
  /**
   * Wait before each retry; its length is the retry budget. Default `[0]`:
   * one immediate retry (§6.6 step 5). The undo engine (u3-13) passes its
   * `IMPORT_LIMITS` backoff here instead of wrapping a second retry loop.
   */
  delays_ms?: readonly number[];
  logger?: Pick<Logger, 'warn'>;
}

/**
 * Runs `attempt` (which must open its own transaction and pass the
 * `EntryReversalAttempt` it receives to `revert`) and, on `P2002`
 * (another writer numbered `AE-<año>-…` at the same time) or `P2034`
 * (serialization conflict), runs it again with a fresh transaction, once per
 * entry of `delays_ms`. The last failure propagates.
 *
 * This retry, not the numbering lock, is what keeps concurrent reversals
 * from surfacing `P2002`: inside the item's `Serializable` transaction the
 * snapshot is fixed by its first statement, so after waiting for the lock a
 * reversal still reads the old maximum and the old status. Postgres then
 * fails it (40001 → `P2034` for the row or number another serializable
 * transaction committed; `P2002` only against a writer it could see), and
 * only a new transaction, whose snapshot starts after that commit, sees the
 * new number or the void. The retry cannot happen in the same transaction:
 * Postgres aborts it on the error.
 */
export async function withEntryReversalRetry<T>(
  attempt: (proof: EntryReversalAttempt) => Promise<T>,
  options: EntryReversalRetryOptions = {},
): Promise<T> {
  const delays = options.delays_ms ?? [0];
  for (let retry = 0; ; retry++) {
    try {
      return await attempt(mintAttempt(retry + 1));
    } catch (error) {
      if (!isEntryReversalRetryable(error) || retry >= delays.length) throw error;
      options.logger?.warn(
        `import entry reversal: ${(error as { code: string }).code}, retry ${retry + 1} of ${delays.length}`,
      );
      if (delays[retry] > 0) {
        await new Promise((resolve) => setTimeout(resolve, delays[retry]));
      }
    }
  }
}

/** Key of the numbering lock of one accounting entity (§6.1, §6.6 step 5). */
export function entryNumberLockKey(accounting_entity_id: number): string {
  return `je-number:${accounting_entity_id}`;
}

/**
 * Advisory lock of the entry numbering of one accounting entity (key
 * `je-number:<accounting_entity_id>`, the same as the importer's load, §6.1).
 * Scoped by organization through `accounting_entities`: no row (entity of
 * another organization) means no lock and `false`.
 *
 * It orders the writers that take it (the load's renumbering and the undo):
 * one waits until the other ends. Under Read Committed the waiter then reads
 * the committed maximum; under the undo's `Serializable` its snapshot is
 * older than the wait, so it fails with `P2034` and `withEntryReversalRetry`
 * runs it again with a fresh snapshot. The lock does not replace the retry.
 *
 * Taking it as the first statement of the transaction does not change this:
 * the lock is a `SELECT`, and Postgres fixes the Serializable snapshot when
 * that statement starts, before it waits (unlike `LOCK TABLE`, which takes
 * no snapshot). Checked on Postgres 15 with two Serializable sessions whose
 * first statement was this lock: the waiter read the old maximum and failed
 * with 40001 (not 23505); under Read Committed it read the new maximum.
 * Reproduce: table `n(entity int, num int, unique (entity, num))`; A and B
 * each run `BEGIN ISOLATION LEVEL <iso>; SELECT
 * pg_advisory_xact_lock(hashtext('je-number:1'));` (B waits), then A runs
 * `INSERT INTO n SELECT 1, coalesce(max(num), 0) + 1 FROM n WHERE entity = 1`
 * and commits; B runs the same insert.
 */
export async function lockEntryNumbering(
  tx: Prisma.TransactionClient,
  organization_id: number,
  accounting_entity_id: number,
): Promise<boolean> {
  // `$executeRaw` (row count): the `void` of the lock is never deserialized.
  const rows = await importScopedExecuteRaw(
    tx,
    importScopedSql`SELECT pg_advisory_xact_lock(hashtext(${entryNumberLockKey(accounting_entity_id)}::text))
      FROM accounting_entities
      WHERE id = ${accounting_entity_id} AND ${tenantSql({ organization_id })}`,
  );
  return rows > 0;
}

/**
 * Row lock of the entry (`SELECT … FOR UPDATE`), scoped by organization and
 * entity: no row means no lock and `false`. It makes the second read of
 * `revert` safe whatever the caller's isolation level, also against writers
 * that never take the numbering lock («Anular» from the UI, payroll):
 * - Read Committed: it waits for a concurrent void to commit, and the read
 *   that follows sees `voided` (→ `already_reverted`, no second reversal);
 * - Serializable: a row updated by a transaction committed after the
 *   snapshot fails with 40001 (`P2034`) and `withEntryReversalRetry` decides
 *   again with a fresh snapshot.
 * Without it, under Read Committed the unconditional `update where { id }` of
 * `voidEntryWithReversal` would void the entry again and book a second
 * reversal.
 *
 * Reproduce on Postgres (two psql sessions on a scratch table
 * `e(id int primary key, status text)` with row `(70, 'posted')`): A runs
 * `BEGIN ISOLATION LEVEL <iso>; SELECT status FROM e WHERE id = 70;`, B runs
 * `BEGIN; UPDATE e SET status = 'voided' WHERE id = 70;`, A runs
 * `SELECT 1 FROM e WHERE id = 70 FOR UPDATE;` (waits), B commits. Read
 * Committed: A's next read returns `voided`. Serializable: A's lock fails
 * with 40001 «could not serialize access due to concurrent update».
 */
export async function lockEntryRow(
  tx: Prisma.TransactionClient,
  organization_id: number,
  accounting_entity_id: number,
  entry_id: number,
): Promise<boolean> {
  const rows = await importScopedExecuteRaw(
    tx,
    importScopedSql`SELECT 1 FROM accounting_entries
      WHERE id = ${entry_id} AND accounting_entity_id = ${accounting_entity_id}
        AND ${tenantSql({ organization_id })}
      FOR UPDATE`,
  );
  return rows > 0;
}

/** What `String.prototype.trim` takes off, for the `btrim` of Postgres. */
const JS_WHITESPACE =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/**
 * Lines of the reversal of a big entry, written by the database in the same
 * transaction. They are the ones `voidEntryWithReversal` writes, column by
 * column and in the same order: debit and credit swapped, third party, cost
 * center and store of each line (`entryLineStoreId`). A spec compares both on
 * the same entry: whoever changes one has to change the other.
 */
async function copyReversedLines(
  tx: Prisma.TransactionClient,
  organization_id: number,
  entry_id: number,
  reversal_entry_id: number,
): Promise<void> {
  const org = { organization_id };
  const copied = await importScopedExecuteRaw(
    tx,
    importScopedSql`INSERT INTO accounting_entry_lines (entry_id, account_id, description, debit_amount, credit_amount,
        third_party_id, third_party_type, third_party_name, third_party_tax_id, third_party_dv, third_party_document_type,
        store_id, cost_center_id, created_at)
      SELECT r.id, l.account_id, left(btrim('Reversal: ' || COALESCE(l.description, ''), ${JS_WHITESPACE}::text), 500), l.credit_amount, l.debit_amount,
        l.third_party_id, l.third_party_type, l.third_party_name, l.third_party_tax_id, l.third_party_dv, l.third_party_document_type,
        COALESCE(l.store_id, e.store_id), l.cost_center_id, (now() AT TIME ZONE 'UTC')
      FROM accounting_entries e
      JOIN accounting_entries r ON r.id = ${reversal_entry_id} AND r.reversal_of_entry_id = e.id AND ${tenantSql(org, 'r')}
      JOIN accounting_entry_lines l ON l.entry_id = e.id
      WHERE e.id = ${entry_id} AND ${tenantSql(org, 'e')}
      ORDER BY l.id`,
  );
  // The caller saw more than these: a reversal without its lines never stays.
  if (copied <= REVERSAL_LINES_IN_MEMORY) throw new Error(`import entry reversal: only ${copied} lines of entry #${entry_id} copied`);
}

@Injectable()
export class ImportEntryReversalAdapter {
  private readonly logger = new Logger(ImportEntryReversalAdapter.name);

  /**
   * Read-only decision (§6.6 steps 1–4): never writes, never throws on a
   * block. Order: not found → already reverted (by the live end of the chain
   * of reversals, §6.5.1 point 1.5) → reconciled → declaration
   * covering the date (also in an open month) → placement.
   */
  async check(
    input: ImportEntryReversalInput,
    ctx: Pick<RevertCtx, 'tx'> & Partial<Pick<RevertCtx, 'now'>>,
  ): Promise<ImportEntryReversalCheck> {
    return this.read(input, 'revert', ctx);
  }

  /**
   * `check` of {@link restore}: `already_reverted` = the effect already counts
   * again (`reversal_entry_id` is the entry that carries it).
   */
  async checkRestore(
    input: ImportEntryReversalInput,
    ctx: Pick<RevertCtx, 'tx'> & Partial<Pick<RevertCtx, 'now'>>,
  ): Promise<ImportEntryReversalCheck> {
    return this.read(input, 'restore', ctx);
  }

  private async read(
    input: ImportEntryReversalInput,
    goal: ReversalGoal,
    ctx: Pick<RevertCtx, 'tx'> & Partial<Pick<RevertCtx, 'now'>>,
  ): Promise<ImportEntryReversalCheck> {
    const target = await this.target(input, goal, ctx.tx);
    if ('kind' in target) return target;
    const decision = await this.decide(target.entry, input, ctx.tx, ctx.now);
    return decision.kind === 'revertible'
      ? { kind: 'revertible', placement: decision.placement }
      : decision;
  }

  /**
   * Reverts the entry inside `ctx.tx` (the item's Serializable transaction).
   * Repeating it is idempotent: an entry already voided with its reversal
   * comes back `reverted / already_reverted` without writing. If that reversal
   * was itself reversed, the effect is live again and what is reverted is the
   * last entry of the chain (§6.6 step 2). With a closed month of the current
   * year, the reversal is dated `ctx.now`.
   *
   * Contract for every caller (u3-05, u3-10, u3-11, u3-12, u3-13): `P2002`
   * and `P2034` propagate, because Postgres aborts the transaction on them and
   * nothing can be retried inside it. The caller opens the transaction that
   * calls `revert` inside `withEntryReversalRetry((attempt) =>
   * prisma.$transaction((tx) => adapter.revert(input, { ...ctx, tx, attempt }),
   * { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }))`
   * (the item's isolation, §6.6; the row lock keeps a single reversal under
   * Read Committed too), passing its `IMPORT_LIMITS` backoff as `delays_ms` (one retry by
   * default), so a concurrent reversal of the same entity or entry comes back
   * with the next number or `already_reverted` instead of failing the item.
   * «Reemplazar» (u3-10) included: it wraps the load's own transaction.
   * Enforced: without an `attempt` minted by `withEntryReversalRetry`,
   * `revert` throws before reading anything.
   */
  async revert(
    input: ImportEntryReversalInput,
    ctx: EntryReversalCtx,
  ): Promise<ImportEntryReversalResult> {
    return this.write(input, 'revert', ctx);
  }

  /**
   * The effect of a reverted entry counts ONCE again (§6.5.1 point 1.4): its
   * reversal is reversed, with the same function and the same contract as
   * {@link revert}. The original is never reopened nor written again and no
   * account is resolved. Idempotent: when it already counts, it comes back
   * `reverted / already_reverted` without writing.
   */
  async restore(
    input: ImportEntryReversalInput,
    ctx: EntryReversalCtx,
  ): Promise<ImportEntryReversalResult> {
    return this.write(input, 'restore', ctx);
  }

  private async write(
    input: ImportEntryReversalInput,
    goal: ReversalGoal,
    ctx: EntryReversalCtx,
  ): Promise<ImportEntryReversalResult> {
    if (!ctx.attempt || !MINTED_ATTEMPTS.has(ctx.attempt)) {
      throw new Error(
        'ImportEntryReversalAdapter.revert must run inside withEntryReversalRetry (pass its attempt in ctx)',
      );
    }
    const tx = ctx.tx;
    let target = await this.target(input, goal, tx);

    // Numbering lock (§6.6 step 5) and row lock of the entry, then a second
    // read. The row lock waits for any writer of the entry, «Anular» included
    // (it does not take the numbering lock), so the decision does not depend
    // on the caller's isolation level: under Read Committed the second read
    // sees a void committed while waiting; under Serializable the row lock
    // (or the write below) fails with P2034 and the caller's retry decides
    // again (see `withEntryReversalRetry` and `lockEntryRow`). The second read
    // follows the chain again: if it moved to another entry, that one is
    // locked too before writing.
    for (let moves = 0; 'entry' in target; moves += 1) {
      const { entry }: { entry: LoadedEntry } = target;
      if (entry.accounting_entity_id == null) break;
      if (moves === MAX_CHAIN_MOVES) return { status: 'blocked', reason: 'changed_after_import' };
      const locked =
        (await lockEntryNumbering(tx, input.organization_id, entry.accounting_entity_id)) &&
        (await lockEntryRow(tx, input.organization_id, entry.accounting_entity_id, entry.id));
      if (!locked) return { status: 'not_applicable', reason: 'not_found' };
      target = await this.target(input, goal, tx);
      if ('entry' in target && target.entry.id === entry.id) break;
    }

    const entry = 'entry' in target ? target.entry : null;
    const decision: Decision = 'entry' in target ? await this.decide(target.entry, input, tx, ctx.now) : target;
    switch (decision.kind) {
      case 'not_found':
        return { status: 'not_applicable', reason: 'not_found' };
      case 'already_reverted':
        return {
          status: 'reverted',
          reason: 'already_reverted',
          compensation: {
            ref_table: 'accounting_entries',
            ref_id: decision.reversal_entry_id,
          },
        };
      case 'blocked':
        return {
          status: 'blocked',
          reason: decision.reason,
          ...(decision.message ? { message: decision.message } : {}),
          ...(decision.ref ? { ref: decision.ref } : {}),
        };
      case 'revertible':
        break;
    }
    if (!entry) return { status: 'not_applicable', reason: 'not_found' };

    const big = (entry.accounting_entry_lines?.length ?? 0) > REVERSAL_LINES_IN_MEMORY;
    const { reversal_entry } = await voidEntryWithReversal(
      tx,
      // Only a big entry goes without its lines: they are copied right below.
      { ...entry, accounting_entity_id: decision.accounting_entity_id, ...(big ? { accounting_entry_lines: [] } : {}) },
      { organization_id: input.organization_id, user_id: input.user_id ?? null },
      decision.placement,
      input.reason?.trim() || `Reversión de importación #${input.run_number}`,
    ).catch((error: unknown) => {
      throw isEntryReconciled(error) ? new EntryReversalRollbackError('entry_reconciled', entry.id) : error;
    });
    if (big) await copyReversedLines(tx, input.organization_id, entry.id, reversal_entry.id);
    this.logger.log(
      `import ${goal} ${ctx.revert_public_id}: entry #${entry.id} voided, reversal #${reversal_entry.id}`,
    );
    return {
      status: 'reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: reversal_entry.id },
      reversal_entry_number: reversal_entry.entry_number,
    };
  }

  /**
   * Entry to void for `goal`, following the chain of reversals from the
   * original to its live end (`entryReversalChain`), or why there is none.
   */
  private async target(
    input: ImportEntryReversalInput,
    goal: ReversalGoal,
    tx: Prisma.TransactionClient,
  ): Promise<{ entry: LoadedEntry } | Exclude<ImportEntryReversalCheck, { kind: 'revertible' }>> {
    const original = await this.loadEntry(input, tx);
    if (!original) return { kind: 'not_found' };
    const links: EntryChainLink[] = [];
    let last: Pick<EntryChainLink, 'id' | 'status'> = original;
    while (last.status === 'voided') {
      const reversal = await tx.accounting_entries.findFirst({
        where: {
          organization_id: input.organization_id,
          reversal_of_entry_id: last.id,
          source_type: 'reversal',
        },
        select: { id: true, status: true },
        orderBy: { id: 'asc' },
      });
      if (!reversal || links.some((l) => l.id === reversal.id)) break;
      links.push({ ...reversal, reversal_of_entry_id: last.id });
      last = reversal;
    }
    const chain = entryReversalChain(original, links);
    if (chain.kind === 'broken') {
      // Voided without a reversal: nobody can tell what to undo here.
      return { kind: 'blocked', reason: chain.last_status === 'voided' ? 'changed_after_import' : 'entry_pending' };
    }
    if ((chain.kind === 'live') !== (goal === 'revert')) {
      return { kind: 'already_reverted', reversal_entry_id: chain.last_id };
    }
    if (chain.last_id === original.id) return { entry: original };
    const last_entry = await this.loadEntry({ ...input, entry_id: chain.last_id }, tx);
    if (!last_entry) return { kind: 'not_found' };
    // The one to void is the last; when and where, and what is checked of that month, are of the original.
    const { entry_date, fiscal_period_id, fiscal_period } = original;
    return { entry: input.at_original ? { ...last_entry, entry_date, fiscal_period_id, fiscal_period } : last_entry };
  }

  private async loadEntry(
    input: ImportEntryReversalInput,
    tx: Prisma.TransactionClient,
  ): Promise<LoadedEntry | null> {
    if (
      !isPositiveInt(input.entry_id) ||
      !isPositiveInt(input.organization_id) ||
      !isPositiveInt(input.accounting_entity_id)
    ) {
      return null;
    }
    const entry = (await tx.accounting_entries.findFirst({
      where: {
        id: input.entry_id,
        organization_id: input.organization_id,
        accounting_entity_id: input.accounting_entity_id,
      },
      select: ENTRY_SELECT,
    })) as LoadedEntry | null;
    return entry;
  }

  private async decide(
    entry: LoadedEntry,
    input: ImportEntryReversalInput,
    tx: Prisma.TransactionClient,
    now?: Date,
  ): Promise<Decision> {
    if (entry.accounting_entity_id == null || !entry.fiscal_period) {
      // Without an entity or a period the reversal has no safe placement.
      // Same closed-list reason, but the text does not claim a closed month.
      return {
        kind: 'blocked',
        reason: 'period_closed',
        message:
          `El asiento ${entry.entry_number} no tiene periodo contable asignado, así que no hay dónde ` +
          'registrar su reversión sin cambiar la fecha. Registra el ajuste con un asiento manual.',
      };
    }

    const [held] = await importScopedQueryRaw<{ reconciliation_id: number | null }[]>(
      tx,
      importScopedSql`SELECT ${entryReconciliationSql(Prisma.sql`e."id"`)} AS reconciliation_id
        FROM "accounting_entries" e
        WHERE e."id" = ${entry.id} AND ${tenantSql({ organization_id: input.organization_id }, 'e')}`,
    );
    if (held?.reconciliation_id != null) {
      return {
        kind: 'blocked',
        reason: 'entry_reconciled',
        ref: { ref_table: 'bank_reconciliations', ref_id: Number(held.reconciliation_id) },
      };
    }

    // Same rule as «Anular» (presentedDeclarationWhere), checked in every
    // period, open month included (§6.6 step 3).
    const declaration = await tx.tax_declaration_drafts.findFirst({
      where: {
        organization_id: input.organization_id,
        ...presentedDeclarationWhere(entry.accounting_entity_id, entry.entry_date),
      },
      select: { id: true, declaration_type: true, period_start: true, period_end: true },
    });
    if (declaration) {
      return {
        kind: 'blocked',
        reason: 'declaration_presented',
        message:
          `La declaración de ${presentedDeclarationLabel(declaration)} ya se presentó y cubre la fecha del asiento ` +
          `${entry.entry_number}. Deshacerlo cambiaría cifras ya declaradas por ${formatMoney(Number(entry.total_debit))}; ` +
          'corrige la declaración o registra el ajuste con un asiento manual en el periodo abierto.',
        ref: { ref_table: 'tax_declaration_drafts', ref_id: declaration.id },
      };
    }

    const accounting_entity_id = entry.accounting_entity_id;
    if (entry.fiscal_period.status === 'open') {
      // Never `undefined`: without a placement the reversal would be dated
      // today (journal-entry-flow.service.ts, `voidEntryWithReversal`).
      return {
        kind: 'revertible',
        accounting_entity_id,
        placement: {
          fiscal_period_id: entry.fiscal_period.id,
          entry_date: entry.entry_date,
          description_suffix: '',
        },
      };
    }

    if (input.open_period_only || input.at_original) {
      return {
        kind: 'blocked',
        reason: 'period_closed',
        message:
          `El mes ${entry.fiscal_period.name} del asiento ${entry.entry_number} no está abierto. ` +
          'Reabre el mes o registra el ajuste con un asiento manual.',
        ref: { ref_table: 'fiscal_periods', ref_id: entry.fiscal_period.id },
      };
    }

    const resolved = await tryResolveVoidPlacement(
      {
        entry_number: entry.entry_number,
        entry_date: entry.entry_date,
        accounting_entity_id: entry.accounting_entity_id,
        fiscal_period_id: entry.fiscal_period_id,
        source_type: entry.source_type,
        total_debit: entry.total_debit,
        fiscal_period: entry.fiscal_period,
      },
      tx,
      now,
    );
    if (resolved.blocked) {
      return {
        kind: 'blocked',
        reason: PLACEMENT_BLOCKS[resolved.blocked] ?? 'period_closed',
        // The texts of P-FQ6.2 B speak of «Anular»; the undo history shows
        // its own copy with the same facts.
        message: undoBlockMessage(resolved.blocked, entry),
      };
    }
    if (!resolved.placement) {
      // Unreachable (only an open period returns null), kept fail-closed.
      return { kind: 'blocked', reason: 'period_closed' };
    }
    return { kind: 'revertible', accounting_entity_id, placement: resolved.placement };
  }
}

/** `check` decision plus the entity already proven non-null for the write. */
type Decision =
  | Exclude<ImportEntryReversalCheck, { kind: 'revertible' }>
  | { kind: 'revertible'; placement: VoidPlacement; accounting_entity_id: number };

/**
 * Undo wording of the P-FQ6.2 B blocks: the same facts as «Anular» (entry,
 * closed month, year, amount), written for the undo instead of rewriting the
 * void's text, so a change in that copy never leaks «Anular» into the undo.
 */
function undoBlockMessage(blocked: string, entry: LoadedEntry): string {
  const month = entry.fiscal_period?.name ?? '';
  const amount = formatMoney(Number(entry.total_debit));
  if (blocked === 'no_open_period') {
    return (
      `El mes ${month} está cerrado y no hay un periodo abierto para hoy donde ` +
      `registrar la reversión del asiento ${entry.entry_number}. Crea o abre el periodo del mes actual y vuelve a deshacer.`
    );
  }
  if (blocked === 'declaration_presented') {
    // Unreachable from `decide` (the declaration is checked first); kept so
    // the mapping stays total.
    return (
      `Requiere decisión del contador: el asiento ${entry.entry_number} es de ${month}, un mes cerrado, ` +
      `y la declaración que cubre su fecha ya se presentó. Deshacerlo cambiaría cifras ya declaradas por ${amount}.`
    );
  }
  const year = new Date(entry.entry_date).getUTCFullYear();
  return (
    `Requiere decisión del contador: el asiento ${entry.entry_number} es de ${month}, un mes cerrado de ${year}. ` +
    `Deshacerlo cambiaría los estados financieros de ese año por ${amount}. ` +
    'Registra el ajuste con un asiento manual en el periodo abierto.'
  );
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

