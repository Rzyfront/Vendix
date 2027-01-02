/**
 * From the name of a file to the number of the document it is of (§18.2,
 * u6-14): «FV-10482.pdf», «Factura FV 10482 (1).pdf» and «fv10482_firmada.PDF»
 * are FV-10482. In doubt it links nothing: the file goes to «Documentos sin vincular».
 */

/** Words next to a number that is only figures, which say nothing of whose it is. */
const PLAIN_WORDS = new Set(
  ('FACTURA FACTURAS FACT VENTA VENTAS DE DEL LA EL ELECTRONICA RECIBO COMPROBANTE DOCUMENTO DOC NO NRO NUM NUMERO COPIA COPY ' +
    'PDF SCAN ESCANEADO ESCANEADA FIRMADA FIRMADO ORIGINAL ANULADA ANULADO').split(' '),
);
/** «FV-1032.pdf» when the other system keeps «FV» in a column of its own: only among sales, or it could be the receipt 1032 of somebody else. */
const SALE_WORDS = new Set(['FV', 'FE', 'FVE']);
/** Past these words it is a text, not a number. */
const MAX_WORDS = 12;

const wordsOf = (text: string): string[] =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

/** Without what separates its parts: «FV-10482» is `FV10482`. The same in SQL: {@link ImportArchiveAttachmentsRepository}. */
export const attachmentNumberKey = (number: string): string => wordsOf(number).join('');

/** Name without its folders, its extension nor the mark of a copy. */
export function attachmentStem(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  return base
    .replace(/\.[^.]{1,5}$/, '')
    .replace(/\s*\(\d{1,3}\)\s*$/, '')
    .replace(/[-_ ]+cop(ia|y)$/i, '');
}

/** What may be a document number in that name, as {@link attachmentNumberKey}. */
export function attachmentNumberKeys(fileName: string, isSales = false): string[] {
  const words = wordsOf(attachmentStem(fileName));
  if (words.length === 0 || words.length > MAX_WORDS) return [];
  const isPlain = (word: string): boolean => PLAIN_WORDS.has(word) || (isSales && SALE_WORDS.has(word));
  const found = new Set<string>();
  for (let from = 0; from < words.length; from += 1) {
    for (let to = from + 1; to <= words.length; to += 1) {
      const key = words.slice(from, to).join('');
      const rest = [...words.slice(0, from), ...words.slice(to)];
      // «10482» alone may be a date or a phone: only with words that name an invoice around.
      const sure = /[A-Z]/.test(key) || rest.every(isPlain);
      if (/\d/.test(key) && key.length <= 64 && sure) found.add(key);
    }
  }
  return [...found];
}

/** Numbers of something that is not a sale: «10482.pdf» is not the note NC-10482. */
const NOT_SALE_PREFIX = /^(NC|ND|RC|CE|CR|RM|OC|OP|PED|COT)/;

/** «10482.pdf», «FV_0010482.pdf»: the figure of a sale without the zeros on its left, and the prefix the name says. */
export function attachmentFigure(fileName: string): { prefix: string; figure: string } | null {
  const said = wordsOf(attachmentStem(fileName)).filter((word) => !PLAIN_WORDS.has(word)).join('');
  const [, prefix, figure] = /^([A-Z]{0,4})0*([1-9]\d*)$/.exec(said) ?? [];
  return figure && (prefix === '' || SALE_WORDS.has(prefix)) ? { prefix, figure } : null;
}

/** Among sales, when no number is written like the file: the only one with that figure. */
function sameFigure(fileName: string, known: ReadonlyMap<string, readonly AttachmentNumber[]>): AttachmentNumber[] {
  const said = attachmentFigure(fileName);
  if (!said) return [];
  return [...new Set([...known.values()].flat())].filter(({ key, prefixes }) => {
    const [, written, figure] = /^([A-Z]*)0*([1-9]\d*)$/.exec(key) ?? [];
    const prefix = written || wordsOf(prefixes?.[0] ?? '').join('');
    return figure === said.figure && !NOT_SALE_PREFIX.test(prefix) && (said.prefix === '' || prefix === '' || prefix === said.prefix);
  });
}

export interface AttachmentNumber {
  number: string;
  key: string;
  /** Third parties of the rows with that number: with several, nobody knows whose the file is. */
  parties: number;
  /** What the rows with that number have in the column of the prefix; `null` = nothing. */
  prefixes?: readonly (string | null)[];
}

/** «FV-120.pdf» is not the 120 of «POS»; «120.pdf» may be of either, when only one has it. */
function isOfItsPrefix(fileName: string, { key, prefixes = [null] }: AttachmentNumber, keys: readonly string[]): boolean {
  if (prefixes.length !== 1) return false;
  if (prefixes[0] === null) return true;
  const said = wordsOf(attachmentStem(fileName)).filter((word) => !PLAIN_WORDS.has(word)).join('');
  return said === key || keys.includes(wordsOf(prefixes[0]).join('') + key);
}

/** The only number of `known` that name is of, or `null`. */
export function linkAttachment(fileName: string, known: ReadonlyMap<string, readonly AttachmentNumber[]>, isSales = false): string | null {
  const keys = attachmentNumberKeys(fileName, isSales);
  const numbers = [...new Set(keys.flatMap((key) => known.get(key) ?? []))];
  const written = numbers.filter((number) => isOfItsPrefix(fileName, number, keys));
  // A number in two series is written the same in both: nobody knows in which of them the file goes.
  const found = written.length > 0 || !isSales ? written : sameFigure(fileName, known).filter(({ prefixes }) => (prefixes?.length ?? 1) === 1);
  const stem = wordsOf(attachmentStem(fileName)).join(' ');
  // «FV-10482_1» with FV-10482 and FV-10482-1 both there: the one written just like that.
  const same = found.filter(({ number }) => wordsOf(number).join(' ') === stem);
  const [one, ...others] = found.length > 1 && same.length > 0 ? same : found;
  return one && others.length === 0 && one.parties <= 1 ? one.number : null;
}
