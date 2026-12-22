/**
 * QUI-1351 — quién confirma un pago pendiente de mesa. Espejo de
 * `apps/backend/src/domains/store/payments/utils/payment-confirm-permission.util.ts`:
 * validar pagos o manejar caja, además de dueño y administrador.
 */
export const PAYMENT_CONFIRM_PERMISSIONS: string[] = [
  'store:payments:validate',
  'store:cash_registers:open_session',
  'store:cash_registers:movements',
];

/** Adjuntar el comprobante: quien edita órdenes (el mesero) o maneja caja. */
export const PAYMENT_RECEIPT_UPLOAD_PERMISSIONS: string[] = [
  'store:orders:update',
  ...PAYMENT_CONFIRM_PERMISSIONS,
];

/** Lo que ve quien no puede confirmar. */
export const PAYMENT_CONFIRM_BY_CASHIER = 'Lo confirma caja';

const PAYMENT_CONFIRM_ROLES = ['super_admin', 'owner', 'admin'];
const MANUAL_METHODS = ['cash', 'bank_transfer', 'card'];

/** Lo que se necesita de `AuthFacade`. */
export interface PaymentAuth {
  userRoles(): string[];
  userPermissions(): string[];
}

function hasFullAccess(auth: PaymentAuth): boolean {
  return (auth.userRoles() ?? []).some((role) => PAYMENT_CONFIRM_ROLES.includes(String(role).toLowerCase()));
}

export function canConfirmTablePayments(auth: PaymentAuth): boolean {
  return hasFullAccess(auth) || (auth.userPermissions() ?? []).some((p) => PAYMENT_CONFIRM_PERMISSIONS.includes(p));
}

export function canUploadPaymentReceipts(auth: PaymentAuth): boolean {
  return (
    hasFullAccess(auth) || (auth.userPermissions() ?? []).some((p) => PAYMENT_RECEIPT_UPLOAD_PERMISSIONS.includes(p))
  );
}

/** Efectivo, transferencia y datáfono los confirma una persona; el resto, la pasarela. */
export function isManualPaymentMethod(type: string | null | undefined): boolean {
  return MANUAL_METHODS.includes(type ?? '');
}
