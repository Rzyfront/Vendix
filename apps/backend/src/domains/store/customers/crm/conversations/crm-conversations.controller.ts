import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  MessageEvent,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Sse,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { tmpdir } from 'os';
import { Observable, interval, map, merge } from 'rxjs';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { CrmConversationsService } from './crm-conversations.service';
import { CrmAttachmentUploadInterceptor } from './crm-attachment-upload.interceptor';
import { CrmAttachmentsService, CrmUploadedFile } from './crm-attachments.service';
import { CRM_ATTACHMENT_MAX_BYTES } from './crm-message-attachments';
import {
  AssignCrmConversationDto,
  CreateCrmNoteDto,
  CrmConversationsQueryDto,
  CrmMessagesQueryDto,
  SendCrmMessageDto,
  UploadCrmAttachmentDto,
} from './dto/crm-conversations.dto';

/**
 * Store inbox (PLAN-CRM §4.3).
 *
 *   GET   /store/customers/crm/conversations              list + filters
 *   GET   /store/customers/crm/conversations/stats        counters
 *   GET   /store/customers/crm/conversations/stream       SSE
 *   GET   /store/customers/crm/conversations/:id          detail + 24 h window
 *   GET   /store/customers/crm/conversations/:id/messages cursor pagination
 *   POST  /store/customers/crm/conversations/:id/messages text, file or template (202)
 *   POST  /store/customers/crm/conversations/:id/attachments photo, video, audio, document or sticker to send
 *   POST  /store/customers/crm/conversations/:id/notes    internal note
 *   POST  /store/customers/crm/conversations/read-all     mark the filtered WhatsApp chats as read
 *   POST  /store/customers/crm/conversations/:id/read
 *   POST  /store/customers/crm/conversations/:id/close
 *   POST  /store/customers/crm/conversations/:id/reopen
 *   PATCH /store/customers/crm/conversations/:id/assign
 *   GET   /store/customers/crm/conversations/:id/agent         AI state (QUI-1215)
 *   POST  /store/customers/crm/conversations/:id/agent/pause   stop the AI in the chat
 *   POST  /store/customers/crm/conversations/:id/agent/resume  give the chat back to the AI
 *
 * Without `store:crm_inbox:assign` a user only sees what is assigned to them;
 * the service applies that rule, the guard only checks the permission.
 */
@Controller('store/customers/crm/conversations')
@UseGuards(PermissionsGuard)
export class CrmConversationsController {
  constructor(
    private readonly service: CrmConversationsService,
    private readonly response: ResponseService,
    private readonly attachments: CrmAttachmentsService,
  ) {}

  @Get()
  @Permissions('store:crm_inbox:read')
  async list(@Query() query: CrmConversationsQueryDto) {
    const { data, total, page, limit } = await this.service.list(query);
    return this.response.paginated(data, total, page, limit);
  }

  @Get('stats')
  @Permissions('store:crm_inbox:read')
  async stats() {
    return this.response.success(await this.service.stats());
  }

  /**
   * Ids and states only; the client re-reads through the REST endpoints.
   * No `@Query()` DTO: EventSource authenticates with `?token=` and the
   * global whitelist pipe would reject that property.
   */
  @Sse('stream')
  @Permissions('store:crm_inbox:read')
  stream(): Observable<MessageEvent> {
    const events$ = this.service.stream().pipe(
      map(
        (event) =>
          ({ type: event.type, data: JSON.stringify(event) }) as MessageEvent,
      ),
    );
    // Keep-alive so proxies do not idle-close the stream and a dirty
    // disconnect surfaces as a closed request.
    const heartbeat$ = interval(30_000).pipe(
      map(() => ({ data: `: heartbeat ${Date.now()}` }) as MessageEvent),
    );
    return merge(events$, heartbeat$);
  }

  @Get(':id')
  @Permissions('store:crm_inbox:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.findOne(id));
  }

  @Get(':id/messages')
  @Permissions('store:crm_inbox:read')
  async messages(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: CrmMessagesQueryDto,
  ) {
    const { data, meta } = await this.service.messages(id, query);
    return this.response.success(data, 'Messages retrieved', meta);
  }

  @Post(':id/messages')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('store:crm_inbox:manage')
  async send(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SendCrmMessageDto,
  ) {
    return this.response.success(
      await this.service.send(id, dto),
      'Message queued',
    );
  }

  /** QUI-1524 · Stores the file; it goes out when its `key` is sent as a message. */
  @Post(':id/attachments')
  @Permissions('store:crm_inbox:manage')
  @UseInterceptors(
    CrmAttachmentUploadInterceptor,
    FileInterceptor('file', {
      dest: tmpdir(),
      limits: { fileSize: CRM_ATTACHMENT_MAX_BYTES.document, files: 1 },
    }),
  )
  async uploadAttachment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UploadCrmAttachmentDto,
    @UploadedFile() file: CrmUploadedFile | undefined,
  ) {
    return this.response.created(await this.attachments.upload(id, dto.type, file));
  }

  @Post(':id/notes')
  @Permissions('store:crm_inbox:manage')
  async addNote(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCrmNoteDto,
  ) {
    return this.response.created(
      await this.service.addNote(id, dto.body, dto.client_request_id),
    );
  }

  /** QUI-1537 · Takes the filters of the list, in the query like the list. */
  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:read')
  async markAllRead(@Query() query: CrmConversationsQueryDto) {
    return this.response.success(await this.service.markAllRead(query));
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:read')
  async markRead(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.markRead(id));
  }

  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async close(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.close(id));
  }

  @Post(':id/reopen')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async reopen(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.reopen(id));
  }

  @Get(':id/agent')
  @Permissions('store:crm_inbox:read')
  async agentState(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.agentStateOf(id));
  }

  @Post(':id/agent/pause')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async pauseAgent(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.pauseAgent(id), 'IA en pausa en este chat');
  }

  @Post(':id/agent/resume')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async resumeAgent(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.resumeAgent(id), 'La IA retoma este chat');
  }

  @Patch(':id/assign')
  @Permissions('store:crm_inbox:assign')
  async assign(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignCrmConversationDto,
  ) {
    return this.response.updated(
      await this.service.assign(id, dto.assigned_user_id),
    );
  }
}
