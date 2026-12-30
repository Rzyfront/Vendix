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
export function attachmentNumberKeys(fileName: string): string[] {
  const words = wordsOf(attachmentStem(fileName));
  if (words.length === 0 || words.length > MAX_WORDS) return [];
  const found = new Set<string>();
  for (let from = 0; from < words.length; from += 1) {
    for (let to = from + 1; to <= words.length; to += 1) {
      const key = words.slice(from, to).join('');
      const rest = [...words.slice(0, from), ...words.slice(to)];
      // «10482» alone may be a date or a phone: only with words that name an invoice around.
      const sure = /[A-Z]/.test(key) || rest.every((word) => PLAIN_WORDS.has(word));
      if (/\d/.test(key) && key.length <= 64 && sure) found.add(key);
    }
  }
  return [...found];
}

export interface AttachmentNumber {
  number: string;
  key: string;
  /** Third parties of the rows with that number: with several, nobody knows whose the file is. */
  parties: number;
}

/** The only number of `known` that name is of, or `null`. */
export function linkAttachment(fileName: string, known: ReadonlyMap<string, readonly AttachmentNumber[]>): string | null {
  const found = attachmentNumberKeys(fileName).flatMap((key) => known.get(key) ?? []);
  const stem = wordsOf(attachmentStem(fileName)).join(' ');
  // «FV-10482_1» with FV-10482 and FV-10482-1 both there: the one written just like that.
  const same = found.filter(({ number }) => wordsOf(number).join(' ') === stem);
  const [one, ...others] = found.length > 1 && same.length > 0 ? same : found;
  return one && others.length === 0 && one.parties <= 1 ? one.number : null;
}
