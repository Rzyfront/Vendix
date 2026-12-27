import { Controller, Get, UseGuards } from '@nestjs/common';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { FiscalEstablishmentsService } from '../../../store/invoicing/establishments/fiscal-establishments.service';

/** QUI-1451 · Los tres documentos de la organización y sus establecimientos. */
@Controller('organization/invoicing/establishments')
@UseGuards(PermissionsGuard)
export class OrgFiscalEstablishmentsController {
  constructor(
    private readonly establishments: FiscalEstablishmentsService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:invoicing:dian:read')
  async findAll() {
    return this.response_service.success(
      await this.establishments.getForOrganization(),
    );
  }
}
