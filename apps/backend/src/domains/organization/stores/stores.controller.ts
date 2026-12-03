import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  ParseIntPipe,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes } from '@common/errors';
import { StoreSlugAvailabilityQueryDto } from '@common/dto/store-slug-availability-query.dto';
import { StoresService } from './stores.service';
import {
  CreateStoreDto,
  UpdateStoreDto,
  StoreQueryDto,
  UpdateStoreSettingsDto,
  StoreDashboardDto,
} from './dto';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { Req } from '@nestjs/common';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { StoresDashboardService } from './stores-dashboard.service';
import { AnalyticsQueryDto } from '../../store/analytics/dto/analytics-query.dto';

@Controller('organization/stores')
@UseGuards(PermissionsGuard)
export class StoresController {
  constructor(
    private readonly storesService: StoresService,
    private readonly responseService: ResponseService,
    private readonly storesDashboardService: StoresDashboardService,
  ) {}

  @Post()
  @Permissions('organization:stores:create')
  async create(
    @Body() createStoreDto: CreateStoreDto,
    @Req() req: AuthenticatedRequest,
  ) {
    try {
      const store = await this.storesService.create(createStoreDto);
      return this.responseService.created(store, 'Tienda creada exitosamente');
    } catch (error) {
      // QUI-1003 — slug inválido o en uso: llevan su `error_code` y su status.
      if (
        error?.errorCode === ErrorCodes.STORE_SLUG_TAKEN.code ||
        error?.errorCode === ErrorCodes.STORE_SLUG_INVALID.code
      ) {
        throw error;
      }
      if (error.code === 'P2002') {
        return this.responseService.conflict(
          'La tienda ya existe en esta organización',
          error.meta?.target || 'Duplicate entry',
        );
      }
      if (error.message.includes('Organization not found')) {
        return this.responseService.notFound(
          'Organización no encontrada',
          'Organization',
        );
      }
      return this.responseService.error(
        'Error al crear la tienda',
        error.message,
      );
    }
  }

  @Get()
  @Permissions('organization:stores:read')
  async findAll(
    @Query() query: StoreQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    try {
      const result = await this.storesService.findAll(query);
      return this.responseService.paginated(
        result.data,
        result.meta.total,
        result.meta.page,
        result.meta.limit,
        'Tiendas obtenidas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        'Error al obtener las tiendas',
        error.message,
      );
    }
  }

  // QUI-1003 — declarado antes de `:id` para que el segmento literal gane la
  // ruta. Mismos permisos que crear o editar la tienda (basta uno).
  @Get('slug-availability')
  @Permissions('organization:stores:create', 'organization:stores:update')
  async slugAvailability(@Query() query: StoreSlugAvailabilityQueryDto) {
    const result = await this.storesService.checkSlugAvailability(
      query.slug,
      query.exclude_store_id,
    );
    return this.responseService.success(result);
  }

  @Get('check-code')
  async checkCode(@Query('code') code: string) {
    try {
      const exists = await this.storesService.checkCode(code);
      if (exists) {
        return this.responseService.conflict(
          'El código de tienda ya existe',
          'store_code',
        );
      }
      return this.responseService.success({ available: true });
    } catch (error) {
      return this.responseService.error(
        'Error al verificar el código',
        error.message,
      );
    }
  }

  @Get('stats')
  @Permissions('organization:stores:read')
  async getStats() {
    try {
      const result = await this.storesService.getGlobalDashboard();
      return this.responseService.success(
        result,
        'Estadísticas de tiendas obtenidas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        'Error al obtener las estadísticas de tiendas',
        error.message,
      );
    }
  }

  @Get('dashboard/profit-loss')
  @Permissions('organization:stores:read')
  async getDashboardProfitLoss(@Query() query: AnalyticsQueryDto) {
    // Sin try/catch: un fallo debe llegar como error HTTP (vendix-error-handling),
    // no como 200 con success:false que la vista pintaría como ceros reales.
    const result =
      await this.storesDashboardService.getProfitLossSummary(query);
    return this.responseService.success(
      result,
      'Resumen financiero de tiendas obtenido exitosamente',
    );
  }

  @Get(':id')
  @Permissions('organization:stores:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    try {
      const store = await this.storesService.findOne(id);
      return this.responseService.success(
        store,
        'Tienda obtenida exitosamente',
      );
    } catch (error) {
      if (error.message.includes('Store not found')) {
        return this.responseService.notFound('Tienda no encontrada', 'Store');
      }
      return this.responseService.error(
        'Error al obtener la tienda',
        error.message,
      );
    }
  }

  @Patch(':id')
  @Permissions('organization:stores:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() updateStoreDto: UpdateStoreDto,
  ) {
    try {
      const store = await this.storesService.update(id, updateStoreDto);
      return this.responseService.updated(
        store,
        'Tienda actualizada exitosamente',
      );
    } catch (error) {
      if (error.message.includes('Store not found')) {
        return this.responseService.notFound('Tienda no encontrada', 'Store');
      }
      // QUI-1003 — slug inválido o en uso: llevan su `error_code` y su status;
      // envolverlos los convertiría en un «Error al actualizar» genérico.
      if (
        error?.errorCode === ErrorCodes.STORE_SLUG_TAKEN.code ||
        error?.errorCode === ErrorCodes.STORE_SLUG_INVALID.code
      ) {
        throw error;
      }
      return this.responseService.error(
        'Error al actualizar la tienda',
        error.message,
      );
    }
  }

  @Delete(':id')
  @Permissions('organization:stores:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    try {
      await this.storesService.remove(id);
      return this.responseService.deleted('Tienda eliminada exitosamente');
    } catch (error) {
      if (error.message.includes('Store not found')) {
        return this.responseService.notFound('Tienda no encontrada', 'Store');
      }
      if (error.message.includes('Cannot delete store with active orders')) {
        return this.responseService.conflict(
          'No se puede eliminar la tienda porque tiene órdenes activas',
          error.message,
        );
      }
      return this.responseService.error(
        'Error al eliminar la tienda',
        error.message,
      );
    }
  }

  @Get(':id/settings')
  @Permissions('organization:stores:read')
  async getSettings(@Param('id', ParseIntPipe) storeId: number) {
    try {
      const settings = await this.storesService.getStoreSettings(storeId);
      return this.responseService.success(
        settings,
        'Configuración de tienda obtenida exitosamente',
      );
    } catch (error) {
      if (error.message.includes('Store not found')) {
        return this.responseService.notFound('Tienda no encontrada', 'Store');
      }
      return this.responseService.error(
        'Error al obtener la configuración de la tienda',
        error.message,
      );
    }
  }

  @Patch(':id/settings')
  @Permissions('organization:stores:update')
  async updateSettings(
    @Param('id', ParseIntPipe) storeId: number,
    @Body() settingsDto: UpdateStoreSettingsDto,
  ) {
    try {
      const settings = await this.storesService.updateStoreSettings(
        storeId,
        settingsDto,
      );
      return this.responseService.updated(
        settings,
        'Configuración de tienda actualizada exitosamente',
      );
    } catch (error) {
      if (error.message.includes('Store not found')) {
        return this.responseService.notFound('Tienda no encontrada', 'Store');
      }
      return this.responseService.error(
        'Error al actualizar la configuración de la tienda',
        error.message,
      );
    }
  }

  @Post(':id/settings/reset')
  @Permissions('organization:stores:update')
  async resetSettings(@Param('id', ParseIntPipe) storeId: number) {
    try {
      const settings = await this.storesService.resetStoreSettings(storeId);
      return this.responseService.updated(
        settings,
        'Configuración restablecida a valores por defecto',
      );
    } catch (error) {
      if (error.message.includes('Store not found')) {
        return this.responseService.notFound('Tienda no encontrada', 'Store');
      }
      return this.responseService.error(
        'Error al restablecer la configuración',
        error.message,
      );
    }
  }

  @Get(':id/stats')
  @Permissions('organization:stores:read')
  async getStoreStats(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: StoreDashboardDto,
  ) {
    try {
      const result = await this.storesService.getDashboard(id, query);
      return this.responseService.success(
        result,
        'Estadísticas de tienda obtenidas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        'Error al obtener las estadísticas de tienda',
        error.message,
      );
    }
  }
}
