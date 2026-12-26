import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { TablesService } from './tables.service';
import {
  BulkCreateTablesDto,
  BulkPreviewQueryDto,
  CreateTableDto,
  ReorderTablesDto,
  UpdateTableDto,
  UpdateTablePositionsDto,
  TableQueryDto,
  FloorMapQueryDto,
} from './dto';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { IndustryModuleGuard } from '../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../common/decorators/industry-module.decorator';

/**
 * TablesController (Restaurant Suite — Fase E)
 *
 * REST seam for the `tables` domain.
 *
 *   POST   /api/store/tables            create a table
 *   POST   /api/store/tables/bulk       create N tables with the same config (QUI-899)
 *   GET    /api/store/tables/bulk/preview  names that batch would create (QUI-1386)
 *   GET    /api/store/tables/order      tables by zone, to reorder them (QUI-1386)
 *   PATCH  /api/store/tables/order      save the order of one zone (QUI-1386)
 *   GET    /api/store/tables            list (paginated, filterable)
 *   GET    /api/store/tables/floor-map  one-shot floor projection
 *                                       (?table_ids=1,2 → only those tables)
 *   GET    /api/store/tables/:id        detail + active session
 *   GET    /api/store/tables/:id/qr     QR code (public_url + qr_data_url)
 *   PATCH  /api/store/tables/positions  move several tables, all or none (QUI-1387)
 *   PATCH  /api/store/tables/:id        partial update
 *   DELETE /api/store/tables/:id        hard delete (rejected if sessions exist)
 *
 * Permission policy:
 *   - GET list/detail/floor-map → store:tables:read
 *   - POST create / bulk, GET bulk/preview → store:tables:create
 *   - PATCH update, GET/PATCH order        → store:tables:update
 *   - DELETE                    → store:tables:delete
 *
 * The `floor-map` and `order` endpoints are intentionally placed BEFORE the
 * `:id` routes in declaration order — NestJS resolves routes top-down and the
 * `:id` would otherwise capture "floor-map" as an id.
 *
 * NO hay `try/catch` en ningún handler, y no debe volver a haberlo (QUI-571).
 * `TablesService` lanza excepciones tipadas (`VendixHttpException`,
 * `BadRequestException`) y el `AllExceptionsFilter` global
 * (`apps/backend/src/main.ts:55`) las convierte en el status HTTP real más
 * `error_code`. Atrapar el error y **devolverlo** con
 * `responseService.error(...)` hacía que Nest respondiera HTTP 200 con el
 * status verdadero escondido en el cuerpo (`{"success":false,…,"statusCode":409}`),
 * y cualquier cliente que mire el status leía un éxito donde hubo un rechazo.
 * `table-sessions.controller.ts` siempre siguió este patrón.
 */
@Controller('store/tables')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('restaurant_ops_tables')
export class TablesController {
  constructor(
    private readonly tablesService: TablesService,
    private readonly responseService: ResponseService,
  ) {}

  @Post()
  @Permissions('store:tables:create')
  async create(@Body() dto: CreateTableDto) {
    const result = await this.tablesService.create(dto);
    return this.responseService.created(result, 'Mesa creada exitosamente');
  }

  @Post('bulk')
  @Permissions('store:tables:create')
  async bulkCreate(@Body() dto: BulkCreateTablesDto) {
    const result = await this.tablesService.bulkCreate(dto);
    return this.responseService.created(
      result,
      result.count === 1
        ? `Mesa creada (${result.first_name})`
        : `${result.count} mesas creadas (${result.first_name} a ${result.last_name})`,
    );
  }

  @Get('bulk/preview')
  @Permissions('store:tables:create')
  async previewBulk(@Query() query: BulkPreviewQueryDto) {
    const result = await this.tablesService.previewBulk(query);
    return this.responseService.success(result, 'Nombres de las mesas a crear');
  }

  @Get('order')
  @Permissions('store:tables:update')
  async getOrder() {
    const result = await this.tablesService.getOrder();
    return this.responseService.success(result, 'Orden de las mesas obtenido');
  }

  @Patch('order')
  @Permissions('store:tables:update')
  async reorder(@Body() dto: ReorderTablesDto) {
    const result = await this.tablesService.reorder(dto);
    return this.responseService.updated(result, 'Orden de las mesas guardado');
  }

  @Get('floor-map')
  @Permissions('store:tables:read')
  async floorMap(@Query() query: FloorMapQueryDto) {
    const data = await this.tablesService.floorMap(query.table_ids);
    return this.responseService.success(data, 'Mapa de mesas obtenido');
  }

  @Get()
  @Permissions('store:tables:read')
  async findAll(@Query() query: TableQueryDto) {
    const result = await this.tablesService.findAll(query);
    return this.responseService.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
      'Mesas obtenidas exitosamente',
    );
  }

  @Get(':id')
  @Permissions('store:tables:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.tablesService.findOne(id);
    return this.responseService.success(result, 'Mesa obtenida exitosamente');
  }

  @Get(':id/qr')
  @Permissions('store:tables:read')
  async getQr(@Param('id', ParseIntPipe) id: number) {
    const result = await this.tablesService.getQr(id);
    return this.responseService.success(
      result,
      'QR de mesa generado exitosamente',
    );
  }

  // Antes de `:id`, que si no tomaría «positions» como id.
  @Patch('positions')
  @Permissions('store:tables:update')
  async updatePositions(@Body() dto: UpdateTablePositionsDto) {
    const result = await this.tablesService.updatePositions(dto);
    return this.responseService.updated(result, 'Plano de mesas actualizado');
  }

  @Patch(':id')
  @Permissions('store:tables:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateTableDto,
  ) {
    const result = await this.tablesService.update(id, dto);
    return this.responseService.updated(result, 'Mesa actualizada exitosamente');
  }

  @Delete(':id')
  @Permissions('store:tables:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.tablesService.remove(id);
    return this.responseService.deleted('Mesa eliminada exitosamente');
  }
}
