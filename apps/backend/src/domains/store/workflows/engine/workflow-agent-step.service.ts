import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  WorkflowCapability,
  WorkflowDefinitionV1,
  WorkflowStageDef,
  findStage,
  workflowCapability,
} from '@common/workflows/contract';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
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
import { silenceReason, whatsappConfigOf } from '../inbound/workflow-whatsapp-trigger.service';
import {
  maxToolCalls,
  offeredCapabilityTools,
  toolResultForAi,
} from './capabilities/capability-tools';
import { CHAT_SAVE_ERROR, hidesFailureInChat } from './capabilities/chat-customer.guard';
import {
  AiToolCallOutcome,
  WorkflowCapabilityToolsService,
} from './capabilities/workflow-capability-tools.service';
import {
  AGENT_RESOLVED_EVENT,
  AGENT_RESUME_NOTE,
  AgentResolution,
  END_TURN_CAPABILITY,
  HANDOFF_CAPABILITY,
  NO_CUSTOMER_ERROR,
  agentInstructions,
  agentNowText,
  agentResolutionKey,
  awaitsReply,
  historyMessages,
  historySize,
  replyText,
  repliesCap,
} from './workflow-agent-step.logic';
import {
  WorkflowBusyError,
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

/**
 * Seconds one turn holds the chat. The turn renews it before every call to
 * the AI and before sending (review r1 H6), so a slow provider never lets a
 * second turn of the same chat in.
 */
export const AGENT_LOCK_SECONDS = 180;

/**
 * Times a turn takes in the customer's newer messages before answering
 * (review r1 H4): a customer that writes «hola» and then «¿tienen X?» gets
 * one answer to both, never an answer to the first one only.
 */
export const AGENT_MAX_REFRESHES = 2;

/** Renews the chat lock only while this turn still holds it. */
const RENEW_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
/** Releases the chat lock only while this turn still holds it (atomic). */
const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/** The chat lock of one turn: `renew` throws when another turn took it. */
interface AgentChatLock {
  renew(): Promise<void>;
  release(): Promise<void>;
}

type HistoryRow = {
  id?: number;
  direction: string;
  channel: string;
  body: string | null;
  template_name: string | null;
  media: unknown;
};

/** Thrown when another turn holds the chat: the outbox retries later. */
export class AgentChatBusyError extends WorkflowBusyError {
  constructor(conversationId: number) {
    super(`WhatsApp chat ${conversationId} is busy with another AI turn`);
  }
}

/**
 * Messages a turn reads: never internal notes (they are dropped anyway and
 * would eat the configured history, review r4 H11) nor an outbound message
 * that never left (enqueue failed): a retried turn must still see the
 * customer waiting and answer (review r4 H1).
 */
const READABLE_MESSAGES = {
  channel: { not: 'internal_note' },
  NOT: { direction: 'outbound', status: 'failed' },
};

/**
 * What the AI of the chat reads of a call. Release #1900: why a customer could
 * not be saved («ese correo ya existe») stays in the history, never in the chat.
 */
function chatToolResult(capability: WorkflowCapability | null, outcome: AiToolCallOutcome): string {
  const hide = outcome.status === 'failed' && !outcome.refused && capability && hidesFailureInChat(capability);
  return toolResultForAi(hide ? { status: 'failed', error: CHAT_SAVE_ERROR } : outcome);
}

/** Id of the newest message among `rows` (0 when unknown). */
function lastMessageId(rows: readonly HistoryRow[]): number {
  return rows.reduce((max, r) => ((r.id ?? 0) > max ? (r.id ?? 0) : max), 0);
}

/** Id of the newest customer message among `rows` (0 when unknown). */
function lastInboundId(rows: readonly HistoryRow[]): number {
  return rows.reduce((max, r) => (r.direction === 'inbound' && (r.id ?? 0) > max ? (r.id ?? 0) : max), 0);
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
    const lock = await this.lock(loaded.instance.store_id, loaded.conversationId);
    try {
      await this.settle(loaded, await this.run(loaded, loaded.conversationId, lock));
    } finally {
      await lock.release();
    }
  }

  /** The outbox row ran out of attempts: the turn ends in `error`. */
  async onDead(row: AiStepRow): Promise<void> {
    const loaded = await this.load(row);
    if (loaded) await this.settle(loaded, { outcome: 'error', reason: 'provider_error' });
  }

  private async run(
    loaded: LoadedAgentStep,
    conversationId: number,
    lock: AgentChatLock,
  ): Promise<AgentResolution> {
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

    const blocked = await this.blockedReason(loaded, conversationId);
    if (blocked) return { outcome: 'no_reply', reason: blocked };
    const cap = repliesCap(agent);
    const state = await this.agentState.get(storeId, conversationId);
    if (state.replies_count >= cap) return { outcome: 'limit', reason: 'replies_cap' };
    if (!this.messaging.isWindowOpen(chat.last_inbound_at)) {
      return { outcome: 'window_closed', reason: 'window_closed' };
    }

    const rows = (await this.prisma.crm_messages.findMany({
      where: { store_id: storeId, conversation_id: conversationId, ...READABLE_MESSAGES },
      orderBy: { id: 'desc' },
      take: historySize(agent),
      select: { id: true, direction: true, channel: true, body: true, template_name: true, media: true },
    })) as HistoryRow[];
    const history = historyMessages([...rows].reverse());
    let seenInbound = lastInboundId(rows);
    const seenMessage = lastMessageId(rows);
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
          now: agentNowText(new Date(), await this.storeTimezone(storeId)),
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
    let maxRounds = toolCap + 2;
    let calls = 0;
    // Review r1 H11: a retried turn (provider failure, busy chat) first
    // replays the calls an earlier attempt of this stage entry already made
    // and what they ended in, so the model continues instead of calling a
    // «la usa sola» write again with other arguments (a second order).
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
        messages.push({ role: 'tool', tool_call_id: `prior_${i + 1}`, content: chatToolResult(workflowCapability(p.capability), p.outcome) }),
      );
      messages.push({ role: 'user', content: AGENT_RESUME_NOTE });
      calls = Math.min(prior.length, toolCap);
    }
    let round = 0;
    let refreshes = 0;
    let tokens = 0;
    let model: string | null = null;
    for (;;) {
      round += 1;
      await lock.renew();
      const allowTools = offered.length > 0 && calls < toolCap && round < maxRounds;
      const input: WorkflowAiRunInput = {
        appKey: WORKFLOW_WA_AGENT_APP_KEY,
        purpose: 'wa_agent',
        messages: [...messages],
        definitionId: instance.definition_id,
        instanceId: instance.id,
        stageKey: stage.key,
        // Review r1 H3: an empty answer is the AI choosing silence, not a failure.
        allowEmpty: true,
      };
      if (offered.length > 0) {
        input.tools = offered.map((o) => o.definition);
        input.toolChoice = allowTools ? 'auto' : 'none';
      }
      const result = await this.ai.run(input);
      // Review r4 H9: the model may take long; keep (or lose) the chat before
      // any «la usa sola» write or the reply, never with an expired lock.
      await lock.renew();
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
        // Review r1 H4: the customer wrote again while the AI was thinking:
        // take the new messages in and answer everything at once.
        const newer = refreshes < AGENT_MAX_REFRESHES ? await this.newerInbound(storeId, conversationId, seenInbound) : [];
        if (newer.length > 0) {
          refreshes += 1;
          maxRounds += 1;
          seenInbound = lastInboundId(newer);
          messages.push(...historyMessages(newer));
          continue;
        }
        return this.reply(loaded, chat, cap, seenMessage, replyText(result.content), {
          tokens,
          tool_calls: calls,
          model,
        });
      }
      messages.push({ role: 'assistant', content: result.content ?? '', tool_calls: requested });
      for (const [index, call] of requested.entries()) {
        const toolName = call.function?.name ?? '';
        const rawArgs = call.function?.arguments ?? '';
        const tool = offered.find((o) => o.definition.function.name === toolName);
        let outcome: AiToolCallOutcome;
        if (calls >= toolCap) {
          outcome = {
            status: 'failed',
            error: 'Se alcanzó el tope de llamadas a herramientas de este turno.',
            refused: 'cap_reached',
          };
        } else if (!tool || !this.tools) {
          calls += 1;
          outcome = {
            status: 'failed',
            error: 'Esa herramienta no está disponible en este paso.',
            refused: 'not_offered',
          };
        } else if (tool.capability.scope_input && !chat.customer_id) {
          calls += 1;
          outcome = { status: 'failed', error: NO_CUSTOMER_ERROR, refused: 'scope_missing' };
        } else {
          calls += 1;
          outcome = await this.tools.call({
            instance,
            stageKey: stage.key,
            tool,
            rawArgs,
            chat: { conversationId: chat.id },
            ...(tool.capability.scope_input
              ? { inject: { [tool.capability.scope_input]: chat.customer_id } }
              : {}),
          });
        }
        // Review r4 H4: every call the AI asked for leaves its trace in the
        // history, also the ones that never ran (as the AI step does).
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
        if (outcome.status === 'done' && tool && !outcome.repeated) {
          await this.noteWrite(chat.id, tool.capability, outcome.record_id);
        }
        if (outcome.status === 'done' && tool?.capability.key === HANDOFF_CAPABILITY) {
          return { outcome: 'handoff', reason: 'tool_handoff', tokens, tool_calls: calls, model };
        }
        if (outcome.status === 'done' && tool?.capability.key === END_TURN_CAPABILITY) {
          return { outcome: 'ended', reason: 'tool_end_turn', tokens, tool_calls: calls, model };
        }
        messages.push({ role: 'tool', tool_call_id: call.id, content: chatToolResult(tool?.capability ?? null, outcome) });
      }
    }
  }

  /**
   * Sends the answer only if nothing changed while the AI was thinking: the
   * AI may still talk in the chat by the flow's silence rules (a person did
   * not pause, take, get assigned or write in it), nobody else answered
   * after the history the turn read (review r4 H2), the 24-hour window is
   * open and the conversation still has replies left.
   */
  private async reply(
    loaded: LoadedAgentStep,
    chat: AgentChat,
    cap: number,
    seenMessage: number,
    text: string,
    spent: Pick<AgentResolution, 'tokens' | 'tool_calls' | 'model'>,
  ): Promise<AgentResolution> {
    const { instance, definition } = loaded;
    if (!text) return { outcome: 'no_reply', reason: 'empty_answer', ...spent };
    const blocked = await this.blockedReason(loaded, chat.id);
    if (blocked) return { outcome: 'no_reply', reason: `discarded_${blocked}`, ...spent };
    const answered = await this.prisma.crm_messages.findFirst({
      where: {
        store_id: instance.store_id,
        conversation_id: chat.id,
        direction: 'outbound',
        id: { gt: seenMessage },
        ...READABLE_MESSAGES,
      },
      select: { id: true },
    });
    if (answered) return { outcome: 'no_reply', reason: 'discarded_answered', ...spent };
    const fresh = await this.prisma.crm_conversations.findFirst({
      where: { id: chat.id, store_id: instance.store_id },
      select: { last_inbound_at: true },
    });
    if (!this.messaging.isWindowOpen(fresh?.last_inbound_at ?? null)) {
      return { outcome: 'window_closed', reason: 'window_closed', ...spent };
    }
    const claim = await this.agentState.claimReply(instance.store_id, chat.id, cap);
    if (!claim.claimed) return { outcome: 'limit', reason: 'replies_cap', ...spent };
    // Review r1 H9: a reply that never left gives its place in the cap back.
    let messageId: number | null;
    try {
      messageId = await this.conversations.sendAutomatic(chat.id, text, {
        origin_key: CRM_AI_ORIGIN_KEY,
        origin_name: definition.name ?? null,
      });
    } catch (e) {
      await this.giveBackReply(instance.store_id, chat.id);
      throw e;
    }
    if (!messageId) {
      await this.giveBackReply(instance.store_id, chat.id);
      return { outcome: 'window_closed', reason: 'window_closed', ...spent };
    }
    return { outcome: 'replied', reason: 'sent', message_id: messageId, ...spent };
  }

  /** Best effort: the claim already bounded the replies; never hides the real error. */
  private async giveBackReply(storeId: number, conversationId: number): Promise<void> {
    try {
      await this.agentState.releaseReply(storeId, conversationId);
    } catch (e) {
      this.logger.warn(`Could not give back the reply of chat ${conversationId}: ${(e as Error)?.message}`);
    }
  }

  /** Customer messages newer than `afterId`, oldest first (same shape as the history). */
  /**
   * Review r2 H11: what the AI writes on its own («la usa sola») leaves an
   * internal note in the chat, so the advisor sees it in the inbox. Reads,
   * replays of an earlier attempt (`repeated`) and the hand-off / end-of-turn
   * tools (they write their own note or none) leave nothing. Best effort.
   */
  private async noteWrite(
    conversationId: number,
    capability: { key: string; kind: string; label: string },
    recordId: number | null,
  ): Promise<void> {
    if (capability.kind !== 'write') return;
    if (capability.key === HANDOFF_CAPABILITY || capability.key === END_TURN_CAPABILITY) return;
    const ref = recordId ? ` (registro #${recordId})` : '';
    try {
      await this.conversations.addSystemNote(
        conversationId,
        `La IA usó «${capability.label}» sin pedir permiso${ref}.`,
      );
    } catch (e) {
      this.logger.warn(`AI write note failed in conversation ${conversationId}: ${(e as Error).message}`);
    }
  }

  /** The store's timezone (column first); Bogotá when it can't be read. */
  private async storeTimezone(storeId: number): Promise<string> {
    try {
      return await resolveStoreTimezone(this.prisma, storeId);
    } catch {
      return DEFAULT_STORE_TIMEZONE;
    }
  }

  private async newerInbound(storeId: number, conversationId: number, afterId: number): Promise<HistoryRow[]> {
    return (await this.prisma.crm_messages.findMany({
      where: { store_id: storeId, conversation_id: conversationId, direction: 'inbound', id: { gt: afterId } },
      orderBy: { id: 'asc' },
      take: 20,
      select: { id: true, direction: true, channel: true, body: true, template_name: true, media: true },
    })) as HistoryRow[];
  }

  /**
   * Why the AI must keep quiet in the chat now, or null when it may talk:
   * the same rule the WhatsApp trigger applies (chat state plus the flow's
   * «cuándo calla la IA»: assigned chat, a person wrote), review r4 H2.
   */
  private async blockedReason(loaded: LoadedAgentStep, conversationId: number): Promise<string | null> {
    const storeId = loaded.instance.store_id;
    const state = await this.agentState.get(storeId, conversationId);
    const conversation = await this.prisma.crm_conversations.findFirst({
      where: { id: conversationId, store_id: storeId },
      select: { assigned_user_id: true },
    });
    return silenceReason(whatsappConfigOf(loaded.definition) ?? {}, {
      agent: state,
      assigned_user_id: (conversation as { assigned_user_id?: number | null } | null)?.assigned_user_id ?? null,
      now: new Date(),
    });
  }

  /**
   * One turn per chat at a time; without Redis the claim still bounds
   * replies. The turn renews the lock while it works and releases it with a
   * compare-and-delete, so it never frees a lock another turn took after it
   * expired (review r1 H6).
   */
  private async lock(storeId: number, conversationId: number): Promise<AgentChatLock> {
    const redis = this.redis;
    if (!redis) return { renew: async () => undefined, release: async () => undefined };
    const key = `workflows:wa_agent:lock:${storeId}:${conversationId}`;
    const token = randomUUID();
    const ok = await redis.set(key, token, 'EX', AGENT_LOCK_SECONDS, 'NX');
    if (!ok) throw new AgentChatBusyError(conversationId);
    return {
      renew: async () => {
        const held = await redis.eval(RENEW_LOCK_LUA, 1, key, token, String(AGENT_LOCK_SECONDS * 1000));
        // The lock expired and another turn holds the chat: stop before
        // answering or writing twice; the outbox retries this one later.
        if (Number(held) !== 1) throw new AgentChatBusyError(conversationId);
      },
      release: async () => {
        try {
          await redis.eval(RELEASE_LOCK_LUA, 1, key, token);
        } catch (e) {
          this.logger.warn(`Could not release ${key}: ${(e as Error)?.message}`);
        }
      },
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
