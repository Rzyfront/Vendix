import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ManufacturingOrdersService } from './manufacturing-orders.service';
import {
  ProductionListUser,
  ProductionOrdersListService,
} from './production-orders-list.service';
import {
  BatchDocumentUser,
  ManufacturingBatchDocumentService,
} from './batch-document/manufacturing-batch-document.service';
import {
  CompleteManufacturingOrderDto,
  CreateManufacturingOrderDto,
  ManufacturingOrderQueryDto,
  ProductionOrdersListQueryDto,
  UpdateManufacturingOrderDto,
} from '../dto';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../common/decorators/industry-module.decorator';
import { ProductionOrdersService } from '../../production/production-orders.service';
import { ProductionSseService } from '../../production/production-sse.service';
import { ProductionDayQueryDto, ProductionSuppliesQueryDto } from '../../production/dto';

/**
 * Órdenes de producción de manufactura.
 * Las acciones release/start/complete/cancel exigen `orders:update`.
 * Sin try/catch: las excepciones llegan al filtro global con su status real.
 */
@Controller('store/manufacturing/orders')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('manufacturing_orders')
export class ManufacturingOrdersController {
  constructor(
    private readonly ordersService: ManufacturingOrdersService,
    private readonly responseService: ResponseService,
    private readonly productionOrders: ProductionOrdersService,
    private readonly productionSse: ProductionSseService,
    private readonly batchDocument: ManufacturingBatchDocumentService,
    private readonly ordersList: ProductionOrdersListService,
  ) {}

  /**
   * QUI-996 — the shared production list of one day, read from Planta. Same
   * data as `store/production-orders/day`, but behind this controller's
   * `manufacturing_orders` industry guard so a manufacturing store can use it.
   */
  @Get('day')
  @Permissions('store:manufacturing:orders:read')
  async findDay(@Query() query: ProductionDayQueryDto) {
    const result = await this.productionOrders.findDay(query, 'plant');
    return this.responseService.success(result, 'Lista de producción del día obtenida');
  }

  /**
   * S4 — planned vs consumed supplies of one day, read from Planta (same data
   * as `store/production-orders/day/supplies`, behind this controller's
   * `manufacturing_orders` industry guard).
   */
  @Get('day/supplies')
  @Permissions('store:manufacturing:orders:read')
  async findDaySupplies(@Query() query: ProductionSuppliesQueryDto) {
    const result = await this.productionOrders.findDaySupplies(query, 'plant');
    return this.responseService.success(result, 'Consumo de insumos del día obtenido');
  }

  /**
   * QUI-1002 — live production stream for Planta (same events as
   * `store/production-orders/stream`). Only `@Req()`: EventSource sends
   * `?token=` and a query DTO would reject it.
   */
  @Sse('stream')
  @Permissions('store:manufacturing:orders:read')
  stream(@Req() req: Request): Observable<MessageEvent> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new ForbiddenException('Store context required');
    }
    // QUI-1013 r1: a user restricted to some plants only gets their events.
    return this.productionSse.stream(store_id, req, this.ordersService.streamFilter());
  }

  @Get()
  @Permissions('store:manufacturing:orders:read')
  async findAll(@Query() query: ManufacturingOrderQueryDto) {
    const result = await this.ordersService.findAll(query);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Órdenes de producción obtenidas exitosamente',
    );
  }

  /**
   * QUI-1532 — the single list of «Órdenes de producción»: kitchen and plant
   * orders. Either read permission opens it and each one only adds its own
   * orders (`readableProductionSites`). Static path, declared before `:id`.
   */
  @Get('all')
  @IndustryModule('manufacturing_orders', 'restaurant_ops_production')
  @Permissions('store:manufacturing:orders:read', 'store:production_orders:read')
  async findAllSites(
    @Query() query: ProductionOrdersListQueryDto,
    @Req() req: Request & { user?: ProductionListUser },
  ) {
    const result = await this.ordersList.findAll(query, req.user);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Órdenes de producción obtenidas exitosamente',
    );
  }

  @Post()
  @Permissions('store:manufacturing:orders:create')
  async create(@Body() dto: CreateManufacturingOrderDto) {
    const result = await this.ordersService.create(dto);
    return this.responseService.created(
      result,
      'Orden de producción creada en borrador',
    );
  }

  @Get(':id')
  @Permissions('store:manufacturing:orders:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.ordersService.findOne(id);
    return this.responseService.success(
      result,
      'Orden de producción obtenida exitosamente',
    );
  }

  @Patch(':id')
  @Permissions('store:manufacturing:orders:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateManufacturingOrderDto,
  ) {
    const result = await this.ordersService.update(id, dto);
    return this.responseService.updated(
      result,
      'Orden de producción actualizada exitosamente',
    );
  }

  @Post(':id/release')
  @Permissions('store:manufacturing:orders:update')
  async release(@Param('id', ParseIntPipe) id: number) {
    const result = await this.ordersService.release(id);
    return this.responseService.updated(result, 'Orden de producción liberada');
  }

  @Post(':id/start')
  @Permissions('store:manufacturing:orders:update')
  async start(@Param('id', ParseIntPipe) id: number) {
    const result = await this.ordersService.start(id);
    return this.responseService.updated(result, 'Orden de producción iniciada');
  }

  @Post(':id/complete')
  @Permissions('store:manufacturing:orders:update')
  async complete(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CompleteManufacturingOrderDto,
  ) {
    const result = await this.ordersService.complete(id, dto);
    return this.responseService.updated(
      result,
      'Producción registrada exitosamente',
    );
  }

  @Post(':id/cancel')
  @Permissions('store:manufacturing:orders:update')
  async cancel(@Param('id', ParseIntPipe) id: number) {
    const result = await this.ordersService.cancel(id);
    return this.responseService.updated(result, 'Orden de producción cancelada');
  }

  @Post(':id/restart')
  @Permissions('store:manufacturing:orders:update')
  async restart(@Param('id', ParseIntPipe) id: number) {
    const result = await this.ordersService.restart(id);
    return this.responseService.updated(result, 'Orden de producción reiniciada');
  }

  /**
   * "Las notas siempre se ven": the sale a Planta order serves, with the sale
   * note and every sale line (note and add-ons). Same data as the restaurant
   * detail (`store/production-orders/:id`), behind this controller's
   * `manufacturing_orders` guard so a manufacturing-only store can read it.
   * Only the sale context is returned, never the production order costs.
   * `ordersService.findOne` runs first: it is the Planta by-id read, so an
   * operator assigned to plants gets 403/404 for an order of another plant
   * (`getDetail` alone only scopes by store).
   */
  @Get(':id/sale-detail')
  @Permissions('store:manufacturing:orders:read')
  async saleDetail(@Param('id', ParseIntPipe) id: number) {
    await this.ordersService.findOne(id);
    const detail = await this.productionOrders.getDetail(id);
    return this.responseService.success(
      { sale_order: detail.sale_order, order_lines: detail.order_lines },
      'Pedido de venta obtenido exitosamente',
    );
  }

  @Get(':id/shortages')
  @Permissions('store:manufacturing:orders:read')
  async shortages(@Param('id', ParseIntPipe) id: number) {
    const result = await this.ordersService.shortages(id);
    return this.responseService.success(
      result,
      'Faltantes calculados exitosamente',
    );
  }

  /**
   * QUI-1011 — batch record (documentación del lote) as a letter-size PDF,
   * in any state of the order. Money columns only for users with
   * `store:manufacturing:settings:update` (see BATCH_DOCUMENT_COST_PERMISSION).
   */
  @Get(':id/batch-document')
  @Permissions('store:manufacturing:orders:read')
  async batchDocumentPdf(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { user?: BatchDocumentUser },
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.batchDocument.generate(id, req.user);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Content-Length': buffer.length.toString(),
    });
    res.end(buffer);
  }
}
