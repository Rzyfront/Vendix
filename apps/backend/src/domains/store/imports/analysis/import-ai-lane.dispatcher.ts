import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Optional } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { withJobOrigin } from '@common/queue/job-origin';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  IMPORT_ANALYZE_QUEUE,
  importAiResumeJobId,
  importAiResumeNowJobId,
  importRunRequestId,
  type ImportAiBatch,
} from '../contracts/imports-contract';
import { hasRegisteredAiConsent } from './ai-consent';
import {
  IMPORT_ANALYZE_AI_JOB_NAME,
  IMPORT_ANALYZE_AI_JOB_RETENTION_SECONDS,
  importAnalyzeAfterAiJobId,
  importAnalyzeAiJobId,
  type ImportAnalyzeAiJobData,
} from './import-analyze-ai.types';
import { importAnalyzeJobId } from './import-analyze.types';

/** Who enqueues: the request's user, or the run snapshot of a job (u4-05). */
export interface ImportAiLaneActor {
  user_id: number;
  roles: string[];
  permissions: string[];
}

export type ImportAiLaneEnqueueResult =
  | { enqueued: true; job_id: string }
  | {
      enqueued: false;
      /**
       * `no_consent`: no registered acceptance (`ai_consent` NULL or only the
       * pending estimate, `hasRegisteredAiConsent`); nothing was queued.
       * `already_used`: this acceptance (`revision` + `ai_pause_seq` +
       * `accepted_at`) was already read (its job is retained as
       * completed/failed); a new reading needs a new acceptance (a new
       * `accepted_at`, or a resume that moves `ai_pause_seq`).
       */
      reason: 'not_found' | 'no_consent' | 'not_analyzing' | 'already_used';
    };

/** Outcome of queueing a resume of an `ai_quota` pause (§8.5.1). */
export type ImportAiResumeQueueResult =
  | { queued: true; job_id: string }
  | {
      queued: false;
      /**
       * `not_found`: no run in the context's store. `no_consent`: no
       * registered acceptance. `not_paused`: the deferred job needs the run
       * still in `needs_input/ai_quota` at that `ai_pause_seq`.
       * `not_analyzing`: `resume_now` queues only after its barrier moved the
       * run to `analyzing` at that `ai_pause_seq`.
       */
      reason: 'not_found' | 'no_consent' | 'not_paused' | 'not_analyzing';
    };

/**
 * Who is behind an `analyzing` run according to BullMQ (u4-08):
 * - `alive`: some job of this reading runs or will run (either lane).
 * - `fast_lane`: the only jobs are finished ones of the fast lane at this
 *   revision; the AI lane does not own the run.
 * - `finished`: a job of the AI lane for this revision existed and will never
 *   run again.
 * - `none`: no job of this reading exists.
 */
export type ImportAiLaneJobs = 'alive' | 'fast_lane' | 'finished' | 'none';

/** Row of `import_runs` the dispatcher reads. */
interface DispatchRunRow {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  status: string;
  revision: number;
  ai_consent: unknown;
  ai_pause_seq: number;
  needs_input_reason?: string | null;
}

/** States of a retained job that never runs again (BullMQ ignores an `add` with its id). */
const SPENT_JOB_STATES = new Set(['completed', 'failed']);
/** States of a job that has not started and can be removed. */
const UNSTARTED_JOB_STATES = new Set(['waiting', 'delayed', 'prioritized']);

/**
 * The ONLY way into `import-analyze-ai` (§3.2, §7.2 «Regla de
 * consentimiento»): the AI lane is enqueued only when the run, read fresh
 * from the store of the current context, has a registered acceptance
 * (`hasRegisteredAiConsent`: `accepted_by` + `accepted_at`) and is
 * `analyzing` (u4-04 moves `needs_input/ai_consent → analyzing` when it
 * records the acceptance, then calls this). Without consent it returns
 * `no_consent` and queues nothing.
 *
 * The job carries the tenant snapshot (store, organization, user, roles,
 * permissions), never client payload; the processor restores it with
 * `runIsolated`.
 */
@Injectable()
export class ImportAiLaneDispatcher {
  constructor(
    private readonly prisma: StorePrismaService,
    @InjectQueue(IMPORT_ANALYZE_AI_QUEUE) private readonly queue: Queue,
    /** Only read by {@link jobsOf}; nothing is queued here. */
    @Optional() @InjectQueue(IMPORT_ANALYZE_QUEUE) private readonly fastLane?: Queue,
  ) {}

  async enqueue(
    runId: number,
    actor?: ImportAiLaneActor,
  ): Promise<ImportAiLaneEnqueueResult> {
    const run = (await this.prisma.import_runs.findFirst({
      where: { id: runId },
      select: {
        id: true,
        public_id: true,
        store_id: true,
        organization_id: true,
        status: true,
        revision: true,
        ai_consent: true,
        ai_pause_seq: true,
      },
    })) as DispatchRunRow | null;
    if (!run) return { enqueued: false, reason: 'not_found' };
    if (!hasRegisteredAiConsent(run.ai_consent)) {
      return { enqueued: false, reason: 'no_consent' };
    }
    if (run.status !== 'analyzing') {
      return { enqueued: false, reason: 'not_analyzing' };
    }

    const who = actor ?? this.requestActor();
    const data: ImportAnalyzeAiJobData = {
      run_id: run.id,
      public_id: run.public_id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: who.user_id,
      roles: who.roles,
      permissions: who.permissions,
      request_id: importRunRequestId(run.public_id),
      revision: run.revision,
      pause_seq: run.ai_pause_seq,
      accepted_at: run.ai_consent.accepted_at,
      enqueued_at: new Date().toISOString(),
    };
    const jobId = importAnalyzeAiJobId(
      run.public_id,
      run.revision,
      run.ai_pause_seq,
      run.ai_consent.accepted_at,
    );
    // BullMQ ignores an `add` whose jobId is still retained: say so instead
    // of answering `enqueued` for a job that will never run again.
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        return { enqueued: false, reason: 'already_used' };
      }
      return { enqueued: true, job_id: jobId };
    }
    await this.queue.add(
      IMPORT_ANALYZE_AI_JOB_NAME,
      withJobOrigin(data, actor ? 'job:importador/carril-ia' : 'http:importador/ai-read', who.user_id),
      {
        jobId,
        attempts: 1,
        removeOnComplete: { age: IMPORT_ANALYZE_AI_JOB_RETENTION_SECONDS },
        removeOnFail: { age: IMPORT_ANALYZE_AI_JOB_RETENTION_SECONDS },
      },
    );
    return { enqueued: true, job_id: jobId };
  }

  /**
   * Deferred resume of the `pause_seq` pause (`resume_at_reset`,
   * `read_at_reset`, §8.5.1): one AI-lane job with id
   * `importAiResumeJobId(public_id, pause_seq)` (never «:», which BullMQ
   * rejects in custom ids) delayed until `at`. It carries `resume:
   * 'at_reset'`, so the worker passes the barrier on `pause_seq` before
   * reading. A retained job of the same id (an earlier try of this pause
   * that could not read) is replaced, so the request is never swallowed.
   */
  async scheduleResume(
    runId: number,
    pauseSeq: number,
    at: Date,
    actor?: ImportAiLaneActor,
  ): Promise<ImportAiResumeQueueResult> {
    const run = await this.readRun(runId);
    if (!run) return { queued: false, reason: 'not_found' };
    if (!hasRegisteredAiConsent(run.ai_consent)) return { queued: false, reason: 'no_consent' };
    if (
      run.status !== 'needs_input' ||
      run.needs_input_reason !== 'ai_quota' ||
      run.ai_pause_seq !== pauseSeq
    ) {
      return { queued: false, reason: 'not_paused' };
    }
    const jobId = importAiResumeJobId(run.public_id, pauseSeq);
    const data: ImportAnalyzeAiJobData = {
      ...this.jobData(run, actor ?? this.requestActor(), run.ai_consent.accepted_at),
      resume: 'at_reset',
    };
    await this.addFresh(jobId, data, Math.max(0, at.getTime() - Date.now()), actor);
    return { queued: true, job_id: jobId };
  }

  /**
   * Reading job of `resume_now` (§8.5.1): its request already moved the run
   * to `analyzing` with the barrier, so the job reads like any accepted
   * reading. Id `importAiResumeNowJobId(public_id, pause_seq)`; a retained
   * job of the same id is replaced.
   */
  async enqueueResumeNow(
    runId: number,
    pauseSeq: number,
    actor?: ImportAiLaneActor,
  ): Promise<ImportAiResumeQueueResult> {
    const run = await this.readRun(runId);
    if (!run) return { queued: false, reason: 'not_found' };
    if (!hasRegisteredAiConsent(run.ai_consent)) return { queued: false, reason: 'no_consent' };
    if (run.status !== 'analyzing' || run.ai_pause_seq !== pauseSeq) {
      return { queued: false, reason: 'not_analyzing' };
    }
    const jobId = importAiResumeNowJobId(run.public_id, pauseSeq);
    await this.addFresh(
      jobId,
      this.jobData(run, actor ?? this.requestActor(), run.ai_consent.accepted_at),
      0,
      actor,
    );
    return { queued: true, job_id: jobId };
  }

  /**
   * Reading job of «Volver a leer páginas» (u4-06, §7.6). Its acceptance is
   * the one of the `reread` batches registered with `acceptedAt`: without
   * them nothing is queued (`no_consent`), whatever `ai_consent` says.
   */
  async enqueueReread(runId: number, acceptedAt: string): Promise<ImportAiLaneEnqueueResult> {
    const run = await this.readRun(runId);
    if (!run) return { enqueued: false, reason: 'not_found' };
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id },
      select: { ai_batches: true },
    })) as { ai_batches: unknown }[];
    const registered = sources
      .flatMap((s) => (Array.isArray(s.ai_batches) ? (s.ai_batches as ImportAiBatch[]) : []))
      .some((b) => b.mode === 'reread' && b.status === 'in_flight' && b.accepted_at === acceptedAt && !!b.accepted_by);
    if (!registered) return { enqueued: false, reason: 'no_consent' };
    if (run.status !== 'analyzing') return { enqueued: false, reason: 'not_analyzing' };
    const jobId = importAnalyzeAiJobId(run.public_id, run.revision, run.ai_pause_seq, acceptedAt);
    await this.addFresh(
      jobId,
      { ...this.jobData(run, this.requestActor(), acceptedAt), reread: true },
      0,
      undefined,
      'http:importador/reread',
    );
    return { enqueued: true, job_id: jobId };
  }

  /**
   * Removes the deferred resume of that pause if it has not started
   * (`resume_now` replaces it, §8.5.1). An active one is left alone: its
   * barrier on `pause_seq` finds the run already moved and reads nothing.
   * `true` when a job was removed.
   */
  async removeResume(publicId: string, pauseSeq: number): Promise<boolean> {
    const job = await this.queue.getJob(importAiResumeJobId(publicId, pauseSeq));
    if (!job) return false;
    const state = await job.getState();
    if (!UNSTARTED_JOB_STATES.has(state)) return false;
    await job.remove();
    return true;
  }

  /**
   * Jobs behind the reading of an `analyzing` run at its current revision,
   * pause and acceptance (u4-08). Throws when BullMQ cannot be read: the
   * caller must not guess.
   */
  async jobsOf(run: {
    public_id: string;
    revision: number;
    ai_pause_seq: number;
    accepted_at: string;
  }): Promise<ImportAiLaneJobs> {
    const ai = await this.statesOf(this.queue, [
      importAnalyzeAiJobId(run.public_id, run.revision, run.ai_pause_seq, run.accepted_at),
      importAiResumeJobId(run.public_id, run.ai_pause_seq),
      importAiResumeNowJobId(run.public_id, run.ai_pause_seq),
    ]);
    const fast = this.fastLane
      ? await this.statesOf(this.fastLane, [
          importAnalyzeJobId(run.public_id, run.revision),
          importAnalyzeAfterAiJobId(run.public_id, run.revision, run.ai_pause_seq, run.accepted_at),
        ])
      : [];
    if ([...ai, ...fast].some((job) => !SPENT_JOB_STATES.has(job.state))) return 'alive';
    if (fast.length) return 'fast_lane';
    // The resume ids do not say the revision: a finished one of an earlier
    // analysis is not a job of this reading.
    return ai.some((job) => job.revision === run.revision) ? 'finished' : 'none';
  }

  /**
   * `true` while the reread accepted at `accepted_at` runs or will run, in
   * either lane (u4-06). Only its own jobs count: a scheduled resume of an old
   * pause reads nothing here. Throws when BullMQ cannot be read.
   */
  async hasLiveReread(run: {
    public_id: string;
    revision: number;
    ai_pause_seq: number;
    accepted_at: string;
  }): Promise<boolean> {
    const of = [run.public_id, run.revision, run.ai_pause_seq, run.accepted_at] as const;
    const jobs = [
      ...(await this.statesOf(this.queue, [importAnalyzeAiJobId(...of)])),
      ...(this.fastLane ? await this.statesOf(this.fastLane, [importAnalyzeAfterAiJobId(...of)]) : []),
    ];
    return jobs.some((job) => !SPENT_JOB_STATES.has(job.state));
  }

  /** `true` while the deferred resume of that pause runs or will run. */
  async hasLiveResume(publicId: string, pauseSeq: number): Promise<boolean> {
    const jobs = await this.statesOf(this.queue, [importAiResumeJobId(publicId, pauseSeq)]);
    return jobs.some((job) => !SPENT_JOB_STATES.has(job.state));
  }

  /** State and revision of the jobs that exist. */
  private async statesOf(queue: Queue, ids: string[]): Promise<{ state: string; revision: number | undefined }[]> {
    const out: { state: string; revision: number | undefined }[] = [];
    for (const id of ids) {
      const job = await queue.getJob(id);
      if (!job) continue;
      out.push({ state: await job.getState(), revision: (job.data as { revision?: number } | undefined)?.revision });
    }
    return out;
  }

  private async readRun(runId: number): Promise<DispatchRunRow | null> {
    return (await this.prisma.import_runs.findFirst({
      where: { id: runId },
      select: {
        id: true,
        public_id: true,
        store_id: true,
        organization_id: true,
        status: true,
        needs_input_reason: true,
        revision: true,
        ai_consent: true,
        ai_pause_seq: true,
      },
    })) as DispatchRunRow | null;
  }

  private jobData(
    run: DispatchRunRow,
    who: ImportAiLaneActor,
    acceptedAt: string,
  ): ImportAnalyzeAiJobData {
    return {
      run_id: run.id,
      public_id: run.public_id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: who.user_id,
      roles: who.roles,
      permissions: who.permissions,
      request_id: importRunRequestId(run.public_id),
      revision: run.revision,
      pause_seq: run.ai_pause_seq,
      accepted_at: acceptedAt,
      enqueued_at: new Date().toISOString(),
    };
  }

  /** `add` that replaces a retained (completed / failed) job of the same id. */
  private async addFresh(
    jobId: string,
    data: ImportAnalyzeAiJobData,
    delay: number,
    actor: ImportAiLaneActor | undefined,
    requestOrigin = 'http:importador/ai-resume',
  ): Promise<void> {
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (!SPENT_JOB_STATES.has(state)) return;
      await existing.remove();
    }
    await this.queue.add(
      IMPORT_ANALYZE_AI_JOB_NAME,
      withJobOrigin(data, actor ? 'job:importador/carril-ia' : requestOrigin, data.user_id),
      {
        jobId,
        ...(delay > 0 ? { delay } : {}),
        attempts: 1,
        removeOnComplete: { age: IMPORT_ANALYZE_AI_JOB_RETENTION_SECONDS },
        removeOnFail: { age: IMPORT_ANALYZE_AI_JOB_RETENTION_SECONDS },
      },
    );
  }

  private requestActor(): ImportAiLaneActor {
    // Only the async context: never the static fallback of `run`.
    const ctx = RequestContextService.asyncLocalStorage.getStore();
    if (ctx?.user_id == null) {
      throw new Error('ImportAiLaneDispatcher.enqueue sin usuario en el contexto');
    }
    return {
      user_id: ctx.user_id,
      roles: ctx.roles ?? [],
      permissions: ctx.permissions ?? [],
    };
  }
}
