import { HttpException, Logger } from '@nestjs/common';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import type { ImportTargetKey } from '../contracts/imports-contract';
import {
  IMPORT_CHOICE_CODES,
  isChangingChoice,
  sameChanges,
  shownChanges,
  type ImportChosenRow,
  type ImportShownStock,
} from '../match/import-existing-choice';
import type { ImportExistingChange, ImportMatchedBy, ImportMatchRow } from '../match/import-existing.types';
import type { ImportApplyPageCtx, ImportApplyRowResult } from './import-apply.types';

/**
 * Load of the rows whose record the person chose to change (§18.4.3, u6-17):
 * the same steps for products, customers and suppliers. Each unit (a row, or a
 * product with its variants) goes in its own savepoint of the page: its record
 * is locked, what the file changes is worked out again and compared with what
 * the preview showed, and only then written. A record somebody touched in
 * between is left alone, and the row says so.
 */

const logger = new Logger('ImportChosenRows');

/** Longest wait for a record another operation holds; above the 1 s Postgres takes to see a deadlock. */
export const CHOSEN_LOCK_WAIT_MS = 2_000;

/** Budget when the runner gives none (`ctx.options.deadline`). */
const DEFAULT_BUDGET_MS = 8_000;

const SAVEPOINT = 'import_apply_chosen';

const CHANGED_MESSAGE = 'Cambió en tu tienda después de la vista previa: se dejó como está. Vuelve a subir la fila para ver sus datos de hoy.';
const REPEATED_MESSAGE = 'Otra fila de esta importación ya cambió este registro: esta se omitió.';
const BUSY_MESSAGE = 'Otra operación estaba usando este registro. Reintenta la fila.';
const NO_TIME_MESSAGE = 'Esta fila no se alcanzó a cargar. Reintenta las filas con error.';

/**
 * Failures of a row that has nothing to correct: reading it again is enough.
 * `opening_changed` (u5-41): the opening balances were others when it loaded;
 * reading it again asks about the ones of today. `opening_unanswered` (u5-61):
 * the same, of the initial stock.
 */
export const IMPORT_MISSED_TURN_CODES = ['record_busy', 'page_time_exhausted', 'opening_changed', 'opening_unanswered'] as const;

/** What the file changes in a record, worked out with the record locked. */
export interface ChosenUnitPlan {
  /** By row: a unit of several rows compares each one with its own preview. */
  changes: ReadonlyMap<number, readonly ImportExistingChange[]>;
  /** Something the preview did not know: the row is an error. */
  error?: { row_id: number; code: string; message: string; field?: string };
}

export interface ChosenRowsWriter<P extends ChosenUnitPlan> {
  entity: ImportTargetKey;
  /** Locks the record of `unit` and reads what the file changes; `null` = it is gone. */
  plan(unit: ImportChosenRow[]): Promise<P | null>;
  /** Writes `plan`. Only called when something changes. */
  write(unit: ImportChosenRow[], plan: P): Promise<ImportApplyRowResult[]>;
}

export const chosenRowError = (row: { id: number }, code: string, message: string, field?: string): ImportApplyRowResult => ({
  row_id: BigInt(row.id),
  status: 'error',
  error: { code, message, ...(field ? { field } : {}) },
});

/** The row leaves its record as it is, and says why. */
export const leftAlone = (row: ImportChosenRow, code: string, message: string): ImportApplyRowResult => ({
  row_id: BigInt(row.id),
  status: 'skipped',
  existing: {
    matched_by: row.matched_by as ImportMatchedBy,
    existing_id: row.existing_id ?? null,
    issue: { code, message, severity: 'warning' },
  },
});

/** Another operation kept the record all the time the page could wait. */
export const busyRow = (row: ImportChosenRow): ImportApplyRowResult => chosenRowError(row, 'record_busy', BUSY_MESSAGE);

export const changedSincePreview = (row: ImportChosenRow): ImportApplyRowResult => leftAlone(row, IMPORT_CHOICE_CODES.changed, CHANGED_MESSAGE);

const unchanged = (row: ImportChosenRow): ImportApplyRowResult => ({ row_id: BigInt(row.id), status: 'skipped' });

const messageOf = (error: HttpException): string => {
  const body = error.getResponse();
  const message = typeof body === 'string' ? body : (body as { message?: unknown })?.message;
  return Array.isArray(message) ? message.join('; ') : typeof message === 'string' ? message : error.message;
};

/** `lock_timeout` or a deadlock: the savepoint recovers them. */
export const isBusy = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === '55P03' || code === '40P01' || code === 'P2034' || /lock timeout|deadlock detected|\b55P03\b/i.test(String(message ?? ''));
};

/** Unique key somebody took meanwhile: data of the row, not a failure of the database. */
const isTaken = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === 'P2002' || code === '23505' || /\b23505\b|duplicate key value/i.test(String(message ?? ''));
};

/** A value that does not fit its column. */
const isBadValue = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === 'P2000' || code === 'P2020' || /\b2200[13]\b|value too long|out of range/i.test(String(message ?? ''));
};

type ChosenCtx = ApplyCtx & Partial<Pick<ImportApplyPageCtx, 'options'>>;

/**
 * One unit in its own savepoint of the page: what goes wrong with its rows
 * takes back only them. A failure nobody expects still stops the page.
 */
export async function writeSavedUnit(
  unit: readonly ImportChosenRow[],
  ctx: ChosenCtx,
  entity: ImportTargetKey,
  write: () => Promise<ImportApplyRowResult[]>,
  deadline = ctx.options?.deadline ?? Date.now() + DEFAULT_BUDGET_MS,
): Promise<ImportApplyRowResult[]> {
  const { tx } = ctx;
  const wait = Math.min(CHOSEN_LOCK_WAIT_MS, deadline - Date.now());
  if (wait <= 0) return unit.map((row) => chosenRowError(row, 'page_time_exhausted', NO_TIME_MESSAGE));
  await tx.$executeRawUnsafe(`SAVEPOINT ${SAVEPOINT}`);
  try {
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${Math.max(1, Math.floor(wait))}`);
    const results = await write();
    await tx.$executeRawUnsafe('SET LOCAL lock_timeout TO DEFAULT');
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return results;
  } catch (error) {
    const failure = isBusy(error)
      ? { code: 'record_busy', message: BUSY_MESSAGE }
      : error instanceof HttpException
        ? { code: 'writer_rejected', message: messageOf(error) }
        : isTaken(error)
          ? { code: 'key_in_use', message: 'Un código o documento de la fila ya lo usa otro registro.' }
          : isBadValue(error)
            ? { code: 'writer_rejected', message: 'Un dato de la fila es más largo o más grande de lo que se puede guardar. Corrígelo.' }
            : null;
    if (!failure) throw error;
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    logger.warn(`run=${ctx.run_public_id} ${entity} rows=${unit.map((row) => row.id).join(',')}: ${(error as Error)?.message}`);
    return unit.map((row) => chosenRowError(row, failure.code, failure.message));
  }
}

export async function writeChosenRows<P extends ChosenUnitPlan>(
  units: readonly ImportChosenRow[][],
  ctx: ChosenCtx,
  writer: ChosenRowsWriter<P>,
): Promise<ImportApplyRowResult[]> {
  const out: ImportApplyRowResult[] = [];
  const deadline = ctx.options?.deadline ?? Date.now() + DEFAULT_BUDGET_MS;
  // Two loads over the same records take them in the same order, whatever the one of each file.
  const recordOf = (unit: readonly ImportChosenRow[]): number => unit.find((row) => row.existing_id)?.existing_id ?? 0;
  const ordered = [...units].sort((a, b) => recordOf(a) - recordOf(b));
  const inRun = await updatedByRun(ctx, writer.entity, units.flatMap((unit) => unit.flatMap((row) => row.existing_id ?? [])));
  for (const unit of ordered) {
    const record = unit.find((row) => row.existing_id)?.existing_id ?? null;
    const results = await writeSavedUnit(unit, ctx, writer.entity, () => writeUnit(unit, writer, record !== null && inRun.has(record)), deadline);
    if (record !== null && results.some((r) => r.status === 'updated')) inRun.add(record);
    out.push(...results);
  }
  return out;
}

async function writeUnit<P extends ChosenUnitPlan>(
  unit: ImportChosenRow[],
  writer: ChosenRowsWriter<P>,
  /** Another row of the run already changed this record. */
  repeated: boolean,
): Promise<ImportApplyRowResult[]> {
  const plan = await writer.plan(unit);
  if (!plan) return unit.map(changedSincePreview);
  const { error } = plan;
  if (error) {
    return unit.map((row) => chosenRowError(row, error.code, error.message, row.id === error.row_id ? error.field : undefined));
  }
  const agrees = unit.every((row) => {
    const shown = shownChanges(row.raw)?.changes ?? [];
    const now = plan.changes.get(row.id) ?? [];
    // What another row of the file already wrote is no longer a change.
    return repeated ? now.every((change) => sameChanges([change], shown.filter((s) => s.field === change.field && s.after === change.after))) : sameChanges(shown, now);
  });
  if (!agrees) return unit.map((row) => (repeated ? leftAlone(row, IMPORT_CHOICE_CODES.repeated, REPEATED_MESSAGE) : changedSincePreview(row)));
  if (unit.every((row) => (plan.changes.get(row.id) ?? []).length === 0 && !shownChanges(row.raw)?.stock)) return unit.map(unchanged);
  return writer.write(unit, plan);
}

/** Records of `entity` this run already changed, or created, in another row. */
async function updatedByRun(ctx: ApplyCtx, entity: string, ids: readonly number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const found = await importScopedQueryRaw<{ id: number }[]>(
    ctx.tx as never,
    importScopedSql`SELECT DISTINCT i."entity_id"::int AS id FROM "import_run_items" i
      WHERE ${tenantSql({ store_id: ctx.snapshot.store_id }, 'i')} AND i."run_id" = ${ctx.snapshot.run_id}
        AND i."entity" = ${entity} AND i."entity_id" = ANY(${[...new Set(ids)]}::int[])`,
  );
  return new Set(found.map((row) => Number(row.id)));
}

/**
 * Units of a count whose stock is no longer the one the preview showed: the
 * person approved going from that number, not from another one. The levels
 * stay locked until the page ends, so a sale waits and takes its units from
 * the counted ones. The products writer already holds them (`claim`).
 */
export async function movedStock(ctx: ApplyCtx, counts: readonly { row_id: number; stock: ImportShownStock }[]): Promise<Set<number>> {
  if (counts.length === 0) return new Set();
  const store = { store_id: ctx.snapshot.store_id };
  const found = await importScopedQueryRaw<{ product_id: number; variant_id: number | null; location_id: number; quantity: number }[]>(
    ctx.tx as never,
    importScopedSql`SELECT s."product_id", s."product_variant_id" AS variant_id, s."location_id", s."quantity_on_hand" AS quantity
      FROM "stock_levels" s JOIN "products" p ON p."id" = s."product_id"
      WHERE ${tenantSql(store, 'p')} AND (s."product_id", COALESCE(s."product_variant_id", 0), s."location_id") IN (
        SELECT * FROM unnest(
          ${counts.map(({ stock }) => stock.product_id)}::int[],
          ${counts.map(({ stock }) => stock.variant_id ?? 0)}::int[],
          ${counts.map(({ stock }) => stock.location_id)}::int[]))
      ORDER BY s."id" FOR UPDATE OF s`,
  );
  const key = (product: unknown, variant: unknown, location: unknown): string => `${product}:${variant ?? ''}:${location}`;
  const onHand = new Map(found.map((s) => [key(s.product_id, s.variant_id, s.location_id), Number(s.quantity)]));
  return new Set(
    counts
      .filter(({ stock }) => (onHand.get(key(stock.product_id, stock.variant_id, stock.location_id)) ?? 0) !== stock.before)
      .map(({ row_id }) => row_id),
  );
}

/** Locks what the counts of rows already committed need, without ever waiting with a row in its hand; answers the rows another operation keeps. */
export interface LateCountsClaimer {
  claimCounts(counts: readonly { row: ImportChosenRow; stock: ImportShownStock }[], ctx: ChosenCtx): Promise<Set<number>>;
}

const claimsCounts = (handler: object): handler is LateCountsClaimer => 'claimCounts' in handler && typeof handler.claimCounts === 'function';

/** Counts tried after their page, by what can be done with each one now. */
export interface LateCounts {
  /** Locked, and with the stock the person approved starting from. */
  ready: Set<number>;
  /** Another operation holds them: another round may count them. */
  busy: Set<number>;
  /** Their stock is another one: they are not counted. */
  moved: Set<number>;
}

/**
 * The commit of a page lets go of its stock, so a count left for later is
 * compared again before it is written (u5-40): a sale in between would be
 * erased and its entry would say another quantity. A count that does not say
 * from which stock it starts is in none of the three: nobody can tell whether
 * it still holds, so it is not written.
 */
export async function recheckLateCounts(handler: object, rows: readonly ImportMatchRow[], ctx: ChosenCtx): Promise<LateCounts> {
  const counts = rows.flatMap((row) => {
    const stock = shownChanges(row.raw)?.stock;
    return stock && Number.isFinite(stock.before) && isChangingChoice(row.existing_choice) ? [{ row: { ...row, choice: row.existing_choice }, stock }] : [];
  });
  if (counts.length === 0 || !claimsCounts(handler)) return { ready: new Set(), busy: new Set(), moved: new Set() };
  const busy = await handler.claimCounts(counts, ctx);
  const own = counts.filter(({ row }) => !busy.has(row.id)).map(({ row, stock }) => ({ row_id: row.id, stock }));
  const moved = await movedStock(ctx, own);
  return { ready: new Set(own.flatMap(({ row_id }) => (moved.has(row_id) ? [] : [row_id]))), busy, moved };
}
