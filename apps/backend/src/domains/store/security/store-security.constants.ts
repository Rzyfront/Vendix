import { AuditAction } from '../../../common/audit/audit.service';

export const SECURITY_READ_PERMISSION = 'store:security:read';
export const SECURITY_CLOSE_PERMISSION = 'store:security:sessions:close';

/** Apps del personal cuya sesión queda abierta EN una tienda. */
export const STAFF_SESSION_APP_TYPES = ['STORE_ADMIN', 'STORE_DELIVERY'];

/** Consultas de pantalla: el interceptor las guarda, pero no son cambios. */
export const AUDIT_NOISE_ACTIONS: string[] = [
  AuditAction.VIEW,
  AuditAction.SEARCH,
];

/** Acciones por las que se puede filtrar la auditoría de la tienda. */
export const STORE_AUDIT_ACTIONS: string[] = Object.values(AuditAction).filter(
  (action) => !AUDIT_NOISE_ACTIONS.includes(action),
);

/** Hechos que muestra «Intentos de acceso», además de LOGIN_FAILED. */
export const ACCESS_ACTIONS: string[] = [
  AuditAction.LOGIN,
  AuditAction.ACCOUNT_LOCKED,
  AuditAction.ACCOUNT_UNLOCKED,
];
