/**
 * AI pool — one AI allowance per store, in TOKENS only, shared by every AI
 * use of the store: Vex and Vexi conversations (every channel), workflows, AI
 * tools and the design editors (odd/tasks/cuotas-ia-planes.md, F1, R19/R22).
 *
 * A plan sets its tier and its tokens per month. The week cap is 45 % and the
 * 5-hour cap 20 % of the month, rounded down (R4, R17, R20, QUI-1473).
 *
 * Reaching 100 % of ANY window pauses the AI until THAT window renews (R9).
 * The warning shows at 80 %, or earlier when the recent pace would fill the
 * window within half an hour (R8, QUI-1473).
 *
 * A message already being answered when a window fills may finish, up to
 * `aiPoolOverrunTokens` past the cap (QUI-1473); the next one waits.
 *
 * How the windows count (R16, R29):
 *   - month and week: from the store's payment date, i.e. the start of its
 *     current subscription period (`store_subscriptions.current_period_start`;
 *     during a free trial that is the start of the trial). The month renews on
 *     the same day of every month after it; the week every 7 days after it.
 *   - 5 h: starts with the first use after the previous one ended and lasts
 *     five hours, whatever happens in between.
 *
 * Messages are never counted: the customer sees an approximation of how many
 * messages the tokens are worth (R26, ~200 000 tokens per message).
 *
 * Images, voice, dictation and classifications spend the same tokens through
 * an equivalence the super admin can change (QUI-1477, `ai-pool-rates.ts`).
 *
 * Phase 2 (paid top-up, T7) plugs in through the `topupTokens` argument of
 * `aiPoolBlockingWindow` (always 0 today).
 *
 * Pure data + pure functions: no Nest, no Redis.
 */

export const AI_POOL_TIERS = ['esencial', 'potenciada', 'turbo'] as const;
export type AiPoolTier = (typeof AI_POOL_TIERS)[number];

export function isAiPoolTier(value: unknown): value is AiPoolTier {
  return (
    typeof value === 'string' &&
    (AI_POOL_TIERS as readonly string[]).includes(value)
  );
}

/** Badge texts approved by Rafael (R6). No emojis anywhere (R25). */
export const AI_POOL_TIER_LABELS: Record<AiPoolTier, string> = {
  esencial: 'IA Esencial',
  potenciada: 'IA x5 Potenciada',
  turbo: 'IA x10 Turbo',
};

/** Icons of the app icon system (`icons.registry.ts`, R25, R30). */
export const AI_POOL_TIER_ICONS: Record<AiPoolTier, string> = {
  esencial: 'sparkles',
  potenciada: 'zap',
  turbo: 'rocket',
};

/** Approved monthly tokens per tier (R1, R2, R3). */
export const AI_POOL_TIER_MONTHLY_TOKENS: Record<AiPoolTier, number> = {
  esencial: 50_000_000,
  potenciada: 250_000_000,
  turbo: 500_000_000,
};

/**
 * QUI-1297 — segundos de voz con que nace un plan según su nivel de IA. Desde
 * QUI-1477 no frenan a nadie (la voz gasta el saldo único): el valor solo dice
 * que el plan incluye voz, y 0 que no la incluye.
 */
export const AI_VOICE_TIER_MONTHLY_SECONDS: Record<AiPoolTier, number> = {
  esencial: 1_800,
  potenciada: 9_000,
  turbo: 18_000,
};

export function defaultVoiceSecondsForTier(
  tier: string | null | undefined,
): number {
  return AI_VOICE_TIER_MONTHLY_SECONDS[
    isAiPoolTier(tier) ? tier : AI_POOL_DEFAULT_TIER
  ];
}

/**
 * Resolves the effective monthly voice cap in seconds of a plan from its
 * entitlements, legacy `ai_feature_flags` or tier default. `0` = not included.
 */
export function voiceMonthlySecondsFromPlan(plan: {
  is_api_plan?: unknown;
  ai_tier?: string | null;
  ai_feature_flags?: unknown;
  ai_entitlements?: ReadonlyArray<{
    capability_key: string;
    enabled: boolean;
    cap_value: bigint | number | null;
  }> | null;
}): number | null {
  if (plan?.is_api_plan === true) return 0;
  const voiceRows = (plan.ai_entitlements ?? []).filter(
    (r) => r.capability_key === 'voice_readout',
  );
  if (voiceRows.length > 0) {
    const enabled = voiceRows.filter(
      (r) => r.enabled && (r.cap_value === null || Number(r.cap_value) !== 0),
    );
    if (enabled.length === 0) return 0;
    const finite = enabled
      .map((r) => (r.cap_value === null ? null : Number(r.cap_value)))
      .filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
    return finite.length > 0 ? Math.min(...finite) : null;
  }
  const rt = (plan.ai_feature_flags as Record<string, any> | null)
    ?.realtime_voice;
  if (rt && typeof rt === 'object') {
    if (rt.enabled === false) return 0;
    const cap = Number(rt.monthly_voice_seconds_cap);
    if (Number.isFinite(cap) && cap > 0) return Math.floor(cap);
  }
  return defaultVoiceSecondsForTier(plan.ai_tier);
}

/** Week = 45 % of the month, 5 h = 20 % of the month (R4, QUI-1473). */
export const AI_POOL_WEEKLY_PERCENT = 45;
export const AI_POOL_WINDOW_PERCENT = 20;

/**
 * QUI-1473 — how far past a full window (5 h, week or month) the message in
 * progress may go before it is cut: about five average messages. It is
 * measured on the store's counter, so messages in parallel share it instead of
 * getting one each. Only the provider calls already in flight can go past it.
 */
export const AI_POOL_MAX_OVERRUN_TOKENS = 1_000_000;

/** Presentation only: tokens one message is worth (R26: 50 M ≈ 250). */
export const AI_POOL_TOKENS_PER_MESSAGE = 200_000;

/** Plans never configured are born in Esencial (column defaults do the same). */
export const AI_POOL_DEFAULT_TIER: AiPoolTier = 'esencial';

/** Upper bound accepted by super admin (the column is INTEGER). */
export const AI_POOL_MAX_VALUE = 2_000_000_000;

export const AI_POOL_WARNING_RATIO = 0.8;

/**
 * QUI-1473 — early warning by pace: the tokens of the last 15-20 minutes
 * (current 5-minute bucket plus the three before it) are projected, and the
 * notice shows when the window would fill within 30 minutes. Below half of
 * the window it stays quiet: one heavy message is not a pace.
 */
export const AI_POOL_PACE_BUCKET_MS = 5 * 60 * 1000;
export const AI_POOL_PACE_BUCKETS = 4;
export const AI_POOL_PACE_HORIZON_MINUTES = 30;
export const AI_POOL_PACE_MIN_RATIO = 0.5;

export const AI_POOL_WINDOW_MS = 5 * 60 * 60 * 1000;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Colombia, UTC-5 all year (only used when a store has no period start). */
export const AI_POOL_TZ_OFFSET_MS = -5 * 60 * 60 * 1000;

export type AiPoolWindowKey = 'month' | 'week' | 'window';

export const AI_POOL_WINDOW_LABELS: Record<AiPoolWindowKey, string> = {
  month: 'del mes',
  week: 'de la semana',
  window: 'de 5 horas',
};

export interface AiPoolLimits {
  /** `null` = the plan has no AI (API plan, R33): no badge, no meter, cap 0. */
  tier: AiPoolTier | null;
  monthly_tokens: number;
  weekly_tokens: number;
  window_tokens: number;
  /** Presentation only (R26). */
  approx_monthly_messages: number;
}

/** Tokens → approximate messages, rounded down (presentation only). */
export function approxMessages(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.floor(tokens / AI_POOL_TOKENS_PER_MESSAGE);
}

/** Month → the three caps, week and 5 h rounded down (R17). */
export function deriveAiPoolLimits(
  tier: AiPoolTier | null,
  monthlyTokens: number,
): AiPoolLimits {
  const month =
    Number.isInteger(monthlyTokens) && monthlyTokens > 0 ? monthlyTokens : 0;
  return {
    tier,
    monthly_tokens: month,
    weekly_tokens: Math.floor((month * AI_POOL_WEEKLY_PERCENT) / 100),
    window_tokens: Math.floor((month * AI_POOL_WINDOW_PERCENT) / 100),
    approx_monthly_messages: approxMessages(month),
  };
}

/** The pool of a plan without AI (API plan, R33). */
export const AI_POOL_NONE: AiPoolLimits = deriveAiPoolLimits(null, 0);

/**
 * Row of `subscription_plans` → limits. An invalid month falls back to the
 * tier figure, so a half-configured plan never grants "unlimited". An API
 * plan (`is_api_plan`, added by another branch; read tolerantly) has no AI.
 */
export function aiPoolLimitsFromPlan(
  plan:
    | {
        ai_tier?: string | null;
        ai_monthly_tokens?: number | null;
        is_api_plan?: unknown;
      }
    | null
    | undefined,
): AiPoolLimits {
  if (plan?.is_api_plan === true) return AI_POOL_NONE;
  const tier = isAiPoolTier(plan?.ai_tier) ? plan!.ai_tier : AI_POOL_DEFAULT_TIER;
  const raw = plan?.ai_monthly_tokens;
  const month =
    typeof raw === 'number' && Number.isInteger(raw) && raw >= 0
      ? raw
      : AI_POOL_TIER_MONTHLY_TOKENS[tier];
  return deriveAiPoolLimits(tier, month);
}

function tierRank(tier: AiPoolTier | null): number {
  return tier === null ? -1 : AI_POOL_TIERS.indexOf(tier);
}

/**
 * Promotion on top of the plan: the higher cap rules (R24), and the higher
 * tier wins the badge.
 */
export function mergeAiPoolLimits(
  base: AiPoolLimits,
  overlay: AiPoolLimits | null,
): AiPoolLimits {
  if (!overlay) return base;
  const tier =
    tierRank(overlay.tier) > tierRank(base.tier) ? overlay.tier : base.tier;
  return deriveAiPoolLimits(
    tier,
    Math.max(base.monthly_tokens, overlay.monthly_tokens),
  );
}

// ---------------------------------------------------------------------------
// Billing windows
// ---------------------------------------------------------------------------

export interface AiPoolPeriods {
  monthStartsAt: Date;
  monthEndsAt: Date;
  weekStartsAt: Date;
  weekEndsAt: Date;
}

/** `anchor` + `months` months, the day clamped to the end of the month. */
function addMonthsClamped(anchor: Date, months: number): Date {
  const y = anchor.getUTCFullYear();
  const m = anchor.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      y,
      m,
      Math.min(anchor.getUTCDate(), lastDay),
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

/** 00:00 Colombia of the first day of the Colombian month of `now`. */
function calendarMonthStart(now: Date): Date {
  const local = new Date(now.getTime() + AI_POOL_TZ_OFFSET_MS);
  return new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) -
      AI_POOL_TZ_OFFSET_MS,
  );
}

/**
 * Month and week in force at `now`, counted from the store's payment date
 * (`anchor` = start of its subscription period; in a trial, the trial start).
 * Without an anchor (no period recorded) the Colombian calendar month is the
 * only safe reference.
 */
export function aiPoolPeriods(anchor: Date | null, now: Date): AiPoolPeriods {
  const validAnchor =
    anchor instanceof Date && !Number.isNaN(anchor.getTime()) ? anchor : null;
  const base =
    validAnchor && validAnchor.getTime() <= now.getTime()
      ? validAnchor
      : calendarMonthStart(now);

  // Whole months elapsed since the anchor (corrected for the clamped day).
  let months =
    (now.getUTCFullYear() - base.getUTCFullYear()) * 12 +
    (now.getUTCMonth() - base.getUTCMonth());
  if (addMonthsClamped(base, months).getTime() > now.getTime()) months -= 1;
  const monthStartsAt = addMonthsClamped(base, months);
  const monthEndsAt = addMonthsClamped(base, months + 1);

  const weeks = Math.floor((now.getTime() - base.getTime()) / WEEK_MS);
  const weekStartsAt = new Date(base.getTime() + weeks * WEEK_MS);
  const weekEndsAt = new Date(weekStartsAt.getTime() + WEEK_MS);

  return { monthStartsAt, monthEndsAt, weekStartsAt, weekEndsAt };
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export interface AiPoolUsage {
  month: number;
  week: number;
  /** Tokens of the open 5-hour window; `startedAt: null` = none open. */
  window: { tokens: number; startedAt: Date | null };
  /** Recent spending pace, measured at `at` (QUI-1473). Absent = unknown. */
  pace?: { tokensPerMinute: number; at: Date };
}

export type AiPoolWindowLevel = 'ok' | 'warning' | 'paused';

export interface AiPoolWindowStatus {
  key: AiPoolWindowKey;
  tokens_used: number;
  tokens_cap: number;
  /** Presentation only (R26). */
  approx_messages_used: number;
  approx_messages_cap: number;
  /** 0–100, rounded down. */
  percent: number;
  level: AiPoolWindowLevel;
  /** When this window renews. `null` for an unopened 5-hour window. */
  resets_at: string | null;
  /**
   * Minutes left at the recent pace, only when it fills soon and before it
   * renews (QUI-1473); `null` otherwise.
   */
  full_in_minutes: number | null;
}

export interface AiPoolStatus {
  /** `null` = plan without AI (R33): no badge, no meter. */
  tier: AiPoolTier | null;
  tier_label: string | null;
  tier_icon: string | null;
  windows: AiPoolWindowStatus[];
  /** Worst level among the windows. */
  level: AiPoolWindowLevel;
  /** The window that pauses the AI (the one that renews last), if any. */
  paused_by: AiPoolWindowKey | null;
  paused_until: string | null;
}

function ratio(used: number, cap: number): number {
  // A cap of 0 is "nothing in the plan": the window is full from the start.
  if (cap <= 0) return 1;
  return used / cap;
}

/** Minutes until the window fills at the recent pace, when that is soon. */
function fullInMinutes(
  used: number,
  cap: number,
  endsAt: Date | null,
  pace: AiPoolUsage['pace'],
): number | null {
  if (!pace || !(pace.tokensPerMinute > 0) || cap <= 0 || used >= cap) {
    return null;
  }
  if (used / cap < AI_POOL_PACE_MIN_RATIO) return null;
  const minutes = (cap - used) / pace.tokensPerMinute;
  if (minutes > AI_POOL_PACE_HORIZON_MINUTES) return null;
  // It renews first: nobody is going to be left without AI.
  if (endsAt && pace.at.getTime() + minutes * 60_000 >= endsAt.getTime()) {
    return null;
  }
  return Math.max(1, Math.floor(minutes));
}

export function evaluateAiPool(
  limits: AiPoolLimits,
  usage: AiPoolUsage,
  periods: AiPoolPeriods,
): AiPoolStatus {
  const windowEnds = usage.window.startedAt
    ? new Date(usage.window.startedAt.getTime() + AI_POOL_WINDOW_MS)
    : null;
  const rows: Array<[AiPoolWindowKey, number, number, Date | null]> = [
    ['window', usage.window.tokens, limits.window_tokens, windowEnds],
    ['week', usage.week, limits.weekly_tokens, periods.weekEndsAt],
    ['month', usage.month, limits.monthly_tokens, periods.monthEndsAt],
  ];
  const windows: AiPoolWindowStatus[] = rows.map(([key, used, cap, endsAt]) => {
    const r = ratio(used, cap);
    const fullIn = fullInMinutes(used, cap, endsAt, usage.pace);
    const level: AiPoolWindowLevel =
      r >= 1
        ? 'paused'
        : r >= AI_POOL_WARNING_RATIO || fullIn !== null
          ? 'warning'
          : 'ok';
    return {
      key,
      tokens_used: used,
      tokens_cap: cap,
      approx_messages_used: approxMessages(used),
      approx_messages_cap: approxMessages(cap),
      percent: Math.min(100, Math.floor(r * 100)),
      level,
      resets_at: endsAt ? endsAt.toISOString() : null,
      full_in_minutes: fullIn,
    };
  });
  const paused = windows.filter((w) => w.level === 'paused');
  const level: AiPoolWindowLevel = paused.length
    ? 'paused'
    : windows.some((w) => w.level === 'warning')
      ? 'warning'
      : 'ok';
  const blocking = latestRenewal(paused);
  return {
    tier: limits.tier,
    tier_label: limits.tier ? AI_POOL_TIER_LABELS[limits.tier] : null,
    tier_icon: limits.tier ? AI_POOL_TIER_ICONS[limits.tier] : null,
    windows,
    level,
    paused_by: blocking?.key ?? null,
    paused_until: blocking?.resets_at ?? null,
  };
}

/** Several windows full: the AI is back only when the LAST one renews. */
function latestRenewal(
  windows: AiPoolWindowStatus[],
): AiPoolWindowStatus | undefined {
  return windows
    .slice()
    .sort((a, b) => (b.resets_at ?? '').localeCompare(a.resets_at ?? ''))[0];
}

/**
 * The window that stops a new AI request, or `null` when it may start. The
 * Phase 2 top-up (T7) lets requests through while its balance lasts.
 */
export function aiPoolBlockingWindow(
  status: AiPoolStatus,
  topupTokens = 0,
): AiPoolWindowStatus | null {
  if (topupTokens > 0) return null;
  return latestRenewal(status.windows.filter((w) => w.level === 'paused')) ?? null;
}

/** Tokens the plan can still pay: the least any of its windows has left. */
export function aiPoolPlanLeft(status: AiPoolStatus): number {
  return Math.max(
    0,
    Math.min(...status.windows.map((w) => w.tokens_cap - w.tokens_used)),
  );
}

/** Most a message in progress may go past a full window (QUI-1473). */
export function aiPoolOverrunTokens(windowTokensCap: number): number {
  // A tiny custom plan never gets more overrun than its own 5-hour window.
  return Math.min(AI_POOL_MAX_OVERRUN_TOKENS, Math.max(0, windowTokensCap));
}

/**
 * True while the message in progress may go on although a window is full: no
 * window (the month included) went past its cap by the maximum overrun.
 */
export function aiPoolMayFinishMessage(status: AiPoolStatus): boolean {
  const fiveHours = status.windows.find((w) => w.key === 'window');
  const overrun = aiPoolOverrunTokens(fiveHours?.tokens_cap ?? 0);
  return status.windows.every((w) => w.tokens_used < w.tokens_cap + overrun);
}

/** The window to warn about: the one that fills first, then the fullest. */
export function aiPoolWarningWindow(
  status: AiPoolStatus,
): AiPoolWindowStatus | null {
  return (
    status.windows
      .filter((w) => w.level === 'warning')
      .sort(
        (a, b) =>
          (a.full_in_minutes ?? Number.MAX_SAFE_INTEGER) -
            (b.full_in_minutes ?? Number.MAX_SAFE_INTEGER) ||
          b.percent - a.percent,
      )[0] ?? null
  );
}

/** Customer-facing pause message: which cap, and when it is back (R9). */
export function aiPoolPausedMessage(
  window: AiPoolWindowStatus,
  now: Date,
): string {
  if (window.tokens_cap <= 0) {
    return 'Tu plan no incluye uso de IA.';
  }
  const label = AI_POOL_WINDOW_LABELS[window.key];
  const when = window.resets_at
    ? formatWait(new Date(window.resets_at).getTime() - now.getTime())
    : null;
  // The plan has AI (cap > 0): a paid top-up keeps it running (R23).
  const topup = 'o compra una recarga en Suscripción';
  return when
    ? `Tu tienda alcanzó el tope de IA ${label} de su plan. La IA se reactiva en ${when}, ${topup}.`
    : `Tu tienda alcanzó el tope de IA ${label} de su plan. Espera a que se renueve ${topup}.`;
}

/** Customer-facing early notice: how much, how long it lasts, when it renews (R8). */
export function aiPoolWarningMessage(
  window: AiPoolWindowStatus,
  now: Date,
): string {
  const pace =
    window.full_in_minutes !== null
      ? ` A este ritmo se llena en unos ${window.full_in_minutes} min.`
      : '';
  const renews = window.resets_at
    ? ` Se renueva en ${formatWait(new Date(window.resets_at).getTime() - now.getTime())}.`
    : '';
  return `Tu tienda lleva el ${window.percent} % del tope de IA ${AI_POOL_WINDOW_LABELS[window.key]} de su plan.${pace}${renews}`;
}

/**
 * QUI-1477 — the window without room for a use of `needed` tokens (an image),
 * or `null` when it fits. A full fresh window always fits it, so a small
 * custom plan is never locked out for good.
 */
export function aiPoolShortWindow(
  status: AiPoolStatus,
  needed: number,
): AiPoolWindowStatus | null {
  const short = status.windows.filter(
    (w) => w.tokens_cap - w.tokens_used < Math.min(needed, w.tokens_cap),
  );
  return latestRenewal(short) ?? null;
}

/** Customer-facing: the image does not fit in what is left (QUI-1477). */
export function aiPoolImageShortMessage(
  window: AiPoolWindowStatus,
  needed: number,
  now: Date,
): string {
  const renews = window.resets_at
    ? `Se renueva en ${formatWait(new Date(window.resets_at).getTime() - now.getTime())}; también puedes comprar una recarga en Suscripción.`
    : 'Puedes comprar una recarga en Suscripción.';
  return `Crear esta imagen gasta ${approxMessagesText(needed)} de IA y a tu tienda le queda menos en el tope ${AI_POOL_WINDOW_LABELS[window.key]} de su plan. ${renews}`;
}

/** «unos 2 mensajes», «1 mensaje y medio»: rounded to half a message. */
export function approxMessagesText(tokens: number): string {
  const halves = Math.round((Math.max(0, tokens) / AI_POOL_TOKENS_PER_MESSAGE) * 2);
  if (halves < 1) return 'menos de medio mensaje';
  if (halves === 1) return 'medio mensaje';
  const whole = Math.floor(halves / 2);
  const half = halves % 2 === 1 ? ' y medio' : '';
  return whole === 1 ? `1 mensaje${half}` : `unos ${whole} mensajes${half}`;
}

function formatWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return rest ? `${hours} h ${rest} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  const h = hours % 24;
  return h ? `${days} días y ${h} h` : `${days} días`;
}
