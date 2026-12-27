import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  HttpCode,
  HttpStatus,
  ParseIntPipe,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
} from '@nestjs/swagger';

import { StoreShippingZonesService } from '../services/store-shipping-zones.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ResponseService } from '../../../../common/responses/response.service';
import {
  CreateZoneDto,
  UpdateZoneDto,
  CreateRateDto,
  UpdateRateDto,
} from '../dto/store-shipping-zones.dto';

/**
 * Handlers sin try/catch (QUI-571): el servicio lanza VendixHttpException y el
 * filtro global emite el status real (403/404) con su error_code, en vez de un
 * 200/201 con `success:false` y el status escondido en el cuerpo.
 *
 * Permisos (QUI-1373): toda escritura exige UNO de los permisos de
 * Configuración que ya tienen los roles base que administran envíos. Las
 * lecturas siguen abiertas al personal de la tienda: las usan POS, órdenes,
 * planillas y reservas.
 */
@ApiTags('Store Shipping Zones')
@Controller('store/shipping-zones')
@ApiBearerAuth()
@UseGuards(PermissionsGuard)
export class StoreShippingZonesController {
  constructor(
    private readonly service: StoreShippingZonesService,
    private readonly responseService: ResponseService,
  ) {}

  // ========== ZONAS DEL SISTEMA (Solo lectura) ==========

  @Get('system')
  @ApiOperation({ summary: 'List system shipping zones (read-only reference)' })
  @ApiResponse({
    status: 200,
    description: 'System zones retrieved successfully',
  })
  async getSystemZones() {
    const data = await this.service.getSystemZones();
    return this.responseService.success(
      data,
      'Zonas del sistema obtenidas correctamente',
    );
  }

  @Get('system/:zoneId/rates')
  @ApiOperation({ summary: 'View rates for a system zone (read-only)' })
  @ApiParam({ name: 'zoneId', description: 'System zone ID' })
  @ApiResponse({
    status: 200,
    description: 'System zone rates retrieved successfully',
  })
  @ApiResponse({ status: 404, description: 'System zone not found' })
  async getSystemZoneRates(@Param('zoneId', ParseIntPipe) zoneId: number) {
    const data = await this.service.getSystemZoneRates(zoneId);
    return this.responseService.success(
      data,
      'Tarifas del sistema obtenidas correctamente',
    );
  }

  @Post('system/:zoneId/duplicate')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({
    summary: 'Duplicate a system zone to create an editable copy',
    description:
      'Creates a copy of a system zone with all its rates. The copy will be fully editable.',
  })
  @ApiParam({ name: 'zoneId', description: 'System zone ID to duplicate' })
  @ApiResponse({
    status: 201,
    description: 'Zone duplicated successfully',
  })
  @ApiResponse({ status: 404, description: 'System zone not found' })
  async duplicateSystemZone(@Param('zoneId', ParseIntPipe) zoneId: number) {
    const data = await this.service.duplicateSystemZone(zoneId);
    return this.responseService.created(
      data,
      'Zona duplicada correctamente. Ahora puedes editarla.',
    );
  }

  @Post('system/rates/:rateId/duplicate')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({
    summary: 'Duplicate a system rate to a store zone',
    description: 'Copies a specific rate from a system zone to a store zone.',
  })
  @ApiParam({ name: 'rateId', description: 'System rate ID to duplicate' })
  @ApiResponse({
    status: 201,
    description: 'Rate duplicated successfully',
  })
  @ApiResponse({ status: 404, description: 'Rate or target zone not found' })
  async duplicateSystemRate(
    @Param('rateId', ParseIntPipe) rateId: number,
    @Body() body: { target_zone_id: number },
  ) {
    const data = await this.service.duplicateSystemRate(
      rateId,
      body.target_zone_id,
    );
    return this.responseService.created(
      data,
      'Tarifa duplicada correctamente',
    );
  }

  // ========== ESTADÍSTICAS ==========

  @Get('stats')
  @ApiOperation({ summary: 'Get zones and rates statistics' })
  @ApiResponse({
    status: 200,
    description: 'Statistics retrieved successfully',
  })
  async getStats() {
    const data = await this.service.getStats();
    return this.responseService.success(
      data,
      'Estadísticas obtenidas correctamente',
    );
  }

  // ========== MÉTODOS DE ENVÍO DISPONIBLES ==========

  @Get('shipping-methods')
  @ApiOperation({
    summary: 'Get available shipping methods for creating rates',
  })
  @ApiResponse({
    status: 200,
    description: 'Shipping methods retrieved successfully',
  })
  async getAvailableShippingMethods() {
    const data = await this.service.getAvailableShippingMethods();
    return this.responseService.success(
      data,
      'Métodos de envío obtenidos correctamente',
    );
  }

  // ========== IMPUESTO DEL ENVÍO ==========

  // Declarada antes de las rutas con params (`:zoneId/rates`, `:id/updates`)
  // para que `rates/tax-options` nunca caiga en ellas.
  @Get('rates/tax-options')
  @ApiOperation({
    summary: 'Tax categories that can be assigned to a shipping rate',
    description:
      'Returns every store tax category with eligibility (IVA/INC, exactly one rate > 0) and reason, the issuer fiscal flags, a non-binding INC suggestion for O-33 restaurants and warnings.',
  })
  @ApiResponse({ status: 200, description: 'Tax options retrieved successfully' })
  async getRateTaxOptions() {
    // Sin try/catch: el filtro global emite el status real (vendix-error-handling).
    const data = await this.service.getRateTaxOptions();
    return this.responseService.success(
      data,
      'Opciones de impuesto del envío obtenidas correctamente',
    );
  }

  // ========== ZONAS DE TIENDA (CRUD) ==========

  @Get()
  @ApiOperation({ summary: 'List store shipping zones' })
  @ApiResponse({
    status: 200,
    description: 'Store zones retrieved successfully',
  })
  async getStoreZones() {
    const data = await this.service.getStoreZones();
    return this.responseService.success(
      data,
      'Zonas de tienda obtenidas correctamente',
    );
  }

  // Antes de las rutas con `:id`. Todo lo que pinta «Gestionar zonas».
  @Get('with-rates')
  @ApiOperation({ summary: 'List store zones with the rates of every method' })
  @ApiResponse({ status: 200, description: 'Zones retrieved successfully' })
  async getStoreZonesWithRates() {
    const data = await this.service.getStoreZonesWithRates();
    return this.responseService.success(
      data,
      'Zonas y tarifas obtenidas correctamente',
    );
  }

  @Post(':id/duplicate')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({
    summary: 'Duplicate a store zone with its rates (the copy starts inactive)',
  })
  @ApiParam({ name: 'id', description: 'Zone ID' })
  @ApiResponse({ status: 201, description: 'Zone duplicated successfully' })
  @ApiResponse({ status: 404, description: 'Zone not found' })
  async duplicateZone(@Param('id', ParseIntPipe) id: number) {
    const data = await this.service.duplicateStoreZone(id);
    return this.responseService.created(data, 'Zona duplicada correctamente');
  }

  @Post()
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({ summary: 'Create a shipping zone for the store' })
  @ApiResponse({
    status: 201,
    description: 'Zone created successfully',
  })
  @ApiResponse({ status: 400, description: 'Invalid data' })
  async createZone(@Body() dto: CreateZoneDto) {
    const data = await this.service.createStoreZone(dto);
    return this.responseService.created(data, 'Zona creada correctamente');
  }

  @Patch(':id')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({ summary: 'Update a store shipping zone' })
  @ApiParam({ name: 'id', description: 'Zone ID' })
  @ApiResponse({
    status: 200,
    description: 'Zone updated successfully',
  })
  @ApiResponse({ status: 403, description: 'Cannot edit system zones' })
  @ApiResponse({ status: 404, description: 'Zone not found' })
  async updateZone(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateZoneDto,
  ) {
    const data = await this.service.updateStoreZone(id, dto);
    return this.responseService.updated(
      data,
      'Zona actualizada correctamente',
    );
  }

  @Delete(':id')
  @Permissions('store:settings:write', 'store:settings:update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a store shipping zone' })
  @ApiParam({ name: 'id', description: 'Zone ID' })
  @ApiResponse({
    status: 200,
    description: 'Zone deleted successfully',
  })
  @ApiResponse({ status: 403, description: 'Cannot delete system zones' })
  @ApiResponse({ status: 404, description: 'Zone not found' })
  async deleteZone(@Param('id', ParseIntPipe) id: number) {
    await this.service.deleteStoreZone(id);
    return this.responseService.deleted('Zona eliminada correctamente');
  }

  // ========== SINCRONIZACIÓN CON SISTEMA ==========

  @Get(':id/updates')
  @ApiOperation({
    summary: 'Get pending updates from system zone',
    description:
      'Shows changes made to the source system zone since this copy was last updated.',
  })
  @ApiParam({
    name: 'id',
    description: 'Store zone ID (must be a system_copy)',
  })
  @ApiResponse({
    status: 200,
    description: 'Updates retrieved successfully',
  })
  @ApiResponse({
    status: 404,
    description: 'Zone not found or not a system copy',
  })
  async getSystemZoneUpdates(@Param('id', ParseIntPipe) id: number) {
    const data = await this.service.getSystemZoneUpdates(id);
    return this.responseService.success(
      data,
      'Actualizaciones obtenidas correctamente',
    );
  }

  @Post(':id/sync')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({
    summary: 'Sync store zone with system zone',
    description:
      'Updates the store zone with the latest data from its source system zone.',
  })
  @ApiParam({
    name: 'id',
    description: 'Store zone ID (must be a system_copy)',
  })
  @ApiResponse({
    status: 200,
    description: 'Zone synchronized successfully',
  })
  @ApiResponse({
    status: 404,
    description: 'Zone not found or not a system copy',
  })
  async syncWithSystem(@Param('id', ParseIntPipe) id: number) {
    const data = await this.service.syncWithSystem(id);
    return this.responseService.success(
      data,
      'Zona sincronizada correctamente con el sistema',
    );
  }

  // ========== TARIFAS DE ZONAS DE TIENDA (CRUD) ==========

  @Get(':zoneId/rates')
  @ApiOperation({ summary: 'List rates for a store zone' })
  @ApiParam({ name: 'zoneId', description: 'Zone ID' })
  @ApiResponse({
    status: 200,
    description: 'Rates retrieved successfully',
  })
  @ApiResponse({ status: 404, description: 'Zone not found' })
  async getStoreZoneRates(@Param('zoneId', ParseIntPipe) zoneId: number) {
    const data = await this.service.getStoreZoneRates(zoneId);
    return this.responseService.success(
      data,
      'Tarifas obtenidas correctamente',
    );
  }

  @Post('rates')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({ summary: 'Create a rate in a store zone' })
  @ApiResponse({
    status: 201,
    description: 'Rate created successfully',
  })
  @ApiResponse({ status: 400, description: 'Invalid data or tax category not eligible' })
  @ApiResponse({ status: 404, description: 'Zone, method or tax category not found' })
  @ApiResponse({ status: 412, description: 'IVA on shipping without O-48 (FISCAL_VAT_NOT_RESPONSIBLE_001)' })
  async createRate(@Body() dto: CreateRateDto) {
    // Sin try/catch: el servicio lanza VendixHttpException y el filtro global
    // emite 400/404/412 con su error_code en vez de un 200 con success:false.
    const data = await this.service.createStoreRate(dto);
    return this.responseService.created(data, 'Tarifa creada correctamente');
  }

  @Patch('rates/:id')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({ summary: 'Update a store rate' })
  @ApiParam({ name: 'id', description: 'Rate ID' })
  @ApiResponse({
    status: 200,
    description: 'Rate updated successfully',
  })
  @ApiResponse({ status: 400, description: 'Invalid data or tax category not eligible' })
  @ApiResponse({ status: 403, description: 'Cannot edit system rates' })
  @ApiResponse({ status: 404, description: 'Rate, target zone or tax category not found' })
  @ApiResponse({ status: 412, description: 'IVA on shipping without O-48 (FISCAL_VAT_NOT_RESPONSIBLE_001)' })
  async updateRate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateRateDto,
  ) {
    // Sin try/catch: ver createRate.
    const data = await this.service.updateStoreRate(id, dto);
    return this.responseService.updated(
      data,
      'Tarifa actualizada correctamente',
    );
  }

  @Delete('rates/:id')
  @Permissions('store:settings:write', 'store:settings:update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a store rate' })
  @ApiParam({ name: 'id', description: 'Rate ID' })
  @ApiResponse({
    status: 200,
    description: 'Rate deleted successfully',
  })
  @ApiResponse({ status: 403, description: 'Cannot delete system rates' })
  @ApiResponse({ status: 404, description: 'Rate not found' })
  async deleteRate(@Param('id', ParseIntPipe) id: number) {
    await this.service.deleteStoreRate(id);
    return this.responseService.deleted('Tarifa eliminada correctamente');
  }
}
