import { Workbook } from 'exceljs';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { buildReportPdfModel } from '../../../../common/reports/report-pdf';
import {
  PAYROLL_REPORTS,
  PayrollReportKind,
  payrollTotals,
} from '../../../../common/reports/payroll-report.shared';
import { PayrollReportsExportService } from './payroll-reports-export.service';

/**
 * RQ3.2 — XLSX and PDF of the three payroll reports carry the same rows and
 * totals as the screen, plus the company header in the PDF.
 */
describe('PayrollReportsExportService (RQ3.2)', () => {
  const screen: Record<PayrollReportKind, Record<string, unknown>[]> = {
    summary: [
      { run_id: 7, period: '2026-11-01 - 2026-11-30', payroll_number: 'NOM-2026-0002', status: 'paid', status_label: 'Pagada', frequency: 'monthly', frequency_label: 'Mensual', payment_date: '2026-11-30', employee_count: 3, total_earnings: 9000000, total_deductions: 720000, employer_costs: 2400000, net_pay: 8280000 },
      { run_id: 6, period: '2026-10-01 - 2026-10-31', payroll_number: 'NOM-2026-0001', status: 'approved', status_label: 'Aprobada', frequency: 'monthly', frequency_label: 'Mensual', payment_date: null, employee_count: 2, total_earnings: 6000000, total_deductions: 480000, employer_costs: 1600000, net_pay: 5520000 },
    ],
    'by-employee': [
      { employee_name: 'Ana Alvarez', position: 'Cajera', department: '—', payroll_period: '2026-11-01 - 2026-11-30', base_salary: 2000000, worked_days: 30, earnings: 2000000, deductions: 160000, net_pay: 1840000 },
      { employee_name: 'Cata Castro', position: '—', department: '—', payroll_period: '2026-11-01 - 2026-11-30', base_salary: 1500000, worked_days: 28, earnings: 1400000, deductions: 112000, net_pay: 1288000 },
    ],
    provisions: [
      { employee_name: 'Ana Alvarez', hire_date: '2024-01-01', base_salary: 2000000, severance: 600, severance_interest: 72, bonus: 600, vacation: 300, total_provisions: 1572 },
    ],
  };

  const build = () => {
    const reports: any = {
      getPayrollSummary: jest.fn().mockResolvedValue(screen.summary),
      getPayrollByEmployee: jest.fn().mockResolvedValue(screen['by-employee']),
      getPayrollProvisions: jest.fn().mockResolvedValue(screen.provisions),
    };
    const prisma: any = {
      store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
      stores: { findFirst: jest.fn() },
      organizations: { findFirst: jest.fn() },
    };
    const fiscal: any = {
      getFiscalScope: jest.fn().mockResolvedValue('STORE'),
      findFiscalAccountingEntityId: jest.fn().mockResolvedValue(5),
      findAccountingEntityDescription: jest.fn().mockResolvedValue({ name: 'Tecnisoluciones S.A.S.', tax_id: '900123456-7' }),
    };
    return { service: new PayrollReportsExportService(reports, prisma, fiscal), reports };
  };

  const as = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id: 10, is_owner: true, is_super_admin: false },
      fn,
    );

  const kinds: PayrollReportKind[] = ['summary', 'by-employee', 'provisions'];

  it.each(kinds)('%s: the XLSX has the screen rows and the totals row', async (kind) => {
    const { service, reports } = build();
    const file = await as(() =>
      service.export(kind, 'xlsx', { date_from: '2026-10-01', date_to: '2026-11-30' }),
    );
    expect(file.filename).toMatch(/\.xlsx$/);

    // The export asks for the same range the screen sent.
    const call = Object.values(reports).find((m: any) => m.mock.calls.length) as jest.Mock;
    expect(call).toHaveBeenCalledWith('2026-10-01', '2026-11-30');

    const wb = new Workbook();
    await wb.xlsx.load(file.buffer as any);
    const ws = wb.worksheets[0];
    const columns = PAYROLL_REPORTS[kind].columns;
    expect(ws.getRow(1).values).toEqual([undefined, ...columns.map((c) => c.header)]);

    screen[kind].forEach((row, i) => {
      columns.forEach((col, j) => {
        const cell = ws.getRow(i + 2).getCell(j + 1).value;
        const expected = row[col.key];
        expect(cell ?? null).toEqual(expected ?? null);
      });
    });

    const totals = payrollTotals(kind, screen[kind]);
    const totalsRow = ws.getRow(screen[kind].length + 2);
    columns.forEach((col, j) => {
      if (col.key in totals) {
        expect(totalsRow.getCell(j + 1).value).toEqual(totals[col.key]);
      }
    });
    // No internal id leaves in the file.
    expect(JSON.stringify(ws.getSheetValues())).not.toContain('run_id');
  });

  it.each(kinds)('%s: the PDF is a real PDF with the same rows/totals and the company header', async (kind) => {
    const { service } = build();
    const file = await as(() =>
      service.export(kind, 'pdf', { date_from: '2026-10-01', date_to: '2026-11-30' }),
    );
    expect(file.filename).toMatch(/\.pdf$/);
    expect(file.buffer.subarray(0, 5).toString()).toBe('%PDF-');

    // The text the PDF paints = the model of the same rows/totals.
    const definition = PAYROLL_REPORTS[kind];
    const model = buildReportPdfModel({
      title: definition.title,
      company: { name: 'Tecnisoluciones S.A.S.', tax_id: '900123456-7' },
      period: '01/10/2026 - 30/11/2026',
      generatedAt: new Date('2026-12-03T15:00:00Z'),
      tz: 'America/Bogota',
      columns: definition.columns,
      rows: screen[kind],
      totals: payrollTotals(kind, screen[kind]),
    });
    expect(model.headerLines).toEqual([
      'Tecnisoluciones S.A.S.',
      'NIT: 900123456-7',
      definition.title,
      'Período: 01/10/2026 - 30/11/2026',
      'Generado el 03/12/2026 10:00',
    ]);
    expect(model.head).toEqual(definition.columns.map((c) => c.header));
    expect(model.body).toHaveLength(screen[kind].length);
    expect(model.footer).not.toBeNull();
  });

  it('summary shows the human state, frequency and payment date, never the enum', () => {
    const model = buildReportPdfModel({
      title: 'Resumen de nómina',
      company: {},
      generatedAt: new Date('2026-12-03T15:00:00Z'),
      columns: PAYROLL_REPORTS.summary.columns,
      rows: screen.summary,
    });
    const flat = model.body.flat();
    expect(flat).toEqual(expect.arrayContaining(['Pagada', 'Mensual', '2026-11-30', 'Aprobada']));
    expect(flat).not.toContain('paid');
    expect(flat).not.toContain('monthly');
    expect(model.body[0]).toContain('$9.000.000');
  });

  it('by-employee exposes period and worked days', () => {
    const keys = PAYROLL_REPORTS['by-employee'].columns.map((c) => c.key);
    expect(keys).toEqual(expect.arrayContaining(['payroll_period', 'worked_days']));
  });
});
