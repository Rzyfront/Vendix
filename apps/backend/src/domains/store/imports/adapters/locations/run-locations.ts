import { Prisma } from '@prisma/client';
import { importSplitOtherParts } from '../../common/import-split-runs';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { textKey } from '../../match/import-existing.core';
import type { ExistingRawClient } from '../../match/import-existing.reader';
import { STAGING_IGNORED_TABLE_STATUSES, STAGING_REPLACED_BY_KEY, importDecisionKey } from '../../staging/staging.types';
import { PART_LOADED, PART_WITHOUT_PRODUCTS } from '../import-run-stock.preview';
import { LOCATION_CODE_MAX, LOCATION_NAME_MAX, locationCodeOf } from './locations.fields';

/**
 * Warehouses a file brings, for the stock of the same file (§5.3.2, §18.3,
 * u6-07). Reads only, and only while the warehouses target is on.
 */

/** What tells the card «Crear esta bodega» from the one that asks which warehouse a table goes to. */
export const NEW_LOCATION_COLUMN = 'new';
/** Key of its answer among the ones of a table. */
export const NEW_LOCATION_DECISION = importDecisionKey('location', NEW_LOCATION_COLUMN);
export const NEW_LOCATION_ANSWER = { create: 'create', leave: 'leave' } as const;

/** More names than this are not a few forgotten warehouses: they go in a sheet of their own. */
export const NEW_LOCATIONS_MAX = 20;

export interface FileLocation {
  /** Negative: the import will create it ({@link comingLocationId}). */
  id: number;
  name: string;
  code: string;
}

export interface FileLocations {
  /** Warehouses of the file: the ones it will create and the ones it links, as the file calls them. */
  coming: FileLocation[];
  /** Warehouses of the store this import (or the other part of its file) created. */
  created: ReadonlySet<number>;
  /** Turned off by a person: nobody creates another one next to them. */
  off: { name: string; code: string }[];
  /** Turned off by the undo of an import: a new one with its name is that one again. */
  undone: { name: string; code: string }[];
}

/** Stand-in for the id a warehouse will have, the same in every reading of the run. */
export function comingLocationId(key: string): number {
  let hash = 0;
  for (const char of textKey(key) ?? '') hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 2_000_000_011;
  return -(hash + 1);
}

/** The name can be the one of a new warehouse. */
export const canNameLocation = (name: string): boolean => name.length <= LOCATION_NAME_MAX && locationCodeOf(name) !== '';

/**
 * `loading`: the warehouses are already written, so what is not in the store
 * was not created and its stock has no place.
 */
export async function readFileLocations(
  db: ExistingRawClient,
  storeId: number,
  runId: number,
  { loading = false }: { loading?: boolean } = {},
): Promise<FileLocations> {
  const store = { store_id: storeId };
  const others = await importSplitOtherParts(db, storeId, runId);
  const runIds = [runId, ...others.map((part) => part.id)];
  // What the other part of «Dividir» has not written yet counts as what this one will.
  const creating = loading
    ? []
    : [runId, ...others.filter((part) => !PART_WITHOUT_PRODUCTS.has(part.status) && !PART_LOADED.has(part.status)).map((part) => part.id)];
  const rows = await importScopedQueryRaw<{ name: string | null; code: string | null; existing_id: number | null }[]>(
    db,
    importScopedSql`
      SELECT btrim(r."data" ->> 'name') AS name, btrim(r."data" ->> 'code') AS code,
        CASE WHEN r."action" = 'skip' THEN r."existing_id" END AS existing_id
      FROM "import_staging_rows" r JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
      WHERE ${tenantSql(store, 'r')} AND r."run_id" = ANY(${runIds}::int[]) AND r."excluded" = false
        AND t."target_key" = 'locations' AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[])
        AND COALESCE(t."decided_by" ->> ${STAGING_REPLACED_BY_KEY}, '') = ''
        AND ((r."action" = 'skip' AND r."matched_by" IS NOT NULL AND r."existing_id" IS NOT NULL)
          OR (r."run_id" = ANY(${creating}::int[]) AND r."action" = 'create' AND r."status" IN ('valid', 'warning')))
      ORDER BY r."id"`,
  );
  const stored = await importScopedQueryRaw<{ id: number; name: string; code: string; is_active: boolean; by_run: boolean; undone: boolean }[]>(
    db,
    importScopedSql`
      SELECT l."id", l."name", l."code", l."is_active",
        EXISTS (SELECT 1 FROM "import_run_items" own WHERE own."run_id" = ANY(${runIds}::int[]) AND ${tenantSql(store, 'own')}
          AND own."entity" = 'locations' AND own."entity_id" = l."id" AND own."action" = 'created') AS by_run,
        ${undoneLocationSql(storeId, 'l')} AS undone
      FROM "inventory_locations" l WHERE ${tenantSql(store, 'l')} ORDER BY l."id"`,
  );
  return {
    coming: rows.map(({ name, code, existing_id }) => ({
      id: existing_id === null ? comingLocationId(code || name || '') : Number(existing_id),
      name: name ?? '',
      code: code ?? '',
    })),
    created: new Set(stored.filter((l) => l.by_run).map((l) => Number(l.id))),
    off: stored.filter((l) => !l.is_active && !l.undone).map(({ name, code }) => ({ name, code })),
    undone: stored.filter((l) => !l.is_active && l.undone).map(({ name, code }) => ({ name, code })),
  };
}

/**
 * Turned off by the undo of an import, and nobody touched it since: no import
 * brought it back, no person edited it. `already_reverted`: the undo found it
 * off, so a person did it.
 */
export function undoneLocationSql(storeId: number, alias: 'l'): Prisma.Sql {
  const own = Prisma.sql`own."entity" = 'locations' AND own."entity_id" = ${Prisma.raw(`${alias}."id"`)} AND ${tenantSql({ store_id: storeId }, 'own')} AND own."action" = 'created'`;
  return Prisma.sql`COALESCE((SELECT own."revert_status" = 'reverted' AND own."revert_reason" IS DISTINCT FROM 'already_reverted'
      AND (${Prisma.raw(`${alias}."updated_at"`)} AT TIME ZONE 'UTC') <= own."reverted_at"
    FROM "import_run_items" own WHERE ${own} ORDER BY own."id" DESC LIMIT 1), false)`;
}

/** Code for a warehouse the file only names: the one of its name, or the next one nobody has. */
export function freeLocationCode(name: string, taken: ReadonlySet<string>): string {
  const base = locationCodeOf(name);
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const code = `${base.slice(0, LOCATION_CODE_MAX - suffix.length)}${suffix}`;
    if (!taken.has(textKey(code) as string)) return code;
  }
}
