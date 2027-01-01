import { Injectable, NotFoundException } from '@nestjs/common';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrganizationSettings } from '../../../organization/settings/interfaces/organization-settings.interface';
import { RequestContextService } from '@common/context/request-context.service';
import { resolveUvt } from '@common/services/uvt-resolver';
import {
  resolveOfficialFiscalTable,
  SALARY_TABLE_CODE,
} from '@common/services/official-fiscal-resolver';
import type { Art383Bracket } from './retefuente-art383';
import {
  PayrollRules,
  PayrollUpdateAvailable,
} from './interfaces/payroll-rules.interface';
import { getDefaultPayrollRules } from './colombian-rules';
import { resolveSettlementLegalValues } from '../settlements/settlement-legal-values';

@Injectable()
export class PayrollRulesService {
  constructor(
    private readonly org_prisma: OrganizationPrismaService,
    private readonly global_prisma: GlobalPrismaService,
    private readonly store_prisma: StorePrismaService,
  ) {}

  /**
   * Resolves the effective PayrollRules for a given year.
   * Resolution chain: store override → org override → system defaults → hardcoded.
   * The minimum wage and the transport subsidy never go below the legal ones
   * of the year, same floor as the final settlement: many organizations have
   * last year's figures saved (QUI-1416). Nothing saved is changed.
   */
  async getRulesForYear(year: number, store_id?: number | null): Promise<PayrollRules> {
    const store_settings = store_id
      ? await this.store_prisma.withoutScope().store_settings.findUnique({
          where: { store_id },
          select: { settings: true },
        })
      : null;
    const store_rules = (store_settings?.settings as any)?.payroll?.rules?.[
      String(year)
    ] as Partial<PayrollRules> | undefined;

    const org_settings =
      await this.org_prisma.organization_settings.findFirst();
    const settings = org_settings?.settings as OrganizationSettings | null;
    const db_rules = settings?.payroll?.rules?.[String(year)];

    // Consultar system defaults publicados
    const system_record =
      await this.global_prisma.payroll_system_defaults.findFirst({
        where: { year, is_published: true },
      });
    const system_rules = system_record?.rules as PayrollRules | null;

    // Base = system defaults si existen, sino hardcoded
    const base = system_rules ?? getDefaultPayrollRules(year);

    const rules = this.mergeRules(
      this.mergeRules(base, db_rules),
      store_rules,
    );
    const { minimum_wage, transport_subsidy } = resolveSettlementLegalValues(
      year,
      rules,
      await this.getPublishedLegalValues(year),
    );
    return { ...rules, minimum_wage, transport_subsidy };
  }

  /**
   * Minimum wage and transport subsidy published by Vendix for the year, or
   * null when nothing is published or it repeats the figures of the previous
   * year (a copy still waiting for the decree).
   */
  async getPublishedLegalValues(year: number): Promise<{
    minimum_wage: number;
    transport_subsidy: number;
    decree_ref: string | null;
  } | null> {
    const records = await this.global_prisma.payroll_system_defaults.findMany({
      where: { year: { in: [year - 1, year] }, is_published: true },
      select: { year: true, rules: true, decree_ref: true },
    });
    const figuresOf = (target_year: number) => {
      const record = records.find((entry) => entry.year === target_year);
      const rules = record?.rules as Partial<PayrollRules> | null | undefined;
      const minimum_wage = Number(rules?.minimum_wage);
      const transport_subsidy = Number(rules?.transport_subsidy);
      return record && minimum_wage > 0 && transport_subsidy > 0
        ? { minimum_wage, transport_subsidy, decree_ref: record.decree_ref }
        : null;
    };

    const current = figuresOf(year);
    const previous = figuresOf(year - 1);
    const repeats_previous =
      current !== null &&
      previous !== null &&
      (current.minimum_wage === previous.minimum_wage ||
        current.transport_subsidy === previous.transport_subsidy);
    return repeats_previous ? null : current;
  }

  /**
   * Floor that `getRulesForYear` applies to the minimum wage and the transport
   * subsidy: a lower figure can be saved but is never used. 0 = no legal figure.
   */
  async getLegalMinimums(
    year: number,
  ): Promise<Pick<PayrollRules, 'minimum_wage' | 'transport_subsidy'>> {
    const { minimum_wage, transport_subsidy } = resolveSettlementLegalValues(
      year,
      { minimum_wage: 0, transport_subsidy: 0 },
      await this.getPublishedLegalValues(year),
    );
    return { minimum_wage, transport_subsidy };
  }

  /**
   * UVT (COP) of a fiscal year for the payroll entity: its own override, the
   * organization's, the official one, or the previous year's (QUI-1207).
   * Returns null only when there is no value at all.
   */
  async getUvtValueForYear(
    year: number,
    accounting_entity_id: number | null,
  ): Promise<number | null> {
    const uvt = await resolveUvt(this.store_prisma, {
      organization_id: RequestContextService.getContext()!.organization_id!,
      year,
      accounting_entity_id,
    });
    return uvt?.value ?? null;
  }

  /**
   * Tabla de retención sobre salarios vigente en la fecha del período
   * (QUI-1208). `null` sin versión oficial activa: rige la del código.
   */
  async getSalaryTable(period_start: Date): Promise<Art383Bracket[] | null> {
    const table = await resolveOfficialFiscalTable(this.global_prisma, {
      kind: 'salary_table',
      on_date: period_start.toISOString().slice(0, 10),
      codes: [SALARY_TABLE_CODE],
    });
    return table.get(SALARY_TABLE_CODE)?.data.brackets ?? null;
  }

  private mergeRules(
    base: PayrollRules,
    override?: Partial<PayrollRules>,
  ): PayrollRules {
    if (!override) return base;

    return {
      ...base,
      ...override,
      arl_rates: { ...base.arl_rates, ...(override.arl_rates || {}) },
    };
  }

  /**
   * Returns available system default updates with diff against current org config.
   */
  async getAvailableUpdates(): Promise<PayrollUpdateAvailable[]> {
    const published = await this.global_prisma.payroll_system_defaults.findMany(
      {
        where: { is_published: true },
        orderBy: { year: 'desc' },
      },
    );

    const org_settings =
      await this.org_prisma.organization_settings.findFirst();
    const settings = org_settings?.settings as OrganizationSettings | null;
    const org_rules_by_year = settings?.payroll?.rules ?? {};

    return published.map((sys) => {
      const system_rules = sys.rules as unknown as PayrollRules;
      const org_rules = org_rules_by_year[String(sys.year)] as
        | Partial<PayrollRules>
        | undefined;

      const diff: Record<string, { current: any; system: any }> = {};
      const COMPARABLE_FIELDS: (keyof PayrollRules)[] = [
        'minimum_wage',
        'transport_subsidy',
        'health_employee_rate',
        'pension_employee_rate',
        'health_employer_rate',
        'pension_employer_rate',
        'sena_rate',
        'icbf_rate',
        'compensation_fund_rate',
        'severance_rate',
        'severance_interest_rate',
        'vacation_rate',
        'bonus_rate',
      ];

      for (const field of COMPARABLE_FIELDS) {
        const current_val = org_rules?.[field] ?? system_rules[field];
        const system_val = system_rules[field];
        if (current_val !== system_val) {
          diff[field] = { current: current_val, system: system_val };
        }
      }

      // ARL rates diff
      if (org_rules?.arl_rates) {
        const arl_diff: any = {};
        for (const level of [1, 2, 3, 4, 5]) {
          const curr =
            org_rules.arl_rates?.[level] ?? system_rules.arl_rates[level];
          const sys_val = system_rules.arl_rates[level];
          if (curr !== sys_val)
            arl_diff[level] = { current: curr, system: sys_val };
        }
        if (Object.keys(arl_diff).length > 0) diff['arl_rates'] = arl_diff;
      }

      return {
        year: sys.year,
        decree_ref: sys.decree_ref,
        published_at: sys.published_at,
        has_diff: Object.keys(diff).length > 0,
        diff,
      };
    });
  }

  /**
   * Applies the published system defaults for a year to the org override.
   */
  async applySystemDefaults(year: number): Promise<PayrollRules> {
    const system = await this.global_prisma.payroll_system_defaults.findFirst({
      where: { year, is_published: true },
    });
    if (!system) {
      throw new NotFoundException(
        `No hay parámetros publicados para el año ${year}`,
      );
    }

    const system_rules = system.rules as unknown as PayrollRules;
    return this.updateRulesForYear(year, system_rules);
  }

  /**
   * Returns all configured years and their resolved rules.
   */
  async getConfiguredYears(): Promise<{
    years: string[];
    default_year: string;
  }> {
    const org_settings =
      await this.org_prisma.organization_settings.findFirst();
    const settings = org_settings?.settings as OrganizationSettings | null;
    const configured_years = settings?.payroll?.rules
      ? Object.keys(settings.payroll.rules)
      : [];

    const current_year = String(new Date().getFullYear());

    // Always include current year
    const all_years = new Set([...configured_years, current_year]);

    return {
      years: Array.from(all_years).sort(),
      default_year: current_year,
    };
  }

  /**
   * Partially updates payroll rules for a given year in organization_settings.
   */
  async updateRulesForYear(
    year: number,
    partial_rules: Partial<PayrollRules>,
  ): Promise<PayrollRules> {
    const org_settings =
      await this.org_prisma.organization_settings.findFirst();

    if (!org_settings) {
      throw new Error('Organization settings not found');
    }

    const settings = (org_settings.settings as OrganizationSettings) || {};
    const current_payroll = settings.payroll || { rules: {} };
    const current_year_rules = current_payroll.rules[String(year)] || {};

    // Deep-merge arl_rates separately
    const merged_arl = partial_rules.arl_rates
      ? {
          ...(current_year_rules as Partial<PayrollRules>).arl_rates,
          ...partial_rules.arl_rates,
        }
      : (current_year_rules as Partial<PayrollRules>).arl_rates;

    const updated_year_rules = {
      ...current_year_rules,
      ...partial_rules,
      ...(merged_arl ? { arl_rates: merged_arl } : {}),
    };

    const updated_settings = {
      ...settings,
      payroll: {
        ...current_payroll,
        rules: {
          ...current_payroll.rules,
          [String(year)]: updated_year_rules,
        },
      },
    };

    await this.org_prisma.organization_settings.update({
      where: { id: org_settings.id },
      data: { settings: updated_settings as any },
    });

    // Return resolved (merged with defaults)
    return this.getRulesForYear(year);
  }
}
