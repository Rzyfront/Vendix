import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type { RevertCtx } from '../../contracts/import-target-handler.types';
import type { ImportRunEffect } from '../../contracts/imports-contract';
import { COLLATERAL_EFFECT_KIND } from '../import-adapter.helpers';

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
