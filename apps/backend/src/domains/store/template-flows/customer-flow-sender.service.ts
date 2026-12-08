import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  customerFlowTemplateScope,
  getNotificationFlow,
} from '../notifications/flows/notification-flow-catalog';
import {
  NotificationFlowPolicyService,
  type EffectiveNotificationFlow,
} from '../notifications/flows/notification-flow-policy.service';
import {
  NOTIFICATION_FLOW_WHATSAPP_DEGRADED,
  type NotificationFlowAttentionReason,
  type NotificationFlowWhatsappDegradedEvent,
} from '../notifications/flows/notification-flow-attention.events';
import type {
  NotificationFlowDefinition,
  NotificationFlowTemplateBinding,
} from '../notifications/flows/notification-flow.types';
import { connectedWhatsappChannelWhere } from '../notifications/flows/notification-flow-whatsapp';
import { TemplateDispatchService } from './template-dispatch.service';
import type {
  TemplateContextRefs,
  TemplateDispatchResult,
  TemplateRecipient,
} from './template-flows.types';

export interface CustomerFlowSendRequest {
  storeId: number;
  /** Customer flow of the catalog (`notification-flow-catalog.ts`). */
  flow_key: string;
  recipient: TemplateRecipient;
  context?: TemplateContextRefs;
  /**
   * Extra tokens a template must use for this send (see
   * `TemplateDispatchRequest.required_tokens`). The `required_variables` of
   * the flow are always required on top of these.
   */
  required_tokens?: readonly string[];
  /**
   * A person asked for this message right now (the desk's «Enviar
   * pre-check-in»). The flow switches only govern automatic sends, so the
   * email (store template or default) goes out even with the flow or its
   * email off, and WhatsApp too unless the store switched it off, as before
   * the flows.
   */
  manual?: boolean;
}

export interface CustomerFlowSendResult {
  /**
   * The caller sends its default email now: the flow and its email are on
   * and no store template replaced it. False when the flow or its email is
   * off, or when the template email went out.
   */
  send_default_email: boolean;
  /** Template email attempt, `null` when none was due. */
  email: TemplateDispatchResult | null;
  /** WhatsApp attempt, `null` when none was due. */
  whatsapp: TemplateDispatchResult | null;
}

/**
 * QUI-1196 · Single way a customer message leaves Vendix (§S6.4-S6.5). It
 * generalizes the QUI-1131 automatic email: every emitter of a customer flow
 * asks here first and only sends its default email when told to.
 *
 * 1. Gate: a flow switched off by the store sends nothing (S1.6); a locked
 *    flow is always on (S1.13).
 * 2. Email: the enabled store template of the flow, otherwise the default
 *    email of the emitter. Without a template assignment nothing changes. A
 *    template that leaves out a `required_variables` token of the flow (the
 *    access link, the PQR response) is never sent: the default email goes.
 * 3. WhatsApp: the enabled WhatsApp template of the flow, only with the
 *    channel connected and the template approved. If either fails the
 *    message is skipped, the flow goes to «Requiere atención» and the email
 *    is not touched (S1.9).
 *
 * Templates keep living where they were (`order_event`, `automatic_email`)
 * or under `notification_flow:<key>`. Never throws: a business flow must not
 * fail because a message could not go out.
 */
@Injectable()
export class CustomerFlowSenderService {
  private readonly logger = new Logger(CustomerFlowSenderService.name);

  constructor(
    private readonly policy: NotificationFlowPolicyService,
    private readonly dispatch: TemplateDispatchService,
    private readonly prisma: GlobalPrismaService,
    private readonly events: EventEmitter2,
  ) {}

  async send(request: CustomerFlowSendRequest): Promise<CustomerFlowSendResult> {
    const result: CustomerFlowSendResult = {
      send_default_email: false,
      email: null,
      whatsapp: null,
    };
    const flow = getNotificationFlow(request.flow_key);
    if (!flow || flow.audience !== 'customer') {
      this.logger.error(`"${request.flow_key}" is not a customer flow; the default email goes out.`);
      return { ...result, send_default_email: true };
    }
    if (!request.storeId) return { ...result, send_default_email: flow.channels.email };

    let effective: EffectiveNotificationFlow;
    try {
      effective = await this.policy.resolveFlow(request.storeId, flow.key);
    } catch (error) {
      this.logger.error(
        `Flow ${flow.key} of store ${request.storeId} unresolved; the default email goes out: ${(error as Error)?.message}`,
      );
      return { ...result, send_default_email: flow.channels.email };
    }
    if (!effective.enabled && !request.manual) return result;

    const binding = customerFlowTemplateScope(flow);
    const required_tokens = [
      ...flow.required_variables.map((variable) => variable.token),
      ...(request.required_tokens ?? []),
    ];
    const templated: CustomerFlowSendRequest = {
      ...request,
      required_tokens: required_tokens.length ? required_tokens : undefined,
    };
    if (effective.email_enabled || request.manual) {
      result.email = binding ? await this.sendEmailTemplate(templated, binding) : null;
      result.send_default_email = !result.email?.sent;
    }
    const whatsapp = effective.enabled
      ? effective.whatsapp_enabled
      : await this.manualWhatsappAllowed(request.storeId, flow, effective);
    if (binding && whatsapp) {
      result.whatsapp = await this.sendWhatsapp(templated, binding);
    }
    return result;
  }

  /**
   * A manual send of a flow the store switched off (the automatic reminder
   * setting) keeps the WhatsApp its assignment sent before the flows, unless
   * the store switched the flow WhatsApp off or it needs attention.
   */
  private async manualWhatsappAllowed(
    store_id: number,
    flow: NotificationFlowDefinition,
    effective: EffectiveNotificationFlow,
  ): Promise<boolean> {
    if (!flow.channels.whatsapp || effective.needs_attention) return false;
    try {
      const row = await this.prisma.store_notification_flows.findFirst({
        where: { store_id, flow_key: flow.key },
        select: { whatsapp_enabled: true },
      });
      return row?.whatsapp_enabled !== false;
    } catch (error) {
      this.logger.error(
        `Flow ${flow.key} of store ${store_id} unreadable; manual WhatsApp skipped: ${(error as Error)?.message}`,
      );
      return false;
    }
  }

  private async sendEmailTemplate(
    request: CustomerFlowSendRequest,
    binding: NotificationFlowTemplateBinding,
  ): Promise<TemplateDispatchResult | null> {
    const assignment = await this.dispatch
      .resolve(request.storeId, binding.scope, binding.scope_ref, 'email')
      .catch((error) => {
        this.logger.error(`Email template of ${request.flow_key} unresolved: ${error?.message ?? error}`);
        return null;
      });
    if (!assignment) return null;
    return this.dispatch.dispatch({
      storeId: request.storeId,
      channel: 'email',
      templateId: assignment.template_id,
      recipient: request.recipient,
      context: request.context,
      source: `${binding.scope}:${binding.scope_ref}`,
      required_tokens: request.required_tokens,
    });
  }

  private async sendWhatsapp(
    request: CustomerFlowSendRequest,
    binding: NotificationFlowTemplateBinding,
  ): Promise<TemplateDispatchResult | null> {
    try {
      const assignment = await this.prisma.template_assignments.findFirst({
        where: {
          store_id: request.storeId,
          scope: binding.scope,
          scope_ref: binding.scope_ref,
          channel: 'whatsapp',
          enabled: true,
        },
        select: { template_id: true },
      });
      if (!assignment) return null;

      const problem = await this.whatsappProblem(request.storeId, assignment.template_id);
      if (problem) {
        this.events.emit(NOTIFICATION_FLOW_WHATSAPP_DEGRADED, {
          store_id: request.storeId,
          reason: problem,
          flow_keys: [request.flow_key],
        } satisfies NotificationFlowWhatsappDegradedEvent);
        return { sent: false, channel: 'whatsapp', reason: problem };
      }

      return await this.dispatch.dispatch({
        storeId: request.storeId,
        channel: 'whatsapp',
        templateId: assignment.template_id,
        recipient: request.recipient,
        context: request.context,
        source: `${binding.scope}:${binding.scope_ref}`,
        required_tokens: request.required_tokens,
      });
    } catch (error) {
      const reason = (error as Error)?.message ?? String(error);
      this.logger.error(`WhatsApp of ${request.flow_key} (store ${request.storeId}) failed: ${reason}`);
      return { sent: false, channel: 'whatsapp', reason };
    }
  }

  /**
   * Why WhatsApp cannot go out right now: number disconnected, or the
   * template is gone or no longer approved by Meta. An approved template that
   * Vendix cannot fill (`waTemplateSendBlocker`) is reported by the sender,
   * as before.
   */
  private async whatsappProblem(
    store_id: number,
    template_id: number,
  ): Promise<NotificationFlowAttentionReason | null> {
    const [channel, template] = await Promise.all([
      this.prisma.social_channels.findFirst({
        where: connectedWhatsappChannelWhere(store_id),
        select: { id: true },
      }),
      this.prisma.crm_message_templates.findFirst({
        where: { id: template_id, store_id },
        select: { status: true },
      }),
    ]);
    if (!channel) return 'whatsapp_disconnected';
    if (!template || template.status !== 'APPROVED') return 'template_not_approved';
    return null;
  }
}
