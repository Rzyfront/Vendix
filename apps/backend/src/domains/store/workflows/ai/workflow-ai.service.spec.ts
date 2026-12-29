import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { WORKFLOW_AI_STEP_APPLICATION } from '../../../../../prisma/seeds/workflow-ai-step.application';
import { WORKFLOW_INSIGHTS_SUMMARY_APPLICATION } from '../../../../../prisma/seeds/workflow-insights-summary.application';
import {
  WORKFLOW_AI_BLOCK_TITLE,
  WORKFLOW_AI_STEP_APP_KEY,
  WORKFLOW_AI_WARNING_TITLE,
  WORKFLOW_INSIGHTS_APP_KEY,
  WorkflowAiService,
} from './workflow-ai.service';

const STORE_ID = 10;

function build(opts: { used?: number; cap?: number | null; allowed?: boolean; reason?: string } = {}) {
  const ai = { run: jest.fn(), runTranscription: jest.fn(), runSpeech: jest.fn() };
  const create = jest.fn().mockResolvedValue({ id: 1 });
  const prisma = { workflow_ai_usage: { create } };
  const access = {
    canUseAIFeature: jest.fn().mockResolvedValue({ allowed: opts.allowed ?? true, reason: opts.reason }),
    getAIUsageSnapshot: jest.fn().mockResolvedValue({
      text_generation: { used: opts.used ?? 0, cap: opts.cap === undefined ? 1000 : opts.cap, period: 'monthly' },
    }),
  };
  const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(undefined) };
  const claimed = new Set<string>();
  const redis = {
    set: jest.fn(async (key: string) => {
      if (claimed.has(key)) return null;
      claimed.add(key);
      return 'OK';
    }),
  };
  const service = new WorkflowAiService(ai as any, prisma as any, access as any, notifications as any, redis as any);
  return { service, ai, create, access, notifications, redis };
}

const input = {
  appKey: WORKFLOW_AI_STEP_APP_KEY,
  purpose: 'ai_step' as const,
  messages: [{ role: 'user' as const, content: '{}' }],
  definitionId: 7,
  instanceId: 70,
  stageKey: 'clasificar',
};

describe('WorkflowAiService', () => {
  beforeEach(() => jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID));
  afterEach(() => jest.restoreAllMocks());

  it('uses the app keys seeded by the AI applications', () => {
    expect(WORKFLOW_AI_STEP_APPLICATION.key).toBe(WORKFLOW_AI_STEP_APP_KEY);
    expect(WORKFLOW_INSIGHTS_SUMMARY_APPLICATION.key).toBe(WORKFLOW_INSIGHTS_APP_KEY);
    expect(WORKFLOW_AI_STEP_APPLICATION.ai_feature_category).toBe('text_generation');
    expect(WORKFLOW_INSIGHTS_SUMMARY_APPLICATION.ai_feature_category).toBe('text_generation');
  });

  describe('quota', () => {
    it.each([
      [100, 'ok', 10],
      [800, 'warning', 80],
      [1000, 'blocked', 100],
    ])('used %i of 1000 is %s', async (used, state, percent) => {
      const { service, access } = build({ used });
      await expect(service.quota()).resolves.toMatchObject({ state, used, cap: 1000, percent });
      expect(access.canUseAIFeature).toHaveBeenCalledWith(STORE_ID, 'text_generation');
    });

    it('is blocked when the plan gate reports the quota exhausted', async () => {
      const { service } = build({ used: 1, allowed: false, reason: 'SUBSCRIPTION_006' });
      await expect(service.quota()).resolves.toMatchObject({ state: 'blocked', reason: 'SUBSCRIPTION_006' });
    });

    it('is unavailable when the plan does not include AI text', async () => {
      const { service } = build({ allowed: false, reason: 'SUBSCRIPTION_005' });
      await expect(service.quota()).resolves.toMatchObject({ state: 'unavailable', reason: 'SUBSCRIPTION_005' });
    });

    it('has no percent without a monthly cap', async () => {
      const { service } = build({ used: 5000, cap: null });
      await expect(service.quota()).resolves.toMatchObject({ state: 'ok', cap: null, percent: null });
    });
  });

  describe('run', () => {
    it('calls the AI, parses the JSON and records the tokens against the store and the flow', async () => {
      const { service, ai, create, notifications } = build({ used: 100 });
      ai.run.mockResolvedValue({
        success: true,
        content: '```json\n{"values":{"tipo":"Queja"},"confidence":0.9}\n```',
        model: 'model-x',
        usage: { promptTokens: 30, completionTokens: 12, totalTokens: 42 },
      });

      const result = await service.run(input);

      expect(result).toEqual({
        status: 'success',
        content: expect.any(String),
        json: { values: { tipo: 'Queja' }, confidence: 0.9 },
        model: 'model-x',
        tokens: { prompt: 30, completion: 12, total: 42 },
      });
      expect(ai.run).toHaveBeenCalledWith(WORKFLOW_AI_STEP_APP_KEY, {}, input.messages);
      expect(create).toHaveBeenCalledWith({
        data: {
          store_id: STORE_ID,
          definition_id: 7,
          instance_id: 70,
          stage_key: 'clasificar',
          purpose: 'ai_step',
          app_key: WORKFLOW_AI_STEP_APP_KEY,
          model: 'model-x',
          prompt_tokens: 30,
          completion_tokens: 12,
          total_tokens: 42,
          cost_usd: 0,
          status: 'success',
        },
      });
      expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    });

    it('QUI-1225: offers the catalog tools and returns the calls the AI asks for, even without text', async () => {
      const { service, ai, create } = build({ used: 100 });
      const tools = [
        { type: 'function' as const, function: { name: 'expense__create', description: 'x', parameters: {} } },
      ];
      const toolCalls = [
        { id: 'c1', type: 'function' as const, function: { name: 'expense__create', arguments: '{}' } },
      ];
      ai.run.mockResolvedValue({
        success: true,
        content: '',
        tool_calls: toolCalls,
        model: 'model-x',
        usage: { promptTokens: 30, completionTokens: 12, totalTokens: 42 },
      });

      const result = await service.run({ ...input, tools, toolChoice: 'none' });

      expect(ai.run).toHaveBeenCalledWith(WORKFLOW_AI_STEP_APP_KEY, {}, input.messages, {
        tools,
        tool_choice: 'none',
      });
      expect(result).toMatchObject({ status: 'success', content: '', json: null, toolCalls });
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'success' }) }));
    });

    it('QUI-1225: without tools an empty answer is still a failure and tool calls are ignored', async () => {
      const { service, ai } = build({ used: 100 });
      ai.run.mockResolvedValue({
        success: true,
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }],
        model: 'model-x',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      });
      await expect(service.run(input)).resolves.toMatchObject({ status: 'failed' });
    });

    it('QUI-1215 B: with allowEmpty an empty answer is a success (the agent chose silence), recorded once (review r1 H3)', async () => {
      const { service, ai, create } = build({ used: 100 });
      ai.run.mockResolvedValue({
        success: true,
        content: '',
        model: 'model-x',
        usage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 },
      });
      await expect(service.run({ ...input, allowEmpty: true })).resolves.toMatchObject({
        status: 'success',
        content: '',
        tokens: { total: 5 },
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].data).toMatchObject({ status: 'success' });
      // A provider failure is still a failure with allowEmpty.
      ai.run.mockResolvedValue({ success: false, content: '', error: 'boom', retryable: true });
      await expect(service.run({ ...input, allowEmpty: true })).resolves.toMatchObject({
        status: 'failed',
        retryable: true,
      });
    });

    it('warns once at 80 % when a call crosses the threshold', async () => {
      const { service, ai, notifications } = build({ used: 790 });
      ai.run.mockResolvedValue({ success: true, content: '{}', usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } });

      await service.run(input);
      await service.run(input);

      expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
      expect(notifications.createAndBroadcast).toHaveBeenCalledWith(
        STORE_ID,
        'workflow_task',
        WORKFLOW_AI_WARNING_TITLE,
        expect.stringContaining('810'),
        expect.objectContaining({ kind: 'workflow_ai_quota', threshold: 80, url: '/admin/workflows/insights' }),
      );
    });

    it('soft-blocks at 100 %: no AI call, a skipped row and one alert per month', async () => {
      const { service, ai, create, notifications } = build({ used: 1000 });

      const first = await service.run(input);
      const second = await service.run(input);

      expect(first).toMatchObject({ status: 'skipped_quota', quota: { state: 'blocked', percent: 100 } });
      expect(second.status).toBe('skipped_quota');
      expect(ai.run).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({ status: 'skipped_quota', total_tokens: 0, purpose: 'ai_step', definition_id: 7 }),
      });
      expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
      expect(notifications.createAndBroadcast.mock.calls[0][2]).toBe(WORKFLOW_AI_BLOCK_TITLE);
    });

    it('turns the plan gate 429 into a skipped call instead of a failure', async () => {
      const { service, ai, create } = build({ used: 10 });
      ai.run.mockRejectedValue(new VendixHttpException(ErrorCodes.SUBSCRIPTION_006));

      await expect(service.run(input)).resolves.toMatchObject({ status: 'skipped_quota', quota: { reason: 'SUBSCRIPTION_006' } });
      expect(create.mock.calls[0][0].data.status).toBe('skipped_quota');
    });

    it('AI pool paused (AI_POOL_001): skipped with the pause message, not a retryable failure (r1 P2-2)', async () => {
      const { service, ai, create } = build({ used: 10 });
      const pause = 'Tu tienda alcanzó el tope de IA de 5 horas de su plan. La IA se reactiva en 2 h.';
      ai.run.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_POOL_001, pause));

      await expect(service.run(input)).resolves.toMatchObject({
        status: 'skipped_quota',
        quota: { state: 'blocked', reason: 'AI_POOL_001', message: pause },
      });
      expect(ai.run).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].data.status).toBe('skipped_quota');
    });

    it('reports a plan without AI as a failure that retrying cannot fix', async () => {
      const { service, ai, create } = build();
      ai.run.mockRejectedValue(new VendixHttpException(ErrorCodes.SUBSCRIPTION_005));

      await expect(service.run(input)).resolves.toMatchObject({ status: 'failed', code: 'SUBSCRIPTION_005', retryable: false });
      expect(create.mock.calls[0][0].data.status).toBe('failed');
    });

    it('reports a provider failure as retryable and keeps the tokens it spent', async () => {
      const { service, ai, create } = build();
      ai.run.mockResolvedValue({ success: false, error: 'timeout', usage: { promptTokens: 5, completionTokens: 0, totalTokens: 5 } });

      await expect(service.run(input)).resolves.toEqual({ status: 'failed', error: 'timeout', code: null, retryable: true });
      expect(create.mock.calls[0][0].data).toMatchObject({ status: 'failed', total_tokens: 5 });
    });

    it('returns null JSON when the answer is not JSON', async () => {
      const { service, ai } = build();
      ai.run.mockResolvedValue({ success: true, content: 'texto libre' });

      await expect(service.run(input)).resolves.toMatchObject({ status: 'success', json: null, tokens: { total: 0 } });
    });
  });

  it('never fails the caller when the ledger write fails', async () => {
    const { service, create } = build();
    create.mockRejectedValue(new Error('db down'));

    await expect(service.recordUsage({ purpose: 'document_read', status: 'success' })).resolves.toBeUndefined();
  });

  describe('blockedQuota (calls made outside run(), r1)', () => {
    const ref = { purpose: 'document_read' as const, appKey: 'document_extract', instanceId: 70, definitionId: 7 };

    it('at 100 % returns the quota, records the skipped call against the flow and alerts once', async () => {
      const { service, create, notifications } = build({ used: 1000 });

      await expect(service.blockedQuota(ref)).resolves.toMatchObject({ state: 'blocked', percent: 100 });
      expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: 'skipped_quota',
          purpose: 'document_read',
          instance_id: 70,
          definition_id: 7,
          total_tokens: 0,
        }),
      });
      expect(notifications.createAndBroadcast.mock.calls[0][2]).toBe(WORKFLOW_AI_BLOCK_TITLE);
    });

    it('below 100 % lets the call go on and writes nothing', async () => {
      const { service, create, notifications } = build({ used: 850 });

      await expect(service.blockedQuota(ref)).resolves.toBeNull();
      expect(create).not.toHaveBeenCalled();
      expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    });
  });

  it('warns after a call made outside run() when the counter crossed 80 %', async () => {
    const { service, notifications } = build({ used: 850 });

    await service.warnIfThresholdReached();

    expect(notifications.createAndBroadcast).toHaveBeenCalledWith(
      STORE_ID,
      'workflow_task',
      WORKFLOW_AI_WARNING_TITLE,
      expect.any(String),
      expect.objectContaining({ threshold: 80 }),
    );
  });

  describe('QUI-1094 audio calls', () => {
    const ref = { appKey: 'vexi_voice_stt', purpose: 'ai_step' as const, definitionId: 7, instanceId: 70, stageKey: 'voz' };

    it('transcribe returns the text and writes one success ledger row', async () => {
      const { service, ai, create } = build();
      ai.runTranscription.mockResolvedValue({ success: true, text: ' Hola ', model: 'stt', usage: { totalTokens: 12 } });
      const r = await service.transcribe(ref, { data: 'YWJj', format: 'mp3' }, 'step:1');
      expect(ai.runTranscription).toHaveBeenCalledWith(
        'vexi_voice_stt',
        { inputAudio: { data: 'YWJj', format: 'mp3' } },
        undefined,
        'step:1',
      );
      expect(r).toMatchObject({ status: 'success', value: { text: 'Hola' }, tokens: { total: 12 } });
      expect(create.mock.calls[0][0].data).toMatchObject({ purpose: 'ai_step', status: 'success', total_tokens: 12, stage_key: 'voz' });
    });

    it('speak passes the text as {{text}} and returns the audio', async () => {
      const { service, ai } = build();
      ai.runSpeech.mockResolvedValue({ success: true, audioBase64: 'SUQz', contentType: 'audio/mpeg' });
      const r = await service.speak({ ...ref, appKey: 'vexi_voice_tts' }, 'Hola');
      expect(ai.runSpeech).toHaveBeenCalledWith('vexi_voice_tts', { text: 'Hola' }, undefined, {
        chargeId: undefined,
      });
      expect(r).toMatchObject({ status: 'success', value: { audioBase64: 'SUQz', contentType: 'audio/mpeg' } });
    });

    it('QUI-1477: an audio that could not be saved fails as retryable', async () => {
      const { service, ai } = build();
      ai.runSpeech.mockImplementation(async (_key, _vars, _options, execution) => {
        const answer = { success: true, audioBase64: 'SUQz' };
        await execution.deliver(answer);
        return answer;
      });
      const deliver = jest.fn().mockRejectedValue(new Error('S3'));
      const r = await service.speak({ ...ref, appKey: 'vexi_voice_tts' }, 'Hola', { deliver });
      expect(deliver).toHaveBeenCalledWith({ audioBase64: 'SUQz', contentType: 'audio/mpeg' });
      expect(r).toMatchObject({ status: 'failed', error: 'S3', retryable: true });
    });

    it('with the quota used up the audio call is skipped and recorded', async () => {
      const { service, ai, create } = build({ used: 1000 });
      const r = await service.speak({ ...ref, appKey: 'vexi_voice_tts' }, 'Hola');
      expect(r.status).toBe('skipped_quota');
      expect(ai.runSpeech).not.toHaveBeenCalled();
      expect(create.mock.calls[0][0].data.status).toBe('skipped_quota');
    });

    it('an empty transcription (provider answered ok) is a final, non-retryable failure recorded as failed', async () => {
      const { service, ai, create } = build();
      ai.runTranscription.mockResolvedValue({ success: true, text: '   ' });
      const r = await service.transcribe(ref, { data: 'YWJj', format: 'mp3' });
      expect(r).toMatchObject({ status: 'failed', retryable: false, code: 'EMPTY_TRANSCRIPTION' });
      expect(create.mock.calls[0][0].data.status).toBe('failed');
    });

    it('an empty speech answer (provider answered ok) is a final, non-retryable failure with one call', async () => {
      const { service, ai, create } = build();
      ai.runSpeech.mockResolvedValue({ success: true, audioBase64: '' });
      const r = await service.speak({ ...ref, appKey: 'vexi_voice_tts' }, 'Hola');
      expect(r).toMatchObject({ status: 'failed', retryable: false, code: 'EMPTY_AUDIO' });
      expect(ai.runSpeech).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].data.status).toBe('failed');
    });

    it('a transcription refused by the paused AI pool is skipped, not retried (r1 P2-2)', async () => {
      const { service, ai, create } = build();
      ai.runTranscription.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_POOL_001, 'pausa'));
      const r = await service.transcribe(ref, { data: 'YWJj', format: 'mp3' });
      expect(r).toMatchObject({ status: 'skipped_quota', quota: { reason: 'AI_POOL_001', message: 'pausa' } });
      expect(create.mock.calls[0][0].data.status).toBe('skipped_quota');
    });

    it('a transcription the provider reports as failed stays retryable', async () => {
      const { service, ai } = build();
      ai.runTranscription.mockResolvedValue({ success: false, error: 'timeout' });
      const r = await service.transcribe(ref, { data: 'YWJj', format: 'mp3' });
      expect(r).toMatchObject({ status: 'failed', retryable: true, code: null });
    });
  });

  describe('costo interno por llamada (T5, R21)', () => {
    it('guarda en el ledger el costo que devolvió el motor', async () => {
      const { service, ai, create } = build();
      ai.run.mockResolvedValue({
        success: true,
        content: '{"ok":true}',
        model: 'm',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        cost_usd: 0.0007,
      });
      await service.run(input);
      expect(create.mock.calls[0][0].data).toMatchObject({ total_tokens: 15, cost_usd: 0.0007, status: 'success' });
    });

    it('sin costo conocido guarda 0', async () => {
      const { service, ai, create } = build();
      ai.run.mockResolvedValue({ success: true, content: 'x', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
      await service.run(input);
      expect(create.mock.calls[0][0].data.cost_usd).toBe(0);
    });

    it('la transcripción guarda el costo reportado por el proveedor', async () => {
      const { service, ai, create } = build();
      ai.runTranscription.mockResolvedValue({ success: true, text: 'hola', usage: { totalTokens: 9, cost: 0.0003 } });
      await service.transcribe({ purpose: 'ai_step', appKey: 'stt', definitionId: 7 }, { data: 'x', format: 'mp3' });
      expect(create.mock.calls[0][0].data).toMatchObject({ total_tokens: 9, cost_usd: 0.0003 });
    });
  });
});
