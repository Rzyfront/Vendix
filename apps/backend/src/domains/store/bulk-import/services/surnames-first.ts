import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { computeNitDv } from '@common/utils/nit.util';
import { documentTypeFromText, looksLikeCompany } from '../../customers/ai-import/customer-ingest.profile';

/**
 * «Apellidos y nombres»: one column with the whole name, the last names first.
 *
 * Como dueño que trae su nómina, quiero que «PEREZ GOMEZ JUAN CARLOS» quede con
 * sus nombres y sus apellidos donde van, para que la nómina electrónica diga
 * «PEREZ» como primer apellido.
 *
 * Only the title of the column says the order, so the name is split where the
 * title is still known. Every writer already prefers `first_name` and
 * `last_name`, and `full_name` stays as the file has it.
 */
export const SURNAMES_FIRST_TITLES: readonly string[] = [
  'apellidos y nombres',
  'apellidos y nombre',
  'apellido y nombres',
  'apellido y nombre',
  'apellidos nombres',
  'apellidos nombre',
  'apellido nombres',
  'apellido nombre',
  'apellido s y nombre s',
];

export const surnamesFirst = (title: string): boolean => {
  const key = ` ${headerKey(title)} `;
  return SURNAMES_FIRST_TITLES.some((known) => key.includes(` ${headerKey(known)} `));
};

const text = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();

/** Words of a name, with «De la Cruz» and «Del Carmen» as one. */
const nameWords = (full: string): string[] => full.match(/(?:(?:de|del|la|las|los|san|santa|van|von)\s+)*\S+/gi) ?? [];

/**
 * «PEREZ GOMEZ JUAN CARLOS» → first half the last names; with an odd number of
 * words the last names take the one left over. A comma says it without a doubt.
 */
export function splitSurnamesFirst(name: unknown): { first_name: string; last_name: string } | null {
  const full = text(name);
  const [last, first, more] = full.split(',').map((part) => part.trim());
  if (first !== undefined) return last && first && more === undefined ? { first_name: first, last_name: last } : null;
  const words = nameWords(full);
  if (words.length < 2) return null;
  const half = Math.ceil(words.length / 2);
  return { first_name: words.slice(half).join(' '), last_name: words.slice(0, half).join(' ') };
}

/** The same column may bring companies, whose name is never split. */
function isCompanyRow(data: Record<string, unknown>): boolean {
  if (text(data.legal_name) || documentTypeFromText(text(data.document_type)) === 'NIT') return true;
  if (/^(persona )?jur[ií]dica$/i.test(text(data.person_type)) || looksLikeCompany(text(data.full_name))) return true;
  const number = text(data.document_number).replace(/[.\s]/g, '');
  const nit = /^([89]\d{8})-?(\d?)$/.exec(number);
  return !text(data.document_type) && nit !== null && (!nit[2] || number.includes('-') || computeNitDv(nit[1]) === nit[2]);
}

/** Row whose `full_name` came under a title of {@link SURNAMES_FIRST_TITLES}, with its two parts. */
export function withSplitName<T extends Record<string, unknown>>(data: T): T {
  if (text(data.first_name) || text(data.last_name) || isCompanyRow(data)) return data;
  const names = splitSurnamesFirst(data.full_name);
  return names ? { ...data, ...names } : data;
}

/**
 * «PEREZ GOMEZ JUAN»: with an odd number of words nobody knows where the last
 * names end. `null`: the name was not split here, or there is no doubt.
 */
export function oddNameWarning(data: Record<string, unknown>): string | null {
  const full = text(data.full_name);
  const [first, last] = [text(data.first_name), text(data.last_name)];
  if (!first || !last || nameWords(full).length % 2 === 0 || full !== `${last} ${first}`) return null;
  return `Se guardará con nombres «${first}» y apellidos «${last}». Si no es así, sepáralos con una coma: «Apellidos, Nombres».`;
}

/** Code of {@link oddNameWarning}. */
export const ODD_NAME_CODE = 'name_split_doubtful';
