import { normalizeSearchText } from '../../../../../common/utils/search-text.util';

/**
 * QUI-1516 · What the messages say about a reservation. The AI turns «el viernes
 * a las 8» into a date and an hour; these checks drop what nobody wrote.
 */

/** Sunday first, as `Date.getUTCDay()`. */
const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
/** Each month with the ways it is written; January first. */
const MONTHS = [
  ['enero', 'ene'], ['febrero', 'feb'], ['marzo', 'mar'], ['abril', 'abr'], ['mayo', 'may'],
  ['junio', 'jun'], ['julio', 'jul'], ['agosto', 'ago'], ['septiembre', 'setiembre', 'sept', 'sep'],
  ['octubre', 'oct'], ['noviembre', 'nov'], ['diciembre', 'dic'],
];
/** Days with a name of their own, as `MM-DD`. */
const NAMED_DAYS: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/\bnoche ?buena\b/, ['12-24']],
  [/\bnavidad\b/, ['12-25']],
  [/\b(noche ?vieja|fin de ano)\b/, ['12-31']],
  // «Para año nuevo» is said of the night before and of the day itself.
  [/\bano nuevo\b/, ['12-31', '01-01']],
  [/\bsan valentin\b/, ['02-14']],
  [/\bhalloween\b/, ['10-31']],
];
/** They name a day without saying which one: «en 8 días», «la otra semana». */
const VAGUE_DAYS = ['dias', 'semana', 'finde', 'festivo'];
/** They name no day: a greeting and «8 de la mañana». */
const NOT_A_DAY =
  /\bfeliz (navidad|ano)\b( nuevo\b)?|\bbuen(os|as)? (dias?|tardes|noches)\b|\b(de|en|por) la (manana|tarde|noche)\b/g;
const NUMBER_WORDS: Readonly<Record<string, number>> = {
  un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8,
  nueve: 9, diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, veinte: 20,
  pareja: 2, docena: 12,
};

/** Plain words; the search keeps the «ñ», here «mañana» is compared as `manana`. */
const words = (text: string): string[] =>
  text
    .split(/\s+/)
    .flatMap((word) => normalizeSearchText(word).replace(/ñ/g, 'n').split(' '))
    .filter(Boolean);

/** Numbers written with digits or words, in the order they appear. */
function numbersIn(text: string): number[] {
  const spelled = words(text.replace(/\d+/g, ' ')).flatMap((word) => NUMBER_WORDS[word] ?? []);
  return [...(text.match(/\d+/g) ?? []).map(Number), ...spelled];
}

/** A real `YYYY-MM-DD`, or null. */
export function realDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

/** «25 de diciembre», «25 dic», «25/12», «el 25». A day after its weekday follows the weekday. */
function writesDate(text: string, plain: string, date: string): boolean {
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  for (const [, first, second] of text.matchAll(/(?<!\d)(\d{1,2})\s*[/-]\s*(\d{1,2})(?!\d)/g)) {
    if (Number(first) === day && Number(second) === month) return true;
  }
  const spelled = Object.keys(NUMBER_WORDS).filter((word) => NUMBER_WORDS[word] === day);
  const number = `(?:0?${[day, ...spelled, ...(day === 1 ? ['primero'] : [])].join('|')})`;
  const name = `(?:${MONTHS[month - 1].join('|')})`;
  const anyMonth = `(?:${MONTHS.flat().join('|')})`;
  const free = `(?<!\\b(?:${WEEKDAYS.join('|')}) )`;
  return new RegExp(
    `${free}\\b${number}(?: (?:y|o|al?) \\d{1,2})? (?:de )?${name}\\b|\\b${name} ${number}\\b|` +
      `\\b(?:el|dia) ${number}\\b(?! (?:de )?${anyMonth}\\b)`,
  ).test(plain);
}

/** Days from the one the message was sent: «hoy» 0, «mañana» 1, «pasado mañana» 2. */
function relativeDays(plain: string): number[] {
  const rest = plain.replace(/\bpasado manana\b/g, ' ');
  const today = /\bhoy\b|\besta (noche|tarde|manana)\b/.test(rest);
  const tomorrow = /\bmanana\b/.test(rest.replace(/\besta manana\b/g, ' '));
  return [...(today ? [0] : []), ...(tomorrow ? [1] : []), ...(rest !== plain ? [2] : [])];
}

export function namesWeekday(text: string): boolean {
  return words(text).some((word) => WEEKDAYS.includes(word));
}

/**
 * This message names a day and it can be this one: «el viernes» is never a
 * Thursday. When it names several, one is enough. `sentOn` is the day it was
 * sent, `YYYY-MM-DD`: «mañana» is counted from there. `vague`: «la otra semana»
 * is enough; not when another message names the weekday.
 */
export function saysDate(text: string, date: string, sentOn?: string, vague = true): boolean {
  const plain = words(text).join(' ').replace(NOT_A_DAY, ' ').replace(/\s+/g, ' ').trim();
  const said = plain.split(' ');
  const weekdays = WEEKDAYS.filter((day) => said.includes(day));
  const time = Date.parse(`${date}T00:00:00Z`);
  if (weekdays.includes(WEEKDAYS[new Date(time).getUTCDay()])) return true;
  if (writesDate(text, plain, date)) return true;
  if (NAMED_DAYS.some(([name, days]) => days.includes(date.slice(5)) && name.test(plain))) return true;
  const relative = relativeDays(plain);
  if (relative.length) {
    if (!sentOn) return true;
    const days = Math.round((time - Date.parse(`${sentOn}T00:00:00Z`)) / 86_400_000);
    if (relative.includes(days)) return true;
  }
  return vague && !weekdays.length && said.some((word) => VAGUE_DAYS.includes(word));
}

const SPELLED = `(?:\\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')})`;
/** «8 personas», «somos 8», «mesa para 8»: how many come, not when. */
const PEOPLE_COUNT = new RegExp(
  `\\b${SPELLED} (?:personas?|pax|adult[oa]s?|nin[oa]s?|invitad[oa]s?|comensales|puestos?|sillas?)\\b|` +
    `\\b(?:somos|seremos|(?:mesa|reserva) para) ${SPELLED}\\b` +
    `(?! (?:\\d|[ap] ?m\\b|de la|en punto|y (?:media|cuarto)|horas?\\b))`,
  'g',
);

/** `HH:mm` whose hour the messages say, in 12 or 24 hours. */
export function saysTime(text: string, time: string): boolean {
  const hour = Number(time.slice(0, 2));
  const said = words(text);
  if (hour === 12 && said.includes('mediodia')) return true;
  if (hour === 0 && said.includes('medianoche')) return true;
  // «un cuarto para las ocho» is 7:45: the hour named is the next one.
  const hours = [hour, hour % 12 || 12, ...(time.endsWith('45') ? [(hour % 12) + 1] : [])];
  return numbersIn(said.join(' ').replace(PEOPLE_COUNT, ' ')).some((number) => hours.includes(number));
}

/** The number itself or the sum of two («2 adultos y 3 niños» are 5). */
export function saysPeople(text: string, people: number): boolean {
  const numbers = numbersIn(text);
  return numbers.some(
    (number, index) =>
      number === people ||
      numbers.some((other, at) => at > index && number + other === people),
  );
}

/** `viernes 2026-12-25`: the weekday avoids that the AI counts days by itself. */
export function namedDay(date: string): string {
  return `${WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]} ${date}`;
}

/** «jueves, 24 de diciembre», as the window shows it. */
export function readableDay(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('es-CO', {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
  });
}

/** «8:00 p. m.» */
export function readableTime(time: string): string {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 || 12}:${time.slice(3, 5)} ${hour < 12 ? 'a. m.' : 'p. m.'}`;
}

/** End of a booking typed by hand: the start plus the duration of the service. */
export function endTimeOf(start: string, minutes: number): string {
  const [hour, minute] = start.split(':').map(Number);
  const total = (hour * 60 + minute + minutes) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
