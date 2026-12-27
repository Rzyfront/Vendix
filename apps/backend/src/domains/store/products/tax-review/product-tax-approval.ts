import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { UserRole } from '../../../auth/enums/user-role.enum';

/**
 * T37.5: cambiar el impuesto de varios productos a la vez (Excel, Vex, edición
 * y carga masiva) lo aprueba el dueño o el contador. `bulk_update` no basta.
 */
export const TAX_APPROVE_PERMISSION = 'store:products:taxes:approve';

export type PermissionRequest = {
  user?: {
    roles?: string[];
    permissions?: Array<{ name?: string; status?: string }>;
  };
};

/** Permiso por nombre: `PermissionsGuard` también acepta por ruta y método. */
export function holdsPermission(
  request: PermissionRequest,
  ...names: string[]
): boolean {
  if (request?.user?.roles?.includes(UserRole.SUPER_ADMIN)) return true;
  return !!request?.user?.permissions?.some(
    (row) => !!row?.name && names.includes(row.name) && row.status === 'active',
  );
}

export function assertCanApproveTaxes(request: PermissionRequest): void {
  if (!holdsPermission(request, TAX_APPROVE_PERMISSION)) {
    throw new VendixHttpException(ErrorCodes.PROD_TAX_APPROVE_001);
  }
}

/** Lo que cambia el impuesto de un producto: categorías, exclusión de IVA y categoría fiscal. */
const PRODUCT_TAX_FIELDS = [
  'tax_category_ids',
  'iva_excluded',
  'fiscal_category_code',
];

/** Edición masiva: ¿el lote toca el impuesto de los productos? */
export function changesTaxes(changes: object | null | undefined): boolean {
  const bag = (changes ?? {}) as Record<string, unknown>;
  return ['tax_category_action', ...PRODUCT_TAX_FIELDS].some(
    (field) => bag[field] !== undefined,
  );
}

/**
 * Rutas que guardan el impuesto de UN producto: la suya y la del tipo de
 * habitación, que lo escribe en su producto «Noche».
 */
const PRODUCT_TAX_PATH =
  /^\/*(api\/)?store\/(products|hospitality\/unit-types)\/[^/]+\/*$/;

/** Paso de Vex que edita un producto por una de esas rutas, con impuestos. */
export function editsProductTaxes(
  tool: string,
  args: Record<string, any>,
): boolean {
  return (
    tool === 'write_endpoint' &&
    PRODUCT_TAX_PATH.test(String(args?.path ?? '').trim()) &&
    PRODUCT_TAX_FIELDS.some((field) => args?.body?.[field] !== undefined)
  );
}

/** Fuera del controller (Vex y cola de cargas): decide el contexto. */
export function canApproveTaxesInContext(): boolean {
  const context = RequestContextService.getContext();
  return !!(
    context?.is_super_admin ||
    context?.permissions?.includes(TAX_APPROVE_PERMISSION)
  );
}
