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
  if (free.length > 0) await ctx.tx.addresses.deleteMany({ where: { id: { in: free }, store_id: storeId } });
}

/** Cells of a row that make its address, and what a notice calls each one. */
export interface AddressCells {
  line: string;
  city: string;
  labels: Readonly<Record<string, string>>;
  code: 'incomplete_address' | 'missing_city';
}

/** A city without a street is half an address too: the writer of suppliers takes both or none. */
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

/** Street without city, or a supplier's city without street: nothing of it can be saved (D21). */
export function hasIncompleteAddress(data: Record<string, unknown>, cells: AddressCells): boolean {
  const [line, city] = [!isEmptyValue(data[cells.line]), !isEmptyValue(data[cells.city])];
  return cells.code === 'incomplete_address' ? line !== city : line && !city;
}

/** `row` without the cells of an address that cannot be saved: the writer never gets half of one. */
export function withoutIncompleteAddress<R extends { data: Record<string, unknown> }>(row: R, cells: AddressCells): R {
  if (!hasIncompleteAddress(row.data, cells)) return row;
  return { ...row, data: Object.fromEntries(Object.entries(row.data).filter(([field]) => !(field in cells.labels))) };
}

/** «La ciudad no se guardó: falta la dirección». `kept`: the record has an address, and it stays. */
export function incompleteAddressIssue(data: Record<string, unknown>, cells: AddressCells, kept = false): ImportRowIssue {
  const lost = Object.entries(cells.labels).flatMap(([field, name]) => (isEmptyValue(data[field]) ? [] : [name]));
  const names = lost.length > 1 ? `${lost.slice(0, -1).join(', ')} y ${lost[lost.length - 1]}` : lost[0];
  const missing = isEmptyValue(data[cells.line]) ? cells.line : cells.city;
  return {
    field: missing,
    code: cells.code,
    message: `${names[0].toUpperCase()}${names.slice(1)} no se ${lost.length > 1 ? 'guardaron' : 'guardó'}: falta ${cells.labels[missing]}${kept ? '. La que ya tiene queda como está.' : ''}`,
    severity: 'warning',
  };
}
