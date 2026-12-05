import type { TenantCapabilities } from '../../../superadmin/tenant-config/tenant-capabilities.util';

/**
 * Permisos del aliado (organización) que este rail exige. Son permisos ya
 * sembrados para owner/admin de organización; no hay roles ni permisos nuevos.
 */
export const API_PARTNER_FISCAL_PERMISSION = {
  storesRead: 'organization:stores:read',
  dianRead: 'organization:invoicing:dian:read',
  dianWrite: 'organization:invoicing:dian:write',
  resolutionsRead: 'organization:invoicing:resolutions:read',
  resolutionsWrite: 'organization:invoicing:resolutions:write',
} as const;

/**
 * Capacidades que publica el perfil fiscal del comercio.
 *
 * Las CLAVES son el contrato de la UI compartida de la consola DIAN de super
 * admin (`TENANT_CAPABILITY` en el frontend): la misma pantalla decide qué
 * botones muestra leyendo estas claves. Los VALORES salen de los permisos de
 * organización del aliado autenticado. Ninguna clave concede nada en el
 * backend: cada endpoint vuelve a exigir su permiso de organización.
 */
const CAPABILITY_SOURCES: Record<string, string | null> = {
  'superadmin:tenants:read': API_PARTNER_FISCAL_PERMISSION.storesRead,
  'superadmin:tenants:dian:read': API_PARTNER_FISCAL_PERMISSION.dianRead,
  'superadmin:tenants:dian:write': API_PARTNER_FISCAL_PERMISSION.dianWrite,
  'superadmin:tenants:dian:certificate:write':
    API_PARTNER_FISCAL_PERMISSION.dianWrite,
  'superadmin:tenants:dian:promote': API_PARTNER_FISCAL_PERMISSION.dianWrite,
  'superadmin:tenants:resolutions:read':
    API_PARTNER_FISCAL_PERMISSION.resolutionsRead,
  'superadmin:tenants:resolutions:write':
    API_PARTNER_FISCAL_PERMISSION.resolutionsWrite,
  // Los ajustes de la tienda (settings) no forman parte de este rail.
  'superadmin:tenants:settings:read': null,
  'superadmin:tenants:settings:write': null,
};

interface PartnerActor {
  permissions?: Array<{ name?: string; status?: string }>;
}

export function buildApiPartnerFiscalCapabilities(
  actor: PartnerActor | undefined,
): TenantCapabilities {
  const granted = new Set(
    (actor?.permissions ?? [])
      .filter((permission) => permission?.status === 'active')
      .map((permission) => permission?.name)
      .filter((name): name is string => typeof name === 'string'),
  );

  return Object.entries(CAPABILITY_SOURCES).reduce<TenantCapabilities>(
    (acc, [capability, permission]) => {
      acc[capability] = permission !== null && granted.has(permission);
      return acc;
    },
    {},
  );
}
