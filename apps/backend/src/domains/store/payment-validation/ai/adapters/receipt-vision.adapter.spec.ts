jest.mock('../../../../../ai-engine/ai-engine.service', () => ({ AIEngineService: class {} }));
jest.mock('../../../../../common/ai-ingest/documents/document-pages.service', () => ({
  DocumentPagesService: class {},
}));
jest.mock('../../../subscriptions/services/ai-pool.service', () => ({ AiPoolService: class {} }));
jest.mock('../../../../../prisma/services/global-prisma.service', () => ({ GlobalPrismaService: class {} }));

import { ErrorCodes, VendixHttpException } from '@common/errors';
import { AiExtractionError } from '../../../../../common/ai-ingest/extraction/ai-extraction.service';
import { ReceiptVisionAdapter } from './receipt-vision.adapter';

const FILE = { buffer: Buffer.from('x'), mimetype: 'image/jpeg', size: 1, originalname: 'r.jpg' };

function build(opts: { allowed?: boolean } = {}) {
  const aiEngine = { assertVisionModelLinked: jest.fn().mockResolvedValue(undefined) };
  const extraction = { extract: jest.fn() };
  const pages = {
    prepareForAi: jest.fn().mockResolvedValue({
      source: 'image',
      pages: [{ page_number: 1, mode: 'image', text: '', image: 'data:image/jpeg;base64,AA' }],
      page_count: 1,
      unreadable_pages: [],
    }),
  };
  const aiPool = { check: jest.fn().mockResolvedValue({ allowed: opts.allowed ?? true }) };
  const prisma = {
    ai_engine_applications: {
      findUnique: jest.fn().mockResolvedValue({
        config: { model_id: 'vision-a' },
        fallback_config: { model_id: 'vision-b' },
      }),
    },
  };
  const adapter = new ReceiptVisionAdapter(
    aiEngine as never,
    extraction as never,
    pages as never,
    aiPool as never,
    prisma as never,
  );
  return { adapter, aiEngine, extraction, pages, aiPool };
}

const respond = (model: string) => ({
  success: true,
  model,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 12 },
  cost_usd: 0.002,
});

describe('ReceiptVisionAdapter', () => {
  it('no balance: returns no_balance without calling the AI', async () => {
    const { adapter, extraction, aiEngine, pages } = build({ allowed: false });
    const res = await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' });
    expect(res).toEqual({ ok: false, reason: 'no_balance', error_code: 'AI_POOL_001', calls: [] });
    expect(extraction.extract).not.toHaveBeenCalled();
    expect(aiEngine.assertVisionModelLinked).not.toHaveBeenCalled();
    expect(pages.prepareForAi).not.toHaveBeenCalled();
  });

  it('not configured: failed not_configured', async () => {
    const { adapter, aiEngine, extraction } = build();
    aiEngine.assertVisionModelLinked.mockRejectedValue(new Error('no vision'));
    const res = await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' });
    expect(res).toMatchObject({ ok: false, reason: 'failed', error_code: 'not_configured' });
    expect(extraction.extract).not.toHaveBeenCalled();
  });

  it('rejects unsupported mime and oversized files', async () => {
    const { adapter, extraction } = build();
    expect(await adapter.read({ store_id: 1, file: { ...FILE, mimetype: 'text/plain' }, dedup_id: 'd' })).toMatchObject({
      error_code: 'unsupported_file',
    });
    expect(
      await adapter.read({ store_id: 1, file: { ...FILE, size: 11 * 1024 * 1024 }, dedup_id: 'd' }),
    ).toMatchObject({ error_code: 'unsupported_file' });
    expect(extraction.extract).not.toHaveBeenCalled();
  });

  it('unreadable document: failed unreadable', async () => {
    const { adapter, pages } = build();
    pages.prepareForAi.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_INGEST_NO_PAGES));
    expect(await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' })).toMatchObject({
      reason: 'failed',
      error_code: 'unreadable',
    });
  });

  it('primary ok: path primary, normalized data, poolDedupId and page limit passed', async () => {
    const { adapter, extraction, pages } = build();
    extraction.extract.mockImplementation(async (o) => {
      o.onResponse(respond('vision-a'));
      return { amount: 1500, currency: 'COP', scheduled: 'yes', confidence: 70.2 };
    });
    const res = await adapter.read({ store_id: 7, file: FILE, dedup_id: 'read:1' });
    expect(extraction.extract.mock.calls[0][0]).toMatchObject({
      appKey: 'payment_receipt_vision',
      poolDedupId: 'read:1',
      // H3 r4: only this reader opts into «fallback when the primary did not load».
      allowMissingPrimary: true,
    });
    expect(pages.prepareForAi.mock.calls[0][1]).toMatchObject({ maxPages: 2 });
    expect(res).toMatchObject({
      ok: true,
      path: 'primary',
      data: { amount: 1500, currency: 'COP', scheduled: false, confidence: 70, bank: null, edit_signals: [] },
    });
    expect((res as { calls: unknown[] }).calls).toEqual([
      expect.objectContaining({ model: 'vision-a', engine_path: 'primary', ok: true, tokens: 12, cost_usd: 0.002 }),
    ]);
  });

  it('QUI-1462: the message itself asks for `rejected` and `not_receipt`, whatever the app prompt says', async () => {
    const { adapter, extraction } = build();
    extraction.extract.mockResolvedValue({ amount: 10, rejected: true, not_receipt: true });
    const res = await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' });
    const text = JSON.stringify(extraction.extract.mock.calls[0][0].messages);
    expect(text).toMatch(/"rejected\\*": true only if the receipt says the transfer was rejected/);
    expect(text).toMatch(/"not_receipt\\*": true only if the document is clearly NOT proof/);
    // The instruction goes before the guard: everything after it is third-party data.
    expect(text.indexOf('true only if the receipt says')).toBeLessThan(text.indexOf('SECURITY:'));
    expect(res).toMatchObject({ ok: true, data: { rejected: true, not_receipt: true } });
  });

  it('primary fails and the fallback answers: path fallback', async () => {
    const { adapter, extraction } = build();
    extraction.extract.mockImplementation(async (o) => {
      o.onResponse(respond('vision-b'));
      return { amount: 10 };
    });
    expect(await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' })).toMatchObject({
      ok: true,
      path: 'fallback',
    });
  });

  it('H4 r3: asks the engine to accept a loaded fallback when the primary did not load', async () => {
    const { adapter, aiEngine, extraction } = build();
    extraction.extract.mockImplementation(async (o) => {
      o.onResponse({ ...respond('vision-b'), engine_path: 'fallback', primary_error_code: 'AI_CONFIG_001' });
      return { amount: 10 };
    });
    const res = await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' });
    expect(aiEngine.assertVisionModelLinked).toHaveBeenCalledWith('payment_receipt_vision', { allowFallback: true });
    expect(res).toMatchObject({ ok: true, path: 'fallback' });
  });

  it('H5 r3: the engine path wins over the model name, and the failed primary is traced with its code', async () => {
    const { adapter, extraction } = build();
    // Both configs on the same model: comparing names would say «primary».
    extraction.extract.mockImplementation(async (o) => {
      o.onResponse({ ...respond('vision-a'), engine_path: 'fallback', primary_error_code: 'provider_timeout' });
      return { amount: 10 };
    });
    const res = await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' });
    expect(res).toMatchObject({ ok: true, path: 'fallback' });
    expect((res as { calls: unknown[] }).calls).toEqual([
      expect.objectContaining({ engine_path: 'primary', ok: false, tokens: 0, error_code: 'provider_timeout' }),
      expect.objectContaining({ engine_path: 'fallback', ok: true, tokens: 12 }),
    ]);
  });

  it('both fail: failed with short code and no content', async () => {
    const { adapter, extraction } = build();
    extraction.extract.mockRejectedValue(new AiExtractionError('ai_failed', 'secret receipt text'));
    const res = await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' });
    expect(res).toMatchObject({ ok: false, reason: 'failed', error_code: 'extraction_ai_failed' });
    expect(JSON.stringify(res)).not.toContain('secret');
  });

  it('AI_POOL_001 thrown: no_balance', async () => {
    const { adapter, extraction } = build();
    extraction.extract.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_POOL_001));
    expect(await adapter.read({ store_id: 1, file: FILE, dedup_id: 'd' })).toMatchObject({
      ok: false,
      reason: 'no_balance',
      error_code: 'AI_POOL_001',
    });
  });
});
