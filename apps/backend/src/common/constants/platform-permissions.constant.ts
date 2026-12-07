/**
 * Vendix Platform · permisos de la superficie interna de Vendix
 * (odd/tasks/vendix-platform-crm-enlace.md, candado 3).
 *
 * Todo permiso `platform:*` es de SISTEMA (`is_system_permission = true`) y
 * pertenece solo a super_admin y al rol "Comercial Vendix" de la org
 * plataforma. Ningún tenant lo hereda ni lo puede asignar:
 *   - `organization/roles` rechaza asignarlo (ORG_PERM_001).
 *   - el rol ORG_ADMIN que crea el onboarding lo excluye
 *     (`createDefaultOrgAdminRole`), aunque reciba los demás de sistema.
 *   - el seed lo excluye de owner/admin/manager (`isPlatformPermission` en
 *     `prisma/seeds/permissions-roles.seed.ts`, copia local porque la imagen de
 *     producción no trae `src/` salvo archivos puntuales). `platform-crm.seed.spec.ts`
 *     falla si ese prefijo y este dejan de coincidir.
 */
export const PLATFORM_PERMISSION_PREFIX = 'platform:';

export const PLATFORM_CRM_LINK_PERMISSIONS = {
  MANAGE: 'platform:crm_link:manage',
  READ: 'platform:crm_link:read',
} as const;

/**
 * QUI-771 · permisos del súper administrador (`superadmin:*`).
 *
 * También son de SISTEMA (`is_system_permission = true`, migración
 * `20270225090000_superadmin_permissions_system_flag`) y solo los porta el rol
 * `super_admin` (y, si existieran, roles de la org plataforma). Ningún tenant
 * los hereda ni los puede asignar:
 *   - `organization/roles` rechaza asignarlos (ORG_PERM_001).
 *   - el ORG_ADMIN del onboarding los excluye (`createDefaultOrgAdminRole`).
 *   - el seed los crea con la marca de sistema y los excluye de
 *     owner/admin/manager (`isSuperadminPermission` en
 *     `prisma/seeds/permissions-roles.seed.ts`, copia local por la misma razón
 *     que `isPlatformPermission`). `platform-crm.seed.spec.ts` falla si ese
 *     prefijo y este dejan de coincidir.
 */
export const SUPERADMIN_PERMISSION_PREFIX = 'superadmin:';
