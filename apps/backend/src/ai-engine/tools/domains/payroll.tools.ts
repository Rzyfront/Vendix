import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { toolErrorMessage } from '../tool-error-guide';
import { pageInfo, pageParameters, pageRows } from '../tool-page';
import { cautionSummary, readBack } from './read-back';
import {
  ADVANCE_STATUS_LABELS,
  NOVELTY_STATUS_LABELS,
  PAYROLL_STATUS_LABELS,
  statusLabel,
} from './status-labels';
import { EmissionPlanGate, emissionLockPreview } from './emission-lock';
import { PayrollRunsService } from '../../../domains/store/payroll/payroll-runs/payroll-runs.service';
import { PayrollFlowService } from '../../../domains/store/payroll/payroll-runs/payroll-flow.service';
import { PilaReportService } from '../../../domains/store/payroll/pila/pila-report.service';
import { EmployeesService } from '../../../domains/store/payroll/employees/employees.service';
import { EmployeeFiscalProfileService } from '../../../domains/store/payroll/employees/employee-fiscal-profile.service';
import { NoveltiesService } from '../../../domains/store/payroll/novelties/novelties.service';
import { AdvancesService } from '../../../domains/store/payroll/advances/advances.service';
import { SettlementsService } from '../../../domains/store/payroll/settlements/settlements.service';
import { SettlementFlowService } from '../../../domains/store/payroll/settlements/settlement-flow.service';
import { PayrollBankExportService } from '../../../domains/store/payroll/bank-export/payroll-bank-export.service';
import { QueryPayrollRunDto } from '../../../domains/store/payroll/payroll-runs/dto/query-payroll-run.dto';
import { QueryPilaReportDto } from '../../../domains/store/payroll/pila/dto/query-pila-report.dto';
import { QueryPilaSubmissionsDto } from '../../../domains/store/payroll/pila/dto/query-pila-submissions.dto';
import { QueryEmployeeDto } from '../../../domains/store/payroll/employees/dto/query-employee.dto';
import {
  CreateNoveltyDto,
  NOVELTY_TYPES,
} from '../../../domains/store/payroll/novelties/dto/create-novelty.dto';
import { QueryNoveltyDto } from '../../../domains/store/payroll/novelties/dto/query-novelty.dto';
import { QueryAdvanceDto } from '../../../domains/store/payroll/advances/dto/query-advance.dto';
import { DecideAdvanceDto } from '../../../domains/store/payroll/advances/dto/approve-advance.dto';
import { CreateSettlementDto } from '../../../domains/store/payroll/settlements/dto/create-settlement.dto';
import { ApproveSettlementDto } from '../../../domains/store/payroll/settlements/dto/approve-settlement.dto';

export interface PayrollToolDeps {
  payrollRunsService: PayrollRunsService;
  payrollFlowService: PayrollFlowService;
  pilaReportService: PilaReportService;
  employeesService: EmployeesService;
  employeeFiscalProfileService: EmployeeFiscalProfileService;
  noveltiesService: NoveltiesService;
  advancesService: AdvancesService;
  settlementsService: SettlementsService;
  settlementFlowService: SettlementFlowService;
  payrollBankExportService: PayrollBankExportService;
  /**
   * FV0 · TV0.5: plan lock run first in the payroll transmission preview.
   * Optional; the flow service still enforces it at apply time.
   */
  planEmissionGate?: EmissionPlanGate;
}

// ─────────────────────────────────────────────────────────────────────────────
// Doctrina de lectura F-50.. (misma que `withholding.tools.ts`: los handlers NO
// lanzan, devuelven `{error, next_step}` en español; cero acceso directo a la
// base de datos aquí — toda lectura va al service dueño del scope tenant).
//
// Permisos verificados en código (paso 7, sin inventar):
// - `store:payroll:runs:read` existe en `permissions-roles.seed.ts` (path
//   `/api/store/payroll/runs`) y es el `@Permissions` de `PilaReportController`.
//   OJO: `PayrollRunsController` NO declara `@Permissions` hoy (gap heredado);
//   las tools lo exigen igual porque leen el mismo agregado.
// ─────────────────────────────────────────────────────────────────────────────

const PAYROLL_RUNS_READ = 'store:payroll:runs:read';
// `store:payroll:runs:manage` existe en `permissions-roles.seed.ts` (path
// `/api/store/payroll/runs`) aunque `PayrollRunsController` no lo declare
// (gap heredado): los writes de runs lo exigen igual.
const PAYROLL_RUNS_MANAGE = 'store:payroll:runs:manage';
// Verificados en los controllers (paso 12, sin inventar):
// - employees: `EmployeesController` (`:id/fiscal-profile` → read).
// - novelties: `NoveltiesController` (GET → read, POST → create).
// - advances: `AdvancesController` (approve/reject → approve, cancel → manage).
// - settlements: `SettlementsController` (POST → create, approve/pay → manage).
const EMPLOYEES_READ = 'store:payroll:employees:read';
const NOVELTIES_READ = 'store:payroll:novelties:read';
const NOVELTIES_CREATE = 'store:payroll:novelties:create';
const ADVANCES_READ = 'store:payroll:advances:read';
const ADVANCES_APPROVE = 'store:payroll:advances:approve';
const ADVANCES_MANAGE = 'store:payroll:advances:manage';
const SETTLEMENTS_CREATE = 'store:payroll:settlements:create';
const SETTLEMENTS_MANAGE = 'store:payroll:settlements:manage';

/**
 * Espejo literal de `IRREVERSIBLE_DOMAINS['payroll']`
 * (`capability-registry.service.ts`, verificado en el paso 12): se copia y
 * no se importa para no arrastrar el grafo del bridge a esta familia; la
 * spec pinnea la igualdad para que no diverjan en silencio.
 */
const PAYROLL_IRREVERSIBLE_PHRASE =
  'Una liquidación de nómina genera obligaciones laborales y aportes de terceros que no se revierten solos.';

const PILA_LAYOUT_WARNING =
  'El layout del archivo plano PILA (Res. 2388/2016) aún no está validado contra un operador certificado (SOI / Aportes en Línea): valida el archivo con el operador antes de usarlo en producción.';

/** Textos del validador bancario, que los entrega en inglés. */
const BANK_DATA_ERRORS_ES: Record<string, string> = {
  'Missing bank account number': 'falta el número de cuenta',
  'Missing bank account type': 'falta el tipo de cuenta',
  'Missing bank name': 'falta el banco',
  'Invalid net pay amount': 'el neto a pagar no es mayor que cero',
};

type PayrollRunListItem = Awaited<
  ReturnType<PayrollRunsService['findAll']>
>['data'][number];
type PayrollRunDetail = Awaited<ReturnType<PayrollRunsService['findOne']>>;
type PayrollRunItem = PayrollRunDetail['payroll_items'][number];

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function toIsoDate(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

/**
 * Valida un DTO ya construido como lo haría el `ValidationPipe` global del
 * HTTP (`whitelist` + `forbidNonWhitelisted`): las tools llaman a los
 * servicios directo, sin pasar por el pipe.
 */
function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

/** Traduce una excepción del dominio a texto que el modelo pueda narrar. */
function describeReadError(error: unknown): string {
  return toolErrorMessage(error);
}

/** Respuesta de fallo de un handler de lectura. Nunca se lanza. */
function readToolError(message: string, nextStep?: string): string {
  return JSON.stringify({
    error: message,
    ...(nextStep && { next_step: nextStep }),
  });
}

function projectRunTotals(run: {
  total_earnings: unknown;
  total_deductions: unknown;
  total_employer_costs: unknown;
  total_net_pay: unknown;
}) {
  return {
    total_earnings: toNumberOrNull(run.total_earnings),
    total_deductions: toNumberOrNull(run.total_deductions),
    total_employer_costs: toNumberOrNull(run.total_employer_costs),
    total_net_pay: toNumberOrNull(run.total_net_pay),
  };
}

function projectRunListItem(run: PayrollRunListItem) {
  return {
    id: run.id,
    payroll_number: run.payroll_number,
    status: run.status,
    frequency: run.frequency,
    period_start: toIsoDate(run.period_start),
    period_end: toIsoDate(run.period_end),
    payment_date: toIsoDate(run.payment_date),
    dian_status: run.dian_status,
    cune: run.cune,
    totals: projectRunTotals(run),
    store: run.store?.name ?? null,
  };
}

function projectRunItem(item: PayrollRunItem) {
  const employee = item.employee;
  return {
    employee_id: item.employee_id,
    employee_name: employee
      ? `${employee.first_name ?? ''} ${employee.last_name ?? ''}`.trim() ||
        employee.employee_code
      : null,
    document_number: employee?.document_number ?? null,
    base_salary: toNumberOrNull(item.base_salary),
    total_earnings: toNumberOrNull(item.total_earnings),
    total_deductions: toNumberOrNull(item.total_deductions),
    net_pay: toNumberOrNull(item.net_pay),
    dian_status: item.dian_status,
  };
}

/** Los writes devuelven la misma forma `{error, next_step}` que los reads. */
function writeToolError(message: string, nextStep?: string): string {
  return readToolError(message, nextStep);
}

/** Sujeto humano para previews: nombre del empleado, nunca solo el id. */
function employeeDisplayName(employee: {
  first_name?: unknown;
  last_name?: unknown;
  employee_code?: unknown;
  id?: unknown;
}): string {
  const fullName =
    `${employee.first_name ?? ''} ${employee.last_name ?? ''}`.trim();
  if (fullName) return fullName;
  if (employee.employee_code) return String(employee.employee_code);
  return `empleado #${String(employee.id ?? '?')}`;
}

function toDateOnly(value: unknown): string | null {
  const iso = toIsoDate(value);
  return iso ? iso.slice(0, 10) : null;
}

function formatPeriod(start: unknown, end: unknown): string {
  return `${toDateOnly(start) ?? '?'} al ${toDateOnly(end) ?? '?'}`;
}

function runSubject(run: {
  payroll_number?: unknown;
  period_start?: unknown;
  period_end?: unknown;
}): string {
  return `Nómina ${run.payroll_number ?? '?'} · período ${formatPeriod(run.period_start, run.period_end)}`;
}

type EmployeeRow = Awaited<ReturnType<EmployeesService['findOne']>>;

function projectEmployeeListItem(employee: EmployeeRow) {
  const stores = (employee.employee_stores ?? []).map((link: any) => ({
    store_id: link.store_id,
    store_name: link.store?.name ?? null,
    is_primary: link.is_primary ?? null,
  }));
  return {
    id: employee.id,
    employee_code: employee.employee_code,
    name: employeeDisplayName(employee),
    document_number: (employee as any).document_number ?? null,
    status: (employee as any).status ?? null,
    contract_type: (employee as any).contract_type ?? null,
    position: (employee as any).position ?? null,
    department: (employee as any).department ?? null,
    base_salary: toNumberOrNull((employee as any).base_salary),
    hire_date: toDateOnly((employee as any).hire_date),
    stores,
  };
}

function projectEmployeeDetail(employee: EmployeeRow, detail: boolean) {
  return {
    ...projectEmployeeListItem(employee),
    document_type: (employee as any).document_type ?? null,
    salary_type: (employee as any).salary_type ?? null,
    contract_end_date: toDateOnly((employee as any).contract_end_date),
    termination_date: toDateOnly((employee as any).termination_date),
    termination_reason: (employee as any).termination_reason ?? null,
    cost_center: (employee as any).cost_center ?? null,
    ...(detail
      ? {
          email: (employee as any).email ?? null,
          phone: (employee as any).phone ?? null,
          bank_name: (employee as any).bank_name ?? null,
          bank_account_type: (employee as any).bank_account_type ?? null,
          bank_account_number: (employee as any).bank_account_number ?? null,
        }
      : {
          disponible_con_detail: 'correo, teléfono y cuenta bancaria',
        }),
  };
}

type NoveltyRow = Awaited<ReturnType<NoveltiesService['findOne']>>;

function projectNovelty(novelty: NoveltyRow) {
  return {
    id: novelty.id,
    employee_id: novelty.employee_id,
    employee_name: novelty.employee
      ? employeeDisplayName(novelty.employee)
      : null,
    novelty_type: novelty.novelty_type,
    status: novelty.status,
    date_start: toDateOnly(novelty.date_start),
    date_end: toDateOnly(novelty.date_end),
    hours: toNumberOrNull(novelty.hours),
    days: toNumberOrNull(novelty.days),
    percentage: toNumberOrNull(novelty.percentage),
    amount: toNumberOrNull(novelty.amount),
    notes: novelty.notes ?? null,
    payroll_run_id: (novelty as any).payroll_run_id ?? null,
    created_at: toIsoDate((novelty as any).created_at),
  };
}

type AdvanceRow = Awaited<ReturnType<AdvancesService['findOne']>>;

/** QUI-1399: de dónde sale el dinero de un anticipo, en palabras. */
const ADVANCE_MONEY_LABELS = {
  cash: 'Caja',
  bank: 'Banco',
  other: 'Otro medio',
} as const;

const ADVANCE_MONEY_MISSING = 'Falta de dónde sale el dinero.';
const ADVANCE_MONEY_HINT =
  'Pregunta si sale de la caja (cash), del banco (bank) o de otro medio (other) y envíalo en payment_source.';

const advanceMoneyArgs = (args: Record<string, any>) => ({
  ...(args.payment_source !== undefined && {
    payment_source: args.payment_source,
  }),
  ...(args.bank_account_id !== undefined && {
    bank_account_id: args.bank_account_id,
  }),
});

/**
 * La cuenta de la que saldría el anticipo, con su nombre. `missing`: la tienda
 * tiene cuentas y falta elegir una suya (el servidor lo rechazaría después de
 * aprobar). Sin cuentas no hay nada que nombrar.
 */
async function advanceBankAccount(
  advances: Pick<AdvancesService, 'paymentSources'>,
  bank_account_id: number | undefined,
): Promise<{ label?: string; missing?: string }> {
  const { bank_accounts } = await advances.paymentSources();
  const name = (account: (typeof bank_accounts)[number]) =>
    [
      account.name,
      account.bank_name,
      account.last4 && `termina en ${account.last4}`,
    ]
      .filter(Boolean)
      .join(' · ');
  const chosen = bank_accounts.find(({ id }) => id === bank_account_id);
  if (chosen) return { label: name(chosen) };
  if (!bank_accounts.length && !bank_account_id) return {};
  return {
    missing: bank_accounts.length
      ? `Falta la cuenta de la que sale el dinero. Pregunta cuál es y envíala en bank_account_id: ${bank_accounts
          .map((account) => `${account.id} = ${name(account)}`)
          .join('; ')}.`
      : 'Esa cuenta bancaria no es de esta tienda y la tienda no tiene cuentas registradas: propón el anticipo sin bank_account_id.',
  };
}

function projectAdvance(advance: AdvanceRow) {
  return {
    id: advance.id,
    employee_id: advance.employee_id,
    employee_name: advance.employee
      ? employeeDisplayName(advance.employee)
      : null,
    status: advance.status,
    amount_requested: toNumberOrNull(advance.amount_requested),
    amount_approved: toNumberOrNull(advance.amount_approved),
    amount_paid: toNumberOrNull(advance.amount_paid),
    amount_pending: toNumberOrNull(advance.amount_pending),
    installments: (advance as any).installments ?? null,
    installment_value: toNumberOrNull((advance as any).installment_value),
    frequency: (advance as any).frequency ?? null,
    advance_date: toDateOnly((advance as any).advance_date),
    approved_at: toIsoDate((advance as any).approved_at),
    notes: (advance as any).notes ?? null,
  };
}

type SettlementRow = Awaited<ReturnType<SettlementsService['findOne']>>;

function projectSettlement(settlement: SettlementRow) {
  const row = settlement as any;
  return {
    id: settlement.id,
    settlement_number: row.settlement_number ?? null,
    status: row.status ?? null,
    ...(row.accounting_warnings?.length && { nota: row.accounting_warnings.join(' ') as string }),
    employee_id: row.employee_id ?? null,
    employee_name: row.employee ? employeeDisplayName(row.employee) : null,
    termination_date: toDateOnly(row.termination_date),
    termination_reason: row.termination_reason ?? null,
    contract_type: row.contract_type ?? null,
    days_worked: row.days_worked ?? null,
    earnings: {
      severance: toNumberOrNull(row.severance),
      severance_interest: toNumberOrNull(row.severance_interest),
      bonus: toNumberOrNull(row.bonus),
      vacation: toNumberOrNull(row.vacation),
      pending_salary: toNumberOrNull(row.pending_salary),
      indemnification: toNumberOrNull(row.indemnification),
    },
    deductions: {
      health: toNumberOrNull(row.health_deduction),
      pension: toNumberOrNull(row.pension_deduction),
      other: toNumberOrNull(row.other_deductions),
      total: toNumberOrNull(row.total_deductions),
    },
    gross_settlement: toNumberOrNull(row.gross_settlement),
    net_settlement: toNumberOrNull(row.net_settlement),
    calculation_steps: row.calculation_detail?.steps ?? [],
    warnings: row.calculation_detail?.warnings ?? [],
    approved_at: toIsoDate(row.approved_at),
    notes: row.notes ?? null,
  };
}

function projectFiscalProfile(profile: Record<string, any>) {
  return {
    employee_id: profile.employee_id ?? null,
    certificate_year: profile.certificate_year ?? null,
    dependents_count: profile.dependents_count ?? null,
    retention_procedure: profile.retention_procedure ?? null,
    fixed_retention_rate: toNumberOrNull(profile.fixed_retention_rate),
    rate_semester: profile.rate_semester ?? null,
    housing_interest_monthly: toNumberOrNull(
      profile.housing_interest_monthly,
    ),
    prepaid_medicine_monthly: toNumberOrNull(
      profile.prepaid_medicine_monthly,
    ),
    voluntary_pension_monthly: toNumberOrNull(
      profile.voluntary_pension_monthly,
    ),
    afc_monthly: toNumberOrNull(profile.afc_monthly),
  };
}

/** One line that fits the card (200 characters): what to do and where. */
const WITHHOLDING_PENDING_SUMMARY =
  'Antes de pagar, revisa el concepto «Salarios y pagos laborales» en Contabilidad → Retenciones y declaraciones → Tipos de retención: falta registrar la retención.';
/** After DIAN accepts it, paying may or may not retry: the full notice says it. */
const WITHHOLDING_ON_DIAN_SUMMARY =
  'La retención de esta nómina no llegó a la declaración: el aviso completo dice qué hacer y si se vuelve a intentar al pagar.';
const WITHHOLDING_PAID_SUMMARY =
  'Pide a tu contador que revise la retención de esta nómina antes de presentar la declaración: no quedó confirmada.';
/** QUI-1419: how `PayrollFlowService` says that the entry waits for a closed month. */
const CLOSED_MONTH_NOTICE = 'está cerrado en Contabilidad';
const CLOSED_MONTH_SUMMARY =
  'El asiento de esta nómina quedó pendiente porque su mes está cerrado en Contabilidad: el aviso completo dice qué hacer.';
const CLOSED_MONTH_AND_WITHHOLDING_SUMMARY =
  'Quedaron pendientes la retención de esta nómina y su asiento, porque su mes está cerrado en Contabilidad: el aviso completo dice qué hacer con cada uno.';

/**
 * QUI-1417: what the operation left undone (the withholding), for the person.
 * The full notice goes in `accounting_warnings`; once paid nothing retries it.
 */
function accountingWarnings(
  source: { accounting_warnings?: string[] },
  summary: string,
) {
  const warnings = source.accounting_warnings ?? [];
  if (warnings.length === 0) return {};
  // QUI-1419: the closed month is another notice; it says nothing about the withholding.
  const closed = warnings.filter((w) => w.includes(CLOSED_MONTH_NOTICE)).length;
  return {
    accounting_warnings: warnings,
    ...cautionSummary(
      closed === 0
        ? summary
        : closed === warnings.length
          ? CLOSED_MONTH_SUMMARY
          : CLOSED_MONTH_AND_WITHHOLDING_SUMMARY,
    ),
  };
}

export function createPayrollTools(deps: PayrollToolDeps): RegisteredTool[] {
  const {
    payrollRunsService,
    payrollFlowService,
    pilaReportService,
    employeesService,
    employeeFiscalProfileService,
    noveltiesService,
    advancesService,
    settlementsService,
    settlementFlowService,
    payrollBankExportService,
  } = deps;

  /**
   * Cadena habilitante de los writes de runs (F-52..F-55): lee la nómina
   * (F-51) y exige el estado previo. La usan `preview` y `handler` por
   * igual porque el preview es proyección, no transacción; la transición
   * real la valida `PayrollFlowService` vía `validateTransition()`.
   */
  const resolveRunGate = async (
    runId: number,
    allowed: string[],
  ): Promise<
    | { ok: true; run: PayrollRunDetail }
    | { ok: false; message: string; next_step: string }
  > => {
    let run: PayrollRunDetail;
    try {
      run = await payrollRunsService.findOne(runId);
    } catch (error) {
      return {
        ok: false,
        message: `No pude leer la nómina #${runId}: ${describeReadError(error)}`,
        next_step: 'Verifica el ID con list_payroll_runs.',
      };
    }
    if (!allowed.includes(run.status)) {
      return {
        ok: false,
        message:
          `La nómina ${run.payroll_number} está en '${run.status}' y esta ` +
          `operación exige '${allowed.join("' o '")}'.`,
        next_step:
          'Consulta el estado actual con get_payroll_run y sigue el flujo draft → calculated → approved → paid.',
      };
    }
    return { ok: true, run };
  };

  /** QUI-1417: what to warn before paying (same flag the run detail shows). */
  const withholdingsCaution = async (
    run: PayrollRunDetail,
  ): Promise<string | null> => {
    try {
      const detail = await payrollFlowService.withTransmission(run);
      return detail.withholdings_pending === true
        ? 'La retención de esta nómina no está en la declaración y al pagar se intenta registrar por última vez, en la declaración de este mes. Si aún no corriges el concepto «Salarios y pagos laborales», hazlo antes en Contabilidad → Retenciones y declaraciones → Tipos de retención; después tendría que sumarla tu contador.'
        : null;
    } catch {
      return 'No pude comprobar si la retención de esta nómina ya está registrada: míralo en el detalle de la nómina antes de pagar.';
    }
  };

  /** Lo que quedó guardado de la nómina, leído de nuevo. */
  const readSavedRun = (runId: number) =>
    readBack(
      () => payrollRunsService.findOne(runId),
      (saved: any) => ({
        numero: saved.payroll_number,
        estado: statusLabel(PAYROLL_STATUS_LABELS, saved.status),
        empleados: (saved.payroll_items ?? []).length,
        totales: projectRunTotals(saved),
        aprobada_el: toIsoDate(saved.approved_at),
        pagada_el: toIsoDate(saved.payment_date),
        cune: saved.cune ?? null,
        estado_dian: saved.dian_status ?? null,
      }),
      'get_payroll_run',
    );

  /** Lo que quedó guardado de la liquidación, sin repetir el paso a paso. */
  const readSavedSettlement = (settlementId: number) =>
    readBack(
      () => settlementsService.findOne(settlementId),
      (saved) => {
        const { calculation_steps, warnings, ...settlement } =
          projectSettlement(saved);
        return {
          ...settlement,
          status: statusLabel(PAYROLL_STATUS_LABELS, settlement.status),
        };
      },
      'Nómina › Liquidaciones',
    );

  return [
    // ─── F-50: list_payroll_runs ─────────────────────────────────────────
    {
      name: 'list_payroll_runs',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Muestra las nóminas de la tienda con estado, período, estado ante la DIAN y totales. Úsala para «cuánto costó la última nómina» o «cuál falta por pagar». No la uses para ver el detalle por empleado (get_payroll_run) ni para la respuesta de la DIAN de una ya enviada (get_payroll_dian_status). No tiene requisitos. Devuelve las nóminas por páginas (10 por defecto) con el total; se calculan con calculate_payroll, se aprueban con approve_payroll y se pagan con pay_payroll.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            description:
              'Filtra por estado: draft, calculated, approved, sent, accepted, rejected, paid, cancelled.',
          },
          frequency: {
            type: 'string',
            description: 'Filtra por frecuencia de la nómina.',
          },
          date_from: {
            type: 'string',
            description: 'Fecha inicial del período (ISO 8601).',
          },
          date_to: {
            type: 'string',
            description: 'Fecha final del período (ISO 8601).',
          },
          search: {
            type: 'string',
            description: 'Busca por número de nómina.',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Registros por página (por defecto 10).',
          },
        },
        required: [],
      },
      requiredPermissions: [PAYROLL_RUNS_READ],
      handler: async (args) => {
        const validated = toValidatedDto(QueryPayrollRunDto, {
          ...(args.status !== undefined && { status: args.status }),
          ...(args.frequency !== undefined && { frequency: args.frequency }),
          ...(args.date_from !== undefined && { date_from: args.date_from }),
          ...(args.date_to !== undefined && { date_to: args.date_to }),
          ...(args.search !== undefined && { search: args.search }),
          ...(args.page !== undefined && { page: args.page }),
          ...(args.limit !== undefined && { limit: args.limit }),
        });
        if (!validated.ok) {
          return readToolError(
            validated.message,
            'Revisa los filtros (status, frequency, date_from/date_to ISO, search, page, limit).',
          );
        }
        try {
          const result = await payrollRunsService.findAll(validated.dto);
          return JSON.stringify({
            data: result.data.map(projectRunListItem),
            meta: result.meta,
          });
        } catch (error) {
          return readToolError(
            `No pude listar las nóminas: ${describeReadError(error)}`,
            'Reintenta sin filtros o con un rango de fechas más amplio.',
          );
        }
      },
    },

    // ─── F-51: get_payroll_run ───────────────────────────────────────────
    {
      name: 'get_payroll_run',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Muestra el detalle de una nómina. Úsala para «cuánto le toca a cada uno» o «revisemos la nómina antes de aprobarla». No la uses para buscar cuál nómina es (list_payroll_runs) ni para la respuesta de la DIAN (get_payroll_dian_status). Requiere el id de la nómina. Devuelve estado, período, estado DIAN y CUNE, totales (devengos, deducciones, costo del empleador y neto), número de empleados y lo de cada uno; con limit lo trae por partes.',
      parameters: {
        type: 'object',
        properties: {
          payroll_run_id: {
            type: 'number',
            description: 'ID de la nómina.',
          },
          limit: {
            type: 'number',
            description:
              'Cuántos empleados traer (por defecto todos, máximo 500 si lo envías).',
          },
          offset: {
            type: 'number',
            description: 'Desde cuál seguir (por defecto 0).',
          },
        },
        required: ['payroll_run_id'],
      },
      requiredPermissions: [PAYROLL_RUNS_READ],
      handler: async (args) => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return readToolError(
            'payroll_run_id inválido: debe ser un entero positivo.',
            'Lista las nóminas con list_payroll_runs para obtener el ID.',
          );
        }
        try {
          const run = await payrollRunsService.findOne(runId);
          const { rows, page } = pageRows<PayrollRunItem>(
            run.payroll_items,
            args,
            // Everyone by default: the server check of an approved payroll
            // compares the rows with employee_count.
            run.payroll_items.length,
            500,
          );
          return JSON.stringify({
            id: run.id,
            payroll_number: run.payroll_number,
            status: run.status,
            frequency: run.frequency,
            period_start: toIsoDate(run.period_start),
            period_end: toIsoDate(run.period_end),
            payment_date: toIsoDate(run.payment_date),
            dian_status: run.dian_status,
            cune: run.cune,
            accounting_status: run.accounting_status,
            totals: projectRunTotals(run),
            employee_count: run.payroll_items.length,
            items: rows.map(projectRunItem),
            ...page,
          });
        } catch (error) {
          return readToolError(
            `No pude leer la nómina #${runId}: ${describeReadError(error)}`,
            'Verifica el ID con list_payroll_runs.',
          );
        }
      },
    },

    // ─── F-56: get_payroll_dian_status ───────────────────────────────────
    {
      name: 'get_payroll_dian_status',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Consulta en la DIAN cómo va una nómina electrónica ya enviada. Úsala para «¿la DIAN aceptó la nómina?». No la uses para ver valores por empleado (get_payroll_run) ni para enviarla (send_payroll_dian). Requiere que la nómina ya se haya enviado a la DIAN y tenga su código CUNE. Si la DIAN ya respondió, la nómina pasa a aceptada o rechazada. Devuelve el estado actual y el mensaje de la DIAN; con detail=true, además su respuesta completa recortada.',
      parameters: {
        type: 'object',
        properties: {
          payroll_run_id: {
            type: 'number',
            description: 'ID de la nómina enviada a la DIAN.',
          },
          detail: {
            type: 'boolean',
            description:
              'Incluye la respuesta completa de la DIAN, recortada (por defecto false).',
          },
        },
        required: ['payroll_run_id'],
      },
      requiredPermissions: [PAYROLL_RUNS_READ],
      handler: async (args) => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return readToolError(
            'payroll_run_id inválido: debe ser un entero positivo.',
            'Lista las nóminas con list_payroll_runs para obtener el ID.',
          );
        }
        try {
          const status = await payrollFlowService.getDianStatus(runId);
          const { raw_response, ...dian } = (status.dian_status ??
            {}) as unknown as Record<string, unknown>;
          return JSON.stringify({
            payroll_run_id: status.payroll_run_id,
            payroll_number: status.payroll_number,
            current_status: status.current_status,
            dian_status: {
              ...dian,
              status_code: (raw_response as any)?.status_code,
            },
            ...accountingWarnings(status, WITHHOLDING_ON_DIAN_SUMMARY),
            ...(args.detail === true &&
              raw_response !== undefined && {
                respuesta_completa: JSON.stringify(raw_response).slice(0, 4000),
              }),
          });
        } catch (error) {
          return readToolError(
            `No pude consultar el estado DIAN de la nómina #${runId}: ${describeReadError(error)}`,
            'Si la nómina aún no se envió a la DIAN (sin CUNE), consulta primero su estado con get_payroll_run.',
          );
        }
      },
    },

    // ─── F-68: get_pila_report ───────────────────────────────────────────
    {
      name: 'get_pila_report',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Calcula los aportes a seguridad social (PILA) de un mes, por persona y en total. Úsala para «cuánto hay que pagar de seguridad social en agosto». No la uses para sacar el archivo del operador (get_pila_flatfile) ni para ver planillas ya generadas (list_pila_submissions). Requiere año y mes; solo cuentan nóminas que no estén en borrador ni anuladas. Devuelve totales y detalle por cotizante por páginas (30 por defecto). El formato del archivo plano aún no está validado contra un operador certificado.',
      parameters: {
        type: 'object',
        properties: {
          year: {
            type: 'number',
            description: 'Año del período (2020-2099).',
          },
          month: {
            type: 'number',
            description: 'Mes del período (1-12).',
          },
          ...pageParameters(30),
        },
        required: ['year', 'month'],
      },
      requiredPermissions: [PAYROLL_RUNS_READ],
      handler: async (
        args,
        _context: ToolExecutionContext,
      ) => {
        const validated = toValidatedDto(QueryPilaReportDto, {
          year: args.year,
          month: args.month,
        });
        if (!validated.ok) {
          return readToolError(
            validated.message,
            'Indica year (2020-2099) y month (1-12) del período a reportar.',
          );
        }
        try {
          const report = await pilaReportService.getContributionsForPeriod(
            validated.dto.year,
            validated.dto.month,
          );
          const { rows, page } = pageRows(report.employees, args, 30);
          return JSON.stringify({
            year: report.year,
            month: report.month,
            employee_count: report.employees.length,
            totals: report.totals,
            employees: rows,
            ...page,
            layout_warning: PILA_LAYOUT_WARNING,
          });
        } catch (error) {
          return readToolError(
            `No pude generar el reporte PILA: ${describeReadError(error)}`,
            'Verifica que existan nóminas calculadas o posteriores en el período.',
          );
        }
      },
    },

    // ─── F-52: calculate_payroll (write) ─────────────────────────────────
    {
      name: 'calculate_payroll',
      version: '1',
      domain: 'payroll',
      description:
        'Calcula una nómina en borrador: salud, pensión, ARL, provisiones y retención de cada empleado con las reglas del año. Úsala para «liquida la nómina de este mes». No la uses para crear el período (create_payroll_run), aprobarla (approve_payroll) ni liquidar a quien se retira (calculate_settlement). Requiere que la nómina esté en borrador (míralo con get_payroll_run) y que haya empleados activos. Devuelve el estado nuevo, cuántos empleados entraron y los totales.',
      parameters: {
        type: 'object',
        properties: {
          payroll_run_id: {
            type: 'number',
            description: 'ID de la nómina en borrador a calcular.',
          },
        },
        required: ['payroll_run_id'],
      },
      requiredPermissions: [PAYROLL_RUNS_MANAGE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args): Promise<ToolPreview> => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return {
            status: 'error',
            target: 'Calcular nómina',
            changes: [],
            message:
              'payroll_run_id inválido: debe ser un entero positivo. Lista las nóminas con list_payroll_runs.',
          };
        }
        const gate = await resolveRunGate(runId, ['draft']);
        if (!gate.ok) {
          return {
            status: 'error',
            target: 'Calcular nómina',
            changes: [],
            message: `${gate.message} ${gate.next_step}`,
          };
        }
        const { notice } = await payrollFlowService.getLegalValuesNotice(runId);
        return {
          status: notice ? 'warning' : 'ok',
          target: `Calcular ${runSubject(gate.run)}`,
          changes: [
            { field: 'estado', label: 'Estado', from: 'draft', to: 'calculated' },
            {
              field: 'liquidacion',
              label: 'Liquidación',
              from: null,
              to: 'IBC, salud/pensión/ARL, provisiones y retefuente por empleado',
            },
          ],
          message: `${notice ? `${notice} ` : ''}La nómina está en borrador. Al calcularla quedan guardadas las reglas del año usadas, como soporte.`,
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return writeToolError(
            'payroll_run_id inválido: debe ser un entero positivo.',
            'Lista las nóminas con list_payroll_runs.',
          );
        }
        const gate = await resolveRunGate(runId, ['draft']);
        if (!gate.ok) {
          return writeToolError(gate.message, gate.next_step);
        }
        try {
          const updated = (await payrollFlowService.calculate(runId)) as any;
          return JSON.stringify({
            id: updated.id,
            payroll_number: updated.payroll_number,
            status: updated.status,
            employee_count: (updated.payroll_items ?? []).length,
            totals: projectRunTotals(updated),
            ...(await readSavedRun(runId)),
          });
        } catch (error) {
          return writeToolError(
            `No pude calcular la nómina #${runId}: ${describeReadError(error)}`,
            'Antes de hacer nada más, revisa en qué estado quedó con get_payroll_run.',
          );
        }
      },
    },

    // ─── F-53: approve_payroll (write) ───────────────────────────────────
    {
      name: 'approve_payroll',
      version: '1',
      domain: 'payroll',
      irreversible: true,
      description:
        'Aprueba una nómina ya calculada y deja registrado quién y cuándo; no se puede deshacer. Úsala para «aprueba la nómina». No la uses para calcularla (calculate_payroll) ni para pagarla (pay_payroll). Requiere que la nómina esté calculada (míralo con get_payroll_run) y, si la tienda exige autorización para aprobar nómina, que esa solicitud ya esté aprobada. Devuelve estado, fecha de aprobación y totales.',
      parameters: {
        type: 'object',
        properties: {
          payroll_run_id: {
            type: 'number',
            description: 'ID de la nómina calculada a aprobar.',
          },
        },
        required: ['payroll_run_id'],
      },
      requiredPermissions: [PAYROLL_RUNS_MANAGE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args): Promise<ToolPreview> => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return {
            status: 'error',
            target: 'Aprobar nómina',
            changes: [],
            message:
              'payroll_run_id inválido: debe ser un entero positivo. Lista las nóminas con list_payroll_runs.',
          };
        }
        const gate = await resolveRunGate(runId, ['calculated']);
        if (!gate.ok) {
          return {
            status: 'error',
            target: 'Aprobar nómina',
            changes: [],
            message: `${gate.message} ${gate.next_step}`,
          };
        }
        return {
          status: 'ok',
          target: `Aprobar ${runSubject(gate.run)}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: 'calculated',
              to: 'approved',
            },
            {
              field: 'neto_a_pagar',
              label: 'Neto a pagar',
              from: null,
              to: toNumberOrNull(gate.run.total_net_pay),
            },
            {
              field: 'empleados',
              label: 'Empleados',
              from: null,
              to: gate.run.payroll_items.length,
            },
          ],
          message:
            'La nómina está calculada. Al aprobarla quedan tu usuario y la fecha.',
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return writeToolError(
            'payroll_run_id inválido: debe ser un entero positivo.',
            'Lista las nóminas con list_payroll_runs.',
          );
        }
        const gate = await resolveRunGate(runId, ['calculated']);
        if (!gate.ok) {
          return writeToolError(gate.message, gate.next_step);
        }
        try {
          const updated = (await payrollFlowService.approve(runId)) as any;
          return JSON.stringify({
            id: updated.id,
            payroll_number: updated.payroll_number,
            status: updated.status,
            approved_at: toIsoDate(updated.approved_at),
            totals: projectRunTotals(updated),
            ...accountingWarnings(updated, WITHHOLDING_PENDING_SUMMARY),
            ...(await readSavedRun(runId)),
          });
        } catch (error) {
          return writeToolError(
            `No pude aprobar la nómina #${runId}: ${describeReadError(error)}`,
            'Antes de hacer nada más, revisa en qué estado quedó con get_payroll_run.',
          );
        }
      },
    },

    // ─── F-54: pay_payroll (write) ───────────────────────────────────────
    {
      name: 'pay_payroll',
      version: '1',
      domain: 'payroll',
      description:
        'Marca una nómina como pagada, con su fecha y el asiento contable del pago; no mueve dinero del banco. Úsala para «ya pagué la nómina». No la uses para generar el archivo del banco (export_payroll_ach) ni para aprobarla (approve_payroll). Requiere que la nómina esté aprobada o enviada; una aprobada antes del control de retenciones debe regularizarla primero el contador. No se puede deshacer. Devuelve estado, fecha de pago y totales.',
      parameters: {
        type: 'object',
        properties: {
          payroll_run_id: {
            type: 'number',
            description: 'ID de la nómina aprobada a marcar como pagada.',
          },
        },
        required: ['payroll_run_id'],
      },
      requiredPermissions: [PAYROLL_RUNS_MANAGE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      irreversible: true,
      preview: async (args): Promise<ToolPreview> => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return {
            status: 'error',
            target: 'Pagar nómina',
            changes: [],
            message:
              'payroll_run_id inválido: debe ser un entero positivo. Lista las nóminas con list_payroll_runs.',
          };
        }
        const gate = await resolveRunGate(runId, ['approved', 'sent']);
        if (!gate.ok) {
          return {
            status: 'error',
            target: 'Pagar nómina',
            changes: [],
            message: `${gate.message} ${gate.next_step}`,
          };
        }
        const caution = await withholdingsCaution(gate.run);
        return {
          status: caution ? 'warning' : 'ok',
          target: `Pagar ${runSubject(gate.run)}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: gate.run.status,
              to: 'paid',
            },
            {
              field: 'neto_pagado',
              label: 'Neto pagado',
              from: null,
              to: toNumberOrNull(gate.run.total_net_pay),
            },
            {
              field: 'empleados',
              label: 'Empleados',
              from: null,
              to: gate.run.payroll_items.length,
            },
          ],
          message: caution
            ? `${caution} El pago genera el asiento contable del desembolso.`
            : 'La nómina está aprobada o enviada. El pago genera el asiento contable del desembolso.',
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return writeToolError(
            'payroll_run_id inválido: debe ser un entero positivo.',
            'Lista las nóminas con list_payroll_runs.',
          );
        }
        const gate = await resolveRunGate(runId, ['approved', 'sent']);
        if (!gate.ok) {
          return writeToolError(gate.message, gate.next_step);
        }
        try {
          const updated = (await payrollFlowService.pay(runId)) as any;
          return JSON.stringify({
            id: updated.id,
            payroll_number: updated.payroll_number,
            status: updated.status,
            payment_date: toIsoDate(updated.payment_date),
            totals: projectRunTotals(updated),
            ...accountingWarnings(updated, WITHHOLDING_PAID_SUMMARY),
            ...(await readSavedRun(runId)),
          });
        } catch (error) {
          return writeToolError(
            `No pude marcar como pagada la nómina #${runId}: ${describeReadError(error)}`,
            'Antes de hacer nada más, revisa en qué estado quedó con get_payroll_run.',
          );
        }
      },
    },

    // ─── F-55: send_payroll_dian (write, IRREVERSIBLE) ───────────────────
    {
      name: 'send_payroll_dian',
      version: '1',
      domain: 'payroll',
      description:
        'IRREVERSIBLE: transmite una nómina a la DIAN como nómina electrónica y guarda el código CUNE. Úsala para «envía la nómina a la DIAN». No la uses para consultar si la aceptó (get_payroll_dian_status) ni para pagarla (pay_payroll). Requiere que esté aprobada o pagada y con empleados calculados, que el plan incluya nómina electrónica y que la tienda esté habilitada ante la DIAN. Devuelve cuántos empleados se enviaron y cuántos fallaron; después consulta get_payroll_dian_status.',
      parameters: {
        type: 'object',
        properties: {
          payroll_run_id: {
            type: 'number',
            description: 'ID de la nómina aprobada a transmitir a la DIAN.',
          },
        },
        required: ['payroll_run_id'],
      },
      requiredPermissions: [PAYROLL_RUNS_MANAGE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      irreversible: true,
      preview: async (args, context): Promise<ToolPreview> => {
        // FV0 · TV0.5 (R10): transmitir sin plan, bloqueado antes del token.
        const locked = await emissionLockPreview(deps.planEmissionGate, {
          family: 'payroll',
          document: 'payroll',
          context,
          target: 'Transmitir la nómina electrónica a la DIAN',
        });
        if (locked) return locked;
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return {
            status: 'error',
            target: 'Transmitir nómina a la DIAN',
            changes: [],
            message:
              'payroll_run_id inválido: debe ser un entero positivo. Lista las nóminas con list_payroll_runs.',
          };
        }
        const gate = await resolveRunGate(runId, ['approved', 'paid']);
        if (!gate.ok) {
          return {
            status: 'error',
            target: 'Transmitir nómina a la DIAN',
            changes: [],
            message: `${gate.message} ${gate.next_step}`,
          };
        }
        if (gate.run.payroll_items.length === 0) {
          return {
            status: 'error',
            target: 'Transmitir nómina a la DIAN',
            changes: [],
            message:
              `La nómina ${gate.run.payroll_number} no tiene ítems liquidados: calcula primero con calculate_payroll. ` +
              'Consulta el estado con get_payroll_run.',
          };
        }
        return {
          status: 'warning',
          target: `Transmitir ${runSubject(gate.run)} a la DIAN (${gate.run.payroll_items.length} empleados)`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: gate.run.status,
              to: 'sent (si la DIAN acepta el envío)',
            },
            {
              field: 'documento',
              label: 'Documento DSPNE',
              from: null,
              to: 'Nómina Individual 102 con CUNE por empleado',
            },
            {
              field: 'neto_reportado',
              label: 'Neto reportado',
              from: null,
              to: toNumberOrNull(gate.run.total_net_pay),
            },
          ],
          message: `${PAYROLL_IRREVERSIBLE_PHRASE} Después de enviar, verifica con get_payroll_dian_status.`,
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return writeToolError(
            'payroll_run_id inválido: debe ser un entero positivo.',
            'Lista las nóminas con list_payroll_runs.',
          );
        }
        const gate = await resolveRunGate(runId, ['approved', 'paid']);
        if (!gate.ok) {
          return writeToolError(gate.message, gate.next_step);
        }
        if (gate.run.payroll_items.length === 0) {
          return writeToolError(
            `La nómina ${gate.run.payroll_number} no tiene ítems liquidados.`,
            'Calcula primero con calculate_payroll.',
          );
        }
        try {
          const result = (await payrollFlowService.sendToDian(runId)) as {
            payroll_run: any;
            dian_summary: {
              total_items: number;
              sent: number;
              failed: number;
              all_success: boolean;
              message?: string;
            };
            accounting_warnings?: string[];
          };
          return JSON.stringify({
            id: result.payroll_run.id,
            payroll_number: result.payroll_run.payroll_number,
            status: result.payroll_run.status,
            cune: result.payroll_run.cune ?? null,
            dian_summary: {
              total_items: result.dian_summary.total_items,
              sent: result.dian_summary.sent,
              failed: result.dian_summary.failed,
              all_success: result.dian_summary.all_success,
              message: result.dian_summary.message ?? null,
            },
            ...accountingWarnings(
              result,
              result.payroll_run.status === 'paid'
                ? WITHHOLDING_PAID_SUMMARY
                : WITHHOLDING_ON_DIAN_SUMMARY,
            ),
            ...(await readSavedRun(runId)),
            next_step:
              'Verifica el estado con get_payroll_dian_status.',
          });
        } catch (error) {
          return writeToolError(
            `No pude transmitir la nómina #${runId} a la DIAN: ${describeReadError(error)}`,
            'Antes de hacer nada más, revisa con get_payroll_run y get_payroll_dian_status.',
          );
        }
      },
    },

    // ─── F-57: export_payroll_ach (read) ─────────────────────────────────
    {
      name: 'export_payroll_ach',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Genera el archivo del banco para pagar la nómina y devuelve el enlace de descarga. Úsala para «sácame el archivo de Bancolombia para pagar la nómina». No la uses para marcarla como pagada (pay_payroll) ni para el archivo de seguridad social (get_pila_flatfile). Requiere que la nómina esté aprobada o pagada, el banco (bancolombia o davivienda) y que cada empleado tenga banco, tipo y número de cuenta y un neto mayor que cero. Devuelve enlace, nombre del archivo, número de pagos y total.',
      parameters: {
        type: 'object',
        properties: {
          payroll_run_id: {
            type: 'number',
            description: 'ID de la nómina aprobada o pagada.',
          },
          bank: {
            type: 'string',
            description: 'Banco destino: bancolombia o davivienda.',
          },
          source_account: {
            type: 'string',
            description: 'Cuenta origen del débito (opcional).',
          },
          source_account_type: {
            type: 'string',
            description: 'Tipo de cuenta origen (opcional).',
          },
        },
        required: ['payroll_run_id', 'bank'],
      },
      requiredPermissions: [PAYROLL_RUNS_READ],
      handler: async (args) => {
        const runId = toPositiveInt(args.payroll_run_id);
        if (!runId) {
          return readToolError(
            'payroll_run_id inválido: debe ser un entero positivo.',
            'Lista las nóminas con list_payroll_runs.',
          );
        }
        if (typeof args.bank !== 'string' || !args.bank.trim()) {
          return readToolError(
            'bank inválido: indica el banco destino.',
            'Pregunta a la persona con cuál banco paga: bancolombia o davivienda.',
          );
        }
        try {
          const validation =
            await payrollBankExportService.validateEmployeeBankData(runId);
          if (validation.invalid.length > 0) {
            const detail = validation.invalid
              .slice(0, 5)
              .map(
                (entry) =>
                  `${entry.name}: ${entry.errors.map((e) => BANK_DATA_ERRORS_ES[e] ?? e).join(', ')}`,
              )
              .join('; ');
            return readToolError(
              `No se puede generar el ACH: ${validation.invalid.length} empleado(s) con datos bancarios incompletos (${detail}).`,
              'Completa banco, tipo y número de cuenta en la ficha de cada uno (Nómina › Empleados) y vuelve a pedir el archivo; si el neto es cero, revisa la nómina con get_payroll_run.',
            );
          }
          const batch = await payrollBankExportService.exportBatch(
            runId,
            args.bank,
            args.source_account,
            args.source_account_type,
          );
          return JSON.stringify({
            download_url: batch.download_url,
            file_name: batch.file_name,
            record_count: batch.record_count,
            total_amount: batch.total_amount,
            validated_employees: validation.valid.length,
          });
        } catch (error) {
          return readToolError(
            `No pude generar el ACH de la nómina #${runId}: ${describeReadError(error)}`,
            'Verifica con get_payroll_run que esté aprobada o pagada y que el banco sea soportado.',
          );
        }
      },
    },

    // ─── F-58: list_employees ────────────────────────────────────────────
    {
      name: 'list_employees',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Lista los empleados de la tienda con código, documento, estado, contrato y salario base. Úsala para «quiero ver todos los empleados» o «busca a Marta». No la uses para la ficha completa de uno (get_employee) ni para los usuarios que entran al sistema (list_store_users). No tiene requisitos. Devuelve los empleados por páginas (10 por defecto) con el total.',
      parameters: {
        type: 'object',
        properties: {
          search: {
            type: 'string',
            description: 'Busca por nombre, código o documento.',
          },
          status: {
            type: 'string',
            description: 'Filtra por estado del empleado.',
          },
          department: {
            type: 'string',
            description: 'Filtra por dependencia.',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Registros por página (por defecto 10).',
          },
        },
        required: [],
      },
      requiredPermissions: [EMPLOYEES_READ],
      handler: async (args) => {
        const validated = toValidatedDto(QueryEmployeeDto, {
          ...(args.search !== undefined && { search: args.search }),
          ...(args.status !== undefined && { status: args.status }),
          ...(args.department !== undefined && { department: args.department }),
          ...(args.page !== undefined && { page: args.page }),
          ...(args.limit !== undefined && { limit: args.limit }),
        });
        if (!validated.ok) {
          return readToolError(
            validated.message,
            'Revisa los filtros (search, status, department, page, limit).',
          );
        }
        try {
          const result = await employeesService.findAll(validated.dto);
          return JSON.stringify({
            data: result.data.map(projectEmployeeListItem),
            meta: result.meta,
          });
        } catch (error) {
          return readToolError(
            `No pude listar los empleados: ${describeReadError(error)}`,
            'Reintenta sin filtros.',
          );
        }
      },
    },

    // ─── F-59: get_employee ──────────────────────────────────────────────
    {
      name: 'get_employee',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Muestra la ficha completa de un empleado: contrato, salario, fechas, centro de costo y tiendas. Úsala para «qué contrato tiene Marta» o «cuánto gana Juan»; también antes de liquidarlo, para revisar contrato y estado. No la uses para buscarlo por nombre (list_employees) ni para sus deducciones de retención (get_employee_fiscal_profile). Requiere el id del empleado. Devuelve la ficha sin correo, teléfono ni cuenta bancaria; salen con detail=true, solo si la persona los pide.',
      parameters: {
        type: 'object',
        properties: {
          employee_id: { type: 'number', description: 'ID del empleado.' },
          detail: {
            type: 'boolean',
            description:
              'Incluye correo, teléfono y cuenta bancaria (por defecto false).',
          },
        },
        required: ['employee_id'],
      },
      requiredPermissions: [EMPLOYEES_READ],
      handler: async (args) => {
        const employeeId = toPositiveInt(args.employee_id);
        if (!employeeId) {
          return readToolError(
            'employee_id inválido: debe ser un entero positivo.',
            'Lista los empleados con list_employees.',
          );
        }
        try {
          const employee = await employeesService.findOne(employeeId);
          return JSON.stringify(
            projectEmployeeDetail(employee, args.detail === true),
          );
        } catch (error) {
          return readToolError(
            `No pude leer el empleado #${employeeId}: ${describeReadError(error)}`,
            'Verifica el ID con list_employees.',
          );
        }
      },
    },

    // ─── F-60: get_employee_fiscal_profile ───────────────────────────────
    {
      name: 'get_employee_fiscal_profile',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Muestra los datos de retención de un empleado (art. 387 ET). Úsala para «qué deducciones tiene Marta» o «cuántos dependientes declaró». No la uses para cambiarlos (update_employee_fiscal_profile) ni para ver su contrato (get_employee). Requiere el id del empleado. Devuelve dependientes, deducciones mensuales (vivienda, medicina prepagada, pensión voluntaria, AFC) y procedimiento de retención; sin perfil guardado, los valores por defecto con guardado=false, sin crear nada.',
      parameters: {
        type: 'object',
        properties: {
          employee_id: { type: 'number', description: 'ID del empleado.' },
        },
        required: ['employee_id'],
      },
      requiredPermissions: [EMPLOYEES_READ],
      handler: async (args) => {
        const employeeId = toPositiveInt(args.employee_id);
        if (!employeeId) {
          return readToolError(
            'employee_id inválido: debe ser un entero positivo.',
            'Lista los empleados con list_employees.',
          );
        }
        try {
          const profile =
            await employeeFiscalProfileService.findCurrent(employeeId);
          if (!profile) {
            return JSON.stringify({
              ...projectFiscalProfile({
                employee_id: employeeId,
                certificate_year: new Date().getFullYear(),
                dependents_count: 0,
                retention_procedure: 'proc1',
                housing_interest_monthly: 0,
                prepaid_medicine_monthly: 0,
                voluntary_pension_monthly: 0,
                afc_monthly: 0,
              }),
              guardado: false,
              nota: 'Este empleado aún no tiene perfil fiscal guardado: estos son los valores por defecto que usaría la nómina.',
            });
          }
          return JSON.stringify(projectFiscalProfile(profile));
        } catch (error) {
          return readToolError(
            `No pude leer el perfil fiscal del empleado #${employeeId}: ${describeReadError(error)}`,
            'Verifica el ID con list_employees.',
          );
        }
      },
    },

    // ─── F-61: list_payroll_novelties ────────────────────────────────────
    {
      name: 'list_payroll_novelties',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Lista las novedades de nómina: horas extra, recargos, incapacidades, vacaciones, licencias, bonos y deducciones. Úsala para «qué horas extra hay este mes». No la uses para registrar una (create_payroll_novelty) ni para anticipos de sueldo (list_employee_advances). No tiene requisitos. Devuelve las novedades por páginas (10 por defecto) con su estado (pendiente, aplicada o anulada) y el total.',
      parameters: {
        type: 'object',
        properties: {
          employee_id: {
            type: 'number',
            description: 'Filtra por empleado.',
          },
          novelty_type: {
            type: 'string',
            description: `Filtra por tipo: ${NOVELTY_TYPES.join(', ')}.`,
          },
          status: {
            type: 'string',
            description: 'Filtra por estado: pending, applied, cancelled.',
          },
          date_from: {
            type: 'string',
            description: 'Fecha inicial (ISO 8601).',
          },
          date_to: {
            type: 'string',
            description: 'Fecha final (ISO 8601).',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Registros por página (por defecto 10).',
          },
        },
        required: [],
      },
      requiredPermissions: [NOVELTIES_READ],
      handler: async (args) => {
        const validated = toValidatedDto(QueryNoveltyDto, {
          ...(args.employee_id !== undefined && {
            employee_id: args.employee_id,
          }),
          ...(args.novelty_type !== undefined && {
            novelty_type: args.novelty_type,
          }),
          ...(args.status !== undefined && { status: args.status }),
          ...(args.date_from !== undefined && { date_from: args.date_from }),
          ...(args.date_to !== undefined && { date_to: args.date_to }),
          ...(args.page !== undefined && { page: args.page }),
          ...(args.limit !== undefined && { limit: args.limit }),
        });
        if (!validated.ok) {
          return readToolError(
            validated.message,
            'Revisa los filtros (employee_id, novelty_type, status, date_from/date_to ISO, page, limit).',
          );
        }
        try {
          const result = await noveltiesService.findAll(validated.dto);
          return JSON.stringify({
            data: result.data.map(projectNovelty),
            meta: result.meta,
          });
        } catch (error) {
          return readToolError(
            `No pude listar las novedades: ${describeReadError(error)}`,
            'Reintenta sin filtros.',
          );
        }
      },
    },

    // ─── F-62: create_payroll_novelty (write) ────────────────────────────
    {
      name: 'create_payroll_novelty',
      version: '1',
      domain: 'payroll',
      description:
        'Registra una novedad de nómina para un empleado; queda pendiente y entra en la próxima nómina del período. Úsala para «anótale 4 horas extra a Juan» o «Marta estuvo incapacitada 3 días». No la uses para decidir anticipos (approve_advance) ni para el retiro de alguien (calculate_settlement). Requiere que el empleado esté activo (míralo con get_employee) y la cantidad según el tipo: horas, días o valor. Devuelve la novedad creada.',
      parameters: {
        type: 'object',
        properties: {
          employee_id: { type: 'number', description: 'ID del empleado.' },
          novelty_type: {
            type: 'string',
            description: `Tipo de novedad: ${NOVELTY_TYPES.join(', ')}.`,
          },
          date_start: {
            type: 'string',
            description: 'Fecha inicial (ISO 8601).',
          },
          date_end: {
            type: 'string',
            description: 'Fecha final (ISO 8601, opcional).',
          },
          hours: {
            type: 'number',
            description: 'Horas (para horas extra/recargos).',
          },
          days: { type: 'number', description: 'Días (para ausencias).' },
          percentage: {
            type: 'number',
            description: 'Sobretasa decimal (0.25 = 25%, opcional).',
          },
          amount: {
            type: 'number',
            description: 'Valor manual (bonos, comisiones, deducciones).',
          },
          notes: { type: 'string', description: 'Notas (opcional).' },
        },
        required: ['employee_id', 'novelty_type', 'date_start'],
      },
      requiredPermissions: [NOVELTIES_CREATE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args): Promise<ToolPreview> => {
        const validated = toValidatedDto(CreateNoveltyDto, {
          employee_id: args.employee_id,
          novelty_type: args.novelty_type,
          date_start: args.date_start,
          ...(args.date_end !== undefined && { date_end: args.date_end }),
          ...(args.hours !== undefined && { hours: args.hours }),
          ...(args.days !== undefined && { days: args.days }),
          ...(args.percentage !== undefined && {
            percentage: args.percentage,
          }),
          ...(args.amount !== undefined && { amount: args.amount }),
          ...(args.notes !== undefined && { notes: args.notes }),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Registrar novedad de nómina',
            changes: [],
            message: `${validated.message} Revisa employee_id, novelty_type (${NOVELTY_TYPES.join(', ')}) y date_start ISO. Busca al empleado con list_employees.`,
          };
        }
        let employee: EmployeeRow;
        try {
          employee = await employeesService.findOne(
            validated.dto.employee_id,
          );
        } catch (error) {
          return {
            status: 'error',
            target: 'Registrar novedad de nómina',
            changes: [],
            message: `No pude leer el empleado #${validated.dto.employee_id}: ${describeReadError(error)} Verifica el ID con list_employees.`,
          };
        }
        if ((employee as any).status !== 'active') {
          return {
            status: 'error',
            target: 'Registrar novedad de nómina',
            changes: [],
            message: `${employeeDisplayName(employee)} no está activo (estado '${(employee as any).status}'): las novedades exigen empleado activo. Verifica la ficha con get_employee.`,
          };
        }
        const dto = validated.dto;
        return {
          status: 'ok',
          target: `Novedad ${dto.novelty_type} para ${employeeDisplayName(employee)}`,
          changes: [
            {
              field: 'novelty_type',
              label: 'Tipo',
              from: null,
              to: dto.novelty_type,
            },
            {
              field: 'periodo',
              label: 'Período',
              from: null,
              to: dto.date_end
                ? `${dto.date_start} al ${dto.date_end}`
                : String(dto.date_start),
            },
            ...(dto.hours != null
              ? [{ field: 'hours', label: 'Horas', from: null, to: dto.hours }]
              : []),
            ...(dto.days != null
              ? [{ field: 'days', label: 'Días', from: null, to: dto.days }]
              : []),
            ...(dto.amount != null
              ? [{ field: 'amount', label: 'Valor', from: null, to: dto.amount }]
              : []),
          ],
          message:
            'El empleado está activo. La novedad queda pendiente y se liquida en la próxima nómina del período.',
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const validated = toValidatedDto(CreateNoveltyDto, {
          employee_id: args.employee_id,
          novelty_type: args.novelty_type,
          date_start: args.date_start,
          ...(args.date_end !== undefined && { date_end: args.date_end }),
          ...(args.hours !== undefined && { hours: args.hours }),
          ...(args.days !== undefined && { days: args.days }),
          ...(args.percentage !== undefined && {
            percentage: args.percentage,
          }),
          ...(args.amount !== undefined && { amount: args.amount }),
          ...(args.notes !== undefined && { notes: args.notes }),
        });
        if (!validated.ok) {
          return writeToolError(
            validated.message,
            `Revisa employee_id, novelty_type (${NOVELTY_TYPES.join(', ')}) y date_start ISO.`,
          );
        }
        try {
          const employee = await employeesService.findOne(
            validated.dto.employee_id,
          );
          if ((employee as any).status !== 'active') {
            return writeToolError(
              `${employeeDisplayName(employee)} ya no está activo (estado '${(employee as any).status}').`,
              'Verifica la ficha con get_employee.',
            );
          }
          const created = await noveltiesService.create(validated.dto);
          return JSON.stringify({
            ...projectNovelty(created),
            ...(await readBack(
              () => noveltiesService.findOne(created.id),
              (saved) => {
                const novelty = projectNovelty(saved);
                return {
                  ...novelty,
                  status: statusLabel(NOVELTY_STATUS_LABELS, novelty.status),
                };
              },
              'list_payroll_novelties',
            )),
          });
        } catch (error) {
          return writeToolError(
            `No pude registrar la novedad: ${describeReadError(error)}`,
            'Verifica el empleado con get_employee y la cantidad según el tipo.',
          );
        }
      },
    },

    // ─── F-63: list_employee_advances ────────────────────────────────────
    {
      name: 'list_employee_advances',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Lista los anticipos de sueldo con lo solicitado, aprobado, pagado y pendiente. Úsala para «cuánto debe Juan de anticipos» o «qué anticipos hay por aprobar». No la uses para aprobar o rechazar uno (approve_advance) ni para novedades de nómina (list_payroll_novelties). No tiene requisitos. Devuelve los anticipos por páginas (10 por defecto) con su estado y el total.',
      parameters: {
        type: 'object',
        properties: {
          employee_id: {
            type: 'number',
            description: 'Filtra por empleado.',
          },
          status: {
            type: 'string',
            description:
              'Filtra por estado: pending, approved, repaying, paid, rejected, cancelled.',
          },
          date_from: {
            type: 'string',
            description: 'Fecha inicial (ISO 8601).',
          },
          date_to: {
            type: 'string',
            description: 'Fecha final (ISO 8601).',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Registros por página (por defecto 10).',
          },
        },
        required: [],
      },
      requiredPermissions: [ADVANCES_READ],
      handler: async (args) => {
        const validated = toValidatedDto(QueryAdvanceDto, {
          ...(args.employee_id !== undefined && {
            employee_id: args.employee_id,
          }),
          ...(args.status !== undefined && { status: args.status }),
          ...(args.date_from !== undefined && { date_from: args.date_from }),
          ...(args.date_to !== undefined && { date_to: args.date_to }),
          ...(args.page !== undefined && { page: args.page }),
          ...(args.limit !== undefined && { limit: args.limit }),
        });
        if (!validated.ok) {
          return readToolError(
            validated.message,
            'Revisa los filtros (employee_id, status, date_from/date_to ISO, page, limit).',
          );
        }
        try {
          const result = await advancesService.findAll(validated.dto);
          return JSON.stringify({
            data: result.data.map(projectAdvance),
            meta: result.meta,
          });
        } catch (error) {
          return readToolError(
            `No pude listar los anticipos: ${describeReadError(error)}`,
            'Reintenta sin filtros.',
          );
        }
      },
    },

    // ─── F-64: approve_advance (write) ───────────────────────────────────
    {
      name: 'approve_advance',
      version: '1',
      domain: 'payroll',
      description:
        'Aprueba, rechaza o anula un anticipo de sueldo; al aprobar arma las cuotas que se descuentan en nómina. Úsala para «apruébale el anticipo a Juan en 3 cuotas». No la uses para ver los anticipos (list_employee_advances) ni para registrar una deducción suelta (create_payroll_novelty). Requiere que esté pendiente para aprobar o rechazar; anular sirve si está pendiente, aprobado o en cobro. Las notas solo se guardan al aprobar. Para aprobar pregunta antes de dónde sale el dinero: caja, banco u otro medio. Devuelve el anticipo actualizado.',
      parameters: {
        type: 'object',
        properties: {
          advance_id: { type: 'number', description: 'ID del anticipo.' },
          action: {
            type: 'string',
            description: 'Decisión: approve (aprobar), reject (rechazar) o cancel (anular).',
          },
          amount_approved: {
            type: 'number',
            description:
              'Monto aprobado (solo al aprobar; por defecto el solicitado).',
          },
          installments: {
            type: 'number',
            description: 'Número de cuotas (solo al aprobar; por defecto las pedidas).',
          },
          notes: {
            type: 'string',
            description: 'Notas (opcional; solo se guardan al aprobar).',
          },
          payment_source: {
            type: 'string',
            description:
              'De dónde sale el dinero, obligatorio al aprobar: cash (caja), bank (banco) u other (otro medio). Pregúntalo, no lo supongas.',
          },
          bank_account_id: {
            type: 'number',
            description:
              'ID de la cuenta bancaria de la que sale (solo con bank y si la tienda tiene cuentas).',
          },
        },
        required: ['advance_id', 'action'],
      },
      requiredPermissions: [ADVANCES_APPROVE, ADVANCES_MANAGE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args): Promise<ToolPreview> => {
        const advanceId = toPositiveInt(args.advance_id);
        if (!advanceId) {
          return {
            status: 'error',
            target: 'Decidir anticipo',
            changes: [],
            message:
              'advance_id inválido: debe ser un entero positivo. Lista los anticipos con list_employee_advances.',
          };
        }
        if (!['approve', 'reject', 'cancel'].includes(args.action)) {
          return {
            status: 'error',
            target: 'Decidir anticipo',
            changes: [],
            message:
              'action inválida: usa approve, reject o cancel. Revisa el anticipo con list_employee_advances.',
          };
        }
        const validated = toValidatedDto(DecideAdvanceDto, {
          ...(args.amount_approved !== undefined && {
            amount_approved: args.amount_approved,
          }),
          ...(args.installments !== undefined && {
            installments: args.installments,
          }),
          ...(args.notes !== undefined && { notes: args.notes }),
          ...advanceMoneyArgs(args),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Decidir anticipo',
            changes: [],
            message: `${validated.message} Revisa amount_approved, installments, notes, payment_source y bank_account_id.`,
          };
        }
        if (args.action === 'approve' && !validated.dto.payment_source) {
          return {
            status: 'error',
            target: 'Decidir anticipo',
            changes: [],
            message: `${ADVANCE_MONEY_MISSING} ${ADVANCE_MONEY_HINT}`,
          };
        }
        let advance: AdvanceRow;
        try {
          advance = await advancesService.findOne(advanceId);
        } catch (error) {
          return {
            status: 'error',
            target: 'Decidir anticipo',
            changes: [],
            message: `No pude leer el anticipo #${advanceId}: ${describeReadError(error)} Verifica el ID con list_employee_advances.`,
          };
        }
        const needsPending = args.action !== 'cancel';
        const cancellable = ['pending', 'approved', 'repaying'].includes(
          advance.status,
        );
        if ((needsPending && advance.status !== 'pending') || (!needsPending && !cancellable)) {
          return {
            status: 'error',
            target: 'Decidir anticipo',
            changes: [],
            message:
              `El anticipo #${advanceId} está en '${advance.status}' y '${args.action}' ` +
              (needsPending
                ? 'exige pending.'
                : 'exige un anticipo no terminal (pending/approved/repaying).') +
              ' Revisa el estado con list_employee_advances.',
          };
        }
        let moneyFrom: string | undefined;
        if (args.action === 'approve') {
          const source = validated.dto.payment_source!;
          moneyFrom = ADVANCE_MONEY_LABELS[source];
          if (source === 'bank') {
            try {
              const bank = await advanceBankAccount(
                advancesService,
                validated.dto.bank_account_id,
              );
              if (bank.missing) {
                return {
                  status: 'error',
                  target: 'Decidir anticipo',
                  changes: [],
                  message: bank.missing,
                };
              }
              if (bank.label) moneyFrom = `Banco: ${bank.label}`;
            } catch (error) {
              return {
                status: 'error',
                target: 'Decidir anticipo',
                changes: [],
                message: `No pude leer las cuentas bancarias de la tienda: ${describeReadError(error)} Intenta de nuevo.`,
              };
            }
          }
        }
        // QUI-1399: anular uno ya entregado mueve dinero; se dice antes de confirmar.
        const returned =
          args.action === 'cancel' && advance.status !== 'pending'
            ? toNumberOrNull(advance.amount_pending)
            : null;
        const returnsToCash =
          'delivered_from_cash' in advance && advance.delivered_from_cash === true;
        const actionLabel =
          args.action === 'approve'
            ? 'Aprobar'
            : args.action === 'reject'
              ? 'Rechazar'
              : 'Anular';
        return {
          status: 'ok',
          target: `${actionLabel} anticipo #${advanceId} · ${advance.employee ? employeeDisplayName(advance.employee) : `empleado #${advance.employee_id}`} · solicitado ${toNumberOrNull(advance.amount_requested)}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: advance.status,
              to:
                args.action === 'approve'
                  ? 'approved'
                  : args.action === 'reject'
                    ? 'rejected'
                    : 'cancelled',
            },
            ...(args.action === 'approve'
              ? [
                  {
                    field: 'monto_aprobado',
                    label: 'Monto aprobado',
                    from: null,
                    to:
                      validated.dto.amount_approved ??
                      toNumberOrNull(advance.amount_requested),
                  },
                  {
                    field: 'cuotas',
                    label: 'Cuotas',
                    from: null,
                    to:
                      validated.dto.installments ??
                      (advance as any).installments,
                  },
                  {
                    field: 'sale_de',
                    label: 'El dinero sale de',
                    from: null,
                    to: moneyFrom,
                  },
                ]
              : []),
            ...(returned !== null
              ? [
                  {
                    field: 'pendiente',
                    label: 'Pendiente del empleado',
                    from: returned,
                    to: 0,
                  },
                  {
                    field: 'vuelve_a',
                    label: 'Ese dinero vuelve a',
                    from: null,
                    to: returnsToCash
                      ? 'La caja de donde salió o, si ya cerró, la que tengas abierta'
                      : 'Ninguna caja: no salió de una',
                  },
                ]
              : []),
          ],
          message:
            returned !== null
              ? `El anticipo admite esta decisión. Anular da por devuelto todo lo pendiente y no se puede deshacer. ${
                  returnsToCash
                    ? 'El dinero vuelve a la caja.'
                    : 'No entra dinero a ninguna caja; si lo recibiste en la caja, regístralo como pago.'
                } Confirma solo si el empleado ya lo devolvió.`
              : 'El anticipo admite esta decisión. Aprobar arma las cuotas que se descuentan por nómina.',
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const advanceId = toPositiveInt(args.advance_id);
        if (!advanceId) {
          return writeToolError(
            'advance_id inválido: debe ser un entero positivo.',
            'Lista los anticipos con list_employee_advances.',
          );
        }
        if (!['approve', 'reject', 'cancel'].includes(args.action)) {
          return writeToolError(
            'action inválida: usa approve, reject o cancel.',
            'Revisa el anticipo con list_employee_advances.',
          );
        }
        const validated = toValidatedDto(DecideAdvanceDto, {
          ...(args.amount_approved !== undefined && {
            amount_approved: args.amount_approved,
          }),
          ...(args.installments !== undefined && {
            installments: args.installments,
          }),
          ...(args.notes !== undefined && { notes: args.notes }),
          ...advanceMoneyArgs(args),
        });
        if (!validated.ok) {
          return writeToolError(
            validated.message,
            'Revisa amount_approved, installments, notes, payment_source y bank_account_id.',
          );
        }
        if (args.action === 'approve' && !validated.dto.payment_source) {
          return writeToolError(ADVANCE_MONEY_MISSING, ADVANCE_MONEY_HINT);
        }
        try {
          const advance = await advancesService.findOne(advanceId);
          const needsPending = args.action !== 'cancel';
          const cancellable = ['pending', 'approved', 'repaying'].includes(
            advance.status,
          );
          if (
            (needsPending && advance.status !== 'pending') ||
            (!needsPending && !cancellable)
          ) {
            return writeToolError(
              `El anticipo #${advanceId} ya está en '${advance.status}': '${args.action}' ya no aplica.`,
              'Revisa el estado con list_employee_advances.',
            );
          }
          const updated =
            args.action === 'approve'
              ? await advancesService.approve(advanceId, validated.dto)
              : args.action === 'reject'
                ? await advancesService.reject(advanceId)
                : await advancesService.cancel(advanceId);
          return JSON.stringify({
            ...projectAdvance(updated),
            ...(await readBack(
              () => advancesService.findOne(advanceId),
              (saved) => {
                const advance = projectAdvance(saved);
                return {
                  ...advance,
                  status: statusLabel(ADVANCE_STATUS_LABELS, advance.status),
                };
              },
              'list_employee_advances',
            )),
          });
        } catch (error) {
          return writeToolError(
            `No pude decidir el anticipo #${advanceId}: ${describeReadError(error)}`,
            'Revisa el estado con list_employee_advances.',
          );
        }
      },
    },

    // ─── F-65: calculate_settlement (write) ──────────────────────────────
    {
      name: 'calculate_settlement',
      version: '1',
      domain: 'payroll',
      description:
        'Calcula la liquidación final de un empleado que se retira: prestaciones, vacaciones e indemnización si aplica. Úsala para «liquida a Marta, renunció el 15». No la uses para la nómina del mes (calculate_payroll) ni para aprobar la liquidación (approve_settlement). Requiere empleado activo (míralo con get_employee) y sin otra liquidación en curso. Queda calculada; aprobar y pagar (pay_settlement) son pasos aparte. Devuelve valores, deducciones, neto, pasos del cálculo y alertas.',
      parameters: {
        type: 'object',
        properties: {
          employee_id: { type: 'number', description: 'ID del empleado.' },
          termination_date: {
            type: 'string',
            description: 'Fecha de retiro (ISO 8601).',
          },
          termination_reason: {
            type: 'string',
            description:
              'Motivo: voluntary_resignation, just_cause, without_just_cause, mutual_agreement, contract_expiry, retirement, death.',
          },
          pending_salary_days: {
            type: 'number',
            description: 'Días de salario pendientes (opcional).',
          },
          vacation_days_taken: {
            type: 'number',
            description:
              'Días hábiles de vacaciones ya disfrutados o pagados en todo el contrato (opcional). Sin él se restan los registrados en la nómina.',
          },
          contract_end_date: {
            type: 'string',
            description:
              'Fin del contrato a término fijo, base de indemnización anticipada (ISO 8601, opcional).',
          },
          notes: { type: 'string', description: 'Notas (opcional).' },
        },
        required: ['employee_id', 'termination_date', 'termination_reason'],
      },
      requiredPermissions: [SETTLEMENTS_CREATE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args): Promise<ToolPreview> => {
        const validated = toValidatedDto(CreateSettlementDto, {
          employee_id: args.employee_id,
          termination_date: args.termination_date,
          termination_reason: args.termination_reason,
          ...(args.pending_salary_days !== undefined && {
            pending_salary_days: args.pending_salary_days,
          }),
          ...(args.vacation_days_taken !== undefined && {
            vacation_days_taken: args.vacation_days_taken,
          }),
          ...(args.contract_end_date !== undefined && {
            contract_end_date: args.contract_end_date,
          }),
          ...(args.notes !== undefined && { notes: args.notes }),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Liquidar empleado',
            changes: [],
            message: `${validated.message} Revisa employee_id, termination_date ISO y termination_reason.`,
          };
        }
        let employee: EmployeeRow;
        try {
          employee = await employeesService.findOne(
            validated.dto.employee_id,
          );
        } catch (error) {
          return {
            status: 'error',
            target: 'Liquidar empleado',
            changes: [],
            message: `No pude leer el empleado #${validated.dto.employee_id}: ${describeReadError(error)} Verifica el ID con list_employees.`,
          };
        }
        if ((employee as any).status !== 'active') {
          return {
            status: 'error',
            target: 'Liquidar empleado',
            changes: [],
            message: `${employeeDisplayName(employee)} no está activo (estado '${(employee as any).status}'): solo se liquida personal activo. Verifica la ficha con get_employee.`,
          };
        }
        const dto = validated.dto;
        return {
          status: 'ok',
          target: `Liquidar a ${employeeDisplayName(employee)} · retiro ${dto.termination_date}`,
          changes: [
            {
              field: 'motivo',
              label: 'Motivo de retiro',
              from: null,
              to: dto.termination_reason,
            },
            {
              field: 'contrato',
              label: 'Contrato',
              from: null,
              to: (employee as any).contract_type ?? null,
            },
            {
              field: 'salario_base',
              label: 'Salario base',
              from: null,
              to: toNumberOrNull((employee as any).base_salary),
            },
            ...(dto.vacation_days_taken !== undefined
              ? [
                  {
                    field: 'vacaciones_disfrutadas',
                    label: 'Días de vacaciones ya disfrutados',
                    from: null,
                    to: dto.vacation_days_taken,
                  },
                ]
              : []),
          ],
          message:
            'El empleado está activo. La liquidación queda calculada; aprobarla y pagarla son pasos aparte.',
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const validated = toValidatedDto(CreateSettlementDto, {
          employee_id: args.employee_id,
          termination_date: args.termination_date,
          termination_reason: args.termination_reason,
          ...(args.pending_salary_days !== undefined && {
            pending_salary_days: args.pending_salary_days,
          }),
          ...(args.vacation_days_taken !== undefined && {
            vacation_days_taken: args.vacation_days_taken,
          }),
          ...(args.contract_end_date !== undefined && {
            contract_end_date: args.contract_end_date,
          }),
          ...(args.notes !== undefined && { notes: args.notes }),
        });
        if (!validated.ok) {
          return writeToolError(
            validated.message,
            'Revisa employee_id, termination_date ISO y termination_reason.',
          );
        }
        try {
          const employee = await employeesService.findOne(
            validated.dto.employee_id,
          );
          if ((employee as any).status !== 'active') {
            return writeToolError(
              `${employeeDisplayName(employee)} ya no está activo (estado '${(employee as any).status}').`,
              'Verifica la ficha con get_employee.',
            );
          }
          const created = await settlementFlowService.createAndCalculate(
            validated.dto,
          );
          return JSON.stringify({
            ...projectSettlement(created),
            ...(await readSavedSettlement(created.id)),
          });
        } catch (error) {
          return writeToolError(
            `No pude calcular la liquidación: ${describeReadError(error)}`,
            'Verifica que el empleado esté activo y sin liquidación abierta (get_employee).',
          );
        }
      },
    },

    // ─── F-66: approve_settlement (write) ────────────────────────────────
    {
      name: 'approve_settlement',
      version: '1',
      domain: 'payroll',
      irreversible: true,
      description:
        'Aprueba una liquidación ya calculada; no se puede deshacer. Úsala para «aprueba la liquidación de Marta». No la uses para calcularla (calculate_settlement) ni para pagarla (pay_settlement). Requiere que esté calculada y que hayas revisado contrato y motivo de retiro (get_employee); si se calculó con reglas anteriores hay que recalcularla en Nómina › Liquidaciones. Devuelve la liquidación aprobada.',
      parameters: {
        type: 'object',
        properties: {
          settlement_id: {
            type: 'number',
            description: 'ID de la liquidación calculada (sale de list_settlements).',
          },
          notes: { type: 'string', description: 'Notas (opcional).' },
        },
        required: ['settlement_id'],
      },
      requiredPermissions: [SETTLEMENTS_MANAGE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args): Promise<ToolPreview> => {
        const settlementId = toPositiveInt(args.settlement_id);
        if (!settlementId) {
          return {
            status: 'error',
            target: 'Aprobar liquidación',
            changes: [],
            message:
              'settlement_id inválido: debe ser un entero positivo. Búscala en Nómina › Liquidaciones.',
          };
        }
        let settlement: SettlementRow;
        try {
          settlement = await settlementsService.findOne(settlementId);
        } catch (error) {
          return {
            status: 'error',
            target: 'Aprobar liquidación',
            changes: [],
            message: `No pude leer la liquidación #${settlementId}: ${describeReadError(error)} Revísala en Nómina › Liquidaciones o calcúlala con calculate_settlement.`,
          };
        }
        const row = settlement as any;
        if (row.status !== 'calculated') {
          return {
            status: 'error',
            target: 'Aprobar liquidación',
            changes: [],
            message: `La liquidación ${row.settlement_number ?? `#${settlementId}`} está en '${row.status}' y aprobar exige 'calculated'. Calcúlala con calculate_settlement.`,
          };
        }
        return {
          status: 'ok',
          target: `Aprobar liquidación ${row.settlement_number ?? `#${settlementId}`} · ${row.employee ? employeeDisplayName(row.employee) : `empleado #${row.employee_id}`}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: 'calculated',
              to: 'approved',
            },
            {
              field: 'neto_a_pagar',
              label: 'Neto a pagar',
              from: null,
              to: toNumberOrNull(row.net_settlement),
            },
            ...(row.indemnification != null &&
            Number(row.indemnification) > 0
              ? [
                  {
                    field: 'indemnizacion',
                    label: 'Indemnización',
                    from: null,
                    to: toNumberOrNull(row.indemnification),
                  },
                ]
              : []),
          ],
          message:
            'La liquidación está calculada. Pagarla es el paso siguiente. El gasto queda el día en que se aprueba; para dejarlo en el mes del retiro o en otra fecha, apruébala en Nómina › Liquidaciones.',
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const settlementId = toPositiveInt(args.settlement_id);
        if (!settlementId) {
          return writeToolError(
            'settlement_id inválido: debe ser un entero positivo.',
            'Busca la liquidación en Nómina › Liquidaciones.',
          );
        }
        const validated = toValidatedDto(ApproveSettlementDto, {
          ...(args.notes !== undefined && { notes: args.notes }),
        });
        if (!validated.ok) {
          return writeToolError(validated.message, 'Revisa las notas.');
        }
        try {
          const settlement = (await settlementsService.findOne(
            settlementId,
          )) as any;
          if (settlement.status !== 'calculated') {
            return writeToolError(
              `La liquidación ${settlement.settlement_number ?? `#${settlementId}`} ya está en '${settlement.status}': aprobar exige 'calculated'.`,
              'Calcúlala con calculate_settlement.',
            );
          }
          const updated = await settlementFlowService.approve(
            settlementId,
            validated.dto,
          );
          return JSON.stringify({
            ...projectSettlement(updated),
            ...(await readSavedSettlement(settlementId)),
          });
        } catch (error) {
          return writeToolError(
            `No pude aprobar la liquidación #${settlementId}: ${describeReadError(error)}`,
            'Antes de hacer nada más, revisa en qué estado quedó en Nómina › Liquidaciones.',
          );
        }
      },
    },

    // ─── F-67: pay_settlement (write) ────────────────────────────────────
    {
      name: 'pay_settlement',
      version: '1',
      domain: 'payroll',
      description:
        'Paga una liquidación aprobada y en la misma operación deja al empleado retirado; no se puede deshacer. Úsala para «paga la liquidación de Marta». No la uses para aprobarla (approve_settlement) ni para pagar la nómina del mes (pay_payroll). Requiere que la liquidación esté aprobada. Devuelve la liquidación pagada.',
      parameters: {
        type: 'object',
        properties: {
          settlement_id: {
            type: 'number',
            description: 'ID de la liquidación aprobada a pagar (sale de list_settlements).',
          },
        },
        required: ['settlement_id'],
      },
      requiredPermissions: [SETTLEMENTS_MANAGE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      irreversible: true,
      preview: async (args): Promise<ToolPreview> => {
        const settlementId = toPositiveInt(args.settlement_id);
        if (!settlementId) {
          return {
            status: 'error',
            target: 'Pagar liquidación',
            changes: [],
            message:
              'settlement_id inválido: debe ser un entero positivo. Búscala en Nómina › Liquidaciones.',
          };
        }
        let settlement: SettlementRow;
        try {
          settlement = await settlementsService.findOne(settlementId);
        } catch (error) {
          return {
            status: 'error',
            target: 'Pagar liquidación',
            changes: [],
            message: `No pude leer la liquidación #${settlementId}: ${describeReadError(error)} Revísala en Nómina › Liquidaciones.`,
          };
        }
        const row = settlement as any;
        if (row.status !== 'approved') {
          return {
            status: 'error',
            target: 'Pagar liquidación',
            changes: [],
            message: `La liquidación ${row.settlement_number ?? `#${settlementId}`} está en '${row.status}' y pagar exige 'approved'. Apruébala con approve_settlement.`,
          };
        }
        return {
          status: 'ok',
          target: `Pagar liquidación ${row.settlement_number ?? `#${settlementId}`} · ${row.employee ? employeeDisplayName(row.employee) : `empleado #${row.employee_id}`}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: 'approved',
              to: 'paid',
            },
            {
              field: 'neto_pagado',
              label: 'Neto pagado',
              from: null,
              to: toNumberOrNull(row.net_settlement),
            },
            {
              field: 'empleado',
              label: 'Empleado',
              from: 'active',
              to: 'terminated',
            },
          ],
          message:
            'La liquidación está aprobada. Al pagar, el empleado queda retirado en la misma operación.',
          domain: 'payroll',
        };
      },
      handler: async (args) => {
        const settlementId = toPositiveInt(args.settlement_id);
        if (!settlementId) {
          return writeToolError(
            'settlement_id inválido: debe ser un entero positivo.',
            'Busca la liquidación en Nómina › Liquidaciones.',
          );
        }
        try {
          const settlement = (await settlementsService.findOne(
            settlementId,
          )) as any;
          if (settlement.status !== 'approved') {
            return writeToolError(
              `La liquidación ${settlement.settlement_number ?? `#${settlementId}`} ya está en '${settlement.status}': pagar exige 'approved'.`,
              'Apruébala con approve_settlement.',
            );
          }
          const updated = await settlementFlowService.pay(settlementId);
          return JSON.stringify({
            ...projectSettlement(updated),
            ...(await readSavedSettlement(settlementId)),
          });
        } catch (error) {
          return writeToolError(
            `No pude pagar la liquidación #${settlementId}: ${describeReadError(error)}`,
            'Antes de hacer nada más, revisa en qué estado quedó en Nómina › Liquidaciones.',
          );
        }
      },
    },

    // ─── F-69: get_pila_flatfile (read) ─────────────────────────────────
    {
      name: 'get_pila_flatfile',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Genera el archivo plano PILA del mes para subirlo al operador de seguridad social. Úsala para «sácame el archivo PILA de agosto». No la uses para solo ver cuánto hay que pagar (get_pila_report) ni para el archivo del banco (export_payroll_ach). Requiere año y mes. Cada vez queda registrado en el historial y anula el registro anterior del mismo mes. Devuelve nombre, número de cotizantes y contenido. El formato aún no está validado contra un operador certificado: valídalo antes de usarlo.',
      parameters: {
        type: 'object',
        properties: {
          year: {
            type: 'number',
            description: 'Año del período (2020-2099).',
          },
          month: {
            type: 'number',
            description: 'Mes del período (1-12).',
          },
        },
        required: ['year', 'month'],
      },
      requiredPermissions: [PAYROLL_RUNS_READ],
      handler: async (args, context: ToolExecutionContext) => {
        const validated = toValidatedDto(QueryPilaReportDto, {
          year: args.year,
          month: args.month,
        });
        if (!validated.ok) {
          return readToolError(
            validated.message,
            'Indica year (2020-2099) y month (1-12) del período.',
          );
        }
        try {
          const flat = await pilaReportService.generateFlatFile(
            validated.dto.year,
            validated.dto.month,
            toPositiveInt(context.store_id),
          );
          return JSON.stringify({
            filename: flat.filename,
            cotizantes: flat.cotizantes,
            // Always whole: asking again would register the file twice.
            content: flat.content,
            layout_warning: PILA_LAYOUT_WARNING,
          });
        } catch (error) {
          return readToolError(
            `No pude generar el plano PILA: ${describeReadError(error)}`,
            'Verifica que existan nóminas calculadas o posteriores en el período.',
          );
        }
      },
    },

    // ─── F-70: list_pila_submissions ─────────────────────────────────────
    {
      name: 'list_pila_submissions',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Muestra el historial de planillas PILA generadas. Úsala para «¿ya saqué la PILA de julio?». No la uses para calcular aportes (get_pila_report) ni para generar el archivo (get_pila_flatfile). No tiene requisitos; si la tienda no tiene entidad fiscal configurada sale vacío. Devuelve cada planilla con período, estado (generada, exportada o anulada), número de empleados y totales, por páginas (10 por defecto, máximo 100).',
      parameters: {
        type: 'object',
        properties: {
          year: {
            type: 'number',
            description: 'Filtra por año del período (2020-2099).',
          },
          month: {
            type: 'number',
            description: 'Filtra por mes del período (1-12).',
          },
          status: {
            type: 'string',
            description: 'Filtra por estado: generated, exported, void.',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Registros por página (por defecto 10).',
          },
        },
        required: [],
      },
      requiredPermissions: [PAYROLL_RUNS_READ],
      handler: async (args) => {
        const validated = toValidatedDto(QueryPilaSubmissionsDto, {
          ...(args.year !== undefined && { year: args.year }),
          ...(args.month !== undefined && { month: args.month }),
          ...(args.status !== undefined && { status: args.status }),
          ...(args.page !== undefined && { page: args.page }),
          ...(args.limit !== undefined && { limit: args.limit }),
        });
        if (!validated.ok) {
          return readToolError(
            validated.message,
            'Revisa los filtros (year, month, status, page, limit).',
          );
        }
        try {
          const history =
            await pilaReportService.getSubmissionHistory(validated.dto);
          const offset = (history.page - 1) * history.limit;
          return JSON.stringify({
            data: history.data.map((row) => ({
              id: row.id,
              period_year: row.period_year,
              period_month: row.period_month,
              status: row.status,
              employees_count: row.employees_count,
              total_earnings: row.total_earnings,
              total_contributions: row.total_contributions,
              exported_at: row.exported_at,
              voided_at: row.voided_at,
              void_reason: row.void_reason,
            })),
            page: history.page,
            limit: history.limit,
            ...pageInfo({
              shown: history.data.length,
              total: history.total,
              offset,
              next: `page=${history.page + 1}`,
            }),
          });
        } catch (error) {
          return readToolError(
            `No pude listar las planillas PILA: ${describeReadError(error)}`,
            'Reintenta sin filtros.',
          );
        }
      },
    },
  ];
}
