import { NitBaseLastDigit } from './fiscal-tax-calendar-2026';

/**
 * FQ4 (RQ4.8) — projected DIAN deadlines for years whose official calendar is
 * not published yet.
 *
 * Decreto 2229 de 2023 sets the national deadlines in business days "para el
 * año 2024 y siguientes": the due day is the 7th through 16th Colombian
 * business day of the due month, by the last digit of the base NIT
 * (1 → 7th … 9 → 15th, 0 → 16th). The official 2026 VAT, INC and withholding
 * tables follow that rule. Dates computed here are ESTIMATES
 * (`due_date_verified=false`) until the official calendar of the year is
 * loaded; the reminders job refreshes them once a verified date exists.
 */
export const PROJECTED_CALENDAR_LEGAL_BASIS =
  'Decreto 2229 de 2023 (plazos en días hábiles para 2024 y siguientes)';

/** Calendar years with a projected (not official) table. */
export const PROJECTED_CALENDAR_YEARS: ReadonlySet<number> = new Set([2027]);

/** Business-day ordinal of the due day, by last digit of the base NIT. */
export const BUSINESS_DAY_ORDINAL_BY_NIT_DIGIT: Readonly<
  Record<NitBaseLastDigit, number>
> = { 1: 7, 2: 8, 3: 9, 4: 10, 5: 11, 6: 12, 7: 13, 8: 14, 9: 15, 0: 16 };

function utc(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day));
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/** Ley 51 de 1983: movable holidays move to the following Monday. */
function nextMonday(date: Date): Date {
  const weekday = date.getUTCDay();
  return weekday === 1 ? date : addDays(date, (8 - weekday) % 7);
}

/** Gregorian Easter Sunday (anonymous algorithm). */
function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(year, month, day);
}

/** Colombian public holidays (ISO dates) for a year. */
export function colombianHolidays(year: number): ReadonlySet<string> {
  const fixed: Array<[number, number]> = [
    [1, 1],
    [5, 1],
    [7, 20],
    [8, 7],
    [12, 8],
    [12, 25],
  ];
  const movable: Array<[number, number]> = [
    [1, 6],
    [3, 19],
    [6, 29],
    [8, 15],
    [10, 12],
    [11, 1],
    [11, 11],
  ];
  const easter = easterSunday(year);
  const dates = [
    ...fixed.map(([month, day]) => utc(year, month, day)),
    ...movable.map(([month, day]) => nextMonday(utc(year, month, day))),
    addDays(easter, -3), // Jueves Santo
    addDays(easter, -2), // Viernes Santo
    nextMonday(addDays(easter, 39)), // Ascensión
    nextMonday(addDays(easter, 60)), // Corpus Christi
    nextMonday(addDays(easter, 68)), // Sagrado Corazón
  ];
  return new Set(dates.map((date) => date.toISOString().slice(0, 10)));
}

/** Day of month of the n-th business day (Mon–Fri, not a holiday). */
export function nthBusinessDay(
  year: number,
  month: number,
  ordinal: number,
): number | null {
  const holidays = colombianHolidays(year);
  let count = 0;
  for (let day = 1; day <= 31; day++) {
    const date = utc(year, month, day);
    if (date.getUTCMonth() !== month - 1) break;
    const weekday = date.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    if (holidays.has(date.toISOString().slice(0, 10))) continue;
    count += 1;
    if (count === ordinal) return day;
  }
  return null;
}

/** Projected due date for a due month and NIT digit. */
export function projectedDueDate(
  dueYear: number,
  dueMonth: number,
  nitDigit: NitBaseLastDigit,
): Date | null {
  const day = nthBusinessDay(
    dueYear,
    dueMonth,
    BUSINESS_DAY_ORDINAL_BY_NIT_DIGIT[nitDigit],
  );
  return day == null ? null : utc(dueYear, dueMonth, day);
}
