jest.mock('../../../../../ai-engine/ai-engine.service', () => ({ AIEngineService: class {} }));
jest.mock('../../../subscriptions/services/ai-pool.service', () => ({ AiPoolService: class {} }));
jest.mock('../../../../../prisma/services/global-prisma.service', () => ({ GlobalPrismaService: class {} }));
jest.mock('../../../../../common/ai-ingest/documents/document-pages.service', () => ({
  DocumentPagesService: class {},
}));
jest.mock('../../../../../ai-engine/decisions/decisions-choice.client', () => ({
  DecisionsChoiceClient: class {},
}));

import { AiExtractionError } from '../../../../../common/ai-ingest/extraction/ai-extraction.service';
import { ClassificationInput } from '../../payment-validation.types';
import { AI_CONFIG_KEY_INCLUDE } from '../../../../../ai-engine/ai-config-security';
import { PaymentClassifierAdapter, estimateDecisionsTokens } from './payment-classifier.adapter';
import { PROMPT_INJECTION_GUARD, SOURCE_BANK_GUIDANCE } from './payment-ai.schemas';

const DATA = {
  payment: { amount: 1000, currency: 'COP', registered_at: '2026-12-08T10:00', customer_name: 'A', destination_account_last4: null },
  receipt: null,
  notice: null,
  reuse: { reused: false, reasons: [], other_payments: 0 },
  rule_comparison: [],
} as ClassificationInput;

function build(opts: { allowed?: boolean; target?: boolean; app?: Record<string, unknown> | null } = {}) {
  const decisions = {
    resolveTarget: jest
      .fn()
      .mockReturnValue(opts.target === false ? null : { endpoint: 'e', model: 'typesafe/m', apiKey: 'k' }),
    askChoice: jest.fn(),
  };
  const extraction = { extract: jest.fn() };
  const aiPool = {
    check: jest.fn().mockResolvedValue({ allowed: opts.allowed ?? true }),
    consumeUse: jest.fn().mockResolvedValue(undefined),
  };
  const app =
    opts.app === undefined
      ? { is_active: true, config: { model_id: 'typesafe/m' }, system_prompt: 'INSTR', retry_config: { timeout_ms: 60000 } }
      : opts.app;
  const prisma = {
    ai_engine_applications: {
      findUnique: jest.fn().mockImplementation(async ({ where }) =>
        where.key === 'payment_validation_classifier' ? app : { config: { model_id: 'chat-a' }, fallback_config: null },
      ),
    },
  };
  const adapter = new PaymentClassifierAdapter(decisions as never, extraction as never, aiPool as never, prisma as never);
  return { adapter, decisions, extraction, aiPool, prisma };
}

describe('PaymentClassifierAdapter', () => {
  it('no balance: no calls at all', async () => {
    const { adapter, decisions, extraction } = build({ allowed: false });
    expect(await adapter.classify({ store_id: 1, data: DATA, dedup_id: 'd' })).toEqual({
      ok: false,
      reason: 'no_balance',
      error_code: 'AI_POOL_001',
      calls: [],
    });
    expect(decisions.askChoice).not.toHaveBeenCalled();
    expect(extraction.extract).not.toHaveBeenCalled();
  });

  it('decisions ok: primary path, pool charged once with :decisions, timeout clamped', async () => {
    const { adapter, decisions, extraction, aiPool } = build();
    decisions.askChoice.mockResolvedValue({ ok: true, choice: 'CONSISTENT', confidence: 0.9, tokens: 40, cost: 0.001 });
    const res = await adapter.classify({ store_id: 3, data: DATA, dedup_id: 'cls:1' });
    expect(res).toMatchObject({
      ok: true,
      path: 'primary',
      data: { verdict: 'CONSISTENT', confidence: 0.9, reason: null },
    });
    expect(aiPool.consumeUse).toHaveBeenCalledTimes(1);
    expect(aiPool.consumeUse).toHaveBeenCalledWith(3, 'classification', 1, 'cls:1:decisions');
    expect(extraction.extract).not.toHaveBeenCalled();
    const call = decisions.askChoice.mock.calls[0][0];
    expect(call.timeoutMs).toBe(10000);
    expect(call.instructions).toBe(`INSTR\n\n${SOURCE_BANK_GUIDANCE}\n\n${PROMPT_INJECTION_GUARD}`);
    expect(Object.keys(call.criteria).sort()).toEqual(
      ['CONSISTENT', 'FRAUD_SUSPECTED', 'INCONSISTENT', 'INSUFFICIENT_DATA'],
    );
    expect(JSON.parse(call.state)).toEqual(JSON.parse(JSON.stringify(DATA)));
  });

  it('QUI-1479: reads the model with its saved key', async () => {
    const { adapter, decisions, prisma } = build();
    decisions.askChoice.mockResolvedValue({ ok: true, choice: 'CONSISTENT', confidence: 0.9, tokens: 40, cost: 0 });
    await adapter.classify({ store_id: 3, data: DATA, dedup_id: 'cls:1' });
    expect(prisma.ai_engine_applications.findUnique).toHaveBeenCalledWith({
      where: { key: 'payment_validation_classifier' },
      include: { config: { include: AI_CONFIG_KEY_INCLUDE } },
    });
  });

  it('QUI-1477: decisions ok without usage still charges one classification, with the same key', async () => {
    const { adapter, decisions, aiPool } = build();
    decisions.askChoice.mockResolvedValue({ ok: true, choice: 'CONSISTENT', confidence: 0.9, tokens: 0, cost: 0 });
    const res = await adapter.classify({ store_id: 3, data: DATA, dedup_id: 'cls:1' });
    expect(res).toMatchObject({ ok: true, path: 'primary' });
    const call = decisions.askChoice.mock.calls[0][0];
    const expected = estimateDecisionsTokens(call.state, call.instructions, call.criteria);
    expect(expected).toBeGreaterThan(0);
    expect(aiPool.consumeUse).toHaveBeenCalledTimes(1);
    expect(aiPool.consumeUse).toHaveBeenCalledWith(3, 'classification', 1, 'cls:1:decisions');
    // The trace keeps the estimated tokens of the call for the ledger.
    expect((res as { calls: Array<{ tokens: number }> }).calls[0].tokens).toBe(expected);
  });

  it('H4 r4: a failed decisions call without usage charges nothing', async () => {
    const { adapter, decisions, extraction, aiPool } = build();
    decisions.askChoice.mockResolvedValue({ ok: false, reason: 'provider_error', tokens: 0, cost: 0 });
    extraction.extract.mockRejectedValue(new Error('down'));
    await adapter.classify({ store_id: 3, data: DATA, dedup_id: 'cls:1' });
    expect(aiPool.consumeUse).not.toHaveBeenCalled();
  });

  it('decisions timeout: falls back to chat with path fallback', async () => {
    const { adapter, decisions, extraction, aiPool } = build();
    decisions.askChoice.mockResolvedValue({ ok: false, reason: 'timeout', tokens: 0, cost: 0 });
    extraction.extract.mockImplementation(async (o) => {
      o.onResponse({ success: true, model: 'chat-a', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 9 } });
      return { verdict: 'INCONSISTENT', confidence: 80, reason: ' Valor distinto ' };
    });
    const res = await adapter.classify({ store_id: 1, data: DATA, dedup_id: 'cls:1' });
    expect(res).toMatchObject({
      ok: true,
      path: 'fallback',
      data: { verdict: 'INCONSISTENT', confidence: 0.8, reason: 'Valor distinto' },
    });
    expect(extraction.extract.mock.calls[0][0]).toMatchObject({
      appKey: 'payment_validation_classifier_chat',
      poolDedupId: 'cls:1:chat',
    });
    const content: string = extraction.extract.mock.calls[0][0].messages[0].content;
    expect(content).toBe(`${SOURCE_BANK_GUIDANCE}\n\n${PROMPT_INJECTION_GUARD}\n\n<data>\n${JSON.stringify(DATA)}\n</data>`);
    expect(aiPool.consumeUse).not.toHaveBeenCalled();
    expect((res as { calls: Array<{ app_key: string; ok: boolean }> }).calls.map((c) => [c.app_key, c.ok])).toEqual([
      ['payment_validation_classifier', false],
      ['payment_validation_classifier_chat', true],
    ]);
  });

  it('model not decisions-capable: straight to chat', async () => {
    const { adapter, decisions, extraction } = build({ target: false });
    extraction.extract.mockResolvedValue({ verdict: 'CONSISTENT', confidence: 0.5 });
    const res = await adapter.classify({ store_id: 1, data: DATA, dedup_id: 'd' });
    expect(res).toMatchObject({ ok: true, path: 'fallback' });
    expect(decisions.askChoice).not.toHaveBeenCalled();
    // H5 r2: queda trazado por qué no respondió el camino primario.
    expect(res.calls[0]).toMatchObject({ engine_path: 'primary', ok: false, tokens: 0, error_code: 'decisions_not_configured' });
  });

  it('inactive or missing app: straight to chat', async () => {
    const { adapter, decisions, extraction } = build({ app: null });
    extraction.extract.mockResolvedValue({ verdict: 'CONSISTENT', confidence: 0.5 });
    const res = await adapter.classify({ store_id: 1, data: DATA, dedup_id: 'd' });
    expect(res).toMatchObject({ path: 'fallback' });
    expect(decisions.resolveTarget).not.toHaveBeenCalled();
    expect(res.calls[0]).toMatchObject({ engine_path: 'primary', ok: false, error_code: 'decisions_not_configured' });
  });

  it('both fail: failed with the chat error code and both traces', async () => {
    const { adapter, decisions, extraction } = build();
    decisions.askChoice.mockResolvedValue({ ok: false, reason: 'provider_error', tokens: 0, cost: 0 });
    extraction.extract.mockRejectedValue(new AiExtractionError('ai_failed', 'x'));
    const res = await adapter.classify({ store_id: 1, data: DATA, dedup_id: 'd' });
    expect(res).toMatchObject({ ok: false, reason: 'failed', error_code: 'extraction_ai_failed' });
    expect(res.calls).toHaveLength(1);
  });

  it('chat answer with an unknown verdict is a failure', async () => {
    const { adapter, extraction } = build({ target: false });
    extraction.extract.mockResolvedValue({ verdict: 'MAYBE', confidence: 1 });
    expect(await adapter.classify({ store_id: 1, data: DATA, dedup_id: 'd' })).toMatchObject({
      ok: false,
      error_code: 'invalid_response',
    });
  });
});
