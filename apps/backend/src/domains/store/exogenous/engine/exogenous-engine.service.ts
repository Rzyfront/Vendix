import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  ExogenousConfigContext,
  ExogenousConfigService,
  FormatTemplate,
  TemplateColumn,
} from '../config/exogenous-config.service';
import { isBlockedLegacyFormat } from '../exogenous-generator.service';
import { computeExogenousFormat } from './exogenous-engine';
import {
  DEFAULT_MINOR_AMOUNT_BASIS,
  type ExogenousMinorAmountBasis,
} from '../config/exogenous-config.dto';
import type {
  EngineFormat,
  EngineResult,
  EngineRule,
  LedgerLine,
  PayrollLine,
  TrialBalanceAccount,
} from './exogenous-engine.types';

const num = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};
/** Número o null si el dato no existe o no es un número (nunca 0 inventado). */
const numOrNull = (value: unknown): number | null => {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

export interface ExogenousComputation {
  format: EngineFormat;
  result: EngineResult;
}

/**
 * FF2 · TF2.1 (R1, R4 · RF1.1, RF1.2, RF0.2): carga lo que el motor necesita
 * de UN tenant y calcula el formato desde el libro.
 *
 * Toda consulta lleva explícitos `organization_id` y `accounting_entity_id`
 * de la entidad fiscal (A1 · DT-26); nunca `withoutScope()`. La configuración
 * sale de `ExogenousConfigService.getConfig`, que ya filtra por los dos.
 * Solo lee: ningún método escribe.
 */
@Injectable()
export class ExogenousEngineService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config_service: ExogenousConfigService,
  ) {}

  async compute(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ): Promise<ExogenousComputation> {
    // R7 / RF5.2: los formatos rotos del generador viejo siguen bloqueados
    // también aquí hasta que tengan su spec de caso real.
    if (isBlockedLegacyFormat(format_code)) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_FORMAT_UNAVAILABLE);
    }
    const format = await this.loadFormat(ctx, fiscal_year, format_code);
    const [ledger_lines, trial, payroll_lines] = await Promise.all([
      this.loadLedgerLines(ctx, format),
      this.loadTrialBalance(ctx, format),
      this.loadPayroll(ctx, format),
    ]);
    return {
      format,
      result: computeExogenousFormat({ format, ledger_lines, payroll_lines, trial }),
    };
  }

  private async loadFormat(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ): Promise<EngineFormat> {
    const config = await this.config_service.getConfig(ctx, fiscal_year, format_code);
    const template = config.template as unknown as FormatTemplate & {
      minor_amount_threshold: unknown;
      generic_nit: string | null;
    };
    const columns = Array.isArray(template.columns)
      ? (template.columns as TemplateColumn[])
      : [];
    return {
      fiscal_year,
      format_code,
      name: template.name,
      format_version: template.format_version,
      dian_resolution: template.dian_resolution,
      config_version: config.version,
      columns: columns.map((c) => ({
        code: c.code,
        name: c.name,
        ...(c.counts_for_minor_amount === true ? { counts_for_minor_amount: true } : {}),
      })),
      concepts: template.concepts.map((c) => ({
        concept_code: c.concept_code,
        name: c.name,
      })),
      rules: (config.rules as unknown as EngineRule[]).map((r) => ({
        concept_code: r.concept_code,
        column_code: r.column_code,
        source: r.source,
        account_pattern: r.account_pattern,
        match_type: r.match_type,
        exclude: r.exclude,
        movement: r.movement,
        source_field: r.source_field,
      })),
      minor_amount_threshold:
        template.minor_amount_threshold == null
          ? null
          : num(template.minor_amount_threshold),
      minor_amount_basis:
        (config as { minor_amount_basis?: ExogenousMinorAmountBasis | null })
          .minor_amount_basis ?? DEFAULT_MINOR_AMOUNT_BASIS,
      generic_nit: template.generic_nit ?? null,
    };
  }

  /** Filtro del tenant y del periodo sobre el encabezado del asiento. */
  private entryWhere(
    ctx: ExogenousConfigContext,
    format: EngineFormat,
    period: 'year' | 'before_year',
  ) {
    const start = new Date(Date.UTC(format.fiscal_year, 0, 1));
    const next = new Date(Date.UTC(format.fiscal_year + 1, 0, 1));
    return {
      organization_id: ctx.organization_id,
      accounting_entity_id: ctx.accounting_entity_id,
      status: 'posted' as const,
      entry_date: period === 'year' ? { gte: start, lt: next } : { lt: start },
    };
  }

  private accountingPatterns(format: EngineFormat): string[] {
    return [
      ...new Set(
        format.rules
          .filter((r) => r.source === 'ACCOUNTING' && r.account_pattern && !r.exclude)
          .map((r) => r.account_pattern as string),
      ),
    ];
  }

  private needsBalance(format: EngineFormat): boolean {
    return format.rules.some(
      (r) => r.source === 'ACCOUNTING' && r.movement === 'BALANCE_AT_CUTOFF',
    );
  }

  private async loadLedgerLines(
    ctx: ExogenousConfigContext,
    format: EngineFormat,
  ): Promise<LedgerLine[]> {
    const patterns = this.accountingPatterns(format);
    if (patterns.length === 0) return [];
    const where_entry = this.needsBalance(format)
      ? {
          ...this.entryWhere(ctx, format, 'year'),
          entry_date: { lt: new Date(Date.UTC(format.fiscal_year + 1, 0, 1)) },
        }
      : this.entryWhere(ctx, format, 'year');

    const rows = await this.prisma.accounting_entry_lines.findMany({
      where: {
        entry: where_entry,
        account: { OR: patterns.map((p) => ({ code: { startsWith: p } })) },
      },
      select: {
        id: true,
        description: true,
        debit_amount: true,
        credit_amount: true,
        third_party_id: true,
        third_party_type: true,
        third_party_name: true,
        third_party_tax_id: true,
        third_party_dv: true,
        third_party_document_type: true,
        account: { select: { code: true, name: true, nature: true } },
        cost_center: { select: { code: true, name: true } },
        entry: {
          select: {
            entry_number: true,
            entry_date: true,
            description: true,
            source_document_type: true,
            source_reference: true,
          },
        },
      },
      orderBy: [{ entry: { entry_date: 'asc' } }, { id: 'asc' }],
    });

    return rows.map((row) => ({
      line_id: row.id,
      entry_number: row.entry.entry_number,
      entry_date: row.entry.entry_date,
      entry_description: row.entry.description,
      line_description: row.description,
      source_document_type: row.entry.source_document_type,
      source_reference: row.entry.source_reference,
      account_code: row.account.code,
      account_name: row.account.name,
      account_nature: row.account.nature as 'debit' | 'credit',
      cost_center: row.cost_center ? `${row.cost_center.code} · ${row.cost_center.name}` : null,
      debit: num(row.debit_amount),
      credit: num(row.credit_amount),
      third_party_tax_id: row.third_party_tax_id,
      third_party_dv: row.third_party_dv,
      third_party_document_type: row.third_party_document_type,
      third_party_name: row.third_party_name,
      third_party_type: row.third_party_type,
      third_party_id: row.third_party_id,
    }));
  }

  /**
   * Balance de prueba por cuenta de las cuentas del formato: sumas por cuenta
   * (sin tercero), base del cuadre de RF3.2.
   */
  private async loadTrialBalance(
    ctx: ExogenousConfigContext,
    format: EngineFormat,
  ): Promise<TrialBalanceAccount[]> {
    const patterns = this.accountingPatterns(format);
    if (patterns.length === 0) return [];
    const account_filter = {
      OR: patterns.map((p) => ({ code: { startsWith: p } })),
    };
    const group = (period: 'year' | 'before_year') =>
      this.prisma.accounting_entry_lines.groupBy({
        by: ['account_id'],
        where: { entry: this.entryWhere(ctx, format, period), account: account_filter },
        _sum: { debit_amount: true, credit_amount: true },
      });
    const [year, opening] = await Promise.all([
      group('year'),
      this.needsBalance(format) ? group('before_year') : Promise.resolve([]),
    ]);

    const ids = [...new Set([...year, ...opening].map((g) => g.account_id))];
    if (ids.length === 0) return [];
    const accounts = await this.prisma.chart_of_accounts.findMany({
      where: { id: { in: ids }, organization_id: ctx.organization_id },
      select: { id: true, code: true, name: true, nature: true },
    });
    const by_id = new Map(accounts.map((a) => [a.id, a]));
    const result = new Map<number, TrialBalanceAccount>();
    const add = (
      groups: Array<{ account_id: number; _sum: { debit_amount: unknown; credit_amount: unknown } }>,
      opening_part: boolean,
    ) => {
      for (const g of groups) {
        const account = by_id.get(g.account_id);
        if (!account) continue;
        const row =
          result.get(g.account_id) ??
          ({
            account_code: account.code,
            account_name: account.name,
            account_nature: account.nature as 'debit' | 'credit',
            opening_debit: 0,
            opening_credit: 0,
            debit: 0,
            credit: 0,
          } satisfies TrialBalanceAccount);
        if (opening_part) {
          row.opening_debit += num(g._sum.debit_amount);
          row.opening_credit += num(g._sum.credit_amount);
        } else {
          row.debit += num(g._sum.debit_amount);
          row.credit += num(g._sum.credit_amount);
        }
        result.set(g.account_id, row);
      }
    };
    add(year, false);
    add(opening, true);
    return [...result.values()];
  }

  /** Fuente «Nómina»: ítems aprobados del año de la misma entidad fiscal. */
  private async loadPayroll(
    ctx: ExogenousConfigContext,
    format: EngineFormat,
  ): Promise<PayrollLine[]> {
    if (!format.rules.some((r) => r.source === 'PAYROLL')) return [];
    const start = new Date(Date.UTC(format.fiscal_year, 0, 1));
    const next = new Date(Date.UTC(format.fiscal_year + 1, 0, 1));
    const items = await this.prisma.payroll_items.findMany({
      where: {
        accounting_entity_id: ctx.accounting_entity_id,
        payroll_run: {
          organization_id: ctx.organization_id,
          accounting_entity_id: ctx.accounting_entity_id,
          period_start: { gte: start, lt: next },
        },
        OR: [
          { dian_status: 'accepted' },
          { payroll_run: { status: { in: ['accepted', 'paid'] } } },
        ],
      },
      select: {
        id: true,
        base_salary: true,
        total_earnings: true,
        total_deductions: true,
        total_employer_costs: true,
        net_pay: true,
        deductions: true,
        employee: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            document_type: true,
            document_number: true,
          },
        },
        payroll_run: { select: { payroll_number: true, period_end: true } },
      },
      orderBy: { id: 'asc' },
    });

    return items.map((item) => {
      const deductions =
        item.deductions && typeof item.deductions === 'object' && !Array.isArray(item.deductions)
          ? (item.deductions as Record<string, unknown>)
          : null;
      // Deducción que el ítem no trae (`deductions` nulo o sin la clave) → null,
      // nunca 0: el motor lo distingue de un aporte que de verdad vale cero.
      const deduction = (key: string): number | null =>
        deductions && key in deductions ? numOrNull(deductions[key]) : null;
      return {
        item_id: item.id,
        payroll_number: item.payroll_run.payroll_number,
        period_end: item.payroll_run.period_end,
        employee_id: item.employee.id,
        employee_document_type: item.employee.document_type,
        employee_document_number: item.employee.document_number,
        employee_name: `${item.employee.first_name ?? ''} ${item.employee.last_name ?? ''}`.trim(),
        values: {
          base_salary: num(item.base_salary),
          total_earnings: num(item.total_earnings),
          total_deductions: num(item.total_deductions),
          total_employer_costs: num(item.total_employer_costs),
          net_pay: num(item.net_pay),
          health: deduction('health'),
          pension: deduction('pension'),
          retention: deduction('retention'),
        },
      };
    });
  }
}
