import { Workbook } from 'exceljs';
import type { Response } from 'express';
import {
  buildFiltersSheet,
  buildRangedReportFilename,
  emitReportExport,
} from './report-export';
import type { ReportSheet } from './report-column.types';

const tz = 'America/Bogota';
const sheet = (rows: Record<string, unknown>[]): ReportSheet => ({
  name: 'Productos',
  columns: [
    { key: 'name', header: 'Producto', type: 'text' },
    { key: 'revenue', header: 'Ingresos', type: 'currency' },
  ],
  rows,
  totals: { name: 'TOTAL', revenue: rows.length * 10 },
});
const fakeResponse = () => {
  const sent: { headers?: Record<string, unknown>; body?: Buffer } = {};
  const res = {
    set: (headers: Record<string, unknown>) => (sent.headers = headers),
    end: (body: Buffer) => (sent.body = body),
  } as unknown as Response;
  return { res, sent };
};

describe('report export (QUI-1354)', () => {
  it.each([
    [{ date_from: '2026-12-01', date_to: '2026-12-12' }, 'ventas_2026-12-01_a_2026-12-12.xlsx'],
    [{ date_from: '2026-12-01T08:00', date_to: '2026-12-12T18:30' }, 'ventas_2026-12-01_0800_a_2026-12-12_1830.xlsx'],
    [{ date_from: '2026-12-01', date_to: '2026-12-01' }, 'ventas_2026-12-01.xlsx'],
  ])('names the file with report and range %j', (range, expected) => {
    expect(buildRangedReportFilename('ventas', { title: 'Ventas', tz, range })).toBe(expected);
  });

  it('drops the hour for whole-day reports, in name and in filters', () => {
    const ctx = {
      title: 'Balance',
      tz,
      dayOnly: true,
      range: { date_from: '2026-12-01T08:00', date_to: '2026-12-02T09:00' },
    };
    expect(buildRangedReportFilename('balance', ctx)).toBe('balance_2026-12-01_a_2026-12-02.xlsx');
    expect(buildFiltersSheet(ctx).rows).toContainEqual({ filter: 'Desde', value: '01/12/2026' });
  });

  it('lists the applied filters in the store clock', () => {
    const rows = buildFiltersSheet(
      {
        title: 'Ventas por producto',
        tz,
        range: { date_from: '2026-12-01T08:00', date_to: '2026-12-01T18:00' },
        filters: [{ label: 'Caja', value: 'Caja principal' }],
      },
      new Date('2026-12-02T01:30:00Z'),
    ).rows;
    expect(rows).toEqual([
      { filter: 'Reporte', value: 'Ventas por producto' },
      { filter: 'Desde', value: '01/12/2026 08:00' },
      { filter: 'Hasta', value: '01/12/2026 18:00' },
      { filter: 'Caja', value: 'Caja principal' },
      { filter: 'Generado', value: '01/12/2026 20:30' },
      { filter: 'Zona horaria', value: tz },
    ]);
  });

  it('writes the data, the totals row and a frozen, filterable header', async () => {
    const { res, sent } = fakeResponse();
    await emitReportExport(res, 'ventas', [sheet([{ name: 'Café', revenue: 10 }])], {
      title: 'Ventas',
      tz,
      range: { date_from: '2026-12-01', date_to: '2026-12-02' },
    });
    const wb = new Workbook();
    await wb.xlsx.load(sent.body as never);
    const ws = wb.getWorksheet('Productos')!;
    expect(ws.getRow(2).getCell(2).value).toBe(10);
    expect(ws.getRow(3).getCell(1).value).toBe('TOTAL');
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(ws.autoFilter).toBe('A1:B2');
    expect(wb.getWorksheet('Filtros aplicados')).toBeDefined();
    expect(sent.headers!['Content-Disposition']).toContain('ventas_2026-12-01_a_2026-12-02.xlsx');
  });

  it('refuses an empty report even when it has informative sheets', async () => {
    const { res, sent } = fakeResponse();
    const kpis = { ...sheet([{ name: 'Total', revenue: 0 }]), name: 'Resumen', informative: true };
    await expect(
      emitReportExport(res, 'ventas', [kpis, sheet([])], { title: 'Ventas', tz }),
    ).rejects.toMatchObject({ errorCode: 'REPORT_EXPORT_EMPTY' });
    expect(sent.body).toBeUndefined();
  });
});
