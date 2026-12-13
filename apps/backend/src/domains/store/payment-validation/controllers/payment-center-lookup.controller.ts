import { Controller, Get, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { PaymentCenterLookupService } from '../services/payment-center-lookup.service';

/** QUI-1197 — datos de apoyo del módulo Pagos (`store:payments:view`). */
@Controller('store/payment-center')
@UseGuards(PermissionsGuard)
export class PaymentCenterLookupController {
  constructor(
    private readonly lookup: PaymentCenterLookupService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('bank-accounts')
  @Permissions('store:payments:view')
  async bankAccounts() {
    return this.responseService.success(await this.lookup.bankAccounts(), 'Cuentas bancarias obtenidas');
  }
}
