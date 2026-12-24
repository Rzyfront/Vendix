import { InternalServerErrorException } from '@nestjs/common';
import {
  AIEntitlement,
  legacyFlagsToAIEntitlements,
} from '../types/ai-capabilities';
import { getNotificationFlow } from '../../notifications/flows/notification-flow-catalog';
import {
  computeEffectiveNotificationFlow,
  notificationFlowSettingsSnapshot,
} from '../../notifications/flows/notification-flow-policy.service';
import { getDefaultStoreSettings } from '../../settings/defaults/default-store-settings';
import {
  AgentQuotaService,
  VOICE_QUOTA_EXHAUSTED_MESSAGE,
  VOICE_WARNING_FLOW_KEY,
  voiceNotInPlanMessage,
} from './agent-quota.service';

/**
 * T14 — cupos por agente. La voz de lectura es una fila por agente: apagar la
 * de Vexi no apaga la de Vex, el cupo se mide en milisegundos de audio
 * generado y el uso por agente alimenta las barras de la tienda (N7).
 */
describe('AgentQuotaService (T14)', () => {
  const STORE = 42;
  const month = () => {
    const now = new Date();
    return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  };
  const day = () => {
    const now = new Date();
    return `${month()}${String(now.getUTCDate()).padStart(2, '0')}`;
  };

  /** Legacy JSON of a plan with voice and both agents switched on. */
  const legacyFeatures = (voiceEnabled = true) => ({
    vex_agent: {
      enabled: true,
      daily_messages_cap: 200,
      monthly_tokens_cap: 5_000_000,
    },
    streaming_chat: { enabled: true, daily_messages_cap: 300 },
    realtime_voice: {
      enabled: voiceEnabled,
      monthly_voice_seconds_cap: 3600,
      degradation: 'block',
    },
  });

  const rowsWith = (
    patch: Record<string, Partial<AIEntitlement>>,
    base = legacyFeatures(),
  ): AIEntitlement[] =>
    legacyFlagsToAIEntitlements(base).map((row) => ({
      ...row,
      ...(patch[`${row.agent_key}.${row.capability_key}`] ?? {}),
    }));

  let redisStore: Record<string, string>;
  let redis: { get: jest.Mock; eval: jest.Mock; set: jest.Mock };
  let resolver: { resolveSubscription: jest.Mock };
  let entitlements: { resolveForStore: jest.Mock };
  let events: { emit: jest.Mock };
  let service: AgentQuotaService;
  let previousMode: string | undefined;

  beforeEach(() => {
    previousMode = process.env.AI_ENTITLEMENTS_MODE;
    delete process.env.AI_ENTITLEMENTS_MODE;
    redisStore = {};
    redis = {
      get: jest.fn(async (key: string) => redisStore[key] ?? null),
      eval: jest.fn().mockResolvedValue(1),
      set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && key in redisStore) return null;
        redisStore[key] = value;
        return 'OK';
      }),
    };
    resolver = {
      resolveSubscription: jest.fn().mockResolvedValue({
        found: true,
        features: legacyFeatures(),
      }),
    };
    entitlements = {
      resolveForStore: jest.fn().mockResolvedValue({
        found: true,
        rows: rowsWith({}),
      }),
    };
    events = { emit: jest.fn() };
    service = new AgentQuotaService(
      resolver as never,
      redis as never,
      entitlements as never,
      events as never,
    );
  });

  afterEach(() => {
    if (previousMode === undefined) delete process.env.AI_ENTITLEMENTS_MODE;
    else process.env.AI_ENTITLEMENTS_MODE = previousMode;
  });

  describe('checkAgentVoice', () => {
    it('apagar la voz de Vexi en el plan no apaga la de Vex', async () => {
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({ 'vexi.voice_readout': { enabled: false } }),
      });

      await expect(service.checkAgentVoice(STORE, 'vexi')).resolves.toEqual(
        expect.objectContaining({ status: 'disabled' }),
      );
      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual(
        expect.objectContaining({ status: 'ok', cap: 3600, used: 0 }),
      );
    });

    it('en modo sombra la clave legada solo puede restringir: sin realtime_voice no hay voz', async () => {
      resolver.resolveSubscription.mockResolvedValue({
        found: true,
        features: legacyFeatures(false),
      });
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({ 'vex.voice_readout': { enabled: true } }),
      });

      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual(
        expect.objectContaining({ status: 'disabled' }),
      );
    });

    it('un cupo de voz 0 es «nada»: la voz no está en el plan, no «se acabó»', async () => {
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({ 'vex.voice_readout': { enabled: true, cap_value: 0 } }),
      });

      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual(
        expect.objectContaining({ status: 'disabled', cap: 0 }),
      );
    });

    it('en modo enforce decide solo el modelo nuevo', async () => {
      process.env.AI_ENTITLEMENTS_MODE = 'enforce';
      resolver.resolveSubscription.mockResolvedValue({
        found: true,
        features: legacyFeatures(false),
      });
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({
          'vex.voice_readout': { enabled: true, cap_value: 120 },
        }),
      });

      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual(
        expect.objectContaining({ status: 'ok', cap: 120 }),
      );
    });

    it('QUI-1297: un solo cupo compartido — 10 min Vex + 10 min Vexi + 10 min cocina agotan nivel Esencial (1800 s)', async () => {
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({
          'vex.voice_readout': { enabled: true, cap_value: 1800 },
          'vexi.voice_readout': { enabled: true, cap_value: 1800 },
        }),
      });
      // 10 min Vex (600_000 ms) + 10 min Vexi + 10 min cocina (ambos en contador vexi = 1_200_000 ms)
      redisStore[`ai:quota:${STORE}:agent:vex:voice_ms:${month()}`] = '600000';
      redisStore[`ai:quota:${STORE}:agent:vexi:voice_ms:${month()}`] = '1200000';

      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual({
        status: 'exhausted',
        cap: 1800,
        used: 1800,
      });
      await expect(service.checkAgentVoice(STORE, 'vexi')).resolves.toEqual({
        status: 'exhausted',
        cap: 1800,
        used: 1800,
      });
    });

    it('QUI-1297: si la tienda sube de plan aplica el tope nuevo y conserva lo ya consumido en el mes', async () => {
      redisStore[`ai:quota:${STORE}:agent:vex:voice_ms:${month()}`] = '900000';
      redisStore[`ai:quota:${STORE}:agent:vexi:voice_ms:${month()}`] = '900000';

      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({
          'vex.voice_readout': { enabled: true, cap_value: 1800 },
          'vexi.voice_readout': { enabled: true, cap_value: 1800 },
        }),
      });
      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual({
        status: 'exhausted',
        cap: 1800,
        used: 1800,
      });

      // Sube a Potenciada (9000 s = 150 min): conserva los 1800 s usados y vuelve a 'ok'.
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({
          'vex.voice_readout': { enabled: true, cap_value: 9000 },
          'vexi.voice_readout': { enabled: true, cap_value: 9000 },
        }),
      });
      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual({
        status: 'ok',
        cap: 9000,
        used: 1800,
      });
    });

    it('cap NULL en ambos agentes es sin límite', async () => {
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({
          'vex.voice_readout': { cap_value: null },
          'vexi.voice_readout': { cap_value: null },
        }),
      });
      redisStore[`ai:quota:${STORE}:agent:vex:voice_ms:${month()}`] =
        '999999999';

      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual(
        expect.objectContaining({ status: 'ok', cap: null }),
      );
    });

    it('sin suscripción no hay voz', async () => {
      resolver.resolveSubscription.mockResolvedValue({
        found: false,
        features: {},
      });

      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual(
        expect.objectContaining({ status: 'disabled' }),
      );
    });

    it('un fallo interno no inventa un aviso de plan: devuelve unavailable', async () => {
      resolver.resolveSubscription.mockRejectedValue(new Error('db down'));

      await expect(service.checkAgentVoice(STORE, 'vex')).resolves.toEqual(
        expect.objectContaining({ status: 'unavailable' }),
      );
    });
  });

  describe('consumeAgentVoice', () => {
    it('suma milisegundos al contador del agente con dedup por requestId', async () => {
      await service.consumeAgentVoice(STORE, 'vex', 2612, 'req-1:tts:3');

      expect(redis.eval).toHaveBeenCalledTimes(1);
      const [, numKeys, key, dedup, requestId, units, ttl] =
        redis.eval.mock.calls[0];
      expect(numKeys).toBe(2);
      expect(key).toBe(`ai:quota:${STORE}:agent:vex:voice_ms:${month()}`);
      expect(dedup).toBe(
        `ai:quota:dedup:${STORE}:agent:vex:voice_ms:${month()}`,
      );
      expect(requestId).toBe('req-1:tts:3');
      expect(units).toBe(2612);
      expect(ttl).toBeGreaterThan(30 * 24 * 3600);
    });

    it('no escribe nada con 0 ms', async () => {
      await service.consumeAgentVoice(STORE, 'vexi', 0, 'req-1:tts:0');
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it('exige requestId para el dedup', async () => {
      await expect(
        service.consumeAgentVoice(STORE, 'vex', 10, ''),
      ).rejects.toBeInstanceOf(InternalServerErrorException);
    });

    it('un fallo de Redis no rompe el turno', async () => {
      redis.eval.mockRejectedValue(new Error('redis down'));
      await expect(
        service.consumeAgentVoice(STORE, 'vex', 10, 'r'),
      ).resolves.toBeUndefined();
    });

    it('QUI-1297: emite el aviso del 80 % una sola vez al mes', async () => {
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({
          'vex.voice_readout': { enabled: true, cap_value: 1800 },
          'vexi.voice_readout': { enabled: true, cap_value: 1800 },
        }),
      });
      // 1440 s = exactamente 80 % de 1800 s
      redisStore[`ai:quota:${STORE}:agent:vex:voice_ms:${month()}`] = '1000000';
      redisStore[`ai:quota:${STORE}:agent:vexi:voice_ms:${month()}`] = '440000';

      await service.consumeAgentVoice(STORE, 'vex', 5000, 'req-80-1');
      await new Promise((r) => setImmediate(r));
      await service.consumeAgentVoice(STORE, 'vexi', 5000, 'req-80-2');
      await new Promise((r) => setImmediate(r));

      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith(
        'agent_voice.threshold_reached',
        expect.objectContaining({
          store_id: STORE,
          threshold: 80,
          used_seconds: 1440,
          cap_seconds: 1800,
        }),
      );
    });

    describe('QUI-1297: aviso del 80 % con la política de flujos de la tienda', () => {
      /** Política real calculada desde el catálogo, con los overrides que tenga la tienda. */
      const flowPolicyWith = (overrides: Record<string, { enabled: boolean }>) => ({
        resolveFlow: jest.fn(async (_storeId: number, flowKey: string) =>
          computeEffectiveNotificationFlow(
            getNotificationFlow(flowKey)!,
            overrides[flowKey] as never,
            notificationFlowSettingsSnapshot(getDefaultStoreSettings()),
          ),
        ),
      });

      const reachEightyPercent = async (policy: { resolveFlow: jest.Mock }) => {
        const withPolicy = new AgentQuotaService(
          resolver as never,
          redis as never,
          entitlements as never,
          events as never,
          policy as never,
        );
        entitlements.resolveForStore.mockResolvedValue({
          found: true,
          rows: rowsWith({
            'vex.voice_readout': { enabled: true, cap_value: 1800 },
            'vexi.voice_readout': { enabled: true, cap_value: 1800 },
          }),
        });
        redisStore[`ai:quota:${STORE}:agent:vex:voice_ms:${month()}`] = '1000000';
        redisStore[`ai:quota:${STORE}:agent:vexi:voice_ms:${month()}`] = '440000';
        await withPolicy.consumeAgentVoice(STORE, 'vex', 5000, 'req-flow-1');
        await new Promise((r) => setImmediate(r));
        await withPolicy.consumeAgentVoice(STORE, 'vexi', 5000, 'req-flow-2');
        await new Promise((r) => setImmediate(r));
      };

      it('sin override de la tienda se emite una vez al mes (el saldo de IA apagado no lo calla)', async () => {
        const policy = flowPolicyWith({});
        await reachEightyPercent(policy);

        expect(policy.resolveFlow).toHaveBeenCalledWith(STORE, VOICE_WARNING_FLOW_KEY);
        expect(policy.resolveFlow).not.toHaveBeenCalledWith(STORE, 'ai_balance_low');
        expect(events.emit).toHaveBeenCalledTimes(1);
        expect(events.emit).toHaveBeenCalledWith(
          'agent_voice.threshold_reached',
          expect.objectContaining({ store_id: STORE, threshold: 80 }),
        );
      });

      it('la tienda que apagó el aviso de voz no lo recibe', async () => {
        await reachEightyPercent(flowPolicyWith({ [VOICE_WARNING_FLOW_KEY]: { enabled: false } }));
        expect(events.emit).not.toHaveBeenCalled();
      });
    });
  });

  describe('resolveEffectiveEntitlements (T19)', () => {
    const agentRow = (rows: AIEntitlement[], agent: string) =>
      rows.find((r) => r.agent_key === agent && r.capability_key === 'agent');

    it('sombra: decide el JSON legado aunque la tabla diga otra cosa', async () => {
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        planId: 1,
        rows: rowsWith({ 'vex.agent': { enabled: false } }),
      });

      const effective = await service.resolveEffectiveEntitlements(STORE);

      expect(effective.found).toBe(true);
      expect(effective.hasPlan).toBe(true);
      expect(agentRow(effective.rows, 'vex')?.enabled).toBe(true);
    });

    it('sombra: sin fila en la tabla sigue habiendo plan (manda el legado)', async () => {
      entitlements.resolveForStore.mockResolvedValue({
        found: false,
        planId: null,
        rows: [],
      });

      const effective = await service.resolveEffectiveEntitlements(STORE);

      expect(effective.hasPlan).toBe(true);
      expect(agentRow(effective.rows, 'vex')?.enabled).toBe(true);
    });

    it('enforce: decide la tabla y sin plan efectivo no hay plan', async () => {
      process.env.AI_ENTITLEMENTS_MODE = 'enforce';
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        planId: 1,
        rows: rowsWith({ 'vex.agent': { enabled: false } }),
      });
      const withPlan = await service.resolveEffectiveEntitlements(STORE);
      expect(withPlan.hasPlan).toBe(true);
      expect(agentRow(withPlan.rows, 'vex')?.enabled).toBe(false);

      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        planId: null,
        rows: [],
      });
      expect((await service.resolveEffectiveEntitlements(STORE)).hasPlan).toBe(
        false,
      );
    });

    it('enforce: si la tabla no se puede leer, falla cerrado', async () => {
      process.env.AI_ENTITLEMENTS_MODE = 'enforce';
      entitlements.resolveForStore.mockRejectedValue(new Error('db down'));

      const effective = await service.resolveEffectiveEntitlements(STORE);

      expect(effective).toEqual({ found: true, hasPlan: false, rows: [] });
    });

    it('lleva el estado de la suscripción para que el estado del agente bloquee como el gate', async () => {
      resolver.resolveSubscription.mockResolvedValue({
        found: true,
        state: 'suspended',
        features: legacyFeatures(),
      });

      const effective = await service.resolveEffectiveEntitlements(STORE);

      expect(effective.state).toBe('suspended');
    });

    it('sin suscripción: found false y sin filas', async () => {
      resolver.resolveSubscription.mockResolvedValue({ found: false });

      await expect(service.resolveEffectiveEntitlements(STORE)).resolves.toEqual(
        { found: false, hasPlan: false, rows: [] },
      );
      expect(entitlements.resolveForStore).not.toHaveBeenCalled();
    });
  });

  describe('getAgentUsage', () => {
    it('devuelve mensajes, tokens y voz por agente con el contador de cada uno', async () => {
      // En modo sombra los cupos salen del JSON legado (lo que decide el gate);
      // los tokens de Vexi vienen de `text_generation.monthly_tokens_cap`.
      resolver.resolveSubscription.mockResolvedValue({
        found: true,
        features: {
          ...legacyFeatures(),
          text_generation: { enabled: true, monthly_tokens_cap: 1_000_000 },
        },
      });
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({ 'vexi.voice_readout': { enabled: false } }),
      });
      redisStore[`ai:quota:${STORE}:vex_agent:daily_messages:${day()}`] = '12';
      redisStore[`ai:quota:${STORE}:vex_agent:monthly_tokens:${month()}`] =
        '40000';
      redisStore[`ai:quota:${STORE}:agent:vex:voice_ms:${month()}`] = '61500';
      redisStore[`ai:quota:${STORE}:streaming_chat:${day()}`] = '7';
      redisStore[`ai:quota:${STORE}:agent:vexi:tokens:${month()}`] = '900';

      const usage = await service.getAgentUsage(STORE);

      expect(usage?.vex.enabled).toBe(true);
      // cuotas-ia-planes (R22): messages and tokens left the per-agent
      // meters (the store's AI pool measures them); only voice stays.
      expect(usage?.vex.meters).toEqual([
        {
          capability_key: 'vex.voice_readout',
          kind: 'voice_seconds',
          label: 'Lectura en voz',
          unit: 'seconds',
          period: 'monthly',
          used: 61,
          cap: 3600,
          enabled: true,
        },
      ]);
      expect(usage?.vexi.meters.map((m) => [m.kind, m.used, m.cap, m.enabled]))
        .toEqual([
          ['voice_seconds', 61, 3600, false],
        ]);
    });

    it('QUI-1297: getStoreVoiceUsage devuelve usados, tope y disponibles del cupo compartido', async () => {
      entitlements.resolveForStore.mockResolvedValue({
        found: true,
        rows: rowsWith({
          'vex.voice_readout': { enabled: true, cap_value: 1800 },
          'vexi.voice_readout': { enabled: true, cap_value: 1800 },
        }),
      });
      redisStore[`ai:quota:${STORE}:agent:vex:voice_ms:${month()}`] = '300000';
      redisStore[`ai:quota:${STORE}:agent:vexi:voice_ms:${month()}`] = '420000';

      await expect(service.getStoreVoiceUsage(STORE)).resolves.toEqual({
        enabled: true,
        used_seconds: 720,
        cap_seconds: 1800,
        remaining_seconds: 1080,
      });
    });

    it('sin suscripción no hay uso que mostrar', async () => {
      resolver.resolveSubscription.mockResolvedValue({
        found: false,
        features: {},
      });
      await expect(service.getAgentUsage(STORE)).resolves.toBeNull();
    });
  });

  it('expone los textos exactos del aviso de voz', () => {
    expect(VOICE_QUOTA_EXHAUSTED_MESSAGE).toBe(
      'Se acabó la lectura en voz de este mes',
    );
    expect(voiceNotInPlanMessage('vexi')).toBe(
      'Tu plan no incluye la lectura en voz de Vexi.',
    );
  });
});
