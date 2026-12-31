import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AgentTraceService,
  hashTraceValue,
} from './observability/agent-trace.service';
import { ProviderAttemptObserver } from './provider-attempt-observer';
import { noteProviderOutcome } from './provider-failure-recorder';
import {
  canonicalAgentTools,
  reportedAgentUsage,
  validateAgentToolCalls,
} from './providers/agent-stream-contract';
import {
  applyAgentContextBudget,
  compactionPercentFor,
} from './context/agent-context-budget';
import {
  objectiveProviderMeter,
  objectiveMeteredFetch,
} from './tasks/agent-budget-context';
import { randomUUID } from 'crypto';
import {
  AgentDeadline,
  createAgentOperation,
  agentDeadlineStream,
  agentAbortFailure,
  isAgentAbort,
} from './tasks/agent-deadline';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import {
  AIProvider,
  AIProviderConfig,
  AIBackgroundUsageRecord,
  AIMessage,
  AIRequestOptions,
  AIResponse,
  AIStreamChunk,
  AIImageRequestOptions,
  AIImageResponse,
  AIImageStreamChunk,
  AIEmbeddingResponse,
  AIVideoRequestOptions,
  AIVideoResponse,
  AISpeechRequestOptions,
  AISpeechResponse,
  AITranscriptionRequestOptions,
  AITranscriptionResponse,
  AIRerankRequestOptions,
  AIRerankResponse,
  AIModelType,
  AIRunLogContext,
} from './interfaces/ai-provider.interface';
import { OpenAICompatibleProvider } from './providers/openai-compatible.provider';
import { AnthropicCompatibleProvider } from './providers/anthropic-compatible.provider';
import { MinimaxSpeechProvider } from './providers/minimax-speech.provider';
import { GeminiSpeechProvider } from './providers/gemini-speech.provider';
import {
  VendixHttpException,
  ErrorCodes,
  type ErrorCodeEntry,
} from '../common/errors';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../common/redis/redis.module';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AILoggingService } from './ai-logging.service';
import { failureCauseOf, withFailureCause } from './providers/provider-failure';
import { fillTurnContext } from './context/turn-context-slot';
import { RequestContextService } from '../common/context/request-context.service';
import { SubscriptionAccessService } from '../domains/store/subscriptions/services/subscription-access.service';
import { AiPoolService } from '../domains/store/subscriptions/services/ai-pool.service';
import { approxMessagesText } from '../domains/store/subscriptions/types/ai-pool';
import type { AiPoolUse } from '../domains/store/subscriptions/types/ai-pool-rates';
import { aiPoolKindOf } from '../domains/store/subscriptions/types/ai-pool-detail';
import { estimateSpeechSeconds } from '../domains/store/vexi/vexi-speech.duration';
import {
  AI_CONFIG_KEY_INCLUDE,
  AI_CONFIGURATIONS_RELOADED,
  checkAiBaseUrl,
  resolveConfigApiKey,
} from './ai-config-security';
import {
  DECISIONS_PATH,
  OPENROUTER_ORIGIN,
  VEX_CLASSIFIER_ALLOWED_HOSTS,
  supportsDecisions,
} from './vex-classifier.service';
import { SubscriptionGateConfig } from '../domains/store/subscriptions/config/subscription-gate.config';
import { IMPORT_STATE_ONLY_APPS } from '../domains/store/imports/contracts/import-decisions';
import {
  AIFeatureKey,
  isAIFeatureKey,
} from '../domains/store/subscriptions/types/access.types';

/**
 * Reads the provider prompt-cache counters off a usage object. Providers that
 * do not report them (OpenAI-compatible, image) yield 0 so the log columns
 * stay count-only.
 */
export function extractCacheTokens(usage: object | undefined): {
  cache_read_tokens: number;
  cache_creation_tokens: number;
} {
  const u = usage as
    | { cacheReadTokens?: number; cacheCreationTokens?: number }
    | undefined;
  return {
    cache_read_tokens: u?.cacheReadTokens ?? 0,
    cache_creation_tokens: u?.cacheCreationTokens ?? 0,
  };
}

/**
 * Token columns of the log row. `prompt_tokens` never includes the cached part
 * (the cost report adds the four columns); a buffered call reports it inside
 * the prompt, so here it moves to its own column. Cost and the AI pool keep
 * reading the raw usage.
 */
export function logTokenColumns(usage: AIResponse['usage']): {
  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
} {
  const cache = extractCacheTokens(usage);
  const prompt = usage?.promptTokens ?? 0;
  const inside = cache.cache_read_tokens
    ? 0
    : Math.min(prompt, usage?.cachedPromptTokens ?? 0);
  return {
    prompt_tokens: prompt - inside,
    completion_tokens: usage?.completionTokens ?? 0,
    cache_read_tokens: cache.cache_read_tokens + inside,
    cache_creation_tokens: cache.cache_creation_tokens,
  };
}

/** Waits before asking what a voice call cost: the router settles it later. */
const LATE_COST_WAITS_MS = [2_000, 10_000, 30_000];

/**
 * Importador universal §8.2 (u1-02): the closed list of apps that may use
 * `planGate: 'state_only'` and `providerPreferences`. Any other app keeps the
 * full gate and today's provider body.
 */
export function isImportStateOnlyApp(appKey: string): boolean {
  return (IMPORT_STATE_ONLY_APPS as readonly string[]).includes(appKey);
}

const IMPORT_LOG_CODE = /^[a-z][a-z0-9_]{0,63}$/i;
const IMPORT_LOG_VERDICT = /\b([a-z][a-z0-9_]{0,63}) at (\$(?:\.[a-z_][a-z0-9_]{0,63}|\[(?:\d{1,6}|\?)\])*)/gi;
const IMPORT_LOG_MAX_ITEMS = 12;

/**
 * §3.4 regla 13: what an `import_*` app may leave in
 * `ai_engine_logs.validation_error` — only `<code> at <JSON path>` items
 * (`invalid_type at $.tables[0].rows[3][2]`), or the leading code of the
 * verdict (`not_json`), never a piece of the model output. Path segments are
 * schema identifiers or array indexes; anything else is dropped.
 */
export function importSafeValidationError(verdict: string): string {
  const items: string[] = [];
  for (const match of verdict.matchAll(IMPORT_LOG_VERDICT)) {
    items.push(`${match[1]} at ${match[2]}`);
    if (items.length >= IMPORT_LOG_MAX_ITEMS) break;
  }
  if (items.length) return items.join('; ');
  const lead = /^\s*([a-z][a-z0-9_]{0,63})(?=$|[:\s;])/i.exec(verdict)?.[1];
  // A single word that is the whole verdict or ends in `:` is a code.
  if (lead && (verdict.trim() === lead || verdict.trimStart().startsWith(`${lead}:`)))
    return lead;
  return 'invalid_output';
}

/**
 * Length of the dictated audio (QUI-1477): what the provider measured, or the
 * bytes of the recording when it says so, or an estimate from the text.
 */
export function transcribedSeconds(
  response: Pick<AITranscriptionResponse, 'text' | 'usage'>,
  options: Pick<AITranscriptionRequestOptions, 'inputAudio'>,
): number {
  const measured = response.usage?.seconds;
  if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0)
    return measured;
  return estimateSpeechSeconds(
    options.inputAudio?.data ?? '',
    options.inputAudio?.format ?? '',
    response.text ?? '',
  );
}

/** §3.4 regla 13: `error_message` of an `import_*` app is a code, never text. */
export function importSafeErrorCode(
  response: Pick<AIResponse, 'error_code' | 'failure_reason'>,
  thrownCode?: string,
): string {
  for (const candidate of [thrownCode, response.error_code, response.failure_reason]) {
    if (typeof candidate === 'string' && IMPORT_LOG_CODE.test(candidate)) return candidate;
  }
  return 'provider_error';
}

/** Timeout corto para la prueba de conexión de modelos de decisiones (OpenRouter). */
export const DECISIONS_TEST_TIMEOUT_MS = 8_000;

/** Redis channel that tells the other processes to re-read the models. */
export const AI_CONFIGURATIONS_CHANNEL = 'vendix:ai:configurations';

@Injectable()
export class AIEngineService
  implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(AIEngineService.name);
  /** Sobrescribible solo en specs. */
  protected decisionsTestTimeoutMs = DECISIONS_TEST_TIMEOUT_MS;
  private providers: Map<number, AIProvider> = new Map();
  private configSettings: Map<number, Record<string, any>> = new Map();
  private configModelTypes: Map<number, AIModelType> = new Map();
  private defaultConfigId: number | null = null;
  private readonly configFingerprints = new Map<number, string>();
  /** Hash of the rows in memory (keys included, never stored or logged). */
  private loadedConfigsHash = '';
  private readonly providerObserver?: ProviderAttemptObserver;
  /** Runtime evidence overrides a configured capability until configurations reload. */
  private readonly degradedAgentStreamConfigs = new Set<number>();
  /** Identifies this process in `AI_CONFIGURATIONS_CHANNEL`. */
  private readonly processId = randomUUID();
  private reloadSubscriber: Redis | null = null;
  private loading: Promise<void> = Promise.resolve();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly configService: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly aiLoggingService: AILoggingService,
    private readonly eventEmitter: EventEmitter2,
    private readonly subscriptionAccess: SubscriptionAccessService,
    private readonly gateConfig: SubscriptionGateConfig,
    @Optional() private readonly trace?: AgentTraceService,
    // cuotas-ia-planes — bolsa única de tokens de la tienda (gate + consumo).
    // Opcional y al final por las construcciones posicionales; sin ella no
    // hay tope de bolsa (internal callers, specs).
    @Optional() private readonly aiPool?: AiPoolService,
  ) {
    if (trace)
      this.providerObserver = new ProviderAttemptObserver(
        trace,
        aiLoggingService,
      );
  }

  async onModuleInit() {
    await this.loadConfigurations();
  }

  private readActiveConfigs() {
    return this.prisma.ai_engine_configs.findMany({
      where: { is_active: true },
      include: AI_CONFIG_KEY_INCLUDE,
    });
  }

  /** What a provider is built from; test stamps and row order do not count. */
  private hashConfigs(
    configs: Awaited<ReturnType<AIEngineService['readActiveConfigs']>>,
  ): string {
    return hashTraceValue(
      configs
        .map(({ last_tested_at, last_test_ok, updated_at, ...config }) => config)
        .sort((a, b) => a.id - b.id),
    );
  }

  /**
   * API and worker keep their providers in memory, each with its key. A change
   * made in one is announced on Redis so the others re-read at once. Every
   * (re)connection also re-reads: it covers what was announced while the
   * connection was down, and secrets that were not in the environment yet when
   * `onModuleInit` ran.
   */
  onApplicationBootstrap(): void {
    // `autoResubscribe: false`: see SseBusService; `ready` subscribes instead.
    const subscriber = this.redis.duplicate({ autoResubscribe: false });
    this.reloadSubscriber = subscriber;
    subscriber.on('error', (error: Error) =>
      this.logger.debug(`AI configuration channel error: ${error.message}`),
    );
    subscriber.on('message', (_channel: string, origin: string) => {
      if (origin !== this.processId) void this.reloadLocalConfigurations();
    });
    subscriber.on('ready', () => {
      subscriber
        .subscribe(AI_CONFIGURATIONS_CHANNEL)
        .then(() => this.reloadLocalConfigurations())
        .catch((error: Error) => {
          this.logger.warn(
            `AI configuration channel not subscribed, reconnecting: ${error.message}`,
          );
          if (this.reloadSubscriber === subscriber) subscriber.disconnect(true);
        });
    });
  }

  onModuleDestroy(): void {
    const subscriber = this.reloadSubscriber;
    this.reloadSubscriber = null;
    if (!subscriber) return;
    subscriber.removeAllListeners();
    subscriber.on('error', () => undefined);
    subscriber.disconnect();
  }

  /** One read at a time, so an older read never overwrites a newer one. */
  private loadConfigurations(): Promise<void> {
    this.loading = this.loading.then(() => this.readConfigurations());
    return this.loading;
  }

  private async readConfigurations(): Promise<void> {
    try {
      // Read first and swap after: calls in flight never find an empty engine,
      // and a failed read keeps the models that were working.
      const configs = await this.readActiveConfigs();
      this.degradedAgentStreamConfigs.clear();
      this.providers.clear();
      this.configSettings.clear();
      this.configModelTypes.clear();
      this.configFingerprints.clear();
      this.defaultConfigId = null;
      this.loadedConfigsHash = this.hashConfigs(configs);

      for (const config of configs) {
        this.initializeProvider(config);
        const configModelType =
          config.model_type && this.isAIModelType(config.model_type)
            ? (config.model_type as AIModelType)
            : this.getModelTypeFromSettings(
                (config.settings as Record<string, any>) || {},
              );
        this.configModelTypes.set(config.id, configModelType);
        if (config.is_default) {
          this.defaultConfigId = config.id;
        }
      }

      this.logger.log(`AI Engine loaded ${configs.length} provider(s)`);
      if (!this.defaultConfigId && configs.length > 0) {
        this.logger.warn('No default AI provider configured');
      }
      if (configs.length === 0) {
        this.logger.warn(
          'No AI providers configured. Use superadmin panel to add configurations.',
        );
      }
    } catch (error) {
      this.logger.error('Failed to load AI configurations', error);
    }
  }

  /**
   * Registers a provider for a configuration.
   *
   * Returns `null` on success, or a message explaining why no provider could be
   * built. The load-time loop ignores the value — it already logs — but
   * `testProvider` needs it: without a reason it reported every construction
   * failure as `Unknown sdk_type`, which is wrong for the most common one. A
   * configuration with no API key cannot even construct `OpenAICompatibleProvider`
   * (the OpenAI SDK throws on an empty key), so the operator was told the sdk
   * type was unrecognised while the type was fine and the secret was missing.
   */
  private initializeProvider(config: any): string | null {
    const providerConfig: AIProviderConfig = {
      provider: config.provider,
      sdkType: config.sdk_type,
      apiKey: this.resolveApiKey(config),
      modelId: config.model_id,
      baseUrl: config.base_url || undefined,
      modelType: config.model_type || undefined,
      settings: config.settings as Record<string, any>,
      fetch: objectiveMeteredFetch(
        this.providerObserver
          ? this.providerObserver.wrapFetch(globalThis.fetch)
          : globalThis.fetch,
      ),
      ...(this.providerObserver && {
        observeUsage: (usage) => this.providerObserver!.observeUsage(usage),
      }),
      recordBackgroundUsage: (record) =>
        this.logBackgroundUsage(config.id, config.settings, record),
    };

    try {
      let provider: AIProvider;
      switch (config.sdk_type) {
        case 'openai_compatible':
          provider = new OpenAICompatibleProvider(providerConfig);
          break;
        case 'anthropic_compatible':
          provider = new AnthropicCompatibleProvider(providerConfig);
          break;
        case 'minimax_t2a':
          provider = new MinimaxSpeechProvider(providerConfig);
          break;
        case 'gemini_tts':
          provider = new GeminiSpeechProvider(providerConfig);
          break;
        default: {
          const unknown = `Unknown sdk_type: ${config.sdk_type} for provider ${config.provider}`;
          this.logger.warn(unknown);
          return unknown;
        }
      }

      this.providers.set(config.id, provider);
      this.configFingerprints.set(
        config.id,
        hashTraceValue({
          provider: config.provider,
          sdk_type: config.sdk_type,
          model_id: config.model_id,
          base_url: config.base_url,
          settings: config.settings,
        }),
      );
      this.configSettings.set(
        config.id,
        (config.settings as Record<string, any>) || {},
      );
      return null;
    } catch (error: any) {
      this.logger.error(
        `Failed to initialize provider "${config.provider}" (${config.sdk_type}): ${error.message}`,
      );
      return this.describeInitFailure(config, error);
    }
  }

  /**
   * Names the cause of a construction failure in terms the operator can act on.
   *
   * An absent key is checked first because it is both the most common cause and
   * the one whose native error is least useful: the OpenAI SDK reports a missing
   * `OPENAI_API_KEY` environment variable, which is not where Vendix stores it.
   */
  private describeInitFailure(config: any, error: any): string {
    if (!this.resolveApiKey(config)) {
      return this.missingApiKeyMessage(config);
    }

    return error?.message || 'Provider initialization failed';
  }

  private resolveApiKey(config: any, destination?: string): string {
    return resolveConfigApiKey(
      config,
      (envKey) => process.env[envKey] || this.configService.get<string>(envKey),
      destination,
    );
  }

  private getDefaultProvider(): AIProvider {
    if (!this.defaultConfigId) {
      throw new VendixHttpException(ErrorCodes.AI_PROVIDER_002);
    }
    const provider = this.providers.get(this.defaultConfigId);
    if (!provider) {
      throw new VendixHttpException(ErrorCodes.AI_PROVIDER_002);
    }
    return provider;
  }

  /**
   * Fallback target of an application (`fallback_config_id`). Only an active,
   * loaded config different from the primary qualifies. `stream` additionally
   * requires `chatStream`, and `agentic` the metered-usage capability.
   */
  private resolveFallbackTarget(
    app: { fallback_config_id?: number | null; key?: string },
    primaryConfigId: number | null,
    mode: { stream?: boolean; agentic?: boolean } = {},
  ): { provider: AIProvider; configId: number } | null {
    const fallbackId = app.fallback_config_id;
    if (!fallbackId || fallbackId === primaryConfigId) return null;
    const provider = this.providers.get(fallbackId);
    if (!provider) return null;
    if (mode.stream && !provider.chatStream) return null;
    if (mode.agentic && provider.supportsMeteredAgentStream?.() !== true)
      return null;
    if (mode.agentic && this.degradedAgentStreamConfigs.has(fallbackId))
      return null;
    return { provider, configId: fallbackId };
  }

  /** Attributes a failed primary attempt to its own config before the fallback serves. */
  private logFailedPrimaryAttempt(
    appKey: string,
    configId: number | null,
    error: string | undefined,
    startTime: number,
    failed?: unknown,
  ): void {
    this.logger.warn(
      `AI app "${appKey}" primary config ${configId ?? 'default'} failed; using fallback`,
    );
    const context = RequestContextService.asyncLocalStorage.getStore();
    this.aiLoggingService.logRequest({
      request_id: context?.request_id,
      app_key: appKey,
      config_id: configId ?? undefined,
      organization_id: context?.organization_id,
      store_id: context?.store_id,
      user_id: context?.user_id,
      prompt_tokens: 0,
      completion_tokens: 0,
      cost_usd: 0,
      latency_ms: Date.now() - startTime,
      status: 'error',
      error_message: error,
      failure: failureCauseOf(failed),
    });
  }

  /**
   * Resolves the provider for an application that ships without an explicit
   * `config_id`.
   *
   * Most seeded applications have `config_id = null`, and only a text
   * configuration may be set as the global default (`AI_CONFIG_003`). A
   * non-text application (image, speech, video, …) would therefore resolve to
   * the text default when present, or fail with `AI_PROVIDER_002` when absent
   * — even if an active configuration of its own `model_type` exists. This
   * preference order mirrors the seed's `linkImageAppsWhenAvailable`:
   *
   *   1. explicit `app.config_id`
   *   2. first active configuration matching the app `model_type`
   *   3. the global default configuration
   *   4. `AI_PROVIDER_002`
   */
  private resolveProviderForApp(app: {
    config_id: number | null;
    model_type: string | null;
  }): { provider: AIProvider; configId: number | null } {
    if (app.config_id) {
      const provider = this.providers.get(app.config_id);
      if (provider) {
        return { provider, configId: app.config_id };
      }
      throw new VendixHttpException(ErrorCodes.AI_CONFIG_001);
    }

    const appModelType =
      app.model_type && this.isAIModelType(app.model_type)
        ? (app.model_type as AIModelType)
        : null;

    if (appModelType) {
      for (const [configId, configModelType] of this.configModelTypes) {
        if (configModelType === appModelType) {
          const provider = this.providers.get(configId);
          if (provider) {
            return { provider, configId };
          }
        }
      }
    }

    const defaultProvider = this.getDefaultProvider();
    return { provider: defaultProvider, configId: this.defaultConfigId };
  }

  async chat(
    messages: AIMessage[],
    options?: AIRequestOptions,
  ): Promise<AIResponse> {
    const provider = this.getDefaultProvider();
    const response = await this.observeProviderCall(undefined, () =>
      this.withProviderDeadline(options, (scoped) =>
        this.observeProviderAttempt(
          this.defaultConfigId,
          messages,
          scoped,
          () => provider.chat(messages, scoped),
        ),
      ),
    );
    if (!response.success) {
      this.logger.error(
        `AI chat failed: ${this.safeProviderError(response.error)}`,
      );
    }
    const thinking =
      options?.thinking ?? this.isThinkingEnabled(this.defaultConfigId);
    return this.sanitizeResponse(response, thinking);
  }

  async complete(
    prompt: string,
    options?: AIRequestOptions,
  ): Promise<AIResponse> {
    const provider = this.getDefaultProvider();
    const response = await this.observeProviderCall(undefined, () =>
      this.withProviderDeadline(options, (scoped) =>
        this.observeProviderAttempt(
          this.defaultConfigId,
          [{ role: 'user', content: prompt }],
          scoped,
          () => provider.complete(prompt, scoped),
        ),
      ),
    );
    if (!response.success) {
      this.logger.error(
        `AI complete failed: ${this.safeProviderError(response.error)}`,
      );
    }
    const thinking =
      options?.thinking ?? this.isThinkingEnabled(this.defaultConfigId);
    return this.sanitizeResponse(response, thinking);
  }

  async chatWith(
    configId: number,
    messages: AIMessage[],
    options?: AIRequestOptions,
  ): Promise<AIResponse> {
    const provider = this.providers.get(configId);
    if (!provider) {
      throw new VendixHttpException(ErrorCodes.AI_CONFIG_001);
    }
    const thinking = options?.thinking ?? this.isThinkingEnabled(configId);
    return this.sanitizeResponse(
      await this.observeProviderCall(undefined, () =>
        this.withProviderDeadline(options, (scoped) =>
          this.observeProviderAttempt(configId, messages, scoped, () =>
            provider.chat(messages, scoped),
          ),
        ),
      ),
      thinking,
    );
  }

  async testProvider(
    configId: number,
  ): Promise<{ success: boolean; message: string }> {
    const config = await this.prisma.ai_engine_configs.findUnique({
      where: { id: configId },
      include: AI_CONFIG_KEY_INCLUDE,
    });
    if (!config) {
      throw new VendixHttpException(ErrorCodes.AI_CONFIG_001);
    }

    const result = await this.runProviderTest(configId, config);
    // Some providers repeat the key they received in their error.
    const key = this.resolveTestedApiKey(config);
    if (key) result.message = result.message?.split(key).join('••••');

    // Recorded for every outcome, including the ones that never reach the
    // provider. A configuration the operator just tested and that failed must
    // not keep showing the green dot of its last successful test.
    await this.prisma.ai_engine_configs.update({
      where: { id: configId },
      data: {
        last_tested_at: new Date(),
        last_test_ok: result.success,
      },
    });

    return result;
  }

  /** Key the connection test uses: decisions models default to OpenRouter. */
  private resolveTestedApiKey(config: any): string {
    const decisions = supportsDecisions(String(config.model_id ?? '').trim());
    return this.resolveApiKey(
      config,
      decisions ? config.base_url?.trim() || OPENROUTER_ORIGIN : undefined,
    ).trim();
  }

  private async runProviderTest(
    configId: number,
    config: any,
  ): Promise<{ success: boolean; message: string }> {
    // Checked before dispatching, not only when construction fails.
    // `OpenAICompatibleProvider` builds fine with an empty key — `generateSpeech`
    // and `transcribeAudio` use raw `fetch`, so the request goes out with an
    // empty `Bearer` and the operator gets the provider's own 401: a paragraph
    // about Authorization headers for a secret that was simply never entered.
    const modelId =
      typeof config.model_id === 'string' ? config.model_id.trim() : '';
    const apiKey = this.resolveTestedApiKey(config);
    if (!apiKey) {
      return { success: false, message: this.missingApiKeyMessage(config) };
    }

    if (modelId && supportsDecisions(modelId)) {
      return this.testDecisionsConnection(config, modelId, apiKey);
    }

    const cached = this.providers.get(configId);
    if (cached) {
      return cached.testConnection();
    }

    // Not loaded — either inactive at boot or newly created. Build it now.
    const failure = this.initializeProvider(config);
    const fresh = this.providers.get(configId);
    if (!fresh) {
      return {
        success: false,
        message: failure || `Unknown sdk_type: ${config.sdk_type}`,
      };
    }

    return fresh.testConnection();
  }

  /**
   * Prueba de conexión para modelos de decisiones (`typesafe/*`), que hablan
   * exclusivamente la API de decisiones de OpenRouter (`/api/alpha/decisions`)
   * y rechazan `/chat/completions` con HTTP 400.
   */
  private async testDecisionsConnection(
    config: { base_url?: string | null },
    modelId: string,
    apiKey: string,
  ): Promise<{ success: boolean; message: string }> {
    let origin = OPENROUTER_ORIGIN;
    const baseUrl =
      typeof config.base_url === 'string' ? config.base_url.trim() : '';
    if (baseUrl) {
      const check = checkAiBaseUrl(baseUrl, VEX_CLASSIFIER_ALLOWED_HOSTS);
      if (!check.ok) {
        return {
          success: false,
          message: `La URL base no está permitida para modelos de decisiones (solo se permite ${OPENROUTER_ORIGIN}).`,
        };
      }
      origin = check.url.origin;
    }

    const endpoint = `${origin}${DECISIONS_PATH}`;
    const timeoutMs = this.decisionsTestTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve('timeout');
      }, timeoutMs);
    });

    const body = JSON.stringify({
      model: modelId,
      state: 'Prueba de conexión del panel de administración: servicio activo.',
      questions: {
        status: {
          type: 'choice',
          instructions:
            'Clasifica el estado de la prueba de conexión según el texto recibido.',
          criteria: {
            ok: 'El texto indica que el servicio está activo o funciona correctamente.',
            fail: 'El texto indica un fallo o que el servicio no está disponible.',
          },
        },
      },
    });

    const requestPromise = (async (): Promise<
      { success: boolean; message: string } | 'timeout'
    > => {
      let res: Response;
      try {
        res = await globalThis.fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body,
          signal: controller.signal,
          redirect: 'error',
        });
      } catch {
        if (timedOut) return 'timeout';
        return {
          success: false,
          message:
            'No se pudo conectar con la API de decisiones de OpenRouter. Verifica la conectividad de red y la URL base.',
        };
      }

      if (res.status === 401 || res.status === 403) {
        return {
          success: false,
          message: `OpenRouter rechazó la autenticación (HTTP ${res.status}). Verifica que la clave de API sea válida y tenga permisos.`,
        };
      }
      if (res.status === 404) {
        return {
          success: false,
          message: `El modelo "${modelId}" no se encontró en la API de decisiones de OpenRouter (HTTP 404). Verifica el ID del modelo.`,
        };
      }
      if (res.status === 429) {
        return {
          success: false,
          message:
            'OpenRouter limitó temporalmente las solicitudes (HTTP 429). Intenta nuevamente en unos segundos.',
        };
      }
      if (res.status >= 400 && res.status < 500) {
        return {
          success: false,
          message: `OpenRouter rechazó la solicitud de prueba (HTTP ${res.status}). Verifica el modelo "${modelId}" y la configuración.`,
        };
      }
      if (res.status >= 500) {
        return {
          success: false,
          message: `OpenRouter devolvió un error temporal del servidor (HTTP ${res.status}). Intenta nuevamente más tarde.`,
        };
      }
      if (res.status !== 200) {
        return {
          success: false,
          message: `La API de decisiones de OpenRouter devolvió un estado inesperado (HTTP ${res.status}).`,
        };
      }

      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        if (timedOut) return 'timeout';
        return {
          success: false,
          message:
            'La API de decisiones de OpenRouter devolvió una respuesta inválida (JSON malformado).',
        };
      }

      const answers =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>).answers
          : null;
      const answer =
        answers && typeof answers === 'object' && !Array.isArray(answers)
          ? (answers as Record<string, unknown>).status
          : null;
      const validChoice =
        !!answer &&
        typeof answer === 'object' &&
        !Array.isArray(answer) &&
        (answer as Record<string, unknown>).type === 'choice' &&
        typeof (answer as Record<string, unknown>).choice === 'string' &&
        ['ok', 'fail'].includes(
          (answer as Record<string, unknown>).choice as string,
        );

      if (!validChoice) {
        return {
          success: false,
          message: `La API de decisiones respondió 200 pero sin una respuesta válida para el modelo "${modelId}".`,
        };
      }

      return {
        success: true,
        message: `Conexión exitosa (API de decisiones). Modelo: ${modelId}`,
      };
    })();

    try {
      const outcome = await Promise.race([requestPromise, timeoutPromise]);
      if (outcome === 'timeout') {
        const seconds = Math.max(1, Math.round(timeoutMs / 1000));
        return {
          success: false,
          message: `La prueba de decisiones excedió el tiempo límite (${seconds} s). Verifica la conectividad con OpenRouter o inténtalo más tarde.`,
        };
      }
      return outcome;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private missingApiKeyMessage(config: any): string {
    const envKey = `AI_${String(config.provider).toUpperCase().replace(/\s+/g, '_')}_API_KEY`;
    return `This configuration has no API key. Add it to the configuration, or expose ${envKey} in the environment.`;
  }

  /** Re-reads the models here and tells the other processes to do the same. */
  async reloadConfigurations(): Promise<void> {
    await this.reloadLocalConfigurations();
    try {
      await this.redis.publish(AI_CONFIGURATIONS_CHANNEL, this.processId);
    } catch (error: any) {
      this.logger.error(
        `AI configuration change not announced to the other processes: ${error?.message}`,
      );
    }
  }

  private async reloadLocalConfigurations(): Promise<void> {
    await this.loadConfigurations();
    this.eventEmitter?.emit(AI_CONFIGURATIONS_RELOADED);
  }

  /**
   * Safety net of `AI_CONFIGURATIONS_CHANNEL`, which announces the changes made
   * in the panel: also picks up one whose announcement was lost or that was
   * made straight in the database. `true` when something changed.
   */
  async refreshConfigurationsIfChanged(): Promise<boolean> {
    const configs = await this.readActiveConfigs();
    if (this.hashConfigs(configs) === this.loadedConfigsHash) return false;
    await this.reloadLocalConfigurations();
    return true;
  }

  isConfigured(): boolean {
    return this.providers.size > 0;
  }

  /**
   * Refuses to scan when the app has no vision model pinned.
   *
   * `run()` falls back to the default provider when `config_id` is NULL, and
   * that path does **not** error: a text-only model happily answers a prompt
   * whose image it never received, returning perfectly-shaped JSON with
   * invented values. For a fiscal scanner — a RUT, a DIAN numbering resolution —
   * an invented value is far worse than a failure: it looks verified and it is
   * not. So the misconfiguration is refused up front with something the operator
   * can act on, instead of a silent hallucination downstream.
   *
   * Only callers that send an image should use this. Text apps legitimately run
   * on the default config.
   */
  async assertVisionModelLinked(
    appKey: string,
    opts: { allowFallback?: boolean } = {},
  ): Promise<void> {
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key: appKey },
      select: {
        config_id: true,
        fallback_config_id: true,
        is_active: true,
        name: true,
      },
    });

    if (!app) {
      throw new VendixHttpException(ErrorCodes.AI_APP_001);
    }
    if (!app.is_active) {
      throw new VendixHttpException(ErrorCodes.AI_APP_003);
    }
    if (app.config_id == null) {
      throw new VendixHttpException(
        ErrorCodes.AI_VISION_001,
        `"${app.name}" no tiene un modelo de visión enlazado. Regístralo en el panel de IA (super-admin → IA → Configuraciones) y vuelve a intentarlo; hasta entonces la lectura por foto no está disponible.`,
      );
    }
    if (!this.providers.get(app.config_id)) {
      // `run()` serves a loaded fallback when the linked primary did not load.
      if (
        opts.allowFallback &&
        this.resolveFallbackTarget(app, app.config_id)
      ) {
        return;
      }
      throw new VendixHttpException(
        ErrorCodes.AI_CONFIG_001,
        `El modelo enlazado a "${app.name}" no está activo o no cargó. Revísalo en el panel de IA.`,
      );
    }
  }

  // --- Application-level API ---

  /**
   * Application-level call: resolves the app, enforces the subscription gate
   * and rate limit, interpolates the stored prompts and writes an
   * `ai_engine_logs` row. Everything that talks to a provider on a user's
   * behalf must come through here — `chat()`/`chatWith()` skip all three.
   *
   * `optionsOverride` exists so the agent loop can pass `tools`/`tool_choice`
   * per iteration without abandoning the gate. It is merged last, so a caller
   * may also deliberately override the app's temperature or token ceiling.
   */
  async run(
    appKey: string,
    variables?: Record<string, string>,
    extraMessages?: AIMessage[],
    optionsOverride?: AIRequestOptions,
  ): Promise<AIResponse> {
    return this.observeProviderCall(appKey, () =>
      this.runApplication(appKey, variables, extraMessages, optionsOverride),
    );
  }

  private async runApplication(
    appKey: string,
    variables?: Record<string, string>,
    extraMessages?: AIMessage[],
    optionsOverride?: AIRequestOptions,
  ): Promise<AIResponse> {
    const startTime = Date.now();
    const callId = randomUUID();
    let logStatus: 'success' | 'error' = 'error';
    let logResponse: AIResponse = { success: false, error: 'No attempt made' };
    let resolvedConfigId: number | null = null;
    let thrownCode: string | undefined;
    // Log-only annotations never travel to the provider.
    const {
      logContext,
      poolDedupId,
      allowMissingPrimary,
      planGate,
      providerPreferences,
      ...providerOverride
    } = optionsOverride ?? {};
    // §8.2: `state_only` and `providerPreferences` only for the closed list.
    const importApp = isImportStateOnlyApp(appKey);
    const stateOnly = planGate === 'state_only' && importApp;
    if (planGate === 'state_only' && !importApp) {
      this.logger.warn(
        JSON.stringify({ event: 'AI_GATE_STATE_ONLY_REJECTED', appKey }),
      );
    }
    if (providerPreferences !== undefined && !importApp) {
      this.logger.warn(
        JSON.stringify({ event: 'AI_PROVIDER_PREFERENCES_REJECTED', appKey }),
      );
    }

    try {
      const app = await this.prisma.ai_engine_applications.findUnique({
        where: { key: appKey },
      });

      if (!app) {
        throw new VendixHttpException(ErrorCodes.AI_APP_001);
      }

      if (!app.is_active) {
        throw new VendixHttpException(ErrorCodes.AI_APP_003);
      }

      // Subscription gate (log-only by default; enforces when AI_GATE_ENFORCE=true).
      await this.runSubscriptionGate(appKey, app.ai_feature_category, {
        stateOnly,
      });

      // Rate limit check
      await this.checkRateLimit(app);

      // Resolve provider
      resolvedConfigId = app.config_id || this.defaultConfigId;
      const provider = app.config_id
        ? this.providers.get(app.config_id)
        : this.getDefaultProvider();
      const fallbackTarget = this.resolveFallbackTarget(app, resolvedConfigId);
      // Opt-in only (H3 r4): a linked primary that is inactive or failed to
      // load is a failed primary and the configured fallback serves alone (no
      // retries). Without the opt-in every app fails as before.
      const primaryMissing =
        !!allowMissingPrimary && !provider && !!app.config_id && !!fallbackTarget;

      if (!provider && !primaryMissing) {
        throw new VendixHttpException(
          app.config_id ? ErrorCodes.AI_CONFIG_001 : ErrorCodes.AI_PROVIDER_002,
        );
      }

      const messages = this.applicationMessages(app, variables, extraMessages);
      const options = this.applicationOptions(
        app,
        importApp && providerPreferences !== undefined
          ? { ...providerOverride, providerPreferences }
          : providerOverride,
      );

      // Execute with retry
      const retryConfig = app.retry_config as {
        maxRetries?: number;
        delayMs?: number;
      } | null;
      const maxRetries = retryConfig?.maxRetries ?? 0;
      const delayMs = retryConfig?.delayMs ?? 1000;

      let lastResponse: AIResponse = {
        success: false,
        error: 'No attempt made',
      };

      // Primary first; one fallback attempt (no retries) when configured.
      const targets: Array<{ provider: AIProvider; configId: number | null }> =
        [];
      if (provider) targets.push({ provider, configId: resolvedConfigId });
      if (fallbackTarget) targets.push(fallbackTarget);
      // Which config served and why the primary did not (callers audit it).
      let primaryErrorCode: string | undefined = primaryMissing
        ? ErrorCodes.AI_CONFIG_001.code
        : undefined;

      for (let t = 0; t < targets.length; t++) {
        const target = targets[t];
        const isFallback = primaryMissing || t > 0;
        if (isFallback) {
          if (!primaryMissing) {
            primaryErrorCode = lastResponse.error_code ?? 'provider_error';
          }
          this.logFailedPrimaryAttempt(
            appKey,
            resolvedConfigId,
            primaryMissing
              ? 'primary config not loaded'
              : importApp
                ? importSafeErrorCode(lastResponse)
                : lastResponse.error,
            startTime,
            primaryMissing
              ? { error_code: ErrorCodes.AI_CONFIG_001.code }
              : lastResponse,
          );
          resolvedConfigId = target.configId;
        }
        const attempts = isFallback ? 0 : maxRetries;
        for (let attempt = 0; attempt <= attempts; attempt++) {
          try {
            lastResponse = await this.withProviderDeadline(options, (scoped) =>
              this.observeProviderAttempt(
                resolvedConfigId,
                messages,
                scoped,
                () => target.provider.chat(messages, scoped),
                attempt + 1,
              ),
            );
          } catch (error: any) {
            // Without a fallback the failure surfaces exactly as before.
            if (isFallback || !fallbackTarget) throw error;
            lastResponse = withFailureCause(
              { success: false, error: error?.message },
              error,
            );
          }
          // Cancellation is terminal even when the application's existing retry
          // policy allows another request. Never spend a closing/retry inference.
          if (
            ['AGENT_CANCELLED', 'AGENT_DEADLINE_EXCEEDED'].includes(
              lastResponse.error_code ?? '',
            )
          ) {
            logResponse = lastResponse;
            return lastResponse;
          }

          if (lastResponse.success) {
            // Sanitize thinking blocks based on config setting
            const configId = resolvedConfigId;
            const thinking = this.isThinkingEnabled(configId);
            lastResponse = this.sanitizeResponse(lastResponse, thinking);
            const stepCost = this.agentStreamCost(configId, lastResponse.usage);
            if (stepCost !== null) lastResponse.cost_usd = stepCost;

            // Post-process output format
            lastResponse.content = this.formatOutput(
              lastResponse.content || '',
              app.output_format,
            );
            lastResponse.engine_path = isFallback ? 'fallback' : 'primary';
            if (isFallback && primaryErrorCode) {
              lastResponse.primary_error_code = primaryErrorCode;
            }

            // Subscription quota consumption (best-effort; never throws).
            await this.consumeSubscriptionQuota(
              app.ai_feature_category,
              lastResponse.usage?.totalTokens ??
                (lastResponse.usage?.promptTokens ?? 0) +
                  (lastResponse.usage?.completionTokens ?? 0),
              // ai-ingest: every call of one job shares `quotaKey` → 1 unit.
              {
                appKey: app.key ?? appKey,
                callId: optionsOverride?.quotaKey ?? callId,
                // The AI pool counts every provider call's real tokens.
                poolTokens:
                  lastResponse.usage?.totalTokens ??
                  (lastResponse.usage?.promptTokens ?? 0) +
                    (lastResponse.usage?.completionTokens ?? 0),
                poolCallId: callId,
                poolMessageId: optionsOverride?.quotaKey,
                poolDedupId,
                // §8.2: tokens to the pool only, no plan units.
                skipPlanUnits: stateOnly,
              },
            );

            logStatus = 'success';
            logResponse = lastResponse;
            noteProviderOutcome(lastResponse, appKey);
            return lastResponse;
          }

          if (attempt < attempts) {
            this.logger.warn(
              `AI app "${appKey}" attempt ${attempt + 1} failed, retrying in ${delayMs}ms`,
            );
            const wait = () => this.waitForProviderRetry(delayMs, options);
            try {
              if (this.providerObserver)
                await this.providerObserver.retry(delayMs, wait);
              else await wait();
            } catch (error) {
              if (!isAgentAbort(error, options.signal)) throw error;
              logResponse = agentAbortFailure(error, options.signal);
              return logResponse;
            }
          }
        }
      }

      this.logger.error(
        `AI app "${appKey}" failed after ${maxRetries + 1} attempts: ${this.safeProviderError(lastResponse.error)}`,
      );
      logResponse = lastResponse;
      noteProviderOutcome(lastResponse, appKey);
      return lastResponse;
    } catch (error: any) {
      logResponse = withFailureCause(
        { success: false, error: error.message },
        error,
      );
      if (error instanceof VendixHttpException) thrownCode = error.errorCode;
      throw error;
    } finally {
      const latencyMs = Date.now() - startTime;
      const context = RequestContextService.asyncLocalStorage.getStore();
      const configSettings = resolvedConfigId
        ? this.configSettings.get(resolvedConfigId)
        : undefined;
      const annotations = this.runLogAnnotations(
        logStatus,
        logResponse,
        logContext,
      );
      // §3.4 regla 13: the importer apps leave only codes and positions.
      if (importApp && annotations.validation_error) {
        annotations.validation_error = importSafeValidationError(
          annotations.validation_error,
        );
      }
      const errorMessage =
        logStatus !== 'error'
          ? undefined
          : importApp
            ? importSafeErrorCode(logResponse, thrownCode)
            : logResponse.error;

      const cacheTokens = extractCacheTokens(logResponse.usage);
      const costUsd = this.aiLoggingService.calculateCost(
        configSettings,
        logResponse.usage?.promptTokens ?? 0,
        logResponse.usage?.completionTokens ?? 0,
        cacheTokens.cache_read_tokens,
        cacheTokens.cache_creation_tokens,
        logResponse.usage?.cost,
      );

      this.aiLoggingService.logRequest({
        request_id:
          RequestContextService.asyncLocalStorage.getStore()?.request_id,
        ...this.observedLogFields(logResponse.usage),
        app_key: appKey,
        config_id: resolvedConfigId ?? undefined,
        organization_id: context?.organization_id,
        store_id: context?.store_id,
        user_id: context?.user_id,
        model: logResponse.model,
        provider: logResponse.served_by,
        ...logTokenColumns(logResponse.usage),
        cost_usd: costUsd,
        latency_ms: latencyMs,
        status: logStatus,
        error_message: errorMessage,
        failure: logStatus === 'error' ? failureCauseOf(logResponse) : undefined,
        input_preview: variables ? JSON.stringify(variables) : undefined,
        ...annotations,
      });

      this.eventEmitter.emit('ai.request.completed', {
        app_key: appKey,
        cost_usd: costUsd,
        latency_ms: latencyMs,
        status: logStatus,
        organization_id: context?.organization_id,
        store_id: context?.store_id,
      });
    }
  }

  /** Adds the serving config's real cost to a `done` frame; absent when unknown. */
  private withStreamCost(
    chunk: AIStreamChunk,
    configId: number | null,
  ): AIStreamChunk {
    const cost = this.agentStreamCost(configId, chunk.usage);
    return cost === null ? chunk : { ...chunk, cost_usd: cost };
  }

  /** Decide the transport before spending a provider request, never after tokens. */
  async supportsAgentStreaming(appKey: string): Promise<boolean> {
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key: appKey },
    });
    if (!app?.is_active) return false;
    const configId = app.config_id || this.defaultConfigId;
    const provider = configId ? this.providers.get(configId) : undefined;
    return (
      !!configId &&
      !this.degradedAgentStreamConfigs.has(configId) &&
      !!provider?.chatStream &&
      provider.supportsMeteredAgentStream?.() === true
    );
  }

  /** H opt-in agent transport. No buffered fallback and no second quota path. */
  async *runAgentStream(
    appKey: string,
    variables?: Record<string, string>,
    extraMessages?: AIMessage[],
    optionsOverride?: AIRequestOptions,
  ): AsyncGenerator<AIStreamChunk> {
    yield* this.runStream(appKey, variables, extraMessages, {
      ...optionsOverride,
      agenticStream: true,
    });
  }

  async *runStream(
    appKey: string,
    variables?: Record<string, string>,
    extraMessages?: AIMessage[],
    optionsOverride?: AIRequestOptions,
  ): AsyncGenerator<AIStreamChunk> {
    const factory = () =>
      this.runApplicationStream(
        appKey,
        variables,
        extraMessages,
        optionsOverride,
      );
    if (!this.providerObserver || !this.trace) {
      yield* factory();
      return;
    }
    const root = this.trace.currentSpan()
      ? undefined
      : this.startStandaloneTrace();
    let completed = false;
    let failed = false;
    try {
      yield* this.providerObserver.callStream(factory, root, (status) => {
        failed = status === 'error';
      });
      completed = true;
    } catch (error) {
      this.trace.finishTrace(root, 'failed', {
        status: 'error',
        error_code: 'PROVIDER_EXCEPTION',
      });
      throw error;
    } finally {
      this.trace.finishTrace(
        root,
        completed ? (failed ? 'failed' : 'partial') : 'cancelled',
        {
          status: completed ? (failed ? 'error' : 'ok') : 'cancelled',
        },
      );
    }
  }

  private async *runApplicationStream(
    appKey: string,
    variables?: Record<string, string>,
    extraMessages?: AIMessage[],
    optionsOverride?: AIRequestOptions,
  ): AsyncGenerator<AIStreamChunk> {
    const agentic = optionsOverride?.agenticStream === true;
    const startTime = Date.now();
    const callId = randomUUID();
    let lastChunk: AIStreamChunk | null = null;
    let resolvedConfigId: number | null = null;
    let deadline: AgentDeadline | undefined;
    let providerDispatched = false;
    let metered = false;
    let terminal = false;
    let quotaConsumed = false;
    let accumulatedContent = '';
    let pendingTerminal: AIStreamChunk | undefined;
    let resultUsage: AIResponse['usage'];
    // Only for the log row: neither reaches the consumer of the stream.
    let servedBy: string | undefined;
    let cachedPrompt: number | undefined;
    let contextBudget: AIStreamChunk['context_budget'];
    let tools: AIRequestOptions['tools'];
    let reservedOutputTokens = 0;
    const meter = agentic ? objectiveProviderMeter.getStore() : undefined;
    const recordMeter = async (usage: AIResponse['usage']) => {
      if (!meter || metered || !providerDispatched) return;
      metered = true;
      meter.observed = true;
      await meter.usage(usage, this.agentStreamCost(resolvedConfigId, usage));
    };

    try {
      const app = await this.prisma.ai_engine_applications.findUnique({
        where: { key: appKey },
      });

      if (!app) {
        lastChunk = { type: 'error', error: 'AI application not found' };
        yield lastChunk;
        return;
      }

      if (!app.is_active) {
        lastChunk = { type: 'error', error: 'AI application is disabled' };
        yield lastChunk;
        return;
      }

      // Subscription gate (log-only by default; throws in enforce mode).
      try {
        await this.runSubscriptionGate(appKey, app.ai_feature_category);
      } catch (err: any) {
        lastChunk = withFailureCause(
          {
            type: 'error' as const,
            error: err?.message ?? 'Subscription gate denied',
          },
          err,
        );
        yield lastChunk;
        return;
      }

      await this.checkRateLimit(app);

      resolvedConfigId = app.config_id || this.defaultConfigId;
      const provider = app.config_id
        ? this.providers.get(app.config_id)
        : this.getDefaultProvider();

      if (!provider) {
        lastChunk = { type: 'error', error: 'No AI provider configured' };
        yield lastChunk;
        return;
      }

      if (!provider.chatStream) {
        lastChunk = {
          type: 'error',
          error: 'Streaming not supported by this provider',
        };
        yield lastChunk;
        return;
      }

      if (
        agentic &&
        (provider.supportsMeteredAgentStream?.() !== true ||
          (resolvedConfigId !== null &&
            this.degradedAgentStreamConfigs.has(resolvedConfigId)))
      ) {
        lastChunk = {
          type: 'error',
          error:
            'Metered agent streaming is unavailable for this configuration',
          error_code: 'AI_STREAM_UNAVAILABLE',
          usage_state: 'unknown',
        };
        yield lastChunk;
        return;
      }

      let messages = this.applicationMessages(app, variables, extraMessages);
      const options = this.applicationOptions(app, optionsOverride);
      // Window, output reservation and budget belong to the config that
      // serves: recomputed from the untrimmed messages when the fallback
      // takes over (its window may be smaller than the primary's).
      const requestedMaxTokens = options.maxTokens;
      let untrimmedMessages: AIMessage[] = messages;
      const fitContextBudget = (configId: number | null) => {
        const settings = configId
          ? this.configSettings.get(configId)
          : undefined;
        const configured =
          settings?.agent_context_window_tokens ??
          settings?.context_window_tokens;
        const contextWindowTokens = configured ?? 32768;
        const maxOutputTokens =
          requestedMaxTokens ?? settings?.maxTokens ?? 1024;
        const budget = applyAgentContextBudget(
          untrimmedMessages,
          options.tools ?? [],
          { contextWindowTokens, maxOutputTokens },
        );
        options.maxTokens = maxOutputTokens;
        reservedOutputTokens = maxOutputTokens;
        messages = budget.messages;
        contextBudget = {
          estimated_input_tokens: budget.estimatedInputTokens,
          omitted_messages: budget.omittedMessages,
          context_window_tokens: contextWindowTokens,
          provenance: configured === undefined ? 'fallback' : 'configured',
          method: budget.method,
          // The compaction threshold stays under this config's hard ceiling.
          max_output_tokens: maxOutputTokens,
          compaction_percent: compactionPercentFor(
            contextWindowTokens,
            maxOutputTokens,
          ),
        };
      };
      if (agentic) {
        // Account for exactly the base override sent to the SDK, without
        // overriding later runtime/tenant/pending-approval system messages.
        if (options.systemPrompt) {
          const baseIndex = messages.findIndex(
            (message) => message.role === 'system',
          );
          if (baseIndex < 0)
            messages.unshift({ role: 'system', content: options.systemPrompt });
          else
            messages[baseIndex] = {
              ...messages[baseIndex],
              content: options.systemPrompt,
            };
          delete options.systemPrompt;
        }
        options.tools = canonicalAgentTools(options.tools);
        tools = options.tools;
        untrimmedMessages = messages;
        fitContextBudget(resolvedConfigId);
      }
      // Always own an abortable operation for H, including bare consumer return().
      deadline = createAgentOperation(
        agentic
          ? {
              ...options,
              signal: options.signal ?? new AbortController().signal,
            }
          : options,
      );
      if (deadline) {
        options.signal = deadline.signal;
        options.deadlineMs = deadline.deadlineMs;
      }

      let activeProvider: AIProvider = provider;
      let fallbackTarget = this.resolveFallbackTarget(app, resolvedConfigId, {
        stream: true,
        agentic,
      });
      // True once any frame reached the consumer: a fallback is then unsafe.
      let emitted = false;
      const isAbortCode = (code?: string) =>
        code === 'AGENT_CANCELLED' || code === 'AGENT_DEADLINE_EXCEEDED';

      while (true) {
        try {
          deadline?.assertCanStart();
          if (agentic) {
            if (meter) await meter.dispatch();
            deadline?.assertCanStart();
            providerDispatched = true;
          }
          const stream =
            this.providerObserver && this.trace?.currentSpan()
              ? this.providerObserver.attemptStream(
                  resolvedConfigId
                    ? this.configSettings.get(resolvedConfigId)
                    : undefined,
                  this.providerAttributes(resolvedConfigId, messages, options),
                  () => activeProvider.chatStream!(messages, options),
                )
              : activeProvider.chatStream!(messages, options);
          for await (const frame of agentDeadlineStream(stream, deadline)) {
            const { served_by, ...chunk } = frame;
            if (served_by) servedBy = served_by;
            if (chunk.usage?.cachedPromptTokens !== undefined) {
              const { cachedPromptTokens, ...clean } = chunk.usage;
              cachedPrompt = cachedPromptTokens;
              chunk.usage = clean;
            }
            if (agentic) {
              if (pendingTerminal)
                throw new Error('Provider emitted data after a terminal frame');
              // Only a complete terminal batch may become execution candidates.
              if (chunk.type === 'tool_call' || chunk.type === 'tool_result')
                throw new Error(
                  'Agent stream provider emitted a non-terminal tool call',
                );
              if (chunk.type === 'text')
                accumulatedContent += chunk.content ?? '';
              if (chunk.type === 'done' || chunk.type === 'error') {
                pendingTerminal = chunk;
                resultUsage = reportedAgentUsage(chunk.usage);
                continue;
              }
            }
            if (
              !agentic &&
              chunk.type === 'error' &&
              !emitted &&
              fallbackTarget &&
              !isAbortCode(chunk.error_code)
            )
              throw withFailureCause(
                new Error(chunk.error ?? 'Provider stream failed'),
                chunk,
              );
            lastChunk =
              chunk.type === 'done' && !agentic
                ? this.withStreamCost(chunk, resolvedConfigId)
                : chunk;
            emitted = true;
            yield lastChunk;
          }
          if (agentic) {
            if (!pendingTerminal)
              throw new Error(
                'Provider stream ended without a terminal result',
              );
            await recordMeter(resultUsage);
            if (pendingTerminal.type === 'error') {
              if (
                !emitted &&
                fallbackTarget &&
                !isAbortCode(pendingTerminal.error_code)
              )
                throw withFailureCause(
                  new Error(pendingTerminal.error ?? 'Provider stream failed'),
                  pendingTerminal,
                );
              lastChunk = {
                ...pendingTerminal,
                usage: resultUsage,
                usage_state: resultUsage ? 'reported' : 'unknown',
              };
              yield lastChunk;
              return;
            }
            if (!resultUsage) {
              if (resolvedConfigId !== null)
                this.degradedAgentStreamConfigs.add(resolvedConfigId);
              throw Object.assign(
                new Error('Provider stream completed without reported usage'),
                {
                  code: 'AI_STREAM_USAGE_UNAVAILABLE',
                },
              );
            }
            const completedCalls = validateAgentToolCalls(
              pendingTerminal.tool_calls ?? [],
              tools,
              options?.deferredTools,
            );
            if (
              (pendingTerminal.finish_reason === 'tool_calls' &&
                !completedCalls.length) ||
              (pendingTerminal.tool_calls?.length &&
                pendingTerminal.finish_reason !== 'tool_calls')
            )
              throw new Error('Incomplete agent tool batch');
            // Complete accounting before exposing done. Closing at this frame
            // cannot turn the inference into a free or cancelled provider attempt.
            await this.consumeSubscriptionQuota(
              app.ai_feature_category,
              resultUsage?.totalTokens ?? 0,
              {
                appKey: app.key ?? appKey,
                callId,
                poolTokens: resultUsage?.totalTokens ?? 0,
              },
            );
            quotaConsumed = true;
            terminal = true;
            const sanitized = this.sanitizeResponse(
              { success: true, content: accumulatedContent },
              this.isThinkingEnabled(resolvedConfigId),
            );
            lastChunk = {
              ...pendingTerminal,
              ...(completedCalls.length && { tool_calls: completedCalls }),
              usage: resultUsage,
              content: this.formatOutput(
                sanitized.content ?? '',
                app.output_format,
              ),
              usage_state: resultUsage ? 'reported' : 'unknown',
              context_budget: contextBudget,
            };
            lastChunk = this.withStreamCost(lastChunk, resolvedConfigId);
            yield lastChunk;
            return;
          }
        } catch (error: any) {
          // The fallback serves with ITS window: re-fit the budget first; a
          // request that cannot fit there is not retried on it.
          let fallbackFits = !!fallbackTarget;
          if (fallbackTarget && agentic && !emitted) {
            try {
              fitContextBudget(fallbackTarget.configId);
            } catch {
              fallbackFits = false;
            }
          }
          if (
            fallbackTarget &&
            fallbackFits &&
            !emitted &&
            !(deadline && isAgentAbort(error, deadline.signal))
          ) {
            // Close the failed primary attempt on its own config, then switch once.
            if (agentic) await recordMeter(resultUsage);
            this.logFailedPrimaryAttempt(
              appKey,
              resolvedConfigId,
              error?.message,
              startTime,
              error,
            );
            activeProvider = fallbackTarget.provider;
            resolvedConfigId = fallbackTarget.configId;
            fallbackTarget = null;
            pendingTerminal = undefined;
            accumulatedContent = '';
            resultUsage = undefined;
            providerDispatched = false;
            metered = false;
            continue;
          }
          lastChunk = {
            type: 'error',
            ...(agentic && {
              error_code:
                deadline && isAgentAbort(error, deadline.signal)
                  ? agentAbortFailure(error, deadline.signal).error_code
                  : error?.code === 'AI_STREAM_USAGE_UNAVAILABLE'
                    ? error.code
                    : 'AI_STREAM_INVALID',
              usage: resultUsage,
              usage_state: resultUsage
                ? ('reported' as const)
                : ('unknown' as const),
            }),
            error:
              deadline && isAgentAbort(error, deadline.signal)
                ? agentAbortFailure(error, deadline.signal).error
                : error.message,
          };
          if (!(deadline && isAgentAbort(error, deadline.signal)))
            withFailureCause(lastChunk, error);
          yield lastChunk;
        }
        break;
      }

      // Consume quota on successful completion.
      if (lastChunk?.type === 'done' && !quotaConsumed) {
        const usage = lastChunk.usage;
        const tokens =
          usage?.totalTokens ??
          (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0);
        await this.consumeSubscriptionQuota(app.ai_feature_category, tokens, {
          appKey: app.key ?? appKey,
          callId,
          poolTokens: tokens,
        });
      }
    } catch (error: any) {
      if (!agentic) throw error;
      lastChunk = {
        type: 'error',
        error: error?.message ?? 'Agent stream failed',
        error_code: error?.errorCode ?? error?.code ?? 'AI_STREAM_FAILED',
        usage_state: 'unknown',
      };
      withFailureCause(lastChunk, error);
      yield lastChunk;
    } finally {
      deadline?.dispose();
      try {
        if (agentic) await recordMeter(resultUsage);
      } finally {
        // Log after stream completes — always runs regardless of early returns
        const latencyMs = Date.now() - startTime;
        const context = RequestContextService.asyncLocalStorage.getStore();
        const configSettings = resolvedConfigId
          ? this.configSettings.get(resolvedConfigId)
          : undefined;

        const usage = agentic
          ? resultUsage
          : lastChunk?.type === 'done'
            ? lastChunk.usage
            : undefined;
        const cacheTokens = extractCacheTokens(usage);
        const logUsage =
          usage && cachedPrompt
            ? { ...usage, cachedPromptTokens: cachedPrompt }
            : usage;
        const legacyCostUsd = this.aiLoggingService.calculateCost(
          configSettings,
          usage?.promptTokens ?? 0,
          usage?.completionTokens ?? 0,
          cacheTokens.cache_read_tokens,
          cacheTokens.cache_creation_tokens,
          usage?.cost,
        );

        const costUsd = agentic
          ? this.agentStreamCost(resolvedConfigId, usage)
          : legacyCostUsd;
        const pricing = configSettings?.pricing;
        const knownRate = (value: unknown): value is number =>
          typeof value === 'number' && Number.isFinite(value) && value >= 0;
        const estimatedCostMicrousd =
          agentic &&
          providerDispatched &&
          !usage &&
          contextBudget &&
          knownRate(pricing?.input_per_1k) &&
          knownRate(pricing?.output_per_1k)
            ? Math.ceil(
                ((contextBudget.estimated_input_tokens * pricing.input_per_1k +
                  reservedOutputTokens * pricing.output_per_1k) /
                  1000) *
                  1_000_000,
              )
            : null;
        const status = agentic
          ? terminal
            ? 'success'
            : 'error'
          : lastChunk?.type === 'error'
            ? 'error'
            : 'success';
        this.aiLoggingService.logRequest({
          request_id:
            RequestContextService.asyncLocalStorage.getStore()?.request_id,
          ...this.observedLogFields(usage),
          app_key: appKey,
          config_id: resolvedConfigId ?? undefined,
          organization_id: context?.organization_id,
          store_id: context?.store_id,
          user_id: context?.user_id,
          model: agentic ? lastChunk?.model : undefined,
          provider: servedBy,
          ...logTokenColumns(logUsage),
          cost_usd: costUsd ?? 0,
          latency_ms: latencyMs,
          status,
          error_message:
            lastChunk?.type === 'error'
              ? lastChunk.error
              : agentic && !terminal
                ? 'Agent stream cancelled'
                : undefined,
          failure:
            status === 'error'
              ? (failureCauseOf(lastChunk) ??
                (agentic && !terminal ? { code: 'AGENT_CANCELLED' } : undefined))
              : undefined,
          input_preview: variables ? JSON.stringify(variables) : undefined,
          ...(agentic && {
            cost_source: 'logical_summary' as const,
            usage_observed: {
              prompt_tokens: usage?.promptTokens ?? null,
              completion_tokens: usage?.completionTokens ?? null,
              cache_read_tokens: usage?.cacheReadTokens ?? null,
              cache_creation_tokens: usage?.cacheCreationTokens ?? null,
            },
            telemetry_metadata: {
              streaming: true,
              usage_known: usage !== undefined,
              usage_source: usage ? 'provider' : 'unknown',
              billable: usage ? 'reported_usage' : 'unknown',
              context_tokens: contextBudget?.estimated_input_tokens ?? null,
              context_window_tokens:
                contextBudget?.context_window_tokens ?? null,
              context_budget_source: contextBudget?.provenance ?? null,
              omitted_messages: contextBudget?.omitted_messages ?? null,
              estimated_output_tokens: reservedOutputTokens,
              estimation_method: 'conservative_estimate',
              estimated_cost_microusd: estimatedCostMicrousd,
              cost_measurement:
                costUsd !== null
                  ? 'reported'
                  : estimatedCostMicrousd !== null
                    ? 'estimated'
                    : 'unknown',
              catalog_hash: hashTraceValue(tools ?? []),
              catalog_version: '1.1',
            },
          }),
        });
        if (agentic)
          this.eventEmitter.emit('ai.request.completed', {
            app_key: appKey,
            cost_usd: costUsd,
            latency_ms: latencyMs,
            status,
            organization_id: context?.organization_id,
            store_id: context?.store_id,
            usage_state: usage ? 'reported' : 'unknown',
          });
      }
    }
  }

  /** What one image takes from the store's balance, in approximate messages. */
  async imageCostText(): Promise<string | null> {
    if (!this.aiPool || !RequestContextService.getStoreId()) return null;
    return approxMessagesText((await this.aiPool.rates()).image);
  }

  async runImage(
    appKey: string,
    variables?: Record<string, string>,
    imageOptions?: AIImageRequestOptions,
    /**
     * QUI-1477 — an image is charged once it is delivered: `deliver` saves it
     * (when it throws, nothing is charged) and `chargeId` is a server-made id
     * that makes the retries of one job charge a single image.
     */
    delivery: {
      deliver?: (response: AIImageResponse) => Promise<void>;
      chargeId?: string;
    } = {},
  ): Promise<AIImageResponse> {
    const startTime = Date.now();
    const callId = randomUUID();
    let logStatus: 'success' | 'error' = 'error';
    let logResponse: AIImageResponse = {
      success: false,
      error: 'No attempt made',
    };
    let resolvedConfigId: number | null = null;

    try {
      const app = await this.prisma.ai_engine_applications.findUnique({
        where: { key: appKey },
      });

      if (!app) {
        throw new VendixHttpException(ErrorCodes.AI_APP_001);
      }

      if (!app.is_active) {
        throw new VendixHttpException(ErrorCodes.AI_APP_003);
      }

      await this.runSubscriptionGate(appKey, app.ai_feature_category, {
        images: 1,
      });
      await this.checkRateLimit(app);

      const { provider, configId } = this.resolveProviderForApp(app);
      resolvedConfigId = configId;

      if (!provider.generateImage) {
        logResponse = withFailureCause(
          {
            success: false,
            error: 'Image generation not supported by this provider',
          },
          { error_code: ErrorCodes.AI_REQUEST_001.code },
        );
        return logResponse;
      }

      const prompt = this.buildImagePrompt(app, variables);
      const response = await provider.generateImage(
        prompt,
        this.buildImageOptions(app, imageOptions),
      );

      logResponse = response;
      noteProviderOutcome(response, appKey);
      if (response.success) {
        logStatus = 'success';
        if (response.imageBase64) {
          await delivery.deliver?.(response);
          await this.consumeSubscriptionQuota(app.ai_feature_category, 1, {
            appKey: app.key ?? appKey,
            callId,
            poolUse: { use: 'image', amount: 1 },
            poolDedupId: delivery.chargeId,
          });
        }
      }

      return response;
    } catch (error: any) {
      // The provider answered: its usage stays in the log even if the image
      // could not be saved afterwards.
      if (logStatus !== 'success') {
        logResponse = withFailureCause(
          { success: false, error: error.message },
          error,
        );
      }
      throw error;
    } finally {
      const latencyMs = Date.now() - startTime;
      const context = RequestContextService.asyncLocalStorage.getStore();
      const configSettings = resolvedConfigId
        ? this.configSettings.get(resolvedConfigId)
        : undefined;

      const cacheTokens = extractCacheTokens(logResponse.usage);
      const costUsd = this.aiLoggingService.calculateCost(
        configSettings,
        logResponse.usage?.promptTokens ?? 0,
        logResponse.usage?.completionTokens ?? 0,
        cacheTokens.cache_read_tokens,
        cacheTokens.cache_creation_tokens,
        logResponse.usage?.cost,
      );

      this.aiLoggingService.logRequest({
        request_id:
          RequestContextService.asyncLocalStorage.getStore()?.request_id,
        ...this.observedLogFields(logResponse.usage),
        app_key: appKey,
        config_id: resolvedConfigId ?? undefined,
        organization_id: context?.organization_id,
        store_id: context?.store_id,
        user_id: context?.user_id,
        model: logResponse.model,
        prompt_tokens: logResponse.usage?.promptTokens ?? 0,
        completion_tokens: logResponse.usage?.completionTokens ?? 0,
        ...cacheTokens,
        cost_usd: costUsd,
        latency_ms: latencyMs,
        status: logStatus,
        error_message: logStatus === 'error' ? logResponse.error : undefined,
        failure: logStatus === 'error' ? failureCauseOf(logResponse) : undefined,
        input_preview: variables ? JSON.stringify(variables) : undefined,
      });

      this.eventEmitter.emit('ai.request.completed', {
        app_key: appKey,
        cost_usd: costUsd,
        latency_ms: latencyMs,
        status: logStatus,
        organization_id: context?.organization_id,
        store_id: context?.store_id,
      });
    }
  }

  async *runImageStream(
    appKey: string,
    variables?: Record<string, string>,
    imageOptions?: AIImageRequestOptions,
  ): AsyncGenerator<AIImageStreamChunk> {
    const startTime = Date.now();
    const callId = randomUUID();
    let lastChunk: AIImageStreamChunk | null = null;
    let completedChunk: AIImageStreamChunk | null = null;
    let resolvedConfigId: number | null = null;
    let featureCategory: string | null = null;

    try {
      const app = await this.prisma.ai_engine_applications.findUnique({
        where: { key: appKey },
      });

      if (!app) {
        lastChunk = { type: 'error', error: 'AI application not found' };
        yield lastChunk;
        return;
      }

      if (!app.is_active) {
        lastChunk = { type: 'error', error: 'AI application is disabled' };
        yield lastChunk;
        return;
      }

      featureCategory = app.ai_feature_category;

      try {
        await this.runSubscriptionGate(appKey, app.ai_feature_category, {
          images: 1,
        });
      } catch (err: any) {
        lastChunk = withFailureCause(
          {
            type: 'error' as const,
            error: err?.message ?? 'Subscription gate denied',
          },
          err,
        );
        yield lastChunk;
        return;
      }

      await this.checkRateLimit(app);

      const resolved = this.resolveProviderForApp(app);
      resolvedConfigId = resolved.configId;
      const provider = resolved.provider;
      if (!provider.generateImage) {
        lastChunk = {
          type: 'error',
          error: 'Image generation not supported by this provider',
        };
        yield lastChunk;
        return;
      }

      const prompt = this.buildImagePrompt(app, variables);
      const options = this.buildImageOptions(app, imageOptions);

      // QUI-1477 — runs when the consumer asks for the next chunk, i.e. once it
      // saved the image. If saving failed it never comes back and nothing is
      // charged. After `done` consumers stop reading, so it cannot wait.
      let charged = false;
      const chargeDelivered = async (chunk: AIImageStreamChunk) => {
        if (charged || !chunk.imageBase64) return;
        charged = true;
        await this.consumeSubscriptionQuota(app.ai_feature_category, 1, {
          appKey: app.key ?? appKey,
          callId,
          poolUse: { use: 'image', amount: 1 },
        });
      };

      if (provider.generateImageStream) {
        for await (const chunk of provider.generateImageStream(
          prompt,
          options,
        )) {
          lastChunk = chunk;
          if (chunk.type === 'completed') {
            completedChunk = chunk;
          }
          yield chunk;
          if (chunk.type === 'completed') await chargeDelivered(chunk);
          if (chunk.type === 'error') return;
        }
      } else if (provider.generateImage) {
        yield {
          type: 'progress',
          message: 'Generando imagen',
          model: options.model,
        };
        const response = await provider.generateImage(prompt, options);
        if (!response.success || !response.imageBase64) {
          lastChunk = withFailureCause(
            {
              type: 'error' as const,
              error: response.error || 'Image model did not return data',
            },
            response,
          );
          yield lastChunk;
          return;
        }
        completedChunk = {
          type: 'completed',
          imageBase64: response.imageBase64,
          usage: response.usage,
          model: response.model,
          revisedPrompt: response.revisedPrompt,
        };
        lastChunk = completedChunk;
        yield completedChunk;
        await chargeDelivered(completedChunk);
        lastChunk = {
          type: 'done',
          usage: response.usage,
          model: response.model,
        };
        yield lastChunk;
      } else {
        lastChunk = {
          type: 'error',
          error: 'Image generation not supported by this provider',
        };
        yield lastChunk;
        return;
      }
    } catch (error: any) {
      lastChunk = withFailureCause(
        { type: 'error' as const, error: error.message },
        error,
      );
      yield lastChunk;
    } finally {
      const latencyMs = Date.now() - startTime;
      const context = RequestContextService.asyncLocalStorage.getStore();
      const configSettings = resolvedConfigId
        ? this.configSettings.get(resolvedConfigId)
        : undefined;

      const usage = completedChunk?.usage;
      const cacheTokens = extractCacheTokens(usage);
      const costUsd = this.aiLoggingService.calculateCost(
        configSettings,
        usage?.promptTokens ?? 0,
        usage?.completionTokens ?? 0,
        cacheTokens.cache_read_tokens,
        cacheTokens.cache_creation_tokens,
        usage?.cost,
      );

      this.aiLoggingService.logRequest({
        request_id:
          RequestContextService.asyncLocalStorage.getStore()?.request_id,
        ...this.observedLogFields(usage),
        app_key: appKey,
        config_id: resolvedConfigId ?? undefined,
        organization_id: context?.organization_id,
        store_id: context?.store_id,
        user_id: context?.user_id,
        model: completedChunk?.model,
        prompt_tokens: usage?.promptTokens ?? 0,
        completion_tokens: usage?.completionTokens ?? 0,
        ...cacheTokens,
        cost_usd: costUsd,
        latency_ms: latencyMs,
        status: lastChunk?.type === 'error' ? 'error' : 'success',
        error_message:
          lastChunk?.type === 'error' ? lastChunk.error : undefined,
        failure:
          lastChunk?.type === 'error' ? failureCauseOf(lastChunk) : undefined,
        input_preview: variables ? JSON.stringify(variables) : undefined,
      });

      this.eventEmitter.emit('ai.request.completed', {
        app_key: appKey,
        cost_usd: costUsd,
        latency_ms: latencyMs,
        status: lastChunk?.type === 'error' ? 'error' : 'success',
        organization_id: context?.organization_id,
        store_id: context?.store_id,
        feature_category: featureCategory,
      });
    }
  }

  async getApplicationModelType(appKey: string): Promise<AIModelType> {
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key: appKey },
      select: { config_id: true, model_type: true },
    });

    if (!app) {
      throw new VendixHttpException(ErrorCodes.AI_APP_001);
    }

    // 1) Prefer the explicit model_type on the application row.
    if (app.model_type && this.isAIModelType(app.model_type)) {
      return app.model_type;
    }

    // 2) Fall back to the assigned/default config's model_type.
    const configId = app.config_id || this.defaultConfigId;

    if (configId) {
      const config = await this.prisma.ai_engine_configs.findUnique({
        where: { id: configId },
        select: { model_type: true, settings: true },
      });

      if (config?.model_type && this.isAIModelType(config.model_type)) {
        return config.model_type;
      }

      // 3) Legacy fallback: heuristic over the config's settings JSON.
      if (config) {
        return this.getModelTypeFromSettings(
          (config.settings as Record<string, any>) || {},
        );
      }
    }

    // 4) Legacy in-memory cache fallback (covers config rows still in cache).
    const cachedSettings = configId
      ? this.configSettings.get(configId)
      : undefined;

    if (cachedSettings) {
      return this.getModelTypeFromSettings(cachedSettings);
    }

    return 'text';
  }

  async getApplicationExecutionType(appKey: string): Promise<AIModelType> {
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key: appKey },
      select: { output_format: true, model_type: true },
    });

    if (!app) {
      throw new VendixHttpException(ErrorCodes.AI_APP_001);
    }

    const appModelType =
      app.model_type && this.isAIModelType(app.model_type)
        ? app.model_type
        : await this.getApplicationModelType(appKey);

    return this.resolveExecutionType(app.output_format, appModelType);
  }

  async runByApplicationType(
    appKey: string,
    variables?: Record<string, string>,
    extraMessages?: AIMessage[],
  ): Promise<
    | AIResponse
    | AIImageResponse
    | AIEmbeddingResponse
    | AIVideoResponse
    | AISpeechResponse
    | AITranscriptionResponse
    | AIRerankResponse
  > {
    const executionType = await this.getApplicationExecutionType(appKey);

    switch (executionType) {
      case 'image':
        return this.runImage(appKey, variables);
      case 'embedding':
        return this.runEmbedding(appKey, variables);
      case 'audio':
        return this.run(appKey, variables, extraMessages);
      case 'video':
        return this.runVideo(appKey, variables);
      case 'speech':
        return this.runSpeech(appKey, variables);
      case 'transcription':
        throw new VendixHttpException(
          ErrorCodes.AI_REQUEST_001,
          'Transcription applications require audio input; use runTranscription().',
        );
      case 'rerank':
        return this.runRerank(appKey, variables);
      case 'text':
      default:
        return this.run(appKey, variables, extraMessages);
    }
  }

  async runEmbedding(
    appKey: string,
    variables?: Record<string, string>,
    input?: string | string[],
  ): Promise<AIEmbeddingResponse> {
    const startTime = Date.now();
    const callId = randomUUID();
    let logStatus: 'success' | 'error' = 'error';
    let logResponse: AIEmbeddingResponse = {
      success: false,
      error: 'No attempt made',
    };
    let resolvedConfigId: number | null = null;
    let featureCategory: string | null = null;

    try {
      const { app, provider, configId } =
        await this.resolveApplicationExecution(appKey);
      resolvedConfigId = configId;
      featureCategory = app.ai_feature_category;

      if (!provider.generateEmbedding) {
        logResponse = withFailureCause(
          {
            success: false,
            error: 'Embeddings not supported by this provider',
          },
          { error_code: ErrorCodes.AI_REQUEST_001.code },
        );
        return logResponse;
      }

      const response = await provider.generateEmbedding(
        input || this.buildApplicationPrompt(app, variables),
      );

      logResponse = response;
      if (response.success) {
        logStatus = 'success';
        await this.consumeSubscriptionQuota(
          app.ai_feature_category,
          response.usage?.totalTokens ?? 1,
          {
            appKey: app.key ?? appKey,
            callId,
            poolTokens: response.usage?.totalTokens ?? 0,
          },
        );
      }

      return response;
    } catch (error: any) {
      logResponse = withFailureCause(
        { success: false, error: error.message },
        error,
      );
      throw error;
    } finally {
      this.logApplicationRequest({
        appKey,
        configId: resolvedConfigId,
        response: logResponse,
        status: logStatus,
        startTime,
        variables,
        featureCategory,
      });
    }
  }

  async runVideo(
    appKey: string,
    variables?: Record<string, string>,
    videoOptions?: AIVideoRequestOptions,
  ): Promise<AIVideoResponse> {
    const startTime = Date.now();
    const callId = randomUUID();
    let logStatus: 'success' | 'error' = 'error';
    let logResponse: AIVideoResponse = {
      success: false,
      error: 'No attempt made',
    };
    let resolvedConfigId: number | null = null;
    let featureCategory: string | null = null;

    try {
      const { app, provider, configId } =
        await this.resolveApplicationExecution(appKey);
      resolvedConfigId = configId;
      featureCategory = app.ai_feature_category;

      if (!provider.generateVideo) {
        logResponse = withFailureCause(
          {
            success: false,
            error: 'Video generation not supported by this provider',
          },
          { error_code: ErrorCodes.AI_REQUEST_001.code },
        );
        return logResponse;
      }

      const response = await provider.generateVideo(
        this.buildApplicationPrompt(app, variables),
        this.buildVideoOptions(app, videoOptions),
      );

      logResponse = response;
      if (response.success) {
        logStatus = 'success';
        await this.consumeSubscriptionQuota(app.ai_feature_category, 1, {
          appKey: app.key ?? appKey,
          callId,
        });
      }

      return response;
    } catch (error: any) {
      logResponse = withFailureCause(
        { success: false, error: error.message },
        error,
      );
      throw error;
    } finally {
      this.logApplicationRequest({
        appKey,
        configId: resolvedConfigId,
        response: logResponse,
        status: logStatus,
        startTime,
        variables,
        featureCategory,
      });
    }
  }

  async runSpeech(
    appKey: string,
    variables?: Record<string, string>,
    speechOptions?: AISpeechRequestOptions,
    /**
     * F8 T49 — a catalog voice lives on its own provider config. The app still
     * owns the gate, the rate limit and the log; only the provider that
     * synthesizes changes. Absent = the app's config, as before.
     */
    execution?: {
      configId?: number;
      /** Shared audio of the platform (voice fillers): no store pays it. */
      platformAudio?: boolean;
      /**
       * QUI-1477 — the audio is charged once it is delivered: `deliver` saves
       * it. When it throws, or answers `false` because nobody is listening any
       * more, nothing is charged.
       */
      deliver?: (response: AISpeechResponse) => Promise<void> | boolean;
      /**
       * QUI-1541 — audio generated ahead of the voice: charged when it starts
       * to sound, never when it resolves to `false`. The caller does not wait.
       */
      heard?: Promise<boolean>;
      /** Server-made id: the retries of one job charge a single audio. */
      chargeId?: string;
    },
  ): Promise<AISpeechResponse> {
    const startTime = Date.now();
    const callId = randomUUID();
    let logStatus: 'success' | 'error' = 'error';
    let logResponse: AISpeechResponse = {
      success: false,
      error: 'No attempt made',
    };
    let resolvedConfigId: number | null = null;
    let featureCategory: string | null = null;
    let speaker: AIProvider | undefined;
    let characters = 0;

    try {
      const storeId = RequestContextService.getStoreId();
      const resolved = await this.resolveApplicationExecution(appKey, {
        unheardSeconds: storeId ? this.unheardVoice.get(storeId) : undefined,
      });
      const app = resolved.app;
      let provider: AIProvider | undefined = resolved.provider;
      resolvedConfigId = resolved.configId;
      featureCategory = app.ai_feature_category;

      if (execution?.configId) {
        // No silent fallback to the app's provider: the voice id belongs to
        // the profile's provider and means nothing to another one.
        provider = this.providers.get(execution.configId);
        resolvedConfigId = execution.configId;
        if (!provider) {
          logResponse = {
            success: false,
            error: `Voice provider configuration ${execution.configId} is not loaded or inactive`,
          };
          return logResponse;
        }
      }

      if (!provider.generateSpeech) {
        logResponse = withFailureCause(
          {
            success: false,
            error: 'Speech generation not supported by this provider',
          },
          { error_code: ErrorCodes.AI_REQUEST_001.code },
        );
        return logResponse;
      }

      const spokenText = this.buildApplicationPrompt(app, variables);
      const speech = this.buildSpeechOptions(app, speechOptions);
      speaker = provider;
      characters = spokenText.length;
      const response = await provider.generateSpeech(spokenText, speech);

      logResponse = response;
      if (response.success) {
        logStatus = 'success';
        if (
          response.audioBase64 &&
          (await execution?.deliver?.(response)) !== false &&
          !execution?.platformAudio
        ) {
          const seconds = estimateSpeechSeconds(
            response.audioBase64,
            response.contentType ?? '',
            spokenText,
            speech.speed,
          );
          const charge = () =>
            this.consumeSubscriptionQuota(app.ai_feature_category, 1, {
              appKey: app.key ?? appKey,
              callId,
              poolUse: { use: 'voice', amount: seconds },
              poolDedupId: execution?.chargeId,
            });
          if (!execution?.heard) await charge();
          else {
            // Until it sounds, the next segment's balance check counts it.
            this.addUnheardVoice(storeId, seconds);
            void execution.heard
              .then((heard) => (heard ? charge() : undefined))
              .finally(() => this.addUnheardVoice(storeId, -seconds))
              .catch((error: unknown) =>
                this.logger.error(
                  `Heard audio could not be charged (${appKey}): ${(error as Error)?.message}`,
                ),
              );
          }
        }
      }

      return response;
    } catch (error: any) {
      // The provider answered: its usage stays in the log even if the audio
      // could not be saved afterwards.
      if (logStatus !== 'success') {
        logResponse = withFailureCause(
          { success: false, error: error.message },
          error,
        );
      }
      throw error;
    } finally {
      const spoke = logStatus === 'success';
      const usage = spoke
        ? this.speechUsage(resolvedConfigId, characters)
        : undefined;
      const logged = this.logApplicationRequest({
        appKey,
        configId: resolvedConfigId,
        response: { ...logResponse, usage },
        status: logStatus,
        startTime,
        variables,
        featureCategory,
      });
      if (
        spoke &&
        !usage &&
        logResponse.generationId &&
        speaker?.lookupGenerationCost
      )
        void this.completeSpeechCost(
          speaker,
          logResponse.generationId,
          logged,
        );
    }
  }

  async runTranscription(
    appKey: string,
    options: AITranscriptionRequestOptions,
    variables?: Record<string, string>,
    /** QUI-1477 — server-made id: the retries of one job charge once. */
    chargeId?: string,
  ): Promise<AITranscriptionResponse> {
    const startTime = Date.now();
    const callId = randomUUID();
    let logStatus: 'success' | 'error' = 'error';
    let logResponse: AITranscriptionResponse = {
      success: false,
      error: 'No attempt made',
    };
    let resolvedConfigId: number | null = null;
    let featureCategory: string | null = null;

    try {
      const { app, provider, configId } =
        await this.resolveApplicationExecution(appKey);
      resolvedConfigId = configId;
      featureCategory = app.ai_feature_category;

      if (!provider.transcribeAudio) {
        logResponse = withFailureCause(
          {
            success: false,
            error: 'Audio transcription not supported by this provider',
          },
          { error_code: ErrorCodes.AI_REQUEST_001.code },
        );
        return logResponse;
      }

      const response = await provider.transcribeAudio(options);

      logResponse = response;
      if (response.success) {
        logStatus = 'success';
        // Heard nothing = delivered nothing: silence is not charged.
        if (response.text?.trim()) {
          await this.consumeSubscriptionQuota(
            app.ai_feature_category,
            response.usage?.totalTokens ?? 1,
            {
              appKey: app.key ?? appKey,
              callId,
              poolUse: {
                use: 'dictation',
                amount: transcribedSeconds(response, options),
              },
              poolDedupId: chargeId,
            },
          );
        }
      }

      return response;
    } catch (error: any) {
      logResponse = withFailureCause(
        { success: false, error: error.message },
        error,
      );
      throw error;
    } finally {
      this.logApplicationRequest({
        appKey,
        configId: resolvedConfigId,
        response: logResponse,
        status: logStatus,
        startTime,
        variables,
        featureCategory,
      });
    }
  }

  async runRerank(
    appKey: string,
    variables?: Record<string, string>,
    rerankOptions?: Partial<AIRerankRequestOptions>,
  ): Promise<AIRerankResponse> {
    const startTime = Date.now();
    const callId = randomUUID();
    let logStatus: 'success' | 'error' = 'error';
    let logResponse: AIRerankResponse = {
      success: false,
      error: 'No attempt made',
    };
    let resolvedConfigId: number | null = null;
    let featureCategory: string | null = null;

    try {
      const { app, provider, configId } =
        await this.resolveApplicationExecution(appKey);
      resolvedConfigId = configId;
      featureCategory = app.ai_feature_category;

      if (!provider.rerank) {
        logResponse = withFailureCause(
          {
            success: false,
            error: 'Rerank not supported by this provider',
          },
          { error_code: ErrorCodes.AI_REQUEST_001.code },
        );
        return logResponse;
      }

      const response = await provider.rerank(
        this.buildRerankOptions(app, variables, rerankOptions),
      );

      logResponse = response;
      if (response.success) {
        logStatus = 'success';
        await this.consumeSubscriptionQuota(app.ai_feature_category, 1, {
          appKey: app.key ?? appKey,
          callId,
        });
      }

      return response;
    } catch (error: any) {
      logResponse = withFailureCause(
        { success: false, error: error.message },
        error,
      );
      throw error;
    } finally {
      this.logApplicationRequest({
        appKey,
        configId: resolvedConfigId,
        response: logResponse,
        status: logStatus,
        startTime,
        variables,
        featureCategory,
      });
    }
  }

  async getApplication(appKey: string) {
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key: appKey },
      include: {
        config: {
          select: { id: true, label: true, provider: true, model_id: true },
        },
      },
    });

    if (!app) {
      throw new VendixHttpException(ErrorCodes.AI_APP_001);
    }

    return app;
  }

  private applicationMessages(
    app: any,
    variables?: Record<string, string>,
    extraMessages?: AIMessage[],
  ): AIMessage[] {
    const turn = fillTurnContext(
      app.system_prompt,
      variables,
      extraMessages ?? [],
    );
    return [
      ...(app.system_prompt
        ? [
            {
              role: 'system' as const,
              content: this.interpolate(app.system_prompt, turn.variables),
            },
          ]
        : []),
      ...(app.prompt_template
        ? [
            {
              role: 'user' as const,
              content: this.interpolate(app.prompt_template, variables),
            },
          ]
        : []),
      ...turn.messages,
    ];
  }

  private applicationOptions(
    app: any,
    override?: AIRequestOptions,
  ): AIRequestOptions {
    return {
      ...(app.temperature !== null
        ? { temperature: Number(app.temperature) }
        : {}),
      ...(app.max_tokens !== null ? { maxTokens: app.max_tokens } : {}),
      ...override,
    };
  }

  /**
   * The provider-billed cost (OpenRouter `usage.cost`) wins (T5, R21).
   * Otherwise missing pricing or cache counters are unknown, never a
   * fictitious free call.
   */
  private agentStreamCost(
    configId: number | null,
    usage: AIResponse['usage'],
  ): number | null {
    if (!usage) return null;
    const valid = (value: unknown): value is number =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0;
    if (valid(usage.cost)) return Number(usage.cost.toFixed(8));
    const settings = configId ? this.configSettings.get(configId) : undefined;
    const pricing = settings?.pricing;
    if (
      !pricing ||
      !valid(usage.promptTokens) ||
      !valid(usage.completionTokens) ||
      (usage.promptTokens > 0 && !valid(pricing.input_per_1k)) ||
      (usage.completionTokens > 0 && !valid(pricing.output_per_1k)) ||
      ((usage.cacheReadTokens ?? 0) > 0 && !valid(pricing.cache_read_per_1k)) ||
      ((usage.cacheCreationTokens ?? 0) > 0 &&
        !valid(pricing.cache_creation_per_1k)) ||
      (pricing.cache_read_per_1k !== undefined &&
        usage.cacheReadTokens === undefined) ||
      (pricing.cache_creation_per_1k !== undefined &&
        usage.cacheCreationTokens === undefined)
    )
      return null;
    return this.aiLoggingService.calculateCost(
      settings,
      usage.promptTokens,
      usage.completionTokens,
      usage.cacheReadTokens ?? 0,
      usage.cacheCreationTokens ?? 0,
    );
  }

  private safeProviderError(error: string | undefined): string | undefined {
    return 'PROVIDER_ERROR';
  }

  private async observeProviderCall(
    appKey: string | undefined,
    callback: () => Promise<AIResponse>,
  ): Promise<AIResponse> {
    if (!this.providerObserver || !this.trace) return callback();
    if (this.trace.currentSpan()) {
      return this.providerObserver.call(
        { call_reason: appKey ? 'application' : 'direct' },
        callback,
      );
    }
    const root = this.startStandaloneTrace();
    if (!root) return callback();
    try {
      const result = await this.trace.run(root, () =>
        this.providerObserver!.call(
          { call_reason: appKey ? 'application' : 'direct' },
          callback,
        ),
      );
      if (!result.success)
        this.trace.finishTrace(root, 'failed', { status: 'error' });
      return result;
    } catch (error) {
      this.trace.finishTrace(root, 'failed', {
        status: 'error',
        error_code: 'PROVIDER_EXCEPTION',
      });
      throw error;
    } finally {
      // An inference is not proof of a completed business task.
      this.trace.finishTrace(root, 'partial');
    }
  }

  private async withProviderDeadline(
    options: AIRequestOptions | undefined,
    callback: (scoped: AIRequestOptions | undefined) => Promise<AIResponse>,
  ): Promise<AIResponse> {
    const deadline = createAgentOperation(options);
    if (!deadline) return callback(options);
    try {
      const scoped = {
        ...options,
        signal: deadline.signal,
        deadlineMs: deadline.deadlineMs,
      };
      return await deadline.run(() => callback(scoped));
    } catch (error) {
      if (!isAgentAbort(error, deadline.signal)) throw error;
      return agentAbortFailure(error, deadline.signal);
    } finally {
      deadline.dispose();
    }
  }

  private async waitForProviderRetry(
    delayMs: number,
    options: AIRequestOptions,
  ): Promise<void> {
    const deadline = createAgentOperation(options);
    if (!deadline)
      return new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      // A backoff that fills the entire remaining budget cannot lead to work.
      deadline.assertCanStart(delayMs + 1);
      await deadline.run(
        () =>
          new Promise<void>((resolve, reject) => {
            const abort = () => {
              clearTimeout(timer);
              reject(deadline.signal.reason);
            };
            const timer = setTimeout(() => {
              deadline.signal.removeEventListener('abort', abort);
              resolve();
            }, delayMs);
            deadline.signal.addEventListener('abort', abort, { once: true });
            if (deadline.signal.aborted) abort();
          }),
      );
    } finally {
      deadline.dispose();
    }
  }

  private async observeProviderAttempt(
    configId: number | null,
    messages: AIMessage[],
    options: AIRequestOptions | undefined,
    callback: () => Promise<AIResponse>,
    dispatchNumber = 1,
  ): Promise<AIResponse> {
    const execute = () =>
      !this.providerObserver || !this.trace?.currentSpan()
        ? callback()
        : this.providerObserver.attempt(
            configId ? this.configSettings.get(configId) : undefined,
            {
              ...this.providerAttributes(configId, messages, options),
              dispatch_number: dispatchNumber,
            },
            callback,
          );
    if (options?.signal?.aborted)
      return agentAbortFailure(undefined, options.signal);
    const meter = objectiveProviderMeter.getStore();
    if (meter) await meter.dispatch();
    if (options?.signal?.aborted)
      return agentAbortFailure(undefined, options.signal);
    const response = await execute();
    if (options?.signal?.aborted)
      return agentAbortFailure(undefined, options.signal);
    if (meter) {
      meter.observed = true;
      const usage = response.usage;
      const settings = configId ? this.configSettings.get(configId) : undefined;
      await meter.usage(
        usage,
        usage && (settings?.pricing || usage.cost !== undefined)
          ? this.aiLoggingService.calculateCost(
              settings,
              usage.promptTokens,
              usage.completionTokens,
              usage.cacheReadTokens,
              usage.cacheCreationTokens,
              usage.cost,
            )
          : null,
      );
    }
    return response;
  }

  private providerAttributes(
    configId: number | null,
    messages: AIMessage[],
    options?: AIRequestOptions,
  ) {
    const tools = options?.tools ?? [];
    return {
      config_hash: configId
        ? (this.configFingerprints.get(configId) ??
          hashTraceValue({
            config_id: configId,
            settings: this.configSettings.get(configId),
          }))
        : null,
      prompt_hash: hashTraceValue(messages),
      options_hash: hashTraceValue(options ?? {}),
      catalog_hash: hashTraceValue(tools),
      tool_count: tools.length,
      catalog_version: options?.agenticStream ? '1.1' : '1',
      definition_tokens: null,
      context_tokens: null,
    };
  }

  private startStandaloneTrace() {
    // Never borrow a tenant from the historical static RequestContext fallback.
    const context = RequestContextService.asyncLocalStorage.getStore();
    return context?.organization_id && context.store_id
      ? this.trace?.startTrace({
          kind: 'tenant',
          organization_id: context.organization_id,
          store_id: context.store_id,
          user_id: context.user_id,
          request_id: context.request_id,
          surface: 'api',
          agent: 'engine',
        })
      : undefined;
  }

  /**
   * One ai_engine_logs row per background provider call (capability probe),
   * identifiable by `app_key`/`telemetry_metadata.purpose`. Tenant fields come
   * from the request context only if one exists; none are invented.
   */
  private logBackgroundUsage(
    configId: number,
    settings: Record<string, any> | undefined,
    record: AIBackgroundUsageRecord,
  ): void {
    const context = RequestContextService.asyncLocalStorage.getStore();
    const promptTokens = record.usage?.promptTokens ?? 0;
    const completionTokens = record.usage?.completionTokens ?? 0;
    const cacheTokens = extractCacheTokens(record.usage);
    void this.aiLoggingService.logRequest({
      app_key: record.purpose,
      telemetry_metadata: { purpose: record.purpose, background: true },
      config_id: configId,
      organization_id: context?.organization_id,
      store_id: context?.store_id,
      user_id: context?.user_id,
      model: record.model,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      ...cacheTokens,
      cost_usd: this.aiLoggingService.calculateCost(
        settings,
        promptTokens,
        completionTokens,
        cacheTokens.cache_read_tokens,
        cacheTokens.cache_creation_tokens,
        record.usage?.cost,
      ),
      latency_ms: record.latencyMs,
      status: 'success',
    });
  }

  /**
   * F6 columns of the `run()` log row: provider `finish_reason`, the caller
   * attempt and why the caller will reject the answer. Pure bookkeeping: a
   * failing caller validator leaves `validation_error` empty and never
   * reaches the call (this runs in `finally`, so it must not throw).
   */
  private runLogAnnotations(
    status: 'success' | 'error',
    response: AIResponse,
    context?: AIRunLogContext,
  ): { finish_reason?: string; attempt?: number; validation_error?: string } {
    const out: {
      finish_reason?: string;
      attempt?: number;
      validation_error?: string;
    } = {};
    try {
      if (typeof response.finish_reason === 'string') {
        out.finish_reason = response.finish_reason;
      }
      if (typeof context?.attempt === 'number') out.attempt = context.attempt;
      if (
        status === 'success' &&
        response.finish_reason !== 'length' &&
        typeof context?.validate === 'function'
      ) {
        const verdict = context.validate(response.content ?? '');
        if (typeof verdict === 'string' && verdict) {
          out.validation_error = verdict;
        }
      }
    } catch {
      // Annotation is best effort; the call already has its answer.
    }
    return out;
  }

  private observedLogFields(usage: AIResponse['usage']) {
    const observed = this.providerObserver?.observedUsage(usage);
    return {
      cost_source: 'logical_summary' as const,
      usage_observed: {
        prompt_tokens: observed?.promptTokens ?? null,
        completion_tokens: observed?.completionTokens ?? null,
        cache_read_tokens: observed?.cacheReadTokens ?? null,
        cache_creation_tokens: observed?.cacheCreationTokens ?? null,
      },
    };
  }

  private buildImagePrompt(
    app: any,
    variables?: Record<string, string>,
  ): string {
    const parts: string[] = [];

    if (app.system_prompt) {
      parts.push(this.interpolate(app.system_prompt, variables));
    }

    if (app.prompt_template) {
      parts.push(this.interpolate(app.prompt_template, variables));
    }

    if (parts.length > 0) return parts.join('\n\n');
    return variables ? JSON.stringify(variables) : '';
  }

  private buildApplicationPrompt(
    app: any,
    variables?: Record<string, string>,
  ): string {
    return this.buildImagePrompt(app, variables);
  }

  private buildImageOptions(
    app: any,
    overrides?: AIImageRequestOptions,
  ): AIImageRequestOptions {
    const metadata = (app.metadata as Record<string, any> | null) || {};
    const imageConfig = metadata.image_generation || metadata;

    return {
      model:
        overrides?.model ||
        imageConfig.image_model ||
        imageConfig.model ||
        undefined,
      responseModel:
        overrides?.responseModel || imageConfig.response_model || undefined,
      size: overrides?.size || imageConfig.size || '1024x1024',
      quality: overrides?.quality || imageConfig.quality || 'auto',
      outputFormat:
        overrides?.outputFormat || imageConfig.output_format || 'png',
      outputCompression:
        overrides?.outputCompression ?? imageConfig.output_compression,
      background: overrides?.background || imageConfig.background || 'auto',
      partialImages:
        overrides?.partialImages ?? imageConfig.partial_images ?? 2,
      inputFidelity:
        overrides?.inputFidelity || imageConfig.input_fidelity || undefined,
      action:
        overrides?.action ||
        imageConfig.action ||
        (overrides?.referenceImages?.length ? 'auto' : 'generate'),
      referenceImages: overrides?.referenceImages,
    };
  }

  private buildVideoOptions(
    app: any,
    overrides?: AIVideoRequestOptions,
  ): AIVideoRequestOptions {
    const metadata = (app.metadata as Record<string, any> | null) || {};
    const videoConfig = metadata.video_generation || metadata;

    return {
      model: overrides?.model || videoConfig.video_model || videoConfig.model,
      aspectRatio:
        overrides?.aspectRatio ||
        videoConfig.aspect_ratio ||
        videoConfig.aspectRatio,
      duration: overrides?.duration ?? videoConfig.duration,
      resolution: overrides?.resolution || videoConfig.resolution,
      callbackUrl:
        overrides?.callbackUrl ||
        videoConfig.callback_url ||
        videoConfig.callbackUrl,
      pollUntilComplete:
        overrides?.pollUntilComplete ?? videoConfig.poll_until_complete,
      pollIntervalMs: overrides?.pollIntervalMs ?? videoConfig.poll_interval_ms,
      maxPollAttempts:
        overrides?.maxPollAttempts ?? videoConfig.max_poll_attempts,
      provider: overrides?.provider || videoConfig.provider,
    };
  }

  private buildSpeechOptions(
    app: any,
    overrides?: AISpeechRequestOptions,
  ): AISpeechRequestOptions {
    const metadata = (app.metadata as Record<string, any> | null) || {};
    const speechConfig = metadata.speech || metadata;

    return {
      model:
        overrides?.model || speechConfig.speech_model || speechConfig.model,
      voice: overrides?.voice || speechConfig.voice,
      responseFormat:
        overrides?.responseFormat ||
        speechConfig.response_format ||
        speechConfig.responseFormat,
      speed: overrides?.speed ?? speechConfig.speed,
      // `??` y no `||`: un `vol` de 0 es un valor legítimo (silencio) y con `||`
      // caería al de la config, que es lo contrario de lo que el operador pidió.
      vol: overrides?.vol ?? speechConfig.vol,
      provider: overrides?.provider || speechConfig.provider,
    };
  }

  private buildRerankOptions(
    app: any,
    variables?: Record<string, string>,
    overrides?: Partial<AIRerankRequestOptions>,
  ): AIRerankRequestOptions {
    const metadata = (app.metadata as Record<string, any> | null) || {};
    const rerankConfig = metadata.rerank || metadata;
    const fallbackQuery = this.buildApplicationPrompt(app, variables);

    return {
      model:
        overrides?.model || rerankConfig.rerank_model || rerankConfig.model,
      query:
        overrides?.query ||
        rerankConfig.query ||
        fallbackQuery ||
        'Vendix connection test',
      documents: overrides?.documents ||
        rerankConfig.documents || ['Vendix connection test', 'Other document'],
      topN: overrides?.topN ?? rerankConfig.top_n ?? rerankConfig.topN,
      provider: overrides?.provider || rerankConfig.provider,
    };
  }

  /**
   * QUI-1541 — seconds of voice generated ahead and not charged yet, by store.
   * In this process only: the answer that generates them also speaks them.
   */
  private readonly unheardVoice = new Map<number, number>();

  private addUnheardVoice(storeId: number | undefined, seconds: number): void {
    if (!storeId) return;
    const total = (this.unheardVoice.get(storeId) ?? 0) + seconds;
    // Not exactly 0 after adding and removing decimals.
    if (total > 0.001) this.unheardVoice.set(storeId, total);
    else this.unheardVoice.delete(storeId);
  }

  private async resolveApplicationExecution(
    appKey: string,
    gate: { unheardSeconds?: number } = {},
  ): Promise<{
    app: any;
    provider: AIProvider;
    configId: number | null;
  }> {
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key: appKey },
    });

    if (!app) {
      throw new VendixHttpException(ErrorCodes.AI_APP_001);
    }

    if (!app.is_active) {
      throw new VendixHttpException(ErrorCodes.AI_APP_003);
    }

    await this.runSubscriptionGate(appKey, app.ai_feature_category, gate);
    await this.checkRateLimit(app);

    const configId = app.config_id || this.defaultConfigId;
    const provider = app.config_id
      ? this.providers.get(app.config_id)
      : this.getDefaultProvider();

    if (!provider) {
      throw new VendixHttpException(
        app.config_id ? ErrorCodes.AI_CONFIG_001 : ErrorCodes.AI_PROVIDER_002,
      );
    }

    return { app, provider, configId };
  }

  private logApplicationRequest(params: {
    appKey: string;
    configId: number | null;
    response: {
      model?: string;
      served_by?: string;
      usage?: AIResponse['usage'];
      error?: string;
    };
    status: 'success' | 'error';
    startTime: number;
    variables?: Record<string, string>;
    featureCategory?: string | null;
  }): Promise<number | undefined> {
    const latencyMs = Date.now() - params.startTime;
    const context = RequestContextService.asyncLocalStorage.getStore();
    const configSettings = params.configId
      ? this.configSettings.get(params.configId)
      : undefined;
    const usage = params.response.usage;

    const cacheTokens = extractCacheTokens(usage);
    const costUsd = this.aiLoggingService.calculateCost(
      configSettings,
      usage?.promptTokens ?? 0,
      usage?.completionTokens ?? 0,
      cacheTokens.cache_read_tokens,
      cacheTokens.cache_creation_tokens,
      usage?.cost,
    );

    const logged = this.aiLoggingService.logRequest({
      request_id:
        RequestContextService.asyncLocalStorage.getStore()?.request_id,
      ...this.observedLogFields(usage),
      app_key: params.appKey,
      config_id: params.configId ?? undefined,
      organization_id: context?.organization_id,
      store_id: context?.store_id,
      user_id: context?.user_id,
      model: params.response.model,
      provider: params.response.served_by,
      ...logTokenColumns(usage),
      cost_usd: costUsd,
      latency_ms: latencyMs,
      status: params.status,
      error_message:
        params.status === 'error' ? params.response.error : undefined,
      failure:
        params.status === 'error'
          ? failureCauseOf(params.response)
          : undefined,
      input_preview: params.variables
        ? JSON.stringify(params.variables)
        : undefined,
    });

    this.eventEmitter.emit('ai.request.completed', {
      app_key: params.appKey,
      cost_usd: costUsd,
      latency_ms: latencyMs,
      status: params.status,
      organization_id: context?.organization_id,
      store_id: context?.store_id,
      feature_category: params.featureCategory,
    });
    return Promise.resolve(logged);
  }

  /**
   * What a synthesis cost by the operator's price list
   * (`settings.pricing.speech_per_1k_chars`, USD), when there is one. Voice
   * providers bill per character and none returns the cost with the audio.
   */
  private speechUsage(
    configId: number | null,
    characters: number,
  ): AIResponse['usage'] {
    const rate = configId
      ? this.configSettings.get(configId)?.pricing?.speech_per_1k_chars
      : undefined;
    return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0
      ? {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          cost: (characters / 1000) * rate,
        }
      : undefined;
  }

  /**
   * QUI-1474: asks the router, after the audio is delivered, what the call
   * cost. Never delays or breaks the voice; without an answer the row stays as
   * it was (cost 0 = unpriced in the cost report).
   */
  private async completeSpeechCost(
    provider: AIProvider,
    generationId: string,
    logged: Promise<number | undefined>,
  ): Promise<void> {
    try {
      const id = await logged;
      if (typeof id !== 'number') return;
      for (const wait of LATE_COST_WAITS_MS) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, wait).unref?.();
        });
        const found = await provider
          .lookupGenerationCost!(generationId)
          .catch(() => null);
        if (!found) continue;
        await this.aiLoggingService.completeCost(id, {
          cost_usd: found.cost,
          provider: found.served_by,
        });
        return;
      }
    } catch {
      this.logger.warn('Voice cost lookup failed');
    }
  }

  /**
   * @deprecated Legacy fallback for AI configs that have not yet been
   * backfilled with the explicit `model_type` column. New code should rely on
   * `ai_engine_configs.model_type` / `ai_engine_applications.model_type`
   * directly via `getApplicationModelType`. Kept only to keep unmigrated rows
   * functional.
   */
  private getModelTypeFromSettings(settings: Record<string, any>): AIModelType {
    const modelType = settings?.model_type || settings?.modelType;

    if (this.isAIModelType(modelType)) {
      return modelType;
    }

    if (
      settings?.image_generation_mode !== undefined ||
      settings?.image_endpoint !== undefined ||
      settings?.image_model !== undefined ||
      settings?.modalities?.includes?.('image') === true
    ) {
      return 'image';
    }

    return 'text';
  }

  private resolveExecutionType(
    outputFormat: string,
    modelType: AIModelType,
  ): AIModelType {
    if (this.isAIModelType(outputFormat) && outputFormat !== 'text') {
      return outputFormat;
    }

    if (modelType !== 'text') {
      return modelType;
    }

    return 'text';
  }

  private isAIModelType(value: unknown): value is AIModelType {
    return (
      typeof value === 'string' &&
      [
        'text',
        'image',
        'embedding',
        'audio',
        'video',
        'rerank',
        'speech',
        'transcription',
      ].includes(value)
    );
  }

  private interpolate(
    template: string,
    variables?: Record<string, string>,
  ): string {
    if (!variables) return template;
    return template.replace(
      /\{\{(\w+)\}\}/g,
      (_, key) => variables[key] ?? `{{${key}}}`,
    );
  }

  private async checkRateLimit(app: any): Promise<void> {
    const rateLimit = app.rate_limit as {
      maxRequests?: number;
      windowSeconds?: number;
    } | null;

    if (!rateLimit?.maxRequests || !rateLimit?.windowSeconds) return;

    const key = `ai:ratelimit:${app.key}`;

    const pipeline = this.redis.pipeline();
    pipeline.incr(key);
    pipeline.expire(key, rateLimit.windowSeconds);
    const results = await pipeline.exec();

    const current = (results?.[0]?.[1] as number) || 0;

    if (current > rateLimit.maxRequests) {
      throw new VendixHttpException(ErrorCodes.AI_APP_004);
    }
  }

  private isThinkingEnabled(configId: number | null): boolean {
    if (!configId) return false;
    const settings = this.configSettings.get(configId);
    return !!settings?.thinking;
  }

  private sanitizeResponse(response: AIResponse, thinking = false): AIResponse {
    if (response.success && response.content && !thinking) {
      response.content = response.content
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
    }
    return response;
  }

  /**
   * Invoke SubscriptionAccessService gate for the current request's store.
   * - No storeId in context → skip (treated as internal caller).
   * - featureCategory not a valid AIFeatureKey → skip (legacy app not
   *   categorized yet).
   * - ENFORCE when SubscriptionGateConfig.isEnforce() is true;
   *   log-only (default) otherwise.
   */
  private async runSubscriptionGate(
    appKey: string,
    featureCategory: string | null,
    opts: {
      stateOnly?: boolean;
      images?: number;
      unheardSeconds?: number;
    } = {},
  ): Promise<void> {
    // §8.2 (u1-02): `state_only` (already restricted to the closed list)
    // replaces the plan feature gate by the subscription state gate. The
    // pool gate is the same for everyone.
    if (opts.stateOnly) await this.runStateGate(appKey);
    else await this.runPlanGate(appKey, featureCategory);
    await this.runAiPoolGate(featureCategory, opts.images, opts.unheardSeconds);
  }

  /**
   * Importador universal §8.2 (u1-02, D3): the subscription STATE only, with
   * the same policy as `StoreOperationsGuard` (`canUseModule`; grace stays a
   * warning). No plan feature, no `async_queue` entitlement. A block throws
   * the code of its reason (`SUBSCRIPTION_00x`) with `details.gate = 'state'`.
   */
  private async runStateGate(appKey: string): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return; // internal caller
    let result: Awaited<ReturnType<SubscriptionAccessService['canUseModule']>>;
    try {
      result = await this.subscriptionAccess.canUseModule(storeId, 'imports');
    } catch (err) {
      this.logger.error(
        `AI_GATE_ERROR appKey=${appKey} gate=state err=${(err as Error).message}`,
      );
      if (this.gateConfig.isEnforce()) {
        throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_INTERNAL_ERROR);
      }
      return;
    }

    this.logger.log(
      JSON.stringify({
        event: 'AI_GATE_CHECK',
        gate: 'state',
        appKey,
        storeId,
        allowed: result.allowed,
        mode: result.mode,
        reason: result.reason,
        state: result.subscription_state,
        enforce: this.gateConfig.isEnforce(),
      }),
    );

    if (result.mode === 'block' && this.gateConfig.isEnforce()) {
      // Widened index: the literal union of every ErrorCodes entry hits TS2590.
      const entry: ErrorCodeEntry =
        (result.reason
          ? (ErrorCodes as Record<string, ErrorCodeEntry>)[result.reason]
          : undefined) ?? ErrorCodes.SUBSCRIPTION_004;
      throw new VendixHttpException(entry, undefined, {
        gate: 'state',
        subscription_state: result.subscription_state,
        plan_id: result.plan_id ?? null,
        has_record: result.has_record,
      });
    }
  }

  /**
   * cuotas-ia-planes (S1, S3): the store's single AI token pool. 100 % of
   * any window (5 h, week, month) pauses every AI call of the store with
   * `AI_POOL_001` (429) naming the window and when it is back. Embeddings
   * stay outside (platform indexing, decision 2026-11-24).
   */
  private async runAiPoolGate(
    featureCategory: string | null,
    images?: number,
    unheardSeconds?: number,
  ): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId || !this.aiPool) return;
    if (featureCategory === 'rag_embeddings') return;
    // QUI-1477: an image has to fit in what is left before it is created.
    if (images) await this.aiPool.assertAvailable(storeId, { images });
    else if (unheardSeconds)
      await this.aiPool.assertAvailable(storeId, { unheardSeconds });
    else await this.aiPool.assertAvailable(storeId);
  }

  private async runPlanGate(
    appKey: string,
    featureCategory: string | null,
  ): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return; // internal caller
    if (!featureCategory || !isAIFeatureKey(featureCategory)) {
      // F2: en rutas de tienda nunca hay skip silencioso. Tras F1 la columna
      // es NOT NULL con backfill, así que esto solo cubre valores legacy no
      // mapeados; se observa como denegado y bloquea en enforce.
      this.logger.log(
        JSON.stringify({
          event: 'AI_GATE_CHECK',
          appKey,
          storeId,
          feature: featureCategory ?? null,
          allowed: false,
          mode: 'block',
          reason: 'unmapped_feature_category',
          enforce: this.gateConfig.isEnforce(),
        }),
      );
      if (this.gateConfig.isEnforce()) {
        throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_005, undefined, {
          app_key: appKey,
          feature_category: featureCategory ?? null,
        });
      }
      return;
    }
    const feature = featureCategory;

    let result: Awaited<
      ReturnType<SubscriptionAccessService['canUseAIFeature']>
    >;
    try {
      result = await this.subscriptionAccess.canUseAIFeature(storeId, feature);
    } catch (err) {
      this.logger.error(
        `AI_GATE_ERROR appKey=${appKey} feature=${feature} err=${(err as Error).message}`,
      );
      if (this.gateConfig.isEnforce()) {
        throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_INTERNAL_ERROR);
      }
      return;
    }

    this.logger.log(
      JSON.stringify({
        event: 'AI_GATE_CHECK',
        appKey,
        storeId,
        feature,
        allowed: result.allowed,
        mode: result.mode,
        reason: result.reason,
        state: result.subscription_state,
        enforce: this.gateConfig.isEnforce(),
      }),
    );

    if (result.mode === 'block' && this.gateConfig.isEnforce()) {
      const key =
        (result.reason as keyof typeof ErrorCodes) ?? 'SUBSCRIPTION_005';
      const entry = ErrorCodes[key] ?? ErrorCodes.SUBSCRIPTION_005;
      const details = {
        subscription_state: result.subscription_state,
        plan_id: result.plan_id ?? null,
        has_record: result.has_record,
      };
      throw new VendixHttpException(entry, undefined, details);
    }
  }

  /**
   * Consume subscription quota after a successful provider call.
   * Best-effort: never throws, any Redis failure is logged by the service.
   */
  private async consumeSubscriptionQuota(
    featureCategory: string | null,
    units: number,
    opts: {
      appKey?: string | null;
      callId?: string;
      /** Real tokens of the call, for the store's AI pool (cuotas-ia-planes). */
      poolTokens?: number;
      /** A use with an equivalence instead of tokens (QUI-1477). */
      poolUse?: { use: AiPoolUse; amount: number };
      /** Message or file the call belongs to (defaults to the request). */
      poolMessageId?: string;
      /** Per-provider-call dedup id of the pool (defaults to `callId`). */
      poolCallId?: string;
      /** Stable, exact pool dedup id (`AIRequestOptions.poolDedupId`). */
      poolDedupId?: string;
      /** `planGate: 'state_only'` (§8.2): charge the pool, count no plan units. */
      skipPlanUnits?: boolean;
    } = {},
  ): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;
    if (!featureCategory) return;
    // Embeddings are platform enrichment, never a billed store feature
    // (decision del dueño, 2026-11-24): no se consumen contadores ni topes, así
    // que una tienda sin cupo de IA no puede romper su indexación.
    if (featureCategory === 'rag_embeddings') return;

    // cuotas-ia-planes (S1): every token of the store goes to ONE pool,
    // whatever the app (Vex, Vexi, workflows, tools, editors).
    await this.consumeAiPool(storeId, featureCategory, opts);
    if (opts.skipPlanUnits) return;

    // Quota unit policy:
    //   category          | feature consumed  | units              | requestId
    //   conversations     | streaming_chat    | 1 (chat_assistant) | base (no suffix)
    //     (vex_assistant / other apps: no consumption here; Vex keeps its own
    //      counters in ai-agent.service.ts)
    //   text_generation   | text_generation   | token count        | base:callId
    //   async_queue       | async_queue       | 1 job              | base:callId
    //   streaming_chat    | streaming_chat    | 1 message          | base (no suffix)
    //   anything else     | no numeric quota
    // base = RequestContext request id, or `internal-<uuid>` when absent.
    // Without suffix, many calls within one request dedupe to a single unit
    // (1 user message = 1 unit); with `:callId` every provider call counts.
    let feature: AIFeatureKey;
    let effectiveUnits: number;
    let perCall: boolean;
    if (featureCategory === 'conversations') {
      if (opts.appKey !== 'chat_assistant') return;
      feature = 'streaming_chat';
      effectiveUnits = 1;
      perCall = false;
    } else if (!isAIFeatureKey(featureCategory)) {
      return;
    } else {
      feature = featureCategory;
      switch (feature) {
        case 'text_generation':
          effectiveUnits = Math.max(0, Math.floor(units));
          perCall = true;
          break;
        case 'async_queue':
          effectiveUnits = 1;
          perCall = true;
          break;
        case 'streaming_chat':
          effectiveUnits = 1;
          perCall = false;
          break;
        default:
          return;
      }
    }
    if (effectiveUnits <= 0) return;

    try {
      // requestId is MANDATORY for atomic dedup. HTTP path populates it via
      // middleware; queue processors re-establish the RequestContext.
      const base =
        RequestContextService.getRequestId() ?? `internal-${randomUUID()}`;
      const requestId = perCall
        ? `${base}:${opts.callId ?? randomUUID()}`
        : base;
      await this.subscriptionAccess.consumeAIQuota(
        storeId,
        feature,
        effectiveUnits,
        requestId,
      );
    } catch {
      // Already logged inside the service. Never bubble.
    }
  }

  /** cuotas-ia-planes — best-effort; never throws nor blocks the call. */
  private async consumeAiPool(
    storeId: number,
    featureCategory: string,
    opts: {
      appKey?: string | null;
      callId?: string;
      poolTokens?: number;
      poolUse?: { use: AiPoolUse; amount: number };
      poolMessageId?: string;
      poolCallId?: string;
      poolDedupId?: string;
    },
  ): Promise<void> {
    const amount = Math.max(0, Math.floor(opts.poolTokens ?? 0));
    if (!this.aiPool || !(opts.poolUse || amount > 0)) return;
    try {
      const base =
        RequestContextService.getRequestId() ?? `internal-${randomUUID()}`;
      // QUI-1197 F4 (H5): a caller-owned stable id charges its unit of work
      // once across job retries; otherwise one charge per provider call.
      const callId = opts.poolCallId ?? opts.callId ?? randomUUID();
      const dedupId = opts.poolDedupId?.trim() || `${base}:${callId}:pool`;
      const userId = RequestContextService.getUserId() ?? null;
      if (opts.poolUse) {
        await this.aiPool.consumeUse(
          storeId,
          opts.poolUse.use,
          opts.poolUse.amount,
          dedupId,
          { userId },
        );
        return;
      }
      await this.aiPool.consume(storeId, amount, dedupId, undefined, {
        kind: aiPoolKindOf(opts.appKey, featureCategory),
        // One message (or file) may take many calls: it counts once.
        messageId: opts.poolMessageId ?? base,
        userId,
      });
    } catch {
      // consume already logs Redis failures; defensive.
    }
  }

  private formatOutput(content: string, format: string): string {
    switch (format) {
      case 'json':
        // Try to extract JSON from the response
        const jsonMatch = content.match(/```json\s*([\s\S]*?)\s*```/);
        if (jsonMatch) return jsonMatch[1].trim();
        const braceMatch = content.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
        if (braceMatch) return braceMatch[1].trim();
        return content;
      case 'markdown':
      case 'html':
      case 'image':
      case 'text':
      default:
        return content;
    }
  }
}
