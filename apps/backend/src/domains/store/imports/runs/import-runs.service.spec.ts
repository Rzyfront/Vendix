import { RequestContextService } from '@common/context/request-context.service';
import {
  IMPORT_PERMISSIONS,
  IMPORT_RUN_STATUSES,
  IMPORT_RUN_TERMINAL_STATUSES,
  type ImportRunStatus,
} from '../contracts/imports-contract';
import { FakeRedis } from '../apply/import-apply.fakes-spec';
import { importCancelKey } from '../contracts/imports-contract';
import { ImportRunsService } from './import-runs.service';
import type { ImportRunMove } from './import-run-hooks';
import {
  IMPORT_RUN_NEXT_NUMBER_SQL,
  IMPORT_RUN_NUMBER_LOCK_SQL,
} from './import-run-number';
import {
  IMPORT_RUN_TRANSITIONS,
  canTransitionImportRun,
} from './import-run-state';

/**
 * T0.5 (odd/tasks/importador-universal.md §2.1 etapa 0, §5, §7).
 *
 * Como dueño de una tienda en el panel, quiero que al abrir una importación
 * se cree un run que solo yo (o quien tenga el historial) pueda consultar por
 * su identificador público, y poder cancelarlo mientras se analiza o en la
 * vista previa, para que nadie de otra tienda vea mis archivos y nada se
 * escriba si me arrepiento.
 */

const STORE = 7;
const ORG = 3;
const OWNER_USER = 42;
const OTHER_USER = 43;
const PUBLIC_ID = '0b1e8a52-6a3c-4c7e-9d3a-2f1c7c1d9e01';

type Row = Record<string, any>;

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, value]) =>
    value && typeof value === 'object' && 'in' in value
      ? (value.in as unknown[]).includes(row[key])
      : row[key] === value,
  );

/** In-memory StorePrismaService: injects the context's store like the real one. */
function fakePrisma() {
  const state = { runs: [] as Row[], sources: [] as Row[], staging: [] as Row[] };
  let nextId = 100;
  const store = () => RequestContextService.getContext()?.store_id;
  const scoped = (rows: Row[], where: Row = {}) =>
    rows.filter((r) => r.store_id === store() && matches(r, where));
  /**
   * Interactive transaction of the unscoped client. `pg_advisory_xact_lock`
   * is modelled as a real per-store mutex held until the transaction ends;
   * the MAX and the INSERT yield to the event loop, so without the lock two
   * concurrent creations would read the same MAX.
   */
  const calls: string[] = [];
  const locks = new Map<number, Promise<void>>();
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const transaction = jest.fn(async (fn: (tx: Row) => Promise<unknown>) => {
    const releases: Array<() => void> = [];
    const tx = {
      $executeRawUnsafe: jest.fn(async (sql: string, storeId: number) => {
        expect(sql).toBe(IMPORT_RUN_NUMBER_LOCK_SQL);
        calls.push(`lock:${storeId}`);
        const previous = locks.get(storeId) ?? Promise.resolve();
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        locks.set(storeId, previous.then(() => held));
        releases.push(release);
        await previous;
        return 1;
      }),
      $queryRawUnsafe: jest.fn(async (sql: string, storeId: number) => {
        expect(sql).toBe(IMPORT_RUN_NEXT_NUMBER_SQL);
        calls.push(`max:${storeId}`);
        await tick();
        const numbers = state.runs
          .filter((r) => r.store_id === storeId)
          .map((r) => Number(r.number ?? 0));
        return [{ next: (numbers.length ? Math.max(...numbers) : 0) + 1 }];
      }),
      import_runs: {
        create: jest.fn(async ({ data }: Row) => {
          calls.push(`create:${data.store_id}`);
          await tick();
          if (
            state.runs.some(
              (r) => r.store_id === data.store_id && r.number === data.number,
            )
          ) {
            throw Object.assign(new Error('Unique constraint failed'), {
              code: 'P2002',
            });
          }
          const row = {
            id: nextId++,
            public_id: PUBLIC_ID,
            ai_usage: { classifier_calls: 0, llm_tokens: 0, units_charged: 0 },
            created_at: new Date('2026-12-07T10:00:00Z'),
            updated_at: new Date('2026-12-07T10:00:00Z'),
            context: null,
            ...data,
          };
          state.runs.push(row);
          return { ...row };
        }),
      },
    };
    try {
      return await fn(tx);
    } finally {
      releases.forEach((release) => release());
    }
  });
  const prisma = {
    withoutScope: () => ({ $transaction: transaction }),
    import_runs: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const row = scoped(state.runs, where)[0];
        return row ? { ...row } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const rows = scoped(state.runs, where);
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    import_sources: {
      findMany: jest.fn(async ({ where }: Row) => scoped(state.sources, where)),
    },
    import_staging_rows: {
      deleteMany: jest.fn(async ({ where }: Row) => {
        const doomed = scoped(state.staging, where);
        state.staging = state.staging.filter((r) => !doomed.includes(r));
        return { count: doomed.length };
      }),
    },
  };
  return { prisma, state, calls, transaction };
}

const ctx = (over: Row = {}) => ({
  is_super_admin: false,
  is_owner: false,
  store_id: STORE,
  organization_id: ORG,
  user_id: OWNER_USER,
  roles: ['owner'],
  permissions: [IMPORT_PERMISSIONS.use],
  request_id: 'req-1',
  ...over,
});

const as = <T>(over: Row, fn: () => Promise<T>) =>
  RequestContextService.runIsolated(ctx(over), fn);

describe('ImportRunsService', () => {
  let prisma: ReturnType<typeof fakePrisma>['prisma'];
  let state: ReturnType<typeof fakePrisma>['state'];
  let calls: string[];
  let transaction: ReturnType<typeof fakePrisma>['transaction'];
  let queue: { add: jest.Mock; getJob: jest.Mock };
  let limits: { consumeHourlyRun: jest.Mock };
  let audit: { log: jest.Mock };
  let redis: FakeRedis;
  let moves: ImportRunMove[];
  let service: ImportRunsService;
  let aiLane: { removeResume: jest.Mock };

  const seedRun = (over: Row = {}): Row => {
    const row = {
      id: 500,
      public_id: PUBLIC_ID,
      store_id: STORE,
      organization_id: ORG,
      user_id: OWNER_USER,
      origin: 'ui',
      context: null,
      status: 'analyzing',
      revision: 0,
      stage_progress: [],
      ai_usage: {},
      expires_at: null,
      created_at: new Date('2026-12-07T10:00:00Z'),
      updated_at: new Date('2026-12-07T10:00:00Z'),
      ...over,
    };
    state.runs.push(row);
    return row;
  };

  beforeEach(() => {
    ({ prisma, state, calls, transaction } = fakePrisma());
    queue = { add: jest.fn(async () => ({ id: 'job' })), getJob: jest.fn() };
    limits = { consumeHourlyRun: jest.fn(async () => true) };
    audit = { log: jest.fn(async () => undefined) };
    redis = new FakeRedis();
    moves = [];
    aiLane = { removeResume: jest.fn(async () => true) };
    service = new ImportRunsService(
      prisma as any,
      queue as any,
      limits as any,
      audit as any,
      redis as any,
      { afterMove: jest.fn(async (m: ImportRunMove) => void moves.push(m)) } as never,
      aiLane as never,
    );
  });

  describe('crear (POST store/imports)', () => {
    it('crea el run en «uploaded», encola el análisis con el snapshot del usuario y audita import.started', async () => {
      const view = await as({}, () =>
        service.create({ context: { module: 'products' }, origin: 'ui' }),
      );

      expect(view).toMatchObject({
        public_id: PUBLIC_ID,
        status: 'uploaded',
        revision: 0,
        origin: 'ui',
        context: { module: 'products' },
      });
      expect(view.stage_progress.map((s) => s.stage)).toEqual([
        'reading',
        'detecting',
        'classifying',
        'relating',
        'validating',
      ]);
      expect(view.expires_at).not.toBeNull();

      const run = state.runs[0];
      expect(run).toMatchObject({
        store_id: STORE,
        organization_id: ORG,
        user_id: OWNER_USER,
        status: 'uploaded',
      });

      expect(queue.add).toHaveBeenCalledTimes(1);
      const [name, data, opts] = queue.add.mock.calls[0];
      expect(name).toBe('analyze');
      expect(data).toMatchObject({
        run_id: run.id,
        public_id: PUBLIC_ID,
        store_id: STORE,
        organization_id: ORG,
        user_id: OWNER_USER,
        roles: ['owner'],
        permissions: [IMPORT_PERMISSIONS.use],
        request_id: `import-run-${PUBLIC_ID}`,
        revision: 0,
      });
      expect(opts.jobId).toBe(`analyze-${PUBLIC_ID}-r0`);

      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'import.started',
          resource: 'import_run',
          resourceId: run.id,
          storeId: STORE,
          userId: OWNER_USER,
          metadata: expect.objectContaining({
            public_id: PUBLIC_ID,
            origin: 'ui',
            context: { module: 'products' },
          }),
        }),
      );
    });

    it('la vista nunca expone ids numéricos (run, tienda, organización ni usuario)', async () => {
      const view = await as({}, () => service.create({ origin: 'ui' }));
      const keys = Object.keys(view);
      for (const key of ['id', 'run_id', 'store_id', 'organization_id', 'user_id']) {
        expect(keys).not.toContain(key);
      }
      expect(JSON.stringify(view)).not.toContain('"store_id"');
    });

    it('con 20 runs en la hora responde 429 IMPORT_RUN_RATE_LIMITED y no crea ni encola nada', async () => {
      limits.consumeHourlyRun.mockResolvedValueOnce(false);

      await expect(
        as({}, () => service.create({ origin: 'ui' })),
      ).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_RATE_LIMITED',
      });
      expect(limits.consumeHourlyRun).toHaveBeenCalledWith(STORE);
      expect(state.runs).toHaveLength(0);
      expect(queue.add).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('si la cola falla, el run queda «failed» y responde IMPORT_RUN_ENQUEUE_FAILED sin auditar el inicio', async () => {
      queue.add.mockRejectedValueOnce(new Error('redis down'));

      await expect(
        as({}, () => service.create({ origin: 'ui' })),
      ).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_ENQUEUE_FAILED',
      });
      expect(state.runs[0].status).toBe('failed');
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('numera los runs «#N» correlativos por tienda: 1 y 2 en una, 1 en otra', async () => {
      await as({}, () => service.create({ origin: 'ui' }));
      await as({}, () => service.create({ origin: 'ui' }));
      await as({ store_id: STORE + 1 }, () => service.create({ origin: 'ui' }));

      expect(state.runs.map((r) => [r.store_id, r.number])).toEqual([
        [STORE, 1],
        [STORE, 2],
        [STORE + 1, 1],
      ]);
    });

    it('toma el candado de la tienda antes de leer el MAX, en la misma transacción que inserta el run', async () => {
      seedRun({ id: 501, number: 4 });
      seedRun({ id: 502, number: 9, store_id: STORE + 1 });

      await as({}, () => service.create({ origin: 'ui' }));

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([`lock:${STORE}`, `max:${STORE}`, `create:${STORE}`]);
      expect(state.runs.at(-1)).toMatchObject({ store_id: STORE, number: 5 });
    });

    it('dos altas simultáneas de la misma tienda reciben números consecutivos, sin error', async () => {
      const results = await Promise.all([
        as({}, () => service.create({ origin: 'ui' })),
        as({}, () => service.create({ origin: 'ui' })),
        as({ store_id: STORE + 1 }, () => service.create({ origin: 'ui' })),
      ]);

      expect(results).toHaveLength(3);
      expect(
        state.runs
          .map((r) => [r.store_id, r.number])
          .sort((x, y) => x[0] - y[0] || x[1] - y[1]),
      ).toEqual([
        [STORE, 1],
        [STORE, 2],
        [STORE + 1, 1],
      ]);
      expect(queue.add).toHaveBeenCalledTimes(3);
    });

    it('si el alta falla dentro de la transacción, el error sube y no se encola nada', async () => {
      transaction.mockRejectedValueOnce(new Error('db down'));

      await expect(as({}, () => service.create({ origin: 'ui' }))).rejects.toThrow(
        'db down',
      );
      expect(state.runs).toHaveLength(0);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('sin tienda en el contexto responde STORE_CONTEXT_001', async () => {
      await expect(
        as({ store_id: undefined }, () => service.create({ origin: 'ui' })),
      ).rejects.toMatchObject({
        errorCode: 'STORE_CONTEXT_001',
      });
    });
  });

  describe('consultar (GET store/imports/:public_id)', () => {
    it('quien inició el run lo ve con sus archivos, identificados por sha256', async () => {
      seedRun();
      state.sources.push({
        id: 1,
        run_id: 500,
        store_id: STORE,
        sha256: 'a'.repeat(64),
        file_name: 'inventario.xlsx',
        size_bytes: BigInt(2048),
        format_class: 'sheet',
        deleted_at: null,
      });

      const view = await as({}, () => service.getView(PUBLIC_ID));

      expect(view.status).toBe('analyzing');
      expect(view.sources).toEqual([
        {
          source_id: 'a'.repeat(64),
          file_name: 'inventario.xlsx',
          size_bytes: 2048,
          format: 'sheet',
          sha256: 'a'.repeat(64),
          deleted: false,
        },
      ]);
    });

    it('otro usuario de la misma tienda sin store:imports:read recibe 404', async () => {
      seedRun();
      await expect(
        as({ user_id: OTHER_USER }, () => service.getView(PUBLIC_ID)),
      ).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_NOT_FOUND',
      });
    });

    it('otro usuario con store:imports:read sí lo ve (historial)', async () => {
      seedRun();
      const view = await as(
        { user_id: OTHER_USER, permissions: [IMPORT_PERMISSIONS.read] },
        () => service.getView(PUBLIC_ID),
      );
      expect(view.public_id).toBe(PUBLIC_ID);
    });

    it('un run de otra tienda responde el mismo 404 aunque el usuario tenga read', async () => {
      seedRun({ store_id: 99 });
      await expect(
        as({ permissions: [IMPORT_PERMISSIONS.read] }, () =>
          service.getView(PUBLIC_ID),
        ),
      ).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_NOT_FOUND',
      });
    });

    it('un run de otra organización (misma tienda numérica) responde 404', async () => {
      seedRun({ organization_id: 99 });
      await expect(
        as({}, () => service.getView(PUBLIC_ID)),
      ).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_NOT_FOUND',
      });
    });

    it('un identificador que no es UUID (p. ej. el id numérico) responde 404 sin consultar la base', async () => {
      seedRun();
      await expect(
        as({}, () => service.getView('500')),
      ).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_NOT_FOUND',
      });
      expect(prisma.import_runs.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('cancelar (POST store/imports/:public_id/cancel)', () => {
    it('en análisis: queda «cancelled», borra el staging, retira el job en cola y audita import.cancelled', async () => {
      seedRun({ status: 'analyzing' });
      state.staging.push(
        { id: 1, run_id: 500, store_id: STORE },
        { id: 2, run_id: 500, store_id: STORE },
        { id: 3, run_id: 777, store_id: STORE },
      );
      const job = { getState: jest.fn(async () => 'waiting'), remove: jest.fn() };
      queue.getJob.mockResolvedValue(job);

      const view = await as({}, () => service.cancel(PUBLIC_ID));

      expect(view.status).toBe('cancelled');
      expect(state.staging.map((r) => r.id)).toEqual([3]);
      expect(queue.getJob).toHaveBeenCalledWith(`analyze-${PUBLIC_ID}-r0`);
      expect(job.remove).toHaveBeenCalled();
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'import.cancelled',
          resource: 'import_run',
          resourceId: 500,
          metadata: expect.objectContaining({
            public_id: PUBLIC_ID,
            status_before: 'analyzing',
          }),
        }),
      );
    });

    it('en vista previa («ready» y «needs_input») también es inmediata', async () => {
      for (const [status, reason] of [['ready', null], ['needs_input', 'decisions']] as const) {
        state.runs.length = 0;
        seedRun({ status, needs_input_reason: reason });
        const view = await as({}, () => service.cancel(PUBLIC_ID));
        expect(view.status).toBe('cancelled');
      }
      // Each won move is reported once (bell / finished event, u2-07).
      expect(moves.map((m) => `${m.from.status}→${m.to.status}`)).toEqual(['ready→cancelled', 'needs_input→cancelled']);
    });

    it('en pausa por saldo de IA quita el job de reanudación programada de esa pausa (§13.3); en otros motivos no lo busca', async () => {
      seedRun({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 2 });
      expect((await as({}, () => service.cancel(PUBLIC_ID))).status).toBe('cancelled');
      expect(aiLane.removeResume.mock.calls).toEqual([[PUBLIC_ID, 2]]);

      aiLane.removeResume.mockClear();
      state.runs.length = 0;
      seedRun({ status: 'needs_input', needs_input_reason: 'decisions', ai_pause_seq: 2 });
      await as({}, () => service.cancel(PUBLIC_ID));
      expect(aiLane.removeResume).not.toHaveBeenCalled();
    });

    it('si Redis no deja quitar ese job, la importación queda descartada igual (la barrera del job lo detiene)', async () => {
      seedRun({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 1 });
      aiLane.removeResume.mockRejectedValue(new Error('redis'));
      expect((await as({}, () => service.cancel(PUBLIC_ID))).status).toBe('cancelled');
      expect(audit.log).toHaveBeenCalledTimes(1);
    });

    it('needs_input(approval) no se cancela aquí: es de la carga (ImportRunControlService)', async () => {
      seedRun({ status: 'needs_input', needs_input_reason: 'approval' });
      await expect(as({}, () => service.cancel(PUBLIC_ID))).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_NOT_CANCELLABLE',
      });
      expect(state.runs[0].status).toBe('needs_input');
    });

    it('en análisis escribe la clave import:cancel:{public_id} (24 h) y cancel_requested_at en la misma pasada', async () => {
      seedRun({ status: 'analyzing' });
      const job = { getState: jest.fn(async () => 'active'), remove: jest.fn() };
      queue.getJob.mockResolvedValue(job);
      await as({}, () => service.cancel(PUBLIC_ID));
      expect(await redis.get(importCancelKey(PUBLIC_ID))).toBe('1');
      expect(await redis.ttl(importCancelKey(PUBLIC_ID))).toBe(24 * 3600);
      expect(state.runs[0].cancel_requested_at).toBeInstanceOf(Date);
    });

    it('el job activo confirma que paró: borra el staging y la clave; sobre un run no cancelado no hace nada', async () => {
      seedRun({ status: 'analyzing' });
      state.staging.push({ id: 1, run_id: 500, store_id: STORE });
      queue.getJob.mockResolvedValue({ getState: jest.fn(async () => 'active'), remove: jest.fn() });
      await as({}, () => service.cancel(PUBLIC_ID));
      // Still there until the job confirms.
      expect(state.staging).toHaveLength(1);
      expect(await as({}, () => service.confirmAnalysisStopped(500, PUBLIC_ID))).toBe(true);
      expect(state.staging).toHaveLength(0);
      expect(await redis.get(importCancelKey(PUBLIC_ID))).toBeNull();

      state.runs[0].status = 'ready';
      state.staging.push({ id: 2, run_id: 500, store_id: STORE });
      expect(await as({}, () => service.confirmAnalysisStopped(500, PUBLIC_ID))).toBe(false);
      expect(state.staging).toHaveLength(1);
    });

    it('un job que no había empezado se retira y la confirmación ocurre en el acto (clave borrada)', async () => {
      seedRun({ status: 'analyzing' });
      queue.getJob.mockResolvedValue({ getState: jest.fn(async () => 'waiting'), remove: jest.fn() });
      await as({}, () => service.cancel(PUBLIC_ID));
      expect(await redis.get(importCancelKey(PUBLIC_ID))).toBeNull();
    });

    it('si el análisis pasa a «ready» justo antes del CAS, cancela desde «ready» (sin 409) y borra la clave', async () => {
      seedRun({ status: 'analyzing' });
      queue.getJob.mockResolvedValue({ getState: jest.fn(async () => 'active'), remove: jest.fn() });
      // The job wins the race: the run is `ready` when the CAS on `analyzing` runs.
      const original = prisma.import_runs.updateMany.getMockImplementation()!;
      prisma.import_runs.updateMany.mockImplementationOnce(async (args: Row) => {
        state.runs[0].status = 'ready';
        return original(args);
      });

      const view = await as({}, () => service.cancel(PUBLIC_ID));

      expect(view.status).toBe('cancelled');
      expect(await redis.get(importCancelKey(PUBLIC_ID))).toBeNull();
      expect(moves.map((m) => `${m.from.status}→${m.to.status}`)).toEqual(['ready→cancelled']);
    });

    it('con un job ya activo no lo retira: el worker lo ve cancelado en su siguiente etapa', async () => {
      seedRun({ status: 'analyzing' });
      const job = { getState: jest.fn(async () => 'active'), remove: jest.fn() };
      queue.getJob.mockResolvedValue(job);

      const view = await as({}, () => service.cancel(PUBLIC_ID));

      expect(view.status).toBe('cancelled');
      expect(job.remove).not.toHaveBeenCalled();
    });

    it.each(['applying', 'completed', 'failed'] as ImportRunStatus[])(
      'en «%s» responde 409 IMPORT_RUN_NOT_CANCELLABLE y no toca el staging',
      async (status) => {
        seedRun({ status });
        state.staging.push({ id: 1, run_id: 500, store_id: STORE });

        await expect(
          as({}, () => service.cancel(PUBLIC_ID)),
        ).rejects.toMatchObject({
          errorCode: 'IMPORT_RUN_NOT_CANCELLABLE',
        });
        expect(state.runs[0].status).toBe(status);
        expect(state.staging).toHaveLength(1);
        expect(audit.log).not.toHaveBeenCalled();
      },
    );

    it('cancelar dos veces es idempotente: responde «cancelled» y audita una sola vez', async () => {
      seedRun({ status: 'uploaded' });
      await as({}, () => service.cancel(PUBLIC_ID));
      const again = await as({}, () => service.cancel(PUBLIC_ID));

      expect(again.status).toBe('cancelled');
      expect(audit.log).toHaveBeenCalledTimes(1);
    });

    it('nadie de otra tienda puede cancelarlo (404, el run sigue igual)', async () => {
      seedRun({ store_id: 99, status: 'analyzing' });
      await expect(
        as({}, () => service.cancel(PUBLIC_ID)),
      ).rejects.toMatchObject({
        errorCode: 'IMPORT_RUN_NOT_FOUND',
      });
      expect(state.runs[0].status).toBe('analyzing');
    });
  });

  describe('máquina de estados', () => {
    it('cubre todos los estados del contrato y los finales no tienen salida', () => {
      expect(Object.keys(IMPORT_RUN_TRANSITIONS).sort()).toEqual(
        [...IMPORT_RUN_STATUSES].sort(),
      );
      for (const status of ['failed', 'cancelled', 'reverted', 'expired'] as const) {
        expect(IMPORT_RUN_TRANSITIONS[status]).toEqual([]);
      }
      // «completed» solo admite deshacer (por pasos o atómico al reemplazar).
      expect(IMPORT_RUN_TERMINAL_STATUSES).toContain('completed');
      expect([...IMPORT_RUN_TRANSITIONS.completed].sort()).toEqual(
        ['partially_reverted', 'reverted', 'reverting'],
      );
    });

    it('nunca se carga sin pasar por la vista previa y la cola', () => {
      expect(canTransitionImportRun('uploaded', 'applying')).toBe(false);
      expect(canTransitionImportRun('analyzing', 'applying')).toBe(false);
      expect(canTransitionImportRun('ready', 'applying')).toBe(false);
      expect(canTransitionImportRun('ready', 'queued')).toBe(true);
      expect(canTransitionImportRun('queued', 'applying')).toBe(true);
      // applying → cancelled existe solo con pages_done = 0 (guard del contrato).
      expect(canTransitionImportRun('applying', 'cancelled')).toBe(true);
      expect(canTransitionImportRun('reverting', 'failed')).toBe(false);
    });

    it('transition aplica la guarda de u0-03: failed exige failure_code de la lista cerrada', async () => {
      seedRun({ status: 'analyzing' });
      expect(await as({}, () => service.transition(500, 'failed'))).toBe(false);
      expect(state.runs[0].status).toBe('analyzing');
      expect(await as({}, () => service.transition(500, 'failed', { failure_code: 'analysis_infra' }))).toBe(true);
      expect(state.runs[0]).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
      expect(moves).toEqual([
        expect.objectContaining({ run_id: 500, store_id: STORE, from: { status: 'analyzing', needs_input_reason: null }, to: { status: 'failed', needs_input_reason: null } }),
      ]);
    });

    it('transition es compare-and-set: solo gana quien encuentra el estado de origen', async () => {
      seedRun({ status: 'cancelled' });
      const moved = await as({}, () =>
        service.transition(500, 'ready', { from: ['analyzing'] }),
      );
      expect(moved).toBe(false);
      expect(state.runs[0].status).toBe('cancelled');

      state.runs[0].status = 'analyzing';
      expect(
        await as({}, () => service.transition(500, 'ready', { from: ['analyzing'] })),
      ).toBe(true);
      expect(state.runs[0].status).toBe('ready');
    });
  });
});
