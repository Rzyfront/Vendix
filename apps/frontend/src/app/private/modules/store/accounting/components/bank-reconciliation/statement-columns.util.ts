import { ColumnMappingConfig } from '../../interfaces/accounting.interface';

const normalize = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

/**
 * Propone qué columna del extracto es cada campo. Si la cuenta ya guardó sus
 * columnas y el archivo las trae, se usan esas.
 */
export function suggestColumnMapping(
  headers: string[],
  rows: Record<string, string>[],
  saved?: ColumnMappingConfig | null,
): ColumnMappingConfig {
  const empty: ColumnMappingConfig = {
    date_column: '',
    description_column: '',
    amount_column: '',
    debit_column: '',
    credit_column: '',
    reference_column: '',
    date_format: 'YYYY-MM-DD',
    decimal_separator: '.',
  };
  if (
    saved &&
    [
      saved.date_column,
      saved.description_column,
      saved.amount_column,
      saved.debit_column,
      saved.credit_column,
      saved.reference_column,
    ].every((column) => !column || headers.includes(column))
  ) {
    return { ...empty, ...saved };
  }

  const find = (...words: string[]) =>
    headers.find((header) =>
      words.some((word) => normalize(header).includes(word)),
    ) ?? '';
  const debit_column = find('debito', 'debit', 'cargo', 'retiro');
  const credit_column = find('credito', 'credit', 'abono', 'deposito');
  // «Valor débito» y «Valor crédito» son dos columnas, no un valor único.
  const both = !!debit_column && !!credit_column;
  const amount_column = both ? '' : find('monto', 'amount', 'valor', 'importe');
  const date_column = find('fecha', 'date');

  return {
    ...empty,
    date_column,
    description_column: find('descripcion', 'description', 'concepto', 'detalle'),
    amount_column,
    debit_column: both ? debit_column : '',
    credit_column: both ? credit_column : '',
    reference_column: find('referencia', 'reference', 'ref'),
    date_format: guessDateFormat(rows.map((row) => row[date_column] ?? '')),
    decimal_separator: guessDecimalSeparator(
      rows.flatMap((row) =>
        [amount_column, debit_column, credit_column]
          .filter(Boolean)
          .map((column) => row[column] ?? ''),
      ),
    ),
  };
}

function guessDateFormat(values: string[]): string {
  const value = values.find((item) => item.trim())?.trim() ?? '';
  if (/^\d{1,2}\/\d{1,2}\/\d{4}/.test(value)) return 'DD/MM/YYYY';
  if (/^\d{1,2}-\d{1,2}-\d{4}/.test(value)) return 'DD-MM-YYYY';
  return 'YYYY-MM-DD';
}

/**
 * `1.234,56` → coma; `1,234.56` → punto; `20.000` → miles con punto → coma.
 * Un solo separador con tres cifras detrás es una pista débil: manda cualquier
 * otra fila que lo aclare.
 */
function guessDecimalSeparator(values: string[]): '.' | ',' {
  let weak: '.' | ',' | null = null;
  for (const value of values) {
    const comma = value.lastIndexOf(',');
    const dot = value.lastIndexOf('.');
    if (comma >= 0 && dot >= 0) return comma > dot ? ',' : '.';
    if (comma < 0 && dot < 0) continue;
    const used = comma >= 0 ? ',' : '.';
    const other = used === ',' ? '.' : ',';
    if (value.split(used).length > 2) return other;
    if (!/[.,]\d{3}(?!\d)/.test(value)) return used;
    weak ??= other;
  }
  return weak ?? '.';
}
