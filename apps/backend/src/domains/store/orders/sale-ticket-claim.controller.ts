import { Body, Controller, HttpCode, HttpStatus, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { ClaimSaleTicketDto } from './dto/claim-sale-ticket.dto';
import { SaleTicketClaimService } from './services/sale-ticket-claim.service';

@Controller('store/orders')
@UseGuards(PermissionsGuard)
export class SaleTicketClaimController {
  constructor(
    private readonly claims: SaleTicketClaimService,
    private readonly responseService: ResponseService,
  ) {}

  /** Mismos permisos que pedir el documento para imprimirlo (`print-formats/resolve-for-document`). */
  @Post(':id/sale-ticket/claim')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:pos:access', 'store:orders:read')
  async claim(@Param('id', ParseIntPipe) id: number, @Body() dto: ClaimSaleTicketDto) {
    return this.responseService.success(await this.claims.claim(id, dto));
  }
}
