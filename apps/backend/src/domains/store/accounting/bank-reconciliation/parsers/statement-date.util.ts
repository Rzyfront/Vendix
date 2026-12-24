/**
 * QUI-1330 — fechas del extracto. Una fecha sin año, con año corto o que no
 * existe se rechaza con su motivo: nunca se guarda en otro año. «05/11» solo
 * se completa con el periodo impreso, y si cae dentro de él.
 */

export type StatementDateFormat = 'DMY' | 'MDY' | 'YMD';

const MONTHS: Record<string, number> = {
  ene: 1, jan: 1, feb: 2, mar: 3, abr: 4, apr: 4, may: 5, jun: 6, jul: 7,
  ago: 8, aug: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12, dec: 12,
};

const fail = (raw: string, reason: string): never => {
  throw new Error(`La fecha "${raw}" ${reason}.`);
};

/** Fecha local a medianoche, o null si el día no existe en el calendario. */
export function calendarDate(
  year: number,
  month: number,
  day: number,
): Date | null {
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day
    ? date
    : null;
}

export interface StatementPeriod {
  start: Date;
  end: Date;
}

/** Día y mes sin año, en el orden escrito, o null si no tiene esa forma. */
export function splitShortDate(
  raw: string,
): { parts: [number, number]; month?: number } | null {
  const text = raw.trim().toLowerCase();
  const numeric = /^(\d{1,2})(?:\s*[/\-.]\s*|\s+)(\d{1,2})$/.exec(text);
  if (numeric) return { parts: [Number(numeric[1]), Number(numeric[2])] };
  const named = /^(\d{1,2})[\s/\-.]*(?:de\s+)?([a-zé]{3,10})\.?$/.exec(text);
  const month = named && MONTHS[named[2].slice(0, 3)];
  return named && month ? { parts: [Number(named[1]), 0], month } : null;
}

/** La única fecha del periodo con ese día y mes; null si no hay o hay dos. */
export function dateInPeriod(
  short: NonNullable<ReturnType<typeof splitShortDate>>,
  order: StatementDateFormat,
  { start, end }: StatementPeriod,
): Date | null {
  const [first, second] = short.parts;
  const month = short.month ?? (order === 'MDY' ? first : second);
  const day = short.month || order !== 'MDY' ? first : second;
  const found: Date[] = [];
  for (let year = start.getFullYear(); year <= end.getFullYear(); year++) {
    const date = calendarDate(year, month, day);
    if (date && date >= start && date <= end) found.push(date);
  }
  return found.length === 1 ? found[0] : null;
}

const MONTH_NAME =
  '(ene(?:ro)?|feb(?:rero)?|mar(?:zo)?|abr(?:il)?|mayo?|jun(?:io)?|jul(?:io)?|ago(?:sto)?|sep(?:t|tiembre)?|setiembre|oct(?:ubre)?|nov(?:iembre)?|dic(?:iembre)?)\\b\\.?';
const MONTH_PERIOD = new RegExp(
  `\\b(?:mes|periodo|extracto|estado|informe|movimientos)\\b([^\\d]{0,60}?)\\b(?:${MONTH_NAME}\\s*(?:(?:del?\\s+)?[/\\-]?\\s*(\\d{4}))?\\s*(?:-|–|a|al|hasta)\\s*)?${MONTH_NAME}\\s*(?:del?\\s+)?[/\\-]?\\s*(\\d{4})(?!\\d)`,
);

/**
 * «Informe del mes: agosto /2018», «Extracto diciembre 2026 a enero 2027»: del
 * primer día al último. `text` va sin tildes y en minúsculas. El mes en que se
 * generó el documento no es su periodo.
 */
export function monthPeriod(text: string): StatementPeriod | null {
  const match = MONTH_PERIOD.exec(text);
  if (!match) return null;
  const [, before, from, from_year, to, to_year] = match;
  if (
    /generad|expedi|impres|emiti|elaborad|descarg|corte/.test(before) ||
    new RegExp(`\\b${MONTH_NAME}`).test(before)
  ) {
    return null;
  }
  const end_year = Number(to_year);
  const end_month = MONTHS[to.slice(0, 3)];
  const start_month = from ? MONTHS[from.slice(0, 3)] : end_month;
  const start_year = from_year
    ? Number(from_year)
    : start_month > end_month
      ? end_year - 1
      : end_year;
  const start = new Date(start_year, start_month - 1, 1);
  const end = new Date(end_year, end_month, 0);
  return start <= end ? { start, end } : null;
}

/** Los tres números de una fecha escrita, o null si no tiene esa forma. */
export function splitStatementDate(
  raw: string,
): { parts: [string, string, string]; month?: number } | null {
  const text = raw
    .trim()
    .replace(/[T\s,]+\d{1,2}:\d{2}.*$/i, '')
    .trim();
  const numeric = /^(\d{1,4})\s*[/\-.]\s*(\d{1,2})\s*[/\-.]\s*(\d{1,4})$/.exec(
    text,
  );
  if (numeric) return { parts: [numeric[1], numeric[2], numeric[3]] };
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (compact) return { parts: [compact[1], compact[2], compact[3]] };
  const named = text
    .toLowerCase()
    .match(/^(\d{1,4})[\s/\-.]*(?:de\s+)?([a-zé]{3,10})\.?[\s/\-.,]*(?:del?\s+)?(\d{1,4})$/);
  const month = named && MONTHS[named[2].slice(0, 3)];
  if (named && month) return { parts: [named[1], '', named[3]], month };
  const english = text
    .toLowerCase()
    .match(/^([a-z]{3,10})\.?\s+(\d{1,2}),?\s+(\d{1,4})$/);
  const english_month = english && MONTHS[english[1].slice(0, 3)];
  return english && english_month
    ? { parts: [english[2], '', english[3]], month: english_month }
    : null;
}

/** Lee la fecha en el orden indicado o lanza el motivo, en español. */
export function parseStatementDate(
  raw: string,
  order: StatementDateFormat,
): Date {
  const split = splitStatementDate(raw);
  if (!split) {
    return fail(
      raw,
      /(?:^|\D)\d{4}(?:\D|$)/.test(raw)
        ? 'no se pudo leer'
        : 'no trae el año con cuatro cifras',
    );
  }
  const [first, second, third] = split.parts;
  const year_first = first.length === 4;
  if (!year_first && third.length !== 4) {
    return fail(raw, 'no trae el año con cuatro cifras');
  }
  // Con el mes en letras o el año adelante no hay orden que elegir.
  if (!split.month && year_first !== (order === 'YMD')) {
    return fail(raw, 'no tiene el orden de día, mes y año elegido');
  }
  const year = Number(year_first ? first : third);
  let month = split.month;
  let day = Number(year_first ? third : first);
  if (!month) {
    month = Number(second);
    if (order === 'MDY') [month, day] = [day, month];
  }
  return calendarDate(year, month, day) ?? fail(raw, 'no existe');
}
