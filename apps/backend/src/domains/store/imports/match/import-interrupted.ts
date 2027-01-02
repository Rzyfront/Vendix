import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ApplyCtx, ApplyRowResult } from '../contracts/import-target-handler.types';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { nameKey, phoneKey } from './import-existing.core';
import { customerNames, loadReadScope, notOfRun, sameLetters, visibleSupplierSql, type ExistingRawClient } from './import-existing.reader';
import { hasExistingHooks, type ImportExistingChange, type ImportExistingHooks, type ImportExistingVerdicts, type ImportMatchRow } from './import-existing.types';

/**
 * Loads cut in the middle of a page (odd/tasks/importador-universal.md §13.4,
 * D21/R6; u6-26).
 *
 * Como dueño de una tienda, quiero pulsar «Continuar» cuando la carga se
 * interrumpió y que lo que ya se había creado salga como creado, para no
 * encontrar nada repetido ni sin inventario.
 *
 * The writers of these targets commit on their own connection: a page that
 * dies leaves records without items. The mark (`import_tables.page_mark`)
 * says which rows had no record when the page started, so a record that
 * matches one of them was created by that page.
 */

/** `import_tables.page_mark`: ids, times and the originals; never values of the file. */
export interface ImportPageMark {
  /** Cursor of the page (`apply_cursor.last_row_id` before it). */
  last_row_id: string | null;
  /** When each attempt of the page started (ISO). */
  at: string[];
  /** Rows whose strong key (SKU, document, code…) no record had. */
  missing: number[];
  /** Rows without a strong key. */
  keyless: number[];
  /** Rows that change a record, and what those records said before the first attempt. */
  updates?: number[];
  originals?: ImportOriginals;
  /** What the writer of the target said of the page while it wrote ({@link keepEvidence}). */
  evidence?: ImportOriginals;
}

/**
 * Records as they were before the page, by entity and id. A writer that
 * commits on its own may have changed them when the page is tried again: the
 * undo gives back these values, never what the interrupted attempt left.
 */
export type ImportOriginals = Record<string, Record<number, Record<string, unknown>>>;

/**
 * How long after its mark an attempt may still create records: the catalogue
 * phase with its retries plus the page. What someone creates by hand hours
 * later, before «Continuar», is not of the page.
 */
export const IMPORT_PAGE_MARK_WINDOW_MINUTES = 10;

const ids = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((id): id is number => Number.isSafeInteger(id)) : [];

/** The stored mark; `null` only when there is none. */
export function readPageMark(value: unknown): ImportPageMark | null {
  if (value === null || value === undefined) return null;
  const mark = value as Partial<Record<keyof ImportPageMark, unknown>>;
  return {
    last_row_id: typeof mark.last_row_id === 'string' ? mark.last_row_id : null,
    at: Array.isArray(mark.at) ? mark.at.filter((at): at is string => typeof at === 'string' && Number.isFinite(Date.parse(at))) : [],
    missing: ids(mark.missing),
    keyless: ids(mark.keyless),
    ...(ids(mark.updates).length > 0 ? { updates: ids(mark.updates), originals: (mark.originals ?? {}) as ImportOriginals } : {}),
    ...(mark.evidence ? { evidence: mark.evidence as ImportOriginals } : {}),
  };
}

/** `now` under what an earlier attempt already kept: the first one is the original. */
export function mergeOriginals(kept: ImportOriginals | undefined, now: ImportOriginals): ImportOriginals {
  const out: ImportOriginals = {};
  for (const entity of new Set([...Object.keys(kept ?? {}), ...Object.keys(now)])) out[entity] = { ...now[entity], ...kept?.[entity] };
  return out;
}

/** `true` when an earlier attempt of the page may have created the record of `rowId`. */
export const isMarked = (mark: ImportPageMark | null, rowId: number): boolean =>
  !!mark && (mark.missing.includes(rowId) || mark.keyless.includes(rowId));

/** Rows whose record the page may have created, or changed in the store. */
export const markedIds = (mark: ImportPageMark): number[] => [...new Set([...mark.missing, ...mark.keyless, ...(mark.updates ?? [])])];

/** Mark of a new attempt over `rows`; what an earlier attempt marked stays until its page commits. */
export function nextPageMark(
  previous: ImportPageMark | null,
  rows: readonly ImportMatchRow[],
  handler: unknown,
  lastRowId: string | null,
  now: Date,
  /** Rows of the page that change a record, with those records as they are now. */
  changed: { updates: readonly number[]; originals: ImportOriginals } = { updates: [], originals: {} },
): ImportPageMark {
  const homonymOf = hasExistingHooks(handler) ? handler.homonymOf?.bind(handler) : undefined;
  const keyless = rows.filter((row) => homonymOf && !homonymOf(row.data).strong).map((row) => row.id);
  const union = (a: readonly number[] = [], b: readonly number[]) => [...new Set([...a, ...b])];
  return {
    last_row_id: lastRowId,
    at: [...(previous?.at ?? []), now.toISOString()],
    missing: union(previous?.missing, rows.filter((row) => !keyless.includes(row.id)).map((row) => row.id)),
    keyless: union(previous?.keyless, keyless),
    ...(changed.updates.length > 0 || previous?.updates
      ? { updates: union(previous?.updates, changed.updates), originals: mergeOriginals(previous?.originals, changed.originals) }
      : {}),
    ...(previous?.evidence ? { evidence: previous.evidence } : {}),
  };
}

/** What is left of the mark once the page of `rows` commits: rows a smaller page did not reach. */
export function remainingMark(mark: ImportPageMark | null, rows: readonly { id: number }[]): ImportPageMark | null {
  if (!mark) return null;
  const done = new Set(rows.map((row) => row.id));
  const missing = mark.missing.filter((id) => !done.has(id));
  const keyless = mark.keyless.filter((id) => !done.has(id));
  const updates = (mark.updates ?? []).filter((id) => !done.has(id));
  if (missing.length + keyless.length + updates.length === 0) return null;
  const { updates: _updates, originals, ...rest } = mark;
  return { ...rest, missing, keyless, ...(updates.length > 0 ? { updates, originals } : {}) };
}

/** The stored mark without the values of the records: the ids and the times stay, they say what is left to recognise. */
export function withoutOriginals(value: unknown): Record<string, unknown> {
  const { originals: _originals, evidence: _evidence, ...rest } = (value ?? {}) as Record<string, unknown>;
  return rest;
}

// ─── Adoption ───────────────────────────────────────────────────────────────

/** Records an interrupted page may have left. */
export type InterruptedEntity =
  | 'products'
  | 'product_variants'
  | 'customers'
  | 'suppliers'
  | 'serial_numbers'
  | 'product_images_zip'
  | 'menu_items'
  | 'menus'
  | 'menu_sections'
  | 'recipes'
  | 'services'
  | 'service_plan_departures'
  | 'service_stations'
  | 'rooms'
  | 'employees'
  | 'memberships'
  | 'membership_plans'
  | 'membership_profiles'
  /** Accounts of people who work in the store. */
  | 'users'
  /** Links of a person with the store, customer or staff. */
  | 'store_users';

export interface InterruptedRows {
  /** Rows with the one record that carries their key, created by the page. */
  matched: readonly { row: ImportMatchRow; record_id: number }[];
  /** Marked rows no record was found for. */
  unmatched: readonly ImportMatchRow[];
  /** Of `recordIds`, the ones the page created: in its time and in no import. */
  createdByPage(entity: InterruptedEntity, recordIds: readonly number[]): Promise<Set<number>>;
  /** When each attempt of the page started (ISO): for a record without an id of its own (`createdDuring`). */
  attempts: readonly string[];
  /** What the writer said of the page while it wrote ({@link keepEvidence}); nothing in the mark of an older version. */
  evidence?: ImportOriginals;
}

/**
 * Answers for the rows of an interrupted page as `applyPage` would have:
 * `null` = its record is there but not whole or changed. A matched row
 * without an answer counts as `null`; an unmatched one goes to the writer.
 */
export type AdoptedRows = Map<number, ApplyRowResult | null>;

/** Hook of the targets whose writer commits outside the page and can be recognised afterwards. */
export interface ImportAdoptionHook {
  adoptCreated(rows: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows>;
}

/** Rows of an interrupted page that change a record the store had. */
export type InterruptedUpdates = readonly { row: ImportMatchRow; record_id: number }[];

/**
 * Hook of the targets that can say whether a cut page changed a record
 * (u6-34): the answer `applyPage` would have given, `null` = it changed but
 * is not what the row says, no answer = it is as the page found it.
 */
export interface ImportUpdateAdoptionHook {
  adoptUpdated(rows: InterruptedUpdates, originals: ImportOriginals, ctx: ApplyCtx): Promise<AdoptedRows>;
}

const hasUpdateAdoptionHook = (handler: unknown): handler is ImportUpdateAdoptionHook =>
  typeof (handler as Partial<ImportUpdateAdoptionHook> | null)?.adoptUpdated === 'function';

export type ImportAdoptingHandler = ImportAdoptionHook & { key: ImportTargetKey } & Pick<ImportExistingHooks, 'homonymOf'>;

/**
 * Without the hooks of the repeated rows every marked row reaches
 * `adoptCreated` as `unmatched`: the target finds its records by itself.
 */
export const hasAdoptionHook = <T>(handler: T): handler is T & ImportAdoptingHandler =>
  typeof (handler as Partial<ImportAdoptionHook> | null)?.adoptCreated === 'function';

/** Two amounts that only differ by the cents the column rounds. */
const sameAmount = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.trim() !== '' && b.trim() !== '' && Math.abs(Number(a) - Number(b)) <= 0.0051;

/**
 * The file would change nothing in the record. Capitals, accents and spaces
 * do not count (the writers store names their own way), nor the rounding of
 * the amounts, nor the `except`ed fields.
 */
export const isWhole = (changes: readonly ImportExistingChange[], except: readonly string[] = []): boolean =>
  changes.every((change) => except.includes(change.field) || nameKey(change.before) === nameKey(change.after) || sameAmount(change.before, change.after));

export interface ReconciledRows {
  adopted: Map<number, ApplyRowResult>;
  /** Their record is there but cannot be told apart, is not whole or changed. */
  rejected: Set<number>;
}

/**
 * Reads what the interrupted attempts of a page left for its marked `rows`,
 * before anything else decides them. A row in neither set was not written.
 * A target that cannot recognise its records rejects them all: writing them
 * again could repeat them.
 */
export async function reconcileInterrupted(
  handler: unknown,
  rows: readonly ImportMatchRow[],
  mark: ImportPageMark,
  ctx: ApplyCtx,
): Promise<ReconciledRows> {
  const out: ReconciledRows = { adopted: new Map(), rejected: new Set() };
  const marked = rows.filter((row) => isMarked(mark, row.id));
  if (marked.length === 0) return out;
  const reject = (part: readonly { id: number }[]) => part.forEach((row) => out.rejected.add(row.id));
  if (!hasAdoptionHook(handler)) {
    reject(marked);
    return out;
  }
  const db = ctx.tx as unknown as ExistingRawClient;
  const createdByPage = (entity: InterruptedEntity, recordIds: readonly number[]) => createdInWindow(db, ctx, entity, recordIds, mark.at);

  // A product goes with its variants; any other row stands alone.
  const units = new Map<string, ImportMatchRow[]>();
  for (const row of marked.filter((r) => !mark.keyless.includes(r.id))) {
    const key = row.group_key ?? `row:${row.id}`;
    units.set(key, [...(units.get(key) ?? []), row]);
  }
  const verdicts: ImportExistingVerdicts = hasExistingHooks(handler) ? await handler.recheckExisting([...marked], ctx) : new Map();
  const matched = new Map<ImportMatchRow[], number>();
  const claimed = new Set<number>();
  const unmatched: ImportMatchRow[] = [];
  for (const unit of units.values()) {
    const found = unit.flatMap((row) => verdicts.get(row.id) ?? []);
    const hits = found.flatMap((v) => (v.kind === 'skip' && v.matched_by !== 'name' ? [v.existing_id] : []));
    const records = [...new Set(hits)];
    if (found.some((v) => v.kind === 'error') || records.includes(null) || records.length > 1) {
      reject(unit);
    } else if (records.length === 0 || claimed.has(records[0] as number)) {
      // Another row of the page created it: the writer answers this one as in any load.
      unmatched.push(...unit);
    } else {
      claimed.add(records[0] as number);
      matched.set(unit, records[0] as number);
    }
  }
  const entity = handler.key as InterruptedEntity;
  const created = await createdByPage(entity, [...matched.values()]);
  for (const [unit, id] of [...matched]) {
    if (created.has(id)) continue;
    matched.delete(unit);
    reject(unit);
  }

  const keyless = marked.filter((row) => mark.keyless.includes(row.id));
  if (keyless.length > 0 && handler.homonymOf) {
    const identities = new Map(keyless.map((row) => [row.id, handler.homonymOf!(row.data)]));
    const people = await homonymsOfStore(db, ctx, [...identities.values()].flatMap((i) => i.names), mark.at);
    const sharesName = (row: ImportMatchRow, person: Homonym) => identities.get(row.id)!.names.some((name) => person.names.includes(name));
    const own = new Map(
      keyless.map((row) => [
        row,
        people.filter((p) => p.by_page && !claimed.has(p.id) && sharesName(row, p) && p.phone === identities.get(row.id)!.phone),
      ]),
    );
    const wanted = [...own.values()].flat().map((p) => p.id);
    for (const [row, candidates] of own) {
      if (candidates.length === 0) continue;
      const [person] = candidates;
      if (candidates.length > 1 || wanted.filter((id) => id === person.id).length > 1) reject([row]);
      else matched.set([row], person.id);
      candidates.forEach((c) => claimed.add(c.id));
    }
    for (const [row, candidates] of own) {
      if (candidates.length > 0) continue;
      // Nobody had this name when the page started: the record of someone else
      // or of another import, or one half-written. Writing the row would repeat it.
      if (people.some((p) => !claimed.has(p.id) && sharesName(row, p))) reject([row]);
      else unmatched.push(row);
    }
  }

  const answers = await handler.adoptCreated(
    {
      matched: [...matched].flatMap(([unit, record_id]) => unit.map((row) => ({ row, record_id }))),
      unmatched,
      createdByPage,
      attempts: mark.at,
      evidence: mark.evidence,
    },
    ctx,
  );
  for (const unit of matched.keys()) {
    if (unit.every((row) => answers.get(row.id))) unit.forEach((row) => out.adopted.set(row.id, answers.get(row.id)!));
    else reject(unit);
  }
  for (const row of unmatched) {
    const answer = answers.get(row.id);
    if (answer) out.adopted.set(row.id, answer);
    else if (answer === null) reject([row]);
  }
  return out;
}

/**
 * What the interrupted attempts of a page left in the records its `rows`
 * change, for who closes or undoes the run. «Continuar» does not ask: it
 * writes them again and the originals of the mark give their `before`. A row
 * in neither set was not written; without the originals nobody can tell.
 */
export async function reconcileUpdated(
  handler: unknown,
  rows: readonly ImportMatchRow[],
  mark: ImportPageMark,
  ctx: ApplyCtx,
): Promise<ReconciledRows> {
  const out: ReconciledRows = { adopted: new Map(), rejected: new Set() };
  const updates = rows.filter((row) => mark.updates?.includes(row.id) && !isMarked(mark, row.id));
  if (updates.length === 0) return out;
  const known = updates.flatMap((row) => (row.existing_id ? [{ row, record_id: Number(row.existing_id) }] : []));
  const answers: AdoptedRows = hasUpdateAdoptionHook(handler)
    ? await handler.adoptUpdated(known, mark.originals ?? {}, ctx)
    : new Map(updates.map((row) => [row.id, null]));
  for (const row of updates) {
    const answer = answers.get(row.id);
    if (answer) out.adopted.set(row.id, answer);
    else if (answer === null) out.rejected.add(row.id);
  }
  return out;
}

// ─── What the page created ──────────────────────────────────────────────────

/** `created_at` of most tables: UTC without zone. */
const CREATED_AT = Prisma.sql`r."created_at"`;

/** `created_at` of the tables that keep the zone, as the others. */
const CREATED_AT_WITH_ZONE = Prisma.sql`(r."created_at" AT TIME ZONE 'UTC')`;

/** `createdAt` (UTC without zone, of the table `r`) inside the window of one of the attempts. */
export const createdDuring = (attempts: readonly string[], createdAt: Prisma.Sql = CREATED_AT): Prisma.Sql =>
  attempts.length === 0
    ? Prisma.sql`false`
    : Prisma.sql`(${Prisma.join(
        attempts.map(
          (at) => Prisma.sql`${createdAt} BETWEEN (${at}::timestamptz AT TIME ZONE 'UTC')
            AND (${at}::timestamptz AT TIME ZONE 'UTC') + make_interval(mins => ${IMPORT_PAGE_MARK_WINDOW_MINUTES}::int)`,
        ),
        ' OR ',
      )})`;

/** In no import of the organization, this one included. */
const inNoImport = (ctx: ApplyCtx, entity: InterruptedEntity): Prisma.Sql =>
  Prisma.sql`NOT EXISTS (SELECT 1 FROM "import_run_items" i
    WHERE ${tenantSql({ organization_id: ctx.snapshot.organization_id }, 'i')} AND i."entity" = ${entity} AND i."entity_id" = r."id")`;

/** In no item nor receipt of an import of the organization, as the person whose access it gave. */
const inNoProvisioning = (ctx: ApplyCtx, userId: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`NOT EXISTS (SELECT 1 FROM "import_run_items" i
      WHERE ${tenantSql({ organization_id: ctx.snapshot.organization_id }, 'i')} AND i."entity" = 'customers' AND i."entity_id" = ${userId})
    AND NOT EXISTS (SELECT 1 FROM "import_run_effects" f
      WHERE ${tenantSql({ organization_id: ctx.snapshot.organization_id }, 'f')} AND f."kind" = 'user_provisioning'
        AND f."ref_table" = 'users' AND f."ref_id" = ${userId})`;

/** In no effect of an import of the organization: a menu, a section, a departure… is recorded there. */
const inNoEffect = (ctx: ApplyCtx, table: string): Prisma.Sql =>
  Prisma.sql`NOT EXISTS (SELECT 1 FROM "import_run_effects" f
    WHERE ${tenantSql({ organization_id: ctx.snapshot.organization_id }, 'f')} AND f."kind" = 'relation_link'
      AND f."ref_table" = ${table} AND f."ref_id" = r."id")`;

const inStore = (ctx: ApplyCtx): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM "store_users" su WHERE su."user_id" = r."id" AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'su')})`;

/**
 * The attempts of the page of `table_id` as its mark keeps them, this one
 * included; the mark is saved before the page is written. For a writer that
 * has to tell, inside `applyPage`, what an earlier attempt left.
 */
export async function pageAttempts(tableId: string, ctx: ApplyCtx): Promise<string[]> {
  if (!/^\d+$/.test(tableId)) return [];
  const [found] = await importScopedQueryRaw<{ page_mark: unknown }[]>(
    ctx.tx as unknown as ExistingRawClient,
    importScopedSql`SELECT t."page_mark" FROM "import_tables" t
      WHERE t."id" = ${BigInt(tableId)} AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 't')}`,
  );
  return readPageMark(found?.page_mark)?.at ?? [];
}

/**
 * Says in the mark of the page of `tableId` something only its writer knows:
 * how a record was before it is changed, or that a record is its own. `db` is
 * not `ctx.tx`: what the writer commits outlives the page, and so must this.
 * `first`: what an earlier attempt said stays (how the record was); `last`:
 * the newest wins (what was just written). Answers what is kept of `entity`.
 */
export async function keepEvidence(
  db: ExistingRawClient,
  tableId: string,
  entity: string,
  records: Readonly<Record<number, Record<string, unknown>>>,
  wins: 'first' | 'last',
  ctx: ApplyCtx,
): Promise<Record<number, Record<string, unknown>>> {
  if (!/^\d+$/.test(tableId)) return {};
  const said = Prisma.sql`${JSON.stringify(records)}::jsonb`;
  const kept = Prisma.sql`COALESCE(t."page_mark" #> ARRAY['evidence', ${entity}]::text[], '{}'::jsonb)`;
  const merged = wins === 'first' ? Prisma.sql`${said} || ${kept}` : Prisma.sql`${kept} || ${said}`;
  const [found] = await importScopedQueryRaw<{ evidence: Record<number, Record<string, unknown>> | null }[]>(
    db,
    importScopedSql`UPDATE "import_tables" t
      SET "page_mark" = t."page_mark" || jsonb_build_object('evidence',
        COALESCE(t."page_mark" -> 'evidence', '{}'::jsonb) || jsonb_build_object(${entity}::text, ${merged}))
      WHERE t."id" = ${BigInt(tableId)} AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 't')} AND t."page_mark" IS NOT NULL
      RETURNING t."page_mark" #> ARRAY['evidence', ${entity}]::text[] AS evidence`,
  );
  return found?.evidence ?? {};
}

/** Of `recordIds`, the ones created in the time of one of `attempts` and in no import. */
export async function createdInWindow(
  db: ExistingRawClient,
  ctx: ApplyCtx,
  entity: InterruptedEntity,
  recordIds: readonly number[],
  attempts: readonly string[],
): Promise<Set<number>> {
  if (recordIds.length === 0) return new Set();
  const { store_id, organization_id } = ctx.snapshot;
  const ofProduct = entity === 'product_variants' || entity === 'serial_numbers' || entity === 'product_images_zip';
  const store = tenantSql({ store_id }, ofProduct ? 'p' : 'r');
  const organization = tenantSql({ organization_id }, 'r');
  const active = Prisma.sql`r."state"::text <> 'archived'`;
  /** A record of the store in any state: someone may have used it before «Continuar». */
  const any = Prisma.sql`true`;
  const sources: Record<InterruptedEntity, { from: Prisma.Sql; tenant: Prisma.Sql; and: Prisma.Sql; at?: Prisma.Sql }> = {
    products: { from: Prisma.sql`"products" r`, tenant: store, and: Prisma.sql`${active} AND ${inNoEffect(ctx, 'products')}` },
    product_variants: {
      from: Prisma.sql`"product_variants" r JOIN "products" p ON p."id" = r."product_id"`,
      tenant: store,
      and: Prisma.sql`p."state"::text <> 'archived'`,
    },
    customers: { from: Prisma.sql`"users" r`, tenant: organization, and: Prisma.sql`${active} AND ${inStore(ctx)}` },
    suppliers: {
      from: Prisma.sql`"suppliers" r`,
      tenant: organization,
      and: Prisma.sql`${active} AND ${visibleSupplierSql({ store_id, organization_id }, 'r')}`,
    },
    serial_numbers: {
      from: Prisma.sql`"inventory_serial_numbers" r JOIN "products" p ON p."id" = r."product_id"`,
      tenant: store,
      and: any,
    },
    product_images_zip: {
      from: Prisma.sql`"product_images" r JOIN "products" p ON p."id" = r."product_id"`,
      tenant: store,
      and: any,
    },
    menu_items: {
      from: Prisma.sql`"menu_section_items" r JOIN "menu_sections" s ON s."id" = r."menu_section_id"`,
      tenant: tenantSql({ store_id }, 's'),
      and: any,
    },
    menus: { from: Prisma.sql`"menus" r`, tenant: store, and: inNoEffect(ctx, 'menus') },
    menu_sections: { from: Prisma.sql`"menu_sections" r`, tenant: store, and: inNoEffect(ctx, 'menu_sections') },
    recipes: { from: Prisma.sql`"recipes" r`, tenant: store, and: any },
    // A service is a product: one the products target or a dish created is not of this page.
    services: {
      from: Prisma.sql`"products" r`,
      tenant: store,
      and: Prisma.sql`${active} AND ${inNoImport(ctx, 'products')} AND ${inNoEffect(ctx, 'products')}`,
    },
    service_plan_departures: {
      from: Prisma.sql`"service_plan_departures" r`,
      tenant: store,
      and: inNoEffect(ctx, 'service_plan_departures'),
      at: CREATED_AT_WITH_ZONE,
    },
    service_stations: { from: Prisma.sql`"service_stations" r`, tenant: store, and: any, at: CREATED_AT_WITH_ZONE },
    rooms: { from: Prisma.sql`"lodging_units" r`, tenant: store, and: any },
    employees: { from: Prisma.sql`"employees" r`, tenant: organization, and: any },
    memberships: { from: Prisma.sql`"memberships" r`, tenant: store, and: any },
    membership_plans: { from: Prisma.sql`"membership_plans" r`, tenant: store, and: any },
    membership_profiles: {
      from: Prisma.sql`"membership_profiles" r`,
      tenant: store,
      and: inNoEffect(ctx, 'membership_profiles'),
    },
    users: { from: Prisma.sql`"users" r`, tenant: organization, and: Prisma.sql`${active} AND ${inNoProvisioning(ctx, Prisma.sql`r."id"`)}` },
    store_users: {
      from: Prisma.sql`"store_users" r`,
      tenant: store,
      and: inNoProvisioning(ctx, Prisma.sql`r."user_id"`),
      at: Prisma.sql`r."createdAt"`,
    },
  };
  const { from, tenant, and, at } = sources[entity];
  const found = await importScopedQueryRaw<{ id: number }[]>(
    db,
    importScopedSql`SELECT r."id"::int AS id FROM ${from} WHERE ${tenant} AND ${and}
      AND r."id" = ANY(${[...recordIds]}::int[]) AND ${createdDuring(attempts, at)} AND ${inNoImport(ctx, entity)}`,
  );
  return new Set(found.map((row) => Number(row.id)));
}

interface Homonym {
  id: number;
  names: string[];
  phone: string | null;
  /** Created in the time of the page, in no import, with no document nor email of its own. */
  by_page: boolean;
}

/**
 * Customers of the store with one of `names`, without the ones this run
 * already recorded: the same ones the rule of the repeated rows sees.
 */
async function homonymsOfStore(
  db: ExistingRawClient,
  ctx: ApplyCtx,
  names: readonly string[],
  attempts: readonly string[],
): Promise<Homonym[]> {
  if (names.length === 0) return [];
  const scope = loadReadScope(ctx);
  const { organization_id } = scope;
  const found = await importScopedQueryRaw<
    { id: number; first_name: string | null; last_name: string | null; legal_name: string | null; phone: string | null; by_page: boolean }[]
  >(
    db,
    importScopedSql`
      SELECT r."id"::int AS id, r."first_name", r."last_name", r."legal_name", r."phone",
        (${createdDuring(attempts)} AND ${inNoImport(ctx, 'customers')} AND r."state"::text <> 'archived'
          AND coalesce(btrim(r."document_number"), '') = '' AND coalesce(btrim(r."email"), '') = '') AS by_page
      FROM "users" r
      WHERE ${tenantSql({ organization_id }, 'r')} AND ${inStore(ctx)}
        AND EXISTS (SELECT 1 FROM "user_roles" ur JOIN "roles" ro ON ro."id" = ur."role_id"
          WHERE ur."user_id" = r."id" AND ro."name" = 'customer')
        ${notOfRun(scope, 'customers', 'r."id"')}
        AND ${sameLetters([`coalesce(r."first_name", '') || ' ' || coalesce(r."last_name", '')`, 'r."legal_name"'], names)}`,
  );
  return found.map((row) => ({
    id: Number(row.id),
    names: customerNames(row),
    phone: phoneKey(row.phone),
    by_page: row.by_page === true,
  }));
}
