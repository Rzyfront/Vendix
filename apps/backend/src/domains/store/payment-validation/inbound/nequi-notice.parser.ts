/**
 * Nequi received-money notice parser (QUI-1450).
 *
 * Same safety rule as Bancolombia (D18): it never guesses. A mail that does not
 * match a known format exactly returns `null`.
 *
 * What a Nequi notice says: amount (without `$`), who paid, date, time and the
 * bank it came from. What it NEVER says: a reference, or the account or phone
 * that received the money. That is not a reading issue; the receiver proves the
 * account by the signed recipient, and otherwise a person decides.
 *
 * Formats are a list on purpose. Only the Bre-B one has been seen in a real
 * mail. The Nequi-to-Nequi transfer (without Bre-B) still has none: when it
 * arrives, add its entry to `NEQUI_FORMATS` with a fixture. Until then such a
 * mail is kept as `unrecognized`, for a person to review.
 */
import {
  MAX_TEXT,
  OUTGOING_WORDING,
  flatten,
  parseMoney,
  parseWhen,
  readMailBodies,
  subjectAgrees,
  uniqueAmounts,
  type NoticeMail,
  type ParsedBankNotice,
} from './bancolombia-notice.parser';

interface NequiFormat {
  key: string;
  /** Does the mail (subject and body, flattened) belong to this format? */
  applies: (mail: string) => boolean;
  /** Global regex with the groups `amount`, `payer`, `when` and `bank` (the last three may be missing). */
  sentence: RegExp;
}

const NEQUI_FORMATS: readonly NequiFormat[] = [
  {
    // «Recibiste 40.000 de NOMBRE el 6 de diciembre de 2026 a las 8:56 p.m, desde el banco X.»
    key: 'bre_b',
    applies: (mail) => /\bbre-?b\b/i.test(mail),
    sentence:
      /\brecibiste\s+(?:cop\s*)?\$?\s*(?<amount>\d[\d.,]*)(?:\s*(?:cop|pesos)\b)?(?:\s+de\s+(?<payer>.{1,80}?))?\s+el\s+(?<when>\d{1,2}\s+de\s+\p{L}+\s+(?:del?\s+)?\d{4},?\s+a\s+las?\s+\d{1,2}:\d{2}(?:\s*[ap]?\.?\s?m\b\.?)?)(?:\s*,?\s*desde\s+(?:el\s+banco\s+)?(?<bank>[^,;:]{2,80}?)(?=\.\s|\.?$|\s+(?:revisa|consulta|mira|entra|ingresa|abre)\b))?/giu,
  },
];

const AMOUNT_SENTENCE = /\brecibiste\s+(?:cop\s*)?\$?\s*\d/gi;
const SENT_WORDING = /\b(?:sacaste|recargaste|enviaste|pagaste)\b/i;
const RECEIVED = String.raw`recibiste|has\s+recibido|acabas\s+de\s+recibir`;
const SENT_TO_YOU = String.raw`te\s+(?:enviaron|envi[oó]|mandaron|mand[oó]|pasaron|pas[oó]|transfirieron|transfiri[oó]|consignaron|consign[oó]|depositaron|deposit[oó]|llegaron|lleg[oó]|hicieron|hizo)`;
const HAS_SENT_YOU = String.raw`te\s+(?:ha|han)\s+(?:enviado|mandado|pasado|transferido|consignado|depositado|llegado|hecho)`;
const JUST_SENT_YOU = String.raw`te\s+acaban?\s+de\s+(?:enviar|mandar|pasar|transferir|consignar|depositar|llegar|hacer)`;
/** What arrived, when it is named before the amount: «un envío de $40.000». */
const MONEY_NOUN = String.raw`(?:(?:una?|tu)\s+(?:nuev[oa]\s+)?)?(?:plata|dinero|transferencia|env[ií]o|pago|consignaci[oó]n|giro|abono)\b[^.]{0,60}?`;
/** `$` or thousands or 4+ digits; a small plain number only with its currency or «de <name>». */
const MONEY = String.raw`(?:cop\s*)?(?:\$\s*\d[\d.,]*|\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d{4,}|\d{1,3}(?=\s*(?:pesos|cop)\b)|\d{3}(?=\s+de\s+(?!puntos|descuento|regalo|bono|cashback)\p{L}))`;
/** Incoming-money wording next to a money-looking amount. */
const INCOMING_MONEY = new RegExp(
  String.raw`\b(?:${RECEIVED}|${SENT_TO_YOU}|${HAS_SENT_YOU}|${JUST_SENT_YOU})[\s:!]+(?:${MONEY_NOUN})?${MONEY}(?!\s*puntos)(?![\d.,]*\d)`,
  'iu',
);

/** Links carry tracking codes that could look like dates or amounts. */
function cleanBody(text: string): string {
  return flatten(text.replace(/<?https?:\/\/[^\s>]+>?/gi, ' '));
}

/** Nequi writes 12-hour times: one without a.m./p.m. is ambiguous unless it can only be 24-hour. */
function hasClearMeridiem(when: string): boolean {
  if (/:\d{2}\s*[ap]\.?\s?m\b/i.test(when)) return true;
  const hour = Number(/(\d{1,2}):\d{2}/.exec(when)?.[1]);
  return hour === 0 || hour >= 13 || (hour === 12 && /:\d{2}\s*m\b/i.test(when));
}

/** Payer as printed, hidden parts (`MAR***`) included; `null` when it is not a name. */
function cleanPayer(value: string | undefined): string | null {
  const name = (value ?? '').normalize('NFC').replace(/[•●·]/g, '*').trim();
  return /^[\p{L}*][\p{L}* .'-]*$/u.test(name) && /\p{L}/u.test(name) ? name.toUpperCase() : null;
}

function cleanBank(value: string | undefined): string | null {
  const bank = (value ?? '').normalize('NFC').trim();
  return /^\p{L}[\p{L}\d &.'-]*$/u.test(bank) ? bank : null;
}

export function parseNequiNotice(text: string, options: { subject?: string | null } = {}): ParsedBankNotice | null {
  if (typeof text !== 'string' || !text || text.length > MAX_TEXT) return null;
  const flat = cleanBody(text);
  const subject = flatten(String(options.subject ?? '').slice(0, 500));
  const mail = `${subject}\n${flat}`;
  if (OUTGOING_WORDING.test(mail) || SENT_WORDING.test(mail)) return null;
  // A second «Recibiste <valor>» (a payer name can carry any text) makes it ambiguous.
  if ([...flat.matchAll(AMOUNT_SENTENCE)].length !== 1) return null;

  for (const format of NEQUI_FORMATS) {
    if (!format.applies(mail)) continue;
    const found = [...flat.matchAll(format.sentence)];
    if (found.length !== 1) continue;
    const { amount: money, payer, when, bank } = found[0].groups as Record<string, string | undefined>;
    const amount = parseMoney(money ?? '');
    const others = uniqueAmounts(flat);
    if (amount === null || !others || others.some((value) => value !== amount)) return null;
    // One single date and time in the whole body, and the time cannot be read two ways.
    const occurred_at = hasClearMeridiem(when ?? '') ? parseWhen(flat) : null;
    if (!occurred_at || (subject && !subjectAgrees(subject, amount, occurred_at))) return null;
    return {
      amount,
      currency: 'COP',
      occurred_at,
      destination_account_last4: null,
      payer_name: cleanPayer(payer),
      reference: null,
      payer_bank: cleanBank(bank),
      issues: [],
    };
  }
  return null;
}

/**
 * A mail that talks about money received, even in an unknown format: it is kept
 * for a person. Everything else from Nequi (sent money, withdrawals,
 * marketing, codes) is discarded.
 */
export function looksLikeNequiIncoming(text: string): boolean {
  return INCOMING_MONEY.test(cleanBody(String(text ?? '').slice(0, 4 * MAX_TEXT)));
}

export function readNequiNotice(mail: NoticeMail): ParsedBankNotice | null {
  return readMailBodies(mail, parseNequiNotice, looksLikeNequiIncoming);
}
