import type { RevertCtx } from '../contracts/import-target-handler.types';
import type { ImportRunItem } from '../contracts/imports-contract';
import { givesBack, takenKeys, type ImportKeyOwner } from './import-taken-keys';

/** u6-17 · deshacer no repone una llave que otro registro ya tomó. */
describe('llaves que el deshacer devuelve', () => {
  const item = (id: number, entity_id: number, before: string, after: string, extra: Partial<ImportRunItem> = {}): ImportRunItem =>
    ({
      id, entity_id, run_id: 1, store_id: 2, entity: 'products', action: 'updated', revert_status: 'pending',
      before: { sku: before, state: 'active' }, after: { sku: after, state: 'active' }, ...extra,
    }) as unknown as ImportRunItem;
  const ctxOf = (pending: ImportRunItem[]): RevertCtx => ({ tx: { import_run_items: { findMany: async () => pending } } }) as unknown as RevertCtx;
  const owner = (id: number): ImportKeyOwner => ({ entity: 'products', id, ref: { ref_table: 'products', ref_id: id } });

  it('solo cuenta la que cambia de verdad y no vuelve al archivo', () => {
    expect(givesBack(item(1, 10, 'A', 'B'), 'sku')).toBe(true);
    expect(givesBack(item(1, 10, 'A', ' a '), 'sku')).toBe(false);
    expect(givesBack(item(1, 10, '', 'B'), 'sku')).toBe(false);
    expect(givesBack(item(1, 10, 'A', 'B', { before: { sku: 'A', state: 'archived' } }), 'sku')).toBe(false);
  });

  it('dos filas que se pasaron el SKU se deshacen juntas; si la otra no se deshace, bloquea', async () => {
    const [one, two] = [item(1, 10, 'X', 'Z'), item(2, 20, 'W', 'X')];
    const keys = [{ item: one, field: 'sku', owners: [owner(20)] }];
    const taken = [{ item_id: 1, reason: 'key_taken', ref: { ref_table: 'products', ref_id: 20 } }];
    // Seen from the preview, the other row is still to be undone.
    expect(await takenKeys(ctxOf([two]), [one], new Set(), keys, false)).toEqual([]);
    // About to write, it already had to be: still there = nobody undid it.
    expect(await takenKeys(ctxOf([two]), [one], new Set(), keys, true)).toEqual(taken);
    expect(await takenKeys(ctxOf([]), [one, two], new Set(), keys, true)).toEqual([]);
    expect(await takenKeys(ctxOf([]), [one, two], new Set([2]), keys, true)).toEqual(taken);
    expect(await takenKeys(ctxOf([]), [one], new Set(), keys, false)).toEqual(taken);
  });
});
