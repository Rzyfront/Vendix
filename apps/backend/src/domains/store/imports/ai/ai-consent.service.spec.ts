/* eslint-disable @typescript-eslint/no-explicit-any */
// Only the class tokens are used: every dependency is a fake below.
jest.mock('../../subscriptions/services/ai-pool.service', () => ({
  AiPoolService: class AiPoolService {},
}));
jest.mock('../../subscriptions/services/ai-topup.service', () => ({
  AiTopupService: class AiTopupService {},
}));
jest.mock('@common/services/s3.service', () => ({
  S3Service: class S3Service {},
}));

import { randomUUID } from 'node:crypto';
import { importAiAcceptedMark } from '../analysis/import-analyze-ai.types';
import { ImportAiLaneDispatcher } from '../analysis/import-ai-lane.dispatcher';
import { pdfTextLaneOutcome } from '../extract/document/pdf-text-table.extractor';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import {
  MemoryDb,
  MemoryStagingRepository,
  asUser,
  fakeRegistry,
  memoryPrisma,
} from '../staging/testing/staging-memory.double';
import {
  AiConsentService,
  IMPORT_AI_DEFERRED_NOTE,
  IMPORT_AI_PROVIDER_NOTE_IMAGES,
  IMPORT_AI_PROVIDER_NOTE_RETENTION,
  composeProviderNote,
  deferredKindsNote,
} from './ai-consent.service';
import { ImportAiCostEstimator, withAiMargin } from './import-ai-cost-estimator';
import { ImportPlanCapabilitiesService } from './import-plan-capabilities.service';

const ORG = 10;
const AUTHOR = { store_id: 1, organization_id: ORG, user_id: 100, permissions: ['store:imports:use'] };
const COLLEAGUE = { store_id: 1, organization_id: ORG, user_id: 200, permissions: ['store:imports:use', 'store:imports:read'] };
const PAGE = 4_500;

interface PoolState {
  windows?: { key: string; tokens_cap: number; tokens_used: number; resets_at: string | null }[];
  down?: boolean;
  topup?: number;
}

const windows = (opts: { free?: number; cap?: number; resetsAt?: string }) => {
  const cap = opts.cap ?? 5_000_000;
  const used = Math.max(0, cap - (opts.free ?? cap));
  return [
    { key: 'window', tokens_cap: cap, tokens_used: used, resets_at: opts.resetsAt ?? null },
    { key: 'week', tokens_cap: cap * 10, tokens_used: 0, resets_at: null },
    { key: 'month', tokens_cap: cap * 30, tokens_used: 0, resets_at: null },
  ];
};

function build(pool: PoolState = {}, opts: { openRouter?: boolean; queueFails?: boolean; staging?: object } = {}) {
  const db = new MemoryDb();
  const prisma = memoryPrisma(db);
  const repo = new MemoryStagingRepository(db);
  const access = new ImportRunAccessService(prisma);
  const decisions = new ImportStagingDecisionsService(prisma);
  const state = { ...pool };
  const poolFake = {
    getStatus: jest.fn(async () => {
      if (state.down) throw new Error('ECONNREFUSED redis');
      return { windows: state.windows ?? windows({}) };
    }),
    consume: jest.fn(),
    check: jest.fn(),
  };
  const topups = { getActiveBalance: jest.fn(async () => ({ tokens: state.topup ?? 0, next_expires_at: null })) };
  const globalPrisma = {
    ai_engine_applications: {
      findFirst: jest.fn(async () => ({
        config: opts.openRouter ? { provider: 'openrouter', base_url: 'https://openrouter.ai/api/v1' } : { provider: 'openai', base_url: null },
      })),
    },
  };
  const queue = {
    getJob: jest.fn(async () => undefined),
    add: jest.fn(async () => {
      if (opts.queueFails) throw new Error('redis down');
      return undefined;
    }),
  };
  const dispatcher = new ImportAiLaneDispatcher(prisma, queue as any);
  const s3 = { downloadFile: jest.fn() };
  const estimator = new ImportAiCostEstimator(prisma, s3 as any, poolFake as any);
  const consent = new AiConsentService(
    prisma,
    globalPrisma as any,
    access,
    decisions,
    dispatcher,
    estimator,
    poolFake as any,
    (opts.staging ?? { recheckRead: async () => undefined, askUndecided: async () => undefined }) as any,
    topups as any,
  );
  const capabilities = new ImportPlanCapabilitiesService(poolFake as any);
  const view = new ImportRunViewService(prisma, repo as any, fakeRegistry([]), decisions, access, capabilities, consent);
  return { db, prisma, state, poolFake, topups, queue, dispatcher, estimator, consent, view, access, decisions };
}

type World = ReturnType<typeof build>;

function seedRun(w: World, data: Record<string, unknown> = {}) {
  const created = new Date();
  return w.db.insert('import_runs', {
    public_id: randomUUID(),
    store_id: AUTHOR.store_id,
    organization_id: ORG,
    user_id: AUTHOR.user_id,
    number: 1,
    origin: 'importer',
    status: 'needs_input',
    needs_input_reason: 'ai_consent',
    revision: 3,
    ai_pause_seq: 0,
    ai_usage: { classifier_calls: 0, llm_tokens: 0, units_charged: 0 },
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

/** A PDF source as the fast lane leaves it (E1: modes; pending = its `image` pages). */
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
    lane: modes.includes('image') ? 'ai' : 'fast',
    pages_total: modes.length,
    page_count: modes.length,
    page_modes: modes.map((mode, i) => ({ n: i + 1, mode })),
    pages_pending: modes.flatMap((m, i) => (m === 'image' ? [i + 1] : [])),
    ...extra,
  });
}

function seedPhoto(w: World, run: any) {
  return w.db.insert('import_sources', {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    sha256: 'b'.repeat(64),
    file_name: 'foto.jpg',
    size_bytes: BigInt(1000),
    format_class: 'image',
    storage_status: 'stored',
    lane: 'ai',
    pages_total: 1,
    page_count: 1,
    pages_pending: [1],
  });
}

/** E2 table of a text page with 2 rows (`extracted_by: 'pdf_text'`). */
function seedE2Table(w: World, run: any, source: any, page: number) {
  const table = w.db.insert('import_tables', {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    source_id: source.id,
    table_key: `p${page}`,
    locator: `pág. ${page}`,
    status: 'pending',
    layout: 'raw',
    extracted_by: 'pdf_text',
    row_count: 2,
  });
  for (const i of [1, 2]) {
    w.db.insert('import_staging_rows', {
      run_id: run.id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      table_id: table.id,
      row_ref: `${source.id}:p${page}:f${i}`,
      row_number: i,
      raw: [`Línea ${i}`],
      data: {},
      status: 'pending',
      action: 'create',
      excluded: false,
    });
  }
  return table;
}

/** The pending estimate the fast lane stores once (§8.3). */
async function enterConsent(w: World, run: any) {
  const sources = w.db.rows('import_sources', { run_id: run.id });
  const estimate = await asUser(AUTHOR, () =>
    w.estimator.estimate({
      run_id: run.id,
      public_id: run.public_id,
      store_id: run.store_id,
      work: sources
        .filter((s: any) => s.pages_pending.length)
        .map((s: any) => ({
          source_id: s.id,
          kind: s.format_class === 'image' ? 'photo' : 'pdf_image_pages',
          pages: s.pages_pending,
        })),
    }),
  );
  w.db.rows('import_runs', { id: run.id })[0].ai_consent = estimate ? { estimate } : null;
  return estimate;
}

const fresh = (w: World, run: any) => w.db.rows('import_runs', { id: run.id })[0];
const source = (w: World, s: any) => w.db.rows('import_sources', { id: s.id })[0];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

async function expectError(promise: Promise<unknown>, code: string): Promise<any> {
  try {
    await promise;
  } catch (error) {
    const body = (error as any).getResponse?.();
    expect(body?.error_code).toBe(code);
    return body;
  }
  throw new Error(`expected ${code}`);
}

describe('AiConsentService (u4-04, §7.2 E2e, §8.3, §8.4)', () => {
  describe('aceptación registrada antes de leer', () => {
    it('sin aceptación no se encola el carril IA y el pool no cambia', async () => {
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, Array(40).fill('image'));
      await enterConsent(w, run);

      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.ai_consent?.estimate.tokens).toBe(40 * PAGE);
      const enqueue = await asUser(AUTHOR, () => w.dispatcher.enqueue(run.id));
      expect(enqueue).toEqual({ enqueued: false, reason: 'no_consent' });
      expect(w.queue.add).not.toHaveBeenCalled();
      expect(w.poolFake.consume).not.toHaveBeenCalled();
      expect(fresh(w, run).status).toBe('needs_input');
    });

    it('range 1–10 de 40 → guarda quién y cuándo, accepted_estimate de esas 10 y encola solo esas páginas', async () => {
      const w = build();
      const run = seedRun(w);
      const pdf = seedPdf(w, run, Array(40).fill('image'));
      const estimate = await enterConsent(w, run);

      const result = await asUser(AUTHOR, () =>
        w.consent.read(run.public_id, { mode: 'range', ranges: [{ source_id: pdf.id, from: 1, to: 10 }], revision: 3 }),
      );
      expect(result).toEqual({ revision: 4, status: 'analyzing', needs_input_reason: null });
      const after = fresh(w, run);
      expect(after.status).toBe('analyzing');
      // u5-21: the sweep knows this acceptance even if Redis loses its job.
      expect(after.ai_resume_job_id).toBe(importAiAcceptedMark(4, after.ai_pause_seq ?? 0, after.ai_consent.accepted_at));
      expect(after.ai_consent).toMatchObject({
        mode: 'range',
        ranges: [{ source_id: pdf.id, from: 1, to: 10 }],
        accepted_by: AUTHOR.user_id,
        estimate,
        // El tope de gasto: accepted_estimate × 1,2 de esas 10 páginas, no del total.
        accepted_estimate: { tokens_with_margin: withAiMargin(10 * PAGE) },
      });
      expect(Date.parse(after.ai_consent.accepted_at)).toBeGreaterThan(0);
      expect(source(w, pdf).pages_pending).toEqual(range(1, 10));
      expect(source(w, pdf).ai_batches).toEqual([
        expect.objectContaining({ pages: range(11, 40), status: 'excluded', reason: 'skipped', tokens_in: 0, tokens_out: 0, calls: 0 }),
      ]);
      expect(w.queue.add).toHaveBeenCalledTimes(1);
      const [, data] = w.queue.add.mock.calls[0] as unknown as [string, any];
      expect(data).toMatchObject({ run_id: run.id, revision: 4, accepted_at: after.ai_consent.accepted_at });
      expect(w.poolFake.consume).not.toHaveBeenCalled();
    });

    it('dos PDF con rangos distintos se leen cada uno en su rango', async () => {
      const w = build();
      const run = seedRun(w);
      const a = seedPdf(w, run, Array(6).fill('image'));
      const b = seedPdf(w, run, Array(8).fill('image'));
      await enterConsent(w, run);

      await asUser(AUTHOR, () =>
        w.consent.read(run.public_id, {
          mode: 'range',
          ranges: [
            { source_id: a.id, from: 1, to: 3 },
            { source_id: b.id, from: 5, to: 6 },
          ],
          revision: 3,
        }),
      );
      expect(source(w, a).pages_pending).toEqual([1, 2, 3]);
      expect(source(w, b).pages_pending).toEqual([5, 6]);
      expect(fresh(w, run).ai_consent.accepted_estimate).toEqual({ tokens_with_margin: withAiMargin(5 * PAGE) });
      expect(fresh(w, run).ai_consent.ranges).toEqual([
        { source_id: a.id, from: 1, to: 3 },
        { source_id: b.id, from: 5, to: 6 },
      ]);
    });

    it('PDF mixto (1–3 escaneadas, 4–10 con texto) con all → accepted_estimate solo de 1–3 y las tablas E2 siguen pdf_text', async () => {
      const w = build();
      const run = seedRun(w);
      const pdf = seedPdf(w, run, ['image', 'image', 'image', 'text', 'text', 'text+image', 'text', 'text', 'text', 'text']);
      const tables = [4, 5, 6].map((p) => seedE2Table(w, run, pdf, p));
      const estimate = await enterConsent(w, run);
      expect(estimate?.by_source[0].pages.map((p) => p.n)).toEqual([1, 2, 3]);

      await asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'all', revision: 3 }));
      const consent = fresh(w, run).ai_consent;
      expect(consent.accepted_estimate).toEqual({ tokens_with_margin: withAiMargin(3 * PAGE) });
      expect(source(w, pdf).pages_pending).toEqual([1, 2, 3]);
      for (const t of tables) {
        expect(w.db.rows('import_tables', { id: t.id })[0].extracted_by).toBe('pdf_text');
        expect(w.db.rows('import_staging_rows', { table_id: t.id })).toHaveLength(2);
      }
    });

    it('skip → 0 tokens, páginas sin tabla E2 en excluded, tablas E2 intactas y el run pasa a revisión', async () => {
      const w = build();
      const run = seedRun(w);
      const pdf = seedPdf(w, run, ['image', 'image', 'text', 'text']);
      const table = seedE2Table(w, run, pdf, 3);
      await enterConsent(w, run);
      const rowsBefore = structuredClone(w.db.rows('import_staging_rows', { table_id: table.id }));

      const result = await asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'skip', revision: 3 }));
      expect(result).toEqual({ revision: 4, status: 'ready', needs_input_reason: null });
      expect(source(w, pdf).pages_pending).toEqual([]);
      expect(source(w, pdf).ai_batches).toEqual([
        expect.objectContaining({ pages: [1, 2], status: 'excluded', reason: 'skipped', tokens_in: 0, tokens_out: 0 }),
      ]);
      expect(w.db.rows('import_staging_rows', { table_id: table.id })).toEqual(rowsBefore);
      expect(fresh(w, run).ai_usage.llm_tokens).toBe(0);
      expect(w.queue.add).not.toHaveBeenCalled();
      expect(w.poolFake.consume).not.toHaveBeenCalled();
      // Sin aceptación registrada: el estimado pendiente ya no se muestra fuera de la espera.
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.ai_consent).toBeNull();
    });

    it('sin el servicio que comprueba y pregunta, el módulo no arranca: nunca se lo salta en silencio (u5-43)', () => {
      const at = (Reflect.getMetadata('design:paramtypes', AiConsentService) as unknown[]).indexOf(ImportStagingWriterService);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(Reflect.getMetadata('optional:paramtypes', AiConsentService)).not.toContain(at);
    });

    it('antes de asentar vuelve a comprobar lo que se leyó y pregunta por lo que quedó sin módulo (u5-43)', async () => {
      const steps: string[] = [];
      const step = (name: string) => jest.fn(async () => void steps.push(name));
      const w = build({}, { staging: { recheckRead: step('comprobar'), askUndecided: step('preguntar') } });
      const settle = jest.spyOn(w.decisions, 'settle').mockImplementation(async () => {
        steps.push('asentar');
        return { status: 'ready', needs_input_reason: null } as any;
      });
      const run = seedRun(w);
      seedPdf(w, run, ['image', 'image']);
      await enterConsent(w, run);
      await asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'skip', revision: 3 }));
      expect(steps).toEqual(['comprobar', 'preguntar', 'asentar']);
      expect(settle).toHaveBeenCalledTimes(1);
    });

    it('si no se puede volver a comprobar, la importación sigue esperando: no queda por confirmar con el total viejo (u5-43)', async () => {
      const w = build({}, { staging: { recheckRead: jest.fn(async () => { throw new Error('db down'); }), askUndecided: jest.fn() } });
      const run = seedRun(w);
      seedPdf(w, run, ['image', 'image']);
      await enterConsent(w, run);
      await expect(asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'skip', revision: 3 }))).rejects.toThrow('db down');
      expect(fresh(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
    });

    describe('una foto que quedó a medio leer (u6-23)', () => {
      const half = async (opts: Parameters<typeof build>[1] = {}) => {
        const w = build({}, opts);
        const run = seedRun(w, { needs_input_reason: 'ai_consent', ai_usage: { classifier_calls: 0, llm_tokens: 100, units_charged: 0 } });
        const photo = seedPhoto(w, run);
        const other = seedPhoto(w, run);
        const saved = { pages: [1], mode: 'strip', estimate: 100, tokens_in: 60, tokens_out: 40, calls: 1, dedup_id: 'first-half', status: 'saved' };
        source(w, photo).ai_batches = [saved];
        const table = (table_key: string, over: Record<string, unknown> = {}) => {
          const created = w.db.insert('import_tables', { run_id: run.id, store_id: run.store_id, organization_id: ORG, source_id: photo.id, table_key, ...over });
          for (const n of [1, 2]) {
            w.db.insert('import_staging_rows', {
              run_id: run.id, store_id: run.store_id, organization_id: ORG, table_id: created.id, row_number: n,
              row_ref: over.is_manual ? `${photo.id}:${table_key}:${n}` : `${photo.id}:p1:f${n}`,
            });
          }
          return created;
        };
        table('ai-p1');
        const manual = table('m1', { is_manual: true, locator: 'a mano' });
        await enterConsent(w, run);
        const read = (body: Record<string, unknown>) => asUser(AUTHOR, () => w.consent.read(run.public_id, { revision: 3, ...body } as any));
        const tables = () => w.db.rows('import_tables').map((t) => t.table_key);
        return { w, run, photo, other, manual, read, tables };
      };

      it('«Seguir sin IA»: 0 filas de esa foto en Revisar y lo escrito a mano intacto; lo leído y pagado se sigue contando (u5-34)', async () => {
        const h = await half();
        await h.read({ mode: 'skip' });
        expect(h.w.db.rows('import_tables').map((t) => [t.table_key, t.status === 'skipped'])).toEqual([['ai-p1', true], ['m1', false]]);
        expect(h.w.db.rows('import_staging_rows').every((r) => r.table_id === h.manual.id)).toBe(true);
        expect(h.w.db.rows('import_staging_rows')).toHaveLength(2);
        expect(source(h.w, h.photo)).toMatchObject({ pages_pending: [] });
        expect(source(h.w, h.photo).ai_batches.map((b: any) => [b.status, b.tokens_in])).toEqual([['saved', 60], ['excluded', 0]]);
        expect(fresh(h.w, h.run).ai_usage.llm_tokens).toBe(100);
      });

      it('«Leer todo»: conserva la parte ya leída y pagada', async () => {
        const h = await half();
        await h.read({ mode: 'all' });
        expect(h.tables()).toEqual(['ai-p1', 'm1']);
        expect(source(h.w, h.photo).ai_batches).toEqual([expect.objectContaining({ dedup_id: 'first-half', status: 'saved' })]);
        expect(source(h.w, h.photo).pages_pending).toEqual([1]);
      });

      it('leer solo la otra foto: la que quedó por fuera a medias también se va; si la cola falla, vuelve como página por resolver y no se ofrece leer solo el resto', async () => {
        const ranges = (h: Awaited<ReturnType<typeof half>>) => ({ mode: 'range', ranges: [{ source_id: h.other.id, from: 1, to: 1 }] });
        const h = await half();
        await h.read(ranges(h));
        expect(h.w.db.rows('import_staging_rows').every((r) => r.table_id === h.manual.id)).toBe(true);

        const down = await half({ queueFails: true });
        await expectError(down.read(ranges(down)), 'IMPORT_RUN_ENQUEUE_FAILED');
        expect(source(down.w, down.photo)).toMatchObject({
          pages_pending: [],
          pages_failed_ai: [{ page: 1, code: 'skipped' }],
          ai_batches: [expect.objectContaining({ dedup_id: 'first-half', status: 'saved' })],
        });
        expect(source(down.w, down.other).pages_pending).toEqual([1]);
      });

      it('la base falla a la mitad: no se pierde nada', async () => {
        const h = await half();
        const update = h.w.prisma.import_sources.updateMany;
        h.w.prisma.import_sources.updateMany = jest.fn(async () => { throw new Error('db down'); });
        await expect(h.read({ mode: 'skip' })).rejects.toThrow('db down');
        h.w.prisma.import_sources.updateMany = update;
        expect(h.tables()).toEqual(['ai-p1', 'm1']);
        expect(h.w.db.rows('import_staging_rows')).toHaveLength(4);
        expect(source(h.w, h.photo).pages_pending).toEqual([1]);
      });
    });

    it('skip también desde ai_unavailable (tope 0) → revisión sin llamar a la IA', async () => {
      const w = build({ windows: windows({ cap: 0 }), topup: 1_000_000 });
      const run = seedRun(w, { needs_input_reason: 'ai_unavailable' });
      seedPhoto(w, run);
      const result = await asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'skip', revision: 3 }));
      expect(result.status).toBe('ready');
      expect(w.queue.add).not.toHaveBeenCalled();
      // all/range no existen con tope 0.
      const other = seedRun(w, { needs_input_reason: 'ai_unavailable' });
      seedPhoto(w, other);
      await expectError(asUser(AUTHOR, () => w.consent.read(other.public_id, { mode: 'all', revision: 3 })), 'IMPORT_RUN_STATE_CONFLICT');
    });

    it('solo el autor acepta (403 para otra persona aunque vea el run)', async () => {
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, ['image']);
      await enterConsent(w, run);
      await expectError(asUser(COLLEAGUE, () => w.consent.read(run.public_id, { mode: 'all', revision: 3 })), 'IMPORT_RUN_AUTHOR_ONLY');
      expect(fresh(w, run).status).toBe('needs_input');
    });

    it('revisión vieja → 409 IMPORT_RUN_REVISION_CONFLICT sin tocar nada', async () => {
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, ['image']);
      await enterConsent(w, run);
      await expectError(asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'all', revision: 2 })), 'IMPORT_RUN_REVISION_CONFLICT');
      expect(w.queue.add).not.toHaveBeenCalled();
    });

    it('si la cola falla, el run vuelve a la tarjeta como estaba', async () => {
      const w = build({}, { queueFails: true });
      const run = seedRun(w);
      const pdf = seedPdf(w, run, Array(4).fill('image'));
      const estimate = await enterConsent(w, run);
      await expectError(
        asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'range', ranges: [{ source_id: pdf.id, from: 1, to: 2 }], revision: 3 })),
        'IMPORT_RUN_ENQUEUE_FAILED',
      );
      const after = fresh(w, run);
      expect(fresh(w, run).ai_resume_job_id).toBeNull();
      expect(after.status).toBe('needs_input');
      expect(after.needs_input_reason).toBe('ai_consent');
      expect(after.ai_consent).toEqual({ estimate });
      expect(source(w, pdf).pages_pending).toEqual([1, 2, 3, 4]);
    });
  });

  describe('fallos al aceptar', () => {
    it('si el CAS final del run falla, las fuentes vuelven como estaban y no se encola nada', async () => {
      const w = build();
      const run = seedRun(w);
      const pdf = seedPdf(w, run, Array(40).fill('image'));
      await enterConsent(w, run);
      const before = JSON.stringify(source(w, pdf).pages_pending);
      const original = w.prisma.import_runs.updateMany.bind(w.prisma.import_runs);
      (w.prisma.import_runs as any).updateMany = async (args: any) =>
        args?.data?.status === 'analyzing' ? { count: 0 } : original(args);
      await expectError(
        asUser(AUTHOR, () =>
          w.consent.read(run.public_id, { mode: 'range', ranges: [{ source_id: pdf.id, from: 1, to: 10 }], revision: 3 }),
        ),
        'IMPORT_RUN_STATE_CONFLICT',
      );
      expect(JSON.stringify(source(w, pdf).pages_pending)).toBe(before);
      // Sin lote `excluded` de las páginas 11–40 (el doble guarda DbNull como objeto).
      expect(Array.isArray(source(w, pdf).ai_batches) ? source(w, pdf).ai_batches : []).toEqual([]);
      expect(w.queue.add).not.toHaveBeenCalled();
    });

    it('«sin estimado» y el estimador vuelve a fallar → 409, no se acepta con tope 0 y nada se encola', async () => {
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, Array(10).fill('image'));
      jest.spyOn(w.estimator, 'estimate').mockRejectedValue(new Error('timeout'));
      const body = await expectError(
        asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'all', revision: 3 })),
        'IMPORT_RUN_STATE_CONFLICT',
      );
      expect(body.message).toContain('No pudimos calcular');
      expect(fresh(w, run).status).toBe('needs_input');
      expect(fresh(w, run).ai_consent ?? null).toBeNull();
      expect(w.queue.add).not.toHaveBeenCalled();
    });
  });

  describe('escrituras de la aceptación y planes sin IA', () => {
    it('falla al escribir las fuentes tras mover el run → el run vuelve a la tarjeta, fuentes intactas y nada se encola', async () => {
      const w = build();
      const run = seedRun(w);
      const pdf = seedPdf(w, run, Array(40).fill('image'));
      const estimate = await enterConsent(w, run);
      const write = jest.spyOn(w.prisma.import_sources, 'updateMany').mockRejectedValueOnce(new Error('db down'));

      await expect(
        asUser(AUTHOR, () =>
          w.consent.read(run.public_id, { mode: 'range', ranges: [{ source_id: pdf.id, from: 1, to: 10 }], revision: 3 }),
        ),
      ).rejects.toThrow('db down');
      write.mockRestore();
      const after = fresh(w, run);
      expect(after.status).toBe('needs_input');
      expect(after.needs_input_reason).toBe('ai_consent');
      expect(after.ai_consent).toEqual({ estimate });
      expect(source(w, pdf).pages_pending).toEqual(range(1, 40));
      expect(w.queue.add).not.toHaveBeenCalled();
    });

    it('el plan pierde la IA (tope 0) con la tarjeta abierta → sin fecha de renovación, solo seguir sin IA o a mano, y ai-read all → 409', async () => {
      const w = build({ windows: windows({ cap: 0, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }), topup: 1_000_000 });
      const run = seedRun(w);
      seedPdf(w, run, Array(10).fill('image'));
      await enterConsent(w, run);

      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.ai_plan_enabled).toBe(false);
      expect(view.ai_consent).toMatchObject({ available: 0, percent_of_available: null });
      expect(view.ai_consent).not.toHaveProperty('resets_at');
      expect(view.available_actions).toEqual(['skip_ai', 'manual_entry']);
      const body = await expectError(
        asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'all', revision: 3 })),
        'IMPORT_RUN_STATE_CONFLICT',
      );
      expect(body.message).toContain('no incluye saldo de IA');
      expect(fresh(w, run).status).toBe('needs_input');
      expect(w.queue.add).not.toHaveBeenCalled();
    });

    it('ya aceptado, percent_of_available es el de lo aceptado (rango 1–10 de 40), no el del total', async () => {
      const w = build({ windows: windows({ free: 4_000_000 }) });
      const run = seedRun(w);
      const pdf = seedPdf(w, run, Array(40).fill('image'));
      await enterConsent(w, run);
      await asUser(AUTHOR, () =>
        w.consent.read(run.public_id, { mode: 'range', ranges: [{ source_id: pdf.id, from: 1, to: 10 }], revision: 3 }),
      );
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.ai_consent?.available).toBe(4_000_000);
      expect(view.ai_consent?.percent_of_available).toBe(Math.ceil((withAiMargin(10 * PAGE) / 4_000_000) * 100));
      expect(view.available_actions).not.toContain('read_all');
    });
  });

  describe('rangos inválidos → 422 IMPORT_AI_RANGE_INVALID', () => {
    it('fuente inexistente → details con su source_id y unknown_source; nada cambia', async () => {
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, Array(4).fill('image'));
      await enterConsent(w, run);
      const body = await expectError(
        asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'range', ranges: [{ source_id: 999, from: 1, to: 2 }], revision: 3 })),
        'IMPORT_AI_RANGE_INVALID',
      );
      expect(body.details).toEqual([{ source_id: 999, reason: 'unknown_source' }]);
      expect(fresh(w, run).revision).toBe(3);
      expect(w.queue.add).not.toHaveBeenCalled();
    });

    it('range sobre una página text → not_ai_page; fuera de las páginas → out_of_bounds', async () => {
      const w = build();
      const run = seedRun(w);
      const pdf = seedPdf(w, run, ['image', 'image', 'image', 'image', 'text', 'text']);
      await enterConsent(w, run);
      const notAi = await expectError(
        asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'range', ranges: [{ source_id: pdf.id, from: 5, to: 5 }], revision: 3 })),
        'IMPORT_AI_RANGE_INVALID',
      );
      expect(notAi.details).toEqual([{ source_id: pdf.id, reason: 'not_ai_page' }]);
      const out = await expectError(
        asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'range', ranges: [{ source_id: pdf.id, from: 3, to: 9 }], revision: 3 })),
        'IMPORT_AI_RANGE_INVALID',
      );
      expect(out.details).toEqual([{ source_id: pdf.id, reason: 'out_of_bounds' }]);
    });

    it('más de 50 páginas de PDF por run → over_limit', async () => {
      const w = build({ topup: 10_000_000 });
      const run = seedRun(w);
      const pdf = seedPdf(w, run, Array(60).fill('image'));
      await enterConsent(w, run);
      const body = await expectError(asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'all', revision: 3 })), 'IMPORT_AI_RANGE_INVALID');
      expect(body.details).toEqual([{ source_id: pdf.id, reason: 'over_limit' }]);
      // La tarjeta obliga a elegir páginas: no ofrece una acción que dé 422.
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.available_actions).toEqual(['read_range', 'skip_ai', 'manual_entry']);
    });
  });

  describe('saldo vivo y reserva blanda (§8.3, §8.4)', () => {
    async function viewWith(pool: PoolState, pages = 50) {
      const w = build(pool);
      const run = seedRun(w);
      seedPdf(w, run, Array(pages).fill('image'));
      await enterConsent(w, run);
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      return { w, run, view, consent: view.ai_consent as any };
    }

    it('100 k libres + 1 M de recarga → available 1,1 M y alcanza para 270 k', async () => {
      const { consent, view } = await viewWith({ windows: windows({ free: 100_000 }), topup: 1_000_000 });
      expect(consent.estimate.tokens_with_margin).toBe(270_000);
      expect(consent.available_state).toBe('ok');
      expect(consent.available).toBe(1_100_000);
      expect(consent.percent_of_available).toBe(Math.ceil((270_000 / 1_100_000) * 100));
      expect(consent.read_range_pages).toBeNull();
      expect(view.available_actions).toEqual(['read_all', 'skip_ai', 'manual_entry']);
    });

    it('ventana agotada + 1 M de recarga → el % se calcula sobre 1 M', async () => {
      const { consent, view } = await viewWith({ windows: windows({ free: 0 }), topup: 1_000_000 });
      expect(consent.available_state).toBe('ok');
      expect(consent.available).toBe(1_000_000);
      expect(consent.percent_of_available).toBe(27);
      expect(view.available_actions).toContain('read_all');
    });

    it('ventana agotada sin recarga → exhausted, available 0, percent_of_available null, sin read_range y con buy_topup', async () => {
      const resets = new Date(Date.now() + 3_600_000).toISOString();
      const { consent, view, w, run } = await viewWith({ windows: windows({ free: 0, resetsAt: resets }), topup: 0 });
      expect(consent.available_state).toBe('exhausted');
      expect(consent.available).toBe(0);
      expect(consent.percent_of_available).toBeNull();
      expect(consent.resets_at).toBe(resets);
      // u4-05 (§8.4 punto 2): the renewal fits the draft → «Leer cuando vuelva tu saldo».
      expect(view.available_actions).toEqual(['read_at_reset', 'buy_topup', 'skip_ai', 'manual_entry']);
      // all/range sin saldo → 409 y nada se encola.
      await expectError(asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'all', revision: 3 })), 'IMPORT_AI_QUOTA_STILL_PAUSED');
      expect(w.queue.add).not.toHaveBeenCalled();
    });

    it('u4-08: saldo 0 con más de 50 páginas o más de 20 fotos → sin read_at_reset («todo» daría 422): hay que elegir', async () => {
      const resets = new Date(Date.now() + 3_600_000).toISOString();
      const empty = { windows: windows({ free: 0, resetsAt: resets }), topup: 0 };
      const { view } = await viewWith(empty, 51);
      expect(view.available_actions).toEqual(['buy_topup', 'skip_ai', 'manual_entry']);
      expect((await viewWith(empty, 50)).view.available_actions).toContain('read_at_reset');

      const w = build(empty);
      const run = seedRun(w);
      for (let i = 0; i < 21; i++) seedPhoto(w, run);
      const photos = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(photos.available_actions).not.toContain('read_at_reset');
    });

    it('no alcanza → read_range con N precalculado, buy_topup y skip_ai', async () => {
      // 100.000 libres / 5.400 por página con margen → 18 páginas.
      const { consent, view } = await viewWith({ windows: windows({ free: 100_000 }), topup: 0 });
      expect(consent.read_range_pages).toBe(18);
      expect(view.available_actions).toEqual(['read_range', 'buy_topup', 'skip_ai', 'manual_entry']);
    });

    it('más páginas que el tope por run y saldo de sobra → solo read_range (N = tope), nunca read_all', async () => {
      const { consent, view } = await viewWith({ windows: windows({}), topup: 0 }, 60);
      expect(consent.available_state).toBe('ok');
      expect(consent.read_range_pages).toBe(50);
      expect(view.available_actions).toEqual(['read_range', 'skip_ai', 'manual_entry']);
    });

    it('no alcanza con más páginas que el tope → N nunca pasa del tope por run', async () => {
      // 1 M libres alcanzan para 185 páginas, pero ai-read acepta 50.
      const { consent } = await viewWith({ windows: windows({ free: 1_000_000 }), topup: 0 }, 200);
      expect(consent.read_range_pages).toBe(50);
    });

    it('agotada la ventana de 5 h y la mensual → resets_at es la renovación mensual (la que bloquea más)', async () => {
      const soon = new Date(Date.now() + 3_600_000).toISOString();
      const month = new Date(Date.now() + 20 * 86_400_000).toISOString();
      const w = build({
        windows: [
          { key: 'window', tokens_cap: 100, tokens_used: 100, resets_at: soon },
          { key: 'week', tokens_cap: 1_000, tokens_used: 10, resets_at: null },
          { key: 'month', tokens_cap: 3_000, tokens_used: 3_000, resets_at: month },
        ],
      });
      expect(await w.consent.balance(1)).toEqual({ state: 'exhausted', available: 0, resets_at: month, blocking_cap: 3_000 });
    });

    it('tope 0 + recarga → la recarga no cuenta (available 0, sin compra); el run es ai_unavailable', async () => {
      const w = build({ windows: windows({ cap: 0 }), topup: 1_000_000 });
      expect(await w.consent.balance(1)).toEqual({ state: 'exhausted', available: 0, resets_at: null, blocking_cap: 0 });
      expect(w.topups.getActiveBalance).not.toHaveBeenCalled();
      expect(pdfTextLaneOutcome({ ai_pages: [1] }, { aiPlanEnabled: (await w.view['capabilities'].forStore(1)).ai_plan_enabled })).toMatchObject({
        status: 'needs_input',
        reason: 'ai_unavailable',
      });
      const run = seedRun(w, { needs_input_reason: 'ai_unavailable' });
      seedPhoto(w, run);
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.ai_plan_enabled).toBe(false);
      expect(view.available_actions).toEqual(['skip_ai', 'manual_entry']);
    });

    it('plan_month_percent y el estimado no cambian si el pool cambia entre dos lecturas', async () => {
      const { w, run, consent } = await viewWith({ windows: windows({ free: 4_000_000 }) });
      w.state.windows = windows({ free: 300_000 });
      w.state.topup = 5_000;
      const second = (await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)))).ai_consent as any;
      expect(second.estimate).toEqual(consent.estimate);
      expect(second.estimate.plan_month_percent).toBe(consent.estimate.plan_month_percent);
      expect(second.available).not.toBe(consent.available);
    });

    it('Redis caído → GET 200 con available null, available_state unknown y ai_plan_enabled true', async () => {
      const w = build();
      const run = seedRun(w);
      seedPdf(w, run, Array(10).fill('image'));
      await enterConsent(w, run);
      w.state.down = true;
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.ai_plan_enabled).toBe(true);
      expect(view.ai_consent).toMatchObject({ available: null, available_state: 'unknown', percent_of_available: null });
      expect(view.ai_consent?.estimate.tokens).toBe(10 * PAGE);
      expect(view.available_actions).toEqual(['read_all', 'skip_ai', 'manual_entry']);
      // Con el pool ilegible la lectura sigue (el motor también deja pasar).
      await asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'all', revision: 3 }));
      expect(fresh(w, run).status).toBe('analyzing');
    });

    it('classifier_estimate (solo K) va aparte y no suma a ai_consent.estimate', async () => {
      const w = build();
      const run = seedRun(w, { ai_estimate: { tokens: 3_000 } });
      seedPdf(w, run, Array(10).fill('image'));
      await enterConsent(w, run);
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.classifier_estimate).toEqual({ tokens: 3_000, percent_of_available: null });
      expect(view.ai_consent?.estimate.tokens).toBe(10 * PAGE);
    });

    it('classifier_estimate en Analizando trae su % del saldo vivo (1 decimal hacia arriba); con Redis caído, null', async () => {
      const w = build({ windows: windows({ free: 1_000_000 }), topup: 0 });
      const run = seedRun(w, { status: 'analyzing', needs_input_reason: null, ai_estimate: { tokens: 3_000 } });
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      // 3.000 / 1.000.000 = 0,3 % → «menos del 1 %» en la UI.
      expect(view.classifier_estimate).toEqual({ tokens: 3_000, percent_of_available: 0.3 });
      expect(view.ai_consent).toBeNull();
      w.state.down = true;
      const down = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(down.classifier_estimate).toEqual({ tokens: 3_000, percent_of_available: null });
    });

    it('PDF solo con páginas de texto nativo (raw) → ready sin ai_consent y ai_usage = 0', async () => {
      const w = build();
      expect(pdfTextLaneOutcome({ ai_pages: [] }, { aiPlanEnabled: true })).toMatchObject({ status: 'ready' });
      const run = seedRun(w, { status: 'ready', needs_input_reason: null });
      const pdf = seedPdf(w, run, ['text', 'text+image']);
      seedE2Table(w, run, pdf, 1);
      const estimate = await w.estimator.estimate({
        run_id: run.id,
        public_id: run.public_id,
        store_id: run.store_id,
        work: [{ source_id: pdf.id, kind: 'pdf_image_pages', pages: [1, 2] }],
      });
      expect(estimate).toBeNull();
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.ai_consent).toBeNull();
      expect(view.counters.ai_tokens).toBe(0);
      expect(fresh(w, run).ai_usage.llm_tokens).toBe(0);
      expect(view.available_actions).not.toContain('read_all');
    });
  });

  describe('notas de la tarjeta', () => {
    it('provider_note: PDF solo de texto con otro proveedor → null; foto con OpenRouter → ambas frases', () => {
      const textPdf = { format_class: 'pdf', page_modes: [{ n: 1, mode: 'text' }] };
      expect(composeProviderNote([{ source: textPdf, pages: [1] }], { openRouter: false })).toBeNull();
      const photo = { format_class: 'image', page_modes: null };
      expect(composeProviderNote([{ source: photo, pages: [1] }], { openRouter: true })).toBe(
        `${IMPORT_AI_PROVIDER_NOTE_IMAGES} ${IMPORT_AI_PROVIDER_NOTE_RETENTION}`,
      );
      // Una relectura de una página text+image viaja como imagen (u4-06).
      const mixed = { format_class: 'pdf', page_modes: [{ n: 2, mode: 'text+image' }] };
      expect(composeProviderNote([{ source: mixed, pages: [2] }], { openRouter: false })).toBe(IMPORT_AI_PROVIDER_NOTE_IMAGES);
    });

    it('nota de tipos diferidos: solo con una foto o una página escaneada pendiente, nunca con texto libre solo', () => {
      const photo = { format_class: 'image', page_modes: null };
      const scanned = { format_class: 'pdf', page_modes: [{ n: 1, mode: 'image' }, { n: 2, mode: 'text' }] };
      const freeText = { format_class: 'text', page_modes: null };
      expect(deferredKindsNote([{ source: photo, pages: [1] }])).toBe(IMPORT_AI_DEFERRED_NOTE);
      expect(deferredKindsNote([{ source: scanned, pages: [1] }])).toBe(IMPORT_AI_DEFERRED_NOTE);
      expect(deferredKindsNote([{ source: scanned, pages: [2] }])).toBeNull();
      expect(deferredKindsNote([{ source: freeText, pages: [1] }])).toBeNull();
      expect(deferredKindsNote([{ source: photo, pages: [] }])).toBeNull();
    });

    it('la tarjeta con una página escaneada trae provider_note y la nota de tipos diferidos; al aceptar se guarda la nota', async () => {
      const w = build({}, { openRouter: true });
      const run = seedRun(w);
      seedPdf(w, run, ['image', 'text']);
      await enterConsent(w, run);
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      const card = view.ai_consent as any;
      expect(card.provider_note).toBe(`${IMPORT_AI_PROVIDER_NOTE_IMAGES} ${IMPORT_AI_PROVIDER_NOTE_RETENTION}`);
      expect(card.deferred_note).toBe(IMPORT_AI_DEFERRED_NOTE);
      await asUser(AUTHOR, () => w.consent.read(run.public_id, { mode: 'all', revision: 3 }));
      expect(fresh(w, run).ai_consent.provider_note).toBe(card.provider_note);
    });
  });
});
