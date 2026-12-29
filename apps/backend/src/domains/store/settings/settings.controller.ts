import {
  Controller,
  Get,
  Patch,
  Post,
  Put,
  Body,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { SettingsService } from './settings.service';
import { ScheduleValidationService } from './schedule-validation.service';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { IsString } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { SavePanelOrderDto } from '../../auth/dto/save-panel-order.dto';
import { UpdateStoreFiscalDataDto } from './dto/update-store-fiscal-data.dto';
import { SaveStoreRntDto } from './dto/save-store-rnt.dto';
import { FiscalNitCheckQueryDto } from '@common/dto/fiscal-nit-check-query.dto';
import { StoreSlugAvailabilityQueryDto } from '@common/dto/store-slug-availability-query.dto';

export class ApplyTemplateDto {
  @IsString()
  template_name: string;
}

@ApiTags('Store Settings')
@Controller('store/settings')
@UseGuards(PermissionsGuard)
export class SettingsController {
  constructor(
    private readonly settingsService: SettingsService,
    private readonly scheduleValidationService: ScheduleValidationService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:settings:read')
  @ApiOperation({ summary: 'Get current store settings' })
  @ApiResponse({
    status: 200,
    description: 'Store settings retrieved successfully',
  })
  async getSettings() {
    const settings = await this.settingsService.getSettings();
    return this.responseService.success(settings);
  }

  @Get('schedule-status')
  @Permissions('store:pos:access')
  @ApiOperation({ summary: 'Get POS schedule validation status' })
  @ApiResponse({
    status: 200,
    description: 'Schedule status retrieved successfully',
  })
  async getScheduleStatus() {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;

    if (!storeId) {
      return this.responseService.error('Store context required');
    }

    // Si el usuario es admin y el estado de validación, a la vez (QUI-1396)
    const [isAdmin, validation] = await Promise.all([
      this.scheduleValidationService.canBypassScheduleCheck(),
      this.scheduleValidationService.validateBusinessHours(storeId),
    ]);

    return this.responseService.success({
      ...validation,
      isAdmin,
      canBypass: isAdmin,
    });
  }

  // QUI-1003 — mismo permiso que el guardado que escribe el slug. La tienda
  // que se excluye es siempre la del contexto (`exclude_store_id` se ignora).
  @Get('slug-availability')
  @Permissions('store:settings:update')
  @ApiOperation({ summary: 'Check if a store slug is available' })
  async slugAvailability(@Query() query: StoreSlugAvailabilityQueryDto) {
    const result = await this.settingsService.checkStoreSlugAvailability(
      query.slug,
    );
    return this.responseService.success(result);
  }

  @Patch()
  @Permissions('store:settings:update')
  @ApiOperation({ summary: 'Update store settings (overwrite sections)' })
  @ApiResponse({
    status: 200,
    description: 'Settings updated successfully',
  })
  // Body intentionally typed as a plain record so deprecated keys are not
  // rejected by the global ValidationPipe before reaching the service.
  // The service runs `sanitizeAndValidate(raw)` to drop unknown keys and
  // validate retained sections against `UpdateSettingsDto`.
  async updateSettings(@Body() raw: Record<string, unknown>) {
    await this.settingsService.updateSettings(raw);
    // Re-read via getSettings() to return the full projection (including app from branding)
    const settings = await this.settingsService.getSettings();
    return this.responseService.success(
      settings,
      'Settings updated successfully',
    );
  }

  /**
   * QUI-1392 · Orden del panel para toda la tienda. Entrada propia y no una
   * sección del PATCH: ese formulario reenvía los ajustes completos y un orden
   * viejo pisaría el nuevo.
   */
  @Put('panel-order')
  @Permissions('store:settings:update')
  @ApiOperation({ summary: 'Set the order of the store panel' })
  async savePanelOrder(@Body() dto: SavePanelOrderDto) {
    const panel_order = await this.settingsService.savePanelOrder(dto);
    return this.responseService.success({ panel_order }, 'Orden del panel guardado');
  }

  @Patch('fiscal-data')
  @Permissions('store:settings:fiscal_data:write')
  @ApiOperation({
    summary:
      'Patch the legal/tax identity (fiscal_data) section of store settings',
  })
  @ApiResponse({
    status: 200,
    description: 'Fiscal data section updated successfully',
  })
  async updateFiscalData(@Body() dto: UpdateStoreFiscalDataDto) {
    // C7 (Parte C): `warnings` avisa (sin bloquear) si cambió el NIT con la
    // facturación electrónica activa.
    const { fiscal_data, fiscal_calendar, warnings } =
      await this.settingsService.updateFiscalDataWithCalendar(
        dto as unknown as Record<string, unknown>,
      );
    return this.responseService.success(
      { fiscal_data, fiscal_calendar, warnings },
      'Fiscal data updated successfully',
    );
  }

  @Get('fiscal-data')
  @Permissions('store:settings:fiscal_data:read')
  @ApiOperation({
    summary:
      'Get the legal/tax identity (fiscal_data) section for the current fiscal scope',
  })
  @ApiResponse({
    status: 200,
    description: 'Fiscal data section returned successfully',
  })
  async getFiscalData() {
    const fiscalData = await this.settingsService.getFiscalData();
    return this.responseService.success({ fiscal_data: fiscalData });
  }

  /**
   * QUI-1441 — el RNT es de la tienda aunque la identidad fiscal sea de la
   * organización: por eso tiene entrada propia y no viaja en `fiscal_data`.
   */
  @Get('rnt')
  @Permissions('store:settings:fiscal_data:read')
  @ApiOperation({ summary: 'Get the tourism registry number (RNT) of the store' })
  async getRnt() {
    return this.responseService.success(await this.settingsService.getRnt());
  }

  @Put('rnt')
  @Permissions('store:settings:fiscal_data:write')
  @ApiOperation({ summary: 'Set the tourism registry number (RNT) of the store' })
  async saveRnt(@Body() dto: SaveStoreRntDto) {
    const rnt_number = await this.settingsService.saveRnt(dto.rnt_number);
    return this.responseService.success({ rnt_number }, 'RNT guardado');
  }

  @Get('fiscal-data/nit-check')
  @Permissions('store:settings:fiscal_data:read')
  @ApiOperation({
    summary: 'Whether another store of the same organization already uses this NIT',
  })
  async checkFiscalNit(@Query() query: FiscalNitCheckQueryDto) {
    return this.responseService.success(
      await this.settingsService.checkFiscalNit(query.nit),
    );
  }

  @Post('reset')
  @Permissions('store:settings:update')
  @ApiOperation({ summary: 'Reset settings to defaults' })
  @ApiResponse({
    status: 200,
    description: 'Settings reset to defaults',
  })
  async resetToDefault() {
    const settings = await this.settingsService.resetToDefault();
    return this.responseService.success(settings, 'Settings reset to defaults');
  }

  @Get('templates')
  @Permissions('store:settings:read')
  @ApiOperation({ summary: 'Get available system templates' })
  @ApiResponse({
    status: 200,
    description: 'Templates retrieved successfully',
  })
  async getSystemTemplates() {
    const templates = await this.settingsService.getSystemTemplates();
    return this.responseService.success(templates);
  }

  @Post('apply-template')
  @Permissions('store:settings:update')
  @ApiOperation({ summary: 'Apply a system template to store' })
  @ApiResponse({
    status: 200,
    description: 'Template applied successfully',
  })
  async applyTemplate(@Body() body: ApplyTemplateDto) {
    const settings = await this.settingsService.applyTemplate(
      body.template_name,
    );
    return this.responseService.success(
      settings,
      'Template applied successfully',
    );
  }
}
