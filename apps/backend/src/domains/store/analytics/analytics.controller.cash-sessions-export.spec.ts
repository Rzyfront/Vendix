import 'reflect-metadata';
import { Workbook } from 'exceljs';
import type { Response } from 'express';
import { AnalyticsController } from './analytics.controller';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { XLSX_CONTENT_TYPE } from '@common/reports/report-response.util';

describe('AnalyticsController cash-sessions XLSX export (QUI-543)', () => {
  let controller: AnalyticsController;
  let financial: { getCashSessionsForExport: jest.Mock; getCashSessionsReport: jest.Mock };
  let headers: Record<string, string>;
  let body: Buffer | undefined;
  let res: Response;

  const OPENED = new Date('2026-07-08T15:30:00.000Z');
  const SESSION = {
    opened_at: OPENED, closed_at: null, register_name: 'Caja 1', opened_by_name: 'Ana Ruiz',
    closed_by_name: null, opening_amount: 50, total_sales: 200.5, total_expenses: 30,
    expected_closing_amount: 140.5, actual_closing_amount: 140, difference: -0.5, status: 'closed',
    payment_methods: [
      { method: 'cash', label: 'Efectivo', count: 1, total: 120.5 },
      { method: 'card', label: 'Tarjeta', count: 1, total: 80 },
    ],
  };
  const TOTALS = {
    opening_amount: 50, total_sales: 200.5, total_expenses: 30, expected_closing_amount: 140.5,
    actual_closing_amount: 140, difference: -0.5, method_count: 2, method_total: 200.5,
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false });
    const prisma = { store_settings: { findFirst: jest.fn().mockResolvedValue(null) } } as unknown as StorePrismaService;
    financial = { getCashSessionsForExport: jest.fn(), getCashSessionsReport: jest.fn() };
    controller = new AnalyticsController(null!, null!, null!, null!, null!, financial as any, null!, null!, null!, null!, new ResponseService(), prisma, null!, null!, { describe: jest.fn().mockResolvedValue([]) } as any);
    headers = {};
    body = undefined;
    res = {
      set: jest.fn((values: Record<string, string>) => { Object.assign(headers, values); }),
      end: jest.fn((buffer: Buffer) => { body = buffer; }),
    } as unknown as Response;
  });

  afterEach(() => jest.restoreAllMocks());

  it('emite dos hojas: «Sesiones» y «Detalle por método», con fila de totales', async () => {
    financial.getCashSessionsForExport.mockResolvedValue({
      sessions: [SESSION],
      methods: [
        { register_name: 'Caja 1', opened_at: OPENED, closed_at: null, opened_by_name: 'Ana Ruiz', method: 'Efectivo', method_count: 1, method_total: 120.5 },
        { register_name: 'Caja 1', opened_at: OPENED, closed_at: null, opened_by_name: 'Ana Ruiz', method: 'Tarjeta', method_count: 1, method_total: 80 },
      ],
      totals: TOTALS,
      truncated: false,
    });

    await controller.exportCashSessions({} as any, res);

    expect(headers['Content-Type']).toBe(XLSX_CONTENT_TYPE);
    const wb = new Workbook();
    await wb.xlsx.load(body! as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Sesiones', 'Detalle por método', 'Filtros aplicados']);

    const sessions = wb.getWorksheet('Sesiones')!;
    const headerRow = sessions.getRow(1).values as unknown[];
    expect(headerRow).toContain('Salidas de caja');
    expect(headerRow).not.toContain('Gastos');
    // Fila 2 = datos, fila 3 = totales del rango.
    const salidasCol = headerRow.indexOf('Salidas de caja');
    expect(sessions.getRow(2).getCell(salidasCol).value).toBe(30);
    const totalsRow = sessions.getRow(3);
    expect(totalsRow.getCell(headerRow.indexOf('Caja')).value).toBe('TOTAL');
    expect(totalsRow.getCell(headerRow.indexOf('Monto Apertura')).value).toBe(50);
    expect(totalsRow.getCell(headerRow.indexOf('Cierre Esperado')).value).toBe(140.5);
    expect(totalsRow.getCell(headerRow.indexOf('Cierre Real')).value).toBe(140);
    expect(totalsRow.getCell(headerRow.indexOf('Diferencia')).value).toBe(-0.5);

    const detail = wb.getWorksheet('Detalle por método')!;
    expect((detail.getRow(1).values as unknown[]).slice(1)).toEqual([
      'Caja', 'Apertura', 'Cierre', 'Abrió', 'Método de pago', 'Nº ventas', 'Total método',
    ]);
    expect(detail.getRow(2).getCell(5).value).toBe('Efectivo');
    expect(detail.getRow(3).getCell(5).value).toBe('Tarjeta');
    expect(detail.getRow(4).getCell(1).value).toBe('TOTAL');
    expect(detail.getRow(4).getCell(7).value).toBe(200.5);
  });

  it('rotula «TOTAL (rango completo)» en ambas hojas cuando el archivo alcanza el tope', async () => {
    financial.getCashSessionsForExport.mockResolvedValue({
      sessions: [SESSION],
      methods: [
        { register_name: 'Caja 1', opened_at: OPENED, closed_at: null, opened_by_name: 'Ana Ruiz', method: 'Efectivo', method_count: 1, method_total: 120.5 },
      ],
      totals: TOTALS,
      truncated: true,
    });

    await controller.exportCashSessions({} as any, res);

    const wb = new Workbook();
    await wb.xlsx.load(body! as unknown as ArrayBuffer);
    const sessions = wb.getWorksheet('Sesiones')!;
    const headerRow = sessions.getRow(1).values as unknown[];
    expect(sessions.getRow(3).getCell(headerRow.indexOf('Caja')).value).toBe('TOTAL (rango completo)');
    expect(sessions.getRow(3).getCell(headerRow.indexOf('Ventas')).value).toBe(200.5);
    const detail = wb.getWorksheet('Detalle por método')!;
    expect(detail.getRow(3).getCell(1).value).toBe('TOTAL (rango completo)');
  });

  it('la pantalla expone meta.totals del rango completo (mismo origen que el XLSX)', async () => {
    financial.getCashSessionsReport.mockResolvedValue({
      data: [SESSION],
      totals: TOTALS,
      meta: { pagination: { total: 1, page: 1, limit: 10, total_pages: 1 } },
    });

    const response = await controller.getCashSessionsReport({} as any);

    expect(response.data).toEqual([SESSION]);
    expect((response.meta as any).totals).toEqual(TOTALS);
    expect((response.meta as any).total).toBe(1);
  });
});
