import { formatMoney } from '../../../domains/store/documents/templates/template-tokens';
import type { RewardEstimate } from '../../../domains/store/loyalty/programs/program-rules';
import type { ToolPreview } from '../interfaces/tool.interface';
import { refusedWrite, toolFailure, toolNextStep } from '../tool-error-guide';

/**
 * QUI-1492 — lo común de las herramientas de la tarjeta de fidelidad.
 *
 * El área `loyalty` se le ofrece a cada tienda por separado: su módulo registra la
 * disponibilidad y, con el interruptor de Vendix apagado, ninguna aparece.
 */
export const LOYALTY_TOOL_DOMAIN = 'loyalty';
/** Dónde lo ve la persona. */
export const LOYALTY_SCREEN = 'Marketing › Fidelidad';

const LINK = /\b(?:https?:\/\/|www\.)\S+/gi;
/** Un celular de Colombia, con o sin indicativo, o uno internacional con `+`. */
const PHONE =
  /(?<![\w.$-])(?:(?:\+?57[\s.-]?)?3\d{2}(?:[\s.-]?\d){7}|\+\d(?:[\s.-]?\d){7,14})(?![\s.-]?\d)/g;

/**
 * Los textos libres (condiciones, motivos, nombres) pueden traer un enlace o un celular.
 * De aquí no sale ninguno.
 */
export function conceal<T>(value: T): T {
  if (typeof value === 'string') {
    return value
      .replace(LINK, '(enlace oculto)')
      .replace(PHONE, (phone) => `••• ${phone.replace(/\D/g, '').slice(-4)}`) as T;
  }
  if (value instanceof Date || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(conceal) as T;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, conceal(item)])) as T;
}

const CONCEALED = 'Aquí un enlace o un celular sale tapado; al aprobar se guarda completo.';

/** La vista previa, y el aviso de que se aprueba un texto que no se ve completo. */
export function concealPreview(preview: ToolPreview): ToolPreview {
  const shown = conceal(preview);
  const hides = preview.changes.some(({ to }, at) => to !== shown.changes[at].to);
  return hides ? { ...shown, message: [shown.message, CONCEALED].filter(Boolean).join(' ') } : shown;
}

export const loyaltyAnswer = (body: Record<string, unknown>): string => JSON.stringify(conceal(body));

/** Un rechazo que la propia herramienta conoce: no se escribió nada. */
export const loyaltyRefusal = (error: string, next_step?: string): string =>
  loyaltyAnswer({
    error,
    error_code: 'INVALID_ARGS',
    next_step: next_step ?? toolNextStep(null, LOYALTY_TOOL_DOMAIN),
  });

export const loyaltyReadFailure = (error: unknown): string => loyaltyAnswer({ ...toolFailure(error, LOYALTY_TOOL_DOMAIN) });

export const loyaltyWriteFailure = (error: unknown): string =>
  loyaltyAnswer({
    ...refusedWrite(error, 'No se cambió nada. Mira cómo está hoy con get_loyalty_program antes de proponerlo de nuevo.'),
  });

export function loyaltyPreviewFailure(target: string, error: unknown): ToolPreview {
  const failure = toolFailure(error, LOYALTY_TOOL_DOMAIN);
  return loyaltyPreviewError(target, failure.error, failure.error_code);
}

export const loyaltyPreviewError = (target: string, message: string, errorCode?: string): ToolPreview =>
  conceal({
    status: 'error' as const,
    target,
    changes: [],
    message,
    domain: LOYALTY_TOOL_DOMAIN,
    ...(errorCode && { errorCode }),
  });

export const plural = (value: number, one: string, many: string): string => `${value} ${value === 1 ? one : many}`;

const COST_BASIS: Record<RewardEstimate['cost_basis'], string> = {
  cost: 'según el costo del producto',
  price: 'según su precio de venta, porque el producto no tiene costo registrado',
  value: 'según el valor del premio',
};

/** Lo que cuesta entregar un premio. Las ventas van redondeadas: son un promedio. */
export function rewardCostText(estimate: RewardEstimate | null, currency: string): string {
  if (!estimate) return 'Sin datos para calcularlo';
  const money = (amount: number) => formatMoney(amount, currency);
  const each = `Cerca de ${money(estimate.reward_cost)} por premio, ${COST_BASIS[estimate.cost_basis]}`;
  if (!estimate.sales_per_reward) return each;
  const step = estimate.sales_per_reward >= 10_000 ? 1_000 : 1;
  const sales = Math.round(estimate.sales_per_reward / step) * step;
  const percent = Math.round((estimate.reward_cost / sales) * 1000) / 10;
  return `${each}; se entrega uno por cada ${money(sales)} en ventas (${String(percent).replace('.', ',')} %)`;
}
