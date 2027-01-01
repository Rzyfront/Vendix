import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { importScopedQueryRaw, importScopedSql, tenantSql, type ImportTenantScope } from '../common/import-tenant-sql';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import { coarseNameKey, documentForms, documentNumber, nameKey, sameDocument, textKey, type ExistingCandidate, type TypedDocument } from './import-existing.core';

/**
 * Records a page of rows may repeat (§18.4.1), in batches and with the tenant
 * explicit: products of the store, customers of the organization, suppliers
 * the store sees. Archived records count. `ignore_run_id` leaves out what that
 * run created (its items): the load compares only with what others wrote.
 */

export interface ExistingReadScope {
  store_id: number;
  organization_id: number;
  /** Run whose own creations do not count (only at load). */
  ignore_run_id?: number;
}

/** Store and organization of the request (the worker sets them with `runIsolated`). */
export function requestReadScope(target: string): ExistingReadScope {
  const context = RequestContextService.getContext();
  const store_id = Number(context?.store_id);
  const organization_id = Number(context?.organization_id);
  if (!Number.isInteger(store_id) || store_id <= 0 || !Number.isInteger(organization_id) || organization_id <= 0) {
    throw new ForbiddenException(`Access denied - store context required for ${target} import`);
  }
  return { store_id, organization_id };
}

/** Scope of a load: what the run itself created does not count. */
export const loadReadScope = (ctx: ApplyCtx): ExistingReadScope => ({
  store_id: ctx.snapshot.store_id,
  organization_id: ctx.snapshot.organization_id,
  ignore_run_id: ctx.snapshot.run_id,
});

export type ExistingRawClient = { $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T> };

/** Candidates by comparable key. */
export type CandidatesByKey = Map<string, ExistingCandidate[]>;

const add = <T extends ExistingCandidate>(map: Map<string, T[]>, key: string | null, candidate: T): void => {
  if (!key) return;
  const list = map.get(key) ?? [];
  if (!list.some((c) => c.id === candidate.id)) map.set(key, [...list, candidate]);
};

const unique = (values: readonly (string | null)[]): string[] => [
  ...new Set(values.filter((value): value is string => !!value)),
];

const clean = (column: string): Prisma.Sql => Prisma.raw(`lower(btrim(${column}))`);

/** From how many values on {@link idsByText} costs less than comparing them one by one. */
export const MANY_VALUES = 10;

/**
 * Ids of the records of the tenant whose `columns` say, ignoring capitals, one
 * of their `values`; any of `keys` is enough. `mode: 'insensitive'` compares
 * every record with every value (500 emails against 50.000 customers: 6 s);
 * this reads the table once. It only narrows: the caller filters `id IN (…)`
 * with its own rules and compares the whole key.
 */
export async function idsByText(
  db: ExistingRawClient,
  tenant: ImportTenantScope,
  table: string,
  keys: readonly (readonly { column: string; values: readonly string[] }[])[],
): Promise<number[]> {
  const quoted = (name: string): Prisma.Sql => {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`invalid identifier "${name}"`);
    return Prisma.raw(`"${name}"`);
  };
  const clauses = keys.map((key) => {
    const parts = key.map(
      ({ column, values }) => Prisma.sql`lower(${quoted(column)}::text) = ANY(${[...new Set(values.map((value) => value.toLowerCase()))]}::text[])`,
    );
    return Prisma.sql`(${Prisma.join(parts, ' AND ')})`;
  });
  if (clauses.length === 0) return [];
  const found = await importScopedQueryRaw<{ id: number }[]>(
    db,
    importScopedSql`SELECT "id" FROM ${quoted(table)} WHERE ${tenantSql(tenant)} AND (${Prisma.join(clauses, ' OR ')})`,
  );
  return found.map((row) => Number(row.id));
}

/**
 * `value` (SQL text) is one of the documents `forms` (`documentForms`), also
 * when a hyphen sets off its verification digit; `sameDocument` decides afterwards.
 */
export const documentSql = (value: Prisma.Sql, forms: readonly string[]): Prisma.Sql =>
  Prisma.sql`(regexp_replace(lower(coalesce(${value}, '')), '[^0-9a-z]', '', 'g') = ANY(${[...forms]}::text[])
    OR regexp_replace(regexp_replace(lower(coalesce(${value}, '')), '-\\s*[0-9]\\s*$', ''), '[^0-9a-z]', '', 'g') = ANY(${[...forms]}::text[]))`;

/** `<column>` has the letters and digits of one of `names` (`nameKey` decides afterwards). */
export function sameLetters(columns: readonly string[], names: readonly string[]): Prisma.Sql {
  const coarse = unique(names.map((name) => coarseNameKey(name)));
  const clauses = columns.flatMap((column) => [
    Prisma.sql`regexp_replace(lower(normalize(${Prisma.raw(column)}, NFD)), '[^a-z0-9]', '', 'g') = ANY(${coarse}::text[])`,
    // Names with no latin letter nor digit have nothing to narrow by.
    Prisma.sql`${clean(column)} = ANY(${[...names]}::text[])`,
  ]);
  return Prisma.sql`(${Prisma.join(clauses, ' OR ')})`;
}

/** Not created by the run that is loading (`import_run_items`). */
export function notOfRun(scope: ExistingReadScope, entity: string, id: string): Prisma.Sql {
  if (scope.ignore_run_id === undefined) return Prisma.empty;
  return Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "import_run_items" own
    WHERE own."run_id" = ${scope.ignore_run_id} AND ${tenantSql({ store_id: scope.store_id }, 'own')}
      AND own."entity" = ${entity} AND own."entity_id" = ${Prisma.raw(id)} AND own."action" = 'created')`;
}

/** Archived by the undo of an import of this store: «Actualizar» may bring it back. */
const undoneSql = (scope: ExistingReadScope, entity: string, id: string): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM "import_run_items" gone
    WHERE gone."entity" = ${entity} AND gone."entity_id" = ${Prisma.raw(id)} AND ${tenantSql({ store_id: scope.store_id }, 'gone')}
      AND gone."action" = 'created' AND gone."revert_status" = 'reverted') AS undone`;

const stateOf = (row: { active: boolean; undone?: boolean }): Pick<ExistingCandidate, 'active' | 'undone'> => ({
  active: !!row.active,
  ...(!row.active && row.undone ? { undone: true } : {}),
});

// ─── Products (store) ───────────────────────────────────────────────────────

export interface ExistingProducts {
  /** By `textKey` of the SKU of the product or of one of its variants. */
  sku: CandidatesByKey;
  barcode: CandidatesByKey;
  /** By `nameKey`. */
  name: CandidatesByKey;
}

/** Products of the store by SKU or barcode (their variants' too) and by name. */
export async function readExistingProducts(
  db: ExistingRawClient,
  scope: ExistingReadScope,
  wanted: { skus: readonly (string | null)[]; barcodes: readonly (string | null)[]; names: readonly (string | null)[] },
): Promise<ExistingProducts> {
  const out: ExistingProducts = { sku: new Map(), barcode: new Map(), name: new Map() };
  const store: ImportTenantScope = { store_id: scope.store_id };
  const skus = unique(wanted.skus);
  const barcodes = unique(wanted.barcodes);
  const names = unique(wanted.names);
  const undone = undoneSql(scope, 'products', 'p."id"');
  const candidate = (row: { id: number; name: string; active: boolean; undone?: boolean }): ExistingCandidate => ({
    id: Number(row.id),
    label: row.name,
    here: true,
    ...stateOf(row),
  });
  if (skus.length > 0 || barcodes.length > 0) {
    const found = await importScopedQueryRaw<
      { id: number; name: string; active: boolean; undone: boolean; sku: string | null; barcode: string | null }[]
    >(
      db,
      importScopedSql`
        SELECT p."id", p."name", (p."state"::text <> 'archived') AS active, ${undone}, p."sku", p."barcode"
        FROM "products" p
        WHERE ${tenantSql(store, 'p')} ${notOfRun(scope, 'products', 'p."id"')}
          AND (${clean('p."sku"')} = ANY(${skus}::text[]) OR ${clean('p."barcode"')} = ANY(${barcodes}::text[]))
        UNION ALL
        SELECT p."id", p."name", (p."state"::text <> 'archived') AS active, ${undone}, v."sku", v."barcode"
        FROM "product_variants" v
        JOIN "products" p ON p."id" = v."product_id"
        WHERE ${tenantSql(store, 'p')} ${notOfRun(scope, 'products', 'p."id"')}
          AND (${clean('v."sku"')} = ANY(${skus}::text[]) OR ${clean('v."barcode"')} = ANY(${barcodes}::text[]))`,
    );
    for (const row of found) {
      add(out.sku, textKey(row.sku), candidate(row));
      add(out.barcode, textKey(row.barcode), candidate(row));
    }
  }
  if (names.length > 0) {
    const found = await importScopedQueryRaw<{ id: number; name: string; active: boolean; undone: boolean }[]>(
      db,
      importScopedSql`
        SELECT p."id", p."name", (p."state"::text <> 'archived') AS active, ${undone} FROM "products" p
        WHERE ${tenantSql(store, 'p')} ${notOfRun(scope, 'products', 'p."id"')}
          AND ${sameLetters(['p."name"'], names)}`,
    );
    for (const row of found) add(out.name, nameKey(row.name), candidate(row));
  }
  return out;
}

// ─── Customers (organization) ───────────────────────────────────────────────

/** Customer or supplier with its document as stored. */
export interface ExistingParty extends ExistingCandidate {
  document: TypedDocument;
}

/** Records by `documentNumber` of their stored document. */
type PartiesByDocument = Map<string, ExistingParty[]>;

/** The records of `parties` that carry `document`. */
export function partiesWithDocument(parties: ReadonlyMap<string, readonly ExistingParty[]>, document: TypedDocument): ExistingParty[] {
  return candidatesOf(parties, documentForms(document)).filter((party) =>
    sameDocument(document, party.document),
  );
}

export interface ExistingCustomers {
  document: PartiesByDocument;
  email: CandidatesByKey;
  /** By `nameKey`, only customers of this store. */
  name: CandidatesByKey;
}

/** The writer stores «-» as the last name of a customer that has none. */
const lastName = (value: unknown): string => (String(value ?? '').trim() === '-' ? '' : String(value ?? ''));

/** Comparable names of a customer: full name and legal name. */
export function customerNames(data: { first_name?: unknown; last_name?: unknown; full_name?: unknown; legal_name?: unknown }): string[] {
  return unique([nameKey(`${data.first_name ?? ''} ${lastName(data.last_name)}`), nameKey(data.full_name), nameKey(data.legal_name)]);
}

const FULL_NAME = `coalesce(u."first_name", '') || ' ' || coalesce(u."last_name", '')`;

/**
 * Customers of the organization by document or email, and the ones of THIS
 * store by name. `here` tells whether the customer belongs to the store: of
 * one that does not, the callers show nothing.
 */
export async function readExistingCustomers(
  db: ExistingRawClient,
  scope: ExistingReadScope,
  wanted: { documents: readonly (string | null)[]; emails: readonly (string | null)[]; names: readonly (string | null)[] },
): Promise<ExistingCustomers> {
  const out: ExistingCustomers = { document: new Map(), email: new Map(), name: new Map() };
  const documents = unique(wanted.documents);
  const emails = unique(wanted.emails);
  const names = unique(wanted.names);
  const store: ImportTenantScope = { store_id: scope.store_id };
  const isCustomer = Prisma.sql`EXISTS (SELECT 1 FROM "user_roles" ur JOIN "roles" ro ON ro."id" = ur."role_id"
    WHERE ur."user_id" = u."id" AND ro."name" = 'customer')`;
  const inStore = Prisma.sql`EXISTS (SELECT 1 FROM "store_users" su WHERE su."user_id" = u."id" AND ${tenantSql(store, 'su')})`;
  type Found = {
    id: number;
    first_name: string | null;
    last_name: string | null;
    legal_name: string | null;
    document_type: string | null;
    document_number: string | null;
    email: string | null;
    active: boolean;
    undone: boolean;
    here: boolean;
  };
  const columns = Prisma.sql`u."id", u."first_name", u."last_name", u."legal_name", u."document_type"::text AS document_type,
    u."document_number", u."email", (u."state"::text <> 'archived') AS active,
    ${undoneSql(scope, 'customers', 'u."id"')}, ${inStore} AS here`;
  const candidate = (row: Found): ExistingParty => ({
    id: Number(row.id),
    label: customerLabel(row),
    here: !!row.here,
    ...stateOf(row),
    document: { number: row.document_number, type: row.document_type },
  });
  if (documents.length > 0 || emails.length > 0) {
    const found = await importScopedQueryRaw<Found[]>(
      db,
      importScopedSql`
        SELECT ${columns} FROM "users" u
        WHERE ${tenantSql({ organization_id: scope.organization_id }, 'u')} AND ${isCustomer} ${notOfRun(scope, 'customers', 'u."id"')}
          AND (${documentSql(Prisma.raw('u."document_number"'), documents)}
            OR ${clean('u."email"')} = ANY(${emails}::text[]))`,
    );
    for (const row of found) {
      add(out.document, documentNumber(candidate(row).document), candidate(row));
      add(out.email, textKey(row.email), candidate(row));
    }
  }
  if (names.length > 0) {
    const found = await importScopedQueryRaw<Found[]>(
      db,
      importScopedSql`
        SELECT ${columns} FROM "users" u
        WHERE ${tenantSql({ organization_id: scope.organization_id }, 'u')} AND ${isCustomer} AND ${inStore}
          ${notOfRun(scope, 'customers', 'u."id"')}
          AND ${sameLetters([FULL_NAME, 'u."legal_name"'], names)}`,
    );
    for (const row of found) for (const name of customerNames(row)) add(out.name, name, candidate(row));
  }
  return out;
}

export function customerLabel(row: { first_name: string | null; last_name: string | null; legal_name: string | null }): string {
  return [row.first_name, lastName(row.last_name)].filter(Boolean).join(' ').trim() || row.legal_name || '';
}

// ─── Suppliers (the ones the store sees) ────────────────────────────────────

/** Suppliers of the organization with no store, or of this one. */
export const visibleSupplierSql = (scope: ExistingReadScope, alias: 's' | 'r' = 's'): Prisma.Sql => {
  const store = Prisma.raw(`${alias}."store_id"`);
  return Prisma.sql`(${store} IS NULL OR ${store} = ${scope.store_id})`;
};

/**
 * The rule of `SuppliersService.getSupplierScopeWhere`: with every store on its
 * own, one edits only its suppliers; with one organization, the ones of all.
 */
export const editableSupplierSql = (scope: Pick<ExistingReadScope, 'store_id'>): Prisma.Sql =>
  Prisma.sql`(CASE WHEN EXISTS (SELECT 1 FROM "organizations" o WHERE o."id" = s."organization_id" AND o."operating_scope"::text = 'ORGANIZATION')
    THEN s."store_id" IS NULL ELSE s."store_id" IS NOT DISTINCT FROM ${scope.store_id}::int END)`;

export interface ExistingSuppliers {
  code: CandidatesByKey;
  tax_id: PartiesByDocument;
  name: CandidatesByKey;
}

/**
 * Suppliers the store sees by code, by tax id and by name. The tax id is
 * stored as typed (`900.123.456-7`): the query narrows with
 * `documentSql` and `partiesWithDocument` compares the canonical NIT.
 */
export async function readExistingSuppliers(
  db: ExistingRawClient,
  scope: ExistingReadScope,
  wanted: { codes: readonly (string | null)[]; tax_ids: readonly (string | null)[]; names: readonly (string | null)[] },
): Promise<ExistingSuppliers> {
  const codes = unique(wanted.codes);
  const taxIds = unique(wanted.tax_ids);
  const names = unique(wanted.names);
  const out: ExistingSuppliers = { code: new Map(), tax_id: new Map(), name: new Map() };
  if (codes.length + taxIds.length + names.length === 0) return out;
  const found = await importScopedQueryRaw<
    { id: number; name: string; code: string | null; tax_id: string | null; document_type: string | null; active: boolean; undone: boolean; editable: boolean }[]
  >(
    db,
    importScopedSql`
      SELECT s."id", s."name", s."code", s."tax_id", s."document_type"::text AS document_type,
        (s."state"::text <> 'archived') AS active, ${undoneSql(scope, 'suppliers', 's."id"')},
        ${editableSupplierSql(scope)} AS editable
      FROM "suppliers" s
      WHERE ${tenantSql({ organization_id: scope.organization_id }, 's')} AND ${visibleSupplierSql(scope)}
        ${notOfRun(scope, 'suppliers', 's."id"')}
        AND (${clean('s."code"')} = ANY(${codes}::text[])
          OR ${documentSql(Prisma.raw('s."tax_id"'), taxIds)}
          OR ${sameLetters(['s."name"'], names)})`,
  );
  for (const row of found) {
    const supplier: ExistingParty = {
      id: Number(row.id),
      label: row.name,
      here: true,
      ...stateOf(row),
      ...(row.editable === false ? { shared: true as const } : {}),
      document: { number: row.tax_id, type: row.document_type },
    };
    add(out.code, textKey(row.code), supplier);
    add(out.name, nameKey(row.name), supplier);
    add(out.tax_id, documentNumber(supplier.document), supplier);
  }
  return out;
}

/** Candidates of any of `keys`, each once. */
export function candidatesOf<T extends ExistingCandidate>(map: ReadonlyMap<string, readonly T[]>, keys: readonly (string | null)[]): T[] {
  const seen = new Map<number, T>();
  for (const key of keys) for (const candidate of (key && map.get(key)) || []) seen.set(candidate.id, candidate);
  return [...seen.values()];
}

