import { AuditAction } from '../../../common/audit/audit.service';

export const SECURITY_READ_PERMISSION = 'store:security:read';
export const SECURITY_CLOSE_PERMISSION = 'store:security:sessions:close';

/** Apps del personal cuya sesión queda abierta EN una tienda. */
export const STAFF_SESSION_APP_TYPES = ['STORE_ADMIN', 'STORE_DELIVERY'];

/**
 * Lo que la auditoría no muestra: consultas de pantalla, que no son cambios, y
 * el intento de cobro, que siempre va seguido de su resultado y lo duplicaría.
 */
export const AUDIT_NOISE_ACTIONS: string[] = [
  AuditAction.VIEW,
  AuditAction.SEARCH,
  'payment.attempt',
];

/** Acciones por las que se puede filtrar la auditoría de la tienda. */
export const STORE_AUDIT_ACTIONS: string[] = Object.values(AuditAction).filter(
  (action) => !AUDIT_NOISE_ACTIONS.includes(action),
);

/**
 * Acciones con opción propia en el filtro de la pantalla. «Otra acción»
 * (`CUSTOM`) trae todo lo demás: `audit_logs.action` es texto libre.
 * Debe coincidir con `AUDIT_FILTER_ACTIONS` del frontend.
 */
export const AUDIT_LISTED_ACTIONS: string[] = [
  AuditAction.CREATE,
  AuditAction.UPDATE,
  AuditAction.DELETE,
  AuditAction.LOGIN,
  AuditAction.LOGIN_FAILED,
  AuditAction.ACCOUNT_LOCKED,
  AuditAction.ACCOUNT_UNLOCKED,
  AuditAction.SESSION_CLOSED,
  AuditAction.PASSWORD_RESET,
];

/** Hechos que muestra «Intentos de acceso», además de LOGIN_FAILED. */
export const ACCESS_ACTIONS: string[] = [
  AuditAction.LOGIN,
  AuditAction.ACCOUNT_LOCKED,
  AuditAction.ACCOUNT_UNLOCKED,
];
