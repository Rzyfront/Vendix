import { Controller, Get, UseGuards } from '@nestjs/common';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { FiscalEstablishmentsService } from './fiscal-establishments.service';

/** QUI-1451 · La tienda ve, sin poder cambiarla, su facturación. */
@Controller('store/invoicing/establishment')
@UseGuards(PermissionsGuard)
export class StoreFiscalEstablishmentController {
  constructor(
    private readonly establishments: FiscalEstablishmentsService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('invoicing:read')
  async getOwn() {
    return this.response_service.success(
      await this.establishments.getForStore(),
    );
  }
}
