import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { isTypedPortfolioChoice } from '../accounting/portfolio-overlap';
import { SUBLEDGERS_KIND, isTypedSubledgersYes } from '../adapters/import-subledgers-answer';
import { isPickedInitialStock, isRepeatedAgain, isTypedAutoEntriesChoice } from '../accounting/auto-entries-choice';
import {
  IMPORT_BLOCKING_DECISION_KINDS,
  checkImportRunTransition,
  isNeedsInputReason,
  type ImportDecisionKind,
  type ImportDecisionOption,
  type ImportDecisionSuggestedBy,
  type ImportDecisionView,
  type ImportRunStatus,
  type NeedsInputReason,
} from '../contracts/imports-contract';
import { ADVANCES_KIND, importDecisionKey, isTypedAdvancesChoice, type StagingRunRecord } from './staging.types';

/** A decision card the staging writes (§14.5). Ids, keys and counts only. */
export interface StagingDecisionDraft {
  kind: ImportDecisionKind;
  table_id: bigint | null;
  impact: 'low' | 'high';
  options: ImportDecisionOption[];
  /** Column ref the card is about (`column_movement`, `column`, `relation`). */
  column?: string | null;
  suggested?: string | null;
  suggested_by?: ImportDecisionSuggestedBy | null;
  details?: Record<string, unknown>;
  /** What the question is about ({@link ImportTargetCard.subject}). */
  subject?: string;
  /** Low-impact card with a suggestion: born `resolved` (§3.3). */
  resolve_with_suggestion?: boolean;
}

export interface StagingDecisionRecord {
  id: bigint;
  run_id: number;
  table_id: bigint | null;
  kind: string;
  impact: string;
  options: unknown;
  suggested: unknown;
  suggested_by: string | null;
  chosen: unknown;
  chosen_by: string | null;
  chosen_at: Date | null;
  status: string;
}

const json = (value: unknown) => value as Prisma.InputJsonValue;

const valueOf = (value: unknown): string | null =>
  value && typeof value === 'object' && typeof (value as { value?: unknown }).value === 'string'
    ? (value as { value: string }).value
    : null;

const fieldOf = <T>(value: unknown, key: string): T | undefined =>
  value && typeof value === 'object' ? ((value as Record<string, unknown>)[key] as T) : undefined;

/**
 * Column ref a card is about: `suggested.column` (this unit) or u2-02's
 * `column_index` / `split_of` (`"3"`, `"~3"`).
 */
export function decisionColumn(suggested: unknown): string | null {
  const column = fieldOf<string | null>(suggested, 'column');
  if (typeof column === 'string') return column;
  const index = fieldOf<number | null>(suggested, 'column_index');
  if (typeof index === 'number') return String(index);
  const splitOf = fieldOf<number | null>(suggested, 'split_of');
  if (typeof splitOf === 'number') return `~${splitOf}`;
  return null;
}

/** D17: cards of the whole run (`table_id = null`), one for the stock, the receivables and the payables, read by them and by the entries. */
export const IMPORT_SUBLEDGERS_KIND = SUBLEDGERS_KIND;

/** «¿Tus saldos iniciales ya incluyen estos gastos?» (§5.3.3, u5-41): one card for the whole run. */
export const OPENING_EXPENSES_KIND = 'opening_includes_expenses' satisfies ImportDecisionKind;

/** Cards of the whole run (`table_id = null`) that the validation of a table reads. */
export const IMPORT_RUN_CARD_KINDS: readonly ImportDecisionKind[] = [IMPORT_SUBLEDGERS_KIND, ADVANCES_KIND, OPENING_EXPENSES_KIND];

/** Kinds whose card asks to type CARGAR (§14.5 «Confirmación escrita»). */
const TYPED_CONFIRMATION_VALUES: Readonly<Partial<Record<ImportDecisionKind, readonly string[]>>> = {
  opening_double_count: ['load_anyway'],
  opening_exists: ['load_anyway'],
  opening_overlap: ['load_anyway'],
  // Only at a December 31 cut-off: the year-end close books no entries (§6.3).
  result_accounts: ['load_december'],
  puc_leaf_with_entries: ['create'],
  puc_leaf_mapped: ['create'],
  // Its value says which ones.
  journal_repeated: [],
  // Its value carries the amount: whichever it is, the inventory of the books stays different.
  stock_difference: [],
  portfolio_overlap: [],
  opening_includes_subledgers: [],
  // Its details say of which answers the books are short, and by how much.
  opening_includes_advances: [],
};

/** «Reemplazar» next to older openings (`replace:<entry>+<mark>`): their balances stay twice. */
const REPLACE_BESIDE = /^replace:\d+\+/;

const isTypedConfirmation = (kind: string, value: string, details?: unknown): boolean =>
  !!TYPED_CONFIRMATION_VALUES[kind as ImportDecisionKind]?.includes(value) ||
  (kind === 'opening_exists' && REPLACE_BESIDE.test(value)) ||
  // Its value says which accounts: they may stay twice.
  (kind === 'opening_double_count' && value.startsWith('absent_ok:')) ||
  (kind === 'auto_entries_overlap' && isTypedAutoEntriesChoice(value)) ||
  kind === 'stock_difference' ||
  (kind === 'journal_repeated' && isRepeatedAgain(value)) ||
  (kind === 'portfolio_overlap' && isTypedPortfolioChoice(value)) ||
  (kind === IMPORT_SUBLEDGERS_KIND && isTypedSubledgersYes(value)) ||
  (kind === ADVANCES_KIND && isTypedAdvancesChoice(value, details));

/** The card admits this answer: one of its options, or a pick of other groups of initial stock, to see their figures (§6.5.1). */
export const isDecisionAnswer = (kind: string, options: readonly { value: string }[], details: unknown, value: string): boolean =>
  options.some((o) => o.value === value) || (kind === 'auto_entries_overlap' && isPickedInitialStock(value, options, details));

/** The answer to these cards covers the ones it listed; with more it asks again, with fewer it holds. */
const LISTED_KINDS: readonly string[] = ['journal_repeated', 'portfolio_overlap', OPENING_EXPENSES_KIND] satisfies ImportDecisionKind[];

/** The card is now about accounts it did not list (`details.accounts`, cut at a maximum, and their `count`). */
function listsMore(kind: string, suggested: unknown, details: Record<string, unknown> | undefined): boolean {
  const before = fieldOf<Record<string, unknown> | null>(suggested, 'details');
  const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  // The portfolio lists each account with its figures, which go in its answer.
  const nameOf = (item: unknown): unknown => (item && typeof item === 'object' ? fieldOf<string>(item, 'account') : item);
  const known = new Set(listed(before?.accounts).map(nameOf));
  // With more repeated entries than fit in the list, fewer of them show others: only their count tells.
  const cut = kind === 'journal_repeated' && Number(before?.count ?? 0) > known.size;
  // It names no expense: as many of them that add up to more are other ones (u5-41).
  if (kind === OPENING_EXPENSES_KIND && Number(details?.amount ?? 0) > Number(before?.amount ?? 0)) return true;
  return (!cut && listed(details?.accounts).some((a) => !known.has(nameOf(a)))) || Number(details?.count ?? 0) > Number(before?.count ?? 0);
}

/**
 * Decision cards of the staging and the «revisión» rule of §13.2: a run with
 * an `open` high-impact card (or a blocking one: `row_limit`,
 * `staging_capacity`, `fiscal_not_ready`, `approval`) is
 * `needs_input(decisions)`; otherwise `ready`.
 */
@Injectable()
export class ImportStagingDecisionsService {
  constructor(private readonly prisma: StorePrismaService) {}

  async list(runId: number, tableId?: bigint): Promise<StagingDecisionRecord[]> {
    return (await this.prisma.import_decisions.findMany({
      where: {
        run_id: runId,
        status: { not: 'obsolete' },
        ...(tableId !== undefined ? { table_id: tableId } : {}),
      },
      orderBy: { id: 'asc' },
    })) as StagingDecisionRecord[];
  }

  /**
   * `{ kind: chosen value }` of the resolved cards of a table (validation
   * scope) and of the ones of the whole run (D17, the advances), like the load reads them
   * (`ImportApplyRepository.tableDecisions`): the own one wins.
   */
  async resolvedOf(runId: number, tableId: bigint): Promise<Partial<Record<ImportDecisionKind, string>>> {
    const out: Partial<Record<ImportDecisionKind, string>> = {};
    for (const d of [...(await this.ofRun(runId)), ...(await this.list(runId, tableId))]) {
      const value = valueOf(d.chosen);
      if (d.status === 'resolved' && value) out[importDecisionKey(d.kind, decisionColumn(d.suggested)) as ImportDecisionKind] = value;
    }
    return out;
  }

  /** The live cards of the whole run ({@link IMPORT_RUN_CARD_KINDS}), or only the ones of `kinds`. */
  async ofRun(runId: number, kinds: readonly ImportDecisionKind[] = IMPORT_RUN_CARD_KINDS): Promise<StagingDecisionRecord[]> {
    return (await this.prisma.import_decisions.findMany({
      where: { run_id: runId, table_id: null, kind: { in: [...kinds] }, status: { not: 'obsolete' } },
      orderBy: { id: 'asc' },
    })) as StagingDecisionRecord[];
  }

  /** The live card of a kind (and column) of a table, if any. */
  async find(
    runId: number,
    tableId: bigint | null,
    kind: ImportDecisionKind,
    column?: string | null,
  ): Promise<StagingDecisionRecord | null> {
    const rows = (await this.prisma.import_decisions.findMany({
      where: { run_id: runId, table_id: tableId, kind, status: { not: 'obsolete' } },
      orderBy: { id: 'asc' },
    })) as StagingDecisionRecord[];
    return rows.find((d) => (column ?? null) === decisionColumn(d.suggested)) ?? null;
  }

  /** The ones of `tableIds` with a live card of a kind. */
  async asked(runId: number, tableIds: readonly bigint[], kind: ImportDecisionKind): Promise<Set<bigint>> {
    if (!tableIds.length) return new Set();
    const cards = (await this.prisma.import_decisions.findMany({
      where: { run_id: runId, kind, status: { not: 'obsolete' }, table_id: { in: [...tableIds] } },
      select: { table_id: true },
    })) as Pick<StagingDecisionRecord, 'table_id'>[];
    return new Set(cards.flatMap((card) => (card.table_id === null ? [] : [card.table_id])));
  }

  /**
   * Creates the card or refreshes its options/details, keeping what the
   * person already chose when the value is still offered. A typed confirmation
   * only covers the accounts its card listed: with new ones it asks again. So
   * does a card whose `subject` changed (the invoice names another supplier).
   */
  async ensure(run: StagingRunRecord, draft: StagingDecisionDraft): Promise<StagingDecisionRecord> {
    const existing = await this.find(run.id, draft.table_id, draft.kind, draft.column);
    const suggested = json({
      value: draft.suggested ?? null,
      column: draft.column ?? null,
      details: draft.details ?? null,
      ...(draft.subject !== undefined ? { subject: draft.subject } : {}),
    });
    if (existing) {
      const chosen = valueOf(existing.chosen);
      const stillOffered =
        !!chosen &&
        // Only what the card lists now: picked groups come back as an option with their own figures.
        draft.options.some((o) => o.value === chosen) &&
        (draft.subject === undefined || fieldOf<string>(existing.suggested, 'subject') === draft.subject) &&
        !((this.requiresTypedConfirmation(draft.kind, chosen) || LISTED_KINDS.includes(draft.kind)) && listsMore(draft.kind, existing.suggested, draft.details));
      await this.prisma.import_decisions.updateMany({
        where: { id: existing.id, run_id: run.id },
        data: {
          options: json(draft.options),
          suggested,
          impact: draft.impact,
          ...(stillOffered ? {} : { status: 'open', chosen: Prisma.DbNull, chosen_by: null, chosen_at: null }),
        },
      });
      return { ...existing, options: draft.options, suggested, ...(stillOffered ? {} : { status: 'open', chosen: null }) };
    }
    const resolve = draft.impact === 'low' && !!draft.resolve_with_suggestion && !!draft.suggested;
    return (await this.prisma.import_decisions.create({
      data: {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        table_id: draft.table_id,
        kind: draft.kind,
        impact: draft.impact,
        options: json(draft.options),
        suggested,
        suggested_by: draft.suggested ? (draft.suggested_by ?? 'rule') : null,
        chosen: resolve ? json({ value: draft.suggested }) : Prisma.DbNull,
        chosen_by: resolve ? 'suggested' : null,
        chosen_at: resolve ? new Date() : null,
        status: resolve ? 'resolved' : 'open',
      },
    })) as StagingDecisionRecord;
  }

  /** The card of a kind no longer applies. */
  async obsolete(runId: number, tableId: bigint | null, kind: ImportDecisionKind, column?: string | null): Promise<void> {
    const existing = await this.find(runId, tableId, kind, column);
    if (!existing) return;
    await this.prisma.import_decisions.updateMany({
      where: { id: existing.id, run_id: runId },
      data: { status: 'obsolete' },
    });
  }

  /** Every live card of a table (when it moves to another module). */
  async obsoleteTable(runId: number, tableId: bigint, keep: readonly ImportDecisionKind[] = []): Promise<void> {
    await this.prisma.import_decisions.updateMany({
      where: {
        run_id: runId,
        table_id: tableId,
        status: { not: 'obsolete' },
        ...(keep.length ? { kind: { notIn: [...keep] } } : {}),
      },
      data: { status: 'obsolete' },
    });
  }

  /**
   * Cards about a column of the table (`column`, `column_movement`,
   * `relation`, `format`): a structural layout change rebuilds the columns,
   * so their column refs point to something else (§7.6).
   */
  async obsoleteColumns(runId: number, tableId: bigint): Promise<void> {
    await this.prisma.import_decisions.updateMany({
      where: {
        run_id: runId,
        table_id: tableId,
        status: { not: 'obsolete' },
        kind: { in: ['column', 'column_movement', 'relation', 'format'] },
      },
      data: { status: 'obsolete' },
    });
  }

  /** The person's answer (`chosen_by = 'user'`). */
  async choose(runId: number, decisionId: bigint, value: string): Promise<void> {
    await this.prisma.import_decisions.updateMany({
      where: { id: decisionId, run_id: runId },
      data: { chosen: json({ value }), chosen_by: 'user', chosen_at: new Date(), status: 'resolved' },
    });
  }

  /** Asks again what a suggestion had closed; an answer of the person stays. */
  async reopen(runId: number, decisionId: bigint, impact: 'high' | 'low'): Promise<void> {
    await this.prisma.import_decisions.updateMany({
      where: { id: decisionId, run_id: runId, status: 'resolved', chosen_by: 'suggested' },
      data: { status: 'open', impact, chosen: Prisma.DbNull, chosen_by: null, chosen_at: null },
    });
  }

  /** `details`: of the card, for the kinds whose figures say it. */
  requiresTypedConfirmation(kind: string, value: string | null, details?: unknown): boolean {
    if (value !== null) return isTypedConfirmation(kind, value, details);
    return kind === 'auto_entries_overlap' || !!TYPED_CONFIRMATION_VALUES[kind as ImportDecisionKind];
  }

  toView(d: StagingDecisionRecord): ImportDecisionView {
    const options = Array.isArray(d.options) ? (d.options as ImportDecisionOption[]) : [];
    const chosen = valueOf(d.chosen);
    const details = fieldOf<Record<string, unknown> | null>(d.suggested, 'details');
    return {
      id: d.id.toString(),
      kind: d.kind as ImportDecisionKind,
      table_id: d.table_id === null ? null : d.table_id.toString(),
      column: decisionColumn(d.suggested),
      impact: d.impact === 'high' ? 'high' : 'low',
      status: d.status as ImportDecisionView['status'],
      chosen,
      chosen_by: (d.chosen_by as ImportDecisionView['chosen_by']) ?? null,
      suggested: valueOf(d.suggested),
      suggested_by: (d.suggested_by as ImportDecisionView['suggested_by']) ?? null,
      options,
      requires_typed_confirmation: options.some((o) => isTypedConfirmation(d.kind, o.value, details)),
      ...(details ? { details } : {}),
    };
  }

  /** Open cards that keep the run out of `ready` (§4.6, §13.2). */
  async blockingOpen(runId: number): Promise<number> {
    const open = (await this.prisma.import_decisions.findMany({
      where: { run_id: runId, status: 'open' },
      select: { id: true, kind: true, impact: true },
    })) as Pick<StagingDecisionRecord, 'id' | 'kind' | 'impact'>[];
    return open.filter(
      (d) => d.impact === 'high' || (IMPORT_BLOCKING_DECISION_KINDS as readonly string[]).includes(d.kind),
    ).length;
  }

  /**
   * «revisión» after a change (§13.2): from `ready` / `needs_input(decisions)`
   * the run goes where its open cards say. From `needs_input(ai_unavailable |
   * ai_consent | ai_quota | subscription_state)` it only moves when `leaveAiWait` (the person
   * removed the last page waiting for AI: «Escribir a mano», excluded pages).
   * Compare-and-set on status + reason; returns the run as it ended.
   */
  async settle(run: StagingRunRecord, opts: { leaveAiWait?: boolean } = {}): Promise<StagingRunRecord> {
    const reason = isNeedsInputReason(run.needs_input_reason) ? run.needs_input_reason : null;
    const inReview = run.status === 'ready' || (run.status === 'needs_input' && reason === 'decisions');
    const inAiWait =
      run.status === 'needs_input' &&
      (reason === 'ai_unavailable' ||
        reason === 'ai_consent' ||
        reason === 'ai_quota' ||
        // u4-05: «Seguir sin IA» from a subscription blocked by state (§8.5).
        reason === 'subscription_state');
    if (!inReview && !(inAiWait && opts.leaveAiWait)) return run;

    const blocking = await this.blockingOpen(run.id);
    let to: { status: ImportRunStatus; needs_input_reason: NeedsInputReason | null } =
      blocking > 0
        ? { status: 'needs_input', needs_input_reason: 'decisions' }
        : { status: 'ready', needs_input_reason: null };
    const from = { status: run.status as ImportRunStatus, needs_input_reason: reason };
    if (from.status === to.status && from.needs_input_reason === to.needs_input_reason) return run;
    const ctx = { pages_done: 0, completed_at: run.completed_at };
    let viaDecisions = false;
    if (!checkImportRunTransition(from, to, ctx).ok) {
      // ai_quota never goes straight to ready: through needs_input(decisions).
      to = { status: 'needs_input', needs_input_reason: 'decisions' };
      if (!checkImportRunTransition(from, to, ctx).ok) return run;
      viaDecisions = blocking === 0;
    }
    const moved = await this.prisma.import_runs.updateMany({
      where: { id: run.id, status: run.status, needs_input_reason: run.needs_input_reason },
      data: { status: to.status, needs_input_reason: to.needs_input_reason },
    });
    if ((moved?.count ?? 0) === 0) return run;
    const next = { ...run, ...to };
    // Nothing to decide: the second, legal hop to `ready` (no stop with 0 cards).
    return viaDecisions ? this.settle(next) : next;
  }
}
