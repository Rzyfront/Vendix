import { Injectable, Logger, Optional } from '@nestjs/common';
import { WorkflowAssigneeDef } from '@common/workflows/contract';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  CRM_AI_ORIGIN_KEY,
  CrmConversationsService,
} from '../../../customers/crm/conversations/crm-conversations.service';
import { CrmAgentStateService } from '../../../customers/crm/agent/crm-agent-state.service';
import { WorkflowAiService, WORKFLOW_WA_AGENT_APP_KEY } from '../../ai/workflow-ai.service';
import { NOT_TOLD_NOTE } from '../workflow-agent-closing.logic';
import { WorkflowAssignmentService } from '../workflow-assignment.service';
import { NotificationsService } from '../../../notifications/notifications.service';
import { activeStoreStaffUserWhere } from '../../../customers/crm/shared/crm-access';
import { CRM_INBOX_READ_PERMISSION } from '../../../customers/crm/conversations/crm-inbox-viewer';
import { conversationOfInstance } from '../../inbound/workflow-whatsapp-conversation';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  actionInputs,
  must,
} from './workflow-action.types';

/** Messages of the chat the summary reads (newest last). */
const SUMMARY_MESSAGES = 30;
const MAX_SUMMARY = 4000;
const DEFAULT_SILENCE_MINUTES = 60;
/** Inbox route of the web admin; `?c=` opens the chat. */
const INBOX_URL = '/admin/customers/inbox';

/**
 * QUI-1215 · WhatsApp nodes of the agent (also AI tools of the catalog):
 * «Pasar el chat a una persona» and «Terminar el turno de la IA». Both act on
 * the chat that started the request (never one named in the inputs) and run
 * as the flow's publisher through the inbox service, so the inbox rules
 * (active staff, 24-hour window) apply.
 */
@Injectable()
export class WorkflowWhatsappAgentActions implements WorkflowActionGroup {
  private readonly logger = new Logger(WorkflowWhatsappAgentActions.name);
  readonly handlers: WorkflowActionHandlerMap;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly conversations: CrmConversationsService,
    private readonly agentState: CrmAgentStateService,
    private readonly assignment: WorkflowAssignmentService,
    private readonly ai: WorkflowAiService,
    // Optional so the specs that wire the actions by hand keep working.
    @Optional() private readonly notifications?: NotificationsService,
  ) {
    this.handlers = {
      'vendix.whatsapp.reply_template': (ctx) => this.replyTemplate(ctx),
      'vendix.whatsapp.handoff': (ctx) => this.handoff(ctx),
      'vendix.whatsapp.end_turn': (ctx) => this.endTurn(ctx),
    };
  }

  /**
   * Stops the AI in the chat first (so a failure later never leaves it
   * talking over a person), then assigns the chat (user, role or group: the
   * active member with the fewest open chats), leaves the summary as an
   * internal note and tells the assignee. The notice to the customer (only
   * inside the 24-hour window) and the assignee's notification are best
   * effort. A repeated run on a chat already handed off by this request
   * does nothing.
   */
  private async handoff(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const { instance } = ctx;
    const conversationId = await this.conversationOf(ctx);
    const i = actionInputs('vendix.whatsapp.handoff', ctx.map);
    const current = await this.agentState.get(instance.store_id, conversationId);
    if (current.status === 'handed_off' && current.last_instance_id === instance.id) {
      return { record_id: conversationId };
    }

    const to = ctx.map.to as WorkflowAssigneeDef | undefined;
    const assignee = to && typeof to === 'object' ? await this.pickAssignee(ctx, to) : null;
    const mode = i.enum<'auto' | 'none'>('summary_mode') ?? 'auto';
    let summary = mode === 'none' ? null : (i.text('summary', MAX_SUMMARY) ?? null);
    if (mode === 'auto' && !summary) summary = await this.summarize(ctx, conversationId);
    const notice = i.text('customer_message', 1000);

    await this.agentState.handOff(instance.store_id, conversationId, {
      summary,
      toUserId: assignee,
    });
    await this.agentState.recordTurn(instance.store_id, conversationId, {
      definitionId: instance.definition_id,
      instanceId: instance.id,
    });
    await ctx.asPublisher(async () => {
      if (assignee !== null) {
        await this.conversations.assignAsSystem(conversationId, assignee, ctx.actingUserId);
      }
      const who = assignee !== null ? `a ${await this.personName(assignee)}` : 'al equipo';
      await this.conversations.addSystemNote(
        conversationId,
        summary
          ? `La IA pasó el chat ${who}. Resumen:\n${summary}`
          : `La IA pasó el chat ${who}.`,
      );
      if (notice) {
        const sent = await this.conversations
          .sendAutomatic(conversationId, notice, { origin_name: instance.title })
          .catch((e: Error) => {
            this.logger.warn(
              `Hand-off notice to the customer of conversation ${conversationId} not sent: ${e?.message}`,
            );
            return null;
          });
        // QUI-1547: the 24 hours are over or it failed: the person must know it.
        if (sent === null) {
          await this.conversations
            .addSystemNote(conversationId, NOT_TOLD_NOTE)
            .catch((e: Error) => this.logger.warn(`Note of conversation ${conversationId} failed: ${e?.message}`));
        }
      }
    });
    if (assignee !== null) await this.notifyAssignee(instance.store_id, assignee, conversationId, instance.title);
    return { record_id: conversationId };
  }

  /** The person who receives the chat learns it in the bell (best effort). */
  private async notifyAssignee(
    storeId: number,
    userId: number,
    conversationId: number,
    flowTitle: string | null | undefined,
  ): Promise<void> {
    if (!this.notifications) return;
    try {
      await this.notifications.sendToUser(
        storeId,
        userId,
        'workflow_task',
        'Te pasaron un chat de WhatsApp',
        flowTitle
          ? `La IA del flujo «${flowTitle}» te pasó un chat. Abre el buzón para continuar la conversación.`
          : 'La IA de un flujo te pasó un chat. Abre el buzón para continuar la conversación.',
        {
          kind: 'workflow_whatsapp_handoff',
          conversation_id: conversationId,
          url: `${INBOX_URL}?c=${conversationId}`,
        },
      );
    } catch (e) {
      this.logger.warn(`Hand-off notification of conversation ${conversationId} failed: ${(e as Error)?.message}`);
    }
  }

  /**
   * QUI-1547 · The answer of the AI is an approved template. «Responder con
   * IA» already checked the chat and counted the reply; here the template is
   * checked again and queued. `record_id` is the message.
   */
  private async replyTemplate(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const conversationId = await this.conversationOf(ctx);
    const i = actionInputs('vendix.whatsapp.reply_template', ctx.map);
    const name = must(i.text('template', 120), 'template');
    const language = must(i.text('language', 10), 'language');
    const values = ctx.map.values;
    const parameters =
      values && typeof values === 'object' && !Array.isArray(values)
        ? Object.entries(values as Record<string, unknown>).map(([key, value]) => ({ key, value: String(value) }))
        : [];
    const flow = await this.prisma.withoutScope().workflow_definitions.findFirst({
      where: { id: ctx.instance.definition_id, store_id: ctx.instance.store_id },
      select: { name: true },
    });
    const messageId = await ctx.asPublisher(() =>
      this.conversations.sendAutomaticTemplate(
        conversationId,
        { name, language, parameters },
        { origin_key: CRM_AI_ORIGIN_KEY, origin_name: flow?.name ?? ctx.instance.title },
      ),
    );
    if (!messageId) throw new Error('La plantilla no se pudo enviar en este chat.');
    return { record_id: messageId };
  }

  /** Ends the AI turn: wait for the next message, keep quiet N minutes, or until resumed. */
  private async endTurn(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const { instance } = ctx;
    const conversationId = await this.conversationOf(ctx);
    const i = actionInputs('vendix.whatsapp.end_turn', ctx.map);
    const mode =
      i.enum<'wait_next' | 'silence_minutes' | 'until_resumed'>('mode') ?? 'wait_next';
    if (mode === 'silence_minutes') {
      const minutes = Math.min(10080, i.int('minutes') ?? DEFAULT_SILENCE_MINUTES);
      await this.agentState.silence(
        instance.store_id,
        conversationId,
        new Date(Date.now() + minutes * 60_000),
      );
    } else if (mode === 'until_resumed') {
      await this.agentState.pause(instance.store_id, conversationId, { reason: 'end_turn' });
    }
    await this.agentState.recordTurn(instance.store_id, conversationId, {
      definitionId: instance.definition_id,
      instanceId: instance.id,
    });
    return { record_id: conversationId };
  }

  private async conversationOf(ctx: WorkflowActionContext): Promise<number> {
    const id = await conversationOfInstance(
      this.prisma.withoutScope() as never,
      ctx.instance.store_id,
      ctx.instance.id,
    );
    if (!id) {
      throw new WorkflowActionInputError(
        'Esta solicitud no empezó por un mensaje de WhatsApp: no hay chat que pasar ni turno que terminar.',
      );
    }
    return id;
  }

  /**
   * One person who can open the inbox: a user as is; a role or group, its
   * member with the fewest open chats. Candidates without
   * `store:crm_inbox:read` (or no longer active in the store) are skipped
   * first, since the inbox would refuse them; with none left the chat stays
   * for the team (review r2 H1).
   */
  private async pickAssignee(
    ctx: WorkflowActionContext,
    def: WorkflowAssigneeDef,
  ): Promise<number | null> {
    const resolved = await this.assignment.resolveUserIds(
      this.prisma,
      { title: '', message: '', def },
      ctx.instance,
    );
    if (resolved.length === 0) return null;
    const db = this.prisma.withoutScope();
    const staff: Array<{ user_id: number }> = await db.store_users.findMany({
      where: {
        store_id: ctx.instance.store_id,
        user_id: { in: resolved },
        user: activeStoreStaffUserWhere(CRM_INBOX_READ_PERMISSION),
      },
      select: { user_id: true },
    });
    const allowed = new Set(staff.map((r) => r.user_id));
    const ids = resolved.filter((id) => allowed.has(id));
    if (ids.length < resolved.length) {
      this.logger.warn(
        `Hand-off of request ${ctx.instance.id}: ${resolved.length - ids.length} candidate(s) without inbox access skipped`,
      );
    }
    if (ids.length <= 1) return ids[0] ?? null;
    let best: { id: number; load: number } | null = null;
    for (const id of ids) {
      const load = await db.crm_conversations.count({
        where: {
          store_id: ctx.instance.store_id,
          assigned_user_id: id,
          status: { not: 'closed' },
        },
      });
      if (!best || load < best.load) best = { id, load };
    }
    return best?.id ?? null;
  }

  private async personName(userId: number): Promise<string> {
    const user = await this.prisma.withoutScope().users.findFirst({
      where: { id: userId },
      select: { first_name: true, last_name: true },
    });
    const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
    return name || 'una persona del equipo';
  }

  /**
   * Summary of the chat for the person who receives it: one metered AI call
   * (store tokens, purpose `wa_agent`). Without tokens or on failure the
   * hand-off still happens, without a summary.
   */
  private async summarize(ctx: WorkflowActionContext, conversationId: number): Promise<string | null> {
    const rows: Array<{ direction: string; body: string | null }> = await this.prisma
      .withoutScope()
      .crm_messages.findMany({
        where: {
          store_id: ctx.instance.store_id,
          conversation_id: conversationId,
          channel: 'whatsapp',
          body: { not: null },
        },
        orderBy: { id: 'desc' },
        take: SUMMARY_MESSAGES,
        select: { direction: true, body: true },
      });
    if (rows.length === 0) return null;
    const transcript = rows
      .reverse()
      .map((r) => `${r.direction === 'inbound' ? 'Cliente' : 'Tienda'}: ${r.body}`)
      .join('\n');
    const result = await this.ai.run({
      appKey: WORKFLOW_WA_AGENT_APP_KEY,
      purpose: 'wa_agent',
      definitionId: ctx.instance.definition_id,
      instanceId: ctx.instance.id,
      messages: [
        {
          role: 'user',
          content: `Tarea: resume esta conversación para la persona del equipo que la recibe.\n\nConversación:\n${transcript}`,
        },
      ],
    });
    if (result.status !== 'success') {
      this.logger.warn(`Hand-off summary of conversation ${conversationId} skipped: ${result.status}`);
      return null;
    }
    return result.content.trim().slice(0, MAX_SUMMARY) || null;
  }
}
