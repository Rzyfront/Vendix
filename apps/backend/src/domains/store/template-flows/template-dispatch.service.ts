import { Injectable, Logger } from '@nestjs/common';
import { TemplateAssignmentsService } from './template-assignments.service';
import {
  TemplateAssignmentScope,
  TemplateChannel,
  TemplateDispatchRequest,
  TemplateDispatchResult,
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
      // The raw text stays in the log: callers may hand the reason to a browser.
      return { sent: false, channel: request.channel, reason: 'provider_error' };
    }
  }
}
