import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { DispatchRoutesService } from './dispatch-routes.service';
import {
  CreateDispatchRouteDto,
  UpdateDispatchRouteDto,
  DispatchRouteQueryDto,
  AddStopsDto,
  AvailableNotesQueryDto,
  AssignCarrierDto,
} from './dto';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { IndustryModuleGuard } from '../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../common/decorators/industry-module.decorator';

@Controller('store/dispatch-routes')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('orders_dispatch_routes')
export class DispatchRoutesController {
  constructor(
    private readonly dispatchRoutesService: DispatchRoutesService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:dispatch_routes:read')
  async findAll(@Query() query: DispatchRouteQueryDto) {
    const result = await this.dispatchRoutesService.findAll(query);
    return this.responseService.success(
      result,
      'Rutas obtenidas exitosamente',
    );
  }

  @Get('stats')
  @Permissions('store:dispatch_routes:read')
  async getStats() {
    const result = await this.dispatchRoutesService.getStats();
    return this.responseService.success(
      result,
      'Estadísticas de rutas obtenidas',
    );
  }

  /**
   * Plan Despacho Economía — FASE 8 paso 24.
   * Monitor económico de planillas: por cada ruta muestra recaudo,
   * ingreso flete (414505), costo transporte (523550), margen flete
   * (= ingreso flete − costo transporte) y estado de liquidación.
   */
  @Get('monitor')
  @Permissions('store:dispatch_routes:read')
  async getMonitor(@Query() query: any) {
    const result = await this.dispatchRoutesService.getMonitor({
      page: Number(query?.page ?? 1),
      limit: Number(query?.limit ?? 20),
      store_id: query?.store_id ? Number(query.store_id) : undefined,
    });
    return this.responseService.success(
      result,
      'Monitor de rutas obtenido',
    );
  }

  /**
   * Lists dispatch notes that are eligible to be added to a new planilla
   * stop. Excludes notes that are already attached to a non-released stop
   * of ANY route (draft routes also reserve their notes), voided, or have
   * been hard-deleted. This is the canonical source for the wizard's stop
   * picker — the legacy `/dispatch-notes?status=confirmed` endpoint returns
   * ALL confirmed notes (including those already locked in active routes)
   * and triggers 500 errors when the operator tries to assign them.
   *
   * Paginated server-side (`page`, `limit` ≤ 100, `search` por número,
   * cliente o documento). `data` sigue siendo el arreglo de remisiones; el
   * total real va en `meta.total`.
   */
  @Get('available-notes')
  @Permissions('store:dispatch_routes:read')
  async listAvailableNotes(@Query() query: AvailableNotesQueryDto) {
    const result = await this.dispatchRoutesService.listAvailableNotes(query);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Remisiones disponibles para ruta',
    );
  }

  @Get(':id')
  @Permissions('store:dispatch_routes:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dispatchRoutesService.findOne(id);
    return this.responseService.success(result, 'Ruta obtenida');
  }

  /**
   * Map view: not-yet-delivered stops (`pending` / `in_progress`) with their
   * resolved coordinates plus the route origin, for rendering the suggested
   * route on the planilla detail map. Stops whose coordinates cannot be
   * resolved are returned under `unlocated[]`.
   */
  @Get(':id/map-stops')
  @Permissions('store:dispatch_routes:read')
  async getMapStops(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dispatchRoutesService.getMapStops(id);
    return this.responseService.success(
      result,
      'Paradas del mapa obtenidas',
    );
  }

  @Post()
  @Permissions('store:dispatch_routes:create')
  async create(@Body() dto: CreateDispatchRouteDto) {
    const result = await this.dispatchRoutesService.create(dto);
    return this.responseService.created(result, 'Ruta creada exitosamente');
  }

  @Patch(':id')
  @Permissions('store:dispatch_routes:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDispatchRouteDto,
  ) {
    const result = await this.dispatchRoutesService.update(id, dto);
    return this.responseService.success(result, 'Ruta actualizada');
  }

  /**
   * Asignar/reasignar/quitar el repartidor de una planilla del panel (QUI-660).
   * `driver_user_id: null` quita el repartidor (solo en borrador).
   */
  @Patch(':id/carrier-assignment')
  @Permissions('store:dispatch_routes:update')
  async assignCarrier(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignCarrierDto,
  ) {
    const result = await this.dispatchRoutesService.assignCarrier(id, dto);
    return this.responseService.success(
      result,
      dto.driver_user_id === null
        ? 'Repartidor quitado de la planilla'
        : 'Planilla asignada al repartidor',
    );
  }

  @Post(':id/stops')
  @Permissions('store:dispatch_routes:update')
  async addStops(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AddStopsDto,
  ) {
    const result = await this.dispatchRoutesService.addStops(id, dto, {
      requireSerials: true,
    });
    return this.responseService.success(result, 'Paradas agregadas a la ruta');
  }

  @Delete(':id')
  @Permissions('store:dispatch_routes:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dispatchRoutesService.remove(id);
    return this.responseService.success(result, 'Ruta eliminada');
  }
}
