import {
  AI_POOL_NONE,
  AI_POOL_TIER_LABELS,
  AI_POOL_TIER_ICONS,
  AI_POOL_WINDOW_MS,
  AiPoolUsage,
  aiPoolBlockingWindow,
  aiPoolLimitsFromPlan,
  aiPoolMayFinishMessage,
  aiPoolOverrunTokens,
  aiPoolPausedMessage,
  aiPoolPeriods,
  aiPoolWarningMessage,
  aiPoolWarningWindow,
  approxMessages,
  defaultVoiceSecondsForTier,
  deriveAiPoolLimits,
  evaluateAiPool,
  mergeAiPoolLimits,
  voiceMonthlyMinutesFromPlan,
  voiceMonthlySecondsFromPlan,
} from './ai-pool';

/**
 * cuotas-ia-planes F1 — one AI token pool per store with monthly, weekly and
 * 5-hour caps per plan tier (odd/tasks/cuotas-ia-planes.md, R1–R34).
 */
describe('ai-pool', () => {
  const empty = (): AiPoolUsage => ({
    month: 0,
    week: 0,
    window: { tokens: 0, startedAt: null },
  });

  describe('approved table (R1–R4, R17)', () => {
    it.each([
      ['esencial', 50_000_000, 22_500_000, 10_000_000, 250],
      ['potenciada', 250_000_000, 112_500_000, 50_000_000, 1_250],
      ['turbo', 500_000_000, 225_000_000, 100_000_000, 2_500],
    ] as const)('%s', (tier, month, week, window, messages) => {
      expect(deriveAiPoolLimits(tier, month)).toEqual({
        tier,
        monthly_tokens: month,
        weekly_tokens: week,
        window_tokens: window,
        approx_monthly_messages: messages,
      });
    });

    it('week and 5 h are rounded down', () => {
      const l = deriveAiPoolLimits('esencial', 33);
      expect(l.weekly_tokens).toBe(14); // 14.85
      expect(l.window_tokens).toBe(6); // 6.6
    });

    it('badge texts and system icons, no emojis (R6, R25, R30)', () => {
      expect(AI_POOL_TIER_LABELS).toEqual({
        esencial: 'IA Esencial',
        potenciada: 'IA x5 Potenciada',
        turbo: 'IA x10 Turbo',
      });
      expect(AI_POOL_TIER_ICONS).toEqual({
        esencial: 'sparkles',
        potenciada: 'zap',
        turbo: 'rocket',
      });
      const emoji = /\p{Extended_Pictographic}/u;
      Object.values(AI_POOL_TIER_LABELS).forEach((l) =>
        expect(emoji.test(l)).toBe(false),
      );
    });

    it('approximate messages: ~200 000 tokens each (R26)', () => {
      expect(approxMessages(50_000_000)).toBe(250);
      expect(approxMessages(199_999)).toBe(0);
      expect(approxMessages(-5)).toBe(0);
    });
  });

  describe('aiPoolLimitsFromPlan', () => {
    it('a plan nobody configured is Esencial', () => {
      expect(aiPoolLimitsFromPlan(null)).toEqual(
        deriveAiPoolLimits('esencial', 50_000_000),
      );
      expect(aiPoolLimitsFromPlan({ ai_tier: 'unknown' }).tier).toBe('esencial');
    });

    it('reads tier + month; an invalid month falls back to the tier figure', () => {
      expect(
        aiPoolLimitsFromPlan({ ai_tier: 'turbo', ai_monthly_tokens: 600_000_000 })
          .weekly_tokens,
      ).toBe(270_000_000);
      expect(
        aiPoolLimitsFromPlan({ ai_tier: 'turbo', ai_monthly_tokens: -1 })
          .monthly_tokens,
      ).toBe(500_000_000);
    });

    it('keeps 0 as "nothing", never as unlimited', () => {
      const l = aiPoolLimitsFromPlan({ ai_tier: 'esencial', ai_monthly_tokens: 0 });
      expect([l.monthly_tokens, l.weekly_tokens, l.window_tokens]).toEqual([0, 0, 0]);
    });

    it('API plan has no AI: no tier, cap 0 (R33)', () => {
      expect(aiPoolLimitsFromPlan({ ai_tier: 'turbo', is_api_plan: true })).toEqual(
        AI_POOL_NONE,
      );
      expect(AI_POOL_NONE.tier).toBeNull();
      // Column absent (other branch not merged): read tolerantly.
      expect(aiPoolLimitsFromPlan({ ai_tier: 'turbo' }).tier).toBe('turbo');
    });
  });

  it('promotion: the higher cap and the higher tier rule (R24)', () => {
    const base = deriveAiPoolLimits('potenciada', 250_000_000);
    const promo = deriveAiPoolLimits('esencial', 50_000_000);
    expect(mergeAiPoolLimits(base, promo)).toEqual(base);
    expect(mergeAiPoolLimits(promo, base)).toEqual(base);
    expect(mergeAiPoolLimits(base, null)).toBe(base);
  });

  describe('aiPoolPeriods (payment date, R16, R29)', () => {
    const anchor = new Date('2026-10-15T14:30:00.000Z');

    it('month renews on the same day of every month after the payment date', () => {
      const p = aiPoolPeriods(anchor, new Date('2026-12-02T10:00:00.000Z'));
      expect(p.monthStartsAt.toISOString()).toBe('2026-11-15T14:30:00.000Z');
      expect(p.monthEndsAt.toISOString()).toBe('2026-12-15T14:30:00.000Z');
    });

    it('week renews every 7 days after the payment date', () => {
      const p = aiPoolPeriods(anchor, new Date('2026-10-23T00:00:00.000Z'));
      expect(p.weekStartsAt.toISOString()).toBe('2026-10-22T14:30:00.000Z');
      expect(p.weekEndsAt.toISOString()).toBe('2026-10-29T14:30:00.000Z');
    });

    it('a payment on the 31st renews on the last day of shorter months', () => {
      const p = aiPoolPeriods(
        new Date('2026-01-31T12:00:00.000Z'),
        new Date('2026-02-28T13:00:00.000Z'),
      );
      expect(p.monthStartsAt.toISOString()).toBe('2026-02-28T12:00:00.000Z');
    });

    it('trial: counts from the trial start like any other anchor', () => {
      const trialStart = new Date('2026-12-01T05:00:00.000Z');
      const p = aiPoolPeriods(trialStart, new Date('2026-12-02T10:00:00.000Z'));
      expect(p.monthStartsAt).toEqual(trialStart);
      expect(p.weekStartsAt).toEqual(trialStart);
    });
  });

  describe('evaluateAiPool', () => {
    const limits = deriveAiPoolLimits('esencial', 50_000_000);
    const periods = aiPoolPeriods(
      new Date('2026-11-15T00:00:00.000Z'),
      new Date('2026-12-02T10:00:00.000Z'),
    );

    it('ok below 80 %, the unopened 5-hour window has no reset time', () => {
      const s = evaluateAiPool(limits, empty(), periods);
      expect(s.level).toBe('ok');
      expect(s.tier_label).toBe('IA Esencial');
      expect(s.tier_icon).toBe('sparkles');
      expect(s.windows.find((w) => w.key === 'window')!.resets_at).toBeNull();
    });

    it('warns at 80 % of any cap (R8)', () => {
      const s = evaluateAiPool(
        limits,
        { ...empty(), week: 18_000_000 },
        periods,
      );
      const week = s.windows.find((w) => w.key === 'week')!;
      expect(week.level).toBe('warning');
      expect(week.percent).toBe(80);
      expect(s.level).toBe('warning');
      expect(aiPoolWarningMessage(week, new Date('2026-12-05T21:00:00.000Z'))).toBe(
        'Tu tienda lleva el 80 % del tope de IA de la semana de su plan. Se renueva en 3 h.',
      );
    });

    it('pauses at 100 % of the 5-hour window until it renews (R9)', () => {
      const startedAt = new Date('2026-12-02T08:00:00.000Z');
      const s = evaluateAiPool(
        limits,
        { ...empty(), window: { tokens: 10_000_000, startedAt } },
        periods,
      );
      expect(s.level).toBe('paused');
      expect(s.paused_by).toBe('window');
      expect(s.paused_until).toBe(
        new Date(startedAt.getTime() + AI_POOL_WINDOW_MS).toISOString(),
      );
    });

    it('several windows full: back when the last one renews', () => {
      const s = evaluateAiPool(
        limits,
        {
          month: 50_000_000,
          week: 22_500_000,
          window: { tokens: 10_000_000, startedAt: new Date('2026-12-02T08:00:00Z') },
        },
        periods,
      );
      expect(s.paused_by).toBe('month');
      expect(s.paused_until).toBe(periods.monthEndsAt.toISOString());
    });

    it('a plan without AI (cap 0) is paused from the start (R33)', () => {
      const s = evaluateAiPool(AI_POOL_NONE, empty(), periods);
      expect(s.level).toBe('paused');
      expect(s.tier).toBeNull();
    });
  });

  describe('QUI-1473: early notice by pace', () => {
    const limits = deriveAiPoolLimits('esencial', 50_000_000);
    const startedAt = new Date('2026-12-02T08:00:00.000Z');
    const at = new Date('2026-12-02T10:00:00.000Z');
    const periods = aiPoolPeriods(new Date('2026-11-15T00:00:00.000Z'), at);
    const evaluate = (tokens: number, tokensPerMinute: number, when = at) =>
      evaluateAiPool(
        limits,
        { ...empty(), window: { tokens, startedAt }, pace: { tokensPerMinute, at: when } },
        periods,
      );

    it('warns before 80 % when the window fills within 30 minutes', () => {
      const s = evaluate(6_000_000, 200_000); // 4 M left = 20 min
      const window = aiPoolWarningWindow(s)!;
      expect(s.level).toBe('warning');
      expect(window).toMatchObject({ key: 'window', percent: 60, full_in_minutes: 20 });
      expect(aiPoolWarningMessage(window, at)).toBe(
        'Tu tienda lleva el 60 % del tope de IA de 5 horas de su plan. ' +
          'A este ritmo se llena en unos 20 min. Se renueva en 3 h.',
      );
    });

    it('a calm pace, or one heavy message with most of the window free, stays quiet', () => {
      expect(evaluate(6_000_000, 100_000).level).toBe('ok'); // 40 min
      expect(evaluate(4_900_000, 1_000_000).level).toBe('ok'); // below half
    });

    it('stays quiet when the window renews before it fills', () => {
      const almostOver = new Date('2026-12-02T12:50:00.000Z'); // renews in 10 min
      expect(evaluate(6_000_000, 200_000, almostOver).level).toBe('ok');
    });

    it('without a pace the 80 % notice stands', () => {
      const s = evaluate(8_000_000, 0);
      expect(aiPoolWarningWindow(s)).toMatchObject({ percent: 80, full_in_minutes: null });
    });
  });

  describe('QUI-1473: finishing the message in progress', () => {
    const limits = deriveAiPoolLimits('esencial', 50_000_000);
    const startedAt = new Date('2026-12-02T08:00:00.000Z');
    const periods = aiPoolPeriods(
      new Date('2026-11-15T00:00:00.000Z'),
      new Date('2026-12-02T10:00:00.000Z'),
    );
    const may = (month: number, week: number, tokens: number) =>
      aiPoolMayFinishMessage(
        evaluateAiPool(limits, { month, week, window: { tokens, startedAt } }, periods),
      );

    it('goes on up to 1 M past any window, the month included, and no further', () => {
      expect(may(20_000_000, 15_000_000, 10_999_999)).toBe(true);
      expect(may(20_000_000, 15_000_000, 11_000_000)).toBe(false);
      expect(may(20_000_000, 23_500_000, 1_000)).toBe(false);
      expect(may(50_999_999, 1_000, 1_000)).toBe(true);
      expect(may(51_000_000, 1_000, 1_000)).toBe(false);
    });

    it('a small custom plan gets at most its own 5-hour window; no AI, nothing', () => {
      expect(aiPoolOverrunTokens(10_000_000)).toBe(1_000_000);
      expect(aiPoolOverrunTokens(200_000)).toBe(200_000);
      expect(aiPoolMayFinishMessage(evaluateAiPool(AI_POOL_NONE, empty(), periods))).toBe(false);
    });
  });

  describe('aiPoolBlockingWindow + messages', () => {
    const limits = deriveAiPoolLimits('esencial', 50_000_000);
    const periods = aiPoolPeriods(
      new Date('2026-11-15T00:00:00.000Z'),
      new Date('2026-12-02T10:00:00.000Z'),
    );
    const full = evaluateAiPool(limits, { ...empty(), week: 22_500_000 }, periods);

    it('a full window blocks', () => {
      expect(aiPoolBlockingWindow(full)!.key).toBe('week');
      expect(aiPoolBlockingWindow(evaluateAiPool(limits, empty(), periods))).toBeNull();
    });

    it('top-up seam: a balance lets the request through (R23)', () => {
      expect(aiPoolBlockingWindow(full, 1)).toBeNull();
    });

    it('pause message names the cap and when it is back', () => {
      const now = new Date('2026-12-02T10:00:00.000Z');
      const msg = aiPoolPausedMessage(aiPoolBlockingWindow(full)!, now);
      expect(msg).toContain('de la semana');
      expect(msg).toMatch(/se reactiva en/);
      // r2 P2-2: a plan with AI offers the paid top-up.
      expect(msg).toMatch(/o compra una recarga en Suscripción\.$/);
      expect(
        aiPoolPausedMessage(
          evaluateAiPool(AI_POOL_NONE, empty(), periods).windows[0],
          now,
        ),
      ).toBe('Tu plan no incluye uso de IA.'); // cap 0: no top-up offer
    });
  });

  describe('QUI-1297: monthly voice caps by AI tier', () => {
    it.each([
      ['esencial', 1800, 30],
      ['potenciada', 9000, 150],
      ['turbo', 18000, 300],
      [null, 1800, 30],
      ['unknown', 1800, 30],
    ] as const)('tier %s -> %d s (%d min)', (tier, seconds, minutes) => {
      expect(defaultVoiceSecondsForTier(tier)).toBe(seconds);
      expect(voiceMonthlySecondsFromPlan({ ai_tier: tier })).toBe(seconds);
      expect(voiceMonthlyMinutesFromPlan({ ai_tier: tier })).toBe(minutes);
    });

    it('API plans have 0 voice seconds', () => {
      expect(
        voiceMonthlySecondsFromPlan({ ai_tier: 'turbo', is_api_plan: true }),
      ).toBe(0);
      expect(
        voiceMonthlyMinutesFromPlan({ ai_tier: 'turbo', is_api_plan: true }),
      ).toBe(0);
    });

    it('prefers finite voice_readout entitlement rows and takes strictest shared cap', () => {
      expect(
        voiceMonthlyMinutesFromPlan({
          ai_tier: 'esencial',
          ai_entitlements: [
            { capability_key: 'voice_readout', enabled: true, cap_value: BigInt(9000) },
            { capability_key: 'voice_readout', enabled: true, cap_value: BigInt(5400) },
          ],
        }),
      ).toBe(90);
    });
  });
});
