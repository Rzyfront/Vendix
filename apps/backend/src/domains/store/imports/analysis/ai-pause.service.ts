import { randomUUID } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import {
  IMPORT_LIMITS,
  importAiQuotaExtension,
  importAiResetFitsDraft,
  importDraftExpiresAfterEdit,
  importDraftHardCap,
} from '../contracts/import-decisions';
import {
  checkImportRunTransition,
  importAiResumeJobId,
  importAiResumeNowJobId,
  importRunRequestId,
  type ImportAiBatch,
  type ImportAiConsent,
  type ImportAiEstimate,
  type ImportRunActionId,
  type ImportRunPosition,
  type NeedsInputReason,
  type StageProgress,
} from '../contracts/imports-contract';
import type {
  ImportAiPauseReason,
  ImportAiReadPause,
} from '../extract/document/generic-document.extractor';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { ImportRunTransitionHooks } from '../runs/import-run-hooks';
import {
  ImportRunAccessService,
  STAGING_EDIT_LEASE_KEY,
  STAGING_EDIT_LEASE_MS,
  stagingEditLease,
} from '../staging/import-run-access.service';
import { hasRegisteredAiConsent } from './ai-consent';
import { dropHalfBatch } from './import-half-read';
import { ImportAiTablesService } from './import-ai-tables.service';
import { ImportRereadRescueService } from './import-reread-rescue.service';
import { IMPORT_AI_FINAL_SOURCE_FAILURES } from './import-ai-lane-reader';
import {
  IMPORT_AI_READING_FAILED_MESSAGE,
  IMPORT_ANALYSIS_FAILED_MESSAGE,
  markRunningFailed,
  markRunningWaiting,
} from './import-analysis-progress';
import {
  ImportAiLaneDispatcher,
  type ImportAiLaneActor,
  type ImportAiLiveJobs,
} from './import-ai-lane.dispatcher';
import { IMPORT_ANALYZE_AI_LOCK_DURATION_MS, importAiAcceptedMark } from './import-analyze-ai.types';

// ─── Resume errors (§8.5 d): the run keeps its pause and says why ───────────

/**
 * `ai_consent.resume_error` of a resume that could not read (§8.5 d): the AI
 * is not called and the run stays in `needs_input/ai_quota`.
 * - `source_deleted`: a source with pages still to read is no longer in the
 *   working copy (`imports/`, 72 h at most; §11.3).
 * - `draft_expired`: the draft's life (`expires_at`, cap 72 h) is over.
 * - `nothing_pending`: no page is left to read with AI.
 * - `no_consent`: the run lost its registered acceptance.
 * - `resume_failed`: the scheduled resume could not start because of a
 *   technical failure (u4-08); the person can still resume by hand.
 */
export const IMPORT_AI_RESUME_ERROR_CODES = [
  'source_deleted',
  'draft_expired',
  'nothing_pending',
  'no_consent',
  'resume_failed',
] as const;
export type ImportAiResumeErrorCode = (typeof IMPORT_AI_RESUME_ERROR_CODES)[number];

/** Fixed server texts of a refused resume (409 `IMPORT_RUN_STATE_CONFLICT`). */
export const IMPORT_AI_RESUME_ERROR_MESSAGES: Record<ImportAiResumeErrorCode, string> = {
  source_deleted: 'Ya no podemos leer el resto de este documento.',
  draft_expired: 'Este borrador ya venció: sube el archivo de nuevo para leerlo con IA.',
  nothing_pending: 'No quedan páginas por leer con IA.',
  no_consent: 'No encontramos tu permiso para leer con IA. Intenta de nuevo.',
  resume_failed: 'No pudimos reanudar la lectura a la hora programada por un problema técnico. Intenta de nuevo.',
};

/** `resume_at_reset` / `read_at_reset` when the balance comes back after the draft ends. */
export const IMPORT_AI_RESET_AFTER_DRAFT_MESSAGE =
  'Tu saldo de IA vuelve después de que venza este borrador: compra una recarga, continúa con lo leído o escríbelo a mano.';

/** `resume_at_reset` of a store whose plan lost its AI while the run waited (D20). */
const IMPORT_AI_NO_PLAN_MESSAGE =
  'Tu plan no incluye saldo de IA: continúa con lo leído o escríbelo a mano.';

/** `resume_now` while the subscription still blocks the store (§13.2). */
const IMPORT_AI_SUBSCRIPTION_BLOCKED_MESSAGE =
  'Tu suscripción no está activa: actívala para seguir leyendo con IA.';

/** Result of `POST store/imports/:public_id/ai-resume` (§8.5.1). */
export interface ImportAiResumeResult {
  revision: number;
  status: 'analyzing' | 'needs_input';
  needs_input_reason: 'ai_quota' | null;
  /** `resume_at_reset`: when the deferred job reads (`ai_resets_at`). */
  resume_at?: string;
}

/** What `beginResume` did with the barrier (§8.5.1). */
export type ImportAiResumeBegin =
  | { outcome: 'resumed'; revision: number; pause_seq: number; accepted_at: string; accepted_tokens: number }
  /** Another actor moved the run (or another resume won): the AI is not called. */
  | { outcome: 'lost' }
  /** The run cannot read now (§8.5 d): `ai_consent.resume_error` was written. */
  | { outcome: 'refused'; code: ImportAiResumeErrorCode }
  /**
   * Another change of the run is being written (§7.6 edit lease, e.g.
   * «Continuar con lo leído»): nothing moved and the AI is not called; the
   * caller tries again later (or answers 409).
   */
  | { outcome: 'busy' };

/** `resume_now` while another change of the run is being written (§7.6). */
const IMPORT_AI_RESUME_BUSY_MESSAGE =
  'Se está guardando otro cambio de esta importación; intenta de nuevo en un momento.';

/** Pauses a resume can leave (§13.2). */
type ResumableReason = 'ai_quota' | 'subscription_state';

/**
 * `import_runs.ai_usage.resume` (u4-08), written by the barrier in the same
 * statement: which job resumed the run, at which revision. An analysis or a
 * new acceptance bumps the revision, so it never speaks for them.
 */
interface ResumeMark {
  job_id: string;
  revision: number;
  pause_seq: number;
}

/**
 * Silence of an `analyzing` run before the sweep asks who reads it: the lock
 * of an AI job, set above one model call, so a live reader has written in
 * between.
 */
export const IMPORT_AI_ORPHAN_SILENCE_MS = IMPORT_ANALYZE_AI_LOCK_DURATION_MS;
/** Runs per page of the sweep. */
const ORPHAN_BATCH = 100;

/** Row of `import_runs` the pause reads. */
interface PauseRunRow {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  status: string;
  needs_input_reason: string | null;
  revision: number;
  ai_consent: unknown;
  ai_usage: unknown;
  ai_pause_seq: number;
  ai_resets_at: Date | null;
  ai_resume_job_id: string | null;
  expires_at: Date | null;
  created_at: Date;
  updated_at?: Date;
  /** Holds the edit lease of a change in flight (§7.6). */
  context: unknown;
  /** `sources[]`: the ones the reader failed (§7.2). */
  error_detail?: unknown;
  stage_progress?: unknown;
}

/** Row of `import_sources` a resume reads. */
export interface PauseSourceRow {
  id: number;
  /** `pdf` sources feed the observed average of a resume (§8.5.1). */
  format_class?: string | null;
  storage_status: string;
  s3_key?: string | null;
  pages_pending: number[] | null;
  ai_batches?: unknown;
}

/** The run fields `actionsFor` reads (the run view passes its record). */
export type PauseActionsRun = Pick<
  PauseRunRow,
  'store_id' | 'status' | 'needs_input_reason' | 'ai_consent' | 'ai_resets_at' | 'expires_at' | 'created_at' | 'error_detail'
>;

const RUN_SELECT = {
  id: true,
  public_id: true,
  store_id: true,
  organization_id: true,
  user_id: true,
  status: true,
  needs_input_reason: true,
  revision: true,
  ai_consent: true,
  ai_usage: true,
  ai_pause_seq: true,
  ai_resets_at: true,
  ai_resume_job_id: true,
  expires_at: true,
  created_at: true,
  updated_at: true,
  context: true,
  error_detail: true,
  stage_progress: true,
} as const;

/** Calls to the external classifier this run has made. */
const classifierCalls = (usage: unknown): number => Number(record(usage).classifier_calls) || 0;

/** Price of a PDF page without any breakdown (u4-02 `IMPORT_AI_TOKENS_PER_IMAGE_PAGE`). */
const IMPORT_AI_DEFAULT_PAGE_TOKENS = 4_500;

/** Tries of the compare-and-set of the resume barrier when only `ai_usage` moved. */
const RESUME_CAS_TRIES = 3;

const HOUR_MS = 3_600_000;

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

const toTime = (value: Date | string): number =>
  value instanceof Date ? value.getTime() : Date.parse(value);

/** `expires_at`, or the draft life the reconciler applies when it is NULL (24 h). */
function effectiveExpiry(run: Pick<PauseRunRow, 'expires_at' | 'created_at'>): Date {
  return (
    run.expires_at ??
    new Date(toTime(run.created_at) + IMPORT_LIMITS.unconfirmedStagingTtlHours * HOUR_MS)
  );
}

/** The barrier of THIS revision and pause that moved the run, if any. */
function resumeMarkOf(run: Pick<PauseRunRow, 'ai_usage' | 'revision' | 'ai_pause_seq'>): ResumeMark | null {
  const mark = record(record(run.ai_usage).resume);
  return typeof mark.job_id === 'string' && mark.revision === run.revision && mark.pause_seq === run.ai_pause_seq
    ? (mark as unknown as ResumeMark)
    : null;
}

const stagesOf = (run: Pick<PauseRunRow, 'stage_progress'>): StageProgress[] =>
  Array.isArray(run.stage_progress) ? (run.stage_progress as StageProgress[]) : [];

/** Sources the reader will not plan again (HEIC, class not read). */
function finalFailuresOf(errorDetail: unknown): Set<number> {
  const list = record(errorDetail).sources;
  return new Set(
    (Array.isArray(list) ? list : [])
      .map(record)
      .filter((s) => IMPORT_AI_FINAL_SOURCE_FAILURES.has(String(s.code)))
      .map((s) => Number(s.source_id)),
  );
}

/** Batches asked without an answer saved: they may be paid already. */
function batchesInFlight(sources: readonly Pick<PauseSourceRow, 'ai_batches'>[]): ImportAiBatch[] {
  return sources
    .flatMap((s) => (Array.isArray(s.ai_batches) ? (s.ai_batches as ImportAiBatch[]) : []))
    .filter((b) => b?.status === 'in_flight');
}

function assertEdge(from: ImportRunPosition, to: ImportRunPosition): void {
  const check = checkImportRunTransition(from, to, { pages_done: 0, completed_at: null });
  if (!check.ok) {
    // A programming error (an edge outside §13.2), never user input.
    throw new Error(
      `Transición fuera del contrato: ${from.status}/${from.needs_input_reason ?? '-'} → ${to.status}/${to.needs_input_reason ?? '-'} (${check.rejection})`,
    );
  }
}

/**
 * `ai_usage` with the batches a dead reader left `in_flight` accounted as the
 * reader does on its next job (§8.2 orphan: their estimate, once per
 * `dedup_id`). Done before asking again: the reader then only drops them, and
 * the new acceptance does not start with part of its cap already spent.
 */
function usageWithOrphans(aiUsage: unknown, sources: readonly Pick<PauseSourceRow, 'ai_batches'>[]): Record<string, unknown> {
  const usage = record(aiUsage);
  const entries = Array.isArray(usage.entries) ? (usage.entries as unknown[]) : [];
  const known = new Set(entries.map((e) => record(e).dedup_id));
  const orphans = batchesInFlight(sources).filter((b) => !known.has(b.dedup_id));
  if (orphans.length === 0) return usage;
  const tokens = orphans.reduce((sum, b) => sum + (Number(b.estimate) || 0), 0);
  return {
    ...usage,
    since_consent: (Number(usage.since_consent) || 0) + tokens,
    estimated_tokens: (Number(usage.estimated_tokens) || 0) + tokens,
    has_estimates: true,
    entries: [
      ...entries,
      ...orphans.map((b) => ({
        dedup_id: b.dedup_id,
        call_id: 'orphan',
        lane: 'llm',
        tokens_in: 0,
        tokens_out: 0,
        total_tokens: Number(b.estimate) || 0,
        estimated: true,
      })),
    ],
  };
}

/** What a resume accepts over the pages still pending (§8.5.1). */
export interface ImportAiResumeEstimate {
  /** `⌈Σ estimate(pending page) × 1,2⌉`: the new `accepted_estimate`. */
  tokens_with_margin: number;
  /**
   * `ai_consent.estimate.by_source` with each pending page priced as above,
   * so the reader's estimate of every batch (spend cap, regla 2) uses the
   * same base as the new cap; pages already read keep their stored value.
   */
  by_source: ImportAiEstimate['by_source'];
  /** `ai_consent.estimate` whole, its totals adding up to `by_source`. */
  estimate: ImportAiEstimate;
}

/** `estimate` over `bySource`: totals and month share follow the breakdown. */
function estimateFrom(previous: ImportAiEstimate | undefined, bySource: ImportAiEstimate['by_source']): ImportAiEstimate {
  const tokens = bySource.reduce((sum, s) => sum + s.pages.reduce((n, p) => n + (Number(p.tokens) || 0), 0), 0);
  const withMargin = Math.ceil(tokens * 1.2);
  return {
    tokens,
    tokens_with_margin: withMargin,
    plan_month_percent:
      previous?.plan_month_percent != null && previous.tokens_with_margin > 0
        ? Math.round(((previous.plan_month_percent * withMargin) / previous.tokens_with_margin) * 100) / 100
        : null,
    by_source: bySource,
  };
}

/**
 * §8.5.1 «Regla única»: the spend cap of a resume, over the pages STILL
 * pending (`pages_pending` already holds only what was accepted):
 * `⌈Σ estimate(page) × 1,2⌉`. Per page, the average per page observed in the
 * run's `saved` batches of PDF sources (mode `image`; a photo's batch is also
 * `image` with one «page», so photos stay out) when there is one; otherwise the
 * stored breakdown of `ai_consent.estimate` (`by_source[].pages[].tokens`),
 * and a page missing there takes the breakdown's average (4 500 without
 * any). Photos (strips) and free text keep their breakdown: their batches
 * are strips or chunks of one page, not pages. `observedIn` holds every
 * source of the run: a PDF already read in full also tells the average.
 */
export function resumeAcceptedEstimate(
  consent: Pick<ImportAiConsent, 'estimate'>,
  sources: readonly Pick<PauseSourceRow, 'id' | 'format_class' | 'pages_pending' | 'ai_batches'>[],
  observedIn: readonly Pick<PauseSourceRow, 'format_class' | 'ai_batches'>[] = sources,
): ImportAiResumeEstimate {
  let seenTokens = 0;
  let seenPages = 0;
  for (const source of observedIn) {
    if (source.format_class !== 'pdf') continue;
    const batches = Array.isArray(source.ai_batches) ? (source.ai_batches as ImportAiBatch[]) : [];
    for (const b of batches) {
      if (b?.status !== 'saved' || b.mode !== 'image') continue;
      const pages = Array.isArray(b.pages) ? b.pages.length : 0;
      const tokens = (Number(b.tokens_in) || 0) + (Number(b.tokens_out) || 0);
      if (pages <= 0 || tokens <= 0) continue;
      seenTokens += tokens;
      seenPages += pages;
    }
  }
  const observed = seenPages > 0 ? Math.ceil(seenTokens / seenPages) : null;
  const stored = consent.estimate?.by_source ?? [];
  let breakdownTokens = 0;
  let breakdownPages = 0;
  for (const s of stored) {
    for (const p of s.pages ?? []) {
      breakdownTokens += Number(p.tokens) || 0;
      breakdownPages += 1;
    }
  }
  const fallback = breakdownPages > 0 ? Math.ceil(breakdownTokens / breakdownPages) : IMPORT_AI_DEFAULT_PAGE_TOKENS;

  const bySource = new Map(stored.map((s) => [s.source_id, s.pages.map((p) => ({ ...p }))]));
  let total = 0;
  for (const source of sources) {
    const pages = bySource.get(source.id) ?? [];
    for (const n of new Set(source.pages_pending ?? [])) {
      let page = pages.find((p) => p.n === n);
      if (!page) {
        page = { n, mode: 'image', tokens: fallback };
        pages.push(page);
      }
      if (page.mode === 'image' && observed !== null) page.tokens = observed;
      total += Number(page.tokens) || 0;
    }
    if (pages.length) bySource.set(source.id, pages.sort((a, b) => a.n - b.n));
  }
  const by_source = [...bySource].map(([source_id, pages]) => ({ source_id, pages }));
  return {
    tokens_with_margin: Math.ceil(total * 1.2),
    by_source,
    estimate: estimateFrom(consent.estimate, by_source),
  };
}

/**
 * Pause and resume of the AI reading when the store's AI stops halfway
 * (u4-05, §8.5, §8.5.1). It is the `ImportAiReadPause` the generic reader
 * calls (bound by token in `ImportsModule`), the resume barrier the AI lane
 * worker and `POST …/ai-resume` share, and the `available_actions` of the
 * pause reasons.
 *
 * - Pause (`ai_quota`): the run goes to `needs_input/ai_quota` with
 *   `ai_resets_at` (the renewal of the LAST empty window) and
 *   `ai_pause_seq + 1`; when the renewal falls after the draft's life,
 *   `expires_at` is extended to `min(resets_at + 2 h, created_at + 72 h)`
 *   (automatic, never the manual extension). A plan with AI cap 0 goes to
 *   `ai_unavailable` instead (its only cause, D20), and a subscription
 *   blocked by state to `subscription_state` (never `ai_quota`).
 * - Nothing resumes by itself (§8.5.1): `resume_now` only on the person's
 *   click and only when `AiPoolService.check` allows it (a top-up included);
 *   `resume_at_reset` schedules ONE delayed job per pause
 *   (`importAiResumeJobId`) only when the renewal fits the draft.
 * - A subscription active again (§13.2, u4-08): `resume_now` also leaves
 *   `subscription_state`, with the same barrier; never a top-up there.
 * - Nobody working (u4-08, u5-21): {@link sweepOrphans} finds, every minute,
 *   the readings and analyses whose process or job died and the scheduled
 *   resumes that vanished.
 * - Barrier: every resume moves the run with a compare-and-set on
 *   `needs_input/ai_quota` + `ai_pause_seq` + `revision`, so a deferred job
 *   and «Reanudar ahora» never both read, and never while another change of
 *   the run is being written (§7.6 lease); the same write sets
 *   `accepted_estimate` over the pending pages and `ai_usage.since_consent = 0`,
 *   and renews the draft's life like any other edit (24 h, cap 72 h), so a
 *   reading that is being paid for does not expire halfway.
 * - Tenant: every read and write goes through `StorePrismaService` in the
 *   context of the caller (the request, or the worker's `runIsolated` with
 *   the run's store), never across stores.
 * - Never calls the AI nor charges the pool: the reading (u4-02) does.
 */
@Injectable()
export class AiPauseService implements ImportAiReadPause {
  private readonly logger = new Logger(AiPauseService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly dispatcher: ImportAiLaneDispatcher,
    private readonly pool: AiPoolService,
    private readonly plan: ImportPlanCapabilitiesService,
    @Optional() private readonly s3?: S3Service,
    /** u2-07: the bell `import_needs_review` to the author after a won move. */
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
    /** u4-08: the state gate the AI engine applies (`state_only`, §8.2). */
    @Optional() private readonly subscription?: SubscriptionAccessService,
    /** u5-21: the author's open screen hears what the sweep decided. */
    @Optional() private readonly progress?: ImportProgressPublisher,
    /** u4-06: a reread nobody finishes goes back to its preview. */
    @Optional() private readonly rereads?: ImportRereadRescueService,
    /** u4-09: what a reader that died had read keeps its module, or its question. */
    @Optional() private readonly aiTables?: ImportAiTablesService,
    /** u5-46: lets go of the lease of that last check. */
    @Optional() private readonly access?: ImportRunAccessService,
  ) {}

  // ─── Pause (the reader's port) ────────────────────────────────────────────

  /**
   * `analyzing → needs_input(ai_quota | ai_unavailable | subscription_state)`
   * keeping everything read so far. `true` only if THIS call moved the run.
   */
  async pause(
    target: { id: number; revision: number },
    reason: ImportAiPauseReason,
    info: { resets_at: string | null; stage_progress: StageProgress[] },
  ): Promise<boolean> {
    const run = await this.load(target.id);
    if (!run || run.revision !== target.revision || run.status !== 'analyzing') return false;
    // D20: a plan with AI cap 0 never «comes back»: no renewal, no top-up.
    const to: NeedsInputReason =
      reason === 'ai_quota' && !(await this.planEnabled(run.store_id)) ? 'ai_unavailable' : reason;
    assertEdge({ status: 'analyzing' }, { status: 'needs_input', needs_input_reason: to });

    const where: Prisma.import_runsWhereInput = {
      id: run.id,
      store_id: run.store_id,
      revision: target.revision,
      status: 'analyzing',
    };
    const data: Prisma.import_runsUpdateManyMutationInput = {
      status: 'needs_input',
      needs_input_reason: to,
      stage_progress: json(info.stage_progress),
      ai_resume_job_id: null,
    };
    let resetsAt: Date | null = null;
    if (to === 'ai_quota') {
      resetsAt = await this.resetsAtOf(run.store_id, info.resets_at);
      where.ai_pause_seq = run.ai_pause_seq;
      Object.assign(data, {
        ai_pause_seq: run.ai_pause_seq + 1,
        ai_resets_at: resetsAt,
        ...this.extension(run, resetsAt),
      });
    } else {
      data.ai_resets_at = null;
    }
    const moved = await this.prisma.import_runs.updateMany({ where, data });
    if ((moved?.count ?? 0) === 0) return false;
    this.logger.log(
      `[AiPause] run=${run.public_id} → needs_input/${to}${to === 'ai_quota' ? ` p${run.ai_pause_seq + 1} resets_at=${resetsAt?.toISOString() ?? '-'}` : ''}`,
    );
    await this.afterMove(run, { status: 'analyzing' }, { status: 'needs_input', needs_input_reason: to });
    return true;
  }

  // ─── read_at_reset (ai_consent → ai_quota, §8.4 punto 2) ──────────────────

  /**
   * `read_at_reset` while `ai-read` holds the edit (u4-04): the acceptance
   * is recorded and the run waits in `needs_input/ai_quota` (`ai_pause_seq +
   * 1`, `ai_resets_at`, automatic extension) instead of reading now. The
   * caller schedules the job afterwards with {@link scheduleAfterConsent}.
   * Returns the new `ai_pause_seq`, or `null` when the run moved meanwhile.
   */
  async enterFromConsent(
    run: Pick<PauseRunRow, 'id' | 'public_id' | 'store_id' | 'created_at' | 'expires_at' | 'ai_pause_seq'>,
    revision: number,
    consent: ImportAiConsent,
    resetsAt: Date,
  ): Promise<number | null> {
    assertEdge(
      { status: 'needs_input', needs_input_reason: 'ai_consent' },
      { status: 'needs_input', needs_input_reason: 'ai_quota' },
    );
    const seq = run.ai_pause_seq + 1;
    const moved = await this.prisma.import_runs.updateMany({
      where: {
        id: run.id,
        store_id: run.store_id,
        revision,
        status: 'needs_input',
        needs_input_reason: 'ai_consent',
        ai_pause_seq: run.ai_pause_seq,
      },
      data: {
        needs_input_reason: 'ai_quota',
        ai_consent: json(consent),
        ai_pause_seq: seq,
        ai_resets_at: resetsAt,
        // Before its job exists: if the process dies in between, the sweep
        // tells the pause that nothing will resume it.
        ai_resume_job_id: importAiResumeJobId(run.public_id, seq),
        ...this.extension(run, resetsAt),
      },
    });
    return (moved?.count ?? 0) > 0 ? seq : null;
  }

  /**
   * Second half of `read_at_reset`: the deferred job at `resets_at` and the
   * bell of the entry to `ai_quota` (§13.1). Throws when the job cannot be
   * queued, so `ai-read` puts the card back as it was.
   */
  async scheduleAfterConsent(
    run: Pick<PauseRunRow, 'id' | 'store_id' | 'public_id'>,
    pauseSeq: number,
    resetsAt: Date,
  ): Promise<string> {
    const queued = await this.dispatcher.scheduleResume(run.id, pauseSeq, resetsAt);
    if (!queued.queued) throw new Error(`IMPORT_AI_RESUME_NOT_SCHEDULED:${queued.reason}`);
    await this.markScheduled(run, pauseSeq, queued.job_id);
    await this.afterMove(
      run,
      { status: 'needs_input', needs_input_reason: 'ai_consent' },
      { status: 'needs_input', needs_input_reason: 'ai_quota' },
    );
    return queued.job_id;
  }

  // ─── POST …/ai-resume ─────────────────────────────────────────────────────

  /**
   * «Reanudar ahora» (`resume_now`, §8.5.1): only when the pool already
   * allows it (the window renewed or a top-up is live); otherwise 409
   * `IMPORT_AI_QUOTA_STILL_PAUSED` with `resets_at` and the run unchanged.
   * The barrier moves the run to `analyzing` here, then the reading job
   * `…-now` is queued and the deferred job of this pause is removed.
   * From `subscription_state` the question is the subscription, not the
   * balance: with it active again the reading goes on, and a balance at 0
   * then pauses it as `ai_quota`, with that pause's own options.
   * The caller checked authorship (`store:imports:use` + author).
   */
  async resumeNow(
    run: PauseRunRow,
    revision: unknown,
    actor?: ImportAiLaneActor,
  ): Promise<ImportAiResumeResult> {
    this.assertPaused(run, revision, ['ai_quota', 'subscription_state']);
    const reason = run.needs_input_reason as ResumableReason;
    if (reason === 'subscription_state') {
      if (!(await this.subscriptionActive(run.store_id))) {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, IMPORT_AI_SUBSCRIPTION_BLOCKED_MESSAGE);
      }
    } else {
      await this.assertBalance(run);
    }
    // The barrier numbers the resume of a `subscription_state` (that pause
    // has no number of its own), so its job never collides with an earlier one.
    const pauseSeq = reason === 'subscription_state' ? run.ai_pause_seq + 1 : run.ai_pause_seq;
    const begun = await this.beginResume({
      run_id: run.id,
      pause_seq: run.ai_pause_seq,
      job_id: importAiResumeNowJobId(run.public_id, pauseSeq),
      reason,
    });
    if (begun.outcome === 'refused') {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        IMPORT_AI_RESUME_ERROR_MESSAGES[begun.code],
      );
    }
    if (begun.outcome === 'busy') {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, IMPORT_AI_RESUME_BUSY_MESSAGE);
    }
    if (begun.outcome === 'lost') {
      // The deferred job of this same pause passed the barrier a moment
      // before: the reading is already on its way.
      const current = await this.load(run.id);
      if (
        current &&
        current.status === 'analyzing' &&
        current.ai_pause_seq === pauseSeq &&
        current.revision === run.revision
      ) {
        return { revision: current.revision, status: 'analyzing', needs_input_reason: null };
      }
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    try {
      const queued = await this.dispatcher.enqueueResumeNow(run.id, pauseSeq, actor);
      if (!queued.queued) {
        if (queued.reason === 'not_analyzing') {
          // Cancelled in between: the cancel owns the run now.
          this.logger.warn(`[AiPause] run=${run.public_id} resumed but left analyzing before its job`);
          const current = await this.load(run.id);
          throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, undefined, {
            revision: current?.revision ?? run.revision,
          });
        }
        throw new Error(`IMPORT_AI_RESUME_NOT_QUEUED:${queued.reason}`);
      }
    } catch (error) {
      if (error instanceof VendixHttpException) throw error;
      this.logger.error(
        `[AiPause] run=${run.public_id} resume_now not queued: ${(error as Error)?.message ?? error}`,
      );
      await this.rollbackResume(run, pauseSeq);
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    }
    // §8.5.1: «Reanudar ahora» removes the deferred job of this pause (an
    // active one reads nothing: the barrier already moved the run).
    await this.dispatcher.removeResume(run.public_id, pauseSeq).catch((error: unknown) =>
      this.logger.warn(
        `[AiPause] run=${run.public_id} deferred resume p${pauseSeq} not removed (${(error as Error)?.message ?? error}); its barrier stops it`,
      ),
    );
    return { revision: begun.revision, status: 'analyzing', needs_input_reason: null };
  }

  /** 409 `IMPORT_AI_QUOTA_STILL_PAUSED` with `resets_at` while the pool blocks. */
  private async assertBalance(run: PauseRunRow): Promise<void> {
    let decision: Awaited<ReturnType<AiPoolService['check']>>;
    try {
      decision = await this.pool.check(run.store_id);
    } catch (error) {
      // `check` is fail-open itself; an error here never blocks the resume.
      this.logger.warn(`[AiPause] run=${run.public_id} pool unreadable: ${(error as Error)?.message ?? error}`);
      return;
    }
    if (decision.allowed) return;
    throw new VendixHttpException(ErrorCodes.IMPORT_AI_QUOTA_STILL_PAUSED, undefined, {
      resets_at: decision.blockedBy?.resets_at ?? run.ai_resets_at?.toISOString() ?? null,
    });
  }

  /**
   * The state gate of the AI engine (`canUseModule(store, 'imports')`, §8.2).
   * Unreadable = still blocked: nothing is offered on a guess.
   */
  private async subscriptionActive(storeId: number): Promise<boolean> {
    if (!this.subscription) return false;
    try {
      return (await this.subscription.canUseModule(storeId, 'imports')).mode !== 'block';
    } catch (error) {
      this.logger.warn(`[AiPause] store=${storeId} subscription unreadable: ${(error as Error)?.message ?? error}`);
      return false;
    }
  }

  /**
   * «Reanudar a las <hora>» (`resume_at_reset`, §8.5.1): one delayed job at
   * `ai_resets_at`, only when that renewal fits the draft's life
   * (`resets_at + 30 min < created_at + 72 h`). The run keeps waiting in
   * `needs_input/ai_quota` until the job passes the barrier.
   */
  async scheduleAtReset(
    run: PauseRunRow,
    revision: unknown,
    actor?: ImportAiLaneActor,
  ): Promise<ImportAiResumeResult> {
    this.assertPaused(run, revision);
    const now = new Date();
    if (!(await this.planEnabled(run.store_id))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, IMPORT_AI_NO_PLAN_MESSAGE);
    }
    const resetsAt = await this.renewalOf(run, now);
    if (!resetsAt || !importAiResetFitsDraft(run.created_at, resetsAt)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, IMPORT_AI_RESET_AFTER_DRAFT_MESSAGE);
    }
    // A job that could not read is never scheduled (it would only fail later).
    const refusal = await this.refusalOf(run, now);
    if (refusal.code) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        IMPORT_AI_RESUME_ERROR_MESSAGES[refusal.code],
      );
    }
    let queued: Awaited<ReturnType<ImportAiLaneDispatcher['scheduleResume']>>;
    try {
      queued = await this.dispatcher.scheduleResume(run.id, run.ai_pause_seq, resetsAt, actor);
    } catch (error) {
      this.logger.error(
        `[AiPause] run=${run.public_id} resume_at_reset not queued: ${(error as Error)?.message ?? error}`,
      );
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    }
    if (!queued.queued) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    await this.markScheduled(run, run.ai_pause_seq, queued.job_id, resetsAt);
    return {
      revision: run.revision,
      status: 'needs_input',
      needs_input_reason: 'ai_quota',
      resume_at: resetsAt.toISOString(),
    };
  }

  /** The run of the context's store for `ai-resume` (the caller checked authorship). */
  async findRun(runId: number): Promise<PauseRunRow | null> {
    return this.load(runId);
  }

  // ─── The barrier (shared by the deferred job and resume_now) ──────────────

  /**
   * §8.5.1 barrier: `needs_input/ai_quota → analyzing` only for the pause
   * `pause_seq`, with `accepted_estimate` = ⌈Σ pending × 1,2⌉ and
   * `ai_usage.since_consent = 0` in the same write, and `ai_resume_job_id` =
   * the job that resumed. Each pause is won once and there is no way around
   * the compare-and-set: a job that finds the run already `analyzing` (even
   * under its own id: the person re-analyzed and accepted again while it was
   * scheduled) loses. The winner clears its own `resume` flag, so its
   * continuations never come back here. Before moving it checks the run can read (§8.5 d); if not, it
   * writes `ai_consent.resume_error` and the AI is not called.
   * `accepted_by` / `accepted_at` do not change.
   * `reason: 'subscription_state'` leaves that pause with this same barrier
   * and gives the resume a number of its own (`ai_pause_seq + 1`).
   * `retry`: an earlier try of this same job failed. If its statement did
   * reach the database, the run carries this job's mark: it already won.
   */
  async beginResume(
    target: { run_id: number; pause_seq: number; job_id: string; reason?: ResumableReason; retry?: boolean },
    now: Date = new Date(),
  ): Promise<ImportAiResumeBegin> {
    const reason = target.reason ?? 'ai_quota';
    const nextSeq = reason === 'subscription_state' ? target.pause_seq + 1 : target.pause_seq;
    for (let attempt = 0; attempt < RESUME_CAS_TRIES; attempt++) {
      const run = await this.load(target.run_id);
      if (target.retry && run?.status === 'analyzing' && resumeMarkOf(run)?.job_id === target.job_id) {
        const won = run.ai_consent as ImportAiConsent;
        return {
          outcome: 'resumed',
          revision: run.revision,
          pause_seq: run.ai_pause_seq,
          accepted_at: won.accepted_at,
          accepted_tokens: won.accepted_estimate.tokens_with_margin,
        };
      }
      if (!run || run.ai_pause_seq !== target.pause_seq) return { outcome: 'lost' };
      if (run.status !== 'needs_input' || run.needs_input_reason !== reason) return { outcome: 'lost' };
      // A change of the run being written (§7.6 lease: «Continuar con lo
      // leído», an edit of the staging) is never overtaken: that change
      // would answer with a pause the reading already left, and a reading
      // the person chose to stop would be paid for. Its bump moves the
      // revision, so a lease taken after this read makes the CAS below lose.
      if (stagingEditLease(run, now.getTime())) return { outcome: 'busy' };

      const refusal = await this.refusalOf(run, now);
      if (refusal.code) {
        // The run moved after it was read: decide again over the current one.
        if (!(await this.recordResumeError(run, refusal.code))) continue;
        this.logger.warn(`[AiPause] run=${run.public_id} p${run.ai_pause_seq} resume refused: ${refusal.code}`);
        return { outcome: 'refused', code: refusal.code };
      }
      const consent = run.ai_consent as ImportAiConsent;
      const resumed = resumeAcceptedEstimate(consent, refusal.sources, refusal.all);
      const tokens = resumed.tokens_with_margin;
      const nextConsent: ImportAiConsent = {
        ...consent,
        estimate: resumed.estimate,
        accepted_estimate: { tokens_with_margin: tokens },
      };
      // A resume that reads clears the reason of an earlier refused one.
      delete nextConsent.resume_error;
      const usage = record(run.ai_usage);
      const life = importDraftExpiresAfterEdit(now, run.created_at);
      const mark: ResumeMark = { job_id: target.job_id, revision: run.revision, pause_seq: nextSeq };
      assertEdge({ status: 'needs_input', needs_input_reason: reason }, { status: 'analyzing' });
      const moved = await this.prisma.import_runs.updateMany({
        where: {
          id: run.id,
          store_id: run.store_id,
          status: 'needs_input',
          needs_input_reason: reason,
          ai_pause_seq: target.pause_seq,
          // The revision the job will read with: an edit that bumps it in
          // between makes this try lose and the next one reads it again.
          revision: run.revision,
          // `ai_usage` read above: a concurrent writer (a page reread) makes
          // this try lose and the next one reads it again.
          ai_usage: { equals: json(run.ai_usage ?? {}) },
        },
        data: {
          status: 'analyzing',
          needs_input_reason: null,
          ai_consent: json(nextConsent),
          ai_usage: json({ ...usage, since_consent: 0, resume: mark }),
          ai_resume_job_id: target.job_id,
          ai_pause_seq: nextSeq,
          ...(life.getTime() > effectiveExpiry(run).getTime() ? { expires_at: life } : {}),
        },
      });
      if ((moved?.count ?? 0) > 0) {
        this.logger.log(
          `[AiPause] run=${run.public_id} p${target.pause_seq} resumed by ${target.job_id}: accepted ${tokens} tokens over the pending pages`,
        );
        return {
          outcome: 'resumed',
          revision: run.revision,
          pause_seq: nextSeq,
          accepted_at: consent.accepted_at,
          accepted_tokens: tokens,
        };
      }
    }
    return { outcome: 'lost' };
  }

  /**
   * The scheduled resume of that pause could not start (its retries ran out,
   * or its job is gone): the pause stays and says why. `false` when the run
   * already left it.
   */
  async failScheduledResume(target: { run_id: number; pause_seq: number }): Promise<boolean> {
    const run = await this.load(target.run_id);
    if (
      !run ||
      run.ai_pause_seq !== target.pause_seq ||
      run.status !== 'needs_input' ||
      run.needs_input_reason !== 'ai_quota'
    ) {
      return false;
    }
    return this.recordResumeError(run, hasRegisteredAiConsent(run.ai_consent) ? 'resume_failed' : 'no_consent');
  }

  // ─── Runs nobody works on (u4-08, u5-21) ──────────────────────────────────

  private sweeping = false;

  /** Every minute, only in the worker (the API unmounts crons, `main.ts`). */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'import-ai-orphan-sweep' })
  async handleOrphans(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.sweepOrphans();
    } catch (error) {
      this.logger.error(`[AiPause] orphan sweep failed: ${(error as Error)?.message ?? error}`);
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * What a process that died leaves behind, silent for
   * `IMPORT_AI_ORPHAN_SILENCE_MS` and without a live job in BullMQ:
   *
   * 1. Resumed by the barrier but never queued («Reanudar ahora» died in
   *    between): its reading job is queued. The id is the one of that resume,
   *    so two sweeps, or a late request, still make one job. With a batch in
   *    flight the job did start and Redis lost it: as in 2.
   * 2. A reading that started and died: it is NOT read again by itself (the
   *    batch in flight could be paid twice). Back to `needs_input/ai_consent`
   *    with the estimate of what is left; the pages read stay. With nothing
   *    left to read the job only hands the run back (no AI call).
   * 3. An accepted reading without a job (`ai-read` died before queueing, or
   *    Redis lost it), known by its mark: back to its card as in 2.
   * 4. A scheduled resume whose hour passed and whose job is gone:
   *    `resume_error = resume_failed` on the pause.
   * 5. A pass of the fast lane, with or without AI: queued again once; if the
   *    recovered one dies too, `failed/analysis_infra`.
   *
   * A reread (u4-06) is none of these: without a job it goes back to its
   * preview ({@link recoverReread}) and is not counted here.
   *
   * Every change closes the running stage and reaches the author's open
   * screen. When BullMQ cannot be read nothing is decided; its lists are read
   * at most once per sweep. Each run is handled in `runIsolated` with ITS
   * store.
   */
  async sweepOrphans(now: Date = new Date()): Promise<{ queued: number; asked: number; failed: number; flagged: number }> {
    const done = { queued: 0, asked: 0, failed: 0, flagged: 0 };
    const cutoff = new Date(now.getTime() - IMPORT_AI_ORPHAN_SILENCE_MS);
    const live = this.dispatcher.liveJobs();
    for await (const run of this.silentRuns({ status: 'analyzing' }, cutoff)) {
      const outcome = await this.isolated(run, () => this.recover(run, cutoff, now, live));
      if (outcome) done[outcome] += 1;
    }
    const overdue = {
      status: 'needs_input',
      needs_input_reason: 'ai_quota',
      ai_resume_job_id: { not: null },
      ai_resets_at: { lt: cutoff },
    };
    for await (const run of this.silentRuns(overdue, cutoff)) {
      const flagged = await this.isolated(run, async () => {
        if (run.ai_resume_job_id !== importAiResumeJobId(run.public_id, run.ai_pause_seq)) return false;
        if (await this.dispatcher.hasLiveResume(run.public_id, run.ai_pause_seq)) return false;
        if (!(await this.failScheduledResume({ run_id: run.id, pause_seq: run.ai_pause_seq }))) return false;
        await this.tell(run);
        return true;
      });
      if (flagged) done.flagged += 1;
    }
    if (Object.values(done).some((n) => n > 0)) {
      this.logger.warn(
        `[AiPause] orphans queued=${done.queued} asked=${done.asked} failed=${done.failed} flagged=${done.flagged}`,
      );
    }
    return done;
  }

  private async recover(
    run: PauseRunRow,
    cutoff: Date,
    now: Date,
    live: ImportAiLiveJobs,
  ): Promise<'queued' | 'asked' | 'failed' | null> {
    if (await this.recoverReread(run, cutoff)) return null;
    const consent = hasRegisteredAiConsent(run.ai_consent) ? run.ai_consent : null;
    const resumed_by = (consent && resumeMarkOf(run)?.job_id) ?? null;
    const resumed = resumed_by !== null;
    const jobs = await this.dispatcher.jobsOf({ ...run, accepted_at: consent?.accepted_at ?? null, resumed_by }, live);
    if (jobs === 'alive') return null;
    const sources = await this.sourcesOf(run);
    const inFlight = batchesInFlight(sources);
    // A reread of pages has its acceptance in its own batches, not in the
    // run: neither its card nor an analysis from scratch would be right.
    if (inFlight.some((b) => b.mode === 'reread')) return null;
    const reading =
      consent !== null &&
      jobs !== 'fast_lane' &&
      (resumed ||
        jobs === 'finished' ||
        jobs === 'after_ai' ||
        run.ai_resume_job_id === importAiAcceptedMark(run.revision, run.ai_pause_seq, consent.accepted_at));
    // Also the end of a recovery that never works: the draft's life.
    if (now.getTime() >= effectiveExpiry(run).getTime()) return this.failSilent(run, cutoff, reading);
    if (!reading || jobs === 'after_ai') {
      const queued = await this.dispatcher.requeueAnalysis(
        run,
        reading ? { phase: 'after_ai', accepted_at: consent.accepted_at } : { phase: 'initial' },
      );
      return queued === 'spent' ? this.failSilent(run, cutoff, reading) : queued;
    }
    const neverStarted = jobs === 'none' && resumed && inFlight.length === 0;
    if (neverStarted || this.readableOf(run, sources).length === 0) {
      const queued = await this.dispatcher.enqueueResumeNow(run.id, run.ai_pause_seq, {
        user_id: run.user_id,
        roles: [],
        permissions: [],
      });
      return queued.queued ? 'queued' : null;
    }
    return (await this.askForRest(run, consent, sources, cutoff)) ? 'asked' : null;
  }

  private async failSilent(run: PauseRunRow, cutoff: Date, reading: boolean): Promise<'failed' | null> {
    const failed = await this.leaveAnalyzing(run, cutoff, { status: 'failed' }, {
      failure_code: 'analysis_infra',
      stage_progress: json(
        markRunningFailed(
          stagesOf(run),
          reading ? IMPORT_AI_READING_FAILED_MESSAGE : IMPORT_ANALYSIS_FAILED_MESSAGE,
        ),
      ),
    });
    return failed ? 'failed' : null;
  }

  /**
   * The reader of this job failed with a batch in flight, which may be paid
   * already: back to `needs_input/ai_consent` for what is left, as the sweep
   * does. `false` when there is none, or the run is no longer this reading.
   */
  async askAgain(
    target: { run_id: number; revision: number; pause_seq: number; accepted_at: string },
    now: Date = new Date(),
  ): Promise<boolean> {
    const run = await this.load(target.run_id);
    if (
      !run ||
      run.status !== 'analyzing' ||
      run.revision !== target.revision ||
      run.ai_pause_seq !== target.pause_seq ||
      !hasRegisteredAiConsent(run.ai_consent) ||
      run.ai_consent.accepted_at !== target.accepted_at ||
      now.getTime() >= effectiveExpiry(run).getTime()
    ) {
      return false;
    }
    const sources = await this.sourcesOf(run);
    if (batchesInFlight(sources).length === 0 || this.readableOf(run, sources).length === 0) return false;
    return this.askForRest(run, run.ai_consent, sources, null);
  }

  /** Sources with pages left that the reader would still plan. */
  private readableOf(run: PauseRunRow, sources: readonly PauseSourceRow[]): PauseSourceRow[] {
    const unreadable = finalFailuresOf(run.error_detail);
    return sources.filter((s) => (s.pages_pending ?? []).length > 0 && !unreadable.has(s.id));
  }

  /**
   * `analyzing → needs_input/ai_consent` with only the estimate of the pages
   * left (§7.2 E2e). What the dead reader had written of a page goes in the
   * same transaction: whatever the person answers («Seguir sin IA», a range
   * without that page), half a page is never loaded (u5-29). The totals are
   * checked again without those rows, and until then nobody edits nor loads
   * the run (u5-46). If the process dies here the check before stays, with the
   * run still waiting for the AI: whatever takes it out of that wait checks it
   * again (`ImportStagingWriterService.recheckRead`, `closeAiRead`).
   */
  private async askForRest(
    run: PauseRunRow,
    consent: ImportAiConsent,
    sources: readonly PauseSourceRow[],
    cutoff: Date | null,
  ): Promise<boolean> {
    // Before the run is the person's again: «Seguir sin IA» loads what is there.
    try {
      await this.aiTables?.settleRead(run.id);
    } catch (error) {
      this.logger.error(`[AiPause] run=${run.public_id} back without checking what was read: ${(error as Error)?.message ?? error}`);
    }
    // The classifier counts its calls in the run: that count stays, and it is
    // the only writing that does not break the silence.
    const now = await this.load(run.id);
    if (!now) return false;
    let silence = cutoff;
    if (cutoff && now.updated_at && now.updated_at >= cutoff) {
      if (classifierCalls(now.ai_usage) <= classifierCalls(run.ai_usage)) return false;
      silence = new Date(now.updated_at.getTime() + 1);
    }
    const pending = this.readableOf(run, sources);
    const left = new Map(pending.map((s) => [s.id, new Set(s.pages_pending ?? [])]));
    const bySource = resumeAcceptedEstimate(consent, pending, sources)
      .by_source.map((s) => ({ ...s, pages: s.pages.filter((p) => left.get(s.source_id)?.has(p.n)) }))
      .filter((s) => s.pages.length > 0);
    const context =
      this.aiTables && this.access && batchesInFlight(sources).some((b) => b.staged_from)
        ? {
            ...record(now.context),
            [STAGING_EDIT_LEASE_KEY]: {
              token: randomUUID(),
              revision: run.revision,
              until: new Date(Date.now() + STAGING_EDIT_LEASE_MS).toISOString(),
            },
          }
        : null;
    return this.leaveAnalyzing(run, silence, { status: 'needs_input', needs_input_reason: 'ai_consent' }, {
      ai_consent: json({ estimate: estimateFrom(consent.estimate, bySource) }),
      ai_usage: json(usageWithOrphans(now.ai_usage, sources)),
      ai_resume_job_id: null,
      stage_progress: json(markRunningWaiting(stagesOf(run))),
      ...(context ? { context: json(context) } : {}),
    }, {
      within: (tx) => this.dropHalfRead(run, sources, tx),
      ...(context ? { after: () => this.recheck(run, context) } : {}),
    });
  }

  /** What was read, checked without the half page that just left. Never throws: the run is already the person's, and leaving the wait checks it again. */
  private async recheck(run: PauseRunRow, context: Record<string, unknown>): Promise<void> {
    try {
      await this.aiTables?.recheckStopped(run.id);
    } catch (error) {
      this.logger.error(`[AiPause] run=${run.public_id} back with the totals of before: ${(error as Error)?.message ?? error}`);
    } finally {
      await this.access?.release({ id: run.id, context }).catch(() => undefined);
    }
  }

  /**
   * What batches left `in_flight` wrote, as the reader does when it asks them
   * again (`import-half-read.ts`). The batch forgets `staged_from`: from now on
   * the person may add rows there.
   */
  private async dropHalfRead(run: PauseRunRow, sources: readonly PauseSourceRow[], tx: Prisma.TransactionClient): Promise<void> {
    const mine = { run_id: run.id, store_id: run.store_id };
    for (const source of sources) {
      const halves = batchesInFlight([source]).filter((b) => b.staged_from);
      if (!halves.length) continue;
      for (const half of halves) await dropHalfBatch(tx, mine, source, half);
      const kept = (source.ai_batches as ImportAiBatch[]).map((batch) => {
        if (!halves.includes(batch)) return batch;
        const rest = { ...batch };
        delete rest.staged_from;
        return rest;
      });
      await tx.import_sources.updateMany({ where: { ...mine, id: source.id }, data: { ai_batches: json(kept) } });
    }
  }

  /**
   * «Volver a leer páginas» (u4-06): `true` when the run is in a reread, which
   * is never one of the cases above, whatever its `ai_consent` says. Without a
   * job of its own it is rescued.
   */
  private async recoverReread(run: PauseRunRow, cutoff: Date): Promise<boolean> {
    const accepted_at = await this.rereads?.acceptanceOf(run);
    if (!accepted_at) return false;
    if (await this.dispatcher.hasLiveReread({ ...run, accepted_at })) return true;
    if (await this.rereads?.rescue(run, { accepted_at, cutoff })) await this.tell(run);
    return true;
  }

  /**
   * Compare-and-set out of `analyzing`; with `cutoff`, only if the run is
   * still silent. `within`: what changes with it, all or nothing; `after`:
   * what follows once it is saved, before anybody is told.
   */
  private async leaveAnalyzing(
    run: PauseRunRow,
    cutoff: Date | null,
    to: ImportRunPosition,
    data: Prisma.import_runsUpdateManyMutationInput,
    { within, after }: { within?: (tx: Prisma.TransactionClient) => Promise<void>; after?: () => Promise<void> } = {},
  ): Promise<boolean> {
    const check = checkImportRunTransition({ status: 'analyzing' }, to, {
      pages_done: 0,
      completed_at: null,
      failure_code: to.status === 'failed' ? 'analysis_infra' : null,
    });
    if (!check.ok) throw new Error(`Transición fuera del contrato: analyzing → ${to.status} (${check.rejection})`);
    const move: Prisma.import_runsUpdateManyArgs = {
      where: {
        id: run.id,
        store_id: run.store_id,
        status: 'analyzing',
        revision: run.revision,
        ai_pause_seq: run.ai_pause_seq,
        ...(cutoff ? { updated_at: { lt: cutoff } } : {}),
      },
      data: { ...data, status: to.status, needs_input_reason: to.needs_input_reason ?? null },
    };
    const moved = within
      ? await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          const left = await tx.import_runs.updateMany(move);
          if ((left?.count ?? 0) > 0) await within(tx);
          return left;
        })
      : await this.prisma.import_runs.updateMany(move);
    if ((moved?.count ?? 0) === 0) return false;
    this.logger.warn(`[AiPause] run=${run.public_id} had no reader → ${to.status}/${to.needs_input_reason ?? '-'}`);
    await after?.();
    await this.afterMove(run, { status: 'analyzing' }, to);
    await this.tell(run);
    return true;
  }

  /** The run as saved, to its author's open screen. Never throws. */
  private async tell(run: Pick<PauseRunRow, 'public_id' | 'store_id'>): Promise<void> {
    await this.progress?.publishPersisted({ public_id: run.public_id, store_id: run.store_id });
  }

  /** Runs of every store that match and have been silent since `cutoff`. */
  private async *silentRuns(where: Prisma.import_runsWhereInput, cutoff: Date): AsyncGenerator<PauseRunRow> {
    for (let after = 0; ; ) {
      const page = (await this.prisma.withoutScope().import_runs.findMany({
        where: { ...where, updated_at: { lt: cutoff }, id: { gt: after } },
        orderBy: { id: 'asc' },
        take: ORPHAN_BATCH,
        select: RUN_SELECT,
      })) as PauseRunRow[];
      yield* page;
      if (page.length < ORPHAN_BATCH) return;
      after = page[page.length - 1].id;
    }
  }

  /** `fn` in the context of the run's store; one run never stops the sweep. */
  private async isolated<T>(run: PauseRunRow, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await RequestContextService.runIsolated(
        {
          is_super_admin: false,
          is_owner: false,
          store_id: run.store_id,
          organization_id: run.organization_id,
          user_id: run.user_id,
          roles: [],
          permissions: [],
          request_id: importRunRequestId(run.public_id),
        },
        fn,
      );
    } catch (error) {
      this.logger.error(`[AiPause] run=${run.public_id} not recovered: ${(error as Error)?.message ?? error}`);
      return null;
    }
  }

  // ─── available_actions of the pause reasons (§8.5, §14.9) ─────────────────

  /**
   * - `subscription_state`: `go_to_subscription`, `skip_ai` (never a top-up);
   *   with the subscription active again and pages left to read, first
   *   `resume_now` (§13.2).
   * - `ai_quota` that can no longer read (original deleted, draft expired,
   *   acceptance lost, nothing pending): `continue_partial`, `manual_entry`.
   * - `ai_quota`: `resume_now` if `check` already allows it, otherwise
   *   `buy_topup` (only with a plan cap > 0); `resume_at_reset` only while the
   *   renewal is ahead and fits the draft; then `continue_partial`,
   *   `manual_entry`. A plan that lost its AI meanwhile (cap 0) offers only
   *   those last two (D20).
   */
  async actionsFor(
    run: PauseActionsRun,
    sources: readonly Pick<PauseSourceRow, 'id' | 'storage_status' | 'pages_pending'>[],
    now: Date = new Date(),
  ): Promise<ImportRunActionId[]> {
    if (run.status !== 'needs_input') return [];
    const reason = run.needs_input_reason;
    if (reason !== 'ai_quota' && reason !== 'subscription_state') return [];
    const resumeError = record(run.ai_consent).resume_error;
    const unreadable = finalFailuresOf(run.error_detail);
    const pending = sources.filter((s) => (s.pages_pending ?? []).length > 0 && !unreadable.has(s.id));
    const readable =
      pending.length > 0 &&
      pending.every((s) => s.storage_status === 'stored') &&
      resumeError !== 'source_deleted' &&
      resumeError !== 'draft_expired' &&
      resumeError !== 'no_consent' &&
      hasRegisteredAiConsent(run.ai_consent) &&
      now.getTime() < Math.min(effectiveExpiry(run).getTime(), importDraftHardCap(run.created_at).getTime());
    if (reason === 'subscription_state') {
      const resume = readable && (await this.subscriptionActive(run.store_id));
      return [...(resume ? (['resume_now'] as const) : []), 'go_to_subscription', 'skip_ai'];
    }
    if (!readable) return ['continue_partial', 'manual_entry'];

    const out: ImportRunActionId[] = [];
    let allowed = true;
    try {
      allowed = (await this.pool.check(run.store_id)).allowed;
    } catch {
      allowed = true;
    }
    if (allowed) out.push('resume_now');
    else if (await this.planEnabled(run.store_id)) out.push('buy_topup');
    else return ['continue_partial', 'manual_entry'];
    const resetsAt = allowed ? run.ai_resets_at : await this.renewalOf(run, now);
    if (resetsAt && resetsAt.getTime() > now.getTime() && importAiResetFitsDraft(run.created_at, resetsAt)) {
      out.push('resume_at_reset');
    }
    out.push('continue_partial', 'manual_entry');
    return out;
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private async load(runId: number): Promise<PauseRunRow | null> {
    return (await this.prisma.import_runs.findFirst({
      where: { id: runId },
      select: RUN_SELECT,
    })) as PauseRunRow | null;
  }

  private assertPaused(
    run: PauseRunRow,
    revision: unknown,
    reasons: readonly ResumableReason[] = ['ai_quota'],
  ): void {
    if (run.status !== 'needs_input' || !(reasons as readonly (string | null)[]).includes(run.needs_input_reason)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    if (typeof revision !== 'number' || revision !== run.revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, {
        revision: run.revision,
      });
    }
  }

  /** `ai_plan_enabled` (monthly cap > 0); an unreadable pool counts as enabled. */
  private async planEnabled(storeId: number): Promise<boolean> {
    try {
      return (await this.plan.forStore(storeId)).ai_plan_enabled;
    } catch {
      return true;
    }
  }

  /**
   * When the balance comes back: the renewal of the LAST empty window (5 h
   * and weekly empty → the weekly one), as the consent card says (§8.3);
   * the reader's `resets_at` when the pool cannot be read.
   */
  private async resetsAtOf(storeId: number, fallback: string | null): Promise<Date | null> {
    let latest: number | null = null;
    try {
      const status = await this.pool.getStatus(storeId);
      for (const w of status?.windows ?? []) {
        if (!(w.tokens_cap > 0) || w.tokens_used < w.tokens_cap || !w.resets_at) continue;
        const at = Date.parse(w.resets_at);
        if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
      }
    } catch (error) {
      this.logger.warn(`[AiPause] store=${storeId} pool unreadable at pause: ${(error as Error)?.message ?? error}`);
    }
    if (latest !== null) return new Date(latest);
    const parsed = fallback ? Date.parse(fallback) : NaN;
    return Number.isFinite(parsed) ? new Date(parsed) : null;
  }

  /**
   * When this pause can resume by itself: the stored `ai_resets_at` while it
   * is ahead. Once past, the window may have renewed and run out again while
   * the run waited: the pool says the new date (the stored one when nothing
   * is empty now, so the job reads at once).
   */
  private async renewalOf(run: Pick<PauseRunRow, 'store_id' | 'ai_resets_at'>, now: Date): Promise<Date | null> {
    const stored = run.ai_resets_at;
    if (stored && stored.getTime() > now.getTime()) return stored;
    return (await this.resetsAtOf(run.store_id, null)) ?? stored;
  }

  /** §8.5 automatic extension: `{ expires_at }` when the renewal falls after the draft's life. */
  private extension(
    run: Pick<PauseRunRow, 'created_at' | 'expires_at'>,
    resetsAt: Date | null,
  ): { expires_at?: Date } {
    if (!resetsAt) return {};
    const current = effectiveExpiry(run);
    const next = importAiQuotaExtension({ created_at: run.created_at, expires_at: current }, resetsAt);
    return next.getTime() > current.getTime() ? { expires_at: next } : {};
  }

  /**
   * §8.5 d: why this run cannot read now, or `null` with its sources that
   * still have pages to read (`all`: every source of the run). A source not `stored` (or whose object is gone
   * from S3) is `source_deleted`; an S3 that cannot be reached is not a
   * refusal (the reader decides).
   */
  private async refusalOf(
    run: PauseRunRow,
    now: Date,
  ): Promise<{ code: ImportAiResumeErrorCode } | { code: null; sources: PauseSourceRow[]; all: PauseSourceRow[] }> {
    if (!hasRegisteredAiConsent(run.ai_consent)) return { code: 'no_consent' };
    const end = Math.min(effectiveExpiry(run).getTime(), importDraftHardCap(run.created_at).getTime());
    if (now.getTime() >= end) return { code: 'draft_expired' };
    const sources = await this.sourcesOf(run);
    // A source the reader will not plan again (HEIC, class not read) neither
    // stops the resume nor counts in its spend cap.
    const unreadable = finalFailuresOf(run.error_detail);
    const pending = sources.filter((s) => (s.pages_pending ?? []).length > 0 && !unreadable.has(s.id));
    if (pending.length === 0) return { code: 'nothing_pending' };
    for (const source of pending) {
      if (source.storage_status !== 'stored' || !source.s3_key) return { code: 'source_deleted' };
      if (!this.s3) continue;
      try {
        if (!(await this.s3.objectExistsStrict(source.s3_key))) return { code: 'source_deleted' };
      } catch (error) {
        this.logger.warn(
          `[AiPause] run=${run.public_id} source=${source.id} S3 unreachable before resuming (${(error as Error)?.message ?? error}); the reader decides`,
        );
      }
    }
    return { code: null, sources: pending, all: sources };
  }

  private async sourcesOf(run: Pick<PauseRunRow, 'id' | 'store_id'>): Promise<PauseSourceRow[]> {
    return (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, store_id: run.store_id },
      orderBy: { id: 'asc' },
      select: { id: true, format_class: true, storage_status: true, s3_key: true, pages_pending: true, ai_batches: true },
    })) as PauseSourceRow[];
  }

  /**
   * `ai_consent.resume_error` while the run still waits in THIS pause and
   * revision (the consent is written whole). `false`: it moved meanwhile.
   */
  private async recordResumeError(run: PauseRunRow, code: ImportAiResumeErrorCode): Promise<boolean> {
    const consent = { ...record(run.ai_consent), resume_error: code };
    const saved = await this.prisma.import_runs.updateMany({
      where: {
        id: run.id,
        store_id: run.store_id,
        status: 'needs_input',
        needs_input_reason: run.needs_input_reason,
        ai_pause_seq: run.ai_pause_seq,
        revision: run.revision,
      },
      data: { ai_consent: json(consent), ai_resume_job_id: null },
    });
    return (saved?.count ?? 0) > 0;
  }

  /**
   * `ai_resume_job_id` of the pause (the SCHEDULED job: it has not resumed
   * anything yet), a stale `resume_error` cleared and, when the renewal is a
   * new one, `ai_resets_at` with its automatic extension. Informative: if the
   * run moved meanwhile nothing is written and the barrier stops the job.
   */
  private async markScheduled(
    run: Pick<PauseRunRow, 'id' | 'store_id'>,
    pauseSeq: number,
    jobId: string,
    resetsAt?: Date,
  ): Promise<void> {
    const current = await this.load(run.id);
    if (!current) return;
    const consent = record(current.ai_consent);
    const hadError = 'resume_error' in consent;
    delete consent.resume_error;
    await this.prisma.import_runs.updateMany({
      where: {
        id: run.id,
        store_id: run.store_id,
        status: 'needs_input',
        needs_input_reason: 'ai_quota',
        ai_pause_seq: pauseSeq,
        revision: current.revision,
      },
      data: {
        ai_resume_job_id: jobId,
        ...(hadError ? { ai_consent: json(consent) } : {}),
        ...(resetsAt && resetsAt.getTime() !== current.ai_resets_at?.getTime()
          ? { ai_resets_at: resetsAt, ...this.extension(current, resetsAt) }
          : {}),
      },
    });
  }

  /**
   * `resume_now` passed the barrier but its job could not be queued: the run
   * goes back to the same pause (same `ai_pause_seq`, the deferred job of
   * that pause still valid). Never throws.
   */
  private async rollbackResume(run: PauseRunRow, pauseSeq: number): Promise<void> {
    try {
      await this.prisma.import_runs.updateMany({
        where: {
          id: run.id,
          store_id: run.store_id,
          status: 'analyzing',
          ai_pause_seq: pauseSeq,
          revision: run.revision,
          ai_resume_job_id: importAiResumeNowJobId(run.public_id, pauseSeq),
        },
        data: {
          status: 'needs_input',
          needs_input_reason: run.needs_input_reason,
          ai_resume_job_id: run.ai_resume_job_id,
        },
      });
    } catch (error) {
      this.logger.error(`[AiPause] run=${run.public_id} resume rollback failed: ${(error as Error)?.message ?? error}`);
    }
  }

  private async afterMove(
    run: Pick<PauseRunRow, 'id' | 'store_id'>,
    from: ImportRunPosition,
    to: ImportRunPosition,
  ): Promise<void> {
    if (!this.hooks) return;
    try {
      await this.hooks.afterMove({ run_id: run.id, store_id: run.store_id, from, to, sets_completion: false });
    } catch (error) {
      // Hooks never throw by contract; a notice never breaks the pause.
      this.logger.warn(`[AiPause] run=${run.id} after move: ${(error as Error)?.message ?? error}`);
    }
  }
}
