// Only the class tokens are used: every dependency is a fake below.
jest.mock('../../subscriptions/services/ai-pool.service', () => ({
  AiPoolService: class AiPoolService {},
}));
jest.mock('@common/services/s3.service', () => ({
  S3Service: class S3Service {},
}));

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- same CJS import as image-prep.ts

import { Prisma } from '@prisma/client';
import type { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import type { S3Service } from '@common/services/s3.service';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { ImportAiBatch } from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  IMPORT_AI_FALLBACK_TOKENS,
  ImportAiCostEstimator,
  estimateOfSelection,
  freeTextFallbackTokens,
  pagesThatFit,
  photoStripCount,
  withAiMargin,
} from './import-ai-cost-estimator';

interface SourceRow {
  id: number;
  run_id: number;
  s3_key: string | null;
  size_bytes: number;
  format_class: string;
  page_modes: { n: number; mode: string }[] | null;
}

const batch = (mode: ImportAiBatch['mode'], pages: number[], tokens: number, status: ImportAiBatch['status'] = 'saved'): ImportAiBatch => ({
  pages,
  mode,
  estimate: 0,
  tokens_in: Math.round(tokens * 0.7),
  tokens_out: tokens - Math.round(tokens * 0.7),
  calls: 1,
  dedup_id: `import:x:1:${pages.join('-')}:1`,
  status,
});

function setup(opts: {
  sources: SourceRow[];
  history?: { ai_batches: unknown; format_class?: string | null; id?: number; run?: unknown }[];
  monthCap?: number | 'unreadable';
  files?: Record<string, Buffer>;
}) {
  const historyCalls: unknown[] = [];
  const aiEngineLogs = jest.fn(() => {
    throw new Error('the estimator must never read ai_engine_logs');
  });
  const prisma = {
    import_sources: {
      findMany: jest.fn(async (args: { where: Record<string, unknown> }) => {
        if ('created_at' in args.where) {
          historyCalls.push(args);
          return opts.history ?? [];
        }
        const ids = ((args.where.id as { in: number[] }).in ?? []) as number[];
        return opts.sources.filter((s) => ids.includes(s.id));
      }),
    },
    ai_engine_logs: { findMany: aiEngineLogs, aggregate: aiEngineLogs },
  };
  const getStatus = jest.fn(async () => {
    if (opts.monthCap === 'unreadable') throw new Error('redis down');
    const cap = opts.monthCap ?? 50_000_000;
    return {
      windows: [
        { key: 'window', tokens_cap: cap / 10, tokens_used: 0, resets_at: null },
        { key: 'week', tokens_cap: cap * 0.35, tokens_used: 0, resets_at: null },
        { key: 'month', tokens_cap: cap, tokens_used: 0, resets_at: null },
      ],
    };
  });
  const s3 = {
    downloadFile: jest.fn(async (key: string) => {
      const file = opts.files?.[key];
      if (!file) throw new Error('missing');
      return file;
    }),
  };
  const estimator = new ImportAiCostEstimator(
    prisma as unknown as StorePrismaService,
    s3 as unknown as S3Service,
    { getStatus } as unknown as AiPoolService,
  );
  return { estimator, prisma, getStatus, s3, historyCalls, aiEngineLogs };
}

const pdf = (id: number, modes: string[]): SourceRow => ({
  id,
  run_id: 7,
  s3_key: `k${id}`,
  size_bytes: 1000,
  format_class: 'pdf',
  page_modes: modes.map((mode, i) => ({ n: i + 1, mode })),
});

const request = (work: { source_id: number; kind: 'pdf_image_pages' | 'photo' | 'free_text'; pages: number[] }[]) => ({
  run_id: 7,
  public_id: '0b6c0d43-5d0b-4b85-9b8e-3a1f1b1f0a01',
  store_id: 3,
  work,
});

/** A photo of the store's history: its batches and the strips its run's estimate stored. */
const photoHistory = (id: number, strips: number | null, batches: ImportAiBatch[]) => ({
  id,
  format_class: 'image',
  ai_batches: batches,
  run: {
    ai_consent: {
      estimate: {
        tokens: 0,
        tokens_with_margin: 0,
        plan_month_percent: null,
        by_source: [{ source_id: id, pages: [{ n: 1, mode: 'strip', tokens: 1, ...(strips === null ? {} : { strips }) }] }],
      },
    },
  },
});

describe('ImportAiCostEstimator (u4-04, §7.3 y §8.3)', () => {
  it('margen × 1,2 redondeado hacia arriba', () => {
    expect(withAiMargin(10)).toBe(12);
    expect(withAiMargin(13_500)).toBe(16_200);
    expect(withAiMargin(1)).toBe(2);
    expect(withAiMargin(0)).toBe(0);
  });

  it('PDF mixto: solo las páginas image suman; las páginas con texto nativo (grid/raw) no suman aunque lleguen en el trabajo', async () => {
    const { estimator } = setup({
      sources: [pdf(1, ['image', 'image', 'image', 'text', 'text+image', 'text'])],
    });
    const est = await estimator.estimate(request([{ source_id: 1, kind: 'pdf_image_pages', pages: [1, 2, 3, 4, 5] }]));
    expect(est).not.toBeNull();
    expect(est!.by_source).toEqual([
      {
        source_id: 1,
        pages: [1, 2, 3].map((n) => ({ n, mode: 'image', tokens: IMPORT_AI_FALLBACK_TOKENS.image })),
      },
    ]);
    expect(est!.tokens).toBe(3 * IMPORT_AI_FALLBACK_TOKENS.image);
    expect(est!.tokens_with_margin).toBe(Math.ceil(3 * IMPORT_AI_FALLBACK_TOKENS.image * 1.2));
  });

  it('PDF solo con páginas de texto nativo → sin estimado (null)', async () => {
    const { estimator } = setup({ sources: [pdf(1, ['text', 'text+image'])] });
    expect(await estimator.estimate(request([{ source_id: 1, kind: 'pdf_image_pages', pages: [1, 2] }]))).toBeNull();
  });

  it('usa import_sources.ai_batches de la tienda (30 días) con ≥ 5 lotes por modo', async () => {
    const history = [
      // 5 lotes image de 2 páginas a 6.000 tokens → 3.000 por página.
      { ai_batches: [batch('image', [1, 2], 6_000), batch('image', [3, 4], 6_000), batch('image', [5, 6], 6_000)] },
      { ai_batches: [batch('image', [1, 2], 6_000), batch('image', [3, 4], 6_000)] },
      // Lotes fallidos y relecturas no calibran el modo image.
      { ai_batches: [batch('image', [1, 2], 90_000, 'failed'), batch('reread', [1], 90_000)] },
    ];
    const { estimator, historyCalls } = setup({ sources: [pdf(1, ['image', 'image'])], history });
    const est = await estimator.estimate(request([{ source_id: 1, kind: 'pdf_image_pages', pages: [1, 2] }]));
    expect(est!.by_source[0].pages).toEqual([
      { n: 1, mode: 'image', tokens: 3_000 },
      { n: 2, mode: 'image', tokens: 3_000 },
    ]);
    expect(est!.tokens).toBe(6_000);
    // La ventana de calibración: tienda del run y últimos 30 días.
    const where = (historyCalls[0] as { where: { store_id: number; created_at: { gte: Date }; ai_batches: unknown } }).where;
    expect(where.store_id).toBe(3);
    // Solo fuentes con lotes de IA: los CSV y hojas no desplazan el historial útil.
    expect(where.ai_batches).toEqual({ not: Prisma.AnyNull });
    const days = (Date.now() - where.created_at.gte.getTime()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
  });

  it('con < 5 lotes por modo cae al respaldo de §7.3', async () => {
    const history = [{ ai_batches: [batch('image', [1, 2], 2_000), batch('image', [3, 4], 2_000)] }];
    const { estimator } = setup({ sources: [pdf(1, ['image'])], history });
    const est = await estimator.estimate(request([{ source_id: 1, kind: 'pdf_image_pages', pages: [1] }]));
    expect(est!.tokens).toBe(IMPORT_AI_FALLBACK_TOKENS.image);
  });

  it('con ai_engine_logs poblado y ai_batches vacío el estimado es el de respaldo (nunca lee ai_engine_logs)', async () => {
    const { estimator, aiEngineLogs } = setup({ sources: [pdf(1, ['image', 'image'])], history: [] });
    const est = await estimator.estimate(request([{ source_id: 1, kind: 'pdf_image_pages', pages: [1, 2] }]));
    expect(est!.tokens).toBe(2 * IMPORT_AI_FALLBACK_TOKENS.image);
    expect(aiEngineLogs).not.toHaveBeenCalled();
  });

  it('foto de 1080 × 6000 px cuenta 5 tiras (no 1 imagen); con orientación EXIF 6 se mide rotada', async () => {
    const tall = await sharp({ create: { width: 1080, height: 6000, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const rotated = await sharp({ create: { width: 6000, height: 1080, channels: 3, background: '#fff' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const wide = await sharp({ create: { width: 6000, height: 1080, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    expect(await photoStripCount(tall)).toBe(5);
    expect(await photoStripCount(rotated)).toBe(5);
    expect(await photoStripCount(wide)).toBe(1);

    const photo = (id: number): SourceRow => ({ id, run_id: 7, s3_key: `p${id}`, size_bytes: tall.length, format_class: 'image', page_modes: null });
    const { estimator } = setup({ sources: [photo(4)], files: { p4: tall } });
    const est = await estimator.estimate(request([{ source_id: 4, kind: 'photo', pages: [1] }]));
    expect(est!.by_source).toEqual([
      { source_id: 4, pages: [{ n: 1, mode: 'strip', tokens: 5 * IMPORT_AI_FALLBACK_TOKENS.strip, strips: 5 }] },
    ]);
  });

  it('calibración strip por tira: con historial, una foto alta = sus tiras medidas × media por tira (no la media por foto)', async () => {
    const tall = await sharp({ create: { width: 1080, height: 6000, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    // 5 fotos de 1 tira ya leídas a 4.000 tokens reales: u4-02 guarda una foto
    // de 1 tira como lote `image` y su estimado guardó `strips: 1`.
    const history = Array.from({ length: 5 }, (_, i) => photoHistory(100 + i, 1, [batch('image', [1], 4_000)]));
    const photo: SourceRow = { id: 4, run_id: 7, s3_key: 'p4', size_bytes: tall.length, format_class: 'image', page_modes: null };
    const { estimator, s3 } = setup({ sources: [photo], files: { p4: tall }, history });
    const est = await estimator.estimate(request([{ source_id: 4, kind: 'photo', pages: [1] }]));
    // §8.3: 5 tiras × 4.000 (media por tira), nunca 4.000 (media por foto).
    expect(est!.by_source).toEqual([{ source_id: 4, pages: [{ n: 1, mode: 'strip', tokens: 20_000, strips: 5 }] }]);
    // La foto actual siempre se mide.
    expect(s3.downloadFile).toHaveBeenCalledWith('p4');
  });

  it('calibración strip: fotos de varias tiras (y mitades de respuesta cortada) se dividen por las tiras de su estimado', async () => {
    const tall = await sharp({ create: { width: 1080, height: 6000, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const history = [
      // 4 fotos de 5 tiras, 25.000 reales cada una → 5.000 por tira.
      ...Array.from({ length: 4 }, (_, i) => photoHistory(200 + i, 5, [batch('strip', [1], 25_000)])),
      // 1 foto de 4 tiras leída en dos mitades (respuesta cortada) → 20.000 / 4.
      photoHistory(210, 4, [batch('strip', [1], 10_000), batch('strip', [1], 10_000)]),
      // No calibran: foto a medio leer, foto sin tiras en su estimado y relecturas.
      photoHistory(220, 5, [batch('strip', [1], 900_000), batch('strip', [1], 1, 'failed')]),
      photoHistory(221, null, [batch('strip', [1], 900_000)]),
      photoHistory(222, 1, [batch('reread', [1], 900_000)]),
    ];
    const photo: SourceRow = { id: 4, run_id: 7, s3_key: 'p4', size_bytes: tall.length, format_class: 'image', page_modes: null };
    const { estimator } = setup({ sources: [photo], files: { p4: tall }, history });
    const est = await estimator.estimate(request([{ source_id: 4, kind: 'photo', pages: [1] }]));
    expect(est!.tokens).toBe(5 * 5_000);
  });

  it('calibración strip con < 5 fotos medibles → respaldo §7.3 por tira; las fotos `image` no calibran las páginas de PDF', async () => {
    const tall = await sharp({ create: { width: 1080, height: 6000, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const history = [
      ...Array.from({ length: 4 }, (_, i) => photoHistory(300 + i, 1, [batch('image', [1], 50_000)])),
      // Solo 2 lotes de PDF: aunque haya 4 lotes `image` de fotos, el modo image sigue en respaldo.
      { id: 400, format_class: 'pdf', run: null, ai_batches: [batch('image', [1, 2], 2_000), batch('image', [3, 4], 2_000)] },
    ];
    const photo: SourceRow = { id: 4, run_id: 7, s3_key: 'p4', size_bytes: tall.length, format_class: 'image', page_modes: null };
    const { estimator } = setup({ sources: [photo, pdf(1, ['image'])], files: { p4: tall }, history });
    const est = await estimator.estimate(
      request([
        { source_id: 1, kind: 'pdf_image_pages', pages: [1] },
        { source_id: 4, kind: 'photo', pages: [1] },
      ]),
    );
    expect(est!.by_source).toEqual([
      { source_id: 1, pages: [{ n: 1, mode: 'image', tokens: IMPORT_AI_FALLBACK_TOKENS.image }] },
      { source_id: 4, pages: [{ n: 1, mode: 'strip', tokens: 5 * IMPORT_AI_FALLBACK_TOKENS.strip, strips: 5 }] },
    ]);
  });

  it('foto ilegible al medir → 1 tira, sin error', async () => {
    const photo: SourceRow = { id: 4, run_id: 7, s3_key: 'p4', size_bytes: 10, format_class: 'image', page_modes: null };
    const { estimator } = setup({ sources: [photo], files: { p4: Buffer.from('not an image') } });
    const est = await estimator.estimate(request([{ source_id: 4, kind: 'photo', pages: [1] }]));
    expect(est!.tokens).toBe(IMPORT_AI_FALLBACK_TOKENS.strip);
  });

  it('texto libre: lotes de 8.000 caracteres con la fórmula de §7.3', async () => {
    expect(freeTextFallbackTokens(4_000)).toBe(Math.ceil((2.2 * 4_000) / 4 + 600));
    expect(freeTextFallbackTokens(10_000)).toBe(
      Math.ceil((2.2 * 8_000) / 4 + 600) + Math.ceil((2.2 * 2_000) / 4 + 600),
    );
    const text: SourceRow = { id: 5, run_id: 7, s3_key: 't5', size_bytes: 10_000, format_class: 'text', page_modes: null };
    const { estimator } = setup({ sources: [text] });
    const est = await estimator.estimate(request([{ source_id: 5, kind: 'free_text', pages: [1] }]));
    expect(est!.by_source[0].pages).toEqual([{ n: 1, mode: 'free_text', tokens: freeTextFallbackTokens(10_000) }]);
  });

  it('plan_month_percent sobre el tope mensual; null con tope 0 o pool ilegible', async () => {
    const pages = Array.from({ length: 50 }, () => 'image');
    const run = request([{ source_id: 1, kind: 'pdf_image_pages', pages: pages.map((_, i) => i + 1) }]);
    const ok = await setup({ sources: [pdf(1, pages)], monthCap: 50_000_000 }).estimator.estimate(run);
    // 50 × 4.500 × 1,2 = 270.000 → 0,54 % de 50 M.
    expect(ok!.tokens_with_margin).toBe(270_000);
    expect(ok!.plan_month_percent).toBe(0.54);
    expect((await setup({ sources: [pdf(1, pages)], monthCap: 0 }).estimator.estimate(run))!.plan_month_percent).toBeNull();
    expect((await setup({ sources: [pdf(1, pages)], monthCap: 'unreadable' }).estimator.estimate(run))!.plan_month_percent).toBeNull();
  });

  it('estimateOfSelection: rango 1–10 de 40 → estimado de esas 10 páginas', () => {
    const estimate = {
      tokens: 40 * 4_500,
      tokens_with_margin: withAiMargin(40 * 4_500),
      plan_month_percent: null,
      by_source: [{ source_id: 1, pages: Array.from({ length: 40 }, (_, i) => ({ n: i + 1, mode: 'image', tokens: 4_500 })) }],
    };
    const picked = estimateOfSelection(estimate, new Map([[1, new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])]]));
    expect(picked).toEqual({ tokens: 45_000, tokens_with_margin: 54_000 });
  });

  it('pagesThatFit: las primeras N páginas que caben con margen', () => {
    const estimate = {
      tokens: 40 * 4_500,
      tokens_with_margin: withAiMargin(40 * 4_500),
      plan_month_percent: null,
      by_source: [{ source_id: 1, pages: Array.from({ length: 40 }, (_, i) => ({ n: i + 1, mode: 'image', tokens: 4_500 })) }],
    };
    // 5.400 por página con margen: 100.000 alcanza para 18.
    expect(pagesThatFit(estimate, 100_000)).toBe(18);
    expect(pagesThatFit(estimate, 1_000)).toBe(0);
    expect(pagesThatFit(estimate, 10_000_000)).toBe(40);
  });

  it('pagesThatFit no pasa de los topes por run (7.4): nunca sugiere un rango que ai-read rechace', () => {
    const many = 80;
    const estimate = {
      tokens: many * 4_500,
      tokens_with_margin: withAiMargin(many * 4_500),
      plan_month_percent: null,
      by_source: [{ source_id: 1, pages: Array.from({ length: many }, (_, i) => ({ n: i + 1, mode: 'image', tokens: 4_500 })) }],
    };
    expect(pagesThatFit(estimate, 10_000_000)).toBe(IMPORT_LIMITS.maxAiPagesPerRun);
  });
});
