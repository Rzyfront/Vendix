import { parseMoneyCell } from '../../../../../common/money-kernel/parse-money-cell';
import { normalizeSearchText } from '../../../../../common/utils/search-text.util';
import { amountsIn } from './chat-order-amount.util';
import { matchTokens, wordSimilarity } from './chat-order-match.util';

/** AI Engine application that reads the messages (`ai_engine_applications.key`). */
export const CHAT_ORDER_APP_KEY = 'crm_chat_order_draft';

export const MAX_ORDER_LINES = 40;
const MAX_TEXT = 300;

/** One selected message, as it travels to the AI. */
export interface ChatOrderSource {
  message_id: number;
  text: string;
  created_at: Date;
}

export interface ExtractedLine {
  phrase: string;
  message_id: number | null;
  product: string;
  quantity: number;
  variant: string | null;
  additions: string[];
  note: string | null;
}

export interface ExtractedPayment {
  method: string;
  amount: number | null;
  phrase: string;
}

export interface ExtractedDelivery {
  type: 'delivery' | 'pickup' | null;
  address: string | null;
  city: string | null;
  phrase: string | null;
}

export interface ExtractedCustomer {
  name: string | null;
  document: string | null;
  phone: string | null;
  email: string | null;
  phrase: string | null;
}

export interface ChatOrderExtraction {
  lines: ExtractedLine[];
  /** Phrases of the products over `MAX_ORDER_LINES`: said, never hidden. */
  omitted_lines: string[];
  /** What the AI answered and is not written that way: not used, but said. */
  unconfirmed: string[];
  delivery: ExtractedDelivery;
  payments: ExtractedPayment[];
  customer: ExtractedCustomer;
  order_note: string | null;
}

export function emptyExtraction(): ChatOrderExtraction {
  return {
    lines: [],
    omitted_lines: [],
    unconfirmed: [],
    delivery: { type: null, address: null, city: null, phrase: null },
    payments: [],
    customer: { name: null, document: null, phone: null, email: null, phrase: null },
    order_note: null,
  };
}

type Json = Record<string, unknown>;

const asObject = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function asText(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

const digits = (value: string) => value.replace(/\D/g, '');

/**
 * What the messages really say. The AI only organizes the text: a product,
 * address, payment method or customer datum that is not written in the
 * selected messages is an invention and is dropped. Parts of a line and amounts
 * dropped this way are named in `unconfirmed`: they may be a corrected spelling.
 */
class Evidence {
  private readonly normalized: string;
  private readonly words: string[];
  private readonly raw: string;
  private readonly amounts: Set<number>;
  readonly unconfirmed = new Set<string>();

  constructor(private readonly sources: readonly ChatOrderSource[]) {
    this.raw = sources.map((source) => source.text).join('\n');
    this.amounts = new Set(sources.flatMap((source) => amountsIn(source.text)));
    // `normalizeSearchText` reads up to 500 characters per call.
    this.normalized = sources.map((source) => normalizeLong(source.text)).join(' ');
    this.words = [...new Set(this.normalized.split(' ').filter(Boolean))];
  }

  /** Share of the words of `text` that the customer wrote. */
  share(text: string): number {
    const wanted = matchTokens(text);
    if (!wanted.length) return 0;
    const found = wanted.filter((word) =>
      this.words.some((said) => wordSimilarity(word, said) > 0),
    );
    return found.length / wanted.length;
  }

  hasDigits(value: string, min: number): boolean {
    const wanted = digits(value);
    return wanted.length >= min && digits(this.raw).includes(wanted);
  }

  hasAmount(value: number): boolean {
    return this.amounts.has(value);
  }

  hasRaw(value: string): boolean {
    return this.raw.toLowerCase().includes(value.toLowerCase());
  }

  /** The literal phrase, or null when it is not in the messages. */
  phrase(value: unknown): string | null {
    const text = asText(value);
    if (!text) return null;
    const normalized = normalizeSearchText(text);
    return normalized && this.normalized.includes(normalized) ? text : null;
  }

  messageOf(phrase: string | null, claimed: unknown): number | null {
    const id = Number(claimed);
    const known = this.sources.find((source) => source.message_id === id);
    const normalized = phrase ? normalizeSearchText(phrase) : '';
    if (normalized) {
      if (known && normalizeLong(known.text).includes(normalized)) return known.message_id;
      const holder = [...this.sources]
        .reverse()
        .find((source) => normalizeLong(source.text).includes(normalized));
      if (holder) return holder.message_id;
    }
    return known?.message_id ?? null;
  }
}

function normalizeLong(text: string): string {
  const parts: string[] = [];
  for (let at = 0; at < text.length; at += 400) parts.push(text.slice(at, at + 400));
  return parts.length === 1 ? normalizeSearchText(parts[0]) : normalizeWords(text);
}

/** Long messages by words, so no word is cut in half. */
function normalizeWords(text: string): string {
  return text
    .split(/\s+/)
    .map((word) => normalizeSearchText(word))
    .filter(Boolean)
    .join(' ');
}

function readQuantity(value: unknown): number {
  const quantity = Number(value);
  if (!Number.isFinite(quantity) || quantity <= 0) return 1;
  return Math.min(9999, Math.max(1, Math.round(quantity)));
}

/** «20.000» is twenty thousand; «20 mil» is left for the person to write. */
function readAmount(value: unknown): number | null {
  if (typeof value === 'string' && /[a-z]/i.test(value.replace(/\b(cop|pesos?)\b/gi, ''))) return null;
  const amount = parseMoneyCell(value);
  return amount !== null && amount > 0 ? Math.round(amount * 100) / 100 : null;
}

/** Only an amount the customer wrote; another one is said, never agreed. */
function readSaidAmount(value: unknown, method: string, evidence: Evidence): number | null {
  const amount = readAmount(value);
  if (amount !== null && evidence.hasAmount(amount)) return amount;
  const answered = amount !== null ? amount.toLocaleString('es-CO') : asText(value, 40);
  if (answered && answered !== '0') evidence.unconfirmed.add(`${method} por ${answered}`);
  return null;
}

/** Measures said with words («litro y medio» → «1.5»). */
const MEASURE_WORDS = 'medio media litro kilo libra cuarto docena';

function readVariant(value: unknown, product: string, evidence: Evidence): string | null {
  const variant = asText(value, 80);
  if (!variant || evidence.share(variant) > 0) return variant;
  if (/\d/.test(variant) && evidence.share(MEASURE_WORDS) > 0) return variant;
  evidence.unconfirmed.add(`${product}: ${variant}`);
  return null;
}

/** Only the parts of the note the customer wrote: it reaches the kitchen. */
function readNote(value: unknown, product: string, evidence: Evidence): string | null {
  const parts = (asText(value) ?? '').split(/;\s*|,\s+/);
  return (
    parts
      .filter((part) => {
        if (!part || evidence.share(part) >= 0.5) return !!part;
        evidence.unconfirmed.add(`${product}: ${part}`);
        return false;
      })
      .join(', ') || null
  );
}

function readLine(value: unknown, evidence: Evidence): ExtractedLine | null {
  const raw = asObject(value);
  const phrase = evidence.phrase(raw.phrase);
  const product = asText(raw.product, 120) ?? phrase;
  if (!product) return null;
  if (!phrase && evidence.share(product) === 0) {
    evidence.unconfirmed.add(product);
    return null;
  }
  const quantity = Number(raw.quantity);
  const note = readNote(raw.note, product, evidence);
  // «media libra»: the unit count stays whole and the exact amount in sight.
  const fraction =
    Number.isFinite(quantity) && quantity > 0 && !Number.isInteger(quantity)
      ? `Pidió ${String(quantity).replace('.', ',')}`
      : null;
  return {
    phrase: phrase ?? product,
    message_id: evidence.messageOf(phrase ?? product, raw.message_id),
    product,
    quantity: readQuantity(raw.quantity),
    variant: readVariant(raw.variant, product, evidence),
    additions: asArray(raw.additions)
      .map((item) => asText(item, 80))
      .filter((item): item is string => {
        if (!item || evidence.share(item) > 0) return !!item;
        evidence.unconfirmed.add(`${product}: ${item}`);
        return false;
      })
      .slice(0, 15),
    note: [note, fraction].filter(Boolean).join(' · ') || null,
  };
}

function readDelivery(value: unknown, evidence: Evidence): ExtractedDelivery {
  const raw = asObject(value);
  const address = asText(raw.address, 200);
  const realAddress = address && evidence.share(address) >= 0.6 ? address : null;
  const city = asText(raw.city, 80);
  const realCity = city && evidence.share(city) > 0 ? city : null;
  const phrase = evidence.phrase(raw.phrase);
  const type =
    raw.type === 'delivery' || raw.type === 'pickup'
      ? // Without the customer's words there is no decision: the default applies.
        phrase || realAddress
        ? raw.type
        : null
      : null;
  return {
    type: realAddress && type !== 'pickup' ? 'delivery' : type,
    address: realAddress,
    city: realCity,
    phrase: phrase ?? realAddress,
  };
}

function readCustomer(value: unknown, evidence: Evidence): ExtractedCustomer {
  const raw = asObject(value);
  const name = asText(raw.name, 120);
  const document = asText(raw.document, 30);
  const phone = asText(raw.phone, 30);
  const email = asText(raw.email, 160);
  return {
    name: name && evidence.share(name) === 1 ? name : null,
    document: document && evidence.hasDigits(document, 5) ? document : null,
    phone: phone && evidence.hasDigits(phone, 7) ? phone : null,
    email: email && email.includes('@') && evidence.hasRaw(email) ? email : null,
    phrase: evidence.phrase(raw.phrase),
  };
}

/** Validates the AI answer against the messages. Never throws. */
export function readExtraction(
  answer: unknown,
  sources: readonly ChatOrderSource[],
): ChatOrderExtraction {
  const raw = asObject(answer);
  const evidence = new Evidence(sources);
  const note = asText(raw.order_note);
  const lines = asArray(raw.lines)
    .map((line) => readLine(line, evidence))
    .filter((line): line is ExtractedLine => line !== null);
  const payments = asArray(raw.payments)
    .slice(0, 5)
    .flatMap((item) => {
      const payment = asObject(item);
      const method = asText(payment.method, 60);
      if (!method || evidence.share(method) === 0) return [];
      return [
        {
          method,
          amount: readSaidAmount(payment.amount, method, evidence),
          phrase: evidence.phrase(payment.phrase) ?? method,
        },
      ];
    });
  return {
    lines: lines.slice(0, MAX_ORDER_LINES),
    omitted_lines: lines.slice(MAX_ORDER_LINES).map(({ phrase }) => phrase),
    unconfirmed: [...evidence.unconfirmed].slice(0, MAX_ORDER_LINES),
    delivery: readDelivery(raw.delivery, evidence),
    payments,
    customer: readCustomer(raw.customer, evidence),
    order_note: note && evidence.share(note) > 0 ? note : null,
  };
}

/** The user message of the AI call: the texts as data, oldest first. */
export function buildExtractionInput(sources: readonly ChatOrderSource[]): string {
  return JSON.stringify({
    messages: sources.map((source) => ({
      message_id: source.message_id,
      text: source.text,
    })),
  });
}
