import {
  IMPORT_TARGET_KEYS,
  type ImportRevertNode,
  type ImportRevertRecords,
  type ImportRunItem,
  type ImportTargetKey,
  type LaterActivity,
} from '../contracts/imports-contract';
import type { ImportRevertItem } from './import-revert.service';
import type { ImportRevertRejected } from './import-revert-words';
import { PROBE_VARIANT_ENTITY } from './posterior-activity.probe';

/**
 * What an undo does, counted as the person counts (u5-06a). The engine works
 * by item: a product loaded with its quantity has two, and one more for each
 * size. Here a product of the import is ONE record with its sizes and its
 * stock. The preview and the result count with this same function, so they say
 * the same. It decides nothing: only the engine says what is undone.
 */

/** Items that are stock over a product. */
export const STOCK_ENTITIES: ReadonlySet<string> = new Set(['inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches']);

type Block = Pick<LaterActivity, 'reason' | 'ref' | 'effect_kind' | 'message_key'> & {
  /** Somebody said no to undoing it: it stays, it does not wait. */
  rejected?: ImportRevertRejected;
  /** Out of time: nobody can approve it any more. */
  expired?: true;
};

/** What happens to one item; `out`: this undo does not touch it. */
export interface ImportRevertItemOutcome {
  state: 'reverted' | 'gone' | 'blocked' | 'failed' | 'out';
  block?: Block;
}

export interface ImportRevertRecord {
  target: ImportRevertNode;
  sizes: boolean;
  state: 'reverted' | 'gone' | 'blocked' | 'approval' | 'failed';
  with_stock: boolean;
  /** The item of its row in the file. */
  item: ImportRevertItem;
  /** The item that has its name: the one of the product, for its stock. */
  named: ImportRevertItem;
  /** Why it stays. */
  block?: Block;
  /** The item `block` is of: the stock of a product may be what keeps it. */
  held_by?: ImportRevertItem;
}

/** What earlier undos left written on an item. */
export function importRevertItemOutcome(
  item: Pick<ImportRunItem, 'revert_status' | 'revert_reason' | 'revert_ref'>,
): ImportRevertItemOutcome {
  switch (item.revert_status) {
    case 'reverted':
      return { state: item.revert_reason === 'already_reverted' ? 'gone' : 'reverted' };
    case 'not_applicable':
      return { state: 'gone' };
    case 'blocked':
      return {
        state: 'blocked',
        block: { reason: item.revert_reason ?? 'used_downstream', ...(item.revert_ref ? { ref: item.revert_ref } : {}) },
      };
    case 'failed':
      return { state: 'failed' };
    default:
      return { state: 'out' };
  }
}

/** The state that speaks for a record made of several items, first one wins. */
const HEAD_ORDER: readonly ImportRevertItemOutcome['state'][] = ['failed', 'blocked', 'reverted', 'gone', 'out'];

/**
 * The reason to show: what really keeps the record, before an approval that
 * would not be enough (a rejected one first), before «another record of the
 * import stays».
 */
function mainBlock(blocks: readonly Required<Pick<ImportRevertRecord, 'block' | 'held_by'>>[]) {
  const weight = (block: Block) =>
    block.ref?.ref_table === 'import_run_items' ? 3 : block.reason === 'approval_required' ? (block.rejected ? 1 : 2) : 0;
  return [...blocks].sort((a, b) => weight(a.block) - weight(b.block))[0];
}

const blockedState = (block: Block | undefined): 'blocked' | 'approval' =>
  block?.reason === 'approval_required' && !block.rejected && !block.expired ? 'approval' : 'blocked';

interface Head {
  item: ImportRevertItem;
  sizes: boolean;
  parts: ImportRevertItem[];
  stock: ImportRevertItem[];
}

/**
 * Records of `items`. `links` = products and sizes each item points to
 * (`importRevertLinks`). Only the sizes of a product the import CREATED fold
 * into it: they always share its fate (§9.3); one added to a product of the
 * store is undone on its own. Stock folds into its product, or size, unless it
 * goes another way: then it is a record of its own with the name of its product.
 */
export function importRevertRecords(
  items: readonly ImportRevertItem[],
  links: ReadonlyMap<number, readonly [string, number][]>,
  outcomeOf: (item: ImportRevertItem) => ImportRevertItemOutcome,
): ImportRevertRecord[] {
  const heads: Head[] = [];
  /** Heads by `entity:id` and by `group:<key>`. */
  const headOf = new Map<string, Head>();
  const linked = (item: ImportRevertItem, entity: string): Head | undefined => {
    for (const [name, id] of links.get(item.id) ?? []) {
      const head = name === entity ? headOf.get(`${entity}:${id}`) : undefined;
      if (head) return head;
    }
    return undefined;
  };
  const inGroup = (item: ImportRevertItem): Head | undefined =>
    item.group_key ? headOf.get(`group:${item.group_key}`) : undefined;
  const open = (item: ImportRevertItem, sizes = false): Head => {
    const head: Head = { item, sizes, parts: [item], stock: [] };
    heads.push(head);
    return head;
  };

  for (const item of items) {
    if (item.entity !== 'products') continue;
    const head = open(item);
    headOf.set(`products:${item.entity_id}`, head);
    if (item.group_key) headOf.set(`group:${item.group_key}`, head);
  }
  for (const item of items) {
    if (item.entity !== PROBE_VARIANT_ENTITY) continue;
    const product = linked(item, 'products') ?? inGroup(item);
    const head = product && !product.sizes && product.item.action === 'created' ? product : open(item, true);
    if (head === product) head.parts.push(item);
    else if (item.group_key && !headOf.has(`group:${item.group_key}`)) headOf.set(`group:${item.group_key}`, head);
    headOf.set(`${PROBE_VARIANT_ENTITY}:${item.entity_id}`, head);
  }
  const out: ImportRevertRecord[] = [];
  const alone = (item: ImportRevertItem, named: ImportRevertItem) => {
    const { state, block } = outcomeOf(item);
    if (state === 'out') return;
    out.push({
      target: STOCK_ENTITIES.has(item.entity) ? (item.entity as ImportTargetKey) : item.node,
      sizes: false,
      state: state === 'blocked' ? blockedState(block) : state,
      with_stock: false,
      item,
      named,
      ...(block ? { block, held_by: item } : {}),
    });
  };
  for (const item of items) {
    if (item.entity === 'products' || item.entity === PROBE_VARIANT_ENTITY) continue;
    const head = STOCK_ENTITIES.has(item.entity)
      ? (linked(item, PROBE_VARIANT_ENTITY) ?? linked(item, 'products') ?? inGroup(item))
      : undefined;
    if (head) head.stock.push(item);
    else alone(item, item);
  }

  for (const { item, sizes, parts, stock } of heads) {
    const outcomes = parts.map((part) => ({ ...outcomeOf(part), part }));
    const state = HEAD_ORDER.find((s) => outcomes.some((o) => o.state === s)) ?? 'out';
    const stays = state === 'blocked' || state === 'failed';
    const together: typeof outcomes = [];
    for (const part of stock) {
      const outcome = outcomeOf(part);
      const partStays = outcome.state === 'blocked' || outcome.state === 'failed';
      if (stays ? partStays : state === 'reverted' && outcome.state === 'reverted') together.push({ ...outcome, part });
      else if (outcome.state !== 'gone') alone(part, item);
    }
    if (state === 'out') continue;
    const main = stays
      ? mainBlock([...outcomes, ...together].flatMap(({ block, part }) => (block ? [{ block, held_by: part }] : [])))
      : undefined;
    out.push({
      target: 'products',
      sizes,
      state: state === 'blocked' ? blockedState(main?.block) : state,
      with_stock: !stays && together.length > 0,
      item,
      named: item,
      ...main,
    });
  }
  return out;
}

/** Order of the rows: the one of the load (§5.4), what a load creates on the way at the end. */
const rowRank = ({ target, sizes }: ImportRevertRecords): number => {
  const at = (IMPORT_TARGET_KEYS as readonly string[]).indexOf(target);
  return (at < 0 ? IMPORT_TARGET_KEYS.length : at) + (sizes ? 0.5 : 0);
};

/** The records of each module. */
export function importRevertRecordRows(records: readonly ImportRevertRecord[]): ImportRevertRecords[] {
  const rows = new Map<string, ImportRevertRecords>();
  for (const { target, sizes, state, with_stock } of records) {
    const key = `${target}:${sizes}`;
    let row = rows.get(key);
    if (!row) {
      row = { target, ...(sizes ? { sizes } : {}), reverted: 0, blocked: 0, approval: 0, failed: 0, gone: 0, with_stock: 0 };
      rows.set(key, row);
    }
    row[state] += 1;
    if (with_stock) row.with_stock += 1;
  }
  return [...rows.values()].sort((a, b) => rowRank(a) - rowRank(b) || a.target.localeCompare(b.target));
}
