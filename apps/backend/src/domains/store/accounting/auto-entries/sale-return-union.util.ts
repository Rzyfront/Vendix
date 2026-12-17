import { proportional } from '../../tables/utils/split-allocation.util';

/** Share of a return document on one product (gross, in cents). */
export interface ReturnDocumentLine {
  /** `null` = not a product line (shipping, adjustments). */
  product_id: number | null;
  product_variant_id: number | null;
  cents: bigint;
}

/** A credit note or a refund, seen as «value of the sale taken back». */
export interface ReturnDocument {
  id: number;
  cents: bigint;
  /** Credit notes only: the refund this note documents (`invoices.refund_id`). */
  refund_id?: number | null;
  /** Empty = the document does not say which products came back. */
  lines: readonly ReturnDocumentLine[];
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

/**
 * Value taken back from a sale by its credit notes and refunds, counting once
 * a return that has both documents: Σ notes + Σ refunds − what they share.
 *
 *  1. A note linked to a refund shares value with that refund only.
 *  2. Without a link, they share what both take back of the same product (the
 *     criterion `RefundCoverageService` uses for notes issued by hand).
 *  3. A document without lines (cancellation refund, return order) does not
 *     say what came back: it is taken as the same return, up to its value, so
 *     that a sale is never reversed twice.
 */
export function returnedUnionCents(
  notes: readonly ReturnDocument[],
  refunds: readonly ReturnDocument[],
): bigint {
  const total = sum(notes.map((d) => d.cents)) + sum(refunds.map((d) => d.cents));
  const by_id = new Map(refunds.map((refund) => [refund.id, refund]));
  const linked_refunds = new Set<number>();
  let shared = 0n;
  const free_notes: ReturnDocument[] = [];
  for (const note of notes) {
    if (note.refund_id == null) {
      free_notes.push(note);
      continue;
    }
    const refund = by_id.get(note.refund_id);
    if (!refund || linked_refunds.has(refund.id)) continue;
    linked_refunds.add(refund.id);
    shared += min(note.cents, refund.cents);
  }
  const free_refunds = refunds.filter((refund) => !linked_refunds.has(refund.id));

  const keyOf = productKeyResolver([...free_notes, ...free_refunds]);
  const open = (docs: readonly ReturnDocument[]) =>
    [...docs]
      .sort((a, b) => a.id - b.id)
      .map((doc) => ({ left: doc.cents, lines: linesByProduct(doc, keyOf) }));
  const open_notes = open(free_notes);
  const open_refunds = open(free_refunds);

  for (const refund of open_refunds) {
    for (const note of open_notes) {
      if (!refund.lines.size || !note.lines.size) continue;
      let common = 0n;
      for (const [key, cents] of refund.lines) {
        const take = min(cents, note.lines.get(key) ?? 0n);
        if (take <= 0n) continue;
        refund.lines.set(key, cents - take);
        note.lines.set(key, note.lines.get(key)! - take);
        common += take;
      }
      refund.left -= common;
      note.left -= common;
      shared += common;
    }
  }
  for (const refund of open_refunds) {
    for (const note of open_notes) {
      if (refund.lines.size && note.lines.size) continue;
      const common = min(refund.left, note.left);
      refund.left -= common;
      note.left -= common;
      shared += common;
    }
  }
  return total - shared;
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
    if (line.product_id == null) return 'other';
    const variant = whole_product.has(line.product_id) ? '' : line.product_variant_id;
    return `${line.product_id}:${variant}`;
  };
}

/** Cents per product, scaled so they always add up to the document value. */
function linesByProduct(
  doc: ReturnDocument,
  keyOf: (line: ReturnDocumentLine) => string,
): Map<string, bigint> {
  const result = new Map<string, bigint>();
  const lines = doc.lines.filter((line) => line.cents > 0n);
  if (!lines.length) return result;
  const cents = proportional(doc.cents, lines.map((line) => line.cents));
  lines.forEach((line, index) => {
    const key = keyOf(line);
    result.set(key, (result.get(key) ?? 0n) + cents[index]);
  });
  return result;
}
