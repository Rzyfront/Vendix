import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import type { EmployeesService } from '../../../domains/store/payroll/employees/employees.service';
import type { EmployeeFiscalProfileService } from '../../../domains/store/payroll/employees/employee-fiscal-profile.service';
import type { PayrollRunsService } from '../../../domains/store/payroll/payroll-runs/payroll-runs.service';
import type {
  PayrollCalculationService,
  PayrollPeriodPreview,
} from '../../../domains/store/payroll/calculation/payroll-calculation.service';
import { describeLegalValuesGap } from '../../../domains/store/payroll/calculation/payroll-legal-values';
import type { PayrollRulesService } from '../../../domains/store/payroll/calculation/payroll-rules.service';
import type { PaystubService } from '../../../domains/store/payroll/paystubs/paystub.service';
import type { PayrollReportsExportService } from '../../../domains/store/reports/payroll/payroll-reports-export.service';
import type { PayrollSettingsService } from '@common/services/payroll-settings.service';
import type { FiscalScopeService } from '@common/services/fiscal-scope.service';
import type { S3Service } from '../../../common/services/s3.service';
import { CreateEmployeeDto } from '../../../domains/store/payroll/employees/dto/create-employee.dto';
import { EmployeeFiscalProfileDto } from '../../../domains/store/payroll/employees/dto/employee-fiscal-profile.dto';
import { CreatePayrollRunDto } from '../../../domains/store/payroll/payroll-runs/dto/create-payroll-run.dto';
import { UpdatePayrollSettingsDto } from '../../../common/dto/payroll-settings.dto';
import {
  PAYROLL_REPORTS,
  PayrollReportKind,
} from '../../../common/reports/payroll-report.shared';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { readBack } from './read-back';
import { PAYROLL_STATUS_LABELS } from './status-labels';

/**
 * FV3 · TV3 (R1, R10 · RV1.1) — Vex en nómina, dentro de la tienda.
 *
 *  - `create_employee` (N1, `standard`): alta de un empleado con el servicio
 *    de la pantalla. Un empleado no se borra: no entra en un lote de varios.
 *  - `update_employee_fiscal_profile` (N1, `strict`): perfil de retención en
 *    la fuente (art. 383/386/387 ET). Solo viajan los campos pedidos; el resto
 *    se conserva (el servicio reemplaza el perfil completo).
 *  - `create_payroll_run` (N1, `standard`): antes de confirmar muestra los
 *    empleados y los totales que liquidaría, con el MISMO cálculo de
 *    «Calcular» y sin escribir (`previewForPeriod`). Crea la nómina en
 *    borrador con el servicio de la pantalla: en la tienda la corrida es
 *    siempre de la tienda; la nómina única por periodo de la organización
 *    (F7, con su candado) sigue siendo del panel de la organización.
 *  - `get_payroll_settings` (N0) / `update_payroll_settings` (N1, `strict`):
 *    periodicidad, retención en la fuente, parafiscales y operador PILA.
 *    Bajo `fiscal_scope` ORGANIZATION la tienda solo consulta (P2 = A).
 *  - `export_payroll_report` / `export_paystub_pdf` (N0): exportaciones sin
 *    tarjeta; el archivo lo arma el mismo servicio de la pantalla, así los
 *    totales son los de la pantalla.
 *
 * Transmitir la nómina electrónica sigue siendo `send_payroll_dian`, con el
 * candado de plan de FV0 (TV0.5). Lo que se muestra va con nombres y
 * documentos, nunca con ids internos (DT-68).
 */

export interface PayrollVexToolDeps {
  employeesService: Pick<
    EmployeesService,
    'findAll' | 'findOne' | 'create' | 'findByDocument'
  >;
  employeeFiscalProfileService: Pick<
    EmployeeFiscalProfileService,
    'findCurrent' | 'upsert'
  >;
  payrollRunsService: Pick<PayrollRunsService, 'findAll' | 'findOne' | 'create'>;
  payrollCalculationService: Pick<PayrollCalculationService, 'previewForPeriod'>;
  payrollRulesService: Pick<PayrollRulesService, 'getRulesForYear'>;
  payrollSettingsService: Pick<PayrollSettingsService, 'getSettings' | 'updateSettings'>;
  fiscalScopeService: Pick<
    FiscalScopeService,
    'getFiscalScope' | 'findFiscalAccountingEntityId'
  >;
  payrollReportsExport: Pick<PayrollReportsExportService, 'export'>;
  paystubService: Pick<PaystubService, 'getPaystubPdf'>;
  s3: Pick<S3Service, 'uploadFile' | 'getPresignedUrl'>;
}

const PERM_EMPLOYEES_READ = 'store:payroll:employees:read';
const PERM_EMPLOYEES_CREATE = 'store:payroll:employees:create';
const PERM_EMPLOYEES_UPDATE = 'store:payroll:employees:update';
const PERM_RUNS_CREATE = 'store:payroll:runs:create';
const PERM_SETTINGS_READ = 'store:payroll:settings:read';
const PERM_SETTINGS_WRITE = 'store:payroll:settings:write';
/** `ReportsController` (`store/reports/payroll/*`). */
const PERM_REPORTS_READ = 'store:payroll:read';
/** `PaystubController` (`items/:id/payslip/pdf`). */
const PERM_PAYSTUB_READ = 'payroll:read';

const LINK_TTL_SECONDS = 15 * 60;
const MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;
const DELIVERY_NOTE =
  'Muestra el archivo con vex_render_file pasando s3_key y filename, que es el file_name de aquí (nunca download_url: vence en 15 minutos). No describas cifras que no leíste; los totales de arriba son los del archivo.';

/** Empleados listados uno a uno en la vista previa de la nómina. */
const PREVIEW_EMPLOYEE_ROWS = 40;

const CONTRACT_LABELS: Record<string, string> = {
  indefinite: 'Término indefinido',
  fixed_term: 'Término fijo',
  service: 'Prestación de servicios',
  apprentice: 'Aprendizaje',
  obra_labor: 'Obra o labor',
};
const SALARY_TYPE_LABELS: Record<string, string> = {
  ordinary: 'Ordinario',
  integral: 'Integral',
};
const EMPLOYEE_FREQUENCY_LABELS: Record<string, string> = {
  monthly: 'Mensual',
  biweekly: 'Quincenal',
  weekly: 'Semanal',
};
const RUN_FREQUENCY_LABELS = EMPLOYEE_FREQUENCY_LABELS;
const COST_CENTER_LABELS: Record<string, string> = {
  operational: 'Operativo',
  administrative: 'Administrativo',
  sales: 'Ventas',
};
const GENDER_LABELS: Record<string, string> = {
  male: 'Masculino',
  female: 'Femenino',
  other: 'Otro',
};
const SETTINGS_FREQUENCY_LABELS: Record<string, string> = {
  MENSUAL: 'Mensual',
  QUINCENAL: 'Quincenal',
  SEMANAL: 'Semanal',
};
const PARAFISCAL_LABELS: Record<string, string> = {
  sena: 'SENA',
  icbf: 'ICBF',
  caja_compensacion: 'Caja de compensación',
  eps: 'Salud (EPS)',
  arl: 'Riesgos laborales (ARL)',
  pension: 'Pensión',
};
const PARAFISCAL_KEYS = Object.keys(PARAFISCAL_LABELS);
const REPORT_KINDS: PayrollReportKind[] = ['summary', 'by-employee', 'provisions'];

/** Campos del alta, en el orden en que se muestran. */
const EMPLOYEE_FIELD_LABELS: Record<string, string> = {
  first_name: 'Nombres',
  last_name: 'Apellidos',
  document_type: 'Tipo de documento',
  document_number: 'Número de documento',
  employee_code: 'Código de empleado',
  hire_date: 'Fecha de ingreso',
  contract_type: 'Tipo de contrato',
  contract_end_date: 'Fin del contrato',
  salary_type: 'Tipo de salario',
  base_salary: 'Salario base',
  payment_frequency: 'Periodicidad de pago',
  position: 'Cargo',
  department: 'Área',
  cost_center: 'Centro de costo',
  birth_date: 'Fecha de nacimiento',
  gender: 'Sexo',
  email: 'Correo',
  phone: 'Teléfono',
  health_provider: 'EPS',
  pension_fund: 'Fondo de pensiones',
  arl_risk_level: 'Nivel de riesgo ARL',
  severance_fund: 'Fondo de cesantías',
  compensation_fund: 'Caja de compensación',
  bank_name: 'Banco',
  bank_account_type: 'Tipo de cuenta',
  bank_account_number: 'Número de cuenta',
};
const EMPLOYEE_FIELDS = Object.keys(EMPLOYEE_FIELD_LABELS);

const FISCAL_PROFILE_LABELS: Record<string, string> = {
  dependents_count: 'Dependientes',
  housing_interest_monthly: 'Intereses de vivienda (mensual)',
  prepaid_medicine_monthly: 'Medicina prepagada (mensual)',
  voluntary_pension_monthly: 'Pensión voluntaria (mensual)',
  afc_monthly: 'Ahorro AFC (mensual)',
  retention_procedure: 'Procedimiento de retención',
  fixed_retention_rate: 'Porcentaje fijo',
  rate_semester: 'Semestre del porcentaje fijo',
};
const FISCAL_PROFILE_FIELDS = Object.keys(FISCAL_PROFILE_LABELS);
const PROCEDURE_LABELS: Record<string, string> = {
  proc1: 'Procedimiento 1 (tabla del art. 383)',
  proc2: 'Procedimiento 2 (porcentaje fijo semestral)',
};
const EMPTY_FISCAL_PROFILE: Record<string, unknown> = {
  dependents_count: 0,
  housing_interest_monthly: 0,
  prepaid_medicine_monthly: 0,
  voluntary_pension_monthly: 0,
  afc_monthly: 0,
  retention_procedure: 'proc1',
  fixed_retention_rate: null,
  rate_semester: null,
};

// ─── Utilidades ─────────────────────────────────────────────────────────

const guard =
  (
    fn: (
      args: Record<string, any>,
      context: ToolExecutionContext,
    ) => Promise<Record<string, any>>,
  ) =>
  async (args: Record<string, any>, context: ToolExecutionContext): Promise<string> => {
    try {
      return JSON.stringify(await fn(args ?? {}, context));
    } catch (error: any) {
      return JSON.stringify(toolFailure(error, 'payroll'));
    }
  };

function previewError(target: string, message: string): ToolPreview {
  return { status: 'error', target, changes: [], message, domain: 'payroll' };
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, { enableImplicitConversion: true });
  const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => [
      ...Object.values(entry.constraints ?? {}),
      ...(entry.children ?? []).flatMap((child) => Object.values(child.constraints ?? {})),
    ])
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

const moneyFormat = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 0,
});
function money(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? moneyFormat.format(n) : '(vacío)';
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
function isoDay(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function fullName(person: { first_name?: unknown; last_name?: unknown } | null | undefined) {
  return `${person?.first_name ?? ''} ${person?.last_name ?? ''}`.trim();
}

function normalize(text: unknown): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function maskAccount(value: unknown): string {
  const raw = String(value ?? '');
  return raw.length > 4 ? `•••• ${raw.slice(-4)}` : raw;
}

function storeContextError(context: ToolExecutionContext): string | null {
  return context?.organization_id && context?.store_id
    ? null
    : 'Sin tienda en contexto: la nómina se maneja desde Vex siempre dentro de una tienda.';
}

// ─── Fábrica ────────────────────────────────────────────────────────────

export function createPayrollVexTools(deps: PayrollVexToolDeps): RegisteredTool[] {
  async function uploadFile(
    buffer: Buffer,
    file_name: string,
    format: keyof typeof MIME,
    context: ToolExecutionContext,
  ) {
    const key = `vex-exports/stores/${context.store_id ?? 0}/${randomUUID()}-${file_name}`;
    await deps.s3.uploadFile(buffer, key, MIME[format]);
    const download_url = await deps.s3.getPresignedUrl(key, LINK_TTL_SECONDS, {
      downloadName: file_name,
    });
    return { file_name, s3_key: key, download_url };
  }

  /**
   * Empleado de ESTA tienda por su documento (o su nombre completo), nunca
   * por id. Varias coincidencias → se pide cuál, con nombre y documento.
   */
  async function resolveEmployee(
    args: Record<string, any>,
  ): Promise<{ ok: true; employee: any; name: string } | { ok: false; message: string }> {
    const document = cleanString(args.employee_document);
    const name = cleanString(args.employee_name);
    if (!document && !name) {
      return {
        ok: false,
        message: 'Indica el empleado por su número de documento o su nombre completo.',
      };
    }
    // El buscador de la pantalla compara campo por campo (nombres, apellidos,
    // documento): con un nombre completo se busca por su primera palabra y se
    // compara el nombre completo sin tildes ni mayúsculas.
    const result: any = await deps.employeesService.findAll({
      search: document ?? name!.split(/\s+/)[0],
      limit: 50,
      page: 1,
    } as any);
    const rows: any[] = result?.data ?? [];
    const matches = document
      ? rows.filter((e) => String(e.document_number ?? '').trim() === document)
      : rows.filter((e) => normalize(fullName(e)) === normalize(name));
    const candidates = matches;
    if (candidates.length === 0) {
      const similar = document
        ? ''
        : rows
            .slice(0, 10)
            .map((e) => `${fullName(e)} (documento ${e.document_number})`)
            .join(', ');
      return {
        ok: false,
        message: `No encontré en esta tienda un empleado con ${document ? `el documento ${document}` : `el nombre «${name}»`}.${similar ? ` Parecidos: ${similar}. Pregunta cuál es y usa su documento.` : ' Búscalo con list_employees.'}`,
      };
    }
    if (candidates.length > 1) {
      const list = candidates
        .slice(0, 10)
        .map((e) => `${fullName(e)} (documento ${e.document_number})`)
        .join(', ');
      return {
        ok: false,
        message: `Hay varios empleados que coinciden: ${list}. Pregunta cuál es y usa su documento.`,
      };
    }
    return { ok: true, employee: candidates[0], name: fullName(candidates[0]) };
  }

  // ─── create_employee ──────────────────────────────────────────────────
  type EmployeePlan =
    | { ok: false; message: string }
    | { ok: true; dto: CreateEmployeeDto; name: string; changes: ToolPreview['changes'] };

  function employeeValue(field: string, value: unknown): unknown {
    switch (field) {
      case 'contract_type':
        return CONTRACT_LABELS[String(value)] ?? value;
      case 'salary_type':
        return SALARY_TYPE_LABELS[String(value)] ?? value;
      case 'payment_frequency':
        return EMPLOYEE_FREQUENCY_LABELS[String(value)] ?? value;
      case 'cost_center':
        return COST_CENTER_LABELS[String(value)] ?? value;
      case 'gender':
        return GENDER_LABELS[String(value)] ?? value;
      case 'base_salary':
        return money(value);
      case 'bank_account_number':
        return maskAccount(value);
      default:
        return value;
    }
  }

  async function planEmployee(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<EmployeePlan> {
    const noStore = storeContextError(context);
    if (noStore) return { ok: false, message: noStore };
    const plain: Record<string, unknown> = {};
    for (const field of EMPLOYEE_FIELDS) {
      const value = typeof args[field] === 'string' ? cleanString(args[field]) : args[field];
      if (value !== undefined && value !== null) plain[field] = value;
    }
    const required = ['first_name', 'last_name', 'document_type', 'document_number', 'hire_date', 'contract_type', 'base_salary'];
    const missing = required.filter((f) => plain[f] === undefined);
    if (missing.length) {
      return {
        ok: false,
        message: `Faltan datos para crear el empleado: ${missing.map((f) => EMPLOYEE_FIELD_LABELS[f]).join(', ')}.`,
      };
    }
    if (plain.contract_type === 'fixed_term' && plain.contract_end_date === undefined) {
      return {
        ok: false,
        message: 'Un contrato a término fijo necesita la fecha de fin del contrato.',
      };
    }
    const validated = toValidatedDto(CreateEmployeeDto, plain);
    if (!validated.ok) return validated;

    // Mismo criterio de documento que `createOrAssociate` (toda la
    // organización): si ya existe, el alta actualizaría o asociaría en vez de
    // crear. Desde Vex solo se crean empleados nuevos.
    const existing = await deps.employeesService.findByDocument(
      String(plain.document_type),
      String(plain.document_number),
    );
    if (existing) {
      return {
        ok: false,
        message: existing.in_current_store
          ? `${existing.full_name} ya está registrado en esta tienda con el documento ${plain.document_type} ${plain.document_number}. Si hay que cambiar algo, se edita desde Nómina > Empleados.`
          : `${existing.full_name} ya es empleado de otra tienda de tu empresa con el documento ${plain.document_type} ${plain.document_number}. Vincularlo a esta tienda se hace desde Nómina > Empleados, donde se confirma si aplica.`,
      };
    }

    const changes = EMPLOYEE_FIELDS.filter((f) => plain[f] !== undefined).map((field) => ({
      field,
      label: EMPLOYEE_FIELD_LABELS[field],
      from: null,
      to: employeeValue(field, plain[field]),
    }));
    return {
      ok: true,
      dto: validated.dto,
      name: `${plain.first_name} ${plain.last_name}`,
      changes,
    };
  }

  // ─── update_employee_fiscal_profile ───────────────────────────────────
  type FiscalProfilePlan =
    | { ok: false; message: string }
    | {
        ok: true;
        employee: any;
        name: string;
        dto: EmployeeFiscalProfileDto;
        changes: ToolPreview['changes'];
      };

  function profileValue(field: string, value: unknown): unknown {
    if (value === null || value === undefined) return '(vacío)';
    if (field === 'retention_procedure') return PROCEDURE_LABELS[String(value)] ?? value;
    if (field === 'fixed_retention_rate') return `${Number(value)} %`;
    if (field.endsWith('_monthly')) return money(value);
    return value;
  }

  async function planFiscalProfile(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<FiscalProfilePlan> {
    const noStore = storeContextError(context);
    if (noStore) return { ok: false, message: noStore };
    const patch: Record<string, unknown> = {};
    for (const field of FISCAL_PROFILE_FIELDS) {
      if (args[field] !== undefined) patch[field] = args[field];
    }
    if (!Object.keys(patch).length) {
      return {
        ok: false,
        message: `Indica qué cambiar del perfil de retención: ${Object.values(FISCAL_PROFILE_LABELS).join(', ')}.`,
      };
    }
    const resolved = await resolveEmployee(args);
    if (!resolved.ok) return resolved;

    const current: Record<string, unknown> =
      (await deps.employeeFiscalProfileService.findCurrent(resolved.employee.id)) ??
      EMPTY_FISCAL_PROFILE;
    const merged: Record<string, unknown> = {};
    for (const field of FISCAL_PROFILE_FIELDS) {
      const value = field in patch ? patch[field] : current[field];
      if (value !== null && value !== undefined) merged[field] = value;
    }
    if (merged.retention_procedure === 'proc2' && merged.fixed_retention_rate === undefined) {
      return {
        ok: false,
        message: 'El procedimiento 2 necesita el porcentaje fijo de retención (0 a 100).',
      };
    }
    const validated = toValidatedDto(EmployeeFiscalProfileDto, merged);
    if (!validated.ok) return validated;

    const changes = FISCAL_PROFILE_FIELDS.filter(
      (field) => field in patch && String(current[field] ?? '') !== String(merged[field] ?? ''),
    ).map((field) => ({
      field,
      label: FISCAL_PROFILE_LABELS[field],
      from: profileValue(field, current[field]),
      to: profileValue(field, merged[field]),
    }));
    if (!changes.length) {
      return {
        ok: false,
        message: `El perfil de retención de ${resolved.name} ya tiene esos valores; no hay nada que cambiar.`,
      };
    }
    return {
      ok: true,
      employee: resolved.employee,
      name: resolved.name,
      dto: validated.dto,
      changes,
    };
  }

  // ─── create_payroll_run ───────────────────────────────────────────────
  type RunPlan =
    | { ok: false; message: string }
    | {
        ok: true;
        dto: CreatePayrollRunDto;
        projection: PayrollPeriodPreview;
        overlapping: string[];
        /** The year has no legal figures loaded, or they are below the decree. */
        legal_values_notice: string | null;
        label: string;
      };

  async function planRun(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<RunPlan> {
    const noStore = storeContextError(context);
    if (noStore) return { ok: false, message: noStore };
    const period_start = cleanString(args.period_start);
    const period_end = cleanString(args.period_end);
    const payment_date = cleanString(args.payment_date);
    for (const [label, value] of [
      ['inicio del periodo', period_start],
      ['fin del periodo', period_end],
    ] as const) {
      if (!value || !ISO_DAY.test(value)) {
        return { ok: false, message: `Indica la fecha de ${label} como AAAA-MM-DD.` };
      }
    }
    if (payment_date && !ISO_DAY.test(payment_date)) {
      return { ok: false, message: 'La fecha de pago va como AAAA-MM-DD.' };
    }
    // Solo los campos de la pantalla: la tienda de la nómina es la del
    // contexto (`PayrollRunsService.create`), nunca un `store_id` del modelo.
    const validated = toValidatedDto(CreatePayrollRunDto, {
      frequency: args.frequency,
      period_start,
      period_end,
      ...(payment_date ? { payment_date } : {}),
    });
    if (!validated.ok) return validated;
    if (period_start! > period_end!) {
      return { ok: false, message: 'El inicio del periodo es posterior a su fin.' };
    }

    const start = new Date(period_start!);
    const end = new Date(period_end!);
    const accounting_entity_id = await deps.fiscalScopeService.findFiscalAccountingEntityId({
      organization_id: context.organization_id!,
      store_id: context.store_id!,
    });
    // Mismas reglas del año que usa «Calcular» (`PayrollFlowService.calculate`).
    const rules = await deps.payrollRulesService.getRulesForYear(
      start.getUTCFullYear(),
      context.store_id,
    );
    let projection: PayrollPeriodPreview;
    try {
      projection = await deps.payrollCalculationService.previewForPeriod({
        period_start: start,
        period_end: end,
        store_id: context.store_id!,
        accounting_entity_id: accounting_entity_id ?? null,
        rules,
      });
    } catch (error) {
      const code = (error as { errorCode?: string })?.errorCode;
      return {
        ok: false,
        message:
          code === 'PAYROLL_CALC_001'
            ? `No hay empleados activos en esta tienda con ingreso hasta el ${period_end}: no hay a quién liquidar en ese periodo. Revisa los empleados con list_employees o créalos con create_employee.`
            : `No pude calcular la vista previa: ${toolErrorMessage(error)}`,
      };
    }

    // Nóminas de la tienda que ya cubren parte del periodo (solo aviso: la
    // aprobación ya rechaza a un empleado en dos nóminas del mismo periodo).
    const existing: any = await deps.payrollRunsService.findAll({
      page: 1,
      limit: 100,
      sort_by: 'period_start',
      sort_order: 'desc',
    } as any);
    const overlapping = (existing?.data ?? [])
      .filter(
        (run: any) =>
          run.status !== 'cancelled' &&
          (isoDay(run.period_start) ?? '') <= period_end! &&
          (isoDay(run.period_end) ?? '') >= period_start!,
      )
      .map(
        (run: any) =>
          `${run.payroll_number} (${isoDay(run.period_start)} al ${isoDay(run.period_end)}, ${PAYROLL_STATUS_LABELS[run.status]?.toLowerCase() ?? run.status})`,
      );

    const frequency = RUN_FREQUENCY_LABELS[String(args.frequency)] ?? String(args.frequency);
    return {
      ok: true,
      dto: validated.dto,
      projection,
      overlapping,
      legal_values_notice: describeLegalValuesGap(start.getUTCFullYear(), rules),
      label: `Nómina ${frequency.toLowerCase()} del ${period_start} al ${period_end}`,
    };
  }

  function runPreviewChanges(plan: Extract<RunPlan, { ok: true }>): ToolPreview['changes'] {
    const { projection } = plan;
    const byEmployee = new Map(projection.calculations.map((c) => [c.employee_id, c]));
    const rows: ToolPreview['changes'] = projection.employees
      .slice(0, PREVIEW_EMPLOYEE_ROWS)
      .map((employee, index) => {
        const calc = byEmployee.get(employee.id);
        return {
          field: `empleado_${index + 1}`,
          label: `${fullName(employee) || employee.employee_code} · documento ${employee.document_number ?? '(sin documento)'}`,
          from: null,
          to: calc
            ? `Devengado ${money(calc.total_earnings)} · Deducciones ${money(calc.total_deductions)} · Neto ${money(calc.net_pay)}`
            : '(sin cálculo)',
        };
      });
    if (projection.employees.length > PREVIEW_EMPLOYEE_ROWS) {
      rows.push({
        field: 'empleados_restantes',
        label: 'Más empleados',
        from: null,
        to: `${projection.employees.length - PREVIEW_EMPLOYEE_ROWS} más, incluidos en los totales`,
      });
    }
    return [
      { field: 'estado', label: 'Estado', from: null, to: 'Borrador' },
      { field: 'empleados', label: 'Empleados', from: null, to: projection.employees.length },
      { field: 'dias', label: 'Días del periodo', from: null, to: projection.worked_days },
      ...rows,
      { field: 'total_devengado', label: 'Total devengado', from: null, to: money(projection.totals.total_earnings) },
      { field: 'total_deducciones', label: 'Total deducciones', from: null, to: money(projection.totals.total_deductions) },
      { field: 'total_aportes_empleador', label: 'Aportes y costos del empleador', from: null, to: money(projection.totals.total_employer_costs) },
      { field: 'total_neto', label: 'Neto a pagar', from: null, to: money(projection.totals.total_net_pay) },
    ];
  }

  // ─── update_payroll_settings ──────────────────────────────────────────
  type SettingsPlan =
    | { ok: false; message: string }
    | { ok: true; dto: UpdatePayrollSettingsDto; changes: ToolPreview['changes'] };

  async function organizationManages(context: ToolExecutionContext): Promise<boolean> {
    const scope = await deps.fiscalScopeService.getFiscalScope(context.organization_id!);
    return scope === 'ORGANIZATION';
  }

  const ORG_MANAGED_SETTINGS =
    'En tu empresa la nómina la configura la organización (un solo NIT para todas las tiendas): desde esta tienda solo se consulta. Cámbiala en el panel de la organización.';

  async function planSettings(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<SettingsPlan> {
    const noStore = storeContextError(context);
    if (noStore) return { ok: false, message: noStore };
    if (await organizationManages(context)) return { ok: false, message: ORG_MANAGED_SETTINGS };

    const patchParafiscales =
      args.parafiscales && typeof args.parafiscales === 'object' && !Array.isArray(args.parafiscales)
        ? (args.parafiscales as Record<string, unknown>)
        : {};
    const unknownKeys = Object.keys(patchParafiscales).filter((k) => !PARAFISCAL_KEYS.includes(k));
    if (unknownKeys.length) {
      return {
        ok: false,
        message: `Aportes desconocidos: ${unknownKeys.join(', ')}. Los que se configuran son: ${Object.values(PARAFISCAL_LABELS).join(', ')}.`,
      };
    }
    // Sí o no explícitos: un texto como "false" se volvería `true` al validar.
    const notBoolean = [
      ...(args.withholding_enabled !== undefined && typeof args.withholding_enabled !== 'boolean'
        ? ['Retención en la fuente sobre salarios']
        : []),
      ...Object.entries(patchParafiscales)
        .filter(([, value]) => typeof value !== 'boolean')
        .map(([key]) => PARAFISCAL_LABELS[key]),
    ];
    if (notBoolean.length) {
      return {
        ok: false,
        message: `Indica sí o no (true o false) en: ${notBoolean.join(', ')}.`,
      };
    }
    const pila = args.pila_operator === undefined ? undefined : cleanString(args.pila_operator);
    if (
      args.payment_frequency === undefined &&
      args.withholding_enabled === undefined &&
      !Object.keys(patchParafiscales).length &&
      pila === undefined
    ) {
      return {
        ok: false,
        message: 'Indica qué cambiar: periodicidad de pago, retención en la fuente, aportes o el operador PILA.',
      };
    }

    const current: any = await deps.payrollSettingsService.getSettings('store');
    const next = {
      payment_frequency: args.payment_frequency ?? current.payment_frequency,
      withholding_enabled: args.withholding_enabled ?? current.withholding_enabled,
      parafiscales: { ...current.parafiscales, ...patchParafiscales },
      // El servicio reemplaza el bloque completo: el operador se conserva.
      ...((pila ?? current.pila_operator) ? { pila_operator: pila ?? current.pila_operator } : {}),
    };
    const validated = toValidatedDto(UpdatePayrollSettingsDto, next);
    if (!validated.ok) return validated;

    const yesNo = (v: unknown) => (v ? 'Sí' : 'No');
    const changes: ToolPreview['changes'] = [];
    if (next.payment_frequency !== current.payment_frequency) {
      changes.push({
        field: 'payment_frequency',
        label: 'Periodicidad de pago',
        from: SETTINGS_FREQUENCY_LABELS[current.payment_frequency] ?? current.payment_frequency,
        to: SETTINGS_FREQUENCY_LABELS[next.payment_frequency] ?? next.payment_frequency,
      });
    }
    if (next.withholding_enabled !== current.withholding_enabled) {
      changes.push({
        field: 'withholding_enabled',
        label: 'Retención en la fuente sobre salarios',
        from: yesNo(current.withholding_enabled),
        to: yesNo(next.withholding_enabled),
      });
    }
    for (const key of PARAFISCAL_KEYS) {
      if (next.parafiscales[key] !== current.parafiscales?.[key]) {
        changes.push({
          field: `parafiscales.${key}`,
          label: `Aporte: ${PARAFISCAL_LABELS[key]}`,
          from: yesNo(current.parafiscales?.[key]),
          to: yesNo(next.parafiscales[key]),
        });
      }
    }
    if (pila !== undefined && pila !== current.pila_operator) {
      changes.push({
        field: 'pila_operator',
        label: 'Operador PILA',
        from: current.pila_operator ?? '(sin operador)',
        to: pila,
      });
    }
    if (!changes.length) {
      return { ok: false, message: 'La configuración de nómina ya tiene esos valores; no hay nada que cambiar.' };
    }
    return { ok: true, dto: validated.dto, changes };
  }

  // ─── export_paystub_pdf ───────────────────────────────────────────────
  async function resolveRun(payroll_number: string): Promise<any | null> {
    const result: any = await deps.payrollRunsService.findAll({
      search: payroll_number,
      page: 1,
      limit: 10,
    } as any);
    const match = (result?.data ?? []).find(
      (run: any) => normalize(run.payroll_number) === normalize(payroll_number),
    );
    return match ? deps.payrollRunsService.findOne(match.id) : null;
  }

  return [
    // ─── create_employee (N1, standard) ───────────────────────────────────
    {
      name: 'create_employee',
      version: '1',
      domain: 'payroll',
      description:
        'Crea un empleado en la nómina de esta tienda, igual que «Nuevo empleado» en Nómina > Empleados. Úsala para «agrega a Ana a la nómina». No la uses para buscar empleados (list_employees) ni para cambiar su retención en la fuente (update_employee_fiscal_profile). Requiere nombres, apellidos, tipo y número de documento, fecha de ingreso, contrato y salario base, y fecha de fin si es a término fijo; el documento y el código de empleado no pueden repetirse. Opcionales: cargo, área, pago, seguridad social y banco. Solo crea empleados nuevos, pide confirmación y va solo, nunca en un lote, porque un empleado no se borra (se edita o se retira). Devuelve nombre, código, documento, contrato, salario e ingreso.',
      parameters: {
        type: 'object',
        properties: {
          first_name: { type: 'string', description: 'Nombres.' },
          last_name: { type: 'string', description: 'Apellidos.' },
          document_type: { type: 'string', description: 'Tipo de documento (CC, CE, TI, PA, PEP…).' },
          document_number: { type: 'string', description: 'Número de documento.' },
          employee_code: { type: 'string', description: 'Código del empleado (opcional y sin repetir; si no, se asigna el siguiente).' },
          hire_date: { type: 'string', description: 'Fecha de ingreso AAAA-MM-DD.' },
          contract_type: {
            type: 'string',
            enum: Object.keys(CONTRACT_LABELS),
            description: 'indefinite indefinido, fixed_term fijo, service servicios, apprentice aprendizaje, obra_labor obra o labor.',
          },
          contract_end_date: { type: 'string', description: 'Fin del contrato AAAA-MM-DD (obligatorio a término fijo).' },
          salary_type: {
            type: 'string',
            enum: Object.keys(SALARY_TYPE_LABELS),
            description: 'ordinary ordinario o integral.',
          },
          base_salary: { type: 'number', description: 'Salario base mensual en pesos.' },
          payment_frequency: {
            type: 'string',
            enum: Object.keys(EMPLOYEE_FREQUENCY_LABELS),
            description: 'monthly mensual, biweekly quincenal, weekly semanal.',
          },
          position: { type: 'string', description: 'Cargo.' },
          department: { type: 'string', description: 'Área.' },
          cost_center: {
            type: 'string',
            enum: Object.keys(COST_CENTER_LABELS),
            description: 'operational operativo, administrative administrativo, sales ventas.',
          },
          birth_date: { type: 'string', description: 'AAAA-MM-DD.' },
          gender: {
            type: 'string',
            enum: Object.keys(GENDER_LABELS),
            description: 'male masculino, female femenino, other otro.',
          },
          email: { type: 'string', description: 'Correo del empleado.' },
          phone: { type: 'string', description: 'Teléfono.' },
          health_provider: { type: 'string', description: 'EPS.' },
          pension_fund: { type: 'string', description: 'Fondo de pensiones.' },
          arl_risk_level: { type: 'number', description: 'Nivel de riesgo ARL 1 a 5.' },
          severance_fund: { type: 'string', description: 'Fondo de cesantías.' },
          compensation_fund: { type: 'string', description: 'Caja de compensación.' },
          bank_name: { type: 'string', description: 'Banco.' },
          bank_account_type: { type: 'string', description: 'Tipo de cuenta, como ahorros o corriente.' },
          bank_account_number: { type: 'string', description: 'Número de cuenta.' },
        },
        required: [
          'first_name',
          'last_name',
          'document_type',
          'document_number',
          'hire_date',
          'contract_type',
          'base_salary',
        ],
      },
      requiredPermissions: [PERM_EMPLOYEES_CREATE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args, context): Promise<ToolPreview> => {
        const plan = await planEmployee(args ?? {}, context);
        if (!plan.ok) return previewError('Crear empleado', plan.message);
        return {
          status: 'ok',
          target: `Nuevo empleado «${plan.name}»`,
          label: `Crear el empleado ${plan.name}`,
          changes: plan.changes,
          message:
            'Queda activo en esta tienda y entra en las nóminas cuyo periodo cubra su ingreso. Un empleado no se borra: si algo queda mal, se edita o se retira desde Nómina > Empleados.',
          domain: 'payroll',
        };
      },
      handler: guard(async (args, context) => {
        const plan = await planEmployee(args, context);
        if (!plan.ok) return { error: plan.message };
        const saved: any = await deps.employeesService.create(plan.dto);
        return {
          applied: true,
          action: 'Empleado creado',
          employee: {
            name: fullName(saved) || plan.name,
            employee_code: saved?.employee_code ?? null,
            document: `${saved?.document_type ?? plan.dto.document_type} ${saved?.document_number ?? plan.dto.document_number}`,
            contract: CONTRACT_LABELS[String(saved?.contract_type ?? plan.dto.contract_type)] ?? null,
            base_salary: money(saved?.base_salary ?? plan.dto.base_salary),
            hire_date: isoDay(saved?.hire_date ?? plan.dto.hire_date),
          },
          ...(await readBack(
            () => deps.employeesService.findOne(saved.id) as Promise<any>,
            (fresh) => ({
              nombre: fullName(fresh),
              codigo: fresh.employee_code ?? null,
              documento: `${fresh.document_type} ${fresh.document_number}`,
              estado: fresh.status,
              contrato: CONTRACT_LABELS[String(fresh.contract_type)] ?? null,
              salario_base: money(fresh.base_salary),
              fecha_de_ingreso: isoDay(fresh.hire_date),
            }),
            'get_employee',
          )),
        };
      }),
    },

    // ─── update_employee_fiscal_profile (N1, strict) ─────────────────────
    {
      name: 'update_employee_fiscal_profile',
      version: '1',
      domain: 'payroll',
      description:
        'Cambia el perfil de retención en la fuente de un empleado (Nómina > Empleados > Perfil fiscal). Úsala para «Juan tiene dos dependientes». No la uses para crear empleados (create_employee) ni para la configuración general de nómina (update_payroll_settings). Requiere el documento o nombre completo del empleado, y el porcentaje si usas el procedimiento 2. Cubre dependientes, intereses de vivienda, medicina prepagada, pensión voluntaria y AFC mensuales (art. 387 ET) y el procedimiento (1, tabla del art. 383; 2, porcentaje fijo semestral). Solo cambia lo indicado. Devuelve el perfil como quedó.',
      parameters: {
        type: 'object',
        properties: {
          employee_document: { type: 'string', description: 'Número de documento del empleado.' },
          employee_name: { type: 'string', description: 'Nombre completo, si no hay documento.' },
          dependents_count: { type: 'number', description: 'Número de dependientes.' },
          housing_interest_monthly: { type: 'number', description: 'Intereses de vivienda al mes, en pesos.' },
          prepaid_medicine_monthly: { type: 'number', description: 'Medicina prepagada al mes, en pesos.' },
          voluntary_pension_monthly: { type: 'number', description: 'Pensión voluntaria al mes, en pesos.' },
          afc_monthly: { type: 'number', description: 'Ahorro AFC al mes, en pesos.' },
          retention_procedure: {
            type: 'string',
            enum: ['proc1', 'proc2'],
            description: 'proc1 tabla del art. 383; proc2 porcentaje fijo semestral.',
          },
          fixed_retention_rate: { type: 'number', description: 'Porcentaje fijo 0-100 (procedimiento 2).' },
          rate_semester: { type: 'string', description: 'Semestre del porcentaje fijo: AAAA-1 o AAAA-2.' },
        },
      },
      requiredPermissions: [PERM_EMPLOYEES_UPDATE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      preview: async (args, context): Promise<ToolPreview> => {
        const plan = await planFiscalProfile(args ?? {}, context);
        if (!plan.ok) return previewError('Perfil de retención del empleado', plan.message);
        return {
          status: 'ok',
          target: `Perfil de retención de ${plan.name}`,
          label: `Cambiar el perfil de retención de ${plan.name}`,
          changes: plan.changes,
          message:
            'Afecta la retención en la fuente de las nóminas que se calculen desde ahora; las ya calculadas no cambian.',
          domain: 'payroll',
        };
      },
      handler: guard(async (args, context) => {
        const plan = await planFiscalProfile(args, context);
        if (!plan.ok) return { error: plan.message };
        const saved: any = await deps.employeeFiscalProfileService.upsert(plan.employee.id, plan.dto);
        return {
          applied: true,
          action: 'Perfil de retención actualizado',
          employee: plan.name,
          profile: Object.fromEntries(
            FISCAL_PROFILE_FIELDS.map((field) => [
              FISCAL_PROFILE_LABELS[field],
              profileValue(field, saved?.[field]),
            ]),
          ),
          ...(await readBack(
            () =>
              deps.employeeFiscalProfileService.findCurrent(
                plan.employee.id,
              ) as Promise<any>,
            (fresh) =>
              Object.fromEntries(
                FISCAL_PROFILE_FIELDS.map((field) => [
                  FISCAL_PROFILE_LABELS[field],
                  profileValue(field, fresh[field]),
                ]),
              ),
            'get_employee_fiscal_profile',
          )),
        };
      }),
    },

    // ─── create_payroll_run (N1, standard) ───────────────────────────────
    {
      name: 'create_payroll_run',
      version: '1',
      domain: 'payroll',
      description:
        'Crea la nómina de un periodo en borrador, igual que «Nueva nómina». Úsala para «liquida la quincena». No la uses para calcularla después (calculate_payroll) ni para consultar las que existen (list_payroll_runs). Requiere periodicidad, inicio y fin del periodo, empleados activos con ingreso hasta el fin y los datos fiscales de la tienda. Antes de confirmar muestra empleados y totales (devengado, deducciones, aportes y neto) con el mismo cálculo de «Calcular», sin guardar. Va siempre sola, nunca en un lote, y la nómina única de la organización se crea en su panel. Devuelve el número, estado y periodo.',
      parameters: {
        type: 'object',
        properties: {
          frequency: {
            type: 'string',
            enum: Object.keys(RUN_FREQUENCY_LABELS),
            description: 'monthly mensual, biweekly quincenal, weekly semanal.',
          },
          period_start: { type: 'string', description: 'Inicio del periodo AAAA-MM-DD.' },
          period_end: { type: 'string', description: 'Fin del periodo AAAA-MM-DD.' },
          payment_date: { type: 'string', description: 'Fecha de pago AAAA-MM-DD (opcional).' },
        },
        required: ['frequency', 'period_start', 'period_end'],
      },
      requiredPermissions: [PERM_RUNS_CREATE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args, context): Promise<ToolPreview> => {
        const plan = await planRun(args ?? {}, context);
        if (!plan.ok) return previewError('Crear nómina', plan.message);
        const notes = [
          'Se crea en borrador con estos empleados; al calcularla (calculate_payroll) quedan liquidados con estos valores, salvo novedades o anticipos que cambien antes.',
        ];
        if (plan.overlapping.length) {
          notes.unshift(
            `Ojo: ya hay nóminas de esta tienda que cubren parte del periodo: ${plan.overlapping.join('; ')}. Un empleado no puede quedar aprobado en dos nóminas del mismo periodo.`,
          );
        }
        if (plan.legal_values_notice) notes.unshift(plan.legal_values_notice);
        return {
          status:
            plan.overlapping.length || plan.legal_values_notice ? 'warning' : 'ok',
          target: plan.label,
          label: `Crear la ${plan.label.charAt(0).toLowerCase()}${plan.label.slice(1)}`,
          changes: runPreviewChanges(plan),
          message: notes.join(' '),
          domain: 'payroll',
        };
      },
      handler: guard(async (args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const validated = toValidatedDto(CreatePayrollRunDto, {
          frequency: args.frequency,
          period_start: cleanString(args.period_start),
          period_end: cleanString(args.period_end),
          ...(cleanString(args.payment_date) ? { payment_date: cleanString(args.payment_date) } : {}),
        });
        if (!validated.ok) return { error: validated.message };
        if (String(validated.dto.period_start) > String(validated.dto.period_end)) {
          return { error: 'El inicio del periodo es posterior a su fin.' };
        }
        const run: any = await deps.payrollRunsService.create(validated.dto);
        return {
          applied: true,
          action: 'Nómina creada en borrador',
          payroll_number: run?.payroll_number,
          status: PAYROLL_STATUS_LABELS[run?.status] ?? 'Borrador',
          period: `${isoDay(run?.period_start)} al ${isoDay(run?.period_end)}`,
          ...(await readBack(
            () => deps.payrollRunsService.findOne(run?.id) as Promise<any>,
            (fresh) => ({
              numero: fresh.payroll_number,
              estado: PAYROLL_STATUS_LABELS[fresh.status] ?? fresh.status,
              periodo: `${isoDay(fresh.period_start)} al ${isoDay(fresh.period_end)}`,
            }),
            'list_payroll_runs',
          )),
          next_step:
            'Para liquidarla, ubícala por su número con list_payroll_runs y usa calculate_payroll.',
        };
      }),
    },

    // ─── get_payroll_settings (N0) ───────────────────────────────────────
    {
      name: 'get_payroll_settings',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Muestra cómo está configurada la nómina de la tienda. Úsala para «¿cada cuánto pago nómina?» o «¿qué aportes pago?». No la uses para cambiarla (update_payroll_settings) ni para ver nóminas liquidadas (list_payroll_runs). No tiene requisitos. Devuelve periodicidad de pago, retención en la fuente sobre salarios, aportes (SENA, ICBF, caja de compensación, salud, ARL, pensión), operador PILA, si son los valores por defecto y si la configura la organización.',
      parameters: { type: 'object', properties: {} },
      requiredPermissions: [PERM_SETTINGS_READ],
      handler: guard(async (_args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const settings: any = await deps.payrollSettingsService.getSettings('store');
        const managedByOrg = await organizationManages(context);
        return {
          payment_frequency:
            SETTINGS_FREQUENCY_LABELS[settings.payment_frequency] ?? settings.payment_frequency,
          withholding_enabled: settings.withholding_enabled === true,
          contributions: PARAFISCAL_KEYS.map((key) => ({
            name: PARAFISCAL_LABELS[key],
            paid: settings.parafiscales?.[key] === true,
          })),
          pila_operator: settings.pila_operator ?? null,
          is_default: settings.is_default === true,
          managed_by: managedByOrg ? 'Organización (desde la tienda solo se consulta)' : 'Esta tienda',
        };
      }),
    },

    // ─── update_payroll_settings (N1, strict) ────────────────────────────
    {
      name: 'update_payroll_settings',
      version: '1',
      domain: 'payroll',
      description:
        'Cambia la configuración de nómina de la tienda. Úsala para «pasa la nómina a quincenal» o «ya no pago SENA». No la uses para consultarla (get_payroll_settings) ni para el perfil de retención de un empleado (update_employee_fiscal_profile). Requiere que la nómina no la configure la organización, porque en ese caso la tienda solo consulta. Cambia periodicidad (MENSUAL, QUINCENAL, SEMANAL), retención, aportes (sena, icbf, caja_compensacion, eps, arl, pension en sí o no) y operador PILA; el resto se conserva. Devuelve la configuración como quedó.',
      parameters: {
        type: 'object',
        properties: {
          payment_frequency: {
            type: 'string',
            enum: Object.keys(SETTINGS_FREQUENCY_LABELS),
            description: 'Periodicidad de pago.',
          },
          withholding_enabled: { type: 'boolean', description: 'Si la tienda retiene en la fuente sobre salarios.' },
          parafiscales: {
            type: 'object',
            description: 'Solo los aportes a cambiar, p. ej. { "sena": false }.',
            properties: Object.fromEntries(PARAFISCAL_KEYS.map((k) => [k, { type: 'boolean' }])),
          },
          pila_operator: { type: 'string', description: 'Nombre del operador PILA.' },
        },
      },
      requiredPermissions: [PERM_SETTINGS_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      preview: async (args, context): Promise<ToolPreview> => {
        const plan = await planSettings(args ?? {}, context);
        if (!plan.ok) return previewError('Configuración de nómina', plan.message);
        return {
          status: 'ok',
          target: 'Configuración de nómina de la tienda',
          label: 'Cambiar la configuración de nómina',
          changes: plan.changes,
          message:
            'Aplica a las nóminas que se calculen desde ahora; las ya calculadas, aprobadas o pagadas no cambian.',
          domain: 'payroll',
        };
      },
      handler: guard(async (args, context) => {
        const plan = await planSettings(args, context);
        if (!plan.ok) return { error: plan.message };
        const saved: any = await deps.payrollSettingsService.updateSettings('store', plan.dto);
        return {
          applied: true,
          action: 'Configuración de nómina actualizada',
          payment_frequency:
            SETTINGS_FREQUENCY_LABELS[saved?.payment_frequency] ?? saved?.payment_frequency,
          withholding_enabled: saved?.withholding_enabled === true,
          contributions: PARAFISCAL_KEYS.map((key) => ({
            name: PARAFISCAL_LABELS[key],
            paid: saved?.parafiscales?.[key] === true,
          })),
          pila_operator: saved?.pila_operator ?? null,
          ...(await readBack(
            () =>
              deps.payrollSettingsService.getSettings('store') as Promise<any>,
            (fresh) => ({
              frecuencia:
                SETTINGS_FREQUENCY_LABELS[fresh.payment_frequency] ??
                fresh.payment_frequency,
              retencion_activa: fresh.withholding_enabled === true,
              aportes: PARAFISCAL_KEYS.map((key) => ({
                nombre: PARAFISCAL_LABELS[key],
                se_paga: fresh.parafiscales?.[key] === true,
              })),
              operador_pila: fresh.pila_operator ?? null,
            }),
            'get_payroll_settings',
          )),
        };
      }),
    },

    // ─── export_payroll_report (N0, exportación) ─────────────────────────
    {
      name: 'export_payroll_report',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Descarga un reporte de nómina en Excel o PDF, el mismo archivo de Reportes > Nómina, sin confirmación. Úsala para «pásame la nómina del mes en Excel». No la uses para el desprendible de una persona (export_paystub_pdf) ni para otros reportes (export_report). No tiene requisitos. Reportes: summary (resumen por nómina), by-employee (por empleado) o provisions (provisiones), filtrados por el fin del periodo y con las mismas columnas y totales que la pantalla. Devuelve el archivo para mostrar, las filas y los totales.',
      parameters: {
        type: 'object',
        properties: {
          report: {
            type: 'string',
            enum: REPORT_KINDS,
            description: 'summary resumen, by-employee por empleado, provisions provisiones.',
          },
          format: { type: 'string', enum: ['xlsx', 'pdf'], description: 'Por defecto xlsx.' },
          date_from: { type: 'string', description: 'AAAA-MM-DD (opcional).' },
          date_to: { type: 'string', description: 'AAAA-MM-DD (opcional).' },
        },
        required: ['report'],
      },
      requiredPermissions: [PERM_REPORTS_READ],
      handler: guard(async (args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const kind = args.report as PayrollReportKind;
        if (!REPORT_KINDS.includes(kind)) {
          return { error: 'Elige el reporte: summary (resumen), by-employee (por empleado) o provisions (provisiones).' };
        }
        const format: 'xlsx' | 'pdf' = args.format === 'pdf' ? 'pdf' : 'xlsx';
        const date_from = cleanString(args.date_from);
        const date_to = cleanString(args.date_to);
        for (const value of [date_from, date_to]) {
          if (value && !ISO_DAY.test(value)) return { error: 'Las fechas van como AAAA-MM-DD.' };
        }
        const file = await deps.payrollReportsExport.export(kind, format, { date_from, date_to });
        const uploaded = await uploadFile(file.buffer, file.filename, format, context);
        const definition = PAYROLL_REPORTS[kind];
        const totals = Object.fromEntries(
          definition.columns
            .filter((column) => typeof file.totals?.[column.key] === 'number')
            .map((column) => [
              column.header,
              column.type === 'currency'
                ? money(file.totals![column.key])
                : file.totals![column.key],
            ]),
        );
        return {
          report: definition.title,
          format: format === 'pdf' ? 'PDF' : 'Excel',
          ...uploaded,
          rows: file.row_count ?? null,
          totals,
          expires_in_minutes: LINK_TTL_SECONDS / 60,
          note: DELIVERY_NOTE,
        };
      }),
    },

    // ─── export_paystub_pdf (N0, exportación) ────────────────────────────
    {
      name: 'export_paystub_pdf',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Descarga en PDF el desprendible de pago (colilla) de un empleado, sin confirmación. Úsala para «dame la colilla de Ana». No la uses para el reporte de toda la nómina (export_payroll_report) ni para ver sus liquidaciones en pantalla (get_payroll_run). Requiere el número de la nómina ya calculada (como NOM-2026-0003, lo da list_payroll_runs) y el documento o nombre del empleado. Devuelve el archivo para mostrar, el número de nómina, el empleado y su neto.',
      parameters: {
        type: 'object',
        properties: {
          payroll_number: { type: 'string', description: 'Número de la nómina, como NOM-2026-0003.' },
          employee_document: { type: 'string', description: 'Número de documento del empleado.' },
          employee_name: { type: 'string', description: 'Nombre completo, si no hay documento.' },
        },
        required: ['payroll_number'],
      },
      requiredPermissions: [PERM_PAYSTUB_READ],
      handler: guard(async (args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const payroll_number = cleanString(args.payroll_number);
        if (!payroll_number) return { error: 'Indica el número de la nómina (p. ej. NOM-2026-0003).' };
        const document = cleanString(args.employee_document);
        const name = cleanString(args.employee_name);
        if (!document && !name) return { error: 'Indica el documento o el nombre del empleado.' };

        const run: any = await resolveRun(payroll_number);
        if (!run) return { error: `No encontré la nómina ${payroll_number} en esta tienda. Búscala con list_payroll_runs.` };
        const items: any[] = run.payroll_items ?? [];
        if (!items.length) {
          return {
            error: `La nómina ${run.payroll_number} está ${PAYROLL_STATUS_LABELS[run.status]?.toLowerCase() ?? run.status} y aún no tiene empleados liquidados: calcúlala primero con calculate_payroll.`,
          };
        }
        const matches = items.filter((item) =>
          document
            ? String(item.employee?.document_number ?? '').trim() === document
            : normalize(fullName(item.employee)) === normalize(name),
        );
        if (matches.length !== 1) {
          const list = items
            .slice(0, 15)
            .map((item) => `${fullName(item.employee)} (documento ${item.employee?.document_number})`)
            .join(', ');
          return {
            error: matches.length
              ? `Varios empleados coinciden en la nómina ${run.payroll_number}: usa el documento.`
              : `Ese empleado no está en la nómina ${run.payroll_number}. Están: ${list}.`,
          };
        }
        const item = matches[0];
        const pdf = await deps.paystubService.getPaystubPdf(item.id);
        const uploaded = await uploadFile(pdf.buffer, pdf.filename, 'pdf', context);
        return {
          document: 'Desprendible de pago',
          payroll_number: run.payroll_number,
          employee: fullName(item.employee),
          net_pay: money(item.net_pay),
          ...uploaded,
          expires_in_minutes: LINK_TTL_SECONDS / 60,
          note: DELIVERY_NOTE,
        };
      }),
    },
  ];
}
