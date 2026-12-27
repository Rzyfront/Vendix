import { INITIAL_STOCK_REGISTER } from '../accounting/initial-stock-period';
import { tenantWhere } from '../common/import-tenant-sql';
import { readPageMark } from '../match/import-interrupted';
import { isImportTargetKey, type ImportLoadModule, type ImportTargetKey } from '../contracts/imports-contract';
import type { ImportApplyCursor } from './import-apply.types';

/** The reads {@link importPagesDone} needs: any client, with or without a store scope. */
export interface ImportPagesDb {
  import_tables: {
    findMany(args: { where: Record<string, unknown>; select: { apply_cursor: true; page_mark: true } }): PromiseLike<{ apply_cursor: unknown; page_mark: unknown }[]>;
  };
  import_run_items: {
    findFirst(args: { where: Record<string, unknown>; select: { id: true } }): PromiseLike<{ id: bigint } | null>;
  };
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function readApplyCursor(value: unknown): ImportApplyCursor {
  const v = record(value);
  const last = v.last_row_id;
  return {
    last_row_id:
      typeof last === 'string' && /^\d+$/.test(last)
        ? last
        : typeof last === 'number' && Number.isSafeInteger(last)
          ? String(last)
          : null,
    pages_done: Number.isSafeInteger(v.pages_done) ? Number(v.pages_done) : 0,
    pages_seen: Number.isSafeInteger(v.pages_seen) ? Number(v.pages_seen) : 0,
    ...(Number.isSafeInteger(v.written) && Number.isSafeInteger(v.errors) ? { written: Number(v.written), errors: Number(v.errors) } : {}),
  } as ImportApplyCursor;
}

/** What the table wrote so far; `null` when it was started without counting it. */
const figuresOf = (cursor: ImportApplyCursor): { written: number; errors: number } | null =>
  cursor.written !== undefined && cursor.errors !== undefined
    ? { written: cursor.written, errors: cursor.errors }
    : cursor.pages_seen > 0
      ? null
      : { written: 0, errors: 0 };

/** The cursor with the figures of what is about to commit with it. */
export function countInCursor(cursor: ImportApplyCursor, delta: { created?: number; updated?: number; errors: number }): ImportApplyCursor {
  const figures = figuresOf(cursor);
  if (!figures) return cursor;
  return {
    ...cursor,
    written: figures.written + (delta.created ?? 0) + (delta.updated ?? 0),
    errors: figures.errors + delta.errors,
  };
}

/** Modules of the load with what each one wrote; `tables` come in load order. */
export function importLoadModules(
  tables: readonly { target_key: string | null; status: string; cursor: ImportApplyCursor }[],
  current: ImportTargetKey | null,
): ImportLoadModule[] {
  const byTarget = new Map<ImportTargetKey, typeof tables[number][]>();
  for (const table of tables) {
    if (isImportTargetKey(table.target_key)) byTarget.set(table.target_key, [...(byTarget.get(table.target_key) ?? []), table]);
  }
  return [...byTarget].map(([target, own]) => {
    const figures = own.map((table) => figuresOf(table.cursor));
    const known = figures.every((f) => f !== null);
    const ended = own.every((table) => table.status === 'applied' || table.status === 'failed');
    return {
      target,
      state: target === current ? 'loading' : ended ? 'done' : 'waiting',
      ...(known
        ? {
            written: figures.reduce((sum, f) => sum + (f?.written ?? 0), 0),
            errors: figures.reduce((sum, f) => sum + (f?.errors ?? 0), 0),
          }
        : {}),
    };
  });
}

/**
 * Pages of the run that count as applied (the guard's `pages_done`, §13.2):
 * Σ `apply_cursor.pages_done`, plus each page a best-effort writer started
 * and did not commit (`page_mark`: it may have left records), plus one when
 * the run only created its categories or brands (their items).
 */
export async function importPagesDone(db: ImportPagesDb, storeId: number, runId: number): Promise<number> {
  const where = tenantWhere({ store_id: storeId }, { run_id: runId });
  const tables = await db.import_tables.findMany({ where, select: { apply_cursor: true, page_mark: true } });
  const pages = tables.reduce(
    (sum, t) => sum + readApplyCursor(t.apply_cursor).pages_done + Number(readPageMark(t.page_mark) !== null),
    0,
  );
  if (pages > 0) return pages;
  // The initial loads a table of entries took out are not something it loaded (u3-11).
  const written = await db.import_run_items.findFirst({ where: { ...where, entity: { not: INITIAL_STOCK_REGISTER } }, select: { id: true } });
  return Number(written !== null);
}
