import { Injectable, Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { importRunRequestId } from '../contracts/imports-contract';
import { tenantWhere } from '../common/import-tenant-sql';
import {
  ImportApplyLauncher,
  type ImportApplyLaunchKind,
} from '../staging/import-apply-launcher';
import { ImportApplyQueuePort, ImportApplyTransactions } from './import-apply.ports';
import { ImportApplyRepository } from './import-apply.repository';
import {
  IMPORT_APPLY_JOB_DEADLINE_MS,
  importApplyDeadline,
  importApplyJobId,
  type ImportApplyJobData,
} from './import-apply.types';

/**
 * Binds the seam of u2-04 (`ImportApplyLauncher`) to the load queue: once a
 * run is `queued` («Importar», «Continuar», or an approval granted), it
 * becomes owned by ONE job (`apply_job_id`, the entrance barrier of §3.2) and
 * that job is enqueued in `import-apply`. The same write drops the
 * cancellation asked during an earlier load. The tenant snapshot travels in the
 * job; the worker re-reads the permissions anyway (§5.5).
 */
@Injectable()
export class ImportApplyQueueLauncher extends ImportApplyLauncher {
  private readonly logger = new Logger(ImportApplyQueueLauncher.name);

  constructor(
    private readonly tx: ImportApplyTransactions,
    private readonly queue: ImportApplyQueuePort,
    private readonly repo: ImportApplyRepository,
  ) {
    super();
  }

  async launch(
    run: { id: number; public_id: string; confirmed_revision: number | null },
    kind: ImportApplyLaunchKind,
  ): Promise<void> {
    const ctx = RequestContextService.getContext();
    const db = this.tx.base();
    const row = await db.import_runs.findFirst({
      where: { id: run.id, public_id: run.public_id, ...(ctx?.store_id != null ? { store_id: ctx.store_id } : {}) },
      select: { id: true, store_id: true, organization_id: true, user_id: true, completed_at: true, error_detail: true },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);

    const jobId = importApplyJobId(run.public_id, kind === 'confirm' ? 'confirm' : 'continue');
    const owned = await db.import_runs.updateMany({
      where: tenantWhere({ store_id: row.store_id }, { id: row.id, status: 'queued' }),
      // Every way back to the queue goes through here: a «Cancelar» of an
      // earlier load is spent, or the runner would stop this one before its
      // first page. One asked from now on moves the `queued` run itself, or
      // marks it again once it is `applying`.
      data: { apply_job_id: jobId, cancel_requested_at: null },
    });
    if (owned.count === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);

    // The author's snapshot only when the request IS the author (the
    // reconciler or another actor relaunches with an empty one).
    const own = ctx?.user_id === row.user_id;
    const data: ImportApplyJobData = {
      run_id: row.id,
      public_id: run.public_id,
      store_id: row.store_id,
      organization_id: row.organization_id,
      user_id: row.user_id,
      roles: own ? [...(ctx?.roles ?? [])] : [],
      permissions: own ? [...(ctx?.permissions ?? [])] : [],
      request_id: importRunRequestId(run.public_id),
      kind: kind === 'confirm' ? 'confirm' : 'continue',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
      deadline_at: importApplyDeadline(Date.now(), IMPORT_APPLY_JOB_DEADLINE_MS),
    };
    try {
      await this.queue.enqueue(data, jobId, `http:importador/${data.kind}`);
    } catch (error) {
      this.logger.error(`[ImportApply] run=${run.public_id} could not be enqueued: ${(error as Error)?.message ?? error}`);
      // Never a `queued` run without a job: back to where it came from.
      const from = { status: 'queued' as const, job_id: jobId };
      const back = {
        id: row.id,
        store_id: row.store_id,
        completed_at: row.completed_at,
        error_detail: null,
      };
      const now = new Date();
      if (!(await this.repo.moveRun(db, back, from, { status: 'ready' }, now))) {
        await this.repo.moveRun(db, back, from, { status: 'partial' }, now);
      }
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    }
  }
}
