import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';

/**
 * QUI-1351 — quién puede confirmar un pago pendiente de una mesa: quien valida
 * pagos o maneja caja, además de dueño y administrador. Única regla del
 * servidor; la pantalla usa la misma en
 * `apps/frontend/src/app/core/utils/payment-confirm-permission.util.ts`.
 */
export const PAYMENT_CONFIRM_PERMISSIONS: readonly string[] = [
  'store:payments:validate',
  'store:cash_registers:open_session',
  'store:cash_registers:movements',
];

const PAYMENT_CONFIRM_ROLES = new Set(['super_admin', 'owner', 'admin']);

export interface PaymentConfirmActor {
  roles?: readonly string[] | null;
  /** Nombres de permisos ACTIVOS. */
  permissions?: readonly string[] | null;
  is_super_admin?: boolean;
}

export function canConfirmTablePayments(actor: PaymentConfirmActor | null | undefined): boolean {
  if (!actor) return false;
  if (actor.is_super_admin) return true;
  if ((actor.roles ?? []).some((role) => PAYMENT_CONFIRM_ROLES.has(String(role).toLowerCase()))) {
    return true;
  }
  return (actor.permissions ?? []).some((name) => PAYMENT_CONFIRM_PERMISSIONS.includes(name));
}

/** Mismo control, dentro de un servicio (usuario del contexto del request). */
export function assertCanConfirmTablePayments(): void {
  if (!canConfirmTablePayments(RequestContextService.getContext())) {
    throw new VendixHttpException(ErrorCodes.POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001);
  }
}
