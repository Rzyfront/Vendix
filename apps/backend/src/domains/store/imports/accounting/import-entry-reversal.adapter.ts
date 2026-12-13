import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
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
  /** Expected entity (from the item or effect); a mismatch is `not_found`. */
  accounting_entity_id?: number | null;
  /** User who requested the undo; stays as creator of the reversal. */
  user_id?: number | null;
  /** Kept in the reversal description («Motivo: …»). */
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

/** Statuses of a declaration that freeze the figures it covers. */
const PRESENTED_DECLARATION_STATUSES = ['submitted', 'accepted', 'paid'];

/** P-FQ6.2 B blocks mapped to the importer's closed list (§6.6 step 4). */
const PLACEMENT_BLOCKS: Record<string, RevertBlockReason> = {
  closed_period_other_year: 'period_closed',
  no_open_period: 'period_closed',
  declaration_presented: 'declaration_presented',
};

/** Prisma errors after which the whole item transaction is retried once. */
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
    select: { id: true, name: true, status: true },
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

type LoadedEntry = {
  id: number;
  organization_id: number;
  store_id: number | null;
  accounting_entity_id: number | null;
  entry_number: string;
  entry_type: unknown;
  status: string;
  description: string | null;
  entry_date: Date;
  fiscal_period_id: number | null;
  total_debit: unknown;
  total_credit: unknown;
  source_document_type: string | null;
  source_document_id: number | null;
  source_reference: string | null;
  fiscal_period: { id: number; name: string; status: string } | null;
  accounting_entry_lines: Array<Record<string, any>>;
};

/** True for the errors after which the caller retries its transaction once. */
export function isEntryReversalRetryable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && RETRYABLE_CODES.has(code);
}

/**
 * Runs `attempt` (which must open its own transaction) and, on `P2002`
 * (another writer numbered `AE-<año>-…` at the same time) or `P2034`
 * (serialization conflict), runs it once more with a fresh transaction.
 *
 * The retry cannot happen inside the same transaction: Postgres aborts it on
 * the error, and under `Serializable` the snapshot would not see the number
 * the other writer committed. A second failure propagates.
 */
export async function withEntryReversalRetry<T>(
  attempt: () => Promise<T>,
  logger?: Pick<Logger, 'warn'>,
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!isEntryReversalRetryable(error)) throw error;
    logger?.warn(
      `import entry reversal: ${(error as { code: string }).code}, retrying the transaction once`,
    );
    return attempt();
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
    ctx: Pick<RevertCtx, 'tx'>,
  ): Promise<ImportEntryReversalCheck> {
    const entry = await this.loadEntry(input, ctx.tx);
    if (!entry) return { kind: 'not_found' };
    return this.decide(entry, input, ctx.tx);
  }

  /**
   * Reverts the entry inside `ctx.tx` (the item's Serializable transaction).
   * Repeating it is idempotent: an entry already voided with its reversal
   * comes back `reverted / already_reverted` without writing. `P2002` and
   * `P2034` propagate: the caller retries its transaction once with
   * `withEntryReversalRetry` (§6.6 step 5).
   */
  async revert(
    input: ImportEntryReversalInput,
    ctx: RevertCtx,
  ): Promise<ImportEntryReversalResult> {
    const tx = ctx.tx;
    let entry = await this.loadEntry(input, tx);
    if (!entry) return { status: 'not_applicable', reason: 'not_found' };

    // The numbering lock also serializes two undos of the same entry; the
    // entry is read again after it so the second one sees the first void.
    if (entry.accounting_entity_id != null && entry.status === 'posted') {
      const locked = await lockEntryNumbering(
        tx,
        input.organization_id,
        entry.accounting_entity_id,
      );
      if (!locked) return { status: 'not_applicable', reason: 'not_found' };
      entry = await this.loadEntry(input, tx);
      if (!entry) return { status: 'not_applicable', reason: 'not_found' };
    }

    const decision = await this.decide(entry, input, tx);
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
      entry as Parameters<typeof voidEntryWithReversal>[1],
      { organization_id: input.organization_id, user_id: input.user_id ?? null },
      decision.placement,
      input.reason?.trim() || 'Reversión de importación',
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
    if (!isPositiveInt(input.entry_id) || !isPositiveInt(input.organization_id)) {
      return null;
    }
    const entry = (await tx.accounting_entries.findFirst({
      where: {
        id: input.entry_id,
        organization_id: input.organization_id,
        ...(input.accounting_entity_id != null
          ? { accounting_entity_id: input.accounting_entity_id }
          : {}),
      },
      select: ENTRY_SELECT,
    })) as LoadedEntry | null;
    return entry;
  }

  private async decide(
    entry: LoadedEntry,
    input: ImportEntryReversalInput,
    tx: Prisma.TransactionClient,
  ): Promise<ImportEntryReversalCheck> {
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
      return { kind: 'blocked', reason: 'period_closed' };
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

    const declaration = await tx.tax_declaration_drafts.findFirst({
      where: {
        organization_id: input.organization_id,
        accounting_entity_id: entry.accounting_entity_id,
        status: { in: PRESENTED_DECLARATION_STATUSES as never },
        period_start: { lte: entry.entry_date },
        period_end: { gte: startOfUtcDay(entry.entry_date) },
      },
      select: { id: true },
    });
    if (declaration) {
      return {
        kind: 'blocked',
        reason: 'declaration_presented',
        ref: { ref_table: 'tax_declaration_drafts', ref_id: declaration.id },
      };
    }

    if (entry.fiscal_period.status === 'open') {
      // Never `undefined`: without a placement the reversal would be dated
      // today (journal-entry-flow.service.ts, `voidEntryWithReversal`).
      return {
        kind: 'revertible',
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
    );
    if (resolved.blocked) {
      return {
        kind: 'blocked',
        reason: PLACEMENT_BLOCKS[resolved.blocked] ?? 'period_closed',
        message: resolved.message,
      };
    }
    if (!resolved.placement) {
      // Unreachable (only an open period returns null), kept fail-closed.
      return { kind: 'blocked', reason: 'period_closed' };
    }
    return { kind: 'revertible', placement: resolved.placement };
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function startOfUtcDay(date: Date): Date {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
