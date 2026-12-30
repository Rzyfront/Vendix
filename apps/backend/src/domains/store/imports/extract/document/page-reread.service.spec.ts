/* eslint-disable @typescript-eslint/no-explicit-any */
// Only the class tokens are used: every dependency is a fake below.
jest.mock('../../../subscriptions/services/ai-pool.service', () => ({ AiPoolService: class AiPoolService {} }));
jest.mock('../../../subscriptions/services/ai-topup.service', () => ({ AiTopupService: class AiTopupService {} }));
jest.mock('../../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { randomUUID } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { Reflector } from '@nestjs/core';
import { SETTLED_PAYROLL } from '../../classify/cascade/signatures';
import { AiConsentService, IMPORT_AI_PROVIDER_NOTE_IMAGES } from '../../ai/ai-consent.service';
import { ImportAiController } from '../../ai/import-ai.controller';
import { ImportAiCostEstimator } from '../../ai/import-ai-cost-estimator';
import { ImportPlanCapabilitiesService } from '../../ai/import-plan-capabilities.service';
import { ImportAiLaneDispatcher } from '../../analysis/import-ai-lane.dispatcher';
import { ImportRereadRescueService } from '../../analysis/import-reread-rescue.service';
import { IMPORT_ENABLED_SCOPE } from '../../contracts/import-decisions';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { ImportSourceArchiveService } from '../../archive/import-source-archive.service';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import type { StagingRunRecord } from '../../staging/staging.types';
import {
  MemoryDb,
  MemoryStagingRepository,
  asUser,
  fakeRegistry,
  memoryPrisma,
} from '../../staging/testing/staging-memory.double';
import { manualPageLocator } from './document-check.types';
import { rawColumnHeaders } from './pdf-text-table.extractor';
import { IMPORT_PAGE_NOT_DRAWN_MS, IMPORT_PAGE_DRAW_CONCURRENCY, IMPORT_PAGE_TEXT_MAX_CHARS, PageRereadService } from './page-reread.service';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports

const ORG = 10;
const USE = 'store:imports:use';
const AUTHOR = { store_id: 1, organization_id: ORG, user_id: 100, permissions: [USE] };
const READER = { store_id: 1, organization_id: ORG, user_id: 200, permissions: [USE, 'store:imports:read'] };
const COLLEAGUE = { store_id: 1, organization_id: ORG, user_id: 300, permissions: [USE] };
const OTHER_STORE = { store_id: 2, organization_id: ORG, user_id: 100, permissions: [USE, 'store:imports:read'] };
const ACCEPTANCE = {
  mode: 'all',
  accepted_by: 100,
  accepted_at: '2026-12-14T10:00:00.000Z',
  estimate: { tokens: 1, tokens_with_margin: 2, plan_month_percent: null, by_source: [] },
  accepted_estimate: { tokens_with_margin: 2 },
  provider_note: null,
};

function build(opts: { cap?: number; used?: number; queueFails?: boolean } = {}) {
  const db = new MemoryDb();
  const prisma = memoryPrisma(db);
  const access = new ImportRunAccessService(prisma);
  const decisions = new ImportStagingDecisionsService(prisma);
  const cap = opts.cap ?? 1_000_000;
  const pool = {
    getStatus: jest.fn(async () => ({
      windows: [{ key: 'month', tokens_cap: cap, tokens_used: opts.used ?? 0, resets_at: '2027-01-01T05:00:00.000Z' }],
    })),
    consume: jest.fn(),
  };
  const queue = {
    getJob: jest.fn(async () => undefined),
    add: jest.fn(async (..._args: any[]) => {
      if (opts.queueFails) throw new Error('redis down');
    }),
  };
  const objects = new Map<string, Buffer>();
  const s3 = {
    /** What the range asked for; the real service reads nothing past it. */
    downloadHead: jest.fn(async (key: string, length: number) => {
      const body = objects.get(key);
      if (!body) throw Object.assign(new Error('no key'), { name: 'NoSuchKey' });
      return { body: body.subarray(0, length), size: body.length };
    }),
    downloadFile: jest.fn(async (key: string) => {
      const body = objects.get(key);
      if (!body) throw Object.assign(new Error('no key'), { name: 'NoSuchKey' });
      return body;
    }),
    headObjectMeta: jest.fn(async (key: string) => (objects.has(key) ? { versionId: null } : null)),
    putObjectEncrypted: jest.fn(async (key: string, body: Buffer) => {
      objects.set(key, body);
      return { versionId: 'v1' };
    }),
    deleteFile: jest.fn(async (key: string) => void objects.delete(key)),
    getPresignedUrl: jest.fn(async (key: string, seconds: number) => `https://s3/${key}?expires=${seconds}`),
  };
  const documents = {
    renderPdfPages: jest.fn(async (_b: Buffer, o: any) => ({
      pages: [{ page_number: o.pageRange.from, data_uri: `data:image/jpeg;base64,${Buffer.from('jpg').toString('base64')}`, text: 'texto dibujado' }],
    })),
  };
  const dispatcher = new ImportAiLaneDispatcher(prisma, queue as any);
  const estimator = new ImportAiCostEstimator(prisma, s3 as any, pool as any);
  const consent = new AiConsentService(
    prisma,
    { ai_engine_applications: { findFirst: async () => null } } as any,
    access,
    decisions,
    dispatcher,
    estimator,
    pool as any,
    { recheckRead: async () => undefined, askUndecided: async () => undefined } as any,
  );
  // The real payroll rule of the kept originals.
  const archive = new ImportSourceArchiveService(prisma, s3 as any, {} as any, {} as any, access, {} as any);
  const service = new PageRereadService(prisma, access, consent, estimator, pool as any, dispatcher, s3 as any, documents as any, archive);
  const view = new ImportRunViewService(
    prisma,
    new MemoryStagingRepository(db) as any,
    fakeRegistry([]),
    decisions,
    access,
    new ImportPlanCapabilitiesService(pool as any),
    consent,
  );
  return { db, service, view, pool, queue, s3, objects, documents };
}
type World = ReturnType<typeof build>;

function seedRun(w: World, data: Record<string, unknown> = {}) {
  const created = new Date();
  return w.db.insert('import_runs', {
    public_id: randomUUID(),
    store_id: 1,
    organization_id: ORG,
    user_id: 100,
    number: 1,
    origin: 'importer',
    status: 'ready',
    revision: 3,
    ai_pause_seq: 0,
    ai_usage: {},
    ai_consent: ACCEPTANCE,
    created_at: created,
    expires_at: new Date(created.getTime() + 24 * 3_600_000),
    confirmed_revision: null,
    completed_at: null,
    undo_until: null,
    close_reason: null,
    failure_code: null,
    split_group_id: null,
    split_part: null,
    stage_progress: [],
    row_count: null,
    ...data,
  });
}

function seedPdf(w: World, run: any, modes: string[], extra: Record<string, unknown> = {}) {
  return w.db.insert('import_sources', {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    sha256: 'a'.repeat(64),
    file_name: 'factura.pdf',
    size_bytes: BigInt(1000),
    format_class: 'pdf',
    storage_status: 'stored',
    s3_key: `original-${run.public_id}`,
    pages_total: modes.length,
    page_modes: modes.map((mode, i) => ({ n: i + 1, mode })),
    pages_pending: [],
    ...extra,
  });
}

function seedTable(w: World, run: any, source: any, page: number, rows: { edits?: Record<string, string> }[]) {
  const table = w.db.insert('import_tables', {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    source_id: source.id,
    table_key: `p${page}`,
    layout: 'raw',
  });
  rows.forEach((r, i) =>
    w.db.insert('import_staging_rows', {
      run_id: run.id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      table_id: table.id,
      row_number: i + 1,
      row_ref: `${source.id}:p${page}:f${i + 1}`,
      raw: { cells: ['a'], ...(r.edits ? { edits: r.edits } : {}) },
      edited: !!r.edits,
    }),
  );
  return table;
}

/** «Escribir a mano» a page: the table `createManualTable` leaves. */
const seedManual = (w: World, run: any, source: any, page: number) =>
  w.db.insert('import_tables', {
    run_id: run.id, store_id: 1, organization_id: ORG, source_id: source.id,
    table_key: `m${page}`, locator: manualPageLocator(page), is_manual: true, status: 'pending',
  });

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => ({ code: 'OK', status: 200, details: undefined as any }),
    (e: any) => ({ code: e.errorCode, status: e.getStatus?.(), details: e.details ?? e.getResponse?.()?.details }),
  );

const failed = (pages: number[]) => pages.map((page) => ({ page, code: 'provider_error' }));

describe('PageRereadService (u4-06, §7.6)', () => {
  describe('en seco', () => {
    it('36 páginas failed_ai → un solo estimado sumado, sin gastar ni encolar', async () => {
      const w = build();
      const run = seedRun(w);
      const all = Array.from({ length: 36 }, (_, i) => i + 1);
      const source = seedPdf(w, run, all.map(() => 'image'), { pages_failed_ai: failed(all) });
      const dry: any = await asUser(AUTHOR, () =>
        w.service.reread(run.public_id, { revision: 3, confirm_replace: false, selector: 'failed_ai' }),
      );

      expect(dry.pages).toHaveLength(36);
      expect(dry.estimate).toMatchObject({ tokens: 36 * 4_500, tokens_with_margin: Math.ceil(36 * 4_500 * 1.2), plan_month_percent: 19.44 });
      expect(dry).toMatchObject({ rows_replaced: 0, edits_lost: 0, provider_note: IMPORT_AI_PROVIDER_NOTE_IMAGES });
      expect(w.queue.add).not.toHaveBeenCalled();
      expect(run).toMatchObject({ status: 'ready', revision: 3 });
      expect(source.ai_batches).toBeNull();
    });

    it('página text+image sin ai_consent → nota de imágenes; página text → null', async () => {
      const w = build();
      const run = seedRun(w, { ai_consent: null });
      const source = seedPdf(w, run, ['text', 'text+image']);
      const dry = (n: number): Promise<any> =>
        asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, confirm_replace: false, pages: [{ source_id: source.id, n }] }));

      expect(await dry(2)).toMatchObject({ provider_note: IMPORT_AI_PROVIDER_NOTE_IMAGES, estimate: { tokens: 6_000 } });
      expect(await dry(1)).toMatchObject({ provider_note: null, estimate: { tokens: 3_000 }, pages: [{ source_id: source.id, n: 1, mode: 'text' }] });
    });

    it('con ediciones → el aviso trae N filas y M ediciones, solo de esa página', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['text', 'text']);
      seedTable(w, run, source, 1, [{ edits: { '0': 'x' } }]);
      seedTable(w, run, source, 2, [{ edits: { '0': 'x', '1': 'y' } }, { edits: { '0': 'z' } }, {}]);
      const dry = await asUser(AUTHOR, () =>
        w.service.reread(run.public_id, { revision: 3, confirm_replace: false, pages: [{ source_id: source.id, n: 2 }] }),
      );
      expect(dry).toMatchObject({ rows_replaced: 3, edits_lost: 3 });
    });

    it('el aviso cuenta también las filas que la persona excluyó y los arreglos de la tabla', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['text']);
      const table = seedTable(w, run, source, 1, [{ edits: { '0': 'x' } }, {}, {}, {}]);
      const rows = w.db.rows('import_staging_rows', { table_id: table.id });
      rows[1].excluded = true;
      // A row an adjustment removed is not another loss.
      Object.assign(rows[2], { excluded: true, raw: { cells: ['a'], layout_dropped: true } });
      table.layout_ops = [
        { op: 'header_row', row_ref: rows[2].row_ref },
        { op: 'parse', col: 0, decimal: ',', suggested_by: 'classifier' },
      ];
      const ask = (body: Record<string, unknown>) =>
        asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, pages: [{ source_id: source.id, n: 1 }], ...body }));
      // Without `confirm_replace` it is the dry run.
      expect(await ask({})).toMatchObject({ rows_replaced: 4, edits_lost: 3 });
      expect(w.queue.add).not.toHaveBeenCalled();
    });

    it('u4-06 × u6-17: lo que eligió para un registro que ya existía también se pierde, y se avisa', async () => {
      const count = async (choices: (string | null)[]) => {
        const w = build();
        const run = seedRun(w);
        const source = seedPdf(w, run, ['text']);
        const table = seedTable(w, run, source, 1, choices.map((_, i) => (i === 0 ? { edits: { '0': 'x' } } : {})));
        w.db.rows('import_staging_rows', { table_id: table.id }).forEach((row, i) => (row.existing_choice = choices[i]));
        const dry = await asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, pages: [{ source_id: source.id, n: 1 }] }));
        return dry.edits_lost;
      };
      expect(await count(['keep', 'keep', null])).toBe(1);
      expect(await count(['update', 'update', 'keep'])).toBe(3);
    });

    describe('«Excluir página» y «Seguir sin IA»: cuántas correcciones se irían (u5-41)', () => {
      it('cuenta las de las filas leídas de esa página, aunque no haya saldo ni original; no escribe nada', async () => {
        const w = build({ cap: 0 });
        const run = seedRun(w);
        const source = seedPdf(w, run, ['image', 'image'], { storage_status: 'expired' });
        seedTable(w, run, source, 1, [{ edits: { '0': 'x' } }]);
        const table = seedTable(w, run, source, 2, [{ edits: { '0': 'x' } }, { edits: { '0': 'z' } }, {}, { edits: { '0': 'mía' } }]);
        // A row the person added: it stays, so it is not a loss.
        w.db.rows('import_staging_rows', { table_id: table.id })[3].row_ref = `${source.id}:ai-p2:4`;
        const lost = (pages: number[]) => asUser(AUTHOR, () => w.service.editsLost(run.public_id, { source_id: source.id, pages }));

        expect(await lost([2])).toEqual({ edits_lost: 2 });
        expect(await lost([1, 2])).toEqual({ edits_lost: 3 });
        expect(run).toMatchObject({ status: 'ready', revision: 3 });
      });

      it('sin páginas: solo las que quedaron a medio leer, que son las que «Seguir sin IA» quita', async () => {
        const w = build();
        const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'ai_quota' });
        const source = seedPdf(w, run, ['image', 'image', 'image'], {
          pages_pending: [2, 3],
          ai_batches: [{ pages: [1], status: 'saved' }, { pages: [2], status: 'saved' }],
        });
        seedTable(w, run, source, 1, [{ edits: { '0': 'x' } }]).table_key = 'ai-p1';
        seedTable(w, run, source, 2, [{ edits: { '0': 'x' } }, { edits: { '0': 'z' } }]).table_key = 'ai-p2';
        expect(await asUser(AUTHOR, () => w.service.editsLost(run.public_id))).toEqual({ edits_lost: 2 });
        source.pages_pending = [3];
        expect(await asUser(AUTHOR, () => w.service.editsLost(run.public_id))).toEqual({ edits_lost: 0 });
      });

      it('solo para quien la hizo, y solo sus archivos', async () => {
        const w = build();
        const run = seedRun(w);
        const source = seedPdf(w, run, ['image']);
        const other = seedPdf(w, seedRun(w), ['image']);
        const ask = (user: typeof AUTHOR, source_id: number) =>
          code(asUser(user, () => w.service.editsLost(run.public_id, { source_id, pages: [1] })));
        expect(await ask(COLLEAGUE, source.id)).not.toMatchObject({ code: 'OK' });
        expect(await ask(OTHER_STORE, source.id)).toMatchObject({ status: 404 });
        expect(await ask(AUTHOR, other.id)).toMatchObject({ status: 404 });
      });
    });

    describe('tablas sin encabezado («Columna 1…N»): el aviso cuenta lo que la persona eligió y se pierde', () => {
      const chosen = (over: Record<string, unknown> = {}) => ({
        target_key: 'products',
        column_map: rawColumnHeaders(3).map((header, i) => ({
          column_index: i, header, field: ['name', 'base_price', null][i], decided_by: i < 2 ? 'user' : 'rule',
        })),
        decided_by: { target: { key: 'products', decided_by: 'user' } },
        ...over,
      });
      const lost = async (...tables: Record<string, unknown>[]) => {
        const w = build();
        const run = seedRun(w);
        const source = seedPdf(w, run, ['text', 'text']);
        tables.forEach((over, i) => Object.assign(seedTable(w, run, source, 1, [{}]), { table_key: `p1t${i + 1}`, ...over }));
        // Of another page: neither counts nor makes the module doubtful.
        Object.assign(seedTable(w, run, source, 2, [{}]), chosen());
        const dry = await asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, pages: [{ source_id: source.id, n: 1 }] }));
        return dry.edits_lost;
      };

      it.each(['raw', 'grid'])('una sola tabla %s: las dos columnas asignadas; el módulo se conserva', async (layout) => {
        expect(await lost(chosen({ layout }))).toBe(2);
      });

      it('dos tablas en la página: también el módulo de cada una', async () => {
        expect(await lost(chosen(), chosen())).toBe(6);
      });

      it('lo que puso el análisis no cuenta, y las columnas con nombre siguen a la tabla nueva', async () => {
        const auto = chosen({ decided_by: { target: { key: 'products', decided_by: 'rule' } } });
        auto.column_map.forEach((c) => (c.decided_by = 'rule'));
        expect(await lost(auto, auto)).toBe(0);
        const named = chosen();
        named.column_map.forEach((c, i) => (c.header = ['Producto', 'Precio', 'Nota'][i]));
        expect(await lost(named)).toBe(0);
      });

      it('una tabla que la persona dejó fuera: se le vuelve a preguntar, y se avisa', async () => {
        const out = chosen({ status: 'skipped', decided_by: { target: { key: null, decided_by: 'user' } } });
        out.column_map.forEach((c) => (c.decided_by = 'rule'));
        expect(await lost(out)).toBe(1);
      });
    });

    it('una página que la persona ya escribió a mano no se vuelve a leer, salvo que deje fuera su tabla', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['text', 'text']);
      const manual = w.db.insert('import_tables', {
        run_id: run.id, store_id: 1, organization_id: ORG, source_id: source.id,
        table_key: 'm1', locator: manualPageLocator(2), is_manual: true, status: 'pending',
      });
      const ask = (body: Record<string, unknown>) => asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, ...body }));
      const pages = async () => (await ask({ selector: 'improvable' })).pages.map((p) => p.n);

      expect(await pages()).toEqual([1]);
      expect(await code(ask({ pages: [{ source_id: source.id, n: 2 }] }))).toMatchObject({ status: 422, details: { reason: 'not_rereadable' } });
      manual.status = 'skipped';
      expect(await pages()).toEqual([1, 2]);
    });

    it('páginas 3 y 4 fallidas, la 3 escrita a mano → «Volver a intentar» pide, estima y lee solo la 4', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['text', 'text', 'image', 'image'], { pages_failed_ai: failed([3, 4]) });
      seedManual(w, run, source, 3);
      const ask = (body: Record<string, unknown>) => asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, ...body }));

      const dry = await ask({ selector: 'failed_ai' });
      expect(dry.pages.map((p) => p.n)).toEqual([4]);
      expect(dry.estimate.tokens).toBe(4_500);
      expect(await code(ask({ pages: [{ source_id: source.id, n: 3 }] }))).toMatchObject({ status: 422, details: { reason: 'not_rereadable' } });
      await ask({ selector: 'failed_ai', confirm_replace: true });
      expect(source.ai_batches.map((b: any) => b.pages)).toEqual([[4]]);
    });

    it('las dos fallidas escritas a mano → no hay nada que volver a leer; sin una de las tablas, esa página vuelve', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['image', 'image'], { pages_failed_ai: failed([1, 2]) });
      const [first] = [1, 2].map((n) => seedManual(w, run, source, n));
      const ask = () => asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, selector: 'failed_ai' }));

      expect(await code(ask())).toMatchObject({ code: 'IMPORT_RUN_STATE_CONFLICT', status: 409 });
      first.status = 'skipped';
      expect((await ask()).pages.map((p) => p.n)).toEqual([1]);
    });

    it('un grupo de más de 50 páginas dice cuántas quedan', async () => {
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, Array.from({ length: 53 }, () => 'text'));
      const dry = await asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, selector: 'improvable' }));
      expect(dry.pages).toHaveLength(50);
      expect(dry.pages_left).toBe(3);
    });

    it('rechaza lo que no se puede volver a leer', async () => {
      const w = build();
      const run = seedRun(w);
      const excluded = [{ pages: [2], mode: 'image', status: 'excluded', reason: 'skipped', dedup_id: 'x' }];
      const source = seedPdf(w, run, ['text', 'text'], { ai_batches: excluded });
      const ask = (body: Record<string, unknown>) =>
        asUser(AUTHOR, () => code(w.service.reread(run.public_id, { revision: 3, confirm_replace: false, ...body } as any)));
      const page = (n: number, source_id = source.id) => ask({ pages: [{ source_id, n }] });

      expect(await page(2)).toMatchObject({ code: 'IMPORT_AI_RANGE_INVALID', status: 422, details: { reason: 'not_rereadable' } });
      expect(await page(3)).toMatchObject({ details: { reason: 'out_of_bounds' } });
      expect(await page(1, 999)).toMatchObject({ details: { reason: 'unknown_source' } });
      expect(await ask({ pages: Array.from({ length: 51 }, (_, i) => ({ source_id: source.id, n: i + 1 })) })).toMatchObject({ details: { reason: 'over_limit' } });
      expect((await ask({})).code).toBe('SYS_VALIDATION_001');
      expect((await ask({ selector: 'improvable', pages: [{ source_id: source.id, n: 1 }] })).code).toBe('SYS_VALIDATION_001');
      expect(await ask({ selector: 'improvable', revision: 2 })).toMatchObject({ code: 'IMPORT_RUN_REVISION_CONFLICT', status: 409 });
      source.storage_status = 'deleted';
      expect(await page(1)).toMatchObject({ code: 'IMPORT_RUN_STATE_CONFLICT', status: 409 });
    });

    it('sin saldo → 409 con resets_at', async () => {
      const w = build({ cap: 100, used: 100 });
      const run = seedRun(w);
      seedPdf(w, run, ['text']);
      expect(
        await asUser(AUTHOR, () => code(w.service.reread(run.public_id, { revision: 3, confirm_replace: false, selector: 'improvable' }))),
      ).toMatchObject({ code: 'IMPORT_AI_QUOTA_STILL_PAUSED', status: 409, details: { resets_at: '2027-01-01T05:00:00.000Z' } });
    });
  });

  describe('confirm_replace', () => {
    it('desde ready: suma un lote reread, la aceptación original no cambia y el carril recibe un solo trabajo', async () => {
      const w = build();
      const run = seedRun(w);
      const before = { pages: [1], mode: 'image', status: 'saved', dedup_id: `import:${run.public_id}:1:1:1`, tokens_in: 1, tokens_out: 1, calls: 1, estimate: 1 };
      const source = seedPdf(w, run, ['image', 'text', 'text+image'], { ai_batches: [before] });
      const table = seedTable(w, run, source, 2, [{}]);
      const other = seedTable(w, run, source, 1, [{}]);
      const result = await asUser(AUTHOR, () =>
        w.service.reread(run.public_id, { revision: 3, confirm_replace: true, pages: [{ source_id: source.id, n: 2 }, { source_id: source.id, n: 3 }] }),
      );

      expect(result).toMatchObject({ status: 'analyzing', revision: 4, estimate: { tokens: 9_000 } });
      expect(source.ai_batches).toHaveLength(2);
      expect(source.ai_batches[0]).toEqual(before);
      expect(source.ai_batches[1]).toMatchObject({ mode: 'reread', pages: [2, 3], estimate: 9_000, status: 'in_flight', accepted_by: 100 });
      expect(run.ai_consent).toEqual(ACCEPTANCE);
      expect([table.status, other.status]).toEqual(['rereading', 'pending']);
      expect(w.queue.add).toHaveBeenCalledTimes(1);
      expect(w.queue.add.mock.calls[0][1]).toMatchObject({ reread: true, revision: 4, accepted_at: source.ai_batches[1].accepted_at });
      // Confirming again while it is reading.
      expect(
        await asUser(AUTHOR, () => code(w.service.reread(run.public_id, { revision: 4, confirm_replace: true, pages: [{ source_id: source.id, n: 2 }] }))),
      ).toMatchObject({ status: 409 });
    });

    it('el proceso muere antes de encolar: la importación vuelve a como estaba, con las páginas como no releídas', async () => {
      const w = build();
      const run = seedRun(w, { ai_usage: { total: 150 } });
      const source = seedPdf(w, run, ['text', 'text']);
      const table = seedTable(w, run, source, 1, [{ edits: { '0': 'x' } }]);
      const left = seedTable(w, run, source, 2, [{}]);
      left.status = 'skipped';
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      w.queue.add.mockImplementation(() => {
        dead();
        return new Promise<never>(() => undefined);
      });
      void asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, confirm_replace: true, selector: 'improvable' }));
      await died;
      const accepted_at = source.ai_batches[0].accepted_at;
      expect(run.ai_usage).toEqual({
        total: 150,
        reread: { accepted_at, revision: 4, pause_seq: 0, tables: { [String(table.id)]: 'pending' } },
      });

      const staging = { prepareTable: jest.fn(), closeAiRead: jest.fn(async () => false) };
      const rescue = new ImportRereadRescueService(memoryPrisma(w.db), staging as any, new ImportStagingDecisionsService(memoryPrisma(w.db)));
      expect(await asUser(AUTHOR, () => rescue.rescue(run as any, { accepted_at }))).toBe(true);
      expect(run).toMatchObject({ status: 'ready', revision: 4, ai_usage: { total: 150 } });
      expect([table.status, left.status]).toEqual(['pending', 'skipped']);
      expect(w.db.rows('import_staging_rows', { table_id: table.id })).toMatchObject([{ edited: true }]);
      expect(source.ai_batches).toMatchObject([{ status: 'failed', reason: 'skipped', calls: 0 }]);
    });

    it('36 páginas → una sola confirmación, un trabajo y 18 lotes; mientras se lee no se puede confirmar', async () => {
      const w = build();
      const run = seedRun(w);
      const all = Array.from({ length: 36 }, (_, i) => i + 1);
      const source = seedPdf(w, run, all.map(() => 'image'), { pages_failed_ai: failed(all) });
      await asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, confirm_replace: true, selector: 'failed_ai' }));
      expect(source.ai_batches.map((b: any) => b.pages.length)).toEqual(Array(18).fill(2));
      expect(source.ai_batches.flatMap((b: any) => b.pages)).toEqual(all);
      expect(w.queue.add).toHaveBeenCalledTimes(1);
      expect((await asUser(AUTHOR, () => w.view.view(run as StagingRunRecord))).can_confirm).toBe(false);
    });

    it('dos páginas que juntas salieron cortadas se piden por separado la siguiente vez', async () => {
      const w = build();
      const run = seedRun(w);
      const before = { pages: [1, 2], mode: 'reread', status: 'failed', reason: 'skipped', calls: 1, dedup_id: 'x' };
      const source = seedPdf(w, run, ['image', 'image', 'image', 'image'], { ai_batches: [before] });
      const pages = [1, 2, 3, 4].map((n) => ({ source_id: source.id, n }));
      await asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, confirm_replace: true, pages }));
      expect(source.ai_batches.slice(1).map((b: any) => b.pages)).toEqual([[1], [2], [3, 4]]);
    });

    it('sin ai_consent también se registra el lote', async () => {
      const w = build();
      const run = seedRun(w, { ai_consent: null });
      const source = seedPdf(w, run, ['text']);
      await asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 3, confirm_replace: true, selector: 'improvable' }));
      expect(source.ai_batches).toHaveLength(1);
      expect(run).toMatchObject({ ai_consent: null, status: 'analyzing' });
      expect(w.queue.add).toHaveBeenCalledTimes(1);
    });

    it.each([['applying', null], ['analyzing', null], ['needs_input', 'ai_consent']])('desde %s/%s → 409', async (status, reason) => {
      const w = build();
      const run = seedRun(w, { status, needs_input_reason: reason });
      seedPdf(w, run, ['text']);
      expect(
        await asUser(AUTHOR, () => code(w.service.reread(run.public_id, { revision: 3, confirm_replace: true, selector: 'improvable' }))),
      ).toMatchObject({ code: 'IMPORT_RUN_STATE_CONFLICT', status: 409 });
    });

    it('si no se puede encolar, todo queda como estaba', async () => {
      const w = build({ queueFails: true });
      const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'decisions' });
      const source = seedPdf(w, run, ['text'], { ai_batches: [] });
      const table = seedTable(w, run, source, 1, [{}]);
      expect(
        await asUser(AUTHOR, () => code(w.service.reread(run.public_id, { revision: 3, confirm_replace: true, selector: 'improvable' }))),
      ).toMatchObject({ code: 'IMPORT_RUN_ENQUEUE_FAILED', details: { revision: 4 } });
      expect(run).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', revision: 4 });
      expect(source.ai_batches).toEqual([]);
      expect(table.status).toBe('pending');
      // With the revision of the error the next try goes through, without reloading.
      w.queue.add.mockImplementation(async () => undefined);
      expect(
        await asUser(AUTHOR, () => w.service.reread(run.public_id, { revision: 4, confirm_replace: true, selector: 'improvable' })),
      ).toMatchObject({ status: 'analyzing', revision: 5 });
    });

    it('solo el autor: un colega con lectura → 403; otra tienda → 404', async () => {
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, ['text']);
      const ask = (who: typeof AUTHOR) =>
        asUser(who, () => code(w.service.reread(run.public_id, { revision: 3, confirm_replace: true, selector: 'improvable' })));
      expect(await ask(READER)).toMatchObject({ code: 'IMPORT_RUN_AUTHOR_ONLY', status: 403 });
      expect(await ask(OTHER_STORE)).toMatchObject({ status: 404 });
    });
  });

  describe('available_actions', () => {
    useImportScope({ formats: ['csv', 'xlsx', 'pdf'] } as any);
    const actions = async (w: World, run: any) => (await asUser(AUTHOR, () => w.view.view(run))).available_actions;

    it('ofrece mejorar y reintentar con saldo; con tope 0 ninguna de las dos', async () => {
      for (const [cap, offered] of [[1_000_000, true], [0, false]] as const) {
        const w = build({ cap });
        const run = seedRun(w);
        seedPdf(w, run, ['text', 'image'], { pages_failed_ai: failed([2]) });
        const ids = await actions(w, run);
        expect([ids.includes('improve_pages'), ids.includes('retry_pages')]).toEqual([offered, offered]);
        expect(ids).toContain('exclude_pages');
      }
    });

    it('no ofrece mejorar si las páginas con texto ya se escribieron a mano', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['text']);
      expect(await actions(w, run)).toContain('improve_pages');
      w.db.insert('import_tables', {
        run_id: run.id, store_id: 1, organization_id: ORG, source_id: source.id,
        table_key: 'm1', locator: manualPageLocator(1), is_manual: true, status: 'pending',
      });
      expect(await actions(w, run)).not.toContain('improve_pages');
    });

    it('una página fallida escrita a mano deja de verse fallida, y vuelve si su tabla queda fuera', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['image', 'image'], { pages_failed_ai: failed([1, 2]) });
      const seen = async () => {
        const view = await asUser(AUTHOR, () => w.view.view(run as StagingRunRecord));
        const ids = view.available_actions;
        return [view.sources[0].pages_failed_ai.map((p) => p.page), ids.includes('retry_pages'), ids.includes('exclude_pages')];
      };
      seedManual(w, run, source, 1);
      expect(await seen()).toEqual([[2], true, true]);
      const second = seedManual(w, run, source, 2);
      expect(await seen()).toEqual([[], false, false]);
      second.status = 'skipped';
      expect(await seen()).toEqual([[2], true, true]);
      expect(source.pages_failed_ai).toHaveLength(2);
    });

    it('con la lectura con IA apagada no ofrece ninguna de las dos', async () => {
      (IMPORT_ENABLED_SCOPE as any).formats = ['csv', 'xlsx'];
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, ['text', 'image'], { pages_failed_ai: failed([2]) });
      const ids = await actions(w, run);
      expect(ids).not.toEqual(expect.arrayContaining(['retry_pages']));
      expect(ids).not.toEqual(expect.arrayContaining(['improve_pages']));
      expect(ids).toContain('exclude_pages');
    });

    it('la vista dice qué páginas no se pudieron volver a leer, hasta que se lean', async () => {
      const w = build();
      const run = seedRun(w);
      const lost = { pages: [1, 2], mode: 'reread', status: 'failed', reason: 'provider_error', dedup_id: 'x', calls: 1 };
      const source = seedPdf(w, run, ['text', 'image'], { ai_batches: [lost], pages_failed_ai: failed([2]) });
      const view = async () => (await asUser(AUTHOR, () => w.view.view(run as StagingRunRecord))).sources[0];
      expect((await view()).pages_reread_failed).toEqual([{ page: 1, code: 'provider_error' }]);
      source.ai_batches = [lost, { ...lost, pages: [1], status: 'saved' }];
      expect(await view()).not.toHaveProperty('pages_reread_failed');
    });

    it('la vista dice qué páginas no se pueden volver a leer: las excluidas y las escritas a mano (u5-03)', async () => {
      const w = build();
      const run = seedRun(w);
      const out = { pages: [2], mode: 'image', status: 'excluded', reason: 'skipped', dedup_id: 'x' };
      const source = seedPdf(w, run, ['text', 'text', 'text', 'text'], { ai_batches: [out] });
      const manual = seedManual(w, run, source, 3);
      const view = async () => (await asUser(AUTHOR, () => w.view.view(run as StagingRunRecord))).sources[0];
      const accepts = (n: number) =>
        asUser(AUTHOR, () => code(w.service.reread(run.public_id, { revision: 3, confirm_replace: false, pages: [{ source_id: source.id, n }] } as any)));
      expect((await view()).pages_not_rereadable).toEqual([2, 3]);
      // The same ones the route refuses.
      expect(await Promise.all([1, 2, 3, 4].map(async (n) => (await accepts(n)).code))).toEqual([
        'OK', 'IMPORT_AI_RANGE_INVALID', 'IMPORT_AI_RANGE_INVALID', 'OK',
      ]);
      manual.status = 'skipped';
      source.ai_batches = [out, { ...out, status: 'saved' }];
      expect(await view()).not.toHaveProperty('pages_not_rereadable');
    });

    it('sin el original guardado, o esperando otra cosa, no se ofrecen', async () => {
      const w = build();
      const gone = seedRun(w);
      seedPdf(w, gone, ['text', 'image'], { pages_failed_ai: failed([2]), storage_status: 'deleted' });
      const waiting = seedRun(w, { status: 'needs_input', needs_input_reason: 'ai_consent' });
      seedPdf(w, waiting, ['text', 'image'], { pages_failed_ai: failed([2]) });
      for (const run of [gone, waiting]) {
        const ids = await actions(w, run);
        expect(ids).not.toContain('improve_pages');
        expect(ids).not.toContain('retry_pages');
      }
    });
  });

  describe('visor de la página', () => {
    const prefix = (run: any) => `imports/${ORG}/1/${run.public_id}/pages/`;

    it('texto inline con tope e imagen firmada 5 minutos, sin ninguna URL .txt', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['text']);
      seedTable(w, run, source, 1, [{}]);
      w.objects.set(`${prefix(run)}${source.id}-1.txt`, Buffer.from('ñ'.repeat(IMPORT_PAGE_TEXT_MAX_CHARS + 5)));
      w.objects.set(`${prefix(run)}${source.id}-1.jpg`, Buffer.from('jpg'));
      const page = await asUser(READER, () => w.service.page(run.public_id, source.id, 1));

      expect(page.text).toHaveLength(IMPORT_PAGE_TEXT_MAX_CHARS);
      expect(page.text_truncated).toBe(true);
      expect(page.image_url).toBe(`https://s3/${prefix(run)}${source.id}-1.jpg?expires=300`);
      expect(JSON.stringify(page)).not.toContain('.txt');
      expect(w.documents.renderPdfPages).not.toHaveBeenCalled();
    });

    it('página no aceptada: se dibuja a pedido y queda guardada', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['image', 'image']);
      w.objects.set(source.s3_key, Buffer.from('%PDF'));
      const page = () => asUser(AUTHOR, () => w.service.page(run.public_id, source.id, 2));
      expect((await page()).image_url).toContain(`${source.id}-2.jpg`);
      await page();
      expect(w.documents.renderPdfPages).toHaveBeenCalledTimes(1);
      expect(w.documents.renderPdfPages.mock.calls[0][1]).toMatchObject({ pageRange: { from: 2, to: 2 }, maxPages: 1 });
    });

    it('si el original se borra mientras se dibuja, lo escrito también se borra → 404', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['image']);
      w.objects.set(source.s3_key, Buffer.from('%PDF'));
      const render = w.documents.renderPdfPages.getMockImplementation()!;
      w.documents.renderPdfPages.mockImplementation(async (b, o) => {
        source.storage_status = 'deleted';
        return render(b, o);
      });
      expect(await asUser(AUTHOR, () => code(w.service.page(run.public_id, source.id, 1)))).toMatchObject({ code: 'IMPORT_RUN_NOT_FOUND', status: 404 });
      expect([...w.objects.keys()].filter((k) => k.includes('/pages/'))).toEqual([]);
      expect(w.s3.deleteFile).toHaveBeenCalledWith(expect.stringContaining('.jpg'), 'v1');
    });

    it('otra tienda → 404; sin lectura y sin ser autor → 403; fuera del archivo o ya borrado → 404', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, ['text']);
      const foreign = seedPdf(w, seedRun(w), ['text']);
      const ask = (who: typeof AUTHOR, sourceId = source.id, n = 1) => asUser(who, () => code(w.service.page(run.public_id, sourceId, n)));

      expect(await ask(OTHER_STORE)).toMatchObject({ code: 'IMPORT_RUN_NOT_FOUND', status: 404 });
      expect(await ask(COLLEAGUE)).toMatchObject({ code: 'AUTH_PERM_001', status: 403 });
      expect((await ask(AUTHOR, foreign.id)).status).toBe(404);
      expect((await ask(AUTHOR, source.id, 2)).status).toBe(404);
      source.storage_status = 'deleted';
      expect((await ask(AUTHOR)).status).toBe(404);
      expect(w.s3.getPresignedUrl).not.toHaveBeenCalled();
    });

    describe('una página con datos de nómina pide lo mismo que descargar el archivo (u6-23)', () => {
      const EMPLOYEES = 'store:payroll:employees:read';
      const PAYROLL = 'store:payroll:runs:read';
      const open = (table: Record<string, unknown> | null, status = 'ready') => {
        const w = build();
        const run = seedRun(w, { status });
        const source = seedPdf(w, run, ['text']);
        if (table) Object.assign(seedTable(w, run, source, 1, [{}]), table);
        w.objects.set(`${prefix(run)}${source.id}-1.jpg`, Buffer.from('jpg'));
        const ask = (who: typeof AUTHOR, ...extra: string[]) =>
          asUser({ ...who, permissions: [...who.permissions, ...extra] }, () => code(w.service.page(run.public_id, source.id, 1)));
        return { w, ask };
      };

      it('nómina: 403 sin el permiso, 200 con él', async () => {
        const { w, ask } = open({ unsupported_kind: SETTLED_PAYROLL.kind });
        expect(await ask(READER)).toMatchObject({ code: 'SYS_FORBIDDEN_001', status: 403 });
        expect(w.s3.getPresignedUrl).not.toHaveBeenCalled();
        expect(await ask(READER, PAYROLL)).toMatchObject({ code: 'OK' });
      });

      it('productos: basta `store:imports:read`', async () => {
        expect(await open({ target_key: 'products' }).ask(READER)).toMatchObject({ code: 'OK' });
      });

      it('un archivo del que nadie leyó una tabla puede traer nómina: pide los dos', async () => {
        const { ask } = open(null);
        expect((await ask(READER, EMPLOYEES)).status).toBe(403);
        expect((await ask(READER, EMPLOYEES, PAYROLL)).status).toBe(200);
      });

      it('quien lo subió lo ve mientras lo revisa; cuando ya se cargó, con los permisos del archivo', async () => {
        expect((await open({ target_key: 'employees' }).ask(AUTHOR)).status).toBe(200);
        const loaded = open({ target_key: 'employees' }, 'completed');
        expect((await loaded.ask(AUTHOR)).status).toBe(403);
        expect((await loaded.ask(AUTHOR, EMPLOYEES)).status).toBe(200);
      });
    });

    describe('una página sin miniatura (u6-23)', () => {
      const world = (pages = 1) => {
        const w = build();
        const run = seedRun(w);
        const source = seedPdf(w, run, Array.from({ length: pages }, () => 'image'));
        w.objects.set(source.s3_key, Buffer.from('%PDF'));
        const see = (n = 1) => asUser(AUTHOR, () => w.service.page(run.public_id, source.id, n));
        return { w, run, source, see };
      };

      it('5 personas la abren a la vez: una descarga y un dibujo', async () => {
        const { w, source, see } = world();
        const seen = await Promise.all(Array.from({ length: 5 }, () => see()));
        expect(new Set(seen.map((p) => p.image_url)).size).toBe(1);
        expect(seen[0].image_url).toContain(`${source.id}-1.jpg`);
        expect(w.s3.downloadFile.mock.calls.filter(([key]) => key === source.s3_key)).toHaveLength(1);
        expect(w.documents.renderPdfPages).toHaveBeenCalledTimes(1);
      });

      it('6 páginas distintas a la vez: nunca se dibujan más de las que caben, y salen todas', async () => {
        const { w, see } = world(6);
        const render = w.documents.renderPdfPages.getMockImplementation()!;
        let now = 0;
        let most = 0;
        w.documents.renderPdfPages.mockImplementation(async (b, o) => {
          most = Math.max(most, ++now);
          await new Promise((r) => setImmediate(r));
          now -= 1;
          return render(b, o);
        });
        const seen = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => see(n)));
        expect(seen.every((p) => !!p.image_url)).toBe(true);
        expect(most).toBe(IMPORT_PAGE_DRAW_CONCURRENCY);
      });

      it('una que no se puede dibujar se intenta una vez; sus 3 visitas traen el texto', async () => {
        const { w, see } = world();
        w.documents.renderPdfPages.mockImplementation(async (_b, o) => ({
          pages: [{ page_number: o.pageRange.from, text: 'Total 90.000' } as any],
        }));
        for (let i = 0; i < 3; i++) expect(await see()).toEqual({ text: 'Total 90.000' });
        expect(w.documents.renderPdfPages).toHaveBeenCalledTimes(1);
        expect(w.s3.downloadFile.mock.calls.filter(([key]) => !key.includes('/pages/'))).toHaveLength(1);
      });

      it('una que rompe el dibujo y no tiene texto dice que no se pudo mostrar', async () => {
        const { w, see } = world();
        w.documents.renderPdfPages.mockRejectedValue(new Error('bad xref'));
        for (let i = 0; i < 3; i++) expect((await see()).message).toMatch(/No pudimos mostrar esta página/);
        expect(w.documents.renderPdfPages).toHaveBeenCalledTimes(1);
      });

      it('una página anotada como imposible se vuelve a intentar más tarde', async () => {
        const { w, see } = world();
        w.documents.renderPdfPages.mockRejectedValueOnce(new Error('bad xref'));
        expect(await see()).not.toHaveProperty('image_url');
        expect(await see()).not.toHaveProperty('image_url');
        const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + IMPORT_PAGE_NOT_DRAWN_MS);
        try {
          expect((await see()).image_url).toBeDefined();
        } finally {
          later.mockRestore();
        }
        expect(w.documents.renderPdfPages).toHaveBeenCalledTimes(2);
      });

      it.each([
        ['V8', () => new RangeError('Array buffer allocation failed')],
        ['el lienzo, detrás del mensaje que ve la persona', () => Object.assign(new Error('No se pudo leer el PDF del documento.'), { cause: new Error('Create skia surface failed') })],
        ['el sistema', () => Object.assign(new Error('spawn'), { code: 'ENOMEM' })],
      ])('se acabó la memoria al dibujar (%s): no queda como imposible y la visita siguiente la dibuja (u5-34)', async (_who, failure) => {
        const { w, see } = world();
        w.documents.renderPdfPages.mockRejectedValueOnce(failure());
        expect(await see()).not.toHaveProperty('image_url');
        expect([...w.objects.keys()].filter((k) => k.endsWith('.not-drawn'))).toEqual([]);
        expect((await see()).image_url).toBeDefined();
      });

      it('una foto que no cabe en memoria tampoco queda como imposible; una dañada sí (u5-34)', async () => {
        const photo = createCanvas(40, 30).toBuffer('image/png');
        for (const [failure, noted] of [['vips: out of memory', 0], ['Input buffer has corrupt header', 1]] as const) {
          const { w, source, see } = world();
          source.format_class = 'image';
          w.objects.set(source.s3_key, photo);
          const broken = jest.spyOn(sharp.prototype, 'toBuffer').mockRejectedValue(new Error(failure));
          try {
            expect(await see()).not.toHaveProperty('image_url');
          } finally {
            broken.mockRestore();
          }
          expect([...w.objects.keys()].filter((k) => k.endsWith('.not-drawn'))).toHaveLength(noted);
        }
      });

      it.each(['downloadFile', 'putObjectEncrypted'] as const)('S3 falla un momento (%s): no queda anotada y la visita siguiente la dibuja', async (broken) => {
        const { w, see } = world();
        w.s3[broken].mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }) as never);
        expect(await see().catch(() => ({}))).not.toHaveProperty('image_url');
        expect([...w.objects.keys()].filter((k) => k.endsWith('.not-drawn'))).toEqual([]);
        expect((await see()).image_url).toBeDefined();
      });
    });

    it('un Word dice por qué no se ve', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, [], { format_class: 'text', pages_total: 1 });
      w.objects.set(source.s3_key, Buffer.from('PK\u0003\u0004 y lo demás'));
      const page = await asUser(AUTHOR, () => w.service.page(run.public_id, source.id, 1));
      expect(page).toEqual({ message: expect.stringMatching(/Word no se puede ver aquí/) });
    });

    it('una lista que empieza por «PK-001» se ve como texto, no como un Word (u5-34)', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, [], { format_class: 'text', pages_total: 1 });
      w.objects.set(source.s3_key, Buffer.from('PK-001 Camisa 25.000'));
      expect(await asUser(AUTHOR, () => w.service.page(run.public_id, source.id, 1))).toEqual({ text: 'PK-001 Camisa 25.000' });
    });

    it.each([['tildes', 'á'], ['de tres bytes', '€'], ['de cuatro bytes', '😀']])(
      'un texto de 20 MB no se descarga entero y la letra del corte sale completa (%s)',
      async (_name, letter) => {
        const w = build();
        const run = seedRun(w);
        const source = seedPdf(w, run, [], { format_class: 'text', pages_total: 1 });
        for (const lead of ['', 'x']) {
          const size = 20 * 1024 * 1024;
          w.objects.set(source.s3_key, Buffer.from(lead + letter.repeat(Math.ceil(size / Buffer.byteLength(letter)))));
          const page = await asUser(AUTHOR, () => w.service.page(run.public_id, source.id, 1));
          expect(page.text_truncated).toBe(true);
          expect(page.text!.length).toBeGreaterThanOrEqual(IMPORT_PAGE_TEXT_MAX_CHARS - 1);
          expect(page.text!.replace(lead, '').split(letter).join('')).toBe('');
        }
        expect(w.s3.downloadFile).not.toHaveBeenCalled();
        for (const [, length] of w.s3.downloadHead.mock.calls) expect(length).toBeLessThan(70_000);
      },
    );

    it('un texto corto sale completo, sin decir que se cortó', async () => {
      const w = build();
      const run = seedRun(w);
      const source = seedPdf(w, run, [], { format_class: 'text', pages_total: 1 });
      w.objects.set(source.s3_key, Buffer.from('2 panes de maíz a 500 cada uno €'));
      expect(await asUser(AUTHOR, () => w.service.page(run.public_id, source.id, 1))).toEqual({ text: '2 panes de maíz a 500 cada uno €' });
    });

    it('el endpoint exige permiso de importaciones: sin él la guarda responde 403', () => {
      const guard = new PermissionsGuard(new Reflector());
      const allowed = (handler: 'page' | 'reread', permissions: string[]) => {
        const user = { id: 1, roles: ['cashier'], permissions: permissions.map((name) => ({ name, status: 'active' })) };
        const context: any = {
          getHandler: () => ImportAiController.prototype[handler],
          getClass: () => ImportAiController,
          switchToHttp: () => ({ getRequest: () => ({ user, route: { path: '/x' }, method: 'GET' }) }),
        };
        try {
          return guard.canActivate(context);
        } catch (e: any) {
          return e.getStatus();
        }
      };
      expect(allowed('page', [])).toBe(403);
      expect(allowed('page', ['store:imports:read'])).toBe(true);
      expect(allowed('reread', ['store:imports:read'])).toBe(403);
      expect(allowed('reread', [USE])).toBe(true);
    });
  });
});
