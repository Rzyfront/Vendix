import type { ImportArchiveFilter } from '../../services/archive.api';

const NUMBER_CHARS = 64;
const NAME_CHARS = 120;
/** Fewer digits than these are never a document. */
const DOCUMENT_DIGITS = 5;

/** «D1», «3M», «7up», «Ara 5»: letters and a few figures, with nothing between them but a space. */
const NAME_WITH_FIGURES = /^(?=.*\p{L})(?=.*\d)(?!(?:.*\d){4})[\p{L}\d& ]+$/u;

const pad = (value: string): string => value.padStart(2, '0');

/** `YYYY-MM-DD` of a date typed as in Colombia or as in a sheet; `null` when it does not exist. */
function dayOf(text: string): string | null {
  const local = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
  const iso = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(text);
  // «15/03/24»: only with slashes, «15-03-24» may be a number. The same century as the server reads in a sheet.
  const short = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(text);
  const [year, month, day] = local ? [local[3], local[2], local[1]] : short ? [`${Number(short[3]) < 30 ? '20' : '19'}${short[3]}`, short[2], short[1]] : iso ? [iso[1], iso[2], iso[3]] : [];
  if (!year || !month || !day) return null;
  const date = `${year}-${pad(month)}-${pad(day)}`;
  const real = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(real.getTime()) && real.toISOString().slice(0, 10) === date ? date : null;
}

/** Whether it is the document of somebody, with or without its type: digits, not a number with letters («FV-10482»). */
export const isArchiveDocument = (typed: string): boolean =>
  /^(?:(?:nit|n\.i\.t|rut|nuip|dni|c\.?c|c\.?e|t\.?i|pasaporte|c[eé]dula(?: (?:de )?(?:ciudadan[ií]a|extranjer[ií]a))?|tarjeta (?:de )?identidad|(?:documento|n[uú]mero)(?: de)?(?: (?:identidad|identificaci[oó]n))?)[.:]?\s*(?:n[o°º.]*[.:\s]|#)?)?[\d\s.,-]+$/i.test(typed.trim()) && typed.replace(/\D/g, '').length >= DOCUMENT_DIGITS;

/**
 * What was typed inside what was chosen in «Filtrar»: a date typed never
 * replaces the period chosen, both count. `null` when no date is in both.
 */
export function archiveSearchWithin(filters: ImportArchiveFilter, search: ImportArchiveFilter): ImportArchiveFilter | null {
  const from = [filters.date_from, search.date_from].filter((date) => date !== undefined).sort().at(-1);
  const to = [filters.date_to, search.date_to].filter((date) => date !== undefined).sort().at(0);
  if (from && to && from > to) return null;
  return { ...filters, ...search, ...(from ? { date_from: from } : {}), ...(to ? { date_to: to } : {}) };
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** «marzo 2024», «marzo de 2024», «03/2024», «2024-03»: the whole month. */
function monthOf(text: string): ImportArchiveFilter | null {
  const named = /^(\p{L}{3,10})\.?(?: de)? ((?:19|20)\d{2})$/iu.exec(text);
  const figures = /^(\d{1,2})[/-]((?:19|20)\d{2})$/.exec(text) ?? /^((?:19|20)\d{2})[/-](\d{1,2})$/.exec(text)?.map((part, at, all) => all[[0, 2, 1][at]]);
  const word = named?.[1].toLocaleLowerCase('es').replace('setiembre', 'septiembre');
  const month = word ? MONTHS.findIndex((name) => name === word || name.slice(0, 3) === word) + 1 : Number(figures?.[1] ?? 0);
  const year = named?.[2] ?? figures?.[2];
  if (!year || month < 1 || month > 12) return null;
  const last = new Date(Date.UTC(Number(year), month, 0)).getUTCDate();
  return { date_from: `${year}-${pad(String(month))}-01`, date_to: `${year}-${pad(String(month))}-${last}` };
}

/** How one meaning is called on the screen. */
export type ArchiveWay = 'number' | 'document' | 'name' | 'date' | 'month' | 'year';

export function archiveWayOf(search: ImportArchiveFilter): ArchiveWay | null {
  if (search.number) return 'number';
  if (search.document) return 'document';
  if (search.name) return 'name';
  if (!search.date_from) return null;
  if (search.date_from === search.date_to) return 'date';
  return search.date_from.slice(0, 7) === search.date_to?.slice(0, 7) ? 'month' : 'year';
}

/**
 * What the only search box may mean, in the order it is tried: the person
 * writes a number, a document, a name or a date and does not say which.
 */
export function archiveSearchesOf(typed: string): ImportArchiveFilter[] {
  const text = typed.trim().replace(/\s+/g, ' ');
  if (!text) return [{}];
  const day = dayOf(text);
  if (day) return [{ date_from: day, date_to: day }];

  const month = monthOf(text);
  const name = { name: text.slice(0, NAME_CHARS) };
  const digits = text.replace(/\D/g, '').length;
  if (digits === 0) return [name];
  const short = text.length <= NUMBER_CHARS;
  const year = /^(19|20)\d{2}$/.test(text);
  return [
    ...(month ? [month] : []),
    ...(short ? [{ number: text }] : []),
    ...(short && digits >= DOCUMENT_DIGITS ? [{ document: text }] : []),
    // «2023» is also a year.
    ...(year ? [{ date_from: `${text}-01-01`, date_to: `${text}-12-31` }] : []),
    // «Tienda 24», «D1», «3M»: a word next to a figure, or with a short one inside, may be a name.
    ...((/\s/.test(text) && /\p{L}{3,}/u.test(text)) || NAME_WITH_FIGURES.test(text) ? [name] : []),
    ...(short ? [] : [name]),
  ].filter((search, at, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(search)) === at);
}
