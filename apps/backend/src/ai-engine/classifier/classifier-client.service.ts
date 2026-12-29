import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { RequestContextService } from '../../common/context/request-context.service';
import { AgentTraceService } from '../observability/agent-trace.service';
import { OnEvent } from '@nestjs/event-emitter';
import {
  AI_CONFIG_KEY_INCLUDE,
  AI_CONFIGURATIONS_RELOADED,
  checkAiBaseUrl,
  resolveConfigApiKey,
} from '../ai-config-security';
import type { ClassifierPayload } from '../../domains/store/imports/contracts/import-target-handler.types';
// Layer note: the platform client depends on the importer's payload builder on
// purpose. §3.4 rule 9 needs the identity registry (`isBuiltClassifierPayload`)
// to be the SAME module instance that built the payload; the builder, masker
// and normalizer never import `ai-engine`, so there is no cycle. Keep it so.
import {
  isBuiltClassifierPayload,
  isClassifierSafeText,
  serializeClassifierPayload,
} from '../../domains/store/imports/classify/payload-builder';

/**
 * Generic typed-choice classifier client (OpenRouter: Decisions API or chat
 * completions with strict JSON), parameterized by the `ai_engine_applications`
 * key it reads. One call can carry several questions: the Decisions API gets
 * the whole `questions` map and chat gets one strict JSON object keyed by
 * question id. Every answer is typed against its own criteria.
 *
 * It NEVER throws: every failure path — no row, inactive row, missing key,
 * invalid request, timeout, 4xx/5xx, invalid schema, refusal, call cap —
 * resolves to `unavailable` with a reason, per answer.
 *
 * Configuration lives in the engine, not in code (per application row):
 * - `is_active` is the switch; `config.model_id` the only source of the model
 *   (empty → `no_model`); `config.api_key_ref` the literal key, falling back
 *   to `AI_<PROVIDER>_API_KEY` (`resolveConfigApiKey`); `config.base_url`
 *   must be https on `CLASSIFIER_ALLOWED_HOSTS` (else `host_not_allowed`).
 *   Redirects are never followed.
 * - `metadata.adapter`: `auto` (default) | `decisions` | `chat`;
 *   `metadata.json_mode` (default true); `metadata.temperature` /
 *   `max_tokens` / `reasoning_effort` (chat only, only when valid);
 *   `metadata.criteria_version`; `metadata.min_confidence`.
 * - Timeouts: `timeout_ms` bounds one POST and `total_timeout_ms` one budget
 *   (one logical call, or several calls sharing a `ClassifierBudget`, e.g. a
 *   whole table). The profile says whether they are read from `retry_config`
 *   (Vex) or from `metadata` with `retry_config` as fallback (batch apps).
 * - `rate_limit.max_calls_per_turn`: HTTP POSTs per turn (request id) or per
 *   shared budget, counted per application.
 * - `retry_config.max_retries`: 0 or 1 transport retry (429/5xx/timeout/net).
 *
 * Usage: the `usage` block of every OpenRouter response (tokens and `cost`)
 * is summed per call and returned, so callers can meter the classifier.
 */

export const OPENROUTER_ORIGIN = 'https://openrouter.ai';
export const DECISIONS_PATH = '/api/alpha/decisions';
export const CHAT_COMPLETIONS_PATH = '/api/v1/chat/completions';
export const DECISIONS_ENDPOINT = `${OPENROUTER_ORIGIN}${DECISIONS_PATH}`;
export const CHAT_COMPLETIONS_ENDPOINT = `${OPENROUTER_ORIGIN}${CHAT_COMPLETIONS_PATH}`;

/**
 * Catalog `model_id` prefixes that speak the OpenRouter Decisions API
 * (`/api/alpha/decisions`). With `adapter: 'auto'` only these use it; every
 * other model goes through chat completions. To add a model family, append
 * its prefix here.
 */
export const DECISIONS_MODEL_PREFIXES: readonly string[] = ['typesafe/'];

/**
 * Hosts the classifier may send its key to. Its paths are OpenRouter's, so
 * only OpenRouter; widening this is a code change on purpose.
 */
export const CLASSIFIER_ALLOWED_HOSTS: readonly string[] = ['openrouter.ai'];

export function supportsDecisions(modelId: string): boolean {
  return DECISIONS_MODEL_PREFIXES.some((prefix) => modelId.startsWith(prefix));
}

/**
 * Choice every question may opt into (`allowUncertain`) so the classifier
 * can say «no estoy seguro» instead of forcing a pick. Choosing it means
 * confidence `< 0.5` (plan §2.3): the client caps it at
 * `UNCERTAIN_MAX_CONFIDENCE` before `min_confidence`, so no consumer has to
 * remember the rule.
 */
export const UNCERTAIN_CHOICE = 'uncertain';
/** Confidence reported for an `uncertain` answer (provisional, one place). */
export const UNCERTAIN_MAX_CONFIDENCE = 0.49;
export const UNCERTAIN_CRITERION =
  'No hay datos suficientes para decidir o más de una opción encaja igual de bien.';

/** Questions per call: bounds prompt size and the provider's question map. */
export const MAX_QUESTIONS_PER_CALL = 20;
/** Options per question (e.g. every field of a handler plus `ignorar`). */
export const MAX_CRITERIA_PER_QUESTION = 100;

export type ClassifierAdapterSetting = 'auto' | 'decisions' | 'chat';
export type ClassifierAdapter = 'decisions' | 'chat';

export type ClassifierDegradation =
  | 'not_configured'
  | 'inactive'
  | 'no_api_key'
  | 'host_not_allowed'
  | 'config_error'
  | 'no_model'
  | 'adapter_unsupported'
  | 'turn_cap'
  | 'timeout'
  | 'network_error'
  | 'http_error'
  | 'invalid_request'
  | 'invalid_response'
  | 'refusal'
  | 'low_confidence'
  | 'empty_input';

export type ClassifierVerdict<T extends string> =
  | {
      value: T;
      confidence: number | null;
      criteria_version: string;
      latency_ms: number;
    }
  | {
      value: 'unavailable';
      reason: ClassifierDegradation;
      criteria_version?: string;
      latency_ms: number;
    };

/** Minimal HTTP port: injectable so specs never touch the network. */
export interface ClassifierHttpResponse {
  status: number;
  json(): Promise<unknown>;
}
export type ClassifierHttpClient = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect: 'error';
  },
) => Promise<ClassifierHttpResponse>;
export const CLASSIFIER_HTTP = Symbol('CLASSIFIER_HTTP');

/** Timeout and cap defaults of one kind of caller; the row may override them. */
export interface ClassifierProfile {
  /** `ai_engine_applications.key` this client reads. */
  appKey: string;
  /** Upper-case prefix of span error codes (`<PREFIX>_<REASON>`). */
  errorCodePrefix: string;
  /** Where `timeout_ms` / `total_timeout_ms` are read from. */
  timeoutsFrom: 'retry_config' | 'metadata';
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  defaultTotalTimeoutMs: number;
  maxTotalTimeoutMs: number;
  defaultMaxCallsPerTurn: number;
}

/**
 * Defaults for batch classification (module, movement and columns of a
 * table): 3 s per call and 10 s per table, overridable in `metadata`.
 * Provisional (plan §2.3): change them here only.
 */
export const BATCH_CLASSIFIER_DEFAULTS: Omit<
  ClassifierProfile,
  'appKey' | 'errorCodePrefix'
> = {
  timeoutsFrom: 'metadata',
  defaultTimeoutMs: 3_000,
  maxTimeoutMs: 30_000,
  defaultTotalTimeoutMs: 10_000,
  maxTotalTimeoutMs: 60_000,
  defaultMaxCallsPerTurn: 10,
};

export interface ClassifierChoiceQuestion {
  instructions: string;
  /** Allowed values → what each one means. */
  criteria: Readonly<Record<string, string>>;
  /** Adds the `uncertain` option to this question's criteria. */
  allowUncertain?: boolean;
}

export type ClassifierQuestions = Readonly<
  Record<string, ClassifierChoiceQuestion>
>;

export interface ClassifierRequest<Q extends ClassifierQuestions> {
  /** Telemetry label of the call (never user content). */
  label: string;
  /** What is being classified: the only place for content. */
  state: string;
  /** Shared context for every question; optional. */
  instructions?: string;
  questions: Q;
}

export type ClassifierChoiceOf<Q> =
  | (Q extends { criteria: Readonly<Record<infer C, string>> }
      ? Extract<C, string>
      : string)
  | (Q extends { allowUncertain: true } ? typeof UNCERTAIN_CHOICE : never);

export type ClassifierAnswers<Q extends ClassifierQuestions> = {
  [K in keyof Q]: ClassifierVerdict<ClassifierChoiceOf<Q[K]>>;
};

/** Sum over every POST of the call; `null` when the provider never said. */
export interface ClassifierUsage {
  /** HTTP POSTs actually sent (retries and repair turns included). */
  requests: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  /** Provider total, else prompt + completion of that POST. */
  total_tokens: number | null;
  /**
   * Cost the provider REPORTED (OpenRouter `usage.cost`, credits ≈ USD).
   * A POST that timed out, failed (4xx/5xx) or came back without `usage`
   * may still be billed but is not in this sum: then `partial` is true and
   * caps should estimate from `requests`.
   */
  cost_usd: number | null;
  /** True when at least one of `requests` brought no usage. */
  partial: boolean;
}

export interface ClassifierBatchResult<Q extends ClassifierQuestions> {
  answers: ClassifierAnswers<Q>;
  /** Set when the whole call degraded: every answer carries this reason. */
  reason?: ClassifierDegradation;
  adapter?: ClassifierAdapter;
  model?: string;
  criteria_version?: string;
  usage: ClassifierUsage;
  latency_ms: number;
  /**
   * `askPayload` only (D14, §3.4 rule 10): `requested` when the body sent to
   * OpenRouter asked it not to retain data (`provider.data_collection:
   * 'deny'`), whatever the outcome of the call; `not_supported` when the
   * endpoint host is not OpenRouter, or OpenRouter answered 404 «no endpoints
   * found matching your data policy» and the same masked call was repeated
   * once without the field.
   * Best effort, never a gate. Absent on `ask`.
   */
  retention?: ClassifierRetention;
}

export type ClassifierRetention = 'requested' | 'not_supported';

/**
 * A K call of the importer: everything of `ClassifierRequest` except the
 * state, which is ONLY the masked `ClassifierPayload` (§3.4 rule 9).
 */
export type ClassifierPayloadRequest<Q extends ClassifierQuestions> = Omit<
  ClassifierRequest<Q>,
  'state'
>;

/** OpenRouter provider routing that asks not to retain the data (D14). */
export const NO_DATA_RETENTION_PROVIDER = Object.freeze({
  data_collection: 'deny',
} as const);

/** How one call goes on the wire (only `askPayload` changes it). */
interface WireOptions {
  /** Add `provider: { data_collection: 'deny' }` when the endpoint is OpenRouter. */
  denyDataCollection: boolean;
}

/**
 * Per-call state of the no-retention request: `deny` is what the next POST
 * sends; `dropped` records that OpenRouter refused the data policy (404) and
 * the call went on without it (best effort, §3.4 rule 10).
 */
interface RetentionPolicy {
  deny: boolean;
  dropped: boolean;
}

/** Apps of the universal importer (`import_*`): K only through `askPayload`. */
const IMPORT_APP_KEY_PREFIX = 'import_';

function isImportAppKey(appKey: unknown): boolean {
  return typeof appKey === 'string' && appKey.startsWith(IMPORT_APP_KEY_PREFIX);
}

/** The classifier endpoint is OpenRouter (by the resolved host, not by label). */
function isOpenRouterOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
  } catch {
    return false;
  }
}

const DEFAULT_WIRE: WireOptions = { denyDataCollection: false };

/**
 * §3.4 rule 9: every free text of a K request besides the payload must be
 * app copy that masking leaves untouched. Malformed shapes pass here and are
 * refused later by `normalizeQuestions` as before.
 */
function hasOnlySafeTexts(request: unknown): boolean {
  const req = record(request);
  if (!req) return true;
  const texts: string[] = [];
  if (typeof req.instructions === 'string') texts.push(req.instructions);
  const questions = record(req.questions);
  for (const [id, raw] of Object.entries(questions ?? {})) {
    texts.push(id);
    const q = record(raw);
    if (typeof q?.instructions === 'string') texts.push(q.instructions);
    for (const [choice, text] of Object.entries(record(q?.criteria) ?? {})) {
      texts.push(choice);
      if (typeof text === 'string') texts.push(text);
    }
  }
  return texts.every((text) => isClassifierSafeText(text));
}

/**
 * Shared deadline and POST counter for several calls (e.g. every question of
 * one table). Open it with `openBudget`; without one, each call gets its own
 * `total_timeout_ms` and counts against the request's turn.
 */
export interface ClassifierBudget {
  readonly appKey: string;
  readonly deadline: number;
  readonly turnKey: string;
}

export interface ClassifierAskOptions {
  budget?: ClassifierBudget;
}

interface ChatParams {
  temperature?: number;
  max_tokens?: number;
  reasoning?: { effort: string };
}

interface ClassifierSettings {
  adapter: ClassifierAdapter;
  endpoint: string;
  model: string;
  chatParams: ChatParams;
  jsonMode: boolean;
  apiKey: string;
  timeoutMs: number;
  totalTimeoutMs: number;
  maxRetries: 0 | 1;
  maxCallsPerTurn: number;
  criteriaVersion: string;
  minConfidence: number;
  /**
   * The resolved endpoint host is OpenRouter. Decided by where the body goes,
   * never by the row's provider label: today `CLASSIFIER_ALLOWED_HOSTS` only
   * admits openrouter.ai, so this is true unless that list is widened.
   */
  openRouter: boolean;
}

type Resolved =
  | { ok: true; settings: ClassifierSettings }
  | {
      ok: false;
      reason: ClassifierDegradation;
      adapter?: ClassifierAdapter;
      model?: string;
    };

/** Normalized question as sent (uncertain added, order kept). */
interface WireQuestion {
  id: string;
  instructions: string;
  criteria: Record<string, string>;
}

type PerQuestion =
  | { ok: true; value: string; confidence: number | null }
  | { ok: false; reason: ClassifierDegradation };

/** Adapter outcome before the shared confidence gate. */
type AdapterOutcome =
  | { ok: true; answers: Record<string, PerQuestion> }
  | { ok: false; reason: ClassifierDegradation };

interface UsageAcc {
  requests: number;
  /** POSTs whose body carried a usage object. */
  reported: number;
  prompt: number | null;
  completion: number | null;
  total: number | null;
  cost: number | null;
}

interface CallBudget {
  deadline: number;
  turnKey: string;
  usage: UsageAcc;
}

type AttemptResult =
  | { ok: true; body: unknown }
  | {
      ok: false;
      reason: ClassifierDegradation;
      retryable: boolean;
      status?: number;
      /** 404 whose error says no endpoint matches the data policy (D14). */
      dataPolicyRejected?: boolean;
    };

/**
 * OpenRouter's 404 when no provider endpoint accepts `data_collection: 'deny'`
 * («No endpoints found matching your data policy»). Any other 404 (unknown
 * model, wrong path) is a plain HTTP error: no second POST.
 */
const DATA_POLICY_404 = /data[\s_-]*(policy|collection)/i;

/** Reads only the error message of a 404 body; never logged nor returned. */
async function isDataPolicy404(res: ClassifierHttpResponse): Promise<boolean> {
  try {
    const body = record(await res.json());
    const error = record(body?.error);
    const message = typeof error?.message === 'string' ? error.message : '';
    return DATA_POLICY_404.test(message.slice(0, 500));
  } catch {
    return false;
  }
}

const MIN_TIMEOUT_MS = 100;
const MAX_JSON_MODE_REJECTIONS = 100;
const DEFAULT_CRITERIA_VERSION = 'v1';
const DEFAULT_MIN_CONFIDENCE = 0;
const SETTINGS_TTL_MS = 30_000;
const TURN_COUNTER_TTL_MS = 10 * 60_000;
const MAX_TRACKED_TURNS = 1_000;
const MAX_RAW_ANSWER_CHARS = 500;
const QUESTION_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const CHOICE_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;
const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** `null`/`undefined`/blank are "not set" (default), never 0. */
function numberOrNaN(value: unknown): number {
  if (value === null || value === undefined) return NaN;
  if (typeof value === 'string' && !value.trim()) return NaN;
  return Number(value);
}

function boundedMs(raw: unknown, fallback: number, max: number): number {
  const n = numberOrNaN(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(MIN_TIMEOUT_MS, n)) : fallback;
}

function own(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Only the chat params present and valid in metadata; never defaults. */
function chatParamsFrom(meta: Record<string, unknown>): ChatParams {
  const params: ChatParams = {};
  const temperature = meta.temperature;
  if (
    typeof temperature === 'number' &&
    Number.isFinite(temperature) &&
    temperature >= 0 &&
    temperature <= 2
  )
    params.temperature = temperature;
  const maxTokens = meta.max_tokens;
  if (
    typeof maxTokens === 'number' &&
    Number.isInteger(maxTokens) &&
    maxTokens > 0 &&
    maxTokens <= 32_000
  )
    params.max_tokens = maxTokens;
  const effort = meta.reasoning_effort;
  if (typeof effort === 'string' && REASONING_EFFORTS.has(effort))
    params.reasoning = { effort };
  return params;
}

/** Non-negative finite number, else `null`. */
function usageNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function addUsage(acc: UsageAcc, body: unknown): void {
  const usage = record(record(body)?.usage);
  if (!usage) return;
  acc.reported += 1;
  const sum = (prev: number | null, next: number | null) =>
    next === null ? prev : (prev ?? 0) + next;
  const prompt = usageNumber(usage.prompt_tokens ?? usage.input_tokens);
  const completion = usageNumber(usage.completion_tokens ?? usage.output_tokens);
  acc.prompt = sum(acc.prompt, prompt);
  acc.completion = sum(acc.completion, completion);
  acc.total = sum(
    acc.total,
    usageNumber(usage.total_tokens) ??
      (prompt !== null && completion !== null ? prompt + completion : null),
  );
  acc.cost = sum(acc.cost, usageNumber(usage.cost));
}

/**
 * Validates the request shape before any I/O. Returns the questions as they
 * go on the wire, or `null` when the request is malformed.
 */
function normalizeQuestions(questions: ClassifierQuestions): WireQuestion[] | null {
  const q = record(questions);
  if (!q) return null;
  const ids = Object.keys(q);
  if (ids.length === 0 || ids.length > MAX_QUESTIONS_PER_CALL) return null;
  const out: WireQuestion[] = [];
  for (const id of ids) {
    if (!QUESTION_ID_PATTERN.test(id)) return null;
    const question = record(q[id]);
    const criteria = record(question?.criteria);
    if (!question || !criteria || typeof question.instructions !== 'string')
      return null;
    const wire: Record<string, string> = {};
    for (const [choice, text] of Object.entries(criteria)) {
      if (!CHOICE_PATTERN.test(choice) || typeof text !== 'string' || !text.trim())
        return null;
      wire[choice] = text;
    }
    if (question.allowUncertain === true && !own(wire, UNCERTAIN_CHOICE))
      wire[UNCERTAIN_CHOICE] = UNCERTAIN_CRITERION;
    const count = Object.keys(wire).length;
    if (count === 0 || count > MAX_CRITERIA_PER_QUESTION) return null;
    out.push({ id, instructions: question.instructions, criteria: wire });
  }
  return out;
}

type ChatParse =
  | { kind: 'refusal' }
  | { kind: 'invalid'; raw: string }
  | { kind: 'parsed'; raw: string; values: Record<string, string> };

/**
 * Validates a chat completion against the questions: one JSON object whose
 * keys are only question ids, each value one of that question's criteria.
 * Any unknown key or non-object makes the whole answer invalid. Missing or
 * invalid values are simply absent from `values`. Tolerates a ```json fence.
 */
function parseChatAnswer(body: unknown, questions: WireQuestion[]): ChatParse {
  const choices = record(body)?.choices;
  const first = Array.isArray(choices) ? record(choices[0]) : null;
  const message = record(first?.message);
  if (
    (typeof message?.refusal === 'string' && message.refusal.trim()) ||
    first?.finish_reason === 'content_filter'
  )
    return { kind: 'refusal' };
  const content = typeof message?.content === 'string' ? message.content : '';
  const raw = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', raw: content };
  }
  const obj = record(parsed);
  if (!obj) return { kind: 'invalid', raw: content };
  const byId = new Map(questions.map((q) => [q.id, q]));
  if (Object.keys(obj).some((key) => !byId.has(key)))
    return { kind: 'invalid', raw: content };
  const values: Record<string, string> = {};
  for (const q of questions) {
    const value = obj[q.id];
    if (typeof value === 'string' && own(q.criteria, value)) values[q.id] = value;
  }
  return { kind: 'parsed', raw: content, values };
}

@Injectable()
export class ClassifierClientService {
  private readonly logger = new Logger(ClassifierClientService.name);
  private readonly cached = new Map<string, { value: Resolved; expiresAt: number }>();
  /** Avoids caching a read that started before the last reload. */
  private configRevision = 0;
  private readonly turnCalls = new Map<string, { count: number; at: number }>();
  /** Models that answered 400 to `response_format`: resend never paid twice. */
  private readonly jsonModeRejected = new Set<string>();
  private readonly http: ClassifierHttpClient;

  constructor(
    private readonly prisma: GlobalPrismaService,
    @Optional() private readonly trace?: AgentTraceService,
    @Optional() @Inject(CLASSIFIER_HTTP) http?: ClassifierHttpClient,
  ) {
    this.http =
      http ??
      ((url, init) =>
        fetch(url, init).then((res) => ({
          status: res.status,
          json: () => res.json() as Promise<unknown>,
        })));
  }

  /** A model or a saved key changed (here or in another process). */
  @OnEvent(AI_CONFIGURATIONS_RELOADED)
  onConfigurationsReloaded(): void {
    this.configRevision += 1;
    this.invalidate();
  }

  /** Drop the cached application(s) so the next call re-reads the row. */
  invalidate(appKey?: string): void {
    if (appKey === undefined) this.cached.clear();
    else this.cached.delete(appKey);
  }

  /**
   * Opens a budget shared by several calls: one deadline of
   * `total_timeout_ms` (e.g. 10 s per table) and one POST counter.
   */
  async openBudget(profile: ClassifierProfile): Promise<ClassifierBudget> {
    let total = profile.defaultTotalTimeoutMs;
    try {
      const resolved = await this.resolve(profile);
      if (resolved.ok) total = resolved.settings.totalTimeoutMs;
    } catch {
      // resolve() never throws; the default keeps the budget bounded anyway.
    }
    return {
      appKey: profile.appKey,
      deadline: Date.now() + total,
      turnKey: randomUUID(),
    };
  }

  /**
   * Asks every question in one call. Never throws. Refuses the importer's
   * apps (`import_*`) as `invalid_request` without I/O: their K takes only a
   * masked `ClassifierPayload`, through `askPayload` (§3.4 rule 9).
   */
  async ask<Q extends ClassifierQuestions>(
    profile: ClassifierProfile,
    request: ClassifierRequest<Q>,
    options: ClassifierAskOptions = {},
  ): Promise<ClassifierBatchResult<Q>> {
    if (isImportAppKey(profile?.appKey)) return this.refuse(profile, request);
    return this.run(profile, request, options, DEFAULT_WIRE);
  }

  /** `invalid_request` without any I/O (rule 9 guards). */
  private refuse<Q extends ClassifierQuestions>(
    profile: ClassifierProfile,
    request: ClassifierRequest<Q>,
  ): ClassifierBatchResult<Q> {
    const started = Date.now();
    const span = this.safeStartSpan(request?.label);
    const empty: UsageAcc = {
      requests: 0,
      reported: 0,
      prompt: null,
      completion: null,
      total: null,
      cost: null,
    };
    const refused = this.degraded(request, 'invalid_request', started, empty);
    this.observe(profile, request?.label, refused, span);
    return refused;
  }

  /**
   * K of the universal importer (§3.4 rules 9 and 10): the state is ONLY a
   * masked `ClassifierPayload` produced by `buildClassifierPayload` (a copy,
   * a cast or a hand-built object is refused as `invalid_request` without
   * any I/O), serialized exactly as `serializeClassifierPayload`. When the
   * configured provider is OpenRouter the body asks it not to retain the
   * data (`provider: { data_collection: 'deny' }`); otherwise the call goes
   * the same, masked, without that field (`retention: 'not_supported'`),
   * never degraded for that reason. Never throws.
   *
   * The app texts of the request (`instructions`, every question's
   * `instructions`, criteria keys and descriptions) are static app copy:
   * one that masking would change (a header, a cell value, an e-mail, a
   * name) or that carries `#` refuses the call as `invalid_request` without
   * I/O, so no free text reaches K outside the payload (rule 9).
   *
   * Identity, not shape: a payload re-read from
   * `import_tables.classifier_payload` (job retry) is refused too; rebuild it
   * with `buildClassifierPayload` (deterministic, same bytes and hash).
   */
  async askPayload<Q extends ClassifierQuestions>(
    profile: ClassifierProfile,
    payload: ClassifierPayload,
    request: ClassifierPayloadRequest<Q>,
    options: ClassifierAskOptions = {},
  ): Promise<ClassifierBatchResult<Q>> {
    if (
      !isBuiltClassifierPayload(payload) ||
      !hasOnlySafeTexts(request) ||
      // Question ids travel inside the payload as written: app copy only.
      !payload.questions.every((q) => isClassifierSafeText(q.id))
    )
      return this.refuse(profile, request as ClassifierRequest<Q>);
    let state: string;
    try {
      state = serializeClassifierPayload(payload);
    } catch {
      state = '';
    }
    return this.run(
      profile,
      { ...request, state } as ClassifierRequest<Q>,
      options,
      { denyDataCollection: true },
    );
  }

  private async run<Q extends ClassifierQuestions>(
    profile: ClassifierProfile,
    request: ClassifierRequest<Q>,
    options: ClassifierAskOptions,
    wire: WireOptions,
  ): Promise<ClassifierBatchResult<Q>> {
    const started = Date.now();
    const span = this.safeStartSpan(request?.label);
    const usage: UsageAcc = {
      requests: 0,
      reported: 0,
      prompt: null,
      completion: null,
      total: null,
      cost: null,
    };
    let result: ClassifierBatchResult<Q>;
    try {
      result = await this.classify(profile, request, options, started, usage, wire);
    } catch {
      // Defensive: classify() already maps every failure; nothing escapes.
      result = this.degraded(request, 'config_error', started, usage);
    }
    this.observe(profile, request?.label, result, span);
    return result;
  }

  private degraded<Q extends ClassifierQuestions>(
    request: ClassifierRequest<Q> | undefined,
    reason: ClassifierDegradation,
    started: number,
    usage: UsageAcc,
    extra: Partial<ClassifierBatchResult<Q>> = {},
  ): ClassifierBatchResult<Q> {
    const latency_ms = Date.now() - started;
    const answers: Record<string, ClassifierVerdict<string>> = {};
    const ids = record(request?.questions) ? Object.keys(request!.questions) : [];
    for (const id of ids)
      answers[id] = {
        value: 'unavailable',
        reason,
        criteria_version: extra.criteria_version,
        latency_ms,
      };
    return {
      ...extra,
      answers: answers as ClassifierAnswers<Q>,
      reason,
      usage: this.usageOut(usage),
      latency_ms,
    };
  }

  private usageOut(acc: UsageAcc): ClassifierUsage {
    return {
      requests: acc.requests,
      prompt_tokens: acc.prompt,
      completion_tokens: acc.completion,
      total_tokens: acc.total,
      cost_usd: acc.cost,
      partial: acc.reported < acc.requests,
    };
  }

  private async classify<Q extends ClassifierQuestions>(
    profile: ClassifierProfile,
    request: ClassifierRequest<Q>,
    options: ClassifierAskOptions,
    started: number,
    usage: UsageAcc,
    wire: WireOptions,
  ): Promise<ClassifierBatchResult<Q>> {
    const questions = request ? normalizeQuestions(request.questions) : null;
    if (!questions || typeof request.state !== 'string')
      return this.degraded(request, 'invalid_request', started, usage);
    if (options.budget && options.budget.appKey !== profile.appKey)
      return this.degraded(request, 'invalid_request', started, usage);

    const resolved = await this.resolve(profile);
    if (!resolved.ok)
      return this.degraded(request, resolved.reason, started, usage, {
        adapter: resolved.adapter,
        model: resolved.model,
      });
    const s = resolved.settings;
    const extra: Partial<ClassifierBatchResult<Q>> = {
      adapter: s.adapter,
      model: s.model,
      criteria_version: s.criteriaVersion,
      ...(wire.denyDataCollection
        ? { retention: s.openRouter ? 'requested' : 'not_supported' }
        : {}),
    };
    const policy: RetentionPolicy = {
      deny: wire.denyDataCollection && s.openRouter,
      dropped: false,
    };
    if (!request.state.trim())
      return this.degraded(request, 'empty_input', started, usage, extra);

    // Without a request id the call is its own turn: still bounded by the
    // POST cap and the total deadline.
    const budget: CallBudget = {
      deadline: options.budget?.deadline ?? started + s.totalTimeoutMs,
      turnKey: `${profile.appKey}:${
        options.budget?.turnKey ?? RequestContextService.getRequestId() ?? randomUUID()
      }`,
      usage,
    };
    const outcome =
      s.adapter === 'decisions'
        ? await this.viaDecisions(request, questions, s, budget, policy)
        : await this.viaChat(request, questions, s, budget, policy);
    if (policy.dropped) extra.retention = 'not_supported';
    if (!outcome.ok)
      return this.degraded(request, outcome.reason, started, usage, extra);

    const latency_ms = Date.now() - started;
    const answers: Record<string, ClassifierVerdict<string>> = {};
    for (const q of questions) {
      const answer = outcome.answers[q.id] ?? {
        ok: false,
        reason: 'invalid_response' as const,
      };
      if (!answer.ok) {
        answers[q.id] = {
          value: 'unavailable',
          reason: answer.reason,
          criteria_version: s.criteriaVersion,
          latency_ms,
        };
        continue;
      }
      // `uncertain` means confidence < 0.5 whatever the provider said.
      const confidence =
        answer.value === UNCERTAIN_CHOICE
          ? Math.min(answer.confidence ?? UNCERTAIN_MAX_CONFIDENCE, UNCERTAIN_MAX_CONFIDENCE)
          : answer.confidence;
      if (
        s.minConfidence > 0 &&
        (confidence === null || confidence < s.minConfidence)
      ) {
        answers[q.id] = {
          value: 'unavailable',
          reason: 'low_confidence',
          criteria_version: s.criteriaVersion,
          latency_ms,
        };
      } else {
        answers[q.id] = {
          value: answer.value,
          confidence,
          criteria_version: s.criteriaVersion,
          latency_ms,
        };
      }
    }
    return {
      ...extra,
      answers: answers as ClassifierAnswers<Q>,
      usage: this.usageOut(usage),
      latency_ms,
    };
  }

  /** Transport call with the single retry for 429/5xx/timeout/network. */
  private async send(
    s: ClassifierSettings,
    body: string,
    budget: CallBudget,
  ): Promise<AttemptResult> {
    let attempt = await this.post(s, body, budget);
    if (!attempt.ok && attempt.retryable && s.maxRetries > 0)
      attempt = await this.post(s, body, budget);
    return attempt;
  }

  private questionInstructions(
    request: ClassifierRequest<ClassifierQuestions>,
    q: WireQuestion,
    s: ClassifierSettings,
  ): string {
    const shared = request.instructions?.trim();
    const own = `${q.instructions} (criterios ${s.criteriaVersion})`;
    return shared ? `${shared}\n${own}` : own;
  }

  /** Decisions API: typed `choice` questions, answers keyed by question id. */
  private async viaDecisions(
    request: ClassifierRequest<ClassifierQuestions>,
    questions: WireQuestion[],
    s: ClassifierSettings,
    budget: CallBudget,
    policy: RetentionPolicy,
  ): Promise<AdapterOutcome> {
    const map: Record<string, unknown> = {};
    for (const q of questions)
      map[q.id] = {
        type: 'choice',
        instructions: this.questionInstructions(request, q, s),
        criteria: q.criteria,
      };
    const body = (deny: boolean) =>
      JSON.stringify({
        model: s.model,
        state: request.state,
        questions: map,
        ...(deny ? { provider: NO_DATA_RETENTION_PROVIDER } : {}),
      });
    const attempt = await this.sendWithPolicy(s, body, budget, policy);
    if (!attempt.ok) return { ok: false, reason: attempt.reason };

    const raw = record(record(attempt.body)?.answers);
    if (!raw) return { ok: false, reason: 'invalid_response' };
    const answers: Record<string, PerQuestion> = {};
    for (const q of questions) {
      const answer = record(raw[q.id]);
      if (!answer) {
        answers[q.id] = { ok: false, reason: 'invalid_response' };
        continue;
      }
      if (answer.type === 'refusal') {
        answers[q.id] = { ok: false, reason: 'refusal' };
        continue;
      }
      const choice = answer.choice;
      if (answer.type !== 'choice' || typeof choice !== 'string' || !own(q.criteria, choice)) {
        answers[q.id] = { ok: false, reason: 'invalid_response' };
        continue;
      }
      const confidence =
        typeof answer.confidence === 'number' && Number.isFinite(answer.confidence)
          ? answer.confidence
          : null;
      answers[q.id] = { ok: true, value: choice, confidence };
    }
    // One question (Vex): a missing answer is the whole response being invalid.
    if (questions.length === 1) {
      const only = answers[questions[0].id];
      if (!only.ok) return { ok: false, reason: only.reason };
    }
    return { ok: true, answers };
  }

  /**
   * Chat completions, for any OpenRouter model: the same state and criteria
   * as a message demanding strict JSON keyed by question id, validated
   * against each question's allowed values. One repair turn when some answer
   * does not validate; answers valid in either turn are kept, the rest are
   * `invalid_response`. Confidence is always `null` (no self-reported score).
   */
  private async viaChat(
    request: ClassifierRequest<ClassifierQuestions>,
    questions: WireQuestion[],
    s: ClassifierSettings,
    budget: CallBudget,
    policy: RetentionPolicy,
  ): Promise<AdapterOutcome> {
    const shape = `{${questions
      .map((q) => `"${q.id}": "<${Object.keys(q.criteria).join(' | ')}>"`)
      .join(', ')}}`;
    const allowedFor = (q: WireQuestion) =>
      Object.entries(q.criteria)
        .map(([value, text]) => `- "${value}": ${text}`)
        .join('\n');
    // Contract: one question and no shared `instructions` → Vex's historical
    // prompt (the question's instructions are the header). Any caller that
    // wants the multi-question layout for a single question passes
    // `instructions`.
    const single = questions.length === 1 && !request.instructions?.trim();
    const sections = single
      ? [
          // Vex's exact wording: one question, its instructions as the header.
          `${questions[0].instructions} (criterios ${s.criteriaVersion})`,
          `Valores permitidos para "${questions[0].id}":\n${allowedFor(questions[0])}`,
        ]
      : [
          `${request.instructions?.trim() || 'Responde cada pregunta sobre el estado que da la persona.'} (criterios ${s.criteriaVersion})`,
          ...questions.map(
            (q) =>
              `Pregunta "${q.id}": ${q.instructions}\nValores permitidos para "${q.id}":\n${allowedFor(q)}`,
          ),
        ];
    const messages: Array<{ role: string; content: string }> = [
      {
        role: 'system',
        content: [
          ...sections,
          `Responde SOLO con un objeto JSON válido, sin texto adicional ni bloques de código, con exactamente esta forma: ${shape}`,
        ].join('\n\n'),
      },
      { role: 'user', content: request.state },
    ];

    const found: Record<string, string> = {};
    for (let turn = 0; turn < 2; turn++) {
      const attempt = await this.sendChat(s, messages, budget, policy);
      if (!attempt.ok) return { ok: false, reason: attempt.reason };
      const parsed = parseChatAnswer(attempt.body, questions);
      if (parsed.kind === 'refusal') return { ok: false, reason: 'refusal' };
      if (parsed.kind === 'parsed') Object.assign(found, parsed.values);
      if (questions.every((q) => own(found, q.id))) break;
      if (turn === 0) {
        messages.push(
          { role: 'assistant', content: parsed.raw.slice(0, MAX_RAW_ANSWER_CHARS) },
          {
            role: 'user',
            content: `Tu respuesta no es válida. Responde SOLO con JSON con exactamente esta forma: ${shape}`,
          },
        );
      }
    }
    if (!questions.some((q) => own(found, q.id)))
      return { ok: false, reason: 'invalid_response' };
    const answers: Record<string, PerQuestion> = {};
    for (const q of questions)
      answers[q.id] = own(found, q.id)
        ? { ok: true, value: found[q.id], confidence: null }
        : { ok: false, reason: 'invalid_response' };
    return { ok: true, answers };
  }

  /**
   * Sends `response_format: json_object` when `json_mode` is on; if the
   * provider rejects the request with 400, retries once without it (the
   * message already demands JSON) and remembers the model, so later calls
   * skip the doomed first POST.
   */
  private async sendChat(
    s: ClassifierSettings,
    messages: Array<{ role: string; content: string }>,
    budget: CallBudget,
    policy: RetentionPolicy = { deny: false, dropped: false },
  ): Promise<AttemptResult> {
    const payload = (json: boolean) => (deny: boolean) =>
      JSON.stringify({
        model: s.model,
        messages,
        ...s.chatParams,
        ...(json ? { response_format: { type: 'json_object' } } : {}),
        ...(deny ? { provider: NO_DATA_RETENTION_PROVIDER } : {}),
      });
    const json = s.jsonMode && !this.jsonModeRejected.has(s.model);
    const attempt = await this.sendWithPolicy(s, payload(json), budget, policy);
    if (!attempt.ok && json && attempt.status === 400) {
      if (this.jsonModeRejected.size >= MAX_JSON_MODE_REJECTIONS)
        this.jsonModeRejected.clear();
      this.jsonModeRejected.add(s.model);
      return this.sendWithPolicy(s, payload(false), budget, policy);
    }
    return attempt;
  }

  /**
   * Best-effort no retention (§3.4 rule 10, never a gate): when OpenRouter
   * answers 404 «no endpoints found matching your data policy» to a body that
   * asks `data_collection: 'deny'`, the same masked body is sent once more
   * without the field and the policy stays dropped for the rest of the call.
   * Without `deny` this is exactly `send`.
   */
  private async sendWithPolicy(
    s: ClassifierSettings,
    body: (deny: boolean) => string,
    budget: CallBudget,
    policy: RetentionPolicy,
  ): Promise<AttemptResult> {
    const attempt = await this.send(s, body(policy.deny), budget);
    if (!attempt.ok && policy.deny && attempt.dataPolicyRejected) {
      policy.deny = false;
      policy.dropped = true;
      return this.send(s, body(false), budget);
    }
    return attempt;
  }

  /**
   * One HTTP POST. Spends one slot of the turn cap before sending and never
   * outlives the budget's deadline: its timer is the smaller of `timeout_ms`
   * and the time left. Successful bodies feed the usage accumulator.
   */
  private async post(
    s: ClassifierSettings,
    body: string,
    budget: CallBudget,
  ): Promise<AttemptResult> {
    const remaining = budget.deadline - Date.now();
    if (remaining <= 0) return { ok: false, reason: 'timeout', retryable: false };
    if (!this.takeTurnSlot(budget.turnKey, s.maxCallsPerTurn))
      return { ok: false, reason: 'turn_cap', retryable: false };
    budget.usage.requests += 1;
    const controller = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<AttemptResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve({ ok: false, reason: 'timeout', retryable: true });
      }, Math.min(s.timeoutMs, remaining));
    });
    const call = (async (): Promise<AttemptResult> => {
      let res: ClassifierHttpResponse;
      try {
        res = await this.http(s.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s.apiKey}`,
            'Content-Type': 'application/json',
          },
          body,
          signal: controller.signal,
          redirect: 'error',
        });
      } catch {
        return timedOut
          ? { ok: false, reason: 'timeout', retryable: true }
          : { ok: false, reason: 'network_error', retryable: true };
      }
      if (res.status < 200 || res.status >= 300) {
        return {
          ok: false,
          reason: 'http_error',
          status: res.status,
          retryable: res.status === 429 || res.status >= 500,
          ...(res.status === 404 && (await isDataPolicy404(res))
            ? { dataPolicyRejected: true }
            : {}),
        };
      }
      try {
        const parsed = await res.json();
        if (!timedOut) addUsage(budget.usage, parsed);
        return { ok: true, body: parsed };
      } catch {
        return timedOut
          ? { ok: false, reason: 'timeout', retryable: true }
          : { ok: false, reason: 'invalid_response', retryable: false };
      }
    })();
    try {
      return await Promise.race([call, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async resolve(profile: ClassifierProfile): Promise<Resolved> {
    const now = Date.now();
    const hit = this.cached.get(profile.appKey);
    if (hit && hit.expiresAt > now) return hit.value;
    const revision = this.configRevision;
    let value: Resolved;
    try {
      value = await this.load(profile);
    } catch {
      value = { ok: false, reason: 'config_error' };
    }
    if (revision === this.configRevision)
      this.cached.set(profile.appKey, { value, expiresAt: now + SETTINGS_TTL_MS });
    return value;
  }

  private async load(profile: ClassifierProfile): Promise<Resolved> {
    if (!profile?.appKey) return { ok: false, reason: 'config_error' };
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key: profile.appKey },
      include: { config: { include: AI_CONFIG_KEY_INCLUDE } },
    });
    if (!app) return { ok: false, reason: 'not_configured' };
    if (!app.is_active) return { ok: false, reason: 'inactive' };
    const config = app.config;
    if (!config) return { ok: false, reason: 'not_configured' };
    if (!config.is_active) return { ok: false, reason: 'inactive' };
    const model = config.model_id?.trim() ?? '';
    if (!model) return { ok: false, reason: 'no_model' };

    const meta = record(app.metadata) ?? {};
    const adapterSetting = meta.adapter ?? 'auto';
    let adapter: ClassifierAdapter;
    if (adapterSetting === 'auto')
      adapter = supportsDecisions(model) ? 'decisions' : 'chat';
    else if (adapterSetting === 'chat') adapter = 'chat';
    else if (adapterSetting === 'decisions') {
      // Forced Decisions on a model that does not speak it: fail closed,
      // never guess a fallback the admin did not ask for.
      if (!supportsDecisions(model))
        return { ok: false, reason: 'adapter_unsupported', adapter: 'decisions', model };
      adapter = 'decisions';
    } else return { ok: false, reason: 'config_error', model };

    // Same semantics as the engine: saved key, literal key, then
    // AI_<PROVIDER>_API_KEY. Never an environment variable named by the row.
    const apiKey = resolveConfigApiKey(
      config,
      (name) => process.env[name],
      config.base_url?.trim() || OPENROUTER_ORIGIN,
    ).trim();
    if (!apiKey) return { ok: false, reason: 'no_api_key', adapter, model };

    let origin = OPENROUTER_ORIGIN;
    const baseUrl = config.base_url?.trim();
    if (baseUrl) {
      const check = checkAiBaseUrl(baseUrl, CLASSIFIER_ALLOWED_HOSTS);
      if (!check.ok) return { ok: false, reason: 'host_not_allowed', adapter, model };
      origin = check.url.origin;
    }

    const retry = record(app.retry_config) ?? {};
    const rate = record(app.rate_limit) ?? {};
    const timeoutValue = (key: 'timeout_ms' | 'total_timeout_ms') =>
      profile.timeoutsFrom === 'metadata' &&
      Number.isFinite(numberOrNaN(meta[key]))
        ? meta[key]
        : retry[key];
    const timeoutMs = boundedMs(
      timeoutValue('timeout_ms'),
      profile.defaultTimeoutMs,
      profile.maxTimeoutMs,
    );
    const totalTimeoutMs = boundedMs(
      timeoutValue('total_timeout_ms'),
      profile.defaultTotalTimeoutMs,
      profile.maxTotalTimeoutMs,
    );
    const capRaw = numberOrNaN(rate.max_calls_per_turn);
    const maxCallsPerTurn =
      Number.isInteger(capRaw) && capRaw >= 0 ? capRaw : profile.defaultMaxCallsPerTurn;
    const minRaw = numberOrNaN(meta.min_confidence);
    const minConfidence =
      Number.isFinite(minRaw) && minRaw >= 0 && minRaw <= 1
        ? minRaw
        : DEFAULT_MIN_CONFIDENCE;
    const version =
      typeof meta.criteria_version === 'string' &&
      /^[\w.-]{1,20}$/.test(meta.criteria_version)
        ? meta.criteria_version
        : DEFAULT_CRITERIA_VERSION;
    return {
      ok: true,
      settings: {
        adapter,
        endpoint: `${origin}${adapter === 'decisions' ? DECISIONS_PATH : CHAT_COMPLETIONS_PATH}`,
        model,
        // Decisions ignores sampling params: it has its own typed contract.
        chatParams: adapter === 'chat' ? chatParamsFrom(meta) : {},
        jsonMode: meta.json_mode !== false,
        apiKey,
        timeoutMs,
        totalTimeoutMs,
        maxRetries: numberOrNaN(retry.max_retries) === 0 ? 0 : 1,
        maxCallsPerTurn,
        criteriaVersion: version,
        minConfidence,
        openRouter: isOpenRouterOrigin(origin),
      },
    };
  }

  /**
   * One turn = one request (`X-Request-Id`) or one shared budget, per
   * application; one slot = one HTTP POST. When too many turns are tracked,
   * expired ones go first and then the oldest, never every live counter.
   */
  private takeTurnSlot(key: string, max: number): boolean {
    const now = Date.now();
    if (this.turnCalls.size > MAX_TRACKED_TURNS) {
      for (const [tracked, entry] of this.turnCalls)
        if (now - entry.at > TURN_COUNTER_TTL_MS) this.turnCalls.delete(tracked);
      for (const tracked of this.turnCalls.keys()) {
        if (this.turnCalls.size <= MAX_TRACKED_TURNS) break;
        this.turnCalls.delete(tracked);
      }
    }
    const entry = this.turnCalls.get(key) ?? { count: 0, at: now };
    if (entry.count >= max) return false;
    entry.count += 1;
    entry.at = now;
    this.turnCalls.set(key, entry);
    return true;
  }

  private safeStartSpan(label: unknown) {
    try {
      return this.trace?.startSpan('verifier', {
        classifier_question: typeof label === 'string' ? label : undefined,
      });
    } catch {
      return undefined;
    }
  }

  /**
   * Latency, result, degradation reason and token usage only: no text, no
   * identities. With one question the span carries its verdict (Vex's span,
   * unchanged). With several it carries answered/unavailable counts and is
   * an error when no question got an answer (reason: the whole-call one, or
   * the per-question one when every question shares it).
   */
  private observe(
    profile: ClassifierProfile,
    label: unknown,
    result: ClassifierBatchResult<ClassifierQuestions>,
    span: ReturnType<ClassifierClientService['safeStartSpan']>,
  ): void {
    const verdicts = Object.values(result.answers ?? {});
    const single = verdicts.length === 1 ? verdicts[0] : undefined;
    const reasons = [
      ...new Set(verdicts.flatMap((v) => ('reason' in v ? [v.reason] : []))),
    ];
    const unavailable = verdicts.filter((v) => v.value === 'unavailable').length;
    const multi = verdicts.length > 1;
    const reason =
      result.reason ??
      (single && 'reason' in single ? single.reason : undefined) ??
      (multi && unavailable === verdicts.length && reasons.length === 1
        ? reasons[0]
        : undefined);
    const verdict = single?.value ?? (result.reason ? 'unavailable' : undefined);
    const degraded =
      result.reason !== undefined ||
      verdict === 'unavailable' ||
      (multi && unavailable === verdicts.length);
    const prefix = profile?.errorCodePrefix || 'CLASSIFIER';
    const question = typeof label === 'string' ? label : '-';
    const u = result.usage;
    const usageKnown = u && (u.prompt_tokens !== null || u.completion_tokens !== null);
    try {
      this.trace?.endSpan(span, {
        status: degraded ? 'error' : 'ok',
        error_code: reason ? `${prefix}_${reason.toUpperCase()}` : undefined,
        duration_ms: result.latency_ms,
        attributes: {
          classifier_question: question,
          ...(verdict ? { classifier_verdict: verdict } : {}),
          ...(result.adapter ? { classifier_adapter: result.adapter } : {}),
          ...(result.model ? { classifier_model: result.model } : {}),
          ...(reason ? { classifier_degradation: reason } : {}),
          ...(multi
            ? {
                classifier_question_count: verdicts.length,
                classifier_answered_count: verdicts.length - unavailable,
                classifier_unavailable_count: unavailable,
              }
            : {}),
        },
        ...(usageKnown
          ? {
              usage: {
                prompt_tokens: u.prompt_tokens,
                completion_tokens: u.completion_tokens,
              },
            }
          : {}),
      });
    } catch {
      // Telemetry never affects the call.
    }
    this.logger.debug(
      `${profile?.appKey ?? '-'} question=${question} adapter=${result.adapter ?? '-'} model=${result.model ?? '-'} verdict=${verdict ?? `${verdicts.length}q`}${reason ? ` reason=${reason}` : ''} latency_ms=${result.latency_ms} requests=${u?.requests ?? 0}${u?.cost_usd != null ? ` cost_usd=${u.cost_usd}` : ''}`,
    );
  }
}
