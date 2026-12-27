import { IMPORT_TARGET_PERMISSIONS, type ImportRunStatus } from '../../contracts/imports-contract';
import { IMPORT_SOURCE_LOAD_EXIT_STATUSES } from '../../cleanup/import-cleanup.constants';

/**
 * Where a UBL XML is on its way to Received documents (u3-18). Kept in
 * `import_tables.decided_by.received_document`: ids, a time and the reason of
 * the last failure, never values of the document. Pure: no I/O, so the run
 * view can use it.
 */
export const RECEIVED_DOCUMENT_KEY = 'received_document';

/** A registration that did not answer in this time (a crash) can be taken again. */
export const RECEIVED_XML_CLAIM_MS = 2 * 60_000;

export type ReceivedXmlDelivery =
  | { status: 'registering'; at: string }
  | { status: 'registered'; at: string; document_id: number }
  | { status: 'failed'; at: string; message: string };

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function receivedXmlDeliveryOf(table: { decided_by: unknown }): ReceivedXmlDelivery | null {
  const { status, at, document_id, message } = record(record(table.decided_by)[RECEIVED_DOCUMENT_KEY]);
  if (typeof at !== 'string') return null;
  if (status === 'registering') return { status, at };
  if (status === 'registered' && typeof document_id === 'number') return { status, at, document_id };
  if (status === 'failed') return { status, at, message: typeof message === 'string' ? message : '' };
  return null;
}

export const isReceivedXmlRegistered = (table: { decided_by: unknown }): boolean =>
  receivedXmlDeliveryOf(table)?.status === 'registered';

const isStale = (delivery: { at: string }, now: number): boolean => !(Date.parse(delivery.at) > now - RECEIVED_XML_CLAIM_MS);

/** Same permission as `POST invoicing/received-documents/import/xml`. */
export const RECEIVED_XML_PERMISSION = IMPORT_TARGET_PERMISSIONS.received_documents_xml.load.create![0];

/**
 * In review, or once its load ended: the other tables of a mixed run may load
 * first and the document still has its original (the kept copy, D21).
 */
export const receivedXmlRunAccepts = (status: string): boolean =>
  status === 'ready' || IMPORT_SOURCE_LOAD_EXIT_STATUSES.includes(status as ImportRunStatus);

export interface ReceivedXmlView {
  status: 'pending' | ReceivedXmlDelivery['status'];
  /** The document in Received documents. */
  document_id?: number;
  /** Why it was not registered. */
  message?: string;
  /**
   * «Registrar en Documentos recibidos», «Reintentar», or nothing to press.
   * `retry` on a registered document finishes the import: it is not registered
   * again, only what was left (keeping its original) is.
   */
  action: 'register' | 'retry' | null;
}

/** `tables[].received_document` of the run view; `{}` for any other target. */
export function receivedXmlView(
  table: { target_key: string | null; decided_by: unknown },
  run: { status: string },
  viewer: { is_author: boolean; permissions: readonly string[]; is_super_admin?: boolean },
  now = Date.now(),
  /** The import is still in review with nothing left but closing it (`onlyReceivedXmlLeft`). */
  unclosed = false,
): { received_document?: ReceivedXmlView } {
  if (table.target_key !== 'received_documents_xml') return {};
  const delivery = receivedXmlDeliveryOf(table);
  const mayRegister =
    viewer.is_author &&
    (!!viewer.is_super_admin || viewer.permissions.includes(RECEIVED_XML_PERMISSION)) &&
    receivedXmlRunAccepts(run.status);
  const open =
    !delivery ||
    delivery.status === 'failed' ||
    (delivery.status === 'registering' && isStale(delivery, now)) ||
    (delivery.status === 'registered' && run.status === 'ready' && unclosed);
  return {
    received_document: {
      status: delivery?.status ?? 'pending',
      ...(delivery?.status === 'registered' ? { document_id: delivery.document_id } : {}),
      ...(delivery?.status === 'failed' ? { message: delivery.message } : {}),
      action: mayRegister && open ? (delivery ? 'retry' : 'register') : null,
    },
  };
}
