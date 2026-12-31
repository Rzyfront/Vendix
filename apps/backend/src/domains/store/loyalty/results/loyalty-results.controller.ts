import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { emitReportExport } from '@common/reports/report-export';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { LoyaltyResultsQueryDto } from '../dto/loyalty-results.dto';
import { LOYALTY_ADJUST_PERMISSION } from '../loyalty.constants';
import { loyaltyActor } from '../settings/loyalty-actor';
import { loyaltyResultsContext, loyaltyResultsSheets } from './loyalty-results.export';
import { LoyaltyResultsService, UNUSUAL_ON_SCREEN } from './loyalty-results.service';

/**
 * QUI-1492 — Marketing › Fidelidad › Resultados. Pide el permiso de quien supervisa y no
 * el de leer: ese lo tiene cada cajero, y aquí están los costos y lo que hizo cada uno.
 */
@Controller('store/loyalty/analytics')
@UseGuards(PermissionsGuard)
export class LoyaltyResultsController {
  constructor(
    private readonly results: LoyaltyResultsService,
    private readonly response: ResponseService,
  ) {}

  @Get('summary')
  @Permissions(LOYALTY_ADJUST_PERMISSION)
  async summary(@Query() query: LoyaltyResultsQueryDto) {
    const { rewards: _rewards, unusual, ...results } = await this.results.read(loyaltyActor().store_id, query);
    return this.response.success({
      ...results,
      unusual: { total: unusual.length, rows: unusual.slice(0, UNUSUAL_ON_SCREEN) },
    });
  }

  @Get('export')
  @Permissions(LOYALTY_ADJUST_PERMISSION)
  async export(@Query() query: LoyaltyResultsQueryDto, @Res() res: Response): Promise<void> {
    const results = await this.results.read(loyaltyActor().store_id, query);
    await emitReportExport(res, 'resultados_fidelidad', loyaltyResultsSheets(results), loyaltyResultsContext(results));
  }
}
