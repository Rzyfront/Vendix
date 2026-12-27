/**
 * Bancolombia incoming-transfer notice parser (QUI-1197, S3; tolerant reading, D18).
 *
 * RECONSTRUCTED templates: there are no real Bancolombia samples yet (D10,
 * D18). The parser therefore reads by PIECES instead of by one fixed sentence,
 * so it tolerates the variants a real alert may use:
 *
 *  - wording: «Transferencia recibida», «Recibiste una transferencia / un pago
 *    / dinero», «Has recibido», «Te transfirieron / enviaron», «Recepción de
 *    transferencia», «Abono a tu cuenta», «Consignación recibida»; in the
 *    subject or in the body;
 *  - body: text part or HTML part (tags, entities, `&nbsp;`, `&#36;`);
 *  - amount: `$1.234.567,89`, `$1,234,567.89`, `$ 150000`, `COP 150.000`,
 *    `150.000 COP`, `150.000 pesos`, `valor: 150.000`;
 *  - date: `08/12/2026`, `8-12-2026`, `08/12/26`, `2026-12-08`,
 *    `8 de diciembre de 2026`, `08 dic 2026`; date and time may be apart
 *    («Fecha: … Hora: …»);
 *  - time: `14:32`, `14:32:10`, `2:32 p.m.`, `02:32 p. m.`, `2:32PM`;
 *  - masked account: `*1234`, `**1234`, `****1234`, `xxxx1234`, `•••• 1234`,
 *    `No. *1234`, `Cuenta de Ahorros *1234`, `terminada en 1234`.
 *
 * SAFETY RULE (D18): it never guesses. More than one distinct amount, date or
 * time, an unreadable money token, outgoing-money wording, or a missing amount,
 * date or time returns `null`: the receiver keeps the mail as `unrecognized`
 * («sin leer / revisar»). A readable notice whose destination account is
 * missing or ambiguous is returned with `issues`, and the receiver stores it as
 * `partial`: it is shown for manual review and never becomes an automatic
 * candidate. Only a complete reading (`issues` empty) is a `template` notice.
 */
export type NoticeReadIssue = 'account_missing' | 'account_ambiguous';

export interface ParsedBankNotice {
  amount: number;
  currency: 'COP';
  /** Instant of the notice; the bank prints Colombian local time (UTC-5, no DST). */
  occurred_at: Date;
  destination_account_last4: string | null;
  payer_name: string | null;
  reference: string | null;
  /** Bank the money came from, only for banks that print it (Nequi). */
  payer_bank?: string | null;
  /** Why the reading is not complete; empty when every key field was read safely. */
  issues: NoticeReadIssue[];
}

export const MAX_TEXT = 64 * 1024;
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

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", dollar: '$',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', uuml: 'ü',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', Uuml: 'Ü',
  ordm: 'º', ordf: 'ª', deg: '°', bull: '•', middot: '·', copy: '©', reg: '®',
};

function decodeEntity(entity: string, body: string): string {
  if (body.startsWith('#')) {
    const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
  }
  return NAMED_ENTITIES[body] ?? entity;
}

/** HTML body to plain text: drops scripts/styles and tags, keeps block breaks, decodes entities. */
export function htmlToText(html: string | null | undefined): string {
  if (typeof html !== 'string' || !html) return '';
  return html
    .slice(0, 4 * MAX_TEXT)
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/tr|\/td|\/li|\/h\d|\/table)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z]{2,8});/g, (entity, body: string) => decodeEntity(entity, body));
}

/** Single-line text: no-break and zero-width spaces folded, runs of blanks collapsed. */
export function flatten(text: string): string {
  return text
    .replace(/[   ]/g, ' ')
    .replace(/[​-‍﻿]/g, '')
    .replace(/[∗＊]/g, '*')
    .replace(/\s+/g, ' ')
    .trim();
}

const MONEY_PATTERNS: RegExp[] = [
  /\$\s*(\d[\d.,]*)/g,
  /\bCOP\s*\$?\s*(\d[\d.,]*)/gi,
  /(?<![\d.,$])(\d[\d.,]*)\s*(?:COP|pesos)\b/gi,
  /\bvalor(?:\s+de)?\s*:?\s*(\d[\d.,]*)/gi,
];

/** Distinct amounts of the text, or `null` when any money-looking token is unreadable. */
export function uniqueAmounts(text: string): number[] | null {
  // «150 mil», «1,5 millones»: a word amount cannot be read safely.
  if (/\d\s*(?:mil|millones?|mill\.?|mm)\b/i.test(text)) return null;
  const values = new Set<number>();
  for (const re of MONEY_PATTERNS) {
    for (const match of text.matchAll(re)) {
      const value = parseMoney(match[1]);
      if (value === null) return null;
      values.add(value);
    }
  }
  return [...values];
}

const MONTHS: Record<string, number> = {
  ene: 1, enero: 1, feb: 2, febrero: 2, mar: 3, marzo: 3, abr: 4, abril: 4, may: 5, mayo: 5,
  jun: 6, junio: 6, jul: 7, julio: 7, ago: 8, agosto: 8, sep: 9, sept: 9, septiembre: 9, setiembre: 9,
  oct: 10, octubre: 10, nov: 11, noviembre: 11, dic: 12, diciembre: 12,
};

interface LocalDate {
  year: number;
  month: number;
  day: number;
}

function validDate(year: number, month: number, day: number): LocalDate | null {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? { year, month, day } : null;
}

/** Every date of the text, or `null` when one is invalid (a broken date makes the notice unsafe). */
function findDates(text: string): Map<string, LocalDate> | null {
  const found = new Map<string, LocalDate>();
  const add = (d: LocalDate | null): boolean => {
    if (!d) return false;
    found.set(`${d.year}-${d.month}-${d.day}`, d);
    return true;
  };
  const year4 = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
  for (const m of text.matchAll(/(?<![\d/-])(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?![\d/-])/g)) {
    if (!add(validDate(Number(m[1]), Number(m[2]), Number(m[3])))) return null;
  }
  for (const m of text.matchAll(/(?<![\d/-])(\d{1,2})[-/](\d{1,2})[-/](\d{4}|\d{2})(?![\d/-])/g)) {
    if (!add(validDate(year4(m[3]), Number(m[2]), Number(m[1])))) return null;
  }
  const monthNames = Object.keys(MONTHS).join('|');
  const named = new RegExp(`(?<!\\d)(\\d{1,2})\\s+(?:de\\s+)?(${monthNames})\\.?\\s+(?:de(?:l)?\\s+)?(\\d{4})(?!\\d)`, 'gi');
  for (const m of text.matchAll(named)) {
    if (!add(validDate(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1])))) return null;
  }
  return found;
}

/** Every time of the text as minutes of the day, or `null` when one is invalid. */
function findTimes(text: string): Set<number> | null {
  const found = new Set<number>();
  const re = /(?<![\d:])(\d{1,2}):(\d{2})(?::(\d{2}))?(?![\d:])(?:\s*([ap])\.?\s?m\b\.?)?/gi;
  for (const m of text.matchAll(re)) {
    let hour = Number(m[1]);
    const minute = Number(m[2]);
    const meridiem = m[4]?.toLowerCase();
    if (minute > 59 || (m[3] !== undefined && Number(m[3]) > 59)) return null;
    if (meridiem) {
      if (hour < 1 || hour > 12) return null;
      hour = (hour % 12) + (meridiem === 'p' ? 12 : 0);
    } else if (hour > 23) {
      return null;
    }
    found.add(hour * 60 + minute);
  }
  return found;
}

export function parseWhen(text: string): Date | null {
  const dates = findDates(text);
  const times = findTimes(text);
  // Exactly one date and one time: a second one (footer, balance date) makes it ambiguous.
  if (!dates || !times || dates.size !== 1 || times.size !== 1) return null;
  const { year, month, day } = [...dates.values()][0];
  const minutes = [...times][0];
  const local = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  return new Date(local + BOGOTA_UTC_OFFSET_HOURS * 3_600_000);
}

const NAME = /^[\p{L}][\p{L} .'-]*$/u;

function parsePayer(text: string): string | null {
  const names = new Set<string>();
  const patterns = [
    /\$\s*\d[\d.,]*(?:\s*COP)?\s+de\s+([^$*\d]{2,80}?)\s+(?:en\s+(?:su|tu)\s+cuenta|por\s+\S+|el\s+\d|desde\b)/giu,
    /\b(?:remitente|ordenante|pagador|de\s+parte\s+de|enviad[ao]\s+por)\s*:?\s*([\p{L}][\p{L} .'-]{1,80}?)(?=\s+(?:en|por|el|desde|con|a|al|hacia|fecha|hora|valor|cuenta|referencia)\b|[.,;:|]|$)/giu,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const name = m[1]?.replace(/\s+/g, ' ').trim();
      if (name && NAME.test(name)) names.add(name.toUpperCase());
    }
  }
  return names.size === 1 ? [...names][0] : null;
}

function parseLast4(text: string): { last4: string | null; issue: NoticeReadIssue | null } {
  const values = new Set<string>();
  const patterns = [
    /(?:\bcuenta\b|\bcta\b\.?|\bproducto\b)(?:\s*[:#]?\s*(?:(?:de\s+)?(?:ahorros?|corriente|n[uú]mero|destino)\b|n[oº°]\.?))*\s*[:#]?\s*[*xX•·]{1,12}\s*-?\s*(\d{4})(?!\d)/giu,
    /\bterminad[ao]\s+en\s*[:#]?\s*[*xX•·]*\s*(\d{4})(?!\d)/giu,
  ];
  for (const re of patterns) for (const m of text.matchAll(re)) values.add(m[1]);
  if (values.size === 1) return { last4: [...values][0], issue: null };
  return { last4: null, issue: values.size ? 'account_ambiguous' : 'account_missing' };
}

function parseReference(text: string): string | null {
  const refs = new Set<string>();
  const re =
    /\b(?:referencia|ref\.?|comprobante|n[uú]mero\s+de\s+(?:aprobaci[oó]n|transacci[oó]n|comprobante))\s*(?:n[oº°]\.?)?\s*[:#]?\s*([A-Za-z0-9-]{3,40})\b/giu;
  for (const m of text.matchAll(re)) if (/\d/.test(m[1])) refs.add(m[1]);
  return refs.size === 1 ? [...refs][0] : null;
}

const RECEIVED_WORDING =
  /transferencia\s+recibida|recibiste\s+(?:una\s+transferencia|un\s+pago|dinero|una\s+consignaci[oó]n|un\s+abono|\$|cop\b)|has\s+recibido|te\s+(?:transfirieron|enviaron|consignaron)|recepci[oó]n\s+de\s+(?:una\s+)?transferencia|abono\s+(?:a|en)\s+(?:tu|su)\s+(?:cuenta|producto)|consignaci[oó]n\s+recibida|pago\s+recibido/i;
export const OUTGOING_WORDING = /\b(?:enviaste|transferiste|pagaste|retiraste|compraste|realizaste\s+(?:una?\s+)?(?:pago|retiro|compra|transferencia))\b/i;

/**
 * Does the mail at least look like a money-movement notice (an amount next to
 * a transfer word)? Used to tell an UNKNOWN notice format (kept as
 * `unrecognized`, for manual review) from bank marketing or security mail
 * from the same domain (discarded, ticket 30).
 */
export function looksLikeTransferNotice(text: string): boolean {
  const sample = flatten(String(text ?? '').slice(0, MAX_TEXT));
  const hasAmount = /\$\s?\d|\d[\d.,]*\s*(?:mil(?:lones)?\s+)?(?:de\s+)?pesos|\bcop\s?\$?\s?\d|\d\s?cop\b/i.test(sample);
  const hasTransferWord =
    /(transferencia|recibiste|recibi[oó]|has\s+recibido|te\s+(?:envi|transfiri|consign)|abono|consignaci[oó]n|bre-?b|pago\s+recibido)/i.test(
      sample,
    );
  return hasAmount && hasTransferWord;
}

/** Amounts and dates in the subject, if any, must be the body's. */
export function subjectAgrees(subject: string, amount: number, occurredAt: Date): boolean {
  const amounts = uniqueAmounts(subject);
  if (!amounts || amounts.some((value) => value !== amount)) return false;
  const dates = findDates(subject);
  if (!dates) return false;
  const local = new Date(occurredAt.getTime() - BOGOTA_UTC_OFFSET_HOURS * 3_600_000);
  for (const d of dates.values()) {
    if (d.year !== local.getUTCFullYear() || d.month !== local.getUTCMonth() + 1 || d.day !== local.getUTCDate()) return false;
  }
  const times = findTimes(subject);
  if (!times) return false;
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  return [...times].every((t) => t === minutes);
}

/**
 * Reads one body (plain text). `subject` only helps to recognize the received
 * wording; the amount, date and account always come from the body.
 * `null` when the text is not a safe, unambiguous received-transfer notice.
 */
export function parseBancolombiaNotice(text: string, options: { subject?: string | null } = {}): ParsedBankNotice | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT) return null;
  const flat = flatten(text);
  const subject = flatten(String(options.subject ?? '').slice(0, 500));
  if (!RECEIVED_WORDING.test(flat) && !RECEIVED_WORDING.test(subject)) return null;
  // A mail that also talks about money going out is not a clean "received" notice.
  if (OUTGOING_WORDING.test(flat) || OUTGOING_WORDING.test(subject)) return null;

  const amounts = uniqueAmounts(flat);
  if (!amounts || amounts.length !== 1) return null;
  const occurred_at = parseWhen(flat);
  if (!occurred_at) return null;
  // Revisión ronda 4 (P3-1): a subject that states an amount or a date must
  // agree with the body; otherwise the notice is ambiguous (never guesses).
  if (subject && !subjectAgrees(subject, amounts[0], occurred_at)) return null;
  const account = parseLast4(flat);

  return {
    amount: amounts[0],
    currency: 'COP',
    occurred_at,
    destination_account_last4: account.last4,
    payer_name: parsePayer(flat),
    reference: parseReference(flat),
    issues: account.issue ? [account.issue] : [],
  };
}

/** Does a body hold notice content (received wording or any money token)? */
function bodyCarriesNotice(body: string): boolean {
  const flat = flatten(body.slice(0, MAX_TEXT));
  return RECEIVED_WORDING.test(flat) || MONEY_PATTERNS.some((re) => new RegExp(re.source, 'i').test(flat)) || /\d\s*(?:mil|millones?)\b/i.test(flat);
}

/** Bancolombia mail, read with the shared rule of `readMailBodies`. */
export function readBancolombiaNotice(mail: NoticeMail): ParsedBankNotice | null {
  return readMailBodies(mail, parseBancolombiaNotice, bodyCarriesNotice);
}

export interface NoticeMail {
  subject?: string | null;
  text?: string | null;
  html?: string | null;
}

/**
 * Reads a whole mail: the text part and the HTML part are read on their own.
 * When both read, they must agree on amount, instant and account; otherwise
 * the mail is ambiguous and `null` (manual review). A body that carries notice
 * content but does not read also makes the mail `null`. Only when the other
 * part has no notice content at all (a «ver en el navegador» stub) does the
 * single reading count.
 */
export function readMailBodies(
  mail: NoticeMail,
  parse: (body: string, options: { subject?: string | null }) => ParsedBankNotice | null,
  carriesNotice: (body: string) => boolean,
): ParsedBankNotice | null {
  const bodies = [...new Set([mail.text ?? '', htmlToText(mail.html)].map((b) => b.trim()).filter(Boolean))];
  const readings: ParsedBankNotice[] = [];
  for (const body of bodies) {
    const reading = parse(body, { subject: mail.subject });
    if (reading) {
      readings.push(reading);
      continue;
    }
    // A body that carries notice content (received wording or a money token)
    // and still does not read is ambiguous: the whole mail goes to manual
    // review. Only a body without any notice content (a «ver en el navegador»
    // stub) may be ignored in favour of the other part (review round 3, P1-1).
    if (carriesNotice(body)) return null;
  }
  if (!readings.length) return null;
  const [first, ...rest] = readings;
  for (const other of rest) {
    if (other.amount !== first.amount || other.occurred_at.getTime() !== first.occurred_at.getTime()) return null;
    if (
      other.destination_account_last4 &&
      first.destination_account_last4 &&
      other.destination_account_last4 !== first.destination_account_last4
    ) {
      return null;
    }
  }
  // Prefer the most complete reading (no issues, then the one with the account).
  return [...readings].sort((a, b) => a.issues.length - b.issues.length)[0];
}
