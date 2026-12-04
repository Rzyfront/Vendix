import { Workbook } from 'exceljs';
import { RequestContextService } from '../../../common/context/request-context.service';
import { PayrollReportsService } from '../../../domains/store/reports/payroll/payroll-reports.service';
import { PayrollReportsExportService } from '../../../domains/store/reports/payroll/payroll-reports-export.service';
import { AIToolRegistry } from '../ai-tool-registry';
import { createCostCenterVexTools } from './cost-center-vex.tools';

/**
 * FV6 · TV6 (R1, R12 · RV1.1) — Vex y el centro de costo. Efectos reales:
 * el registro real de herramientas sobre los servicios REALES de Reportes >
 * Nómina (solo Prisma y S3 son dobles), y el Excel real leído de vuelta.
 *  - las tres son consultas: sin tarjeta, sin aviso y sin escribir;
 *  - el reporte suma lo mismo que «Nómina por empleado» (la pantalla);
 *  - la exportación trae hoja «Filtros» y los mismos totales;
 *  - sin permiso → 403 (AI_AGENT_004);
 *  - nada de ids internos (DT-68) y el texto es «Centro de costo».
 */
const PERMISSIONS = ['store:payroll:employees:read', 'store:payroll:read'];
const baseCtx = {
  user_id: 3,
  store_id: 7,
  organization_id: 2,
  permissions: PERMISSIONS,
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
};
const scope = <T>(work: () => Promise<T>, over: Record<string, unknown> = {}) =>
  RequestContextService.runIsolated({ ...baseCtx, ...over } as any, work) as Promise<T>;

const run = (payroll_number: string) => ({
  payroll_number,
  period_start: new Date('2026-11-01T00:00:00.000Z'),
  period_end: new Date('2026-11-30T00:00:00.000Z'),
});
const item = (
  employee_id: number,
  employee: Record<string, unknown>,
  amounts: [number, number, number, number],
  payroll_number = 'NOM-2026-0011',
) => ({
  employee_id,
  base_salary: 1_750_905,
  worked_days: 30,
  total_earnings: amounts[0],
  total_deductions: amounts[1],
  total_employer_costs: amounts[2],
  net_pay: amounts[3],
  employee: { position: null, department: null, ...employee },
  payroll_run: run(payroll_number),
});

/** Ítems liquidados: Ana (ventas) en dos nóminas, Luis (operativo), Marta sin centro. */
const ITEMS = [
  item(501, { first_name: 'Ana', last_name: 'Gómez', cost_center: 'sales' }, [2_500_000, 200_000, 600_000, 2_300_000]),
  item(501, { first_name: 'Ana', last_name: 'Gómez', cost_center: 'sales' }, [2_500_000, 200_000, 600_000, 2_300_000], 'NOM-2026-0010'),
  item(502, { first_name: 'Luis', last_name: 'Pérez', cost_center: 'operational' }, [1_750_905, 113_880, 420_000, 1_637_025]),
  item(503, { first_name: 'Marta', last_name: 'Díaz', cost_center: null }, [3_000_000, 240_000, 720_000, 2_760_000]),
];

function build(over: { items?: any[] } = {}) {
  const prisma = {
    payroll_items: { findMany: jest.fn(async () => over.items ?? ITEMS) },
    employees: {
      findMany: jest.fn(async () => [
        { cost_center: 'sales' },
        { cost_center: 'sales' },
        { cost_center: 'operational' },
        { cost_center: null },
      ]),
    },
    store_settings: { findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })) },
    stores: { findFirst: jest.fn() },
    organizations: { findFirst: jest.fn() },
  };
  const fiscalScope = {
    getFiscalScope: jest.fn().mockResolvedValue('STORE'),
    findFiscalAccountingEntityId: jest.fn().mockResolvedValue(55),
    findAccountingEntityDescription: jest
      .fn()
      .mockResolvedValue({ name: 'Tech Solutions SAS', tax_id: '900123456-7' }),
  };
  const reports = new PayrollReportsService(prisma as any, fiscalScope as any);
  const exporter = new PayrollReportsExportService(reports, prisma as any, fiscalScope as any);
  const s3 = {
    uploadFile: jest.fn().mockResolvedValue('ok'),
    getPresignedUrl: jest.fn().mockResolvedValue('https://signed.example/file'),
  };
  const confirmations = { issue: jest.fn(), redeem: jest.fn() };
  const registry = new AIToolRegistry(confirmations as any);
  registry.registerMany(
    createCostCenterVexTools({ payrollReports: reports, payrollReportsExport: exporter, s3 }),
  );
  return { prisma, reports, s3, registry, confirmations };
}

async function read(registry: AIToolRegistry, tool: string, args: Record<string, unknown> = {}) {
  return JSON.parse(await registry.executeTool(tool, args));
}

const pesos = (n: number) => new RegExp(n.toLocaleString('de-DE').replace(/\./g, '\\.'));

describe('contrato de las herramientas de centro de costo (FV6)', () => {
  it('las tres son consultas: sin confirmación ni aviso de responsabilidad', () => {
    const { registry } = build();
    for (const name of ['list_cost_centers', 'get_cost_center_report', 'export_cost_center_report']) {
      const tool = registry.get(name);
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
      expect(tool?.description).toMatch(/centro de costo/);
      expect(tool?.description).not.toMatch(/centro de costos|Vexi\b/i);
    }
    // No hay tabla de centros de costo: crear y editar no existen (pregunta a Rafael).
    expect(registry.get('create_cost_center')).toBeUndefined();
    expect(registry.get('update_cost_center')).toBeUndefined();
  });
});

describe('list_cost_centers', () => {
  it('lista los tres centros con su grupo PUC y empleados activos, sin ids', () =>
    scope(async () => {
      const { registry, prisma, confirmations } = build();
      const answer = await read(registry, 'list_cost_centers');
      expect(answer.cost_centers).toEqual([
        { name: 'Administrativo', puc_group: expect.stringMatching(/^51 /), active_employees: 1 },
        { name: 'Ventas', puc_group: expect.stringMatching(/^52 /), active_employees: 2 },
        { name: 'Operativo', puc_group: expect.stringMatching(/^72 /), active_employees: 1 },
      ]);
      expect(answer.note).toMatch(/no se pueden crear/);
      // Mismo alcance de los reportes: activos de ESTA tienda.
      expect(prisma.employees.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organization_id: 2,
            employee_stores: { some: { store_id: 7 } },
            status: 'active',
          },
        }),
      );
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(JSON.stringify(answer)).not.toMatch(/"id"|employee_id/);
    }));

  it('sin el permiso de empleados → 403 y no consulta nada', () =>
    scope(
      async () => {
        const { registry, prisma } = build();
        const error: any = await registry.executeTool('list_cost_centers', {}).catch((e) => e);
        expect(error?.getStatus?.()).toBe(403);
        expect(error?.errorCode).toBe('AI_AGENT_004');
        expect(prisma.employees.findMany).not.toHaveBeenCalled();
      },
      { permissions: ['store:payroll:read'] },
    ));
});

describe('get_cost_center_report', () => {
  it('agrupa por centro de costo y suma lo mismo que «Nómina por empleado»', () =>
    scope(async () => {
      const { registry, reports, prisma } = build();
      const answer = await read(registry, 'get_cost_center_report', {
        date_from: '2026-01-01',
        date_to: '2026-11-30',
      });

      // Misma consulta de la pantalla: corridas válidas de la tienda en el rango.
      expect(prisma.payroll_items.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            payroll_run: {
              organization_id: 2,
              store_id: 7,
              status: { in: ['approved', 'paid', 'sent', 'accepted'] },
              period_end: {
                gte: new Date('2026-01-01T00:00:00.000Z'),
                lte: new Date('2026-11-30T23:59:59.999Z'),
              },
            },
          },
        }),
      );

      expect(answer.report).toBe('Nómina por centro de costo');
      expect(answer.period).toBe('2026-01-01 a 2026-11-30');
      const byName = Object.fromEntries(answer.rows.map((r: any) => [r['Centro de costo'], r]));
      // Marta no tiene centro: cuenta como administrativo, igual que la causación.
      expect(byName.Administrativo).toMatchObject({ Empleados: 1, Devengado: expect.stringMatching(pesos(3_000_000)) });
      expect(byName.Ventas).toMatchObject({
        Empleados: 1,
        Devengado: expect.stringMatching(pesos(5_000_000)),
        'Costos Patronales': expect.stringMatching(pesos(1_200_000)),
        'Costo total': expect.stringMatching(pesos(6_200_000)),
      });
      expect(byName.Operativo).toMatchObject({ Empleados: 1, Neto: expect.stringMatching(pesos(1_637_025)) });

      // Pantalla «Nómina por empleado» con los mismos datos: mismos totales.
      const screen = await reports.getPayrollByEmployee('2026-01-01', '2026-11-30');
      const sum = (key: string) => screen.reduce((s, r: any) => s + r[key], 0);
      expect(answer.totals.Devengado).toMatch(pesos(sum('earnings')));
      expect(answer.totals.Deducciones).toMatch(pesos(sum('deductions')));
      expect(answer.totals.Neto).toMatch(pesos(sum('net_pay')));
      expect(answer.totals.Empleados).toBe(3);
      expect(JSON.stringify(answer)).not.toMatch(/"id"|employee_id|50[123]/);
    }));

  it('sin nóminas en el rango lo dice, sin inventar cifras', () =>
    scope(async () => {
      const { registry } = build({ items: [] });
      const answer = await read(registry, 'get_cost_center_report', { date_from: '2020-01-01' });
      expect(answer).toMatchObject({ empty: true, message: expect.stringMatching(/No hay nóminas/) });
      expect(answer.rows).toBeUndefined();
    }));

  it('fechas mal escritas o invertidas → mensaje claro y no consulta', () =>
    scope(async () => {
      const { registry, prisma } = build();
      expect(await read(registry, 'get_cost_center_report', { date_from: '01/11/2026' })).toEqual({
        error: 'Las fechas van como AAAA-MM-DD.',
      });
      expect(
        await read(registry, 'get_cost_center_report', { date_from: '2026-12-01', date_to: '2026-11-01' }),
      ).toEqual({ error: 'La fecha «desde» es posterior a la fecha «hasta».' });
      expect(prisma.payroll_items.findMany).not.toHaveBeenCalled();
    }));

  it('sin el permiso de reportes de nómina → 403', () =>
    scope(
      async () => {
        const { registry, prisma } = build();
        const error: any = await registry.executeTool('get_cost_center_report', {}).catch((e) => e);
        expect(error?.getStatus?.()).toBe(403);
        expect(prisma.payroll_items.findMany).not.toHaveBeenCalled();
      },
      { permissions: ['store:payroll:employees:read'] },
    ));
});

describe('export_cost_center_report · sin tarjeta', () => {
  it('sube un Excel con hoja «Filtros» y los mismos totales del reporte', () =>
    scope(async () => {
      const { registry, s3, confirmations } = build();
      const report = await read(registry, 'get_cost_center_report', { date_to: '2026-11-30' });
      const answer = await read(registry, 'export_cost_center_report', { date_to: '2026-11-30' });

      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(answer).toMatchObject({
        report: 'Nómina por centro de costo',
        format: 'Excel',
        rows: 3,
        file_name: expect.stringMatching(/^nomina-por-centro-de-costo.*\.xlsx$/),
        s3_key: expect.stringMatching(/^vex-exports\/stores\/7\//),
      });
      expect(answer.totals).toEqual(report.totals);

      const [buffer, key, mime] = s3.uploadFile.mock.calls[0];
      expect(key).toBe(answer.s3_key);
      expect(mime).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      const book = new Workbook();
      await book.xlsx.load(buffer);
      expect(book.worksheets.map((s) => s.name)).toEqual(['Filtros', 'Centro de costo']);

      const filters = book.getWorksheet('Filtros')!;
      const filterText = filters.getSheetValues().flat().join(' | ');
      expect(filterText).toMatch(/Hasta 30\/11\/2026/);
      expect(filterText).toMatch(/Tech Solutions SAS/);
      expect(filterText).toMatch(/Exportado desde Vex/);

      const sheet = book.getWorksheet('Centro de costo')!;
      const header = (sheet.getRow(1).values as unknown[]).slice(1);
      expect(header[0]).toBe('Centro de costo');
      // Fila de totales (última): devengado = 3.000.000 + 5.000.000 + 1.750.905.
      const last = sheet.getRow(sheet.rowCount).values as unknown[];
      expect(last[1]).toBe('Total');
      expect(last[header.indexOf('Devengado') + 1]).toBe(9_750_905);
      expect(last[header.indexOf('Neto') + 1]).toBe(2_760_000 + 4_600_000 + 1_637_025);
    }));

  it('sin el permiso de reportes de nómina → 403 y no sube nada', () =>
    scope(
      async () => {
        const { registry, s3 } = build();
        const error: any = await registry.executeTool('export_cost_center_report', {}).catch((e) => e);
        expect(error?.getStatus?.()).toBe(403);
        expect(s3.uploadFile).not.toHaveBeenCalled();
      },
      { permissions: ['store:payroll:employees:read'] },
    ));
});
