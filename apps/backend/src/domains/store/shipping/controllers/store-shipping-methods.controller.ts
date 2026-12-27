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
} from '@nestjs/swagger';

import { StoreShippingMethodsService } from '../services/store-shipping-methods.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ResponseService } from '../../../../common/responses/response.service';
import {
  EnableShippingMethodDto,
  UpdateStoreShippingMethodDto,
  ReorderShippingMethodsDto,
} from '../dto/store-shipping-method.dto';

/**
 * Handlers sin try/catch (QUI-571): antes cada `catch` devolvía
 * `responseService.error(...)`, que RETORNA el sobre en vez de lanzarlo, y Nest
 * respondía 200/201 con el status real escondido en el cuerpo. Un PATCH
 * rechazado se veía como éxito en cualquier cliente que mire el status HTTP.
 * Ahora el servicio lanza VendixHttpException/HttpException y el filtro global
 * emite el status real (400/403/404) con su error_code. Los ids de ruta se
 * validan con ParseIntPipe (400 real) en vez del parseInt manual.
 *
 * Mismos permisos de Configuración que zonas y tarifas en las escrituras; las
 * lecturas siguen abiertas al personal de la tienda.
 */
@ApiTags('Store Shipping Methods')
@Controller('store/shipping-methods')
@ApiBearerAuth()
@UseGuards(PermissionsGuard)
export class StoreShippingMethodsController {
  constructor(
    private readonly storeShippingMethodsService: StoreShippingMethodsService,
    private readonly responseService: ResponseService,
  ) {}

  @Patch(':methodId/enable')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({ summary: 'Re-enable shipping method for store' })
  @ApiResponse({
    status: 200,
    description: 'Shipping method enabled successfully',
  })
  @ApiResponse({ status: 403, description: 'Access denied' })
  @ApiResponse({ status: 404, description: 'Shipping method not found' })
  async reEnable(@Param('methodId', ParseIntPipe) method_id_num: number) {
    const result =
      await this.storeShippingMethodsService.reEnableForStore(method_id_num);
    return this.responseService.success(
      result,
      'Shipping method enabled successfully',
    );
  }

  @Get('available')
  @ApiOperation({ summary: 'Get available shipping methods to enable' })
  @ApiResponse({
    status: 200,
    description: 'Available shipping methods retrieved successfully',
  })
  async getAvailable() {
    const result =
      await this.storeShippingMethodsService.getAvailableForStore();
    return this.responseService.success(
      result,
      'Available shipping methods retrieved successfully',
    );
  }

  @Get()
  @ApiOperation({ summary: 'Get enabled shipping methods for store' })
  @ApiResponse({
    status: 200,
    description: 'Enabled shipping methods retrieved successfully',
  })
  async getEnabled() {
    const result = await this.storeShippingMethodsService.getEnabledForStore();
    return this.responseService.success(
      result,
      'Enabled shipping methods retrieved successfully',
    );
  }

  @Get('stats')
  @ApiOperation({ summary: 'Get shipping method statistics' })
  @ApiResponse({
    status: 200,
    description: 'Shipping method statistics retrieved successfully',
  })
  async getStats() {
    const result = await this.storeShippingMethodsService.getStats();
    return this.responseService.success(
      result,
      'Shipping method statistics retrieved successfully',
    );
  }

  @Get(':methodId')
  @ApiOperation({ summary: 'Get single store shipping method' })
  @ApiResponse({
    status: 200,
    description: 'Shipping method retrieved successfully',
  })
  @ApiResponse({ status: 404, description: 'Shipping method not found' })
  async findOne(@Param('methodId', ParseIntPipe) method_id_num: number) {
    const result =
      await this.storeShippingMethodsService.findOne(method_id_num);
    return this.responseService.success(
      result,
      'Shipping method retrieved successfully',
    );
  }

  /**
   * Plan Despacho Economía — FASE 2 paso 8.
   * Política efectiva del método (merge método + defaults globales de la tienda).
   */
  @Get(':methodId/policy')
  @ApiOperation({
    summary: 'Get effective shipping method policy (method + store defaults)',
  })
  async getPolicy(@Param('methodId', ParseIntPipe) method_id_num: number) {
    const policy =
      await this.storeShippingMethodsService.getEffectivePolicy(method_id_num);
    return this.responseService.success(
      policy,
      'Shipping method policy resolved',
    );
  }

  @Post('enable/:systemMethodId')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({ summary: 'Enable a system shipping method for this store' })
  @ApiResponse({
    status: 201,
    description: 'Shipping method enabled successfully',
  })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 403, description: 'Access denied' })
  async enable(
    @Param('systemMethodId', ParseIntPipe) system_method_id_num: number,
    @Body() enableDto: EnableShippingMethodDto,
  ) {
    const result = await this.storeShippingMethodsService.enableForStore(
      system_method_id_num,
      enableDto,
    );
    return this.responseService.created(
      result,
      'Shipping method enabled successfully',
    );
  }

  @Patch(':methodId')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({ summary: 'Update store shipping method configuration' })
  @ApiResponse({
    status: 200,
    description: 'Shipping method updated successfully',
  })
  @ApiResponse({ status: 403, description: 'Access denied' })
  @ApiResponse({ status: 404, description: 'Shipping method not found' })
  async update(
    @Param('methodId', ParseIntPipe) method_id_num: number,
    @Body() updateDto: UpdateStoreShippingMethodDto,
  ) {
    const result = await this.storeShippingMethodsService.updateStoreMethod(
      method_id_num,
      updateDto,
    );
    return this.responseService.updated(
      result,
      'Shipping method updated successfully',
    );
  }

  @Patch(':methodId/disable')
  @Permissions('store:settings:write', 'store:settings:update')
  @ApiOperation({ summary: 'Disable shipping method for store' })
  @ApiResponse({
    status: 200,
    description: 'Shipping method disabled successfully',
  })
  @ApiResponse({ status: 403, description: 'Access denied' })
  @ApiResponse({ status: 404, description: 'Shipping method not found' })
  async disable(@Param('methodId', ParseIntPipe) method_id_num: number) {
    const result =
      await this.storeShippingMethodsService.disableForStore(method_id_num);
    return this.responseService.success(
      result,
      'Shipping method disabled successfully',
    );
  }

  @Delete(':methodId')
  @Permissions('store:settings:write', 'store:settings:update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove shipping method from store' })
  @ApiResponse({
    status: 200,
    description: 'Shipping method removed successfully',
  })
  @ApiResponse({ status: 400, description: 'Shipping method is in use' })
  @ApiResponse({ status: 403, description: 'Access denied' })
  @ApiResponse({ status: 404, description: 'Shipping method not found' })
  async remove(@Param('methodId', ParseIntPipe) method_id_num: number) {
    await this.storeShippingMethodsService.removeFromStore(method_id_num);
    return this.responseService.deleted('Shipping method removed successfully');
  }

  @Post('reorder')
  @Permissions('store:settings:write', 'store:settings:update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reorder shipping methods display' })
  @ApiResponse({
    status: 200,
    description: 'Shipping methods reordered successfully',
  })
  @ApiResponse({ status: 403, description: 'Access denied' })
  async reorder(@Body() reorderDto: ReorderShippingMethodsDto) {
    const result =
      await this.storeShippingMethodsService.reorderMethods(reorderDto);
    return this.responseService.success(
      result,
      'Shipping methods reordered successfully',
    );
  }
}
