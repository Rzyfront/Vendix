import { Body, Controller, HttpCode, HttpStatus, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { PaymentValidationRevertService } from '../services/payment-validation-revert.service';
import { RevertValidationDto } from '../dto/revert-validation.dto';

/**
 * QUI-1197 — «Revertir validación»: solo administradores (igual que
 * `cancel-payment` de la orden) además del permiso de validar.
 */
@Controller('store/payment-center')
@UseGuards(PermissionsGuard)
export class PaymentCenterRevertController {
  constructor(
    private readonly revertService: PaymentValidationRevertService,
    private readonly responseService: ResponseService,
  ) {}

  @Post('payments/:ref/revert')
  @Permissions('store:payments:validate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'OWNER', 'ADMIN')
  async revert(
    @Param('ref') ref: string,
    @Body() dto: RevertValidationDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const cancelledBy = req.user?.email || req.user?.id?.toString() || 'unknown';
    const result = await this.revertService.revert(ref, dto, cancelledBy);
    return this.responseService.success(result, 'Validación revertida');
  }
}
