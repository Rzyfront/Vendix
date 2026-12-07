-- QUI-771 · Los permisos del súper administrador (`superadmin:*`) pasan a ser
-- permisos de SISTEMA y salen de cualquier rol que no sea de plataforma.
--
-- Por qué: `is_system_permission` es la barrera de `organization/roles`
-- (ORG_PERM_001) que impide a un rol de una organización cliente recibir un
-- permiso de plataforma. El seed buscaba `super_admin` (con guion bajo) y el
-- prefijo real es `superadmin:`, así que esas filas quedaron en FALSE y la
-- barrera no las cubría. El seed ya las crea bien en bases nuevas; esta
-- migración corrige las bases que ya existen.
--
-- Orden (decisión de Rafael, 6-dic, opción B): primero se quitan los
-- `superadmin:*` de los roles que no son de plataforma y luego se marcan como
-- de sistema. Con la marca puesta, `organization/roles` ya no deja quitarlos
-- (ORG_PERM_001 también al quitar), así que un rol de cliente que los tuviera
-- quedaría atascado si el orden fuera el inverso.
--
-- Rol de plataforma (conserva sus `superadmin:*`):
--   - el rol de sistema `super_admin` (organization_id y store_id NULL), o
--   - un rol de una organización `is_platform = TRUE`, o de una tienda de ella
--     (Vendix Platform, equipo interno de Vendix).
--
-- DATA IMPACT:
--   Tables affected: role_permissions (DELETE acotado), permissions (UPDATE acotado).
--   Expected row changes:
--     - role_permissions: DELETE de cada asignación de un permiso `superadmin:%`
--       a un rol que NO es de plataforma. Esperado en prod: el conteo de la
--       consulta 1 de abajo (probablemente 0: el seed de QUI-600 ya se los quitó
--       a owner/admin/manager; solo quedarían roles personalizados).
--     - permissions: UPDATE is_system_permission FALSE -> TRUE en las filas
--       `superadmin:%` que aún no la tienen (ticket: 62 filas en prod; consulta 2).
--   Destructive operations: solo el DELETE acotado de asignaciones de permisos.
--     Ninguna fila de permissions, roles, usuarios ni negocio se borra.
--     Sin DROP, TRUNCATE ni sentencias sin WHERE.
--   FK/cascade risk: role_permissions no tiene FKs entrantes; el DELETE no
--     dispara cascadas. permissions solo se actualiza (no se borra).
--   Idempotency: los WHERE excluyen lo ya hecho; la segunda corrida toca 0 filas.
--   Approval: Rafael, 6-dic (QUI-771 -> B). Antes del deploy: correr las dos
--     consultas de solo lectura en prod y tomar snapshot de la base.
--
-- Consultas previas en prod (solo lectura):
--   1) Asignaciones que se quitarán:
--      SELECT r.id AS role_id, r.name, r.organization_id, r.store_id, COUNT(*) AS superadmin_perms
--      FROM role_permissions rp
--      JOIN permissions p ON p.id = rp.permission_id
--      JOIN roles r ON r.id = rp.role_id
--      LEFT JOIN organizations ro ON ro.id = r.organization_id
--      LEFT JOIN stores s ON s.id = r.store_id
--      LEFT JOIN organizations so ON so.id = s.organization_id
--      WHERE p.name LIKE 'superadmin:%'
--        AND NOT (r.name = 'super_admin' AND r.organization_id IS NULL AND r.store_id IS NULL)
--        AND COALESCE(ro.is_platform, FALSE) = FALSE
--        AND COALESCE(so.is_platform, FALSE) = FALSE
--      GROUP BY r.id, r.name, r.organization_id, r.store_id ORDER BY r.id;
--   2) Permisos que se marcarán:
--      SELECT COUNT(*) FROM permissions
--      WHERE name LIKE 'superadmin:%' AND is_system_permission IS DISTINCT FROM TRUE;

BEGIN;

-- 1) Quitar los `superadmin:*` de todo rol que no sea de plataforma.
DELETE FROM "role_permissions" rp
USING "permissions" p, "roles" r
WHERE p."id" = rp."permission_id"
  AND r."id" = rp."role_id"
  AND p."name" LIKE 'superadmin:%'
  AND NOT (r."name" = 'super_admin' AND r."organization_id" IS NULL AND r."store_id" IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM "organizations" o
    WHERE o."id" = r."organization_id" AND o."is_platform" = TRUE
  )
  AND NOT EXISTS (
    SELECT 1 FROM "stores" s
    JOIN "organizations" o ON o."id" = s."organization_id"
    WHERE s."id" = r."store_id" AND o."is_platform" = TRUE
  );

-- 2) Marcarlos como permisos de sistema.
UPDATE "permissions"
SET "is_system_permission" = TRUE,
    "updated_at" = CURRENT_TIMESTAMP
WHERE "name" LIKE 'superadmin:%'
  AND "is_system_permission" IS DISTINCT FROM TRUE;

COMMIT;
