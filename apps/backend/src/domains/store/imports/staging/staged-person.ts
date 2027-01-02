import { documentTypeFromText } from '../../customers/ai-import/customer-ingest.profile';
import { surnamesFirst, withSplitName } from '../../bulk-import/services/surnames-first';

/**
 * What the title of a column, or the words of its cell, say of a person,
 * before anything compares the row: «Apellidos y nombres» brings its last
 * names first, and «Cédula de ciudadanía» is `CC`. The cell shown stays as the
 * file has it.
 */
export function withPersonRead(data: Record<string, unknown>, columns: readonly { field: string | null; header?: string }[]): Record<string, unknown> {
  const type = typeof data.document_type === 'string' ? documentTypeFromText(data.document_type) : null;
  const read = type === null ? data : { ...data, document_type: type };
  const title = columns.find((column) => column.field === 'full_name')?.header;
  if (title !== undefined) return surnamesFirst(title) ? withSplitName(read) : read;
  // The file has a column of last names and this row leaves it empty: «Ana María» is not «Ana» «María».
  const blank = read.last_name === undefined && typeof read.first_name === 'string' && /\S\s+\S/.test(read.first_name);
  return blank && columns.some((column) => column.field === 'last_name') ? { ...read, last_name: '' } : read;
}

/** «CE 345678», «T.I. 1012345678», «Pasaporte AB12345»: the kind of document, and its number. Letters after it are of a code («ce7a1f») or of a passport. */
const TYPED_NUMBER = /^(\p{L}[\p{L}. ]*?)[\s.:#-]*(\d[\d.,\s-]*)$/u;
const PASSPORT = /^(pp|pa|pas|pasaporte|passport)[\s.:#-]+((?:[a-z]{1,3}[\s-]?)?\d.*)$/i;
/** «PA123456» may be the whole number of a passport. */
const STUCK_PASSPORT = /^pa\d/i;

/**
 * The kind of document somebody wrote next to its number, when no column says
 * it: without it the row would load as a cédula. «CC» and «NIT» stay as each
 * module already reads them. `textOf`: a field as the file, or the person, wrote it.
 */
export function withDocumentRead(data: Record<string, unknown>, textOf: (field: string) => string | undefined): Record<string, unknown> {
  if (typeof data.document_type === 'string' && data.document_type.trim() !== '') return data;
  const field = ['document_number', 'tax_id'].find((name) => typeof data[name] === 'string' && data[name] !== '');
  const written = field === undefined ? '' : (textOf(field) ?? '').trim();
  const said = PASSPORT.exec(written) ?? (STUCK_PASSPORT.test(written) ? null : TYPED_NUMBER.exec(written));
  const type = said && documentTypeFromText(/^pas$/i.test(said[1]) ? 'pasaporte' : said[1]);
  if (field === undefined || !said || !type || type === 'CC' || type === 'NIT') return data;
  return { ...data, document_type: type, ...(data[field] === written ? { [field]: said[2].trim() } : {}) };
}
