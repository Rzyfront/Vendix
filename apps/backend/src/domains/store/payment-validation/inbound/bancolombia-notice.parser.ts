/**
 * Bancolombia incoming-transfer notice parser (QUI-1197, S3).
 *
 * RECONSTRUCTED templates: there are no public Bancolombia samples (decision
 * D10). The three variants below are the known textual shapes; replace them
 * with 5-10 real emails before enabling the assistant in production (see
 * `__fixtures__/bank-notices/README.md`). Anything that is not recognized or
 * is ambiguous returns `null`: the receiver stores it as `unrecognized`, a
 * hint for the AI parser of a later PR, never as a validated amount.
 *
 *  (a) "Bancolombia le informa Transferencia recibida por $150,000.00 de JUAN PEREZ
 *       en su cuenta *1234 el 08/12/2026 a las 14:32."
 *  (b) "Bancolombia: Recibiste una transferencia por $150.000 de JUAN PEREZ en tu
 *       cuenta **1234, el 08/12/2026 a las 02:32 p.m."
 *  (c) "Recibiste $1.250.000,50 de MARIA LOPEZ por Bre-B en tu cuenta de Ahorros
 *       *5678. 08/12/2026 14:32. Referencia M1234567"
 */
export interface ParsedBankNotice {
  amount: number;
  currency: 'COP';
  /** Instant of the notice; the bank prints Colombian local time (UTC-5, no DST). */
  occurred_at: Date;
  destination_account_last4: string | null;
  payer_name: string | null;
  reference: string | null;
}

const MAX_TEXT = 64 * 1024;
const MAX_AMOUNT = 1_000_000_000_000;
const BOGOTA_UTC_OFFSET_HOURS = 5;

/** Parses a US (`150,000.00`) or Colombian (`150.000`, `1.250.000,50`) amount. */
export function parseMoney(input: string): number | null {
  const text = input.trim().replace(/[.,]+$/, '');
  if (!/^\d[\d.,]*$/.test(text)) return null;
  const hasDot = text.includes('.');
  const hasComma = text.includes(',');
  let normalized: string;
  if (hasDot && hasComma) {
    const decimalSep = text.lastIndexOf('.') > text.lastIndexOf(',') ? '.' : ',';
    const thousandsSep = decimalSep === '.' ? ',' : '.';
    const [integer, decimals, ...rest] = text.split(decimalSep);
    if (rest.length || !/^\d{1,2}$/.test(decimals ?? '')) return null;
    if (!new RegExp(`^\\d{1,3}(\\${thousandsSep}\\d{3})+$`).test(integer)) return null;
    normalized = `${integer.split(thousandsSep).join('')}.${decimals}`;
  } else if (hasDot || hasComma) {
    const sep = hasDot ? '.' : ',';
    const groups = new RegExp(`^\\d{1,3}(\\${sep}\\d{3})+$`);
    const decimal = new RegExp(`^\\d+\\${sep}\\d{1,2}$`);
    if (groups.test(text)) normalized = text.split(sep).join('');
    else if (decimal.test(text)) normalized = text.replace(sep, '.');
    else return null;
  } else {
    normalized = text;
  }
  const value = Number(normalized);
  return Number.isFinite(value) && value > 0 && value <= MAX_AMOUNT ? Math.round(value * 100) / 100 : null;
}

function uniqueAmounts(text: string): number[] | null {
  const values = new Set<number>();
  for (const match of text.matchAll(/\$\s*(\d[\d.,]*)/g)) {
    const value = parseMoney(match[1]);
    // A money-looking token we cannot read makes the whole text ambiguous.
    if (value === null) return null;
    values.add(value);
  }
  return [...values];
}

interface When {
  occurred_at: Date;
  key: string;
}

function parseWhen(text: string): When | null {
  const found = new Map<string, When>();
  const re = /(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[\s,]+(?:a\s+las?\s+)?(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*([ap])\.?\s?m\.?)?)?/gi;
  let dates = 0;
  for (const m of text.matchAll(re)) {
    dates++;
    if (m[4] === undefined) return null; // a date without time cannot be matched against a payment
    const day = Number(m[1]);
    const month = Number(m[2]);
    const year = Number(m[3]);
    let hour = Number(m[4]);
    const minute = Number(m[5]);
    const meridiem = m[6]?.toLowerCase();
    if (minute > 59 || year < 2000 || year > 2100) return null;
    if (meridiem) {
      if (hour < 1 || hour > 12) return null;
      hour = (hour % 12) + (meridiem === 'p' ? 12 : 0);
    } else if (hour > 23) {
      return null;
    }
    const local = new Date(Date.UTC(year, month - 1, day, hour, minute));
    if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day) return null;
    const occurred_at = new Date(local.getTime() + BOGOTA_UTC_OFFSET_HOURS * 3_600_000);
    found.set(occurred_at.toISOString(), { occurred_at, key: occurred_at.toISOString() });
  }
  if (dates === 0 || found.size !== 1) return null;
  return [...found.values()][0];
}

function parsePayer(text: string): string | null {
  const m = /\$\s*\d[\d.,]*\s+de\s+([^$*\d]{2,80}?)\s+(?:en\s+(?:su|tu)\s+cuenta|por\s+\S+|el\s+\d)/i.exec(text);
  const name = m?.[1]?.replace(/\s+/g, ' ').trim();
  return name && /^[\p{L}][\p{L} .'-]*$/u.test(name) ? name : null;
}

function parseLast4(text: string): string | null {
  const values = new Set<string>();
  for (const m of text.matchAll(/cuenta(?:\s+(?:de\s+)?[\p{L}]+)?\s+\*+\s*(\d{4})(?!\d)/giu)) values.add(m[1]);
  return values.size === 1 ? [...values][0] : null;
}

function parseReference(text: string): string | null {
  const m = /\breferencia\s*[:#]?\s*([A-Za-z0-9-]{3,40})\b/i.exec(text);
  return m ? m[1] : null;
}

/** `null` when the text is not a recognized, unambiguous Bancolombia received-transfer notice. */
/**
 * Does the mail at least look like a money-movement notice (an amount next to
 * a transfer word)? Used to tell an UNKNOWN notice format (kept as
 * `unrecognized`, for manual review) from bank marketing or security mail
 * from the same domain (discarded, ticket 30).
 */
export function looksLikeTransferNotice(text: string): boolean {
  const sample = String(text ?? '').slice(0, MAX_TEXT);
  const hasAmount = /\$\s?\d|\d[\d.,]*\s*(?:mil(?:lones)?\s+)?(?:de\s+)?pesos|\bcop\s?\d/i.test(sample);
  const hasTransferWord =
    /(transferencia|recibiste|recibi[oó]|te\s+(?:envi|transfiri)|abono|consignaci[oó]n|bre-?b|pago\s+recibido)/i.test(
      sample,
    );
  return hasAmount && hasTransferWord;
}

export function parseBancolombiaNotice(text: string): ParsedBankNotice | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT) return null;
  const flat = text.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  const received = /transferencia\s+recibida|recibiste\s+(?:una\s+transferencia|\$)|has\s+recibido/i.test(flat);
  if (!received) return null;
  // A mail that also talks about money going out is not a clean "received" notice.
  if (/\b(?:enviaste|transferiste|pagaste|retiraste|compraste)\b/i.test(flat)) return null;

  const amounts = uniqueAmounts(flat);
  if (!amounts || amounts.length !== 1) return null;
  const when = parseWhen(flat);
  if (!when) return null;

  return {
    amount: amounts[0],
    currency: 'COP',
    occurred_at: when.occurred_at,
    destination_account_last4: parseLast4(flat),
    payer_name: parsePayer(flat),
    reference: parseReference(flat),
  };
}
