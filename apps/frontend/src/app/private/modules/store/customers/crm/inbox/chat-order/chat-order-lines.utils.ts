import type { PriceTier } from '../../../../price-tiers/interfaces';
import type { ChatOrderCandidate, ChatOrderDraftLine, ChatOrderMatchStatus } from './chat-order.interface';

/** Weight or measure typed by the person for a product sold that way. */
export interface ChatOrderMeasure {
  /** «300 g», as it was typed. */
  label: string;
  /** Fields of `AddToCartRequest`, `quantity` included. */
  request: Record<string, unknown> & { quantity: number };
}

/** What the messages asked for in a line, as it was read. */
export type ChatOrderReading = Pick<
  ChatOrderDraftLine,
  'product_text' | 'variant_text' | 'additions' | 'quantity' | 'note'
>;

export type ChatOrderField = 'product' | 'quantity' | 'note' | 'options';

/** One line of the order on screen: what was read plus what the person changed. */
export interface ChatOrderLine {
  key: string;
  /** Added by hand: a new reading never touches it. */
  manual: boolean;
  phrase: string | null;
  /** Internal note that explained the product: only to show where it comes from. */
  internal_note: string | null;
  message_id: number | null;
  product_text: string;
  variant_text: string | null;
  additions: string[];
  status: ChatOrderMatchStatus;
  candidates: ChatOrderCandidate[];
  product_id: number | null;
  variant_id: number | null;
  option_ids: number[];
  option_notes: Array<{ option_id: number; note: string }>;
  /** Asked for, not taken and not answered by the add-ons the person chose. */
  pending_additions: string[];
  quantity: number;
  /** What was read or typed; see `lineNote` for the one that is saved. */
  note: string;
  measure: ChatOrderMeasure | null;
  /** Price tier of the customer the person applied; it survives a new reading. */
  price_tier: PriceTier | null;
  touched: ChatOrderField[];
  /** The last reading; `null` in a line added by hand. */
  read: ChatOrderReading | null;
  /**
   * The reading the line already answers to. What `read` says different is new
   * and was not applied, because the person had changed it: see `unappliedRequests`.
   */
  settled: ChatOrderReading | null;
  /**
   * The last reading no longer asks for it, but the person had changed it:
   * `ask` until they say if it stays, `keep` once they do.
   */
  dropped: 'ask' | 'keep' | null;
}

const norm = (text: string | null | undefined): string =>
  (text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** Under this match the options are shown, but the person chooses. */
const MIN_CHOSEN_SCORE = 65;

/** The best candidate comes chosen when it looks enough like what was asked. */
export function lineFromDraft(draft: ChatOrderDraftLine): ChatOrderLine {
  const [first] = draft.candidates;
  const best = first && first.score >= MIN_CHOSEN_SCORE ? first : undefined;
  const read: ChatOrderReading = {
    product_text: draft.product_text,
    variant_text: draft.variant_text,
    additions: draft.additions,
    quantity: Math.max(1, draft.quantity || 1),
    note: draft.note,
  };
  return {
    key: draft.key,
    manual: false,
    phrase: draft.phrase,
    internal_note: draft.internal_note ?? null,
    message_id: draft.message_id,
    product_text: draft.product_text,
    variant_text: draft.variant_text,
    additions: draft.additions,
    status: draft.status,
    candidates: draft.candidates,
    product_id: best?.product_id ?? null,
    variant_id: best?.variant_id ?? null,
    option_ids: best?.option_ids ?? [],
    option_notes: [],
    pending_additions: [],
    quantity: read.quantity,
    note: draft.note ?? '',
    measure: null,
    price_tier: null,
    touched: [],
    read,
    settled: read,
    dropped: null,
  };
}

/** Empty line added by hand: the person looks for its product. */
export function manualLine(key: string): ChatOrderLine {
  return {
    key,
    manual: true,
    phrase: null,
    internal_note: null,
    message_id: null,
    product_text: '',
    variant_text: null,
    additions: [],
    status: 'sure',
    candidates: [],
    product_id: null,
    variant_id: null,
    option_ids: [],
    option_notes: [],
    pending_additions: [],
    quantity: 1,
    note: '',
    measure: null,
    price_tier: null,
    touched: [],
    read: null,
    settled: null,
    dropped: null,
  };
}

export const touch = (line: ChatOrderLine, ...fields: ChatOrderField[]): ChatOrderField[] => [
  ...new Set([...line.touched, ...fields]),
];

/**
 * Another product for the line: its variant, add-ons and weight start over.
 * The one it already had is only confirmed.
 */
export function withProduct(line: ChatOrderLine, productId: number): ChatOrderLine {
  if (productId === line.product_id) return { ...line, touched: touch(line, 'product') };
  const candidate = line.candidates.find((c) => c.product_id === productId);
  return {
    ...line,
    product_id: productId,
    variant_id: candidate?.variant_id ?? null,
    option_ids: candidate?.option_ids ?? [],
    option_notes: [],
    pending_additions: [],
    measure: null,
    touched: touch(line, 'product').filter((field) => field !== 'options'),
    // The new product starts from the last reading: only the rest can be pending.
    settled: line.read &&
      line.settled && { ...line.read, quantity: line.settled.quantity, note: line.settled.note },
  };
}

/** What the order really takes for a line: its product and its add-ons. */
export interface ChatOrderTaken {
  product_name: string | null;
  option_ids: number[];
  option_names: string[];
}

/** «1.5L», «1,5 l» and «1.5» as comparable words. */
const nameWords = (text: string): string[] =>
  norm(text)
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/(\d) (?=(?:ml|l|lt|g|gr|kg|oz|cm)\b)/g, '$1')
    .split(/[^a-z0-9.ñ]+/)
    .map((word) => word.replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);

/** The words together and in order; «gas» is not in «Agua sin gas». */
function nameSays(name: string | null, text: string): boolean {
  const wanted = nameWords(text);
  const words = nameWords(name ?? '');
  const same = (asked: string, word: string) =>
    asked === word ||
    (/^\d+(\.\d+)?$/.test(asked) && word.startsWith(asked) && /^[a-z]+$/.test(word.slice(asked.length)));
  return (
    wanted.length > 0 &&
    words.some(
      (_, at) => words[at - 1] !== 'sin' && wanted.every((word, index) => same(word, words[at + index] ?? '')),
    )
  );
}

/**
 * Add-ons the store has but the line does not take: over the limit of their
 * group, not sold with this product or not visible for this person.
 */
function droppedAdditions(line: ChatOrderLine, taken: ChatOrderTaken): string[] {
  const candidate = line.candidates.find((c) => c.product_id === line.product_id);
  return (candidate?.matched_additions ?? [])
    .filter(({ option_id }) => !taken.option_ids.includes(option_id))
    .map(({ text }) => text);
}

/** What the customer asked for and the line does not represent. */
export function unmatchedRequests(line: ChatOrderLine, taken: ChatOrderTaken): string[] {
  // Choosing the add-ons answers for the ones the product has, except the pending ones.
  const chosen = line.touched.includes('options');
  const candidate = line.candidates.find((c) => c.product_id === line.product_id);
  const variant = line.variant_id === null ? line.variant_text : null;
  return [
    ...new Set([
      ...(variant && !nameSays(taken.product_name, variant) ? [variant] : []),
      ...(candidate ? candidate.unmatched_additions : line.additions).filter(
        (text) =>
          !chosen ||
          !(candidate?.review_additions.includes(text) || taken.option_names.some((name) => nameSays(name, text))),
      ),
      ...(chosen ? line.pending_additions : droppedAdditions(line, taken)),
    ]),
  ];
}

/** Of those, the add-ons the product may have: the person decides. */
export function reviewRequests(line: ChatOrderLine, taken: ChatOrderTaken): string[] {
  if (line.touched.includes('options')) return line.pending_additions;
  const candidate = line.candidates.find((c) => c.product_id === line.product_id);
  return [...new Set([...(candidate?.review_additions ?? []), ...droppedAdditions(line, taken)])];
}

/**
 * Of the add-ons to review, the ones that the person's choice does not answer:
 * opening the window for something else (a mandatory group) never drops them.
 */
export function stillPending(line: ChatOrderLine, before: ChatOrderTaken, after: ChatOrderTaken): string[] {
  const candidate = line.candidates.find((c) => c.product_id === line.product_id);
  const added = after.option_ids.filter((id) => !before.option_ids.includes(id));
  return reviewRequests(line, before).filter(
    (text) =>
      !(candidate?.matched_additions ?? []).some((match) => match.text === text && added.includes(match.option_id)) &&
      !after.option_names.some((name) => namesAll(name, text)),
  );
}

/** Every word of the request, in any order: «Queso doble» answers «doble queso». */
function namesAll(name: string, text: string): boolean {
  const words = nameWords(name);
  const wanted = nameWords(text).filter((word) => word.length > 2);
  return nameSays(name, text) || (wanted.length > 0 && wanted.every((word) => words.includes(word)));
}

/**
 * Note of the line: the one of the person as typed; otherwise what was read
 * plus what the product could not represent, so nothing asked gets lost.
 */
export function lineNote(line: ChatOrderLine, taken: ChatOrderTaken): string {
  if (line.touched.includes('note')) return line.note.trim();
  const note = line.note.trim();
  const missing = unmatchedRequests(line, taken).filter((text) => !norm(note).includes(norm(text)));
  return [note, ...missing].filter(Boolean).join(', ');
}

/** The note of the line already says it («cebolla» is not in «sin cebolla»). */
export const noteSays = (note: string, text: string): boolean => nameSays(note, text);

const noteParts = (note: string | null): string[] =>
  (note ?? '')
    .split(/[,;·]\s+/)
    .map((part) => part.trim())
    .filter(Boolean);

/** Texts of `a` that are not in `b`; «cocas» and «coca» are the same. */
function without(a: Array<string | null>, b: Array<string | null>): string[] {
  const key = (text: string | null) => norm(text).replace(/s\b/g, '');
  const known = new Set(b.map(key));
  return a.filter((text): text is string => !!text && !known.has(key(text)));
}

export interface ChatOrderUnapplied {
  /** «3 unidades», «tocineta», «sin cebolla». */
  asks: string[];
  /** Asked before and not any more, and the line still has it. */
  gone: string[];
}

/**
 * What a new reading says different about a field the person had changed: their
 * change stays, so the line has to tell it instead of losing it.
 */
export function unappliedRequests(line: ChatOrderLine, taken: ChatOrderTaken): ChatOrderUnapplied {
  const { read, settled } = line;
  if (!read || !settled || read === settled) return { asks: [], gone: [] };
  const has = (field: ChatOrderField) => line.touched.includes(field);
  const keepsProduct = has('product') || has('options');
  const note = lineNote(line, taken);
  const candidate = line.candidates.find((c) => c.product_id === line.product_id);
  const added = (text: string) =>
    taken.option_names.some((name) => nameSays(name, text)) ||
    (candidate?.matched_additions ?? []).some(
      (match) => match.text === text && taken.option_ids.includes(match.option_id),
    );
  const asks: string[] = [];
  const gone: string[] = [];
  if (has('quantity') && read.quantity !== settled.quantity && (line.measure || line.quantity !== read.quantity)) {
    asks.push(read.quantity === 1 ? '1 unidad' : `${read.quantity} unidades`);
  }
  if (keepsProduct) {
    asks.push(...without([read.product_text], [settled.product_text]));
    if (line.variant_id === null || line.variant_id !== candidate?.variant_id) {
      asks.push(...without([read.variant_text], [settled.variant_text]));
    }
    gone.push(...(read.variant_text ? [] : without([settled.variant_text], [])));
    gone.push(
      ...without(settled.additions, read.additions).filter(
        (text) => taken.option_ids.length > 0 || noteSays(note, text),
      ),
    );
  }
  if (has('options')) {
    asks.push(...without(read.additions, settled.additions).filter((text) => !added(text)));
  }
  if (has('note')) {
    const [now, before] = [noteParts(read.note), noteParts(settled.note)];
    asks.push(...without(now, before));
    gone.push(...without(before, now).filter((text) => noteSays(note, text)));
  }
  return {
    asks: [...new Set(asks)].filter((text) => !noteSays(note, text)),
    gone: [...new Set(gone)],
  };
}

function sameRequest(line: ChatOrderLine, draft: ChatOrderDraftLine): number {
  if (line.manual) return 0;
  const sameText = norm(line.product_text) === norm(draft.product_text);
  if (sameText && line.message_id === draft.message_id) return 3;
  if (sameText) return 2;
  const best = draft.candidates[0]?.product_id;
  return best !== undefined && best === (line.candidates[0]?.product_id ?? line.product_id) ? 1 : 0;
}

/** Tells apart two requests of the same product («sin cebolla» and «con todo»). */
function sameDetails(line: ChatOrderLine, draft: ChatOrderDraftLine): number {
  const list = (texts: string[]) => texts.map(norm).sort().join('|');
  return (
    2 * Number(norm(line.phrase) === norm(draft.phrase)) +
    2 * Number(norm(line.note) === norm(draft.note)) +
    Number(norm(line.variant_text) === norm(draft.variant_text)) +
    Number(list(line.additions) === list(draft.additions)) +
    Number(line.quantity === draft.quantity)
  );
}

/**
 * New reading over the lines on screen: every field the person changed stays,
 * the rest takes the new value («mejor tres» updates the quantity). Lines the
 * person removed do not come back and lines added by hand stay. A changed line
 * that is no longer asked for stays too, but the person has to confirm it.
 */
export function mergeLines(
  current: ChatOrderLine[],
  removed: ChatOrderLine[],
  drafts: ChatOrderDraftLine[],
): ChatOrderLine[] {
  const pairs = drafts.flatMap((draft) => {
    const pair = (line: ChatOrderLine, gone: boolean) => ({
      line,
      gone,
      draft,
      same: sameRequest(line, draft),
      details: sameDetails(line, draft),
    });
    return [
      ...current.map((line) => pair(line, false)).filter(({ same }) => same > 0),
      // Only the very same request of the same message counts as removed.
      ...removed.map((line) => pair(line, true)).filter(({ same }) => same === 3),
    ];
  });
  // The closest pairs first, so each request finds its own line.
  pairs.sort((a, b) => b.same - a.same || b.details - a.details);
  const matched = new Map<ChatOrderDraftLine, { line: ChatOrderLine; gone: boolean }>();
  const used = new Set<ChatOrderLine>();
  for (const { line, gone, draft } of pairs) {
    if (used.has(line) || matched.has(draft)) continue;
    used.add(line);
    matched.set(draft, { line, gone });
  }

  const read = drafts.flatMap((draft) => {
    const before = matched.get(draft);
    if (before?.gone) return [];
    const line = lineFromDraft(draft);
    return [before ? keepTouched(line, before.line) : line];
  });
  const kept = current
    .filter((line) => !used.has(line) && (line.manual || line.touched.length > 0))
    .map((line) => (line.manual ? line : { ...line, dropped: line.dropped ?? ('ask' as const) }));
  return uniqueKeys([...read, ...kept]);
}

/** Products the person had removed that another message asks for again. */
export function returnedLines(
  current: ChatOrderLine[],
  removed: ChatOrderLine[],
  merged: ChatOrderLine[],
): string[] {
  const has = (lines: ChatOrderLine[], text: string) =>
    lines.some((line) => norm(line.product_text) === norm(text));
  return [
    ...new Set(
      merged
        .filter((line) => !line.manual && has(removed, line.product_text) && !has(current, line.product_text))
        .map((line) => line.product_text),
    ),
  ];
}

function keepTouched(line: ChatOrderLine, before: ChatOrderLine): ChatOrderLine {
  const has = (field: ChatOrderField) => before.touched.includes(field);
  const keepsProduct = has('product') || has('options');
  // A weight belongs to its product: it stays while the product is the same.
  const productId = keepsProduct ? before.product_id : line.product_id;
  return {
    ...line,
    key: before.key,
    ...(keepsProduct
      ? {
          product_id: before.product_id,
          variant_id: before.variant_id,
          option_ids: before.option_ids,
          option_notes: before.option_notes,
          pending_additions: before.pending_additions.filter((text) => line.additions.includes(text)),
        }
      : {}),
    ...(has('quantity') ? { quantity: before.quantity } : {}),
    ...(has('note') ? { note: before.note } : {}),
    measure: productId === before.product_id ? before.measure : null,
    price_tier: before.price_tier,
    touched: before.touched,
    settled: line.read &&
      before.settled && {
        ...(keepsProduct ? before.settled : line.read),
        quantity: has('quantity') ? before.settled.quantity : line.read.quantity,
        note: has('note') ? before.settled.note : line.read.note,
      },
  };
}

function uniqueKeys(lines: ChatOrderLine[]): ChatOrderLine[] {
  const seen = new Set<string>();
  return lines.map((line) => {
    let key = line.key;
    for (let n = 1; seen.has(key); n++) key = `${line.key}.${n}`;
    seen.add(key);
    return key === line.key ? line : { ...line, key };
  });
}

/** One agreed payment; the last one always takes what is left of the total. */
export interface ChatOrderPaymentRow {
  method_id: number | null;
  amount: number | null;
}

/** Amount of each row in money (the last one is the rest, never below 0). */
export function paymentAmounts(rows: ChatOrderPaymentRow[], total: number): number[] {
  const cents = (value: number | null) => Math.round((Number(value) || 0) * 100);
  let left = cents(total);
  return rows.map((row, index) => {
    if (index === rows.length - 1) return Math.max(0, left) / 100;
    const value = cents(row.amount);
    left -= value;
    return value / 100;
  });
}

/** Part of the total a single payment covers, or `null` when it is all of it. */
export function partialAmount(rows: ChatOrderPaymentRow[], total: number): number | null {
  const amount = rows.length === 1 ? rows[0].amount : null;
  return amount !== null && amount > 0 && amount < total ? amount : null;
}

/**
 * The last payment of a split had its own amount and it is not what is left of
 * the total: `said` is that amount and `rest` the one that will be saved.
 */
export function paymentMismatch(
  rows: ChatOrderPaymentRow[],
  total: number,
): { said: number; rest: number } | null {
  const said = rows.length > 1 ? rows[rows.length - 1].amount : null;
  if (said === null || paymentsIssue(rows, total)) return null;
  const rest = paymentAmounts(rows, total)[rows.length - 1];
  return Math.round(said * 100) === Math.round(rest * 100) ? null : { said, rest };
}

/** Why the split cannot be saved, or `null`. */
export function paymentsIssue(rows: ChatOrderPaymentRow[], total: number): string | null {
  if (rows.length < 2) return null;
  if (rows.some((row) => row.method_id === null)) return 'Elige el método de cada pago.';
  if (new Set(rows.map((row) => row.method_id)).size !== rows.length) {
    return 'Hay un método repetido: déjalo en un solo pago.';
  }
  return paymentAmounts(rows, total).some((amount) => amount <= 0)
    ? 'Los pagos divididos deben sumar el total de la orden.'
    : null;
}
