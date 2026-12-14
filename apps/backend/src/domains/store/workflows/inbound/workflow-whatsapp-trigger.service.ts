import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  WORKFLOW_WHATSAPP_LIMITS,
  WorkflowDefinitionV1,
  WorkflowWhatsappTriggerDef,
} from '@common/workflows/contract';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  CrmAgentStateService,
  CrmAgentStateView,
} from '../../customers/crm/agent/crm-agent-state.service';
import { CrmSegmentMembersService } from '../../customers/crm/segments/crm-segment-members.service';
import { DEFAULT_STORE_TIMEZONE } from '../engine/workflow-stage.service';

export const WHATSAPP_MESSAGE_EVENT = 'whatsapp.message_received';
/** Same value as `START_INSTANCE_OUTBOX_KIND` of the fan-out (which imports this file). */
const START_INSTANCE_KIND = 'start_instance';

/** A flow whose published version listens to the WhatsApp message event. */
export interface WhatsappTriggerCandidate {
  id: number;
  trigger_priority: number | null;
  created_at?: Date | null;
  definition: WorkflowDefinitionV1;
}

/** What the trigger knows about the chat when the message arrives. */
export interface WhatsappChatFacts {
  text: string;
  is_first_message: boolean;
  is_opt_out: boolean;
  assigned_user_id: number | null;
  /** Null when the chat has no linked customer. */
  tag_ids: number[] | null;
  segment_ids: number[] | null;
  agent: CrmAgentStateView;
  now: Date;
  /** Store time zone (IANA). */
  time_zone: string;
}

/** «Cuándo calla la IA» of a flow (the `silence` block of its trigger). */
export type WhatsappSilenceRules = NonNullable<WorkflowWhatsappTriggerDef['silence']>;

/** The flow that answers this message, or why none does. */
export type WhatsappTriggerDecision =
  | {
      kind: 'start';
      definition_id: number;
      debounce_seconds: number;
      /** Silence rules of the chosen flow, checked again right before the turn. */
      silence: WhatsappSilenceRules;
    }
  | { kind: 'skip'; reason: string }
  | { kind: 'pause'; reason: 'keyword'; definition_id: number };

/** Lower case without accents, for keyword matching. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

/** Normalized words joined by one space, padded so whole words can be searched. */
function wordsOf(text: string): string {
  const words = normalizeText(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ');
  return words ? ` ${words} ` : '';
}

/**
 * True when one of the keywords appears in the text as a whole word or
 * phrase (case, accents and punctuation ignored): «no» never matches
 * «nombre», «precio del envio» matches «¿Precio del envío?».
 */
export function hasKeyword(text: string, keywords: readonly string[] | undefined): boolean {
  if (!keywords?.length) return false;
  const haystack = wordsOf(text);
  if (!haystack) return false;
  return keywords.some((k) => {
    const needle = wordsOf(k);
    return needle.length > 0 && haystack.includes(needle);
  });
}

/** Weekday (0 = Sunday) and minutes since midnight in the time zone. */
export function localClock(now: Date, timeZone: string): { day: number; minutes: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
  } catch {
    return localClock(now, DEFAULT_STORE_TIMEZONE);
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return {
    day: Math.max(0, days.indexOf(get('weekday'))),
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * Inside the hours: the day is one of `days` and the time is within
 * [from, to). When `to` is earlier than `from` the range crosses midnight
 * and the early part belongs to the previous day.
 */
export function insideHours(
  hours: NonNullable<WorkflowWhatsappTriggerDef['hours']>,
  now: Date,
  timeZone: string,
): boolean {
  const { day, minutes } = localClock(now, timeZone);
  const from = toMinutes(hours.from);
  const to = toMinutes(hours.to);
  if (from < to) return hours.days.includes(day) && minutes >= from && minutes < to;
  if (minutes >= from) return hours.days.includes(day);
  return minutes < to && hours.days.includes((day + 6) % 7);
}

/** Every given filter of the trigger holds for this chat (R7, R8). */
export function chatMatches(cfg: WorkflowWhatsappTriggerDef, chat: WhatsappChatFacts): boolean {
  if (chat.is_opt_out && cfg.include_opt_out !== true) return false;
  if (cfg.first_message_only && !chat.is_first_message) return false;
  if (cfg.only_unassigned && chat.assigned_user_id !== null) return false;
  if (
    cfg.assigned_to_user_ids?.length &&
    (chat.assigned_user_id === null || !cfg.assigned_to_user_ids.includes(chat.assigned_user_id))
  ) {
    return false;
  }
  if (cfg.keywords?.length && !hasKeyword(chat.text, cfg.keywords)) return false;
  if (cfg.tags_any?.length && !(chat.tag_ids ?? []).some((t) => cfg.tags_any!.includes(t))) {
    return false;
  }
  if (cfg.tags_all?.length && !cfg.tags_all.every((t) => (chat.tag_ids ?? []).includes(t))) {
    return false;
  }
  if (
    cfg.segments_any?.length &&
    !(chat.segment_ids ?? []).some((s) => cfg.segments_any!.includes(s))
  ) {
    return false;
  }
  if (cfg.hours) {
    const inside = insideHours(cfg.hours, chat.now, chat.time_zone);
    if (cfg.hours.mode === 'inside' ? !inside : inside) return false;
  }
  return true;
}

/**
 * Why the AI keeps quiet in this chat right now, or null (R3, R10). The
 * chat-wide state (paused, handed off, silenced by an end of turn) always
 * wins; then the flow's own rules about people writing and assignment.
 */
export function silenceReason(
  cfg: WorkflowWhatsappTriggerDef,
  chat: Pick<WhatsappChatFacts, 'agent' | 'assigned_user_id' | 'now'>,
): string | null {
  const { agent, now } = chat;
  if (agent.status === 'paused') return 'paused';
  if (agent.status === 'handed_off') return 'handed_off';
  if (agent.silenced_until && agent.silenced_until > now) return 'silenced';
  const silence = cfg.silence ?? {};
  if (silence.when_assigned && chat.assigned_user_id !== null) return 'assigned';
  const mode = silence.after_human_reply ?? 'minutes';
  const human = agent.human_replied_at;
  if (human && mode !== 'off') {
    if (mode === 'until_resumed') {
      if (!agent.resumed_at || human > agent.resumed_at) return 'human_replied';
    } else {
      const minutes =
        silence.after_human_minutes ?? WORKFLOW_WHATSAPP_LIMITS.default_human_silence_minutes;
      if (now.getTime() - human.getTime() < minutes * 60_000) return 'human_replied';
    }
  }
  return null;
}

/** The `whatsapp` block of the flow's WhatsApp trigger (empty = no filters). */
export function whatsappConfigOf(definition: WorkflowDefinitionV1): WorkflowWhatsappTriggerDef | null {
  const trigger = (definition.triggers ?? []).find(
    (t) => t.kind === 'event' && t.event === WHATSAPP_MESSAGE_EVENT,
  );
  if (!trigger || trigger.kind !== 'event') return null;
  return trigger.whatsapp ?? {};
}

/** Owner's order (P4 A): lower priority first, unset last, then the oldest. */
export function byPriority(a: WhatsappTriggerCandidate, b: WhatsappTriggerCandidate): number {
  const pa = a.trigger_priority ?? Number.MAX_SAFE_INTEGER;
  const pb = b.trigger_priority ?? Number.MAX_SAFE_INTEGER;
  if (pa !== pb) return pa - pb;
  return a.id - b.id;
}

/**
 * P4 A: of the flows whose filters hold, only the first by the owner's order
 * acts. A silence keyword of that flow pauses the chat; its silence rules
 * keep every flow quiet (the AI does not talk over a person).
 */
export function decide(
  candidates: WhatsappTriggerCandidate[],
  chat: WhatsappChatFacts,
): WhatsappTriggerDecision {
  const ordered = [...candidates].sort(byPriority);
  for (const candidate of ordered) {
    const cfg = whatsappConfigOf(candidate.definition);
    if (!cfg || !chatMatches(cfg, chat)) continue;
    if (
      chat.agent.status === 'active' &&
      hasKeyword(chat.text, cfg.silence?.keywords)
    ) {
      return { kind: 'pause', reason: 'keyword', definition_id: candidate.id };
    }
    const quiet = silenceReason(cfg, chat);
    if (quiet) return { kind: 'skip', reason: quiet };
    return {
      kind: 'start',
      definition_id: candidate.id,
      debounce_seconds: cfg.debounce_seconds ?? 0,
      silence: cfg.silence ?? {},
    };
  }
  return { kind: 'skip', reason: 'no_flow_matches' };
}

/** Context of the `whatsapp.message_received` event (see the event catalog). */
export interface WhatsappEventContext {
  message_id?: unknown;
  conversation_id?: unknown;
  customer_id?: unknown;
  text?: unknown;
  is_first_message?: unknown;
  is_opt_out?: unknown;
}

const positive = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * QUI-1215 · «Mensaje de WhatsApp recibido» with chat filters, the owner's
 * priority between flows and «cuándo calla la IA». Used by the trigger
 * fan-out (which flow starts a turn) and again right before the turn starts
 * (a person may have paused the AI, or a newer message arrived during the
 * debounce wait). Runs in the dispatcher under the store of the event.
 */
@Injectable()
export class WorkflowWhatsappTriggerService {
  private readonly logger = new Logger(WorkflowWhatsappTriggerService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly agentState: CrmAgentStateService,
    @Optional() private readonly segments?: CrmSegmentMembersService,
  ) {}

  /** Picks at most one flow for the message (or pauses the chat by keyword). */
  async select(
    storeId: number,
    context: WhatsappEventContext,
    candidates: WhatsappTriggerCandidate[],
  ): Promise<WhatsappTriggerDecision> {
    const conversationId = positive(context.conversation_id);
    if (!conversationId) return { kind: 'skip', reason: 'no_conversation' };
    const chat = await this.facts(storeId, conversationId, context, candidates);
    if (!chat) return { kind: 'skip', reason: 'conversation_not_found' };
    const decision = decide(candidates, chat);
    if (decision.kind === 'pause') {
      await this.agentState.pause(storeId, conversationId, { reason: 'keyword' });
      this.logger.log(`AI paused by keyword in conversation ${conversationId}`);
    }
    return decision;
  }

  /**
   * Right before the turn starts: the chat still lets the AI talk under the
   * chosen flow's silence rules (a person may have written, paused or taken
   * the chat during the debounce wait) and, with a debounce, this is still
   * the customer's latest message (an earlier message of a quick burst
   * yields to the last one).
   */
  async stillDue(
    storeId: number,
    context: WhatsappEventContext,
    debounced: boolean,
    silence: WhatsappSilenceRules = {},
  ): Promise<{ due: boolean; reason?: string }> {
    const conversationId = positive(context.conversation_id);
    const messageId = positive(context.message_id);
    if (!conversationId || !messageId) return { due: false, reason: 'no_conversation' };
    const db = this.prisma.withoutScope();
    const conversation = await db.crm_conversations.findFirst({
      where: { id: conversationId, store_id: storeId },
      select: { id: true, assigned_user_id: true },
    });
    if (!conversation) return { due: false, reason: 'conversation_not_found' };
    const agent = await this.agentState.get(storeId, conversationId);
    const quiet = silenceReason(
      { silence },
      { agent, assigned_user_id: conversation.assigned_user_id ?? null, now: new Date() },
    );
    if (quiet) return { due: false, reason: quiet };
    if (debounced) {
      const newer = await db.crm_messages.findFirst({
        where: {
          store_id: storeId,
          conversation_id: conversationId,
          direction: 'inbound',
          id: { gt: messageId },
        },
        select: { id: true },
      });
      // Yield only to a newer message that started a turn of its own; one
      // that matched no flow (keywords, first message only…) would otherwise
      // leave the whole burst unanswered (review r2 H4).
      if (newer && (await this.newerTurnStarted(storeId, conversationId, messageId))) {
        return { due: false, reason: 'newer_message' };
      }
    }
    return { due: true };
  }

  /**
   * The latest start of a WhatsApp turn queued for the chat comes from a
   * message newer than `messageId`. Outbox rows are inserted in arrival
   * order, so the newest row of the chat is the one to compare.
   */
  private async newerTurnStarted(
    storeId: number,
    conversationId: number,
    messageId: number,
  ): Promise<boolean> {
    const latest: { payload: unknown } | null = await this.prisma
      .withoutScope()
      .workflow_outbox.findFirst({
        where: {
          store_id: storeId,
          kind: START_INSTANCE_KIND,
          payload: { path: ['event_context', 'conversation_id'], equals: conversationId },
        },
        orderBy: { id: 'desc' },
        select: { payload: true },
      });
    const context = (latest?.payload as { event_context?: WhatsappEventContext } | null)?.event_context;
    const latestMessage = positive(context?.message_id);
    return latestMessage !== null && latestMessage > messageId;
  }

  private async facts(
    storeId: number,
    conversationId: number,
    context: WhatsappEventContext,
    candidates: WhatsappTriggerCandidate[],
  ): Promise<WhatsappChatFacts | null> {
    const db = this.prisma.withoutScope();
    const conversation = await db.crm_conversations.findFirst({
      where: { id: conversationId, store_id: storeId },
      select: { id: true, customer_id: true, assigned_user_id: true },
    });
    if (!conversation) return null;
    const configs = candidates.map((c) => whatsappConfigOf(c.definition) ?? {});
    const needsTags = configs.some((c) => c.tags_any?.length || c.tags_all?.length);
    const needsSegments = configs.some((c) => c.segments_any?.length);
    const needsHours = configs.some((c) => !!c.hours);
    let tagIds: number[] | null = null;
    let segmentIds: number[] | null = null;
    if (conversation.customer_id && (needsTags || needsSegments)) {
      if (needsSegments && this.segments) {
        const [m] = await this.segments.membershipsOf([conversation.customer_id]);
        tagIds = (m?.tags ?? []).map((t) => t.id);
        segmentIds = (m?.segments ?? []).map((s) => s.id);
      } else {
        const rows: Array<{ tag_id: number }> = await db.crm_customer_tags.findMany({
          where: { store_id: storeId, customer_id: conversation.customer_id },
          select: { tag_id: true },
        });
        tagIds = rows.map((r) => r.tag_id);
      }
    }
    let timeZone = DEFAULT_STORE_TIMEZONE;
    if (needsHours) {
      const store = await db.stores.findFirst({
        where: { id: storeId },
        select: { timezone: true },
      });
      timeZone = store?.timezone || DEFAULT_STORE_TIMEZONE;
    }
    return {
      text: typeof context.text === 'string' ? context.text : '',
      is_first_message: context.is_first_message === true,
      is_opt_out: context.is_opt_out === true,
      assigned_user_id: conversation.assigned_user_id ?? null,
      tag_ids: tagIds,
      segment_ids: segmentIds,
      agent: await this.agentState.get(storeId, conversationId),
      now: new Date(),
      time_zone: timeZone,
    };
  }
}
