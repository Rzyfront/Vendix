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
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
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
import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';

/**
 * QUI-1077: los errores salen como excepciones para que el filtro global
 * responda con el status HTTP real. Antes se devolvía
 * `responseService.notFound/conflict/error(...)` como cuerpo y Nest respondía
 * HTTP 200 con `statusCode: 404` adentro.
 */
function isStoreNotFound(error: unknown): boolean {
  if (error instanceof VendixHttpException) {
    return error.errorCode === ErrorCodes.ORG_STORE_001.code;
  }
  return error instanceof Error && error.message.includes('Store not found');
}

/** Traduce «tienda no encontrada» a 404 en español; el resto se relanza tal cual. */
function rethrowStoreError(error: unknown): never {
  if (isStoreNotFound(error)) {
    throw new VendixHttpException(
      ErrorCodes.ORG_STORE_001,
      'Tienda no encontrada',
    );
  }
  throw error;
}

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
      if (error?.code === 'P2002') {
        throw new ConflictException('La tienda ya existe en esta organización');
      }
      if (
        error instanceof Error &&
        error.message.includes('Organization not found')
      ) {
        throw new NotFoundException('Organización no encontrada');
      }
      throw error;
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
      rethrowStoreError(error);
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
    // Un código ocupado es una respuesta válida (available:false), no un
    // error: el modal de creación lee `data.available`.
    const exists = await this.storesService.checkCode(code);
    if (exists) {
      return this.responseService.success(
        { available: false },
        'El código de tienda ya existe',
      );
    }
    return this.responseService.success({ available: true });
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
      rethrowStoreError(error);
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
      rethrowStoreError(error);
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
      rethrowStoreError(error);
    }
  }

  @Delete(':id')
  @Permissions('organization:stores:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    try {
      await this.storesService.remove(id);
      return this.responseService.deleted('Tienda eliminada exitosamente');
    } catch (error) {
      if (
        error instanceof BadRequestException &&
        error.message.includes('Cannot delete store with active orders')
      ) {
        throw new BadRequestException(
          'No se puede eliminar la tienda porque tiene órdenes activas',
        );
      }
      rethrowStoreError(error);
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
      rethrowStoreError(error);
    }
  }

  /**
   * Partial update by key (QUI-1196, contract change declared in the PR):
   * inside each section the request keys replace the stored ones and every
   * key or section the request leaves out is kept. Omitting a key no longer
   * deletes it; send the value to change it. The organization modal sends
   * only the keys it changed (`changedSettingKeys`).
   */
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
      rethrowStoreError(error);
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
      rethrowStoreError(error);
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
      rethrowStoreError(error);
    }
  }
}
