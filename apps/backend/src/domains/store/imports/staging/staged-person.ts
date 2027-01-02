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
