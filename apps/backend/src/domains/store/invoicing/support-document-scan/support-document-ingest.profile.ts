import type { DocumentIngestProfile } from '@common/ai-ingest/profiles/ingest-profile.interface';
import type { JsonSchema } from '@common/ai-ingest/extraction/ai-extraction.service';
import { mergeFormAnswers } from '@common/ai-ingest/documents/merge-answers';
import {
  LAX_LIST,
  LAX_VALUE,
  laxObject,
} from '@common/ai-ingest/extraction/lax-schema';
import { SUPPORT_DOCUMENT_SCAN_MAX_FILE_BYTES } from './support-document-scan.types';

const LINE: JsonSchema = {
  type: ['object', 'null'],
  properties: {
    description: LAX_VALUE,
    quantity: LAX_VALUE,
    unit_price: LAX_VALUE,
    tax_rate: LAX_VALUE,
  },
};

/** Forma del prompt `support_document_ocr`; laxa: decide `normalize`. */
export const SUPPORT_DOCUMENT_SCAN_SCHEMA: JsonSchema = laxObject(
  ['document_kind', 'account_code', 'total'],
  {
    vendor: laxObject(
      [
        'document_type',
        'document_number',
        'verification_digit',
        'name',
        'person_type',
        'email',
        'phone',
        'address',
        'city_name',
        'department_name',
      ],
      {},
      true,
    ),
    document: laxObject(
      ['reference', 'issue_date', 'due_date', 'payment_form', 'currency'],
      {},
      true,
    ),
    lines: { type: ['array', 'null'], items: LINE },
    uncertain: LAX_LIST,
  },
);

/** Cabe en UNA llamada: el modelo cruza la cuenta de cobro con el RUT. */
export const SUPPORT_DOCUMENT_MAX_TOTAL_PAGES = 10;

export const SUPPORT_DOCUMENT_INGEST_PROFILE: DocumentIngestProfile = {
  key: 'support_document',
  mode: 'document',
  documentSchema: {
    name: 'support_document',
    schema: SUPPORT_DOCUMENT_SCAN_SCHEMA,
  },
  limits: {
    maxPages: SUPPORT_DOCUMENT_MAX_TOTAL_PAGES,
    pagesPerBatch: SUPPORT_DOCUMENT_MAX_TOTAL_PAGES,
    maxBytes: SUPPORT_DOCUMENT_SCAN_MAX_FILE_BYTES,
  },
};

/**
 * Varias partes (solo si el modelo cortó su respuesta) → una: los datos del
 * encabezado salen de la primera parte que los tenga y las líneas se juntan.
 * El total deja de servir para comparar: cada parte vio solo sus páginas.
 */
export function mergeSupportDocumentAnswers(
  answers: Record<string, unknown>[],
): Record<string, unknown> {
  if (answers.length <= 1) return answers[0] ?? {};
  return {
    ...mergeFormAnswers(answers).data,
    total: null,
    lines: answers.flatMap((a) => (Array.isArray(a?.lines) ? a.lines : [])),
  };
}
