import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { CrmInboxEventsService } from '../../../../../messaging/events/crm-inbox-events.service';

/** QUI-1215: what the AI of the flows does in one chat. */
export const CRM_AGENT_STATUSES = ['active', 'paused', 'handed_off'] as const;
export type CrmAgentStatus = (typeof CRM_AGENT_STATUSES)[number];

/** Why the AI stopped answering in a chat. */
export type CrmAgentPauseReason = 'manual' | 'keyword' | 'end_turn' | 'handoff';

/** State of the AI in a chat as the inbox and the trigger read it. */
export interface CrmAgentStateView {
  conversation_id: number;
  status: CrmAgentStatus;
  pause_reason: CrmAgentPauseReason | null;
  paused_by_user_id: number | null;
  paused_at: Date | null;
  silenced_until: Date | null;
  human_replied_at: Date | null;
  resumed_at: Date | null;
  replies_count: number;
  replies_cap: number | null;
  definition_id: number | null;
  last_instance_id: number | null;
  handoff_summary: string | null;
  handoff_to_user_id: number | null;
  handed_off_at: Date | null;
}

/** Result of reserving one reply of the AI against the conversation cap. */
export interface CrmAgentReplyClaim {
  claimed: boolean;
  replies_count: number;
  replies_cap: number;
}

/** Upper bound of the per-conversation reply cap a node may set. */
export const CRM_AGENT_MAX_REPLIES_CAP = 500;
const MAX_SUMMARY = 4000;

type StateRow = CrmAgentStateView & { id: number; store_id: number; row_version: number };

const isStatus = (v: unknown): v is CrmAgentStatus =>
  (CRM_AGENT_STATUSES as readonly unknown[]).includes(v);

/**
 * QUI-1215 B (P1 A): a WhatsApp turn finishes in seconds while its «pide
 * permiso» call waits for a person, so the requests that already completed
 * keep their pending calls visible (and decidable) in the inbox this long.
 * Single source for the inbox count and the inbox approvals endpoint.
 */
export const PENDING_COMPLETED_DAYS = 7;

/**
 * Open AI tool calls of these chats, one row per call (QUI-1225 ledger in the
 * request timeline: `ai_tool_call_pending` closed by `ai_tool_called` /
 * `ai_tool_call_rejected` with the same `call_key`), for active requests or
 * requests completed in the last `PENDING_COMPLETED_DAYS`, whose `started`
 * event carries the chat. Every table is filtered by the store.
 *
 * Starts from the pending calls, never from the store's whole history
 * (review r2 H3 of QUI-1225, review r1 H5 of QUI-1215): the ones of the
 * store's ACTIVE requests (index `(store_id, status, …)` then
 * `(instance_id, seq)`) plus the ones asked in the last days (index
 * `(store_id, occurred_at)`). A busy chat keeps every open call, however many
 * messages (requests) it had. The CTEs are materialized to keep that order.
 */
export function openPendingCallsSql(storeId: number, conversationIds: number[]): Prisma.Sql {
  const keys = conversationIds.map(String);
  return Prisma.sql`
    WITH asked AS MATERIALIZED (
      SELECT p.instance_id, p.payload->>'call_key' AS call_key
      FROM workflow_instances i
      JOIN workflow_instance_events p
        ON p.instance_id = i.id AND p.store_id = ${storeId} AND p.type = 'ai_tool_call_pending'
      WHERE i.store_id = ${storeId} AND i.status = 'active'
      UNION
      SELECT r.instance_id, r.payload->>'call_key' AS call_key
      FROM workflow_instance_events r
      WHERE r.store_id = ${storeId}
        AND r.type = 'ai_tool_call_pending'
        AND r.occurred_at > NOW() - (${PENDING_COMPLETED_DAYS} * INTERVAL '1 day')
    ),
    open_calls AS MATERIALIZED (
      SELECT a.instance_id, a.call_key
      FROM asked a
      JOIN workflow_instances i
        ON i.id = a.instance_id
       AND i.store_id = ${storeId}
       AND (
         i.status = 'active'
         OR (
           i.status = 'completed'
           AND i.completed_at > NOW() - (${PENDING_COMPLETED_DAYS} * INTERVAL '1 day')
         )
       )
      WHERE NOT EXISTS (
        SELECT 1 FROM workflow_instance_events c
        WHERE c.instance_id = a.instance_id
          AND c.store_id = ${storeId}
          AND c.type IN ('ai_tool_called', 'ai_tool_call_rejected')
          AND c.payload->>'call_key' = a.call_key
      )
    )
    SELECT (s.payload->>'conversation_id')::int AS conversation_id, o.instance_id, o.call_key
    FROM open_calls o
    JOIN workflow_instance_events s
      ON s.instance_id = o.instance_id AND s.store_id = ${storeId} AND s.type = 'started'
    WHERE s.payload->>'conversation_id' = ANY(${keys}::text[])`;
}

/** Open AI tool calls per chat: `(conversation_id, pending)`. */
export function pendingActionsSql(storeId: number, conversationIds: number[]): Prisma.Sql {
  return Prisma.sql`
    SELECT oc.conversation_id, COUNT(*)::int AS pending
    FROM (${openPendingCallsSql(storeId, conversationIds)}) oc
    GROUP BY 1`;
}

/** A chat without a row is an active chat that the AI never touched. */
export function defaultAgentState(conversationId: number): CrmAgentStateView {
  return {
    conversation_id: conversationId,
    status: 'active',
    pause_reason: null,
    paused_by_user_id: null,
    paused_at: null,
    silenced_until: null,
    human_replied_at: null,
    resumed_at: null,
    replies_count: 0,
    replies_cap: null,
    definition_id: null,
    last_instance_id: null,
    handoff_summary: null,
    handoff_to_user_id: null,
    handed_off_at: null,
  };
}

/** The AI of a flow attended the chat or someone stopped it there. */
export function agentPresent(state: CrmAgentStateView): boolean {
  return state.definition_id !== null || state.status !== 'active';
}

function toView(row: StateRow): CrmAgentStateView {
  return {
    conversation_id: row.conversation_id,
    status: isStatus(row.status) ? row.status : 'active',
    pause_reason: (row.pause_reason as CrmAgentPauseReason | null) ?? null,
    paused_by_user_id: row.paused_by_user_id ?? null,
    paused_at: row.paused_at ?? null,
    silenced_until: row.silenced_until ?? null,
    human_replied_at: row.human_replied_at ?? null,
    resumed_at: row.resumed_at ?? null,
    replies_count: row.replies_count ?? 0,
    replies_cap: row.replies_cap ?? null,
    definition_id: row.definition_id ?? null,
    last_instance_id: row.last_instance_id ?? null,
    handoff_summary: row.handoff_summary ?? null,
    handoff_to_user_id: row.handoff_to_user_id ?? null,
    handed_off_at: row.handed_off_at ?? null,
  };
}

/**
 * QUI-1215 · State of the AI of the flows per chat (`crm_conversation_agent_state`).
 *
 * Every write is a single conditional `UPDATE` on the conversation's row
 * (created on first use), so two turns, a person pausing during a turn or a
 * Meta re-delivery never leave it half written: the reply cap is reserved
 * with `replies_count < cap` in the `WHERE`, so one free slot is taken once.
 * Reads and writes always carry the store id (the worker runs without a
 * request scope). Each change publishes a `crm.conversation` event so the
 * inbox refreshes the chat (ids only, best effort).
 */
@Injectable()
export class CrmAgentStateService {
  private readonly logger = new Logger(CrmAgentStateService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly events: CrmInboxEventsService,
  ) {}

  private get db() {
    return this.prisma.withoutScope();
  }

  async get(storeId: number, conversationId: number): Promise<CrmAgentStateView> {
    const row = (await this.db.crm_conversation_agent_state.findFirst({
      where: { store_id: storeId, conversation_id: conversationId },
    })) as StateRow | null;
    return row ? toView(row) : defaultAgentState(conversationId);
  }

  /**
   * States of the chats of one store where the AI of a flow is present: a
   * flow attended it (`definition_id`) or it is stopped (paused, handed off).
   * A chat without a row, or whose row only records a person writing, is
   * absent: no flow answers there, so the inbox shows no AI chip nor «Pausar
   * IA» (review r2 H1). Same rule as the «Atención de la IA» filter.
   */
  async getMany(
    storeId: number,
    conversationIds: number[],
  ): Promise<Map<number, CrmAgentStateView>> {
    const out = new Map<number, CrmAgentStateView>();
    if (conversationIds.length === 0) return out;
    const rows = (await this.db.crm_conversation_agent_state.findMany({
      where: { store_id: storeId, conversation_id: { in: conversationIds } },
    })) as StateRow[];
    for (const r of rows) {
      const view = toView(r);
      if (agentPresent(view)) out.set(r.conversation_id, view);
    }
    return out;
  }

  /**
   * QUI-1215 (P1 A) · Tool calls of the flows' AI waiting for a person, per
   * chat: pending entries of the active requests a message of the chat
   * started, without a later approval or rejection. One grouped query for
   * the whole inbox page; chats without any are absent (0).
   */
  async pendingActionsCount(
    storeId: number,
    conversationIds: number[],
  ): Promise<Map<number, number>> {
    const ids = [...new Set(conversationIds)].filter((id) => Number.isInteger(id) && id > 0);
    const out = new Map<number, number>();
    if (ids.length === 0) return out;
    const rows = await this.db.$queryRaw<Array<{ conversation_id: number; pending: number }>>(
      pendingActionsSql(storeId, ids),
    );
    for (const r of rows) {
      const count = Number(r.pending);
      if (count > 0) out.set(Number(r.conversation_id), count);
    }
    return out;
  }

  /**
   * Tells the inbox that the pending tool calls of a chat changed (one was
   * asked, approved or rejected), with the new count. Best effort.
   */
  async publishPendingChanged(storeId: number, conversationId: number): Promise<void> {
    try {
      const conversation = await this.db.crm_conversations.findFirst({
        where: { id: conversationId, store_id: storeId },
        select: { assigned_user_id: true, status: true },
      });
      if (!conversation) return;
      const counts = await this.pendingActionsCount(storeId, [conversationId]);
      await this.events.publish({
        type: 'crm.conversation',
        store_id: storeId,
        conversation_id: conversationId,
        assigned_user_id: conversation.assigned_user_id ?? null,
        status: conversation.status,
        pending_actions: counts.get(conversationId) ?? 0,
      });
    } catch (e) {
      this.logger.warn(
        `Pending actions signal of conversation ${conversationId} failed: ${(e as Error)?.message}`,
      );
    }
  }

  /**
   * Reserves one reply of the AI (Rafael R6/P3 A): only while the chat is
   * active and below `cap`. Atomic: concurrent claims for the last slot give
   * it to one of them.
   */
  async claimReply(
    storeId: number,
    conversationId: number,
    cap: number,
  ): Promise<CrmAgentReplyClaim> {
    const limit = Math.max(1, Math.min(CRM_AGENT_MAX_REPLIES_CAP, Math.floor(cap)));
    await this.ensure(storeId, conversationId);
    const { count } = await this.db.crm_conversation_agent_state.updateMany({
      where: {
        store_id: storeId,
        conversation_id: conversationId,
        status: 'active',
        replies_count: { lt: limit },
      },
      data: { replies_count: { increment: 1 }, replies_cap: limit, row_version: { increment: 1 } },
    });
    const state = await this.get(storeId, conversationId);
    return { claimed: count === 1, replies_count: state.replies_count, replies_cap: limit };
  }

  /**
   * Gives back a reply claimed for a message that never left (the window
   * closed or the send failed): the cap only counts what reached the
   * customer (review r1 H9). Never below zero.
   */
  async releaseReply(storeId: number, conversationId: number): Promise<void> {
    await this.db.crm_conversation_agent_state.updateMany({
      where: { store_id: storeId, conversation_id: conversationId, replies_count: { gt: 0 } },
      data: { replies_count: { decrement: 1 }, row_version: { increment: 1 } },
    });
  }

  /** Counts a reply a person approved: it already left, whatever the cap says. */
  async countReply(storeId: number, conversationId: number, cap?: number): Promise<void> {
    await this.ensure(storeId, conversationId);
    const limit = cap !== undefined ? Math.max(1, Math.min(CRM_AGENT_MAX_REPLIES_CAP, Math.floor(cap))) : undefined;
    await this.db.crm_conversation_agent_state.updateMany({
      where: { store_id: storeId, conversation_id: conversationId },
      data: {
        replies_count: { increment: 1 },
        ...(limit !== undefined ? { replies_cap: limit } : {}),
        row_version: { increment: 1 },
      },
    });
  }

  /** A person (or a keyword of the customer) stops the AI in the chat. */
  async pause(
    storeId: number,
    conversationId: number,
    input: { reason: CrmAgentPauseReason; userId?: number | null },
  ): Promise<CrmAgentStateView> {
    await this.ensure(storeId, conversationId);
    await this.write(storeId, conversationId, {
      status: 'paused',
      pause_reason: input.reason,
      paused_by_user_id: input.userId ?? null,
      paused_at: new Date(),
    });
    return this.changed(storeId, conversationId);
  }

  /**
   * A person resumes the AI: the chat is active again, without silence, and
   * its reply counter starts over (P3 A). The last hand-off summary stays.
   */
  async resume(storeId: number, conversationId: number, userId: number): Promise<CrmAgentStateView> {
    await this.ensure(storeId, conversationId);
    await this.write(storeId, conversationId, {
      status: 'active',
      pause_reason: null,
      paused_by_user_id: null,
      paused_at: null,
      silenced_until: null,
      replies_count: 0,
      resumed_at: new Date(),
    });
    this.logger.log(`AI resumed in conversation ${conversationId} by user ${userId}`);
    return this.changed(storeId, conversationId);
  }

  /** End of turn with minutes: the AI keeps quiet until `until`. */
  async silence(storeId: number, conversationId: number, until: Date): Promise<CrmAgentStateView> {
    await this.ensure(storeId, conversationId);
    await this.write(storeId, conversationId, { silenced_until: until });
    return this.changed(storeId, conversationId);
  }

  /** The chat goes to a person: the AI stops until someone resumes it. */
  async handOff(
    storeId: number,
    conversationId: number,
    input: { summary: string | null; toUserId: number | null },
  ): Promise<CrmAgentStateView> {
    await this.ensure(storeId, conversationId);
    await this.write(storeId, conversationId, {
      status: 'handed_off',
      pause_reason: 'handoff',
      paused_by_user_id: null,
      paused_at: new Date(),
      handoff_summary: input.summary ? input.summary.slice(0, MAX_SUMMARY) : null,
      handoff_to_user_id: input.toUserId,
      handed_off_at: new Date(),
    });
    return this.changed(storeId, conversationId);
  }

  /**
   * A person of the store wrote in the chat (drives «cuándo calla»). Only moves
   * forward: an answer reported late never shortens a later silence.
   */
  async humanReplied(storeId: number, conversationId: number, at = new Date()): Promise<void> {
    await this.ensure(storeId, conversationId);
    await this.db.crm_conversation_agent_state.updateMany({
      where: {
        store_id: storeId,
        conversation_id: conversationId,
        OR: [{ human_replied_at: null }, { human_replied_at: { lt: at } }],
      },
      data: { human_replied_at: at, row_version: { increment: 1 } },
    });
  }

  /**
   * The chat was closed (P3 A): the reply counter starts over and a chat that
   * went to a person is the AI's again when the customer writes later. A
   * manual pause stays.
   */
  async resetOnClose(storeId: number, conversationId: number): Promise<void> {
    const existing = await this.db.crm_conversation_agent_state.findFirst({
      where: { store_id: storeId, conversation_id: conversationId },
      select: { id: true },
    });
    if (!existing) return;
    await this.write(storeId, conversationId, { replies_count: 0, silenced_until: null });
    await this.db.crm_conversation_agent_state.updateMany({
      where: { store_id: storeId, conversation_id: conversationId, status: 'handed_off' },
      data: {
        status: 'active',
        pause_reason: null,
        paused_at: null,
        row_version: { increment: 1 },
      },
    });
  }

  /** The flow that is attending the chat (shown by the inbox). */
  async recordTurn(
    storeId: number,
    conversationId: number,
    input: { definitionId: number; instanceId?: number | null },
  ): Promise<void> {
    await this.ensure(storeId, conversationId);
    await this.write(storeId, conversationId, {
      definition_id: input.definitionId,
      ...(input.instanceId ? { last_instance_id: input.instanceId } : {}),
    });
  }

  /** Creates the row of the chat once; a concurrent create is fine. */
  private async ensure(storeId: number, conversationId: number): Promise<void> {
    const found = await this.db.crm_conversation_agent_state.findFirst({
      where: { store_id: storeId, conversation_id: conversationId },
      select: { id: true },
    });
    if (found) return;
    const conversation = await this.db.crm_conversations.findFirst({
      where: { id: conversationId, store_id: storeId },
      select: { id: true },
    });
    if (!conversation) throw new Error(`Conversation ${conversationId} not found in store ${storeId}`);
    try {
      await this.db.crm_conversation_agent_state.create({
        data: { store_id: storeId, conversation_id: conversationId },
      });
    } catch (e) {
      if ((e as { code?: string })?.code !== 'P2002') throw e;
    }
  }

  private async write(
    storeId: number,
    conversationId: number,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.db.crm_conversation_agent_state.updateMany({
      where: { store_id: storeId, conversation_id: conversationId },
      data: { ...data, row_version: { increment: 1 } },
    });
  }

  private async changed(storeId: number, conversationId: number): Promise<CrmAgentStateView> {
    const state = await this.get(storeId, conversationId);
    const conversation = await this.db.crm_conversations.findFirst({
      where: { id: conversationId, store_id: storeId },
      select: { assigned_user_id: true, status: true },
    });
    await this.events.publish({
      type: 'crm.conversation',
      store_id: storeId,
      conversation_id: conversationId,
      assigned_user_id: conversation?.assigned_user_id ?? null,
      status: conversation?.status,
    });
    return state;
  }
}
