/* eslint-disable @typescript-eslint/no-explicit-any */
import { DelayedError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { closeTwoStoreHarness, describeTwoStores, withTwoStores } from '../../../../../test/imports/two-store.harness';
import { JOB, makeEnv, setupRun, skus, widgetHandler, type Env } from '../runs/import-run.pg-fixtures-spec';
import { ImportRunOutcomesService } from '../runs/import-run-outcomes.service';
import { ImportApplyProcessor } from './import-apply.processor';
import { ImportApplyReconciler, importArchiveBackoffSeconds } from './import-apply.reconciler';
import { ImportApplyRepository } from './import-apply.repository';
import { BullImportArchiveQueue, IMPORT_ARCHIVE_JOB_NAME, ImportArchiveQueue, importArchiveJobId } from './import-archive-job';

/**
 * u6-02 · el trabajo que escribe el archivo histórico (odd/tasks/
 * importador-universal.md §18.2; D21, S25).
 *
 * Como dueño que acaba de cargar su libro, quiero que el archivo se escriba
 * solo detrás de la carga y se vuelva a intentar si algo falla, sin que la
 * carga deje de decir «Completada».
 */

const RUN = { id: 7, public_id: '11111111-1111-4111-8111-111111111111', store_id: 1, organization_id: 2, user_id: 3 };

/** The jobs asked for, in order. */
class RecordedQueue extends ImportArchiveQueue {
  readonly asked: number[] = [];
  live = false;
  async enqueue(run: { id: number }): Promise<boolean> {
    if (this.live) return false;
    this.asked.push(run.id);
    return true;
  }
}

describe('Trabajo del archivo histórico (u6-02)', () => {
  const queueWith = (state: string | null) => {
    const earlier = state === null ? undefined : { getState: async () => state, remove: jest.fn(async () => undefined) };
    const queue = { getJob: jest.fn(async () => earlier), add: jest.fn(async () => undefined) };
    return { queue, earlier, archives: new BullImportArchiveQueue(queue as any) };
  };

  it('uno por importación, con la tienda de la importación', async () => {
    const { queue, archives } = queueWith(null);
    expect(await archives.enqueue(RUN)).toBe(true);
    const [name, data, options] = queue.add.mock.calls[0] as any[];
    expect(name).toBe(IMPORT_ARCHIVE_JOB_NAME);
    expect(data).toMatchObject({ run_id: 7, store_id: 1, organization_id: 2, user_id: 3, permissions: [] });
    expect(options).toMatchObject({ jobId: importArchiveJobId(RUN.public_id), attempts: 1 });
  });

  it.each(['waiting', 'delayed', 'active'])('%s: no se pide otra vez', async (state) => {
    const { queue, archives } = queueWith(state);
    expect(await archives.enqueue(RUN)).toBe(false);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it.each(['failed', 'completed'])('uno %s se quita y se pide de nuevo', async (state) => {
    const { queue, earlier, archives } = queueWith(state);
    expect(await archives.enqueue(RUN)).toBe(true);
    expect(earlier!.remove).toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  function worker(outcome: string, signals = { shutdownRequested: () => false }) {
    const runner = { execute: jest.fn() };
    const seen: any[] = [];
    const archives = {
      execute: jest.fn(async (ref: unknown, stop: () => boolean) => {
        seen.push([ref, RequestContextService.getStoreId(), stop()]);
        return outcome;
      }),
    };
    const job = {
      id: importArchiveJobId(RUN.public_id),
      name: IMPORT_ARCHIVE_JOB_NAME,
      data: { run_id: 7, public_id: RUN.public_id, store_id: 1, organization_id: 2, user_id: 3, roles: [], permissions: [], request_id: 'x' },
      updateData: jest.fn(async () => undefined),
      moveToDelayed: jest.fn(async () => undefined),
    };
    return { processor: new ImportApplyProcessor(runner as any, undefined, archives as any, signals as any), runner, seen, job };
  }

  it('el worker lo da al escritor con la tienda del trabajo, no a la carga', async () => {
    const { processor, runner, seen, job } = worker('complete');
    await expect(processor.process(job as any, 't')).resolves.toEqual({ outcome: 'complete' });
    expect(seen).toEqual([[{ id: 7, store_id: 1 }, 1, false]]);
    expect(runner.execute).not.toHaveBeenCalled();
  });

  it('en un despliegue para entre trozos y el mismo trabajo vuelve a la cola', async () => {
    const { processor, seen, job } = worker('chained', { shutdownRequested: () => true });
    await expect(processor.process(job as any, 't')).rejects.toBeInstanceOf(DelayedError);
    expect(seen[0][2]).toBe(true);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
  });

  it('las esperas crecen hasta 6 horas', () => {
    expect([0, 1, 2, 3, 20].map(importArchiveBackoffSeconds)).toEqual([120, 360, 1080, 3240, 21_600]);
  });
});

describeTwoStores('Pedir el archivo histórico · Postgres (u6-02)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  /** The outcomes hook and the reconciler of `env` with a queue that records. */
  function withQueue(env: Env) {
    const queue = new RecordedQueue();
    const prisma = { withoutScope: () => env.h.tx };
    const hooks = new ImportRunOutcomesService(prisma as any, { notify: async () => [] } as any, { emit: () => true } as any, env.redis as any, undefined, queue);
    const repo = new ImportApplyRepository(hooks);
    const reconciler = new ImportApplyReconciler((env.reconciler as any).tx, repo, env.locks, env.probe, env.redis as any, env.registry, env.launcher as any, queue);
    return { queue, repo, reconciler };
  }

  it('al terminar la carga queda pendiente y se pide; una sin cargar no lo pide', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { queue, repo } = withQueue(env);
      (env.runner as any).repo = repo;
      const { run, job } = await setupRun(h, h.a, skus('W', 3));
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(queue.asked).toEqual([run.id]);
      const row = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: h.a.store_id } });
      expect([row.status, row.archive_status]).toEqual(['completed', 'pending']);
    });
  });

  it('el reconciliador vuelve a pedir lo pendiente, lo cortado y lo que falló, este con espera; nunca lo completo ni lo anterior a esta versión', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { queue, reconciler } = withQueue(env);
      const of = async (archive_status: string | null, store = h.a) => (await h.createRun(store, { archive_status })).id;
      const pending = await of('pending');
      const writing = await of('writing', h.b);
      const failed = await of('failed');
      const never = [await of('complete'), await of(null)];
      // Only the runs of this case: the base may have others due.
      const mine = () => queue.asked.filter((id) => [pending, writing, failed, ...never].includes(id)).sort((a, b) => a - b);

      expect((await reconciler.reconcile(new Date())).archives).toBe(queue.asked.length);
      expect(mine()).toEqual([pending, writing, failed]);

      // The one that failed waits; the others are asked again until their job lives.
      queue.asked.length = 0;
      await reconciler.reconcile(new Date());
      expect(mine()).toEqual([pending, writing]);
      queue.live = true;
      expect((await reconciler.reconcile(new Date())).archives).toBe(0);
    });
  });
});
