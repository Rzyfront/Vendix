import { colombianHolidays } from '../../../fiscal-operations/constants/fiscal-tax-calendar-projection';

const DAY_MS = 86_400_000;

export interface VacationNovelty {
  date_start: Date;
  date_end: Date | null;
  days: unknown;
}

/**
 * Business days of vacation consumed by the recorded novelties.
 *
 * The balance is counted in business days (CST 186) but the novelty may carry
 * the calendar days that were paid, Sundays and holidays included. With an end
 * date, only its Monday-to-Saturday non-holiday days consume the balance, so a
 * 21-calendar-day rest does not take 21 days away from the employee.
 */
export function countVacationDaysTaken(novelties: VacationNovelty[]): number {
  return novelties.reduce((total, novelty) => {
    const recorded = Math.max(Number(novelty.days ?? 0), 0);
    if (!novelty.date_end || novelty.date_end < novelty.date_start) {
      return total + recorded;
    }
    return (
      total +
      Math.min(recorded, businessDays(novelty.date_start, novelty.date_end))
    );
  }, 0);
}

/** Days of the recorded novelties that fall on or before the termination. */
export function countLeaveDays(
  novelties: VacationNovelty[],
  termination_date: Date,
): number {
  return novelties.reduce((total, novelty) => {
    const recorded = Math.max(Number(novelty.days ?? 0), 0);
    if (!novelty.date_end || novelty.date_end <= termination_date) {
      return total + recorded;
    }
    const until_termination =
      Math.floor(
        (termination_date.getTime() - novelty.date_start.getTime()) / DAY_MS,
      ) + 1;
    return total + Math.min(recorded, Math.max(until_termination, 0));
  }, 0);
}

function businessDays(start: Date, end: Date): number {
  let count = 0;
  const last = Date.UTC(
    end.getUTCFullYear(),
    end.getUTCMonth(),
    end.getUTCDate(),
  );
  let current = Date.UTC(
    start.getUTCFullYear(),
    start.getUTCMonth(),
    start.getUTCDate(),
  );
  for (; current <= last; current += DAY_MS) {
    const day = new Date(current);
    const is_holiday = colombianHolidays(day.getUTCFullYear()).has(
      day.toISOString().slice(0, 10),
    );
    if (day.getUTCDay() !== 0 && !is_holiday) count += 1;
  }
  return count;
}
