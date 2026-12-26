import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { ResponseService } from '@common/responses/response.service';
import { emitReportExport } from '@common/reports/report-export';
import { ReportFilterLabelsService } from '../../analytics/services/report-filter-labels.service';
import type { ReportColumn } from '@common/reports/report-column.types';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../common/decorators/industry-module.decorator';
import { ManufacturingReportsService } from './manufacturing-reports.service';
import { ManufacturingReportQueryDto } from './manufacturing-reports-query.dto';

const PRODUCTION_COLUMNS: ReportColumn[] = [
  { key: 'plant_name', header: 'Planta', type: 'text' },
  { key: 'orders_count', header: 'Órdenes producidas', type: 'number' },
  { key: 'produced_qty', header: 'Cantidad producida', type: 'number' },
  { key: 'standard_cost', header: 'Costo planificado (de lo producido)', type: 'currency' },
  { key: 'actual_cost', header: 'Costo real', type: 'currency' },
  { key: 'cost_variance', header: 'Variación', type: 'currency' },
  { key: 'avg_unit_cost', header: 'Costo unitario promedio', type: 'currency' },
];

const CONSUMPTION_COLUMNS: ReportColumn[] = [
  { key: 'plant_name', header: 'Planta', type: 'text' },
  { key: 'supply_name', header: 'Insumo', type: 'text' },
  { key: 'sku', header: 'SKU', type: 'text' },
  { key: 'unit', header: 'Unidad', type: 'text' },
  { key: 'consumed_qty', header: 'Cantidad consumida', type: 'number' },
  { key: 'total_cost', header: 'Costo', type: 'currency' },
];

/**
 * Reports by plant (QUI-1013 fase 2). Reads and XLSX exports share the same
 * service result, so the file totals equal the screen totals.
 * No try/catch: exceptions reach the global filter with their real status.
 */
@Controller('store/manufacturing/reports')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('manufacturing_orders')
export class ManufacturingReportsController {
  constructor(
    private readonly reports: ManufacturingReportsService,
    private readonly responseService: ResponseService,
    private readonly filterLabels: ReportFilterLabelsService,
  ) {}

  private async context(title: string, tz: string, query: ManufacturingReportQueryDto) {
    const filters = await this.filterLabels.describe(query, ['plant_id'], tz);
    return { title, tz, range: query, filters };
  }

  @Get('production-by-plant')
  @Permissions('store:analytics:read')
  async productionByPlant(@Query() query: ManufacturingReportQueryDto) {
    const result = await this.reports.getProductionByPlant(query);
    return this.responseService.success(result.data, 'Reporte obtenido', result.meta);
  }

  @Get('production-by-plant/export')
  @Permissions('store:analytics:read')
  async exportProductionByPlant(
    @Query() query: ManufacturingReportQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.reports.resolveTimezone();
    const result = await this.reports.getProductionByPlant(query);
    await emitReportExport(
      res,
      'produccion_por_planta',
      [
        {
          name: 'Producción por planta',
          columns: PRODUCTION_COLUMNS,
          rows: result.data as unknown as Record<string, unknown>[],
          tz,
          totals: { plant_name: 'Total', ...result.meta.totals },
        },
      ],
      await this.context('Producción por planta', tz, query),
    );
  }

  @Get('consumption-by-plant')
  @Permissions('store:analytics:read')
  async consumptionByPlant(@Query() query: ManufacturingReportQueryDto) {
    const result = await this.reports.getConsumptionByPlant(query);
    return this.responseService.success(result.data, 'Reporte obtenido', result.meta);
  }

  @Get('consumption-by-plant/export')
  @Permissions('store:analytics:read')
  async exportConsumptionByPlant(
    @Query() query: ManufacturingReportQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.reports.resolveTimezone();
    const result = await this.reports.getConsumptionByPlant(query);
    await emitReportExport(
      res,
      'consumo_insumos_por_planta',
      [
        {
          name: 'Consumo por planta',
          columns: CONSUMPTION_COLUMNS,
          rows: result.data as unknown as Record<string, unknown>[],
          tz,
          totals: { plant_name: 'Total', total_cost: result.meta.totals.total_cost },
        },
      ],
      await this.context('Consumo de insumos por planta', tz, query),
    );
  }
}
