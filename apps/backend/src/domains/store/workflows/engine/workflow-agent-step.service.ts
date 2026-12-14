import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  WorkflowDefinitionV1,
  WorkflowStageDef,
  findStage,
} from '@common/workflows/contract';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { MessagingService } from '../../../../messaging/messaging.service';
import {
  CRM_AI_ORIGIN_KEY,
  CrmConversationsService,
} from '../../customers/crm/conversations/crm-conversations.service';
import { CrmAgentStateService } from '../../customers/crm/agent/crm-agent-state.service';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../subscriptions/services/plan-feature-gate.service';
import {
  WORKFLOW_WA_AGENT_APP_KEY,
  WorkflowAiRunInput,
  WorkflowAiService,
} from '../ai/workflow-ai.service';
import { conversationOfInstance } from '../inbound/workflow-whatsapp-conversation';
import {
  maxToolCalls,
  offeredCapabilityTools,
  toolResultForAi,
} from './capabilities/capability-tools';
import {
  AiToolCallOutcome,
  WorkflowCapabilityToolsService,
} from './capabilities/workflow-capability-tools.service';
import {
  AGENT_RESOLVED_EVENT,
  AgentResolution,
  END_TURN_CAPABILITY,
  HANDOFF_CAPABILITY,
  NO_CUSTOMER_ERROR,
  agentInstructions,
  agentResolutionKey,
  awaitsReply,
  historyMessages,
  historySize,
  replyText,
  repliesCap,
} from './workflow-agent-step.logic';
import {
  WorkflowIdempotencyConflict,
  WorkflowInstanceRow,
  WorkflowTx,
} from './workflow-engine.types';
import { WorkflowEventsService } from './workflow-events.service';
import { WorkflowLoaderService } from './workflow-loader.service';
import type { AiStepRow } from './workflow-ai-step.service';

interface LoadedAgentStep {
  instance: WorkflowInstanceRow;
  definition: WorkflowDefinitionV1;
  stage: WorkflowStageDef;
  conversationId: number | null;
}

interface AgentChat {
  id: number;
  channel: string;
  customer_id: number | null;
  last_inbound_at: Date | null;
  customer: { first_name: string | null; last_name: string | null } | null;
}

const SYSTEM = { type: 'system', id: null } as const;

/** Seconds one turn holds the chat (longer than a turn with tools). */
export const AGENT_LOCK_SECONDS = 180;

/** Thrown when another turn holds the chat: the outbox retries later. */
export class AgentChatBusyError extends Error {
  constructor(conversationId: number) {
    super(`WhatsApp chat ${conversationId} is busy with another AI turn`);
  }
}

/**
 * QUI-1215 · «Responder con IA» (`ai_agent` stage). Runs from the AI step
 * outbox row (`payload.agent`), outside any transaction, one turn per chat at
 * a time (Redis lock). The turn reads the owner's rules and resources, the
 * chat history and offers the chosen catalog tools with their mode; the
 * tools that narrow to the chat customer get the customer from the chat,
 * never from the text. The reply goes to the chat only if, right before
 * sending, the AI is still active there, the 24-hour window is open and the
 * conversation still has replies left (atomic claim). The outcome is
 * recorded once per stage entry and the tick takes its branch.
 *
 * Spending (P2 A): every call goes through the metered gateway with the
 * store's tokens (plan or purchased); without tokens the turn ends `limit`.
 */
@Injectable()
export class WorkflowAgentStepService {
  private readonly logger = new Logger(WorkflowAgentStepService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly loader: WorkflowLoaderService,
    private readonly events: WorkflowEventsService,
    private readonly ai: WorkflowAiService,
    private readonly conversations: CrmConversationsService,
    private readonly agentState: CrmAgentStateService,
    private readonly messaging: MessagingService,
    @Optional() private readonly tools?: WorkflowCapabilityToolsService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {
    warnIfPlanFeatureGateMissing(planFeatures, WorkflowAgentStepService.name);
  }

  /** A retryable provider failure or a busy chat throws: the outbox retries. */
  async execute(row: AiStepRow): Promise<void> {
    const loaded = await this.load(row);
    if (!loaded) return;
    if (!loaded.conversationId) {
      await this.settle(loaded, { outcome: 'error', reason: 'no_conversation' });
      return;
    }
    const release = await this.lock(loaded.instance.store_id, loaded.conversationId);
    try {
      await this.settle(loaded, await this.run(loaded, loaded.conversationId));
    } finally {
      await release();
    }
  }

  /** The outbox row ran out of attempts: the turn ends in `error`. */
  async onDead(row: AiStepRow): Promise<void> {
    const loaded = await this.load(row);
    if (loaded) await this.settle(loaded, { outcome: 'error', reason: 'provider_error' });
  }

  private async run(loaded: LoadedAgentStep, conversationId: number): Promise<AgentResolution> {
    const { instance, stage } = loaded;
    const agent = stage.agent!;
    const storeId = instance.store_id;
    if (this.planFeatures && !(await this.planFeatures.isEnabled('ai_workflow_nodes', storeId))) {
      return { outcome: 'limit', reason: 'plan_not_included' };
    }
    const chat = (await this.prisma.crm_conversations.findFirst({
      where: { id: conversationId, store_id: storeId },
      select: {
        id: true,
        channel: true,
        customer_id: true,
        last_inbound_at: true,
        customer: { select: { first_name: true, last_name: true } },
      },
    })) as AgentChat | null;
    if (!chat || chat.channel !== 'whatsapp') return { outcome: 'error', reason: 'no_conversation' };

    const blocked = await this.blockedReason(storeId, conversationId);
    if (blocked) return { outcome: 'no_reply', reason: blocked };
    const cap = repliesCap(agent);
    const state = await this.agentState.get(storeId, conversationId);
    if (state.replies_count >= cap) return { outcome: 'limit', reason: 'replies_cap' };
    if (!this.messaging.isWindowOpen(chat.last_inbound_at)) {
      return { outcome: 'window_closed', reason: 'window_closed' };
    }

    const rows = await this.prisma.crm_messages.findMany({
      where: { store_id: storeId, conversation_id: conversationId },
      orderBy: { id: 'desc' },
      take: historySize(agent),
      select: { direction: true, channel: true, body: true, template_name: true, media: true },
    });
    const history = historyMessages([...rows].reverse());
    // The last word is the store's (a person or an earlier turn answered).
    if (!awaitsReply(history)) return { outcome: 'no_reply', reason: 'already_answered' };

    const store = await this.prisma.withoutScope().stores.findFirst({
      where: { id: storeId },
      select: { name: true },
    });
    const customerName = chat.customer
      ? [chat.customer.first_name, chat.customer.last_name].filter(Boolean).join(' ').trim() || null
      : null;
    const messages: WorkflowAiRunInput['messages'] = [
      {
        role: 'system',
        content: agentInstructions(agent, {
          storeName: store?.name ?? null,
          customerName,
          customerIdentified: !!chat.customer_id,
          now: new Date().toISOString(),
        }),
      },
      ...history,
    ];

    const offered =
      this.tools && (agent.tools ?? []).some((t) => t.mode !== 'off')
        ? offeredCapabilityTools(agent, await this.tools.publisherPermissions(instance), {
            conversation: true,
          })
        : [];
    const toolCap = maxToolCalls(agent);
    const maxRounds = toolCap + 2;
    let calls = 0;
    let round = 0;
    let tokens = 0;
    let model: string | null = null;
    for (;;) {
      round += 1;
      const allowTools = offered.length > 0 && calls < toolCap && round < maxRounds;
      const input: WorkflowAiRunInput = {
        appKey: WORKFLOW_WA_AGENT_APP_KEY,
        purpose: 'wa_agent',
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
      if (result.status === 'skipped_quota') {
        return { outcome: 'limit', reason: 'no_tokens', tokens, tool_calls: calls };
      }
      if (result.status !== 'success') {
        if (result.retryable) throw new Error(result.error);
        return { outcome: 'error', reason: 'provider_error', tokens, tool_calls: calls };
      }
      tokens += result.tokens.total;
      model = result.model ?? model;
      const requested = result.toolCalls ?? [];
      if (!allowTools || requested.length === 0) {
        return this.reply(loaded, chat, cap, replyText(result.content), {
          tokens,
          tool_calls: calls,
          model,
        });
      }
      messages.push({ role: 'assistant', content: result.content ?? '', tool_calls: requested });
      for (const call of requested) {
        const toolName = call.function?.name ?? '';
        const tool = offered.find((o) => o.definition.function.name === toolName);
        let outcome: AiToolCallOutcome;
        if (calls >= toolCap) {
          outcome = { status: 'failed', error: 'Se alcanzó el tope de llamadas a herramientas de este turno.' };
        } else if (!tool || !this.tools) {
          calls += 1;
          outcome = { status: 'failed', error: 'Esa herramienta no está disponible en este paso.' };
        } else if (tool.capability.scope_input && !chat.customer_id) {
          calls += 1;
          outcome = { status: 'failed', error: NO_CUSTOMER_ERROR };
        } else {
          calls += 1;
          outcome = await this.tools.call({
            instance,
            stageKey: stage.key,
            tool,
            rawArgs: call.function?.arguments ?? '',
            ...(tool.capability.scope_input
              ? { inject: { [tool.capability.scope_input]: chat.customer_id } }
              : {}),
          });
        }
        if (outcome.status === 'done' && tool?.capability.key === HANDOFF_CAPABILITY) {
          return { outcome: 'handoff', reason: 'tool_handoff', tokens, tool_calls: calls, model };
        }
        if (outcome.status === 'done' && tool?.capability.key === END_TURN_CAPABILITY) {
          return { outcome: 'ended', reason: 'tool_end_turn', tokens, tool_calls: calls, model };
        }
        messages.push({ role: 'tool', tool_call_id: call.id, content: toolResultForAi(outcome) });
      }
    }
  }

  /**
   * Sends the answer only if nothing changed while the AI was thinking: the
   * AI is still active in the chat (a person did not pause or take it), the
   * 24-hour window is open and the conversation still has replies left.
   */
  private async reply(
    loaded: LoadedAgentStep,
    chat: AgentChat,
    cap: number,
    text: string,
    spent: Pick<AgentResolution, 'tokens' | 'tool_calls' | 'model'>,
  ): Promise<AgentResolution> {
    const { instance, definition } = loaded;
    if (!text) return { outcome: 'no_reply', reason: 'empty_answer', ...spent };
    const blocked = await this.blockedReason(instance.store_id, chat.id);
    if (blocked) return { outcome: 'no_reply', reason: `discarded_${blocked}`, ...spent };
    const fresh = await this.prisma.crm_conversations.findFirst({
      where: { id: chat.id, store_id: instance.store_id },
      select: { last_inbound_at: true },
    });
    if (!this.messaging.isWindowOpen(fresh?.last_inbound_at ?? null)) {
      return { outcome: 'window_closed', reason: 'window_closed', ...spent };
    }
    const claim = await this.agentState.claimReply(instance.store_id, chat.id, cap);
    if (!claim.claimed) return { outcome: 'limit', reason: 'replies_cap', ...spent };
    const messageId = await this.conversations.sendAutomatic(chat.id, text, {
      origin_key: CRM_AI_ORIGIN_KEY,
      origin_name: definition.name ?? null,
    });
    if (!messageId) return { outcome: 'window_closed', reason: 'window_closed', ...spent };
    return { outcome: 'replied', reason: 'sent', message_id: messageId, ...spent };
  }

  /** Why the AI must keep quiet in the chat now, or null when it may talk. */
  private async blockedReason(storeId: number, conversationId: number): Promise<string | null> {
    const state = await this.agentState.get(storeId, conversationId);
    if (state.status === 'paused') return 'paused';
    if (state.status === 'handed_off') return 'handed_off';
    if (state.silenced_until && new Date(state.silenced_until).getTime() > Date.now()) return 'silenced';
    return null;
  }

  /** One turn per chat at a time; without Redis the claim still bounds replies. */
  private async lock(storeId: number, conversationId: number): Promise<() => Promise<void>> {
    if (!this.redis) return async () => undefined;
    const key = `workflows:wa_agent:lock:${storeId}:${conversationId}`;
    const token = randomUUID();
    const ok = await this.redis.set(key, token, 'EX', AGENT_LOCK_SECONDS, 'NX');
    if (!ok) throw new AgentChatBusyError(conversationId);
    return async () => {
      try {
        if ((await this.redis!.get(key)) === token) await this.redis!.del(key);
      } catch (e) {
        this.logger.warn(`Could not release ${key}: ${(e as Error)?.message}`);
      }
    };
  }

  private async load(row: AiStepRow): Promise<LoadedAgentStep | null> {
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
      this.logger.log(`ai_agent ${row.id} skipped: the request is no longer at that stage entry`);
      return null;
    }
    const definition = await this.loader.loadDefinition(this.prisma, instance.version_id);
    const stage = findStage(definition, instance.current_stage_key);
    if (!stage || stage.type !== 'ai_agent' || !stage.agent) {
      this.logger.warn(`ai_agent ${row.id} skipped: stage "${instance.current_stage_key}" is not «Responder con IA»`);
      return null;
    }
    const done = await this.prisma.workflow_instance_events.findFirst({
      where: { store_id: storeId, idempotency_key: agentResolutionKey(instance) },
      select: { id: true },
    });
    if (done) return null;
    const conversationId = await conversationOfInstance(
      this.prisma as never,
      storeId,
      instance.id,
    );
    return { instance, definition, stage, conversationId };
  }

  /** Records how the turn resolved (once per entry) and queues the branch. */
  private async settle(loaded: LoadedAgentStep, resolution: AgentResolution): Promise<void> {
    const { instance, stage } = loaded;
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
        await this.events.append(tx, {
          store_id: fresh.store_id,
          instance_id: fresh.id,
          type: AGENT_RESOLVED_EVENT,
          from_stage_key: stage.key,
          to_stage_key: stage.key,
          actor: SYSTEM,
          payload: {
            outcome: resolution.outcome,
            reason: resolution.reason,
            conversation_id: loaded.conversationId,
            ...(resolution.message_id ? { message_id: resolution.message_id } : {}),
            ...(resolution.model ? { model: resolution.model } : {}),
            ...(resolution.tokens ? { tokens: resolution.tokens } : {}),
            ...(resolution.tool_calls ? { tool_calls: resolution.tool_calls } : {}),
          },
          idempotencyKey: agentResolutionKey(fresh),
        });
        await this.events.enqueue(tx, {
          store_id: fresh.store_id,
          instance_id: fresh.id,
          kind: 'advance',
          payload: {
            instance_id: fresh.id,
            stage_key: stage.key,
            stage_entry_seq: fresh.stage_entry_seq,
          },
        });
      });
    } catch (e) {
      if (e instanceof WorkflowIdempotencyConflict) return; // already resolved
      throw e;
    }
  }
}
