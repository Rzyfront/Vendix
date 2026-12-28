import {
  nameSimilarity,
  nameWordCount,
  NAME_SIMILARITY_MIN,
  normalizeReference,
  noticeBankAgrees,
} from '../services/payment-scoring';
import { lastDigits } from '../services/payment-matching.service';
import { neverSendsAccount, supportedBank } from '../payment-validation.types';
import type { ReceiptHandoffReading } from '../contracts/receipt-handoff.contract';
import type { PaymentCheckDifference, PaymentCheckNoAnswer } from '../contracts/payment-check.contract';

/** Aviso del banco tal como lo mira la consulta (ya acotado a la tienda). */
export interface CheckNotice {
  id: number;
  status: string;
  parse_status: string;
  signature_verified: boolean;
  forwarder_authorized: boolean;
  bank: string | null;
  amount: number;
  occurred_at: Date;
  payer_name: string | null;
  payer_bank: string | null;
  reference: string | null;
  destination_account_last4: string | null;
  /** Correo por el que entró (QUI-1467). */
  source_id?: number | null;
  use: { source_type: string; source_id: number; used_at: Date; used_by_user_id: number | null } | null;
}

/** Cuenta donde la tienda recibe. */
export interface CheckAccount {
  account_number: string | null;
  bre_b_key?: string | null;
  bank_name: string | null;
  bank_code: string | null;
}

export interface CheckQuestion {
  amount: number;
  asked_at: Date | null;
  reading: ReceiptHandoffReading | null;
  /** Venta por la que se pregunta, si se indicó. */
  payment_ref?: string | null;
}

export type CheckDecision =
  | { status: 'confirmed'; notice: CheckNotice }
  /** `maybe_other`: hay uno igual ya usado, pero el preguntado puede ser otro que aún no llega. */
  | { status: 'already_used'; notice: CheckNotice; maybe_other?: boolean }
  | { status: 'several_matches'; matches: PaymentCheckNoAnswer['matches'] }
  | { status: 'mismatch'; notice: CheckNotice | null; differences: PaymentCheckDifference[] }
  | { status: 'pending'; untrusted: boolean };

/** Una referencia más corta se repite entre clientes distintos. */
const MIN_REFERENCE = 6;
const MAX_MATCHES = 5;
const SAME_PAYER_MS = 10 * 60_000;
/** La hora de la foto y la del banco no son exactas: a esta distancia, dos pagos iguales se confunden. */
const CLOSE_MS = 3 * 60_000;

export const bankLabel = (bank: string | null): string => supportedBank(bank)?.name ?? bank ?? 'Banco';

/** El dinero llegó a una cuenta de la tienda (o a su banco, si el aviso nunca dice la cuenta). */
export function reachesStore(notice: Pick<CheckNotice, 'bank' | 'destination_account_last4'>, accounts: CheckAccount[]): boolean {
  if (notice.destination_account_last4) {
    return accounts.some((a) => lastDigits(a.account_number) === notice.destination_account_last4);
  }
  return neverSendsAccount(notice.bank) && accounts.some((a) => noticeBankAgrees(notice.bank, a.bank_name, a.bank_code) === true);
}

/** Un aviso que espera tienda: si no dice la cuenta, basta con que no sea de un banco que la tienda no usa. */
export function heldReachesStore(notice: Pick<CheckNotice, 'bank' | 'destination_account_last4'>, accounts: CheckAccount[]): boolean {
  if (notice.destination_account_last4) return reachesStore(notice, accounts);
  return accounts.some((a) => noticeBankAgrees(notice.bank, a.bank_name, a.bank_code) !== false);
}

/** Las cuentas a las que dice la foto que se envió, por su número o su llave Bre-B; todas si no lo dice o no es ninguna. */
export function receiptAccounts(reading: ReceiptHandoffReading | null, accounts: CheckAccount[]): CheckAccount[] {
  const shown = reading?.destination_account_last4;
  const own = shown ? accounts.filter((a) => endsIn(a, shown)) : [];
  return own.length ? own : accounts;
}

/** Lo único que confirma: aviso leído por plantilla, firmado, del correo autorizado y con cuenta comprobada. */
export function isAuthentic(notice: CheckNotice): boolean {
  return (
    notice.parse_status === 'template' &&
    notice.signature_verified &&
    notice.forwarder_authorized &&
    !!notice.destination_account_last4
  );
}

export const isFree = (notice: CheckNotice): boolean => notice.status === 'unassigned' && !notice.use && isAuthentic(notice);

const sameReference = (reading: ReceiptHandoffReading | null, notice: CheckNotice): boolean => {
  const asked = normalizeReference(reading?.reference);
  return asked.length >= MIN_REFERENCE && asked === normalizeReference(notice.reference);
};

/**
 * Decide con los avisos de la tienda dentro de la ventana. No adivina: con dos
 * avisos posibles devuelve las opciones, y nunca dice que hay otra transferencia
 * parecida sin la misma referencia o el mismo pagador.
 */
export function decideCheck(question: CheckQuestion, all: CheckNotice[], accounts: CheckAccount[]): CheckDecision {
  const { reading, asked_at } = question;
  // La cuenta de destino manda: lo que entró a otra cuenta de la tienda es de otra persona.
  const destination = receiptAccounts(reading, accounts);
  const notices = destination === accounts ? all : all.filter((n) => reachesStore(n, destination));
  let same = notices.filter((n) => Math.abs(n.amount - question.amount) < 0.01);

  // La persona dio la misma hora del aviso.
  if (!reading && asked_at) {
    const minute = Math.floor(asked_at.getTime() / 60_000);
    const sameMinute = same.filter((n) => Math.floor(n.occurred_at.getTime() / 60_000) === minute);
    if (sameMinute.length === 1) same = sameMinute;
  }
  const byReference = same.filter((n) => sameReference(reading, n));
  if (byReference.length) same = byReference;
  // Lo que la propia foto niega pesa más que un aviso parecido, que puede ser de otra persona.
  else if (reading?.rejected || reading?.scheduled) return { status: 'pending', untrusted: false };
  else if (reading?.destination_account_last4 && accounts.length && !accounts.some((a) => endsIn(a, reading.destination_account_last4))) {
    return {
      status: 'mismatch',
      notice: null,
      differences: [{ field: 'destination_account', asked: reading.destination_account_last4, bank: null }],
    };
  }

  const free = same.filter(isFree);
  const used = same.filter((n) => n.use && isAuthentic(n));
  const distance = (n: CheckNotice) => (asked_at ? Math.abs(n.occurred_at.getTime() - asked_at.getTime()) : 0);
  const byNearest = [...used].sort((a, b) =>
    asked_at ? distance(a) - distance(b) : b.occurred_at.getTime() - a.occurred_at.getTime(),
  );
  const nearestUsed = byNearest[0];

  if (!free.length && nearestUsed) {
    const own = byNearest.find((n) => n.use && `${n.use.source_type}:${n.use.source_id}` === question.payment_ref);
    if (own || byReference.length) return { status: 'already_used', notice: own ?? nearestUsed };
    // Con la hora de la foto lejos del usado, son dos pagos distintos: el de esta persona no ha llegado.
    if (!reading || distance(nearestUsed) <= CLOSE_MS) return { status: 'already_used', notice: nearestUsed, maybe_other: true };
  }
  // Con foto, un aviso usado puede ser justo el de ESTA transferencia, y también el libre: elige la persona.
  if (reading && free.length && nearestUsed) {
    const nearestFree = Math.min(...free.map(distance));
    const candidates = byNearest.filter((n) => distance(n) <= nearestFree + CLOSE_MS);
    if (candidates.length) return several([...free, ...candidates].sort((a, b) => distance(a) - distance(b)).slice(0, MAX_MATCHES));
  }
  // Una foto sin hora puede ser vieja: la persona dice si es ese pago.
  const undated = !!reading && !asked_at && !byReference.length;
  if (free.length === 1 && !undated) return { status: 'confirmed', notice: free[0] };
  if (free.length) return several(free);

  const other = reading ? otherAmount(question, notices) : null;
  if (other) {
    return {
      status: 'mismatch',
      notice: other,
      differences: [{ field: 'amount', asked: String(question.amount), bank: String(other.amount) }],
    };
  }
  return { status: 'pending', untrusted: same.some((n) => !used.includes(n)) };
}

function several(notices: CheckNotice[]): CheckDecision {
  return {
    status: 'several_matches',
    matches: [...notices]
      .sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime() || a.id - b.id)
      .slice(0, MAX_MATCHES)
      .map((n) => ({
        notice_id: n.id,
        occurred_at: n.occurred_at.toISOString(),
        payer_name: n.payer_name,
        bank: bankLabel(n.bank),
        used: !!n.use,
      })),
  };
}

/** Misma referencia, o mismo pagador a la misma hora, con otro valor. */
function otherAmount({ amount, asked_at, reading }: CheckQuestion, notices: CheckNotice[]): CheckNotice | null {
  const samePayer = (n: CheckNotice) =>
    !!asked_at &&
    Math.abs(n.occurred_at.getTime() - asked_at.getTime()) <= SAME_PAYER_MS &&
    nameWordCount(reading?.payer_name) >= 2 &&
    nameSimilarity(reading?.payer_name, n.payer_name) >= NAME_SIMILARITY_MIN;
  const found = notices.filter((n) => isFree(n) && Math.abs(n.amount - amount) >= 0.01 && (sameReference(reading, n) || samePayer(n)));
  return found.length === 1 ? found[0] : null;
}

const endsIn = (account: CheckAccount, last4: string | null): boolean =>
  lastDigits(account.account_number) === last4 || lastDigits(account.bre_b_key) === last4;
