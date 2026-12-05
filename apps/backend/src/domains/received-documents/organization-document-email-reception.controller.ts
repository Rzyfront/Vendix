import { BadRequestException, Body, Controller, Get, Header, HttpCode, HttpStatus, Inject, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { OrganizationPrismaService } from '../../prisma/services/organization-prisma.service';
import { RequestContextService } from '../../common/context/request-context.service';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { SkipSubscriptionGate } from '../store/subscriptions/decorators/skip-subscription-gate.decorator';
import { OrgStoreOperationsGate } from '../organization/accounting/org-store-operations.gate';
import { ResponseService } from '../../common/responses/response.service';
import { ErrorCodes } from '../../common/errors/error-codes';
import { VendixHttpException } from '../../common/errors/vendix-http.exception';
import { ReceivedDocumentsContextService, ReceivedDocumentsReadContext } from './services/received-documents-context.service';
import { DocumentEmailGmailCodeService } from './services/document-email-gmail-code.service';
import { DocumentEmailHistoryService } from './services/document-email-history.service';
import { DocumentEmailInboxService } from './services/document-email-inbox.service';
import { ActivateDocumentEmailInboxDto, DiscardDocumentEmailMessageDto, DocumentEmailMessageVersionDto, OrganizationDocumentEmailMessagesQueryDto, OrganizationDocumentEmailQueryDto, RotateDocumentEmailAddressDto, UpdateDocumentEmailInboxDto } from './dto/document-email-reception.dto';

const READ = 'organization:invoicing:received:read';
const CONFIGURE = 'organization:invoicing:received:connections:configure';
const SYNC = 'organization:invoicing:received:connections:sync';

/**
 * Organization mirror of the store email-reception rail. The inbox is per store,
 * so every call requires the establishment (`store_id`). The store services only
 * accept store-shaped contexts, so the organization read context of the chosen
 * store is passed with `is_organization: false`.
 *
 * B2 · P1-1: `StoreOperationsGuard` only covers `/api/store/`, so the writes the
 * store panel gates (activate, rotate address, retry) check the chosen store's
 * subscription here (`writableStoreContext`). The two writes the store panel
 * exempts with `@SkipSubscriptionGate()` (update configuration, e.g. switch the
 * inbox off, and discard a message) stay open here too: same rule as the store.
 */
@Controller('organization/invoicing/received-documents/email-reception')
@UseGuards(PermissionsGuard)
export class OrganizationDocumentEmailReceptionController {
  @Inject(DocumentEmailGmailCodeService)
  private readonly gmail!: DocumentEmailGmailCodeService;

  @Inject(DocumentEmailHistoryService)
  private readonly history!: DocumentEmailHistoryService;

  constructor(
    private readonly inboxes: DocumentEmailInboxService,
    private readonly contexts: ReceivedDocumentsContextService,
    private readonly responses: ResponseService,
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly storeGate: OrgStoreOperationsGate,
  ) {}

  @Get('status')
  @Permissions(READ)
  async status(@Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.success(await this.inboxes.status(await this.storeContext(query.store_id)));
  }

  @Get('configuration')
  @Permissions(CONFIGURE)
  async configuration(@Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.success(await this.inboxes.configuration(await this.storeContext(query.store_id)));
  }

  @Post('activate')
  @HttpCode(HttpStatus.OK)
  @Permissions(CONFIGURE)
  async activate(@Body() dto: ActivateDocumentEmailInboxDto, @Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.success(await this.inboxes.activate(await this.writableStoreContext(query.store_id), dto));
  }

  @Patch('configuration')
  @SkipSubscriptionGate()
  @Permissions(CONFIGURE)
  async update(@Body() dto: UpdateDocumentEmailInboxDto, @Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.updated(await this.inboxes.update(await this.storeContext(query.store_id), dto));
  }

  @Post('rotate-address')
  @HttpCode(HttpStatus.OK)
  @Permissions(CONFIGURE)
  async rotate(@Body() dto: RotateDocumentEmailAddressDto, @Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.updated(await this.inboxes.rotateAddress(await this.writableStoreContext(query.store_id), dto));
  }

  @Get('gmail-code')
  @Header('Cache-Control', 'private, no-store')
  @Header('Pragma', 'no-cache')
  @Permissions(CONFIGURE)
  async gmailCode(@Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.success(await this.gmail.current(await this.storeContext(query.store_id)));
  }

  @Get('messages')
  @Permissions(READ)
  async messages(@Query() query: OrganizationDocumentEmailMessagesQueryDto) {
    const { store_id, ...filters } = query;
    const result = await this.history.list(await this.storeContext(store_id), filters);
    return this.responses.paginated(result.data, result.total, result.page, result.limit);
  }

  @Get('messages/:id')
  @Permissions(READ)
  async message(@Param('id', ParseIntPipe) id: number, @Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.success(await this.history.detail(await this.storeContext(query.store_id), id));
  }

  @Post('messages/:id/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions(SYNC)
  async retryMessage(@Param('id', ParseIntPipe) id: number, @Body() dto: DocumentEmailMessageVersionDto, @Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.success(await this.history.retry(await this.writableStoreContext(query.store_id), id, dto));
  }

  @Post('messages/:id/discard')
  @HttpCode(HttpStatus.OK)
  @SkipSubscriptionGate()
  @Permissions(CONFIGURE)
  async discardMessage(@Param('id', ParseIntPipe) id: number, @Body() dto: DiscardDocumentEmailMessageDto, @Query() query: OrganizationDocumentEmailQueryDto) {
    return this.responses.updated(await this.history.discard(await this.storeContext(query.store_id), id, dto));
  }

  /** `storeContext` + the store's subscription gate (same codes as the store panel). */
  private async writableStoreContext(storeId?: number): Promise<ReceivedDocumentsReadContext> {
    const context = await this.storeContext(storeId);
    await this.storeGate.assertStoreOperable(storeId as number);
    return context;
  }

  /** Requires the establishment; a store of another organization answers 404 (never reveals existence). */
  private async storeContext(storeId?: number): Promise<ReceivedDocumentsReadContext> {
    if (storeId == null) {
      throw new BadRequestException('Selecciona un establecimiento para operar su buzón de correo de documentos recibidos.');
    }
    // Ownership first, with the organization-scoped client filtered by the
    // token's organization: another organization's store is a 404 that does
    // not reveal it exists (F7-R1).
    const organizationId = RequestContextService.getOrganizationId();
    const store = organizationId
      ? await this.orgPrisma.stores.findFirst({
          where: { id: storeId, organization_id: organizationId, is_active: true },
          select: { id: true },
        })
      : null;
    if (!store) throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    const context = await this.contexts.resolveOrganizationRead(store.id);
    return { ...context, is_organization: false };
  }
}
