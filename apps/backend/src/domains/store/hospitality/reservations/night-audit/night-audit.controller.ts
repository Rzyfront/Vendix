import { Body, Controller, Get, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { LodgingNightAuditService } from './night-audit.service';
import { CloseNightAuditDto, NightAuditQueryDto, ReopenNightAuditDto } from './night-audit.dto';
import { formatShortDate } from '../stay-dates';
import { emitReportExport } from '../../../../../common/reports/report-export';
import type { ReportSheet } from '../../../../../common/reports/report-column.types';
import { RequestContextService } from '../../../../../common/context/request-context.service';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../../../common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { kpiSheet } from '../../../analytics/utils/report-export.helpers';
import { IndustryModuleGuard } from '../../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../../common/decorators/industry-module.decorator';

/** Hospitality Suite (H7.1) — night audit: close and reopen the business day. */
@Controller('store/hospitality/night-audit')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('hospitality_reservations')
export class LodgingNightAuditController {
  constructor(
    private readonly nightAudit: LodgingNightAuditService,
    private readonly responseService: ResponseService,
    private readonly prisma: StorePrismaService,
  ) {}

  @ApiOperation({ summary: 'Excel del cierre del día' })
  @Get('export')
  @Permissions('store:lodging:night_audit:close')
  async export(
    @Query() query: NightAuditQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const view = await this.nightAudit.get(query.date);
    const storeId = RequestContextService.getStoreId();
    const tz = storeId
      ? await resolveStoreTimezone(this.prisma, storeId)
      : DEFAULT_STORE_TIMEZONE;
    const { summary } = view;
    const reservationSheet = (
      name: string,
      rows: typeof summary.no_shows,
    ): ReportSheet => ({
      name,
      columns: [
        { key: 'reservation_number', header: 'Reserva', type: 'text' },
        { key: 'guest_name', header: 'Huésped', type: 'text' },
      ],
      rows: rows.map((r) => ({ ...r })),
      tz,
    });

    await emitReportExport(
      res,
      'cierre-del-dia',
      [
        kpiSheet(
          'Cierre del día',
          [
            ['Habitaciones', summary.rooms_total],
            ['Habitaciones ocupadas', summary.rooms_occupied],
            ['Noches cargadas', summary.nights_posted],
            ['Ingreso de habitaciones', Number(summary.room_revenue)],
            ['No presentados', summary.no_shows.length],
            ['Llegadas pendientes', summary.pending_arrivals.length],
            ['Descuadres', summary.discrepancies.length],
          ],
          tz,
        ),
        reservationSheet('No presentados', summary.no_shows),
        reservationSheet('Llegadas pendientes', summary.pending_arrivals),
        {
          name: 'Descuadres',
          columns: [
            { key: 'reservation_number', header: 'Reserva', type: 'text' },
            { key: 'guest_name', header: 'Huésped', type: 'text' },
            { key: 'room', header: 'Habitación', type: 'text' },
            { key: 'rate_amount', header: 'Tarifa', type: 'currency' },
            { key: 'reason', header: 'Motivo', type: 'text' },
          ],
          rows: summary.discrepancies.map((d) => ({
            ...d,
            rate_amount: Number(d.rate_amount),
            reason: d.reason === 'voided' ? 'Anulada' : 'Sin cargar',
          })),
          tz,
        },
      ],
      {
        title: 'Cierre del día',
        tz,
        range: {
          date_from: view.business_date,
          date_to: view.business_date,
        },
        dayOnly: true,
      },
    );
  }

  @ApiOperation({ summary: 'Resumen del día de negocio: noches, no-shows, llegadas pendientes y descuadre' })
  @Get()
  @Permissions('store:lodging:night_audit:close')
  async get(@Query() query: NightAuditQueryDto) {
    const result = await this.nightAudit.get(query.date);
    return this.responseService.success(result);
  }

  @ApiOperation({ summary: 'Cerrar el día: carga las noches, marca no-shows y congela la fecha' })
  @Post('close')
  @Permissions('store:lodging:night_audit:close')
  async close(@Body() dto: CloseNightAuditDto) {
    const result = await this.nightAudit.close(dto.date, dto.mark_no_shows ?? true);
    return this.responseService.success(result, `Día ${formatShortDate(result.business_date)} cerrado`);
  }

  @ApiOperation({ summary: 'Reabrir un día cerrado con motivo' })
  @Post('reopen')
  @Permissions('store:lodging:night_audit:reopen')
  async reopen(@Body() dto: ReopenNightAuditDto) {
    const result = await this.nightAudit.reopen(dto.date, dto.reason);
    return this.responseService.success(result, `Día ${formatShortDate(dto.date)} reabierto`);
  }
}
