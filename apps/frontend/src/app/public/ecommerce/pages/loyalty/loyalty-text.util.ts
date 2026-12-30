import type { LoyaltyProgramView, LoyaltyReward } from './loyalty-public.service';

type Money = (value: number) => string;

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** «Hamburguesa gratis», «10 % de descuento (hasta $20.000)»… */
export function rewardText(reward: LoyaltyReward, money: Money): string {
  const value = reward.value ?? 0;
  switch (reward.type) {
    case 'product':
      return `${reward.name ?? 'Producto'} gratis`;
    case 'percent':
      return `${value} % de descuento${reward.max_discount ? ` (hasta ${money(reward.max_discount)})` : ''}`;
    case 'fixed':
      return `${money(value)} de descuento`;
    case 'store_credit':
      return `${money(value)} de saldo a favor`;
  }
}

/** Los sellos con que empieza. Vacío: ninguno. */
export const welcomeText = (stamps: number): string =>
  stamps > 0 ? `Empiezas con ${stamps === 1 ? 'un sello' : `${stamps} sellos`} de regalo.` : '';

/** Los rechazos que el texto general le explica al cajero, dichos a quien compra. Los demás salen de `ERROR_MESSAGES`. */
const REWARD_ERRORS: Record<string, string> = {
  LOYALTY_REWARD_TAKEN: 'Este premio ya se usó o está apartado en otro pedido. Si no terminaste de pagarlo, se libera cuando ese pedido se cancele.',
  LOYALTY_REWARD_EXPIRED: 'Este premio venció. Quítalo para seguir con tu pedido.',
  LOYALTY_REWARD_OTHER_CUSTOMER: 'Este premio es de otra persona. Solo puede usarlo el dueño de la tarjeta.',
  LOYALTY_REWARD_SIGN_IN:
    'Para usar tus premios en línea entra con tu cuenta, o muestra tu tarjeta una vez en la caja y haz el pedido con el mismo celular de la tarjeta.',
  LOYALTY_REWARD_CARD_BLOCKED: 'Tu tarjeta de fidelidad está bloqueada. Pregunta en la tienda.',
  LOYALTY_REWARD_STORE_CREDIT: 'Este premio ya está en tu saldo a favor.',
  LOYALTY_REWARD_PRODUCT_MISSING: 'Agrega a tu pedido el producto del premio.',
};
export const rewardErrorText = (code: string | null | undefined): string | null =>
  (code && REWARD_ERRORS[code]) || null;

/** Cómo se gana un sello, en una frase. */
export function earnText({ earn }: Pick<LoyaltyProgramView, 'earn'>, money: Money): string {
  const minimum = earn.min_purchase > 0 ? ` desde ${money(earn.min_purchase)}` : '';
  switch (earn.mode) {
    case 'amount':
      return `Cada ${money(earn.amount_per_stamp ?? 0)} en una compra${minimum} te da un sello.`;
    case 'product':
      return `Cada producto de la promoción, en compras${minimum || ' de cualquier valor'}, te da un sello.`;
    default:
      return `Cada compra${minimum} te da un sello.`;
  }
}

function waitText(minutes: number): string {
  return minutes % 60 === 0 ? plural(minutes / 60, 'hora', 'horas') : plural(minutes, 'minuto', 'minutos');
}

/** `2027-07-05` → `05/07/2027`: ya viene en la hora de la tienda. */
const dayText = (day: string): string => day.split('-').reverse().join('/');

/** Hasta cuándo se suman sellos. Vacío: sin fecha de fin. */
export function endText({ ends_on, ended }: Pick<LoyaltyProgramView, 'ends_on' | 'ended'>): string {
  if (!ends_on) return '';
  const day = dayText(ends_on);
  return ended
    ? `Terminó el ${day}. Ya no se suman sellos; los premios ganados valen hasta su fecha.`
    : `Termina el ${day}, el último día para sumar sellos. Los premios ganados valen hasta su fecha.`;
}

/** Las reglas de la tienda que la persona debe conocer antes de aceptar. */
export function programRules(program: LoyaltyProgramView, money: Money): string[] {
  const { earn, reward } = program;
  const end = endText(program);
  return [
    earnText(program, money),
    ...(earn.mode !== 'purchase' && earn.max_stamps_per_sale > 0
      ? [`Máximo ${plural(earn.max_stamps_per_sale, 'sello', 'sellos')} por compra.`]
      : []),
    ...(earn.cooldown_minutes > 0
      ? [`Entre una compra con sello y la siguiente deben pasar ${waitText(earn.cooldown_minutes)}.`]
      : []),
    reward.type === 'store_credit'
      ? 'Cuando completes la tarjeta, tu premio entra a tu saldo a favor en la tienda y no vence.'
      : `Cuando completes la tarjeta tienes ${plural(reward.claim_days, 'día', 'días')} para usar tu premio.`,
    ...(program.inactivity_months
      ? [`Tus sellos vencen si pasas ${plural(program.inactivity_months, 'mes', 'meses')} sin comprar.`]
      : []),
    ...(program.starts_on ? [`Vigente desde el ${dayText(program.starts_on)}.`] : []),
    ...(end ? [end] : []),
    ...(program.program_terms ? [program.program_terms] : []),
  ];
}

const MOVEMENTS: Record<string, string> = {
  welcome: 'Sello de regalo',
  purchase: 'Compra',
  double_stamp: 'Sello doble',
  reversal: 'Compra devuelta',
  complete: 'Tarjeta completa',
  reward_void: 'Premio anulado',
  manual: 'Ajuste de la tienda',
  expire: 'Sellos vencidos',
  campaign_close: 'Fin de la promoción',
};
export const movementText = (kind: string): string => MOVEMENTS[kind] ?? 'Movimiento';
