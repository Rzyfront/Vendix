-- QUI-1467 — Varias cuentas con varios correos en el mismo asistente de pagos.
--
-- DATA IMPACT:
--   Tables affected: payment_notice_sources, payment_notice_source_stores,
--     payment_notice_source_accounts y payment_notice_holds (nuevas);
--     bank_payment_notices (+3 columnas opcionales, sin valor).
--   Expected row changes: INSERT de un «Correo principal» por cada tienda que ya
--     tiene dirección de avisos, con la MISMA dirección, correo, cuentas, código
--     de Gmail y último aviso auténtico. Nadie vuelve a configurar su reenvío.
--   Destructive operations: ninguna. payment_assistant_settings no cambia: sus
--     columnas se conservan para poder volver a la versión anterior.
--   FK/cascade risk: todas RESTRICT.
--   Hot tables: bank_payment_notices recibe pocas filas; columnas sin default.
--   Idempotency: IF NOT EXISTS y ON CONFLICT; se puede aplicar otra vez.
--   Los avisos viejos quedan con source_id NULL: no se inventa su origen.
--   DOWN (manual): ninguno necesario; la versión anterior ignora estas tablas.

SET LOCAL lock_timeout = '5s';

-- 1. Tablas ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "payment_notice_sources" (
  "id" SERIAL NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "scope" VARCHAR(20) NOT NULL DEFAULT 'store',
  "store_id" INTEGER,
  "name" VARCHAR(80) NOT NULL,
  "email" VARCHAR(255),
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "is_primary" BOOLEAN NOT NULL DEFAULT FALSE,
  "mailbox_local_part" VARCHAR(64) NOT NULL,
  "mailbox_domain" VARCHAR(255) NOT NULL,
  "mailbox_rotated_at" TIMESTAMPTZ(6),
  "confirmed_at" TIMESTAMPTZ(6),
  "last_notice_at" TIMESTAMPTZ(6),
  "gmail_code_encrypted" TEXT,
  "gmail_code_received_at" TIMESTAMPTZ(6),
  "gmail_code_expires_at" TIMESTAMPTZ(6),
  "connection_guide" JSONB,
  "created_by_user_id" INTEGER,
  "updated_by_user_id" INTEGER,
  "removed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_notice_sources_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_notice_sources_mailbox_local_part_key" ON "payment_notice_sources"("mailbox_local_part");
CREATE INDEX IF NOT EXISTS "payment_notice_sources_organization_id_status_idx" ON "payment_notice_sources"("organization_id", "status");
CREATE INDEX IF NOT EXISTS "payment_notice_sources_store_id_idx" ON "payment_notice_sources"("store_id");

CREATE TABLE IF NOT EXISTS "payment_notice_source_stores" (
  "id" SERIAL NOT NULL,
  "source_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_notice_source_stores_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_notice_source_stores_source_id_store_id_key" ON "payment_notice_source_stores"("source_id", "store_id");
CREATE INDEX IF NOT EXISTS "payment_notice_source_stores_store_id_idx" ON "payment_notice_source_stores"("store_id");

CREATE TABLE IF NOT EXISTS "payment_notice_source_accounts" (
  "id" SERIAL NOT NULL,
  "source_id" INTEGER NOT NULL,
  "bank_account_id" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_notice_source_accounts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_notice_source_accounts_source_id_bank_account_id_key" ON "payment_notice_source_accounts"("source_id", "bank_account_id");
CREATE INDEX IF NOT EXISTS "payment_notice_source_accounts_bank_account_id_idx" ON "payment_notice_source_accounts"("bank_account_id");

CREATE TABLE IF NOT EXISTS "payment_notice_holds" (
  "id" SERIAL NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "source_id" INTEGER NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "reason" VARCHAR(30) NOT NULL,
  "candidate_store_ids" INTEGER[],
  "occurred_at" TIMESTAMPTZ(6),
  "received_at" TIMESTAMPTZ(6) NOT NULL,
  "notice" JSONB NOT NULL,
  "ses_message_id" VARCHAR(255) NOT NULL,
  "content_hash" VARCHAR(64) NOT NULL,
  "resolved_store_id" INTEGER,
  "resolved_notice_id" INTEGER,
  "resolved_by_user_id" INTEGER,
  "resolved_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_notice_holds_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_notice_holds_source_id_ses_message_id_key" ON "payment_notice_holds"("source_id", "ses_message_id");
CREATE UNIQUE INDEX IF NOT EXISTS "payment_notice_holds_source_id_content_hash_key" ON "payment_notice_holds"("source_id", "content_hash");
CREATE INDEX IF NOT EXISTS "payment_notice_holds_organization_id_status_idx" ON "payment_notice_holds"("organization_id", "status");
CREATE INDEX IF NOT EXISTS "payment_notice_holds_status_reason_occurred_at_idx" ON "payment_notice_holds"("status", "reason", "occurred_at");

-- 2. Por qué correo entró cada aviso ----------------------------------------------
ALTER TABLE "bank_payment_notices"
  ADD COLUMN IF NOT EXISTS "source_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "duplicate_of_notice_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "unlisted_forwarder_email" VARCHAR(255);
CREATE INDEX IF NOT EXISTS "bank_payment_notices_source_id_received_at_idx" ON "bank_payment_notices"("source_id", "received_at");
CREATE INDEX IF NOT EXISTS "bank_payment_notices_duplicate_of_notice_id_idx" ON "bank_payment_notices"("duplicate_of_notice_id");

-- 3. Llaves foráneas (todas RESTRICT, guardadas) -----------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_notice_sources_organization_id_fkey') THEN
    ALTER TABLE "payment_notice_sources" ADD CONSTRAINT "payment_notice_sources_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_notice_sources_store_id_fkey') THEN
    ALTER TABLE "payment_notice_sources" ADD CONSTRAINT "payment_notice_sources_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_notice_source_stores_source_id_fkey') THEN
    ALTER TABLE "payment_notice_source_stores" ADD CONSTRAINT "payment_notice_source_stores_source_id_fkey"
      FOREIGN KEY ("source_id") REFERENCES "payment_notice_sources"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_notice_source_stores_store_id_fkey') THEN
    ALTER TABLE "payment_notice_source_stores" ADD CONSTRAINT "payment_notice_source_stores_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_notice_source_accounts_source_id_fkey') THEN
    ALTER TABLE "payment_notice_source_accounts" ADD CONSTRAINT "payment_notice_source_accounts_source_id_fkey"
      FOREIGN KEY ("source_id") REFERENCES "payment_notice_sources"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_notice_source_accounts_bank_account_id_fkey') THEN
    ALTER TABLE "payment_notice_source_accounts" ADD CONSTRAINT "payment_notice_source_accounts_bank_account_id_fkey"
      FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_notice_holds_organization_id_fkey') THEN
    ALTER TABLE "payment_notice_holds" ADD CONSTRAINT "payment_notice_holds_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_notice_holds_source_id_fkey') THEN
    ALTER TABLE "payment_notice_holds" ADD CONSTRAINT "payment_notice_holds_source_id_fkey"
      FOREIGN KEY ("source_id") REFERENCES "payment_notice_sources"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_payment_notices_source_id_fkey') THEN
    ALTER TABLE "bank_payment_notices" ADD CONSTRAINT "bank_payment_notices_source_id_fkey"
      FOREIGN KEY ("source_id") REFERENCES "payment_notice_sources"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_payment_notices_duplicate_of_notice_id_fkey') THEN
    ALTER TABLE "bank_payment_notices" ADD CONSTRAINT "bank_payment_notices_duplicate_of_notice_id_fkey"
      FOREIGN KEY ("duplicate_of_notice_id") REFERENCES "bank_payment_notices"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- 4. La configuración de hoy pasa sola a la lista ----------------------------------
-- Solo tiendas sin ningún correo en la lista (ni siquiera quitado).
WITH created AS (
  INSERT INTO "payment_notice_sources" (
    "organization_id", "scope", "store_id", "name", "email", "status", "is_primary",
    "mailbox_local_part", "mailbox_domain", "mailbox_rotated_at", "confirmed_at", "last_notice_at",
    "gmail_code_encrypted", "gmail_code_received_at", "gmail_code_expires_at", "connection_guide", "updated_by_user_id"
  )
  SELECT
    st."organization_id", 'store', s."store_id", 'Correo principal', s."authorized_forwarder_email",
    CASE WHEN ok."received_at" IS NOT NULL THEN 'active' ELSE 'pending' END,
    TRUE, s."mailbox_local_part", s."mailbox_domain", s."mailbox_rotated_at",
    ok."received_at", ok."received_at",
    s."gmail_code_encrypted", s."gmail_code_received_at", s."gmail_code_expires_at", s."connection_guide", s."updated_by_user_id"
  FROM "payment_assistant_settings" s
  JOIN "stores" st ON st."id" = s."store_id"
  -- `last_notice_at` también cambiaba con avisos sin comprobar: solo uno auténtico
  -- prueba la conexión. La firma de Nequi todavía no se puede comprobar.
  LEFT JOIN LATERAL (
    SELECT MAX(n."received_at") AS "received_at"
    FROM "bank_payment_notices" n
    WHERE n."store_id" = s."store_id"
      AND s."authorized_forwarder_email" IS NOT NULL
      AND n."forwarder_authorized"
      AND (n."signature_verified" OR n."bank" = 'nequi')
  ) ok ON TRUE
  WHERE s."mailbox_local_part" IS NOT NULL
    AND s."mailbox_domain" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "payment_notice_source_stores" x WHERE x."store_id" = s."store_id")
    AND NOT EXISTS (SELECT 1 FROM "payment_notice_sources" p WHERE p."store_id" = s."store_id")
  ON CONFLICT ("mailbox_local_part") DO NOTHING
  RETURNING "id", "store_id"
), served AS (
  INSERT INTO "payment_notice_source_stores" ("source_id", "store_id")
  SELECT "id", "store_id" FROM created
  ON CONFLICT DO NOTHING
)
INSERT INTO "payment_notice_source_accounts" ("source_id", "bank_account_id")
SELECT c."id", d."bank_account_id"
FROM created c
JOIN "payment_assistant_destination_accounts" d ON d."store_id" = c."store_id"
ON CONFLICT DO NOTHING;
