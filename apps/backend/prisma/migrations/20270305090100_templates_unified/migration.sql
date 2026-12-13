-- QUI-1199 · Configuración → Plantillas unificadas (odd/tasks/plantillas-unificadas.md, P4: S8, D3, D5, D8, D9, D10).
--
-- DATA IMPACT:
--   Tables affected:
--     - template_versions: tabla NUEVA (historial de versiones de plantillas por tienda). Nace vacía.
--     - print_templates: columna NUEVA store_id (nullable, sin default) + índice + FK ON DELETE RESTRICT (D99: borrar la tienda borra antes sus plantillas privadas; nunca pasan a ser de la organización).
--       Filas existentes quedan con store_id NULL = plantilla de sistema/organización, igual que hoy.
--     - crm_message_templates: columnas NUEVAS is_active (NOT NULL DEFAULT TRUE, constante: solo
--       metadatos, sin reescribir la tabla) y edited_at (nullable, D98: solo la escribe el editor). Toda plantilla existente queda
--       activa = sigue resolviéndose en asignaciones y campañas exactamente como antes.
--     - permissions: 2 filas nuevas (store:templates:read, store:templates:manage), no de sistema.
--     - role_permissions: filas nuevas SOLO para roles que HOY tienen (concedido) el permiso viejo
--       equivalente de LOS TRES canales (D90); el resto entra a su canal por el permiso viejo:
--         store:templates:read   <- (settings:read|update) Y (email_templates:read|write) Y (social_sales:read|manage)
--         store:templates:manage <- store:settings:update Y store:email_templates:write Y store:social_sales:manage
--       Conteo esperado: a lo sumo 2 filas por rol existente (roles de sistema y roles custom).
--   Expected row changes: 0 UPDATE, 0 DELETE. Solo INSERT ... ON CONFLICT DO NOTHING.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE, TRUNCATE ni CASCADE.
--   FK/cascade risk: template_versions.store_id RESTRICT, template_versions.created_by SET NULL,
--     print_templates.store_id RESTRICT. Ninguna FK nueva es CASCADE.
--   Locks: ninguna de las tablas tocadas es caliente; SET lock_timeout (a nivel de sesion, porque
--     `prisma migrate deploy` no envuelve la migracion en una transaccion y SET LOCAL no haria nada)
--     acota la espera del ALTER TABLE si una transaccion larga las tiene tomadas; se restablece
--     con RESET lock_timeout al final. La FK nueva se crea NOT VALID y se
--     valida aparte (la columna nace toda NULL, la validación no tiene filas que revisar).
--   Idempotency: CREATE TABLE/INDEX IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, constraints guardadas
--     por pg_constraint, INSERT ON CONFLICT DO NOTHING. Aplicarla dos veces no falla ni duplica filas.
--   Approval: plan QUI-1199 (Rafael: el plan va dentro del mismo PR), decisiones D3, D5, D8, D9, D10.

SET lock_timeout = '5s';

-- 1. Historial de versiones (D9).
CREATE TABLE IF NOT EXISTS "template_versions" (
  "id"           SERIAL       NOT NULL,
  "store_id"     INTEGER      NOT NULL,
  "channel"      VARCHAR(16)  NOT NULL,
  "template_ref" VARCHAR(80)  NOT NULL,
  "version"      INTEGER      NOT NULL,
  "snapshot"     JSONB        NOT NULL,
  "source"       VARCHAR(16)  NOT NULL,
  "label"        VARCHAR(120),
  "created_by"   INTEGER,
  "created_at"   TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "template_versions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "template_versions_store_id_channel_template_ref_version_key"
  ON "template_versions" ("store_id", "channel", "template_ref", "version");

CREATE INDEX IF NOT EXISTS "template_versions_store_id_channel_template_ref_created_at_idx"
  ON "template_versions" ("store_id", "channel", "template_ref", "created_at");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_versions_store_id_fkey') THEN
    ALTER TABLE "template_versions"
      ADD CONSTRAINT "template_versions_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_versions_created_by_fkey') THEN
    ALTER TABLE "template_versions"
      ADD CONSTRAINT "template_versions_created_by_fkey"
      FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_versions_channel_chk') THEN
    ALTER TABLE "template_versions"
      ADD CONSTRAINT "template_versions_channel_chk"
      CHECK ("channel" IN ('print', 'email', 'whatsapp'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_versions_source_chk') THEN
    ALTER TABLE "template_versions"
      ADD CONSTRAINT "template_versions_source_chk"
      CHECK ("source" IN ('original', 'manual', 'vex', 'restore', 'factory'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_versions_version_chk') THEN
    ALTER TABLE "template_versions"
      ADD CONSTRAINT "template_versions_version_chk"
      CHECK ("version" >= 1);
  END IF;
END $$;

-- 2. Plantillas de impresión de la tienda (D5).
ALTER TABLE "print_templates" ADD COLUMN IF NOT EXISTS "store_id" INTEGER;

CREATE INDEX IF NOT EXISTS "print_templates_store_id_format_type_idx"
  ON "print_templates" ("store_id", "format_type");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_templates_store_id_fkey') THEN
    ALTER TABLE "print_templates"
      ADD CONSTRAINT "print_templates_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
      NOT VALID;
  END IF;
END $$;

ALTER TABLE "print_templates" VALIDATE CONSTRAINT "print_templates_store_id_fkey";

-- 3. Activar/desactivar WhatsApp (D8) y marca de edición del editor (D98, solo la escribe el editor).
ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "is_active" BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "edited_at" TIMESTAMP(6);

-- 4. Permisos del módulo (D3). Rutas reales de la fachada store/templates (P5).
INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission", "created_at", "updated_at")
VALUES
  ('store:templates:read', 'Ver plantillas de impresión, correo y WhatsApp',
   '/api/store/templates', 'GET', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('store:templates:manage', 'Gestionar plantillas de impresión, correo y WhatsApp',
   '/api/store/templates', 'POST', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;

-- 5. Permisos del módulo derivados (D90). El permiso nuevo abre los tres canales, así que solo se
--    deriva para roles que ya tenían el equivalente viejo de LOS TRES canales (impresión, correo y
--    WhatsApp); el resto sigue entrando a su canal por el permiso viejo (OR en cada endpoint) y
--    nadie gana un canal que no tenía. Solo cuenta lo concedido (rp.granted). Mismo criterio que el
--    seed (templatesPermissionsImpliedBy). Lectura: el permiso de lectura o el de gestión de cada canal.
INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT rp."role_id", p_new."id", TRUE, CURRENT_TIMESTAMP
FROM "role_permissions" rp
JOIN "permissions" p_old ON p_old."id" = rp."permission_id"
JOIN "permissions" p_new ON p_new."name" = 'store:templates:read'
WHERE rp."granted" = TRUE
  AND p_old."name" IN (
    'store:settings:read', 'store:email_templates:read', 'store:social_sales:read',
    'store:settings:update', 'store:email_templates:write', 'store:social_sales:manage'
  )
GROUP BY rp."role_id", p_new."id"
HAVING bool_or(p_old."name" IN ('store:settings:read', 'store:settings:update'))
   AND bool_or(p_old."name" IN ('store:email_templates:read', 'store:email_templates:write'))
   AND bool_or(p_old."name" IN ('store:social_sales:read', 'store:social_sales:manage'))
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT rp."role_id", p_new."id", TRUE, CURRENT_TIMESTAMP
FROM "role_permissions" rp
JOIN "permissions" p_old ON p_old."id" = rp."permission_id"
JOIN "permissions" p_new ON p_new."name" = 'store:templates:manage'
WHERE rp."granted" = TRUE
  AND p_old."name" IN (
    'store:settings:update', 'store:email_templates:write', 'store:social_sales:manage'
  )
GROUP BY rp."role_id", p_new."id"
HAVING COUNT(DISTINCT p_old."name") = 3
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

RESET lock_timeout;
