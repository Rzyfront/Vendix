import { tenantWhere } from '../common/import-tenant-sql';
import type { RevertCtx } from '../contracts/import-target-handler.types';
import type { ImportRunItem, LaterActivity } from '../contracts/imports-contract';
import { textKey } from './import-existing.core';

/**
 * Keys an undo would give back and somebody else took meanwhile (§18.4.3):
 * the document or email of a customer, the SKU or barcode of a product or a
 * variant, the code or tax id of a supplier. The database only forbids some of
 * them, so giving one back would leave two records with the same key: that
 * record stays as it is and says why, and the rest is undone.
 */

/** A record that has the key today. */
export interface ImportKeyOwner {
  /** Entity and id its item would have in `import_run_items`. */
  entity: string;
  id: number;
  /** Product of a variant: it goes away with it. */
  parent?: { entity: string; id: number };
  /** What the person sees; none when it is of another store. */
  ref?: { ref_table: string; ref_id: number };
}

/** `field` of the record of `item` goes back to a value other records may have. */
export interface ImportReturnedKey {
  item: ImportRunItem;
  field: string;
  owners: readonly ImportKeyOwner[];
}

const returnsToArchive = (item: ImportRunItem): boolean => item.before?.state === 'archived' && item.after?.state !== 'archived';

/** The undo of `item` gives `field` another value: the key of the record comes back or goes away. */
export const returnsKey = (item: ImportRunItem, field: string): boolean =>
  item.action === 'updated' &&
  item.revert_status !== 'reverted' &&
  item.entity_id !== null &&
  !!item.before &&
  !!item.after &&
  textKey(item.before[field]) !== textKey(item.after[field]);

/** Items whose undo gives back a key: not the ones that go back to the archive, where nothing clashes. */
export const givesBack = (item: ImportRunItem, field: string): boolean =>
  returnsKey(item, field) && !returnsToArchive(item) && textKey(item.before?.[field]) !== null;

/**
 * Blocks of `keys`. A record the same undo changes, archives or deletes lets
 * its key go (two rows that swapped their SKU come back together):
 *
 * - `undoing: false` (preview and first probe): any item of the run still to be
 *   undone; the reverse order of the undo gets to it first.
 * - `undoing: true` (about to write): only the ones of this same call.
 */
export async function takenKeys(
  ctx: RevertCtx,
  items: readonly ImportRunItem[],
  blocked: ReadonlySet<number>,
  keys: readonly ImportReturnedKey[],
  undoing: boolean,
): Promise<LaterActivity[]> {
  const asked = keys.filter(({ item, owners }) => owners.length > 0 && !blocked.has(item.id));
  if (asked.length === 0) return [];
  const { store_id, run_id } = items[0];
  const records = asked.flatMap(({ owners }) => owners.flatMap((owner) => [owner, ...(owner.parent ? [owner.parent] : [])]));
  const own = undoing
    ? items
    : ((await ctx.tx.import_run_items.findMany({
        where: tenantWhere(
          { store_id },
          { run_id, revert_status: 'pending', entity: { in: [...new Set(records.map((r) => r.entity))] }, entity_id: { in: [...new Set(records.map((r) => r.id))] } },
        ),
      })) as unknown as ImportRunItem[]);
  const undone = own.filter((item) => item.revert_status !== 'reverted' && !blocked.has(item.id));
  const goes = (record: { entity: string; id: number }, field?: string): boolean =>
    undone.some(
      (item) =>
        item.entity === record.entity &&
        item.entity_id === record.id &&
        (item.action === 'created' || returnsToArchive(item) || (field !== undefined && returnsKey(item, field))),
    );
  const out = new Map<number, LaterActivity>();
  for (const { item, field, owners } of asked) {
    const owner = owners.find((o) => !goes(o, field) && !(o.parent && goes(o.parent)));
    if (owner && !out.has(item.id)) out.set(item.id, { item_id: item.id, reason: 'key_taken', ...(owner.ref ? { ref: owner.ref } : {}) });
  }
  return [...out.values()];
}
