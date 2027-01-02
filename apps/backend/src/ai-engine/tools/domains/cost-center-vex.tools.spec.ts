import { EventEmitter2 } from '@nestjs/event-emitter';
import { Workbook } from 'exceljs';
import { AuditService } from '../../../common/audit/audit.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { CostCentersService } from '../../../domains/store/payroll/cost-centers/cost-centers.service';
import { VexFiscalAuditService } from '../../../domains/store/vex/services/vex-fiscal-audit.service';
import { AI_FISCAL_WRITE_APPLIED } from '../../../domains/store/vex/services/vex-fiscal-audit.labels';
import { FISCAL_WRITE_APPLIED_EVENT } from '../fiscal-write-applied.event';
import { PayrollReportsService } from '../../../domains/store/reports/payroll/payroll-reports.service';
import { PayrollReportsExportService } from '../../../domains/store/reports/payroll/payroll-reports-export.service';
import { AIToolRegistry } from '../ai-tool-registry';
import { createCostCenterVexTools } from './cost-center-vex.tools';

/**
 * FV6 · TV6 (R1, R12 · RV1.1) + fix1 — Vex y el centro de costo. Efectos
 * reales: el registro real de herramientas sobre los servicios REALES de
 * Reportes > Nómina y de centros de costo (solo Prisma y S3 son dobles), y el
 * Excel real leído de vuelta.
 *  - consultar, reportar y exportar: sin tarjeta, sin aviso y sin escribir;
 *  - crear y editar: vista previa, confirmación, de a una, y auditoría con el
 *    antes y el después (la del servicio y la de Vex);
 *  - el reporte suma lo mismo que «Nómina por empleado» (la pantalla);
 *  - la exportación trae hoja «Filtros» y los mismos totales;
 *  - sin permiso → 403 (AI_AGENT_004);
 *  - nada de ids internos (DT-68) y el texto es «Centro de costo».
 */
const PERMISSIONS = [
  'store:payroll:employees:read',
  'store:payroll:read',
  'store:payroll:settings:write',
];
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

const VEN = { code: 'VEN', name: 'Ventas', kind: 'sales' };
const OPE = { code: 'OPE', name: 'Operativo', kind: 'operational' };
/**
 * Ítems liquidados: Ana (Ventas) en dos nóminas, Luis (Operativo), Marta sin
 * centro (empleado viejo: cuenta en el sembrado de su grupo, Administrativo).
 */
const ITEMS = [
  item(501, { first_name: 'Ana', last_name: 'Gómez', cost_center: 'sales', cost_center_ref: VEN }, [2_500_000, 200_000, 600_000, 2_300_000]),
  item(501, { first_name: 'Ana', last_name: 'Gómez', cost_center: 'sales', cost_center_ref: VEN }, [2_500_000, 200_000, 600_000, 2_300_000], 'NOM-2026-0010'),
  item(502, { first_name: 'Luis', last_name: 'Pérez', cost_center: 'operational', cost_center_ref: OPE }, [1_750_905, 113_880, 420_000, 1_637_025]),
  item(503, { first_name: 'Marta', last_name: 'Díaz', cost_center: null, cost_center_ref: null }, [3_000_000, 240_000, 720_000, 2_760_000]),
];

/** Tabla `cost_centers` en memoria con lo mínimo que usa el servicio. */
function centersTable(seed: any[]) {
  const rows = seed.map((r) => ({ ...r }));
  let next = 100 + rows.length;
  const matches = (row: any, where: any = {}): boolean =>
    Object.entries(where).every(([key, cond]: [string, any]) => {
      if (key === 'OR') return (cond as any[]).some((c) => matches(row, c));
      if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== cond.not;
      if (cond && typeof cond === 'object' && 'equals' in cond) {
        return String(row[key]).toLowerCase() === String(cond.equals).toLowerCase();
      }
      if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(row[key]);
      return row[key] === cond;
    });
  return {
    rows,
    findFirst: jest.fn(async ({ where }: any) => {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    }),
    findMany: jest.fn(async ({ where }: any = {}) =>
      rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    ),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: next++, ...data };
      rows.push(row);
      return row;
    }),
    createMany: jest.fn(async ({ data }: any) => {
      for (const d of data) rows.push({ id: next++, is_active: true, ...d });
      return { count: data.length };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = rows.find((r) => r.id === where.id)!;
      Object.assign(row, data);
      return { ...row };
    }),
  };
}

const SEEDED = [
  { id: 11, organization_id: 2, store_id: 7, code: 'ADM', name: 'Administrativo', kind: 'administrative', is_active: true },
  { id: 12, organization_id: 2, store_id: 7, code: 'OPE', name: 'Operativo', kind: 'operational', is_active: true },
  { id: 13, organization_id: 2, store_id: 7, code: 'VEN', name: 'Ventas', kind: 'sales', is_active: true },
];
/** Empleados activos por centro: ADM 1, VEN 2, OPE 1. */
const HEADCOUNT = [
  { cost_center_id: 11, _count: { _all: 1 } },
  { cost_center_id: 13, _count: { _all: 2 } },
  { cost_center_id: 12, _count: { _all: 1 } },
];

function build(over: { items?: any[]; centers?: any[] } = {}) {
  const cost_centers = centersTable(over.centers ?? SEEDED);
  const audit_rows: any[] = [];
  const db: any = {
    payroll_items: { findMany: jest.fn(async () => over.items ?? ITEMS) },
    cost_centers,
    employees: {
      groupBy: jest.fn(async ({ where }: any) =>
        HEADCOUNT.filter((h) => where.cost_center_id.in.includes(h.cost_center_id)),
      ),
      updateMany: jest.fn(async () => ({ count: 2 })),
    },
    audit_logs: {
      create: jest.fn(async ({ data }: any) => {
        audit_rows.push(data);
        return data;
      }),
    },
    store_settings: { findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })) },
    stores: { findFirst: jest.fn(), findUnique: jest.fn(async () => ({ name: 'Tienda Centro' })) },
    organizations: {
      findFirst: jest.fn(),
      findUnique: jest.fn(async () => ({ name: 'Tech Solutions', fiscal_scope: 'STORE' })),
    },
  };
  db.$transaction = jest.fn(async (work: any) => work(db));
  // Nobody here was undone by an import.
  db.withoutScope = () => ({ employees: { findMany: async () => [] }, import_run_items: { findMany: async () => [] } });
  const fiscalScope = {
    getFiscalScope: jest.fn().mockResolvedValue('STORE'),
    findFiscalAccountingEntityId: jest.fn().mockResolvedValue(55),
    findAccountingEntityDescription: jest
      .fn()
      .mockResolvedValue({ name: 'Tech Solutions SAS', tax_id: '900123456-7' }),
  };
  const auditService = new AuditService(db);
  const costCenters = new CostCentersService(db, auditService);
  const reports = new PayrollReportsService(db as any, fiscalScope as any);
  const exporter = new PayrollReportsExportService(reports, db as any, fiscalScope as any);
  const s3 = {
    uploadFile: jest.fn().mockResolvedValue('ok'),
    getPresignedUrl: jest.fn().mockResolvedValue('https://signed.example/file'),
  };
  const auditor = new VexFiscalAuditService(auditService, db);
  const events = new EventEmitter2();
  events.on(FISCAL_WRITE_APPLIED_EVENT, (e) => auditor.onFiscalWriteApplied(e));
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const registry = new AIToolRegistry(confirmations as any, events);
  registry.registerMany(
    createCostCenterVexTools({ costCenters, payrollReports: reports, payrollReportsExport: exporter, s3 }),
  );
  return { db, reports, s3, registry, confirmations, audit_rows };
}

async function proposal(registry: AIToolRegistry, tool: string, args: Record<string, unknown>) {
  const error: any = await registry.executeTool(tool, args).catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}

async function apply(registry: AIToolRegistry, tool: string, args: Record<string, unknown>) {
  return JSON.parse(await registry.executeTool(tool, args, { confirmationToken: 'tok' }));
}

/** Pausa para que el evento de auditoría de Vex (asíncrono) termine. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function read(registry: AIToolRegistry, tool: string, args: Record<string, unknown> = {}) {
  return JSON.parse(await registry.executeTool(tool, args));
}

const pesos = (n: number) => new RegExp(n.toLocaleString('de-DE').replace(/\./g, '\\.'));

describe('contrato de las herramientas de centro de costo (FV6)', () => {
  it('consultar, reportar y exportar: sin confirmación ni aviso de responsabilidad', () => {
    const { registry } = build();
    for (const name of ['list_cost_centers', 'get_cost_center_report', 'export_cost_center_report']) {
      const tool = registry.get(name);
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
      expect(tool?.description).toMatch(/centro de costo/);
      expect(tool?.description).not.toMatch(/centro de costos|Vexi\b/i);
    }
  });

  it('crear y editar: confirmación, aviso standard, de a una (sin compensate) y no irreversibles', () => {
    const { registry } = build();
    for (const name of ['create_cost_center', 'update_cost_center']) {
      const tool = registry.get(name);
      expect(tool?.readOnly).toBeFalsy();
      expect(tool?.requiresConfirmation).toBe(true);
      expect(tool?.fiscalResponsibility).toBe('standard');
      expect(tool?.compensate).toBeUndefined();
      expect(tool?.irreversible).toBeFalsy();
      expect(tool?.requiredPermissions).toEqual(['store:payroll:settings:write']);
      expect(tool?.description).toMatch(/nunca en un lote/);
    }
  });
});

describe('list_cost_centers', () => {
  it('lista los centros de la tienda con su grupo PUC y empleados activos, sin ids', () =>
    scope(async () => {
      const { registry, confirmations } = build();
      const answer = await read(registry, 'list_cost_centers');
      expect(answer.cost_centers).toEqual([
        expect.objectContaining({ code: 'ADM', name: 'Administrativo', puc_group: expect.stringMatching(/^51 /), active_employees: 1, status: 'Activo' }),
        expect.objectContaining({ code: 'OPE', name: 'Operativo', puc_group: expect.stringMatching(/^72 /), active_employees: 1 }),
        expect.objectContaining({ code: 'VEN', name: 'Ventas', puc_group: expect.stringMatching(/^52 /), active_employees: 2 }),
      ]);
      expect(answer.note).toMatch(/create_cost_center/);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(JSON.stringify(answer)).not.toMatch(/"id"|\b1[123]\b/);
    }));

  it('corta la lista y dice el total real', () =>
    scope(async () => {
      const { registry } = build();
      const answer = await read(registry, 'list_cost_centers', { limit: 2 });
      expect(answer.cost_centers).toHaveLength(2);
      expect(answer.total).toBe(3);
      expect(answer.has_more).toBe(true);
    }));

  it('una tienda nueva sin centros ve los tres de siempre sin que la consulta los guarde', () =>
    scope(async () => {
      const { registry, db } = build({ centers: [] });
      const answer = await read(registry, 'list_cost_centers');
      expect(db.cost_centers.createMany).not.toHaveBeenCalled();
      expect(answer.cost_centers.map((c: any) => c.name).sort()).toEqual(['Administrativo', 'Operativo', 'Ventas']);
    }));

  it('sin el permiso de empleados → 403 y no consulta nada', () =>
    scope(
      async () => {
        const { registry, db } = build();
        const error: any = await registry.executeTool('list_cost_centers', {}).catch((e) => e);
        expect(error?.getStatus?.()).toBe(403);
        expect(error?.errorCode).toBe('AI_AGENT_004');
        expect(db.cost_centers.findMany).not.toHaveBeenCalled();
      },
      { permissions: ['store:payroll:read'] },
    ));
});

describe('create_cost_center · vista previa, confirmación y auditoría', () => {
  it('propone con los datos legibles y no escribe hasta confirmar', () =>
    scope(async () => {
      const { registry, db, confirmations } = build();
      const { error, preview } = await proposal(registry, 'create_cost_center', {
        code: 'bod',
        name: 'Bodega',
        kind: 'operational',
      });
      expect(error?.getStatus?.()).toBeDefined();
      expect(preview).toMatchObject({
        status: 'ok',
        target: 'Nuevo centro de costo «Bodega»',
        fiscalResponsibility: 'standard',
      });
      expect(preview.changes).toEqual([
        { field: 'code', label: 'Código', from: null, to: 'BOD' },
        { field: 'name', label: 'Nombre', from: null, to: 'Bodega' },
        { field: 'kind', label: 'Grupo de la nómina', from: null, to: expect.stringMatching(/^Operativo \(72 /) },
        { field: 'is_active', label: 'Estado', from: null, to: 'Activo' },
      ]);
      expect(confirmations.issue).toHaveBeenCalledTimes(1);
      expect(db.cost_centers.create).not.toHaveBeenCalled();
    }));

  it('al confirmar crea con el servicio de la pantalla y audita el después (servicio y Vex)', () =>
    scope(async () => {
      const { registry, db, audit_rows } = build();
      const answer = await apply(registry, 'create_cost_center', { code: 'BOD', name: 'Bodega', kind: 'operational' });
      await settle();

      expect(db.cost_centers.create).toHaveBeenCalledWith({
        data: { organization_id: 2, store_id: 7, code: 'BOD', name: 'Bodega', kind: 'operational', is_active: true },
      });
      expect(answer).toMatchObject({
        applied: true,
        action: 'Centro de costo creado',
        cost_center: { code: 'BOD', name: 'Bodega', group: 'Operativo', status: 'Activo', active_employees: 0 },
      });
      expect(JSON.stringify(answer)).not.toMatch(/"id"/);

      const service = audit_rows.find((r) => r.resource === 'cost_centers');
      expect(service).toMatchObject({
        action: 'CREATE',
        user_id: 3,
        store_id: 7,
        organization_id: 2,
        new_values: { code: 'BOD', name: 'Bodega', kind: 'operational', is_active: true },
        metadata: expect.objectContaining({ source: 'ai_agent', tool: 'create_cost_center' }),
      });
      expect(service.old_values ?? null).toBeNull();
      const vex = audit_rows.find((r) => r.action === AI_FISCAL_WRITE_APPLIED);
      expect(vex.metadata).toMatchObject({
        tool: 'create_cost_center',
        action_label: 'Crear centro de costo',
        fiscal_responsibility: 'standard',
      });
    }));

  it('código o nombre repetidos → aviso sin token ni escritura', () =>
    scope(async () => {
      const { registry, db, confirmations } = build();
      const dupCode = await proposal(registry, 'create_cost_center', { code: 'ven', name: 'Comercial' });
      expect(dupCode.preview.status).toBe('error');
      expect(dupCode.preview.message).toMatch(/Ya existe el centro de costo VEN «Ventas»/);
      const dupName = await proposal(registry, 'create_cost_center', { code: 'X1', name: 'operativo' });
      expect(dupName.preview.message).toMatch(/OPE «Operativo»/);
      const bad = await proposal(registry, 'create_cost_center', { code: 'Bo dega', name: 'Bodega' });
      expect(bad.preview.message).toMatch(/letras, números/);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(db.cost_centers.create).not.toHaveBeenCalled();
    }));

  it('sin el permiso de configuración de nómina → 403 y no escribe', () =>
    scope(
      async () => {
        const { registry, db } = build();
        const error: any = await registry
          .executeTool('create_cost_center', { code: 'BOD', name: 'Bodega' }, { confirmationToken: 'tok' })
          .catch((e) => e);
        expect(error?.getStatus?.()).toBe(403);
        expect(error?.errorCode).toBe('AI_AGENT_004');
        expect(db.cost_centers.create).not.toHaveBeenCalled();
      },
      { permissions: ['store:payroll:employees:read', 'store:payroll:read'] },
    ));
});

describe('update_cost_center · antes y después', () => {
  it('muestra el antes y el después, y al confirmar audita los dos', () =>
    scope(async () => {
      const { registry, db, audit_rows } = build();
      const { preview } = await proposal(registry, 'update_cost_center', {
        cost_center: 'Ventas',
        new_name: 'Comercial',
        kind: 'administrative',
      });
      expect(preview).toMatchObject({ status: 'ok', target: 'Centro de costo «Ventas»' });
      expect(preview.changes).toEqual([
        { field: 'name', label: 'Nombre', from: 'Ventas', to: 'Comercial' },
        {
          field: 'kind',
          label: 'Grupo de la nómina',
          from: expect.stringMatching(/^Ventas \(52 /),
          to: expect.stringMatching(/^Administrativo \(51 /),
        },
      ]);
      expect(preview.message).toMatch(/los asientos ya causados no cambian/);
      expect(db.cost_centers.update).not.toHaveBeenCalled();

      const answer = await apply(registry, 'update_cost_center', {
        cost_center: 'VEN',
        new_name: 'Comercial',
        kind: 'administrative',
      });
      await settle();
      expect(db.cost_centers.update).toHaveBeenCalledWith({
        where: { id: 13 },
        data: { name: 'Comercial', kind: 'administrative' },
      });
      // Sus empleados pasan al nuevo grupo (lo que lee la causación).
      expect(db.employees.updateMany).toHaveBeenCalledWith({
        where: { cost_center_id: 13 },
        data: { cost_center: 'administrative' },
      });
      expect(answer).toMatchObject({ applied: true, cost_center: { code: 'VEN', name: 'Comercial', group: 'Administrativo' } });

      const service = audit_rows.find((r) => r.resource === 'cost_centers');
      expect(service).toMatchObject({
        action: 'UPDATE',
        resource_id: 13,
        old_values: { code: 'VEN', name: 'Ventas', kind: 'sales', is_active: true },
        new_values: { code: 'VEN', name: 'Comercial', kind: 'administrative', is_active: true },
        metadata: expect.objectContaining({ source: 'ai_agent', tool: 'update_cost_center' }),
      });
      const vex = audit_rows.find((r) => r.action === AI_FISCAL_WRITE_APPLIED);
      expect(vex.old_values).toMatchObject({ name: 'Ventas' });
      expect(vex.new_values).toMatchObject({ name: 'Comercial' });
    }));

  it('no desactiva un centro con empleados activos ni inventa uno que no existe', () =>
    scope(async () => {
      const { registry, db, confirmations } = build();
      const busy = await proposal(registry, 'update_cost_center', { cost_center: 'VEN', is_active: false });
      expect(busy.preview.status).toBe('error');
      expect(busy.preview.message).toMatch(/Ventas tiene 2 empleado\(s\) activo\(s\)/);
      const missing = await proposal(registry, 'update_cost_center', { cost_center: 'Bodega', new_name: 'X' });
      expect(missing.preview.message).toMatch(/No encontré el centro de costo «Bodega»/);
      const same = await proposal(registry, 'update_cost_center', { cost_center: 'ADM', new_name: 'Administrativo' });
      expect(same.preview.message).toMatch(/no hay nada que cambiar/);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(db.cost_centers.update).not.toHaveBeenCalled();
    }));

  it('sin el permiso de configuración de nómina → 403 y no escribe', () =>
    scope(
      async () => {
        const { registry, db } = build();
        const error: any = await registry
          .executeTool('update_cost_center', { cost_center: 'VEN', new_name: 'Comercial' }, { confirmationToken: 'tok' })
          .catch((e) => e);
        expect(error?.getStatus?.()).toBe(403);
        expect(db.cost_centers.update).not.toHaveBeenCalled();
      },
      { permissions: ['store:payroll:employees:read', 'store:payroll:read'] },
    ));
});

describe('get_cost_center_report', () => {
  it('agrupa por centro de costo y suma lo mismo que «Nómina por empleado»', () =>
    scope(async () => {
      const { registry, reports, db } = build();
      const answer = await read(registry, 'get_cost_center_report', {
        date_from: '2026-01-01',
        date_to: '2026-11-30',
      });

      // Misma consulta de la pantalla: corridas válidas de la tienda en el rango.
      expect(db.payroll_items.findMany).toHaveBeenCalledWith(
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
      // Marta no tiene centro: cuenta en el sembrado de su grupo (Administrativo).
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
      const { registry, db } = build();
      expect(await read(registry, 'get_cost_center_report', { date_from: '01/11/2026' })).toEqual({
        error: 'Las fechas van como AAAA-MM-DD.',
        next_step: 'Corrige las fechas y vuelve a consultar.',
      });
      expect(
        await read(registry, 'get_cost_center_report', { date_from: '2026-12-01', date_to: '2026-11-01' }),
      ).toEqual({
        error: 'La fecha «desde» es posterior a la fecha «hasta».',
        next_step: 'Corrige las fechas y vuelve a consultar.',
      });
      expect(db.payroll_items.findMany).not.toHaveBeenCalled();
    }));

  it('sin el permiso de reportes de nómina → 403', () =>
    scope(
      async () => {
        const { registry, db } = build();
        const error: any = await registry.executeTool('get_cost_center_report', {}).catch((e) => e);
        expect(error?.getStatus?.()).toBe(403);
        expect(db.payroll_items.findMany).not.toHaveBeenCalled();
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
      expect(header.slice(0, 2)).toEqual(['Código', 'Centro de costo']);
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
