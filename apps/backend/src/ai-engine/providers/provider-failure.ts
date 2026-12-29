import type { AIProviderFailureReason } from '../interfaces/ai-provider.interface';

/**
 * Billing refusals that providers report without a 402. Anthropic answers a
 * spent balance with a 400 `invalid_request_error` ("Your credit balance is too
 * low…"); DeepSeek/OpenRouter-style gateways say "Insufficient Balance". These
 * are the only phrases matched: a closed list of billing wording, never a guess
 * about retries (QUI-1020).
 */
const BILLING_PHRASES =
  /credit balance is too low|insufficient[ _](balance|credits?|funds|quota)/i;

function isCreditsExhausted(err: {
  status?: number;
  code?: string;
  type?: string;
  message?: string;
}): boolean {
  if (err?.status === 402) return true;
  if (err?.code === 'insufficient_quota' || err?.type === 'insufficient_quota')
    return true;
  return BILLING_PHRASES.test(err?.message ?? '');
}

/**
 * What an error says about the transport: the names and codes along its chain
 * of causes. The SDKs leave `name` as 'Error', so the class name is what tells
 * a cut connection apart, and the network code comes one or two causes deeper.
 */
function transportFactsOf(error: unknown): Set<string> {
  const facts = new Set<string>();
  let current = error;
  for (let depth = 0; depth < 5; depth++) {
    if (!current || typeof current !== 'object') break;
    const { name, code, cause } = current as {
      name?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    for (const fact of [name, code, current.constructor?.name])
      if (typeof fact === 'string') facts.add(fact);
    current = cause;
  }
  return facts;
}

const hasAny = (facts: Set<string>, wanted: string[]): boolean =>
  wanted.some((fact) => facts.has(fact));

/** Preserve SDK transport facts, without matching arbitrary provider prose. */
export function providerFailureMetadata(error: unknown): {
  error_code?: string;
  retryable?: boolean;
  failure_reason?: AIProviderFailureReason;
} {
  const err = error as {
    status?: number;
    code?: string;
    type?: string;
    message?: string;
  };
  // A spent balance never heals on retry, even when it arrives as a 429
  // (OpenAI `insufficient_quota`): retrying only burns the job's attempts.
  if (isCreditsExhausted(err)) {
    return {
      error_code: 'PROVIDER_FAILURE',
      retryable: false,
      failure_reason: 'credits',
    };
  }
  const transient =
    err?.status === 429 ||
    err?.status === 408 ||
    (err?.status ?? 0) >= 500 ||
    // With a status the provider did answer: it was not the connection.
    (err?.status === undefined &&
      hasAny(transportFactsOf(error), [
        ...TIMEOUT_FACTS,
        ...UNREACHABLE_FACTS,
      ]));
  return {
    error_code: transient ? 'PROVIDER_TRANSIENT' : 'PROVIDER_FAILURE',
    retryable: transient,
    ...(err?.status === 429 && { failure_reason: 'rate_limited' as const }),
  };
}

// --- QUI-1478: why a call failed, as a safe code ----------------------------

/** Closed list: never provider prose, which may echo prompts, URLs or keys. */
export type AIFailureCode =
  | 'credentials_rejected'
  | 'credits_exhausted'
  | 'rate_limited'
  | 'provider_timeout'
  | 'provider_unreachable'
  | 'provider_unavailable'
  | 'request_rejected'
  | 'provider_error';

export interface AIFailureCause {
  /** An {@link AIFailureCode} or a Vendix error code (`SUBSCRIPTION_005`). */
  code: string;
  /** HTTP status the provider answered, when there was an answer. */
  status?: number;
}

/**
 * Carries the cause next to a failed response, chunk or error. A symbol key
 * survives object spread and is skipped by `JSON.stringify`, so it reaches the
 * AI log and never a client or a queue.
 */
const FAILURE_CAUSE = Symbol('ai.failure-cause');

const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const UNREACHABLE_FACTS = [
  'APIConnectionError',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_SOCKET',
];
const TIMEOUT_FACTS = [
  'APIConnectionTimeoutError',
  'TimeoutError',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
];

function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown })?.status;
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
    ? status
    : undefined;
}

/** OpenRouter reports a spent key cap or budget as 402 or as 403 + `limit_source`. */
function isSpendCap(error: unknown): boolean {
  const metadata = (error as { error?: { metadata?: { limit_source?: unknown } } })
    ?.error?.metadata;
  if (typeof metadata?.limit_source === 'string') return true;
  return /key limit exceeded|(credit|spend(ing)?|budget) limit/i.test(
    (error as { message?: string })?.message ?? '',
  );
}

/** Classifies an SDK/transport error by its structured facts. */
export function classifyProviderFailure(error: unknown): AIFailureCause {
  const err = (error ?? {}) as {
    status?: number;
    code?: string;
  };
  const status = httpStatusOf(err);
  const withStatus = (code: AIFailureCode): AIFailureCause =>
    status === undefined ? { code } : { code, status };

  if (isCreditsExhausted(err)) return withStatus('credits_exhausted');
  if (status === 403 && isSpendCap(err)) return withStatus('credits_exhausted');
  if (status === 401) return withStatus('credentials_rejected');
  if (status === 429) return withStatus('rate_limited');
  if (status === 408) return withStatus('provider_timeout');
  if (status !== undefined && status >= 500)
    return withStatus('provider_unavailable');
  if (status !== undefined && status >= 400)
    return withStatus('request_rejected');

  const facts = transportFactsOf(err);
  // First the timeout: it may come wrapped in a generic connection error.
  if (hasAny(facts, TIMEOUT_FACTS)) return { code: 'provider_timeout' };
  if (hasAny(facts, UNREACHABLE_FACTS)) return { code: 'provider_unreachable' };
  return withStatus('provider_error');
}

/** `target` with the cause of `error` attached (see {@link FAILURE_CAUSE}). */
export function withFailureCause<T extends object>(target: T, error: unknown): T {
  const cause = failureCauseOf(error) ?? classifyProviderFailure(error);
  return Object.assign(target, { [FAILURE_CAUSE]: cause });
}

/**
 * Safe cause of a failed response, chunk or exception, or `undefined` when it
 * is unknown. Order: attached cause, Vendix error code, transport code.
 */
export function failureCauseOf(value: unknown): AIFailureCause | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const attached = (value as { [FAILURE_CAUSE]?: AIFailureCause })[
    FAILURE_CAUSE
  ];
  if (attached) return attached;
  for (const candidate of [
    (value as { errorCode?: unknown }).errorCode,
    (value as { error_code?: unknown }).error_code,
  ])
    if (typeof candidate === 'string' && SAFE_CODE.test(candidate))
      return { code: candidate };
  return undefined;
}

/** `credentials_rejected:401` — what `ai_engine_logs.error_message` keeps. */
export function formatFailureCause(
  cause: AIFailureCause | undefined,
): string | undefined {
  if (!cause || !SAFE_CODE.test(cause.code)) return undefined;
  const status = httpStatusOf(cause);
  return status === undefined ? cause.code : `${cause.code}:${status}`;
}

/** The provider refuses every call until someone fixes the key or the balance. */
export function isProviderRefusal(code: string | undefined): boolean {
  return code === 'credentials_rejected' || code === 'credits_exhausted';
}

/** The provider is having trouble; the same call can work later. */
export function isTransientFailure(code: string | undefined): boolean {
  return (
    code === 'rate_limited' ||
    code === 'provider_timeout' ||
    code === 'provider_unreachable' ||
    code === 'provider_unavailable' ||
    // Vendix's own per-application limit: the window reopens by itself.
    code === 'AI_APP_004'
  );
}

/** The store's plan or quota said no: a business limit, never a failure. */
export function isPlanRefusal(code: string | undefined): boolean {
  return /^(SUBSCRIPTION_\d|AI_POOL_)/.test(code ?? '');
}
