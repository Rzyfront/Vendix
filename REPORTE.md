# Reporte: Súper Admin configura la fiscalidad de las tiendas de una organización aliada

Rama `feat/superadmin-fiscal-tiendas-aliado` desde `origin/develop`. PR a `develop`, sin merge.

## Historia de usuario

Como **Súper Admin** en la consola de Vendix (`/super-admin`), quiero abrir la **«Configuración fiscal»** de cada tienda de una **organización aliada** (`account_type = 'API_PARTNER'`) desde el perfil de esa organización, para configurar su fiscalidad igual que la de cualquier tienda de Vendix.

### Pasos en pantalla
1. Entrar como Súper Admin, ir a **Organizaciones** y abrir una organización aliada.
2. Pestaña **Tiendas**: aparece la marca «Aliado API», el texto «Cada tienda del aliado tiene su propia configuración fiscal. Ábrela con «Configuración fiscal».» y, en cada fila, la acción **Configuración fiscal** (icono de documento con check).
3. Pulsar **Configuración fiscal** en una tienda: se abre la ficha de esa tienda en **Configuración › Identidad fiscal** (la pantalla existente). Desde ahí siguen disponibles «Documentos electrónicos» (habilitaciones DIAN, certificado, numeración, set de pruebas).
4. Si la organización tiene NIT único (alcance fiscal de organización), la acción abre la identidad fiscal de la organización, que es donde vive esa configuración.

### Criterios de aceptación (lo que se ve)
- La acción «Configuración fiscal» aparece en cada tienda de la pestaña Tiendas; «Abrir ficha» sigue igual.
- Abre la pantalla fiscal existente de la tienda (o de la organización con NIT único).
- Si la tienda ya no pertenece a esa organización, no navega y muestra «Esta tienda no pertenece a la organización.».
- Un usuario del aliado (owner/manager de su organización) no ve ni alcanza nada de esto: la consola y el endpoint son solo de Súper Admin (403).

## Qué cambia

**Backend**
- Nuevo `GET /api/superadmin/organizations/:id/stores/:storeId/fiscal-entry` (`OrganizationsController`).
  - Resuelve la tienda **dentro** de la organización (`where: { id, organization_id }`): tienda de otra organización → **404**, igual que una inexistente (no confirma que exista).
  - Organización inexistente o la organización plataforma → **404**.
  - Devuelve el destino en la consola de tenants: `{ scope: 'stores', tenant_id: <tienda> }` o, con `fiscal_scope = ORGANIZATION`, `{ scope: 'organizations', tenant_id: <org> }`. Misma escalera de fallback que `FiscalScopeService`.
  - Seguridad: clase con `RolesGuard` + `@Roles(SUPER_ADMIN)`; método con `PermissionsGuard` + `@Permissions('superadmin:tenants:read')`, permiso que ya existe (el de la consola de tenants). **No se agregan permisos.**
- La configuración fiscal en sí sigue por el rail existente `superadmin/tenants/:scope/:tenantId/*` (`TenantContextRunner`), sin cambios.

**Frontend**
- `TenantStoresComponent` (pestaña Tiendas del perfil de organización): acción «Configuración fiscal» (`file-check`, icono del sistema), texto guía para organizaciones aliadas y `openFiscal()` que consulta el endpoint y navega a `/super-admin/{stores|organizations}/:id/configuration/fiscal`.
- `SuperadminTenantApiService.getOrganizationStoreFiscalEntry()` e interfaz `OrganizationStoreFiscalEntry`.

**No se tocó** nómina ni documento soporte (F7 de Luna) ni el panel del aliado. No se leyó nada de esos módulos.

## Verificación

| Comando | Resultado |
| --- | --- |
| `npx jest --runInBand --config jest.isolated.config.js src/domains/superadmin/organizations/organization-stores.spec.ts` | 9/9 (RED observado antes: métodos inexistentes) |
| `npx jest --runInBand --config jest.isolated.config.js src/domains/organization/api-partner/fiscal/api-partner-fiscal.spec.ts` (existente, lado aliado) | 15/15 |
| `ng test --watch=false --aot --include=.../tenant-stores.component.spec.ts` | 8/8 (AOT tipa plantillas) |

Tests de ataque nuevos (`organization-stores.spec.ts`):
- id de tienda de OTRA organización → 404 y la consulta va filtrada por `organization_id`.
- organización inexistente o plataforma → 404 sin consultar tiendas.
- owner / admin / manager (los roles de un usuario del aliado) → 403; solo `super_admin` pasa.
- el endpoint exige `superadmin:tenants:read`.

Lado aliado, ya cubierto y en verde (`api-partner-fiscal.spec.ts`): tienda de otra organización aliada → 404; tienda de organización regular → 404; token de organización no aliada → 403.

Pendiente: verificación en vivo (curl / Playwright contra el vhost). Docker no estaba disponible en esta máquina durante la sesión y el MCP de Playwright no conectó.

Nota: `REPORTE.md` está trackeado en develop con el reporte de otro PR; este archivo se escribe en el worktree pero no se commitea, y su contenido va en la descripción del PR.

Risk: item 2 (endpoint nuevo de Súper Admin que resuelve acceso a tiendas de otra organización: autorización y scoping por tenant).
