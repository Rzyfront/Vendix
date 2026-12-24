import { NIGHT_NOT_SLEPT_REASON } from '../../hospitality/reservations/folio/night-release-reasons';

/**
 * QUI-1349 — groups the free text saved when something is cancelled or
 * refunded. The saved text is never changed: it is only read into one of these
 * groups, so old hand-written reasons («no la quiere», «cambio») add up with
 * the ones picked from the list.
 *
 * The labels a person picks live in the frontend
 * (`shared/constants/cancel-reasons.constant.ts` and `REFUND_REASON_PRESETS`)
 * and must be in `PICKED_REASONS`.
 */
export const REVERSAL_REASON_CATEGORIES = [
  'customer_change',
  'service_error',
  'out_of_stock',
  'delay',
  'bad_condition',
  'duplicate',
  'test',
  'other',
  'automatic',
  'none',
] as const;

export type ReversalReasonCategory = (typeof REVERSAL_REASON_CATEGORIES)[number];

export const REVERSAL_REASON_LABELS: Record<ReversalReasonCategory, string> = {
  customer_change: 'Cliente cambió de opinión',
  service_error: 'Error al tomar o cobrar el pedido',
  out_of_stock: 'Agotado',
  delay: 'Demora',
  bad_condition: 'Producto en mal estado',
  duplicate: 'Pedido o cobro doble',
  test: 'Prueba',
  other: 'Otro',
  automatic: 'Automática del sistema',
  none: 'Sin motivo',
};

/** Lowercase, without accents and with single spaces. */
export function normalizeReason(text: string | null | undefined): string {
  return (text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Texts the system writes by itself, or that say nothing about the cause. */
const NO_REASON = new Set([
  'cancelado',
  'cancelada',
  'cancelar',
  'cancelacion',
  'cancelado en cocina',
  'cancelada desde el listado de ordenes',
  'cancelado desde panel de administracion',
  'legacy: cancelacion via removeitem',
  'devolucion',
  'reembolso',
  'sin motivo',
  'ninguno',
  'na',
  'n/a',
]);

/** Emptying the POS cart cancels its order with this text plus the order number. */
const POS_CART_EMPTIED = 'liberada desde el pos al vaciar el carrito';

/** Early departure: the system voids the nights the guest will not sleep. */
const NIGHT_NOT_SLEPT = normalizeReason(NIGHT_NOT_SLEPT_REASON);

/**
 * Reasons picked from a list, already normalized. The picked reason decides the
 * group: the comment after it («Demora: ya no hay tiempo») never changes it.
 */
const PICKED_REASONS: ReadonlyMap<string, ReversalReasonCategory> = new Map<
  string,
  ReversalReasonCategory
>([
  ['cliente cambio de opinion', 'customer_change'],
  ['error del mesero', 'service_error'],
  ['pedido equivocado', 'service_error'],
  ['agotado', 'out_of_stock'],
  ['demora', 'delay'],
  ['plato en mal estado', 'bad_condition'],
  ['producto en mal estado', 'bad_condition'],
  ['pedido doble', 'duplicate'],
  ['cobro o pedido doble', 'duplicate'],
  ['prueba', 'test'],
  ['otro', 'other'],
  // Previous lists, already saved in orders.
  ['error de mesero', 'service_error'],
  ['cliente cancelo', 'customer_change'],
  ['producto agotado', 'out_of_stock'],
  ['demora en la preparacion', 'delay'],
  ['demora en la entrega', 'delay'],
  ['producto defectuoso', 'bad_condition'],
  ['cliente insatisfecho', 'bad_condition'],
]);

/** For free text. Order matters: the first rule that matches wins. */
const RULES: ReadonlyArray<[ReversalReasonCategory, RegExp]> = [
  ['automatic', /cancelacion automatica|no completado en \d+ hora|pago rechazado|la cuenta de la mesa se cobro de otra forma/],
  ['other', /^otr[oa]s?\b/],
  ['test', /\b(pruebas?|probando|test(ing|eo)?|qa|e2e|demo)\b/],
  ['duplicate', /\bdobles?\b|duplicad|repetid|dos veces/],
  ['out_of_stock', /agotad|\bno (hay|habia|tenemos|teniamos|queda|quedan|quedaba)\b|sin (stock|existencia|inventario)|se acab(o|aron)|se termino/],
  ['delay', /demor|tardanza|\btard(o|aron|a|e)\b|mucho tiempo|muy lent/],
  ['bad_condition', /mal estado|danad|defectuos|\bmosca|\bfri[oa]s?\b|\bcrud[oa]s?\b|quemad|cabello|vencid|se cayo|\bcayo\b|calidad|insatisfech|mal sabor|salad[oa]/],
  ['service_error', /\berror|equivo[cq]|incorrect|\bmal (digitad|marcad|tomad|pedid|cobrad)|no era|digitad/],
  ['customer_change', /cambi(o|ar|aron) de (opinion|idea|parecer|producto|plato|pedido)|^cambi(o|ar|a)$|\bno (lo|la|los|las)? ?(quier|quis|queri|dese)|\bya no\b|arrepinti|desisti|\bse (fue|fueron)\b|no (le|les) gust|cliente (cancelo|cancela|no|se|cambi|pidio|decidio)|lo cambi/],
];

export function classifyReversalReason(
  text: string | null | undefined,
): ReversalReasonCategory {
  const reason = normalizeReason(text);
  if (!reason || !/[a-z]/.test(reason) || NO_REASON.has(reason)) return 'none';
  if (reason.startsWith(POS_CART_EMPTIED)) return 'none';
  if (reason === NIGHT_NOT_SLEPT) return 'automatic';
  const picked = PICKED_REASONS.get(reason.split(':', 1)[0].trim());
  if (picked) return picked;
  for (const [category, pattern] of RULES) {
    if (pattern.test(reason)) return category;
  }
  return 'other';
}

/** Written by hand but without meaning: «asdf», «xxx», «...», «kk». */
export function isMeaninglessReason(text: string | null | undefined): boolean {
  const reason = normalizeReason(text).replace(/^otr[oa]s?\s*[:.,-]?\s*/, '');
  const raw = normalizeReason(text);
  if (!raw) return false;
  const letters = reason.replace(/[^a-z]/g, '');
  if (letters.length < 3) return true;
  if (/^(.)\1+$/.test(letters)) return true;
  if (!/[aeiou]/.test(letters)) return true;
  return /^(asd|sdf|dfg|qwe|wer|zxc|jkl|hjk)[a-z]{0,5}$/.test(letters);
}

/** Support or clean-up work written in the reason itself. */
export function isSupportReason(text: string | null | undefined): boolean {
  return /\bsoporte\b|masiv|\blimpieza (de )?(soporte|datos|ordenes|pedidos|cuentas|ventas|pruebas?)\b|depuraci|cleanup/.test(normalizeReason(text));
}

/** Written by the system itself (`…: cancelación automática`, nights not slept), never by a person. */
export function isSystemReason(text: string | null | undefined): boolean {
  const reason = normalizeReason(text);
  return reason === NIGHT_NOT_SLEPT || /: cancelacion automatica$/.test(reason);
}
