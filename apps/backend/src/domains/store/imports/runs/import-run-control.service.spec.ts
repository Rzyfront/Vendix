/* eslint-disable @typescript-eslint/no-explicit-any */
import { gzipSync } from 'node:zlib';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { SETTLED_PAYROLL } from '../classify/cascade/signatures';
import { bulkJobLockKey } from '../../bulk-uploads/bulk-upload-job.types';
import { importCancelKey, importLockValue } from '../contracts/imports-contract';
import { IMPORT_LIMITS, importUndoUntil } from '../contracts/import-decisions';
import { ImportSourceArchiveService } from '../archive/import-source-archive.service';
import { ARCHIVE_FILE, confirmService, sha, versionedS3 } from '../archive/import-archive.world-spec';
import { importRowsArchiveKey } from '../archive/import-rows-archive';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { ImportSourceArchiveReleaseService } from '../cleanup/import-source-archive-release.service';
import { ImportApplyQueueLauncher } from '../apply/import-apply.launcher';
import type { ImportApplyJobData } from '../apply/import-apply.types';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportStagingRepository } from '../staging/import-staging.repository';
import { IMPORT_RUN_CONTROL_AUDIT_ACTIONS } from './import-run-control.service';
import {
  JOB,
  RequestContextService,
  continueRun,
  count,
  makeEnv,
  runRow,
  setupRun,
  skus,
  widgetHandler,
  type Env,
} from './import-run.pg-fixtures-spec';

/**
 * u2-07 · cancellation, continuations, closing a partial and «Reintentar
 * filas con error» (odd/tasks/importador-universal.md §13.2, §13.3, §13.5;
 * S6, S12, S18).
 *
 * Como dueño de una tienda, quiero descartar una importación en cualquier
 * momento sin dejar datos a medias y, si ya había cargado una parte, seguir
 * pudiendo deshacerla, para que cancelar nunca me quite el «Deshacer».
 *
 * Pasos en pantalla: «Descartar importación» en Revisar → desaparece sin
 * tocar mis datos; durante «Cargando» → se detiene al terminar la página y
 * queda «Interrumpida» con «Deshacer»; en una continuación en cola → vuelve
 * a «Interrumpida» con «Deshacer» hasta la misma fecha.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

const asAuthor = <T>(store: HarnessStore, fn: () => Promise<T>) =>
  RequestContextService.runIsolated(
    {
      is_super_admin: false,
      is_owner: true,
      store_id: store.store_id,
      organization_id: store.organization_id,
      user_id: store.user_id,
      roles: ['owner'],
      permissions: ['store:imports:use'],
      request_id: 'req-u207',
    },
    fn,
  );

/** First end of the load: yesterday, so its undo window is still open whenever this runs. */
const FIRST_DONE = new Date(Date.now() - 24 * 3_600_000);
const continuation = { completed_at: FIRST_DONE, undo_until: importUndoUntil(FIRST_DONE) };

const legacyFree = async (env: Env, storeId: number) => {
  expect(await env.legacy.acquire(storeId, 'products', 4321)).toEqual({ acquired: true });
  await env.legacy.release(storeId, 'products', 4321);
};

async function stagingRows(h: TwoStoreHarness, runId: number): Promise<number> {
  return count(h, 'import_staging_rows WHERE run_id = $1', runId);
}

describeTwoStores('ImportRunControlService · Postgres (u2-07)', () => {
  // Three pages loaded two or three times: near the 5 s of jest on a busy machine.
  jest.setTimeout(30_000);
  afterAll(() => closeTwoStoreHarness());

  // ─── Cancel ─────────────────────────────────────────────────────────────

  it('cancelar desde ready → cancelled (CAS), staging borrado, evento finished una vez', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('X', 2), { status: 'ready', apply_job_id: null });
      expect(await asAuthor(h.a, () => env.control.cancel(run.public_id))).toBe('moved');
      expect((await runRow(h, run.id)).status).toBe('cancelled');
      expect(await stagingRows(h, run.id)).toBe(0);
      expect(env.finished).toEqual([expect.objectContaining({ run_id: run.id, status: 'cancelled', applied_rows: 0 })]);
      // Idempotent: a second cancel changes nothing.
      expect(await asAuthor(h.a, () => env.control.cancel(run.public_id))).toBe('noop');
      expect(env.finished).toHaveLength(1);
      expect(env.notified).toHaveLength(0);
    });
  });

  it('cancelar en cola (primera carga) → cancelled, suelta las llaves y quita el job en espera', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('Q', 2));
      const keys = env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]);
      await env.locks.acquireAll(run.public_id, keys);
      const job = { getState: jest.fn(async () => 'delayed'), remove: jest.fn(async () => undefined) };
      env.applyQueue.getJob.mockResolvedValue(job);
      expect(await asAuthor(h.a, () => env.control.cancel(run.public_id))).toBe('moved');
      expect((await runRow(h, run.id)).status).toBe('cancelled');
      expect(job.remove).toHaveBeenCalled();
      // §13.3: the staging goes at once (nothing was ever applied).
      expect(await count(h, 'import_staging_rows WHERE run_id = $1', run.id)).toBe(0);
      for (const key of keys) expect(await env.redis.get(key)).toBeNull();
    });
  });

  it('continuación: partial → queued → cancelar → partial con undo_until intacto y «Deshacer» disponible', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('P', 2), { status: 'partial', ...continuation });
      await continueRun(h, run.id, JOB);
      const keys = env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]);
      await env.locks.acquireAll(run.public_id, keys);

      expect(await asAuthor(h.a, () => env.control.cancel(run.public_id))).toBe('stopped');
      const row = await runRow(h, run.id);
      expect(row.status).toBe('partial');
      expect(new Date(row.completed_at).getTime()).toBe(FIRST_DONE.getTime());
      expect(new Date(row.undo_until).getTime()).toBe(importUndoUntil(FIRST_DONE).getTime());
      expect(new Date(row.undo_until).getTime()).toBeGreaterThan(Date.now());
      for (const key of keys) expect(await env.redis.get(key)).toBeNull();
      await legacyFree(env, h.a.store_id);
      // A continuation is not a first end: no second finished event.
      expect(env.finished).toHaveLength(0);
    });
  });

  it('continuación: partial → queued → (120 intentos agotados) → partial con undo_until intacto', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run, job } = await setupRun(h, h.a, skus('E', 2), { status: 'partial', ...continuation });
      await continueRun(h, run.id, JOB);
      await env.legacy.acquire(h.a.store_id, 'products', 42);
      const outcome = await env.runner.execute(
        { ...job, kind: 'continue', queued_attempts: IMPORT_LIMITS.queuedMaxAttempts - 1 },
        JOB,
      );
      expect(outcome).toBe('partial');
      const row = await runRow(h, run.id);
      expect(row.status).toBe('partial');
      expect(new Date(row.undo_until).getTime()).toBe(importUndoUntil(FIRST_DONE).getTime());
      expect(env.finished).toHaveLength(0);
    });
  });

  it('en carga con pages_done = 0 en todas las tablas: cancelar → cancelled, suelta las llaves; una sola campana y un evento', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run, job } = await setupRun(h, h.a, skus('Z', 3), { status: 'applying', heartbeat_at: new Date() });
      // The run is applying (job claimed): the API only leaves the request.
      expect(await asAuthor(h.a, () => env.control.cancel(run.public_id))).toBe('requested');
      expect(await env.redis.get(importCancelKey(run.public_id))).toBe(JOB);
      const asked = await runRow(h, run.id);
      expect(asked.status).toBe('applying');
      // When the person asked stays on the run (audit, §13.3).
      expect(asked.cancel_requested_at).not.toBeNull();

      // The job that owns the run sees the key before its first page.
      const keys = env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]);
      await env.locks.acquireAll(run.public_id, keys);
      expect(await env.runner.execute({ ...job, kind: 'chain' }, JOB)).toBe('cancelled');
      const row = await runRow(h, run.id);
      expect(row).toMatchObject({ status: 'cancelled', completed_at: null, undo_until: null });
      expect(await count(h, `spec_widgets WHERE sku LIKE 'Z-%'`)).toBe(0);
      await legacyFree(env, h.a.store_id);
      expect(await env.redis.get(importCancelKey(run.public_id))).toBeNull();
      expect(env.notified.filter((n) => n.type === 'import_completed')).toEqual([
        expect.objectContaining({ user_ids: [h.a.user_id] }),
      ]);
      expect(env.finished).toEqual([expect.objectContaining({ status: 'cancelled', applied_rows: 0 })]);
    });
  });

  it('la carga sale de applying justo cuando llega «Descartar»: no queda clave vieja que cancele el siguiente «Continuar»', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('V', 2), {
        status: 'applying',
        heartbeat_at: new Date(),
        ...continuation,
      });
      // The load ends `partial` between the read of the request and its SET.
      const set = env.redis.set.bind(env.redis);
      jest.spyOn(env.redis, 'set').mockImplementationOnce(async (...args: any[]) => {
        await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'partial' WHERE id = $1`, run.id);
        return (set as any)(...args);
      });

      await expect(asAuthor(h.a, () => env.control.cancel(run.public_id))).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_NOT_CANCELLABLE',
      });
      expect(await env.redis.get(importCancelKey(run.public_id))).toBeNull();
      expect((await runRow(h, run.id)).status).toBe('partial');
    });
  });

  it('el reconciliador devolvió la carga a «ready» justo cuando llega «Descartar»: se cancela desde ready, sin clave', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('W', 2), { status: 'applying', heartbeat_at: new Date() });
      const set = env.redis.set.bind(env.redis);
      jest.spyOn(env.redis, 'set').mockImplementationOnce(async (...args: any[]) => {
        await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'ready' WHERE id = $1`, run.id);
        return (set as any)(...args);
      });

      expect(await asAuthor(h.a, () => env.control.cancel(run.public_id))).toBe('moved');
      expect((await runRow(h, run.id)).status).toBe('cancelled');
      expect(await env.redis.get(importCancelKey(run.public_id))).toBeNull();
    });
  });

  it('cancelar en carga para al final de la página: la página termina, el run queda partial y la clave se borra', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      let publicId = '';
      const env = await makeEnv(h, [
        widgetHandler('products', {
          onPage: async () => {
            // «Descartar» arrives while page 1 is being written.
            if (envRef) await asAuthor(h.a, () => (envRef as Env).control.cancel(publicId));
          },
        }),
      ]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, skus('S', 250));
      publicId = run.public_id;
      // The job is mid-load: its first page runs with the run `applying`.
      expect(await env.runner.execute(job, JOB)).toBe('partial');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'S-%'`)).toBe(100);
      const row = await runRow(h, run.id);
      expect(row.status).toBe('partial');
      expect(row.undo_until).not.toBeNull();
      expect(await env.redis.get(importCancelKey(run.public_id))).toBeNull();
      expect(await env.redis.get(bulkJobLockKey(h.a.store_id, 'products'))).toBeNull();
      // Bell of the author once; finished event once with the rows written.
      const bells = env.notified.filter((n) => n.type === 'import_completed');
      expect(bells).toHaveLength(1);
      expect(bells[0]).toMatchObject({ user_ids: [h.a.user_id], store_id: h.a.store_id });
      expect(bells[0].title).toMatch(/^Importación #\d+ terminada$/);
      expect(env.finished).toEqual([expect.objectContaining({ status: 'partial', applied_rows: 100 })]);
    });
  });

  // ─── u2-13: a cancelled load can be loaded again ────────────────────────

  /**
   * The REAL «Importar», «Continuar» and launcher over the harness; only the
   * queue is a double: it keeps the job for `work()`, the worker taking it.
   */
  const relaunchEnv = (h: TwoStoreHarness, env: Env) => {
    // «Continuar» compares the undo window with the real time.
    env.clock.current = Date.now();
    const tx = { base: () => h.tx };
    const jobs: { data: ImportApplyJobData; id: string }[] = [];
    const enqueue = jest.fn(async (data: ImportApplyJobData, id: string) => void jobs.push({ data, id }));
    const launcher = new ImportApplyQueueLauncher(tx as any, { enqueue } as any, env.repo);
    env.launcher.launch.mockImplementation((...args: Parameters<ImportApplyQueueLauncher['launch']>) => launcher.launch(...args));
    const prisma = new Proxy(h.tx as any, { get: (target, prop) => (prop === 'withoutScope' ? () => h.tx : target[prop]) });
    // What the preview says has its own specs: here nothing stops the load.
    const view = {
      view: async () => ({ confirm_mode: 'load', tables: [], missing_permissions: [], can_confirm: true }),
      tables: async () => [],
      loadRowLimit: () => null,
      scopedTables: () => [],
      historyToLoad: async () => null,
      hasAiTables: () => false,
      scopedTablesOf: async () => [],
      missingPermissionsOnContinue: async () => [],
      erasedDocument: async () => null,
      stockEntryOnContinue: async () => ({ block: null }),
    };
    const lifecycle = new ImportRunLifecycleService(
      prisma,
      {} as any,
      new ImportRunAccessService(prisma),
      view as any,
      {} as any,
      {} as any,
      launcher,
      { secure: async () => [] } as any,
    );
    return {
      jobs,
      confirm: (publicId: string) => asAuthor(h.a, () => lifecycle.confirm(publicId, { revision: 0 })),
      resume: (publicId: string) => asAuthor(h.a, () => lifecycle.continuePartial(publicId)),
      cancel: (publicId: string) => asAuthor(h.a, () => env.control.cancel(publicId)),
      work: async () => {
        const job = jobs.shift();
        if (!job) throw new Error('no job was enqueued');
        return env.runner.execute(job.data, job.id);
      },
    };
  };

  /** 250 products (3 pages); «Cancelar» arrives while the pages of `cancelOn` are being written. */
  const cancellable = async (h: TwoStoreHarness, prefix: string, cancelOn: number[]) => {
    let page = 0;
    let publicId = '';
    const env = await makeEnv(h, [
      widgetHandler('products', {
        onPage: async () => {
          page += 1;
          if (cancelOn.includes(page)) expect(await w.cancel(publicId)).toBe('requested');
        },
      }),
    ]);
    const w = relaunchEnv(h, env);
    const { run } = await setupRun(h, h.a, skus(prefix, 250), { status: 'ready', apply_job_id: null, confirmed_revision: null });
    publicId = run.public_id;
    const loaded = async () => ({
      rows: await count(h, `spec_widgets WHERE sku LIKE '${prefix}-%'`),
      distinct: await count(h, `(SELECT DISTINCT sku FROM spec_widgets WHERE sku LIKE '${prefix}-%') s`),
      items: await count(h, 'import_run_items WHERE run_id = $1', run.id),
    });
    const stopsAsked = () =>
      (env.audit.log.mock.calls as any[]).filter(([entry]) => entry.action === IMPORT_RUN_CONTROL_AUDIT_ACTIONS.cancelRequested).length;
    return { env, w, run, loaded, stopsAsked };
  };

  const loadedAll = (n: number) => ({ rows: n, distinct: n, items: n });

  it('u2-13 · cancelar tras la primera página y «Continuar»: carga lo que faltaba, cada fila una sola vez', async () => {
    await withTwoStores(async (h) => {
      const { w, run, loaded, stopsAsked } = await cancellable(h, 'CC', [1]);
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('partial');
      expect(await loaded()).toEqual(loadedAll(100));
      const stopped = await runRow(h, run.id);
      expect(stopped.cancel_requested_at).not.toBeNull();

      expect(await w.resume(run.public_id)).toEqual({ status: 'queued' });
      expect((await runRow(h, run.id)).cancel_requested_at).toBeNull();
      expect(await w.work()).toBe('completed');
      expect(await loaded()).toEqual(loadedAll(250));
      const row = await runRow(h, run.id);
      expect(row.status).toBe('completed');
      // The undo window is still the one of the first end, and so is the audit.
      expect(row.undo_until).toEqual(stopped.undo_until);
      expect(stopsAsked()).toBe(1);
    });
  });

  it('u2-13 · cancelar, continuar y cancelar de nuevo: se detiene otra vez en partial; al continuar termina', async () => {
    await withTwoStores(async (h) => {
      const { w, run, loaded, stopsAsked } = await cancellable(h, 'CK', [1, 2]);
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('partial');
      await w.resume(run.public_id);
      expect(await w.work()).toBe('partial');
      expect(await loaded()).toEqual(loadedAll(200));
      // The second request leaves its own time and its own audit entry.
      expect(await runRow(h, run.id)).toMatchObject({ status: 'partial', cancel_requested_at: expect.any(Date) });
      expect(stopsAsked()).toBe(2);

      await w.resume(run.public_id);
      expect(await w.work()).toBe('completed');
      expect(await loaded()).toEqual(loadedAll(250));
    });
  });

  it('u2-13 · cancelar antes de la primera página de una carga que vuelve a ready: «Importar» otra vez la carga', async () => {
    await withTwoStores(async (h) => {
      let fails = true;
      let publicId = '';
      const env = await makeEnv(h, [
        {
          ...widgetHandler('products'),
          // «Cancelar» arrives and the database fails before anything is written.
          prepareTable: async () => {
            if (!fails) return undefined;
            expect(await w.cancel(publicId)).toBe('requested');
            throw new Error('sin conexión');
          },
        } as any,
      ]);
      const w = relaunchEnv(h, env);
      const { run } = await setupRun(h, h.a, skus('CR', 3), { status: 'ready', apply_job_id: null, confirmed_revision: null });
      publicId = run.public_id;
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('ready');
      expect(await runRow(h, run.id)).toMatchObject({ status: 'ready', completed_at: null, cancel_requested_at: expect.any(Date) });

      fails = false;
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('completed');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'CR-%'`)).toBe(3);
    });
  });

  it('u2-13 · cancelar ya relanzada y en la fila: el job no carga nada; la siguiente vez sí', async () => {
    await withTwoStores(async (h) => {
      const { w, run, loaded } = await cancellable(h, 'CQ', [1]);
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('partial');
      await w.resume(run.public_id);
      // After the launch, before the worker takes the job.
      expect(await w.cancel(run.public_id)).toBe('stopped');
      expect(await w.work()).toBe('skipped');
      expect((await runRow(h, run.id)).status).toBe('partial');
      expect(await loaded()).toEqual(loadedAll(100));

      await w.resume(run.public_id);
      expect(await w.work()).toBe('completed');
      expect(await loaded()).toEqual(loadedAll(250));
    });
  });

  it('u2-13 · «Cancelar» lee la carga en la fila justo cuando el job la toma: se detiene sin cargar más; la siguiente vez sí', async () => {
    await withTwoStores(async (h) => {
      const { env, w, run, loaded } = await cancellable(h, 'CJ', [1]);
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('partial');
      await w.resume(run.public_id);
      // The worker claims the run between the read of «Cancelar» and its move.
      const move = env.repo.moveRun.bind(env.repo);
      const claims = jest.spyOn(env.repo, 'moveRun').mockImplementationOnce(async (...args) => {
        expect(await env.repo.claimApplying(h.tx, h.a.store_id, run.id, w.jobs[0].id, new Date(env.clock.now()))).toBe(true);
        return move(...args);
      });
      expect(await w.cancel(run.public_id)).toBe('requested');
      claims.mockRestore();
      expect(await runRow(h, run.id)).toMatchObject({ status: 'applying', cancel_requested_at: expect.any(Date) });
      expect(await w.work()).toBe('partial');
      expect(await loaded()).toEqual(loadedAll(100));

      await w.resume(run.public_id);
      expect(await w.work()).toBe('completed');
      expect(await loaded()).toEqual(loadedAll(250));
    });
  });

  it('u2-13 · una aprobación concedida reanuda la carga aunque antes se hubiera pedido cancelarla', async () => {
    await withTwoStores(async (h) => {
      let pending = true;
      let publicId = '';
      const env = await makeEnv(h, [
        {
          ...widgetHandler('products'),
          requestApprovals: async () => {
            if (!pending) return { required: 2, approved: 2 };
            // «Cancelar» arrives while the load asks for the approval.
            if ((await runRow(h, run.id)).status === 'applying') expect(await w.cancel(publicId)).toBe('requested');
            throw Object.assign(new Error('Esperando aprobación'), {
              name: 'ImportApprovalRequiredError',
              required: 2,
              approved: 0,
              status: 'pending',
            });
          },
        } as any,
      ]);
      const w = relaunchEnv(h, env);
      const { run } = await setupRun(h, h.a, skus('CA', 2), {
        status: 'ready',
        apply_job_id: null,
        confirmed_revision: null,
      });
      publicId = run.public_id;
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('needs_input');
      expect(await runRow(h, run.id)).toMatchObject({ needs_input_reason: 'approval', cancel_requested_at: expect.any(Date) });

      pending = false;
      expect(await env.reconciler.reconcile(new Date(env.clock.now()))).toMatchObject({ approval_resumed: 1 });
      expect(await w.work()).toBe('completed');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'CA-%'`)).toBe(2);
    });
  });

  it('needs_input(approval) con páginas aplicadas: cancelar → partial (nunca cancelled)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run, table } = await setupRun(h, h.a, skus('A', 2), {
        status: 'needs_input',
        needs_input_reason: 'approval',
        apply_job_id: null,
      });
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET apply_cursor = '{"pages_done": 1, "pages_seen": 1}'::jsonb WHERE id = $1`,
        table,
      );
      expect(await asAuthor(h.a, () => env.control.cancel(run.public_id))).toBe('stopped');
      const row = await runRow(h, run.id);
      expect(row.status).toBe('partial');
      // First exit with something written: completed_at and undo_until fixed now.
      expect(row.completed_at).not.toBeNull();
      expect(env.finished).toEqual([expect.objectContaining({ status: 'partial' })]);
    });
  });

  it('reserva de Vex: el evento la entrega una sola vez y la deja en NULL; también en failed', async () => {
    await withTwoStores(async (h) => {
      const env2 = await makeEnv(h, [widgetHandler('products', { failSku: 'BAD' })]);
      // Every row fails: nothing applied → failed (apply_nothing_applied).
      const { run, job } = await setupRun(h, h.a, [{ sku: 'BAD' }], {
        vex_row_reservation: { key: 'vex:rows:conv-1', reserved: 300 },
      });
      expect(await env2.runner.execute(job, JOB)).toBe('failed');
      const row = await runRow(h, run.id);
      expect(row).toMatchObject({ status: 'failed', failure_code: 'apply_nothing_applied', completed_at: null, vex_row_reservation: null });
      expect(env2.finished).toEqual([
        { run_id: run.id, store_id: h.a.store_id, status: 'failed', applied_rows: 0, vex_row_reservation: { key: 'vex:rows:conv-1', reserved: 300 } },
      ]);
      expect(env2.notified.filter((n) => n.type === 'import_completed')).toHaveLength(1);
    });
  });

  // ─── u6-02: the signal of one load never stops the next one ─────────────

  /** Redis answers nothing the next time the signal is deleted (its last step when a load ends). */
  const redisFailsOnDelete = (env: Env, publicId: string) => {
    for (const method of ['del', 'eval'] as const) {
      const real = (env.redis as any)[method].bind(env.redis);
      let failed = false;
      jest.spyOn(env.redis as any, method).mockImplementation(async (...args: any[]) => {
        if (!failed && args.includes(importCancelKey(publicId))) {
          failed = true;
          throw new Error('Connection is closed.');
        }
        return real(...args);
      });
    }
  };

  it('u6-02 · Redis falla al borrar la señal al terminar una carga cancelada: «Continuar» carga lo que faltaba, sin repetir', async () => {
    await withTwoStores(async (h) => {
      const { env, w, run, loaded } = await cancellable(h, 'RF', [1]);
      redisFailsOnDelete(env, run.public_id);
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('partial');
      expect(await loaded()).toEqual(loadedAll(100));
      // The signal of the first load is still in Redis.
      expect(await env.redis.get(importCancelKey(run.public_id))).not.toBeNull();

      env.clock.current += 1;
      await w.resume(run.public_id);
      expect(await w.work()).toBe('completed');
      expect(await loaded()).toEqual(loadedAll(250));
    });
  });

  it('u6-02 · con la señal vieja todavía en Redis, cancelar después de «Continuar» se detiene: en espera y ya cargando', async () => {
    await withTwoStores(async (h) => {
      const { env, w, run, loaded } = await cancellable(h, 'RC', [1, 2]);
      redisFailsOnDelete(env, run.public_id);
      await w.confirm(run.public_id);
      expect(await w.work()).toBe('partial');
      await w.resume(run.public_id);
      // Waiting in the queue.
      expect(await w.cancel(run.public_id)).toBe('stopped');
      expect(await w.work()).toBe('skipped');
      expect(await loaded()).toEqual(loadedAll(100));
      // Already loading: page 2 is written while «Cancelar» arrives.
      await w.resume(run.public_id);
      expect(await w.work()).toBe('partial');
      expect(await loaded()).toEqual(loadedAll(200));
      await w.resume(run.public_id);
      expect(await w.work()).toBe('completed');
      expect(await loaded()).toEqual(loadedAll(250));
    });
  });

  it('u6-02 · una señal con el formato viejo (la API anterior durante el despliegue) detiene la carga', async () => {
    await withTwoStores(async (h) => {
      const { env, w, run, loaded } = await cancellable(h, 'RO', []);
      await w.confirm(run.public_id);
      await env.redis.set(importCancelKey(run.public_id), '1', 'EX', 600);
      // Nothing written yet: it ends discarded.
      expect(await w.work()).toBe('cancelled');
      expect(await loaded()).toEqual(loadedAll(0));
    });
  });

  it('u6-02 · el worker muere en la primera página de un relanzamiento: la señal de la carga anterior no lo descarta', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('RD', 2), {
        status: 'applying',
        apply_job_id: `${JOB}-2`,
        heartbeat_at: new Date(env.clock.now()),
      });
      await env.redis.set(importCancelKey(run.public_id), JOB, 'EX', 600);
      const later = new Date(env.clock.now() + 3 * 60_000);
      expect(await env.reconciler.reconcile(later)).toMatchObject({ back_to_ready: 1, cancelled: 0 });

      // The same death with the signal of THIS load: it ends discarded.
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'applying' WHERE id = $1`, run.id);
      await env.redis.set(importCancelKey(run.public_id), `${JOB}-2`, 'EX', 600);
      expect(await env.reconciler.reconcile(later)).toMatchObject({ back_to_ready: 0, cancelled: 1 });
    });
  });

  it('u6-02 · «Cancelar» de la carga anterior llega tarde, con otra ya en marcha: no la detiene ni borra su cancelación', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('RL', 2), { status: 'applying', heartbeat_at: new Date() });
      const key = importCancelKey(run.public_id);
      const relaunchedBeforeSet = (asked: boolean) => {
        const set = env.redis.set.bind(env.redis);
        jest.spyOn(env.redis, 'set').mockImplementationOnce(async (...args: any[]) => {
          await h.tx.$executeRawUnsafe(
            `UPDATE import_runs SET apply_job_id = $2, cancel_requested_at = ${asked ? 'now()' : 'NULL'} WHERE id = $1`,
            run.id,
            asked ? `${JOB}-3` : `${JOB}-2`,
          );
          return (set as any)(...args);
        });
      };
      const late = () => asAuthor(h.a, () => env.control.cancel(run.public_id));
      relaunchedBeforeSet(false);
      await expect(late()).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_CANCELLABLE' });
      expect(await env.signals.cancelRequested(run.public_id, `${JOB}-2`)).toBe(false);
      expect((await runRow(h, run.id)).cancel_requested_at).toBeNull();

      relaunchedBeforeSet(true);
      await expect(late()).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_CANCELLABLE' });
      expect(await env.redis.get(key)).toBe(`${JOB}-3`);
    });
  });

  it('u6-02 · «Cancelar» de la carga anterior llega tarde, con «Continuar» ya en la fila: esa carga sigue en espera', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('RQ', 2), { status: 'applying', heartbeat_at: new Date(), ...continuation });
      const set = env.redis.set.bind(env.redis);
      jest.spyOn(env.redis, 'set').mockImplementationOnce(async (...args: any[]) => {
        await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'queued', apply_job_id = $2 WHERE id = $1`, run.id, `${JOB}-2`);
        return (set as any)(...args);
      });
      await expect(asAuthor(h.a, () => env.control.cancel(run.public_id))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_CANCELLABLE' });
      expect(await runRow(h, run.id)).toMatchObject({ status: 'queued', apply_job_id: `${JOB}-2` });
      expect(await env.redis.get(importCancelKey(run.public_id))).toBeNull();
    });
  });

  it('u6-02 · la carga termina justo antes de anotar la cancelación: su señal no se vuelve a escribir', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run } = await setupRun(h, h.a, skus('RF', 2), { status: 'applying', heartbeat_at: new Date(), ...continuation });
      const key = importCancelKey(run.public_id);
      const base = env.control['tx'].base.bind(env.control['tx']);
      const ends = jest.spyOn(env.control['tx'], 'base').mockImplementation(() => {
        const client: any = base();
        return new Proxy(client, {
          get: (target, prop) =>
            prop !== 'import_runs'
              ? target[prop]
              : new Proxy(target.import_runs, {
                  get: (runs, method) =>
                    method !== 'updateMany'
                      ? runs[method]
                      : async (args: any) => {
                          // The load ends here and takes its signal away.
                          await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'completed' WHERE id = $1`, run.id);
                          await env.redis.del(key);
                          return runs.updateMany(args);
                        },
                }),
        });
      });
      await asAuthor(h.a, () => env.control.cancel(run.public_id));
      ends.mockRestore();
      expect(await env.redis.get(key)).toBeNull();
    });
  });

  // ─── Analysis cancellation (another process) ────────────────────────────

  it('cancelar con el job de análisis en otro proceso: el siguiente trozo escribe 0 filas y la clave se borra al confirmar', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const run = await h.createRun(h.a, { status: 'analyzing', completed_at: null, undo_until: null, applied_at: null });
      const repo = new ImportStagingRepository(h.tx as any);
      const tenant = { store_id: h.a.store_id, organization_id: h.a.organization_id };
      const tableId = BigInt(run.table_id);
      const chunk = (from: number) =>
        Array.from({ length: 3 }, (_, i) => ({
          row_ref: `r${from + i}`,
          row_number: from + i,
          group_key: null,
          raw: [],
          data: { sku: `W-${from + i}` },
        }));
      expect(await repo.insertChunk(tenant, run.id, tableId, chunk(1) as any, ['analyzing'])).toBe(3);

      // The job is active in the worker: cancel answers at once.
      env.analyzeQueue.getJob.mockResolvedValue({ getState: async () => 'active', remove: jest.fn() } as any);
      const view = await asAuthor(h.a, () => env.runs.cancel(run.public_id));
      expect(view.status).toBe('cancelled');
      expect(await env.redis.get(importCancelKey(run.public_id))).toBe('analysis');
      expect((await runRow(h, run.id)).cancel_requested_at).not.toBeNull();

      // Between two chunks: the conditioned INSERT writes nothing, nor a new table.
      expect(await repo.insertChunk(tenant, run.id, tableId, chunk(4) as any, ['analyzing'])).toBe(0);
      expect(await stagingRows(h, run.id)).toBe(3);

      // The job confirms it stopped: staging gone, key deleted.
      expect(await asAuthor(h.a, () => env.runs.confirmAnalysisStopped(run.id, run.public_id))).toBe(true);
      expect(await stagingRows(h, run.id)).toBe(0);
      expect(await env.redis.get(importCancelKey(run.public_id))).toBeNull();
      expect(env.finished).toEqual([expect.objectContaining({ status: 'cancelled' })]);
    });
  });

  // ─── Close a partial ────────────────────────────────────────────────────

  it('partial → completed (auto_closed) solo pasado undo_until; user_closed en cualquier momento', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const run = await h.createRun(h.a, { status: 'partial' });
      const store = { id: run.id, store_id: h.a.store_id };
      expect(await env.control.closePartial(store, 'auto_closed', new Date())).toBe(false);
      expect((await runRow(h, run.id)).status).toBe('partial');
      const later = new Date(Date.now() + 8 * 24 * 3600 * 1000);
      expect(await env.control.closePartial(store, 'auto_closed', later)).toBe(true);
      expect(await runRow(h, run.id)).toMatchObject({ status: 'completed', close_reason: 'auto_closed' });
      // Not a first end (completed_at was already set): no second event.
      expect(env.finished).toHaveLength(0);

      const other = await h.createRun(h.a, { status: 'partial' });
      expect(await env.control.closePartial({ id: other.id, store_id: h.a.store_id }, 'user_closed')).toBe(true);
      expect(await runRow(h, other.id)).toMatchObject({ status: 'completed', close_reason: 'user_closed' });
    });
  });

  it('cerrar un partial con una página cortada reconoce lo que dejó en la misma transacción; si ya no es partial, no lo mira (u6-32)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run, table } = await setupRun(h, h.a, skus('C', 3), { status: 'partial', ...continuation, counters: { created: 1 } });
      const ids = (await h.tx.$queryRawUnsafe<{ id: bigint }[]>(`SELECT id FROM import_staging_rows WHERE run_id = $1 ORDER BY id`, run.id)).map((r) => Number(r.id));
      // The first row was in no cut page: nobody marked it.
      const mark = { last_row_id: String(ids[0]), at: [FIRST_DONE.toISOString()], missing: ids.slice(1), keyless: [] };
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET page_mark = $2::jsonb, row_ledger = '{"received":3,"first_row":1,"last_row":3,"discarded":[]}'::jsonb WHERE id = $1`,
        table,
        JSON.stringify(mark),
      );
      const store = { id: run.id, store_id: h.a.store_id };
      const later = new Date(Date.now() + 8 * 24 * 3_600_000);
      const adopt = jest.spyOn(env.interrupted, 'adopt');

      expect(await env.control.closePartial({ ...store, store_id: h.b.store_id }, 'auto_closed', later)).toBe(false);
      expect(await env.control.closePartial(store, 'auto_closed', new Date())).toBe(false);
      await continueRun(h, run.id, JOB);
      expect(await env.control.closePartial(store, 'auto_closed', later)).toBe(false);
      expect(adopt).not.toHaveBeenCalled();
      expect(await count(h, `import_staging_rows WHERE run_id = $1 AND status = 'error'`, run.id)).toBe(0);

      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'partial' WHERE id = $1`, run.id);
      adopt.mockRejectedValueOnce(new Error('sin conexión'));
      await expect(env.control.closePartial(store, 'auto_closed', later)).rejects.toThrow('sin conexión');
      expect(await runRow(h, run.id)).toMatchObject({ status: 'partial', close_reason: null });

      // This handler cannot recognise its records: they stay to check, never as created.
      expect(await env.control.closePartial(store, 'auto_closed', later)).toBe(true);
      expect(await runRow(h, run.id)).toMatchObject({ status: 'completed', close_reason: 'auto_closed', counters: { created: 1, errors: 2 } });
      const rows = await h.tx.import_row_outcomes.findMany({ where: { run_id: run.id, store_id: h.a.store_id }, orderBy: { row_number: 'asc' } });
      expect(rows.map((r) => [r.outcome, r.failure_code])).toEqual([['pending', null], ['error', 'IMPORT_ROW_INTERRUPTED'], ['error', 'IMPORT_ROW_INTERRUPTED']]);
      expect(await count(h, 'import_tables WHERE id = $1 AND page_mark IS NULL', table)).toBe(1);
    });
  });

  // ─── Retry rows with errors ─────────────────────────────────────────────

  it('QUI-1471 · tras «Continuar» fallan filas nuevas: «Corregir ahora» lleva solo esas, también con la vista previa del hijo ya borrada', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products', { failSku: 'Z-2' })]);
      const { run, job } = await setupRun(h, h.a, skus('Z', 3));
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      const retry = () => asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      const rowsOf = async (public_id: string) =>
        (await h.tx.$queryRawUnsafe<any[]>(
          `SELECT s.data ->> 'sku' AS sku, r.id, s.row_number FROM import_staging_rows s JOIN import_runs r ON r.id = s.run_id WHERE r.public_id = $1::uuid ORDER BY s.row_number`,
          public_id,
        ));
      const first = await retry();
      const [taken] = await rowsOf(first.public_id);
      expect(taken.sku).toBe('Z-2');
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'completed', completed_at = now() WHERE id = $1`, taken.id);

      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET status = 'error' WHERE run_id = $1 AND data ->> 'sku' = 'Z-3'`, run.id);
      const second = await retry();
      expect(second.public_id).not.toBe(first.public_id);
      const next = await rowsOf(second.public_id);
      expect(next.map((row) => row.sku)).toEqual(['Z-3']);
      // Still open: the same one. Loaded, and nothing new failed: the last one.
      expect((await retry()).public_id).toBe(second.public_id);
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'completed', completed_at = now() WHERE id = $1`, next[0].id);
      expect((await retry()).public_id).toBe(second.public_id);

      // Their previews are purged: the results still tell which rows they took.
      for (const row of [taken, next[0]]) {
        await h.tx.$executeRawUnsafe(
          `INSERT INTO import_row_outcomes (run_id, store_id, organization_id, source_id, table_key, row_number, outcome, updated_at)
            SELECT t.run_id, t.store_id, t.organization_id, t.source_id, t.table_key, $2::int, 'created', now() FROM import_tables t WHERE t.run_id = $1 ON CONFLICT DO NOTHING`,
          row.id, row.row_number,
        );
        await h.tx.$executeRawUnsafe(`DELETE FROM import_staging_rows WHERE run_id = $1`, row.id);
      }
      expect((await retry()).public_id).toBe(second.public_id);
      expect(await count(h, 'import_runs WHERE parent_run_id = $1', run.id)).toBe(2);
    });
  });

  it('«Reintentar filas con error» crea un run hijo ready con solo esas filas; repetir responde el mismo hijo', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products', { failSku: 'Y-2' })]);
      const { run, job } = await setupRun(h, h.a, skus('Y', 3));
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(await count(h, `import_staging_rows WHERE run_id = $1 AND status = 'error'`, run.id)).toBe(1);

      const child = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      const [row] = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT id, status, parent_run_id, store_id, user_id, row_count FROM import_runs WHERE public_id = $1::uuid`,
        child.public_id,
      );
      expect(row).toMatchObject({ status: 'ready', parent_run_id: run.id, store_id: h.a.store_id, user_id: h.a.user_id, row_count: 1 });
      const rows = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT data, status, errors FROM import_staging_rows WHERE run_id = $1`,
        row.id,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].data).toMatchObject({ sku: 'Y-2' });
      expect(rows[0].status).toBe('error');
      expect(rows[0].errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'IMPORT_ROW_INVALID' })]));
      expect(await count(h, `import_tables WHERE run_id = $1 AND target_key = 'products'`, row.id)).toBe(1);
      // The parent is untouched.
      expect(await count(h, 'import_staging_rows WHERE run_id = $1', run.id)).toBe(3);

      const again = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      expect(again.public_id).toBe(child.public_id);

      // The child loaded its rows: retrying the parent again never creates a
      // second child with the same rows (no duplicates).
      await h.tx.$executeRawUnsafe(
        `UPDATE import_runs SET status = 'completed', completed_at = now() WHERE id = $1`,
        row.id,
      );
      const afterLoad = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      expect(afterLoad.public_id).toBe(child.public_id);
      expect(await count(h, 'import_runs WHERE parent_run_id = $1', run.id)).toBe(1);

      // Fully undone, the rows can be retried in a new child.
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'reverted' WHERE id = $1`, row.id);
      const fresh = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      expect(fresh.public_id).not.toBe(child.public_id);
      expect(await count(h, 'import_runs WHERE parent_run_id = $1', run.id)).toBe(2);
      // Another store never sees the parent.
      await expect(asAuthor(h.b, () => env.control.retryErrors(run.public_id))).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_NOT_FOUND',
      });
    });
  });

  // ─── u6-01 (D21): the retry works on the parent's kept original ─────────

  /** The real confirmation, archive and release over the harness transaction. */
  const archiveEnv = (h: TwoStoreHarness, env: Env) => {
    const store = versionedS3();
    const client = new Proxy(h.tx as any, {
      get: (target, prop) => (prop === '$transaction' ? (fn: (tx: any) => unknown) => fn(h.tx) : target[prop]),
    });
    const prisma = new Proxy(client, { get: (target, prop) => (prop === 'withoutScope' ? () => client : target[prop]) });
    const alerts = { capture: jest.fn() };
    const release = new ImportSourceArchiveReleaseService(prisma, store.s3, alerts as any);
    const archive = new ImportSourceArchiveService(
      prisma,
      store.s3,
      env.redis as any,
      release,
      new ImportRunAccessService(prisma),
      env.audit as any,
      alerts as any,
    );
    for (const s of [release, archive]) (s as any).logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    const lifecycle = confirmService(prisma, archive, { launch: jest.fn(async () => undefined) });
    /** «Importar» and then the worker with the job it launched. */
    const load = async (publicId: string, runId: number, base: any, jobId: string) => {
      const res = await asAuthor(h.a, () => lifecycle.confirm(publicId, { revision: 0 }));
      await h.tx.import_runs.updateMany({ where: { id: runId, store_id: h.a.store_id }, data: { apply_job_id: jobId } });
      const outcome = await env.runner.execute({ ...base, run_id: runId, public_id: publicId, request_id: `import-run-${publicId}` }, jobId);
      return { res, outcome };
    };
    const sourcesOf = (runId: number) =>
      h.tx.import_sources.findMany({ where: { run_id: runId, store_id: h.a.store_id }, orderBy: { id: 'asc' } });
    return { ...store, alerts, release, archive, lifecycle, load, sourcesOf };
  };

  /** A loaded parent with 3 rows in error, its original kept. */
  const parentWithErrors = async (h: TwoStoreHarness) => {
    const handler = widgetHandler('products');
    const apply = handler.applyPage.bind(handler);
    handler.applyPage = async (rows, ctx) => {
      const bad = rows.filter((r) => (r.data as { price?: string }).price === '-1');
      const good = rows.filter((r) => !bad.includes(r));
      return [
        ...(good.length ? await apply(good, ctx) : []),
        ...bad.map((r) => ({
          row_id: BigInt(r.id),
          status: 'error' as const,
          error: { code: 'IMPORT_ROW_INVALID' as const, message: 'Precio inválido' },
        })),
      ];
    };
    const env = await makeEnv(h, [handler]);
    const w = archiveEnv(h, env);
    const rows = [...skus('OK', 2), ...['R-1', 'R-2', 'R-3'].map((sku) => ({ sku, price: '-1' }))];
    const { run, job, source } = await setupRun(h, h.a, rows, { status: 'ready', apply_job_id: null, confirmed_revision: null });
    const working = `imports/${run.organization_id}/${run.store_id}/${run.public_id}/${sha(ARCHIVE_FILE)}`;
    w.bucket.seed(working, ARCHIVE_FILE, 'text/csv');
    await h.tx.import_sources.updateMany({
      where: { id: source, store_id: run.store_id },
      data: { s3_key: working, sha256: sha(ARCHIVE_FILE), size_bytes: BigInt(ARCHIVE_FILE.length), mime: 'text/csv' },
    });
    expect((await w.load(run.public_id, run.id, job, JOB)).outcome).toBe('completed');
    // The working copy goes at the end of the load (u2-06).
    await h.tx.import_sources.updateMany({
      where: { id: source, store_id: run.store_id },
      data: { s3_key: null, storage_status: 'deleted', delete_reason: 'load_finished', deleted_at: new Date() },
    });
    const child = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
    const childRow = await h.tx.import_runs.findFirstOrThrow({ where: { public_id: child.public_id, store_id: h.a.store_id } });
    const fix = () =>
      h.tx.$executeRawUnsafe(
        `UPDATE import_staging_rows SET status = 'valid', errors = '[]'::jsonb, data = data || '{"price":"900"}'::jsonb WHERE run_id = $1`,
        childRow.id,
      );
    return { env, w, run, job, source, child: childRow, key: importSourceArchiveKey(run, source), fix };
  };

  it('u6-01 · 3 filas con error → corregir → confirmar → 3 creadas, sin volver a subir ni copiar el archivo', async () => {
    await withTwoStores(async (h) => {
      const { w, job, run, source, child, key, fix } = await parentWithErrors(h);
      expect(await count(h, 'spec_widgets WHERE store_id = $1', h.a.store_id)).toBe(2);
      const [inherited] = await w.sourcesOf(child.id);
      expect(inherited).toMatchObject({ archive_key: key, archived_at: expect.any(Date), s3_key: null, storage_status: 'deleted' });
      await fix();
      const { res, outcome } = await w.load(child.public_id, child.id, job, 'import-apply-u601-child');
      expect(res).toEqual({ revision: 0, confirmed_revision: 0, status: 'queued' });
      expect(outcome).toBe('completed');
      expect(await count(h, `spec_widgets WHERE store_id = $1 AND sku LIKE 'R-%'`, h.a.store_id)).toBe(3);
      expect(w.bucket.sent.filter((c) => c.name === 'CopyObjectCommand')).toHaveLength(1);
      expect(w.bucket.liveKeys().filter((k) => k.startsWith('imports-archive/'))).toEqual([key]);

      // The original, from the import and from its retry; never from store B.
      for (const [publicId, sourceId] of [[run.public_id, source], [child.public_id, inherited.id]] as const) {
        const file = await asAuthor(h.a, () => w.archive.download(publicId, String(sourceId)));
        expect(sha(Buffer.concat(await file.body.toArray()))).toBe(sha(ARCHIVE_FILE));
        await expect(asAuthor(h.b, () => w.archive.download(publicId, String(sourceId)))).rejects.toMatchObject({
          errorCode: 'IMPORT_RUN_NOT_FOUND',
        });
      }
      // A row of store B with the same key is not this store's to mark.
      const foreign = await setupRun(h, h.b, skus('B', 1), { status: 'completed' });
      await h.tx.import_sources.updateMany({
        where: { id: foreign.source, store_id: h.b.store_id },
        data: { archive_key: key, archived_at: new Date() },
      });
      // Deleting it from the retry marks both, and takes it from both.
      await asAuthor(h.a, () => w.archive.remove(child.public_id, String(inherited.id), 'ELIMINAR'));
      expect(w.bucket.versionsOf(key)).toHaveLength(0);
      const marked = await h.tx.import_sources.findMany({ where: { archive_key: key }, orderBy: { id: 'asc' } });
      expect(marked.map((s) => [s.id, s.archive_deleted_by])).toEqual([
        [source, h.a.user_id],
        [inherited.id, h.a.user_id],
        [foreign.source, null],
      ]);
      await expect(asAuthor(h.a, () => w.archive.download(run.public_id, String(source)))).rejects.toMatchObject({
        errorCode: 'IMPORT_SOURCE_NOT_FOUND',
      });
      expect(await count(h, 'spec_widgets WHERE store_id = $1', h.a.store_id)).toBe(5);
    });
  });

  it('u6-01 · cancelar, vencer o barrer el hijo no borra la copia del padre', async () => {
    await withTwoStores(async (h) => {
      const { w, child, run, key } = await parentWithErrors(h);
      for (const status of ['cancelled', 'expired']) {
        await h.tx.import_runs.updateMany({ where: { id: child.id, store_id: h.a.store_id }, data: { status } });
        await w.release.onRunFinished({ run_id: child.id, store_id: h.a.store_id } as any);
        await w.release.sweep(new Date(Date.now() + 48 * 3_600_000));
        expect(w.bucket.versionsOf(key)).toHaveLength(1);
      }
      expect((await w.sourcesOf(run.id))[0].archive_key).toBe(key);
    });
  });

  it('u6-01 · original del padre ya eliminado: el hijo se carga, con aviso; si la copia se perdió, no se carga', async () => {
    await withTwoStores(async (h) => {
      const { w, job, child, source, key, fix } = await parentWithErrors(h);
      await fix();
      const lost = w.bucket.versionsOf(key);
      await w.s3.deleteFile(key, lost[0].versionId);
      await expect(asAuthor(h.a, () => w.lifecycle.confirm(child.public_id, { revision: 0 }))).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_STATE_CONFLICT',
        response: { message: expect.stringContaining('elimine su archivo original') },
      });
      expect((await runRow(h, child.id)).status).toBe('ready');
      expect(w.alerts.capture).toHaveBeenCalledTimes(1);

      await h.tx.import_sources.updateMany({
        where: { store_id: h.a.store_id, archive_key: key },
        data: { archive_deleted_at: new Date(), archive_deleted_by: h.a.user_id },
      });
      const { res, outcome } = await w.load(child.public_id, child.id, job, 'import-apply-u601-child');
      expect(res.notices).toEqual([
        {
          code: 'original_deleted',
          message: 'El archivo original ya se eliminó. Puedes cargar estas filas, pero no quedará copia.',
        },
      ]);
      expect(outcome).toBe('completed');
      expect(source).toBeGreaterThan(0);
    });
  });

  it('u6-01 · un reintento creado después de eliminar el original también lo sabe', async () => {
    await withTwoStores(async (h) => {
      const { env, w, child, run, source } = await parentWithErrors(h);
      await h.tx.import_runs.updateMany({ where: { id: child.id, store_id: h.a.store_id }, data: { status: 'cancelled' } });
      await h.tx.import_sources.updateMany({
        where: { id: source, store_id: h.a.store_id },
        data: { archive_deleted_at: new Date(), archive_deleted_by: h.a.user_id },
      });
      const again = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      const row = await h.tx.import_runs.findFirstOrThrow({ where: { public_id: again.public_id, store_id: h.a.store_id } });
      expect((await w.sourcesOf(row.id))[0]).toMatchObject({
        archive_deleted_at: expect.any(Date),
        archive_deleted_by: h.a.user_id,
      });
    });
  });

  it('u6-23 · el reintento hereda las filas leídas sin copiarlas otra vez; eliminar el original se las lleva', async () => {
    await withTwoStores(async (h) => {
      const { env, w, job, run, source, child, key } = await parentWithErrors(h);
      const rowsKey = importRowsArchiveKey(run, source);
      const read = [{ table_key: 'ai-p1', row_number: 1, page: 1, headers: ['SKU'], cells: ['R-1'] }];
      await w.s3.putObjectEncrypted(rowsKey, gzipSync(`${JSON.stringify(read[0])}\n`), 'application/gzip');
      await h.tx.import_sources.updateMany({ where: { id: source, store_id: h.a.store_id }, data: { archive_rows_key: rowsKey } });
      await h.tx.import_runs.updateMany({ where: { id: child.id, store_id: h.a.store_id }, data: { status: 'cancelled' } });
      const again = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      const row = await h.tx.import_runs.findFirstOrThrow({ where: { public_id: again.public_id, store_id: h.a.store_id } });
      const [inherited] = await w.sourcesOf(row.id);
      expect(inherited).toMatchObject({ archive_key: key, archive_rows_key: rowsKey });

      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET status = 'valid', errors = '[]'::jsonb, data = data || '{"price":"900"}'::jsonb WHERE run_id = $1`, row.id);
      const written = w.bucket.sent.filter((c) => c.name === 'PutObjectCommand').length;
      expect((await w.load(row.public_id, row.id, job, 'import-apply-u623-child')).outcome).toBe('completed');
      expect(w.bucket.sent.filter((c) => c.name === 'PutObjectCommand')).toHaveLength(written);
      expect(await asAuthor(h.a, () => w.archive.rows(row.public_id, String(inherited.id)))).toEqual(read);

      await asAuthor(h.a, () => w.archive.remove(row.public_id, String(inherited.id), 'ELIMINAR'));
      expect(w.bucket.liveKeys().filter((k) => k.startsWith('imports-archive/'))).toEqual([]);
    });
  });

  it('u6-23 · reintentar después de la purga: el archivo sigue pidiendo solo el permiso que pedía', async () => {
    await withTwoStores(async (h) => {
      const { env, w, run, child, source } = await parentWithErrors(h);
      await h.tx.import_runs.updateMany({ where: { id: child.id, store_id: h.a.store_id }, data: { status: 'cancelled' } });
      // As the purge leaves a sheet that only asked for the one of employees.
      await h.tx.import_tables.updateMany({
        where: { run_id: run.id, store_id: h.a.store_id },
        data: { is_payroll: true, column_map: [], decided_by: { archive_permissions: ['store:payroll:employees:read'], notices: [] } },
      });
      const again = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      const row = await h.tx.import_runs.findFirstOrThrow({ where: { public_id: again.public_id, store_id: h.a.store_id } });
      const table = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: row.id, store_id: h.a.store_id } });
      expect(table.decided_by).toEqual({ archive_permissions: ['store:payroll:employees:read'] });
      const [inherited] = await w.sourcesOf(row.id);
      for (const [publicId, id] of [[again.public_id, inherited.id], [run.public_id, source]] as const) {
        const error = await asAuthor(h.a, () => w.archive.download(publicId, String(id))).then(() => null, (e) => e);
        expect(error.getResponse().details.missing_permissions).toEqual([{ permission: 'store:payroll:employees:read' }]);
      }
    });
  });

  it('u6-23 · reintento de una tabla escrita a mano: el original se descarga sin permiso de nómina si el padre leyó el archivo y no la tiene', async () => {
    await withTwoStores(async (h) => {
      const { w, run, source, child } = await parentWithErrors(h);
      const [inherited] = await w.sourcesOf(child.id);
      const parentTable = { run_id: run.id, store_id: h.a.store_id };
      await h.tx.import_tables.updateMany({ where: { run_id: child.id, store_id: h.a.store_id }, data: { is_manual: true, table_key: 'm1' } });
      const both = async () => {
        const out: (number | 'ok')[] = [];
        for (const [publicId, id] of [[child.public_id, inherited.id], [run.public_id, source]] as const) {
          out.push(await asAuthor(h.a, () => w.archive.download(publicId, String(id))).then(() => 'ok' as const, (e) => e.getStatus()));
        }
        return out;
      };
      expect(await both()).toEqual(['ok', 'ok']);
      // It had payroll: from either of them it asks for its permission.
      await h.tx.import_tables.updateMany({ where: parentTable, data: { unsupported_kind: SETTLED_PAYROLL.kind } });
      expect(await both()).toEqual([403, 403]);
      // Nobody read a table of it: what it holds is not known.
      await h.tx.import_tables.updateMany({ where: parentTable, data: { unsupported_kind: null, is_manual: true, table_key: 'm1' } });
      expect(await both()).toEqual([403, 403]);
    });
  });

  it('«Reintentar filas con error» lleva al hijo las decisiones ya tomadas (del run y de la tabla); las obsoletas no', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products', { failSku: 'W-2' })]);
      const { run, job } = await setupRun(h, h.a, skus('W', 3));
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      const [table] = await h.tx.$queryRawUnsafe<any[]>(`SELECT id FROM import_tables WHERE run_id = $1`, run.id);
      const decide = (tableId: bigint | null, kind: string, status: string) =>
        h.tx.$executeRawUnsafe(
          `INSERT INTO import_decisions (run_id, store_id, organization_id, table_id, kind, impact, options, chosen, chosen_by, chosen_at, status)
           VALUES ($1, $2, $3, $4, $5, 'high', '[]'::jsonb, '{"value":"2026-12-01"}'::jsonb, 'user', now(), $6)`,
          run.id,
          h.a.store_id,
          h.a.organization_id,
          tableId,
          kind,
          status,
        );
      await decide(null, 'accounting_date', 'resolved');
      await decide(table.id, 'movement', 'resolved');
      await decide(table.id, 'old_choice', 'obsolete');

      const child = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      const [childRun] = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT id FROM import_runs WHERE public_id = $1::uuid`,
        child.public_id,
      );
      const [childTable] = await h.tx.$queryRawUnsafe<any[]>(`SELECT id FROM import_tables WHERE run_id = $1`, childRun.id);
      const copied = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT kind, table_id, store_id, status, chosen, chosen_by FROM import_decisions WHERE run_id = $1 ORDER BY id`,
        childRun.id,
      );
      expect(copied).toEqual([
        expect.objectContaining({ kind: 'accounting_date', table_id: null, store_id: h.a.store_id, status: 'resolved', chosen_by: 'user' }),
        expect.objectContaining({ kind: 'movement', table_id: childTable.id, status: 'resolved', chosen: { value: '2026-12-01' } }),
      ]);
      // The parent keeps its own three.
      expect(await count(h, 'import_decisions WHERE run_id = $1', run.id)).toBe(3);
    });
  });

  it('el hijo se revisa y se confirma de nuevo: no hereda el modo del padre, y un kardex lo sigue siendo (u6-00)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products', { failSku: 'K-2' })]);
      const { run, job } = await setupRun(h, h.a, skus('K', 2), {
        context: { module: 'products', confirm: { mode: 'load', skip_invalid: true } },
      });
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET decided_by = '{"stock_history": true, "notices": []}'::jsonb WHERE run_id = $1`,
        run.id,
      );
      const child = await asAuthor(h.a, () => env.control.retryErrors(run.public_id));
      const [row] = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT r.context, t.decided_by FROM import_runs r JOIN import_tables t ON t.run_id = r.id WHERE r.public_id = $1::uuid`,
        child.public_id,
      );
      expect(row.context).toMatchObject({ module: 'products' });
      expect(row.context).not.toHaveProperty('confirm');
      expect(row.decided_by).toEqual({ stock_history: true });
      const [parent] = await h.tx.$queryRawUnsafe<any[]>(`SELECT context FROM import_runs WHERE id = $1`, run.id);
      expect(parent.context.confirm.mode).toBe('load');
    });
  });

  it('sin filas con error, «Reintentar» responde 409', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const { run, job } = await setupRun(h, h.a, skus('N', 2));
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await expect(asAuthor(h.a, () => env.control.retryErrors(run.public_id))).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_STATE_CONFLICT',
      });
      expect(importLockValue(run.public_id)).toBe(`import:${run.public_id}`);
    });
  });
});
