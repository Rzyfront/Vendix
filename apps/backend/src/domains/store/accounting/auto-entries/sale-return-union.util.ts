import { proportional } from '../../tables/utils/split-allocation.util';

/**
 * What a value is made of, in cents: `base` (products), `shipping` (net) and
 * one `tax:<type>` per tax. Empty = unknown.
 */
export type ValueComponents = Map<string, bigint>;

/** Share of a return document on one product (gross, in cents). */
export interface ReturnDocumentLine {
  /** `null` = not a catalog product: see `key`. */
  product_id: number | null;
  product_variant_id: number | null;
  /** Identity of a line without product; empty = nobody knows what it is. */
  key?: string | null;
  /** Units that came back; `undefined` = the document does not say. */
  units?: number;
  /**
   * Set by `separateReturns`: another return than the refunds nobody was asked
   * about. It only shares value with those the person said the note includes.
   */
  separate?: boolean;
  /**
   * Refunds only (QUI-1383): how many of `units` had come back with a delivery
   * route; the customer had the rest. `undefined` = nobody said it.
   */
  route_units?: number;
  /** Notes of a route return only: value of one unit. */
  unit_cents?: number;
  /**
   * Hand-made notes only: these units came back with a delivery route
   * (`dispatch_return_manual_notes`). The rest of the product is another line.
   */
  by_route?: boolean;
  cents: bigint;
  components?: ValueComponents;
}

/** A credit note or a refund, seen as «value of the sale taken back». */
export interface ReturnDocument {
  id: number;
  cents: bigint;
  /** Credit notes only: the refund this note documents (`invoices.refund_id`). */
  refund_id?: number | null;
  /**
   * Hand-made credit notes only (QUI-1370): what the person said about each
   * refund the sale already had. `true` = the note includes it, `false` = it is
   * another return. A refund that is not here was never asked about.
   */
  refund_answers?: ReadonlyMap<number, boolean>;
  /** Credit notes only: it documents what came back with a delivery route. */
  is_route_return?: boolean;
  /**
   * Refunds only (QUI-1397): money given back without products, and somebody chose
   * what happens to the order. It is never what came back with a route.
   */
  is_money_only?: boolean;
  /** Empty = the document does not say which products came back. */
  lines: readonly ReturnDocumentLine[];
  /** Only read when the document has no lines. */
  components?: ValueComponents;
}

/** Rounding differences between two documents of the same return. */
export const RETURN_ROUNDING_CENTS = 5n;

export const toCents = (value: unknown): bigint =>
  BigInt(Math.round(Number(value ?? 0) * 100));

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const sum = (values: Iterable<bigint>) => {
  let total = 0n;
  for (const value of values) total += value;
  return total;
};

/** Same proportions, adding up to `total` exactly. */
function scaleComponents(components: ValueComponents, total: bigint): ValueComponents {
  const entries = [...components].filter(([, cents]) => cents > 0n);
  if (!entries.length || total <= 0n) return new Map();
  const scaled = proportional(total, entries.map(([, cents]) => cents));
  return new Map(entries.map(([key], index) => [key, scaled[index]]));
}

export function addComponents(target: ValueComponents, source: ValueComponents): void {
  for (const [key, cents] of source) target.set(key, (target.get(key) ?? 0n) + cents);
}

/** Value of a document (or of one of its products) not shared yet. */
interface Pool {
  cents: bigint;
  components: ValueComponents;
  /** See `ReturnDocumentLine.separate`. */
  separate?: boolean;
  /** Its refund lines say how many units came back with the route. */
  told_route?: boolean;
}

function drain(pool: Pool, cents: bigint, taken: ValueComponents): void {
  pool.cents -= cents;
  const left = new Map(
    [...pool.components].map(([key, value]) => [key, value - (taken.get(key) ?? 0n)]),
  );
  pool.components = scaleComponents(left, pool.cents);
}

/**
 * Takes the same value out of two documents. The one that runs out says what
 * the value is made of: all it had left is shared.
 */
function share(a: Pool, b: Pool, shared: Pool, limit = a.cents): bigint {
  const cents = min(limit, min(a.cents, b.cents));
  if (cents <= 0n) return 0n;
  const source = [a.cents === cents ? a : b, a, b].find((pool) => pool.components.size);
  const taken = scaleComponents(source?.components ?? new Map(), cents);
  drain(a, cents, taken);
  drain(b, cents, taken);
  shared.cents += cents;
  addComponents(shared.components, taken);
  return cents;
}

/**
 * A hand-made note may mix what came back with a route and something else: two
 * returns in one document. A refund the person answered about is never of those
 * units: they were linked without it (`planManualNote`).
 */
function splitRouteUnits(notes: readonly ReturnDocument[]): ReturnDocument[] {
  return notes.flatMap((note) => {
    if (!note.lines.some((line) => line.by_route)) return [note];
    const cents = proportional(note.cents, note.lines.map((line) => line.cents));
    const part = (by_route: boolean): ReturnDocument => {
      const own = note.lines.flatMap((line, index) =>
        !!line.by_route === by_route ? [{ ...line, cents: cents[index] }] : [],
      );
      return { ...note, cents: sum(own.map((line) => line.cents)), lines: own };
    };
    const rest = part(false);
    return [
      {
        ...part(true),
        is_route_return: true,
        refund_answers: new Map([...(note.refund_answers ?? [])].map(([id]) => [id, false])),
      },
      ...(rest.lines.length ? [rest] : []),
    ];
  });
}

interface OpenDocument {
  rest: Pool;
  lines: Map<string, Pool>;
}

/** What is left of a document once its products were compared. */
function remainder(doc: OpenDocument): Pool {
  if (!doc.lines.size) return doc.rest;
  const rest: Pool = { cents: 0n, components: new Map() };
  for (const line of doc.lines.values()) {
    rest.cents += line.cents;
    addComponents(rest.components, line.components);
  }
  return rest;
}

function shareProducts(
  a: OpenDocument,
  b: OpenDocument,
  shared: Pool,
  told = true,
  is_route_note = false,
): void {
  for (const [key, line] of a.lines) {
    const other = b.lines.get(key);
    if (!other || (!told && (line.separate || other.separate))) continue;
    // What came back with the route was already shared: the rest is another return.
    if (!told && is_route_note && line.told_route) continue;
    share(line, other, shared);
  }
}

/**
 * QUI-1383 — the note of a route return and the units of a refund that had come
 * back with that route are the same return, also when the refund brings others
 * the customer had. Shares that value and returns the documents without it.
 */
function shareRouteReturns(
  notes: readonly ReturnDocument[],
  refunds: readonly ReturnDocument[],
  shared: Pool,
): { notes: readonly ReturnDocument[]; refunds: readonly ReturnDocument[] } {
  const by_route = (note: ReturnDocument) => !!note.is_route_return && note.refund_id == null;
  if (
    !notes.some(by_route) ||
    !refunds.some((refund) => refund.lines.some((line) => line.route_units !== undefined))
  ) {
    return { notes, refunds };
  }
  const keyOf = productKeyResolver([...notes, ...refunds]);
  const open = (doc: ReturnDocument) => {
    const lines = doc.lines.filter((line) => line.cents > 0n);
    const cents = proportional(doc.cents, lines.map((line) => line.cents));
    return {
      doc,
      lines: lines.map((line, index) => ({
        line,
        pool: {
          cents: cents[index],
          components: scaleComponents(line.components ?? new Map(), cents[index]),
        } as Pool,
        /** Value of its route units not shared yet; known with the first note. */
        route_left: undefined as bigint | undefined,
      })),
    };
  };
  const byId = (a: ReturnDocument, b: ReturnDocument) => a.id - b.id;
  const open_notes = [...notes].sort(byId).map(open);
  const open_refunds = [...refunds].sort(byId).map(open);
  for (const refund of open_refunds) {
    for (const target of refund.lines) {
      const { units, route_units } = target.line;
      if (units === undefined || route_units === undefined) continue;
      for (const note of open_notes) {
        if (!by_route(note.doc) || note.doc.refund_answers?.get(refund.doc.id) === false) continue;
        for (const source of note.lines) {
          if (keyOf(source.line) !== keyOf(target.line)) continue;
          if (target.route_left === undefined) {
            // The debt the note lowered is not given back, so the route units may be
            // worth less in the refund: the ones the customer had keep their price.
            const kept = Math.round((units - route_units) * (source.line.unit_cents ?? 0));
            const value = target.pool.cents - BigInt(kept);
            target.route_left = route_units > 0 && value > 0n ? value : 0n;
          }
          target.route_left -= share(target.pool, source.pool, shared, target.route_left);
        }
      }
    }
  }
  const close = ({ doc, lines }: ReturnType<typeof open>): ReturnDocument =>
    lines.length
      ? {
          ...doc,
          cents: sum(lines.map(({ pool }) => pool.cents)),
          lines: lines.map(({ line, pool }) => ({
            ...line,
            cents: pool.cents,
            components: pool.components,
          })),
        }
      : doc;
  return { notes: open_notes.map(close), refunds: open_refunds.map(close) };
}

/**
 * Value that the credit notes and the refunds of a sale both take back:
 *
 *  0. The note of a route return shares what its refunds say came back with the
 *     route, and nothing else of them (QUI-1383). So does the part of a
 *     hand-made note that carries units of a route return.
 *  1. A note linked to a refund shares value with that refund only.
 *  2. A hand-made note shares the products it has in common with the refunds
 *     the person said it includes, and nothing with those said to be another
 *     return (QUI-1370).
 *  3. Without a link nor an answer, they share what both take back of the same
 *     product (the criterion `RefundCoverageService` uses for notes issued by
 *     hand), unless `separateReturns` told them apart; see
 *     `lineIdentityResolver` for the lines that have no product.
 *  4. A document without lines (cancellation refund, return order) does not
 *     say what came back: it is taken as the same return, up to its value, so
 *     that a sale is never reversed twice. Except `is_money_only` against the
 *     note of a route return, unless the person said it includes that refund.
 */
export function sharedReturnValue(
  all_notes: readonly ReturnDocument[],
  all_refunds: readonly ReturnDocument[],
): Pool {
  const shared: Pool = { cents: 0n, components: new Map() };
  const { notes, refunds } = shareRouteReturns(
    splitRouteUnits(all_notes),
    all_refunds,
    shared,
  );
  const open = (doc: ReturnDocument, keyOf: (line: ReturnDocumentLine) => string) => ({
    rest: {
      cents: doc.cents,
      components: scaleComponents(doc.components ?? new Map(), doc.cents),
    },
    lines: linesByProduct(doc, keyOf),
  });
  const by_id = new Map(refunds.map((refund) => [refund.id, refund]));
  const linked_refunds = new Set<number>();
  const free_notes: ReturnDocument[] = [];
  for (const note of notes) {
    if (note.refund_id == null) {
      free_notes.push(note);
      continue;
    }
    const refund = by_id.get(note.refund_id);
    if (!refund || linked_refunds.has(refund.id)) continue;
    linked_refunds.add(refund.id);
    const keyOf = productKeyResolver([note, refund]);
    const pair = [open(note, keyOf), open(refund, keyOf)] as const;
    shareProducts(pair[0], pair[1], shared);
    share(remainder(pair[0]), remainder(pair[1]), shared);
  }
  const free_refunds = refunds.filter((refund) => !linked_refunds.has(refund.id));

  const keyOf = productKeyResolver([...free_notes, ...free_refunds]);
  const openAll = (docs: readonly ReturnDocument[]) =>
    [...docs]
      .sort((a, b) => a.id - b.id)
      .map((doc) => ({
        id: doc.id,
        answers: doc.refund_answers,
        money_only: !!doc.is_money_only,
        by_route: !!doc.is_route_return,
        open: open(doc, keyOf),
      }));
  const open_notes = openAll(free_notes);
  const open_refunds = openAll(free_refunds);
  // What the person said goes first; then what nobody was asked about.
  const pairs = [true, undefined].flatMap((answer) =>
    open_refunds.flatMap((refund) =>
      open_notes
        .filter(
          (note) =>
            note.answers?.get(refund.id) === answer &&
            (answer || !(refund.money_only && note.by_route)),
        )
        .map((note) => ({ refund, note, told: answer === true })),
    ),
  );
  for (const { refund, note, told } of pairs) {
    shareProducts(refund.open, note.open, shared, told, note.by_route);
  }
  const rests = new Map(
    [...open_notes, ...open_refunds].map((doc) => [doc, remainder(doc.open)]),
  );
  for (const { refund, note } of pairs) {
    if (refund.open.lines.size && note.open.lines.size) continue;
    share(rests.get(refund)!, rests.get(note)!, shared);
  }
  return shared;
}

/**
 * Value taken back from a sale by its credit notes and refunds, counting once
 * a return that has both documents: Σ notes + Σ refunds − what they share.
 */
export function returnedUnionCents(
  notes: readonly ReturnDocument[],
  refunds: readonly ReturnDocument[],
): bigint {
  return (
    sum(notes.map((d) => d.cents)) +
    sum(refunds.map((d) => d.cents)) -
    sharedReturnValue(notes, refunds).cents
  );
}

/**
 * Splits among the sale lines of a document the `own_cents` it still has to
 * reverse. Each component gives up what another document already took back
 * (`shared`), and no tax goes over what is left of it in the ledger (`left`;
 * `base` there is all the income, shipping included). The document that
 * completes the sale closes every tax at zero.
 */
export function splitOwnCents(params: {
  own_cents: bigint;
  lines: readonly { component: string; cents: bigint }[];
  shared: ValueComponents;
  left: ValueComponents;
}): bigint[] {
  const { own_cents, lines, shared, left } = params;
  const total: ValueComponents = new Map();
  for (const line of lines) addComponents(total, new Map([[line.component, line.cents]]));
  // Products first: they absorb the cents of rounding.
  const keys = [...total.keys()].sort(
    (a, b) => Number(b === 'base') - Number(a === 'base'),
  );
  const clamp = (value: bigint, cap: bigint) => (value < 0n ? 0n : min(value, cap));
  const sharedOf = (key: string) => {
    const own = shared.get(key) ?? 0n;
    // A note books shipping together with the products.
    if (key === 'base' && !total.has('shipping')) return own + (shared.get('shipping') ?? 0n);
    if (key === 'shipping' && !total.has('base')) return own + (shared.get('base') ?? 0n);
    return own;
  };
  const completes = own_cents === sum(left.values());
  const caps = keys.map((key) =>
    key.startsWith('tax:') ? clamp(left.get(key) ?? 0n, total.get(key)!) : total.get(key)!,
  );
  const result = keys.map((key, index) =>
    completes && key.startsWith('tax:')
      ? caps[index]
      : clamp(total.get(key)! - sharedOf(key), caps[index]),
  );

  const move = (cents: bigint, room: bigint[], sign: bigint) => {
    const available = sum(room);
    let pending = min(cents, available);
    if (pending <= 0n) return;
    if (pending <= RETURN_ROUNDING_CENTS) {
      for (let i = 0; i < keys.length && pending > 0n; i += 1) {
        const step = min(pending, room[i]);
        result[i] += sign * step;
        pending -= step;
      }
      return;
    }
    proportional(pending, room).forEach((step, i) => (result[i] += sign * step));
  };
  const excess = sum(result) - own_cents;
  if (excess > 0n && completes) {
    // Taxes are already exact: the excess is income.
    move(excess, result.map((v, i) => (keys[i].startsWith('tax:') ? 0n : v)), -1n);
  }
  move(sum(result) - own_cents, [...result], -1n);
  move(own_cents - sum(result), caps.map((cap, i) => cap - result[i]), 1n);
  // The entry has to balance even if the ledger left no room.
  move(own_cents - sum(result), keys.map((key, i) => total.get(key)! - result[i]), 1n);

  const cents = lines.map(() => 0n);
  keys.forEach((key, index) => {
    const at = lines.flatMap((line, i) => (line.component === key ? [i] : []));
    proportional(result[index], at.map((i) => lines[i].cents)).forEach(
      (value, i) => (cents[at[i]] = value),
    );
  });
  return cents;
}

/**
 * Product + variant; the whole product when some line of it lost its variant
 * (a hand-made note may not carry it).
 */
function productKeyResolver(docs: readonly ReturnDocument[]) {
  const whole_product = new Set(
    docs
      .flatMap((doc) => doc.lines)
      .filter((line) => line.product_id != null && line.product_variant_id == null)
      .map((line) => line.product_id),
  );
  return (line: ReturnDocumentLine): string => {
    if (line.product_id == null) return line.key ?? 'unknown';
    const variant = whole_product.has(line.product_id) ? '' : line.product_variant_id;
    return `${line.product_id}:${variant}`;
  };
}

const UNITS_TOLERANCE = 1e-6;

/** Some of these amounts add up to `target` exactly (up to 12 of them). */
function addsUp(target: number, values: readonly number[], tolerance: number): boolean {
  const reach = (index: number, left: number): boolean =>
    Math.abs(left) <= tolerance ||
    (index < values.length &&
      (reach(index + 1, left - values[index]) || reach(index + 1, left)));
  return target > tolerance && values.length <= 12 && reach(0, target);
}

/**
 * QUI-1342 — an unlinked credit note that takes back MORE units of a product
 * than its refunds returned, and does not add up to any of them, documents
 * another return: both are subtracted. One with the same units or value, or
 * with fewer (it may document a part), is still taken as the same return, so
 * that a sale is never reversed twice. `sold`: units billed per product; if the
 * two would go over them, they cannot be different returns either.
 *
 * QUI-1370 — what the person said about a refund is not guessed again: only the
 * refunds nobody asked about (made after the note) are compared, with what the
 * note has left once the refunds it includes are taken out.
 *
 * QUI-1383 — the units a hand-made note carries of a route return are not
 * guessed either: they are left out, here and in the refunds of those units.
 */
export function separateReturns<Note extends ReturnDocument>(
  notes: readonly Note[],
  refunds: readonly ReturnDocument[],
  sold: readonly ReturnDocumentLine[],
): Note[] {
  const linked = new Set(notes.map((note) => note.refund_id).filter((id) => id != null));
  const free_refunds = refunds.filter((refund) => !linked.has(refund.id));
  const keyOf = productKeyResolver([
    ...notes,
    ...refunds,
    { id: 0, cents: 0n, lines: sold },
  ]);
  /** Units and value of one product in a document; `null` = not told. */
  const amounts = (lines: readonly ReturnDocumentLine[], key: string) => {
    const own = lines.filter((line) => line.cents > 0n && keyOf(line) === key);
    return own.length && own.every((line) => line.units !== undefined)
      ? {
          units: own.reduce((total, line) => total + line.units!, 0),
          cents: Number(sum(own.map((line) => line.cents))),
        }
      : null;
  };
  const total = (rows: readonly { units: number }[]) =>
    rows.reduce((acc, row) => acc + row.units, 0);
  /** Units already told apart, per product. */
  const separated = new Map<string, number>();
  /** What is left of each included refund: two notes may share one. */
  const included_left = new Map<string, { units: number; cents: number }>();

  return notes.map((note) => {
    if (note.refund_id != null) return note;
    const distinct = new Set<string>();
    for (const key of new Set(note.lines.filter((line) => line.cents > 0n).map(keyOf))) {
      const own = amounts(note.lines.filter((line) => !line.by_route), key);
      const by_route = amounts(note.lines.filter((line) => line.by_route), key)?.units ?? 0;
      let route_left = by_route;
      /** The refund without the route units this note carries. */
      const withoutRoute = (refund: ReturnDocument) => {
        const all = amounts(refund.lines, key);
        if (!all || route_left <= 0 || note.refund_answers?.has(refund.id)) return all;
        const told = refund.lines
          .filter((line) => line.cents > 0n && keyOf(line) === key)
          .reduce((acc, line) => acc + (line.route_units ?? line.units ?? 0), 0);
        const units = Math.min(told, route_left, all.units);
        route_left -= units;
        return { units: all.units - units, cents: all.cents * (1 - units / all.units) };
      };
      const billed = amounts(sold, key);
      const same_product = free_refunds.filter((refund) =>
        // A refund without lines does not say what came back.
        !refund.lines.length || refund.lines.some((line) => line.cents > 0n && keyOf(line) === key),
      );
      const returned = same_product.map((refund) => ({
        id: refund.id,
        answer: note.refund_answers?.get(refund.id),
        amounts: withoutRoute(refund),
      }));
      const known = returned.flatMap((row) => (row.amounts ? [row.amounts] : []));
      if (!own || !billed || known.length < returned.length) continue;
      const rest = { ...own };
      for (const row of returned) {
        if (row.answer !== true) continue;
        const id = `${row.id}|${key}`;
        const left = included_left.get(id) ?? row.amounts!;
        const units = Math.min(rest.units, left.units);
        const cents = Math.min(rest.cents, left.cents);
        rest.units -= units;
        rest.cents -= cents;
        included_left.set(id, { units: left.units - units, cents: left.cents - cents });
      }
      const unasked = returned.flatMap((row) =>
        row.answer === undefined ? [row.amounts!] : [],
      );
      if (!unasked.length) continue;
      if (
        rest.units <= total(unasked) + UNITS_TOLERANCE ||
        addsUp(rest.units, unasked.map((row) => row.units), UNITS_TOLERANCE) ||
        addsUp(rest.cents, unasked.map((row) => row.cents), Number(RETURN_ROUNDING_CENTS))
      ) {
        continue;
      }
      const documented = notes
        .filter((other) => other.refund_id != null)
        .flatMap((other) => amounts(other.lines, key) ?? []);
      const units = rest.units + (separated.get(key) ?? 0);
      if (units + by_route + total(known) + total(documented) > billed.units + UNITS_TOLERANCE) continue;
      separated.set(key, units);
      distinct.add(key);
    }
    if (!distinct.size) return note;
    return {
      ...note,
      lines: note.lines.map((line) =>
        !line.by_route && distinct.has(keyOf(line)) ? { ...line, separate: true } : line,
      ),
    };
  });
}

export interface SoldLine {
  id: number;
  product_id: number | null;
  product_variant_id: number | null;
  product_name?: string | null;
}

/** Line of an invoice or of a credit note (a note copies its invoice line). */
export interface BilledLine {
  product_id: number | null;
  product_variant_id: number | null;
  description?: string | null;
  financial_source_line?: {
    source_order_item_id: number | null;
    kind: string;
  } | null;
}

export type LineIdentity = Pick<
  ReturnDocumentLine,
  'product_id' | 'product_variant_id' | 'key'
>;

export const SHIPPING_LINE: LineIdentity = {
  product_id: null,
  product_variant_id: null,
  key: 'shipping',
};
const UNKNOWN_LINE: LineIdentity = {
  product_id: null,
  product_variant_id: null,
  key: null,
};
/** Text `createFromOrder` gives to the shipping line. */
const SHIPPING_NAME = /^env[ií]o$/i;

/**
 * Tells which line of the order a billed line and a refunded line are, so both
 * can be compared: its product (its own, or the one of the order line it comes
 * from), else the custom item, else shipping. Only a line without product nor
 * origin goes by its name, as in `order-refunded-lines.util`.
 *
 * What cannot be told apart is taken as the same return, so that a sale is
 * never reversed twice: custom items with the same name, and a line whose text
 * matches nothing in the order against a refunded line that no document bills.
 */
export function lineIdentityResolver(
  sold: readonly SoldLine[],
  billed: readonly BilledLine[],
) {
  const by_id = new Map(sold.map((line) => [line.id, line]));
  const nameOf = (value: string | null | undefined) => (value ?? '').trim();
  const soldAs = (line: BilledLine) => {
    const name = nameOf(line.description);
    return name ? sold.filter((row) => nameOf(row.product_name) === name) : [];
  };
  const goesByName = (line: BilledLine) =>
    line.product_id == null && !line.financial_source_line;

  // Custom items that only their name identifies, and it is not unique.
  const merged = new Map<number, string>();
  for (const line of billed.filter(goesByName)) {
    const items = soldAs(line).filter((row) => row.product_id == null);
    const name = nameOf(line.description);
    const is_shipping = SHIPPING_NAME.test(name);
    if (items.length < 2 && !is_shipping) continue;
    for (const item of items) merged.set(item.id, is_shipping ? 'shipping' : `name:${name}`);
  }
  const ofSold = (line: SoldLine): LineIdentity => ({
    product_id: line.product_id,
    product_variant_id: line.product_variant_id,
    key: line.product_id == null ? merged.get(line.id) ?? `item:${line.id}` : null,
  });

  const ofBilled = (line: BilledLine): LineIdentity => {
    if (line.product_id != null) {
      return { product_id: line.product_id, product_variant_id: line.product_variant_id };
    }
    const origin = line.financial_source_line;
    if (origin?.kind === 'shipping') return SHIPPING_LINE;
    if (origin) {
      const item = by_id.get(origin.source_order_item_id ?? 0);
      return item ? ofSold(item) : UNKNOWN_LINE;
    }
    const items = soldAs(line);
    const custom = items.find((row) => row.product_id == null);
    if (custom) return ofSold(custom);
    if (SHIPPING_NAME.test(nameOf(line.description))) return SHIPPING_LINE;
    const products = new Set(items.map((row) => `${row.product_id}:${row.product_variant_id}`));
    return products.size === 1 ? ofSold(items[0]) : UNKNOWN_LINE;
  };

  const tokenOf = (line: LineIdentity) =>
    line.product_id != null ? `product:${line.product_id}` : line.key ?? null;
  const billed_tokens = new Set(billed.map((line) => tokenOf(ofBilled(line))));
  /** A refunded line that no document bills may be one nobody can identify. */
  const ofRefunded = (line: LineIdentity): LineIdentity =>
    billed_tokens.has(null) && !billed_tokens.has(tokenOf(line)) ? UNKNOWN_LINE : line;
  return {
    ofBilled,
    ofRefundedItem: (line: SoldLine) => ofRefunded(ofSold(line)),
    refunded_shipping: ofRefunded(SHIPPING_LINE),
    /** Does one of these billed lines bill one of these refunded ones? */
    bills: (lines: readonly BilledLine[], refunded: readonly LineIdentity[]) => {
      const tokens = new Set(refunded.map(tokenOf));
      return lines.some((line) => tokens.has(tokenOf(ofBilled(line))));
    },
  };
}

/** Value per product, scaled so it always adds up to the document value. */
function linesByProduct(
  doc: ReturnDocument,
  keyOf: (line: ReturnDocumentLine) => string,
): Map<string, Pool> {
  const result = new Map<string, Pool>();
  const lines = doc.lines.filter((line) => line.cents > 0n);
  if (!lines.length) return result;
  const cents = proportional(doc.cents, lines.map((line) => line.cents));
  lines.forEach((line, index) => {
    const key = keyOf(line);
    const pool: Pool = result.get(key) ?? { cents: 0n, components: new Map() };
    pool.cents += cents[index];
    if (line.separate) pool.separate = true;
    if (line.route_units !== undefined) pool.told_route = true;
    addComponents(
      pool.components,
      scaleComponents(line.components ?? new Map(), cents[index]),
    );
    result.set(key, pool);
  });
  return result;
}
