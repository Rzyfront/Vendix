import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { IndustryModuleGuard } from '../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../common/decorators/industry-module.decorator';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { ScheduledOrdersService } from './scheduled-orders.service';
import { ScheduledOrderProductionService } from './scheduled-order-production.service';
import {
  AgendaQueryDto,
  ProductionListQueryDto,
  RescheduleDto,
  ScheduleExistingOrderDto,
  TransitionScheduleDto,
} from './dto/scheduled-orders.dto';

/**
 * Agenda, transiciones y reprogramación. Se registra DESPUÉS de
 * `FulfillmentExceptionsController` para que `GET availability|exceptions`
 * no caiga en `GET :id`.
 */
@Controller('store/scheduled-orders')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('orders_scheduled')
export class ScheduledOrdersController {
  constructor(
    private readonly scheduledOrders: ScheduledOrdersService,
    private readonly production: ScheduledOrderProductionService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('agenda')
  @Permissions('store:scheduled_orders:read')
  async agenda(@Query() query: AgendaQueryDto) {
    const rows = await this.scheduledOrders.getAgenda(query);
    return this.responseService.success(rows, 'Agenda obtenida');
  }

  /** Lista imprimible de producción del día (antes de `:id`). */
  @Get('production-list')
  @Permissions('store:scheduled_orders:read')
  async productionList(@Query() query: ProductionListQueryDto) {
    const list = await this.production.productionList(query.date);
    return this.responseService.success(list, 'Lista de producción obtenida');
  }

  /**
   * QUI-1012: programar desde el detalle de la orden una venta hecha sin
   * programación (antes de `:id`).
   */
  @Post('orders/:orderId')
  @Permissions('store:scheduled_orders:create')
  async scheduleExistingOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: ScheduleExistingOrderDto,
  ) {
    const row = await this.scheduledOrders.scheduleExistingOrder(orderId, dto);
    return this.responseService.success(row, 'Pedido programado');
  }

  @Get(':id')
  @Permissions('store:scheduled_orders:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const row = await this.scheduledOrders.findOne(id);
    return this.responseService.success(row, 'Pedido programado obtenido');
  }

  @Patch(':id/status')
  @Permissions('store:scheduled_orders:update')
  async transition(@Param('id', ParseIntPipe) id: number, @Body() dto: TransitionScheduleDto) {
    const row = await this.scheduledOrders.transition(id, dto.status, dto.note);
    return this.responseService.success(row, 'Estado actualizado');
  }

  /** QUI-989: manda a KDS los platos no producibles del pedido el día de la producción. */
  @Post(':id/send-to-kitchen')
  @Permissions('store:scheduled_orders:update')
  async sendToKitchen(@Param('id', ParseIntPipe) id: number) {
    const result = await this.production.sendToKitchen(id);
    return this.responseService.success(result, 'Pedido enviado a cocina');
  }

  @Patch(':id/reschedule')
  @Permissions('store:scheduled_orders:reschedule')
  async reschedule(@Param('id', ParseIntPipe) id: number, @Body() dto: RescheduleDto) {
    const row = await this.scheduledOrders.reschedule(id, dto);
    return this.responseService.success(row, 'Pedido reprogramado');
  }
}
