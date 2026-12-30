import { normalizeSearchText } from '../../../../../common/utils/search-text.util';

/**
 * QUI-1516 · What the messages say about a reservation. The AI turns «el viernes
 * a las 8» into a date and an hour; these checks drop what nobody wrote.
 */

/** Sunday first, as `Date.getUTCDay()`. */
const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const MONTHS = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
  'septiembre', 'setiembre', 'octubre', 'noviembre', 'diciembre',
];
const RELATIVE_DAYS = ['hoy', 'manana', 'pasado', 'dias', 'semana', 'finde', 'festivo'];
/** They name no day: a greeting and «8 de la mañana». */
const NOT_A_DAY = /\bbuen(os|as)? (dias?|tardes|noches)\b|\b(de|en|por) la (manana|tarde|noche)\b/g;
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

/**
 * The messages name some day and it can be this one: «el viernes» is never a
 * Thursday. A message that names several weekdays only needs one to match.
 */
export function saysDate(text: string, date: string): boolean {
  const plain = words(text).join(' ').replace(NOT_A_DAY, ' ');
  const said = plain.split(' ');
  const weekdays = WEEKDAYS.filter((day) => said.includes(day));
  const day = new Date(`${date}T00:00:00Z`);
  const number = day.getUTCDate();
  if (weekdays.length) {
    return weekdays.includes(WEEKDAYS[day.getUTCDay()]);
  }
  if (said.some((word) => MONTHS.includes(word)) || /\d{1,2}\s*[/-]\s*\d{1,2}/.test(text)) {
    return numbersIn(text).includes(number) || said.includes('primero');
  }
  return (
    said.some((word) => RELATIVE_DAYS.includes(word)) ||
    /\besta (noche|tarde|manana)\b/.test(plain) ||
    (/\b(el|dia) \d{1,2}\b/.test(plain) && numbersIn(text).includes(number))
  );
}

/** `HH:mm` whose hour the messages say, in 12 or 24 hours. */
export function saysTime(text: string, time: string): boolean {
  const hour = Number(time.slice(0, 2));
  const said = words(text);
  if (hour === 12 && said.includes('mediodia')) return true;
  if (hour === 0 && said.includes('medianoche')) return true;
  // «un cuarto para las ocho» is 7:45: the hour named is the next one.
  const hours = [hour, hour % 12 || 12, ...(time.endsWith('45') ? [(hour % 12) + 1] : [])];
  return numbersIn(text).some((number) => hours.includes(number));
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

/** End of a booking typed by hand: the start plus the duration of the service. */
export function endTimeOf(start: string, minutes: number): string {
  const [hour, minute] = start.split(':').map(Number);
  const total = (hour * 60 + minute + minutes) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
