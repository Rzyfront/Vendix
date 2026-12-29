import { Workbook } from 'exceljs';
import type { Response } from 'express';
import { AnalyticsController } from './analytics.controller';
import { ResponseService } from '@common/responses/response.service';
import { RequestContextService } from '@common/context/request-context.service';

/** QUI-1419 — la fecha de un gasto es un día, no un instante: no se convierte a la hora de la tienda. */
describe('AnalyticsController · descarga de «Resumen de gastos»', () => {
  afterEach(() => jest.restoreAllMocks());

  it('un gasto del 1 de diciembre sale como 1 de diciembre', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false,
    });
    const financial = {
      getExpensesSummaryForExport: jest.fn().mockResolvedValue([
        {
          category_name: 'Arriendo', expense_count: 1, total_amount: 100, avg_expense: 100,
          last_expense_date: new Date('2026-12-01T00:00:00.000Z'),
        },
      ]),
    };
    const prisma = { store_settings: { findFirst: jest.fn().mockResolvedValue(null) } };
    const labels = { describe: jest.fn().mockResolvedValue([]) };
    const controller = new AnalyticsController(
      null!, null!, null!, null!, null!, financial as never, null!, null!, null!, null!,
      new ResponseService(), prisma as never, null!, null!, labels as never,
    );
    let body: Buffer | undefined;
    const res = {
      set: jest.fn(),
      end: jest.fn((buffer: Buffer) => { body = buffer; }),
    } as unknown as Response;

    await controller.exportExpensesSummary({ date_from: '2026-12-01', date_to: '2026-12-31' } as never, res);

    const book = new Workbook();
    await book.xlsx.load(body! as unknown as ArrayBuffer);
    const sheet = book.getWorksheet('Resumen de Gastos')!;
    expect(sheet.getCell('E1').value).toBe('Último Gasto');
    expect(sheet.getCell('E2').value).toBe('2026-12-01');
  });
});
