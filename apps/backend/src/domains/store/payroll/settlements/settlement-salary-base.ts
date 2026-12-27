import { commercialDaysInclusive } from '../calculation/colombian-rules';

const DAY_MS = 86_400_000;

/** One payroll period already approved or paid to the employee. */
export interface SalaryPeriod {
  start: Date;
  end: Date;
  /** Monthly salary in force in the period. */
  base_salary: number;
  /** Overtime and surcharges paid in the period. */
  overtime: number;
  /** Commissions and salary bonuses paid in the period. */
  commissions: number;
  /** Part of `commissions` that was registered as a bonus. */
  bonuses?: number;
}

export interface SalaryAverage {
  /** Average monthly fixed salary in the window. */
  fixed: number;
  /** Average monthly overtime and surcharges. */
  overtime: number;
  /** Average monthly commissions and salary bonuses. */
  commissions: number;
  /** Total of the window (not monthly) registered as a bonus. */
  bonuses_total: number;
  /** Days of the window that have a payroll. */
  payroll_days: number;
  /** Days of the window the average rests on. */
  days_used: number;
  /** Days of the whole window. When above `days_used`, the average is partial. */
  window_days: number;
}

/**
 * Average monthly salary earned between two dates, from the payroll history.
 *
 * - Only days backed by a payroll are averaged: the Supreme Court (SL1659-2025)
 *   allows computing only time actually earned, so a gap is not a zero month.
 * - Days after the last payroll (the month of the termination) count with the
 *   current salary, which is what the employee is earning then. Their variable
 *   pay is unknown, so they only back the average of a fixed salary.
 * - `days_used` says how much of the window that is: one month of payrolls must
 *   never pass for a whole year.
 *
 * Returns null when no payroll touches the window.
 */
export function averageSalary(
  history: SalaryPeriod[],
  window_start: Date,
  window_end: Date,
  current_salary: number,
): SalaryAverage | null {
  const clipped = history
    .map((period) => {
      const start = period.start > window_start ? period.start : window_start;
      const end = period.end < window_end ? period.end : window_end;
      if (start > end) return null;
      const days = commercialDaysInclusive(start, end);
      const period_days = commercialDaysInclusive(period.start, period.end);
      if (days <= 0 || period_days <= 0) return null;
      return { ...period, start, end, days, share: days / period_days };
    })
    .filter((period) => period !== null)
    .sort((a, b) => a.start.getTime() - b.start.getTime());

  if (clipped.length === 0) return null;

  const { covered_days, merged_start, merged_end } = mergeCoverage(clipped);
  const tail_days = Math.max(
    commercialDaysInclusive(merged_start, window_end) -
      commercialDaysInclusive(merged_start, merged_end),
    0,
  );

  const sum = (pick: (period: (typeof clipped)[number]) => number) =>
    clipped.reduce((total, period) => total + pick(period), 0);
  const salary_days = sum((period) => period.days);

  const overtime =
    (sum((period) => period.overtime * period.share) / covered_days) * 30;
  const commissions =
    (sum((period) => period.commissions * period.share) / covered_days) * 30;
  const window_days = commercialDaysInclusive(window_start, window_end);

  return {
    fixed:
      (sum((period) => period.base_salary * period.days) +
        current_salary * tail_days) /
      (salary_days + tail_days),
    overtime,
    commissions,
    bonuses_total: sum((period) => (period.bonuses ?? 0) * period.share),
    payroll_days: covered_days,
    days_used: Math.min(
      overtime + commissions > 0 ? covered_days : covered_days + tail_days,
      window_days,
    ),
    window_days,
  };
}

/**
 * Days covered by payrolls sorted by start, plus the last continuous stretch.
 * Two payrolls over the same dates (e.g. two stores) count those days once.
 */
function mergeCoverage(sorted: Array<Pick<SalaryPeriod, 'start' | 'end'>>): {
  covered_days: number;
  merged_start: Date;
  merged_end: Date;
} {
  let covered_days = 0;
  let merged_start = sorted[0].start;
  let merged_end = sorted[0].end;
  for (const period of sorted.slice(1)) {
    if (period.start.getTime() <= merged_end.getTime()) {
      if (period.end > merged_end) merged_end = period.end;
      continue;
    }
    covered_days += commercialDaysInclusive(merged_start, merged_end);
    merged_start = period.start;
    merged_end = period.end;
  }
  covered_days += commercialDaysInclusive(merged_start, merged_end);
  return { covered_days, merged_start, merged_end };
}

/**
 * How many days before the month of the termination have a payroll. That month
 * is left out because its payroll is usually not approved yet at settlement.
 */
export function payrollCoverage(
  history: SalaryPeriod[],
  window_start: Date,
  termination_date: Date,
): { covered_days: number; window_days: number } {
  const window_end = new Date(
    Date.UTC(
      termination_date.getUTCFullYear(),
      termination_date.getUTCMonth(),
      0,
    ),
  );
  if (window_start > window_end) return { covered_days: 0, window_days: 0 };

  const window_days = commercialDaysInclusive(window_start, window_end);
  const clipped = withinContract(history, window_start, window_end).sort(
    (a, b) => a.start.getTime() - b.start.getTime(),
  );
  return {
    covered_days:
      clipped.length > 0
        ? Math.min(mergeCoverage(clipped).covered_days, window_days)
        : 0,
    window_days,
  };
}

/**
 * Trims every payroll to the days the contract was in force, keeping its
 * variable pay whole: what a payroll paid in the month of hire or termination
 * was earned entirely inside the contract, so it must not be prorated.
 */
export function withinContract(
  history: SalaryPeriod[],
  hire_date: Date,
  termination_date: Date,
): SalaryPeriod[] {
  return history
    .filter(
      (period) => period.end >= hire_date && period.start <= termination_date,
    )
    .map((period) => ({
      ...period,
      start: period.start > hire_date ? period.start : hire_date,
      end: period.end < termination_date ? period.end : termination_date,
    }));
}

/** True when a payroll inside the window used a salary other than the current. */
export function salaryChangedWithin(
  history: SalaryPeriod[],
  window_start: Date,
  window_end: Date,
  current_salary: number,
): boolean {
  return history.some(
    (period) =>
      period.end >= window_start &&
      period.start <= window_end &&
      Math.abs(period.base_salary - current_salary) >= 0.01,
  );
}

/**
 * True when the salary changed after `window_start` but before `year_start`,
 * so the change is left out of the average of the settled year.
 *
 * A raise that starts with the year (the usual one) does not count: the last
 * payroll of December still has the old salary. When that payroll is missing,
 * the current salary is compared instead.
 */
export function salaryChangedBeforeYear(
  history: SalaryPeriod[],
  window_start: Date,
  year_start: Date,
  current_salary: number,
): boolean {
  if (window_start >= year_start) return false;
  const year_end = new Date(year_start.getTime() - DAY_MS);
  const december = history.find(
    (period) => period.start <= year_end && period.end >= year_end,
  );
  return salaryChangedWithin(
    history.filter((period) => period.start < year_start),
    window_start,
    year_end,
    december?.base_salary ?? current_salary,
  );
}

/**
 * Start of the last `months` months of service, counting the end date.
 *
 * A termination that closes its commercial month (day 30, 31 or the last of
 * February) covers whole months, so the window starts on the 1st: June 30
 * minus three months is April 1, never March 31.
 */
export function monthsBefore(date: Date, months: number): Date {
  const target_month = date.getUTCMonth() - months;
  const closes_month =
    date.getUTCDate() >= 30 ||
    new Date(date.getTime() + DAY_MS).getUTCDate() === 1;
  if (closes_month) {
    return new Date(Date.UTC(date.getUTCFullYear(), target_month + 1, 1));
  }
  const last_day = new Date(
    Date.UTC(date.getUTCFullYear(), target_month + 1, 0),
  ).getUTCDate();
  const same_day = Date.UTC(
    date.getUTCFullYear(),
    target_month,
    Math.min(date.getUTCDate(), last_day),
  );
  return new Date(same_day + DAY_MS);
}

/** Salary period built from a payroll item (earnings is the stored JSON). */
export function salaryPeriodFromPayrollItem(item: {
  base_salary: unknown;
  earnings: unknown;
  payroll_run: { period_start: Date; period_end: Date };
}): SalaryPeriod {
  const earnings = (item.earnings ?? {}) as {
    overtime?: Array<{ amount?: number }>;
    bonuses?: Array<{ taxable?: number }>;
    commissions?: number;
  };
  const list = <T>(value: T[] | undefined): T[] =>
    Array.isArray(value) ? value : [];
  const bonuses = list(earnings.bonuses).reduce(
    (total, entry) => total + (Number(entry.taxable) || 0),
    0,
  );
  return {
    start: item.payroll_run.period_start,
    end: item.payroll_run.period_end,
    base_salary: Number(item.base_salary),
    overtime: list(earnings.overtime).reduce(
      (total, entry) => total + (Number(entry.amount) || 0),
      0,
    ),
    commissions: (Number(earnings.commissions) || 0) + bonuses,
    bonuses,
  };
}
