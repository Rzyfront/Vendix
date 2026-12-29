import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { AIEngineService } from '../../../../ai-engine/ai-engine.service';
import {
  AIMessage,
  AIResponse,
  AIToolCall,
  AIToolDefinition,
} from '../../../../ai-engine/interfaces/ai-provider.interface';
import { parseAiJson } from '../../../../ai-engine/utils/ai-json.util';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';

/** Keep in sync with `prisma/seeds/workflow-ai-step.application.ts`. */
export const WORKFLOW_AI_STEP_APP_KEY = 'workflow_ai_step';
/** Keep in sync with `prisma/seeds/workflow-insights-summary.application.ts`. */
export const WORKFLOW_INSIGHTS_APP_KEY = 'workflow_insights_summary';
/** QUI-1215 · Keep in sync with `prisma/seeds/workflow-wa-agent.application.ts`. */
export const WORKFLOW_WA_AGENT_APP_KEY = 'workflow_wa_agent';

// QUI-1094: `vex_design` = turns of «Diseñar con Vex» in the flow editor.
export const WORKFLOW_AI_PURPOSES = [
  'ai_step',
  'ai_step_test',
  'document_read',
  'insights_summary',
  'vex_design',
  // QUI-1215: WhatsApp nodes of the flows (hand-off summary, AI answers).
  'wa_agent',
] as const;
export type WorkflowAiPurpose = (typeof WORKFLOW_AI_PURPOSES)[number];

export type WorkflowAiUsageStatus = 'success' | 'failed' | 'skipped_quota';

/** Share of the plan quota (D4: the plan figures never change here). */
export const WORKFLOW_AI_WARNING_PERCENT = 80;
export const WORKFLOW_AI_BLOCK_PERCENT = 100;

export const WORKFLOW_AI_WARNING_TITLE = 'Tus flujos llevan el 80 % del cupo de IA del plan';
export const WORKFLOW_AI_BLOCK_TITLE =
  'Cupo de IA agotado: los pasos de IA pasan a revisión manual hasta el próximo mes';

/** The plan quota that Flows spends: tokens of `text_generation`. */
const QUOTA_FEATURE = 'text_generation' as const;
const ALERT_TTL_SECONDS = 40 * 24 * 60 * 60;
const INSIGHTS_URL = '/admin/workflows/insights';

/**
 * `ok`/`warning`: AI runs. `blocked`: the monthly tokens are used up, Flows
 * stops calling the AI (soft block) and the flow follows its manual path.
 * `unavailable`: the plan does not include AI text generation or the
 * subscription blocks it.
 */
export type WorkflowAiQuotaState = 'ok' | 'warning' | 'blocked' | 'unavailable';

export interface WorkflowAiQuota {
  state: WorkflowAiQuotaState;
  used: number;
  /** Null when the plan has no monthly token cap. */
  cap: number | null;
  /** Rounded down; null without a cap. */
  percent: number | null;
  /** UTC month of the plan counter, `YYYY-MM`. */
  period: string;
  /** Subscription reason when the state is `blocked` or `unavailable`. */
  reason: string | null;
  /**
   * Customer-facing pause message of the store's AI pool (`AI_POOL_001`:
   * which window is full and when it is back). Absent otherwise.
   */
  message?: string | null;
}

export interface WorkflowAiTokens {
  prompt: number;
  completion: number;
  total: number;
}

export interface WorkflowAiRunInput {
  appKey: string;
  purpose: WorkflowAiPurpose;
  messages: AIMessage[];
  variables?: Record<string, string>;
  definitionId?: number | null;
  instanceId?: number | null;
  stageKey?: string | null;
  /** QUI-1225: catalog tools the AI step offers (absent = none). */
  tools?: AIToolDefinition[];
  /** QUI-1225: `none` forces the final answer once the tool cap is reached. */
  toolChoice?: 'auto' | 'none';
  /**
   * QUI-1215 B: an empty answer is a valid decision (the WhatsApp agent
   * chose to stay quiet), not a provider failure to retry (review r1 H3).
   */
  allowEmpty?: boolean;
}

export type WorkflowAiRunResult =
  | {
      status: 'success';
      content: string;
      /** Parsed JSON object of the answer, or null when it is not JSON. */
      json: unknown;
      model: string | null;
      tokens: WorkflowAiTokens;
      /** QUI-1225: tools the AI asked to call (only when tools were offered). */
      toolCalls?: AIToolCall[];
    }
  | { status: 'skipped_quota'; quota: WorkflowAiQuota }
  | { status: 'failed'; error: string; code: string | null; retryable: boolean };

/** QUI-1094: result of an audio call (transcription or speech). */
export type WorkflowAiMediaResult<T> =
  | { status: 'success'; value: T; model: string | null; tokens: WorkflowAiTokens }
  | Exclude<WorkflowAiRunResult, { status: 'success' }>;

export interface WorkflowAiUsageInput {
  purpose: WorkflowAiPurpose;
  status: WorkflowAiUsageStatus;
  appKey?: string | null;
  model?: string | null;
  tokens?: Partial<WorkflowAiTokens> | null;
  /** T5 (R21): internal USD cost of the call, when the engine knew it. */
  costUsd?: number | null;
  definitionId?: number | null;
  instanceId?: number | null;
  stageKey?: string | null;
}

/** What a ledger row is attributed to, before its status is known. */
export type WorkflowAiUsageRef = Omit<WorkflowAiUsageInput, 'status'>;

/** The provider answered successfully with an empty transcription (final, not retried). */
export const EMPTY_TRANSCRIPTION_CODE = 'EMPTY_TRANSCRIPTION';

/** The provider answered successfully with no audio (final, not retried). */
export const EMPTY_AUDIO_CODE = 'EMPTY_AUDIO';

/** Errors of configuration or permission: retrying the same call cannot help. */
const NON_RETRYABLE_CODES = new Set(['SUBSCRIPTION_005', 'AI_APP_001', 'AI_APP_003', 'AI_CONFIG_001', 'AI_PROVIDER_002', 'AI_POOL_001']);

/**
 * Quota pauses: the call was refused before reaching the provider (nothing is
 * consumed) and retrying cannot help until the window renews. The step is
 * settled as skipped for quota, with the pause message, instead of failing
 * and being retried by the outbox (review r1 P2-2).
 */
const QUOTA_PAUSE_CODES = new Set(['SUBSCRIPTION_006', 'AI_POOL_001']);

/** Pause message carried by an `AI_POOL_001` exception, when any. */
function pauseMessageOf(e: unknown, code: string | null): string | null {
  if (code !== 'AI_POOL_001' || !(e instanceof VendixHttpException)) return null;
  const body = e.getResponse() as { message?: unknown } | string;
  const msg = typeof body === 'string' ? body : body?.message;
  return typeof msg === 'string' && msg.trim().length > 0 ? msg : null;
}

/**
 * Single gateway for every AI call made by Flows (flujos-adm P6.3): the AI
 * step, its test, the document read and the weekly summary. It checks the
 * plan quota first (soft block at 100 %), calls `AIEngineService.run` (which
 * still owns the plan gate and the quota counter), records one
 * `workflow_ai_usage` row per call and warns the owners once per month at
 * 80 % and at 100 %.
 */
@Injectable()
export class WorkflowAiService {
  private readonly logger = new Logger(WorkflowAiService.name);

  constructor(
    private readonly ai: AIEngineService,
    private readonly prisma: StorePrismaService,
    private readonly access: SubscriptionAccessService,
    private readonly notifications: NotificationsService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async quota(): Promise<WorkflowAiQuota> {
    const storeId = this.storeId();
    const period = currentPeriod();
    const [check, snapshot] = await Promise.all([
      this.access.canUseAIFeature(storeId, QUOTA_FEATURE),
      this.access.getAIUsageSnapshot(storeId),
    ]);
    const entry = snapshot[QUOTA_FEATURE];
    const used = entry?.used ?? 0;
    const cap = entry?.cap ?? null;
    const percent = cap ? Math.floor((used / cap) * 100) : null;
    if (!check.allowed) {
      const exhausted = check.reason === 'SUBSCRIPTION_006';
      return { state: exhausted ? 'blocked' : 'unavailable', used, cap, percent, period, reason: check.reason ?? null };
    }
    return { state: stateOf(percent), used, cap, percent, period, reason: null };
  }

  async run(input: WorkflowAiRunInput): Promise<WorkflowAiRunResult> {
    const quota = await this.quota();
    if (quota.state === 'blocked') return this.skipped(usageRef(input), quota);

    let response: AIResponse;
    try {
      const toolOptions =
        input.tools && input.tools.length > 0
          ? { tools: input.tools, tool_choice: input.toolChoice ?? 'auto' }
          : undefined;
      response = toolOptions
        ? await this.ai.run(input.appKey, input.variables ?? {}, input.messages, toolOptions)
        : await this.ai.run(input.appKey, input.variables ?? {}, input.messages);
    } catch (e) {
      const code = e instanceof VendixHttpException ? e.errorCode : null;
      if (code && QUOTA_PAUSE_CODES.has(code)) {
        return this.skipped(usageRef(input), {
          ...quota,
          state: 'blocked',
          reason: code,
          message: pauseMessageOf(e, code),
        });
      }
      await this.recordUsage({ ...usageRef(input), status: 'failed' });
      return {
        status: 'failed',
        error: (e as Error)?.message ?? 'AI call failed',
        code,
        retryable: code === null || !NON_RETRYABLE_CODES.has(code),
      };
    }

    const tokens = tokensOf(response);
    // QUI-1225: a tool request may come without text.
    const toolCalls = input.tools?.length ? (response.tool_calls ?? []) : [];
    const empty = !response.content && toolCalls.length === 0;
    if (!response.success || (empty && !input.allowEmpty)) {
      await this.recordUsage({
        ...usageRef(input),
        status: 'failed',
        model: response.model ?? null,
        tokens,
        costUsd: response.cost_usd ?? null,
      });
      return {
        status: 'failed',
        error: response.error ?? 'Empty AI response',
        code: response.error_code ?? null,
        retryable: response.retryable ?? true,
      };
    }

    await this.recordUsage({
      ...usageRef(input),
      status: 'success',
      model: response.model ?? null,
      tokens,
      costUsd: response.cost_usd ?? null,
    });
    await this.warnAfterSpend(quota, tokens.total);
    const content = response.content ?? '';
    return {
      status: 'success',
      content,
      json: parseJson(content),
      model: response.model ?? null,
      tokens,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  /**
   * QUI-1094: speech to text through a `transcription` application. Same soft
   * quota block and ledger as `run`; the engine meters the provider call.
   * The retries of one step share `chargeId` and are charged once (QUI-1477).
   */
  async transcribe(
    ref: WorkflowAiUsageRef & { appKey: string },
    audio: { data: string; format: string },
    chargeId?: string,
  ): Promise<WorkflowAiMediaResult<{ text: string }>> {
    return this.media(ref, async () => {
      const r = await this.ai.runTranscription(
        ref.appKey,
        { inputAudio: audio },
        undefined,
        chargeId,
      );
      const ok = !!r.success && typeof r.text === 'string' && r.text.trim().length > 0;
      // The provider answered but heard nothing: retrying the same audio gives
      // the same empty text, so it is a final failure (not retried).
      const empty = !ok && !!r.success;
      return {
        ok,
        error: r.error ?? 'Empty transcription',
        ...(empty ? { code: EMPTY_TRANSCRIPTION_CODE, retryable: false } : {}),
        model: r.model ?? null,
        tokens: r.usage?.totalTokens ?? 0,
        costUsd: r.usage?.cost ?? null,
        value: { text: (r.text ?? '').trim() },
      };
    });
  }

  /**
   * QUI-1094: text to speech through a `speech` application (`{{text}}`).
   * QUI-1477: `deliver` saves the audio and only then it is charged, once per
   * `chargeId`; when it throws, the call fails as retryable and costs nothing.
   */
  async speak(
    ref: WorkflowAiUsageRef & { appKey: string },
    text: string,
    delivery: {
      deliver?: (audio: { audioBase64: string; contentType: string }) => Promise<void>;
      chargeId?: string;
    } = {},
  ): Promise<WorkflowAiMediaResult<{ audioBase64: string; contentType: string }>> {
    return this.media(ref, async () => {
      const { deliver, chargeId } = delivery;
      const audioOf = (answer: { audioBase64?: string; contentType?: string }) => ({
        audioBase64: answer.audioBase64 ?? '',
        contentType: answer.contentType || 'audio/mpeg',
      });
      const r = await this.ai.runSpeech(ref.appKey, { text }, undefined, {
        deliver: deliver && ((answer) => deliver(audioOf(answer))),
        chargeId,
      });
      const ok = !!r.success && !!r.audioBase64;
      // The provider answered but returned no audio: retrying would pay again
      // for the same empty answer, so it is a final failure (not retried).
      const empty = !ok && !!r.success;
      return {
        ok,
        error: r.error ?? 'Empty audio',
        ...(empty ? { code: EMPTY_AUDIO_CODE, retryable: false } : {}),
        model: r.model ?? null,
        tokens: 0,
        value: audioOf(r),
      };
    });
  }

  private async media<T>(
    ref: WorkflowAiUsageRef,
    call: () => Promise<{
      ok: boolean;
      error: string;
      model: string | null;
      tokens: number;
      /** T5: internal USD cost when the provider reported it. */
      costUsd?: number | null;
      value: T;
      /** Failure code when `ok` is false (default null). */
      code?: string;
      /** Whether a non-ok answer may be retried (default true). */
      retryable?: boolean;
    }>,
  ): Promise<WorkflowAiMediaResult<T>> {
    const quota = await this.quota();
    if (quota.state === 'blocked') return (await this.skipped(ref, quota)) as WorkflowAiMediaResult<T>;
    let out: Awaited<ReturnType<typeof call>>;
    try {
      out = await call();
    } catch (e) {
      const code = e instanceof VendixHttpException ? e.errorCode : null;
      if (code && QUOTA_PAUSE_CODES.has(code)) {
        return (await this.skipped(ref, {
          ...quota,
          state: 'blocked',
          reason: code,
          message: pauseMessageOf(e, code),
        })) as WorkflowAiMediaResult<T>;
      }
      await this.recordUsage({ ...ref, status: 'failed' });
      return {
        status: 'failed',
        error: (e as Error)?.message ?? 'AI call failed',
        code,
        retryable: code === null || !NON_RETRYABLE_CODES.has(code),
      };
    }
    const tokens = { prompt: out.tokens, completion: 0, total: out.tokens };
    if (!out.ok) {
      await this.recordUsage({ ...ref, status: 'failed', model: out.model, tokens, costUsd: out.costUsd });
      return {
        status: 'failed',
        error: out.error,
        code: out.code ?? null,
        retryable: out.retryable ?? true,
      };
    }
    await this.recordUsage({ ...ref, status: 'success', model: out.model, tokens, costUsd: out.costUsd });
    await this.warnAfterSpend(quota, tokens.total);
    return { status: 'success', value: out.value, model: out.model, tokens };
  }

  /**
   * Writes one ledger row. Never throws: losing the attribution of one call is
   * better than failing the flow step that already spent the tokens.
   */
  async recordUsage(input: WorkflowAiUsageInput): Promise<void> {
    try {
      await this.prisma.workflow_ai_usage.create({
        data: {
          store_id: this.storeId(),
          definition_id: input.definitionId ?? null,
          instance_id: input.instanceId ?? null,
          stage_key: input.stageKey ?? null,
          purpose: input.purpose,
          app_key: input.appKey ?? null,
          model: input.model ? input.model.slice(0, 100) : null,
          prompt_tokens: input.tokens?.prompt ?? 0,
          completion_tokens: input.tokens?.completion ?? 0,
          total_tokens: input.tokens?.total ?? 0,
          cost_usd: validCost(input.costUsd) ? input.costUsd : 0,
          status: input.status,
        },
      });
    } catch (e) {
      this.logger.warn(`AI usage of ${input.purpose} not recorded: ${(e as Error)?.message}`);
    }
  }

  /**
   * Re-reads the plan counter after a call made outside `run()` (the document
   * read) and sends the 80 %/100 % warning when it applies.
   */
  async warnIfThresholdReached(): Promise<void> {
    try {
      const quota = await this.quota();
      await this.warnAfterSpend(quota, 0);
    } catch (e) {
      this.logger.warn(`AI quota warning check failed: ${(e as Error)?.message}`);
    }
  }

  /**
   * Soft block for an AI call made outside `run()` (the document read): when
   * the plan quota is used up it records the skipped call and alerts once,
   * like the AI step, and returns the quota; null means the call may go on.
   */
  async blockedQuota(ref: WorkflowAiUsageRef): Promise<WorkflowAiQuota | null> {
    const quota = await this.quota();
    if (quota.state !== 'blocked') return null;
    await this.skipped(ref, quota);
    return quota;
  }

  private async skipped(ref: WorkflowAiUsageRef, quota: WorkflowAiQuota): Promise<WorkflowAiRunResult> {
    await this.recordUsage({ ...ref, status: 'skipped_quota' });
    await this.alertOnce(WORKFLOW_AI_BLOCK_PERCENT, quota);
    return { status: 'skipped_quota', quota };
  }

  private async warnAfterSpend(before: WorkflowAiQuota, spent: number): Promise<void> {
    if (!before.cap) return;
    const used = before.used + spent;
    const percent = Math.floor((used / before.cap) * 100);
    const after: WorkflowAiQuota = { ...before, used, percent, state: stateOf(percent) };
    if (percent >= WORKFLOW_AI_BLOCK_PERCENT) await this.alertOnce(WORKFLOW_AI_BLOCK_PERCENT, after);
    else if (percent >= WORKFLOW_AI_WARNING_PERCENT) await this.alertOnce(WORKFLOW_AI_WARNING_PERCENT, after);
  }

  /** One notification per store, threshold and month (Redis SET NX). */
  private async alertOnce(threshold: number, quota: WorkflowAiQuota): Promise<void> {
    const storeId = this.storeId();
    try {
      const key = `workflows:ai:quota-alert:${threshold}:${storeId}:${quota.period}`;
      const claimed = await this.redis.set(key, '1', 'EX', ALERT_TTL_SECONDS, 'NX');
      if (claimed !== 'OK') return;
      const blocked = threshold >= WORKFLOW_AI_BLOCK_PERCENT;
      await this.notifications.createAndBroadcast(
        storeId,
        'workflow_task',
        blocked ? WORKFLOW_AI_BLOCK_TITLE : WORKFLOW_AI_WARNING_TITLE,
        blocked
          ? 'Las solicitudes siguen su curso y los pasos de IA quedan para llenar a mano. Amplía tu plan para seguir usando la IA.'
          : `Llevas ${formatTokens(quota.used)} de ${formatTokens(quota.cap ?? 0)} tokens este mes. Al llegar al 100 % los pasos de IA pasan a revisión manual.`,
        {
          kind: 'workflow_ai_quota',
          flow_variant: 'usage_alert',
          threshold,
          period: quota.period,
          url: INSIGHTS_URL,
        },
      );
    } catch (e) {
      this.logger.warn(`AI quota alert ${threshold}% of store ${storeId} failed: ${(e as Error)?.message}`);
    }
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new Error('WorkflowAiService needs a store context');
    return storeId;
  }
}

function usageRef(input: WorkflowAiRunInput): WorkflowAiUsageRef {
  return {
    purpose: input.purpose,
    appKey: input.appKey,
    definitionId: input.definitionId ?? null,
    instanceId: input.instanceId ?? null,
    stageKey: input.stageKey ?? null,
  };
}

function stateOf(percent: number | null): WorkflowAiQuotaState {
  if (percent === null) return 'ok';
  if (percent >= WORKFLOW_AI_BLOCK_PERCENT) return 'blocked';
  if (percent >= WORKFLOW_AI_WARNING_PERCENT) return 'warning';
  return 'ok';
}

function validCost(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function tokensOf(response: AIResponse): WorkflowAiTokens {
  const prompt = response.usage?.promptTokens ?? 0;
  const completion = response.usage?.completionTokens ?? 0;
  return { prompt, completion, total: response.usage?.totalTokens ?? prompt + completion };
}

function parseJson(content: string): unknown {
  try {
    return parseAiJson(content);
  } catch {
    return null;
  }
}

/** UTC month, the same period as the plan counter in Redis. */
function currentPeriod(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function formatTokens(n: number): string {
  return new Intl.NumberFormat('es-CO').format(n);
}
