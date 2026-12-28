import { documentTablePage, isDocumentTable } from '../extract/document/document-check.types';
import { groupDocuments } from '../extract/document/document-totals';
import { positionalHeader } from '../normalize/layout-detection';
import { normalizeHeader, readColumnMap } from '../staging/staging-layout';
import { STAGING_IGNORED_TABLE_STATUSES, isStagingTableReplaced, type StagingTableRecord } from '../staging/staging.types';
import { isEmptiedTable } from './import-half-read';

/**
 * Tables the AI read that are one question (u4-09).
 *
 * Como dueño que sube la factura de su proveedor en 10 páginas escaneadas,
 * quiero decir una sola vez a qué módulo va, para no repetirlo por página.
 *
 * One group = the tables of ONE document of ONE file with the same columns in
 * the same order. Two invoices of a PDF are two groups. A page without names
 * is never put with one that has them: by their position alone nobody knows
 * they are the same columns (§7.6). Among themselves, the pages of a document
 * without names are one group when they have the same number of columns
 * (u5-46): one answer gives them their module, never their columns. Nothing
 * is stored: the group is worked out from the tables each time.
 */
export type AiGroupTable = Pick<
  StagingTableRecord,
  'id' | 'source_id' | 'table_key' | 'is_manual' | 'locator' | 'status' | 'target_key' | 'column_map' | 'decided_by' | 'document_header'
>;

const AI_TABLE_KEY = /^ai-p\d+(?:-t\d+)?$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Read by the AI and still in the import. */
export const isAiTable = (table: AiGroupTable): boolean =>
  !table.is_manual && AI_TABLE_KEY.test(table.table_key) && !isStagingTableReplaced(table) && !isEmptiedTable(table);

/** It would load if somebody said where: no module, and nobody left it out. */
export const isUndecided = (table: Pick<AiGroupTable, 'target_key' | 'status'>): boolean =>
  !table.target_key && !STAGING_IGNORED_TABLE_STATUSES.includes(table.status);

/** The cascade already looked at it, or it continues one that it did. */
export const isClassified = (table: Pick<AiGroupTable, 'decided_by'>): boolean =>
  isRecord(table.decided_by) && isRecord(table.decided_by.target);

/** The person answered «No importar» for this table. */
export const isLeftOutByPerson = (table: Pick<AiGroupTable, 'status' | 'decided_by'>): boolean =>
  table.status === 'skipped' &&
  isRecord(table.decided_by) &&
  isRecord(table.decided_by.target) &&
  table.decided_by.target.decided_by === 'user' &&
  (table.decided_by.target.key ?? null) === null;

/** Column names the file gave, in order. */
export const aiTableHeaders = (table: Pick<AiGroupTable, 'column_map'>): string[] =>
  readColumnMap(table.column_map)
    .filter((c) => typeof c.column_index === 'number')
    .sort((a, b) => (a.column_index as number) - (b.column_index as number))
    .map((c) => String(c.header ?? ''));

/**
 * The name as the file wrote it: the cascade numbers a repeated one («Precio
 * (2)») and gives a position to one without a name («Columna C» the third,
 * «Columna 3»). «Columna SKU» is a name.
 */
const nameOf = (header: string, at: number): string => {
  const name = normalizeHeader(header.replace(/\s*\(\d+\)\s*$/, ''));
  return name === normalizeHeader(positionalHeader(at)) || /^columna \d+$/.test(name) ? '' : name;
};

/** The file named some of its columns; otherwise only their position is known. */
export const hasNamedColumns = (table: Pick<AiGroupTable, 'column_map'>): boolean => aiTableHeaders(table).some((h, at) => nameOf(h, at) !== '');

/** `width`: for a table that does not even say how many columns it has. */
const columnsKey = (table: AiGroupTable, width: number): string =>
  hasNamedColumns(table) ? JSON.stringify(aiTableHeaders(table).map(nameOf)) : `#${aiTableHeaders(table).length || width}`;

/** `tables`: every table of the run (or of the file), as the staging has them. In order of page. */
export function aiTableGroups<T extends AiGroupTable>(tables: readonly T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const source of new Set(tables.map((t) => t.source_id))) {
    const pages = tables
      .filter((t) => t.source_id === source && isDocumentTable(t) && !isStagingTableReplaced(t))
      .map((table) => ({ table, header: table.document_header, page: documentTablePage(table) ?? 0 }))
      .sort((a, b) => a.page - b.page || (a.table.id < b.table.id ? -1 : 1));
    groupDocuments(pages).forEach((document, at) => {
      const width = document.map(({ table }) => (isAiTable(table) && !hasNamedColumns(table) ? aiTableHeaders(table).length : 0)).find((n) => n > 0) ?? 0;
      for (const { table } of document) {
        if (!isAiTable(table)) continue;
        const key = `${source}|${at}|${columnsKey(table, width)}`;
        groups.set(key, [...(groups.get(key) ?? []), table]);
      }
    });
  }
  return [...groups.values()];
}

/** The tables decided together with `table`, itself out. */
export function aiTablePeers<T extends AiGroupTable>(tables: readonly T[], table: Pick<AiGroupTable, 'id'>): T[] {
  return (aiTableGroups(tables).find((group) => group.some((t) => t.id === table.id)) ?? []).filter((t) => t.id !== table.id);
}
