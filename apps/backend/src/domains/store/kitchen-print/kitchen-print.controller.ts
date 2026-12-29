import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { VENDIX_PRINT_PERMISSIONS } from '../vendix-print/vendix-print.constants';
import {
  FinishKitchenPrintDto,
  KitchenPrintDeviceKeyDto,
  KitchenPrintOrderQueryDto,
  KitchenPrintStatusQueryDto,
  MarkKitchenPrintDeviceDto,
} from './kitchen-print.dto';
import { KitchenPrintService } from './kitchen-print.service';

/**
 * QUI-1484 — comandas que salen solas. Mismos permisos de Vendix Print: elegir
 * qué equipo imprime pide `manage`; imprimir y resolver una falla, `print`.
 */
@Controller('store/kitchen-print')
@UseGuards(PermissionsGuard)
export class KitchenPrintController {
  constructor(
    private readonly print: KitchenPrintService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('status')
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async status(@Query() query: KitchenPrintStatusQueryDto) {
    return this.responseService.success(await this.print.status(query.device_key));
  }

  @Get('orders/:orderId')
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async orderStatus(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Query() query: KitchenPrintOrderQueryDto,
  ) {
    return this.responseService.success(await this.print.orderStatus(orderId, query.ticket_ids));
  }

  @Put('device')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async markDevice(@Body() dto: MarkKitchenPrintDeviceDto) {
    return this.responseService.updated(
      await this.print.markDevice(dto.device_key, dto.name),
      'Este equipo imprime las comandas',
    );
  }

  @Delete('device')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async unmarkDevice(@Query() query: KitchenPrintStatusQueryDto) {
    return this.responseService.success(
      await this.print.unmarkDevice(query.device_key),
      'Ningún equipo imprime las comandas',
    );
  }

  /** El equipo marcado pide lo que le toca imprimir. */
  @Post('device/claim')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async claim(@Body() dto: KitchenPrintDeviceKeyDto) {
    return this.responseService.success(await this.print.claimForDevice(dto.device_key));
  }

  @Post('tasks/:id/take')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async take(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.print.take(id));
  }

  @Post('tasks/:id/finish')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async finish(@Param('id', ParseIntPipe) id: number, @Body() dto: FinishKitchenPrintDto) {
    await this.print.finish(id, dto.claim_id, dto.ok, dto.error);
    return this.responseService.success(null);
  }

  @Post('tasks/:id/retry')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async retry(@Param('id', ParseIntPipe) id: number) {
    await this.print.retry(id);
    return this.responseService.success(null, 'Comanda enviada de nuevo');
  }

  @Post('tasks/:id/confirm-printed')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async confirmPrinted(@Param('id', ParseIntPipe) id: number) {
    await this.print.confirmPrinted(id);
    return this.responseService.success(null, 'Impresión confirmada');
  }

  @Post('tasks/:id/discard')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async discard(@Param('id', ParseIntPipe) id: number) {
    await this.print.discard(id);
    return this.responseService.success(null, 'Comanda descartada');
  }
}
