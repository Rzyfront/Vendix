import {
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ApiPartnerOffboardingService } from './offboarding.service';

/**
 * «Dar de baja» a comercio and the ZIP of its documents (S6, C6, P30 = A).
 * 403 if the organization is not `API_PARTNER`; 404 for a store of another
 * organization.
 */
@Controller('organization/api-partner/merchants/:storeId')
@UseGuards(PermissionsGuard)
export class ApiPartnerOffboardingController {
  constructor(
    private readonly offboarding: ApiPartnerOffboardingService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('offboarding')
  @Permissions('organization:stores:read')
  async status(@Param('storeId', ParseIntPipe) storeId: number) {
    return this.responseService.success(await this.offboarding.status(storeId));
  }

  /** Does not renew, revokes the keys, keeps the documents. Idempotent. */
  @Post('offboard')
  @HttpCode(200)
  @Permissions('organization:stores:update')
  async offboard(@Param('storeId', ParseIntPipe) storeId: number) {
    return this.responseService.success(
      await this.offboarding.offboard(storeId),
      'Comercio dado de baja: no se renueva y sus llaves quedaron revocadas. Sus documentos se conservan.',
    );
  }

  @Get('documents.zip')
  @Permissions('organization:invoicing:read')
  async documentsZip(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Res() res: Response,
  ): Promise<void> {
    const zip = await this.offboarding.documentsZip(storeId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zip.filename}"`);
    res.send(zip.buffer);
  }
}
