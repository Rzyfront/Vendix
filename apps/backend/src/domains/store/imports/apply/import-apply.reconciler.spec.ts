/* eslint-disable @typescript-eslint/no-explicit-any */
import { WORKER_METADATA } from '@nestjs/bullmq/dist/bull.constants';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
} from '../../../../../test/imports/two-store.harness';
import { bulkJobLockKey } from '../../bulk-uploads/bulk-upload-job.types';
import { importApplyLockKey, importCancelKey, importLockValue } from '../contracts/imports-contract';
import { IMPORT_LIMITS, importUndoUntil } from '../contracts/import-decisions';
import {
  JOB,
  continueRun,
  count,
  makeEnv,
  runRow,
  setupRun,
  skus,
  widgetHandler,
  type Env,
} from '../runs/import-run.pg-fixtures-spec';
import { ImportApplyProcessor } from './import-apply.processor';
import { IMPORT_RUN_INTERRUPTED } from './import-apply.reconciler';

/**
 * u2-07 · reconciler of the load and resumption (odd/tasks/
 * importador-universal.md §13.2, §13.4; S6, S12, S18).
 *
 * Como dueño de una tienda que cargaba una importación cuando el servidor se
 * cayó, quiero que la importación quede «Interrumpida» (o vuelva a «Lista
 * para cargar» si no alcanzó a escribir nada) y que «Continuar» termine sin
 * duplicar, para no perder ni repetir lo cargado ni quedarme bloqueado con
 * las cargas con plantilla.
 *
 * Pasos en pantalla: confirmar una importación de productos → el worker
 * muere a mitad → al minuto la importación dice «Interrumpida» con
 * «Continuar» y «Deshacer» → el modal viejo de carga de productos ya no
 * responde «hay una carga activa» → «Continuar» termina con cada producto
 * una sola vez.
 *
 * The worker death is the real crash state: the runner stops after a page
 * with SIGTERM (`chained`: run `applying`, locks held, cursor saved) and the
 * chained job never comes back — exactly what `docker rm -f` leaves.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

const MINUTE = 60_000;

const lockKeys = (env: Env, storeId: number) =>
  env.locks.keysFor([{ store_id: storeId, targets: ['products'] }]);

describe('import-apply · jobs estancados (§3.2)', () => {
  it('maxStalledCount: 0: un job estancado nunca se re-entrega', () => {
    expect(Reflect.getMetadata(WORKER_METADATA, ImportApplyProcessor)).toMatchObject({ maxStalledCount: 0 });
  });
});

describeTwoStores('ImportApplyReconciler · Postgres (u2-07)', () => {
  afterAll(() => closeTwoStoreHarness());

  it('worker muerto con páginas aplicadas → partial (interrupted) en la misma pasada, llaves libres; «Continuar» termina sin duplicar', async () => {
    await withTwoStores(async (h) => {
      let pages = 0;
      let envRef: Env | null = null;
      const env = await makeEnv(h, [
        widgetHandler('products', {
          onPage: () => {
            pages += 1;
            if (pages === 1 && envRef) envRef.signals.shutdown = true;
          },
        }),
      ]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, skus('K', 230));
      expect(await env.runner.execute(job, JOB)).toBe('chained');
      env.signals.shutdown = false;
      expect((await runRow(h, run.id)).status).toBe('applying');
      expect(await env.redis.get(bulkJobLockKey(h.a.store_id, 'products'))).toBe(importLockValue(run.public_id));

      // The job is gone (worker killed): dead at once, whatever the heartbeat says.
      const summary = await env.reconciler.reconcile(new Date(env.clock.now()));
      expect(summary).toMatchObject({ interrupted: 1, back_to_ready: 0 });
      const row = await runRow(h, run.id);
      expect(row.status).toBe('partial');
      expect(row.error_detail).toMatchObject({ code: IMPORT_RUN_INTERRUPTED });
      expect(row.completed_at).not.toBeNull();
      expect(new Date(row.undo_until).getTime()).toBe(importUndoUntil(row.completed_at).getTime());
      for (const key of lockKeys(env, h.a.store_id)) expect(await env.redis.get(key)).toBeNull();
      // The legacy upload modal no longer answers 409.
      expect(await env.legacy.acquire(h.a.store_id, 'products', 77)).toEqual({ acquired: true });
      await env.legacy.release(h.a.store_id, 'products', 77);
      // The bell of the author, once; the finished event, once.
      expect(env.notified.filter((n) => n.type === 'import_completed')).toEqual([
        expect.objectContaining({ user_ids: [h.a.user_id], store_id: h.a.store_id }),
      ]);
      expect(env.finished).toEqual([expect.objectContaining({ run_id: run.id, status: 'partial', applied_rows: 100 })]);

      // «Continuar» resumes from apply_cursor with a new job.
      await continueRun(h, run.id, 'import-apply-u207-r1');
      expect(await env.runner.execute({ ...job, kind: 'continue' }, 'import-apply-u207-r1')).toBe('completed');
      const done = await runRow(h, run.id);
      expect(done.status).toBe('completed');
      expect(new Date(done.completed_at).getTime()).toBe(new Date(row.completed_at).getTime());
      expect(await count(h, `spec_widgets WHERE sku LIKE 'K-%'`)).toBe(230);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(230);
      expect(
        await count(h, `(SELECT entity_id FROM import_run_items WHERE run_id = $1 GROUP BY entity_id HAVING count(*) > 1) d`, run.id),
      ).toBe(0);
      // A continuation never emits the finished event again.
      expect(env.finished).toHaveLength(1);
      expect(env.notified.filter((n) => n.type === 'import_completed')).toHaveLength(2);
    });
  });

  it('reloj simulado: el worker cae en el minuto 2 → antes del minuto 8 el run está partial y la llave de productos no existe', async () => {
    await withTwoStores(async (h) => {
      let pages = 0;
      let envRef: Env | null = null;
      const env = await makeEnv(h, [
        widgetHandler('products', {
          onPage: () => {
            pages += 1;
            envRef?.clock.advance(MINUTE);
            if (pages === 2 && envRef) envRef.signals.shutdown = true;
          },
        }),
      ]);
      envRef = env;
      const start = env.clock.now();
      const { run, job } = await setupRun(h, h.a, skus('M', 450));
      expect(await env.runner.execute(job, JOB)).toBe('chained');
      // The process died while BullMQ still shows the job `active`: only the
      // heartbeat (every 30 s, last one at minute 2) tells it is dead.
      env.probe.states.set(JOB, 'active');
      let freedAt: number | null = null;
      for (let minute = 2; minute <= 8; minute++) {
        const now = start + minute * MINUTE;
        await env.reconciler.reconcile(new Date(now));
        if ((await runRow(h, run.id)).status === 'partial') {
          freedAt = minute;
          break;
        }
      }
      expect(freedAt).not.toBeNull();
      expect(freedAt as number).toBeLessThan(8);
      expect(await env.redis.get(bulkJobLockKey(h.a.store_id, 'products'))).toBeNull();
      expect(await env.redis.get(importApplyLockKey(h.a.store_id))).toBeNull();
      // A legacy products job starts.
      expect(await env.legacy.acquire(h.a.store_id, 'products', 99)).toEqual({ acquired: true });
    });
  });

  it('un job vivo (latido fresco y activo en BullMQ) no se toca', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      const env = await makeEnv(h, [
        widgetHandler('products', { onPage: () => void (envRef && (envRef.signals.shutdown = true)) }),
      ]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, skus('L', 150));
      expect(await env.runner.execute(job, JOB)).toBe('chained');
      env.probe.states.set(JOB, 'delayed');
      expect(await env.reconciler.reconcile(new Date(env.clock.now() + 30_000))).toMatchObject({ interrupted: 0, back_to_ready: 0 });
      expect((await runRow(h, run.id)).status).toBe('applying');
      expect(await env.redis.get(bulkJobLockKey(h.a.store_id, 'products'))).toBe(importLockValue(run.public_id));
    });
  });

  it('worker muerto antes de la primera página → ready sin undo_until ni completed_at, fuente stored, llaves libres; se puede cargar otra vez', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run, source, job } = await setupRun(h, h.a, skus('R', 3), {
        status: 'applying',
        heartbeat_at: new Date(env.clock.now()),
      });
      const keys = lockKeys(env, h.a.store_id);
      expect((await env.locks.acquireAll(run.public_id, keys)).acquired).toBe(true);

      await env.reconciler.reconcile(new Date(env.clock.now() + 3 * MINUTE));
      const row = await runRow(h, run.id);
      expect(row).toMatchObject({ status: 'ready', completed_at: null, undo_until: null, failure_code: null });
      const [src] = await h.tx.$queryRawUnsafe<any[]>('SELECT storage_status FROM import_sources WHERE id = $1', source);
      expect(src.storage_status).toBe('stored');
      for (const key of keys) expect(await env.redis.get(key)).toBeNull();
      expect(await env.legacy.acquire(h.a.store_id, 'products', 5)).toEqual({ acquired: true });
      await env.legacy.release(h.a.store_id, 'products', 5);
      // Not a load end: no bell, no finished event (the run can load again).
      expect(env.notified).toHaveLength(0);
      expect(env.finished).toHaveLength(0);

      // «Importar» again (ready → queued) loads everything once.
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'queued', apply_job_id = $2 WHERE id = $1`, run.id, 'import-apply-u207-l2');
      expect(await env.runner.execute(job, 'import-apply-u207-l2')).toBe('completed');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'R-%'`)).toBe(3);
    });
  });

  it('continuación sin páginas nuevas que muere → vuelve a partial con undo_until intacto y llaves libres', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const firstDone = new Date(Date.UTC(2026, 11, 12, 10, 0, 0));
      const { run } = await setupRun(h, h.a, skus('C', 2), {
        status: 'applying',
        completed_at: firstDone,
        undo_until: importUndoUntil(firstDone),
        heartbeat_at: new Date(env.clock.now() - 5 * MINUTE),
      });
      const keys = lockKeys(env, h.a.store_id);
      await env.locks.acquireAll(run.public_id, keys);
      env.probe.states.set(JOB, 'active');

      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ interrupted: 1 });
      const row = await runRow(h, run.id);
      expect(row.status).toBe('partial');
      expect(new Date(row.completed_at).getTime()).toBe(firstDone.getTime());
      expect(new Date(row.undo_until).getTime()).toBe(importUndoUntil(firstDone).getTime());
      for (const key of keys) expect(await env.redis.get(key)).toBeNull();
      // A continuation is not a first end.
      expect(env.finished).toHaveLength(0);
    });
  });

  it('barrera: después de reconciliar, el job viejo que despierta no escribe (la barrera devuelve 0 filas)', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      const env = await makeEnv(h, [
        widgetHandler('products', { onPage: () => void (envRef && (envRef.signals.shutdown = true)) }),
      ]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, skus('B', 150));
      expect(await env.runner.execute(job, JOB)).toBe('chained');
      env.signals.shutdown = false;
      await env.reconciler.reconcile(new Date(env.clock.now()));
      expect((await runRow(h, run.id)).status).toBe('partial');

      const now = new Date(env.clock.now());
      expect(await env.repo.touch(h.tx, h.a.store_id, run.id, JOB, now)).toBe(false);
      // The chained delivery of the dead job: skipped, nothing more written.
      expect(await env.runner.execute({ ...job, kind: 'chain' }, JOB)).toBe('skipped');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'B-%'`)).toBe(100);
    });
  });

  it('ready → expired por el reconciliador al vencer (CAS); antes de expires_at no se toca', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const now = new Date(env.clock.now());
      const due = await h.createRun(h.a, { status: 'ready', completed_at: null, undo_until: null, applied_at: null, expires_at: new Date(now.getTime() - 1) });
      const alive = await h.createRun(h.a, { status: 'ready', completed_at: null, undo_until: null, applied_at: null, expires_at: new Date(now.getTime() + MINUTE) });
      expect(await env.reconciler.reconcile(now)).toMatchObject({ expired: 1 });
      expect((await runRow(h, due.id)).status).toBe('expired');
      expect((await runRow(h, alive.id)).status).toBe('ready');
      expect(env.finished).toEqual([expect.objectContaining({ run_id: due.id, status: 'expired', applied_rows: 0 })]);
      // Terminal: a second pass changes nothing and emits nothing.
      await env.reconciler.reconcile(now);
      expect(env.finished).toHaveLength(1);
    });
  });

  it('needs_input(approval) de una continuación vence en undo_until → partial con «Deshacer» disponible', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const firstDone = new Date(env.clock.now() - 8 * 24 * 3600 * 1000);
      const run = await h.createRun(h.a, {
        status: 'needs_input',
        needs_input_reason: 'approval',
        completed_at: firstDone,
        undo_until: new Date(env.clock.now() - 1),
        expires_at: new Date(env.clock.now() - 2 * 24 * 3600 * 1000),
      });
      await env.reconciler.reconcile(new Date(env.clock.now()));
      const row = await runRow(h, run.id);
      expect(row.status).toBe('partial');
      expect(row.needs_input_reason).toBeNull();
      expect(new Date(row.completed_at).getTime()).toBe(firstDone.getTime());
      // A continuation never ends expired/cancelled and emits no second finish.
      expect(env.finished).toHaveLength(0);
    });
  });

  it('needs_input(approval) que nunca aplicó vence en expires_at → expired', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const run = await h.createRun(h.a, {
        status: 'needs_input',
        needs_input_reason: 'approval',
        completed_at: null,
        undo_until: null,
        expires_at: new Date(env.clock.now() - 1),
      });
      await env.reconciler.reconcile(new Date(env.clock.now()));
      expect((await runRow(h, run.id)).status).toBe('expired');
    });
  });

  it('se pidió descartar y el worker murió antes de la primera página → cancelled (no «Listo para cargar»), llaves libres y clave borrada', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('X', 3), {
        status: 'applying',
        heartbeat_at: new Date(env.clock.now()),
      });
      const keys = lockKeys(env, h.a.store_id);
      expect((await env.locks.acquireAll(run.public_id, keys)).acquired).toBe(true);
      await env.redis.set(importCancelKey(run.public_id), '1', 'EX', 3600);

      expect(await env.reconciler.reconcile(new Date(env.clock.now() + 3 * MINUTE))).toMatchObject({
        cancelled: 1,
        back_to_ready: 0,
      });
      expect((await runRow(h, run.id)).status).toBe('cancelled');
      for (const key of keys) expect(await env.redis.get(key)).toBeNull();
      expect(await env.redis.get(importCancelKey(run.public_id))).toBeNull();
      expect(env.finished).toEqual([expect.objectContaining({ run_id: run.id, status: 'cancelled', applied_rows: 0 })]);
    });
  });

  it('un job encadenado que espera en la cola tiene margen: a los 3 min sigue vivo, a los 6 min se da por muerto', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const beat = env.clock.now();
      const { run } = await setupRun(h, h.a, skus('Q', 3), { status: 'applying', heartbeat_at: new Date(beat) });
      env.probe.states.set(JOB, 'delayed');

      expect(await env.reconciler.reconcile(new Date(beat + 3 * MINUTE))).toMatchObject({ back_to_ready: 0 });
      expect((await runRow(h, run.id)).status).toBe('applying');
      // The same silence on an `active` job is a dead worker.
      env.probe.states.set(JOB, 'active');
      expect(await env.reconciler.reconcile(new Date(beat + 3 * MINUTE))).toMatchObject({ back_to_ready: 1 });

      const second = await setupRun(h, h.a, skus('Q2', 1), { status: 'applying', heartbeat_at: new Date(beat) }, 'import-apply-u207-q2');
      env.probe.states.set('import-apply-u207-q2', 'waiting');
      expect(await env.reconciler.reconcile(new Date(beat + 6 * MINUTE))).toMatchObject({ back_to_ready: 1 });
      expect((await runRow(h, second.run.id)).status).toBe('ready');
    });
  });

  it('más de 100 cargas vivas no esconden una muerta: la pasada recorre todas las páginas', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const now = new Date(env.clock.now());
      for (let i = 0; i < 101; i++) {
        const jobId = `import-apply-u207-live-${i}`;
        await h.createRun(h.a, {
          status: 'applying',
          apply_job_id: jobId,
          heartbeat_at: now,
          applied_at: null,
          completed_at: null,
          undo_until: null,
          confirmed_revision: 0,
        });
        env.probe.states.set(jobId, 'active');
      }
      const dead = await h.createRun(h.a, {
        status: 'applying',
        apply_job_id: 'import-apply-u207-gone',
        heartbeat_at: now,
        applied_at: null,
        completed_at: null,
        undo_until: null,
        confirmed_revision: 0,
      });

      expect(await env.reconciler.reconcile(now)).toMatchObject({ back_to_ready: 1 });
      expect((await runRow(h, dead.id)).status).toBe('ready');
      expect(await count(h, `import_runs WHERE store_id = $1 AND status = 'applying'`, h.a.store_id)).toBe(101);
    });
  });

  it('el latido de 2 min es el umbral del contrato', () => {
    expect(IMPORT_LIMITS.heartbeatStaleMs).toBe(2 * MINUTE);
  });
});

