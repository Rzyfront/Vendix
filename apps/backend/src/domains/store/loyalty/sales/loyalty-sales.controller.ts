import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { LoyaltyPreviewDto } from '../dto/loyalty-sales.dto';
import { LoyaltySalesService } from './loyalty-sales.service';

/** La tarjeta de fidelidad en las pantallas de venta. */
@Controller('store/loyalty')
@UseGuards(PermissionsGuard)
@Permissions('store:loyalty:read')
export class LoyaltySalesController {
  constructor(
    private readonly sales: LoyaltySalesService,
    private readonly response: ResponseService,
  ) {}

  @Get('orders/:id')
  async order(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.sales.order(currentStore(), id));
  }

  /** Solo calcula: no crea ni reserva nada. */
  @Post('preview')
  @HttpCode(200)
  async preview(@Body() dto: LoyaltyPreviewDto) {
    return this.response.success(await this.sales.preview(currentStore(), dto));
  }
}

function currentStore(): number {
  const store_id = RequestContextService.getStoreId();
  if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
  return store_id;
}
