import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  checkImportRunTransition,
  type ImportAiBatch,
  type ImportAiUsageEntry,
  type ImportRunPosition,
  type StageProgress,
} from '../contracts/imports-contract';
import { ImportRunTransitionHooks } from '../runs/import-run-hooks';
import type { StagingRunRecord } from '../staging/staging.types';
import { ImportAnalysisAlertPort, ImportDecisionCardsPort, ImportStagingWriterPort } from './import-analysis.ports';

/**
 * `import_runs.ai_usage.reread` (u4-06), written in the same statement that
 * takes the run to `analyzing`: this reading is a reread, with this
 * acceptance, and the tables it may replace were in these statuses. It covers
 * a process that dies before its batches or its job exist. Every other change
 * of the run bumps the revision, so it never speaks for them.
 */
export interface ImportRereadMark {
  accepted_at: string;
  revision: number;
  pause_seq: number;
  tables: Record<string, string>;
}

/** The reading to rescue, at the revision and pause its caller saw. */
export interface ImportRereadTarget {
  id: number;
  store_id: number;
  revision: number;
  ai_pause_seq: number;
}

/** Tries of the same rescue before the platform team is told (once). */
export const IMPORT_REREAD_RESCUE_ALERT_TRIES = 3;

/**
 * `ai_usage.reread_rescue`: how many times the rescue of that reread has been
 * tried, and whether the platform team was already told. A rescue that works
 * leaves no next one.
 */
function rescueTriesOf(aiUsage: unknown, acceptedAt: string): { tries: number; alerted: boolean } {
  const kept = record(record(aiUsage).reread_rescue);
  return kept.accepted_at === acceptedAt
    ? { tries: Number(kept.tries) || 0, alerted: kept.alerted === true }
    : { tries: 0, alerted: false };
}

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The mark of the reread this run is in, at its revision and pause. */
export function rereadMarkOf(run: {
  ai_usage?: unknown;
  revision: number;
  ai_pause_seq?: number | null;
}): ImportRereadMark | null {
  const mark = record(record(run.ai_usage).reread);
  return typeof mark.accepted_at === 'string' &&
    mark.revision === run.revision &&
    mark.pause_seq === (run.ai_pause_seq ?? 0)
    ? { ...(mark as unknown as ImportRereadMark), tables: record(mark.tables) as Record<string, string> }
    : null;
}

/**
 * A reread batch while it is read (u5-29). Its calls (the two halves of a cut
 * page, a retry) share one `dedup_id`, so the call in the air is known by how
 * many were already recorded. Of all this, a closed batch only keeps
 * `to_classify`, until the reread ends.
 */
export interface ImportRereadBatch extends ImportAiBatch {
  /**
   * Recorded right before each call: calls in `ai_usage` until then, and the
   * estimate of this one. `null`: the last one failed without charge, and none
   * is in the air.
   */
  asked?: { before: number; estimate: number } | null;
  /**
   * Tables of a saved batch nobody has classified yet (u5-59): the same job,
   * after being cut, classifies them. It leaves when the reread closes; the
   * rescue does not read it, it asks where they go.
   */
  to_classify?: string[];
}

/** Batches of that reread nobody has closed yet. */
const openBatches = (batches: unknown, acceptedAt?: string): ImportRereadBatch[] =>
  (Array.isArray(batches) ? (batches as ImportRereadBatch[]) : []).filter(
    (b) => b?.mode === 'reread' && b.status === 'in_flight' && (acceptedAt === undefined || b.accepted_at === acceptedAt),
  );

/** Files with a page that reread already replaced. */
const changedBy = (sources: readonly { id: number; ai_batches: unknown }[], acceptedAt: string): Set<number> =>
  new Set(
    sources
      .filter((s) =>
        (Array.isArray(s.ai_batches) ? (s.ai_batches as ImportAiBatch[]) : []).some(
          (b) => b?.mode === 'reread' && b.status === 'saved' && b.accepted_at === acceptedAt,
        ),
      )
      .map((s) => s.id),
  );

/** `staged_from` is recorded right before asking the AI. */
const wasAsked = (batch: ImportAiBatch): boolean => Array.isArray(batch.staged_from);

/** The last call of an open batch; one written without `asked` made a single call. */
const lastCallOf = (batch: ImportRereadBatch): ImportRereadBatch['asked'] | null =>
  batch.asked === null ? null : batch.asked ?? (wasAsked(batch) ? { before: 0, estimate: batch.estimate } : null);

/** Calls of that batch already in `ai_usage`. */
export const recordedCalls = (aiUsage: unknown, dedupId: string): number => {
  const { entries } = record(aiUsage);
  return Array.isArray(entries) ? entries.filter((e) => record(e).dedup_id === dedupId).length : 0;
};

/**
 * `ai_usage` with what a reread spent and did not record: the estimate of the
 * last call of each batch, unless its answer is there. Every other call of
 * the batch was recorded before the next one, so each counts once, also when
 * this runs again. It adds to the run's total, never to `since_consent` (a
 * reread has its own acceptance, §7.6).
 */
export function usageWithAsked(aiUsage: unknown, batches: readonly ImportRereadBatch[]): Record<string, unknown> {
  const usage = record(aiUsage);
  const entries = Array.isArray(usage.entries) ? (usage.entries as ImportAiUsageEntry[]) : [];
  const lost = batches.flatMap((b) => {
    const call = lastCallOf(b);
    return call && recordedCalls(usage, b.dedup_id) <= call.before
      ? [{ dedup_id: b.dedup_id, tokens: Number(call.estimate) || 0 }]
      : [];
  });
  if (!lost.length) return usage;
  const tokens = lost.reduce((sum, call) => sum + call.tokens, 0);
  const plus = (value: unknown) => (Number(value) || 0) + tokens;
  return {
    ...usage,
    total: plus(usage.total),
    llm_tokens: plus(usage.llm_tokens),
    estimated_tokens: plus(usage.estimated_tokens),
    has_estimates: true,
    entries: [
      ...entries,
      ...lost.map((call) => ({
        dedup_id: call.dedup_id,
        call_id: 'orphan',
        lane: 'llm',
        tokens_in: 0,
        tokens_out: 0,
        total_tokens: call.tokens,
        estimated: true,
      })),
    ],
  };
}

/**
 * Rescue of «Volver a leer páginas» (u4-06, §7.6) when nobody can finish it: a
 * worker that died, retries used up, a job that could not be delayed, handed
 * back or even queued. The preview was already usable, so the import goes
 * back to it: the batches nobody closed end `failed` (their pages say they
 * were not read again), the new tables half written are dropped, the ones it
 * was going to replace return to their status with their rows and edits, and
 * the run ends `ready` or `needs_input(decisions)`.
 *
 * It never ends `failed`, never calls the AI, never reads the file again and
 * never looks at `ai_consent`. The caller answers for the job: with one alive
 * it must not be called. Safe to run again if it dies halfway, or if a table
 * could not be put back: then it throws, the run stays `analyzing` and the
 * next sweep goes on.
 */
@Injectable()
export class ImportRereadRescueService {
  private readonly logger = new Logger(ImportRereadRescueService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly staging: ImportStagingWriterPort,
    private readonly cards: ImportDecisionCardsPort,
    /** u2-07: the bell of «lista para revisar» after a won move. */
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
    @Optional() private readonly alerts?: ImportAnalysisAlertPort,
  ) {}

  /** Acceptance of the reread an `analyzing` run is in; `null` when it is not in one. */
  async acceptanceOf(run: ImportRereadTarget & { ai_usage?: unknown }): Promise<string | null> {
    const mark = rereadMarkOf(run);
    if (mark) return mark.accepted_at;
    const open = (await this.sourcesOf(run)).flatMap((s) => openBatches(s.ai_batches));
    return open.map((b) => b.accepted_at).find((at): at is string => typeof at === 'string') ?? null;
  }

  /**
   * `true` only if THIS call took the run out of `analyzing`. `cutoff`: only
   * while the run is still silent since then (the sweep).
   */
  async rescue(target: ImportRereadTarget, opts: { accepted_at: string; cutoff?: Date }): Promise<boolean> {
    const mine = {
      id: target.id,
      store_id: target.store_id,
      status: 'analyzing',
      revision: target.revision,
      ai_pause_seq: target.ai_pause_seq,
    };
    const run = (await this.prisma.import_runs.findFirst({ where: mine })) as
      | (StagingRunRecord & { stage_progress?: unknown })
      | null;
    if (!run) return false;
    const sources = await this.sourcesOf(target);
    const before = rescueTriesOf(run.ai_usage, opts.accepted_at);
    const tries = before.tries + 1;
    // The process died in the try that had to tell: this one does it first.
    const untold = !before.alerted && before.tries >= IMPORT_REREAD_RESCUE_ALERT_TRIES;
    const counted = usageWithAsked(run.ai_usage, sources.flatMap((s) => openBatches(s.ai_batches, opts.accepted_at)));
    const rescue = { accepted_at: opts.accepted_at, tries, ...(before.alerted || untold ? { alerted: true } : {}) };
    const usage = { ...counted, reread_rescue: rescue };
    // Taking the run also moves `updated_at`: another sweep leaves it alone.
    const taken = await this.prisma.import_runs.updateMany({
      where: {
        ...mine,
        ...(opts.cutoff ? { updated_at: { lt: opts.cutoff } } : {}),
        ai_usage: { equals: json(run.ai_usage ?? {}) },
      },
      data: { ai_usage: json(usage) },
    });
    if ((taken?.count ?? 0) === 0) return false;
    if (untold) this.tellPlatform(run, before.tries);

    try {
      for (const source of sources) await this.closeBatches(run, source, opts.accepted_at, usage);
      await this.restoreTables(run, rereadMarkOf({ ...target, ai_usage: usage })?.tables ?? {}, changedBy(sources, opts.accepted_at));
      return await this.leave(run, mine);
    } catch (error) {
      if (!rescue.alerted && tries >= IMPORT_REREAD_RESCUE_ALERT_TRIES && (await this.markAlerted(mine, usage, rescue))) {
        this.tellPlatform(run, tries, error);
      }
      throw error;
    }
  }

  /** Recorded before telling, so nobody tells it twice. Not recorded: the next try tells. */
  private async markAlerted(
    mine: Prisma.import_runsWhereInput,
    usage: Record<string, unknown>,
    rescue: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const marked = await this.prisma.import_runs.updateMany({
        where: { ...mine, ai_usage: { equals: json(usage) } },
        data: { ai_usage: json({ ...usage, reread_rescue: { ...rescue, alerted: true } }) },
      });
      return (marked?.count ?? 0) > 0;
    } catch {
      return false;
    }
  }

  /** One alert per import that cannot go back to review: ids and figures, never what the file says. */
  private tellPlatform(run: StagingRunRecord, tries: number, error?: unknown): void {
    this.alerts?.capture({
      source: 'job',
      process: 'cron import-ai-orphans · volver a leer páginas',
      errorType: 'IMPORT_REREAD_NOT_CLOSED',
      severity: 'critical',
      title: 'Una importación no logra volver a revisión después de leer sus páginas otra vez',
      message: `Falló ${tries} veces seguidas. Se sigue intentando.`,
      details: { run_id: run.id, tries, error: error === undefined ? 'process_died' : ((error as Error)?.name ?? 'Error') },
      storeId: run.store_id,
      organizationId: run.organization_id,
      groupKey: `import-reread-not-closed-${run.id}`,
      context: { module: 'Importador', action: 'devolver a revisión una importación', origin: 'cron:import-ai-orphans' },
    });
  }

  private async sourcesOf(run: Pick<ImportRereadTarget, 'id' | 'store_id'>): Promise<{ id: number; ai_batches: unknown }[]> {
    return (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, store_id: run.store_id },
      orderBy: { id: 'asc' },
      select: { id: true, ai_batches: true },
    })) as { id: number; ai_batches: unknown }[];
  }

  /** Drops what the open batches wrote, then closes them: in that order, a second pass still finds it. */
  private async closeBatches(
    run: StagingRunRecord,
    source: { id: number; ai_batches: unknown },
    acceptedAt: string,
    usage: Record<string, unknown>,
  ): Promise<void> {
    const open = openBatches(source.ai_batches, acceptedAt);
    if (!open.length) return;
    const keys = open.flatMap((b) => (b.staged_from ?? []).map((s) => s.table_key));
    if (keys.length) {
      const halves = (await this.prisma.import_tables.findMany({
        where: { run_id: run.id, store_id: run.store_id, source_id: source.id, table_key: { in: keys } },
        select: { id: true },
      })) as { id: bigint }[];
      const written = { run_id: run.id, store_id: run.store_id, table_id: { in: halves.map((t) => t.id) } };
      await this.prisma.import_staging_rows.deleteMany({ where: written });
      await this.prisma.import_decisions.deleteMany({ where: written });
      await this.prisma.import_tables.deleteMany({
        where: { run_id: run.id, store_id: run.store_id, id: { in: halves.map((t) => t.id) } },
      });
    }
    const entries = (usage.entries ?? []) as ImportAiUsageEntry[];
    const closed = (source.ai_batches as ImportRereadBatch[]).map((batch): ImportAiBatch => {
      if (!open.includes(batch)) return batch;
      const rest = { ...batch };
      delete rest.staged_from;
      delete rest.asked;
      const calls = entries.filter((e) => e.dedup_id === batch.dedup_id);
      const answered = calls.filter((e) => !e.estimated);
      return {
        ...rest,
        tokens_in: answered.reduce((sum, e) => sum + e.tokens_in, 0),
        tokens_out: answered.reduce((sum, e) => sum + e.tokens_out, 0),
        // The call in the air is not in the batch yet.
        calls: Math.max(batch.calls + (batch.asked ? 1 : 0), calls.length, wasAsked(batch) ? 1 : 0),
        status: 'failed',
        reason: 'skipped',
      };
    });
    await this.prisma.import_sources.updateMany({
      where: { id: source.id, run_id: run.id, store_id: run.store_id, run: { is: { status: 'analyzing', revision: run.revision } } },
      data: { ai_batches: json(closed) },
    });
  }

  /**
   * Tables still `rereading`: back to the status they had. The ones that did
   * change (new, or without the rows of a page already replaced) are validated
   * first, and with a page of their file already replaced all of them are: the
   * review of the document they share may have been left half way, and their
   * number of rows does not say it. One that cannot be is asked about, so it
   * never loads unchecked. One that can be neither would stay out of what can
   * be loaded without a word: it throws once the others are back, and the next
   * sweep tries again.
   */
  private async restoreTables(run: StagingRunRecord, before: Record<string, string>, changed: ReadonlySet<number>): Promise<void> {
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, store_id: run.store_id, status: 'rereading' },
      orderBy: { id: 'asc' },
      select: { id: true, source_id: true, target_key: true, row_count: true },
    })) as { id: bigint; source_id: number; target_key: string | null; row_count: number | null }[];
    let left = 0;
    for (const table of tables) {
      const previous = before[table.id.toString()];
      try {
        const rows = await this.prisma.import_staging_rows.count({ where: { run_id: run.id, table_id: table.id } });
        if (previous === undefined || rows !== table.row_count || changed.has(table.source_id)) {
          try {
            // A page already replaced may have left the document of the others.
            await this.staging.prepareTable(run, table.id, undefined, []);
          } catch (error) {
            this.warn(run, `table=${table.id} not validated`, error);
            await this.staging.askTarget(run, table.id, undefined, table.target_key !== null);
          }
        }
        await this.prisma.import_tables.updateMany({
          where: {
            id: table.id,
            run_id: run.id,
            store_id: run.store_id,
            status: 'rereading',
            run: { is: { status: 'analyzing', revision: run.revision } },
          },
          data: { status: previous ?? 'pending' },
        });
      } catch (error) {
        left += 1;
        this.warn(run, `table=${table.id} not restored`, error);
      }
    }
    if (left > 0) throw new Error(`IMPORT_REREAD_TABLES_NOT_RESTORED (${left})`);
  }

  /** `analyzing` → the preview, by compare-and-set. */
  private async leave(
    run: StagingRunRecord & { stage_progress?: unknown },
    mine: Prisma.import_runsWhereInput,
  ): Promise<boolean> {
    const decisions: ImportRunPosition = { status: 'needs_input', needs_input_reason: 'decisions' };
    try {
      // Not counted now: the row cap is checked again before confirming.
      if (await this.staging.closeAiRead(run)) return this.moved(run, decisions);
    } catch (error) {
      this.warn(run, 'rows not recounted', error);
      // A new page without a module still has to ask for it (u5-43): if it cannot, the next sweep goes on.
      await this.staging.askUndecided(run);
    }
    const to: ImportRunPosition =
      (await this.cards.blockingOpen(run.id)) > 0 ? decisions : { status: 'ready', needs_input_reason: null };
    const check = checkImportRunTransition({ status: 'analyzing' }, to, { pages_done: 0, completed_at: null });
    if (!check.ok) throw new Error(`Transición fuera del contrato: analyzing → ${to.status} (${check.rejection})`);
    const left = await this.prisma.import_runs.updateMany({
      where: mine,
      data: {
        status: to.status,
        needs_input_reason: to.needs_input_reason ?? null,
        stage_progress: json(this.finished(run.stage_progress)),
      },
    });
    return (left?.count ?? 0) > 0 ? this.moved(run, to) : false;
  }

  private finished(progress: unknown): StageProgress[] {
    const finished_at = new Date().toISOString();
    return (Array.isArray(progress) ? (progress as StageProgress[]) : []).map((stage): StageProgress =>
      stage.status === 'running' || stage.status === 'pending'
        ? { ...stage, status: 'done', eta_seconds: null, finished_at }
        : stage,
    );
  }

  private async moved(run: StagingRunRecord, to: ImportRunPosition): Promise<true> {
    this.logger.warn(`[ImportReread] run=${run.public_id} rescued → ${to.status}/${to.needs_input_reason ?? '-'}`);
    try {
      await this.hooks?.afterMove({
        run_id: run.id,
        store_id: run.store_id,
        from: { status: 'analyzing' },
        to,
        sets_completion: false,
      });
    } catch (error) {
      // Hooks never throw by contract; a notice never undoes the rescue.
      this.warn(run, 'after move', error);
    }
    return true;
  }

  private warn(run: StagingRunRecord, what: string, error: unknown): void {
    this.logger.error(`[ImportReread] run=${run.public_id} ${what}: ${(error as Error)?.message ?? error}`);
  }
}
