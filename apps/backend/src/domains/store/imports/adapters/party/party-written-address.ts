import type { Prisma } from '@prisma/client';
import { countryCodeOf } from '@common/utils/country-code.util';
import type { ImportApplyRowEffect } from '../../apply/import-apply.types';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type { ApplyCtx, RevertCtx } from '../../contracts/import-target-handler.types';
import type { ImportRunItem, LaterActivity } from '../../contracts/imports-contract';
import { nameKey } from '../../match/import-existing.core';
import type { ImportOriginals } from '../../match/import-interrupted';
import type { PosteriorActivityProbe } from '../../revert/posterior-activity.probe';
import { COLLATERAL_EFFECT_KIND, collateralEffect } from '../import-adapter.helpers';
import { CONSENT_TABLE } from './customers-existing.writer';
import { isEmptyValue } from './import-party-document';
import { ADDRESS_TABLE, CUSTOMER_ADDRESS, hasIncompleteAddress, SUPPLIER_ADDRESS } from './party-existing-address';

/**
 * Addresses a table with «Crear y actualizar» or «Actualizar» adds to the
 * suppliers and customers the store already had (§9.3, §9.4, u6-35).
 *
 * Como dueño de una tienda, quiero que al deshacer una importación que
 * actualizó mis proveedores y clientes vuelvan también sus direcciones, para
 * no quedarme con las del archivo sin saberlo.
 *
 * What a row says of the address is worked out here once: the load writes it
 * and the undo compares with it, so an address somebody edited is not lost.
 */

/** Staging value as the legacy mapper hands it to the writers (text). */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

const ADDRESS_COLUMNS = {
  address_line1: true,
  address_line2: true,
  city: true,
  state_province: true,
  country_code: true,
  postal_code: true,
  municipality_code: true,
  label: true,
} as const satisfies Prisma.addressesSelect;

/** Every column of an address the importer writes; the others stay empty. */
export type WrittenAddress = { address_line1: string; city: string; country_code: string } & Record<
  Exclude<keyof typeof ADDRESS_COLUMNS, 'address_line1' | 'city' | 'country_code'>,
  string | null
>;

type Data = Record<string, unknown>;

const cell = (value: unknown): string | null => cellText(value).trim() || null;

/** The code the writers save: «Colombia» → CO. What nobody recognizes stays as written, and the row is refused. */
const countryOf = (value: unknown): string => countryCodeOf(cell(value)) ?? cell(value)?.toUpperCase() ?? 'CO';

/** Address `SuppliersService` makes of the row; `null` when the row brings none that can be saved. */
export function supplierAddressOf(data: Data): WrittenAddress | null {
  if (isEmptyValue(data.address_line1) || hasIncompleteAddress(data, SUPPLIER_ADDRESS)) return null;
  return {
    address_line1: cell(data.address_line1) as string,
    address_line2: cell(data.address_line2),
    city: cell(data.city) as string,
    state_province: cell(data.state_province),
    country_code: countryOf(data.country_code),
    postal_code: cell(data.postal_code),
    municipality_code: null,
    label: null,
  };
}

/** Address `CustomersBulkService` makes of the row; `null` when the row brings none that can be saved. */
export function customerAddressOf(data: Data): WrittenAddress | null {
  if (isEmptyValue(data.address_line_1) || hasIncompleteAddress(data, CUSTOMER_ADDRESS)) return null;
  return {
    address_line1: cell(data.address_line_1) as string,
    address_line2: cell(data.address_line_2),
    city: cell(data.city) as string,
    state_province: cell(data.state),
    country_code: countryOf(data.country),
    postal_code: null,
    municipality_code: cell(data.municipality_code),
    label: cell(data.location_name),
  };
}

type StoredAddress = Record<keyof WrittenAddress, string | null>;

const COLUMNS = Object.keys(ADDRESS_COLUMNS) as (keyof WrittenAddress)[];

const sameColumns = (columns: readonly (keyof WrittenAddress)[], stored: StoredAddress, written: WrittenAddress): boolean =>
  columns.every((column) => (stored[column]?.trim() || null) === written[column]);

const isWritten = (stored: StoredAddress, written: WrittenAddress): boolean => sameColumns(COLUMNS, stored, written);

// ─── Suppliers ──────────────────────────────────────────────────────────────

/** What a row of suppliers can say of an address: the municipality and the label are not of the file. */
const SUPPLIER_COLUMNS = COLUMNS.filter((column) => column !== 'municipality_code' && column !== 'label');

/** Width of the columns with a limit, and what the row calls them. */
const LIMITS: readonly (readonly [column: keyof WrittenAddress, max: number])[] = [
  ['city', 100],
  ['state_province', 100],
  ['country_code', 3],
  ['postal_code', 20],
];

/** Field of the row whose value does not fit in the address, with its message; `null` = it fits. */
export function supplierAddressTooLong(address: WrittenAddress): { field: string; message: string } | null {
  const found = LIMITS.find(([column, max]) => (address[column]?.length ?? 0) > max);
  if (!found) return null;
  const [field, max] = found;
  const label = SUPPLIER_ADDRESS.labels[field];
  return { field, message: `No se guardó el proveedor: ${label} admite máximo ${max} caracteres. Corrige esa celda.` };
}

const suppliersWhere = (ids: readonly number[], { store_id, organization_id }: ApplyCtx['snapshot']): Prisma.suppliersWhereInput => ({
  id: { in: [...new Set(ids)] },
  organization_id,
  OR: [{ store_id: null }, { store_id }],
});

/** Of `wanted` (supplier → address of its row), the ones that are not the address the supplier has now. */
export async function suppliersToMove<T extends { supplier_id: number; address: WrittenAddress }>(wanted: readonly T[], ctx: ApplyCtx): Promise<T[]> {
  if (wanted.length === 0) return [];
  const suppliers = await ctx.tx.suppliers.findMany({
    where: suppliersWhere(wanted.map(({ supplier_id }) => supplier_id), ctx.snapshot),
    select: { id: true, addresses: { select: ADDRESS_COLUMNS } },
  });
  const current = new Map(suppliers.map(({ id, addresses }) => [id, addresses]));
  return wanted.filter(({ supplier_id, address }) => {
    const stored = current.get(supplier_id);
    return current.has(supplier_id) && !(stored && sameColumns(SUPPLIER_COLUMNS, stored, address));
  });
}

/**
 * Gives the supplier ANOTHER address, as a chosen row does: the previous one
 * is not touched, so its undo gives it back whole, and whoever shares it keeps
 * it. The phone and the label of the previous one go on in it, because a file
 * of suppliers does not say them; its coordinates do not: they are of the
 * other place. In `ctx.tx`: a page that is cut leaves neither the address nor
 * the link.
 */
export async function moveSupplier(supplierId: number, address: WrittenAddress, ctx: ApplyCtx): Promise<ImportApplyRowEffect> {
  const { store_id, organization_id } = ctx.snapshot;
  const supplier = await ctx.tx.suppliers.findFirst({
    where: suppliersWhere([supplierId], ctx.snapshot),
    select: { addresses: { select: { phone_number: true, label: true } } },
  });
  const { phone_number = null, label = null } = supplier?.addresses ?? {};
  const { id } = await ctx.tx.addresses.create({
    data: { ...address, phone_number, label: address.label ?? label, organization_id, store_id },
    select: { id: true },
  });
  await ctx.tx.suppliers.updateMany({ where: suppliersWhere([supplierId], ctx.snapshot), data: { address_id: id, updated_at: new Date() } });
  return collateralEffect(ADDRESS_TABLE, id);
}

// ─── Customers ──────────────────────────────────────────────────────────────

/** Where the originals of a page keep what tells the addresses it added (`import_tables.page_mark`). */
const TRACE_ENTITY = ADDRESS_TABLE;

/** State of a customer in the store before the page: what comes later has a higher id. */
export interface CustomerStart {
  /** Last address of the store. */
  address_id: number;
  /** Last change of permissions of the store. */
  consent_id: number;
  /** The customer already was of this store. */
  linked: boolean;
}

/** What a row left in a customer the store, or a sister store, already had. */
export interface CustomerTrace {
  effects: ImportApplyRowEffect[];
  /** `changed`: the one in its street and city, in `effects` too, is not what the row says. */
  address: 'added' | 'changed' | 'none';
}

interface AddedAddress extends StoredAddress {
  id: number;
}

export async function customerStarts(ids: readonly number[], ctx: ApplyCtx): Promise<Map<number, CustomerStart>> {
  const unique = [...new Set(ids)];
  const { store_id } = ctx.snapshot;
  // One after the other: they share the connection of the page.
  const address = await ctx.tx.addresses.aggregate({ where: { store_id }, _max: { id: true } });
  const consent = await ctx.tx.crm_consent_events.aggregate({ where: { store_id }, _max: { id: true } });
  const links = await ctx.tx.store_users.findMany({ where: { store_id, user_id: { in: unique } }, select: { user_id: true } });
  const here = new Set(links.map((link) => link.user_id));
  return new Map(unique.map((id) => [id, { address_id: address._max.id ?? 0, consent_id: consent._max.id ?? 0, linked: here.has(id) }]));
}

/** `starts` as the mark of the page keeps them: ids only. */
export const startsToOriginals = (starts: ReadonlyMap<number, CustomerStart>): ImportOriginals => ({
  [TRACE_ENTITY]: Object.fromEntries([...starts].map(([id, start]) => [id, { ...start }])),
});

/** The start of a customer in the originals of a page; `null` in the mark of an older version. */
export function startOf(originals: ImportOriginals | undefined, customerId: number): CustomerStart | null {
  const kept = originals?.[TRACE_ENTITY]?.[customerId];
  if (typeof kept?.address_id !== 'number' || typeof kept.consent_id !== 'number' || typeof kept.linked !== 'boolean') return null;
  return { address_id: kept.address_id, consent_id: kept.consent_id, linked: kept.linked };
}

/**
 * What a page left in its customers since their `start`. Each address and each
 * change of permissions belongs to one row: the first that asks for it.
 */
export class CustomerTraces {
  private constructor(
    private readonly addresses: ReadonlyMap<number, AddedAddress[]>,
    private readonly consents: ReadonlyMap<number, number[]>,
  ) {}

  /** `taken`: effects of the rows already answered, which are of no other. */
  static async read(starts: ReadonlyMap<number, CustomerStart>, ctx: ApplyCtx, taken: readonly ImportApplyRowEffect[] = []): Promise<CustomerTraces> {
    if (starts.size === 0) return new CustomerTraces(new Map(), new Map());
    const gone = new Set(taken.map((effect) => `${effect.ref_table}:${effect.ref_id}`));
    const { store_id } = ctx.snapshot;
    const all = [...starts.values()];
    const addresses = await ctx.tx.addresses.findMany({
      where: { store_id, user_id: { in: [...starts.keys()] }, type: 'shipping', id: { gt: Math.min(...all.map((s) => s.address_id)) } },
      select: { ...ADDRESS_COLUMNS, id: true, user_id: true },
      orderBy: { id: 'asc' },
    });
    const consents = await ctx.tx.crm_consent_events.findMany({
      where: { store_id, customer_id: { in: [...starts.keys()] }, source: 'import', id: { gt: Math.min(...all.map((s) => s.consent_id)) } },
      select: { id: true, customer_id: true },
      orderBy: { id: 'asc' },
    });
    const of = <T extends { id: number }>(table: string, found: readonly T[], owner: (row: T) => number | null, since: 'address_id' | 'consent_id') => {
      const out = new Map<number, T[]>();
      for (const row of found) {
        const id = owner(row);
        const start = id === null ? undefined : starts.get(id);
        if (id === null || !start || row.id <= start[since] || gone.has(`${table}:${row.id}`)) continue;
        out.set(id, [...(out.get(id) ?? []), row]);
      }
      return out;
    };
    return new CustomerTraces(
      of(ADDRESS_TABLE, addresses, (row) => row.user_id, 'address_id'),
      new Map([...of(CONSENT_TABLE, consents, (row) => row.customer_id, 'consent_id')].map(([id, events]) => [id, events.map((event) => event.id)])),
    );
  }

  /**
   * What the row of `data` left, whatever the writer said of it: it answers
   * «ya registrada» of an address an earlier attempt added, and only a warning
   * when it added it and the permissions failed. One in its street and city
   * that says something else was changed by somebody: it goes in the effects
   * so the undo sees it and does not touch it (`changedAddresses`).
   */
  take(customerId: number, data: Data): CustomerTrace {
    const consents = (this.consents.get(customerId) ?? []).splice(0).map((id) => collateralEffect(CONSENT_TABLE, id));
    const written = customerAddressOf(data);
    if (!written) return { effects: consents, address: 'none' };
    const mine = this.addresses.get(customerId) ?? [];
    const near = mine.filter((stored) => nameKey(stored.address_line1) === nameKey(written.address_line1) && nameKey(stored.city) === nameKey(written.city));
    const exact = near.find((stored) => isWritten(stored, written));
    const own = exact ?? near[0];
    if (!own) return { effects: consents, address: 'none' };
    mine.splice(mine.indexOf(own), 1);
    return { effects: [collateralEffect(ADDRESS_TABLE, own.id), ...consents], address: exact ? 'added' : 'changed' };
  }

  /**
   * Addresses of the customer no row took, once every row of the page asked: of
   * a cut page, one somebody moved to another street or city, or added by hand.
   * Nothing tells them apart (`addresses` keeps no date).
   */
  left(customerId: number): ImportApplyRowEffect[] {
    return (this.addresses.get(customerId) ?? []).map(({ id }) => collateralEffect(ADDRESS_TABLE, id));
  }
}

// ─── Undo ───────────────────────────────────────────────────────────────────

/** Of `customerIds`, the ones with an address this run added still there. */
export async function withAddedAddress(run: Pick<PosteriorActivityProbe['run'], 'run_id' | 'store_id'>, entity: string, customerIds: readonly number[], ctx: RevertCtx): Promise<Set<number>> {
  if (customerIds.length === 0) return new Set();
  const { run_id, store_id } = run;
  const found = await importScopedQueryRaw<{ entity_id: number }[]>(
    ctx.tx as never,
    importScopedSql`
      SELECT DISTINCT i."entity_id"::int AS entity_id
      FROM "import_run_items" i
      JOIN "import_run_effects" f ON f."item_id" = i."id" AND f."kind" = ${COLLATERAL_EFFECT_KIND} AND f."ref_table" = ${ADDRESS_TABLE}
      JOIN "addresses" d ON d."id" = f."ref_id" AND ${tenantSql({ store_id }, 'd')}
      WHERE i."run_id" = ${run_id} AND ${tenantSql({ store_id }, 'i')} AND i."entity" = ${entity}
        AND i."action" = 'linked' AND i."entity_id" = ANY(${[...new Set(customerIds)]}::int[])`,
  );
  return new Set(found.map(({ entity_id }) => Number(entity_id)));
}

/** What a row makes of an address, by target. */
export type AddressOf = (data: Data) => WrittenAddress | null;

/** Rows an item keeps (`{row_ref, data}[]`); none once its undo expired. */
const rowsOf = (normalized: unknown): Data[] =>
  Array.isArray(normalized) ? normalized.flatMap((row) => ((row as { data?: unknown } | null)?.data ? [(row as { data: Data }).data] : [])) : [];

/**
 * An address this run added that is no longer what its row says: somebody
 * changed it, or made it the main one of the customer, so the record is not
 * undone (§9.3, `changed_after_import`). Its coordinates do not count: the
 * map of the routes puts them by itself. Nor the phone and the label the load
 * took from the previous address of the supplier (`moveSupplier`). One
 * somebody deleted has nothing left to keep. The link and the data of a
 * customer go together: if its address stays, both do.
 *
 * Only of tables that update: a chosen row completes the address the record
 * had, and what it wrote is not only what the file says (§18.4.3).
 */
export async function changedAddresses(probe: PosteriorActivityProbe, items: readonly ImportRunItem[], addressOf: AddressOf, ctx: RevertCtx): Promise<LaterActivity[]> {
  const mine = probe.probed(items).filter((item) => item.action !== 'created' && item.entity_id !== null);
  if (mine.length === 0) return [];
  const { run_id, store_id, organization_id } = probe.run;
  const [{ entity }] = mine;
  const found = await importScopedQueryRaw<
    (StoredAddress & {
      entity_id: number;
      normalized_row: unknown;
      address_id: number;
      phone_number: string | null;
      made_primary: boolean;
      /** The one the supplier had before the run. */
      previous_phone: string | null;
      previous_label: string | null;
    })[]
  >(
    ctx.tx as never,
    importScopedSql`
      SELECT i."entity_id"::int AS entity_id, i."normalized_row", d."id"::int AS address_id,
        d."address_line1", d."address_line2", d."city", d."state_province", d."country_code", d."postal_code", d."municipality_code", d."label",
        d."phone_number", p."phone_number" AS previous_phone, p."label" AS previous_label,
        (d."is_primary" AND d."user_id" IS NOT NULL AND EXISTS (SELECT 1 FROM "addresses" o
          WHERE o."user_id" = d."user_id" AND ${tenantSql({ store_id }, 'o')} AND o."type" = d."type" AND o."id" < d."id")) AS made_primary
      FROM "import_run_items" i
      JOIN "import_tables" t ON t."id" = i."table_id" AND t."movement" IN ('upsert', 'update')
      JOIN "import_run_effects" f ON f."item_id" = i."id" AND f."kind" = ${COLLATERAL_EFFECT_KIND} AND f."ref_table" = ${ADDRESS_TABLE}
      JOIN "addresses" d ON d."id" = f."ref_id" AND ${tenantSql({ store_id }, 'd')}
      LEFT JOIN "addresses" p ON d."user_id" IS NULL AND (${tenantSql({ organization_id }, 'p')} OR ${tenantSql({ store_id }, 'p')}) AND p."id"::text = i."before" ->> 'address_id'
      WHERE i."run_id" = ${run_id} AND ${tenantSql({ store_id }, 'i')} AND i."entity" = ${entity}
        AND i."action" <> 'created' AND i."entity_id" = ANY(${[...new Set(mine.map((item) => item.entity_id as number))]}::int[])
      ORDER BY d."id"`,
  );
  const changed = new Map<number, number>();
  for (const address of found) {
    const rows = rowsOf(address.normalized_row);
    if (rows.length === 0 || changed.has(address.entity_id)) continue;
    // The writer only makes the first address of a customer the main one.
    // Taken from the previous address, or empty when it had none: emptied by hand is a change too.
    const copied = address.phone_number === address.previous_phone && (address.previous_label === null || address.label === address.previous_label);
    const label = address.previous_label === null ? address.label : null;
    const asWritten = copied && !address.made_primary && rows.some((data) => {
      const written = addressOf(data);
      return written !== null && isWritten({ ...address, label }, written);
    });
    if (!asWritten) changed.set(address.entity_id, address.address_id);
  }
  return mine.flatMap((item) => {
    const ref_id = changed.get(item.entity_id as number);
    return ref_id === undefined ? [] : [{ item_id: item.id, reason: 'changed_after_import' as const, ref: { ref_table: ADDRESS_TABLE, ref_id } }];
  });
}
