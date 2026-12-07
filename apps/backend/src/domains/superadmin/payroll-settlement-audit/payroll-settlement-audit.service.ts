import { Injectable } from '@nestjs/common';
import { Prisma, settlement_status_enum } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { getDefaultPayrollRules } from '../../store/payroll/calculation/colombian-rules';
import { SettlementCalculationService } from '../../store/payroll/settlements/settlement-calculation.service';
import { PayrollRules } from '../../store/payroll/calculation/interfaces/payroll-rules.interface';
import { buildReportBuffer } from '../../../common/reports/report-builder';
import { buildReportPdf } from '../../../common/reports/report-pdf';
import { buildReportFilename } from '../../../common/reports/report-response.util';
import { ReportColumn } from '../../../common/reports/report-column.types';
import { DEFAULT_STORE_TIMEZONE } from '../../../common/utils/store-timezone.util';
import { SettlementDifferencesQueryDto } from './dto/settlement-differences-query.dto';
import {
  SETTLEMENT_CONCEPTS,
  SETTLEMENT_DEFECT_LABELS,
  SettlementConcepts,
  computeExpectedSettlement,
  diffSettlement,
} from './settlement-differences.calc';

/** Explicit cap: the report reads the full range, never one page. */
export const SETTLEMENT_DIFFERENCES_MAX_ROWS = 10_000;

const PAID_STATUSES = ['approved', 'paid'] as const;
const PENDING_STATUSES = ['draft', 'calculated'] as const;

const STATUS_LABELS: Record<string, string> = {
  draft: 'Borrador',
  calculated: 'Calculada',
  approved: 'Aprobada',
  paid: 'Pagada',
};

const TERMINATION_REASON_LABELS: Record<string, string> = {
  voluntary_resignation: 'Renuncia voluntaria',
  just_cause: 'Despido con justa causa',
  without_just_cause: 'Despido sin justa causa',
  mutual_agreement: 'Mutuo acuerdo',
  contract_expiry: 'Fin de contrato',
  retirement: 'Pensión',
  death: 'Fallecimiento',
};

export type DifferenceDirection = 'owed' | 'overpaid' | 'none';

const EARLIER_VERSION_LABEL = 'Calculada con una versión anterior';

const DIRECTION_LABELS: Record<DifferenceDirection, string> = {
  owed: 'A favor del empleado',
  overpaid: 'Pagado de más',
  none: 'Sin diferencia',
};

export interface SettlementDifferenceRow {
  settlement_id: number;
  settlement_number: string;
  status: string;
  status_label: string;
  organization_id: number;
  organization_name: string;
  store_name: string;
  employee_id: number;
  employee_name: string;
  employee_document: string;
  termination_date: Date;
  termination_reason_label: string;
  salary_type_label: string;
  base_salary: number;
  enjoyed_vacation_days: number;
  paid: SettlementConcepts & { total: number };
  expected: SettlementConcepts & { total: number };
  difference: SettlementConcepts & { total: number };
  direction: DifferenceDirection;
  direction_label: string;
  defects: string[];
  defects_label: string;
}

export interface SettlementDifferenceEmployeeRow {
  organization_name: string;
  employee_name: string;
  employee_document: string;
  settlements: number;
  paid_total: number;
  expected_total: number;
  difference_total: number;
  direction_label: string;
}

export interface SettlementDifferencesSummary {
  settlements: number;
  employees: number;
  with_difference: number;
  owed_count: number;
  owed_total: number;
  overpaid_count: number;
  overpaid_total: number;
  paid_total: number;
  expected_total: number;
  net_difference: number;
  truncated: boolean;
}

export interface SettlementDifferencesReport {
  rows: SettlementDifferenceRow[];
  by_employee: SettlementDifferenceEmployeeRow[];
  summary: SettlementDifferencesSummary;
}

export interface SettlementDifferencesFile {
  buffer: Buffer;
  filename: string;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function directionOf(total: number): DifferenceDirection {
  if (total > 0) return 'owed';
  if (total < 0) return 'overpaid';
  return 'none';
}

const CONCEPT_HEADERS: Record<(typeof SETTLEMENT_CONCEPTS)[number], string> = {
  severance: 'Cesantías',
  severance_interest: 'Intereses cesantías',
  bonus: 'Prima',
  vacation: 'Vacaciones',
  indemnification: 'Indemnización',
};

/**
 * QUI-1126 · Super-admin-only, read-only report of the differences between
 * what each final settlement paid and what it should have paid with the four
 * verified defects corrected. It reads across organizations through the
 * unscoped global client with explicit organization predicates, and never
 * writes: neither the calculation nor the data change until the accountant
 * validates this report.
 */
@Injectable()
export class PayrollSettlementAuditService {
  /** Live formula (pure, no dependencies) to tell old-version differences apart. */
  private readonly live_calculation = new SettlementCalculationService();

  constructor(private readonly prisma: GlobalPrismaService) {}

  async getDifferences(
    query: SettlementDifferencesQueryDto,
  ): Promise<SettlementDifferencesReport> {
    const statuses: settlement_status_enum[] = query.include_pending
      ? [...PAID_STATUSES, ...PENDING_STATUSES]
      : [...PAID_STATUSES];

    const where: Prisma.payroll_settlementsWhereInput = {
      status: { in: statuses },
    };
    if (query.organization_id) where.organization_id = query.organization_id;
    if (query.date_from || query.date_to) {
      where.termination_date = {
        ...(query.date_from ? { gte: new Date(`${query.date_from}T00:00:00.000Z`) } : {}),
        ...(query.date_to ? { lte: new Date(`${query.date_to}T23:59:59.999Z`) } : {}),
      };
    }

    const settlements = await this.prisma.payroll_settlements.findMany({
      where,
      orderBy: [{ termination_date: 'desc' }, { id: 'desc' }],
      take: SETTLEMENT_DIFFERENCES_MAX_ROWS + 1,
      include: {
        organization: { select: { name: true, legal_name: true } },
        store: { select: { name: true } },
        employee: {
          select: {
            first_name: true,
            last_name: true,
            document_type: true,
            document_number: true,
            salary_type: true,
            contract_end_date: true,
          },
        },
      },
    });
    const truncated = settlements.length > SETTLEMENT_DIFFERENCES_MAX_ROWS;
    const page = settlements.slice(0, SETTLEMENT_DIFFERENCES_MAX_ROWS);

    const enjoyed_by_settlement = await this.loadEnjoyedVacationDays(page);
    const rules_cache = new Map<string, Promise<PayrollRules>>();

    const rows: SettlementDifferenceRow[] = [];
    for (const s of page) {
      const year = s.termination_date.getUTCFullYear();
      const key = `${s.organization_id}:${s.store_id ?? ''}:${year}`;
      if (!rules_cache.has(key)) {
        rules_cache.set(key, this.resolveRules(year, s.organization_id, s.store_id));
      }
      const rules = await rules_cache.get(key)!;

      const detail = (s.calculation_detail ?? {}) as Record<string, unknown>;
      const enjoyed_in_settlement = Number(detail.enjoyed_vacation_days) || 0;
      const enjoyed_vacation_days =
        (enjoyed_by_settlement.get(s.id) ?? 0) + enjoyed_in_settlement;

      const expected = computeExpectedSettlement({
        base_salary: Number(s.base_salary),
        hire_date: s.hire_date,
        termination_date: s.termination_date,
        termination_reason: s.termination_reason,
        contract_type: s.contract_type,
        contract_end_date: s.employee.contract_end_date,
        salary_type: s.employee.salary_type,
        enjoyed_vacation_days,
        rules,
      });
      const paid: SettlementConcepts = {
        severance: Number(s.severance),
        severance_interest: Number(s.severance_interest),
        bonus: Number(s.bonus),
        vacation: Number(s.vacation),
        indemnification: Number(s.indemnification),
      };
      const diff = diffSettlement(paid, expected.concepts);
      const direction = directionOf(diff.difference.total);
      // Only list the defects that actually move money on this settlement,
      // plus a note when the stored values do not match today's formula
      // (settlement calculated with an earlier version of the code).
      const defect_labels: string[] =
        direction === 'none'
          ? []
          : expected.defects.map((d) => SETTLEMENT_DEFECT_LABELS[d]);
      if (direction !== 'none' && this.differsFromLiveFormula(s, rules, paid)) {
        defect_labels.push(EARLIER_VERSION_LABEL);
      }

      rows.push({
        settlement_id: s.id,
        settlement_number: s.settlement_number,
        status: s.status,
        status_label: STATUS_LABELS[s.status] ?? 'Sin estado',
        organization_id: s.organization_id,
        organization_name: s.organization.legal_name || s.organization.name,
        store_name: s.store?.name ?? 'Organización',
        employee_id: s.employee_id,
        employee_name: `${s.employee.first_name} ${s.employee.last_name}`.trim(),
        employee_document: `${s.employee.document_type} ${s.employee.document_number}`.trim(),
        termination_date: s.termination_date,
        termination_reason_label:
          TERMINATION_REASON_LABELS[s.termination_reason] ?? 'Sin motivo',
        salary_type_label: s.employee.salary_type === 'integral' ? 'Integral' : 'Ordinario',
        base_salary: Number(s.base_salary),
        enjoyed_vacation_days,
        paid: diff.paid,
        expected: diff.expected,
        difference: diff.difference,
        direction,
        direction_label: DIRECTION_LABELS[direction],
        defects: defect_labels,
        defects_label: defect_labels.join(' · '),
      });
    }

    return {
      rows,
      by_employee: this.groupByEmployee(rows),
      summary: this.summarize(rows, truncated),
    };
  }

  async exportDifferences(
    query: SettlementDifferencesQueryDto,
    format: 'xlsx' | 'pdf',
  ): Promise<SettlementDifferencesFile> {
    const report = await this.getDifferences(query);
    const tz = DEFAULT_STORE_TIMEZONE;
    const generatedAt = new Date();
    const filename = buildReportFilename('diferencias_liquidaciones', {
      date: generatedAt,
      tz,
      extension: format,
    });
    const filters = this.filterLabels(query, report);

    if (format === 'xlsx') {
      const buffer = await buildReportBuffer({
        sheets: [
          {
            name: 'Por liquidación',
            columns: SETTLEMENT_DETAIL_COLUMNS,
            rows: report.rows.map(flattenRow),
            totals: detailTotals(report.rows),
            tz,
          },
          {
            name: 'Por empleado',
            columns: EMPLOYEE_COLUMNS,
            rows: report.by_employee as unknown as Record<string, unknown>[],
            totals: {
              employee_name: 'Total',
              settlements: report.summary.settlements,
              paid_total: report.summary.paid_total,
              expected_total: report.summary.expected_total,
              difference_total: report.summary.net_difference,
            },
            tz,
          },
          {
            name: 'Criterios',
            columns: CRITERIA_COLUMNS,
            rows: [...CRITERIA_ROWS, ...filters.map((f) => ({ item: 'Filtro', detail: f }))],
            tz,
          },
        ],
      });
      return { buffer, filename };
    }

    const buffer = await buildReportPdf({
      title: 'Diferencias en liquidaciones definitivas',
      company: { name: 'Vendix · uso interno con el contador' },
      period: this.periodLabel(query),
      filters,
      generatedAt,
      tz,
      columns: SETTLEMENT_PDF_COLUMNS,
      rows: report.rows.map(flattenRow),
      totals: detailTotals(report.rows),
    });
    return { buffer, filename };
  }

  private differsFromLiveFormula(
    s: {
      base_salary: Prisma.Decimal;
      hire_date: Date;
      termination_date: Date;
      termination_reason: string;
      contract_type: string;
      employee: { contract_end_date: Date | null };
    },
    rules: PayrollRules,
    paid: SettlementConcepts,
  ): boolean {
    const live = this.live_calculation.calculateSettlement({
      base_salary: Number(s.base_salary),
      hire_date: s.hire_date,
      termination_date: s.termination_date,
      termination_reason: s.termination_reason,
      contract_type: s.contract_type,
      contract_end_date: s.employee.contract_end_date ?? undefined,
      rules,
    });
    return SETTLEMENT_CONCEPTS.some(
      (c) => Math.abs(live[c] - paid[c]) > 0.01,
    );
  }

  /**
   * Vacation days enjoyed during each employment: applied `vacation` novelties
   * of the employee between the hire date and the termination date.
   */
  private async loadEnjoyedVacationDays(
    settlements: Array<{
      id: number;
      organization_id: number;
      employee_id: number;
      hire_date: Date;
      termination_date: Date;
    }>,
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (settlements.length === 0) return result;

    const novelties = await this.prisma.payroll_novelties.findMany({
      where: {
        employee_id: { in: [...new Set(settlements.map((s) => s.employee_id))] },
        novelty_type: 'vacation',
        status: 'applied',
      },
      select: {
        organization_id: true,
        employee_id: true,
        date_start: true,
        date_end: true,
        days: true,
      },
    });

    for (const s of settlements) {
      let days = 0;
      for (const n of novelties) {
        if (n.employee_id !== s.employee_id) continue;
        if (n.organization_id !== s.organization_id) continue;
        if (n.date_start < s.hire_date || n.date_start > s.termination_date) continue;
        days += noveltyDays(n.days, n.date_start, n.date_end);
      }
      result.set(s.id, round(days));
    }
    return result;
  }

  /**
   * Same precedence as PayrollRulesService.getRulesForYear (system defaults,
   * then organization, then store), resolved with explicit ids because the
   * super admin has no tenant context.
   */
  private async resolveRules(
    year: number,
    organization_id: number,
    store_id: number | null,
  ): Promise<PayrollRules> {
    const [system, org_settings, store_settings] = await Promise.all([
      this.prisma.payroll_system_defaults.findFirst({
        where: { year, is_published: true },
      }),
      this.prisma.organization_settings.findUnique({
        where: { organization_id },
        select: { settings: true },
      }),
      store_id
        ? this.prisma.store_settings.findUnique({
            where: { store_id },
            select: { settings: true },
          })
        : Promise.resolve(null),
    ]);

    const base =
      (system?.rules as unknown as PayrollRules | null) ?? getDefaultPayrollRules(year);
    const org_rules = readYearRules(org_settings?.settings, year);
    const store_rules = readYearRules(store_settings?.settings, year);
    const merged = { ...base, ...org_rules, ...store_rules } as PayrollRules;

    return {
      ...merged,
      minimum_wage: Number(merged.minimum_wage),
      transport_subsidy: Number(merged.transport_subsidy),
      transport_subsidy_threshold: Number(merged.transport_subsidy_threshold),
      severance_interest_rate: Number(merged.severance_interest_rate),
    };
  }

  private groupByEmployee(
    rows: SettlementDifferenceRow[],
  ): SettlementDifferenceEmployeeRow[] {
    const groups = new Map<string, SettlementDifferenceEmployeeRow>();
    for (const r of rows) {
      const key = `${r.organization_id}:${r.employee_id}`;
      const g = groups.get(key) ?? {
        organization_name: r.organization_name,
        employee_name: r.employee_name,
        employee_document: r.employee_document,
        settlements: 0,
        paid_total: 0,
        expected_total: 0,
        difference_total: 0,
        direction_label: '',
      };
      g.settlements += 1;
      g.paid_total = round(g.paid_total + r.paid.total);
      g.expected_total = round(g.expected_total + r.expected.total);
      g.difference_total = round(g.difference_total + r.difference.total);
      groups.set(key, g);
    }
    return [...groups.values()].map((g) => ({
      ...g,
      direction_label: DIRECTION_LABELS[directionOf(g.difference_total)],
    }));
  }

  private summarize(
    rows: SettlementDifferenceRow[],
    truncated: boolean,
  ): SettlementDifferencesSummary {
    const owed = rows.filter((r) => r.direction === 'owed');
    const overpaid = rows.filter((r) => r.direction === 'overpaid');
    const sum = (list: SettlementDifferenceRow[], pick: (r: SettlementDifferenceRow) => number) =>
      round(list.reduce((acc, r) => acc + pick(r), 0));
    return {
      settlements: rows.length,
      employees: new Set(rows.map((r) => `${r.organization_id}:${r.employee_id}`)).size,
      with_difference: owed.length + overpaid.length,
      owed_count: owed.length,
      owed_total: sum(owed, (r) => r.difference.total),
      overpaid_count: overpaid.length,
      overpaid_total: sum(overpaid, (r) => r.difference.total),
      paid_total: sum(rows, (r) => r.paid.total),
      expected_total: sum(rows, (r) => r.expected.total),
      net_difference: sum(rows, (r) => r.difference.total),
      truncated,
    };
  }

  private periodLabel(query: SettlementDifferencesQueryDto): string | null {
    if (!query.date_from && !query.date_to) return 'Todas las fechas de retiro';
    const fmt = (v?: string) => (v ? v.split('-').reverse().join('/') : '…');
    return `Retiro: ${fmt(query.date_from)} - ${fmt(query.date_to)}`;
  }

  private filterLabels(
    query: SettlementDifferencesQueryDto,
    report: SettlementDifferencesReport,
  ): string[] {
    const filters = [
      `Estados: ${query.include_pending ? 'aprobadas, pagadas y pendientes' : 'aprobadas y pagadas'}`,
    ];
    if (query.organization_id) {
      filters.push(
        `Organización: ${report.rows[0]?.organization_name ?? 'sin liquidaciones'}`,
      );
    }
    if (report.summary.truncated) {
      filters.push(`Limitado a ${SETTLEMENT_DIFFERENCES_MAX_ROWS} liquidaciones`);
    }
    return filters;
  }
}

function readYearRules(settings: unknown, year: number): Partial<PayrollRules> {
  const rules = (settings as { payroll?: { rules?: Record<string, unknown> } } | null)
    ?.payroll?.rules?.[String(year)];
  return rules && typeof rules === 'object' ? (rules as Partial<PayrollRules>) : {};
}

/** Days of a vacation novelty: its `days`, otherwise the calendar range. */
function noveltyDays(
  days: Prisma.Decimal | null,
  date_start: Date,
  date_end: Date | null,
): number {
  if (days !== null && days !== undefined) return Number(days);
  if (!date_end) return 0;
  const ms = date_end.getTime() - date_start.getTime();
  return Math.max(Math.floor(ms / 86_400_000) + 1, 0);
}

function flattenRow(r: SettlementDifferenceRow): Record<string, unknown> {
  const flat: Record<string, unknown> = {
    organization_name: r.organization_name,
    store_name: r.store_name,
    settlement_number: r.settlement_number,
    status_label: r.status_label,
    employee_name: r.employee_name,
    employee_document: r.employee_document,
    termination_date: r.termination_date,
    termination_reason_label: r.termination_reason_label,
    salary_type_label: r.salary_type_label,
    base_salary: r.base_salary,
    enjoyed_vacation_days: r.enjoyed_vacation_days,
    paid_total: r.paid.total,
    expected_total: r.expected.total,
    difference_total: r.difference.total,
    direction_label: r.direction_label,
    defects_label: r.defects_label,
  };
  for (const c of SETTLEMENT_CONCEPTS) {
    flat[`paid_${c}`] = r.paid[c];
    flat[`expected_${c}`] = r.expected[c];
    flat[`diff_${c}`] = r.difference[c];
  }
  return flat;
}

function detailTotals(rows: SettlementDifferenceRow[]): Record<string, unknown> {
  const totals: Record<string, unknown> = { organization_name: 'Total' };
  const add = (key: string, value: number) => {
    totals[key] = round(((totals[key] as number) ?? 0) + value);
  };
  for (const r of rows) {
    add('paid_total', r.paid.total);
    add('expected_total', r.expected.total);
    add('difference_total', r.difference.total);
    for (const c of SETTLEMENT_CONCEPTS) {
      add(`paid_${c}`, r.paid[c]);
      add(`expected_${c}`, r.expected[c]);
      add(`diff_${c}`, r.difference[c]);
    }
  }
  return totals;
}

const SETTLEMENT_DETAIL_COLUMNS: ReportColumn[] = [
  { key: 'organization_name', header: 'Organización', type: 'text', width: 28 },
  { key: 'store_name', header: 'Tienda', type: 'text', width: 20 },
  { key: 'settlement_number', header: 'Liquidación', type: 'text', width: 16 },
  { key: 'status_label', header: 'Estado', type: 'text', width: 12 },
  { key: 'employee_name', header: 'Empleado', type: 'text', width: 28 },
  { key: 'employee_document', header: 'Documento', type: 'text', width: 18 },
  { key: 'termination_date', header: 'Fecha de retiro', type: 'date-only' },
  { key: 'termination_reason_label', header: 'Motivo', type: 'text', width: 22 },
  { key: 'salary_type_label', header: 'Tipo de salario', type: 'text', width: 14 },
  { key: 'base_salary', header: 'Salario base', type: 'currency' },
  { key: 'enjoyed_vacation_days', header: 'Días de vacaciones disfrutados', type: 'number' },
  ...SETTLEMENT_CONCEPTS.flatMap((c): ReportColumn[] => [
    { key: `paid_${c}`, header: `${CONCEPT_HEADERS[c]} pagado`, type: 'currency' },
    { key: `expected_${c}`, header: `${CONCEPT_HEADERS[c]} correspondía`, type: 'currency' },
    { key: `diff_${c}`, header: `${CONCEPT_HEADERS[c]} diferencia`, type: 'currency' },
  ]),
  { key: 'paid_total', header: 'Total pagado', type: 'currency' },
  { key: 'expected_total', header: 'Total que correspondía', type: 'currency' },
  { key: 'difference_total', header: 'Diferencia', type: 'currency' },
  { key: 'direction_label', header: 'Resultado', type: 'text', width: 20 },
  { key: 'defects_label', header: 'Causa', type: 'text', width: 40 },
];

const SETTLEMENT_PDF_COLUMNS: ReportColumn[] = [
  { key: 'organization_name', header: 'Organización', type: 'text' },
  { key: 'settlement_number', header: 'Liquidación', type: 'text' },
  { key: 'employee_name', header: 'Empleado', type: 'text' },
  { key: 'termination_date', header: 'Retiro', type: 'date-only' },
  { key: 'paid_total', header: 'Pagado', type: 'currency' },
  { key: 'expected_total', header: 'Correspondía', type: 'currency' },
  { key: 'difference_total', header: 'Diferencia', type: 'currency' },
  { key: 'defects_label', header: 'Causa', type: 'text' },
];

const EMPLOYEE_COLUMNS: ReportColumn[] = [
  { key: 'organization_name', header: 'Organización', type: 'text', width: 28 },
  { key: 'employee_name', header: 'Empleado', type: 'text', width: 28 },
  { key: 'employee_document', header: 'Documento', type: 'text', width: 18 },
  { key: 'settlements', header: 'Liquidaciones', type: 'number' },
  { key: 'paid_total', header: 'Total pagado', type: 'currency' },
  { key: 'expected_total', header: 'Total que correspondía', type: 'currency' },
  { key: 'difference_total', header: 'Diferencia', type: 'currency' },
  { key: 'direction_label', header: 'Resultado', type: 'text', width: 20 },
];

const CRITERIA_COLUMNS: ReportColumn[] = [
  { key: 'item', header: 'Criterio', type: 'text', width: 34 },
  { key: 'detail', header: 'Detalle', type: 'text', width: 110 },
];

const CRITERIA_ROWS: Record<string, unknown>[] = [
  {
    item: 'Qué se pagó',
    detail: 'Los valores guardados en cada liquidación aprobada o pagada. Este reporte no cambia ningún dato.',
  },
  {
    item: 'Qué correspondía',
    detail: 'La misma liquidación recalculada con los cuatro defectos corregidos; el resto de reglas no cambia.',
  },
  {
    item: SETTLEMENT_DEFECT_LABELS.transport_aid,
    detail: 'Cesantías, intereses y prima incluyen el auxilio de transporte cuando el salario no supera el tope (2 SMMLV por defecto).',
  },
  {
    item: SETTLEMENT_DEFECT_LABELS.integral_salary,
    detail: 'El salario integral no recibe cesantías, intereses ni prima: ya van en el factor prestacional.',
  },
  {
    item: SETTLEMENT_DEFECT_LABELS.enjoyed_vacation,
    detail: 'Las vacaciones compensadas restan los días ya disfrutados (novedades de vacaciones aplicadas durante el contrato más las pagadas en la liquidación).',
  },
  {
    item: SETTLEMENT_DEFECT_LABELS.indemnification_rounding,
    detail: 'La indemnización paga los años adicionales en proporción a la fracción trabajada, sin redondear hacia arriba.',
  },
  {
    item: 'Diferencia',
    detail: 'Correspondía menos pagado. Positiva: se le debe al empleado. Negativa: se pagó de más. Las deducciones de salud y pensión no cambian.',
  },
];
