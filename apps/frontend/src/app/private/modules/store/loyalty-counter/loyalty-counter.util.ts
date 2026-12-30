import type {
  LoyaltyPreview,
  LoyaltyPrize,
  LoyaltyReason,
  LoyaltyReasonFacts,
  LoyaltySaleResult,
  LoyaltySaleLine,
  PreparedLoyaltyReward,
} from './loyalty-counter.model';

type Money = (value: number) => string;

const CARD_CODE = /^VXF[0-9A-HJKMNP-TV-Z]{16}$/;
const REWARD_CODE = /^PREMIO-[A-Z2-9]{8}$/;

/** Lo que trae el QR de una tarjeta de fidelidad. Ningún otro código tiene esta forma. */
export const isLoyaltyCardCode = (code: string): boolean => CARD_CODE.test(code.trim().toUpperCase());

/** El código es de un premio, no de un cupón cualquiera. */
export const isLoyaltyRewardCode = (code: string | null | undefined): boolean =>
  REWARD_CODE.test(code ?? '');

/** ¿El teléfono guardado sirve para la tarjeta? En Colombia, un celular; de otro país, con su `+`. */
export function isCardPhone(phone: string | null | undefined): boolean {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (/^(57)?3\d{9}$/.test(digits)) return true;
  return /^\s*\+(?!57)/.test(phone ?? '') && digits.length >= 10 && digits.length <= 15;
}

/** ¿Ya está en la venta el producto del premio? */
export const hasRewardProduct = (
  lines: ReadonlyArray<LoyaltySaleLine>,
  { product_id, variant_id }: Pick<PreparedLoyaltyReward, 'product_id' | 'variant_id'>,
): boolean =>
  product_id == null ||
  lines.some(
    (line) => line.product_id === product_id && (variant_id == null || line.variant_id === variant_id),
  );

export function prizeText(prize: LoyaltyPrize, money: Money): string {
  const value = Number(prize.reward_value ?? 0);
  switch (prize.reward_type) {
    case 'product':
      return `${prize.product_name ?? 'Producto'} gratis`;
    case 'percent': {
      const cap = Number(prize.max_discount ?? 0);
      return `${value} % de descuento${cap > 0 ? `, hasta ${money(cap)}` : ''}`;
    }
    case 'store_credit':
      return `${money(value)} de saldo a favor`;
    default:
      return `${money(value)} de descuento`;
  }
}

/** Por qué la venta no suma sello; `null` si no hay nada que explicar. */
export function reasonText(
  reason: LoyaltyReason | null,
  facts: LoyaltyReasonFacts | null,
  money: Money,
  now = Date.now(),
): string | null {
  switch (reason) {
    case 'below_minimum':
      return facts ? `No suma: compra menor a ${money(facts.min_purchase)}` : 'No suma: compra menor al mínimo';
    case 'below_amount':
      return facts?.amount_per_stamp
        ? `No suma: compra menor a ${money(facts.amount_per_stamp)}`
        : 'No suma: compra menor al mínimo';
    case 'cooldown':
      return facts?.last_stamp_at
        ? `No suma: ya sumó un sello ${timeAgo(new Date(facts.last_stamp_at).getTime(), now)}`
        : 'No suma: ya sumó un sello hace poco';
    case 'no_products':
      return 'No suma: esta venta no lleva productos que den sello';
    case 'zero_sale':
      return 'No suma: la venta quedó en cero';
    case 'card_full':
      return 'Su tarjeta está completa: usa el premio para empezar otra';
    case 'card_blocked':
      return 'No suma: su tarjeta está bloqueada';
    case 'program_inactive':
    case 'no_program':
      return 'No suma: la tarjeta de fidelidad está en pausa';
    case 'before_program':
    case 'before_card':
      return 'No suma: la compra es anterior a su tarjeta';
    default:
      return null;
  }
}

export function timeAgo(then: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - then) / 60_000));
  if (minutes < 1) return 'hace un momento';
  if (minutes < 60) return `hace ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `hace ${hours} ${hours === 1 ? 'hora' : 'horas'}`;
  const days = Math.floor(hours / 24);
  return `hace ${days} ${days === 1 ? 'día' : 'días'}`;
}

/** ¿La venta completa la tarjeta? */
export const completesCard = ({ stamps, card }: Pick<LoyaltyPreview, 'stamps' | 'card'>): boolean =>
  card != null && stamps > 0 && card.stamps_balance + stamps >= card.stamps_required;

export const stampsText = (stamps: number): string => `${stamps} ${stamps === 1 ? 'sello' : 'sellos'}`;

/** Lo que dejó una venta cobrada: «Sumó 1 sello» o por qué no sumó. */
export function saleHeadline(sale: LoyaltySaleResult, money: Money): string {
  if (sale.stamps > 0) return `Sumó ${stampsText(sale.stamps)}`;
  return (
    reasonText(sale.reason, sale.reason_facts, money)?.replace('No suma:', 'No sumó:') ??
    'Esta venta no sumó sellos'
  );
}

/** Lo mismo en una línea, para el aviso de la mesa. `null` si la venta no tiene tarjeta. */
export function saleSummary(sale: LoyaltySaleResult, money: Money): string | null {
  if (sale.status !== 'done' || !sale.card) return null;
  const balance = Math.max(0, sale.card.stamps_balance);
  const progress = `Tarjeta de fidelidad: ${balance} de ${sale.card.stamps_required}`;
  const won = sale.rewards.map((reward) => `Ganó: ${prizeText(reward, money)}`);
  return [saleHeadline(sale, money), progress, ...won].join('. ');
}
