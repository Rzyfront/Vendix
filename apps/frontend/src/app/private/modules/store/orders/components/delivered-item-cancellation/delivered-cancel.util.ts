/**
 * QUI-1440 — quién cancela un producto ya entregado y qué se envía. Un solo
 * lugar para el detalle de la orden, la mesa y la estación; el servidor vuelve a
 * comprobar todo.
 */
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

export interface CancelDeliveredBody {
  reason: string;
  destination: 'restock' | 'waste';
  quantity?: number;
  expected_quantity?: number;
  surplus_method?: CancelSurplusMethod;
  surplus_amount?: number;
}

export function cancelDeliveredBody(
  result: ItemCancellationSubmit,
  line: { quantity: number; maxUnits: number },
  surplus: { method: CancelSurplusMethod; amount: number } | null,
): CancelDeliveredBody {
  return {
    reason: result.reason.trim(),
    destination: result.destination === 'reuse' ? 'restock' : 'waste',
    ...(line.maxUnits > 1
      ? partialCancelFields(line.quantity, result.quantity ?? line.quantity)
      : {}),
    ...(surplus ? { surplus_method: surplus.method, surplus_amount: surplus.amount } : {}),
  };
}
