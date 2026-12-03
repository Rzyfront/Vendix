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
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../common/decorators/industry-module.decorator';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  API_KEYS_MANAGE_PERMISSION,
  WORKFLOW_API_KEY_SCOPES,
} from './api-key.constants';
import { isStorePanelApiKey } from './api-key.util';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { StoreApiKeysService } from './store-api-keys.service';

/**
 * API keys of the store. JWT only: an API key can never manage API keys.
 *
 * Only Flujos keys (`workflows:*`, `live`) are managed here. Fiscal scopes and
 * `test` keys are managed only from the partner app
 * (`organization/stores/:storeId/api-keys`, H11): they are left out of the
 * list, and creating or revoking one is a 403 API_KEY_PARTNER_PANEL_ONLY.
 */
@Controller('store/integrations/api-keys')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('flows')
export class StoreApiKeysController {
  constructor(
    private readonly keys: StoreApiKeysService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions(API_KEYS_MANAGE_PERMISSION)
  async list() {
    const rows = await this.keys.list();
    return this.responseService.success(rows.filter(isStorePanelApiKey));
  }

  /** The `secret` in the response is shown once and cannot be recovered. */
  @Post()
  @Permissions(API_KEYS_MANAGE_PERMISSION)
  async create(@Body() dto: CreateApiKeyDto) {
    const nonWorkflowScope = (dto.scopes ?? []).some(
      (s) => !(WORKFLOW_API_KEY_SCOPES as readonly string[]).includes(s),
    );
    if (nonWorkflowScope || dto.environment === 'test') {
      throw new VendixHttpException(ErrorCodes.API_KEY_PARTNER_PANEL_ONLY);
    }
    return this.responseService.created(
      await this.keys.create(dto),
      'API key creada. Copia el secreto ahora: no se volverá a mostrar.',
    );
  }

  @Delete(':id')
  @HttpCode(200)
  @Permissions(API_KEYS_MANAGE_PERMISSION)
  async revoke(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.updated(
      await this.keys.revoke(id, new Date(), isStorePanelApiKey),
      'API key revocada',
    );
  }
}
