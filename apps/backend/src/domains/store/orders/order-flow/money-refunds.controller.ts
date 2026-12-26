import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import {
  CreateMoneyRefundDto,
  DiscountRefundDto,
  PreviewMoneyRefundDto,
} from './dto/refund-money.dto';
import { ReturnedMoneyService } from './services/returned-money.service';

/** QUI-1397 — devolver dinero sin producto y decidir qué pasa con el pedido. */
@Controller('store/orders/:orderId/flow')
@UseGuards(PermissionsGuard)
export class MoneyRefundsController {
  constructor(
    private readonly returnedMoney: ReturnedMoneyService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('refund/money')
  @Permissions('store:orders:order_flow:read')
  async options(@Param('orderId', ParseIntPipe) orderId: number) {
    return this.responseService.success(await this.returnedMoney.getOptions(orderId));
  }

  @Post('refund/money/preview')
  @Permissions('store:orders:order_flow:read')
  @HttpCode(HttpStatus.OK)
  async preview(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: PreviewMoneyRefundDto,
  ) {
    return this.responseService.success(await this.returnedMoney.preview(orderId, dto));
  }

  @Post('refund/money')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async refund(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: CreateMoneyRefundDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.responseService.success(
      await this.returnedMoney.refund(orderId, dto, req.user as { id: number }),
      'Dinero devuelto',
    );
  }

  /** Mismo permiso que devolver. */
  @Patch('refunds/:refundId/discount')
  @Permissions('store:orders:order_flow:create')
  async markAsDiscount(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('refundId', ParseIntPipe) refundId: number,
    @Body() dto: DiscountRefundDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.responseService.success(
      await this.returnedMoney.markAsDiscount(
        orderId, refundId, dto.reason, (req.user as { id: number }).id,
      ),
      'La devolución quedó como descuento',
    );
  }
}
