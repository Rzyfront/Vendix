import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  importScopedTx,
  tenantSql,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import { IMPORT_MAX_ROWS, IMPORT_SPLIT_MAX_ROWS } from '../contracts/import-decisions';
import {
  IMPORT_BLOCKING_DECISION_KINDS,
  type ImportDecisionKind,
  type ImportRunStatus,
  type ImportTargetKey,
} from '../contracts/imports-contract';
import {
  IMPORT_REMOVE_FILE_LABEL,
  importRowLimit,
  importRowLimitMessage,
  type ImportRowLimit,
} from '../extract/tabular/tabular-limits';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { nextImportRunNumber } from '../runs/import-run-number';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { readColumnMap } from '../staging/staging-layout';
import type { StagingRunRecord } from '../staging/staging.types';
import {
  IMPORT_SPLIT_ORDER_MESSAGE,
  IMPORT_SPLIT_PREVIOUS_DONE,
  importSplitCount as count,
  planImportSplit,
  ImportSplitStage,
  type ImportSplitOutcome,
  type ImportSplitPlan,
  type ImportSplitTable,
} from './import-split.rules';

/** `UPDATE … group_key = ANY($g)` binds at most this many keys (§4.6). */
export const IMPORT_SPLIT_GROUP_CHUNK = 5_000;

/** The cut moves up to 50.000 rows in ONE transaction (§4.6). */
const SPLIT_TX_OPTIONS = { timeout: 5 * 60_000, maxWait: 10_000 } as const;

/** Table statuses that never take part in the cut (no rows to load). */
const OUT_OF_CUT_TABLE_STATUSES: readonly string[] = ['skipped', 'unsupported', 'deferred'];

/** Cards recounted by every analysis: never copied to part 2. */
const NOT_COPIED_DECISION_KINDS: readonly string[] = ['row_limit', 'staging_capacity'];

/** Accounting targets whose tables are atomic (`atomicity = 'table'`) even before the column is filled. */
const ACCOUNTING_ATOMIC_TARGETS = new Set<string>(['chart_of_accounts', 'opening_balances', 'journal_entries']);

const ROW_LIMIT_OPTIONS = [
  { value: 'remove_file', label: IMPORT_REMOVE_FILE_LABEL },
  { value: 'discard', label: 'Descartar importación' },
];

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Prisma JSON input of a value read back (`null` → SQL NULL). */
const jsonInput = (value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull =>
  value === null || value === undefined ? Prisma.DbNull : (value as Prisma.InputJsonValue);

/** Marks every pending/running analysis stage as done on the sibling run. */
function finalizeSiblingProgress(stageProgress: unknown, nowIso: string): Prisma.InputJsonValue {
  if (!Array.isArray(stageProgress)) return [] as unknown as Prisma.InputJsonValue;
  return stageProgress.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const s = entry as Record<string, unknown>;
    if (s.status !== 'pending' && s.status !== 'running') return s;
    return {
      ...s,
      status: 'done',
      done: s.total ?? s.done ?? 0,
      eta_seconds: 0,
      finished_at: s.finished_at ?? nowIso,
    };
  }) as unknown as Prisma.InputJsonValue;
}

// ─── Service ────────────────────────────────────────────────────────────────

interface SplitRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  number: number;
  origin: string;
  context: unknown;
  status: string;
  stage_progress: unknown;
  lane: string | null;
  expires_at: Date | null;
  split_group_id: string | null;
  split_part: number | null;
  error_detail: unknown;
  created_at: Date;
}

interface CutTable {
  id: bigint;
  source_id: number;
  table_key: string;
  locator: string | null;
  target_key: string | null;
  atomicity: string | null;
  status: string;
  column_map?: unknown;
}

/**
 * «Dividir en 2 importaciones» (odd/tasks/importador-universal.md §12.1,
 * §4.6; D6, R8, D5):
 * - `requestSplit`: `POST …/split`, only in `uploaded` (or in the
 *   `needs_input(decisions)` the analysis left with a splittable
 *   `row_limit`), marks the run as part 1 and starts its ONE analysis.
 * - `assertAnalyzeRowLimit`: `POST …/analyze` over 50.000 rows without the
 *   split, or over 100.000, is 409 `IMPORT_RUN_ROW_LIMIT`; the run is not
 *   touched (stays `uploaded`, original kept).
 * - `closeStructure`: at the end of stage 5, the cut by `group_key`; part 2
 *   is created in ONE transaction and its rows move with a tenant-scoped
 *   `UPDATE` of `run_id` + `table_id`, so the composite FKs hold.
 * - `assertConfirmOrder`: part 2 loads only after part 1 ended, and its
 *   relations are resolved again against the store.
 *
 * Writes no business data: only `import_*` rows of the run's own store.
 */
@Injectable()
export class ImportSplitService implements ImportSplitStage {
  private readonly logger = new Logger(ImportSplitService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    private readonly lifecycle: ImportRunLifecycleService,
    private readonly decisions: ImportStagingDecisionsService,
    private readonly validation: ImportStagingValidationService,
    private readonly registry: ImportTargetRegistry,
  ) {}

  // ─── POST …/split ─────────────────────────────────────────────────────────

  async requestSplit(publicId: string): Promise<{ public_id: string }> {
    const run = await this.access.authored(publicId);
    this.access.assertNoEditInFlight(run);
    if (run.split_part !== null && run.split_part !== 1) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Esta importación ya es una parte de otra.');
    }
    if (run.split_group_id && (await this.hasSibling(run))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Esta importación ya se dividió.');
    }
    const aiCard = await this.aiRecountCard(run);
    if (aiCard) return this.splitAfterAiRead(run, aiCard);
    const fastLaneLimit = record(record(run.error_detail).row_limit);
    const splittableReview =
      run.status === 'needs_input' && run.needs_input_reason === 'decisions' && fastLaneLimit.can_split === null;
    if (run.status !== 'uploaded' && !splittableReview) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    const { count: sourceCount, limit } = await this.sourceSummary(run);
    if (sourceCount === 0) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, 'Sube al menos un archivo.');
    }
    if (fastLaneLimit.can_split === false || (limit && limit.can_split === false)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ROW_LIMIT, limit?.reason ?? (fastLaneLimit.reason as string), {
        row_limit: limit ?? fastLaneLimit,
      });
    }

    if (!run.split_group_id) {
      const groupId = randomUUID();
      const marked = await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision: run.revision, status: run.status, split_group_id: null },
        data: { split_group_id: groupId, split_part: 1 },
      });
      if ((marked?.count ?? 0) === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      await this.prisma.import_sources.updateMany({
        where: { run_id: run.id },
        data: { split_group_id: groupId },
      });
    }
    // The one analysis of the file (u2-04 `analyze`): a retry after a queue
    // failure finds the mark and only enqueues again.
    await this.lifecycle.analyze(run.public_id, { revision: run.revision });
    return { public_id: run.public_id };
  }

  /**
   * The open `row_limit` card the recount after an AI reading left
   * (`closeAiRead`, §12.1 point 5), or `null`.
   */
  private async aiRecountCard(run: StagingRunRecord): Promise<{ id: bigint; rows: number } | null> {
    if (run.status !== 'needs_input' || run.needs_input_reason !== 'decisions') return null;
    const card = (await this.decisions.list(run.id)).find(
      (d) => d.kind === 'row_limit' && d.table_id === null && d.status === 'open',
    );
    const details = record(record(card?.suggested).details);
    if (!card || details.reason !== 'ai_read') return null;
    return { id: card.id, rows: typeof details.rows === 'number' ? details.rows : 0 };
  }

  /**
   * «Dividir en 2» chosen on the card of the recount after L (§12.1 point 5):
   * the reading is over and the staging is whole, so the cut runs now —
   * the analysis is not repeated and the AI tables stay in part 1. Cut
   * impossible: the card stays with its reason and 409 `IMPORT_RUN_ROW_LIMIT`.
   */
  private async splitAfterAiRead(run: StagingRunRecord, card: { id: bigint; rows: number }): Promise<{ public_id: string }> {
    if (card.rows > IMPORT_SPLIT_MAX_ROWS) {
      const limit = importRowLimit(card.rows) as ImportRowLimit;
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ROW_LIMIT, limit.reason, { row_limit: limit });
    }
    const groupId = run.split_group_id ?? randomUUID();
    if (!run.split_group_id) {
      const marked = await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision: run.revision, status: run.status, split_group_id: null },
        data: { split_group_id: groupId, split_part: 1 },
      });
      if ((marked?.count ?? 0) === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      await this.prisma.import_sources.updateMany({ where: { run_id: run.id }, data: { split_group_id: groupId } });
    }
    const outcome = await this.closeStructure(run, { ai_pending: false, estimated_rows: 0, status: 'needs_input' });
    if (outcome.kind === 'row_limit') {
      await this.clearMark({ id: run.id, split_group_id: groupId });
      await this.prisma.import_runs.updateMany({
        where: { id: run.id, status: 'needs_input', needs_input_reason: 'decisions' },
        data: {
          error_detail: { ...record(run.error_detail), row_limit: outcome.row_limit } as unknown as Prisma.InputJsonValue,
        },
      });
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ROW_LIMIT, outcome.row_limit.reason, { row_limit: outcome.row_limit });
    }
    if (outcome.kind !== 'split') throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    // The cap no longer holds for part 1: its card goes, and with no other
    // blocking card the run is ready to review (revision + 1: previews reload).
    await this.decisions.obsolete(run.id, null, 'row_limit');
    const blocking = (await this.decisions.list(run.id)).some(
      (d) =>
        d.status === 'open' &&
        (d.impact === 'high' || IMPORT_BLOCKING_DECISION_KINDS.includes(d.kind as ImportDecisionKind)),
    );
    await this.prisma.import_runs.updateMany({
      where: { id: run.id, status: 'needs_input', needs_input_reason: 'decisions' },
      data: {
        revision: { increment: 1 },
        error_detail: { ...record(run.error_detail), row_limit: outcome.row_limit } as unknown as Prisma.InputJsonValue,
        ...(blocking ? {} : { status: 'ready', needs_input_reason: null }),
      },
    });
    return { public_id: run.public_id };
  }

  // ─── POST …/analyze guard ────────────────────────────────────────────────

  /**
   * 409 `IMPORT_RUN_ROW_LIMIT` before an analysis that would only stop at the
   * cap: over 50.000 rows without «Dividir», or over 100.000 at all. Reads
   * only: the run stays where it is and its original is kept (never
   * `failed`). A run already split cannot be analyzed again (its rows live
   * in two runs now).
   */
  async assertAnalyzeRowLimit(publicId: string): Promise<void> {
    const run = await this.access.authored(publicId);
    if (run.split_part === 2 || (run.split_group_id && (await this.hasSibling(run)))) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta importación ya se dividió en 2; no se puede analizar de nuevo.',
      );
    }
    const limit = await this.sourceRowLimit(run);
    if (!limit) return;
    if (limit.can_split === false || !run.split_group_id) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ROW_LIMIT, limit.reason ?? importRowLimitMessage(limit.rows), {
        row_limit: limit,
      });
    }
  }

  // ─── Stage 5 ───────────────────────────────────────────────────────────

  /**
   * Called by the fast lane when stage 5 (structure and relations) closes.
   * `ai_pending`: AI readings of the run still pending or running — the cut
   * waits for L and counts its rows. `estimated_rows`: the E0 count of the
   * sources (0 when unknown).
   */
  async closeStructure(
    runRef: { id: number },
    opts: { ai_pending: boolean; estimated_rows: number; status?: 'analyzing' | 'needs_input' },
  ): Promise<ImportSplitOutcome> {
    const run = (await this.prisma.import_runs.findFirst({ where: { id: runRef.id } })) as SplitRun | null;
    if (!run || !run.split_group_id || run.split_part !== 1) return { kind: 'not_requested' };
    const store = { store_id: run.store_id };

    const existing = await this.sibling(run);
    if (existing) {
      return { kind: 'split', row_limit: this.splitLimit(run, true), sibling: existing };
    }
    if (opts.ai_pending) return { kind: 'waiting_ai' };

    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id },
      select: {
        id: true,
        source_id: true,
        table_key: true,
        locator: true,
        target_key: true,
        atomicity: true,
        status: true,
        column_map: true,
      },
      orderBy: { id: 'asc' },
    })) as CutTable[];
    const inCut = this.ordered(tables.filter((t) => !OUT_OF_CUT_TABLE_STATUSES.includes(t.status)));
    const inCutIds = new Set(inCut.map((t) => String(t.id)));
    const allGroups = await importScopedQueryRaw<{ table_id: bigint; g: string; n: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT "table_id", COALESCE("group_key", "row_ref") AS g, COUNT(*)::int AS n
        FROM "import_staging_rows"
        WHERE "run_id" = ${run.id} AND ${tenantSql(store)}
        GROUP BY 1, 2
        ORDER BY 1, MIN("row_number")`,
    );
    const groups = allGroups.filter((g) => inCutIds.has(String(g.table_id)));
    const staged = groups.reduce((sum, g) => sum + Number(g.n), 0);

    if (staged <= IMPORT_MAX_ROWS) {
      if (opts.estimated_rows > IMPORT_MAX_ROWS) return { kind: 'unstaged' };
      await this.clearMark(run);
      return { kind: 'not_needed' };
    }

    const byTable = new Map<string, { key: string; rows: number }[]>();
    for (const g of groups) {
      const key = String(g.table_id);
      const list = byTable.get(key) ?? [];
      list.push({ key: g.g, rows: Number(g.n) });
      byTable.set(key, list);
    }
    const cutTables: ImportSplitTable[] = inCut.map((t) => ({
      id: t.id,
      label: this.labelOf(t),
      target_key: t.target_key,
      atomicity: this.atomicityOf(t),
      ai: t.table_key.startsWith('ai-'),
      groups: byTable.get(String(t.id)) ?? [],
    }));
    const plan = planImportSplit(cutTables, this.parentsOf(inCut, cutTables));
    if (!plan.ok) {
      const limit: ImportRowLimit = {
        rows: staged,
        max: IMPORT_MAX_ROWS,
        split_max: IMPORT_SPLIT_MAX_ROWS,
        can_split: false,
        reason: plan.reason,
      };
      await this.decisions.ensure(run as unknown as StagingRunRecord, {
        kind: 'row_limit',
        table_id: null,
        impact: 'high',
        options: ROW_LIMIT_OPTIONS,
        details: { ...limit },
      });
      return { kind: 'row_limit', row_limit: limit };
    }

    const sibling = await this.cut(run, inCut, plan, staged, opts.status ?? 'analyzing');
    if (!sibling) return { kind: 'not_requested' };
    this.logger.log(
      `[ImportSplit] run=${run.public_id} split: part1=${plan.part1_rows} part2=${plan.part2_rows} rows → ${sibling.public_id}`,
    );
    return { kind: 'split', row_limit: this.splitLimit(run, true, staged), sibling };
  }

  // ─── POST …/confirm guard ──────────────────────────────────────────────

  /**
   * §12.1 «Orden de carga»: a part with `split_part > 1` confirms only once
   * the previous one is in `completed`, `partial` or `reverted` (or will
   * never load: cancelled, expired). Then its relations are resolved again
   * against the store with the batched resolver of u2-04: what part 1
   * created now exists. If that leaves new rows with errors, the revision is
   * bumped and 409 `IMPORT_RUN_REVISION_CONFLICT`: the person sees them
   * before loading.
   */
  async assertConfirmOrder(publicId: string, revision?: number): Promise<void> {
    const run = await this.access.authored(publicId);
    if (!run.split_group_id || (run.split_part ?? 1) <= 1) return;
    const previous = (await this.prisma.import_runs.findFirst({
      where: { split_group_id: run.split_group_id, split_part: (run.split_part as number) - 1 },
      select: { public_id: true, number: true, status: true },
    })) as { public_id: string; number: number; status: string } | null;
    if (previous && !IMPORT_SPLIT_PREVIOUS_DONE.includes(previous.status as ImportRunStatus)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SPLIT_ORDER, IMPORT_SPLIT_ORDER_MESSAGE, {
        blocked_by_part: (run.split_part as number) - 1,
        sibling: previous,
      });
    }
    if (run.status !== 'ready') return; // confirm answers its own 409
    if (revision !== undefined && revision !== run.revision) return; // confirm answers 409 revision conflict directly
    this.access.assertNoEditInFlight(run);

    const errorsBefore = await this.errorRowIds(run.id);
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, status: { notIn: [...OUT_OF_CUT_TABLE_STATUSES] } },
      select: { id: true, target_key: true },
      orderBy: { id: 'asc' },
    })) as { id: bigint; target_key: string | null }[];
    for (const table of tables) {
      if (!table.target_key || !this.registry.has(table.target_key as ImportTargetKey)) continue;
      await this.validation.revalidateTable(run, table.id);
    }
    const errorsAfter = await this.errorRowIds(run.id);
    let newErrors = 0;
    for (const id of errorsAfter) {
      if (!errorsBefore.has(id)) newErrors++;
    }
    if (newErrors > 0) {
      await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision: run.revision },
        data: { revision: run.revision + 1 },
      });
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_REVISION_CONFLICT,
        `Revisamos de nuevo las relaciones con lo que cargó la parte 1: ${count(newErrors)} filas quedaron con error. Revísalas antes de cargar.`,
      );
    }
  }

  // ─── Internals ───────────────────────────────────────────────────────────

  private async errorRowIds(runId: number): Promise<Set<string>> {
    const rows = (await this.prisma.import_staging_rows.findMany({
      where: { run_id: runId, status: 'error' },
      select: { id: true },
    })) as { id: bigint }[];
    return new Set(rows.map((r) => r.id.toString()));
  }

  private async sourceSummary(run: Pick<StagingRunRecord, 'id'>): Promise<{ count: number; limit: ImportRowLimit | undefined }> {
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, deleted_at: null },
      select: { storage_status: true, row_count_estimate: true },
    })) as { storage_status?: string; row_count_estimate: number | null }[];
    const rows = sources.reduce(
      (sum, s) => sum + (s.storage_status && s.storage_status !== 'stored' ? 0 : (s.row_count_estimate ?? 0)),
      0,
    );
    return { count: sources.length, limit: importRowLimit(rows) };
  }

  /** Run row limit from the E0 count of its stored sources; `undefined` if it fits. */
  private async sourceRowLimit(run: Pick<StagingRunRecord, 'id'>): Promise<ImportRowLimit | undefined> {
    return (await this.sourceSummary(run)).limit;
  }

  private async hasSibling(run: Pick<StagingRunRecord, 'id' | 'split_group_id'>): Promise<boolean> {
    return (await this.sibling(run)) !== null;
  }

  private async sibling(
    run: Pick<StagingRunRecord, 'id' | 'split_group_id'>,
  ): Promise<{ public_id: string; number: number } | null> {
    if (!run.split_group_id) return null;
    return (await this.prisma.import_runs.findFirst({
      where: { split_group_id: run.split_group_id, id: { not: run.id } },
      select: { public_id: true, number: true },
    })) as { public_id: string; number: number } | null;
  }

  private splitLimit(run: SplitRun, canSplit: boolean, rows?: number): ImportRowLimit {
    const previous = record(record(run.error_detail).row_limit);
    return {
      rows: rows ?? (typeof previous.rows === 'number' ? previous.rows : 0),
      max: IMPORT_MAX_ROWS,
      split_max: IMPORT_SPLIT_MAX_ROWS,
      can_split: canSplit,
    };
  }

  /** Nothing to split: the run goes on as a plain run. */
  private async clearMark(run: Pick<SplitRun, 'id' | 'split_group_id'>): Promise<void> {
    await this.prisma.import_runs.updateMany({
      where: { id: run.id, split_group_id: run.split_group_id },
      data: { split_group_id: null, split_part: null },
    });
    await this.prisma.import_sources.updateMany({
      where: { run_id: run.id },
      data: { split_group_id: null },
    });
  }

  /** Topological order of the targets (§5.4), tables without target last. */
  private ordered(tables: CutTable[]): CutTable[] {
    const known = [
      ...new Set(
        tables
          .map((t) => t.target_key)
          .filter((k): k is string => !!k && this.registry.has(k as ImportTargetKey)),
      ),
    ] as ImportTargetKey[];
    const rank = new Map(this.registry.loadOrder(known).map((k, i) => [k as string, i]));
    return [...tables].sort((a, b) => {
      const ra = rank.get(a.target_key ?? '') ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.target_key ?? '') ?? Number.MAX_SAFE_INTEGER;
      return ra !== rb ? ra - rb : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  private atomicityOf(t: CutTable): string | null {
    if (t.atomicity) return t.atomicity;
    if (!t.target_key) return null;
    const handler = this.registry.has(t.target_key as ImportTargetKey)
      ? this.registry.get(t.target_key as ImportTargetKey)
      : undefined;
    if (handler && 'atomicity' in handler && typeof handler.atomicity === 'string') {
      return handler.atomicity;
    }
    return ACCOUNTING_ATOMIC_TARGETS.has(t.target_key) ? 'table' : null;
  }

  /**
   * Parent tables (§12.1 rule 1): another table of the run, of another
   * target, depends on its target (`dependsOn`), declares a relation to it
   * (`relations[].target`), or maps a column relation to it (`column_map`).
   */
  private parentsOf(rawTables: readonly CutTable[], tables: readonly ImportSplitTable[]): Set<bigint> {
    const parents = new Set<bigint>();
    const byId = new Map(rawTables.map((t) => [String(t.id), t]));
    const live = tables.filter((t) => t.groups.length > 0 && t.target_key);
    for (const parent of live) {
      for (const child of live) {
        if (child.id === parent.id || child.target_key === parent.target_key) continue;
        const handler = this.registry.get(child.target_key as ImportTargetKey);
        const mappedRelations = readColumnMap(byId.get(String(child.id))?.column_map);
        const uses =
          (handler?.dependsOn ?? []).includes(parent.target_key as ImportTargetKey) ||
          (handler?.relations ?? []).some((r) => r.target === parent.target_key) ||
          mappedRelations.some((entry) => entry.relation?.to_target === parent.target_key);
        if (uses) {
          parents.add(parent.id);
          break;
        }
      }
    }
    return parents;
  }

  private labelOf(t: CutTable): string {
    const label = t.target_key ? IMPORT_TARGET_LABELS[t.target_key as ImportTargetKey] : undefined;
    return label ?? t.locator ?? t.target_key ?? 'sin módulo';
  }

  /**
   * Part 2 in ONE transaction (§4.6): its run, its own sources (same sha256,
   * key and version as part 1), mirror tables, copied decisions and the rows
   * moved with `run_id` and `table_id` together. `null` when the run left
   * `analyzing` meanwhile (cancelled): nothing is written.
   */
  private async cut(
    run: SplitRun,
    tables: CutTable[],
    plan: Extract<ImportSplitPlan, { ok: true }>,
    staged: number,
    /** Where the run must still be: `analyzing` (stage 5) or `needs_input` (after L). */
    expectedStatus: string,
  ): Promise<{ public_id: string; number: number } | null> {
    const scope: ImportTenantScope = { store_id: run.store_id };
    const storeId = run.store_id;
    const orgId = run.organization_id;
    return importScopedTx(
      this.prisma.withoutScope(),
      scope,
      async (tx) => {
        const locked = await importScopedQueryRaw<{ status: string }[]>(
          tx,
          importScopedSql`SELECT "status" FROM "import_runs" WHERE "id" = ${run.id} AND ${tenantSql(scope)} FOR UPDATE`,
        );
        if (locked[0]?.status !== expectedStatus) return null;
        const already = (await tx.import_runs.findFirst({
          where: { store_id: storeId, split_group_id: run.split_group_id, id: { not: run.id } },
          select: { public_id: true, number: true },
        })) as { public_id: string; number: number } | null;
        if (already) return already;

        const byId = new Map(tables.map((t) => [String(t.id), t]));
        const moving = plan.moves.map((m) => ({ ...m, table: byId.get(String(m.table_id)) as CutTable }));

        // Decisions copied: the run's and those of every mirrored table.
        const decisions = (await tx.import_decisions.findMany({
          where: {
            run_id: run.id,
            store_id: storeId,
            status: { not: 'obsolete' },
            kind: { notIn: [...NOT_COPIED_DECISION_KINDS] },
            OR: [{ table_id: null }, { table_id: { in: moving.map((m) => m.table_id) } }],
          },
          orderBy: { id: 'asc' },
        })) as Array<Record<string, unknown> & { table_id: bigint | null; kind: string; impact: string; status: string }>;
        const blocking = decisions.some(
          (d) =>
            d.status === 'open' &&
            (d.impact === 'high' || IMPORT_BLOCKING_DECISION_KINDS.includes(d.kind as ImportDecisionKind)),
        );

        const number = await nextImportRunNumber(tx, storeId);
        const rowLimit = this.splitLimit(run, true, staged);
        const nowIso = new Date().toISOString();
        const sibling = (await tx.import_runs.create({
          data: {
            store_id: storeId,
            organization_id: orgId,
            number,
            user_id: run.user_id,
            origin: run.origin,
            context: jsonInput(run.context),
            status: blocking ? 'needs_input' : 'ready',
            needs_input_reason: blocking ? 'decisions' : null,
            stage_progress: finalizeSiblingProgress(run.stage_progress, nowIso),
            lane: run.lane,
            expires_at: run.expires_at,
            split_group_id: run.split_group_id,
            split_part: 2,
            error_detail: { row_limit: rowLimit } as unknown as Prisma.InputJsonValue,
            // One window for both parts: 72 h from the upload (§12.1 point 6).
            created_at: run.created_at,
          },
          select: { id: true, public_id: true, number: true },
        })) as { id: number; public_id: string; number: number };

        // Own source rows, same object (u1-01: no unique on s3_key).
        const sourceIds = [...new Set(moving.map((m) => m.table.source_id))];
        const sources = (await tx.import_sources.findMany({
          where: { run_id: run.id, store_id: storeId, id: { in: sourceIds } },
        })) as Array<Record<string, unknown> & { id: number }>;
        const sourceMap = new Map<number, number>();
        for (const s of sources) {
          const created = (await tx.import_sources.create({
            data: {
              run_id: sibling.id,
              store_id: storeId,
              organization_id: orgId,
              s3_key: s.s3_key as string | null,
              s3_version_id: s.s3_version_id as string | null,
              sha256: s.sha256 as string,
              content_fingerprint: s.content_fingerprint as string | null,
              file_name: s.file_name as string,
              size_bytes: s.size_bytes as bigint,
              format_class: s.format_class as string | null,
              mime: s.mime as string | null,
              page_count: s.page_count as number | null,
              lane: s.lane as string | null,
              storage_status: s.storage_status as string,
              origin_ref: s.origin_ref as string | null,
              row_count_estimate: s.row_count_estimate as number | null,
              split_group_id: run.split_group_id,
              // Same clocks as part 1: the 72 h cap and the delete backoff.
              created_at: s.created_at as Date,
              updated_at: s.updated_at as Date,
            },
            select: { id: true },
          })) as { id: number };
          sourceMap.set(s.id, created.id);
        }

        // Mirror tables (new ids, source of part 2).
        const full = (await tx.import_tables.findMany({
          where: { run_id: run.id, store_id: storeId, id: { in: moving.map((m) => m.table_id) } },
        })) as Array<Record<string, unknown> & { id: bigint; source_id: number }>;
        const mirrorOf = new Map<string, bigint>();
        for (const t of full) {
          const mirror = (await tx.import_tables.create({
            data: {
              run_id: sibling.id,
              store_id: storeId,
              organization_id: orgId,
              source_id: sourceMap.get(t.source_id) as number,
              table_key: t.table_key as string,
              locator: t.locator as string | null,
              target_key: t.target_key as string | null,
              movement: t.movement as string | null,
              source_system: t.source_system as string | null,
              column_map: jsonInput(t.column_map ?? []) as Prisma.InputJsonValue,
              decided_by: jsonInput(t.decided_by),
              confidence: t.confidence as Prisma.Decimal | null,
              signature_hash: t.signature_hash as string | null,
              status: t.status as string,
              deferred_kind: t.deferred_kind as string | null,
              unsupported_kind: t.unsupported_kind as string | null,
              is_manual: t.is_manual as boolean,
              layout: t.layout as string | null,
              layout_ops: jsonInput(t.layout_ops),
              document_header: jsonInput(t.document_header),
              classifier_payload: jsonInput(t.classifier_payload),
              atomicity: t.atomicity as string | null,
              apply_order: t.apply_order as number | null,
              row_count: 0,
            },
            select: { id: true },
          })) as { id: bigint };
          mirrorOf.set(String(t.id), mirror.id);
        }

        for (const d of decisions) {
          await tx.import_decisions.create({
            data: {
              run_id: sibling.id,
              store_id: storeId,
              organization_id: orgId,
              table_id: d.table_id === null ? null : (mirrorOf.get(String(d.table_id)) as bigint),
              kind: d.kind,
              impact: d.impact,
              options: jsonInput(d.options ?? []) as Prisma.InputJsonValue,
              suggested: jsonInput(d.suggested),
              suggested_by: d.suggested_by as string | null,
              chosen: jsonInput(d.chosen),
              chosen_by: d.chosen_by as string | null,
              chosen_at: d.chosen_at as Date | null,
              status: d.status,
            },
          });
        }

        // The rows: run_id and table_id change together in one statement.
        let moved = 0;
        for (const m of moving) {
          const mirror = mirrorOf.get(String(m.table_id)) as bigint;
          if (m.whole) {
            moved += await importScopedExecuteRaw(
              tx,
              importScopedSql`UPDATE "import_staging_rows"
                SET "run_id" = ${sibling.id}, "table_id" = ${mirror}, "updated_at" = now()
                WHERE "run_id" = ${run.id} AND ${tenantSql(scope)} AND "table_id" = ${m.table_id}`,
            );
            continue;
          }
          for (let i = 0; i < m.groups.length; i += IMPORT_SPLIT_GROUP_CHUNK) {
            const keys = m.groups.slice(i, i + IMPORT_SPLIT_GROUP_CHUNK);
            moved += await importScopedExecuteRaw(
              tx,
              importScopedSql`UPDATE "import_staging_rows"
                SET "run_id" = ${sibling.id}, "table_id" = ${mirror}, "updated_at" = now()
                WHERE "run_id" = ${run.id} AND ${tenantSql(scope)} AND "table_id" = ${m.table_id}
                  AND COALESCE("group_key", "row_ref") = ANY(${keys}::text[])`,
            );
          }
        }
        if (moved !== plan.part2_rows) {
          // The staging changed under the cut: roll everything back.
          throw new Error(`IMPORT_SPLIT_ROWS_MISMATCH expected=${plan.part2_rows} moved=${moved}`);
        }

        // Counts of both runs; a table emptied by the cut leaves part 1.
        for (const m of moving) {
          const mirror = mirrorOf.get(String(m.table_id)) as bigint;
          const left = await tx.import_staging_rows.count({ where: { run_id: run.id, store_id: storeId, table_id: m.table_id } });
          await tx.import_tables.updateMany({ where: { id: mirror, run_id: sibling.id, store_id: storeId }, data: { row_count: m.rows } });
          await tx.import_tables.updateMany({
            where: { id: m.table_id, run_id: run.id, store_id: storeId },
            data: { row_count: left, ...(left === 0 ? { status: 'skipped' } : {}) },
          });
          if (left === 0) {
            await tx.import_decisions.updateMany({
              where: { run_id: run.id, store_id: storeId, table_id: m.table_id, status: { not: 'obsolete' } },
              data: { status: 'obsolete' },
            });
          }
        }
        const tablesLeft = await tx.import_tables.count({
          where: { run_id: run.id, store_id: storeId, status: { notIn: [...OUT_OF_CUT_TABLE_STATUSES] } },
        });
        await tx.import_runs.updateMany({
          where: { id: run.id, store_id: storeId },
          data: { row_count: staged - moved, table_count: tablesLeft },
        });
        await tx.import_runs.updateMany({
          where: { id: sibling.id, store_id: storeId },
          data: { row_count: moved, table_count: mirrorOf.size },
        });
        return { public_id: sibling.public_id, number: sibling.number };
      },
      SPLIT_TX_OPTIONS,
    );
  }
}
