import { Controller, Get, Patch, Put, Body, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { SettingsService } from './settings.service';
import {
  UpdateSettingsDto,
  UpdateOrgInventorySettingsDto,
  UpdateOrgFiscalDataDto,
} from './dto';
import { FiscalNitCheckQueryDto } from '@common/dto/fiscal-nit-check-query.dto';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';

@ApiTags('Organization Settings')
@Controller('organization/settings')
@UseGuards(PermissionsGuard)
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  @Permissions('organization:settings:read')
  @ApiOperation({ summary: 'Get organization settings' })
  @ApiResponse({
    status: 200,
    description: 'Organization settings retrieved successfully',
  })
  async findOne() {
    return this.settingsService.findOne();
  }

  @Put()
  @Permissions('organization:settings:update')
  @ApiOperation({ summary: 'Update organization settings' })
  @ApiResponse({
    status: 200,
    description: 'Organization settings updated successfully',
  })
  async update(@Body() updateDto: UpdateSettingsDto) {
    return this.settingsService.update(updateDto);
  }

  // ---------------------------------------------------------------------------
  // Inventory section (Plan Unificado P3.2 — costing_method)
  //
  // Permission strings: `organization:settings:inventory:{read,write}`. ORG_ADMIN
  // and owner roles las heredan automáticamente porque el seeder aplica
  // `p.name.startsWith('organization:')` (ver `permissions-roles.seed.ts`).
  // ---------------------------------------------------------------------------

  @Get('inventory')
  @Permissions('organization:settings:inventory:read')
  @ApiOperation({
    summary:
      'Get the organization-level inventory settings (mode, costing_method, alerts).',
  })
  @ApiResponse({
    status: 200,
    description: 'Inventory section returned merged with defaults.',
  })
  async getInventory() {
    return this.settingsService.getInventory();
  }

  @Put('inventory')
  @Permissions('organization:settings:inventory:write')
  @ApiOperation({
    summary:
      'Update the organization-level inventory settings (currently only `costing_method`). LIFO is rejected.',
  })
  @ApiResponse({
    status: 200,
    description: 'Updated inventory section.',
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failure (e.g. lifo or cpp not allowed).',
  })
  async updateInventory(@Body() dto: UpdateOrgInventorySettingsDto) {
    return this.settingsService.updateInventory(dto);
  }

  // ---------------------------------------------------------------------------
  // Fiscal Data section (legal/tax identity)
  //
  // Dedicated endpoint that deep-merges over `settings.fiscal_data` without
  // touching other sections. Required because the generic `PUT /organization/
  // settings` overwrites the full `settings` JSON and would wipe branding,
  // fonts, inventory, etc., when the fiscal wizard step PATCHes just this
  // sub-section.
  // ---------------------------------------------------------------------------

  @Get('fiscal-data')
  @Permissions('organization:settings:fiscal_data:read')
  @ApiOperation({
    summary:
      'Get the legal/tax identity (fiscal_data) section for the resolved fiscal scope',
  })
  async getFiscalData(@Query('store_id') storeIdRaw?: string) {
    const storeId = storeIdRaw ? Number(storeIdRaw) : undefined;
    const fiscalData = await this.settingsService.getFiscalData(storeId);
    return { fiscal_data: fiscalData };
  }

  @Get('fiscal-data/nit-check')
  @Permissions('organization:settings:fiscal_data:read')
  @ApiOperation({
    summary: 'Whether another store of the organization already uses this NIT',
  })
  async checkFiscalNit(@Query() query: FiscalNitCheckQueryDto) {
    return this.settingsService.checkFiscalNit(query.nit, query.store_id);
  }

  @Patch('fiscal-data')
  @Permissions('organization:settings:fiscal_data:write')
  @ApiOperation({
    summary:
      'Patch the legal/tax identity (fiscal_data) section of organization settings',
  })
  @ApiResponse({
    status: 200,
    description: 'Fiscal data section updated successfully',
  })
  async updateFiscalData(
    @Body() dto: UpdateOrgFiscalDataDto,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const storeId = dto.store_id ?? (storeIdRaw ? Number(storeIdRaw) : undefined);
    // C7 (Parte C): `warnings` avisa (sin bloquear) si cambió el NIT con la
    // facturación electrónica activa.
    const { fiscal_data, fiscal_calendar, warnings } =
      await this.settingsService.updateFiscalDataWithCalendar(
        dto as unknown as Record<string, unknown>,
        storeId,
      );
    return { fiscal_data, fiscal_calendar, warnings };
  }
}
