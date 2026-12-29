/* eslint-disable @typescript-eslint/no-explicit-any */
import { DelayedError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { closeTwoStoreHarness, describeTwoStores, withTwoStores } from '../../../../../test/imports/two-store.harness';
import { JOB, makeEnv, setupRun, skus, widgetHandler, type Env } from '../runs/import-run.pg-fixtures-spec';
import { ImportRunOutcomesService } from '../runs/import-run-outcomes.service';
import { IMPORT_ARCHIVE_MAX_UNREADABLE } from '../archive/import-archive.repository';
import { ImportApplyProcessor } from './import-apply.processor';
import { ImportApplyReconciler, importArchiveBackoffSeconds } from './import-apply.reconciler';
import { ImportApplyRepository } from './import-apply.repository';
import {
  BullImportArchiveQueue,
  IMPORT_ARCHIVE_JOB_NAME,
  IMPORT_ARCHIVE_SLICE_MS,
  IMPORT_ARCHIVE_YIELD_MS,
  ImportArchiveQueue,
  importArchiveGuardKey,
  importArchiveJobId,
  importArchiveTriesKey,
  readArchiveTries,
} from './import-archive-job';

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
  readonly deaths = new Map<number, number>();
  live = false;
  async enqueue(run: { id: number }, deaths = 0): Promise<boolean> {
    if (this.live) return false;
    this.asked.push(run.id);
    this.deaths.set(run.id, deaths);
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
    // BullMQ takes the loads, without a priority, first.
    expect(options).toMatchObject({ jobId: importArchiveJobId(RUN.public_id), attempts: 1, priority: 10 });
    expect(data).not.toHaveProperty('deaths');
    await archives.enqueue(RUN, 2);
    expect((queue.add.mock.calls[1] as any[])[1]).toMatchObject({ deaths: 2 });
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

  it('uno a la vez en cada worker: el segundo vuelve a la cola sin leer nada y corre cuando el primero termina', async () => {
    const { processor, seen, job } = worker('complete');
    const archives = (processor as any).archives;
    let end!: (outcome: string) => void;
    archives.execute.mockImplementationOnce(() => new Promise((resolve) => (end = resolve)));
    const first = processor.process(job as any, 't');
    const other = { ...job, updateData: jest.fn(async () => undefined), moveToDelayed: jest.fn(async () => undefined) };
    const before = Date.now();
    await expect(processor.process(other as any, 't')).rejects.toBeInstanceOf(DelayedError);
    expect(archives.execute).toHaveBeenCalledTimes(1);
    const [until] = other.moveToDelayed.mock.calls[0] as any[];
    expect(until - before).toBeGreaterThanOrEqual(IMPORT_ARCHIVE_YIELD_MS);
    end('complete');
    await first;
    await expect(processor.process(other as any, 't')).resolves.toEqual({ outcome: 'complete' });
    expect(seen).toHaveLength(1);
  });

  it('suelta su puesto a los 5 minutos, y también si falla', async () => {
    const { processor, seen, job } = worker('complete');
    const archives = (processor as any).archives;
    archives.execute.mockImplementationOnce(async () => {
      throw new Error('database down');
    });
    await expect(processor.process(job as any, 't')).rejects.toThrow('database down');
    const now = jest.spyOn(Date, 'now');
    const start = 1_800_000_000_000;
    now.mockReturnValue(start);
    archives.execute.mockImplementationOnce(async (_ref: unknown, stop: () => boolean) => {
      seen.push(stop());
      now.mockReturnValue(start + IMPORT_ARCHIVE_SLICE_MS);
      seen.push(stop());
      return 'complete';
    });
    await processor.process(job as any, 't');
    now.mockRestore();
    expect(seen).toEqual([false, true]);
  });

  it('las entregas que murieron llegan al escritor; al soltar su puesto la cuenta empieza de nuevo', async () => {
    const { processor, job } = worker('chained');
    const dead = { ...job, data: { ...job.data, deaths: 3 } };
    await expect(processor.process(dead as any, 't')).rejects.toBeInstanceOf(DelayedError);
    expect((processor as any).archives.execute.mock.calls[0][2]).toBe(3);
    expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({ deaths: 0 }));
  });

  it('el que solo esperó su turno conserva la cuenta de las que murieron', async () => {
    const { processor, job } = worker('complete');
    let end!: (outcome: string) => void;
    (processor as any).archives.execute.mockImplementationOnce(() => new Promise((resolve) => (end = resolve)));
    const first = processor.process(job as any, 't');
    const dead = { ...job, data: { ...job.data, deaths: 2 }, updateData: jest.fn(async (_data: any) => undefined) };
    await expect(processor.process(dead as any, 't')).rejects.toBeInstanceOf(DelayedError);
    expect(dead.updateData.mock.calls[0][0]).toMatchObject({ kind: 'chain', deaths: 2 });
    end('complete');
    await first;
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
      const waits = [importArchiveGuardKey(run.public_id), importArchiveTriesKey(run.public_id)];
      for (const key of waits) await env.redis.set(key, '9', 'EX', 600);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(queue.asked).toEqual([run.id]);
      const row = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: h.a.store_id } });
      expect([row.status, row.archive_status]).toEqual(['completed', 'pending']);
      // Other results: what failed before does not make them wait.
      expect(await Promise.all(waits.map((key) => env.redis.get(key)))).toEqual([null, null]);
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

      expect([pending, writing, failed].map((id) => queue.deaths.get(id))).toEqual([0, 1, 0]);

      // The one that failed and the one whose worker died wait; the pending one is asked again until its job lives.
      queue.asked.length = 0;
      await reconciler.reconcile(new Date());
      expect(mine()).toEqual([pending]);

      // After the wait, the one that died again counts one more.
      const { public_id } = await h.tx.import_runs.findFirstOrThrow({ where: { id: writing, store_id: h.b.store_id } });
      await env.redis.del(importArchiveGuardKey(public_id));
      queue.asked.length = 0;
      queue.live = true;
      await reconciler.reconcile(new Date());
      // Its job lives: nothing died, nothing is counted nor waits.
      expect(await env.redis.get(importArchiveTriesKey(public_id))).toBe('1:1');
      expect(await env.redis.get(importArchiveGuardKey(public_id))).toBeNull();
      queue.live = false;
      await reconciler.reconcile(new Date());
      expect(mine()).toEqual([pending, writing]);
      expect(queue.deaths.get(writing)).toBe(2);
      queue.live = true;
      expect((await reconciler.reconcile(new Date())).archives).toBe(0);
    });
  });

  it('las fallas normales no cuentan como cortes: «se cortó N veces seguidas» solo cuenta los seguidos (u6-36)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { queue, reconciler } = withQueue(env);
      const { id, public_id } = await h.createRun(h.a, { archive_status: 'failed' });
      const deaths: unknown[] = [];
      for (const archive_status of ['failed', 'failed', 'failed', 'writing', 'writing', 'failed', 'writing']) {
        await h.tx.import_runs.updateMany({ where: { id, store_id: h.a.store_id }, data: { archive_status } });
        await env.redis.del(importArchiveGuardKey(public_id));
        await reconciler.reconcile(new Date());
        deaths.push(queue.deaths.get(id));
      }
      expect(deaths).toEqual([0, 0, 0, 1, 2, 0, 1]);
      // They all make the next one wait longer.
      expect(readArchiveTries(await env.redis.get(importArchiveTriesKey(public_id)))).toEqual({ tries: 7, cuts: 1 });
    });
  });

  it('un original ilegible deja de pedirse en el tope, también sin su cuenta en Redis, y se pide de nuevo si la importación cambia (u6-36)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { queue, reconciler } = withQueue(env);
      const run = await h.createRun(h.a, { archive_status: 'failed' });
      const mine = { store_id: h.a.store_id, run_id: run.id };
      const { id: source_id } = await h.tx.import_sources.findFirstOrThrow({ where: mine });
      const { id } = await h.tx.import_archives.create({
        data: { ...mine, organization_id: h.a.organization_id, source_id, table_key: 'original', kind: 'document', name: 'x', status: 'failed', row_count: IMPORT_ARCHIVE_MAX_UNREADABLE - 1 },
      });
      const asks = async () => {
        await env.redis.del(importArchiveGuardKey(run.public_id));
        await env.redis.del(importArchiveTriesKey(run.public_id));
        queue.asked.length = 0;
        await reconciler.reconcile(new Date());
        return queue.asked.includes(run.id);
      };
      expect(await asks()).toBe(true);
      await h.tx.import_archives.updateMany({ where: { id, store_id: h.a.store_id }, data: { row_count: IMPORT_ARCHIVE_MAX_UNREADABLE } });
      expect(await asks()).toBe(false);
      // Its owner deletes it: one more turn closes the archive, there is nothing left to read.
      const deletes = (archive_deleted_at: Date | null) =>
        h.tx.import_sources.updateMany({ where: { id: source_id, store_id: h.a.store_id }, data: { archive_deleted_at } });
      await deletes(new Date());
      expect(await asks()).toBe(true);
      await deletes(null);
      expect(await asks()).toBe(false);
      await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: h.a.store_id }, data: { archive_status: 'pending' } });
      expect(await asks()).toBe(true);
    });
  });
});
