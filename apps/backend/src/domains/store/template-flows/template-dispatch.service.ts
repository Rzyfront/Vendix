import { Injectable, Logger } from '@nestjs/common';
import { TemplateAssignmentsService } from './template-assignments.service';
import {
  AutomaticEmailKey,
  TemplateAssignmentScope,
  TemplateChannel,
  TemplateContextRefs,
  TemplateDispatchRequest,
  TemplateDispatchResult,
  TemplateRecipient,
  TemplateSender,
} from './template-flows.types';

/**
 * QUI-1131 · Sends a template through the sender of its channel. Each channel
 * registers one {@link TemplateSender} (`EmailTemplateSender` here,
 * `WhatsappTemplateSender` in QUI-1132). Dispatch never throws: a business
 * flow (an order, a payment) must not fail because a message could not go out.
 */
@Injectable()
export class TemplateDispatchService {
  private readonly logger = new Logger(TemplateDispatchService.name);
  private readonly senders = new Map<TemplateChannel, TemplateSender>();

  constructor(private readonly assignments: TemplateAssignmentsService) {}

  registerSender(sender: TemplateSender): void {
    this.senders.set(sender.channel, sender);
  }

  /** Active assignment of a flow for one channel (contract `resolve`), or null. */
  resolve(
    storeId: number,
    scope: TemplateAssignmentScope,
    scopeRef: string | number,
    channel: TemplateChannel,
  ) {
    return this.assignments.resolve(storeId, scope, scopeRef, channel);
  }

  hasSender(channel: TemplateChannel): boolean {
    return this.senders.has(channel);
  }

  async dispatch(request: TemplateDispatchRequest): Promise<TemplateDispatchResult> {
    const sender = this.senders.get(request.channel);
    if (!sender) {
      return { sent: false, channel: request.channel, reason: 'channel_unavailable' };
    }
    try {
      const result = await sender.send(request);
      if (!result.sent) {
        this.logger.warn(
          `Template ${request.templateId} (${request.channel}) not sent for store ${request.storeId}` +
            ` [${request.source ?? 'manual'}]: ${result.reason ?? 'unknown'}`,
        );
      }
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Template ${request.templateId} (${request.channel}) failed for store ${request.storeId}: ${reason}`,
      );
      return { sent: false, channel: request.channel, reason };
    }
  }

  /**
   * Trigger helper: resolves every enabled assignment of a flow (one per
   * channel) and dispatches it. No assignment → nothing happens (today's
   * behaviour).
   */
  async dispatchAssigned(params: {
    storeId: number;
    scope: TemplateAssignmentScope;
    scopeRef: string | number;
    recipient: TemplateRecipient;
    context?: TemplateContextRefs;
    required_tokens?: readonly string[];
    /** Refines the inbox record of every dispatch (see `TemplateDispatchRequest`). */
    outbound_log?: TemplateDispatchRequest['outbound_log'];
  }): Promise<TemplateDispatchResult[]> {
    const rows = await this.assignments
      .resolveAll(params.storeId, params.scope, params.scopeRef)
      .catch((error) => {
        this.logger.error(`Could not resolve template assignments: ${error?.message ?? error}`);
        return [];
      });
    const results: TemplateDispatchResult[] = [];
    for (const row of rows) {
      results.push(
        await this.dispatch({
          storeId: params.storeId,
          channel: row.channel,
          templateId: row.template_id,
          recipient: params.recipient,
          context: params.context,
          source: `${params.scope}:${params.scopeRef}`,
          required_tokens: params.required_tokens,
          ...(params.outbound_log !== undefined ? { outbound_log: params.outbound_log } : {}),
        }),
      );
    }
    return results;
  }

  /**
   * Existing automatic customer emails (reminders, confirmations…): sends the
   * template assigned to `automatic_email:<key>` when its switch is on.
   * Returns true only when that template email actually went out; the caller
   * then skips its fixed email. False (no assignment, switch off, template
   * gone, send failed) → the caller sends its usual email, as always.
   */
  async dispatchAutomaticEmail(params: {
    storeId: number;
    key: AutomaticEmailKey;
    recipient: TemplateRecipient;
    context?: TemplateContextRefs;
    /** See {@link TemplateDispatchRequest.required_tokens}. */
    required_tokens?: readonly string[];
  }): Promise<boolean> {
    if (!params.storeId) return false;
    const results = await this.dispatchAssigned({
      storeId: params.storeId,
      scope: 'automatic_email',
      scopeRef: params.key,
      recipient: params.recipient,
      context: params.context,
      required_tokens: params.required_tokens,
      // r7 H6: if the template email fails, the caller sends its fixed email,
      // and that one is what the inbox records.
      outbound_log: { record_failure: false },
    }).catch(() => [] as TemplateDispatchResult[]);
    return results.some((result) => result.channel === 'email' && result.sent);
  }
}
