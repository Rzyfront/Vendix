import type { ChatOrderCandidate, ChatOrderDraftLine, ChatOrderMatchStatus } from './chat-order.interface';

/** Weight or measure typed by the person for a product sold that way. */
export interface ChatOrderMeasure {
  /** «300 g», as it was typed. */
  label: string;
  /** Fields of `AddToCartRequest`, `quantity` included. */
  request: Record<string, unknown> & { quantity: number };
}

export type ChatOrderField = 'product' | 'quantity' | 'note' | 'options';

/** One line of the order on screen: what was read plus what the person changed. */
export interface ChatOrderLine {
  key: string;
  /** Added by hand: a new reading never touches it. */
  manual: boolean;
  phrase: string | null;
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
  quantity: number;
  /** What was read or typed; see `lineNote` for the one that is saved. */
  note: string;
  measure: ChatOrderMeasure | null;
  touched: ChatOrderField[];
}

const norm = (text: string | null | undefined): string =>
  (text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** The best candidate comes chosen; without candidates the person chooses. */
export function lineFromDraft(draft: ChatOrderDraftLine): ChatOrderLine {
  const best = draft.candidates[0];
  return {
    key: draft.key,
    manual: false,
    phrase: draft.phrase,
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
    quantity: Math.max(1, draft.quantity || 1),
    note: draft.note ?? '',
    measure: null,
    touched: [],
  };
}

/** Empty line added by hand: the person looks for its product. */
export function manualLine(key: string): ChatOrderLine {
  return {
    key,
    manual: true,
    phrase: null,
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
    quantity: 1,
    note: '',
    measure: null,
    touched: [],
  };
}

export const touch = (line: ChatOrderLine, ...fields: ChatOrderField[]): ChatOrderField[] => [
  ...new Set([...line.touched, ...fields]),
];

/** Another product for the line: its variant, add-ons and weight start over. */
export function withProduct(line: ChatOrderLine, productId: number): ChatOrderLine {
  const candidate = line.candidates.find((c) => c.product_id === productId);
  return {
    ...line,
    product_id: productId,
    variant_id: candidate?.variant_id ?? null,
    option_ids: candidate?.option_ids ?? [],
    option_notes: [],
    measure: null,
    touched: touch(line, 'product').filter((field) => field !== 'options'),
  };
}

/** What the customer asked for and the chosen product cannot represent. */
export function unmatchedRequests(line: ChatOrderLine): string[] {
  if (line.touched.includes('options')) return [];
  const candidate = line.candidates.find((c) => c.product_id === line.product_id);
  return [
    ...(line.variant_text && line.variant_id === null ? [line.variant_text] : []),
    ...(candidate ? candidate.unmatched_additions : line.additions),
  ];
}

/**
 * Note of the line: the one of the person as typed; otherwise what was read
 * plus what the product could not represent, so nothing asked gets lost.
 */
export function lineNote(line: ChatOrderLine): string {
  if (line.touched.includes('note')) return line.note.trim();
  const note = line.note.trim();
  const missing = unmatchedRequests(line).filter((text) => !norm(note).includes(norm(text)));
  return [note, ...missing].filter(Boolean).join(', ');
}

function sameRequest(line: ChatOrderLine, draft: ChatOrderDraftLine): number {
  if (line.manual) return 0;
  const sameText = norm(line.product_text) === norm(draft.product_text);
  if (sameText && line.message_id === draft.message_id) return 3;
  if (sameText) return 2;
  const best = draft.candidates[0]?.product_id;
  return best !== undefined && best === (line.candidates[0]?.product_id ?? line.product_id) ? 1 : 0;
}

/**
 * New reading over the lines on screen: every field the person changed stays,
 * the rest takes the new value («mejor tres» updates the quantity). Lines the
 * person removed do not come back and lines added by hand stay.
 */
export function mergeLines(
  current: ChatOrderLine[],
  removed: ChatOrderLine[],
  drafts: ChatOrderDraftLine[],
): ChatOrderLine[] {
  const pending = [...current];
  const gone = [...removed];
  const take = (pool: ChatOrderLine[], draft: ChatOrderDraftLine, min: number) => {
    let index = -1;
    let score = min - 1;
    pool.forEach((line, i) => {
      const value = sameRequest(line, draft);
      if (value > score) [index, score] = [i, value];
    });
    return index < 0 ? null : pool.splice(index, 1)[0];
  };

  const read: ChatOrderLine[] = [];
  for (const draft of drafts) {
    // Only the very same request of the same message counts as removed.
    if (take(gone, draft, 3)) continue;
    const line = lineFromDraft(draft);
    const before = take(pending, draft, 1);
    read.push(before ? keepTouched(line, before) : line);
  }
  const kept = pending.filter((line) => line.manual || line.touched.length > 0);
  return uniqueKeys([...read, ...kept]);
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
        }
      : {}),
    ...(has('quantity') ? { quantity: before.quantity } : {}),
    ...(has('note') ? { note: before.note } : {}),
    measure: productId === before.product_id ? before.measure : null,
    touched: before.touched,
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
