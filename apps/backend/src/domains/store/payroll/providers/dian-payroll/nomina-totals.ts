import type {
  NominaDeduccionesData,
  NominaDevengadosData,
} from './interfaces/nomina-data.interface';

/**
 * DevengadosTotal and DeduccionesTotal of a NominaIndividual. Pure: the ERP
 * provider writes them into the XML and `/api/v1/payroll-documents` checks
 * the totals a partner declares against them, so both read the same rule.
 */

/** Sums all earnings values to compute DevengadosTotal. */
export function sumNominaEarnings(earnings: NominaDevengadosData): number {
  let total = earnings.base_salary;

  if (earnings.transport_subsidy) total += earnings.transport_subsidy;
  if (earnings.travel_allowance_taxable)
    total += earnings.travel_allowance_taxable;
  if (earnings.travel_allowance_non_taxable)
    total += earnings.travel_allowance_non_taxable;
  if (earnings.commissions) total += earnings.commissions;

  if (earnings.overtime) {
    for (const ot of earnings.overtime) {
      total += ot.amount;
    }
  }
  if (earnings.bonuses) {
    for (const b of earnings.bonuses) {
      total += b.taxable + b.non_taxable;
    }
  }
  if (earnings.primas) {
    total += earnings.primas.payment;
    if (earnings.primas.non_taxable_payment)
      total += earnings.primas.non_taxable_payment;
  }
  if (earnings.cesantias) {
    total += earnings.cesantias.payment;
    total += earnings.cesantias.interest_payment;
  }
  if (earnings.vacations) {
    for (const v of earnings.vacations) {
      total += v.payment;
    }
  }
  if (earnings.disabilities) {
    for (const d of earnings.disabilities) {
      total += d.payment;
    }
  }
  if (earnings.licenses) {
    for (const l of earnings.licenses) {
      total += l.payment;
    }
  }

  return total;
}

/** Sums all deduction values to compute DeduccionesTotal. */
export function sumNominaDeductions(deductions: NominaDeduccionesData): number {
  let total = deductions.health_amount + deductions.pension_amount;

  if (deductions.solidarity_fund_amount)
    total += deductions.solidarity_fund_amount;
  if (deductions.subsistence_fund_amount)
    total += deductions.subsistence_fund_amount;
  if (deductions.retention) total += deductions.retention;
  if (deductions.advances) total += deductions.advances;

  if (deductions.other_deductions) {
    for (const d of deductions.other_deductions) {
      total += d.amount;
    }
  }

  return total;
}
