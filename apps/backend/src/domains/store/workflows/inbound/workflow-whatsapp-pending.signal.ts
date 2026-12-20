import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { CrmAgentStateService } from '../../customers/crm/agent/crm-agent-state.service';
import { conversationOfInstance } from './workflow-whatsapp-conversation';

/**
 * QUI-1215 (P1 A) · When a tool call of the AI waits for a person, or a
 * person approves or rejects it, the WhatsApp chat that started the request
 * gets a `crm.conversation` event with its new pending count, so the inbox
 * marks it right away. Requests that did not start from a chat do nothing.
 * Never throws: the call ledger is already committed.
 */
@Injectable()
export class WorkflowWhatsappPendingSignal {
  private readonly logger = new Logger(WorkflowWhatsappPendingSignal.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly agentState: CrmAgentStateService,
  ) {}

  async changed(storeId: number, instanceId: number): Promise<void> {
    try {
      const conversationId = await conversationOfInstance(
        this.prisma.withoutScope() as never,
        storeId,
        instanceId,
      );
      if (!conversationId) return;
      await this.agentState.publishPendingChanged(storeId, conversationId);
    } catch (e) {
      this.logger.warn(`Pending signal of request ${instanceId} failed: ${(e as Error)?.message}`);
    }
  }
}
