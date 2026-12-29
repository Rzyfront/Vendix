import { AIEngineService } from './ai-engine.service';

/**
 * QUI-1197 F4 (H5): `AIRequestOptions.poolDedupId` — a stable AI-pool dedup
 * id so a retried unit of work is charged once. Without it the pool is
 * charged per provider call, exactly as before.
 */
describe('AIEngineService poolDedupId (QUI-1197 F4)', () => {
  const USAGE = { promptTokens: 100, completionTokens: 50, totalTokens: 150 };

  const build = () => {
    const prisma = {
      ai_engine_applications: {
        findUnique: jest.fn().mockResolvedValue({
          key: 'payment_receipt_vision',
          is_active: true,
          config_id: 5,
          fallback_config_id: null,
          model_type: 'text',
          system_prompt: 'sys',
          prompt_template: null,
          ai_feature_category: 'async_queue',
          temperature: null,
          max_tokens: 100,
          retry_config: null,
        }),
      },
    };
    const service = new AIEngineService(
      prisma as any,
      { get: jest.fn() } as any,
      { on: jest.fn() } as any,
      { calculateCost: jest.fn().mockReturnValue(0), logRequest: jest.fn().mockResolvedValue(undefined) } as any,
      { emit: jest.fn() } as any,
      { canUseAIFeature: jest.fn() } as any,
      { isEnforce: jest.fn().mockReturnValue(false) } as any,
    );
    jest.spyOn(service as any, 'runSubscriptionGate').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'checkRateLimit').mockResolvedValue(undefined);
    const quota = jest.spyOn(service as any, 'consumeSubscriptionQuota').mockResolvedValue(undefined);
    const chat = jest.fn().mockResolvedValue({ success: true, content: '{}', usage: USAGE });
    (service as any).providers.set(5, { chat });
    return { service, quota, chat };
  };

  it('passes the stable id to the pool charge and never to the provider', async () => {
    const { service, quota, chat } = build();

    await service.run('payment_receipt_vision', {}, [], { poolDedupId: 'payval:7:read:x' });

    expect(quota).toHaveBeenCalledTimes(1);
    expect((quota.mock.calls[0][2] as any).poolDedupId).toBe('payval:7:read:x');
    const providerOptions = chat.mock.calls[0][1];
    expect(providerOptions).not.toHaveProperty('poolDedupId');
  });

  it('without the option the charge keeps the per-call id (unchanged behavior)', async () => {
    const { service, quota } = build();

    await service.run('payment_receipt_vision');

    expect((quota.mock.calls[0][2] as any).poolDedupId).toBeUndefined();
    expect((quota.mock.calls[0][2] as any).poolCallId).toEqual(expect.any(String));
  });

  it('consumeAiPool uses the exact id when given, the per-call id otherwise', async () => {
    const { service } = build();
    const consume = jest.fn().mockResolvedValue(undefined);
    (service as any).aiPool = { consume };

    await (service as any).consumeAiPool(7, 'async_queue', {
      poolTokens: 150,
      callId: 'call-1',
      poolDedupId: 'payval:7:read:x',
    });
    await (service as any).consumeAiPool(7, 'async_queue', {
      poolTokens: 150,
      callId: 'call-2',
    });

    expect(consume).toHaveBeenNthCalledWith(
      1,
      7,
      150,
      'payval:7:read:x',
      undefined,
      expect.objectContaining({ kind: 'document' }),
    );
    expect(consume).toHaveBeenNthCalledWith(
      2,
      7,
      150,
      expect.stringMatching(/:call-2:pool$/),
      undefined,
      expect.objectContaining({ kind: 'document' }),
    );
  });
});
