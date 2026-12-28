import type { ImportDocumentCheckView, ImportDocumentTotalCheck } from '../../contracts/imports-contract';
import type { NormalizeCellIssue } from '../../normalize/normalize.types';

/** What the check of a document takes and gives (u4-03): the doubts of a cell, and the tables as the staging has them. */

// ─── Doubts ─────────────────────────────────────────────────────────────────

/** Row confidence of a doubtful row (uncertain cells). */
export const IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE = 0.5;
/** Row confidence of a row from a cut page or with a marker not restored. */
export const IMPORT_AI_LOW_ROW_CONFIDENCE = 0.3;
/** Why the rows of a page still cut after splitting are doubtful (§7.2). */
export const IMPORT_AI_TRUNCATED_PAGE_REASON = 'La página tiene más filas de las que se pudieron leer';
/** Why a row with an invented or deformed D8 marker is doubtful (§7.2 E3u). */
export const IMPORT_AI_UNRECOVERED_VALUE_REASON = 'El valor no se pudo recuperar';

/** Doubts the extractor writes on a whole row (`raw.doubt`). */
export const IMPORT_AI_ROW_DOUBTS = {
  truncated_page: { code: 'ai_truncated_page', message: IMPORT_AI_TRUNCATED_PAGE_REASON },
  unrecovered_value: { code: 'ai_unrecovered_value', message: IMPORT_AI_UNRECOVERED_VALUE_REASON },
} as const;

export const DOCUMENT_DOUBT_CODES = {
  uncertain: 'ai_uncertain_cell',
  duplicate: 'document_overlap_row',
  summary: 'document_summary_row',
  total: 'document_total_mismatch',
  /** Another printed total that neither the lines nor the charges explain. */
  other_total: 'document_total_unexplained',
  /** Several invoices read together: nobody can tell whose total it is. */
  unassigned_total: 'document_total_unassigned',
  /** «Total cartera»: named like a total, but not as the one of the document. */
  unknown_total: 'document_total_unrecognized',
  /** A printed total and no lines with a value to compare it with. */
  unchecked_total: 'document_total_unchecked',
} as const;

export const OTHER_TOTAL_MESSAGE = 'Este total no se explica con las líneas del documento: revísalo';
export const UNASSIGNED_TOTAL_MESSAGE = 'Se leyeron varias facturas juntas y no se sabe de cuál es este total: revisa sus líneas';

export const UNKNOWN_TOTAL_MESSAGE = 'Parece un total, pero no sabemos de qué: no se comparó con las líneas, revísalo';
export const UNCHECKED_TOTAL_MESSAGE = 'Este total no se pudo comparar con las líneas: revísalo';
export const BLANK_TOTAL_MESSAGE = 'No se pudo leer la cifra de este total: escríbela para compararla con las líneas';
export const STACKED_TOTAL_MESSAGE = 'Trae varios totales en una celda y no se pudieron comparar con las líneas: revísalos';
export const MAYBE_TOTAL_MESSAGE = 'Puede ser un total del documento, no una línea: si lo es, exclúyela para no cargarla';

export const ISSUE_MESSAGES: Readonly<Record<NormalizeCellIssue, string>> = {
  invalid_number: 'No se entiende como número',
  invalid_date: 'No se entiende como fecha',
  invalid_email: 'No parece un correo',
  invalid_phone: 'No parece un teléfono',
  nit_dv_mismatch: 'El dígito de verificación no corresponde a este NIT',
  invalid_document: 'No parece un número de documento',
};

/** Why a cell (or, without a column, the row) is doubtful. */
export interface DocumentDoubt {
  /** Column ref of the table; `null` = the whole row. */
  column: string | null;
  code: string;
  message: string;
}

// ─── Input ──────────────────────────────────────────────────────────────────

type DocumentTableKey = { table_key: string; is_manual: boolean; locator?: string | null };

/** Name of a table «Escribir a mano» of a page (§7.6); {@link documentTablePage} reads the page back. */
export const manualPageLocator = (page: number): string => `pág. ${page} · a mano`;

/**
 * Whether the table is part of a document: read from a page of it (`ai-p3`,
 * `p3`, `p3t2`), or written by hand for a page that was not read, whose lines
 * also add up to the printed total. A sheet, or a manual table of no page, is not.
 */
export function isDocumentTable(table: DocumentTableKey): boolean {
  return documentTablePage(table) !== null;
}

export function documentTablePage({ table_key, is_manual, locator }: DocumentTableKey): number | null {
  const match = is_manual ? /^pág\. (\d+) · a mano$/.exec(locator ?? '') : /^(?:ai-)?p(\d+)(?:-?t\d+)?$/.exec(table_key);
  return match ? Number(match[1]) : null;
}

export interface DocumentCheckColumn {
  ref: string;
  header: string;
  field: string | null;
}

export interface DocumentCheckRow {
  id: string;
  row_number: number;
  page: number;
  /** Values by column ref with the edits of the person; `null` = a layout op takes the row out. */
  values: Record<string, string> | null;
  /** The cells as read: a total row still tells the total after it was taken out. */
  read: Record<string, string>;
  excluded: boolean;
  /** Columns the person wrote: what the model doubted there no longer holds. */
  edited: ReadonlySet<string>;
  /** Columns the model was not sure of. */
  uncertain: readonly string[];
  /** Columns with a value that could not be put back. */
  unrecovered: readonly string[];
  /** Doubt of the extractor about the row. */
  doubt?: { code: string; message: string };
}

export interface DocumentCheckTable {
  id: string;
  page: number;
  /** `false`: the table is left out, so its lines are not going to be loaded. */
  included: boolean;
  /** Copy of another page of the document: neither its lines nor what it prints count again. */
  copy?: boolean;
  /** One photo cut into strips: a repeated line may be the same one, read twice. */
  photo: boolean;
  /** Written by the person: its lines count, but there is no reading to doubt. */
  manual?: boolean;
  /** Only some rows of the document («Reintentar errores»): they do not add up to its total. */
  partial?: boolean;
  columns: readonly DocumentCheckColumn[];
  rows: readonly DocumentCheckRow[];
  /** `import_tables.document_header`, in any of its stored shapes. */
  header: unknown;
}

export interface DocumentCheckResult {
  rows: Map<string, { doubts: DocumentDoubt[]; confidence: number | null }>;
  tables: Map<string, ImportDocumentCheckView>;
  /** One entry per document of the source with lines to compare with a total. */
  totals: { table_ids: string[]; total: ImportDocumentTotalCheck }[];
}
