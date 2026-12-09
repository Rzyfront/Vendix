import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { NotificationsService } from '../notifications.service';
import {
  customerFlowTemplateScope,
  findCustomerFlowByTemplateScope,
  getNotificationFlow,
} from './notification-flow-catalog';
import { connectedWhatsappChannelWhere, waAttentionProblem, waFlowProblem } from './notification-flow-whatsapp';
import { NotificationFlowPolicyService } from './notification-flow-policy.service';
import {
  NOTIFICATION_FLOW_ATTENTION_MARKED,
  NOTIFICATION_FLOW_ATTENTION_REASONS,
  NOTIFICATION_FLOW_WHATSAPP_DEGRADED,
  NOTIFICATION_FLOW_WHATSAPP_RESTORED,
  type NotificationFlowAttentionMarkedEvent,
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
  template_not_sendable: 'Una plantilla de WhatsApp aprobada no se puede enviar (le falta un archivo en Vendix)',
  template_variables_unassigned: 'A una plantilla de WhatsApp le faltan datos en sus variables',
};

type AttentionRow = { flow_key: string; whatsapp_enabled: boolean | null };
type MarkedRow = AttentionRow & { attention_reason: string | null };

/**
 * QUI-1196 · «Requiere atención» (S1.9, §S6.5). When WhatsApp of a customer
 * flow stops working, marks the flow (`needs_attention`, reason, since) so
 * the gate stops its WhatsApp, and tells the store administrators with one
 * `notification_flow_attention` notice. A flow switched off is marked too, so
 * it does not come back on silently without WhatsApp. A flow already
 * marked is not announced again: when the cause of the same incident changes
 * (variables, then the template) only the reason is updated, keeping when the
 * problem started. A template still in Meta review is not a problem (D70).
 * Email is never touched. When a cause goes away (the template is approved again, the number
 * reconnects, the variables are assigned again) the listener checks the flow
 * once more: with no cause left the attention is cleared and WhatsApp comes
 * back on its own (D70); with another cause still there the flow keeps its
 * attention under that reason.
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
      if (!candidates.length) return;
      // Degraded and restored events are async and may arrive in any order:
      // the flow is marked only for a problem that is still there now, under
      // the cause read now (a template approved again in between, or a number
      // that reconnected, leaves nothing to mark).
      const saved: AttentionRow[] = await this.prisma.store_notification_flows.findMany({
        where: { store_id: event.store_id, flow_key: { in: candidates } },
        select: { flow_key: true, whatsapp_enabled: true },
      });
      const switches = new Map(saved.map((row) => [row.flow_key, row.whatsapp_enabled]));
      const culprits = new Map<string, number[]>();
      const current = await this.currentProblems(
        event.store_id,
        candidates.map((flow_key) => ({ flow_key, whatsapp_enabled: switches.get(flow_key) ?? null })),
        new Set(event.was_approved ? (event.template_ids ?? []) : []),
        culprits,
      );
      const marked = new Map<NotificationFlowAttentionReason, string[]>();
      let changed = false;
      for (const flow_key of candidates) {
        const problem = current.get(flow_key) ?? null;
        if (!problem) continue;
        const outcome = await this.markAttention(event.store_id, flow_key, problem, culprits.get(flow_key) ?? []);
        if (outcome) changed = true;
        if (outcome === 'marked') marked.set(problem, [...(marked.get(problem) ?? []), flow_key]);
      }
      if (!changed) return;
      await this.policy.invalidate(event.store_id);
      for (const [reason, flow_keys] of marked) await this.notify(event.store_id, reason, flow_keys);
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
      let flow_keys: string[] | null = event.flow_keys?.length ? [...event.flow_keys] : null;
      if (!flow_keys && event.reason !== 'whatsapp_disconnected') {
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
      // A change to a template may also have fixed what kept it from being
      // sent (its files): those flows are checked again with it.
      const reasons = event.flow_keys?.length
        ? [...NOTIFICATION_FLOW_ATTENTION_REASONS]
        : event.reason === 'whatsapp_disconnected'
          ? [event.reason]
          : [...new Set<NotificationFlowAttentionReason>([event.reason, 'template_not_sendable'])];
      const rows: MarkedRow[] = await this.prisma.store_notification_flows.findMany({
        where: {
          store_id: event.store_id,
          needs_attention: true,
          attention_reason: { in: reasons },
          ...(flow_keys && { flow_key: { in: flow_keys } }),
        },
        select: { flow_key: true, whatsapp_enabled: true, attention_reason: true },
      });
      if (!rows.length) return;

      // These flows are already marked: they were sending before. A template
      // that went back to review meanwhile (while the number was
      // disconnected) still keeps WhatsApp from going out, so the mark moves
      // to `template_not_approved` instead of being cleared (r20 H5).
      const remaining = await this.currentProblems(event.store_id, rows, 'all');
      let changed = false;
      // A flow that now waits for another cause is the same incident: only
      // its reason changes, keeping `attention_since`, and nobody is told again.
      for (const row of rows) {
        const problem = remaining.get(row.flow_key) ?? null;
        if (problem === row.attention_reason) continue;
        const { count } = await this.prisma.store_notification_flows.updateMany({
          // Only while it still waits for this reason: a person may have reviewed it meanwhile.
          where: {
            store_id: event.store_id,
            flow_key: row.flow_key,
            needs_attention: true,
            attention_reason: row.attention_reason,
          },
          data: problem
            ? { attention_reason: problem }
            : { needs_attention: false, attention_reason: null, attention_since: null },
        });
        if (count > 0) changed = true;
      }
      if (changed) await this.policy.invalidate(event.store_id);
    } catch (error) {
      this.logger.error(
        `Attention of store ${event.store_id} (${event.reason}) not cleared: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * What still keeps each flow from sending WhatsApp, read now: number,
   * template status, variables (only for a flow turned on from the screen).
   * `null` = nothing (also when the flow has no enabled WhatsApp template
   * any more: there is nothing left to fix).
   */
  private async currentProblems(
    store_id: number,
    rows: AttentionRow[],
    /**
     * Templates that were approved just before: back in review is a problem
     * too. `'all'`: every template (flows already marked).
     */
    was_approved: ReadonlySet<number> | 'all' = new Set(),
    /** Filled with the templates that cause each problem found. */
    culprits?: Map<string, number[]>,
  ): Promise<Map<string, NotificationFlowAttentionReason | null>> {
    const [channels, assignments] = await Promise.all([
      this.prisma.social_channels.findMany({
        where: connectedWhatsappChannelWhere(store_id),
        select: { id: true },
      }),
      this.prisma.template_assignments.findMany({
        where: { store_id, channel: 'whatsapp', enabled: true },
        select: { scope: true, scope_ref: true, template_id: true },
      }),
    ]);
    const templateOf = new Map(assignments.map((a) => [`${a.scope}:${a.scope_ref}`, a.template_id]));
    const ids = [...new Set(assignments.map((a) => a.template_id))];
    const templates = ids.length
      ? await this.prisma.crm_message_templates.findMany({
          where: { store_id, id: { in: ids } },
          select: {
            id: true,
            status: true,
            components: true,
            variable_bindings: true,
            social_channel_id: true,
            header_media: true,
          },
        })
      : [];
    const byId = new Map(templates.map((template) => [template.id, template]));
    // A template of a number that is no longer connected cannot go out.
    const connected = new Set<number>(channels.map((channel: { id: number }) => channel.id));

    const problems = new Map<string, NotificationFlowAttentionReason | null>();
    for (const row of rows) {
      const flow = getNotificationFlow(row.flow_key);
      if (!flow) {
        problems.set(row.flow_key, null);
        continue;
      }
      // «Producto o servicio adquirido» sends the template of each product:
      // its attention stays while any of them still cannot go out.
      const template_ids =
        flow.template_source === 'product'
          ? assignments.filter((a) => a.scope === 'product').map((a) => a.template_id)
          : [customerFlowTemplateScope(flow)]
              .flatMap((binding) => (binding ? [templateOf.get(`${binding.scope}:${binding.scope_ref}`)] : []))
              .filter((id): id is number => id !== undefined);
      const check_variables = flow.template_source === 'flow' && row.whatsapp_enabled === true;
      const found = template_ids.map((id) => ({
        id,
        problem: (was_approved === 'all' || was_approved.has(id) ? waFlowProblem : waAttentionProblem)(
          flow,
          connected,
          byId.get(id) ?? null,
          check_variables,
        ),
      }));
      const problem = found.find((item) => item.problem !== null)?.problem ?? null;
      problems.set(row.flow_key, problem);
      if (problem && culprits) {
        culprits.set(
          row.flow_key,
          found.filter((item) => item.problem === problem).map((item) => item.id),
        );
      }
    }
    return problems;
  }

  /**
   * Customer flows that send WhatsApp through the affected templates, on or
   * off: a flow switched off that is later switched on must not come back
   * without WhatsApp and without anyone knowing.
   */
  private async affectedFlows(event: NotificationFlowWhatsappDegradedEvent): Promise<string[]> {
    let keys: string[];
    if (event.flow_keys) {
      keys = event.flow_keys;
    } else {
      if (event.reason !== 'whatsapp_disconnected' && !event.template_ids?.length) return [];
      const assignments = await this.prisma.template_assignments.findMany({
        where: {
          store_id: event.store_id,
          channel: 'whatsapp',
          enabled: true,
          ...(event.reason !== 'whatsapp_disconnected' && {
            template_id: { in: event.template_ids },
          }),
        },
        select: { scope: true, scope_ref: true },
      });
      keys = assignments.flatMap(
        ({ scope, scope_ref }) => findCustomerFlowByTemplateScope(scope, scope_ref)?.key ?? [],
      );
    }

    return [...new Set(keys)].filter((key) => {
      const flow = getNotificationFlow(key);
      return !!flow && flow.audience === 'customer' && flow.channels.whatsapp;
    });
  }

  /**
   * Marks the flow unless the store switched its WhatsApp off. `marked` when
   * it was not marked before (a new incident, announced). A flow already
   * marked for another reason keeps `attention_since` and only takes the
   * new reason: `moved`, nobody is told again. `null` = nothing changed.
   *
   * The problem was read before this write: a person may have moved the
   * flow to another template meanwhile. The enabled WhatsApp assignments of
   * the flow are locked (`FOR UPDATE`, the same rows the settings API writes
   * in its transaction) and the flow is marked only while one of them still
   * points to a template that causes the problem.
   */
  private async markAttention(
    store_id: number,
    flow_key: string,
    reason: NotificationFlowAttentionReason,
    culprits: readonly number[],
  ): Promise<'marked' | 'moved' | null> {
    const flow = getNotificationFlow(flow_key);
    if (!flow) return null;
    const binding = flow.template_source === 'product' ? null : customerFlowTemplateScope(flow);
    if (flow.template_source !== 'product' && !binding) return null;
    try {
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const locked: Array<{ template_id: number }> = binding
          ? await tx.$queryRaw`SELECT template_id FROM template_assignments WHERE store_id = ${store_id} AND scope = ${binding.scope} AND scope_ref = ${binding.scope_ref} AND channel = 'whatsapp' AND enabled = true FOR UPDATE`
          : await tx.$queryRaw`SELECT template_id FROM template_assignments WHERE store_id = ${store_id} AND scope = 'product' AND channel = 'whatsapp' AND enabled = true FOR UPDATE`;
        if (!locked.some((row) => culprits.includes(row.template_id))) return null;

        // `not: false` would also drop NULL (= WhatsApp as decided by its template).
        const whatsappOn = { OR: [{ whatsapp_enabled: null }, { whatsapp_enabled: true }] };
        const data = { needs_attention: true, attention_reason: reason, attention_since: new Date() };
        const { count } = await tx.store_notification_flows.updateMany({
          where: { store_id, flow_key, needs_attention: false, ...whatsappOn },
          data,
        });
        if (count > 0) return 'marked';

        const existing = await tx.store_notification_flows.findFirst({
          where: { store_id, flow_key },
          select: { id: true },
        });
        if (existing) {
          const moved = await tx.store_notification_flows.updateMany({
            where: { store_id, flow_key, needs_attention: true, attention_reason: { not: reason }, ...whatsappOn },
            data: { attention_reason: reason },
          });
          return moved.count > 0 ? 'moved' : null;
        }
        await tx.store_notification_flows.create({ data: { store_id, flow_key, ...data } });
        return 'marked';
      });
    } catch (error) {
      // Another event marked it at the same time: that one announces it.
      if ((error as { code?: string })?.code === 'P2002') return null;
      throw error;
    }
  }

  /**
   * Flows the settings API marked while switching them on: the mark is
   * already saved with the switch, so only the administrators are told.
   */
  @OnEvent(NOTIFICATION_FLOW_ATTENTION_MARKED, { async: true })
  async announce(event: NotificationFlowAttentionMarkedEvent): Promise<void> {
    if (!event?.store_id || !event.flow_keys?.length) return;
    try {
      await this.notify(event.store_id, event.reason, event.flow_keys);
    } catch (error) {
      this.logger.error(
        `Attention notice of store ${event.store_id} (${event.reason}) not sent: ${(error as Error)?.message ?? error}`,
      );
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
    await this.notifications.createForStoreAdmins(
      store_id,
      'notification_flow_attention',
      'Notificaciones que requieren atención',
      `${REASON_TEXT[reason]}: ${subject} ${verb} de enviar por WhatsApp. El correo sigue saliendo. Revísalas en Configuración, Notificaciones.`,
      { flow_keys, reason, route: NOTIFICATION_FLOWS_ROUTE },
    );
  }
}
