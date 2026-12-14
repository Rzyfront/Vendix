import { Injectable, Optional } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  checkImportRunTransition,
  type ImportAiEstimate,
  type ImportRunFailureCode,
  type ImportRunPosition,
  type StageProgress,
} from '../contracts/imports-contract';
import type { ImportAiPendingConsent } from './ai-consent';
import type { ImportAnalysisResult } from './import-analysis-pipeline';
import { ImportRunTransitionHooks } from '../runs/import-run-hooks';

/** Lane recorded on `import_runs.lane` (§4.6). */
export type ImportAnalysisLane = 'fast' | 'ai';

/**
 * The run a job analyzed, at the revision the job carried. Every exit write
 * is guarded by both: a job of a superseded revision (re-analysis after
 * «Agregar archivo», u2-04) can never close or fail the newer analysis.
 */
export interface ImportAnalysisTarget {
  id: number;
  revision: number;
  /** Store of the run; defaults to the job's tenant context. */
  store_id?: number;
}

/**
 * Exit writes of the analysis lanes. `ImportRunsService.transition` only
 * moves `status`; leaving `analyzing` also needs `needs_input_reason`,
 * `lane`, the pending AI estimate or `failure_code` in the SAME
 * compare-and-set, so
 * a reader never sees `needs_input` without its reason or `failed` without
 * its code (§13.2). Every edge is checked against the one table of the
 * contract (`checkImportRunTransition`) before writing.
 *
 * Scoping: `StorePrismaService` adds the `store_id` of the job's isolated
 * context, so a write can never reach a run of another store.
 */
@Injectable()
export class ImportAnalysisRunWriter {
  constructor(
    private readonly prisma: StorePrismaService,
    /** u2-07: «lista para revisar» and `import.run.finished` after a won move. */
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
  ) {}

  private async moved(
    target: ImportAnalysisTarget,
    from: ImportRunPosition,
    to: ImportRunPosition,
  ): Promise<void> {
    const storeId = target.store_id ?? RequestContextService.getContext()?.store_id;
    if (!this.hooks || storeId == null) return;
    await this.hooks.afterMove({ run_id: target.id, store_id: storeId, from, to, sets_completion: false });
  }

  /**
   * `analyzing → ready | needs_input(<reason>)`. `true` only if THIS call
   * moved the run; `false` when it already left `analyzing` (cancelled) or
   * moved to another revision.
   *
   * AI estimate (§7.2 E2e, §8.3): entering `needs_input/ai_consent` with
   * `replace_consent` (the caller decided the stored value is replaceable: a
   * pending estimate or an acceptance of an earlier analysis), `ai_consent`
   * becomes `{ estimate: pending_estimate }` — never an acceptance
   * (`accepted_by`/`accepted_at` are u4-04's) — or NULL «sin estimado», so
   * an old acceptance never covers what a re-analysis found. The write is a
   * compare-and-set on the `observed` value: if `ai_consent` changed since
   * the job read it (an acceptance arrived), it is kept and the run moves
   * alone. Without `replace_consent`, `ai_consent` is not touched.
   * `import_runs.ai_estimate` is the classifier's K estimate (§4.6,
   * `classifier_estimate`) and is never written by the analysis lanes.
   */
  async finish(
    target: ImportAnalysisTarget,
    result: ImportAnalysisResult,
    extra: {
      lane: ImportAnalysisLane;
      pending_estimate?: ImportAiEstimate | null;
      replace_consent?: { observed: unknown };
    },
  ): Promise<boolean> {
    const reason =
      result.status === 'needs_input' ? result.needs_input_reason : null;
    this.assertEdge(
      { status: 'analyzing' },
      { status: result.status, needs_input_reason: reason },
    );
    const pending = extra.pending_estimate
      ? ({ estimate: extra.pending_estimate } satisfies ImportAiPendingConsent)
      : null;
    const observed = extra.replace_consent?.observed ?? null;
    const writeConsent =
      reason === 'ai_consent' &&
      extra.replace_consent !== undefined &&
      // NULL → NULL changes nothing.
      (pending !== null || observed !== null);
    const data: Prisma.import_runsUpdateManyMutationInput = {
      status: result.status,
      needs_input_reason: reason,
      stage_progress: result.stage_progress as unknown as Prisma.InputJsonValue,
      lane: extra.lane,
      ...(result.error_detail && {
        error_detail: result.error_detail as Prisma.InputJsonValue,
      }),
    };
    if (writeConsent) {
      const withConsent = await this.prisma.import_runs.updateMany({
        where: {
          id: target.id,
          revision: target.revision,
          status: 'analyzing',
          ai_consent:
            observed === null
              ? { equals: Prisma.DbNull }
              : { equals: observed as Prisma.InputJsonValue },
        },
        data: {
          ...data,
          ai_consent: pending
            ? (pending as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
        },
      });
      if ((withConsent?.count ?? 0) > 0) {
        await this.moved(target, { status: 'analyzing' }, { status: result.status, needs_input_reason: reason });
        return true;
      }
      // `ai_consent` changed since the job read it: keep it, move the run alone.
    }
    const updated = await this.prisma.import_runs.updateMany({
      where: { id: target.id, revision: target.revision, status: 'analyzing' },
      data,
    });
    if ((updated?.count ?? 0) === 0) return false;
    await this.moved(target, { status: 'analyzing' }, { status: result.status, needs_input_reason: reason });
    return true;
  }

  /**
   * Progress of a running analysis, only while the run is still `analyzing`
   * at the job's revision: a reader of a superseded revision never writes
   * over the newer analysis. `false` = cancelled or superseded.
   */
  async saveStageProgress(
    target: ImportAnalysisTarget,
    stageProgress: StageProgress[],
  ): Promise<boolean> {
    const updated = await this.prisma.import_runs.updateMany({
      where: { id: target.id, revision: target.revision, status: 'analyzing' },
      data: { stage_progress: stageProgress as unknown as Prisma.InputJsonValue },
    });
    return (updated?.count ?? 0) > 0;
  }

  /** `uploaded | analyzing → failed` with its closed `failure_code`. */
  async fail(
    target: ImportAnalysisTarget,
    failureCode: ImportRunFailureCode,
    stageProgress: StageProgress[],
  ): Promise<boolean> {
    for (const from of ['uploaded', 'analyzing'] as const) {
      this.assertEdge(
        { status: from },
        { status: 'failed' },
        failureCode,
      );
    }
    const updated = await this.prisma.import_runs.updateMany({
      where: {
        id: target.id,
        revision: target.revision,
        status: { in: ['uploaded', 'analyzing'] },
      },
      data: {
        status: 'failed',
        needs_input_reason: null,
        failure_code: failureCode,
        stage_progress: stageProgress as unknown as Prisma.InputJsonValue,
      },
    });
    if ((updated?.count ?? 0) === 0) return false;
    await this.moved(target, { status: 'analyzing' }, { status: 'failed' });
    return true;
  }

  private assertEdge(
    from: ImportRunPosition,
    to: ImportRunPosition,
    failureCode?: ImportRunFailureCode,
  ): void {
    const check = checkImportRunTransition(from, to, {
      pages_done: 0,
      completed_at: null,
      failure_code: failureCode ?? null,
    });
    if (!check.ok) {
      // A programming error (an edge outside §13.2), never user input.
      throw new Error(
        `Transición de análisis fuera del contrato: ${from.status} → ${to.status}/${to.needs_input_reason ?? '-'} (${check.rejection})`,
      );
    }
  }
}
