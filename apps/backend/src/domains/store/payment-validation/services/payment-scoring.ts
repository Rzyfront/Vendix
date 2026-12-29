/**
 * QUI-1197 — puntaje y filtro duro del cruce pago ↔ aviso bancario.
 * Pesos de T154, bandas del ticket 32, ventana y tolerancia del
 * ticket 22 (decisión D11). Puro: sin DI ni acceso a datos.
 */
import {
  AI_READ_NOTICE_LABEL,
  ASSISTANT_LIMITS,
  MatchablePayment,
  MatchBand,
  neverSendsAccount,
  NoticeCandidate,
  ResolvedAssistantSettings,
  ScoreBreakdown,
  ScoreItem,
  supportedBank,
  UNTRUSTED_NOTICE_LABEL,
} from '../payment-validation.types';
import { needsBankChoice } from '../../../../common/banks/colombian-banks';
import { findAccountBank, findBank } from '../../accounting/bank-reconciliation/parsers/statement-bank.util';

export interface ScorablePayment extends MatchablePayment {
  /** Referencia que el cliente escribió al subir el comprobante. */
  receipt_reference?: string | null;
  /** Cuenta de la tienda que declara el pago; sin ella no se suma la cuenta (T154). */
  destination_account?: { last4: string | null; bank: string | null; bank_code?: string | null } | null;
}

export interface ScorableNotice {
  id: number;
  amount: number;
  occurred_at: Date;
  payer_name: string | null;
  reference: string | null;
  trusted: boolean;
  /** Banco del aviso (`bancolombia`): se compara con el de la cuenta y dice qué datos nunca envía. */
  bank?: string | null;
  /** Banco de quien pagó (Nequi lo dice): solo informa, nunca es diferencia. */
  payer_bank?: string | null;
  destination_account_last4?: string | null;
}

/**
 * QUI-1197 F4 (H4): señales de la IA que mueven el puntaje. Solo existen con el
 * interruptor encendido y una lectura `done`; sin ellas `scoreCandidate` da el
 * mismo resultado de siempre, byte a byte.
 */
export interface ScoreAiSignals {
  /** Hay una lectura del comprobante (solo cambia el texto de la explicación, no el puntaje). */
  receipt_read?: boolean;
  /** El comprobante coincide con el aviso en valor exacto, fecha (±1 día) y cuenta si ambos la traen. */
  receipt_coherent: boolean;
  /** Referencia leída del comprobante; se usa solo si el pago no trae una escrita por el cliente. */
  receipt_reference: string | null;
  /** Valor leído del comprobante: si no es el del aviso, lo decide una persona (QUI-1464). */
  receipt_amount?: number | null;
  /** Veredicto FRAUD_SUSPECTED, o señales de edición con INCONSISTENT. */
  fraud: boolean;
  /** El comprobante ya se usó en otro pago de la tienda. */
  reused: boolean;
  /** El comprobante es de una transferencia programada. */
  scheduled: boolean;
  /** El aviso lo leyó la IA (formato desconocido): solo sugiere. */
  ai_read_notice?: boolean;
}

/**
 * Pesos aprobados por Rafael (T154): mandan el valor, la hora, la cuenta de
 * destino y ser el único pago que coincide (suman 100). Nombre, referencia y
 * comprobante son refuerzos: ayudan, pero nunca hacen falta para llegar. La
 * referencia suma poco porque casi ningún banco la envía (QUI-1464).
 */
export const SCORE_WEIGHTS = Object.freeze({
  exact_amount: 40,
  time_10_min: 25,
  time_1_hour: 15,
  destination_account: 25,
  unique_candidate: 10,
  payer_name: 15,
  reference: 10,
  receipt_coherent: 10,
  fraud_penalty: -30,
});

export const BAND_THRESHOLDS = Object.freeze({ verified: 80, review: 50 });

export const NAME_SIMILARITY_MIN = 0.85;

const MS_PER_MINUTE = 60_000;
const AMOUNT_EPSILON = 0.005;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/** Tolerancia de la tienda, cada parte dentro de su tope. */
function toleranceParts(
  settings: Pick<ResolvedAssistantSettings, 'amount_tolerance_abs' | 'amount_tolerance_pct'>,
): { abs: number; pct: number } {
  const abs = clamp(
    Number(settings.amount_tolerance_abs),
    0,
    ASSISTANT_LIMITS.max_amount_tolerance_abs,
  );
  const pct = clamp(
    Number(settings.amount_tolerance_pct),
    0,
    ASSISTANT_LIMITS.max_amount_tolerance_pct,
  );
  return { abs, pct };
}

/** Tolerancia en pesos: max(abs, valor × pct/100). */
export function amountTolerance(
  paymentAmount: number,
  settings: Pick<ResolvedAssistantSettings, 'amount_tolerance_abs' | 'amount_tolerance_pct'>,
): number {
  const { abs, pct } = toleranceParts(settings);
  return Math.max(abs, (Math.abs(paymentAmount) * pct) / 100);
}

/**
 * Valores de cobro a los que un aviso les podría servir: todo lo que
 * `amountMatches` acepta y, como mínimo, $1 a cada lado por los centavos.
 * El porcentaje se calcula sobre el cobro, no sobre el aviso: por eso se mide
 * en el cobro más alto que todavía coincide, aviso ÷ (1 − pct).
 */
export function amountRangeForNotice(
  noticeAmount: number,
  settings: Pick<ResolvedAssistantSettings, 'amount_tolerance_abs' | 'amount_tolerance_pct'>,
): { gte: number; lte: number } {
  const highest = noticeAmount / (1 - toleranceParts(settings).pct / 100);
  const margin = Math.max(1, amountTolerance(highest, settings)) + AMOUNT_EPSILON;
  return { gte: noticeAmount - margin, lte: noticeAmount + margin };
}

export function amountDifference(paymentAmount: number, noticeAmount: number): number {
  return Math.abs(Number(paymentAmount) - Number(noticeAmount));
}

export function isExactAmount(paymentAmount: number, noticeAmount: number): boolean {
  return amountDifference(paymentAmount, noticeAmount) < AMOUNT_EPSILON;
}

/** El valor del aviso coincide con el del pago, dentro de la tolerancia. */
export function amountMatches(
  paymentAmount: number,
  noticeAmount: number,
  settings: Pick<ResolvedAssistantSettings, 'amount_tolerance_abs' | 'amount_tolerance_pct'>,
): boolean {
  return (
    amountDifference(paymentAmount, noticeAmount) <=
    amountTolerance(paymentAmount, settings) + AMOUNT_EPSILON
  );
}

/** Ventana de tiempo: por defecto 10 min antes … 72 h después; POS ±pos_window_minutes. */
export function withinWindow(
  payment: Pick<MatchablePayment, 'registered_at' | 'channel'>,
  occurredAt: Date,
  settings: Pick<
    ResolvedAssistantSettings,
    'window_before_minutes' | 'window_after_minutes' | 'pos_window_minutes'
  >,
): boolean {
  const deltaMinutes =
    (occurredAt.getTime() - payment.registered_at.getTime()) / MS_PER_MINUTE;
  if (Number.isNaN(deltaMinutes)) return false;
  if (payment.channel === 'pos') {
    return Math.abs(deltaMinutes) <= settings.pos_window_minutes;
  }
  return (
    deltaMinutes >= -settings.window_before_minutes &&
    deltaMinutes <= settings.window_after_minutes
  );
}

function normalizeName(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9*]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function tokensMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const aMasked = a.includes('*');
  const bMasked = b.includes('*');
  if (!aMasked && !bMasked) return false;
  // «JUA*» coincide con «JUAN»: el prefijo antes del primer asterisco.
  const prefix = (token: string) => token.slice(0, token.indexOf('*'));
  if (aMasked && bMasked) {
    const pa = prefix(a);
    const pb = prefix(b);
    return pa.length > 0 && pb.length > 0 && (pa.startsWith(pb) || pb.startsWith(pa));
  }
  const masked = aMasked ? a : b;
  const plain = aMasked ? b : a;
  const p = prefix(masked);
  return p.length > 0 && plain.startsWith(p);
}

/**
 * Similitud por conjunto de palabras: coincidencias / palabras del nombre
 * más corto. Exige al menos 2 palabras en el más corto (una sola palabra no
 * identifica a nadie). Tolera palabras enmascaradas («JUA* PER*»).
 */
export function nameSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const ta = normalizeName(a);
  const tb = normalizeName(b);
  const smaller = ta.length <= tb.length ? ta : tb;
  const larger = ta.length <= tb.length ? tb : ta;
  if (smaller.length < 2) return 0;
  const pool = [...larger];
  let matched = 0;
  for (const token of smaller) {
    const index = pool.findIndex((candidate) => tokensMatch(token, candidate));
    if (index >= 0) {
      matched += 1;
      pool.splice(index, 1);
    }
  }
  return matched / smaller.length;
}

export function normalizeReference(value: string | null | undefined): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function describeDistance(minutes: number): string {
  const rounded = Math.round(minutes);
  if (rounded < 60) {
    return rounded === 1 ? '1 minuto de diferencia' : `${rounded} minutos de diferencia`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) {
    return hours === 1 ? '1 hora de diferencia' : `${hours} horas de diferencia`;
  }
  const days = Math.round(hours / 24);
  return `${days} días de diferencia`;
}

export function bandFor(score: number, ambiguous: boolean, trusted: boolean): MatchBand {
  if (score >= BAND_THRESHOLDS.verified && !ambiguous && trusted) return 'verified';
  if (score >= BAND_THRESHOLDS.review) return 'review';
  return 'no_match';
}

/** Cómo se nombra cada dato en la conclusión. */
const ITEM_NOUNS: Partial<Record<ScoreItem['key'], string>> = {
  amount: 'el valor',
  time: 'la hora',
  account: 'la cuenta',
  payer_name: 'el nombre',
  reference: 'la referencia',
  receipt: 'el comprobante',
};

/** «el valor, la hora y la cuenta». */
export function joinWords(words: string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} y ${words[words.length - 1]}`;
}

/** Palabras de un nombre: con una sola no se identifica a nadie. */
export function nameWordCount(value: string | null | undefined): number {
  return normalizeName(value).length;
}

/** «$ 10.000» en los textos del puntaje. */
export function pesos(value: number): string {
  return `$${value.toLocaleString('es-CO')}`;
}

/** Se leyó un valor en el comprobante y no es el del aviso: los dos, para mostrarlos. */
function receiptAmountDiffers(notice: ScorableNotice, ai: ScoreAiSignals | undefined): string | null {
  return receiptAmountNote(ai?.receipt_amount, notice.amount);
}

/** El mismo texto en Pagos y en Vex. `null`: no se leyó un valor o es el del aviso. */
export function receiptAmountNote(receipt: number | null | undefined, notice: ScorableNotice['amount']): string | null {
  if (receipt == null || isExactAmount(receipt, notice)) return null;
  return `El comprobante dice ${pesos(receipt)} y el aviso del banco ${pesos(notice)}`;
}

/** Este banco nunca envía la referencia: no se muestra como si faltara (QUI-1464). */
function neverSendsReference(noticeBank: string | null | undefined): boolean {
  return !!supportedBank(noticeBank)?.never_sends?.includes('reference');
}

export const SINGLE_NAME_NOTE = 'El cliente solo tiene un nombre; no alcanza para comprobarlo';
export const BANK_NAME_SUGGESTION = 'Elige el banco de la cuenta';

/** «Bancolombia no la envía» o «No viene en el aviso»: que falte la referencia es normal. */
export function missingReferenceNote(noticeBank: string | null | undefined): string {
  const bank = supportedBank(noticeBank);
  return bank?.never_sends?.includes('reference') ? `${bank.name} no la envía` : 'No viene en el aviso';
}

/**
 * Banco del aviso contra el banco de la cuenta de la tienda (T154). `null` si
 * alguno no se reconoce (hay tiendas que escriben ahí el nombre del titular):
 * eso es neutro, igual que «Otro» en la cuenta (QUI-1461). El banco del comprobante es el de quien paga y nunca entra.
 */
export function noticeBankAgrees(
  noticeBank: string | null | undefined,
  accountBank: string | null | undefined,
  accountBankCode?: string | null,
): boolean | null {
  const notice = findBank(noticeBank ?? '');
  const account = findAccountBank({ bank_name: accountBank, bank_code: accountBankCode });
  return notice && account ? notice.code === account.code : null;
}

type Explained = Pick<ScoreItem, 'state' | 'text'>;

/** La cuenta de destino del aviso contra la que declara el pago. */
function explainAccount(payment: ScorablePayment, notice: ScorableNotice): Explained {
  const account = payment.destination_account;
  const byRecipient = neverSendsAccount(notice.bank);
  if (!notice.destination_account_last4 && byRecipient) {
    const name = supportedBank(notice.bank)?.name;
    return { state: 'neutral', text: `${name} no dice a qué cuenta llegó el dinero y no pudimos comprobarla: confírmala tú` };
  }
  if (!notice.destination_account_last4) return { state: 'missing', text: 'El aviso no dice a qué cuenta llegó el dinero' };
  if (!account?.last4) return { state: 'missing', text: 'El pago no tiene registrada la cuenta de destino' };
  if (account.last4 !== notice.destination_account_last4) return { state: 'against', text: 'El dinero llegó a otra cuenta' };
  const sameBank = noticeBankAgrees(notice.bank, account.bank, account.bank_code);
  if (sameBank === false) {
    return { state: 'against', text: 'El aviso es de un banco distinto al de tu cuenta de destino' };
  }
  const text = byRecipient
    ? `El aviso llegó al correo registrado y es tu única cuenta ${supportedBank(notice.bank)?.name}`
    : 'El dinero llegó a tu cuenta de destino';
  return {
    state: 'ok',
    text: notice.bank && needsBankChoice({ bank_name: account.bank, bank_code: account.bank_code }) ? `${text}. No reconocemos su banco: ${lowerFirst(BANK_NAME_SUGGESTION)}` : text,
  };
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Por qué el nombre no sumó. Que falte o que pague otra persona es normal. */
function explainMissingName(customer: string | null, payer: string | null): Explained {
  if (!nameWordCount(payer)) return { state: 'neutral', text: 'Pagador: no viene en el aviso' };
  if (!nameWordCount(customer)) return { state: 'neutral', text: 'El pago no tiene el nombre del cliente para compararlo' };
  if (nameWordCount(customer) < 2) return { state: 'missing', text: SINGLE_NAME_NOTE };
  if (nameWordCount(payer) < 2) return { state: 'missing', text: 'El aviso trae un solo nombre; no alcanza para comprobarlo' };
  return { state: 'against', text: 'El nombre del aviso es distinto al del cliente: pudo pagar otra persona' };
}

function buildConclusion(items: ScoreItem[], notice: ScorableNotice, ai: ScoreAiSignals | undefined): string {
  const nouns = (state: ScoreItem['state']) =>
    items.filter((item) => item.state === state && ITEM_NOUNS[item.key]).map((item) => ITEM_NOUNS[item.key] as string);
  const has = (key: ScoreItem['key'], state: ScoreItem['state']) =>
    items.some((item) => item.key === key && item.state === state);
  const parts: string[] = [];
  const ok = nouns('ok');
  // El comprobante con otro valor se dice aparte, con los dos valores.
  const receipt = items.find((item) => item.key === 'receipt' && item.state === 'against');
  const against = nouns('against').filter((noun) => noun !== ITEM_NOUNS.receipt);
  const missing = nouns('missing');
  if (ok.length) parts.push(`Coincide ${joinWords(ok)}.`);
  if (has('amount', 'partial')) parts.push('El valor es parecido, pero no exacto.');
  if (has('time', 'partial')) parts.push('La hora no es cercana.');
  if (against.length) parts.push(`No coincide ${joinWords(against)}.`);
  if (receipt) parts.push(`${receipt.text}.`);
  if (has('unique', 'against')) parts.push('Hay otro pago o aviso con el mismo valor.');
  if (ai?.fraud) parts.push('El comprobante tiene señales de fraude.');
  if (ai?.reused) parts.push('El comprobante ya se usó en otro pago.');
  if (ai?.scheduled) parts.push('El comprobante es de una transferencia programada.');
  if (missing.length) parts.push(`Falta comprobar ${joinWords(missing)}.`);
  if (has('account', 'neutral')) parts.push(`Confirma tú la cuenta: ${supportedBank(notice.bank)?.name} no la envía.`);
  if (notice.payer_bank) parts.push(`Pagó desde ${notice.payer_bank}.`);
  if (!notice.trusted) parts.push('Falta confirmar que el aviso sea del banco.');
  else if (ai?.ai_read_notice) parts.push('El aviso lo leyó la IA: revísalo antes de validar.');
  return parts.join(' ');
}

/**
 * El mismo puntaje de `scoreCandidate`, dato por dato (T153). Solo explica: los
 * puntos salen de las mismas condiciones; los que suman topan en 100.
 */
function explainScore(input: {
  payment: ScorablePayment;
  notice: ScorableNotice;
  ambiguous: boolean;
  settings: ResolvedAssistantSettings;
  ai?: ScoreAiSignals;
  account: Explained;
  time_points: number;
  distance: string;
  name_matches: boolean;
  reference_matches: boolean;
}): ScoreBreakdown {
  const { payment, notice, ai } = input;
  const W = SCORE_WEIGHTS;
  const items: ScoreItem[] = [];
  const add = (key: ScoreItem['key'], explained: Explained, points: number, max: number, optional = false) =>
    items.push({ key, ...explained, points, max, optional });

  if (isExactAmount(payment.amount, notice.amount)) {
    add('amount', { state: 'ok', text: 'El valor es exacto' }, W.exact_amount, W.exact_amount);
  } else {
    const near = amountMatches(payment.amount, notice.amount, input.settings);
    add(
      'amount',
      near ? { state: 'partial', text: 'El valor es parecido, pero no exacto' } : { state: 'against', text: 'El valor es distinto' },
      0,
      W.exact_amount,
    );
  }

  add(
    'time',
    { state: input.time_points > 0 ? 'ok' : 'partial', text: `Entre el pago y el aviso hay ${input.distance}` },
    input.time_points,
    W.time_10_min,
  );
  add('account', input.account, input.account.state === 'ok' ? W.destination_account : 0, W.destination_account);
  add(
    'unique',
    input.ambiguous
      ? { state: 'against', text: 'Hay otro pago o aviso con el mismo valor en esas horas' }
      : { state: 'ok', text: 'Es el único pago con ese valor en esas horas' },
    input.ambiguous ? 0 : W.unique_candidate,
    W.unique_candidate,
  );

  if (input.name_matches) add('payer_name', { state: 'ok', text: 'El nombre de quien pagó coincide' }, W.payer_name, W.payer_name, true);
  else add('payer_name', explainMissingName(payment.customer_name, notice.payer_name), 0, W.payer_name, true);

  const paymentRef = normalizeReference(payment.receipt_reference) || normalizeReference(ai?.receipt_reference);
  if (input.reference_matches) add('reference', { state: 'ok', text: 'La referencia coincide' }, W.reference, W.reference, true);
  else if (!normalizeReference(notice.reference)) {
    if (!neverSendsReference(notice.bank)) add('reference', { state: 'neutral', text: `Referencia: ${missingReferenceNote(notice.bank)}` }, 0, W.reference, true);
  } else if (!paymentRef) {
    add('reference', { state: 'neutral', text: 'El pago no tiene una referencia para compararla' }, 0, W.reference, true);
  } else add('reference', { state: 'against', text: 'La referencia es distinta' }, 0, W.reference, true);

  const otherAmount = receiptAmountDiffers(notice, ai);
  if (otherAmount) add('receipt', { state: 'against', text: otherAmount }, 0, W.receipt_coherent, true);
  else if (ai?.receipt_coherent) {
    add('receipt', { state: 'ok', text: 'El comprobante coincide con el aviso' }, W.receipt_coherent, W.receipt_coherent, true);
  } else if (input.settings.ai_enabled) {
    const text = ai?.receipt_read
      ? 'Lo leído en el comprobante no alcanza para confirmar este aviso'
      : 'No hay una lectura del comprobante para compararlo';
    add('receipt', { state: 'neutral', text }, 0, W.receipt_coherent, true);
  }

  if (ai?.fraud) add('fraud', { state: 'against', text: 'El comprobante tiene señales de fraude' }, W.fraud_penalty, 0);

  return {
    conclusion: buildConclusion(items, notice, ai),
    items,
    verified_from: BAND_THRESHOLDS.verified,
  };
}

export function scoreCandidate(input: {
  payment: ScorablePayment;
  notice: ScorableNotice;
  ambiguous: boolean;
  settings: ResolvedAssistantSettings;
  ai?: ScoreAiSignals;
}): NoticeCandidate {
  const { payment, notice, ambiguous, settings, ai } = input;
  const positives: string[] = [];
  const negatives: string[] = [];
  let score = 0;

  if (isExactAmount(payment.amount, notice.amount)) {
    score += SCORE_WEIGHTS.exact_amount;
    positives.push('valor exacto');
  } else if (amountMatches(payment.amount, notice.amount, settings)) {
    positives.push('valor dentro de la tolerancia, no exacto');
  } else {
    negatives.push('valor distinto');
  }

  const distanceMinutes =
    Math.abs(notice.occurred_at.getTime() - payment.registered_at.getTime()) / MS_PER_MINUTE;
  let timePoints = 0;
  if (distanceMinutes <= 10) timePoints = SCORE_WEIGHTS.time_10_min;
  else if (distanceMinutes <= 60) timePoints = SCORE_WEIGHTS.time_1_hour;
  score += timePoints;
  positives.push(describeDistance(distanceMinutes));

  const account = explainAccount(payment, notice);
  if (account.state === 'ok') {
    score += SCORE_WEIGHTS.destination_account;
    positives.push('cuenta de destino coincide');
  } else if (account.state === 'against') negatives.push(lowerFirst(account.text));

  const nameMatches = nameSimilarity(payment.customer_name, notice.payer_name) >= NAME_SIMILARITY_MIN;
  if (nameMatches) {
    score += SCORE_WEIGHTS.payer_name;
    positives.push('nombre coincide');
  }

  const receiptRef = normalizeReference(payment.receipt_reference);
  let referenceMatches = false;
  if (receiptRef && receiptRef === normalizeReference(notice.reference)) {
    referenceMatches = true;
    score += SCORE_WEIGHTS.reference;
    positives.push('referencia coincide');
  }

  // QUI-1197 F4 (H4): la IA solo aporta señales, cada una explicada. Con `ai`
  // ausente este bloque no ejecuta nada y el resultado es el de antes.
  const aiSignals: string[] = [];
  if (ai) {
    if (ai.receipt_coherent) {
      score += SCORE_WEIGHTS.receipt_coherent;
      aiSignals.push('comprobante coherente');
    }
    // La referencia que escribió el cliente manda; la leída por la IA solo la
    // reemplaza si el pago no trae ninguna (misma regla).
    const aiRef = normalizeReference(ai.receipt_reference);
    if (!receiptRef && aiRef && aiRef === normalizeReference(notice.reference)) {
      referenceMatches = true;
      score += SCORE_WEIGHTS.reference;
      aiSignals.push('referencia del comprobante coincide');
    }
    if (ai.fraud) {
      aiSignals.push('señales de fraude en el comprobante');
    }
    if (ai.reused) aiSignals.push('comprobante ya usado en otro pago');
    if (ai.scheduled) aiSignals.push('transferencia programada');
    if (ai.ai_read_notice) aiSignals.push('aviso leído con IA: solo sugiere');
  }

  if (!ambiguous) {
    score += SCORE_WEIGHTS.unique_candidate;
  } else {
    negatives.push('otro pago con el mismo valor en la ventana');
  }
  if (!notice.trusted) negatives.push('aviso no confiable');
  const otherAmount = receiptAmountDiffers(notice, ai);
  if (otherAmount) negatives.push(lowerFirst(otherAmount));

  // El tope va antes de restar: los refuerzos nunca tapan una señal de fraude.
  score = Math.min(score, 100) + (ai?.fraud ? SCORE_WEIGHTS.fraud_penalty : 0);
  score = clamp(Math.round(score), 0, 100);
  const text = [...positives, ...aiSignals, ...negatives].join(', ');

  // Banda: `bandFor` sigue exigiendo aviso confiable y sin ambigüedad para
  // «verified». La IA nunca la sube: un aviso leído por IA o un comprobante con
  // señales de fraude topan en «review»; reutilizado o programado → «alert».
  let band = bandFor(score, ambiguous, notice.trusted);
  // Los refuerzos no tapan una diferencia de dinero: sin el valor exacto, o si el
  // aviso es de otra cuenta u otro banco, o el comprobante dice otro valor, lo revisa una persona. «Verificado»
  // habilita la validación en lote, que confirma el pago por su valor completo.
  const differs = !isExactAmount(payment.amount, notice.amount) || account.state === 'against' || !!otherAmount;
  // QUI-1450: si el banco nunca dice la cuenta y no se comprobó, lo decide una persona.
  const unproven = neverSendsAccount(notice.bank) && !notice.destination_account_last4;
  if ((differs || unproven) && band === 'verified') band = 'review';
  if (ai) {
    if ((ai.ai_read_notice || ai.fraud) && band === 'verified') band = 'review';
    if (ai.reused || ai.scheduled) band = 'alert';
  }

  const candidate: NoticeCandidate = {
    notice_id: notice.id,
    payment_ref: payment.ref,
    score,
    band,
    explanation: text.charAt(0).toUpperCase() + text.slice(1),
    ambiguous,
    // H10 r3: un aviso leído con IA (formato desconocido) nunca sale como confiable.
    trusted: notice.trusted && !ai?.ai_read_notice,
    trust_label: notice.trusted ? null : UNTRUSTED_NOTICE_LABEL,
    breakdown: explainScore({
      payment,
      notice,
      ambiguous,
      settings,
      ai,
      account,
      time_points: timePoints,
      distance: describeDistance(distanceMinutes),
      name_matches: nameMatches,
      reference_matches: referenceMatches,
    }),
  };
  if (notice.payer_bank) candidate.payer_bank = notice.payer_bank;
  if (ai) {
    if (aiSignals.length) candidate.ai_signals = aiSignals;
    if (ai.ai_read_notice) {
      candidate.ai_read_notice = true;
      if (notice.trusted) candidate.trust_label = AI_READ_NOTICE_LABEL;
    }
  }
  return candidate;
}
