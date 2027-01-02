import { Prisma } from '@prisma/client';
import { columnDecimal, type ColumnDecimal } from '../adapters/products-measure';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { cellsOfColumn, compileLayout, entryRef, readColumnMap, readLayoutOps } from './staging-layout';

/**
 * How the column of the quantities of a products table writes its decimals
 * (u5-55): «7,5» in one row tells that the «1.500» of another is fifteen
 * hundred. «Corregir ahora» and «Dividir» leave a table with some rows of that
 * column only, so it takes with it what the whole column told: the same cell is
 * never read in two ways.
 */

/** Key of `import_tables.decided_by`: what the column told in the table the rows come from. */
export const QUANTITY_DECIMALS_KEY = 'quantity_decimals';

export interface QuantityDecimals {
  /** Cell of the file (index of `raw.cells`) of the column. */
  cell: number;
  decimal: ColumnDecimal;
}

type FiguresClient = Parameters<typeof importScopedQueryRaw>[0];

interface FiguresTable {
  id: bigint;
  run_id: number;
  store_id: number;
  target_key: string | null;
  column_map: unknown;
  layout_ops: unknown;
  decided_by: unknown;
}

const COLUMN_DECIMALS: readonly unknown[] = [',', '.', 'both', 'mixed', 'lone'];

/** What a table that took some rows of the column keeps of it. */
export function inheritedDecimals(decided_by: unknown): QuantityDecimals | null {
  const saved = (decided_by as Record<string, unknown> | null | undefined)?.[QUANTITY_DECIMALS_KEY] as Partial<QuantityDecimals> | null | undefined;
  return saved && typeof saved.cell === 'number' && COLUMN_DECIMALS.includes(saved.decimal) ? (saved as QuantityDecimals) : null;
}

/** What the file wrote in the whole column of the quantities; what a person typed proves nothing of it. `null`: it tells nothing. */
export async function quantityDecimals(client: FiguresClient, table: FiguresTable): Promise<QuantityDecimals | null> {
  if (table.target_key !== 'products') return null;
  const map = readColumnMap(table.column_map);
  const entry = map.find((e) => e.field === 'stock_quantity');
  const ref = entry ? entryRef(entry) : null;
  if (!ref) return null;
  const layout = compileLayout(readLayoutOps(table.layout_ops));
  const [cell, ...others] = cellsOfColumn(ref, layout, map.length + layout.merges.length);
  if (cell === undefined || others.length > 0 || layout.splits.some((op) => op.col === Number(ref))) return null;
  const from = inheritedDecimals(table.decided_by);
  if (from?.cell === cell) return from;
  const out = [...layout.dropped, ...(layout.headerRowRef ? [layout.headerRowRef] : [])];
  const decimal = columnDecimal(await figuresOf(client, table, cell, out));
  return decimal === null ? null : { cell, decimal };
}

/** `decided_by` of a table that takes some rows of the column. */
export const withQuantityDecimals = (decided_by: unknown, decimals: QuantityDecimals): Prisma.InputJsonValue =>
  ({ ...(decided_by && typeof decided_by === 'object' ? decided_by : {}), [QUANTITY_DECIMALS_KEY]: { ...decimals } }) as Prisma.InputJsonValue;

/**
 * Different figures with a separator the file wrote in a cell of the rows of a
 * table, and how each one was read. Not the numbers of a workbook: Excel shows
 * them always the same way, which says nothing of how the texts are written.
 * `without`: rows that are not data.
 */
async function figuresOf(client: FiguresClient, table: FiguresTable, cell: number, without: string[]): Promise<{ text: string; value: string }[]> {
  const value = Prisma.sql`raw->'cells'->>${cell}::int`;
  const text = Prisma.sql`coalesce(raw->'file'->>${String(cell)}::text, ${value})`;
  return importScopedQueryRaw<{ text: string; value: string }[]>(
    client,
    importScopedSql`
    SELECT DISTINCT ${text} AS text, coalesce(${value}, '') AS value
    FROM import_staging_rows
    WHERE ${tenantSql({ store_id: table.store_id })} AND run_id = ${table.run_id} AND table_id = ${table.id}
      AND row_ref <> ALL(${without}::text[]) AND ${text} ~ '[.,]'
      AND NOT coalesce(raw->'native', '[]'::jsonb) @> to_jsonb(${String(cell)}::text)`,
  );
}
