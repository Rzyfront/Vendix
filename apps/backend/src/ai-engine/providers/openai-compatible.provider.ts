import OpenAI from 'openai';
import { providerFailureMetadata, withFailureCause } from './provider-failure';
import { GeminiSpeechProvider } from './gemini-speech.provider';
import { sampleRateFromMime, wrapPcmAsWav } from './pcm-wav.util';
import {
  canonicalAgentTools,
  reportedAgentUsage,
  validateAgentToolCalls,
} from './agent-stream-contract';
import {
  createAgentOperation,
  agentDeadlineStream,
  agentAbortFailure,
  isAgentAbort,
} from '../tasks/agent-deadline';
import {
  AIProvider,
  AIProviderConfig,
  AIMessage,
  AIMessageContentPart,
  AIRequestOptions,
  AIResponse,
  AIStreamChunk,
  AIToolCall,
  AIImageRequestOptions,
  AIImageResponse,
  AIImageStreamChunk,
  AIEmbeddingRequestOptions,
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
} from '../interfaces/ai-provider.interface';

/**
 * Whether a provider config is OpenRouter: the same condition as the private
 * `isOpenRouterConfig()` of the provider, for callers that only have the
 * stored row (`ai_engine_configs.provider` / `base_url`), e.g. the super
 * admin retention lock of the importer (u4-02, plan §8.2).
 */
export function isOpenRouterProviderConfig(config: {
  provider: string;
  base_url?: string | null;
}): boolean {
  return (
    config.base_url?.includes('openrouter.ai') === true ||
    config.provider.toLowerCase().includes('openrouter')
  );
}

export class OpenAICompatibleProvider implements AIProvider {
  private client: OpenAI;

  supportsMeteredAgentStream(): boolean {
    return this.config.settings?.stream_usage_supported === true;
  }

  /**
   * A request that must spend its whole budget on visible text. Hybrid models
   * behind OpenRouter (DeepSeek V4 Flash, in production for Vex/Vexi) reason
   * by default and bill it as completion: with `max_tokens: 1200` a knowledge
   * question spent all 1200 in `reasoning`, `content` came back empty with
   * `finish_reason: length`, and the closing inference did exactly the same —
   * the chat showed `no_answer`. The agent's closing inference therefore asks
   * per request (`thinking: false`) and the flag goes on the wire.
   *
   * Deliberately per request and not from `settings.thinking`: every config
   * already says `false` and the live suite showed write turns degrade
   * without reasoning (the model asks «¿lo confirmo?» in prose instead of
   * proposing).
   *
   * Some endpoints refuse to switch reasoning off (`openai/gpt-oss-20b`: 400
   * «Reasoning is mandatory»). That refusal is remembered for this provider
   * and the request is resent once without the parameter.
   */
  private reasoningOffRejected = false;

  private reasoningControl(
    options?: AIRequestOptions,
  ): Record<string, unknown> {
    return options?.thinking === false &&
      this.isOpenRouterConfig() &&
      !this.reasoningOffRejected
      ? { reasoning: { enabled: false } }
      : {};
  }

  /**
   * Importador universal §3.4 regla 10 (u1-02, D14): the server-only
   * `providerPreferences` of the call become the OpenRouter `provider` object
   * ONLY when the call carries them and this config is OpenRouter; a direct
   * compatible endpoint could reject the field. Never reads
   * `settings.provider_preferences` (video, image and rerank only).
   */
  private providerRouting(options?: AIRequestOptions): Record<string, unknown> {
    const prefs = options?.providerPreferences;
    if (prefs !== undefined && prefs !== null) {
      if (typeof prefs !== 'object' || Array.isArray(prefs)) return {};
      if (Object.keys(prefs).length === 0) return {};
      if (!this.isOpenRouterConfig()) return {};
      return { provider: { ...prefs } };
    }
    return this.fixedProvider() ?? this.cacheSession(options);
  }

  /**
   * QUI-1474: OFF unless the config says `settings.fixed_provider =
   * { "enabled": true, "order": ["…"] }`. Same model, always the same provider
   * behind OpenRouter; the rest stay as backup unless `allow_fallbacks` is
   * false. Never applies to a call with its own `providerPreferences`.
   */
  private fixedProvider(): Record<string, unknown> | undefined {
    const fixed = this.config.settings?.fixed_provider;
    if (fixed?.enabled !== true || !this.isOpenRouterConfig()) return undefined;
    const order = Array.isArray(fixed.order)
      ? fixed.order.filter(
          (name: unknown): name is string =>
            typeof name === 'string' && !!name.trim(),
        )
      : [];
    if (!order.length) return undefined;
    return {
      provider: { order, allow_fallbacks: fixed.allow_fallbacks !== false },
    };
  }

  /**
   * OpenRouter `session_id`: calls with the same key go back to where their
   * beginning is cached, from the first successful one (without it, only after
   * a lucky hit). It picks no provider. `settings.cache_session: false` turns
   * it off.
   */
  private cacheSession(options?: AIRequestOptions): Record<string, unknown> {
    return options?.cacheSessionKey &&
      this.config.settings?.cache_session !== false &&
      this.isOpenRouterConfig()
      ? { session_id: options.cacheSessionKey.slice(0, 256) }
      : {};
  }

  private async withReasoningFallback<T>(
    options: AIRequestOptions | undefined,
    send: () => Promise<T>,
  ): Promise<T> {
    const sentReasoningOff = 'reasoning' in this.reasoningControl(options);
    try {
      return await send();
    } catch (error: any) {
      if (
        !sentReasoningOff ||
        !/reasoning is mandatory/i.test(String(error?.message ?? ''))
      )
        throw error;
      this.reasoningOffRejected = true;
      return send();
    }
  }

  constructor(private config: AIProviderConfig) {
    const baseUrl = this.cleanBaseUrl(config.baseUrl);
    const clientBaseUrl = this.toOpenAIClientBaseUrl(baseUrl);
    this.config = {
      ...config,
      baseUrl,
    };
    this.client = new OpenAI({
      apiKey: config.apiKey,
      ...(config.fetch && { fetch: config.fetch }),
      ...(clientBaseUrl && { baseURL: clientBaseUrl }),
    });
  }

  async chat(
    messages: AIMessage[],
    options?: AIRequestOptions,
  ): Promise<AIResponse> {
    const deadline = createAgentOperation(options);
    try {
      deadline?.assertCanStart();
      const tools = options?.agenticStream
        ? canonicalAgentTools(options.tools)
        : options?.tools;
      const request = () =>
        this.client.chat.completions.create(
          {
            model: options?.model || this.config.modelId,
            messages: this.buildMessages(
              messages,
              options?.systemPrompt,
              options?.agenticStream,
            ) as any,
            temperature:
              options?.temperature ??
              this.config.settings?.temperature ??
              undefined,
            max_tokens:
              options?.maxTokens ??
              this.config.settings?.maxTokens ??
              undefined,
            ...(tools?.length && {
              tools: tools.map((t) => ({
                type: t.type as any,
                function: t.function,
              })),
            }),
            ...(options?.tool_choice && {
              tool_choice: options.tool_choice as any,
            }),
            ...this.reasoningControl(options),
            ...this.responseFormat(options),
            ...this.providerRouting(options),
          },
          ...(deadline
            ? ([{ signal: deadline.signal }] as const)
            : ([] as const)),
        );
      const response = await this.withReasoningFallback(options, () =>
        deadline ? deadline.run(request) : request(),
      );

      this.config.observeUsage?.(
        response.usage
          ? {
              promptTokens:
                response.usage.prompt_tokens -
                (response.usage.prompt_tokens_details?.cached_tokens ?? 0),
              completionTokens: response.usage.completion_tokens,
              cacheReadTokens:
                response.usage.prompt_tokens_details?.cached_tokens,
            }
          : undefined,
      );
      const message = response.choices[0]?.message;
      const finishReason = response.choices[0]?.finish_reason;

      const toolCalls: AIToolCall[] | undefined = message?.tool_calls?.map(
        (tc: any) => ({
          id: tc.id,
          type: 'function' as const,
          function: {
            name: tc.function.name,
            arguments: tc.function.arguments,
          },
        }),
      );

      const agentUsage = response.usage
        ? reportedAgentUsage({
            promptTokens:
              response.usage.prompt_tokens -
              (response.usage.prompt_tokens_details?.cached_tokens ?? 0),
            completionTokens: response.usage.completion_tokens,
            totalTokens: response.usage.total_tokens,
            ...(response.usage.prompt_tokens_details?.cached_tokens !==
              undefined && {
              cacheReadTokens:
                response.usage.prompt_tokens_details.cached_tokens,
            }),
            ...providerReportedCost(response.usage),
          })
        : undefined;
      const completedCalls = options?.agenticStream
        ? validateAgentToolCalls(toolCalls ?? [], tools, options.deferredTools)
        : toolCalls;
      if (
        options?.agenticStream &&
        finishReason === 'tool_calls' &&
        !completedCalls?.length
      )
        throw new Error('Incomplete provider tool batch');
      if (
        options?.agenticStream &&
        completedCalls?.length &&
        !['tool_calls', 'stop'].includes(finishReason ?? '')
      )
        throw new Error('Incomplete provider tool batch');
      deadline?.assertCanStart();
      return {
        success: true,
        content: message?.content || '',
        usage: options?.agenticStream
          ? agentUsage
          : response.usage
            ? {
                promptTokens: response.usage.prompt_tokens || 0,
                completionTokens: response.usage.completion_tokens || 0,
                totalTokens: response.usage.total_tokens || 0,
                ...cachedPromptTokens(response.usage),
                ...providerReportedCost(response.usage),
              }
            : undefined,
        model: response.model,
        ...servedBy(response),
        tool_calls: completedCalls?.length ? completedCalls : undefined,
        finish_reason:
          (options?.agenticStream && completedCalls?.length) ||
          finishReason === 'tool_calls'
            ? 'tool_calls'
            : finishReason === 'length'
              ? 'length'
              : 'stop',
      };
    } catch (error: any) {
      if (deadline && isAgentAbort(error, deadline.signal))
        return agentAbortFailure(error, deadline.signal);
      return withFailureCause({
        success: false,
        error: error.message || 'OpenAI-compatible request failed',
        ...providerFailureMetadata(error),
      }, error);
    } finally {
      deadline?.dispose();
    }
  }

  /**
   * ai-ingest structured output. Opt-in: only a config that declares
   * `settings.supports_json_schema: true` gets `response_format` on the wire;
   * any other config receives exactly the request it received before.
   */
  private responseFormat(options?: AIRequestOptions): Record<string, unknown> {
    const rs = options?.responseSchema;
    if (!rs || options?.agenticStream || options?.tools?.length) return {};
    if (this.config.settings?.supports_json_schema !== true) return {};
    return {
      response_format: {
        type: 'json_schema',
        json_schema: { name: rs.name, strict: true, schema: rs.schema },
      },
    };
  }

  async complete(
    prompt: string,
    options?: AIRequestOptions,
  ): Promise<AIResponse> {
    return this.chat([{ role: 'user', content: prompt }], options);
  }

  async generateImage(
    prompt: string,
    options?: AIImageRequestOptions,
  ): Promise<AIImageResponse> {
    try {
      if (this.usesChatModalitiesImageGeneration()) {
        const viaChat = await this.tryChatModalitiesImage(prompt, options);
        if (viaChat.success || !this.shouldFallbackToImagesApi(viaChat.error)) {
          return viaChat;
        }
        return await this.generateImageWithOpenRouterImages(prompt, options);
      }

      // Explicit images_api wins over referenceImages→/responses (mirror of
      // generateImageStream): otherwise edits on OpenRouter image configs
      // bypass the operator's chosen transport and 404.
      if (this.shouldUseOpenRouterImagesApi()) {
        return await this.generateImageWithOpenRouterImages(prompt, options);
      }

      if (options?.referenceImages?.length) {
        return await this.generateImageWithResponses(prompt, options);
      }

      // Image-typed configs resolve to their own model (meta/muse-image, …):
      // falling back to gpt-image-1 would test and bill the wrong model while
      // reporting success. Any other type keeps the historical gpt-image-1
      // default — image apps with no pinned config run on the text default,
      // and that path generated with gpt-image-1 long before this change.
      const model =
        options?.model ||
        this.config.settings?.image_model ||
        this.resolveStandardImageModel();
      const response = await this.client.images.generate({
        prompt,
        model,
        n: 1,
        size: options?.size || '1024x1024',
        quality: options?.quality || 'auto',
        output_format: options?.outputFormat || 'png',
        background: options?.background || 'auto',
        ...(options?.outputCompression !== undefined && {
          output_compression: options.outputCompression,
        }),
        ...(model.startsWith('dall-e') && {
          response_format: 'b64_json' as const,
        }),
      } as any);

      const image = response.data?.[0] as any;

      return {
        success: !!image?.b64_json,
        imageBase64: image?.b64_json,
        revisedPrompt: image?.revised_prompt,
        model,
        usage: this.mapImageUsage((response as any).usage),
        error: image?.b64_json ? undefined : 'Image model did not return data',
      };
    } catch (error: any) {
      return withFailureCause({
        success: false,
        error: error.message || 'OpenAI-compatible image generation failed',
        ...providerFailureMetadata(error),
      }, error);
    }
  }

  async generateEmbedding(
    input: string | string[],
    options?: AIEmbeddingRequestOptions,
  ): Promise<AIEmbeddingResponse> {
    try {
      const model =
        options?.model ||
        this.config.settings?.embedding_model ||
        this.config.modelId;
      const response = await this.client.embeddings.create({
        model,
        input,
        encoding_format:
          options?.encodingFormat ||
          this.config.settings?.encoding_format ||
          'float',
        ...(options?.dimensions && { dimensions: options.dimensions }),
      } as any);

      const embeddings = response.data.map(
        (item: any) => item.embedding as number[],
      );

      return {
        success: embeddings.length > 0,
        embedding: embeddings[0],
        embeddings,
        model: (response as any).model || model,
        usage: this.mapTokenUsage((response as any).usage),
        error: embeddings.length
          ? undefined
          : 'Embedding model returned no data',
      };
    } catch (error: any) {
      return withFailureCause({
        success: false,
        error: error.message || 'OpenAI-compatible embedding request failed',
      }, error);
    }
  }

  async generateVideo(
    prompt: string,
    options?: AIVideoRequestOptions,
  ): Promise<AIVideoResponse> {
    const model =
      options?.model ||
      this.config.settings?.video_model ||
      this.config.modelId;

    try {
      const submitted = await this.postJson<any>('/videos', {
        model,
        prompt,
        ...(options?.aspectRatio || this.config.settings?.aspect_ratio
          ? {
              aspect_ratio:
                options?.aspectRatio || this.config.settings?.aspect_ratio,
            }
          : {}),
        ...(options?.duration || this.config.settings?.duration
          ? { duration: options?.duration || this.config.settings?.duration }
          : {}),
        ...(options?.resolution || this.config.settings?.resolution
          ? {
              resolution:
                options?.resolution || this.config.settings?.resolution,
            }
          : {}),
        ...(options?.callbackUrl || this.config.settings?.callback_url
          ? {
              callback_url:
                options?.callbackUrl || this.config.settings?.callback_url,
            }
          : {}),
        ...(options?.provider || this.config.settings?.provider_preferences
          ? {
              provider:
                options?.provider || this.config.settings?.provider_preferences,
            }
          : {}),
      });

      const response = this.mapVideoResponse(submitted, model);

      if (!options?.pollUntilComplete || !response.pollingUrl) {
        return response;
      }

      return this.pollVideoUntilComplete(response.pollingUrl, model, options);
    } catch (error: any) {
      return withFailureCause({
        success: false,
        model,
        error: error.message || 'OpenAI-compatible video request failed',
      }, error);
    }
  }

  async generateSpeech(
    input: string,
    options?: AISpeechRequestOptions,
  ): Promise<AISpeechResponse> {
    const model =
      options?.model ||
      this.config.settings?.speech_model ||
      this.config.modelId;

    // Gemini TTS served through this endpoint (OpenRouter) only produces raw
    // PCM and has no speed parameter: any other `response_format` is refused
    // ("Gemini TTS only supports response_format=\"pcm\""), so the requested
    // format and speed are not sent, and the PCM is wrapped as WAV below —
    // the same contract as the direct GeminiSpeechProvider.
    const geminiTts = this.isGeminiSpeechModel(model);

    try {
      const body: Record<string, any> = {
        model,
        input,
        voice:
          options?.voice ||
          this.config.settings?.speech_voice ||
          this.config.settings?.voice ||
          this.getDefaultSpeechVoice(model),
        ...(geminiTts
          ? { response_format: 'pcm' }
          : options?.responseFormat ||
              this.config.settings?.response_format ||
              this.config.settings?.speech_response_format
            ? {
                response_format:
                  options?.responseFormat ||
                  this.config.settings?.response_format ||
                  this.config.settings?.speech_response_format,
              }
            : {}),
        ...(!geminiTts && (options?.speed || this.config.settings?.speed)
          ? { speed: options?.speed || this.config.settings?.speed }
          : {}),
        ...(options?.provider || this.config.settings?.provider_preferences
          ? {
              provider:
                options?.provider || this.config.settings?.provider_preferences,
            }
          : {}),
      };

      const response = await fetch(this.buildProviderUrl('/audio/speech'), {
        method: 'POST',
        headers: this.buildProviderHeaders(),
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        // Same message as before, plus the status: OpenRouter's body for a
        // 429 often reads "Provider returned error" with no number in it, and
        // the voice pipeline needs the status to know the failure will pass.
        const retryAfterMs = this.parseRetryAfterMs(
          response.headers.get('retry-after'),
        );
        return {
          success: false,
          model,
          error: await this.readProviderError(response),
          statusCode: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      const providerContentType = response.headers.get('content-type');

      if (
        geminiTts &&
        buffer.length > 0 &&
        !this.isAudioContainer(buffer, providerContentType)
      ) {
        return {
          success: true,
          audioBase64: wrapPcmAsWav(
            buffer,
            sampleRateFromMime(providerContentType),
          ).toString('base64'),
          contentType: 'audio/wav',
          generationId: response.headers.get('x-generation-id') || undefined,
          model,
        };
      }

      return {
        success: buffer.length > 0,
        audioBase64: buffer.toString('base64'),
        contentType: providerContentType || 'application/octet-stream',
        generationId: response.headers.get('x-generation-id') || undefined,
        model,
        error: buffer.length ? undefined : 'Speech model returned no audio',
      };
    } catch (error: any) {
      return withFailureCause({
        success: false,
        model,
        error: error.message || 'OpenAI-compatible speech request failed',
      }, error);
    }
  }

  /**
   * OpenRouter returns the audio without its price and settles it afterwards in
   * `GET /generation?id=…`. `null` = not there yet, or not OpenRouter.
   */
  async lookupGenerationCost(
    generationId: string,
  ): Promise<{ cost: number; served_by?: string } | null> {
    if (!this.isOpenRouterConfig()) return null;
    const response = await fetch(
      this.buildProviderUrl(`/generation?id=${encodeURIComponent(generationId)}`),
      {
        method: 'GET',
        headers: this.buildProviderHeaders(false),
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) return null;
    const { data } = ((await response.json()) ?? {}) as {
      data?: { total_cost?: unknown; provider_name?: unknown };
    };
    const { cost } = providerReportedCost({ cost: data?.total_cost });
    return cost === undefined
      ? null
      : { cost, ...servedBy({ provider: data?.provider_name }) };
  }

  /**
   * `/audio/transcriptions` has **two incompatible request contracts**, and
   * which one applies depends on the host, not on the endpoint name.
   *
   * - **OpenAI** takes `multipart/form-data` with the audio as a `file` part.
   *   Sending JSON is refused with a 400 that names the missing `file` field.
   * - **OpenRouter** takes **JSON**: `{ model, input_audio: { data, format } }`,
   *   with no file part at all. That is why
   *   `AITranscriptionRequestOptions.inputAudio` is shaped `{ data, format }` —
   *   the interface was written against OpenRouter.
   *
   * An earlier version of this method sent multipart unconditionally, on the
   * belief that this endpoint never accepts JSON. That holds for OpenAI and
   * fails for OpenRouter, so every OpenRouter transcription was rejected while
   * the configuration itself was correct.
   */
  async transcribeAudio(
    options: AITranscriptionRequestOptions,
  ): Promise<AITranscriptionResponse> {
    const model =
      options.model ||
      this.config.settings?.transcription_model ||
      this.config.modelId;

    try {
      const format = (options.inputAudio.format || 'webm').toLowerCase();
      const language = options.language || this.config.settings?.language;
      const temperature =
        options.temperature ?? this.config.settings?.temperature;

      const request = this.isOpenRouterConfig()
        ? this.buildJsonTranscriptionRequest(
            model,
            options,
            format,
            language,
            temperature,
          )
        : this.buildMultipartTranscriptionRequest(
            model,
            options,
            format,
            language,
            temperature,
          );

      const response = await fetch(
        this.buildProviderUrl('/audio/transcriptions'),
        { method: 'POST', ...request },
      );

      if (!response.ok) {
        throw Object.assign(new Error(await this.readProviderError(response)), {
          status: response.status,
        });
      }

      // Read through `?.`: a provider answering the literal JSON `null` is a
      // 200 with an empty body, and dereferencing it would surface a TypeError
      // where the operator needs to read "returned no text".
      const parsed = (await response.json()) as {
        text?: string;
        usage?: any;
        logprobs?: Array<{ token?: unknown; logprob?: unknown }>;
      } | null;

      return {
        success: typeof parsed?.text === 'string',
        text: parsed?.text,
        ...(options.requireConfidence && {
          confidence: this.transcriptionConfidence(parsed),
        }),
        model,
        usage: this.mapTokenUsage(parsed?.usage),
        error:
          typeof parsed?.text === 'string'
            ? undefined
            : // The keys, never the values: a transcript is the merchant's own
              // speech and does not belong in an error string. Naming the keys
              // is what distinguishes "the model said nothing" from "the
              // response carries the text under a field we do not read".
              `Transcription model returned no text (response fields: ${Object.keys(parsed || {}).join(', ') || 'none'})`,
      };
    } catch (error: any) {
      return withFailureCause({
        success: false,
        model,
        error:
          error.message || 'OpenAI-compatible transcription request failed',
      }, error);
    }
  }

  /** OpenRouter: JSON body carrying base64 audio inline. */
  private buildJsonTranscriptionRequest(
    model: string,
    options: AITranscriptionRequestOptions,
    format: string,
    language?: string,
    temperature?: number | null,
  ): { headers: Record<string, string>; body: string } {
    return {
      headers: this.buildProviderHeaders(),
      body: JSON.stringify({
        model,
        input_audio: {
          data: options.inputAudio.data,
          format,
        },
        ...(language ? { language } : {}),
        ...(temperature !== undefined && temperature !== null
          ? { temperature }
          : {}),
      }),
    };
  }

  /**
   * OpenAI: multipart with a `file` part.
   *
   * `buildProviderHeaders(false)` omits `Content-Type` on purpose — `fetch`
   * derives it from the `FormData` body along with the multipart boundary, and
   * setting it by hand produces a body the server cannot split.
   */
  private buildMultipartTranscriptionRequest(
    model: string,
    options: AITranscriptionRequestOptions,
    format: string,
    language?: string,
    temperature?: number | null,
  ): { headers: Record<string, string>; body: FormData } {
    // Buffer would satisfy BlobPart on its own, but its generic ArrayBuffer
    // parameter drifts between @types/node majors; a plain view never does.
    const bytes = new Uint8Array(
      Buffer.from(options.inputAudio.data, 'base64'),
    );

    const form = new FormData();
    form.append('model', model);
    // Explicit endpoint capability, never guessed from model name/base URL.
    if (
      options.requireConfidence &&
      this.config.settings?.transcription_logprobs_supported === true
    ) {
      form.append('response_format', 'json');
      form.append('include[]', 'logprobs');
    }
    // The extension matters as much as the MIME type: the API sniffs the
    // filename to pick a decoder, and a container it cannot name is refused
    // even when the bytes are valid.
    form.append(
      'file',
      new Blob([bytes], { type: this.audioMimeType(format) }),
      `audio.${format}`,
    );

    if (language) form.append('language', language);
    if (temperature !== undefined && temperature !== null) {
      form.append('temperature', String(temperature));
    }

    return { headers: this.buildProviderHeaders(false), body: form };
  }

  private transcriptionConfidence(
    parsed: {
      text?: string;
      logprobs?: Array<{ token?: unknown; logprob?: unknown }>;
    } | null,
  ): number | null {
    if (
      this.isOpenRouterConfig() ||
      this.config.settings?.transcription_logprobs_supported !== true ||
      !parsed?.text ||
      !Array.isArray(parsed.logprobs) ||
      parsed.logprobs.length === 0 ||
      parsed.logprobs.length > 1000 ||
      parsed.logprobs.some(
        (entry) =>
          !entry ||
          typeof entry.token !== 'string' ||
          typeof entry.logprob !== 'number' ||
          !Number.isFinite(entry.logprob) ||
          entry.logprob > 0,
      ) ||
      parsed.logprobs.map((entry) => entry.token).join('') !== parsed.text
    )
      return null;
    return Math.min(
      ...parsed.logprobs.map((entry) => Math.exp(entry.logprob as number)),
    );
  }

  /**
   * Container name → MIME type for the formats the transcription endpoint
   * accepts. Anything unrecognized is sent as a generic audio stream rather
   * than guessed at: a wrong specific type is worse than an honest vague one,
   * because it makes the server pick the wrong decoder instead of sniffing.
   */
  private audioMimeType(format: string): string {
    const byFormat: Record<string, string> = {
      webm: 'audio/webm',
      ogg: 'audio/ogg',
      oga: 'audio/ogg',
      mp3: 'audio/mpeg',
      mpga: 'audio/mpeg',
      mpeg: 'audio/mpeg',
      m4a: 'audio/mp4',
      mp4: 'audio/mp4',
      wav: 'audio/wav',
      flac: 'audio/flac',
    };

    return byFormat[format] || 'application/octet-stream';
  }

  async rerank(options: AIRerankRequestOptions): Promise<AIRerankResponse> {
    const model =
      options.model ||
      this.config.settings?.rerank_model ||
      this.config.modelId;

    try {
      const response = await this.postJson<any>('/rerank', {
        model,
        query: options.query,
        documents: options.documents,
        ...(options.topN || this.config.settings?.top_n
          ? { top_n: options.topN || this.config.settings?.top_n }
          : {}),
        ...(options.provider || this.config.settings?.provider_preferences
          ? {
              provider:
                options.provider || this.config.settings?.provider_preferences,
            }
          : {}),
      });

      return {
        success: Array.isArray(response.results),
        id: response.id,
        model: response.model || model,
        provider: response.provider,
        results: Array.isArray(response.results)
          ? response.results.map((item: any) => ({
              index: item.index,
              relevanceScore: item.relevance_score ?? item.relevanceScore ?? 0,
              text: item.document?.text,
            }))
          : undefined,
        usage: this.mapTokenUsage(response.usage),
        error: Array.isArray(response.results)
          ? undefined
          : 'Rerank model returned no results',
      };
    } catch (error: any) {
      return withFailureCause({
        success: false,
        model,
        error: error.message || 'OpenAI-compatible rerank request failed',
      }, error);
    }
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      const modelType = this.getModelType();

      switch (modelType) {
        case 'image':
          return this.testImageConnection();
        case 'embedding':
          return this.testEmbeddingConnection();
        case 'audio':
          return this.testAudioConnection();
        case 'video':
          return this.testVideoConnection();
        case 'speech':
          return this.testSpeechConnection();
        case 'transcription':
          return this.testTranscriptionConnection();
        case 'rerank':
          return this.testRerankConnection();
        case 'text':
          break;
        default:
          return {
            success: false,
            message: `Connection test for model type "${modelType}" is not supported`,
          };
      }

      const response = await this.chat([{ role: 'user', content: 'Say OK' }], {
        maxTokens: 5,
      });
      if (response.success) {
        return {
          success: true,
          message: `Connection successful. Model: ${response.model || this.config.modelId}`,
        };
      }
      return { success: false, message: response.error || 'Unknown error' };
    } catch (error: any) {
      return { success: false, message: error.message || 'Connection failed' };
    }
  }

  private async testImageConnection(): Promise<{
    success: boolean;
    message: string;
  }> {
    const response = await this.generateImage(
      'Generate a simple connection test image with a clean OK mark.',
      { size: '1024x1024' },
    );

    if (response.success) {
      return {
        success: true,
        message: `Connection successful. Image model: ${response.model || this.config.modelId}`,
      };
    }

    return { success: false, message: response.error || 'Unknown error' };
  }

  private async testEmbeddingConnection(): Promise<{
    success: boolean;
    message: string;
  }> {
    const response = await this.generateEmbedding('Vendix connection test');

    if (response.success) {
      return {
        success: true,
        message: `Connection successful. Embedding model: ${response.model || this.config.modelId}`,
      };
    }

    return { success: false, message: response.error || 'Unknown error' };
  }

  private async testAudioConnection(): Promise<{
    success: boolean;
    message: string;
  }> {
    const response = await this.chat(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Reply with OK after reading this audio.' },
            {
              type: 'input_audio',
              input_audio: {
                data: this.buildSilentWavBase64(),
                format: 'wav',
              },
            },
          ],
        },
      ],
      { maxTokens: 10 },
    );

    if (response.success) {
      return {
        success: true,
        message: `Connection successful. Audio model: ${response.model || this.config.modelId}`,
      };
    }

    return { success: false, message: response.error || 'Unknown error' };
  }

  private async testVideoConnection(): Promise<{
    success: boolean;
    message: string;
  }> {
    if (this.isOpenRouterConfig()) {
      try {
        const response = await this.getJson<any>('/videos/models');
        const models = Array.isArray(response.data) ? response.data : [];
        const configuredModel = models.find(
          (model: any) => model.id === this.config.modelId,
        );

        if (configuredModel) {
          return {
            success: true,
            message: `Connection successful. Video model is available: ${this.config.modelId}`,
          };
        }

        return {
          success: false,
          message: `Video model was not found in OpenRouter video models: ${this.config.modelId}`,
        };
      } catch (error: any) {
        return {
          success: false,
          message: error.message || 'Video model availability check failed',
        };
      }
    }

    return {
      success: false,
      message:
        'Video connection test requires a provider-specific model listing endpoint',
    };
  }

  private async testSpeechConnection(): Promise<{
    success: boolean;
    message: string;
  }> {
    const response = await this.generateSpeech('OK');

    if (response.success) {
      return {
        success: true,
        message: `Connection successful. Speech model: ${response.model || this.config.modelId}`,
      };
    }

    return {
      success: false,
      message: this.describeAudioFailure(
        '/audio/speech',
        response.error || 'Unknown error',
      ),
    };
  }

  private async testTranscriptionConnection(): Promise<{
    success: boolean;
    message: string;
  }> {
    const response = await this.transcribeAudio({
      inputAudio: {
        data: this.buildSilentWavBase64(),
        format: 'wav',
      },
    });

    if (response.success) {
      return {
        success: true,
        message: `Connection successful. Transcription model: ${response.model || this.config.modelId}`,
      };
    }

    return {
      success: false,
      message: this.describeAudioFailure(
        '/audio/transcriptions',
        response.error || 'Unknown error',
      ),
    };
  }

  /**
   * Reframes a provider error when the real fault is neither the model id nor
   * the network, but a field the message never names.
   *
   * Two cases, both observed in production:
   *
   * 1. **The host has no such endpoint.** It answers identically for every
   *    model id, so forwarding its message unchanged sends the operator to
   *    edit the one field that cannot fix it.
   * 2. **The model is real but wired to the wrong capability.** A transcription
   *    model tested against `/audio/speech` is reported by the provider as
   *    *nonexistent* — true of that endpoint's catalog, and deeply misleading:
   *    the model exists, the endpoint is wrong, and the field to change is
   *    `model_type`. `openai/gpt-transcribe` saved as `speech` produced exactly
   *    "Model openai/gpt-transcribe does not exist" against OpenRouter.
   */
  private describeAudioFailure(path: string, error: string): string {
    const mismatch = this.describeCapabilityMismatch(path, error);
    if (mismatch) return mismatch;

    const looksLikeMissingEndpoint =
      /\b404\b|not found|no such (?:endpoint|route|path)|unknown (?:url|path|endpoint)|invalid url/i.test(
        error,
      );

    if (!looksLikeMissingEndpoint) return error;

    let host = this.config.baseUrl || 'the configured host';
    try {
      host = new URL(this.getApiRootBaseUrl()).host;
    } catch {
      // Keep the raw base_url: an unparseable one is itself worth showing.
    }

    return `${host} did not serve ${path} — "${error}". Check this configuration's endpoint, not its model: a host without audio support answers the same way for every model id.`;
  }

  /**
   * Names `model_type` when the model id itself contradicts the endpoint it was
   * sent to. Deliberately narrow: it only fires on an unmistakable id, so a
   * genuinely absent model still surfaces the provider's own words.
   */
  private describeCapabilityMismatch(
    path: string,
    error: string,
  ): string | null {
    const looksLikeUnknownModel =
      /does not exist|no such model|unknown model|model not found|invalid model/i.test(
        error,
      );
    if (!looksLikeUnknownModel) return null;

    const modelId = this.config.modelId || '';
    const expectations: Array<{
      path: string;
      pattern: RegExp;
      actual: string;
      configured: string;
    }> = [
      {
        path: '/audio/speech',
        pattern: /transcrib|whisper|\bstt\b|speech[-_]to[-_]text/i,
        actual: 'transcription',
        configured: 'speech',
      },
      {
        path: '/audio/transcriptions',
        pattern: /\btts\b|text[-_]to[-_]speech/i,
        actual: 'speech',
        configured: 'transcription',
      },
    ];

    const hit = expectations.find(
      (candidate) => candidate.path === path && candidate.pattern.test(modelId),
    );
    if (!hit) return null;

    return `"${error}" — but ${modelId} looks like a ${hit.actual} model and this configuration is saved as ${hit.configured}, so it was tested against ${path}. Change this configuration's model type to ${hit.actual}; the model id and the endpoint are fine.`;
  }

  private async testRerankConnection(): Promise<{
    success: boolean;
    message: string;
  }> {
    const response = await this.rerank({
      query: 'Which document says OK?',
      documents: ['OK', 'Something else'],
      topN: 1,
    });

    if (response.success) {
      return {
        success: true,
        message: `Connection successful. Rerank model: ${response.model || this.config.modelId}`,
      };
    }

    return { success: false, message: response.error || 'Unknown error' };
  }

  private parseToolArguments(raw: string): Record<string, any> {
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  async *chatStream(
    messages: AIMessage[],
    options?: AIRequestOptions,
  ): AsyncGenerator<AIStreamChunk> {
    // A consumer return() must abort the live HTTP body even without a D2 deadline.
    const controller = options?.agenticStream
      ? new AbortController()
      : undefined;
    const deadline = createAgentOperation(
      controller ? { ...options, signal: controller.signal } : options,
    );
    const abort = () => controller?.abort(options?.signal?.reason);
    if (controller && options?.signal) {
      if (options.signal.aborted) abort();
      else options.signal.addEventListener('abort', abort, { once: true });
    }
    let reportedUsage: AIResponse['usage'];
    try {
      deadline?.assertCanStart();
      const tools = options?.agenticStream
        ? canonicalAgentTools(options.tools)
        : options?.tools;
      const request = () =>
        this.client.chat.completions.create(
          {
            model: options?.model || this.config.modelId,
            messages: this.buildMessages(
              messages,
              options?.systemPrompt,
              options?.agenticStream,
            ) as any,
            temperature:
              options?.temperature ??
              this.config.settings?.temperature ??
              undefined,
            max_tokens:
              options?.maxTokens ??
              this.config.settings?.maxTokens ??
              undefined,
            stream: true,
            // Compatible endpoints must opt in per concrete config. A cache hint
            // or OpenAI SDK shape does not prove this capability is supported.
            ...(options?.agenticStream &&
              this.config.settings?.stream_usage_supported === true && {
                stream_options: { include_usage: true },
              }),
            ...(tools?.length && {
              tools: tools.map((t) => ({
                type: t.type as any,
                function: t.function,
              })),
            }),
            ...(options?.tool_choice && {
              tool_choice: options.tool_choice as any,
            }),
            ...this.reasoningControl(options),
            ...this.providerRouting(options),
          },
          ...(deadline
            ? ([{ signal: deadline.signal }] as const)
            : ([] as const)),
        );
      const stream = await this.withReasoningFallback(options, () =>
        deadline ? deadline.run(request) : request(),
      );

      let model: string | undefined;
      let finishReason: AIResponse['finish_reason'];
      let totalPromptTokens = 0;
      let totalCompletionTokens = 0;
      let observedUsage: Partial<NonNullable<AIResponse['usage']>> | undefined;
      let streamCost: { cost?: number; cachedPromptTokens?: number } = {};
      let served: { served_by?: string } = {};

      // Tool calls arrive as deltas keyed by `index`, with `function.arguments`
      // split across chunks — often a few characters at a time. They have to be
      // accumulated and emitted once complete; reading only `delta.content`
      // (as this loop used to) meant a turn where the model asked for a tool
      // ended at `done` with no text and no signal at all.
      const pending = new Map<
        number,
        { id: string; name: string; args: string }
      >();

      for await (const chunk of agentDeadlineStream(stream, deadline)) {
        if (chunk.model) model = chunk.model;
        served = { ...served, ...servedBy(chunk) };
        const finish = chunk.choices[0]?.finish_reason;
        if (finish)
          finishReason =
            finish === 'tool_calls'
              ? 'tool_calls'
              : finish === 'length'
                ? 'length'
                : 'stop';
        const delta = chunk.choices[0]?.delta;

        if (delta?.content) {
          yield { type: 'text', content: delta.content };
        }

        for (const call of delta?.tool_calls ?? []) {
          const slot = pending.get(call.index) ?? {
            id: '',
            name: '',
            args: '',
          };
          if (call.id) {
            if (options?.agenticStream && slot.id && slot.id !== call.id)
              throw new Error('Conflicting streamed tool call identity');
            slot.id = call.id;
          }
          if (call.function?.name) slot.name += call.function.name;
          if (call.function?.arguments) slot.args += call.function.arguments;
          pending.set(call.index, slot);
        }

        // Capture usage from the final chunk
        if (chunk.usage) {
          observedUsage = {
            promptTokens:
              chunk.usage.prompt_tokens -
              (chunk.usage.prompt_tokens_details?.cached_tokens ?? 0),
            completionTokens: chunk.usage.completion_tokens,
            cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
          };
          reportedUsage = {
            promptTokens:
              chunk.usage.prompt_tokens -
              (chunk.usage.prompt_tokens_details?.cached_tokens ?? 0),
            completionTokens: chunk.usage.completion_tokens,
            totalTokens: chunk.usage.total_tokens,
            ...(chunk.usage.prompt_tokens_details?.cached_tokens !==
              undefined && {
              cacheReadTokens: chunk.usage.prompt_tokens_details.cached_tokens,
            }),
            ...providerReportedCost(chunk.usage),
          };
          totalPromptTokens = chunk.usage.prompt_tokens || 0;
          streamCost = {
            ...cachedPromptTokens(chunk.usage),
            ...providerReportedCost(chunk.usage),
          };
          totalCompletionTokens = chunk.usage.completion_tokens || 0;
        }
      }

      if (options?.agenticStream)
        reportedUsage = reportedAgentUsage(reportedUsage);
      this.config.observeUsage?.(
        options?.agenticStream ? reportedUsage : observedUsage,
      );
      if (options?.agenticStream) {
        if (
          finishReason === undefined ||
          (finishReason === 'tool_calls' && pending.size === 0) ||
          (pending.size > 0 && !['tool_calls', 'stop'].includes(finishReason))
        )
          throw new Error('Incomplete provider stream');
        const calls = validateAgentToolCalls(
          [...pending.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, slot]) => ({
              id: slot.id,
              type: 'function' as const,
              function: { name: slot.name, arguments: slot.args },
            })),
          tools,
          options.deferredTools,
        );
        deadline?.assertCanStart();
        yield {
          type: 'done',
          ...(calls.length && { tool_calls: calls }),
          finish_reason: calls.length ? 'tool_calls' : finishReason,
          model,
          ...served,
          usage: reportedUsage,
          usage_state: reportedUsage ? 'reported' : 'unknown',
        };
        return;
      }
      for (const slot of pending.values()) {
        if (!slot.name) continue;
        deadline?.assertCanStart();
        yield {
          type: 'tool_call',
          tool: {
            id: slot.id || slot.name,
            name: slot.name,
            // Malformed JSON is the model's mistake, not a transport failure.
            // Emit the call anyway with empty args so the consumer can report
            // a bad invocation rather than lose the event entirely.
            arguments: this.parseToolArguments(slot.args),
          },
        };
      }

      deadline?.assertCanStart();
      yield {
        type: 'done',
        usage: {
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          totalTokens: totalPromptTokens + totalCompletionTokens,
          ...streamCost,
        },
      };
    } catch (error: any) {
      const frame: AIStreamChunk = {
        type: 'error',
        ...(options?.agenticStream && {
          error_code:
            deadline && isAgentAbort(error, deadline.signal)
              ? agentAbortFailure(error, deadline.signal).error_code
              : 'AI_STREAM_INVALID',
          usage: reportedUsage,
          usage_state: reportedUsage
            ? ('reported' as const)
            : ('unknown' as const),
        }),
        error:
          deadline && isAgentAbort(error, deadline.signal)
            ? agentAbortFailure(error, deadline.signal).error
            : error.message || 'OpenAI-compatible streaming failed',
      };
      yield deadline && isAgentAbort(error, deadline.signal)
        ? frame
        : withFailureCause(frame, error);
    } finally {
      controller?.abort();
      if (controller) options?.signal?.removeEventListener('abort', abort);
      deadline?.dispose();
    }
  }

  async *generateImageStream(
    prompt: string,
    options?: AIImageRequestOptions,
  ): AsyncGenerator<AIImageStreamChunk> {
    try {
      if (this.usesChatModalitiesImageGeneration()) {
        const model =
          options?.model ||
          this.config.settings?.image_model ||
          this.config.modelId;

        yield {
          type: 'progress',
          message: 'Generando imagen con OpenRouter',
          model,
        };

        const response = await this.tryChatModalitiesImage(prompt, options);

        if (response.success && response.imageBase64) {
          yield {
            type: 'completed',
            imageBase64: response.imageBase64,
            usage: response.usage,
            model: response.model,
            revisedPrompt: response.revisedPrompt,
          };
          yield {
            type: 'done',
            usage: response.usage,
            model: response.model,
          };
          return;
        }

        // Same auto fallback as the non-streaming path: pure image models
        // answer chat with the /images redirect.
        if (this.shouldFallbackToImagesApi(response.error)) {
          yield {
            type: 'progress',
            message: 'Reintentando en el endpoint de imágenes',
            model,
          };
          try {
            const retry = await this.generateImageWithOpenRouterImages(
              prompt,
              options,
            );
            if (retry.success && retry.imageBase64) {
              yield {
                type: 'completed',
                imageBase64: retry.imageBase64,
                usage: retry.usage,
                model: retry.model,
                revisedPrompt: retry.revisedPrompt,
              };
              yield {
                type: 'done',
                usage: retry.usage,
                model: retry.model,
              };
            } else {
              yield withFailureCause(
                {
                  type: 'error' as const,
                  error: retry.error || 'Image model did not return data',
                },
                retry,
              );
            }
          } catch (error: any) {
            yield withFailureCause(
              {
                type: 'error' as const,
                error: error?.message || 'Image request failed',
              },
              error,
            );
          }
          return;
        }

        yield withFailureCause(
          {
            type: 'error' as const,
            error: response.error || 'Image model did not return data',
          },
          response,
        );
        return;
      }

      if (this.shouldUseOpenRouterImagesApi()) {
        const viaImages = await this.generateImageWithOpenRouterImages(
          prompt,
          options,
        );
        if (!viaImages.success || !viaImages.imageBase64) {
          yield withFailureCause(
            {
              type: 'error' as const,
              error: viaImages.error || 'Image model did not return data',
            },
            viaImages,
          );
          return;
        }
        yield {
          type: 'completed',
          imageBase64: viaImages.imageBase64,
          usage: viaImages.usage,
          model: viaImages.model,
          revisedPrompt: viaImages.revisedPrompt,
        };
        yield {
          type: 'done',
          usage: viaImages.usage,
          model: viaImages.model,
        };
        return;
      }

      if (options?.referenceImages?.length) {
        yield* this.generateImageWithResponsesStream(prompt, options);
        return;
      }

      const model =
        options?.model ||
        this.config.settings?.image_model ||
        this.resolveStandardImageModel();
      yield {
        type: 'progress',
        message: 'Preparando generación de imagen',
        model,
      };

      const stream = await this.client.images.generate({
        prompt,
        model,
        n: 1,
        stream: true,
        partial_images: options?.partialImages ?? 2,
        size: options?.size || '1024x1024',
        quality: options?.quality || 'auto',
        output_format: options?.outputFormat || 'png',
        background: options?.background || 'auto',
        ...(options?.outputCompression !== undefined && {
          output_compression: options.outputCompression,
        }),
      } as any);

      let latestImageBase64: string | undefined;
      let usage: AIImageStreamChunk['usage'];

      for await (const event of stream as any) {
        if (event.type === 'image_generation.partial_image') {
          latestImageBase64 = event.b64_json;
          yield {
            type: 'partial_image',
            imageBase64: event.b64_json,
            partialImageIndex: event.partial_image_index,
            model,
          };
        }

        if (event.type === 'image_generation.completed') {
          latestImageBase64 = event.b64_json || latestImageBase64;
          usage = this.mapImageUsage(event.usage);
        }
      }

      if (!latestImageBase64) {
        const fallback = await this.generateImage(prompt, options);
        if (!fallback.success || !fallback.imageBase64) {
          yield withFailureCause(
            {
              type: 'error' as const,
              error: fallback.error || 'Image model did not return data',
            },
            fallback,
          );
          return;
        }
        latestImageBase64 = fallback.imageBase64;
        usage = fallback.usage;
      }

      yield {
        type: 'completed',
        imageBase64: latestImageBase64,
        usage,
        model,
      };
      yield { type: 'done', usage, model };
    } catch (error: any) {
      yield withFailureCause(
        {
          type: 'error' as const,
          error:
            error.message || 'OpenAI-compatible image generation stream failed',
        },
        error,
      );
    }
  }

  private async generateImageWithResponses(
    prompt: string,
    options: AIImageRequestOptions,
  ): Promise<AIImageResponse> {
    const responseModel =
      options.responseModel ||
      this.config.settings?.response_model ||
      this.config.modelId;

    const response = await (this.client as any).responses.create({
      model: responseModel,
      input: this.buildImageResponseInput(prompt, options),
      tools: [this.buildImageGenerationTool(options)],
      tool_choice: { type: 'image_generation' },
    });

    const imageCall = response.output?.find(
      (output: any) => output.type === 'image_generation_call',
    );

    return {
      success: !!imageCall?.result,
      imageBase64: imageCall?.result,
      revisedPrompt: imageCall?.revised_prompt,
      model: options.model || this.config.settings?.image_model,
      usage: this.mapResponseUsage(response.usage),
      error: imageCall?.result ? undefined : 'Image model did not return data',
    };
  }

  private async generateImageWithChatModalities(
    prompt: string,
    options?: AIImageRequestOptions,
  ): Promise<AIImageResponse> {
    const model =
      options?.model ||
      this.config.settings?.image_model ||
      this.config.modelId;

    const response = await this.client.chat.completions.create({
      model,
      messages: this.buildImageChatMessages(prompt, options) as any,
      modalities: this.config.settings?.modalities || ['image'],
    } as any);

    const message = response.choices?.[0]?.message as any;
    const imageBase64 = await this.extractImageBase64FromChatMessage(message);

    return {
      success: !!imageBase64,
      imageBase64,
      revisedPrompt:
        typeof message?.content === 'string' && message.content.trim()
          ? message.content
          : undefined,
      model: response.model || model,
      usage: this.mapChatUsage(response.usage),
      error: imageBase64 ? undefined : 'Image model did not return data',
    };
  }

  /**
   * Chat transport wrapped as data: the SDK throws on HTTP errors, but the
   * auto-mode fallback below needs to inspect the failure — a throw would
   * skip it and surface a transport the operator never chose.
   */
  private async tryChatModalitiesImage(
    prompt: string,
    options?: AIImageRequestOptions,
  ): Promise<AIImageResponse> {
    try {
      return await this.generateImageWithChatModalities(prompt, options);
    } catch (error: any) {
      return withFailureCause({
        success: false,
        error: error?.message || 'Chat-modalities image request failed',
      }, error);
    }
  }

  /**
   * OpenRouter Unified Image API: `POST {apiRoot}/images` with
   * `{ model, prompt }` — the exact contract from their docs:
   *
   *   curl https://openrouter.ai/api/v1/images \
   *     -H "Authorization: Bearer $KEY" \
   *     -d '{"model": "meta/muse-image", "prompt": "..."}'
   *
   * This is the ONLY transport for pure image models such as
   * `meta/muse-image`, which answer `/chat/completions` with a 404
   * redirecting here. The URL derives from the operator's configured base
   * URL — a pasted full `…/v1/images` endpoint is used verbatim — and the
   * default host only fills in for an empty base URL, never overrides one.
   *
   * Reference images travel as `input_references` (OpenAI-style `image_url`
   * parts), so edits keep their subject instead of generating from scratch.
   */
  private async generateImageWithOpenRouterImages(
    prompt: string,
    options?: AIImageRequestOptions,
  ): Promise<AIImageResponse> {
    const model =
      options?.model ||
      this.config.settings?.image_model ||
      this.config.modelId;

    const body: Record<string, any> = { model, prompt };
    if (options?.referenceImages?.length) {
      body.input_references = options.referenceImages.map((image) => ({
        type: 'image_url',
        image_url: {
          url: image.url,
          ...(image.detail
            ? {
                detail: image.detail === 'original' ? 'high' : image.detail,
              }
            : {}),
        },
      }));
    }
    const providerPrefs =
      this.config.settings?.provider_preferences ||
      this.config.settings?.provider;
    if (providerPrefs) {
      body.provider = providerPrefs;
    }

    const response = await this.postJson<any>('/images', body);
    const datum = response?.data?.[0] as any;
    const imageBase64 = await this.extractOpenRouterImage(datum);

    return {
      success: !!imageBase64,
      imageBase64,
      revisedPrompt: datum?.revised_prompt,
      model: response?.model || model,
      usage: this.mapImageUsage(response?.usage),
      error: imageBase64
        ? undefined
        : this.describeEmptyImagesResponse(response),
    };
  }

  private async extractOpenRouterImage(
    datum: any,
  ): Promise<string | undefined> {
    if (!datum) return undefined;

    if (typeof datum.b64_json === 'string' && datum.b64_json) {
      return this.prefixBase64Image(datum.b64_json, datum.media_type);
    }

    const url = datum.url || datum.image_url?.url;
    if (typeof url === 'string' && url) {
      return this.imageUrlToBase64(url);
    }

    return undefined;
  }

  private prefixBase64Image(b64: string, mediaType?: unknown): string {
    if (b64.startsWith('data:image/')) return b64;
    const mime =
      typeof mediaType === 'string' && mediaType.startsWith('image/')
        ? mediaType
        : this.sniffImageMime(b64);
    return `data:${mime};base64,${b64}`;
  }

  /**
   * Magic-byte sniff so a bare `b64_json` payload still renders when the
   * response carries no `media_type`. PNG is the default, not a guess at the
   * content: every image model in the catalog can emit it.
   */
  private sniffImageMime(b64: string): string {
    try {
      const head = Buffer.from(b64.slice(0, 24), 'base64');
      if (
        head.length >= 8 &&
        head[0] === 0x89 &&
        head[1] === 0x50 &&
        head[2] === 0x4e &&
        head[3] === 0x47
      ) {
        return 'image/png';
      }
      if (
        head.length >= 3 &&
        head[0] === 0xff &&
        head[1] === 0xd8 &&
        head[2] === 0xff
      ) {
        return 'image/jpeg';
      }
      if (
        head.length >= 6 &&
        head[0] === 0x47 &&
        head[1] === 0x49 &&
        head[2] === 0x46
      ) {
        return 'image/gif';
      }
      if (
        head.length >= 12 &&
        head.toString('ascii', 0, 4) === 'RIFF' &&
        head.toString('ascii', 8, 12) === 'WEBP'
      ) {
        return 'image/webp';
      }
    } catch {
      // Fall through to the default: a padding error must not fail the image.
    }
    return 'image/png';
  }

  private describeEmptyImagesResponse(response: any): string {
    const keys =
      response && typeof response === 'object'
        ? Object.keys(response).join(', ') || 'none'
        : 'non-object';
    return `Image model did not return data (response fields: ${keys})`;
  }

  private async *generateImageWithResponsesStream(
    prompt: string,
    options: AIImageRequestOptions,
  ): AsyncGenerator<AIImageStreamChunk> {
    const responseModel =
      options.responseModel ||
      this.config.settings?.response_model ||
      this.config.modelId;
    const imageModel =
      options.model || this.config.settings?.image_model || 'gpt-image-1';

    yield {
      type: 'progress',
      message: 'Analizando imágenes de referencia',
      model: imageModel,
    };

    const stream = await (this.client as any).responses.create({
      model: responseModel,
      input: this.buildImageResponseInput(prompt, options),
      stream: true,
      tools: [this.buildImageGenerationTool(options)],
      tool_choice: { type: 'image_generation' },
    });

    let latestImageBase64: string | undefined;
    let usage: AIImageStreamChunk['usage'];
    let revisedPrompt: string | undefined;

    for await (const event of stream as any) {
      if (event.type === 'response.image_generation_call.partial_image') {
        latestImageBase64 = event.partial_image_b64;
        yield {
          type: 'partial_image',
          imageBase64: event.partial_image_b64,
          partialImageIndex: event.partial_image_index,
          model: imageModel,
        };
      }

      if (
        event.type === 'response.output_item.done' &&
        event.item?.type === 'image_generation_call'
      ) {
        latestImageBase64 = event.item.result || latestImageBase64;
        revisedPrompt = event.item.revised_prompt || revisedPrompt;
      }

      if (event.type === 'response.completed') {
        usage = this.mapResponseUsage(event.response?.usage);
        const imageCall = event.response?.output?.find(
          (output: any) => output.type === 'image_generation_call',
        );
        latestImageBase64 = imageCall?.result || latestImageBase64;
        revisedPrompt = imageCall?.revised_prompt || revisedPrompt;
      }

      if (event.type === 'response.failed') {
        yield {
          type: 'error',
          error:
            event.response?.error?.message ||
            'Image generation response failed',
        };
        return;
      }
    }

    if (!latestImageBase64) {
      yield { type: 'error', error: 'Image model did not return data' };
      return;
    }

    yield {
      type: 'completed',
      imageBase64: latestImageBase64,
      usage,
      model: imageModel,
      revisedPrompt,
    };
    yield { type: 'done', usage, model: imageModel };
  }

  private buildImageGenerationTool(options: AIImageRequestOptions): any {
    return {
      type: 'image_generation',
      model:
        options.model || this.config.settings?.image_model || 'gpt-image-1',
      size: options.size || '1024x1024',
      quality: options.quality || 'auto',
      output_format: options.outputFormat || 'png',
      background: options.background || 'auto',
      partial_images: options.partialImages ?? 2,
      ...(options.inputFidelity && { input_fidelity: options.inputFidelity }),
      ...(options.action && { action: options.action }),
      ...(options.outputCompression !== undefined && {
        output_compression: options.outputCompression,
      }),
    };
  }

  private buildImageResponseInput(
    prompt: string,
    options: AIImageRequestOptions,
  ): any[] {
    return [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: prompt },
          ...(options.referenceImages || []).map((image) => ({
            type: 'input_image',
            image_url: image.url,
            detail: image.detail || 'auto',
          })),
        ],
      },
    ];
  }

  private buildImageChatMessages(
    prompt: string,
    options?: AIImageRequestOptions,
  ): AIMessage[] {
    const referenceImages = options?.referenceImages || [];

    if (!referenceImages.length) {
      return [{ role: 'user', content: prompt }];
    }

    return [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          ...referenceImages.map((image) => ({
            type: 'image_url' as const,
            image_url: {
              url: image.url,
              detail: image.detail === 'original' ? 'high' : image.detail,
            },
          })),
        ],
      },
    ];
  }

  private async extractImageBase64FromChatMessage(
    message: any,
  ): Promise<string | undefined> {
    const imageUrl =
      message?.images?.[0]?.image_url?.url ||
      message?.images?.[0]?.url ||
      message?.content?.find?.((part: any) => part?.image_url)?.image_url?.url;

    if (!imageUrl || typeof imageUrl !== 'string') {
      return undefined;
    }

    return this.imageUrlToBase64(imageUrl);
  }

  private async imageUrlToBase64(imageUrl: string): Promise<string> {
    if (imageUrl.startsWith('data:image/')) {
      return imageUrl;
    }

    if (!imageUrl.startsWith('http://') && !imageUrl.startsWith('https://')) {
      return imageUrl;
    }

    const response = await fetch(imageUrl);
    if (!response.ok) {
      throw new Error(`Generated image download failed: ${response.status}`);
    }

    const contentType = response.headers.get('content-type') || 'image/png';
    const buffer = Buffer.from(await response.arrayBuffer());
    return `data:${contentType};base64,${buffer.toString('base64')}`;
  }

  private async postJson<T>(
    path: string,
    body: Record<string, any>,
  ): Promise<T> {
    const response = await fetch(this.buildProviderUrl(path), {
      method: 'POST',
      headers: this.buildProviderHeaders(),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw Object.assign(new Error(await this.readProviderError(response)), {
        status: response.status,
      });
    }

    return (await response.json()) as T;
  }

  private async getJson<T>(pathOrUrl: string): Promise<T> {
    const response = await fetch(this.buildProviderUrl(pathOrUrl), {
      method: 'GET',
      headers: this.buildProviderHeaders(false),
    });

    if (!response.ok) {
      throw Object.assign(new Error(await this.readProviderError(response)), {
        status: response.status,
      });
    }

    return (await response.json()) as T;
  }

  private buildProviderHeaders(includeJson = true): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
    };

    if (includeJson) {
      headers['Content-Type'] = 'application/json';
    }

    const referer =
      this.config.settings?.http_referer ||
      this.config.settings?.httpReferer ||
      this.config.settings?.site_url;
    const title =
      this.config.settings?.x_openrouter_title ||
      this.config.settings?.appTitle ||
      this.config.settings?.site_name;

    if (referer) {
      headers['HTTP-Referer'] = referer;
    }

    if (title) {
      headers['X-OpenRouter-Title'] = title;
    }

    return headers;
  }

  private buildProviderUrl(pathOrUrl: string): string {
    if (pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')) {
      return pathOrUrl;
    }

    const apiRoot = this.getApiRootBaseUrl();
    const rootUrl = new URL(apiRoot);

    if (pathOrUrl.startsWith('/api/')) {
      return `${rootUrl.origin}${pathOrUrl}`;
    }

    return `${apiRoot.replace(/\/+$/, '')}/${pathOrUrl.replace(/^\/+/, '')}`;
  }

  private getApiRootBaseUrl(): string {
    const configuredRoot = this.toApiRootBaseUrl(this.config.baseUrl);

    if (configuredRoot) {
      return configuredRoot.replace(/\/+$/, '');
    }

    if (this.isOpenRouterConfig()) {
      return 'https://openrouter.ai/api/v1';
    }

    return 'https://api.openai.com/v1';
  }

  /** `Retry-After` as seconds or an HTTP date, in ms; undefined if absent or unreadable. */
  private parseRetryAfterMs(header: string | null): number | undefined {
    if (!header) return undefined;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(header);
    if (Number.isNaN(date)) return undefined;
    return Math.max(0, date - Date.now());
  }

  private async readProviderError(response: Response): Promise<string> {
    const fallback = `${response.status} ${response.statusText}`.trim();
    const text = await response.text();

    if (!text) {
      return fallback;
    }

    try {
      const parsed = JSON.parse(text);
      return (
        parsed.error?.message ||
        parsed.error ||
        parsed.message ||
        parsed.detail ||
        fallback
      );
    } catch {
      return text || fallback;
    }
  }

  private mapVideoResponse(response: any, model: string): AIVideoResponse {
    return {
      success: !!response.id && response.status !== 'failed',
      id: response.id,
      generationId: response.generation_id,
      pollingUrl: response.polling_url,
      status: response.status,
      urls: response.unsigned_urls,
      model,
      usage: this.mapTokenUsage(response.usage),
      error:
        response.status === 'failed'
          ? response.error || 'Video generation failed'
          : undefined,
    };
  }

  private async pollVideoUntilComplete(
    pollingUrl: string,
    model: string,
    options: AIVideoRequestOptions,
  ): Promise<AIVideoResponse> {
    const maxAttempts = options.maxPollAttempts ?? 60;
    const intervalMs = options.pollIntervalMs ?? 5000;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }

      const response = await this.getJson<any>(pollingUrl);
      const mapped = this.mapVideoResponse(response, model);

      if (mapped.status === 'completed' || mapped.status === 'failed') {
        return mapped;
      }
    }

    return {
      success: false,
      pollingUrl,
      model,
      status: 'in_progress',
      error: 'Video generation did not complete before polling timeout',
    };
  }

  private buildSilentWavBase64(): string {
    const sampleRate = 8000;
    const durationSeconds = 0.1;
    const samples = Math.floor(sampleRate * durationSeconds);
    const dataSize = samples * 2;
    const buffer = Buffer.alloc(44 + dataSize);

    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write('WAVE', 8);
    buffer.write('fmt ', 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * 2, 28);
    buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(dataSize, 40);

    return buffer.toString('base64');
  }

  private getDefaultSpeechVoice(model: string): string {
    if (model.toLowerCase().includes('grok-voice')) {
      return 'Eve';
    }

    // `alloy` is an OpenAI voice; Gemini refuses it with a 400.
    if (this.isGeminiSpeechModel(model)) {
      return GeminiSpeechProvider.DEFAULT_VOICE;
    }

    return 'alloy';
  }

  /** `google/gemini-3.8-flash-lite-tts`, `gemini-2.5-flash-preview-tts`, … */
  private isGeminiSpeechModel(model: string): boolean {
    const name = model.toLowerCase().split('/').pop() || '';
    return name.includes('gemini') && /(^|[-_.])tts([-_.]|$)/.test(name);
  }

  /** Already playable as returned: a WAV/MP3/OGG… body, not headerless PCM. */
  private isAudioContainer(
    buffer: Buffer,
    contentType: string | null,
  ): boolean {
    if (buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'RIFF') {
      return true;
    }
    return /wav|wave|mpeg|mp3|ogg|opus|aac|flac|webm/i.test(contentType || '');
  }

  private mapImageUsage(usage: any): AIImageResponse['usage'] {
    if (!usage) return undefined;
    return {
      promptTokens: usage.input_tokens || 0,
      completionTokens: usage.output_tokens || 0,
      totalTokens:
        usage.total_tokens ||
        (usage.input_tokens || 0) + (usage.output_tokens || 0),
      ...providerReportedCost(usage),
    };
  }

  private mapResponseUsage(usage: any): AIImageResponse['usage'] {
    if (!usage) return undefined;
    return {
      promptTokens: usage.input_tokens || usage.prompt_tokens || 0,
      completionTokens: usage.output_tokens || usage.completion_tokens || 0,
      totalTokens:
        usage.total_tokens ||
        (usage.input_tokens || usage.prompt_tokens || 0) +
          (usage.output_tokens || usage.completion_tokens || 0),
      ...providerReportedCost(usage),
    };
  }

  private mapChatUsage(usage: any): AIImageResponse['usage'] {
    if (!usage) return undefined;
    return {
      promptTokens: usage.prompt_tokens || usage.input_tokens || 0,
      completionTokens: usage.completion_tokens || usage.output_tokens || 0,
      totalTokens:
        usage.total_tokens ||
        (usage.prompt_tokens || usage.input_tokens || 0) +
          (usage.completion_tokens || usage.output_tokens || 0),
      ...providerReportedCost(usage),
    };
  }

  private mapTokenUsage(usage: any): AIResponse['usage'] | undefined {
    if (!usage) return undefined;
    const promptTokens =
      usage.prompt_tokens || usage.input_tokens || usage.total_tokens || 0;
    const completionTokens =
      usage.completion_tokens || usage.output_tokens || 0;
    return {
      promptTokens,
      completionTokens,
      totalTokens:
        usage.total_tokens ||
        usage.totalTokens ||
        promptTokens + completionTokens,
      ...(usage.seconds !== undefined && { seconds: usage.seconds }),
      ...(usage.cost !== undefined && { cost: usage.cost }),
      ...(usage.search_units !== undefined && {
        searchUnits: usage.search_units,
      }),
    } as any;
  }

  /**
   * Operator-chosen image transport. `auto` (absent or any unknown value)
   * preserves the historical routing; an explicit value is never
   * second-guessed — no fallback, no host sniffing.
   */
  private resolveImageMode():
    | 'auto'
    | 'chat_completions'
    | 'images_api'
    | 'standard' {
    const mode = this.config.settings?.image_generation_mode;
    if (
      mode === 'chat_completions' ||
      mode === 'images_api' ||
      mode === 'standard'
    ) {
      return mode;
    }
    return 'auto';
  }

  private shouldUseOpenRouterImagesApi(): boolean {
    return (
      this.getModelType() === 'image' &&
      this.resolveImageMode() === 'images_api' &&
      this.isOpenRouterConfig()
    );
  }

  /**
   * Standard-transport model default, split by config type so the image-model
   * fix cannot move legacy rows: image configs use their own model id, while
   * text (and any other) configs keep resolving to gpt-image-1 exactly as
   * before — the image apps' seed metadata carries no image_model and most
   * installs run them on the text default.
   */
  private resolveStandardImageModel(): string {
    return this.getModelType() === 'image'
      ? this.config.modelId
      : 'gpt-image-1';
  }

  /**
   * Auto-mode fallback: pure OpenRouter image models (meta/muse-image,
   * FLUX, …) are served ONLY on `POST /api/v1/images` and answer the chat
   * transport with a 404 naming that endpoint. Hybrids (Gemini/GPT image)
   * keep working on chat, so chat stays first and only this exact redirect
   * retries elsewhere — every other chat failure is returned as-is.
   */
  private shouldFallbackToImagesApi(error?: string): boolean {
    if (
      !error ||
      this.resolveImageMode() !== 'auto' ||
      !this.isOpenRouterConfig()
    ) {
      return false;
    }
    return /cannot be used with[^.]*chat\/completions/i.test(error);
  }

  private usesChatModalitiesImageGeneration(): boolean {
    if (this.getModelType() !== 'image') {
      return false;
    }

    const mode = this.resolveImageMode();
    if (mode === 'chat_completions') {
      return true;
    }
    if (mode === 'images_api' || mode === 'standard') {
      return false;
    }

    // auto: an explicit modalities opt-in, else the historical default of
    // routing OpenRouter image configs through chat first (with fallback).
    return (
      this.config.settings?.image_endpoint === 'chat_completions' ||
      this.config.settings?.modalities?.includes?.('image') === true ||
      this.isOpenRouterConfig()
    );
  }

  /**
   * Resolves which capability this configuration represents.
   *
   * Reading `settings.model_type` used to be the *only* source, and nothing in
   * the write path populates it — the superadmin DTO persists `model_type` as
   * its own column. So every speech and transcription configuration resolved to
   * `text`, its connection test fell through to `chat()`, and an audio model id
   * sent to `/chat/completions` came back as `Model <id> does not exist`. The
   * message named the model while the fault was the endpoint, which is why
   * changing the model never helped.
   *
   * Precedence is deliberately conservative so nothing that resolves to a
   * non-text type today changes answer:
   *
   * 1. `settings.model_type` — an explicit override some rows already carry.
   * 2. The column, when it says something other than `text`.
   * 3. The image heuristic, for configurations created before the column
   *    existed and still holding its `text` default.
   */
  private getModelType(): string {
    const override =
      this.config.settings?.model_type || this.config.settings?.modelType;

    if (typeof override === 'string' && override.trim()) {
      return override.trim();
    }

    if (this.config.modelType && this.config.modelType !== 'text') {
      return this.config.modelType;
    }

    return this.hasImageGenerationSettings()
      ? 'image'
      : (this.config.modelType ?? 'text');
  }

  private hasImageGenerationSettings(): boolean {
    return (
      this.config.settings?.image_generation_mode !== undefined ||
      this.config.settings?.image_endpoint !== undefined ||
      this.config.settings?.image_model !== undefined ||
      this.config.settings?.modalities?.includes?.('image') === true
    );
  }

  private isOpenRouterConfig(): boolean {
    return (
      this.config.baseUrl?.includes('openrouter.ai') === true ||
      this.config.provider.toLowerCase().includes('openrouter')
    );
  }

  private cleanBaseUrl(baseUrl?: string): string | undefined {
    if (!baseUrl) return undefined;

    return baseUrl.trim() || undefined;
  }

  private toOpenAIClientBaseUrl(baseUrl?: string): string | undefined {
    if (!baseUrl) return undefined;

    const urlWithoutTrailingSlash = baseUrl.replace(/\/+$/, '');
    for (const suffix of [
      '/chat/completions',
      '/images/generations',
      // The OpenRouter Unified Image API endpoint. Listed after the longer
      // OpenAI one: a pasted full `…/v1/images` URL must still derive a
      // working SDK root, while raw capability calls use it verbatim.
      '/images',
      '/responses',
      '/embeddings',
      '/videos',
      '/videos/models',
      '/audio/speech',
      '/audio/transcriptions',
      '/rerank',
    ]) {
      if (urlWithoutTrailingSlash.endsWith(suffix)) {
        return urlWithoutTrailingSlash.slice(0, -suffix.length);
      }
    }

    return baseUrl;
  }

  private toApiRootBaseUrl(baseUrl?: string): string | undefined {
    if (!baseUrl) return undefined;

    const urlWithoutTrailingSlash = baseUrl.replace(/\/+$/, '');
    for (const suffix of [
      '/chat/completions',
      '/images/generations',
      '/images',
      '/responses',
      '/embeddings',
      '/videos',
      '/videos/models',
      '/audio/speech',
      '/audio/transcriptions',
      '/rerank',
    ]) {
      if (urlWithoutTrailingSlash.endsWith(suffix)) {
        return urlWithoutTrailingSlash.slice(0, -suffix.length);
      }
    }

    return baseUrl;
  }

  private buildMessages(
    messages: AIMessage[],
    systemPrompt?: string,
    agentic?: boolean,
  ): AIMessage[] {
    if (agentic && systemPrompt) {
      const baseIndex = messages.findIndex(
        (message) => message.role === 'system',
      );
      const copy = messages.map(
        ({ context_retention: _retention, ...message }) => message,
      );
      if (baseIndex < 0)
        copy.unshift({ role: 'system', content: systemPrompt });
      else copy[baseIndex] = { ...copy[baseIndex], content: systemPrompt };
      return copy;
    }
    const result: AIMessage[] = [];
    if (systemPrompt) {
      result.push({ role: 'system', content: systemPrompt });
    }
    result.push(
      ...messages.map(
        ({ context_retention: _retention, ...message }) => message,
      ),
    );
    return result;
  }
}

/**
 * T5 (R21): the real USD cost of a call as the provider bills it. OpenRouter
 * sends it in `usage.cost` (credits = USD); any other shape is unknown and the
 * engine falls back to the config's per-model pricing. Internal only: the
 * client-bound filter (`withoutClientCost`) removes `usage.cost`.
 */
export function providerReportedCost(usage: unknown): { cost?: number } {
  const cost = (usage as { cost?: unknown } | null | undefined)?.cost;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
    ? { cost }
    : {};
}

/** Tokens of the prompt served from cache, when the provider counts them. */
function cachedPromptTokens(usage: unknown): { cachedPromptTokens?: number } {
  const cached = (
    usage as { prompt_tokens_details?: { cached_tokens?: unknown } } | undefined
  )?.prompt_tokens_details?.cached_tokens;
  return typeof cached === 'number' && Number.isSafeInteger(cached) && cached > 0
    ? { cachedPromptTokens: cached }
    : {};
}

/** OpenRouter names in `provider` who really answered; nobody else sends it. */
function servedBy(response: unknown): { served_by?: string } {
  const name = (response as { provider?: unknown } | undefined)?.provider;
  return typeof name === 'string' && name.trim()
    ? { served_by: name.trim().slice(0, 80) }
    : {};
}
