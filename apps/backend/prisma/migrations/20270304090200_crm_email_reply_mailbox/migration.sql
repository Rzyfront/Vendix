-- QUI-1198 · Bandeja con todos los correos enviados a clientes (P6, respuestas).
--
-- Buzón de respuestas por tienda (crm_email_mailboxes, `bandeja-<hex>@<dominio>`)
-- y el remitente real de una respuesta entrante (crm_messages.from_address).
-- La recepción está apagada por defecto (ajuste crm.email_replies_to_inbox y
-- EMAIL_RECEPTION_ENABLED): ninguna tienda cambia su Reply-To por esta migración.
--
-- DATA IMPACT:
--   Tables affected: crm_messages (solo esquema: 1 columna nueva nula, sin
--     reescritura); tabla nueva vacía crm_email_mailboxes.
--   Expected row changes: 0. Sin backfill.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni CASCADE.
--   FK/cascade risk: crm_email_mailboxes.store_id -> stores ON DELETE RESTRICT.
--   Idempotency: ADD COLUMN IF NOT EXISTS, CREATE TABLE/INDEX IF NOT EXISTS,
--     ADD CONSTRAINT protegido por pg_constraint.
--   Approval: plan ODD QUI-1198 (odd/tasks/bandeja-correos-enviados.md, D9, D42).

-- Un ALTER TABLE espera ACCESS EXCLUSIVE: si una lectura larga retiene
-- crm_messages, mejor fallar rápido que encolar los envíos detrás.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_messages"
  ADD COLUMN IF NOT EXISTS "from_address" VARCHAR(254);

CREATE TABLE IF NOT EXISTS "crm_email_mailboxes" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "local_part" VARCHAR(64) NOT NULL,
    "domain" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "crm_email_mailboxes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "crm_email_mailboxes_store_id_key" ON "crm_email_mailboxes"("store_id");
CREATE UNIQUE INDEX IF NOT EXISTS "crm_email_mailboxes_local_part_key" ON "crm_email_mailboxes"("local_part");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_email_mailboxes_store_id_fkey') THEN
    ALTER TABLE "crm_email_mailboxes" ADD CONSTRAINT "crm_email_mailboxes_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
