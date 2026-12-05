import { ErrorCodes, VendixHttpException } from '../errors';

/**
 * Guarda única: la organización plataforma (`is_platform`) no cambia su
 * alcance (`fiscal_scope`, `operating_scope`, `account_type`) desde las rutas
 * de la organización. Esa org emite las facturas de suscripción con la entidad
 * consolidada; el 18-nov-2026 quedó en STORE/STORE/SINGLE_STORE, la resolución
 * de facturación dejó de resolverse y una venta quedó sin factura electrónica.
 *
 * Se llama en el punto de escritura, con la fila ya leída (dentro de la
 * transacción cuando la hay), antes de cualquier escritura.
 */
export function assertNotPlatformOrganizationScopeChange(
  organization: { is_platform?: boolean | null } | null | undefined,
): void {
  if (organization?.is_platform === true) {
    throw new VendixHttpException(ErrorCodes.ORG_PLATFORM_SCOPE_FORBIDDEN);
  }
}
