import { countryCodeOf } from '@common/utils/country-code.util';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type { RevertCtx } from '../../contracts/import-target-handler.types';
import type { ImportRowIssue, ImportRunEffect } from '../../contracts/imports-contract';
import { COLLATERAL_EFFECT_KIND } from '../import-adapter.helpers';
import { isEmptyValue } from './import-party-document';

/**
 * Addresses a chosen row adds to a customer or to a supplier the store already
 * had (§18.4.3, u6-17): never edited in place, so the undo only takes away the
 * one the import added, and only while nothing uses it.
 */
export const ADDRESS_TABLE = 'addresses';

/** Takes back the addresses of `effects` nobody uses. */
export async function withdrawAddresses(effects: readonly ImportRunEffect[], storeId: number, ctx: RevertCtx): Promise<void> {
  const ids = effects.flatMap((effect) => (effect.kind === COLLATERAL_EFFECT_KIND && effect.ref_table === ADDRESS_TABLE && effect.ref_id ? [effect.ref_id] : []));
  if (ids.length === 0) return;
  const uses = await importScopedQueryRaw<{ table_name: string; column_name: string }[]>(
    ctx.tx as never,
    // The foreign keys of today: a table that starts using addresses keeps them too.
    importScopedSql`SELECT cl.relname AS table_name, a.attname AS column_name
      FROM pg_constraint c JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confrelid = '"addresses"'::regclass
        AND EXISTS (SELECT 1 FROM "import_runs" r WHERE ${tenantSql({ store_id: storeId }, 'r')})`,
  );
  const used = new Set<number>();
  for (const { table_name, column_name } of uses) {
    const found = await ctx.tx.$queryRawUnsafe<{ id: number }[]>(
      `SELECT DISTINCT "${column_name}"::int AS id FROM "${table_name}" WHERE "${column_name}" = ANY($1::int[])`,
      ids,
    );
    found.forEach((row) => used.add(Number(row.id)));
  }
  const free = ids.filter((id) => !used.has(id));
  if (free.length === 0) return;
  const main = await ctx.tx.addresses.findMany({
    where: { id: { in: free }, store_id: storeId, is_primary: true, user_id: { not: null } },
    select: { user_id: true, type: true },
  });
  await ctx.tx.addresses.deleteMany({ where: { id: { in: free }, store_id: storeId } });
  // As when a person deletes the main one (`AddressesService.remove`): the newest of its type is the main one now.
  for (const { user_id, type } of main) {
    const [next, ...others] = await ctx.tx.addresses.findMany({
      where: { store_id: storeId, user_id, type },
      select: { id: true, is_primary: true },
      orderBy: { id: 'desc' },
    });
    if (!next || [next, ...others].some((address) => address.is_primary)) continue;
    await ctx.tx.addresses.updateMany({ where: { id: next.id, store_id: storeId }, data: { is_primary: true } });
  }
}

/** Cells of a row that make its address, and what a notice calls each one. */
export interface AddressCells {
  line: string;
  city: string;
  labels: Readonly<Record<string, string>>;
  /** Code of a street without its city; without the street it is always `incomplete_address`. */
  code: 'incomplete_address' | 'missing_city';
}

export const SUPPLIER_ADDRESS: AddressCells = {
  line: 'address_line1',
  city: 'city',
  labels: {
    address_line1: 'la dirección',
    address_line2: 'el complemento',
    city: 'la ciudad',
    state_province: 'el departamento',
    country_code: 'el país',
    postal_code: 'el código postal',
  },
  code: 'incomplete_address',
};

export const CUSTOMER_ADDRESS: AddressCells = {
  line: 'address_line_1',
  city: 'city',
  labels: {
    location_name: 'el nombre de la sede',
    address_line_1: 'la dirección',
    address_line_2: 'el complemento',
    city: 'la ciudad',
    state: 'el departamento',
    municipality_code: 'el código DANE',
    country: 'el país',
  },
  code: 'missing_city',
};

/** Something of an address without its street or its city: nothing of it can be saved (D21). */
export function hasIncompleteAddress(data: Record<string, unknown>, cells: AddressCells): boolean {
  if (!isEmptyValue(data[cells.line]) && !isEmptyValue(data[cells.city])) return false;
  return Object.keys(cells.labels).some((field) => !isEmptyValue(data[field]));
}

/** `row` without the cells of an address that cannot be saved: the writer never gets half of one. */
export function withoutIncompleteAddress<R extends { data: Record<string, unknown> }>(row: R, cells: AddressCells): R {
  if (!hasIncompleteAddress(row.data, cells)) return row;
  return { ...row, data: Object.fromEntries(Object.entries(row.data).filter(([field]) => !(field in cells.labels))) };
}

/** «el nombre, el correo y el teléfono» */
export const listed = (names: readonly string[]): string =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}` : (names[0] ?? '');

export const capitalized = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** «La ciudad no se guardó: falta la dirección». `kept`: the record has an address, and it stays. */
export function incompleteAddressIssue(data: Record<string, unknown>, cells: AddressCells, kept = false): ImportRowIssue {
  const lost = Object.entries(cells.labels).flatMap(([field, name]) => (isEmptyValue(data[field]) ? [] : [name]));
  const missing = [cells.line, cells.city].filter((field) => isEmptyValue(data[field]));
  return {
    field: missing[0],
    code: missing[0] === cells.line ? 'incomplete_address' : cells.code,
    message: `${capitalized(listed(lost))} no se ${lost.length > 1 ? 'guardaron' : 'guardó'}: ${missing.length > 1 ? 'faltan' : 'falta'} ${listed(missing.map((field) => cells.labels[field]))}${kept ? '. La que ya tiene queda como está.' : ''}`,
    severity: 'warning',
  };
}

/** A complete address with a country nobody recognizes is refused here, not when it loads. */
export function unknownCountryIssue(data: Record<string, unknown>, field: string): ImportRowIssue | null {
  const written = data[field];
  if (isEmptyValue(written) || countryCodeOf(String(written))) return null;
  return {
    field,
    code: 'invalid_country',
    message: `«${String(written).trim()}» no es un país que reconozcamos. Escribe su nombre o su código de dos letras, como «Colombia» o «CO».`,
    severity: 'error',
  };
}
