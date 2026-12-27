import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Put,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { ProvidersService } from './providers.service';
import { ProviderScheduleService } from './provider-schedule.service';
import { ProviderAvailabilityService } from './provider-availability.service';
import { CreateProviderDto } from './dto/create-provider.dto';
import { UpdateProviderDto } from './dto/update-provider.dto';
import { UpsertProviderScheduleDto } from './dto/upsert-provider-schedule.dto';
import { CreateProviderExceptionDto } from './dto/create-provider-exception.dto';
import { AssignServiceDto } from './dto/assign-service.dto';
import { BulkProviderServicesDto } from './dto/bulk-provider-services.dto';
import { AssignStationsDto } from './dto/assign-stations.dto';
import { AvailabilityOverviewQueryDto } from '../dto/availability-overview-query.dto';
import { ServiceIndustryGuard } from '../../../../common/guards/service-industry.guard';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';

@Controller('store/reservations/providers')
@UseGuards(PermissionsGuard)
export class ProvidersController {
  constructor(
    private readonly providersService: ProvidersService,
    private readonly providerScheduleService: ProviderScheduleService,
    private readonly providerAvailabilityService: ProviderAvailabilityService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:reservations:read')
  async findAll() {
    const result = await this.providersService.findAll();
    return this.responseService.success(
      result,
      'Proveedores obtenidos exitosamente',
    );
  }

  @Get('available-users')
  @Permissions('store:reservations:read')
  async getAvailableUsers() {
    const result = await this.providersService.getAvailableUsers();
    return this.responseService.success(
      result,
      'Usuarios disponibles obtenidos exitosamente',
    );
  }

  @Get('available-employees')
  @Permissions('store:reservations:read')
  async getAvailableEmployees() {
    const result = await this.providersService.getAvailableEmployees();
    return this.responseService.success(
      result,
      'Empleados disponibles obtenidos exitosamente',
    );
  }

  @Get('for-service/:productId')
  @Permissions('store:reservations:read')
  async getProvidersForService(
    @Param('productId', ParseIntPipe) productId: number,
    @Query('include_inactive') includeInactive?: string,
  ) {
    const result = await this.providersService.getProvidersForService(
      productId,
      // The product form (`include_inactive`) manages the assignment and sees every
      // provider; booking flows only get the ones that can actually be booked.
      { includeInactive: includeInactive === 'true', bookableOnly: includeInactive !== 'true' },
    );
    return this.responseService.success(
      result,
      'Proveedores del servicio obtenidos exitosamente',
    );
  }

  /**
   * Aggregated per-provider × per-day availability overview.
   * Powers the `/admin/reservations/availability` dashboard.
   */
  @Get('availability-overview')
  @Permissions('store:reservations:read')
  async getAvailabilityOverview(
    @Query() query: AvailabilityOverviewQueryDto,
  ) {
    const result = await this.providerAvailabilityService.getOverview({
      date_from: query.date_from,
      date_to: query.date_to,
      provider_id: query.provider_id,
      product_id: query.product_id,
      slot_minutes: query.slot_minutes,
    });
    return this.responseService.success(
      result,
      'Disponibilidad por proveedor obtenida exitosamente',
    );
  }

  @Get(':id')
  @Permissions('store:reservations:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.providersService.findOne(id);
    return this.responseService.success(
      result,
      'Proveedor obtenido exitosamente',
    );
  }

  @Post()
  @Permissions('store:reservations:update')
  async create(@Body() dto: CreateProviderDto) {
    const result = await this.providersService.create(dto);
    return this.responseService.created(
      result,
      'Proveedor creado exitosamente',
    );
  }

  @Patch(':id')
  @Permissions('store:reservations:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProviderDto,
  ) {
    const result = await this.providersService.update(id, dto);
    return this.responseService.success(
      result,
      'Proveedor actualizado exitosamente',
    );
  }

  // --- Services ---

  @Post(':id/services')
  @Permissions('store:reservations:update')
  async assignService(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignServiceDto,
  ) {
    const result = await this.providersService.assignService(
      id,
      dto.product_id,
    );
    return this.responseService.created(
      result,
      'Servicio asignado exitosamente',
    );
  }

  /** QUI-1425: partial failures answer 200 with one result per service. */
  @Post(':id/services/bulk')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:reservations:update')
  async bulkUpdateServices(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: BulkProviderServicesDto,
  ) {
    const result = await this.providersService.bulkUpdateServices(
      id,
      dto.action,
      dto.product_ids,
    );
    return this.responseService.success(
      result,
      'Servicios del proveedor actualizados',
    );
  }

  @Delete(':id/services/:productId')
  @Permissions('store:reservations:update')
  async removeService(
    @Param('id', ParseIntPipe) id: number,
    @Param('productId', ParseIntPipe) productId: number,
  ) {
    await this.providersService.removeService(id, productId);
    return this.responseService.success(null, 'Servicio removido exitosamente');
  }

  // --- Schedules ---

  @Get(':id/schedules')
  @Permissions('store:reservations:read')
  async getSchedule(@Param('id', ParseIntPipe) id: number) {
    const result = await this.providerScheduleService.getSchedule(id);
    return this.responseService.success(
      result,
      'Horario obtenido exitosamente',
    );
  }

  @Put(':id/schedules')
  @Permissions('store:reservations:update')
  async upsertSchedule(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpsertProviderScheduleDto,
  ) {
    const result = await this.providerScheduleService.upsertSchedule(
      id,
      dto.items,
    );
    return this.responseService.success(
      result,
      'Horario guardado exitosamente',
    );
  }

  // --- Exceptions ---

  @Get(':id/exceptions')
  @Permissions('store:reservations:read')
  async getExceptions(
    @Param('id', ParseIntPipe) id: number,
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
  ) {
    const result = await this.providerScheduleService.getExceptions(
      id,
      dateFrom,
      dateTo,
    );
    return this.responseService.success(
      result,
      'Excepciones obtenidas exitosamente',
    );
  }

  @Post(':id/exceptions')
  @Permissions('store:reservations:update')
  async createException(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateProviderExceptionDto,
  ) {
    const result = await this.providerScheduleService.createException(id, dto);
    return this.responseService.created(
      result,
      'Excepcion creada exitosamente',
    );
  }

  @Delete(':id/exceptions/:exId')
  @Permissions('store:reservations:update')
  async deleteException(
    @Param('id', ParseIntPipe) id: number,
    @Param('exId', ParseIntPipe) exId: number,
  ) {
    await this.providerScheduleService.deleteException(exId, id);
    return this.responseService.success(
      null,
      'Excepcion eliminada exitosamente',
    );
  }

  // --- Stations ---

  @Get(':id/stations')
  @UseGuards(ServiceIndustryGuard)
  @Permissions('store:reservations:read')
  async getStations(@Param('id', ParseIntPipe) id: number) {
    const result = await this.providersService.getStations(id);
    return this.responseService.success(
      result,
      'Estaciones del proveedor obtenidas exitosamente',
    );
  }

  @Put(':id/stations')
  @UseGuards(ServiceIndustryGuard)
  @Permissions('store:reservations:update')
  async setStations(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignStationsDto,
  ) {
    const result = await this.providersService.setStations(id, dto.station_ids);
    return this.responseService.success(
      result,
      'Estaciones del proveedor actualizadas exitosamente',
    );
  }

  @Post(':id/stations/:stationId')
  @UseGuards(ServiceIndustryGuard)
  @Permissions('store:reservations:update')
  async assignStation(
    @Param('id', ParseIntPipe) id: number,
    @Param('stationId', ParseIntPipe) stationId: number,
  ) {
    const result = await this.providersService.assignStation(id, stationId);
    return this.responseService.created(
      result,
      'Estación asignada exitosamente',
    );
  }

  @Delete(':id/stations/:stationId')
  @UseGuards(ServiceIndustryGuard)
  @Permissions('store:reservations:update')
  async removeStation(
    @Param('id', ParseIntPipe) id: number,
    @Param('stationId', ParseIntPipe) stationId: number,
  ) {
    await this.providersService.removeStation(id, stationId);
    return this.responseService.success(
      null,
      'Estación removida exitosamente',
    );
  }
}

