import {
  Controller,
  Get,
  HttpCode,
  Logger,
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
  private readonly logger = new Logger(ApiPartnerOffboardingController.name);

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

  /**
   * Streams the ZIP straight to the response (never built in memory). The
   * ownership check runs first, so a 403/404 is still a normal JSON error.
   */
  @Get('documents.zip')
  @Permissions('organization:invoicing:read')
  async documentsZip(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Res() res: Response,
  ): Promise<void> {
    const target = await this.offboarding.documentsZipTarget(storeId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${target.filename}"`);
    try {
      await this.offboarding.writeDocumentsZip(target, res);
    } catch (err) {
      // Headers and part of the ZIP may already be out: the response was
      // destroyed, so the client sees a cut download instead of a bad file.
      this.logger.error(`ZIP del comercio ${storeId} interrumpido: ${(err as Error)?.message ?? err}`);
    }
  }
}
