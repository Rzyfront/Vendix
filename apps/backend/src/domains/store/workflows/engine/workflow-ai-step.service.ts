import { Injectable, Logger, Optional } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  WorkflowDefinitionV1,
  WorkflowStageDef,
  findStage,
} from '@common/workflows/contract';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  WORKFLOW_AI_STEP_APP_KEY,
  WorkflowAiRunInput,
  WorkflowAiService,
  WorkflowAiTokens,
} from '../ai/workflow-ai.service';
import { maxToolCalls, offeredCapabilityTools } from './capabilities/capability-tools';
import {
  AiToolCallOutcome,
  WorkflowCapabilityToolsService,
} from './capabilities/workflow-capability-tools.service';
import {
  AiStepAnswer,
  AiStepFailure,
  aiStepFailure,
  buildAiStepMessages,
  failureOfRun,
  validateAiStepAnswer,
} from './workflow-ai-step.logic';
import { WorkflowAdvanceService } from './workflow-advance.service';
import { WorkflowAiMediaService, isMediaTask } from './workflow-ai-media.service';
import { WorkflowEngineService } from './workflow-engine.service';
import {
  WorkflowIdempotencyConflict,
  WorkflowInstanceRow,
  WorkflowTx,
} from './workflow-engine.types';
import { WorkflowEventsService } from './workflow-events.service';
import { systemIdempotencyKey } from './workflow-idempotency';
import { WorkflowLoaderService } from './workflow-loader.service';
import { AI_STEP_OUTBOX_KIND, WorkflowStageService } from './workflow-stage.service';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../subscriptions/services/plan-feature-gate.service';
import { WorkflowTickService } from './workflow-tick.service';

/** What the dispatcher hands over: the claimed `ai_step` outbox row. */
export interface AiStepRow {
  id: number;
  store_id: number;
  instance_id: number | null;
  payload: Record<string, unknown>;
}

interface LoadedAiStep {
  instance: WorkflowInstanceRow;
  definition: WorkflowDefinitionV1;
  stage: WorkflowStageDef;
}

type Settlement =
  | {
      answer: AiStepAnswer;
      model: string | null;
      tokens: WorkflowAiTokens;
      /** QUI-1094 `speak`: the generated audio joins the dossier. */
      attach?: { fieldKey: string; fileId: number };
      /** QUI-1225: catalog tool calls the AI made in this run. */
      toolCalls?: number;
    }
  | { failure: AiStepFailure };

const SYSTEM = { type: 'system', id: null } as const;

/**
 * QUI-1092: a paused AI step (plan without `ai_workflow_nodes_enabled`) is
 * checked again with a growing backoff, so it resumes by itself after an
 * upgrade without piling up outbox rows: 1 h, 2 h, 4 h, 8 h, 16 h, then every
 * 24 h (`AI_STEP_PAUSE_MAX_RECHECK_MS`). The attempt travels in the re-queued
 * payload (`pause_attempt`).
 */
export const AI_STEP_PAUSE_RECHECK_MS = 60 * 60 * 1000;
export const AI_STEP_PAUSE_MAX_RECHECK_MS = 24 * 60 * 60 * 1000;

/** Delay before the next check of a paused AI step (attempt 0 = first pause). */
export function aiStepPauseDelayMs(attempt: number): number {
  const safe = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(
    AI_STEP_PAUSE_RECHECK_MS * 2 ** Math.min(safe, 16),
    AI_STEP_PAUSE_MAX_RECHECK_MS,
  );
}

/** QUI-1225: how the AI must use the catalog tools and still answer. */
export const AI_TOOLS_NOTE =
  'Puedes usar las herramientas ofrecidas para consultar o hacer cosas en el negocio. ' +
  'Una herramienta con estado "pending_approval" quedó esperando a una persona: no la des por hecha. ' +
  'Cuando termines, responde solo con el JSON de la respuesta (values, confidence, reason).';

/** H1 (review r1): told to the AI when earlier calls of this entry are replayed. */
export const AI_TOOLS_RESUME_NOTE =
  'Las llamadas a herramientas de arriba ya se hicieron en un intento anterior de este mismo paso, ' +
  'con el resultado que muestran: no las repitas; continúa desde ahí. ' +
  'Las búsquedas y consultas no se repiten aquí: si necesitas sus datos, vuelve a pedirlas.';

/** Longest tool data handed to the model (JSON characters). */
export const AI_TOOL_DATA_MAX_CHARS = 8000;

/**
 * QUI-1225 (F3): tool data (rows of a search, stock) as the model reads it:
 * whole when it fits, otherwise cut at the limit and marked as cut, so a
 * large search never floods the conversation.
 */
function boundedToolData(data: unknown): unknown {
  const text = JSON.stringify(data) ?? 'null';
  if (text.length <= AI_TOOL_DATA_MAX_CHARS) return data;
  return { truncated: true, partial_json: text.slice(0, AI_TOOL_DATA_MAX_CHARS) };
}

/** What the AI reads as the result of one tool call (never secrets). */
export function toolResultForAi(outcome: AiToolCallOutcome): string {
  switch (outcome.status) {
    case 'done':
      return JSON.stringify({
        status: 'done',
        record_id: outcome.record_id,
        ...(outcome.data !== undefined && { data: boundedToolData(outcome.data) }),
      });
    case 'pending_approval':
      return JSON.stringify({
        status: 'pending_approval',
        message: 'Quedó pendiente de aprobación de una persona; todavía no está hecho.',
      });
    case 'rejected':
      return JSON.stringify({ status: 'rejected', message: 'Una persona rechazó esta acción; no se hizo.' });
    default:
      return JSON.stringify({ status: 'error', message: outcome.error });
  }
}

export const AI_STEP_PAUSED_REASON =
  'El paso de IA está en pausa: tu plan no incluye los flujos automatizados impulsados con IA. Mejora tu plan para reanudarlo.';

/**
 * P6.1: runs the AI of an `ai` stage from its `ai_step` outbox row. The model
 * call goes through the metered gateway OUTSIDE any transaction; only its
 * validated answer (or the failure) is written, in one transaction under the
 * instance lock, and the request never stays stuck: a person fills the fields
 * by hand (review) or the stage's error policy decides.
 */
@Injectable()
export class WorkflowAiStepService {
  private readonly logger = new Logger(WorkflowAiStepService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly loader: WorkflowLoaderService,
    private readonly events: WorkflowEventsService,
    private readonly stages: WorkflowStageService,
    private readonly advancer: WorkflowAdvanceService,
    private readonly ticker: WorkflowTickService,
    private readonly engine: WorkflowEngineService,
    private readonly ai: WorkflowAiService,
    // QUI-1092: plan switch `ai_workflow_nodes_enabled`; absent = fail-open.
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
    // QUI-1094: audio nodes (transcribe / speak).
    @Optional() private readonly media?: WorkflowAiMediaService,
    // QUI-1225: catalog tools of the AI step; absent = the step uses none.
    @Optional() private readonly tools?: WorkflowCapabilityToolsService,
  ) {
    warnIfPlanFeatureGateMissing(planFeatures, WorkflowAiStepService.name);
  }

  /** A retryable provider failure throws so the outbox retries with backoff. */
  async execute(row: AiStepRow): Promise<void> {
    const loaded = await this.load(row);
    if (!loaded) return;
    const { instance, definition, stage } = loaded;
    if (
      this.planFeatures &&
      !(await this.planFeatures.isEnabled('ai_workflow_nodes', instance.store_id))
    ) {
      await this.pause(loaded, row);
      return;
    }
    if (isMediaTask(stage.ai?.task)) {
      if (!this.media) {
        await this.settle(loaded, { failure: aiStepFailure('provider_error') });
        return;
      }
      // A retryable provider failure throws here, like the text path.
      await this.settle(loaded, await this.media.run(instance, definition, stage));
      return;
    }
    await this.settle(loaded, await this.runText(loaded));
  }

  /**
   * The text tasks. Without catalog tools: one call, as always. With tools
   * (QUI-1225): a tool loop where the AI may call the offered capabilities up
   * to `max_tool_calls` times (each call runs as the publisher, permission
   * checked again, and is recorded in the history), then answers with the
   * declared outputs. A retryable provider failure throws so the outbox
   * retries; the tool ledger keeps a retried run from repeating an effect.
   */
  private async runText(loaded: LoadedAiStep): Promise<Settlement> {
    const { instance, definition, stage } = loaded;
    const ai = stage.ai!;
    const messages = buildAiStepMessages(definition, stage, instance.data ?? {});
    const offered =
      this.tools && (ai.tools ?? []).some((t) => t.mode !== 'off')
        ? offeredCapabilityTools(ai, await this.tools.publisherPermissions(instance))
        : [];
    if (offered.length > 0) messages.push({ role: 'user', content: AI_TOOLS_NOTE });
    const cap = maxToolCalls(ai);
    const tokens: WorkflowAiTokens = { prompt: 0, completion: 0, total: 0 };
    let calls = 0;
    // H1 (review r1): a retried or resumed run of the same stage entry first
    // replays the calls an earlier run already made (and what they ended in),
    // so the model continues instead of starting over: a non-deterministic
    // model would otherwise call the same capability again with slightly
    // different arguments, a new ledger key, and repeat the effect. They count
    // against the cap of this stage entry.
    const prior = offered.length > 0 && this.tools ? await this.tools.priorCalls(instance) : [];
    if (prior.length > 0) {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: prior.map((p, i) => ({
          id: `prior_${i + 1}`,
          type: 'function' as const,
          function: { name: p.tool_name, arguments: JSON.stringify(p.args) },
        })),
      });
      prior.forEach((p, i) =>
        messages.push({ role: 'tool', tool_call_id: `prior_${i + 1}`, content: toolResultForAi(p.outcome) }),
      );
      messages.push({ role: 'user', content: AI_TOOLS_RESUME_NOTE });
      calls = Math.min(prior.length, cap);
    }
    let model: string | null = null;
    // H1 (review r2): every call the AI asks for counts against the cap (a
    // tool that was not offered or invalid arguments too), and the rounds with
    // the provider have their own hard limit: past it the AI must answer, so a
    // model that keeps asking for something never loops on paid calls.
    const maxRounds = cap + 2;
    let round = 0;
    for (;;) {
      round += 1;
      const allowTools = offered.length > 0 && calls < cap && round < maxRounds;
      const input: WorkflowAiRunInput = {
        appKey: WORKFLOW_AI_STEP_APP_KEY,
        purpose: 'ai_step',
        // A snapshot: the loop keeps appending to its own list.
        messages: [...messages],
        definitionId: instance.definition_id,
        instanceId: instance.id,
        stageKey: stage.key,
      };
      if (offered.length > 0) {
        input.tools = offered.map((o) => o.definition);
        input.toolChoice = allowTools ? 'auto' : 'none';
      }
      const result = await this.ai.run(input);
      if (result.status !== 'success') {
        if (result.status === 'failed' && result.retryable) throw new Error(result.error);
        return { failure: failureOfRun(result) };
      }
      tokens.prompt += result.tokens.prompt;
      tokens.completion += result.tokens.completion;
      tokens.total += result.tokens.total;
      model = result.model ?? model;
      const requested = result.toolCalls ?? [];
      if (!allowTools || requested.length === 0) {
        const checked = validateAiStepAnswer(definition, stage, result.json);
        return checked.ok
          ? { answer: checked.answer, model, tokens, toolCalls: calls }
          : { failure: checked.failure };
      }
      messages.push({ role: 'assistant', content: result.content ?? '', tool_calls: requested });
      for (const [index, call] of requested.entries()) {
        let outcome: AiToolCallOutcome;
        const toolName = call.function?.name ?? '';
        const rawArgs = call.function?.arguments ?? '';
        const tool = offered.find((o) => o.definition.function.name === toolName);
        if (calls >= cap) {
          outcome = {
            status: 'failed',
            error: 'Se alcanzó el tope de llamadas a herramientas de este paso.',
            refused: 'cap_reached',
          };
        } else if (!tool || !this.tools) {
          calls += 1;
          outcome = {
            status: 'failed',
            error: 'Esa herramienta no está disponible en este paso.',
            refused: 'not_offered',
          };
        } else {
          calls += 1;
          outcome = await this.tools.call({ instance, stageKey: stage.key, tool, rawArgs });
        }
        if (outcome.status === 'failed' && outcome.refused && this.tools) {
          await this.tools.recordRefused({
            instance,
            stageKey: stage.key,
            round,
            index,
            reason: outcome.refused,
            toolName,
            rawArgs,
            error: outcome.error,
            capability: tool?.capability.key ?? null,
          });
        }
        messages.push({ role: 'tool', tool_call_id: call.id, content: toolResultForAi(outcome) });
      }
    }
  }

  /** The outbox row ran out of attempts: degrade like any other failure. */
  async onDead(row: AiStepRow): Promise<void> {
    const loaded = await this.load(row);
    if (loaded) await this.settle(loaded, { failure: aiStepFailure('provider_error') });
  }

  private async load(row: AiStepRow): Promise<LoadedAiStep | null> {
    const storeId = this.loader.context().store_id;
    const instanceId = Number(row.payload.instance_id ?? row.instance_id);
    const instance = (await this.prisma.workflow_instances.findFirst({
      where: { id: instanceId, store_id: storeId },
    })) as WorkflowInstanceRow | null;
    if (
      !instance ||
      instance.status !== 'active' ||
      instance.current_stage_key !== row.payload.stage_key ||
      instance.stage_entry_seq !== Number(row.payload.stage_entry_seq)
    ) {
      this.logger.log(`ai_step ${row.id} skipped: the request is no longer at that stage entry`);
      return null;
    }
    const definition = await this.loader.loadDefinition(this.prisma, instance.version_id);
    const stage = findStage(definition, instance.current_stage_key);
    if (!stage?.ai) {
      this.logger.warn(`ai_step ${row.id} skipped: stage "${instance.current_stage_key}" is not an AI step`);
      return null;
    }
    const done = await this.prisma.workflow_instance_events.findFirst({
      where: { store_id: storeId, idempotency_key: this.resolutionKey(instance) },
      select: { id: true },
    });
    if (done) {
      this.logger.log(`ai_step ${row.id} skipped: this stage entry was already resolved`);
      return null;
    }
    return { instance, definition, stage };
  }

  private resolutionKey(instance: Pick<WorkflowInstanceRow, 'id' | 'stage_entry_seq'>): string {
    return systemIdempotencyKey(`ai_step:${instance.id}:${instance.stage_entry_seq}`);
  }

  /**
   * QUI-1092: the plan in force has no AI nodes. The step neither runs nor
   * degrades: the request stays at the stage with its data (the flow is never
   * deleted), the history records `ai_step_paused` once per stage entry with
   * the upgrade notice, the owners are told once, and the step is re-queued
   * to be checked again with a growing backoff (`aiStepPauseDelayMs`).
   */
  private async pause(loaded: LoadedAiStep, row: AiStepRow): Promise<void> {
    const { instance, stage } = loaded;
    await this.prisma.$transaction(async (tx: WorkflowTx) => {
      await this.events.lockInstance(tx, instance.store_id, instance.id);
      const fresh = (await tx.workflow_instances.findFirst({
        where: { id: instance.id, store_id: instance.store_id },
      })) as WorkflowInstanceRow | null;
      if (
        !fresh ||
        fresh.status !== 'active' ||
        fresh.current_stage_key !== stage.key ||
        fresh.stage_entry_seq !== instance.stage_entry_seq
      ) {
        return;
      }
      const pausedKey = systemIdempotencyKey(`ai_step_paused:${fresh.id}:${fresh.stage_entry_seq}`);
      const already = await tx.workflow_instance_events.findFirst({
        where: { store_id: fresh.store_id, idempotency_key: pausedKey },
        select: { id: true },
      });
      if (!already) {
        await this.events.append(tx, {
          store_id: fresh.store_id,
          instance_id: fresh.id,
          type: 'ai_step_paused',
          from_stage_key: stage.key,
          to_stage_key: stage.key,
          actor: SYSTEM,
          payload: {
            task: stage.ai?.task ?? null,
            reason_code: 'plan_not_included',
            reason: AI_STEP_PAUSED_REASON,
            feature: 'ai_workflow_nodes',
          },
          idempotencyKey: pausedKey,
        });
        const owners = await this.engine.flowOwners(tx, fresh);
        if (owners.length > 0) {
          await this.events.enqueue(tx, {
            store_id: fresh.store_id,
            instance_id: fresh.id,
            kind: 'notify',
            payload: {
              title: `${fresh.reference} · ${fresh.title}`,
              message: `Paso de IA en pausa en "${stage.name}": ${AI_STEP_PAUSED_REASON}`,
              user_ids: owners,
            },
          });
        }
      }
      const attempt = Number(row.payload.pause_attempt ?? 0) || 0;
      await this.events.enqueue(tx, {
        store_id: fresh.store_id,
        instance_id: fresh.id,
        kind: AI_STEP_OUTBOX_KIND,
        payload: { ...row.payload, pause_attempt: attempt + 1 },
        available_at: new Date(Date.now() + aiStepPauseDelayMs(attempt)),
      });
    });
    this.logger.log(
      `ai_step ${row.id} paused: plan without ai_workflow_nodes (store ${instance.store_id}, instance ${instance.id})`,
    );
  }

  private async settle(loaded: LoadedAiStep, outcome: Settlement): Promise<void> {
    const { instance, definition, stage } = loaded;
    try {
      await this.prisma.$transaction(async (tx: WorkflowTx) => {
        await this.events.lockInstance(tx, instance.store_id, instance.id);
        const fresh = (await tx.workflow_instances.findFirst({
          where: { id: instance.id, store_id: instance.store_id },
        })) as WorkflowInstanceRow | null;
        if (
          !fresh ||
          fresh.status !== 'active' ||
          fresh.current_stage_key !== stage.key ||
          fresh.stage_entry_seq !== instance.stage_entry_seq
        ) {
          return;
        }
        if ('answer' in outcome) {
          await this.writeAnswer(tx, fresh, definition, stage, outcome);
        } else {
          await this.degrade(tx, fresh, definition, stage, outcome.failure);
        }
      });
    } catch (e) {
      if (e instanceof WorkflowIdempotencyConflict) return; // already resolved
      throw e;
    }
  }

  private async writeAnswer(
    tx: WorkflowTx,
    fresh: WorkflowInstanceRow,
    definition: WorkflowDefinitionV1,
    stage: WorkflowStageDef,
    outcome: Extract<Settlement, { answer: AiStepAnswer }>,
  ): Promise<void> {
    const ai = stage.ai!;
    const { answer } = outcome;
    const merged = {
      ...(fresh.data ?? {}),
      ...answer.values,
      ...(ai.confidence_field && answer.confidence !== null
        ? { [ai.confidence_field]: answer.confidence }
        : {}),
    };
    const data = await this.stages.computeFields(definition, merged, fresh.store_id);
    const saved = await tx.workflow_instances.updateMany({
      where: { id: fresh.id, store_id: fresh.store_id, row_version: fresh.row_version },
      data: { data, row_version: { increment: 1 } },
    });
    if (saved.count === 0) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_STALE);
    }
    await this.events.append(tx, {
      store_id: fresh.store_id,
      instance_id: fresh.id,
      type: 'ai_step_completed',
      from_stage_key: stage.key,
      to_stage_key: stage.key,
      actor: SYSTEM,
      payload: {
        task: ai.task,
        output_keys: Object.keys(answer.values),
        confidence: answer.confidence,
        reason: answer.reason,
        model: outcome.model,
        tokens: outcome.tokens.total,
        ...(outcome.toolCalls ? { tool_calls: outcome.toolCalls } : {}),
      },
      idempotencyKey: this.resolutionKey(fresh),
    });
    if (outcome.attach && this.media) {
      await this.media.attach(tx, fresh, stage, outcome.attach);
    }
    await this.continueFlow(tx, { ...fresh, data, row_version: fresh.row_version + 1 }, stage);
  }

  /** With review a person decides next; without it the request moves on. */
  private async continueFlow(
    tx: WorkflowTx,
    instance: WorkflowInstanceRow,
    stage: WorkflowStageDef,
  ): Promise<void> {
    if (stage.ai?.review) {
      await this.stages.openAiReviewTask(tx, { instance, stage });
      return;
    }
    await this.enqueueAdvance(tx, instance, stage);
  }

  private async enqueueAdvance(
    tx: WorkflowTx,
    instance: WorkflowInstanceRow,
    stage: WorkflowStageDef,
  ): Promise<void> {
    await this.events.enqueue(tx, {
      store_id: instance.store_id,
      instance_id: instance.id,
      kind: 'advance',
      payload: {
        instance_id: instance.id,
        stage_key: stage.key,
        stage_entry_seq: instance.stage_entry_seq,
      },
    });
  }

  private async degrade(
    tx: WorkflowTx,
    fresh: WorkflowInstanceRow,
    definition: WorkflowDefinitionV1,
    stage: WorkflowStageDef,
    failure: AiStepFailure,
  ): Promise<void> {
    const ai = stage.ai!;
    await this.events.append(tx, {
      store_id: fresh.store_id,
      instance_id: fresh.id,
      type: 'ai_step_failed',
      from_stage_key: stage.key,
      to_stage_key: stage.key,
      actor: SYSTEM,
      payload: { task: ai.task, reason_code: failure.reason_code, reason: failure.reason },
      idempotencyKey: this.resolutionKey(fresh),
    });
    const owners = await this.engine.flowOwners(tx, fresh);
    if (owners.length > 0) {
      await this.events.enqueue(tx, {
        store_id: fresh.store_id,
        instance_id: fresh.id,
        kind: 'notify',
        payload: {
          title: `${fresh.reference} · ${fresh.title}`,
          message: `Paso de IA fallido en "${stage.name}": ${failure.reason}. ${
            ai.review
              ? 'La tarea de revisión quedó abierta para llenarlo a mano.'
              : 'La solicitud siguió según la política de error del paso.'
          }`,
          user_ids: owners,
        },
      });
    }
    if (ai.review) {
      await this.stages.openAiReviewTask(tx, { instance: fresh, stage });
      return;
    }
    const policy = ai.on_error ?? {};
    const route =
      policy.then === 'route' && policy.route_to && policy.route_to !== stage.key
        ? findStage(definition, policy.route_to)
        : undefined;
    if (route) {
      await this.advancer.advance({
        tx,
        instance: fresh,
        definition,
        fromStage: stage,
        toStageKey: route.key,
        data: fresh.data ?? {},
        actor: SYSTEM,
        expectedRowVersion: fresh.row_version,
        runExitHooks: false,
        event: {
          type: 'error_routed',
          payload: { action: 'ai_step', to: route.key, error: failure.reason },
        },
      });
    } else if (policy.then === 'fail') {
      await this.ticker.fail(tx, fresh, 'ai_step_failed', new Date());
    } else {
      await this.enqueueAdvance(tx, fresh, stage);
    }
  }
}
