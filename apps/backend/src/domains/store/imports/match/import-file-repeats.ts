import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ImportRowIssue } from '../contracts/imports-contract';
import { documentForms, sameDocument, type TypedDocument } from './import-existing.core';
import type { ExistingRawClient } from './import-existing.reader';

/**
 * Keys two rows of one file share although no rule makes them the same record
 * (u6-17): a cédula and the NIT of that cédula, or one SKU in two sheets. Only
 * a notice: nothing is joined nor left out.
 */

/** Sheets compared with each other, of one file or of several ({@link ImportFileRepeatHooks.repeatsAcrossFiles}), in the order they are loaded. */
export interface ImportFileScope {
  run_id: number;
  store_id: number;
  table_ids: readonly string[];
}

export interface ImportFileRow {
  id: number;
  table_id: string;
  sheet: string | null;
  /** Name of its file: a CSV has no sheet to be told by. */
  file: string | null;
  row_number: number;
  data: Record<string, unknown>;
  /** Record of the store the person chose to change with the row; `null` in a new one. */
  existing_id: number | null;
}

/** Hooks of a target whose rows are compared across the sheets of the file. */
export interface ImportFileRepeatHooks {
  /** Codes of the notices {@link fileRepeats} gives. */
  readonly fileRepeatCodes: readonly string[];
  /** The sheets of every file of the import are compared, not only the ones of one file. */
  readonly repeatsAcrossFiles?: boolean;
  fileRepeats(scope: ImportFileScope): Promise<Map<number, ImportRowIssue>>;
}

export const hasFileRepeats = <T>(handler: T): handler is T & ImportFileRepeatHooks =>
  !!handler && typeof (handler as Partial<ImportFileRepeatHooks>).fileRepeats === 'function';

/**
 * Rows still in the load that are not a record of the store, with something in
 * `field` (`null`: all of them); `only` narrows them. `chosen`: also the ones
 * that update or replace a record. `unchanged`: also the ones with nothing to
 * write for now, which are compared again when they load (a count).
 */
export async function fileRowsWith(
  db: ExistingRawClient,
  scope: ImportFileScope,
  field: string | null,
  { only = Prisma.empty, chosen = false, unchanged = false }: { only?: Prisma.Sql; chosen?: boolean; unchanged?: boolean } = {},
): Promise<ImportFileRow[]> {
  const found = await importScopedQueryRaw<(Omit<ImportFileRow, 'id'> & { id: bigint | number })[]>(
    db,
    importScopedSql`
      SELECT r."id", r."table_id"::text AS table_id, t."locator" AS sheet, s."file_name" AS file, r."row_number", r."data",
        CASE WHEN r."matched_by" IS NOT NULL THEN r."existing_id" END AS existing_id
      FROM "import_staging_rows" r JOIN "import_tables" t ON t."id" = r."table_id"
        LEFT JOIN "import_sources" s ON s."id" = t."source_id"
      WHERE ${tenantSql({ store_id: scope.store_id }, 'r')} AND r."run_id" = ${scope.run_id}
        AND r."table_id"::text = ANY(${[...scope.table_ids]}::text[])
        AND r."excluded" = false ${unchanged ? Prisma.empty : Prisma.sql`AND r."action" <> 'skip'`}
        AND (r."matched_by" IS NULL ${chosen ? Prisma.sql`OR r."existing_choice" IN ('update', 'replace')` : Prisma.empty})
        ${field === null ? Prisma.empty : Prisma.sql`AND btrim(coalesce(r."data" ->> ${field}::text, '')) <> ''`} ${only}
      ORDER BY t."apply_order" NULLS LAST, r."table_id", r."row_number", r."id"`,
  );
  return found.map((row) => ({ ...row, id: Number(row.id), row_number: Number(row.row_number), data: row.data ?? {}, existing_id: row.existing_id === null ? null : Number(row.existing_id) }));
}

/** «fila 5», and its sheet when it is another one; of another file, the name of that file. */
export function fileRowOf(other: ImportFileRow, row: ImportFileRow): string {
  const at = `fila ${other.row_number}`;
  if (other.table_id === row.table_id) return at;
  if (other.file && other.file !== row.file) {
    // The sheet of a CSV is called as its file, or «CSV».
    const sheet = other.sheet && !/\.(csv|tsv|txt)$/i.test(other.file) && !other.sheet.includes(other.file) ? `, hoja «${other.sheet}»` : '';
    return `${at} del archivo «${other.file}»${sheet}`;
  }
  return `${at} de ${other.sheet ? `«${other.sheet}»` : 'otra hoja'}`;
}

/** For each row, the first other one with its same document. */
export function sameDocumentRows(
  rows: readonly ImportFileRow[],
  documentOf: (data: Record<string, unknown>) => TypedDocument,
  counts: (row: ImportFileRow, other: ImportFileRow) => boolean = () => true,
): Map<number, { row: ImportFileRow; other: ImportFileRow }> {
  const own = rows.map((row) => ({ row, document: documentOf(row.data) }));
  const byForm = new Map<string, typeof own>();
  for (const entry of own) {
    for (const form of documentForms(entry.document)) {
      const bucket = byForm.get(form);
      if (bucket) bucket.push(entry);
      else byForm.set(form, [entry]);
    }
  }
  const out = new Map<number, { row: ImportFileRow; other: ImportFileRow }>();
  for (const { row, document } of own) {
    const near = documentForms(document).flatMap((form) => byForm.get(form) ?? []);
    const other = near.find((entry) => entry.row.id !== row.id && sameDocument(document, entry.document) && counts(row, entry.row));
    if (other) out.set(row.id, { row, other: other.row });
  }
  return out;
}
