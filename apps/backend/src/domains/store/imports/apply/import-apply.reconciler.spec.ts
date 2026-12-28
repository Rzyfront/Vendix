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
import { RequestContextService } from '@common/context/request-context.service';
import { importApprovalCheckKey } from '../runs/import-run-control.service';
import { ImportCleanupService } from '../cleanup/import-cleanup.service';
import { ImportApplyProcessor } from './import-apply.processor';
import { IMPORT_APPROVAL_BUSY_MS, IMPORT_APPROVAL_IDLE_MS, IMPORT_RECONCILER_SETTLE_BACKOFF_SECONDS, IMPORT_RUN_INTERRUPTED, IMPORT_RUN_JOB_LOST } from './import-apply.reconciler';
import { IMPORT_APPLY_JOB_DEADLINE_CODE } from './import-apply.types';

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
      // The hook renews the draft life with the real clock: this one starts there.
      env.clock.current = Date.now();
      const { run, source, job } = await setupRun(h, h.a, skus('R', 3), {
        status: 'applying',
        heartbeat_at: new Date(env.clock.now()),
        // Confirmed near the end of its draft life: back in ready it must
        // not expire in the same pass (it can be loaded again).
        expires_at: new Date(env.clock.now() + MINUTE),
      });
      const keys = lockKeys(env, h.a.store_id);
      expect((await env.locks.acquireAll(run.public_id, keys)).acquired).toBe(true);

      const passAt = new Date(env.clock.now() + 3 * MINUTE);
      expect(await env.reconciler.reconcile(passAt)).toMatchObject({ back_to_ready: 1, expired: 0 });
      const row = await runRow(h, run.id);
      expect(row).toMatchObject({ status: 'ready', completed_at: null, undo_until: null, failure_code: null });
      const [life] = await h.tx.$queryRawUnsafe<any[]>('SELECT expires_at FROM import_runs WHERE id = $1', run.id);
      expect(new Date(life.expires_at).getTime()).toBe(
        passAt.getTime() + IMPORT_LIMITS.unconfirmedStagingTtlHours * 3_600_000,
      );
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

  it('un borrador con reserva de Vex lo vence el reconciliador (con import.run.finished), nunca el barrido; también sin expires_at', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const now = new Date(env.clock.now());
      const old = new Date(now.getTime() - (IMPORT_LIMITS.unconfirmedStagingTtlHours + 1) * 3600 * 1000);
      const draft = await h.createRun(h.a, {
        status: 'ready',
        completed_at: null,
        undo_until: null,
        applied_at: null,
        expires_at: null,
        created_at: old,
      });
      const reservation = { key: `vex:import-rows:${h.a.store_id}:2026-12-14`, reserved: 120 };
      await h.tx.$executeRawUnsafe(
        'UPDATE import_runs SET vex_row_reservation = $2::jsonb WHERE id = $1',
        draft.id,
        JSON.stringify(reservation),
      );
      const cleanup = new ImportCleanupService({ withoutScope: () => h.tx } as any, {} as any);
      expect(await cleanup.expireUnconfirmedRuns(now)).toBe(0);
      expect((await runRow(h, draft.id)).status).toBe('ready');

      expect(await env.reconciler.reconcile(now)).toMatchObject({ expired: 1 });
      const row = await runRow(h, draft.id);
      expect(row.status).toBe('expired');
      expect(row.vex_row_reservation).toBeNull();
      expect(env.finished).toEqual([
        expect.objectContaining({ run_id: draft.id, status: 'expired', vex_row_reservation: reservation }),
      ]);
    });
  });

  it('import.run.finished perdido (el hook del que movió no llegó): el reconciliador lo emite una vez con la reserva de Vex; nunca antes de 2 min ni en un run que no terminó', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const now = new Date(env.clock.now());
      const stale = new Date(now.getTime() - 3 * MINUTE);
      const reservation = { key: `vex:import-rows:${h.a.store_id}:2026-12-14`, reserved: 80 };
      const reserve = (id: number) =>
        h.tx.$executeRawUnsafe('UPDATE import_runs SET vex_row_reservation = $2::jsonb WHERE id = $1', id, JSON.stringify(reservation));
      const lost = await h.createRun(h.a, {
        status: 'failed',
        failure_code: 'apply_nothing_applied',
        completed_at: null,
        undo_until: null,
        applied_at: null,
        counters: { created: 0, updated: 0 },
      });
      const fresh = await h.createRun(h.a, { status: 'completed', counters: { created: 5, updated: 0 } });
      const live = await h.createRun(h.a, {
        status: 'ready',
        completed_at: null,
        undo_until: null,
        applied_at: null,
        expires_at: new Date(now.getTime() + 60 * MINUTE),
      });
      for (const r of [lost, fresh, live]) await reserve(r.id);
      await h.tx.$executeRawUnsafe('UPDATE import_runs SET updated_at = $2 WHERE id = ANY($1::int[])', [lost.id, live.id], stale);
      // Just ended (its mover's hook may still be running): not yet.
      await h.tx.$executeRawUnsafe('UPDATE import_runs SET updated_at = $2 WHERE id = $1', fresh.id, now);

      expect(await env.reconciler.reconcile(now)).toMatchObject({ finished_reclaimed: 1 });
      expect(env.finished).toEqual([
        expect.objectContaining({ run_id: lost.id, status: 'failed', vex_row_reservation: reservation }),
      ]);
      expect((await runRow(h, lost.id)).vex_row_reservation).toBeNull();
      expect((await runRow(h, fresh.id)).vex_row_reservation).toEqual(reservation);
      expect((await runRow(h, live.id)).vex_row_reservation).toEqual(reservation);

      expect(await env.reconciler.reconcile(now)).toMatchObject({ finished_reclaimed: 0 });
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

  it('una primera carga que entra en needs_input(approval) con el borrador casi vencido recibe vida nueva (24 h) y no vence en la pasada siguiente', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const now = new Date(env.clock.now());
      const run = await h.createRun(h.a, {
        status: 'applying',
        apply_job_id: JOB,
        completed_at: null,
        undo_until: null,
        expires_at: new Date(now.getTime() - 1),
      });
      const moved = await env.repo.moveRun(
        h.tx,
        { id: run.id, store_id: h.a.store_id, completed_at: null, error_detail: null },
        { status: 'applying', job_id: JOB },
        { status: 'needs_input', needs_input_reason: 'approval' },
        now,
      );
      expect(moved).toBe(true);
      const [life] = await h.tx.$queryRawUnsafe<any[]>('SELECT expires_at FROM import_runs WHERE id = $1', run.id);
      expect(new Date(life.expires_at).getTime()).toBe(now.getTime() + 24 * 60 * MINUTE);

      expect(await env.reconciler.reconcile(new Date(now.getTime() + MINUTE))).toMatchObject({ approval_closed: 0 });
      expect((await runRow(h, run.id)).status).toBe('needs_input');
    });
  });

  it('needs_input(approval) de una primera carga sin expires_at vence a las 24 h de creada (no retiene las llaves para siempre)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const now = env.clock.now();
      const base = { status: 'needs_input', needs_input_reason: 'approval', completed_at: null, undo_until: null, expires_at: null };
      const old = await h.createRun(h.a, { ...base, created_at: new Date(now - 25 * 60 * MINUTE) });
      const fresh = await h.createRun(h.a, { ...base, created_at: new Date(now - MINUTE) });
      await env.reconciler.reconcile(new Date(now));
      expect((await runRow(h, old.id)).status).toBe('expired');
      expect((await runRow(h, fresh.id)).status).toBe('needs_input');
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

  it('un job encadenado sin deadline_at que espera en la cola tiene margen: a los 3 min sigue vivo, a los 6 min se da por muerto', async () => {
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

  it('un job encadenado que espera en una cola ocupada sigue vivo hasta su deadline_at (no se da por interrumpido); pasado el plazo, sí', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const beat = env.clock.now();
      const { run } = await setupRun(h, h.a, skus('QD', 2), { status: 'applying', heartbeat_at: new Date(beat) });
      env.probe.states.set(JOB, 'waiting');
      env.probe.deadlines.set(JOB, beat + 60 * MINUTE);

      expect(await env.reconciler.reconcile(new Date(beat + 20 * MINUTE))).toMatchObject({ interrupted: 0, back_to_ready: 0 });
      expect((await runRow(h, run.id)).status).toBe('applying');

      expect(await env.reconciler.reconcile(new Date(beat + 61 * MINUTE))).toMatchObject({ back_to_ready: 1 });
      expect((await runRow(h, run.id)).status).toBe('ready');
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

  it('deadline_at (§3.2): un job que arranca vencido no escribe; un run queued vuelve a «Listo para cargar», nunca queda en cola', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run, job } = await setupRun(h, h.a, skus('DL', 3));
      const late = { ...job, deadline_at: new Date(env.clock.now() - 1).toISOString() };
      expect(await env.runner.execute(late, JOB)).toBe('ready');
      const row = await runRow(h, run.id);
      expect(row.status).toBe('ready');
      expect(row.error_detail).toMatchObject({ code: IMPORT_APPLY_JOB_DEADLINE_CODE });
      expect(await count(h, `spec_widgets WHERE sku LIKE 'DL-%'`)).toBe(0);
      for (const key of lockKeys(env, h.a.store_id)) expect(await env.redis.get(key)).toBeNull();
      // On time, the same run loads.
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'queued', apply_job_id = $2 WHERE id = $1`, run.id, 'import-apply-u207-dl2');
      const onTime = { ...job, deadline_at: new Date(env.clock.now() + MINUTE).toISOString() };
      expect(await env.runner.execute(onTime, 'import-apply-u207-dl2')).toBe('completed');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'DL-%'`)).toBe(3);
    });
  });

  it('deadline_at: la entrega tardía de un job encadenado no escribe ni toca el run (queda para el reconciliador)', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      const env = await makeEnv(h, [
        widgetHandler('products', { onPage: () => void (envRef && (envRef.signals.shutdown = true)) }),
      ]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, skus('DC', 150));
      expect(await env.runner.execute(job, JOB)).toBe('chained');
      env.signals.shutdown = false;
      const before = await runRow(h, run.id);
      const late = { ...job, kind: 'chain' as const, deadline_at: new Date(env.clock.now() - 1).toISOString() };
      expect(await env.runner.execute(late, JOB)).toBe('skipped');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'DC-%'`)).toBe(100);
      const after = await runRow(h, run.id);
      expect(after.status).toBe('applying');
      expect(after.heartbeat_at?.getTime()).toBe(before.heartbeat_at?.getTime());
    });
  });

  it('dos entregas del mismo job → una sola escribe', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run, job } = await setupRun(h, h.a, skus('DD', 120));
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(await env.runner.execute(job, JOB)).toBe('skipped');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'DD-%'`)).toBe(120);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(120);
    });
  });

  it('un run queued cuyo job desapareció de BullMQ vuelve a «Listo para cargar» (o a partial si es continuación); con el job en cola no se toca', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const now = new Date(env.clock.now());
      const stale = new Date(now.getTime() - 6 * MINUTE);
      const lost = await setupRun(h, h.a, skus('QL', 2), {}, 'import-apply-u207-lost');
      const waiting = await setupRun(h, h.a, skus('QW', 2), {}, 'import-apply-u207-wait');
      const firstDone = new Date(now.getTime() - 24 * 3600 * 1000);
      const cont = await setupRun(
        h,
        h.a,
        skus('QC', 2),
        { completed_at: firstDone, undo_until: importUndoUntil(firstDone) },
        'import-apply-u207-cont',
      );
      for (const r of [lost, waiting, cont]) {
        await h.tx.$executeRawUnsafe('UPDATE import_runs SET updated_at = $2 WHERE id = $1', r.run.id, stale);
      }
      env.probe.states.set('import-apply-u207-wait', 'waiting');

      expect(await env.reconciler.reconcile(now)).toMatchObject({ queue_recovered: 2 });
      const back = await runRow(h, lost.run.id);
      expect(back.status).toBe('ready');
      expect(back.error_detail).toMatchObject({ code: IMPORT_RUN_JOB_LOST });
      expect((await runRow(h, waiting.run.id)).status).toBe('queued');
      const partial = await runRow(h, cont.run.id);
      expect(partial.status).toBe('partial');
      expect(new Date(partial.undo_until).getTime()).toBe(importUndoUntil(firstDone).getTime());
    });
  });

  it('el barrido de retención (u2-11) y el reconciliador juntos: una continuación en needs_input(approval) sigue con «Deshacer» → partial', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const now = new Date(env.clock.now());
      const firstDone = new Date(now.getTime() - 8 * 24 * 3600 * 1000);
      const cont = await h.createRun(h.a, {
        status: 'needs_input',
        needs_input_reason: 'approval',
        completed_at: firstDone,
        undo_until: new Date(now.getTime() + MINUTE),
        expires_at: new Date(now.getTime() - 2 * 24 * 3600 * 1000),
      });
      const firstApproval = await h.createRun(h.a, {
        status: 'needs_input',
        needs_input_reason: 'approval',
        completed_at: null,
        undo_until: null,
        applied_at: null,
        expires_at: new Date(now.getTime() - 1),
      });
      const draft = await h.createRun(h.a, {
        status: 'ready',
        completed_at: null,
        undo_until: null,
        applied_at: null,
        expires_at: new Date(now.getTime() - 1),
      });
      const cleanup = new ImportCleanupService({ withoutScope: () => h.tx } as any, {} as any);
      await cleanup.expireUnconfirmedRuns(now);
      // The sweep only expires the plain draft; approval is the reconciler's.
      expect((await runRow(h, cont.id)).status).toBe('needs_input');
      expect((await runRow(h, firstApproval.id)).status).toBe('needs_input');
      expect((await runRow(h, draft.id)).status).toBe('expired');

      await env.reconciler.reconcile(new Date(now.getTime() + 2 * MINUTE));
      const row = await runRow(h, cont.id);
      expect(row.status).toBe('partial');
      expect(new Date(row.completed_at).getTime()).toBe(firstDone.getTime());
      // Never applied anything: expired by the reconciler, with its finished event.
      expect((await runRow(h, firstApproval.id)).status).toBe('expired');
      expect(env.finished).toEqual([expect.objectContaining({ run_id: firstApproval.id, status: 'expired' })]);
    });
  });

  it('«Revisar aprobaciones» del reconciliador: sin solicitudes pendientes → queued y relanza la carga; con pendientes no se toca', async () => {
    await withTwoStores(async (h) => {
      let pending = true;
      let approved = 0;
      const requestApprovals = jest.fn(async () => {
        if (pending) {
          throw Object.assign(new Error('Esperando aprobación'), {
            name: 'ImportApprovalRequiredError',
            required: 2,
            approved,
            status: 'pending',
          });
        }
        return { required: 2, approved: 2 };
      });
      const env = await makeEnv(h, [{ ...widgetHandler('products'), requestApprovals }]);
      const { run, table } = await setupRun(h, h.a, skus('AP', 2), {
        status: 'needs_input',
        needs_input_reason: 'approval',
        apply_job_id: null,
        expires_at: new Date(env.clock.now() + 3600_000),
      });
      await h.tx.$executeRawUnsafe(
        `UPDATE import_runs SET error_detail = $2::jsonb WHERE id = $1`,
        run.id,
        JSON.stringify({ approval: { table_id: String(table), required: 2, approved: 0, pending: 2, row_ids: [] } }),
      );

      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ approval_resumed: 0 });
      expect((await runRow(h, run.id)).status).toBe('needs_input');
      expect(env.launcher.launch).not.toHaveBeenCalled();

      // u5-04: «Aprobadas 1 de 2» is what is approved now, not when the load stopped.
      approved = 1;
      let at = env.clock.now() + IMPORT_APPROVAL_IDLE_MS;
      expect(await env.reconciler.reconcile(new Date(at))).toMatchObject({ approval_resumed: 0 });
      const [{ error_detail }] = await h.tx.$queryRawUnsafe<any[]>(`SELECT error_detail FROM import_runs WHERE id = $1`, run.id);
      expect(error_detail.approval).toMatchObject({ table_id: String(table), required: 2, approved: 1, pending: 1, row_ids: [] });

      pending = false;
      at += IMPORT_APPROVAL_IDLE_MS;
      expect(await env.reconciler.reconcile(new Date(at))).toMatchObject({ approval_resumed: 1 });
      expect((await runRow(h, run.id)).status).toBe('queued');
      expect(env.launcher.launch).toHaveBeenCalledTimes(1);
      expect(env.launcher.launch).toHaveBeenCalledWith(
        { id: run.id, public_id: run.public_id, confirmed_revision: 0 },
        'continue',
      );
      expect((requestApprovals.mock.calls as unknown[][])[0][1]).toMatchObject({ decisions: expect.any(Object) });
    });
  });

  /** An import of `rows` rows that waits for its approvals. */
  async function waitingRun(h: any, env: Env, rows: number) {
    const { run, table } = await setupRun(h, h.a, skus('AW', rows), {
      status: 'needs_input',
      needs_input_reason: 'approval',
      apply_job_id: null,
      expires_at: new Date(env.clock.now() + 3600_000),
    });
    await h.tx.$executeRawUnsafe(
      `UPDATE import_runs SET error_detail = $2::jsonb WHERE id = $1`,
      run.id,
      JSON.stringify({ approval: { table_id: String(table), required: rows, approved: 0, pending: rows, row_ids: [] } }),
    );
    const approval = async () => (await runRow(h, run.id)).error_detail.approval;
    return { run, approval };
  }
  /** Requests of the person who loads, in a flow of their store. */
  async function gates(h: any, n: number) {
    const definition = await h.tx.workflow_definitions.create({
      data: { organization_id: h.a.organization_id, store_id: h.a.store_id, key: `ap-${Date.now()}`, created_by_user_id: h.a.user_id, name: 'Ajustes', status: 'active' },
    });
    const open = (entity_id: number) =>
      h.tx.workflow_approval_gates.create({
        data: {
          organization_id: h.a.organization_id, store_id: h.a.store_id, definition_id: definition.id, operation: 'inventory_adjustment.create',
          entity_type: 'product', entity_id, requested_by_user_id: h.a.user_id,
        },
      });
    const out: { id: number }[] = [];
    for (let i = 1; i <= n; i++) out.push(await open(i));
    return out;
  }
  const approvalError = (required: number, approved: number) =>
    Object.assign(new Error('Esperando aprobación'), { name: 'ImportApprovalRequiredError', required, approved, status: 'pending' });

  it('«Aprobadas n de m» con más de una página: una página ya aprobada entera sigue contando (u5-04)', async () => {
    await withTwoStores(async (h) => {
      const requestApprovals = jest.fn(async (rows: unknown[]) => {
        if (rows.length === 500) return { required: 500, approved: 500, rejected: 0, pending: 0 };
        throw approvalError(100, 20);
      });
      const env = await makeEnv(h, [{ ...widgetHandler('products'), requestApprovals } as any]);
      const { approval } = await waitingRun(h, env, 600);
      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ approval_resumed: 0 });
      expect(requestApprovals).toHaveBeenCalledTimes(2);
      expect(await approval()).toMatchObject({ required: 600, approved: 520, pending: 80 });
    });
  });

  it('una página ya contestada con un rechazo sigue en el total, y nadie la espera (u5-36)', async () => {
    await withTwoStores(async (h) => {
      // As a target that throws its answered pages, which the contract allows.
      let asked = 0;
      const requestApprovals = jest.fn(async (rows: unknown[]) => {
        asked += 1;
        if (rows.length === 500) throw Object.assign(approvalError(500, 499), { status: 'rejected' });
        if (asked <= 2) throw approvalError(100, 20);
        return { required: 100, approved: 100 };
      });
      const env = await makeEnv(h, [{ ...widgetHandler('products'), requestApprovals } as any]);
      const { run, approval } = await waitingRun(h, env, 600);
      await env.reconciler.reconcile(new Date(env.clock.now()));
      expect(await approval()).toMatchObject({ required: 600, approved: 519, pending: 80 });
      // With the other page answered nothing waits: the rejection does not hold the load.
      await env.reconciler.reconcile(new Date(env.clock.now() + IMPORT_APPROVAL_IDLE_MS));
      expect((await runRow(h, run.id)).status).toBe('queued');
    });
  });

  it('«Revisar aprobaciones» pregunta ya, sin esperar la espera de la pasada, y la lanza una sola vez (u5-36)', async () => {
    await withTwoStores(async (h) => {
      let answered = false;
      const requestApprovals = jest.fn(async () => {
        if (!answered) throw approvalError(2, 0);
        return { required: 2, approved: 2 };
      });
      const env = await makeEnv(h, [{ ...widgetHandler('products'), requestApprovals } as any]);
      const { run } = await waitingRun(h, env, 2);
      const inStore = <T>(fn: () => Promise<T>) => RequestContextService.runIsolated({ ...h.a, is_super_admin: false, is_owner: true } as any, fn);
      const ask = () => inStore(() => env.control.checkApprovals(run.public_id));
      expect(await ask()).toBe('waiting');
      answered = true;
      // The pass would not look yet.
      await env.reconciler.reconcile(new Date(env.clock.now()));
      expect((await runRow(h, run.id)).status).toBe('needs_input');
      expect(await ask()).toBe('resumed');
      expect(await ask()).toBe('resumed');
      await env.reconciler.reconcile(new Date(env.clock.now() + IMPORT_APPROVAL_IDLE_MS));
      expect(env.launcher.launch).toHaveBeenCalledTimes(1);
      expect(env.launcher.launch).toHaveBeenCalledWith(expect.objectContaining({ id: run.id }), 'continue');
    });
  });

  it('con otra consulta en curso no empieza otra: dice que se está revisando (u5-36)', async () => {
    await withTwoStores(async (h) => {
      const requestApprovals = jest.fn(async () => Promise.reject(approvalError(2, 0)));
      const env = await makeEnv(h, [{ ...widgetHandler('products'), requestApprovals } as any]);
      const { run } = await waitingRun(h, env, 2);
      await (env.redis as any).set(importApprovalCheckKey(run.public_id), '1', 'EX', 300, 'NX');
      const out = await RequestContextService.runIsolated({ ...h.a, is_super_admin: false, is_owner: true } as any, () =>
        env.control.checkApprovals(run.public_id),
      );
      expect(out).toBe('checking');
      expect(requestApprovals).not.toHaveBeenCalled();
    });
  });

  it('lo que otro escribe en error_detail mientras se pregunta no se pierde (u5-36)', async () => {
    await withTwoStores(async (h) => {
      let id = 0;
      const requestApprovals = jest.fn(async () => {
        await h.tx.$executeRawUnsafe(`UPDATE import_runs SET error_detail = error_detail || '{"note":"otra"}'::jsonb WHERE id = $1`, id);
        throw approvalError(2, 1);
      });
      const env = await makeEnv(h, [{ ...widgetHandler('products'), requestApprovals } as any]);
      const { run } = await waitingRun(h, env, 2);
      id = run.id;
      await env.reconciler.reconcile(new Date(env.clock.now()));
      expect((await runRow(h, run.id)).error_detail).toMatchObject({ note: 'otra', approval: { required: 2, approved: 1, pending: 1 } });
    });
  });

  it('mientras nadie contesta no se vuelve a preguntar fila por fila; una respuesta sí, y la última la hace seguir enseguida (u5-04)', async () => {
    await withTwoStores(async (h) => {
      let answered = 0;
      const requestApprovals = jest.fn(async () => {
        if (answered < 2) throw approvalError(300, answered);
        return { required: 300, approved: 300 };
      });
      const env = await makeEnv(h, [{ ...widgetHandler('products'), requestApprovals } as any]);
      const { run, approval } = await waitingRun(h, env, 600);
      const asked = await gates(h, 3);
      const answer = (i: number) => h.tx.workflow_approval_gates.update({ where: { id: asked[i].id }, data: { status: 'approved' } });
      let at = env.clock.now();
      const pass = async (ms: number) => {
        at += ms;
        requestApprovals.mockClear();
        await env.reconciler.reconcile(new Date(at));
        return requestApprovals.mock.calls.length;
      };
      expect(await pass(0)).toBe(2);
      expect(await pass(MINUTE)).toBe(0);
      expect(await pass(MINUTE)).toBe(0);

      // More than one page and more to answer: not on every answer, once per BUSY.
      await answer(0);
      answered = 1;
      expect(await pass(MINUTE)).toBe(0);
      expect(await pass(IMPORT_APPROVAL_BUSY_MS)).toBe(2);
      expect(await approval()).toMatchObject({ required: 600, approved: 2 });

      // The last answer: the very next pass resumes the load.
      await answer(1);
      await answer(2);
      answered = 2;
      expect(await pass(MINUTE)).toBe(2);
      expect((await runRow(h, run.id)).status).toBe('queued');
      expect(env.launcher.launch).toHaveBeenCalledTimes(1);
    });
  });

  it('reemite en la misma pasada los asientos emit_pending de una carga muerta; nunca los de una carga viva', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      const base = widgetHandler('products', { onPage: () => void (envRef && (envRef.signals.shutdown = true)) });
      const afterCommit = jest.fn(async () => ({ emitted: 0 }));
      const handler = {
        ...base,
        afterCommit,
        async applyPage(rows: any[], ctx: any) {
          const out = await base.applyPage(rows, ctx);
          return out.map((r: any) => ({
            ...r,
            effects: [
              ...(r.effects ?? []),
              { kind: 'accounting_entry', ref_table: 'inventory_adjustments', ref_id: r.entity_id, ref_status: 'emit_pending' },
            ],
          }));
        },
      };
      const env = await makeEnv(h, [handler as any]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, skus('EP', 150));
      expect(await env.runner.execute(job, JOB)).toBe('chained');
      env.signals.shutdown = false;
      expect(await count(h, `import_run_effects WHERE run_id = $1 AND ref_status = 'emit_pending'`, run.id)).toBe(100);

      // Alive (active, fresh heartbeat): its job owns the emission.
      env.probe.states.set(JOB, 'active');
      afterCommit.mockClear();
      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ reemitted: 0 });
      expect(afterCommit).not.toHaveBeenCalled();

      // Dead: moved to partial and its events emitted again in the same pass.
      env.probe.states.delete(JOB);
      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ interrupted: 1, reemitted: 1 });
      expect(afterCommit).toHaveBeenCalledWith(run.public_id, {
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        user_id: h.a.user_id,
      });
    });
  });

  it('una carga que sacó el inventario inicial y se cortó antes de reponerlo: el destino lo repone; si publicó sus asientos, no (u3-11)', async () => {
    await withTwoStores(async (h) => {
      const settle = jest.fn(async () => ({ restored: 1, waiting: 0 }));
      const env = await makeEnv(h, [{ ...widgetHandler('products'), settle }]);
      const { run } = await setupRun(h, h.a, skus('IS', 1));
      const tenant = { run_id: run.id, store_id: h.a.store_id, organization_id: h.a.organization_id };
      const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id } });
      const register = await h.tx.import_run_items.create({
        data: { ...tenant, table_id, entity: 'initial_stock_entries', action: 'linked', group_key: '1435', revert_status: 'not_applicable' },
      });
      await h.tx.import_run_effects.create({
        data: { ...tenant, item_id: register.id, kind: 'relation_link', ref_table: 'accounting_entries', ref_id: 1, ref_status: 'posted' },
      });
      await h.tx.import_runs.update({ where: { id: run.id }, data: { status: 'partial', completed_at: new Date(env.clock.now()) } });
      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ settled: 1 });
      expect(settle).toHaveBeenCalledWith({ id: run.id, store_id: h.a.store_id });

      settle.mockClear();
      env.redis.advance(IMPORT_RECONCILER_SETTLE_BACKOFF_SECONDS * 1_000);
      await h.tx.import_run_items.create({ data: { ...tenant, table_id, entity: 'journal_entries', entity_id: 7, action: 'posted' } });
      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ settled: 0 });
      expect(settle).not.toHaveBeenCalled();

      // Another entry undone: the target decides, and what still waits is not counted as done.
      settle.mockResolvedValue({ restored: 0, waiting: 1 });
      await h.tx.import_run_items.create({ data: { ...tenant, table_id, entity: 'journal_entries', entity_id: 8, action: 'posted', revert_status: 'reverted' } });
      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ settled: 0 });
      expect(settle).toHaveBeenCalledTimes(1);

      // It still does not fit (its period is closed): not asked again before the wait, and then yes (u5-32).
      for (let minute = 1; minute < 15; minute += 1) {
        env.redis.advance(MINUTE);
        await env.reconciler.reconcile(new Date(env.clock.now()));
      }
      expect(settle).toHaveBeenCalledTimes(1);
      env.redis.advance(MINUTE);
      settle.mockResolvedValue({ restored: 1, waiting: 0 });
      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ settled: 1 });
      expect(settle).toHaveBeenCalledTimes(2);
    });
  });

  it('un fallo pasajero al reponer el inventario inicial se reintenta en la siguiente vuelta, sin esperar 15 min (u5-32)', async () => {
    await withTwoStores(async (h) => {
      const settle = jest.fn(async (): Promise<{ restored: number; waiting: number }> => ({ restored: 0, waiting: 1 }));
      settle.mockRejectedValueOnce(new Error('could not serialize access'));
      const env = await makeEnv(h, [{ ...widgetHandler('products'), settle } as any]);
      const { run } = await setupRun(h, h.a, skus('IP', 1));
      const tenant = { run_id: run.id, store_id: h.a.store_id, organization_id: h.a.organization_id };
      const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id } });
      const register = await h.tx.import_run_items.create({
        data: { ...tenant, table_id, entity: 'initial_stock_entries', action: 'linked', group_key: '1435', revert_status: 'not_applicable' },
      });
      await h.tx.import_run_effects.create({
        data: { ...tenant, item_id: register.id, kind: 'relation_link', ref_table: 'accounting_entries', ref_id: 1, ref_status: 'posted' },
      });
      await h.tx.import_runs.update({ where: { id: run.id }, data: { status: 'partial', completed_at: new Date(env.clock.now()) } });
      const pass = () => env.reconciler.reconcile(new Date(env.clock.now()));
      expect(await pass()).toMatchObject({ settled: 0 });
      // The very next pass tries again; once per pass.
      env.redis.advance(MINUTE);
      await pass();
      expect(settle).toHaveBeenCalledTimes(2);
      // That one finished and something does not fit yet: it does wait.
      env.redis.advance(MINUTE);
      await pass();
      expect(settle).toHaveBeenCalledTimes(2);
    });
  });

  it('«Aprobadas n de m»: un rechazo en una página donde otras esperan no se cuenta como pendiente (u5-25, u5-36)', async () => {
    await withTwoStores(async (h) => {
      const requestApprovals = jest.fn(async () => {
        throw Object.assign(approvalError(3, 1), { rejected: 1 });
      });
      const env = await makeEnv(h, [{ ...widgetHandler('products'), requestApprovals } as any]);
      const { approval } = await waitingRun(h, env, 3);
      await env.reconciler.reconcile(new Date(env.clock.now()));
      expect(await approval()).toMatchObject({ required: 3, approved: 1, pending: 1 });
    });
  });

  it('el latido de 2 min es el umbral del contrato', () => {
    expect(IMPORT_LIMITS.heartbeatStaleMs).toBe(2 * MINUTE);
  });
});

