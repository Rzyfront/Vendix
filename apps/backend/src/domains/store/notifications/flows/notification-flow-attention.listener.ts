import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { NotificationsService } from '../notifications.service';
import {
  findCustomerFlowByTemplateScope,
  getNotificationFlow,
} from './notification-flow-catalog';
import { NotificationFlowPolicyService } from './notification-flow-policy.service';
import {
  NOTIFICATION_FLOW_WHATSAPP_DEGRADED,
  NOTIFICATION_FLOW_WHATSAPP_RESTORED,
  type NotificationFlowAttentionReason,
  type NotificationFlowWhatsappDegradedEvent,
  type NotificationFlowWhatsappRestoredEvent,
} from './notification-flow-attention.events';

/** Screen where the store reviews its flows, open on «Notificaciones a clientes» (WhatsApp). */
export const NOTIFICATION_FLOWS_ROUTE = '/admin/settings/general/notificaciones?seccion=clientes';

/** Flow names listed in the notice before summarizing the rest. */
const NAMES_IN_NOTICE = 3;

const REASON_TEXT: Record<NotificationFlowAttentionReason, string> = {
  whatsapp_disconnected: 'El WhatsApp de la tienda se desconectó',
  template_not_approved: 'Una plantilla de WhatsApp dejó de estar aprobada',
};

/**
 * QUI-1196 · «Requiere atención» (S1.9, §S6.5). When WhatsApp of a customer
 * flow stops working, marks the flow (`needs_attention`, reason, since) so
 * the gate stops its WhatsApp, and tells the administrators with one
 * `notification_flow_attention` notice. A flow already marked for the same
 * reason is not marked or announced again. Email is never touched. When the
 * cause goes away (the template is approved again or the number reconnects)
 * the attention of that same reason is cleared and WhatsApp comes back on its
 * own, as it did before the notice flows existed (D70, supersedes D9).
 */
@Injectable()
export class NotificationFlowAttentionListener {
  private readonly logger = new Logger(NotificationFlowAttentionListener.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly policy: NotificationFlowPolicyService,
    private readonly notifications: NotificationsService,
  ) {}

  @OnEvent(NOTIFICATION_FLOW_WHATSAPP_DEGRADED, { async: true })
  async handle(event: NotificationFlowWhatsappDegradedEvent): Promise<void> {
    if (!event?.store_id) return;
    try {
      const candidates = await this.affectedFlows(event);
      const marked: string[] = [];
      for (const flow_key of candidates) {
        if (await this.markAttention(event.store_id, flow_key, event.reason)) marked.push(flow_key);
      }
      if (!marked.length) return;
      await this.policy.invalidate(event.store_id);
      await this.notify(event.store_id, event.reason, marked);
    } catch (error) {
      this.logger.error(
        `Attention of store ${event.store_id} (${event.reason}) not recorded: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  @OnEvent(NOTIFICATION_FLOW_WHATSAPP_RESTORED, { async: true })
  async restore(event: NotificationFlowWhatsappRestoredEvent): Promise<void> {
    if (!event?.store_id) return;
    try {
      let flow_keys: string[] | null = null;
      if (event.reason === 'template_not_approved') {
        if (!event.template_ids?.length) return;
        const assignments = await this.prisma.template_assignments.findMany({
          where: {
            store_id: event.store_id,
            channel: 'whatsapp',
            template_id: { in: event.template_ids },
          },
          select: { scope: true, scope_ref: true },
        });
        flow_keys = [
          ...new Set(
            assignments.flatMap(
              ({ scope, scope_ref }) => findCustomerFlowByTemplateScope(scope, scope_ref)?.key ?? [],
            ),
          ),
        ];
        if (!flow_keys.length) return;
      }
      const { count } = await this.prisma.store_notification_flows.updateMany({
        where: {
          store_id: event.store_id,
          needs_attention: true,
          attention_reason: event.reason,
          ...(flow_keys && { flow_key: { in: flow_keys } }),
        },
        data: { needs_attention: false, attention_reason: null, attention_since: null },
      });
      if (count > 0) await this.policy.invalidate(event.store_id);
    } catch (error) {
      this.logger.error(
        `Attention of store ${event.store_id} (${event.reason}) not cleared: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /** Customer flows that send WhatsApp through the affected templates, and are on. */
  private async affectedFlows(event: NotificationFlowWhatsappDegradedEvent): Promise<string[]> {
    let keys: string[];
    if (event.flow_keys) {
      keys = event.flow_keys;
    } else {
      if (event.reason === 'template_not_approved' && !event.template_ids?.length) return [];
      const assignments = await this.prisma.template_assignments.findMany({
        where: {
          store_id: event.store_id,
          channel: 'whatsapp',
          enabled: true,
          ...(event.reason === 'template_not_approved' && {
            template_id: { in: event.template_ids },
          }),
        },
        select: { scope: true, scope_ref: true },
      });
      keys = assignments.flatMap(
        ({ scope, scope_ref }) => findCustomerFlowByTemplateScope(scope, scope_ref)?.key ?? [],
      );
    }

    const affected: string[] = [];
    for (const key of new Set(keys)) {
      const flow = getNotificationFlow(key);
      if (!flow || flow.audience !== 'customer' || !flow.channels.whatsapp) continue;
      const effective = await this.policy.resolveFlow(event.store_id, key);
      if (effective.enabled) affected.push(key);
    }
    return affected;
  }

  /**
   * Marks the flow unless it already waits for review for this same reason,
   * or the store switched its WhatsApp off. True when it was marked now.
   */
  private async markAttention(
    store_id: number,
    flow_key: string,
    reason: NotificationFlowAttentionReason,
  ): Promise<boolean> {
    const data = { needs_attention: true, attention_reason: reason, attention_since: new Date() };
    const { count } = await this.prisma.store_notification_flows.updateMany({
      where: {
        store_id,
        flow_key,
        // `not: false` would also drop NULL (= WhatsApp as decided by its template).
        AND: [
          { OR: [{ whatsapp_enabled: null }, { whatsapp_enabled: true }] },
          { OR: [{ needs_attention: false }, { attention_reason: { not: reason } }] },
        ],
      },
      data,
    });
    if (count > 0) return true;

    const existing = await this.prisma.store_notification_flows.findFirst({
      where: { store_id, flow_key },
      select: { id: true },
    });
    if (existing) return false;
    try {
      await this.prisma.store_notification_flows.create({ data: { store_id, flow_key, ...data } });
      return true;
    } catch (error) {
      // Another event marked it at the same time: that one announces it.
      if ((error as { code?: string })?.code === 'P2002') return false;
      throw error;
    }
  }

  private async notify(
    store_id: number,
    reason: NotificationFlowAttentionReason,
    flow_keys: string[],
  ): Promise<void> {
    const names = flow_keys.map((key) => `«${getNotificationFlow(key)?.name ?? key}»`);
    const listed = names.slice(0, NAMES_IN_NOTICE).join(', ');
    const rest = names.length - NAMES_IN_NOTICE;
    const subject = rest > 0 ? `${listed} y ${rest} más` : listed;
    const verb = names.length === 1 ? 'dejó' : 'dejaron';
    await this.notifications.createAndBroadcast(
      store_id,
      'notification_flow_attention',
      'Notificaciones que requieren atención',
      `${REASON_TEXT[reason]}: ${subject} ${verb} de enviar por WhatsApp. El correo sigue saliendo. Revísalas en Configuración, Notificaciones.`,
      { flow_keys, reason, route: NOTIFICATION_FLOWS_ROUTE },
    );
  }
}
