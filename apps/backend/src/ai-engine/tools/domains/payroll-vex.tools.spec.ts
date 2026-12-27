import { EventEmitter2 } from '@nestjs/event-emitter';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { AuditService } from '../../../common/audit/audit.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { planEmissionMessage } from '../../../domains/store/subscriptions/services/plan-emission-gate.service';
import { VexFiscalAuditService } from '../../../domains/store/vex/services/vex-fiscal-audit.service';
import { AI_FISCAL_WRITE_APPLIED } from '../../../domains/store/vex/services/vex-fiscal-audit.labels';
import { AIToolRegistry } from '../ai-tool-registry';
import { FISCAL_WRITE_APPLIED_EVENT } from '../fiscal-write-applied.event';
import { createPayrollVexTools } from './payroll-vex.tools';
import { createPayrollTools } from './payroll.tools';

/**
 * FV3 · TV3 (R1, R10 · RV1.1) — Vex en nómina. Specs con efectos a través del
 * registro real (propuesta → token → aplicar) y del auditor real de FV0:
 *  - la vista previa nunca escribe; la de la nómina trae empleados y totales;
 *  - al confirmar se escribe con el servicio de la pantalla y queda auditoría
 *    con antes y después;
 *  - consultas y exportaciones sin tarjeta ni auditoría;
 *  - transmitir sin plan, bloqueado (RV0.7);
 *  - nada de ids internos en lo que ve la persona (DT-68).
 */
const PERMISSIONS = [
  'store:payroll:employees:read',
  'store:payroll:employees:create',
  'store:payroll:employees:update',
  'store:payroll:runs:create',
  'store:payroll:runs:manage',
  'store:payroll:settings:read',
  'store:payroll:settings:write',
  'store:payroll:read',
  'payroll:read',
];
const ctx = {
  user_id: 3,
  store_id: 7,
  organization_id: 2,
  permissions: PERMISSIONS,
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
};
const scope = <T>(work: () => Promise<T>) =>
  RequestContextService.runIsolated(ctx, work) as Promise<T>;

const ANA = {
  id: 501,
  employee_code: 'EMP-0007',
  first_name: 'Ana',
  last_name: 'Gómez',
  document_type: 'CC',
  document_number: '1020304050',
};
const LUIS = {
  id: 502,
  employee_code: 'EMP-0008',
  first_name: 'Luis',
  last_name: 'Pérez',
  document_type: 'CC',
  document_number: '79888777',
};

const PROJECTION = {
  worked_days: 30,
  employees: [ANA, LUIS],
  calculations: [
    { employee_id: 501, total_earnings: 2_500_000, total_deductions: 200_000, total_employer_costs: 600_000, net_pay: 2_300_000 },
    { employee_id: 502, total_earnings: 1_750_905, total_deductions: 113_880, total_employer_costs: 420_000, net_pay: 1_637_025 },
  ],
  totals: {
    total_earnings: 4_250_905,
    total_deductions: 313_880,
    total_employer_costs: 1_020_000,
    total_net_pay: 3_937_025,
  },
};

const SETTINGS = {
  payment_frequency: 'MENSUAL',
  withholding_enabled: true,
  parafiscales: { sena: true, icbf: true, caja_compensacion: true, eps: true, arl: true, pension: true },
  pila_operator: 'Aportes en Línea',
  is_default: false,
};

function blockingGate() {
  return {
    assertIncludes: jest.fn(async (family: string, _c: unknown, opts: any) => {
      throw new VendixHttpException(
        ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
        planEmissionMessage(opts?.document ?? 'payroll', 'Emprendedor', ': Pro'),
        { reason: 'emission', family },
      );
    }),
  };
}

function build(over: { fiscal_scope?: string; employees?: any[]; runs?: any[] } = {}) {
  const deps = {
    employeesService: {
      findAll: jest.fn(async (query: any) => ({
        data: (over.employees ?? [ANA, LUIS]).filter((e) =>
          `${e.first_name} ${e.last_name} ${e.document_number}`
            .toLowerCase()
            .includes(String(query.search ?? '').toLowerCase()),
        ),
        meta: {},
      })),
      create: jest.fn(async (dto: any) => ({ id: 999, employee_code: 'EMP-0009', ...dto })),
      findByDocument: jest.fn(async (_type: string, number: string) => {
        if (number === '1020304050') return { full_name: 'Ana Gómez', in_current_store: true };
        if (number === '33444555') return { full_name: 'Marta Díaz', in_current_store: false };
        return null;
      }),
    },
    employeeFiscalProfileService: {
      findCurrent: jest.fn().mockResolvedValue({
        employee_id: 501,
        dependents_count: 1,
        housing_interest_monthly: 0,
        prepaid_medicine_monthly: 250_000,
        voluntary_pension_monthly: 0,
        afc_monthly: 0,
        retention_procedure: 'proc1',
        fixed_retention_rate: null,
        rate_semester: null,
      }),
      upsert: jest.fn(async (_id: number, dto: any) => ({ employee_id: 501, ...dto })),
      getOrCreate: jest.fn(),
    },
    payrollRunsService: {
      findAll: jest.fn(async () => ({ data: over.runs ?? [], meta: {} })),
      findOne: jest.fn(async (id: number) => ({
        id,
        payroll_number: 'NOM-2026-0011',
        status: 'calculated',
        payroll_items: [
          { id: 8801, employee_id: 501, employee: ANA, net_pay: 2_300_000 },
          { id: 8802, employee_id: 502, employee: LUIS, net_pay: 1_637_025 },
        ],
      })),
      create: jest.fn(async (dto: any) => ({
        id: 77,
        payroll_number: 'NOM-2026-0012',
        status: 'draft',
        period_start: new Date(dto.period_start),
        period_end: new Date(dto.period_end),
      })),
    },
    payrollCalculationService: {
      previewForPeriod: jest.fn().mockResolvedValue(PROJECTION),
    },
    payrollRulesService: { getRulesForYear: jest.fn().mockResolvedValue({ year: 2026 }) },
    payrollSettingsService: {
      getSettings: jest.fn().mockResolvedValue(SETTINGS),
      updateSettings: jest.fn(async (_scope: string, dto: any) => ({ ...dto, is_default: false })),
    },
    fiscalScopeService: {
      getFiscalScope: jest.fn().mockResolvedValue(over.fiscal_scope ?? 'STORE'),
      findFiscalAccountingEntityId: jest.fn().mockResolvedValue(55),
    },
    payrollReportsExport: {
      export: jest.fn(async (_kind: string, format: string) => ({
        buffer: Buffer.from('file'),
        filename: `resumen-nomina-2026-12-04.${format}`,
        totals: { period: 'Totales', employee_count: 4, total_earnings: 4_250_905, total_net_pay: 3_937_025 },
        row_count: 2,
      })),
    },
    paystubService: {
      getPaystubPdf: jest.fn().mockResolvedValue({
        buffer: Buffer.from('%PDF'),
        filename: 'colilla-NOM-2026-0011-EMP-0007.pdf',
      }),
    },
    s3: {
      uploadFile: jest.fn().mockResolvedValue('ok'),
      getPresignedUrl: jest.fn().mockResolvedValue('https://signed.example/file'),
    },
  };

  const created: any[] = [];
  const prisma = {
    audit_logs: {
      create: jest.fn(async ({ data }: any) => {
        created.push(data);
        return data;
      }),
    },
    organizations: {
      findUnique: jest.fn(async () => ({ name: 'Tech Solutions', fiscal_scope: 'STORE' })),
    },
    stores: { findUnique: jest.fn(async () => ({ name: 'Tienda Centro' })) },
  };
  const auditor = new VexFiscalAuditService(new AuditService(prisma as any), prisma as any);
  const events = new EventEmitter2();
  events.on(FISCAL_WRITE_APPLIED_EVENT, (e) => auditor.onFiscalWriteApplied(e));
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const registry = new AIToolRegistry(confirmations as any, events);
  registry.registerMany(createPayrollVexTools(deps as any));
  return { deps, registry, confirmations, audit: created };
}

/** Escrituras de cada dependencia: ninguna debe correr en una vista previa o consulta. */
function writeCalls(deps: ReturnType<typeof build>['deps']) {
  return [
    deps.employeesService.create,
    deps.employeeFiscalProfileService.upsert,
    deps.employeeFiscalProfileService.getOrCreate,
    deps.payrollRunsService.create,
    deps.payrollSettingsService.updateSettings,
  ].reduce((n, fn) => n + fn.mock.calls.length, 0);
}

async function proposal(registry: AIToolRegistry, tool: string, args: Record<string, unknown>) {
  const error: any = await registry.executeTool(tool, args).catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}

async function apply(registry: AIToolRegistry, tool: string, args: Record<string, unknown>) {
  return JSON.parse(await registry.executeTool(tool, args, { confirmationToken: 'tok' }));
}

async function read(registry: AIToolRegistry, tool: string, args: Record<string, unknown> = {}) {
  return JSON.parse(await registry.executeTool(tool, args));
}

const NEW_EMPLOYEE = {
  first_name: 'Carla',
  last_name: 'Ríos',
  document_type: 'CC',
  document_number: '52111222',
  hire_date: '2026-12-01',
  contract_type: 'indefinite',
  base_salary: 1_750_905,
  position: 'Cajera',
  bank_account_number: '0012345678',
};

describe('create_employee · vista previa, confirmación y auditoría', () => {
  it('propone con los datos legibles, sin escribir hasta confirmar', () =>
    scope(async () => {
      const { deps, registry, confirmations } = build();
      const { error, preview } = await proposal(registry, 'create_employee', NEW_EMPLOYEE);

      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(preview).toMatchObject({
        status: 'ok',
        target: 'Nuevo empleado «Carla Ríos»',
        fiscalResponsibility: 'standard',
      });
      expect(preview.changes).toEqual(
        expect.arrayContaining([
          { field: 'contract_type', label: 'Tipo de contrato', from: null, to: 'Término indefinido' },
          { field: 'base_salary', label: 'Salario base', from: null, to: expect.stringMatching(/1\.750\.905/) },
          { field: 'bank_account_number', label: 'Número de cuenta', from: null, to: '•••• 5678' },
        ]),
      );
      expect(confirmations.issue).toHaveBeenCalledTimes(1);
      expect(writeCalls(deps)).toBe(0);
    }));

  it('al confirmar crea con el servicio de la pantalla y audita el después', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const answer = await apply(registry, 'create_employee', NEW_EMPLOYEE);

      expect(deps.employeesService.create).toHaveBeenCalledWith(
        expect.objectContaining({ document_number: '52111222', contract_type: 'indefinite', base_salary: 1_750_905 }),
      );
      // Nunca un usuario ni una asociación implícita desde Vex.
      const dto = deps.employeesService.create.mock.calls[0][0];
      expect(dto.user_id).toBeUndefined();
      expect(dto.associate_if_exists).toBeUndefined();
      expect(answer).toMatchObject({ applied: true, action: 'Empleado creado' });
      expect(JSON.stringify(answer.employee)).not.toMatch(/\b999\b/);
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe(AI_FISCAL_WRITE_APPLIED);
      expect(audit[0].new_values).toMatchObject({ first_name: 'Carla', contract_type: 'Término indefinido' });
      expect(audit[0].metadata).toMatchObject({
        action_label: 'Crear empleado',
        module_label: 'Nómina',
        fiscal_responsibility: 'standard',
      });
    }));

  it('documento ya registrado en la tienda o datos incompletos → aviso, sin token ni escritura', () =>
    scope(async () => {
      const { deps, registry, confirmations } = build();
      const dup = await proposal(registry, 'create_employee', { ...NEW_EMPLOYEE, document_number: '1020304050' });
      expect(dup.preview.status).toBe('error');
      expect(dup.preview.message).toMatch(/Ana Gómez ya está registrado en esta tienda/);
      // Empleado de otra tienda: el alta lo asociaría o fallaría; desde Vex no.
      const elsewhere = await proposal(registry, 'create_employee', { ...NEW_EMPLOYEE, document_number: '33444555' });
      expect(elsewhere.preview.status).toBe('error');
      expect(elsewhere.preview.message).toMatch(/Marta Díaz ya es empleado de otra tienda/);
      expect(deps.employeesService.findByDocument).toHaveBeenCalledWith('CC', '33444555');

      const fixed = await proposal(registry, 'create_employee', { ...NEW_EMPLOYEE, contract_type: 'fixed_term' });
      expect(fixed.preview.message).toMatch(/término fijo necesita la fecha de fin/);

      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps)).toBe(0);
    }));
});

describe('update_employee_fiscal_profile · solo lo pedido, con antes y después', () => {
  it('la vista previa lee sin crear el perfil y muestra solo los cambios', () =>
    scope(async () => {
      const { deps, registry } = build();
      const { preview } = await proposal(registry, 'update_employee_fiscal_profile', {
        employee_document: '1020304050',
        dependents_count: 2,
      });

      expect(preview).toMatchObject({
        status: 'ok',
        target: 'Perfil de retención de Ana Gómez',
        fiscalResponsibility: 'strict',
        changes: [{ field: 'dependents_count', label: 'Dependientes', from: 1, to: 2 }],
      });
      expect(deps.employeeFiscalProfileService.findCurrent).toHaveBeenCalledWith(501);
      expect(JSON.stringify(preview)).not.toMatch(/\b501\b/);
      expect(writeCalls(deps)).toBe(0);
    }));

  it('al confirmar conserva el resto del perfil y audita antes y después', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      await apply(registry, 'update_employee_fiscal_profile', {
        employee_name: 'ana gomez',
        dependents_count: 2,
      });

      // El servicio reemplaza el perfil completo: la medicina prepagada se conserva.
      expect(deps.employeeFiscalProfileService.upsert).toHaveBeenCalledWith(
        501,
        expect.objectContaining({ dependents_count: 2, prepaid_medicine_monthly: 250_000, retention_procedure: 'proc1' }),
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].old_values).toEqual({ dependents_count: 1 });
      expect(audit[0].new_values).toMatchObject({ dependents_count: 2 });
      expect(audit[0].metadata).toMatchObject({ fiscal_responsibility: 'strict' });
    }));

  it('procedimiento 2 sin porcentaje, empleado ambiguo o inexistente → aviso sin escribir', () =>
    scope(async () => {
      const { deps, registry, confirmations } = build({
        employees: [ANA, { ...LUIS, id: 503, first_name: 'Ana', last_name: 'Gómez', document_number: '111' }],
      });
      const proc2 = await proposal(registry, 'update_employee_fiscal_profile', {
        employee_document: '1020304050',
        retention_procedure: 'proc2',
      });
      expect(proc2.preview.message).toMatch(/procedimiento 2 necesita el porcentaje fijo/);

      const ambiguous = await proposal(registry, 'update_employee_fiscal_profile', {
        employee_name: 'Ana Gómez',
        dependents_count: 3,
      });
      expect(ambiguous.preview.message).toMatch(/Hay varios empleados que coinciden/);
      expect(ambiguous.preview.message).toMatch(/documento 111/);

      const missing = await proposal(registry, 'update_employee_fiscal_profile', {
        employee_document: '000',
        dependents_count: 3,
      });
      expect(missing.preview.message).toMatch(/No encontré en esta tienda un empleado con el documento 000/);
      // Mismo primer nombre, otra persona: nunca se toma por parecido.
      const other = await proposal(registry, 'update_employee_fiscal_profile', {
        employee_name: 'Ana López',
        dependents_count: 3,
      });
      expect(other.preview.message).toMatch(/No encontré en esta tienda un empleado con el nombre «Ana López»\. Parecidos: Ana Gómez/);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps)).toBe(0);
    }));
});

describe('create_payroll_run · empleados y totales antes de confirmar', () => {
  const ARGS = { frequency: 'monthly', period_start: '2026-11-01', period_end: '2026-11-30' };

  it('la vista previa trae los empleados y los totales del cálculo real y no escribe', () =>
    scope(async () => {
      const { deps, registry, confirmations } = build();
      const { error, preview } = await proposal(registry, 'create_payroll_run', ARGS);

      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(deps.payrollCalculationService.previewForPeriod).toHaveBeenCalledWith(
        expect.objectContaining({ store_id: 7, accounting_entity_id: 55 }),
      );
      expect(preview.status).toBe('ok');
      expect(preview.target).toBe('Nómina mensual del 2026-11-01 al 2026-11-30');
      const byField = Object.fromEntries(preview.changes.map((c: any) => [c.field, c]));
      expect(byField.empleados.to).toBe(2);
      expect(byField.empleado_1.label).toBe('Ana Gómez · documento 1020304050');
      expect(byField.empleado_1.to).toMatch(/Neto \$\s?2\.300\.000/);
      expect(byField.empleado_2.label).toBe('Luis Pérez · documento 79888777');
      expect(byField.total_devengado.to).toMatch(/4\.250\.905/);
      expect(byField.total_deducciones.to).toMatch(/313\.880/);
      expect(byField.total_aportes_empleador.to).toMatch(/1\.020\.000/);
      expect(byField.total_neto.to).toMatch(/3\.937\.025/);
      expect(JSON.stringify(preview)).not.toMatch(/\b50[12]\b/);
      expect(confirmations.issue).toHaveBeenCalledTimes(1);
      expect(writeCalls(deps)).toBe(0);
    }));

  it('al confirmar crea en borrador con el servicio de la pantalla (tienda del contexto) y audita', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const answer = await apply(registry, 'create_payroll_run', { ...ARGS, payment_date: '2026-11-30' });

      expect(deps.payrollRunsService.create).toHaveBeenCalledTimes(1);
      const dto = deps.payrollRunsService.create.mock.calls[0][0];
      expect(dto).toMatchObject({ frequency: 'monthly', period_start: '2026-11-01', period_end: '2026-11-30', payment_date: '2026-11-30' });
      expect(dto.store_id).toBeUndefined();
      expect(answer).toMatchObject({ applied: true, payroll_number: 'NOM-2026-0012', status: 'Borrador' });
      expect(JSON.stringify(answer)).not.toMatch(/\b77\b/);
      expect(audit).toHaveLength(1);
      expect(audit[0].new_values).toMatchObject({ total_neto: expect.stringMatching(/3\.937\.025/) });
      expect(audit[0].metadata).toMatchObject({ action_label: 'Crear nómina', fiscal_responsibility: 'standard' });
    }));

  it('avisa si ya hay una nómina que cubre el periodo; sin empleados no propone', () =>
    scope(async () => {
      const { registry } = build({
        runs: [
          { payroll_number: 'NOM-2026-0010', status: 'approved', period_start: '2026-11-01T00:00:00.000Z', period_end: '2026-11-30T00:00:00.000Z' },
          { payroll_number: 'NOM-2026-0009', status: 'cancelled', period_start: '2026-11-01T00:00:00.000Z', period_end: '2026-11-30T00:00:00.000Z' },
        ],
      });
      const { preview } = await proposal(registry, 'create_payroll_run', ARGS);
      expect(preview.status).toBe('warning');
      expect(preview.message).toMatch(/NOM-2026-0010/);
      expect(preview.message).not.toMatch(/NOM-2026-0009/);

      const empty = build();
      empty.deps.payrollCalculationService.previewForPeriod.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.PAYROLL_CALC_001),
      );
      const none = await proposal(empty.registry, 'create_payroll_run', ARGS);
      expect(none.preview.status).toBe('error');
      expect(none.preview.message).toMatch(/No hay empleados activos/);
      expect(empty.confirmations.issue).not.toHaveBeenCalled();
    }));

  it('QUI-1416: avisa si el año del periodo no tiene sus valores legales', () =>
    scope(async () => {
      const { deps, registry } = build();
      deps.payrollRulesService.getRulesForYear.mockResolvedValue({
        minimum_wage: 1_750_905,
        transport_subsidy: 249_095,
      });
      const { preview } = await proposal(registry, 'create_payroll_run', {
        ...ARGS,
        period_start: '2027-01-01',
        period_end: '2027-01-31',
      });
      expect(preview.status).toBe('warning');
      expect(preview.message).toMatch(/Falta cargar el salario mínimo y el auxilio de transporte de 2027/);
    }));

  it('es una escritura de nómina sin deshacer automático: nunca entra en un lote de varios', () => {
    const { registry } = build();
    for (const name of ['create_employee', 'update_employee_fiscal_profile', 'create_payroll_run', 'update_payroll_settings']) {
      const tool = registry.get(name)!;
      expect(tool.requiresConfirmation).toBe(true);
      expect(tool.fiscalResponsibility).toBeDefined();
      // `WriteBatchService.prepareStep` rechaza en lotes de varios pasos toda
      // escritura fiscal o contable sin `compensate`.
      expect(tool.compensate).toBeUndefined();
    }
  });
});

describe('get_payroll_settings / update_payroll_settings', () => {
  it('la consulta no pide confirmación ni audita', () =>
    scope(async () => {
      const { deps, registry, confirmations, audit } = build();
      const answer = await read(registry, 'get_payroll_settings');
      expect(answer).toMatchObject({
        payment_frequency: 'Mensual',
        withholding_enabled: true,
        pila_operator: 'Aportes en Línea',
        managed_by: 'Esta tienda',
      });
      expect(answer.contributions).toContainEqual({ name: 'SENA', paid: true });
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(audit).toHaveLength(0);
      expect(writeCalls(deps)).toBe(0);
    }));

  it('cambia solo lo pedido, conserva el operador PILA y audita antes y después', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const { preview } = await proposal(registry, 'update_payroll_settings', {
        payment_frequency: 'QUINCENAL',
        parafiscales: { sena: false },
      });
      expect(preview.changes).toEqual([
        { field: 'payment_frequency', label: 'Periodicidad de pago', from: 'Mensual', to: 'Quincenal' },
        { field: 'parafiscales.sena', label: 'Aporte: SENA', from: 'Sí', to: 'No' },
      ]);
      expect(preview.fiscalResponsibility).toBe('strict');
      expect(writeCalls(deps)).toBe(0);

      await apply(registry, 'update_payroll_settings', {
        payment_frequency: 'QUINCENAL',
        parafiscales: { sena: false },
      });
      expect(deps.payrollSettingsService.updateSettings).toHaveBeenCalledWith(
        'store',
        expect.objectContaining({
          payment_frequency: 'QUINCENAL',
          withholding_enabled: true,
          pila_operator: 'Aportes en Línea',
          parafiscales: expect.objectContaining({ sena: false, icbf: true }),
        }),
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].old_values).toEqual({ payment_frequency: 'Mensual', 'parafiscales.sena': 'Sí' });
      expect(audit[0].new_values).toMatchObject({ payment_frequency: 'Quincenal', 'parafiscales.sena': 'No' });
    }));

  it('un sí o no escrito como texto se rechaza en vez de ignorarse', () =>
    scope(async () => {
      const { deps, registry, confirmations } = build();
      // El validador de esquema del registro lo frena antes de la vista previa…
      const viaRegistry = JSON.parse(
        await registry.executeTool('update_payroll_settings', { parafiscales: { sena: 'false' } }),
      );
      expect(viaRegistry.error).toMatch(/parafiscales\.sena.*booleano/);
      // …y la herramienta lo rechaza por sí misma (un "false" se volvería true).
      const tool = registry.get('update_payroll_settings')!;
      const preview = await tool.preview!({ parafiscales: { sena: 'false' } }, ctx as any);
      expect(preview).toMatchObject({
        status: 'error',
        message: 'Indica sí o no (true o false) en: SENA.',
      });
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps)).toBe(0);
    }));

  it('si la nómina la configura la organización, la tienda solo consulta', () =>
    scope(async () => {
      const { deps, registry, confirmations } = build({ fiscal_scope: 'ORGANIZATION' });
      const { preview } = await proposal(registry, 'update_payroll_settings', { withholding_enabled: false });
      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/la configura la organización/);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps)).toBe(0);
      const answer = await read(registry, 'get_payroll_settings');
      expect(answer.managed_by).toMatch(/Organización/);
    }));
});

describe('export_payroll_report / export_paystub_pdf · sin tarjeta', () => {
  it('el reporte sale del servicio de la pantalla, con sus totales, sin confirmación ni auditoría', () =>
    scope(async () => {
      const { deps, registry, confirmations, audit } = build();
      const answer = await read(registry, 'export_payroll_report', {
        report: 'summary',
        format: 'pdf',
        date_from: '2026-01-01',
        date_to: '2026-11-30',
      });
      expect(deps.payrollReportsExport.export).toHaveBeenCalledWith('summary', 'pdf', {
        date_from: '2026-01-01',
        date_to: '2026-11-30',
      });
      expect(deps.s3.uploadFile).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.stringMatching(/^vex-exports\/stores\/7\/.+resumen-nomina-2026-12-04\.pdf$/),
        'application/pdf',
      );
      expect(answer).toMatchObject({ report: 'Resumen de nómina', format: 'PDF', rows: 2 });
      expect(answer.totals).toMatchObject({
        Empleados: 4,
        Devengado: expect.stringMatching(/4\.250\.905/),
      });
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(audit).toHaveLength(0);
      expect(writeCalls(deps)).toBe(0);
    }));

  it('el desprendible se busca por número de nómina y documento, nunca por ids', () =>
    scope(async () => {
      const { deps, registry, confirmations } = build({
        runs: [{ id: 41, payroll_number: 'NOM-2026-0011', status: 'calculated' }],
      });
      const answer = await read(registry, 'export_paystub_pdf', {
        payroll_number: 'nom-2026-0011',
        employee_document: '1020304050',
      });
      expect(deps.payrollRunsService.findOne).toHaveBeenCalledWith(41);
      expect(deps.paystubService.getPaystubPdf).toHaveBeenCalledWith(8801);
      expect(answer).toMatchObject({
        document: 'Desprendible de pago',
        payroll_number: 'NOM-2026-0011',
        employee: 'Ana Gómez',
        file_name: 'colilla-NOM-2026-0011-EMP-0007.pdf',
      });
      expect(JSON.stringify(answer)).not.toMatch(/\b(8801|41)\b/);
      expect(confirmations.issue).not.toHaveBeenCalled();

      const absent = await read(registry, 'export_paystub_pdf', {
        payroll_number: 'NOM-2026-0011',
        employee_document: '999',
      });
      expect(absent.error).toMatch(/no está en la nómina NOM-2026-0011/);
    }));
});

describe('transmitir la nómina electrónica sin plan · bloqueado (RV0.7)', () => {
  it('send_payroll_dian sin plan con nómina electrónica: aviso del plan, sin token y sin transmitir', () =>
    scope(async () => {
      const gate = blockingGate();
      const payrollFlowService = { sendToDian: jest.fn() };
      const confirmations = { issue: jest.fn().mockResolvedValue('tok'), redeem: jest.fn() };
      const registry = new AIToolRegistry(confirmations as any, new EventEmitter2());
      registry.registerMany(
        createPayrollTools({
          payrollRunsService: { findOne: jest.fn() },
          payrollFlowService,
          planEmissionGate: gate,
        } as any),
      );
      const { preview } = await proposal(registry, 'send_payroll_dian', { payroll_run_id: 77 });

      expect(gate.assertIncludes).toHaveBeenCalledWith(
        'payroll',
        { organization_id: 2, store_id: 7 },
        expect.objectContaining({ document: 'payroll' }),
      );
      expect(preview).toMatchObject({ status: 'error', errorCode: 'PLAN_MODULE_NOT_INCLUDED' });
      expect(preview.message).toBe(planEmissionMessage('payroll', 'Emprendedor', ': Pro'));
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(payrollFlowService.sendToDian).not.toHaveBeenCalled();
    }));
});
