import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { withJobOrigin } from '@common/queue/job-origin';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  importRunRequestId,
} from '../contracts/imports-contract';
import { hasRegisteredAiConsent } from './ai-consent';
import {
  IMPORT_ANALYZE_AI_JOB_NAME,
  IMPORT_ANALYZE_AI_JOB_RETENTION_SECONDS,
  importAnalyzeAiJobId,
  type ImportAnalyzeAiJobData,
} from './import-analyze-ai.types';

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
}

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
