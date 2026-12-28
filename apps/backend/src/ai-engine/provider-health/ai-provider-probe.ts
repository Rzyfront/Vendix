/**
 * QUI-1478: asks the provider about the key itself, without running a model.
 *
 * OpenRouter answers `GET /api/v1/key` with the key's expiry and spending cap
 * (https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key).
 * `GET /api/v1/credits` gives the account balance, only to keys of an account
 * admin; any other key gets 403 and the balance stays unknown. The other
 * providers have no such query: their health comes from real traffic alone.
 */
export const OPENROUTER_HOST = 'openrouter.ai';
const API = `https://${OPENROUTER_HOST}/api/v1`;
const TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ProviderProbe =
  | { kind: 'unsupported' }
  /** The configuration is active and has no key that can be used. */
  | { kind: 'missing_key' }
  | { kind: 'unreachable'; status?: number }
  | { kind: 'rejected'; status: number; expired: boolean }
  | {
      kind: 'ok';
      /** Epoch ms, or `null` when the key does not expire. */
      expires_at: number | null;
      /** USD that can still be spent, or `null` when nobody reports it. */
      balance: number | null;
      /** Days the balance lasts at the current pace; `null` = no projection. */
      days_left: number | null;
    };

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export async function probeOpenRouterKey(
  apiKey: string,
  fetchImpl: FetchLike = globalThis.fetch,
  now = Date.now(),
): Promise<ProviderProbe> {
  const get = (path: string) =>
    fetchImpl(`${API}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  let data: Record<string, unknown>;
  try {
    const response = await get('/key');
    if (response.status === 401)
      return {
        kind: 'rejected',
        status: response.status,
        expired: await saysExpired(response),
      };
    if (!response.ok) return { kind: 'unreachable', status: response.status };
    data = ((await response.json()) as { data?: Record<string, unknown> })
      ?.data as Record<string, unknown>;
    if (!data || typeof data !== 'object') return { kind: 'unreachable' };
  } catch {
    // The native error may name the request; the kind is all that matters.
    return { kind: 'unreachable' };
  }

  const pace = dailyPace(data, now);
  const keyRemaining = num(data.limit_remaining);
  const account = await accountBalance(get);
  const resetIn = msToReset(data.limit_reset, now);
  const projections = [
    // A cap that renews before running out is not about to run out.
    project(keyRemaining, pace, resetIn),
    project(account, pace, null),
  ].filter((days): days is number => days !== null);
  const balances = [keyRemaining, account].filter(
    (value): value is number => value !== null,
  );
  const expires =
    typeof data.expires_at === 'string' ? Date.parse(data.expires_at) : NaN;
  return {
    kind: 'ok',
    expires_at: Number.isFinite(expires) ? expires : null,
    balance: balances.length ? Math.min(...balances) : null,
    days_left: projections.length ? Math.min(...projections) : null,
  };
}

/** The refusal itself only says it in prose; the prose is not kept. */
async function saysExpired(response: Response): Promise<boolean> {
  try {
    const body = (await response.json()) as { error?: { message?: unknown } };
    return /expired/i.test(String(body?.error?.message ?? ''));
  } catch {
    return false;
  }
}

async function accountBalance(
  get: (path: string) => Promise<Response>,
): Promise<number | null> {
  try {
    const response = await get('/credits');
    if (!response.ok) return null;
    const { data } = (await response.json()) as {
      data?: { total_credits?: unknown; total_usage?: unknown };
    };
    const credits = num(data?.total_credits);
    const usage = num(data?.total_usage);
    return credits === null || usage === null ? null : credits - usage;
  } catch {
    return null;
  }
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** USD per day: the faster of this week's and this month's average (UTC). */
function dailyPace(data: Record<string, unknown>, now: number): number {
  const date = new Date(now);
  const dayStart = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  );
  const today = (now - dayStart) / DAY_MS;
  const weekDays = Math.max(1, ((date.getUTCDay() + 6) % 7) + today);
  const monthDays = Math.max(1, date.getUTCDate() - 1 + today);
  return Math.max(
    (num(data.usage_weekly) ?? 0) / weekDays,
    (num(data.usage_monthly) ?? 0) / monthDays,
  );
}

function project(
  balance: number | null,
  pace: number,
  resetInMs: number | null,
): number | null {
  if (balance === null || balance <= 0 || pace <= 0) return null;
  const days = balance / pace;
  return resetInMs !== null && days * DAY_MS >= resetInMs ? null : days;
}

/** Time to the next UTC reset of the key's cap; `null` = it never renews. */
function msToReset(reset: unknown, now: number): number | null {
  const date = new Date(now);
  const [year, month, day] = [
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  ];
  switch (reset) {
    case 'daily':
      return Date.UTC(year, month, day + 1) - now;
    case 'weekly':
      return (
        Date.UTC(year, month, day + 7 - ((date.getUTCDay() + 6) % 7)) - now
      );
    case 'monthly':
      return Date.UTC(year, month + 1, 1) - now;
    default:
      return null;
  }
}
