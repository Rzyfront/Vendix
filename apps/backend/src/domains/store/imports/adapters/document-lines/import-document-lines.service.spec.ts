import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '@common/errors';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { IMPORT_RUN_FINISHED_EVENT } from '../../runs/import-run-events';
import { importRunMoveFinishes, type ImportRunMove } from '../../runs/import-run-hooks';
import { ImportRunOutcomesService } from '../../runs/import-run-outcomes.service';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { STAGING_REPLACED_BY_KEY } from '../../staging/staging.types';
import { ImportDocumentLinesController } from './import-document-lines.controller';
import { ImportDocumentLinesService } from './import-document-lines.service';

const PO = 'store:orders:purchase_orders:create';
const DISPATCH = 'store:dispatch_notes:create';
const USE = IMPORT_PERMISSIONS.use;

/** `{ code, status }` of the rejection, `null` when it resolved. */
const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { errorCode?: string; getStatus?: () => number }) => ({ code: e.errorCode, status: e.getStatus?.() }),
  );

// ─── Routes and guard ────────────────────────────────────────────────────────

describe('ImportDocumentLinesController · routes', () => {
  const proto = ImportDocumentLinesController.prototype;
  const meta = (method: string, key: string) => Reflect.getMetadata(key, (proto as unknown as Record<string, object>)[method]);

  it('GET …/tables/:table_id/document-lines and POST …/handed-off ask store:imports:use (the rest is the service)', () => {
    expect(Reflect.getMetadata('path', ImportDocumentLinesController)).toBe('store/imports');
    expect(meta('lines', 'path')).toBe(':public_id/tables/:table_id/document-lines');
    expect(meta('handedOff', 'path')).toBe(':public_id/tables/:table_id/handed-off');
    expect(meta('lines', 'method')).toBe(0); // RequestMethod.GET
    expect(meta('handedOff', 'method')).toBe(1); // RequestMethod.POST
    expect(meta('lines', PERMISSIONS_KEY)).toEqual([USE]);
    expect(meta('handedOff', PERMISSIONS_KEY)).toEqual([USE]);
  });
});

// ─── Service with doubles (always run) ───────────────────────────────────────

describe('ImportDocumentLinesService · rules (doubles)', () => {
  const RUN = {
    id: 7,
    public_id: '5d0c3f0e-1111-4a4a-9b9b-000000000007',
    store_id: 11,
    organization_id: 5,
    user_id: 2,
    status: 'ready',
    close_reason: null as string | null,
    context: {},
  };

  const build = (opts: { permissions?: string[]; run?: Partial<typeof RUN>; tables?: { id: bigint; status: string; target_key: string | null; decided_by: unknown; [column: string]: unknown }[]; sources?: { id: number; pages_failed_ai: unknown; pages_pending?: number[]; ai_batches?: unknown }[] } = {}) => {
    const run = { ...RUN, ...opts.run };
    const tables = opts.tables ?? [{ id: 3n, status: 'ready', target_key: 'document_lines', decided_by: null }];
    const db = {
      import_tables: {
        findFirst: jest.fn(async (args: { where: { id: bigint; run_id: number; store_id: number } }) =>
          tables.find((t) => t.id === args.where.id && args.where.store_id === run.store_id) ?? null,
        ),
        findMany: jest.fn(async () => tables),
      },
      import_sources: { findMany: jest.fn(async () => opts.sources ?? [{ id: 1, pages_failed_ai: null }]) },
      import_staging_rows: { findMany: jest.fn(async () => []) },
      import_runs: { updateMany: jest.fn(async () => ({ count: 1 })) },
      products: { findMany: jest.fn(async () => []) },
      product_variants: { findMany: jest.fn(async () => []) },
    };
    const access = {
      authored: jest.fn(async () => run),
      reload: jest.fn(async () => ({ ...run, status: 'completed', close_reason: 'handed_off' })),
      assertNoEditInFlight: jest.fn(),
      context: () => ({ store_id: 11, organization_id: 5, user_id: 2, permissions: opts.permissions ?? [USE, PO] }),
    };
    const hooks = { afterMove: jest.fn(async () => undefined) };
    const service = new ImportDocumentLinesService({ withoutScope: () => db } as never, access as never, hooks as never);
    return { service, db, access, hooks };
  };

  it('without the create permission of POP or Remisiones → 403, before reading anything', async () => {
    const { service, db } = build({ permissions: [USE] });
    expect(await failure(service.lines(RUN.public_id, '3'))).toEqual({ code: ErrorCodes.AUTH_PERM_001.code, status: 403 });
    expect(await failure(service.handOff(RUN.public_id, '3'))).toEqual({ code: ErrorCodes.AUTH_PERM_001.code, status: 403 });
    expect(db.import_tables.findFirst).not.toHaveBeenCalled();
    expect(db.import_runs.updateMany).not.toHaveBeenCalled();
  });

  it('Remisiones alone is enough (load_any_of)', async () => {
    const { service } = build({ permissions: [USE, DISPATCH] });
    await expect(service.lines(RUN.public_id, '3')).resolves.toEqual({ lines: [], unmatched: [] });
  });

  it('a table that is not of document lines, unknown or with a bad id → 404', async () => {
    const { service } = build({ tables: [{ id: 3n, status: 'ready', target_key: 'products', decided_by: null }] });
    for (const id of ['3', '4', 'abc', '1'.repeat(19)]) {
      expect(await failure(service.lines(RUN.public_id, id))).toEqual({ code: ErrorCodes.IMPORT_RUN_NOT_FOUND.code, status: 404 });
    }
  });

  it('hand-off: ready → completed (handed_off) by compare-and-set, with the completion fixed and the finished hook', async () => {
    const { service, db, hooks } = build();
    const out = await service.handOff(RUN.public_id, '3');
    expect(out.moved).toBe(true);
    const call = (db.import_runs.updateMany.mock.calls[0] as unknown as [{ where: object; data: Record<string, unknown> }])[0];
    expect(call.where).toEqual({ id: 7, status: 'ready', store_id: 11 });
    expect(call.data).toMatchObject({ status: 'completed', close_reason: 'handed_off' });
    expect(call.data.completed_at).toBeInstanceOf(Date);
    expect(call.data.undo_until).toBeUndefined();
    const move = (hooks.afterMove.mock.calls[0] as unknown as [ImportRunMove])[0];
    expect(move).toEqual({ run_id: 7, store_id: 11, from: { status: 'ready' }, to: { status: 'completed' }, sets_completion: true });
    expect(importRunMoveFinishes(move)).toBe(true);
  });

  it('hand-off of an already handed-off run answers it again without moving it', async () => {
    const { service, db, hooks } = build({ run: { status: 'completed', close_reason: 'handed_off' } });
    await expect(service.handOff(RUN.public_id, '3')).resolves.toMatchObject({ moved: false });
    expect(db.import_runs.updateMany).not.toHaveBeenCalled();
    expect(hooks.afterMove).not.toHaveBeenCalled();
  });

  it('hand-off with another table to load, or a run not in review → 409 without moving it', async () => {
    const mixed = build({
      tables: [
        { id: 3n, status: 'ready', target_key: 'document_lines', decided_by: null },
        { id: 4n, status: 'ready', target_key: 'products', decided_by: null },
      ],
    });
    expect(await failure(mixed.service.handOff(RUN.public_id, '3'))).toEqual({ code: ErrorCodes.IMPORT_RUN_STATE_CONFLICT.code, status: 409 });
    expect(mixed.db.import_runs.updateMany).not.toHaveBeenCalled();
    const ignored = build({
      tables: [
        { id: 3n, status: 'ready', target_key: 'document_lines', decided_by: null },
        { id: 4n, status: 'unsupported', target_key: null, decided_by: null },
        { id: 5n, status: 'skipped', target_key: 'products', decided_by: null },
      ],
    });
    await expect(ignored.service.handOff(RUN.public_id, '3')).resolves.toMatchObject({ moved: true });
    for (const status of ['analyzing', 'queued', 'cancelled', 'expired']) {
      const { service, db } = build({ run: { status } });
      expect(await failure(service.handOff(RUN.public_id, '3'))).toEqual({ code: ErrorCodes.IMPORT_RUN_STATE_CONFLICT.code, status: 409 });
      expect(await failure(service.lines(RUN.public_id, '3'))).toEqual({ code: ErrorCodes.IMPORT_RUN_STATE_CONFLICT.code, status: 409 });
      expect(db.import_runs.updateMany).not.toHaveBeenCalled();
    }
  });

  it('hand-off with a page nobody could read → 409 and the run stays open; written by hand or excluded → it goes', async () => {
    const lines = { id: 3n, status: 'ready', target_key: 'document_lines', decided_by: null, source_id: 1, table_key: 'ai-p1-t1', locator: 'pág. 1', is_manual: false };
    const byHand = { ...lines, id: 4n, table_key: 'm1', locator: 'pág. 2 · a mano', is_manual: true };
    const failed = [{ id: 1, pages_failed_ai: [{ page: 2, code: 'provider_error' }] }];
    // Nobody wrote it, its table was left out, or a corrected file replaced it.
    for (const tables of [[lines], [lines, { ...byHand, status: 'skipped' }], [lines, { ...byHand, decided_by: { [STAGING_REPLACED_BY_KEY]: 9 } }]]) {
      const { service, db, hooks } = build({ tables, sources: failed });
      const error = await service.handOff(RUN.public_id, '3').catch((e: unknown) => e);
      expect(await failure(Promise.reject(error))).toEqual({ code: ErrorCodes.IMPORT_RUN_STATE_CONFLICT.code, status: 409 });
      expect(JSON.stringify((error as { getResponse(): unknown }).getResponse())).toContain('Hay páginas que no se pudieron leer');
      expect(db.import_runs.updateMany).not.toHaveBeenCalled();
      // The original is deleted by this hook.
      expect(hooks.afterMove).not.toHaveBeenCalled();
      expect(db.import_sources.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { run_id: 7, store_id: 11 } }));
    }
    await expect(build({ tables: [lines, byHand], sources: failed }).service.handOff(RUN.public_id, '3')).resolves.toMatchObject({ moved: true });
    // «Excluir página» takes it out of the failed ones.
    await expect(build({ tables: [lines], sources: [{ id: 1, pages_failed_ai: [] }] }).service.handOff(RUN.public_id, '3')).resolves.toMatchObject({ moved: true });
  });

  it('hand-off with a photo read by half → 409 and the run stays open; written by hand → it goes (u6-23)', async () => {
    const lines = { id: 3n, status: 'ready', target_key: 'document_lines', decided_by: null, source_id: 1, table_key: 'ai-p1-t1', locator: 'pág. 1', is_manual: false };
    const half = [{ id: 1, pages_failed_ai: [], pages_pending: [1], ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }, { pages: [1], mode: 'strip', status: 'failed' }] }];
    const { service, db, hooks } = build({ tables: [lines], sources: half });
    expect(await failure(service.handOff(RUN.public_id, '3'))).toEqual({ code: ErrorCodes.IMPORT_RUN_STATE_CONFLICT.code, status: 409 });
    expect(db.import_sources.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ pages_pending: true, ai_batches: true }) }),
    );
    expect(db.import_runs.updateMany).not.toHaveBeenCalled();
    expect(hooks.afterMove).not.toHaveBeenCalled();
    const byHand = { ...lines, table_key: 'm1', locator: 'pág. 1 · a mano', is_manual: true };
    await expect(build({ tables: [byHand], sources: half }).service.handOff(RUN.public_id, '3')).resolves.toMatchObject({ moved: true });
  });

  it('a concurrent hand-off that already closed the run is answered, not failed', async () => {
    const { service, db, hooks } = build();
    db.import_runs.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.handOff(RUN.public_id, '3')).resolves.toMatchObject({ moved: false, run: { close_reason: 'handed_off' } });
    expect(hooks.afterMove).not.toHaveBeenCalled();
  });

  it('ready → completed (handed_off) emits import.run.finished and never fires the import_completed bell', async () => {
    const emit = jest.fn();
    const notify = jest.fn(async () => undefined);
    const db = {
      import_runs: {
        findFirst: jest.fn(async () => ({
          id: RUN.id,
          public_id: RUN.public_id,
          number: 7,
          user_id: RUN.user_id,
          store_id: RUN.store_id,
          revision: 1,
          completed_at: new Date(),
          apply_job_id: null,
          counters: {},
        })),
      },
      $queryRaw: jest.fn(async () => []),
    };
    const outcomes = new ImportRunOutcomesService(
      { withoutScope: () => db } as never,
      { notify } as never,
      { emit } as never,
      { del: jest.fn(async () => 0), set: jest.fn(async () => 'OK') } as never,
    );
    await outcomes.afterMove({
      run_id: RUN.id,
      store_id: RUN.store_id,
      from: { status: 'ready' },
      to: { status: 'completed' },
      sets_completion: true,
    });
    expect(notify).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(IMPORT_RUN_FINISHED_EVENT, {
      run_id: RUN.id,
      store_id: RUN.store_id,
      status: 'completed',
      applied_rows: 0,
      vex_row_reservation: null,
    });
  });
});

// ─── Postgres (two stores) ───────────────────────────────────────────────────

describeTwoStores('ImportDocumentLinesService · Postgres (two stores)', () => {
  afterAll(() => closeTwoStoreHarness());

  interface World {
    h: TwoStoreHarness;
    run: HarnessRun;
    service: ImportDocumentLinesService;
    emit: jest.Mock;
    notify: jest.Mock;
    as<T>(fn: () => Promise<T>, who?: { store?: HarnessStore; user_id?: number; permissions?: string[] }): Promise<T>;
    productIds: number[];
  }

  /** The scoped client of a request: `withoutScope()` and the models of the tx. */
  const scoped = (h: TwoStoreHarness) =>
    new Proxy(h.tx as object, {
      get: (target, prop) => (prop === 'withoutScope' ? () => h.tx : Reflect.get(target, prop)),
    }) as never;

  const world = async (h: TwoStoreHarness): Promise<World> => {
    const productIds: number[] = [];
    for (let i = 1; i <= 28; i++) {
      const sku = `U316-${String(i).padStart(3, '0')}`;
      productIds.push(
        (await h.insert('products', {
          store_id: h.a.store_id,
          name: `Producto ${i}`,
          sku,
          slug: `u316-${i}-${h.a.store_id}`,
          base_price: 1,
          state: 'active',
        })) as number,
      );
    }
    // Store B has the two codes A lacks: they must stay unmatched in A.
    await h.insert('products', { store_id: h.b.store_id, name: 'De B', sku: 'U316-NUEVO', slug: `u316-b-${h.b.store_id}`, base_price: 1, state: 'active' });
    const run = await h.createRun(h.a, {
      status: 'ready',
      completed_at: null,
      applied_at: null,
      undo_until: null,
      expires_at: new Date(Date.now() + 3600_000),
    });
    await h.tx.import_tables.updateMany({
      where: { id: BigInt(run.table_id), store_id: h.a.store_id },
      data: { target_key: 'document_lines', movement: 'document_lines', status: 'ready' },
    });
    const rows: [string, string, number | string, string | null][] = [
      ...Array.from({ length: 28 }, (_, i): [string, string, number, string] => [`U316-${String(i + 1).padStart(3, '0')}`, `Producto ${i + 1}`, i + 1, String(1000 * (i + 1))]),
      ['U316-NUEVO', 'Tornillo nuevo', 5, '300'],
      ['', 'Arandela sin código', 2, null],
    ];
    for (const [index, [sku, name, quantity, cost]] of rows.entries()) {
      const n = index + 1;
      await h.insert('import_staging_rows', {
        run_id: run.id,
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        table_id: run.table_id,
        row_ref: `1:s1:${n}`,
        row_number: n,
        data: { order_ref: 'OC-77', sku, name, quantity, unit_cost: cost },
        action: 'skip',
        status: 'valid',
      });
    }
    const prisma = scoped(h);
    const emit = jest.fn();
    const notify = jest.fn(async () => undefined);
    const outcomes = new ImportRunOutcomesService(
      prisma,
      { notify } as never,
      { emit } as never,
      { del: jest.fn(async () => 0), set: jest.fn(async () => 'OK') } as never,
    );
    const service = new ImportDocumentLinesService(prisma, new ImportRunAccessService(prisma), outcomes, {
      log: jest.fn(async () => undefined),
    } as never);
    return {
      h,
      run,
      service,
      emit,
      notify,
      productIds,
      as: (fn, who = {}) => {
        const store = who.store ?? h.a;
        return RequestContextService.runIsolated(
          {
            store_id: store.store_id,
            organization_id: store.organization_id,
            user_id: who.user_id ?? store.user_id,
            permissions: who.permissions ?? [USE, PO],
          } as never,
          fn,
        );
      },
    };
  };

  /** Business rows of the store and the run's items/effects: what «0 escrituras» counts. */
  const footprint = async (w: World) => {
    const count = async (table: string, column = 'store_id', id = w.h.a.store_id) =>
      Number(
        (await w.h.tx.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*) AS n FROM ${Prisma.raw(`"${table}"`)} WHERE ${Prisma.raw(`"${column}"`)} = ${id}`))[0].n,
      );
    return {
      products: await count('products'),
      product_variants: Number(
        (await w.h.tx.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*) AS n FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = ${w.h.a.store_id}`))[0].n,
      ),
      purchase_orders: await count('purchase_orders', 'organization_id', w.h.a.organization_id),
      dispatch_notes: await count('dispatch_notes'),
      import_run_items: await count('import_run_items', 'run_id', w.run.id),
      import_run_effects: await count('import_run_effects', 'run_id', w.run.id),
    };
  };

  it('GET document-lines: 28 matched lines and 2 without product, with 0 writes', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const before = await footprint(w);
      const out = await w.as(() => w.service.lines(w.run.public_id, String(w.run.table_id)));
      expect(out.lines).toHaveLength(28);
      expect(out.lines[0]).toEqual({ product_id: w.productIds[0], sku: 'U316-001', name: 'Producto 1', quantity: 1, unit_cost: 1000 });
      expect(out.lines.map((l) => l.product_id)).toEqual(w.productIds);
      expect(out.unmatched).toEqual([
        { row_ref: '1:s1:29', label: 'Tornillo nuevo' },
        { row_ref: '1:s1:30', label: 'Arandela sin código' },
      ]);
      expect(await footprint(w)).toEqual(before);
      expect(before.import_run_items).toBe(0);
    }));

  it('from store B (another organization) the run of A is 404, for GET and for the hand-off', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const notFound = { code: ErrorCodes.IMPORT_RUN_NOT_FOUND.code, status: 404 };
      expect(await failure(w.as(() => w.service.lines(w.run.public_id, String(w.run.table_id)), { store: h.b }))).toEqual(notFound);
      expect(await failure(w.as(() => w.service.handOff(w.run.public_id, String(w.run.table_id)), { store: h.b }))).toEqual(notFound);
      // Store C (same organization as A) does not see it either.
      expect(await failure(w.as(() => w.service.lines(w.run.public_id, String(w.run.table_id)), { store: h.c }))).toEqual(notFound);
      const run = await h.tx.import_runs.findFirst({ where: { id: w.run.id, store_id: h.a.store_id } });
      expect(run).toMatchObject({ status: 'ready', close_reason: null });
    }));

  it('without the POP permission (nor Remisiones) → 403; someone else of the store → 403 (author only)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      expect(await failure(w.as(() => w.service.lines(w.run.public_id, String(w.run.table_id)), { permissions: [USE] }))).toEqual({
        code: ErrorCodes.AUTH_PERM_001.code,
        status: 403,
      });
      const colleague = (await h.insert('users', {
        organization_id: h.a.organization_id,
        username: `u316-colleague-${h.a.store_id}`,
        email: `u316-colleague-${h.a.store_id}@harness.test`,
        first_name: 'Otra',
        last_name: 'Persona',
        password: 'not-a-real-hash',
      })) as number;
      expect(
        await failure(
          w.as(() => w.service.handOff(w.run.public_id, String(w.run.table_id)), {
            user_id: colleague,
            permissions: [USE, IMPORT_PERMISSIONS.read, PO],
          }),
        ),
      ).toEqual({ code: ErrorCodes.IMPORT_RUN_AUTHOR_ONLY.code, status: 403 });
    }));

  it('POST handed-off: completed (handed_off), undo_until null, 0 writes, no bell, emits import.run.finished (D5 seam); idempotent; lines stay readable', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const before = await footprint(w);
      const first = await w.as(() => w.service.handOff(w.run.public_id, String(w.run.table_id)));
      expect(first.moved).toBe(true);
      expect(first.run).toMatchObject({ status: 'completed', close_reason: 'handed_off', undo_until: null });
      expect(first.run.completed_at).toBeInstanceOf(Date);
      // Ready → completed emits `import.run.finished` (D5 seam for u2-06)
      // without firing the `import_completed` bell (which only fires from `applying`).
      expect(w.notify).not.toHaveBeenCalled();
      expect(w.emit).toHaveBeenCalledTimes(1);
      expect(w.emit).toHaveBeenCalledWith(IMPORT_RUN_FINISHED_EVENT, {
        run_id: w.run.id,
        store_id: h.a.store_id,
        status: 'completed',
        applied_rows: 0,
        vex_row_reservation: null,
      });
      expect(await footprint(w)).toEqual(before);

      const again = await w.as(() => w.service.handOff(w.run.public_id, String(w.run.table_id)));
      expect(again.moved).toBe(false);
      expect(w.emit).toHaveBeenCalledTimes(1);
      expect(w.notify).not.toHaveBeenCalled();
      const reread = await w.as(() => w.service.lines(w.run.public_id, String(w.run.table_id)));
      expect(reread.lines).toHaveLength(28);
    }));
});
