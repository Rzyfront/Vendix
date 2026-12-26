import 'reflect-metadata';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Workbook } from 'exceljs';
import type { Response } from 'express';
import { AnalyticsController } from './analytics.controller';
import { DispatchAnalyticsService } from './services/dispatch-analytics.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { XLSX_CONTENT_TYPE } from '@common/reports/report-response.util';

// QUI-1026: el módulo se llama «Rutas»; la hoja del Excel ya no debe decir «Planillas».
describe('AnalyticsController dispatch routes XLSX export (QUI-1026)', () => {
  let controller: AnalyticsController;
  let getPlanillasForExport: jest.Mock;
  let headers: Record<string, string>;
  let body: Buffer | undefined;
  let res: Response;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'performance', 'queueMicrotask'] });
    jest.setSystemTime(new Date('2026-02-01T15:00:00.000Z'));
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false });
    const prisma = { store_settings: { findFirst: jest.fn().mockResolvedValue(null) } } as unknown as StorePrismaService;
    getPlanillasForExport = jest.fn().mockResolvedValue({
      rows: [{ route_number: 'R-001', route_code: 'ABC', status: 'Cerrada', paradas_total: 4 }],
    });
    const dispatch = { getPlanillasForExport } as unknown as DispatchAnalyticsService;
    controller = new AnalyticsController(null!, null!, null!, null!, null!, null!, null!, null!, dispatch, null!, new ResponseService(), prisma, null!, null!, { describe: jest.fn().mockResolvedValue([]) } as any);
    headers = {};
    body = undefined;
    res = {
      set: jest.fn((values: Record<string, string>) => { Object.assign(headers, values); }),
      end: jest.fn((buffer: Buffer) => { body = buffer; }),
    } as unknown as Response;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('keeps the existing export endpoint', () => {
    expect(Reflect.getMetadata(PATH_METADATA, AnalyticsController.prototype.exportDispatchPlanillas)).toBe('dispatch/planillas/export');
  });

  it('names the sheet «Rutas» and keeps the rutas_despacho filename, columns and data', async () => {
    const query = { page: 1 } as Parameters<AnalyticsController['exportDispatchPlanillas']>[0];
    await controller.exportDispatchPlanillas(query, res);

    expect(getPlanillasForExport).toHaveBeenCalledWith(query);
    expect(headers['Content-Type']).toBe(XLSX_CONTENT_TYPE);
    expect(headers['Content-Disposition']).toContain('rutas_despacho_');

    expect(Buffer.isBuffer(body)).toBe(true);
    const workbook = new Workbook();
    await workbook.xlsx.load(body! as unknown as ArrayBuffer);
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual(['Rutas', 'Filtros aplicados']);
    expect(workbook.getWorksheet('Planillas')).toBeUndefined();

    const sheet = workbook.getWorksheet('Rutas')!;
    const header = sheet.getRow(1).values as unknown[];
    expect(header.slice(1, 4)).toEqual(['Nº Ruta', 'Código', 'Estado']);
    expect(header).toContain('Diferencia');
    expect(sheet.getCell('A2').value).toBe('R-001');
    expect(sheet.getCell('B2').value).toBe('ABC');
  });
});
