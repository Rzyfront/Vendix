import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';

import { StorePaymentMethodsService } from '../services/store-payment-methods.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import {
  EnablePaymentMethodDto,
  UpdateStorePaymentMethodDto,
  ReorderPaymentMethodsDto,
} from '../dto';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';

@ApiTags('Store Payment Methods')
@Controller('store/payment-methods')
@ApiBearerAuth()
/**
 * A.0 P0 — `PermissionsGuard` a nivel de CLASE + `@Permissions(...)` en cada
 * handler. Antes la clase no registraba el guard y los 10 handlers quedaban
 * fail-open: cualquier usuario autenticado de la tienda (mesero/cocina) podía
 * DELETE/PATCH/reorder los métodos de pago, y tras E.1 eso incluye reescribir
 * `custom_config.accounts` (a qué cuenta bancaria llega el dinero).
 *
 * Permiso por handler:
 *   - `getEnabled` y `findOne`: `store:settings:read`. Los usan la caja, las
 *     órdenes, las reservas y los separados para cobrar. También abren con
 *     `store:payment_methods:manage`, para la pantalla de Configuración.
 *   - Lo que usa la pantalla de Configuración (`getAvailable`, `getStats` y las
 *     6 escrituras): `store:payment_methods:manage` (T37.6). Lo reciben dueño,
 *     administrador y gerente; `store:settings:write` ya no basta.
 *
 * CP-POLLO-ARABE-727 (verificación E2E) — ningún handler devuelve
 * `responseService.error(...)`: se lanza siempre y el filtro global traduce la
 * excepción al status HTTP real. `ResponseService.error()` solo escribe el
 * `statusCode` DENTRO del body y deja la respuesta en HTTP 200/201, así que el
 * `catchError` del frontend nunca disparaba: guardar `custom_config.accounts`
 * vacío (ERR-14) se veía como éxito y el método quedaba sin cuentas.
 */
@UseGuards(PermissionsGuard)
export class StorePaymentMethodsController {
  constructor(
    private readonly storePaymentMethodsService: StorePaymentMethodsService,
    private readonly responseService: ResponseService,
  ) {}

  @Patch(':methodId/enable')
  @Permissions('store:payment_methods:manage')
  @ApiOperation({ summary: 'Re-enable payment method for store' })
  @ApiResponse({
    status: 200,
    description: 'Payment method enabled successfully',
  })
  @ApiResponse({ status: 403, description: 'Access denied' })
  @ApiResponse({ status: 404, description: 'Payment method not found' })
  async reEnable(@Param('methodId') methodId: string) {
    try {
      const method_id_num = parseInt(methodId);
      if (!method_id_num || isNaN(method_id_num)) {
        throw new BadRequestException(
          'Identificador de método de pago inválido.',
        );
      }

      const result =
        await this.storePaymentMethodsService.reEnableForStore(method_id_num);
      return this.responseService.success(
        result,
        'Payment method enabled successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Get('available')
  @Permissions('store:payment_methods:manage')
  @ApiOperation({ summary: 'Get available payment methods to enable' })
  @ApiResponse({
    status: 200,
    description: 'Available payment methods retrieved successfully',
  })
  async getAvailable() {
    try {
      const result =
        await this.storePaymentMethodsService.getAvailableForStore();
      return this.responseService.success(
        result,
        'Available payment methods retrieved successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Get()
  @Permissions('store:settings:read', 'store:payment_methods:manage')
  @ApiOperation({ summary: 'Get enabled payment methods for store' })
  @ApiResponse({
    status: 200,
    description: 'Enabled payment methods retrieved successfully',
  })
  async getEnabled() {
    try {
      const result = await this.storePaymentMethodsService.getEnabledForStore();
      return this.responseService.success(
        result,
        'Enabled payment methods retrieved successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Get('stats')
  @Permissions('store:payment_methods:manage')
  @ApiOperation({ summary: 'Get payment method statistics' })
  @ApiResponse({
    status: 200,
    description: 'Payment method statistics retrieved successfully',
  })
  async getStats() {
    try {
      const result = await this.storePaymentMethodsService.getStats();
      return this.responseService.success(
        result,
        'Payment method statistics retrieved successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Get(':methodId')
  @Permissions('store:settings:read', 'store:payment_methods:manage')
  @ApiOperation({ summary: 'Get single store payment method' })
  @ApiResponse({
    status: 200,
    description: 'Payment method retrieved successfully',
  })
  @ApiResponse({ status: 404, description: 'Payment method not found' })
  async findOne(@Param('methodId') methodId: string) {
    try {
      const method_id_num = parseInt(methodId);
      if (!method_id_num || isNaN(method_id_num)) {
        throw new BadRequestException(
          'Identificador de método de pago inválido.',
        );
      }

      const result =
        await this.storePaymentMethodsService.findOne(method_id_num);
      return this.responseService.success(
        result,
        'Payment method retrieved successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Post('enable/:systemMethodId')
  @Permissions('store:payment_methods:manage')
  @ApiOperation({ summary: 'Enable a system payment method for this store' })
  @ApiResponse({
    status: 201,
    description: 'Payment method enabled successfully',
  })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 403, description: 'Access denied' })
  async enable(
    @Param('systemMethodId') systemMethodId: string,
    @Body() enableDto: EnablePaymentMethodDto,
  ) {
    try {
      const system_method_id_num = parseInt(systemMethodId);
      if (!system_method_id_num || isNaN(system_method_id_num)) {
        throw new BadRequestException(
          'Identificador de método de pago del sistema inválido.',
        );
      }

      const result = await this.storePaymentMethodsService.enableForStore(
        system_method_id_num,
        enableDto,
      );
      return this.responseService.created(
        result,
        'Payment method enabled successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Patch(':methodId')
  @Permissions('store:payment_methods:manage')
  @ApiOperation({ summary: 'Update store payment method configuration' })
  @ApiResponse({
    status: 200,
    description: 'Payment method updated successfully',
  })
  @ApiResponse({ status: 403, description: 'Access denied' })
  @ApiResponse({ status: 404, description: 'Payment method not found' })
  async update(
    @Param('methodId') methodId: string,
    @Body() updateDto: UpdateStorePaymentMethodDto,
  ) {
    try {
      const method_id_num = parseInt(methodId);
      if (!method_id_num || isNaN(method_id_num)) {
        throw new BadRequestException(
          'Identificador de método de pago inválido.',
        );
      }

      const result = await this.storePaymentMethodsService.updateStoreMethod(
        method_id_num,
        updateDto,
      );
      return this.responseService.updated(
        result,
        'Payment method updated successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Patch(':methodId/disable')
  @Permissions('store:payment_methods:manage')
  @ApiOperation({ summary: 'Disable payment method for store' })
  @ApiResponse({
    status: 200,
    description: 'Payment method disabled successfully',
  })
  @ApiResponse({ status: 403, description: 'Access denied' })
  @ApiResponse({ status: 404, description: 'Payment method not found' })
  async disable(@Param('methodId') methodId: string) {
    try {
      const method_id_num = parseInt(methodId);
      if (!method_id_num || isNaN(method_id_num)) {
        throw new BadRequestException(
          'Identificador de método de pago inválido.',
        );
      }

      const result =
        await this.storePaymentMethodsService.disableForStore(method_id_num);
      return this.responseService.success(
        result,
        'Payment method disabled successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Delete(':methodId')
  @Permissions('store:payment_methods:manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove payment method from store' })
  @ApiResponse({
    status: 200,
    description: 'Payment method removed successfully',
  })
  @ApiResponse({ status: 400, description: 'Payment method is in use' })
  @ApiResponse({ status: 403, description: 'Access denied' })
  @ApiResponse({ status: 404, description: 'Payment method not found' })
  async remove(@Param('methodId') methodId: string) {
    try {
      const method_id_num = parseInt(methodId);
      if (!method_id_num || isNaN(method_id_num)) {
        throw new BadRequestException(
          'Identificador de método de pago inválido.',
        );
      }

      await this.storePaymentMethodsService.removeFromStore(method_id_num);
      return this.responseService.deleted(
        'Payment method removed successfully',
      );
    } catch (error) {
      throw error;
    }
  }

  @Post('reorder')
  @Permissions('store:payment_methods:manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reorder payment methods display' })
  @ApiResponse({
    status: 200,
    description: 'Payment methods reordered successfully',
  })
  @ApiResponse({ status: 403, description: 'Access denied' })
  async reorder(@Body() reorderDto: ReorderPaymentMethodsDto) {
    try {
      const result =
        await this.storePaymentMethodsService.reorderMethods(reorderDto);
      return this.responseService.success(
        result,
        'Payment methods reordered successfully',
      );
    } catch (error) {
      throw error;
    }
  }
}
