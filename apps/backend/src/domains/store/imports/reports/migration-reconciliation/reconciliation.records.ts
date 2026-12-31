import { Prisma } from '@prisma/client';
import { baseOf, type ReconciliationBase } from './reconciliation.types';

/**
 * The same record in several files of a migration (S26b; u6-13): the invoice
 * that failed and came corrected in another file, the customers exported
 * twice, the product that was counted again. The file and the number of the
 * row do not tell it: its own keys do, kept as fingerprints. Pure.
 */

type Decimal = Prisma.Decimal;

/** Keys of a record: any of `k` in common, unless its party or its date (`p`, `d`) say it is another one. */
export interface StoredKeys {
  k: string[];
  p?: string;
  d?: string;
}

/** `import_row_outcomes.record`. */
export interface StoredRecord {
  own?: StoredKeys;
  stock?: StoredKeys;
  /** Record of Vendix: the product or the customer; the product, its variant and its warehouse. */
  entity?: string;
  place?: string;
  /** The row leaves its quantity (`count`) or adds it to what there was (`delta`). */
  move?: 'count' | 'delta';
  /** What it left in Vendix, in the unit of the file. */
  left?: { inventory_units: string; inventory_value: string };
  /** Its figures by line; `null`, it could not be read. */
  said: Record<string, string | null>;
}

export interface RecordRow {
  id: string;
  run_id: number;
  /** The table of the previous system it comes from: the same one however many imports read it. */
  file: string;
  /** The part of that table it was read from, when Vendix shared it out by periods; the table itself without it. */
  part?: string;
  row_number: number;
  record: StoredRecord;
  /** Lines in which the row did not get to Vendix. */
  out: readonly string[];
}

/** Something the files say several times, by line: the last one is what counts. */
export interface RecordChain {
  line: string;
  /** What each file says of it, in the order they were loaded; `null`, it could not be read. */
  said: { file: string; amount: string | null }[];
}

export interface RepeatedRecords {
  /** Every record that is in several files, and one of each file that is only there. */
  chains: RecordChain[];
  /** Rows without result that another one solves: they are not missing. */
  solved: { id: string; line: string }[];
  /** Stock of Vendix a later count replaced, by line. */
  replaced: Record<string, string>;
  /** Lines with more than {@link MAX_REPEATED}: theirs were not looked for, and none of them may say «Cuadra». */
  over?: readonly ReconciliationBase[];
}

/** Repeated records read into memory for a report: the ones of a catalog of 30.000 rows exported twice. */
export const MAX_REPEATED = 60_000;

export const NO_REPEATED: RepeatedRecords = { chains: [], solved: [], replaced: {} };

interface Said {
  amount: Decimal | null;
  out: string[];
  loaded: boolean;
}

interface Occurrence {
  run: number;
  file: string;
  part: string;
  /** Its row: the same one when another import reads the same file. */
  row: string;
  keys: StoredKeys;
  entity?: string;
  stock: boolean;
  /** An entry of the books: its number and its date are not enough. */
  entry: boolean;
  /** Loaded twice, Vendix has both: a wallet, an opening entry. */
  adds: boolean;
  move?: 'count' | 'delta';
  left?: StoredRecord['left'];
  said: Map<string, Said>;
}

const ADDS: readonly ReconciliationBase[] = ['wallets', 'opening_debit', 'opening_credit'];
/** One row is one record; the rest may take several rows. */
const SINGLE: readonly ReconciliationBase[] = ['products', 'customers'];
const isStock = (line: string): boolean => baseOf(line).startsWith('inventory');

function occurrencesOf(rows: readonly RecordRow[], order: ReadonlyMap<number, number>): Occurrence[] {
  const found: Occurrence[] = [];
  /** The lines of a voucher, or of an invoice, are one record. */
  const together = new Map<string, Occurrence>();
  for (const { id, run_id, file, part = file, row_number, record, out } of rows) {
    const lines = Object.entries(record.said);
    for (const stock of [false, true]) {
      const own = lines.filter(([line]) => isStock(line) === stock);
      const keys = (stock ? record.stock : record.own) ?? { k: [] };
      if (own.length === 0) continue;
      const said = new Map(own.map(([line, amount]): [string, Said] => [line, { amount: amount === null ? null : new Prisma.Decimal(amount), out: out.includes(line) ? [id] : [], loaded: !out.includes(line) }]));
      const base = baseOf(own[0][0]);
      const run = order.get(run_id) ?? 0;
      const same = !stock && !SINGLE.includes(base) && keys.k.length > 0 ? JSON.stringify([run, file, part, keys]) : null;
      const known = same === null ? undefined : together.get(same);
      if (known) {
        for (const [line, more] of said) {
          const before = known.said.get(line);
          known.said.set(line, before ? { amount: before.amount && more.amount ? before.amount.add(more.amount) : null, out: [...before.out, ...more.out], loaded: before.loaded || more.loaded } : more);
        }
        continue;
      }
      const occurrence: Occurrence = {
        run, file, part, row: `${part}|${row_number}`, keys, stock, said,
        entry: base === 'journal_debit' || base === 'journal_credit',
        entity: stock ? record.place : record.entity,
        adds: stock || ADDS.includes(base),
        ...(stock ? { move: record.move, left: record.left } : {}),
      };
      if (same !== null) together.set(same, occurrence);
      found.push(occurrence);
    }
  }
  return found.sort((a, b) => a.run - b.run);
}

const isLoaded = (o: Occurrence): boolean => [...o.said.values()].some((said) => said.loaded);

/** Some figure of both is the same one. */
const agree = (a: Occurrence, b: Occurrence): boolean =>
  [...a.said].some(([line, { amount }]) => amount && !amount.isZero() && b.said.get(line)?.amount?.equals(amount));

/** `true`, the same; `null`, one of them does not say it. */
const same = (a?: string, b?: string): boolean | null => (a && b ? a === b : null);

/**
 * How sure it is that both are the same record; 0, they are not. What a row
 * that failed does not say may be the reason it failed; one that loaded says it.
 */
function likeness(a: Occurrence, b: Occurrence): number {
  if (a.row === b.row) return 4;
  if (a.entity && b.entity) return a.entity === b.entity ? 4 : 0;
  // As the load does (`repeatedOf`): two entries with the same number, day and another total are two.
  if (a.entry && !agree(a, b)) return 0;
  const party = same(a.keys.p, b.keys.p);
  const date = same(a.keys.d, b.keys.d);
  const silent = (field: 'p' | 'd'): boolean => a.stock || (!a.keys[field] && !b.keys[field]) || (!a.keys[field] && !isLoaded(a)) || (!b.keys[field] && !isLoaded(b));
  if (date === false || (date === null && !silent('d'))) return 0;
  if (party === true || (party === null && !a.keys.p && !b.keys.p)) return date === null && (a.keys.d || b.keys.d) ? 2 : 3;
  if (party === null) return silent('p') ? 2 : 0;
  // The document of the party was the mistake: the number, the date and the amount are the same.
  if (a.stock || isLoaded(a) === isLoaded(b) || !a.keys.d) return 0;
  return agree(a, b) ? 1 : 0;
}

/** Groups by key and party: thousands of third parties of one account share its key, and only one of them is each row. */
type Shelf = Map<string, Map<string, Set<Occurrence[]>>>;

/** The groups that may be of the same record ({@link likeness}), the surest ones first. */
function* candidates(by: Shelf, name: string, o: Occurrence): Generator<{ group: Occurrence[]; other: boolean }> {
  const parties = by.get(name);
  if (!parties) return;
  const own = o.keys.p ?? '';
  // Its row or its record of Vendix says who it is, whatever its party.
  const sure = name.includes('|row:') || name.includes('|entity:');
  for (const party of sure ? parties.keys() : new Set([own, ''])) for (const group of parties.get(party) ?? []) yield { group, other: false };
  // Without a party it may be of any; with another one, only when the date says it.
  if (sure || !(own === '' ? o.stock || !isLoaded(o) : !o.stock && o.keys.d)) return;
  for (const [party, groups] of parties) if (party !== own && party !== '') for (const group of groups) yield { group, other: true };
}

/** Occurrences of the same record, each one with at most one row of each file. */
function groupsOf(occurrences: readonly Occurrence[]): Occurrence[][] {
  const groups: Occurrence[][] = [];
  const by: Shelf = new Map();
  for (const o of occurrences) {
    const names = [`row:${o.row}`, ...(o.entity ? [`entity:${o.entity}`] : []), ...o.keys.k].map((name) => `${o.stock ? 'stock' : baseOf([...o.said.keys()][0]).split('_')[0]}|${name}`);
    let best: { group: Occurrence[]; how: number } | null = null;
    let doubt = false;
    const seen = new Set<Occurrence[]>();
    for (const name of names) {
      for (const { group, other } of candidates(by, name, o)) {
        // From here on none is surer: two already may be it.
        if (other && doubt) break;
        if (seen.has(group)) continue;
        seen.add(group);
        // Neither two rows of a file nor two of the parts it was shared out in are the same record.
        if (o.move !== 'delta' && group.some((one) => one.file === o.file && (one.run === o.run || one.part !== o.part))) continue;
        const how = Math.max(...group.map((one) => likeness(one, o)));
        if (how === 0) continue;
        if (!best || how > best.how) [best, doubt] = [{ group, how }, false];
        else if (how === best.how && how < 3) doubt = true;
      }
      if (best?.how === 4) break;
    }
    // Two may be it and nothing tells which one: nobody guesses.
    const group = best && !doubt ? best.group : [];
    if (group.length === 0) groups.push(group);
    group.push(o);
    for (const name of names) {
      const parties = by.get(name) ?? new Map<string, Set<Occurrence[]>>();
      by.set(name, parties);
      const party = o.keys.p ?? '';
      parties.set(party, (parties.get(party) ?? new Set<Occurrence[]>()).add(group));
    }
  }
  return groups;
}

/** What the occurrences of a record say of a line, each chain once, and what a later count replaced. */
function chainsOf(group: readonly Occurrence[], line: string): { chains: Occurrence[][]; replaced: Decimal } {
  let chains: Occurrence[][] = [];
  let replaced = new Prisma.Decimal(0);
  let left = new Prisma.Decimal(0);
  for (const o of group) {
    const said = o.said.get(line);
    if (!said) continue;
    const mine = new Prisma.Decimal((line === 'inventory_units' || line === 'inventory_value' ? o.left?.[line] : undefined) ?? 0);
    if (o.stock && o.move === 'count' && said.loaded) {
      // It leaves what it says, whatever there was.
      chains = [[...chains.flat(), o]];
      replaced = replaced.add(left);
      left = mine;
      continue;
    }
    left = left.add(mine);
    const last = chains.at(-1);
    if (!last || o.move === 'delta' || (o.adds && said.loaded && last.some((other) => other.said.get(line)!.loaded))) chains.push([o]);
    else last.push(o);
  }
  return { chains, replaced };
}

/** `runs`: the imports in the order they were loaded. */
export function repeatedRecords(rows: readonly RecordRow[], runs: readonly number[]): RepeatedRecords {
  const chains: RecordChain[] = [];
  const solved: RepeatedRecords['solved'] = [];
  const replaced = new Map<string, Decimal>();
  /** Of the ones that are only once it matters that there are some, not how many. */
  const once = new Set<string>();
  for (const group of groupsOf(occurrencesOf(rows, new Map(runs.map((id, i) => [id, i]))))) {
    for (const line of new Set(group.flatMap((o) => [...o.said.keys()]))) {
      const found = chainsOf(group, line);
      if (!found.replaced.isZero()) replaced.set(line, (replaced.get(line) ?? new Prisma.Decimal(0)).add(found.replaced));
      for (const chain of found.chains) {
        const last = chain.at(-1)!;
        const loaded = chain.some((o) => o.said.get(line)!.loaded);
        for (const o of chain) if (chain.length > 1 && (loaded || o !== last)) solved.push(...o.said.get(line)!.out.map((id) => ({ id, line })));
        // Of each file, its last word: the last one of all goes at the end.
        const said = new Map<string, string | null>();
        for (const o of chain) {
          said.delete(o.file);
          said.set(o.file, o.said.get(line)!.amount?.toFixed() ?? null);
        }
        if (said.size === 1) {
          const [file] = said.keys();
          if (once.has(`${line}|${file}`)) continue;
          once.add(`${line}|${file}`);
        }
        chains.push({ line, said: [...said].map(([file, amount]) => ({ file, amount })) });
      }
    }
  }
  return { chains, solved, replaced: Object.fromEntries([...replaced].map(([line, amount]) => [line, amount.toFixed()])) };
}
