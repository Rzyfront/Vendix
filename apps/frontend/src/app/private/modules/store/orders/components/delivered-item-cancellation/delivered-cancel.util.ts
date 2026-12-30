/**
 * QUI-1440 — quién cancela un producto ya entregado y qué se envía. Un solo
 * lugar para el detalle de la orden, la mesa y la estación; el servidor vuelve a
 * comprobar todo.
 */
import type { MoneyRefundNotice } from '../order-money-refund-modal/money-refund-notice.util';
import {
  partialCancelFields,
  type ItemCancellationSubmit,
} from '../../../../../../shared/components/index';

export const CANCEL_DELIVERED_PERMISSION = 'store:orders:order_flow:cancel_delivered';

/** Lo que ve quien no puede (por ejemplo, un mesero). */
export const CANCEL_DELIVERED_BY_MANAGER = 'Ya se entregó: lo cancela un encargado';

/** Lo entregado de esta cuenta: se cancela, se reembolsa, va con nota crédito o no admite cambios. */
export type DeliveredCancelGate = 'available' | 'charged' | 'invoiced' | 'locked';

/** Lo que se necesita de `AuthFacade`. */
export interface DeliveredCancelAuth {
  userRoles(): string[];
  userPermissions(): string[];
}

export function canCancelDelivered(auth: DeliveredCancelAuth): boolean {
  return (
    (auth.userPermissions() ?? []).includes(CANCEL_DELIVERED_PERMISSION) ||
    (auth.userRoles() ?? []).some((role) => ['super_admin', 'SUPER_ADMIN'].includes(role))
  );
}

export type CancelSurplusMethod = 'cash' | 'bank_transfer' | 'store_credit';

export interface CancelSurplusOption {
  value: CancelSurplusMethod;
  label: string;
  available: boolean;
  reason_unavailable?: string | null;
}

/** Lo pagado que no cabe en el nuevo total: hay que decidir qué pasa con esa plata. */
export interface CancelSurplus {
  surplus: number;
  new_total: number;
  paid: number;
  methods: CancelSurplusOption[];
}

/** `details` del 409; null si no trae opciones para elegir. */
export function readCancelSurplus(details: unknown): CancelSurplus | null {
  const raw = (details ?? {}) as Partial<CancelSurplus>;
  const surplus = Number(raw.surplus);
  if (!(surplus > 0) || !Array.isArray(raw.methods) || raw.methods.length === 0) return null;
  return {
    surplus,
    new_total: Number(raw.new_total ?? 0),
    paid: Number(raw.paid ?? 0),
    methods: raw.methods,
  };
}

/** El sobrante que ya salió, pago por pago. */
export interface ReturnedSurplus {
  amount: number;
  method: CancelSurplusMethod;
  refunds?: Array<MoneyRefundNotice & { amount: number }>;
}

/** El cupón de la mesa sin ese producto. `lost`: ya no cumple sus condiciones. */
export interface CancelCoupon {
  code: string;
  discount: number;
  lost: { error_code: string; message: string } | null;
}

export interface CancelDeliveredPreview {
  subtotal: number;
  tax: number;
  tip: number;
  new_total: number;
  coupon: CancelCoupon | null;
}

/** El cupón deja de aplicar: hay que decirlo antes de confirmar. */
export interface CancelCouponLoss {
  code: string;
  reason: string;
  new_total: number;
}

const COUPON_LOSS_REASON: Record<string, string> = {
  CPN_MIN_001: 'lo que queda no llega a su compra mínima',
  CPN_APPLY_001: 'lo que queda no son productos del cupón',
  CPN_EXPIRED_001: 'ya no está vigente',
  CPN_LIMIT_001: 'ya se usó el máximo de veces',
  CPN_LIMIT_002: 'este cliente ya lo usó',
  LOYALTY_REWARD_PRODUCT_MISSING: 'lo que queda no trae el producto del premio',
  LOYALTY_REWARD_OTHER_CUSTOMER: 'el premio es de otro cliente',
};

export function readCouponLoss(
  raw: { coupon?: CancelCoupon | null; new_total?: number } | null | undefined,
): CancelCouponLoss | null {
  const lost = raw?.coupon?.lost;
  if (!raw?.coupon || !lost) return null;
  return {
    code: raw.coupon.code,
    reason: COUPON_LOSS_REASON[lost.error_code] ?? 'ya no está disponible',
    new_total: Number(raw.new_total ?? 0),
  };
}

export interface CancelDeliveredBody {
  reason: string;
  destination: 'restock' | 'waste';
  quantity?: number;
  expected_quantity?: number;
  surplus_method?: CancelSurplusMethod;
  surplus_amount?: number;
  accept_coupon_loss?: boolean;
}

export function cancelDeliveredBody(
  result: ItemCancellationSubmit,
  line: { quantity: number; maxUnits: number },
  surplus: { method: CancelSurplusMethod; amount: number } | null,
  acceptCouponLoss = false,
): CancelDeliveredBody {
  return {
    reason: result.reason.trim(),
    destination: result.destination === 'reuse' ? 'restock' : 'waste',
    ...(line.maxUnits > 1
      ? partialCancelFields(line.quantity, result.quantity ?? line.quantity)
      : {}),
    ...(surplus ? { surplus_method: surplus.method, surplus_amount: surplus.amount } : {}),
    ...(acceptCouponLoss ? { accept_coupon_loss: true } : {}),
  };
}
