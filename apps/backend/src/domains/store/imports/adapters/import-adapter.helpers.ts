import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import type { BulkImportEntity } from '../../bulk-import/bulk-import.types';
import { BULK_ENTITY_PROFILES } from '../../bulk-import/services/bulk-column-mapper.service';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
} from '../common/import-tenant-sql';
import type {
  ApplyRowEffect,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import type {
  EffectKind,
  FieldSpec,
  FieldSpecType,
  ImportRowIssue,
  ImportRowValidation,
  ImportRunItem,
} from '../contracts/imports-contract';
import type { RevertItemReference } from '../revert/posterior-activity.probe';

/**
 * Field definition of a target adapter: a `FieldSpec` whose synonyms come from
 * the legacy mapper profile (single source of truth) plus `extra_synonyms`.
 */
export interface AdapterFieldDef {
  key: string;
  label: string;
  type: FieldSpecType;
  required?: boolean;
  max_length?: number;
  examples?: string[];
  enum_values?: string[];
  description?: string;
  extra_synonyms?: string[];
}

/** `FieldSpec`s with the synonyms of `BULK_ENTITY_PROFILES[profile]`. */
export function fieldsFromProfile(
  profile: BulkImportEntity,
  defs: readonly AdapterFieldDef[],
): FieldSpec[] {
  const synonyms = BULK_ENTITY_PROFILES[profile].synonyms;
  return defs.map(({ extra_synonyms, required, ...def }) => ({
    ...def,
    required: required ?? false,
    synonyms: [
      ...new Set([...(synonyms[def.key] ?? []), ...(extra_synonyms ?? [])]),
    ],
  }));
}

export const isEmptyValue = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === 'string' && value.trim() === '');

/** Trimmed, lower-case comparable value; `null` when empty. */
export const keyValue = (value: unknown): string | null =>
  isEmptyValue(value) ? null : String(value).trim().toLowerCase();

export const toNumberOrNull = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
};

/** Writer-style normalization of a code value («Salón belleza» → `salon_belleza`). */
export const normalizeCode = (value: unknown): string =>
  headerKey(String(value ?? '')).replace(/\s+/g, '_');

export const rowError = (
  field: string,
  code: string,
  message: string,
): ImportRowIssue => ({ field, code, message, severity: 'error' });

/**
 * Status and action of a validation recomputed from its issues, after an
 * adapter added or removed some (same rule as the base adapter).
 */
export function settleValidation(
  validation: ImportRowValidation,
): ImportRowValidation {
  if (validation.action === 'skip') {
    return {
      ...validation,
      status: validation.issues.length ? 'warning' : 'valid',
    };
  }
  const hasError = validation.issues.some((i) => i.severity === 'error');
  const hasWarning = validation.issues.some((i) => i.severity === 'warning');
  return {
    ...validation,
    status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
    action: hasError
      ? 'error'
      : validation.action === 'error'
        ? validation.existing_id != null
          ? 'update'
          : 'create'
        : validation.action,
  };
}

/** Base-adapter codes about the existing record, recomputed by some adapters. */
export const EXISTING_MATCH_ISSUE_CODES: ReadonlySet<string> = new Set([
  'not_found_for_update',
  'exists_in_store',
]);

/**
 * Store of the request context the worker builds with `runIsolated`, read
 * from the AsyncLocalStorage only (never the static fallback of `run`, §4.5);
 * `null` when there is none, so the caller fails closed.
 */
export function contextStoreId(): number | null {
  const storeId = RequestContextService.asyncLocalStorage.getStore()?.store_id;
  return typeof storeId === 'number' &&
    Number.isSafeInteger(storeId) &&
    storeId > 0
    ? storeId
    : null;
}

// ─── Collateral records (D2, §4.6) ──────────────────────────────────────────

/**
 * Effect kind of a record a row created (or changed) besides its own entity:
 * a menu, a section, a dish product, a departure… The runner persists it in
 * `import_run_effects` (ids only, kept for the whole undo window and beyond,
 * D15), so the undo finds it without the original file (§4.6, D5).
 */
export const COLLATERAL_EFFECT_KIND: EffectKind = 'relation_link';

/** `relation_link` effect pointing at `ref_table`/`ref_id`. */
export function collateralEffect(
  refTable: string,
  refId: number,
): ApplyRowEffect {
  return { kind: COLLATERAL_EFFECT_KIND, ref_table: refTable, ref_id: refId };
}

/** A persisted `relation_link` effect, as the undo reads it. */
export interface CollateralRef {
  item_id: number;
  ref_table: string;
  ref_id: number;
}

/** What `loadCollateralRefs` looks for; always one run of one store. */
export interface CollateralRefFilter {
  run_id: number;
  store_id: number;
  /**
   * Target of the items that recorded the effects (`import_run_items.entity`):
   * another target of the same run may use the same `ref_table` for records
   * it does not own, so only this target's effects count.
   */
  entity: string;
  ref_tables: readonly string[];
  /** Only these items (default: every item of the run). */
  item_ids?: readonly number[];
  /** Only these referenced ids (default: any). */
  ref_ids?: readonly number[];
}

const positiveId = (value: unknown): number | null => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/**
 * `relation_link` effects of one run recorded by items of `filter.entity`,
 * store explicit (`tenantSql`) on both tables, read in the caller's
 * transaction. The result is filtered again in memory, so a
 * caller can rely on every returned ref matching `filter`.
 */
export async function loadCollateralRefs(
  db: unknown,
  filter: CollateralRefFilter,
): Promise<CollateralRef[]> {
  const itemIds = filter.item_ids?.filter((id) => positiveId(id) !== null);
  const refIds = filter.ref_ids?.filter((id) => positiveId(id) !== null);
  if (
    filter.ref_tables.length === 0 ||
    (itemIds && itemIds.length === 0) ||
    (refIds && refIds.length === 0)
  ) {
    return [];
  }
  const byItem = itemIds
    ? Prisma.sql`AND f."item_id" = ANY(${itemIds.map(String)}::bigint[])`
    : Prisma.empty;
  const byRef = refIds
    ? Prisma.sql`AND f."ref_id" = ANY(${[...refIds]}::int[])`
    : Prisma.empty;
  const rows = await importScopedQueryRaw<
    { item_id: unknown; ref_table: unknown; ref_id: unknown }[]
  >(
    db as Parameters<typeof importScopedQueryRaw>[0],
    importScopedSql`
      SELECT f."item_id"::text AS item_id, f."ref_table", f."ref_id"
        FROM "import_run_effects" f
        JOIN "import_run_items" i
          ON i."id" = f."item_id"
         AND i."run_id" = f."run_id"
         AND ${tenantSql({ store_id: filter.store_id }, 'i')}
         AND i."entity" = ${filter.entity}
       WHERE f."run_id" = ${filter.run_id}
         AND ${tenantSql({ store_id: filter.store_id }, 'f')}
         AND f."kind" = ${COLLATERAL_EFFECT_KIND}
         AND f."ref_table" = ANY(${[...filter.ref_tables]}::text[])
         AND f."ref_id" IS NOT NULL
         ${byItem}
         ${byRef}
       ORDER BY f."id"`,
  );
  const out: CollateralRef[] = [];
  for (const row of rows ?? []) {
    const itemId = positiveId(row.item_id);
    const refId = positiveId(row.ref_id);
    const refTable = String(row.ref_table);
    if (itemId === null || refId === null) continue;
    if (!filter.ref_tables.includes(refTable)) continue;
    if (itemIds && !itemIds.includes(itemId)) continue;
    if (refIds && !refIds.includes(refId)) continue;
    out.push({ item_id: itemId, ref_table: refTable, ref_id: refId });
  }
  return out;
}

// ─── References of the undo (§9.5) ──────────────────────────────────────────

/** One record an item's own record points to, as the query of an adapter reads it. */
export interface RecordReferenceRow {
  id: unknown;
  entity: string;
  entity_id: unknown;
}

/**
 * What each item points to (§9.5 «Cada adaptador dependiente declara qué
 * registros referencia cada ítem»), for the `revertReferences` hook of the
 * undo: with it, undoing one product takes only ITS prices, and one price
 * that stays keeps only ITS product.
 *
 * `read` gets the ids of the records and the store of the run, and returns
 * one row per link. An item with no link to one of `parents` (or whose record
 * is gone) declares the id 0 there: it is known to use none, instead of the
 * conservative «it may use any of the run».
 */
export async function declareReferences(
  items: readonly ImportRunItem[],
  entity: string,
  parents: readonly string[],
  ctx: Pick<RevertCtx, 'tx'>,
  read: (ids: number[], store: { store_id: number }) => ImportScopedSql,
): Promise<RevertItemReference[]> {
  const own = items.filter((i) => i.entity === entity && i.entity_id !== null);
  if (own.length === 0) return [];
  const rows = await importScopedQueryRaw<RecordReferenceRow[]>(
    ctx.tx as unknown as Parameters<typeof importScopedQueryRaw>[0],
    read([...new Set(own.map((i) => i.entity_id as number))], {
      store_id: own[0].store_id,
    }),
  );
  const links = new Map<number, RecordReferenceRow[]>();
  for (const row of rows) {
    if (positiveId(row.entity_id) === null) continue;
    links.set(Number(row.id), [...(links.get(Number(row.id)) ?? []), row]);
  }
  return own.flatMap((item) => {
    const found = links.get(item.entity_id as number) ?? [];
    return [
      ...found.map((row) => ({
        item_id: item.id,
        entity: row.entity,
        entity_id: Number(row.entity_id),
      })),
      ...parents
        .filter((parent) => !found.some((row) => row.entity === parent))
        .map((parent) => ({ item_id: item.id, entity: parent, entity_id: 0 })),
    ];
  });
}
