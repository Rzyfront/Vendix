import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import {
  API_KEYS_MANAGE_PERMISSION,
  API_PARTNER_ACCOUNT_TYPE,
  WORKFLOW_API_KEY_SCOPES,
} from './api-key.constants';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import {
  ApiKeyOwnerScope,
  StoreApiKeysService,
} from './store-api-keys.service';

/**
 * API keys of one store of the caller's organization, managed from the
 * organization level (the partner app: «Llaves» of each comercio, S7).
 *
 * JWT only (an API key can never manage API keys). The store comes from the
 * path and MUST belong to the organization of the JWT; otherwise 404, the
 * same answer as a key that does not exist. Only fiscal scopes
 * (`fiscal:documents:*`) can be created here: Flujos keys stay in the store
 * panel, behind its `flows` industry lock. Fiscal keys and `test` keys can only
 * be created by an `API_PARTNER` organization (H11); any other organization
 * gets a 403 API_KEY_PARTNER_PANEL_ONLY.
 *
 * List and revoke cover every key of the store, Flujos ones included, even
 * though Flujos keys are never created here: the organization owns its stores'
 * keys, so it must be able to see them all and cut off a leaked one without
 * going into each store panel. Revoking only takes access away.
 */
@Controller('organization/stores/:storeId/api-keys')
@UseGuards(PermissionsGuard)
export class OrganizationStoreApiKeysController {
  constructor(
    private readonly keys: StoreApiKeysService,
    private readonly prisma: GlobalPrismaService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions(API_KEYS_MANAGE_PERMISSION)
  async list(@Param('storeId', ParseIntPipe) storeId: number) {
    return this.inStore(storeId, (owner) => this.keys.listFor(owner)).then(
      (rows) => this.responseService.success(rows),
    );
  }

  /** The `secret` in the response is shown once and cannot be recovered. */
  @Post()
  @Permissions(API_KEYS_MANAGE_PERMISSION)
  async create(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Body() dto: CreateApiKeyDto,
  ) {
    if (
      (dto.scopes ?? []).some((s) =>
        (WORKFLOW_API_KEY_SCOPES as readonly string[]).includes(s),
      )
    ) {
      throw new VendixHttpException(ErrorCodes.API_KEY_SCOPE_INVALID);
    }
    const row = await this.inStore(storeId, async (owner) => {
      await this.assertPartnerOrganization(owner.organization_id);
      return this.keys.createFor(owner, dto);
    });
    return this.responseService.created(
      row,
      'API key creada. Copia el secreto ahora: no se volverá a mostrar.',
    );
  }

  @Delete(':id')
  @HttpCode(200)
  @Permissions(API_KEYS_MANAGE_PERMISSION)
  async revoke(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    const row = await this.inStore(storeId, (owner) =>
      this.keys.revokeFor(owner, id),
    );
    return this.responseService.updated(row, 'API key revocada');
  }

  /**
   * Fiscal keys and `test` keys are a Vendix Factura API product (H11): only an
   * `API_PARTNER` organization creates them. Every key created here is fiscal
   * (Flujos scopes are rejected above), so a non-partner organization cannot
   * create any key from this controller.
   */
  private async assertPartnerOrganization(organizationId: number) {
    const org = await this.prisma.organizations.findUnique({
      where: { id: organizationId },
      select: { account_type: true },
    });
    if (
      (org?.account_type as string | undefined) !== API_PARTNER_ACCOUNT_TYPE
    ) {
      throw new VendixHttpException(ErrorCodes.API_KEY_PARTNER_PANEL_ONLY);
    }
  }

  /**
   * Checks the store belongs to the caller's organization and runs `fn` with
   * that store in the request context (the store-scoped Prisma client filters
   * by it). Isolated run: the forged context never leaks to other requests.
   */
  private async inStore<T>(
    storeId: number,
    fn: (owner: ApiKeyOwnerScope) => Promise<T>,
  ): Promise<T> {
    const ctx = RequestContextService.getContext();
    if (!ctx?.organization_id || !ctx.user_id) {
      throw new VendixHttpException(ErrorCodes.API_KEY_NOT_FOUND);
    }
    const store = await this.prisma.stores.findFirst({
      where: { id: storeId, organization_id: ctx.organization_id },
      select: { id: true },
    });
    if (!store) throw new VendixHttpException(ErrorCodes.API_KEY_NOT_FOUND);
    const owner: ApiKeyOwnerScope = {
      store_id: store.id,
      organization_id: ctx.organization_id,
      user_id: ctx.user_id,
    };
    return RequestContextService.runIsolated(
      { ...ctx, store_id: store.id },
      () => fn(owner),
    );
  }
}
