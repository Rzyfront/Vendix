import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  WorkflowAgentClose,
  WorkflowCapability,
  WorkflowDefinitionV1,
  WorkflowStageDef,
  findStage,
  workflowCapability,
} from '@common/workflows/contract';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  DEFAULT_STORE_TIMEZONE,
  localDateString,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import { MessagingService } from '../../../../messaging/messaging.service';
import {
  CRM_AI_ORIGIN_KEY,
  CrmConversationsService,
} from '../../customers/crm/conversations/crm-conversations.service';
import { CrmAgentStateService } from '../../customers/crm/agent/crm-agent-state.service';
import { linkConversationToCustomer } from '../../customers/crm/contact-link/link-conversation';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../subscriptions/services/plan-feature-gate.service';
import {
  WORKFLOW_WA_AGENT_APP_KEY,
  WorkflowAiRunInput,
  WorkflowAiService,
} from '../ai/workflow-ai.service';
import { orderBalanceDue } from '../../orders/shared/pending-balance.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { conversationOfInstance } from '../inbound/workflow-whatsapp-conversation';
import { silenceReason, whatsappConfigOf } from '../inbound/workflow-whatsapp-trigger.service';
import {
  OfferedCapabilityTool,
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
import {
  CUSTOMER_CREATE_CAPABILITY,
  ChatRecord,
  ClosingKind,
  KnownRecord,
  REPLY_TEMPLATE_CAPABILITY,
  NOT_TOLD_NOTE,
  SavedRecord,
  asksCustomer,
  claimedClosings,
  closingKindOf,
  evidenceOf,
  failedClosingSummary,
  falseClaimNote,
  stoppedQuote,
  namesKnown,
  noDataSummary,
  notDoneSummary,
  readText,
  wrongPriceNote,
  nothingChangedNote,
  nothingClosedNote,
  paymentNotSavedNote,
  refundNotMadeNote,
  personConfirmsText,
  promisedSummary,
  promisesPerson,
  receiptText,
  wrongTotal,
} from './workflow-agent-closing.logic';
import { plainAnswer } from './workflow-agent-plain-answer.logic';
import { gaveTheirData, leftWaiting } from './workflow-agent-sale-data.logic';
import { Talk, Wish, inPlay, wishOf } from './workflow-agent-aim.logic';
import { GateContext, GateStop, asksForMore, gateStop, informationOf, summaryOf, talksOfSaved, templateStop } from './workflow-agent-gate.logic';
import { chatCatalogPrices } from './actions/chat-catalog';
import { REPEATED_WITHIN_MS, savedNote } from './actions/chat-sale.util';
import { CatalogPrice } from './workflow-agent-prices.logic';
import {
  AgentTemplate,
  WorkflowAgentTemplatesService,
  filledTemplateText,
  sentTemplateValues,
  templateParameters,
  templateText,
} from './workflow-agent-templates.service';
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
  template_language?: string | null;
  template_variables?: unknown;
  template_text?: string;
  media: unknown;
  sent_by_user_id?: number | null;
  created_at?: Date;
};

const HISTORY_SELECT = {
  id: true,
  direction: true,
  channel: true,
  body: true,
  template_name: true,
  template_language: true,
  template_variables: true,
  media: true,
  sent_by_user_id: true,
  created_at: true,
} as const;

/** Days back of the orders, bookings and quotations the AI is reminded of. */
const RECORDS_DAYS = 7;
const MAX_RECORDS = 5;
/** While one just made is being prepared, «gracias por tu compra» is about it. */
const JUST_MADE_MS = 3 * 3_600_000;
/** The same half hour in which creating another one alike goes to a person. */
const isFresh = ({ created_at }: Pick<ChatRecord, 'created_at'>): boolean => Date.now() - created_at.getTime() < REPEATED_WITHIN_MS;

interface FailedClosing {
  kind: ClosingKind;
  args: Record<string, unknown>;
  error: string;
  /** The text was not understood, nothing says a sale was lost. */
  unclear?: boolean;
  /** No sale was lost: the customer asked for a change, or for something nobody did. */
  notDone?: boolean;
}

const CONVERT_TO_ORDER = 'vendix.quotation.convert_to_order';
/** Writes on a sale: while one waits for approval nothing is told as done. */
const ON_A_SALE = /^vendix\.(?:(order|booking|quotation)|receivable|payment_link|invoice)\./;

/** Longest WhatsApp message. */
const MAX_TEXT = 4096;
/** Longest text the hand-off sends to the customer. */
const MAX_HANDOFF_MESSAGE = 1000;
const NEVER_CREATED = 'no llegó a crearse en este chat. Revisa la conversación.';

/** QUI-1547 · What one turn did, to close without saying something untrue. */
interface TurnState {
  records: ChatRecord[];
  /** Orders, bookings or quotations created by a tool of this turn. */
  created: Set<ClosingKind>;
  /** The ones a query of this turn returned. */
  seen: KnownRecord[];
  /** The last one that could not be created (and was not created later). */
  failed: FailedClosing | null;
  /**
   * The last one tried with data the AI could still correct, or only said to be
   * done: it is lost unless the answer asks the customer for what is missing.
   */
  attempt: FailedClosing | null;
  /** Something of the sale that waits for a person to approve it. */
  pending: { kind: ClosingKind | null } | null;
  /** What the tools of this turn created, moved or cancelled, as it was saved. */
  receipts: Array<Record<string, unknown>>;
  /** Every other write that went well in this turn. */
  wrote: Array<{ capability: string; args: Record<string, unknown> }>;
  /** What the chat and the tools said: a number that is there was not made up. */
  heard: string[];
  /** The last thing the customer wrote, and what the store had said before. */
  asked: string;
  saidBefore: string;
  customerName: string | null;
  today: string;
  /** The summary of the sale the AI wrote in this turn: the customer keeps it if a person follows. */
  summary: string;
  /** «Al terminar» is set. */
  closes: boolean;
  /** Before their last message the customer had given the data of a sale. */
  gaveBefore: boolean;
  /** What was said since the last thing created in this chat. */
  talk: Talk;
  /** What the owner (the rules) and the people of the store in the chat wrote. */
  store: string;
  /** DINERO · Catalog prices of what the chat and the last text name. */
  catalog: CatalogPrice[];
}

const lastSaid = (messages: ReadonlyArray<{ role: string; content?: unknown }>): string =>
  String(messages.filter((m) => m.role === 'user').at(-1)?.content ?? '');

const lastAnswer = (messages: ReadonlyArray<{ role: string; content?: unknown }>): string =>
  String(messages.filter((m) => m.role === 'assistant').at(-1)?.content ?? '');

/** What the customer gave yesterday for another purchase is not waiting today. */
const SAME_SALE_MS = 24 * 3_600_000;

/**
 * Review r9 (M1) · `rows` (oldest first): the customer gave the data of a sale
 * before their last message. After a person of the store wrote, they follow it.
 */
function gaveBefore(rows: readonly HistoryRow[]): boolean {
  const since = Date.now() - SAME_SALE_MS;
  const person = rows.reduce((at, row, i) => (row.direction === 'outbound' && row.sent_by_user_id ? i : at), -1);
  return leftWaiting(historyMessages(rows.slice(person + 1).filter((row) => !row.created_at || row.created_at.getTime() >= since)));
}

/** Review r18 (M1) · `rows` (oldest first) since the last of `records` was made: the talk of today. */
function talkSince(rows: readonly HistoryRow[], records: readonly ChatRecord[]): Talk {
  const since = Math.max(Date.now() - SAME_SALE_MS, ...records.map(({ created_at }) => created_at.getTime()));
  return historyMessages(rows.filter((row) => !row.created_at || row.created_at.getTime() >= since));
}

const argsOf = (rawArgs: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(rawArgs || '{}');
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

type SavedItem = { product_name: string | null; quantity: unknown };
const savedLines = (items: readonly SavedItem[] | undefined): NonNullable<SavedRecord['lines']> =>
  (items ?? []).map((item) => ({ name: item.product_name ?? '', quantity: Number(item.quantity) }));
const linesText = (items: readonly SavedItem[] | undefined): string =>
  items?.length ? `: ${savedLines(items).map((line) => `${line.quantity} x ${line.name}`).join(', ')}` : '';

/** What a tool of this turn saved, to compare a template with it. */
function receiptRecord(receipt: Record<string, unknown>): KnownRecord {
  const kind = (['order', 'booking', 'quotation'] as const).find((k) => k === receipt.kind) ?? 'order';
  const lines = Array.isArray(receipt.lines) ? (receipt.lines as Array<{ name?: unknown; quantity?: unknown }>) : [];
  return {
    kind,
    number: String(receipt.number),
    live: true,
    recent: true,
    saved: {
      state: kind === 'booking' ? 'pending' : 'created',
      ...(receipt.total !== undefined && { total: Number(receipt.total) }),
      lines: lines.map((line) => ({ name: String(line.name ?? ''), quantity: Number(line.quantity) || 1 })),
      ...(typeof receipt.delivery_address === 'string' && { address: receipt.delivery_address }),
      ...(typeof receipt.date === 'string' && { date: receipt.date }),
      ...(typeof receipt.start_time === 'string' && { start_time: receipt.start_time }),
    },
  };
}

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
    // QUI-1547: approved templates the AI may answer with.
    @Optional() private readonly templates?: WorkflowAgentTemplatesService,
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
    // QUI-1547: outside the 24 hours only an approved template may answer.
    const windowOpen = this.messaging.isWindowOpen(chat.last_inbound_at);
    const withTemplates =
      !!this.templates &&
      (agent.tools ?? []).some((t) => t.capability === REPLY_TEMPLATE_CAPABILITY && t.mode !== 'off');
    if (!windowOpen && !withTemplates) {
      return { outcome: 'window_closed', reason: 'window_closed' };
    }

    const rows = (await this.prisma.crm_messages.findMany({
      where: { store_id: storeId, conversation_id: conversationId, ...READABLE_MESSAGES },
      orderBy: { id: 'desc' },
      take: historySize(agent),
      select: HISTORY_SELECT,
    })) as HistoryRow[];
    await this.readTemplates(rows);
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
    let offered =
      this.tools && (agent.tools ?? []).some((t) => t.mode !== 'off')
        ? offeredCapabilityTools(agent, await this.tools.publisherPermissions(instance), {
            conversation: true,
          })
        : [];
    // Without a template that can be sent now, the tool is not offered.
    const templates =
      withTemplates && offered.some((o) => o.capability.key === REPLY_TEMPLATE_CAPABILITY)
        ? await this.templates!.list(storeId, conversationId, agent.rules)
        : [];
    if (templates.length === 0) {
      if (!windowOpen) return { outcome: 'window_closed', reason: 'window_closed' };
      offered = offered.filter((o) => o.capability.key !== REPLY_TEMPLATE_CAPABILITY);
    }
    const timeZone = await this.storeTimezone(storeId);
    const records = await this.chatRecords(storeId, conversationId);
    const turn: TurnState = {
      records,
      created: new Set(),
      seen: [],
      failed: null,
      attempt: null,
      pending: null,
      receipts: [],
      wrote: [],
      heard: history.map((m) => String(m.content ?? '')),
      asked: lastSaid(history),
      saidBefore: lastAnswer(history),
      customerName,
      today: localDateString(new Date(), timeZone),
      summary: '',
      closes: !!agent.on_close,
      gaveBefore: gaveBefore([...rows].reverse()),
      talk: talkSince([...rows].reverse(), records),
      store: [agent.rules, ...rows.filter((row) => row.direction === 'outbound' && row.sent_by_user_id).map((row) => row.body ?? '')].join('\n'),
      catalog: [],
    };
    const messages: WorkflowAiRunInput['messages'] = [
      {
        role: 'system',
        content: agentInstructions(agent, {
          storeName: store?.name ?? null,
          customerName,
          customerIdentified: !!chat.customer_id,
          now: agentNowText(new Date(), timeZone),
          records: turn.records,
          templates,
          windowOpen,
        }),
      },
      ...history,
    ];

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
      for (const p of prior) {
        this.trackClosing(turn, agent.on_close, p.capability, p.args, p.outcome);
        turn.heard.push(chatToolResult(workflowCapability(p.capability), p.outcome));
      }
    }
    let round = 0;
    let refreshes = 0;
    let tokens = 0;
    let model: string | null = null;
    /** The AI was already told once that its text confirms something untrue. */
    let corrected = false;
    const spent = () => ({ tokens, tool_calls: calls, model });
    for (;;) {
      round += 1;
      await lock.renew();
      // QUI-1547: with the cap spent the AI may still pass the chat to a person,
      // or reply with an approved template when the 24-hour window is closed.
      const overCap = (o: OfferedCapabilityTool) =>
        this.isHandoff(o) || (!windowOpen && o.capability.key === REPLY_TEMPLATE_CAPABILITY);
      const usable = calls < toolCap ? offered : offered.filter(overCap);
      const allowTools = usable.length > 0 && round < maxRounds;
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
        input.tools = (allowTools ? usable : offered).map((o) => o.definition);
        input.toolChoice = allowTools ? 'auto' : 'none';
      }
      const result = await this.ai.run(input);
      // Review r4 H9: the model may take long; keep (or lose) the chat before
      // any «la usa sola» write or the reply, never with an expired lock.
      await lock.renew();
      // QUI-1547: what was created (or failed) before the AI stopped is still told.
      if (result.status !== 'success' && (turn.failed || turn.attempt || turn.pending || turn.receipts.length > 0) && !(result.status !== 'skipped_quota' && result.retryable)) {
        const lost = turn.failed ?? turn.attempt;
        if (lost) return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, lost, spent());
        const sent = await this.reply(loaded, chat, cap, seenMessage, this.systemText(turn, ''), spent());
        if (sent.outcome === 'window_closed') await this.leaveNote(chat.id, NOT_TOLD_NOTE);
        return sent;
      }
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
          const read = historyMessages(newer);
          messages.push(...read);
          this.hear(turn, read);
          continue;
        }
        if (turn.failed) {
          return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, turn.failed, spent());
        }
        const said = replyText(result.content);
        // Created, moved, cancelled or waiting for approval: the system writes it,
        // so no quantity, total, date or «ya quedó» of the AI reaches the customer.
        if (turn.pending || turn.receipts.length > 0) {
          if (turn.attempt && !turn.pending) {
            return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, turn.attempt, spent());
          }
          const sent = await this.reply(loaded, chat, cap, seenMessage, this.systemText(turn, said), spent());
          if (sent.outcome === 'window_closed') await this.leaveNote(chat.id, NOT_TOLD_NOTE);
          return sent;
        }
        const text = said;
        await this.learnPrices(storeId, turn, text);
        const stop = gateStop(text, this.gateContext(turn));
        this.keepSummary(turn, text);
        if (stop) {
          turn.attempt ??= this.unbacked(turn, agent.on_close, stop);
          if (corrected) return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, turn.attempt, spent());
          corrected = true;
          maxRounds += 1;
          const canClose = calls < toolCap && offered.some((o) => closingKindOf(o.capability.key));
          messages.push(
            { role: 'assistant', content: text },
            { role: 'user', content: this.correction(turn, stop, canClose, offered.some((o) => this.isHandoff(o))) },
          );
          continue;
        }
        const lost = this.lostClosing(turn, text);
        if (lost) return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, lost, spent(), text);
        return this.reply(loaded, chat, cap, seenMessage, text, spent());
      }
      this.keepSummary(turn, result.content ?? '');
      messages.push({ role: 'assistant', content: result.content ?? '', tool_calls: requested });
      /** The customer wrote again before a template left: read it first. */
      let unread: HistoryRow[] = [];
      // A template ends the turn, so it goes after whatever else was asked.
      const isTemplate = (name: string | undefined) =>
        offered.some((o) => o.definition.function.name === name && o.capability.key === REPLY_TEMPLATE_CAPABILITY);
      const ordered = [...requested.entries()].sort(
        ([, a], [, b]) => Number(isTemplate(a.function?.name)) - Number(isTemplate(b.function?.name)),
      );
      for (const [index, call] of ordered) {
        const toolName = call.function?.name ?? '';
        let rawArgs = call.function?.arguments ?? '';
        const tool = offered.find((o) => o.definition.function.name === toolName);
        const isReply = tool?.capability.key === REPLY_TEMPLATE_CAPABILITY;
        const ends = isReply || tool?.capability.key === END_TURN_CAPABILITY;
        if (ends && turn.failed) {
          return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, turn.failed, spent());
        }
        // Ending the turn in silence would lose what could not be created.
        if (!isReply && ends && turn.attempt) {
          return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, turn.attempt, spent());
        }
        if (tool?.capability.key === HANDOFF_CAPABILITY) {
          rawArgs = await this.truthfulHandoff(loaded, turn, rawArgs);
        }
        let outcome: AiToolCallOutcome;
        let claimed = false;
        /** What the customer reads of the template. */
        let templateSaid = '';
        if (calls >= toolCap && !(tool && overCap(tool))) {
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
        } else if (isReply) {
          calls += 1;
          await this.learnPrices(storeId, turn, rawArgs);
          const ready = this.templateArgs(turn, templates, rawArgs, tool.fixed);
          if ('stop' in ready) {
            // Review r16 (M1): like a text that is not true, it is told once; then a person follows.
            const made = turn.receipts.length > 0 || turn.created.size > 0;
            if (!made) turn.attempt ??= this.unbacked(turn, agent.on_close, ready.stop);
            if (corrected && turn.attempt) {
              return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, turn.attempt, spent());
            }
            corrected = true;
            const canClose = calls < toolCap && offered.some((o) => closingKindOf(o.capability.key));
            outcome = {
              status: 'failed',
              error: this.correction(turn, ready.stop, canClose, offered.some((o) => this.isHandoff(o))),
              refused: 'invalid_args',
            };
          } else if ('error' in ready) {
            outcome = { status: 'failed', error: ready.error, refused: 'invalid_args' };
          } else {
            templateSaid = ready.text;
            const lost = turn.pending ? !asksCustomer(templateSaid, promisesPerson(templateSaid)) : !!this.lostClosing(turn, templateSaid);
            if (turn.attempt && lost) {
              return this.handOffClosing(loaded, chat, offered, cap, seenMessage, turn, turn.attempt, spent());
            }
            unread = refreshes < AGENT_MAX_REFRESHES ? await this.newerInbound(storeId, conversationId, seenInbound) : [];
            if (unread.length > 0) {
              outcome = { status: 'failed', error: 'No se envió: el cliente acaba de escribir de nuevo. Lee su mensaje y responde a todo.' };
            } else {
              if (tool.mode === 'auto') {
                const stop = await this.cannotSend(loaded, chat, seenMessage, spent());
                if (stop) return stop;
                const claim = await this.agentState.claimReply(storeId, conversationId, cap);
                if (!claim.claimed) return { outcome: 'limit', reason: 'replies_cap', ...spent() };
                claimed = true;
              }
              try {
                outcome = await this.tools.call({
                  instance,
                  stageKey: stage.key,
                  tool,
                  rawArgs: JSON.stringify(ready.args),
                  chat: { conversationId: chat.id },
                });
              } catch (e) {
                if (claimed) await this.giveBackReply(storeId, conversationId);
                throw e;
              }
            }
          }
        } else if (tool.capability.scope_input && !chat.customer_id && !tool.capability.scope_optional) {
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
            ...(tool.capability.scope_input && chat.customer_id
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
        if (isReply) {
          // A reply that never left, or that an earlier attempt already counted.
          if (claimed && (outcome.status !== 'done' || outcome.repeated)) {
            await this.giveBackReply(storeId, conversationId);
          }
          if (outcome.status === 'done') {
            if (this.lostClosing(turn, templateSaid)) await this.leaveNote(chat.id, promisedSummary(templateSaid));
            return { outcome: 'replied', reason: 'template_sent', message_id: outcome.record_id, ...spent() };
          }
          // Review r21 (M5): a template in «Pide permiso» mode waits for approval
          // and IS this turn's reply: end the turn without another AI round or handoff.
          if (outcome.status === 'pending_approval') {
            // Review r22 (m5): what this turn did create is told now; the template may take hours or be rejected.
            if (turn.receipts.length > 0) {
              const sent = await this.reply(loaded, chat, cap, seenMessage, this.systemText(turn, ''), spent());
              if (sent.outcome === 'replied') return sent;
              if (sent.outcome === 'window_closed') await this.leaveNote(chat.id, NOT_TOLD_NOTE);
            }
            return { outcome: 'no_reply', reason: 'template_pending_approval', ...spent() };
          }
        }
        if (tool) this.trackClosing(turn, agent.on_close, tool.capability.key, argsOf(rawArgs), outcome);
        if (outcome.status === 'done' && tool && !outcome.repeated && !outcome.noted) {
          await this.noteWrite(chat.id, tool.capability, outcome.record_id);
        }
        if (outcome.status === 'done' && tool?.capability.key === CUSTOMER_CREATE_CAPABILITY) {
          await this.linkCustomer(storeId, chat, outcome.record_id);
        }
        if (outcome.status === 'done' && tool?.capability.key === HANDOFF_CAPABILITY) {
          return { outcome: 'handoff', reason: 'tool_handoff', tokens, tool_calls: calls, model };
        }
        if (outcome.status === 'done' && tool?.capability.key === END_TURN_CAPABILITY) {
          return { outcome: 'ended', reason: 'tool_end_turn', tokens, tool_calls: calls, model };
        }
        const toolResult = chatToolResult(tool?.capability ?? null, outcome);
        turn.heard.push(toolResult);
        messages.push({ role: 'tool', tool_call_id: call.id, content: toolResult });
      }
      if (unread.length > 0) {
        refreshes += 1;
        maxRounds += 1;
        seenInbound = lastInboundId(unread);
        const read = historyMessages(unread);
        messages.push(...read);
        this.hear(turn, read);
      }
    }
  }

  private hear(turn: TurnState, read: ReturnType<typeof historyMessages>): void {
    turn.heard.push(...read.map((m) => String(m.content ?? '')));
    turn.asked = lastSaid(read) || turn.asked;
    turn.talk = [...turn.talk, ...read];
    // They wrote again: what was summarised may not be what they want now.
    turn.summary = '';
  }

  /** Review r14 (m4) · The last summary the AI wrote, without anything told as made. */
  private keepSummary(turn: TurnState, text: string): void {
    turn.summary = summaryOf(text, turn.heard.join('\n')) || turn.summary;
  }

  /** QUI-1547 · What a call says about the order, booking or quotation of the turn. */
  private trackClosing(
    turn: TurnState,
    close: WorkflowAgentClose | undefined,
    capability: string,
    args: Record<string, unknown>,
    outcome: AiToolCallOutcome,
  ): void {
    const kind = closingKindOf(capability);
    if (outcome.status === 'done') {
      const proof = evidenceOf(capability, outcome.data);
      // The one that already existed proves itself by its number, never a new one.
      const existed = kind && outcome.receipt?.already_created ? String(outcome.receipt.number ?? '') : null;
      if (kind && existed) turn.seen.push({ kind, number: existed, live: true });
      else if (kind || capability === CONVERT_TO_ORDER) proof.created.forEach((proved) => turn.created.add(proved));
      else if (workflowCapability(capability)?.kind === 'write') turn.wrote.push({ capability, args });
      turn.seen.push(...proof.known);
      const receipt = outcome.receipt ?? this.bookingChange(turn, capability, args, outcome);
      const told = (r: Record<string, unknown>) =>
        receiptText(r) === receiptText(receipt!) || (!receipt!.moved && !receipt!.cancelled && !!r.number && r.kind === receipt!.kind && r.number === receipt!.number);
      if (receipt && !turn.receipts.some(told)) {
        turn.receipts.push(receipt);
      }
      // What was told as done is done now — only when the write matches a sale/shipping action (not customer.create/add_note).
      if (turn.attempt?.notDone && (ON_A_SALE.test(capability) || capability === 'vendix.envia.create_shipment')) {
        turn.attempt = null;
      }
      if (kind && turn.failed?.kind === kind) turn.failed = null;
      if (kind && turn.attempt?.kind === kind) turn.attempt = null;
      if (capability === CUSTOMER_CREATE_CAPABILITY && turn.attempt?.kind === 'booking') turn.attempt = null;
      return;
    }
    // Without its customer a booking is never even tried.
    if (capability === CUSTOMER_CREATE_CAPABILITY && close === 'booking' && outcome.status === 'failed') {
      turn.attempt = { kind: 'booking', args: {}, error: `no se pudo registrar al cliente. ${outcome.error}` };
    }
    if (outcome.status === 'pending_approval') {
      const sale = ON_A_SALE.exec(capability);
      if (sale && workflowCapability(capability)?.kind === 'write') {
        turn.pending = { kind: kind ?? (sale[1] as ClosingKind | undefined) ?? null };
        if (turn.attempt?.notDone) turn.attempt = null;
      }
    }
    if (!kind) return;
    if (outcome.status === 'pending_approval') {
      if (turn.attempt?.kind === kind) turn.attempt = null;
    } else if (outcome.status === 'rejected') {
      turn.failed = { kind, args, error: 'una persona del equipo la rechazó.' };
    } else if (!outcome.fixable && !outcome.refused) {
      turn.failed = { kind, args, error: outcome.error };
    } else {
      turn.attempt = { kind, args, error: outcome.error };
    }
  }

  /**
   * QUI-1547 · What nobody would finish if `text` were the answer: it promises
   * that a person confirms, or something could not be created and the customer is
   * not asked for anything. `created` of this turn and what waits for approval
   * already have who follows them.
   */
  private lostClosing(turn: TurnState, text: string): FailedClosing | 'promised' | null {
    if (turn.pending) return null;
    const promised = promisesPerson(text);
    if (asksCustomer(text, promised)) return null;
    // After the correction it talked about one that does exist, by its number.
    const context = this.gateContext(turn);
    const named =
      turn.attempt?.error === NEVER_CREATED &&
      (claimedClosings(text).length > 0 || namesKnown(text, context.known) || talksOfSaved(text, context));
    // Corrected only because it was not understood, and now it just informs.
    const cleared = turn.attempt?.unclear && !promised && !!text && plainAnswer(text) === 'informs';
    // It only asked about what was read, and now the answer says nothing untrue.
    const answered = turn.attempt?.notDone && !promised && !!text && this.onlyAsked(turn);
    if (turn.attempt && !cleared && !answered && (promised || !named)) return turn.attempt;
    return promised && turn.created.size === 0 ? 'promised' : null;
  }

  private isHandoff(tool: OfferedCapabilityTool): boolean {
    return tool.capability.key === HANDOFF_CAPABILITY && tool.mode === 'auto';
  }

  /** What the gate compares a text with: what is saved and what this turn did. */
  private gateContext(turn: TurnState): GateContext {
    const known: KnownRecord[] = [
      ...turn.seen,
      ...turn.records.map(({ kind, number, live, saved, created_at }) => ({
        kind,
        number,
        live: live !== false,
        recent: Date.now() - created_at.getTime() < JUST_MADE_MS,
        fresh: isFresh({ created_at }),
        saved,
      })),
      ...turn.receipts.filter((receipt) => receipt.number && !receipt.cancelled).map(receiptRecord),
    ];
    return {
      known,
      created: turn.created,
      wrote: turn.wrote,
      heard: turn.heard.join('\n'),
      asked: turn.asked,
      saidBefore: turn.saidBefore,
      customerName: turn.customerName,
      today: turn.today,
      closes: turn.closes,
      gaveBefore: turn.gaveBefore,
      wish: this.wish(turn),
      catalog: turn.catalog,
      store: turn.store,
      talk: this.talkOf(turn),
    };
  }

  private talkOf(turn: TurnState): string {
    return turn.talk.map(({ content }) => String(content ?? '')).join('\n');
  }

  /**
   * DINERO · Review r24 (m1): what the products of the talk and of `text` cost
   * in the catalog, to compare the prices the AI gives. Best effort: without
   * them no price is stopped.
   */
  private async learnPrices(storeId: number, turn: TurnState, text: string): Promise<void> {
    turn.catalog = [];
    if (!/\d{3}|\bmil\b/.test(text)) return;
    try {
      turn.catalog = await chatCatalogPrices(this.prisma, storeId, `${this.talkOf(turn)}\n${text}`);
    } catch (e) {
      this.logger.warn(`Catalog prices of store ${storeId} not read: ${(e as Error)?.message}`);
    }
  }

  private wish(turn: TurnState): Wish {
    return wishOf(turn.talk);
  }

  /** What the system tells when something was done or waits, with what else the AI informs. */
  private systemText(turn: TurnState, said: string): string {
    const done = turn.receipts.map(receiptText);
    if (turn.pending) return [...done, personConfirmsText(turn.pending.kind)].join('\n\n');
    const more = informationOf(said, this.gateContext(turn));
    return [...done, ...(more ? [more] : [])].join('\n\n').slice(0, MAX_TEXT);
  }

  /** What a stopped text leaves for a person if the AI insists. */
  private unbacked(turn: TurnState, close: WorkflowAgentClose | undefined, stop: GateStop): FailedClosing {
    const existing = this.concerned(turn).length > 0;
    return {
      kind: stop.kind ?? (close && close !== 'handoff' ? close : 'order'),
      args: {},
      error: NEVER_CREATED,
      // A wrong price gave nothing for created: with the right one there is nothing to finish.
      unclear: stop.reason === 'unclear' || !!stop.price,
      notDone: existing || (!close && !stop.kind),
    };
  }

  private liveRecords(turn: TurnState): ChatRecord[] {
    return turn.records.filter((record) => record.live !== false);
  }

  /**
   * Review r18 (M1) · What already exists and the customer is talking about:
   * the order of yesterday has nothing to do with the one they want now.
   */
  private concerned(turn: TurnState): Array<{ text: string }> {
    const records = this.liveRecords(turn).map((record) => ({ ...record, fresh: isFresh(record) }));
    const read = turn.seen.filter((record) => record.read);
    const kept = new Set<object>(inPlay<Pick<KnownRecord, 'kind' | 'number' | 'fresh' | 'recent'>>([...records, ...read], this.wish(turn), turn.created));
    return [...records.filter((record) => kept.has(record)), ...this.readOnly({ ...turn, seen: turn.seen.filter((record) => kept.has(record)) })];
  }

  /** What a query of this turn returned and was not made in this chat, each one once. */
  private readOnly(turn: TurnState): Array<{ text: string }> {
    const made = new Set(this.liveRecords(turn).map((record) => record.number));
    const read = new Map(turn.seen.filter((record) => record.read && !made.has(record.number)).map((record) => [record.number, record]));
    return [...read.values()].map((record) => ({ text: readText(record) }));
  }

  /** A query answered it and the customer wanted nothing else: nobody lost a sale. */
  private onlyAsked(turn: TurnState): boolean {
    return turn.seen.some((record) => record.read) && !asksForMore(turn.asked, turn.saidBefore, turn.seen);
  }

  /** Told to the AI, once, about the text that did not leave. */
  private correction(turn: TurnState, stop: GateStop, canClose: boolean, canHandOff: boolean): string {
    const records = this.concerned(turn);
    const quoted = (note: string): string => `${note} ${stoppedQuote(stop.said)}`.trim();
    if (stop.payment) return quoted(paymentNotSavedNote(canHandOff));
    if (stop.refund) return quoted(refundNotMadeNote(canHandOff));
    if (stop.price) return quoted(wrongPriceNote());
    if (records.length > 0) return quoted(nothingChangedNote(records, canHandOff));
    return stop.reason === 'claims' && stop.kind ? falseClaimNote([stop.kind], canClose, canHandOff, stop.said) : quoted(nothingClosedNote(canClose, canHandOff));
  }

  /** A booking really moved or cancelled in this turn, as the customer reads it. */
  private bookingChange(
    turn: TurnState,
    capability: string,
    args: Record<string, unknown>,
    outcome: Extract<AiToolCallOutcome, { status: 'done' }>,
  ): Record<string, unknown> | null {
    const number = turn.records.find((record) => record.kind === 'booking' && record.id === Number(args.booking_id))?.number;
    const booking = { kind: 'booking', ...(number && { number }) };
    if (capability === 'vendix.booking.cancel') return { ...booking, cancelled: true };
    if (capability !== 'vendix.booking.reschedule') return null;
    const moved = (outcome.data as { rescheduled?: unknown } | null | undefined)?.rescheduled;
    // The store approves the changes of time: a request waits, nothing moved.
    if (moved === false) turn.pending = { kind: 'booking' };
    return moved === true ? { ...booking, moved: true, date: args.date, start_time: args.start_time } : null;
  }

  /** The template and every value it needs, or what the AI must correct. */
  private templateArgs(
    turn: TurnState,
    templates: readonly AgentTemplate[],
    rawArgs: string,
    fixed?: Readonly<Record<string, unknown>>,
  ): { args: Record<string, unknown>; text: string } | { error: string } | { stop: GateStop } {
    const args = { ...argsOf(rawArgs), ...(fixed ?? {}) };
    const name = String(args.template ?? '').trim();
    const language = String(args.language ?? '').trim();
    const named = templates.filter((t) => t.name === name);
    const template = named.find((t) => t.language === language) ?? (named.length === 1 ? named[0] : undefined);
    if (!template) return { error: 'Esa plantilla no está en la lista. Usa el nombre y el idioma exactos.' };
    const written = typeof args.values === 'object' && args.values !== null ? args.values : {};
    const parameters = templateParameters(template, written as Record<string, unknown>);
    const filled = new Set(parameters.map((p) => p.key));
    const missing = template.fields.filter((field) => !filled.has(field.key));
    if (missing.length > 0) {
      return { error: `Falta el texto de: ${missing.map((f) => `${f.key} (${f.label})`).join(', ')}.` };
    }
    const text = filledTemplateText(template, parameters);
    if (turn.pending && !promisesPerson(text)) {
      return { error: 'No se envió: hay algo pendiente de que una persona lo apruebe. No envíes más mensajes: el cliente ya va a leer que una persona le confirma.' };
    }
    const receipt = turn.receipts.at(-1);
    if (receipt && wrongTotal(text, receipt)) return { error: `El total no es el que se guardó. ${receiptText(receipt)}` };
    // Review r16 (M1): the customer reads the filled text, not only what the AI wrote.
    const known = new Map(template.fields.map(({ key, value }) => [key, value]));
    const values = parameters
      .filter(({ key, value }) => value !== known.get(key))
      .map(({ value }) => ({ value, lines: text.split(/(?<=[.!?…])\s+|\n+/).filter((line) => line.includes(value)) }));
    const read = filledTemplateText({ ...template, design: { ...template.design, buttons: [] } }, parameters);
    const stop = templateStop(values, read, this.gateContext(turn));
    if (stop) return { stop };
    return {
      text,
      args: {
        template: template.name,
        language: template.language,
        values: Object.fromEntries(parameters.map(({ key, value }) => [key, value])),
      },
    };
  }

  /**
   * QUI-1547 · The hand-off the AI asked for, without telling the customer
   * something untrue, and with what could not be created in the note.
   */
  private async truthfulHandoff(loaded: LoadedAgentStep, turn: TurnState, rawArgs: string): Promise<string> {
    const args = argsOf(rawArgs);
    const said = typeof args.customer_message === 'string' ? args.customer_message.trim() : '';
    const lost = turn.failed ?? turn.attempt;
    const records = this.liveRecords(turn);
    this.keepSummary(turn, said);
    await this.learnPrices(loaded.instance.store_id, turn, said);
    const stop = said ? gateStop(said, this.gateContext(turn)) : null;
    const silent = !said && (!!lost || !!loaded.stage.agent?.on_close);
    const done = !!turn.pending || turn.receipts.length > 0;
    if (!stop && !silent && !lost && !done && !records.length) return rawArgs;
    if (stop || silent || done) {
      const kind = lost && !lost.notDone ? lost.kind : turn.pending ? turn.pending.kind : this.concerned(turn).length ? null : (stop?.kind ?? null);
      args.customer_message = this.personText(turn, kind);
    }
    // Who receives the chat reads which order or booking already exists.
    if (records.length > 0 && !lost?.notDone) {
      const exists = ['Ya creado en este chat:', ...records.map((record) => `• ${record.text}`)].join('\n');
      const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
      // Without a summary the hand-off writes its own: this goes in its own note.
      if (summary) args.summary = `${summary}\n\n${exists}`;
      else if (!lost && loaded.conversationId) await this.leaveNote(loaded.conversationId, exists);
    }
    if (lost) {
      const detail = await this.closingSummary(turn, lost);
      args.summary = [typeof args.summary === 'string' ? args.summary.trim() : '', detail].filter(Boolean).join('\n\n');
    }
    return JSON.stringify(args);
  }

  /**
   * QUI-1547 · The order, booking or quotation was not created: the text of the
   * AI is dropped, the customer reads that a person confirms, and the chat goes
   * to that person with everything already agreed. Without the hand-off tool
   * the note and the notice stay in the chat. `said`: an answer that is true
   * and already tells the customer that a person follows is sent as it is.
   */
  private async handOffClosing(
    loaded: LoadedAgentStep,
    chat: AgentChat,
    offered: readonly OfferedCapabilityTool[],
    cap: number,
    seenMessage: number,
    turn: TurnState,
    failed: FailedClosing | 'promised',
    spent: Pick<AgentResolution, 'tokens' | 'tool_calls' | 'model'>,
    said = '',
  ): Promise<AgentResolution> {
    const summary = failed === 'promised' ? promisedSummary(said) : await this.closingSummary(turn, failed);
    const tool = offered.find((o) => this.isHandoff(o));
    const keeps = promisesPerson(said) && (!tool || said.length <= MAX_HANDOFF_MESSAGE);
    const notice = keeps ? said : this.personText(turn, failed === 'promised' || failed.notDone ? null : failed.kind);
    const blocked = await this.blockedReason(loaded, chat.id);
    if (blocked) {
      await this.leaveNote(chat.id, summary);
      return { outcome: 'no_reply', reason: `discarded_${blocked}`, ...spent };
    }
    if (tool && this.tools) {
      const outcome = await this.tools.call({
        instance: loaded.instance,
        stageKey: loaded.stage.key,
        tool,
        rawArgs: JSON.stringify({ summary, customer_message: notice }),
        chat: { conversationId: chat.id },
      });
      if (outcome.status === 'done') {
        // The designer may have turned the summary off, or written a fixed one.
        if (tool.fixed?.['summary_mode'] === 'none' || tool.fixed?.['summary']) await this.leaveNote(chat.id, summary);
        return { outcome: 'handoff', reason: failed === 'promised' ? 'person_promised' : 'closing_failed', ...spent };
      }
    }
    await this.leaveNote(chat.id, summary);
    const answer = await this.reply(loaded, chat, cap, seenMessage, notice, spent);
    if (answer.outcome !== 'replied') await this.leaveNote(chat.id, NOT_TOLD_NOTE);
    return answer;
  }

  /** «Una persona te confirma», after what this turn did create or, with nothing saved, the summary of the AI. */
  private personText(turn: TurnState, kind: ClosingKind | null): string {
    const person = personConfirmsText(turn.pending || this.hasTheirData(turn) ? kind : null);
    if (turn.summary && !turn.receipts.length && !turn.pending && !this.concerned(turn).length) {
      // Too long for the notice: whole lines are left out, never the notice.
      const lines = turn.summary.split('\n');
      while (lines.length && lines.join('\n').length + person.length + 2 > MAX_HANDOFF_MESSAGE) lines.pop();
      return [lines.join('\n'), person].filter(Boolean).join('\n\n');
    }
    const text = [...turn.receipts.map(receiptText), person].join('\n\n');
    if (text.length <= MAX_HANDOFF_MESSAGE) return text;
    return [...turn.receipts.map((receipt) => receiptText({ ...receipt, lines: [] })), person].join('\n\n').slice(-MAX_HANDOFF_MESSAGE);
  }

  /** Review r19 (M1) · The customer wrote their data, or a tool was already called with them. */
  private hasTheirData(turn: TurnState): boolean {
    const args = (turn.failed ?? turn.attempt)?.args ?? {};
    return ['contact_name', 'contact_phone', 'delivery_address'].some((key) => !!args[key]) || gaveTheirData(turn.talk);
  }

  private async closingSummary(turn: TurnState, failed: FailedClosing): Promise<string> {
    // Nobody gave what an order is made with: nothing was lost, the customer waits for an answer.
    if (!failed.notDone && failed.error === NEVER_CREATED && !this.hasTheirData(turn)) return noDataSummary(turn.asked);
    if (failed.notDone) return notDoneSummary(turn.asked, this.liveRecords(turn), this.readOnly(turn), this.onlyAsked(turn));
    const items = Array.isArray(failed.args.items) ? (failed.args.items as Array<Record<string, unknown>>) : [failed.args];
    const ids = [...new Set(items.map((item) => Number(item?.product_id)).filter((id) => Number.isInteger(id) && id > 0))];
    let names = new Map<number, string>();
    try {
      if (ids.length > 0) {
        const rows = (await this.prisma.products.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true },
        })) as Array<{ id: number; name: string }>;
        names = new Map(rows.map((row) => [row.id, row.name]));
      }
    } catch (e) {
      this.logger.warn(`Product names of the hand-off note not read: ${(e as Error)?.message}`);
    }
    return failedClosingSummary(failed.kind, failed.args, failed.error, names);
  }

  private async leaveNote(conversationId: number, body: string): Promise<void> {
    try {
      await this.conversations.addSystemNote(conversationId, body);
    } catch (e) {
      this.logger.warn(`Note of conversation ${conversationId} failed: ${(e as Error)?.message}`);
    }
  }

  /** The customer the AI just registered in a chat that had none becomes its customer. */
  private async linkCustomer(storeId: number, chat: AgentChat, customerId: number | null): Promise<void> {
    if (chat.customer_id || !customerId) return;
    try {
      const linked = await linkConversationToCustomer(this.prisma, {
        store_id: storeId,
        conversation_id: chat.id,
        customer_id: customerId,
      });
      if (linked) chat.customer_id = customerId;
    } catch (e) {
      this.logger.warn(`Could not link customer ${customerId} to chat ${chat.id}: ${(e as Error)?.message}`);
    }
  }

  /** Puts in each template already sent the text the customer read. */
  private async readTemplates(rows: HistoryRow[]): Promise<void> {
    const sent = rows.filter((row) => row.template_name && !row.body?.trim());
    if (!this.templates || sent.length === 0) return;
    const designs = await this.templates.designsOf(sent.map((row) => row.template_name!));
    for (const row of sent) {
      const design = designs.get(`${row.template_name}|${row.template_language}`);
      if (design) row.template_text = templateText(design, sentTemplateValues(row.template_variables));
    }
  }

  /** Orders, bookings and quotations already made in this chat, newest first. */
  private async chatRecords(storeId: number, conversationId: number): Promise<ChatRecord[]> {
    const marks = (await this.prisma.crm_messages.findMany({
      where: {
        store_id: storeId,
        conversation_id: conversationId,
        business_ref_type: { in: ['order', 'booking', 'quotation'] },
        created_at: { gte: new Date(Date.now() - RECORDS_DAYS * 86_400_000) },
      },
      orderBy: { id: 'desc' },
      take: 20,
      select: { business_ref_type: true, business_ref_id: true },
    })) as Array<{ business_ref_type?: string | null; business_ref_id?: number | null }>;
    const ids = (type: string) => [
      ...new Set(marks.filter((m) => m.business_ref_type === type && m.business_ref_id).map((m) => m.business_ref_id!)),
    ];
    const [orders, bookings, quotations] = [ids('order'), ids('booking'), ids('quotation')];
    const where = (list: number[]) => ({ store_id: storeId, id: { in: list } });
    const records: ChatRecord[] = [];
    if (orders.length > 0) {
      const rows = await this.prisma.orders.findMany({
        where: { ...where(orders), state: { notIn: ['cancelled', 'refunded'] } },
        select: {
          order_number: true,
          grand_total: true,
          tip_amount: true,
          remaining_balance: true,
          payment_form: true,
          payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
          created_at: true,
          state: true,
          notes: true,
          internal_notes: true,
          order_items: { select: { product_name: true, quantity: true, notes: true } },
        },
      });
      for (const row of rows) {
        // DINERO · Review r15 (M1): the same balance that `orders_status` gives.
        const pending = orderBalanceDue(row as Parameters<typeof orderBalanceDue>[0]);
        const total = Number(row.grand_total);
        records.push({
          kind: 'order',
          number: row.order_number,
          // Review r24 (M1): with its state and what is left to pay, the AI does not charge it twice.
          text: `${readText({ kind: 'order', number: row.order_number, live: true, saved: { state: row.state, total, pending } })}${linesText(row.order_items)}`,
          created_at: row.created_at ?? new Date(0),
          live: !['delivered', 'finished'].includes(row.state),
          saved: {
            state: row.state,
            total,
            pending,
            lines: savedLines(row.order_items),
            address: savedNote(row, 'Dirección') || undefined,
            notes: [row.notes, ...(row.order_items ?? []).map((item) => item.notes)].filter(Boolean).join('\n'),
          },
        });
      }
    }
    if (bookings.length > 0) {
      const rows = await this.prisma.bookings.findMany({
        where: { ...where(bookings), status: { notIn: ['cancelled', 'no_show'] } },
        select: {
          id: true,
          booking_number: true,
          date: true,
          start_time: true,
          created_at: true,
          status: true,
          product: { select: { name: true } },
        },
      });
      for (const row of rows) {
        records.push({
          kind: 'booking',
          id: row.id,
          number: row.booking_number,
          text: `Reserva ${row.booking_number}, ${row.date.toISOString().slice(0, 10)} ${row.start_time}`,
          created_at: row.created_at ?? new Date(0),
          live: row.status !== 'completed',
          saved: {
            state: row.status,
            date: row.date.toISOString().slice(0, 10),
            start_time: row.start_time,
            lines: row.product ? [{ name: row.product.name, quantity: 1 }] : [],
          },
        });
      }
    }
    if (quotations.length > 0) {
      const rows = await this.prisma.quotations.findMany({
        where: where(quotations),
        select: {
          quotation_number: true,
          grand_total: true,
          created_at: true,
          status: true,
          quotation_items: { select: { product_name: true, quantity: true } },
        },
      });
      for (const row of rows) {
        records.push({
          kind: 'quotation',
          number: row.quotation_number,
          text: `Cotización ${row.quotation_number}, total $${Number(row.grand_total).toLocaleString('es-CO')}`,
          created_at: row.created_at ?? new Date(0),
          live: !['rejected', 'expired', 'cancelled', 'converted'].includes(row.status),
          saved: { state: row.status, total: Number(row.grand_total), lines: savedLines(row.quotation_items) },
        });
      }
    }
    return records.sort((a, b) => b.created_at.getTime() - a.created_at.getTime()).slice(0, MAX_RECORDS);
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
    const stop = await this.cannotSend(loaded, chat, seenMessage, spent);
    if (stop) return stop;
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

  /** Why nothing may be sent in the chat now: a person took it or already answered. */
  private async cannotSend(
    loaded: LoadedAgentStep,
    chat: AgentChat,
    seenMessage: number,
    spent: Pick<AgentResolution, 'tokens' | 'tool_calls' | 'model'>,
  ): Promise<AgentResolution | null> {
    const blocked = await this.blockedReason(loaded, chat.id);
    if (blocked) return { outcome: 'no_reply', reason: `discarded_${blocked}`, ...spent };
    const answered = await this.prisma.crm_messages.findFirst({
      where: {
        store_id: loaded.instance.store_id,
        conversation_id: chat.id,
        direction: 'outbound',
        id: { gt: seenMessage },
        ...READABLE_MESSAGES,
      },
      select: { id: true },
    });
    return answered ? { outcome: 'no_reply', reason: 'discarded_answered', ...spent } : null;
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
    const body = `La IA usó «${capability.label}» sin pedir permiso${ref}.`;
    const kind = closingKindOf(capability.key);
    try {
      // QUI-1547: the chat shows what was created in it.
      if (kind && recordId) {
        await this.conversations.addSystemNote(conversationId, body, {
          business_ref_type: kind,
          business_ref_id: recordId,
        });
      } else {
        await this.conversations.addSystemNote(conversationId, body);
      }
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
      select: HISTORY_SELECT,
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
