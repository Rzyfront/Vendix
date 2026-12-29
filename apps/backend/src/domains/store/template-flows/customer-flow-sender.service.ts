import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  customerFlowTemplateScope,
  getNotificationFlow,
  isServiceNoticeFlow,
} from '../notifications/flows/notification-flow-catalog';
import {
  NotificationFlowPolicyService,
  type EffectiveNotificationFlow,
} from '../notifications/flows/notification-flow-policy.service';
import {
  NOTIFICATION_FLOW_WHATSAPP_DEGRADED,
  NOTIFICATION_FLOW_WHATSAPP_RESTORED,
  type NotificationFlowAttentionReason,
  type NotificationFlowWhatsappDegradedEvent,
  type NotificationFlowWhatsappRestoredEvent,
} from '../notifications/flows/notification-flow-attention.events';
import type {
  NotificationFlowDefinition,
  NotificationFlowTemplateBinding,
} from '../notifications/flows/notification-flow.types';
import {
  WA_TEMPLATE_IN_REVIEW,
  connectedWhatsappChannelWhere,
  waFlowProblem,
} from '../notifications/flows/notification-flow-whatsapp';
import { TemplateDispatchService } from './template-dispatch.service';
import type {
  TemplateContextRefs,
  TemplateDispatchRequest,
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
  /**
   * Only the email goes out, never the WhatsApp of the flow: a resend any
   * visitor can trigger (the welcome of «Reenviar verificación») must not
   * send a billed WhatsApp on each call.
   */
  email_only?: boolean;
  /**
   * Product whose own templates go out (`product:<id>`), for the flow whose
   * templates each product assigns (`template_source: 'product'`).
   */
  product_id?: number;
  /**
   * QUI-1198: refines the inbox record of the template email (see
   * `TemplateDispatchRequest.outbound_log`). When the emitter has a default
   * email to fall back on, a failed template email is never recorded: the
   * default email is the one the inbox keeps.
   */
  outbound_log?: TemplateDispatchRequest['outbound_log'];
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
 *    channel connected and the template approved; skipped otherwise, and
 *    the email is not touched (S1.9). A flow the store turned on from the
 *    screen also needs every variable filled with its data: if someone
 *    emptied one elsewhere, the message is skipped and the flow goes to
 *    «Requiere atención» instead of sending Meta's example text.
 *
 * Templates keep living where they were (`order_event`, `automatic_email`)
 * or under `notification_flow:<key>`. Never throws: a business flow must not
 * fail because a message could not go out.
 */
/** How long a degradation already marked is not announced again from sends. */
const DEGRADED_REANNOUNCE_MS = 10 * 60 * 1000;
/** Bound of the in-memory memo of announced degradations. */
const DEGRADED_MEMO_MAX = 1000;

@Injectable()
export class CustomerFlowSenderService {
  private readonly logger = new Logger(CustomerFlowSenderService.name);

  /**
   * Degradations (and restore requests) announced lately, by store, flow,
   * reason and template: while
   * the flow stays in «Requiere atención» a broken product template would
   * otherwise announce it on every sale, and each event costs the listener
   * several queries that change nothing.
   */
  private readonly announced = new Map<string, number>();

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
      // A programming error: fail closed, nothing leaves without its flow.
      this.logger.error(`"${request.flow_key}" is not a customer flow; nothing is sent.`);
      return result;
    }
    if (!request.storeId) {
      // A programming error (`storeId` is required and every caller checks
      // it): there is no store flow to ask, so fail closed like an unknown
      // key. Only a mandatory (locked) email still leaves with its default.
      this.logger.error(
        `Customer flow "${flow.key}" without store; ${flow.lock ? 'its mandatory default email goes out' : 'nothing is sent'}.`,
      );
      return { ...result, send_default_email: flow.lock !== null && flow.channels.email };
    }

    let effective: EffectiveNotificationFlow;
    try {
      effective = await this.policy.resolveFlow(request.storeId, flow.key);
    } catch (error) {
      this.logger.error(
        `Flow ${flow.key} of store ${request.storeId} unresolved; only an email that is on by default goes out: ${(error as Error)?.message}`,
      );
      // Only a flow that is on without configuration (locked, or one Vendix
      // already sent) falls back to its default email: a new flow starts off.
      return {
        ...result,
        send_default_email:
          flow.channels.email && flow.default_email && (flow.lock !== null || flow.defaults.enabled),
      };
    }
    if (!effective.enabled && !request.manual) return result;

    const binding = this.binding(flow, request);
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
      // Product and order messages only exist as templates: no default email.
      result.send_default_email = flow.template_source === 'flow' && flow.default_email && !result.email?.sent;
    }
    const whatsapp = !effective.enabled
      ? this.manualWhatsappAllowed(flow, effective)
      : flow.template_source === 'product'
        ? // One product template with a problem must not stop the rest: each
          // send checks its own template below; «Requiere atención» only warns.
          flow.channels.whatsapp && effective.whatsapp_switch !== false
        : effective.whatsapp_enabled || this.attentionRecheck(flow, effective);
    if (binding && whatsapp && !request.email_only) {
      result.whatsapp = await this.sendWhatsapp(templated, binding, flow, effective);
    }
    return result;
  }

  /** Where the templates of this send live: the flow, or the product of the request. */
  private binding(
    flow: NotificationFlowDefinition,
    request: CustomerFlowSendRequest,
  ): NotificationFlowTemplateBinding | null {
    if (flow.template_source === 'product') {
      return request.product_id ? { scope: 'product', scope_ref: String(request.product_id) } : null;
    }
    return customerFlowTemplateScope(flow);
  }

  /**
   * A manual send of a flow the store switched off (the automatic reminder
   * setting) keeps the WhatsApp its assignment sent before the flows, unless
   * the store switched the flow WhatsApp off. Read from the gate snapshot,
   * no extra query. A flow that needs attention checks its cause again.
   */
  private manualWhatsappAllowed(
    flow: NotificationFlowDefinition,
    effective: EffectiveNotificationFlow,
  ): boolean {
    return flow.channels.whatsapp && effective.whatsapp_switch !== false;
  }

  /**
   * «Requiere atención» stops WhatsApp only while its cause is there. Each
   * send checks the cause again (`sendWhatsapp`), as sending did before the
   * flows: a reconnected number or a template approved again sends at once
   * and clears the mark, even if the webhook that announces it was lost.
   */
  private attentionRecheck(flow: NotificationFlowDefinition, effective: EffectiveNotificationFlow): boolean {
    return effective.needs_attention && flow.channels.whatsapp && effective.whatsapp_switch !== false;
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
      outbound_log: this.emailOutboundLog(request),
    });
  }

  /**
   * Inbox record of the template email (QUI-1198). A flow with a default
   * email sends it when the template fails, so the failed template is not
   * recorded (`record_failure: false`): one inbox row per email the customer
   * could get, as `dispatchAutomaticEmail` did before the flows.
   */
  private emailOutboundLog(
    request: CustomerFlowSendRequest,
  ): TemplateDispatchRequest['outbound_log'] {
    if (request.outbound_log === false) return false;
    const flow = getNotificationFlow(request.flow_key);
    const has_fallback = flow?.template_source === 'flow' && !!flow.default_email;
    if (!has_fallback) return request.outbound_log;
    return { record_failure: false, ...request.outbound_log };
  }

  private async sendWhatsapp(
    request: CustomerFlowSendRequest,
    binding: NotificationFlowTemplateBinding,
    flow: NotificationFlowDefinition,
    effective: EffectiveNotificationFlow,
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

      // A send that cannot go out tells the store: the Meta webhook
      // or the disconnection event may have been lost. Only a template still
      // in review (never approved) is skipped silently, as before (D70). The
      // listener marks each flow and reason once.
      const { problem, announce } = await this.whatsappProblem(
        request.storeId,
        assignment.template_id,
        flow,
        effective,
      );
      if (problem && announce && this.shouldAnnounce(request.storeId, flow.key, problem, assignment.template_id, effective)) {
        this.events.emit(NOTIFICATION_FLOW_WHATSAPP_DEGRADED, {
          store_id: request.storeId,
          reason: problem,
          flow_keys: [flow.key],
          ...(problem !== 'whatsapp_disconnected' && { template_ids: [assignment.template_id] }),
        } satisfies NotificationFlowWhatsappDegradedEvent);
      }
      if (problem) return { sent: false, channel: 'whatsapp', reason: problem };
      if (effective.needs_attention && this.shouldAnnounceRestored(request.storeId, flow.key, assignment.template_id)) {
        // The cause is gone: the listener clears the mark (whatever its reason).
        // A product flow stays marked while another product template is
        // broken, so the request is repeated at most once per window.
        this.events.emit(NOTIFICATION_FLOW_WHATSAPP_RESTORED, {
          store_id: request.storeId,
          reason: 'template_not_approved',
          flow_keys: [flow.key],
        } satisfies NotificationFlowWhatsappRestoredEvent);
      }

      return await this.dispatch.dispatch({
        storeId: request.storeId,
        channel: 'whatsapp',
        templateId: assignment.template_id,
        recipient: request.recipient,
        context: request.context,
        source: `${binding.scope}:${binding.scope_ref}`,
        required_tokens: request.required_tokens,
        // Only templates assigned from the flows screen; order and product
        // assignments keep sending as before (§7.1).
        strict_links: binding.scope === 'notification_flow',
        ...(isServiceNoticeFlow(flow) && { service_notice: flow.key }),
      });
    } catch (error) {
      const reason = (error as Error)?.message ?? String(error);
      this.logger.error(`WhatsApp of ${request.flow_key} (store ${request.storeId}) failed: ${reason}`);
      return { sent: false, channel: 'whatsapp', reason };
    }
  }

  /**
   * A flow not yet in «Requiere atención» always announces. Once marked, the
   * same store, flow, reason and template announce again only after
   * `DEGRADED_REANNOUNCE_MS` (the mark may have been cleared meanwhile).
   */
  private shouldAnnounce(
    store_id: number,
    flow_key: string,
    reason: NotificationFlowAttentionReason,
    template_id: number,
    effective: EffectiveNotificationFlow,
    now: number = Date.now(),
  ): boolean {
    const key = `${store_id}:${flow_key}:${reason}:${template_id}`;
    const last = this.announced.get(key);
    if (effective.needs_attention && last !== undefined && now - last < DEGRADED_REANNOUNCE_MS) return false;
    this.remember(key, now);
    // A new degradation re-arms the restore request of the same template.
    this.announced.delete(this.restoredKey(store_id, flow_key, template_id));
    return true;
  }

  /**
   * Restore requests from sends of a flow still marked: once per store, flow
   * and template within `DEGRADED_REANNOUNCE_MS`. Without the memo, every
   * sale of a healthy product would cost the listener several queries while
   * another product template keeps `product_acquired` marked.
   */
  private shouldAnnounceRestored(
    store_id: number,
    flow_key: string,
    template_id: number,
    now: number = Date.now(),
  ): boolean {
    const key = this.restoredKey(store_id, flow_key, template_id);
    const last = this.announced.get(key);
    if (last !== undefined && now - last < DEGRADED_REANNOUNCE_MS) return false;
    this.remember(key, now);
    return true;
  }

  private restoredKey(store_id: number, flow_key: string, template_id: number): string {
    return `${store_id}:${flow_key}:restored:${template_id}`;
  }

  private remember(key: string, now: number): void {
    if (this.announced.size >= DEGRADED_MEMO_MAX) {
      for (const [k, at] of this.announced) if (now - at >= DEGRADED_REANNOUNCE_MS) this.announced.delete(k);
      if (this.announced.size >= DEGRADED_MEMO_MAX) this.announced.clear();
    }
    this.announced.set(key, now);
  }

  /**
   * Why WhatsApp cannot go out right now: number disconnected, the template
   * is gone or no longer approved by Meta, or (flow turned on from the
   * screen) a variable without data of the flow. An approved template that
   * Vendix cannot send (`waTemplateSendBlocker`) is reported too.
   */
  private async whatsappProblem(
    store_id: number,
    template_id: number,
    flow: NotificationFlowDefinition,
    effective: EffectiveNotificationFlow,
  ): Promise<{ problem: NotificationFlowAttentionReason | null; announce: boolean }> {
    const template = await this.prisma.crm_message_templates.findFirst({
      where: { id: template_id, store_id },
      select: { status: true, components: true, variable_bindings: true, social_channel_id: true, header_media: true },
    });
    // Meta approves a template per number: only its own number, connected, sends it.
    const channel = await this.prisma.social_channels.findFirst({
      where: {
        ...connectedWhatsappChannelWhere(store_id),
        ...(template ? { id: template.social_channel_id } : {}),
      },
      select: { id: true },
    });
    // Product templates take the variables their product sheet assigned, not the flow's.
    const check_variables = flow.template_source === 'flow' && effective.whatsapp_switch === true;
    const problem = waFlowProblem(flow, !!channel, template, check_variables);
    const in_review = !!template && WA_TEMPLATE_IN_REVIEW.has(template.status ?? '');
    return { problem, announce: !(problem === 'template_not_approved' && in_review) };
  }
}
