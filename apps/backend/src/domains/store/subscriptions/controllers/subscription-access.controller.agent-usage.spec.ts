import { SubscriptionAccessController } from './subscription-access.controller';
import { RequestContextService } from '@common/context/request-context.service';
import { AI_POOL_DEFAULT_RATES } from '../types/ai-pool-rates';

/**
 * T14 (N7) — `GET store/subscriptions/usage` agrega el consumo por agente
 * (mensajes, tokens y lectura en voz) sin cambiar lo que ya devolvía.
 */
describe('SubscriptionAccessController.getUsage — agent_usage (T14)', () => {
  const usage = {
    vex: {
      enabled: true,
      meters: [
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
      ],
    },
    vexi: { enabled: true, meters: [] },
  };

  function fixture(
    agentQuota?: { getAgentUsage: jest.Mock },
    aiPool?: { check: jest.Mock; rates?: jest.Mock },
  ) {
    const resolver = {
      resolveSubscription: jest.fn().mockResolvedValue({
        found: true,
        features: { text_generation: { enabled: true, monthly_tokens_cap: 300 } },
      }),
    };
    const access = {
      getAIConsumptionByGroup: jest.fn().mockResolvedValue(null),
      getQuotaUsed: jest.fn().mockResolvedValue(7),
    };
    const controller = new SubscriptionAccessController(
      resolver as never,
      access as never,
      { success: (data: unknown) => data } as never,
      agentQuota as never,
      aiPool as never,
    );
    return controller;
  }

  const run = (controller: SubscriptionAccessController) => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(42);
    return controller.getUsage() as Promise<any>;
  };

  afterEach(() => jest.restoreAllMocks());

  it('agrega agent_usage con la salida del servicio de cupos por agente', async () => {
    const getAgentUsage = jest.fn().mockResolvedValue(usage);

    const body = await run(fixture({ getAgentUsage }));

    expect(getAgentUsage).toHaveBeenCalledWith(42);
    expect(body.agent_usage).toEqual(usage);
    expect(body.features.text_generation).toEqual(
      expect.objectContaining({ used: 7, cap: 300 }),
    );
  });

  it('un fallo del consumo por agente no rompe el endpoint ni lo que ya devolvía', async () => {
    const body = await run(
      fixture({ getAgentUsage: jest.fn().mockRejectedValue(new Error('x')) }),
    );

    expect(body).not.toHaveProperty('agent_usage');
    expect(body.features.text_generation.used).toBe(7);
  });

  it('sin el servicio la respuesta queda como antes', async () => {
    const body = await run(fixture());

    expect(body).not.toHaveProperty('agent_usage');
    expect(Object.keys(body).sort()).toEqual(
      ['consumption', 'features', 'period_start'].sort(),
    );
  });

  describe('ai_pool (cuotas-ia-planes S5)', () => {
    const status = {
      tier: 'esencial',
      tier_label: 'IA Esencial',
      tier_icon: 'sparkles',
      windows: [],
      level: 'warning',
      paused_by: null,
      paused_until: null,
    };

    it('agrega el medidor de la bolsa con el aviso del 80 %', async () => {
      const check = jest.fn().mockResolvedValue({
        allowed: true,
        status,
        warning: 'Tu tienda lleva el 80 % del tope de IA de la semana de su plan.',
        message: null,
      });
      const body = await run(fixture(undefined, { check }));
      expect(check).toHaveBeenCalledWith(42);
      expect(body.ai_pool).toEqual({
        ...status,
        warning: 'Tu tienda lleva el 80 % del tope de IA de la semana de su plan.',
        source: 'plan',
        topup_tokens: 0,
      });
    });

    it('plan en tope con recarga: fuente topup y saldo, sin mensaje de pausa (r2 P2-1)', async () => {
      const check = jest.fn().mockResolvedValue({
        allowed: true,
        source: 'topup',
        topupTokens: 1_500_000,
        status: { ...status, level: 'paused' },
        warning: null,
        message: null,
      });
      const body = await run(fixture(undefined, { check }));
      expect(body.ai_pool).toMatchObject({
        level: 'paused',
        source: 'topup',
        topup_tokens: 1_500_000,
      });
      expect(body.ai_pool).not.toHaveProperty('paused_message');
    });

    it('en pausa incluye el mensaje claro', async () => {
      const check = jest.fn().mockResolvedValue({
        allowed: false,
        status: { ...status, level: 'paused' },
        warning: null,
        message: 'Tu tienda alcanzó el tope de IA del mes de su plan.',
      });
      const body = await run(fixture(undefined, { check }));
      expect(body.ai_pool.paused_message).toBe(
        'Tu tienda alcanzó el tope de IA del mes de su plan.',
      );
    });

    it('un fallo de la bolsa no rompe el endpoint', async () => {
      const body = await run(
        fixture(undefined, { check: jest.fn().mockRejectedValue(new Error('x')) }),
      );
      expect(body).not.toHaveProperty('ai_pool');
    });
  });

  it('ai-rates (QUI-1477): the equivalences alone, without reading the month', async () => {
    const pool = { check: jest.fn(), rates: jest.fn().mockResolvedValue({ ...AI_POOL_DEFAULT_RATES }) };
    const rates = (await fixture(undefined, pool).getAiRates()) as unknown;
    expect(rates).toContainEqual({ kind: 'voice', unit: 'minute', tokens: 320_000, approx_messages: 1.6 });
    expect(pool.check).not.toHaveBeenCalled();
  });

  describe('ai-detail (QUI-1477)', () => {
    const detailFor = async (context: { roles: string[]; permissions: string[] }) => {
      const getDetail = jest.fn().mockResolvedValue({});
      const controller = new SubscriptionAccessController(
        {} as never,
        {} as never,
        { success: (data: unknown) => data } as never,
        undefined,
        undefined,
        { getDetail } as never,
      );
      await RequestContextService.runIsolated(
        { is_super_admin: false, is_owner: false, store_id: 42, ...context },
        () => controller.getAiDetail(),
      );
      expect(getDetail).toHaveBeenCalledTimes(1);
      expect(getDetail.mock.calls[0][0]).toBe(42);
      return getDetail.mock.calls[0][1].people;
    };

    it('only who manages the plan sees who spent it', async () => {
      const permissions = ['subscriptions:read'];
      await expect(detailFor({ roles: ['owner'], permissions })).resolves.toBe(true);
      await expect(detailFor({ roles: ['super_admin'], permissions: [] })).resolves.toBe(true);
      await expect(detailFor({ roles: ['owner'], permissions: [] })).resolves.toBe(false);
      await expect(detailFor({ roles: ['admin'], permissions })).resolves.toBe(false);
      await expect(detailFor({ roles: ['employee'], permissions: [] })).resolves.toBe(false);
    });
  });
});
