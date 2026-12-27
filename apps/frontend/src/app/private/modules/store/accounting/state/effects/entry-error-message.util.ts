import { toApiErrorView } from '../../../../../../core/utils/api-error-view';

const FIELD_LABELS: Record<string, string> = {
  entry_type: 'el tipo de asiento',
  fiscal_period_id: 'el periodo fiscal',
  entry_date: 'la fecha',
  description: 'el concepto (máximo 500 letras)',
  source_document_type: 'el documento origen',
  source_document_id: 'el documento origen',
};

const LINE_FIELD_LABELS: Record<string, string> = {
  account_id: 'la cuenta',
  description: 'la descripción (máximo 500 letras)',
  debit_amount: 'el débito',
  credit_amount: 'el crédito',
};

/** «lines.0.account_id must be…» → «la cuenta de la línea 1». */
function invalidField(message: unknown): string | null {
  if (typeof message !== 'string') return null;
  const [path] = message.trim().split(' ');
  const line = /^lines\.(\d+)\.(\w+)$/.exec(path);
  if (!line) return FIELD_LABELS[path] ?? null;
  const label = LINE_FIELD_LABELS[line[2]];
  return label ? `${label} de la línea ${Number(line[1]) + 1}` : null;
}

/**
 * Sin respuesta del servidor no se sabe si el asiento quedó guardado: repetir
 * a ciegas puede dejarlo dos veces.
 */
const UNKNOWN_RESULT_STATUSES = [0, 502, 504];
const UNKNOWN_RESULT_MESSAGE =
  'Se perdió la conexión y no sabemos si el asiento se guardó. Antes de intentarlo de nuevo, abre Movimientos contables en otra pestaña y revisa que no esté ya en la lista.';

/** Por qué no se guardó el asiento, en español y con lo que hay que corregir. */
export function entryErrorMessage(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (UNKNOWN_RESULT_STATUSES.some((s) => s === status)) return UNKNOWN_RESULT_MESSAGE;
  const details = (error as { error?: { details?: { validationErrors?: unknown } } } | null)?.error
    ?.details?.validationErrors;
  const fields = Array.isArray(details)
    ? [...new Set(details.map(invalidField).filter((f): f is string => f !== null))]
    : [];
  if (fields.length > 0) return `Revisa ${fields.join(', ')} e inténtalo de nuevo.`;
  return toApiErrorView(error, 'No se pudo crear el asiento. Revisa los datos e inténtalo de nuevo.')
    .message;
}
