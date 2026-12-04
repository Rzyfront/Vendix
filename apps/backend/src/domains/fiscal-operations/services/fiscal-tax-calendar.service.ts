import { BadRequestException, Injectable } from '@nestjs/common';
import { fiscal_obligation_type_enum } from '@prisma/client';
import { FISCAL_CLOSE_TYPES, FiscalCloseType } from './fiscal-period.util';
import {
  DIAN_2026_RETENTION_MONTHLY_DUE_DAYS,
  DIAN_2026_VAT_BIMONTHLY_DUE_DAYS,
  DIAN_2026_VAT_FOUR_MONTHLY_DUE_DAYS,
  DIAN_TAX_CALENDAR_2026_SOURCE_URL,
  DIAN_TAX_CALENDAR_2026_VERSION,
  NitBaseLastDigit,
} from '../constants/fiscal-tax-calendar-2026';
import {
  PROJECTED_CALENDAR_LEGAL_BASIS,
  PROJECTED_CALENDAR_YEARS,
  projectedDueDate,
} from '../constants/fiscal-tax-calendar-projection';

export interface ConfiguredFiscalDeadlineOverride {
  date: string;
  source: string;
  verified: boolean;
}

export interface ResolveFiscalTaxCalendarInput {
  type: fiscal_obligation_type_enum;
  period_year: number;
  /** Closing month of the fiscal period (e.g. 2 = January-February). */
  period_month?: number | null;
  periodicity?: FiscalCloseType | null;
  /** Base NIT, or NIT with an optional dotted/hyphenated verification digit. */
  nit: string;
  jurisdiction_key: string;
  /**
   * Legacy free-text regime (`tax_regime`, or 'SIMPLE' when O-47). Classified
   * by `classifyIncomeRegime`; only the income-tax deadline depends on it.
   */
  taxpayer_regime?: string | null;
  /** RUT O-13 or tax_regime GRAN_CONTRIBUYENTE (income-tax deadline). */
  large_taxpayer?: boolean;
  /**
   * `fiscal_data.person_type`. Natural persons file income tax on their own
   * August-October calendar, which is not loaded yet.
   */
  person_type?: 'NATURAL' | 'JURIDICA' | null;
  configured_deadline_override?: ConfiguredFiscalDeadlineOverride | null;
}

export interface FiscalTaxCalendarResolution {
  due_date: Date | null;
  due_date_verified: boolean;
  due_date_source: string | null;
  warning: string | null;
}

const CALENDAR_SOURCE = `DIAN Calendario Tributario ${DIAN_TAX_CALENDAR_2026_VERSION}: ${DIAN_TAX_CALENDAR_2026_SOURCE_URL}`;
/** Official tables loaded (periodic VAT, INC and withholding returns). */
const OFFICIAL_CALENDAR_YEARS: ReadonlySet<number> = new Set([2026]);

export type IncomeRegime = 'ORDINARY' | 'SIMPLE' | 'SPECIAL';
export type CalendarAvailability = 'official' | 'projected' | 'missing';

/**
 * FQ4 (RQ4.6) — one classification for the income regime. «SIMPLIFICADO»
 * (derogated) means not VAT-responsible AND ordinary for income tax.
 */
const SIMPLE_REGIMES = new Set([
  'SIMPLE',
  'RST',
  'REGIMEN SIMPLE',
  'REGIMEN SIMPLE DE TRIBUTACION',
]);
const SPECIAL_REGIMES = new Set([
  'ESPECIAL',
  'REGIMEN ESPECIAL',
  'REGIMEN TRIBUTARIO ESPECIAL',
  'RTE',
]);

function normalizeRegime(regime: string): string {
  return regime
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyIncomeRegime(
  regime?: string | null,
): IncomeRegime {
  if (regime == null || regime.trim() === '') return 'ORDINARY';
  const normalized = normalizeRegime(regime);
  if (SIMPLE_REGIMES.has(normalized)) return 'SIMPLE';
  if (SPECIAL_REGIMES.has(normalized)) return 'SPECIAL';
  return 'ORDINARY';
}

/** Obligation types added in FQ4 (runtime list; the Prisma enum carries them too). */
export const FQ4_OBLIGATION_TYPES = [
  'income_tax_return',
  'simple_advance_payment',
  'simple_annual_return',
] as const;

/** Every obligation type the calendar can resolve: Prisma enum plus FQ4 types. */
const SUPPORTED_OBLIGATION_TYPES: ReadonlySet<string> = new Set<string>([
  ...Object.values(fiscal_obligation_type_enum),
  ...FQ4_OBLIGATION_TYPES,
]);

/** Types whose deadline comes from the national DIAN calendar. */
export const DIAN_CALENDAR_OBLIGATION_TYPES: ReadonlySet<string> = new Set([
  'vat_return',
  'inc_return',
  'withholding_return',
  'reteiva_return',
  'income_tax_return',
  'simple_advance_payment',
  'simple_annual_return',
]);

/** Annual returns: the calendar of the year they are filed (period + 1). */
const ANNUAL_RETURN_TYPES: ReadonlySet<string> = new Set([
  'income_tax_return',
  'simple_annual_return',
]);

const TYPE_LABELS: Readonly<Record<string, string>> = {
  vat_return: 'IVA',
  inc_return: 'impuesto al consumo',
  withholding_return: 'retención en la fuente',
  reteiva_return: 'retención de IVA',
  reteica_return: 'retención de ICA',
  ica_return: 'ICA',
  exogenous_report: 'información exógena',
  income_tax_precierre: 'precierre de renta',
  income_tax_return: 'renta',
  simple_advance_payment: 'anticipo del Régimen Simple',
  simple_annual_return: 'declaración anual del Régimen Simple',
};
const SUPPORTED_BIMONTHLY_CLOSINGS = new Set<number>([2, 4, 6, 8, 10, 12]);
const SUPPORTED_FOUR_MONTHLY_CLOSINGS = new Set<number>([4, 8, 12]);

function isNitBaseLastDigit(value: number): value is NitBaseLastDigit {
  return Number.isInteger(value) && value >= 0 && value <= 9;
}

@Injectable()
export class FiscalTaxCalendarService {
  resolve(
    input: ResolveFiscalTaxCalendarInput,
  ): FiscalTaxCalendarResolution {
    this.validatePeriod(input);
    const nitDigit = this.resolveNitBaseLastDigit(input.nit);

    if (input.configured_deadline_override != null) {
      return this.resolveOverride(input.configured_deadline_override);
    }

    const label = TYPE_LABELS[input.type] ?? 'esta obligación';
    if (input.jurisdiction_key !== 'CO-DIAN') {
      return this.unknown(
        `El vencimiento de ${label} lo fija tu municipio; consúltalo en su calendario.`,
      );
    }
    if (input.type === 'ica_return' || input.type === 'reteica_return') {
      return this.unknown(
        `El vencimiento de ${label} lo fija tu municipio; consúltalo en su calendario.`,
      );
    }
    if (!DIAN_CALENDAR_OBLIGATION_TYPES.has(input.type)) {
      return this.unknown(
        input.type === 'exogenous_report'
          ? 'Aún no tenemos cargado el vencimiento de la información exógena; consúltalo en el calendario de la DIAN.'
          : 'Es una tarea interna: no tiene vencimiento en el calendario de la DIAN.',
      );
    }

    const regime = classifyIncomeRegime(input.taxpayer_regime);
    if (
      input.type === 'vat_return' &&
      regime === 'SIMPLE' &&
      input.periodicity !== 'annual'
    ) {
      return this.unknown(
        'En el Régimen Simple el IVA se declara una vez al año (art. 915 ET), no por bimestre ni por cuatrimestre.',
      );
    }
    if (
      input.type === 'income_tax_return' &&
      input.person_type === 'NATURAL' &&
      !input.large_taxpayer
    ) {
      return this.unknown(
        'Aún no tenemos el vencimiento de renta para personas naturales; consúltalo en el calendario de la DIAN.',
      );
    }
    const calendarYear = this.calendarYearFor(
      input.type,
      input.period_year,
      input.periodicity,
    );
    const availability = this.availabilityFor(
      input.type,
      calendarYear,
      input.periodicity,
    );
    if (availability === 'missing') {
      return this.unknown(`Aún no tenemos el calendario de ${calendarYear}.`);
    }
    if (availability === 'projected') {
      return this.resolveProjected(input, nitDigit, regime, calendarYear, label);
    }

    const closingMonth = input.period_month ?? null;
    const dueDay = this.resolveDueDay(input, nitDigit, closingMonth);
    if (dueDay == null || closingMonth == null) {
      return this.unknown(
        `Aún no tenemos el vencimiento oficial de ${label} para esta periodicidad; consúltalo en el calendario de la DIAN.`,
      );
    }

    const dueYear = closingMonth === 12 ? input.period_year + 1 : input.period_year;
    const dueMonth = closingMonth === 12 ? 1 : closingMonth + 1;
    return {
      due_date: new Date(Date.UTC(dueYear, dueMonth - 1, dueDay)),
      due_date_verified: true,
      due_date_source: CALENDAR_SOURCE,
      warning: null,
    };
  }

  private validatePeriod(input: ResolveFiscalTaxCalendarInput): void {
    if (!Number.isInteger(input.period_year) || input.period_year < 1 || input.period_year > 9999) {
      throw new BadRequestException('period_year must be an integer from 1 through 9999');
    }
    if (
      input.period_month != null &&
      (!Number.isInteger(input.period_month) ||
        input.period_month < 1 ||
        input.period_month > 12)
    ) {
      throw new BadRequestException('period_month must be an integer from 1 through 12');
    }
    if (input.periodicity != null && !FISCAL_CLOSE_TYPES.includes(input.periodicity)) {
      throw new BadRequestException('Unsupported fiscal periodicity');
    }
    if (!SUPPORTED_OBLIGATION_TYPES.has(input.type)) {
      throw new BadRequestException('Unsupported fiscal obligation type');
    }
    if (
      input.taxpayer_regime != null &&
      typeof input.taxpayer_regime !== 'string'
    ) {
      throw new BadRequestException('taxpayer_regime must be a string');
    }
    if (typeof input.jurisdiction_key !== 'string' || !input.jurisdiction_key.trim()) {
      throw new BadRequestException('jurisdiction_key is required');
    }
    if (input.periodicity === 'annual') {
      if (input.period_month != null) {
        throw new BadRequestException('period_month must be empty for annual periodicity');
      }
      return;
    }
    if (input.periodicity != null && input.period_month == null) {
      throw new BadRequestException(
        `period_month is required for ${input.periodicity} periodicity`,
      );
    }
    if (
      input.periodicity === 'bimonthly' &&
      input.period_month != null &&
      !SUPPORTED_BIMONTHLY_CLOSINGS.has(input.period_month)
    ) {
      throw new BadRequestException('Bimonthly periods must close in an even month');
    }
    if (
      input.periodicity === 'four_monthly' &&
      input.period_month != null &&
      !SUPPORTED_FOUR_MONTHLY_CLOSINGS.has(input.period_month)
    ) {
      throw new BadRequestException('Four-month periods must close in April, August, or December');
    }
  }

  private resolveDueDay(
    input: ResolveFiscalTaxCalendarInput,
    nitDigit: NitBaseLastDigit,
    closingMonth: number | null,
  ): number | null {
    if (closingMonth == null) return null;

    if (input.type === 'vat_return') {
      if (input.periodicity === 'bimonthly') {
        return DIAN_2026_VAT_BIMONTHLY_DUE_DAYS[
          closingMonth
        ]?.[nitDigit] ?? null;
      }
      if (input.periodicity === 'four_monthly') {
        return DIAN_2026_VAT_FOUR_MONTHLY_DUE_DAYS[
          closingMonth
        ]?.[nitDigit] ?? null;
      }
      return null;
    }

    if (input.type === 'inc_return' && input.periodicity === 'bimonthly') {
      return DIAN_2026_VAT_BIMONTHLY_DUE_DAYS[
        closingMonth
      ]?.[nitDigit] ?? null;
    }

    if (
      (input.type === 'withholding_return' || input.type === 'reteiva_return') &&
      input.periodicity === 'monthly'
    ) {
      return DIAN_2026_RETENTION_MONTHLY_DUE_DAYS[
        closingMonth
      ]?.[nitDigit] ?? null;
    }

    return null;
  }

  private resolveNitBaseLastDigit(nit: string): NitBaseLastDigit {
    if (typeof nit !== 'string' || !nit.trim()) {
      throw new BadRequestException('NIT is required to resolve the DIAN calendar');
    }

    const trimmed = nit.trim();
    if (
      !/^\d+(?:-\d)?$/.test(trimmed) &&
      !/^\d{1,3}(?:\.\d{3})+(?:-\d)?$/.test(trimmed)
    ) {
      throw new BadRequestException(
        'NIT must be digits or dotted digits with an optional hyphenated verification digit',
      );
    }
    const hyphenIndex = trimmed.lastIndexOf('-');
    let basePart = trimmed;
    if (hyphenIndex >= 0) {
      const verificationDigit = trimmed.slice(hyphenIndex + 1);
      if (!/^\d$/.test(verificationDigit)) {
        throw new BadRequestException('NIT verification digit must be one digit');
      }
      basePart = trimmed.slice(0, hyphenIndex);
    }
    const baseDigits = basePart.replace(/\./g, '');
    if (!baseDigits) throw new BadRequestException('NIT must contain digits');
    const digit = Number(baseDigits[baseDigits.length - 1]);
    if (!isNitBaseLastDigit(digit)) {
      throw new BadRequestException('NIT base must end in one digit');
    }
    return digit;
  }

  private resolveOverride(
    override: ConfiguredFiscalDeadlineOverride,
  ): FiscalTaxCalendarResolution {
    if (
      override == null ||
      typeof override !== 'object' ||
      typeof override.date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(override.date) ||
      typeof override.source !== 'string' ||
      !override.source.trim() ||
      typeof override.verified !== 'boolean'
    ) {
      throw new BadRequestException(
        'Configured deadline override requires an ISO date, source, and verified flag',
      );
    }
    const date = new Date(`${override.date}T00:00:00.000Z`);
    if (
      Number.isNaN(date.getTime()) ||
      date.getUTCFullYear() < 1 ||
      date.toISOString().slice(0, 10) !== override.date
    ) {
      throw new BadRequestException('Configured deadline override date is invalid');
    }
    return {
      due_date: date,
      due_date_verified: override.verified,
      due_date_source: override.source.trim(),
      warning: override.verified
        ? null
        : 'La fecha configurada no está verificada; confírmala con el calendario oficial de la DIAN.',
    };
  }

  /**
   * Calendar year a deadline belongs to: periodic returns use their period
   * year (Dec closes due in January of the next year, as in the DIAN table);
   * annual returns are filed the following year.
   */
  calendarYearFor(
    type: string,
    periodYear: number,
    periodicity?: FiscalCloseType | null,
  ): number {
    return ANNUAL_RETURN_TYPES.has(type) ||
      (type === 'vat_return' && periodicity === 'annual')
      ? periodYear + 1
      : periodYear;
  }

  /**
   * Whether the calendar of a year is official, projected by the business-day
   * rule of Decreto 2229 de 2023, or not loaded. Annual returns and the SIMPLE
   * are never in the official 2026 table: they are projected for 2026–2027.
   */
  availabilityFor(
    type: string,
    calendarYear: number,
    periodicity?: FiscalCloseType | null,
  ): CalendarAvailability {
    const officialTableCovers =
      (type === 'vat_return' && periodicity !== 'annual') ||
      type === 'inc_return' ||
      type === 'withholding_return' ||
      type === 'reteiva_return';
    if (OFFICIAL_CALENDAR_YEARS.has(calendarYear) && officialTableCovers) {
      return 'official';
    }
    if (
      PROJECTED_CALENDAR_YEARS.has(calendarYear) ||
      OFFICIAL_CALENDAR_YEARS.has(calendarYear)
    ) {
      return 'projected';
    }
    return 'missing';
  }

  private resolveProjected(
    input: ResolveFiscalTaxCalendarInput,
    nitDigit: NitBaseLastDigit,
    regime: IncomeRegime,
    calendarYear: number,
    label: string,
  ): FiscalTaxCalendarResolution {
    const due = this.projectedDueMonth(input, regime);
    if (due == null) {
      return this.unknown(
        `Aún no tenemos el vencimiento de ${label} para tu régimen; consúltalo en el calendario de la DIAN.`,
      );
    }
    const date = projectedDueDate(due.year, due.month, nitDigit);
    if (!date) {
      return this.unknown(`Aún no tenemos el calendario de ${calendarYear}.`);
    }
    return {
      due_date: date,
      due_date_verified: false,
      due_date_source: `Fecha estimada con la regla del ${PROJECTED_CALENDAR_LEGAL_BASIS}; confírmala cuando la DIAN publique el calendario ${calendarYear}.`,
      warning: `La fecha de ${label} es estimada: confírmala cuando la DIAN publique el calendario ${calendarYear}.`,
    };
  }

  /** Due month of a projected deadline, or null when the rule does not cover it. */
  private projectedDueMonth(
    input: ResolveFiscalTaxCalendarInput,
    regime: IncomeRegime,
  ): { year: number; month: number } | null {
    const nextMonthOf = (closing: number) =>
      closing === 12
        ? { year: input.period_year + 1, month: 1 }
        : { year: input.period_year, month: closing + 1 };
    const closing = input.period_month ?? null;

    switch (input.type) {
      case 'vat_return':
        if (input.periodicity === 'annual') {
          // SIMPLE VAT-responsible: annual VAT return in February (art. 915 ET).
          return { year: input.period_year + 1, month: 2 };
        }
        if (
          closing != null &&
          (input.periodicity === 'bimonthly' ||
            input.periodicity === 'four_monthly')
        ) {
          return nextMonthOf(closing);
        }
        return null;
      case 'inc_return':
        return closing != null && input.periodicity === 'bimonthly'
          ? nextMonthOf(closing)
          : null;
      case 'withholding_return':
      case 'reteiva_return':
        return closing != null && input.periodicity === 'monthly'
          ? nextMonthOf(closing)
          : null;
      case 'simple_advance_payment':
        return closing != null && input.periodicity === 'bimonthly'
          ? nextMonthOf(closing)
          : null;
      case 'simple_annual_return':
        return { year: input.period_year + 1, month: 4 };
      case 'income_tax_return':
        if (regime === 'SPECIAL') return null;
        // Large taxpayers file in April; other legal entities in May.
        return {
          year: input.period_year + 1,
          month: input.large_taxpayer ? 4 : 5,
        };
      default:
        return null;
    }
  }

  private unknown(warning: string): FiscalTaxCalendarResolution {
    return {
      due_date: null,
      due_date_verified: false,
      due_date_source: null,
      warning,
    };
  }
}
