import { SubscriptionResolverService } from './subscription-resolver.service';

/**
 * Unit tests for SubscriptionResolverService feature resolution.
 * Focus: partner restriction semantics, promo union semantics, overlay expiry.
 */
describe('SubscriptionResolverService', () => {
  let service: SubscriptionResolverService;
  let prismaMock: any;
  let redisMock: any;

  const baseAIFlags = {
    text_generation: {
      enabled: true,
      monthly_tokens_cap: 200000,
      degradation: 'warn',
    },
    streaming_chat: {
      enabled: true,
      daily_messages_cap: 200,
      degradation: 'warn',
    },
    tool_agents: { enabled: false, tools_allowed: [], degradation: 'block' },
    realtime_voice: { enabled: false, degradation: 'block' },
    async_queue: {
      enabled: true,
      monthly_jobs_cap: 500,
      degradation: 'warn',
    },
  };

  beforeEach(() => {
    prismaMock = {
      store_subscriptions: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    redisMock = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
    };
    service = new SubscriptionResolverService(prismaMock, redisMock);
  });

  function makeSubscription(overrides: any = {}) {
    // RNC-39 split the feature source by state: a PAID state reads `paid_plan`,
    // `trial` reads `plan`. The fixture carries the same plan in both slots so
    // these cases assert the merge rules (partner override, promo overlay)
    // rather than accidentally testing which slot the resolver picked.
    const plan = {
      id: 1,
      code: 'core-free',
      ai_feature_flags: baseAIFlags,
      grace_period_soft_days: 5,
      grace_period_hard_days: 10,
      updated_at: new Date('2026-04-01T00:00:00Z'),
    };

    return {
      id: 1,
      store_id: 10,
      state: 'active',
      resolved_at: new Date('2026-04-23T10:00:00Z'),
      current_period_end: new Date('2026-05-23T10:00:00Z'),
      promotional_applied_at: null,
      plan,
      paid_plan: plan,
      partner_override: null,
      promotional_plan: null,
      ...overrides,
    };
  }

  function makeSubscriptionWithTools(
    toolsAllowed: string[] | undefined,
    overrides: any = {},
  ) {
    const subscription = makeSubscription(overrides);
    return {
      ...subscription,
      paid_plan: {
        ...subscription.paid_plan,
        ai_feature_flags: {
          ...baseAIFlags,
          tool_agents: {
            enabled: true,
            degradation: 'warn',
            ...(toolsAllowed !== undefined && { tools_allowed: toolsAllowed }),
          },
        },
      },
    };
  }

  it('base plan only → returns plan.ai_feature_flags verbatim', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription(),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.found).toBe(true);
    expect(resolved.features.text_generation?.enabled).toBe(true);
    expect(resolved.features.text_generation?.monthly_tokens_cap).toBe(200000);
    expect(resolved.features.realtime_voice?.enabled).toBe(false);
    // cuotas-ia-planes R32: Vexi's tool loop is on in every plan.
    expect(resolved.features.tool_agents?.enabled).toBe(true);
  });

  it('partner override disabling a feature → feature.enabled=false', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription({
        partner_override: {
          organization_id: 42,
          updated_at: new Date('2026-04-15T00:00:00Z'),
          feature_overrides: {
            text_generation: { enabled: false },
          },
          base_plan: {},
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.features.text_generation?.enabled).toBe(false);
    expect(resolved.partnerOrgId).toBe(42);
  });

  it('partner override trying to enable a feature beyond base → ignored (still false)', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription({
        partner_override: {
          organization_id: 42,
          updated_at: new Date(),
          feature_overrides: {
            realtime_voice: { enabled: true },
          },
          base_plan: {},
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.features.realtime_voice?.enabled).toBe(false);
  });

  it('partner override lowering a numeric cap → cap lowered', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription({
        partner_override: {
          organization_id: 42,
          updated_at: new Date(),
          feature_overrides: {
            text_generation: { enabled: true, monthly_tokens_cap: 50000 },
          },
          base_plan: {},
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.features.text_generation?.monthly_tokens_cap).toBe(50000);
  });

  it('partner cannot raise cap above base (takes min)', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription({
        partner_override: {
          organization_id: 42,
          updated_at: new Date(),
          feature_overrides: {
            text_generation: { enabled: true, monthly_tokens_cap: 9999999 },
          },
          base_plan: {},
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.features.text_generation?.monthly_tokens_cap).toBe(200000);
  });

  it('active promo overlay → union-of-max', async () => {
    const now = new Date();
    const appliedAt = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000); // 5 days ago
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription({
        promotional_applied_at: appliedAt,
        promotional_plan: {
          ai_feature_flags: {
            text_generation: {
              enabled: true,
              monthly_tokens_cap: 500000, // higher than base (200k)
              degradation: 'warn',
            },
            tool_agents: {
              enabled: true,
              tools_allowed: ['x', 'y'],
              degradation: 'warn',
            },
          },
          promo_rules: { duration_days: 30 },
          updated_at: new Date('2026-04-20T00:00:00Z'),
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.overlayActive).toBe(true);
    expect(resolved.features.text_generation?.monthly_tokens_cap).toBe(500000);
    expect(resolved.features.tool_agents?.enabled).toBe(true);
  });

  it('QUI-1297: partner override restricts and promo overlay raises monthly_voice_seconds_cap', async () => {
    const appliedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription({
        plan: {
          code: 'esencial',
          ai_feature_flags: {
            realtime_voice: {
              enabled: true,
              monthly_voice_seconds_cap: 1800,
              degradation: 'block',
            },
          },
          updated_at: new Date('2026-04-20T00:00:00Z'),
        },
        partner_override: {
          organization_id: 9,
          updated_at: new Date('2026-04-20T00:00:00Z'),
          feature_overrides: {
            realtime_voice: {
              enabled: true,
              monthly_voice_seconds_cap: 1200,
            },
          },
          base_plan: {},
        },
        promotional_applied_at: appliedAt,
        promotional_plan: {
          ai_feature_flags: {
            realtime_voice: {
              enabled: true,
              monthly_voice_seconds_cap: 9000,
            },
          },
          promo_rules: { duration_days: 30 },
          updated_at: new Date('2026-04-20T00:00:00Z'),
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.features.realtime_voice?.monthly_voice_seconds_cap).toBe(
      9000,
    );
  });

  it('tools_allowed is inert: neither partner override nor promo merge it (N4)', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscriptionWithTools(['orders'], {
        partner_override: {
          organization_id: 42,
          updated_at: new Date(),
          feature_overrides: {
            tool_agents: { enabled: true, tools_allowed: ['*'] },
          },
          base_plan: {},
        },
        promotional_applied_at: new Date(),
        promotional_plan: {
          ai_feature_flags: {
            tool_agents: { enabled: true, tools_allowed: ['x'] },
          },
          promo_rules: { duration_days: 30 },
          updated_at: new Date(),
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.features.tool_agents?.enabled).toBe(true);
    expect(
      (resolved.features.tool_agents as unknown as Record<string, unknown>)
        .tools_allowed,
    ).toBeUndefined();
  });

  it('expired promo (applied_at + duration_days < now) → overlay ignored', async () => {
    const appliedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000); // 40 days ago
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription({
        promotional_applied_at: appliedAt,
        promotional_plan: {
          ai_feature_flags: {
            realtime_voice: { enabled: true },
          },
          promo_rules: { duration_days: 30 },
          updated_at: new Date('2026-04-20T00:00:00Z'),
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    expect(resolved.overlayActive).toBe(false);
    expect(resolved.features.realtime_voice?.enabled).toBe(false);
  });

  it('promo cannot subtract a base feature (union-of-max is monotonic)', async () => {
    const appliedAt = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      makeSubscription({
        promotional_applied_at: appliedAt,
        promotional_plan: {
          ai_feature_flags: {
            text_generation: { enabled: false, monthly_tokens_cap: 0 },
          },
          promo_rules: { duration_days: 30 },
          updated_at: new Date('2026-04-20T00:00:00Z'),
        },
      }),
    );
    const resolved = await service.resolveSubscription(10);
    // OR semantics → base true wins.
    expect(resolved.features.text_generation?.enabled).toBe(true);
    // max semantics → base 200000 wins.
    expect(resolved.features.text_generation?.monthly_tokens_cap).toBe(200000);
  });

  it('missing subscription row → found:false', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(null);
    const resolved = await service.resolveSubscription(10);
    expect(resolved.found).toBe(false);
  });

  it('rejects non-positive storeId', async () => {
    const expectThrow = async (fn: () => Promise<unknown>) => {
      let threw = false;
      try {
        await fn();
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    };
    await expectThrow(() => service.resolveSubscription(0));
    await expectThrow(() => service.resolveSubscription(-1));
    // @ts-expect-error: intentional bad input
    await expectThrow(() => service.resolveSubscription('abc'));
  });

  it('reads from cache on subsequent calls', async () => {
    const payload = {
      found: true,
      storeId: 10,
      state: 'active',
      planCode: 'core-free',
      partnerOrgId: null,
      overlayActive: false,
      overlayExpiresAt: null,
      features: baseAIFlags,
      gracePeriodSoftDays: 5,
      gracePeriodHardDays: 10,
      currentPeriodEnd: new Date().toISOString(),
      aiPool: null,
      capabilityPlanCode: 'core-free',
    };
    redisMock.get.mockResolvedValue(JSON.stringify(payload));
    const resolved = await service.resolveSubscription(10);
    expect(resolved.planCode).toBe('core-free');
    expect(prismaMock.store_subscriptions.findUnique).not.toHaveBeenCalled();
  });

  it('cuotas-ia-planes: a payload cached before the AI pool is re-resolved', async () => {
    redisMock.get.mockResolvedValue(
      JSON.stringify({ found: true, storeId: 10, planCode: 'core-free', features: {} }),
    );
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(null);
    await service.resolveSubscription(10);
    expect(prismaMock.store_subscriptions.findUnique).toHaveBeenCalled();
  });

  it('vex_agent resolves with its caps verbatim from the base plan', async () => {
    const subscription = makeSubscription();
    subscription.paid_plan = {
      ...subscription.paid_plan,
      ai_feature_flags: {
        ...baseAIFlags,
        vex_agent: {
          enabled: true,
          monthly_tokens_cap: 1000000,
          daily_messages_cap: 100,
          monthly_tool_calls_cap: 5000,
        },
      },
    };
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(subscription);
    const resolved = await service.resolveSubscription(10);
    expect(resolved.features.vex_agent).toEqual({
      enabled: true,
      monthly_tokens_cap: 1000000,
      daily_messages_cap: 100,
      monthly_tool_calls_cap: 5000,
    });
  });

  it('partner override keeps vex_agent caps at min instead of dropping them', async () => {
    const subscription = makeSubscription({
      partner_override: {
        organization_id: 42,
        updated_at: new Date('2026-04-15T00:00:00Z'),
        feature_overrides: {
          vex_agent: { enabled: true, monthly_tool_calls_cap: 1000 },
        },
        base_plan: {},
      },
    });
    subscription.paid_plan = {
      ...subscription.paid_plan,
      ai_feature_flags: {
        ...baseAIFlags,
        vex_agent: {
          enabled: true,
          daily_messages_cap: 100,
          monthly_tool_calls_cap: 5000,
        },
      },
    };
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(subscription);
    const resolved = await service.resolveSubscription(10);
    // Sin `monthly_tool_calls_cap` en la lista de caps, el merge lo borraba
    // y el gate quedaba con `enabled` pero sin presupuesto.
    expect(resolved.features.vex_agent?.enabled).toBe(true);
    expect(resolved.features.vex_agent?.monthly_tool_calls_cap).toBe(1000);
    expect(resolved.features.vex_agent?.daily_messages_cap).toBe(100);
  });

  it('promo overlay keeps the higher vex_agent tool budget', async () => {
    const now = new Date();
    const subscription = makeSubscription({
      promotional_applied_at: new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000),
      promotional_plan: {
        ai_feature_flags: {
          vex_agent: { enabled: true, monthly_tool_calls_cap: 9000 },
        },
        promo_rules: { duration_days: 30 },
        updated_at: new Date('2026-04-20T00:00:00Z'),
      },
    });
    subscription.paid_plan = {
      ...subscription.paid_plan,
      ai_feature_flags: {
        ...baseAIFlags,
        vex_agent: { enabled: true, monthly_tool_calls_cap: 5000 },
      },
    };
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(subscription);
    const resolved = await service.resolveSubscription(10);
    expect(resolved.features.vex_agent?.enabled).toBe(true);
    expect(resolved.features.vex_agent?.monthly_tool_calls_cap).toBe(9000);
  });

  describe('cuotas-ia-planes T5b', () => {
    const impulsa = {
      id: 50,
      code: 'vendix-impulsa-monthly',
      billing_cycle: 'monthly',
      ai_feature_flags: {
        text_generation: { enabled: true, monthly_tokens_cap: 777 },
      },
      ai_tier: 'esencial',
      ai_monthly_tokens: 50_000_000,
      grace_period_soft_days: 1,
      grace_period_hard_days: 2,
    };
    const trialPlan = {
      id: 9,
      code: 'trial-default',
      is_default: true,
      ai_feature_flags: {},
      ai_tier: 'turbo',
      ai_monthly_tokens: 1,
      grace_period_soft_days: 5,
      grace_period_hard_days: 10,
      updated_at: new Date('2026-04-01T00:00:00Z'),
    };

    it('a trial reflects Vendix Impulsa: capabilities from Impulsa, identity from the trial (R31, R34)', async () => {
      prismaMock.subscription_plans = {
        findMany: jest.fn().mockResolvedValue([impulsa]),
      };
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        makeSubscription({
          state: 'trial',
          plan: trialPlan,
          paid_plan: null,
          plan_id: 9,
          current_period_start: new Date('2026-12-01T05:00:00Z'),
        }),
      );

      const r = await service.resolveSubscription(10);

      expect(prismaMock.subscription_plans.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { code: { startsWith: 'vendix-impulsa' }, state: 'active' },
        }),
      );
      expect(r.planCode).toBe('trial-default');
      expect(r.gracePeriodSoftDays).toBe(5);
      expect(r.capabilityPlanId).toBe(50);
      expect(r.capabilityPlanCode).toBe('vendix-impulsa-monthly');
      expect(r.features.text_generation).toEqual(
        expect.objectContaining({ monthly_tokens_cap: 777 }),
      );
      expect(r.aiPool).toEqual(
        expect.objectContaining({ tier: 'esencial', monthly_tokens: 50_000_000 }),
      );
      // Week and month count from the trial start (R29).
      expect(r.currentPeriodStart).toEqual(new Date('2026-12-01T05:00:00Z'));
    });

    it('a paid plan is its own capability plan (no mirror read)', async () => {
      prismaMock.subscription_plans = { findMany: jest.fn() };
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(makeSubscription());
      const r = await service.resolveSubscription(10);
      expect(prismaMock.subscription_plans.findMany).not.toHaveBeenCalled();
      expect(r.capabilityPlanCode).toBe('core-free');
    });

    it('Vex and Vexi are on in every plan (R32)', async () => {
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        makeSubscription({
          plan: { ...makeSubscription().plan, ai_feature_flags: { vex_agent: { enabled: false } } },
          paid_plan: { ...makeSubscription().plan, ai_feature_flags: { vex_agent: { enabled: false } } },
        }),
      );
      const r = await service.resolveSubscription(10);
      expect(r.features.vex_agent?.enabled).toBe(true);
      expect(r.features.streaming_chat?.enabled).toBe(true);
      expect(r.features.tool_agents?.enabled).toBe(true);
    });

    it('API plan (is_api_plan, read tolerantly) has no AI pool (R33)', async () => {
      const api = { ...makeSubscription().plan, is_api_plan: true, ai_tier: 'turbo' };
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        makeSubscription({ plan: api, paid_plan: api }),
      );
      const r = await service.resolveSubscription(10);
      expect(r.aiPool).toEqual(
        expect.objectContaining({ tier: null, monthly_tokens: 0, window_tokens: 0 }),
      );
    });
  });

  it('QUI-1531: a given plan rules features and AI while it lasts; billing stays', async () => {
    const gift = {
      ...makeSubscription().plan,
      id: 2,
      code: 'turbo',
      base_price: 100_000,
      billing_cycle: 'monthly',
      ai_tier: 'turbo',
      ai_monthly_tokens: 900,
      grace_period_soft_days: 99,
      ai_feature_flags: {
        text_generation: { enabled: true, monthly_tokens_cap: 999_999, degradation: 'warn' },
      },
    };
    const sub = (until: Date) =>
      makeSubscription({
        paid_plan_id: 1,
        paid_plan: { ...makeSubscription().plan, base_price: 60_000, billing_cycle: 'monthly' },
        reward_plan: gift,
        reward_plan_until: until,
        resolved_at: new Date(0),
      });

    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      sub(new Date(Date.now() + 86_400_000)),
    );
    const during = await service.resolveSubscription(10);
    expect(during.planCode).toBe('turbo');
    expect(during.features.text_generation?.monthly_tokens_cap).toBe(999_999);
    expect(during.aiPool).toMatchObject({ tier: 'turbo', monthly_tokens: 900 });
    expect(during.paidPlanId).toBe(1);
    expect(during.rewardPlanId).toBe(gift.id);
    expect(during.gracePeriodSoftDays).toBe(5);

    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      sub(new Date(Date.now() - 1000)),
    );
    const after = await service.resolveSubscription(10);
    expect(after.planCode).toBe('core-free');
    expect(after.rewardPlanId).toBeNull();
    expect(after.features.text_generation?.monthly_tokens_cap).toBe(200000);
  });
});
