import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  inboxVisibility,
  resolveInboxViewer,
} from '../../customers/crm/conversations/crm-inbox-viewer';
import {
  AiToolPendingCall,
  WorkflowCapabilityToolsService,
  WorkflowToolApprover,
} from '../engine/capabilities/workflow-capability-tools.service';
import { RejectAiToolCallDto } from '../dto/workflow-ai-tool-call.dto';
import { pendingInstancesOfConversation } from './workflow-whatsapp-conversation';

/**
 * QUI-1215 (P1 A) · What the AI of a flow asked permission for in a WhatsApp
 * chat, decided from the inbox. Reuses the approval ledger of the AI step
 * (QUI-1225): listing needs to see the chat; deciding needs
 * `store:crm_inbox:manage` plus the capability permission (or being the
 * owner), and an approved call runs once, as the flow's publisher.
 *
 *   GET  /store/customers/crm/conversations/:id/agent/pending-actions
 *   POST /store/customers/crm/conversations/:id/agent/pending-actions/:instanceId/:callKey/confirm
 *   POST /store/customers/crm/conversations/:id/agent/pending-actions/:instanceId/:callKey/reject
 */
@Controller('store/customers/crm/conversations')
@UseGuards(PermissionsGuard)
export class WorkflowWhatsappInboxController {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly toolCalls: WorkflowCapabilityToolsService,
    private readonly response: ResponseService,
  ) {}

  @Get(':id/agent/pending-actions')
  @Permissions('store:crm_inbox:read')
  async pending(@Param('id', ParseIntPipe) id: number) {
    const instances = await this.instancesOf(id);
    const approver = this.approver();
    const lists = await Promise.all(
      instances.map((instanceId) => this.toolCalls.listPending(instanceId, approver)),
    );
    const data: AiToolPendingCall[] = lists
      .flat()
      .sort((a, b) => new Date(a.requested_at).getTime() - new Date(b.requested_at).getTime());
    return this.response.success(data);
  }

  @Post(':id/agent/pending-actions/:instanceId/:callKey/confirm')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async confirm(
    @Param('id', ParseIntPipe) id: number,
    @Param('instanceId', ParseIntPipe) instanceId: number,
    @Param('callKey') callKey: string,
  ) {
    await this.assertOfConversation(id, instanceId);
    return this.response.success(
      await this.toolCalls.confirmPending(instanceId, callKey, this.approver()),
      'Acción aprobada',
    );
  }

  @Post(':id/agent/pending-actions/:instanceId/:callKey/reject')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async reject(
    @Param('id', ParseIntPipe) id: number,
    @Param('instanceId', ParseIntPipe) instanceId: number,
    @Param('callKey') callKey: string,
    @Body() dto: RejectAiToolCallDto,
  ) {
    await this.assertOfConversation(id, instanceId);
    return this.response.success(
      await this.toolCalls.rejectPending(instanceId, callKey, this.approver(), dto.reason),
      'Acción rechazada',
    );
  }

  /** Active requests of a chat the caller can see (404 otherwise, like the inbox). */
  private async instancesOf(conversationId: number): Promise<number[]> {
    const viewer = resolveInboxViewer();
    const conversation = await this.prisma.crm_conversations.findFirst({
      where: { id: conversationId, store_id: viewer.store_id, ...inboxVisibility(viewer) },
      select: { id: true },
    });
    if (!conversation) throw new VendixHttpException(ErrorCodes.CRM_INBOX_001);
    return pendingInstancesOfConversation(
      this.prisma.withoutScope() as never,
      viewer.store_id,
      conversationId,
    );
  }

  private async assertOfConversation(conversationId: number, instanceId: number): Promise<void> {
    if (!(await this.instancesOf(conversationId)).includes(instanceId)) {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_001);
    }
  }

  private approver(): WorkflowToolApprover {
    const c = RequestContextService.getContext();
    if (!c?.user_id) throw new VendixHttpException(ErrorCodes.CRM_INBOX_001);
    return {
      userId: c.user_id,
      permissions: c.permissions ?? [],
      isOwner: !!c.is_owner || !!c.is_super_admin,
    };
  }
}
