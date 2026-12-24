import { Module } from '@nestjs/common';
import { CrmConversationsService } from '../conversations/crm-conversations.service';
import { CrmAgentStateService } from './crm-agent-state.service';

/**
 * QUI-1215 · Core of the WhatsApp inbox shared with the flows engine: the
 * conversations service (system assignment, notes and automatic messages)
 * and the AI state per chat. Imported by the inbox module and by the flows
 * module, so neither imports the other. Its dependencies (Prisma, messaging,
 * Redis, storage, audit) are global modules.
 */
@Module({
  providers: [CrmConversationsService, CrmAgentStateService],
  exports: [CrmConversationsService, CrmAgentStateService],
})
export class CrmAgentModule {}
