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
import {
  importScopedExecuteRaw,
  importScopedSql,
  tenantSql,
} from '../common/import-tenant-sql';
import type { RevertBlockReason } from '../contracts/imports-contract';
import type { RevertCtx } from '../contracts/import-target-handler.types';

/**
 * Accounting undo of the importer (odd/tasks/importador-universal.md §6.6,
 * u3-02). There is no new writer: the reversal is `voidEntryWithReversal`,
 * the same function behind «Anular» and the payroll revert, so the reversal
 * copies third parties, cost centers and stores, sets `source_type =
 * 'reversal'` and `reversal_of_entry_id`, and runs in the caller's
 * transaction. This adapter only decides, without throwing and before any
 * write, whether the entry can be reverted and where the reversal is booked.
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

/** P-FQ6.2 B blocks mapped to the importer's closed list (§6.6 step 4). */
const PLACEMENT_BLOCKS: Record<string, RevertBlockReason> = {
  closed_period_other_year: 'period_closed',
  no_open_period: 'period_closed',
  declaration_presented: 'declaration_presented',
};

/** Prisma errors after which the whole item transaction is retried. */
const RETRYABLE_CODES = new Set(['P2002', 'P2034']);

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
  },
} as const;

/** Entry shape `voidEntryWithReversal` takes (shared with «Anular»). */
type VoidableEntry = Parameters<typeof voidEntryWithReversal>[1];

type LoadedEntry = Omit<VoidableEntry, 'accounting_entity_id'> & {
  organization_id: number;
  /** Nullable in the schema; `decide` blocks an entry without it. */
  accounting_entity_id: number | null;
  status: string;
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
  const code = (error as { code?: unknown } | null)?.code;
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

@Injectable()
export class ImportEntryReversalAdapter {
  private readonly logger = new Logger(ImportEntryReversalAdapter.name);

  /**
   * Read-only decision (§6.6 steps 1–4): never writes, never throws on a
   * block. Order: not found → already reverted → reconciled → declaration
   * covering the date (also in an open month) → placement.
   */
  async check(
    input: ImportEntryReversalInput,
    ctx: Pick<RevertCtx, 'tx'> & Partial<Pick<RevertCtx, 'now'>>,
  ): Promise<ImportEntryReversalCheck> {
    const entry = await this.loadEntry(input, ctx.tx);
    if (!entry) return { kind: 'not_found' };
    const decision = await this.decide(entry, input, ctx.tx, ctx.now);
    return decision.kind === 'revertible'
      ? { kind: 'revertible', placement: decision.placement }
      : decision;
  }

  /**
   * Reverts the entry inside `ctx.tx` (the item's Serializable transaction).
   * Repeating it is idempotent: an entry already voided with its reversal
   * comes back `reverted / already_reverted` without writing. With a closed
   * month of the current year, the reversal is dated `ctx.now`.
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
    if (!ctx.attempt || !MINTED_ATTEMPTS.has(ctx.attempt)) {
      throw new Error(
        'ImportEntryReversalAdapter.revert must run inside withEntryReversalRetry (pass its attempt in ctx)',
      );
    }
    const tx = ctx.tx;
    let entry = await this.loadEntry(input, tx);
    if (!entry) return { status: 'not_applicable', reason: 'not_found' };

    // Numbering lock (§6.6 step 5) and row lock of the entry, then a second
    // read. The row lock waits for any writer of the entry, «Anular» included
    // (it does not take the numbering lock), so the decision does not depend
    // on the caller's isolation level: under Read Committed the second read
    // sees a void committed while waiting; under Serializable the row lock
    // (or the write below) fails with P2034 and the caller's retry decides
    // again (see `withEntryReversalRetry` and `lockEntryRow`).
    if (entry.accounting_entity_id != null && entry.status === 'posted') {
      const locked =
        (await lockEntryNumbering(tx, input.organization_id, entry.accounting_entity_id)) &&
        (await lockEntryRow(tx, input.organization_id, entry.accounting_entity_id, entry.id));
      if (!locked) return { status: 'not_applicable', reason: 'not_found' };
      entry = await this.loadEntry(input, tx);
      if (!entry) return { status: 'not_applicable', reason: 'not_found' };
    }

    const decision = await this.decide(entry, input, tx, ctx.now);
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

    const { reversal_entry } = await voidEntryWithReversal(
      tx,
      { ...entry, accounting_entity_id: decision.accounting_entity_id },
      { organization_id: input.organization_id, user_id: input.user_id ?? null },
      decision.placement,
      input.reason?.trim() || `Reversión de importación #${input.run_number}`,
    );
    this.logger.log(
      `import undo ${ctx.revert_public_id}: entry #${entry.id} voided, reversal #${reversal_entry.id}`,
    );
    return {
      status: 'reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: reversal_entry.id },
      reversal_entry_number: reversal_entry.entry_number,
    };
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
    if (entry.status === 'voided') {
      const reversal = await tx.accounting_entries.findFirst({
        where: {
          organization_id: input.organization_id,
          reversal_of_entry_id: entry.id,
          source_type: 'reversal',
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      return reversal
        ? { kind: 'already_reverted', reversal_entry_id: reversal.id }
        : // Voided without a reversal: nobody can tell what to undo here.
          { kind: 'blocked', reason: 'changed_after_import' };
    }
    if (entry.status !== 'posted') {
      return { kind: 'blocked', reason: 'entry_pending' };
    }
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

    const match = await tx.bank_reconciliation_matches.findFirst({
      where: {
        accounting_entry_id: entry.id,
        accounting_entry: { organization_id: input.organization_id },
      },
      select: { id: true, reconciliation_id: true },
    });
    if (match) {
      return {
        kind: 'blocked',
        reason: 'entry_reconciled',
        ref: { ref_table: 'bank_reconciliations', ref_id: match.reconciliation_id },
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

    const resolved = await tryResolveVoidPlacement(
      {
        entry_number: entry.entry_number,
        entry_date: entry.entry_date,
        accounting_entity_id: entry.accounting_entity_id,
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

