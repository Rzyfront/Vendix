import type {
  AgentExecutionSummary,
  ToolExecutionReceipt,
} from '../tools/interfaces/tool.interface';

export type SdkType =
  | 'openai_compatible'
  | 'anthropic_compatible'
  | 'minimax_t2a'
  | 'gemini_tts';
export type AIModelType =
  | 'text'
  | 'image'
  | 'embedding'
  | 'audio'
  | 'video'
  | 'rerank'
  | 'speech'
  | 'transcription';

export interface AIMessageContentPart {
  type: 'text' | 'image_url' | 'input_audio';
  text?: string;
  image_url?: {
    url: string;
    detail?: 'auto' | 'low' | 'high';
  };
  input_audio?: {
    data: string;
    format: string;
  };
}

export interface AIMessage {
  /** Server-only H retention hint; never forwarded to provider SDKs. */
  context_retention?: 'required' | 'history';
  /** Server-only: `applicationMessages` fills or removes it (turn-context-slot). */
  turn_context_slot?: true;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | AIMessageContentPart[];
  tool_calls?: AIToolCall[];
  tool_call_id?: string;
}

export interface AIRequestOptions {
  /** Internal H transport contract. Never serialize this into an SDK body. */
  agenticStream?: boolean;
  /** Opt-in D2 cancellation; never serialized into the provider request body. */
  signal?: AbortSignal;
  /** Epoch-millisecond dispatch deadline, already excluding closure reserve. */
  deadlineMs?: number;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  systemPrompt?: string;
  thinking?: boolean;
  tools?: AIToolDefinition[];
  /**
   * Leading tools that form the byte-stable prefix (agent working-set core).
   * Prompt-caching providers put their tool breakpoint on the last of them;
   * absent, the breakpoint goes on the last tool.
   */
  toolCachePrefix?: number;
  /**
   * Full server-authorized catalog the offered `tools` were selected from.
   * Only providers with a verified native deferred-loading protocol (Anthropic
   * `defer_loading` + `tool_reference`) use it; every other provider ignores
   * it. It never widens authority: the loop still validates every call.
   */
  deferredTools?: AIToolDefinition[];
  tool_choice?:
    | 'auto'
    | 'none'
    | { type: 'function'; function: { name: string } };
  /**
   * Structured output request (ai-ingest). Opt-in per provider config: it only
   * reaches the wire when the config declares `settings.supports_json_schema`
   * (`openai_compatible` → `response_format: json_schema` strict;
   * `anthropic_compatible` → forced `emit_result` tool). Otherwise nothing new
   * is sent and the caller still validates the text answer itself.
   */
  responseSchema?: AIResponseSchema;
  /**
   * Server-only quota dedupe key; never serialized into a provider body. A
   * job that makes several calls (ai-ingest batches) passes the same key so
   * a per-call category (`async_queue`) charges ONE unit per job, as before.
   */
  quotaKey?: string;
  /**
   * Server-only, stable AI-pool dedup id (QUI-1197 F4, H5). When set, the
   * pool charge of this `run()` uses exactly this id instead of the
   * per-call `<request>:<call>:pool` id, so a retried job (or an ai-ingest
   * repair call) of the same unit of work is charged ONCE. Absent: the pool
   * is charged per provider call, as before. Never serialized to a provider.
   */
  poolDedupId?: string;
  /**
   * Server-only opt-in (QUI-1197 F4, H3 r4). When the app's linked primary
   * config is inactive or failed to load and a loaded fallback exists, the
   * fallback serves alone instead of failing with `AI_CONFIG_001`. Absent:
   * `run()` fails exactly as before. Never serialized to a provider.
   */
  allowMissingPrimary?: boolean;
  /**
   * Server-only annotations for the `ai_engine_logs` row of this `run()`;
   * stripped before the provider sees the options. Never changes the call.
   */
  logContext?: AIRunLogContext;
  /**
   * Server-only (importador universal §8.2, u1-02, D3). `'state_only'`: the
   * subscription STATE gate (`canUseModule`) replaces the plan feature gate
   * and no plan units (`async_queue`) are counted; the AI pool gate and its
   * charge stay. Honored only for `IMPORT_STATE_ONLY_APPS`; any other app
   * gets the full gate (`AI_GATE_STATE_ONLY_REJECTED`). Absent or `'full'`:
   * today's gate. Never serialized to a provider.
   */
  planGate?: 'full' | 'state_only';
  /**
   * Server-only provider routing preferences (D14, e.g.
   * `{ data_collection: 'deny' }`). `run()` forwards them only for
   * `IMPORT_STATE_ONLY_APPS` (otherwise dropped with
   * `AI_PROVIDER_PREFERENCES_REJECTED`); the OpenAI-compatible provider
   * serializes them as the body's `provider` only on an OpenRouter config.
   * Never taken from a client request.
   */
  providerPreferences?: Record<string, unknown>;
  /**
   * Server-only, opaque (a hash, never an id): calls that repeat the same
   * beginning. OpenRouter keeps them where that beginning is already cached,
   * from the first call on. It names no provider and is ignored elsewhere.
   */
  cacheSessionKey?: string;
}

/** What a caller (ai-ingest) adds to the log row of one `run()`. */
export interface AIRunLogContext {
  /** Caller attempt: ai-ingest 1 = first call, +1 per repair and split level. */
  attempt?: number;
  /**
   * Called once with the final answer text of a successful, non-truncated
   * call. Returns why the caller will reject it (`null` = valid). Its result
   * only goes to `validation_error`; if it throws, the column stays empty.
   */
  validate?: (content: string) => string | null;
}

export interface AIResponseSchema {
  /** `^[a-zA-Z0-9_-]{1,64}$` (OpenAI `json_schema.name`). */
  name: string;
  /** JSON Schema in strict form: every property required, no extra keys. */
  schema: Record<string, unknown>;
}

export type AIImageSize =
  | '1024x1024'
  | '1024x1536'
  | '1536x1024'
  | 'auto'
  | (string & {});

export type AIImageQuality = 'low' | 'medium' | 'high' | 'auto';
export type AIImageFormat = 'png' | 'jpeg' | 'webp';

export interface AIImageReference {
  url: string;
  detail?: 'auto' | 'low' | 'high' | 'original';
}

export interface AIImageRequestOptions {
  model?: string;
  responseModel?: string;
  size?: AIImageSize;
  quality?: AIImageQuality;
  outputFormat?: AIImageFormat;
  outputCompression?: number;
  background?: 'transparent' | 'opaque' | 'auto';
  partialImages?: number;
  inputFidelity?: 'high' | 'low';
  action?: 'auto' | 'generate' | 'edit';
  referenceImages?: AIImageReference[];
}

/**
 * Why a provider refused, when the SDK says so: `credits` (402, insufficient
 * quota, credit balance too low) or `rate_limited` (429). QUI-1020: the AI job
 * queues turn these into "IA sin créditos / no disponible" and alert Vendix.
 */
export type AIProviderFailureReason = 'credits' | 'rate_limited';

export interface AIResponse {
  success: boolean;
  /** Optional D0 transport classification, not a new retry policy. */
  error_code?: string;
  retryable?: boolean;
  failure_reason?: AIProviderFailureReason;
  content?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** Input tokens served from the provider prompt cache (Anthropic). */
    cacheReadTokens?: number;
    /** Input tokens written to the provider prompt cache (Anthropic). */
    cacheCreationTokens?: number;
    /**
     * Part of `promptTokens` the provider served from its cache, when the
     * counter is reported but `promptTokens` still includes it (buffered
     * OpenAI-compatible calls). Only for the log; cost and pool ignore it.
     */
    cachedPromptTokens?: number;
    /**
     * T5: real USD cost the provider billed for this call (OpenRouter
     * `usage.cost`). Absent = not reported. Internal; never sent to a client.
     */
    cost?: number;
  };
  model?: string;
  /** Provider that really served behind a router (OpenRouter `provider`). Log only. */
  served_by?: string;
  error?: string;
  tool_calls?: AIToolCall[];
  finish_reason?: 'stop' | 'tool_calls' | 'length';
  /** Real USD cost of this call on the config that served it; absent = unknown. */
  cost_usd?: number;
  /** `run()` only: whether the app's primary or fallback config served. */
  engine_path?: 'primary' | 'fallback';
  /** `run()` only, when the fallback served: why the primary did not (code, never the message). */
  primary_error_code?: string;
}

export interface AIStreamChunk {
  /** D1 optional durable progress; no credentials or execution authority. */
  objective?: import('../tasks/interfaces/agent-objective.interface').ObjectiveProgress;
  /**
   * `tool_call` and `tool_result` exist so the UI can narrate an agent turn
   * instead of showing a spinner for 30-40s. They are emitted by the agent
   * loop; a plain completion only ever produces `text` / `done` / `error`.
   *
   * `ui_block` carries a rendered UI block (Vex) whose data stays server-side;
   * `plan_approval` carries a write proposal (single step or whole plan) for
   * the approval card. Consumers must tolerate frames they do not understand
   * rather than treating an unknown `type` as an error.
   */
  type:
    | 'text'
    | 'progress'
    | 'tool_call'
    | 'tool_result'
    | 'done'
    | 'error'
    | 'plan_continue'
    | 'ui_block'
    | 'plan_approval';
  content?: string;
  /** H provider terminal result; never contains partial tool arguments. */
  tool_calls?: AIToolCall[];
  finish_reason?: AIResponse['finish_reason'];
  model?: string;
  /** See `AIResponse.served_by`; the engine removes it before yielding. */
  served_by?: string;
  error_code?: string;
  usage_state?: 'reported' | 'unknown';
  /**
   * Present on `done`: real USD cost of the turn (every provider call the turn
   * made, fallback retry included). The chat persists it in
   * `ai_messages.cost_usd`; absent means unknown, never "free".
   */
  cost_usd?: number;
  /**
   * Present (true) on `done` when the chat turn closed incomplete: no tool run
   * and no `finish_turn`, even after one resume. The client offers «Continuar».
   */
  pending_continuation?: boolean;
  context_budget?: {
    estimated_input_tokens: number;
    omitted_messages: number;
    context_window_tokens: number;
    provenance: 'configured' | 'fallback';
    method: 'conservative_estimate';
    /** Output reserved for the answer. */
    max_output_tokens?: number;
    /** Ring percent at which the UI warns and the next turn compacts. */
    compaction_percent?: number;
  };
  /**
   * P2-6: present on the Vex/Vexi chat `done` frame instead of any cost — the
   * store's plan limit for the agent (used / cap per period; `cap: null` = no
   * limit). Read from `AgentQuotaService.getAgentUsage`; absent when unknown.
   */
  quota?: {
    agent_key: 'vex' | 'vexi';
    meters: Array<{
      capability_key: string;
      label: string;
      unit: 'messages' | 'tokens' | 'seconds';
      period: 'daily' | 'monthly';
      used: number;
      cap: number | null;
    }>;
  };
  /**
   * QUI-1473: present on the chat `done` frame when a window of the store's AI
   * pool is close to its cap or just filled. The client shows each `key` once.
   */
  ai_pool_notice?: { key: string; message: string };
  /** Transport cursor is observational and grants no execution authority. */
  replay?: {
    stream_id: string;
    sequence: number;
    objective_id?: string;
    checkpoint?: number;
  };
  /**
   * Present on the chat `done` frame when the turn persisted an assistant row:
   * its `ai_messages.id`. For continuation turns the frontend links the new
   * message through it (`metadata.continuation_of` points back at the proposal).
   */
  message_id?: number;
  /** Present on `ui_block`: the rendered block reference and payload. */
  ui_block?: {
    block_id: string;
    kind:
      | 'table'
      | 'chart'
      | 'kpi'
      | 'image'
      | 'file'
      | 'markdown'
      | 'timeline'
      | 'list'
      | 'write_batch'
      | 'payment_check'
      | 'import_handoff'
      | 'help_article'
      | 'video'
      | 'learning_path';
    version?: number;
    spec?: Record<string, any>;
    data?: unknown;
  };
  /** Present on `plan_approval`: the proposal the person must approve. */
  plan_approval?: {
    /**
     * Single-step proposal (Vexi, and Vex fallback cards): the one write
     * awaiting its own confirmation. Absent on whole-plan frames, which carry
     * `steps` and mint their token at approve time instead of proposal time.
     */
    tool?: string;
    arguments?: Record<string, any>;
    confirmation_token?: string;
    preview?: unknown;
    /**
     * Whole-plan proposal id (Vex): the active plan the steps were recorded
     * against. Set on whole-plan frames; also echoed on single-step fallbacks
     * resumed under an approved plan.
     */
    plan_id?: string;
    /** Steps the plan token covers vs steps needing their own card. */
    covered_steps?: number[];
    reconfirm_steps?: number[];
    /**
     * Whole-plan proposal (Vex only): every write step of the turn in ONE
     * frame, so one click approves the bundle. Absent on single-step frames.
     */
    steps?: Array<{
      /** Stable within the plan (`s1`, `s2`, …); the card keys steps by it. */
      step_id: string;
      order: number;
      tool: string;
      arguments: Record<string, any>;
      preview?: unknown;
      irreversible: boolean;
    }>;
  };
  /** Present on `tool_call` and `tool_result`. */
  tool?: {
    /** Correlates the `tool_call` with its later `tool_result`. */
    id: string;
    name: string;
    /** Arguments the model chose. Only on `tool_call`. */
    arguments?: Record<string, any>;
    /** Truncated for display. Only on `tool_result`. */
    summary?: string;
    /** Only on `tool_result`: the tool threw and the model was told so. */
    failed?: boolean;
    /** D0 receipt is separate from the truncated display summary. */
    execution?: ToolExecutionReceipt;
    /**
     * Internal, only on a `tool_result` whose `tool_call` was never emitted:
     * what was asked and which fields the schema rejected. The execution
     * contract reads it and strips it; it never reaches a client.
     */
    asked?: { arguments?: Record<string, any>; rejected_fields?: string[] };
    /**
     * Only on `tool_call`, only when the tool is deprecated (T5): warns the
     * model — and the visible trace — that the name has a sunset. Spanish,
     * same doctrine as every other model-facing string.
     */
    deprecated_warning?: string;
  };
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** Input tokens served from the provider prompt cache (Anthropic). */
    cacheReadTokens?: number;
    /** Input tokens written to the provider prompt cache (Anthropic). */
    cacheCreationTokens?: number;
    /** See `AIResponse.usage`; the engine removes it before yielding. */
    cachedPromptTokens?: number;
    /** T5: provider-billed USD cost (internal; stripped for clients). */
    cost?: number;
  };
  error?: string;
  /** D0 terminal semantics; `done`/success alone never verifies an objective. */
  execution?: AgentExecutionSummary;
}

export interface AIImageResponse {
  success: boolean;
  error_code?: string;
  retryable?: boolean;
  failure_reason?: AIProviderFailureReason;
  imageBase64?: string;
  revisedPrompt?: string;
  model?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** T5: provider-billed USD cost (internal). */
    cost?: number;
  };
  error?: string;
}

export interface AIImageStreamChunk {
  type: 'progress' | 'partial_image' | 'completed' | 'done' | 'error';
  message?: string;
  imageBase64?: string;
  partialImageIndex?: number;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** T5: provider-billed USD cost (internal). */
    cost?: number;
  };
  model?: string;
  revisedPrompt?: string;
  error?: string;
}

export interface AIEmbeddingRequestOptions {
  model?: string;
  encodingFormat?: 'float' | 'base64' | (string & {});
  dimensions?: number;
}

export interface AIEmbeddingResponse {
  success: boolean;
  embedding?: number[];
  embeddings?: number[][];
  model?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** T5: provider-billed USD cost (internal). */
    cost?: number;
  };
  error?: string;
}

export interface AIVideoRequestOptions {
  model?: string;
  aspectRatio?: string;
  duration?: number;
  resolution?: string;
  callbackUrl?: string;
  pollUntilComplete?: boolean;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  provider?: Record<string, any>;
}

export interface AIVideoResponse {
  success: boolean;
  id?: string;
  generationId?: string;
  pollingUrl?: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | (string & {});
  urls?: string[];
  model?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cost?: number;
  };
  error?: string;
}

export interface AISpeechRequestOptions {
  model?: string;
  voice?: string;
  responseFormat?: 'mp3' | 'pcm' | 'wav' | (string & {});
  speed?: number;
  /**
   * Output gain, as a multiplier over the provider's own default (1 = unchanged).
   *
   * Optional per request for the same reason `speed` is: it is a voice
   * parameter, so it belongs to the application an operator edits, not only to
   * the provider config that until now could be reached solely by SQL. A
   * provider that has no notion of volume ignores it — `openai-compatible`
   * builds its request body key by key, so an unknown field never travels.
   */
  vol?: number;
  provider?: Record<string, any>;
}

export interface AISpeechResponse {
  success: boolean;
  audioBase64?: string;
  contentType?: string;
  generationId?: string;
  model?: string;
  error?: string;
  /**
   * HTTP status of a failed provider call, when there was one. Lets a caller
   * tell a passing failure (429, 5xx) from a permanent one without parsing the
   * provider's free-text message, which often omits the status.
   */
  statusCode?: number;
  /** The provider's `Retry-After`, in milliseconds, when it sent one. */
  retryAfterMs?: number;
}

export interface AITranscriptionRequestOptions {
  model?: string;
  inputAudio: {
    data: string;
    format: string;
  };
  language?: string;
  temperature?: number;
  provider?: Record<string, any>;
  /** G dedicated capture only; unsupported capability must return unknown. */
  requireConfidence?: boolean;
}

export interface AITranscriptionResponse {
  success: boolean;
  text?: string;
  /** Conservative observed minimum token probability, NOT biometric reliability. */
  confidence?: number | null;
  model?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    seconds?: number;
    cost?: number;
  };
  error?: string;
}

export interface AIRerankRequestOptions {
  model?: string;
  query: string;
  documents: string[];
  topN?: number;
  provider?: Record<string, any>;
}

export interface AIRerankResponse {
  success: boolean;
  id?: string;
  model?: string;
  provider?: string;
  results?: Array<{
    index: number;
    relevanceScore: number;
    text?: string;
  }>;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    searchUnits?: number;
  };
  error?: string;
}

export interface AIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface AIToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, any>;
  };
}

/** Transport hook for counting real SDK HTTP attempts, including SDK retries.
 * It must not inspect or persist request/response bodies, URLs or headers.
 */
export type AIProviderFetch = typeof globalThis.fetch;

export interface AIBackgroundUsageRecord {
  purpose: 'tool_search_probe';
  model: string;
  usage: Partial<NonNullable<AIResponse['usage']>> | undefined;
  latencyMs: number;
}

export interface AIProviderConfig {
  provider: string;
  sdkType: SdkType;
  apiKey: string;
  /** Optional telemetry transport; omission preserves the SDK default. */
  fetch?: AIProviderFetch;
  /** Numeric presence only; keeps legacy response/quota contracts unchanged. */
  observeUsage?: (
    usage: Partial<NonNullable<AIResponse['usage']>> | undefined,
  ) => void;
  /**
   * Usage of provider calls made OUTSIDE any request dispatch (e.g. the native
   * tool-search capability probe). `observeUsage` is dispatch-scoped and drops
   * these, so this is the only path that puts their tokens in ai_engine_logs.
   * Numeric usage only: no prompts, headers or credentials cross this seam.
   */
  recordBackgroundUsage?: (record: AIBackgroundUsageRecord) => void;
  modelId: string;
  baseUrl?: string;
  /**
   * The `ai_engine_configs.model_type` column, carried here so a provider does
   * not have to rediscover it from `settings`.
   *
   * Before this existed, `OpenAICompatibleProvider.getModelType()` only read
   * `settings.model_type` — a key nothing writes, since the superadmin DTO
   * persists `model_type` as its own column. The two were never connected, so
   * every speech and transcription configuration was tested as if it were text:
   * `testConnection()` fell through to `chat()` and hit `/chat/completions` with
   * an audio model, which answers `Model <id> does not exist`. The message named
   * the model while the actual fault was the endpoint, which is why no change of
   * model ever fixed it.
   */
  modelType?: AIModelType;
  settings?: Record<string, any>;
}

export interface AIProvider {
  /** Config-specific capability. A stream without final usage cannot meter an agent. */
  supportsMeteredAgentStream?(): boolean;
  chat(messages: AIMessage[], options?: AIRequestOptions): Promise<AIResponse>;
  complete(prompt: string, options?: AIRequestOptions): Promise<AIResponse>;
  testConnection(): Promise<{ success: boolean; message: string }>;
  chatStream?(
    messages: AIMessage[],
    options?: AIRequestOptions,
  ): AsyncGenerator<AIStreamChunk>;
  generateImage?(
    prompt: string,
    options?: AIImageRequestOptions,
  ): Promise<AIImageResponse>;
  generateImageStream?(
    prompt: string,
    options?: AIImageRequestOptions,
  ): AsyncGenerator<AIImageStreamChunk>;
  generateEmbedding?(
    input: string | string[],
    options?: AIEmbeddingRequestOptions,
  ): Promise<AIEmbeddingResponse>;
  generateVideo?(
    prompt: string,
    options?: AIVideoRequestOptions,
  ): Promise<AIVideoResponse>;
  generateSpeech?(
    input: string,
    options?: AISpeechRequestOptions,
  ): Promise<AISpeechResponse>;
  /** Real cost of a finished generation, when the provider settles it later. */
  lookupGenerationCost?(
    generationId: string,
  ): Promise<{ cost: number; served_by?: string } | null>;
  transcribeAudio?(
    options: AITranscriptionRequestOptions,
  ): Promise<AITranscriptionResponse>;
  rerank?(options: AIRerankRequestOptions): Promise<AIRerankResponse>;
}
