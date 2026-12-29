-- QUI-1492 · Fidelidad: emisores y pases de billetera.
--
-- DATA IMPACT:
--   Tables affected: loyalty_wallet_issuers y loyalty_passes (nuevas).
--   Expected row changes: ninguna; las tablas nacen vacías.
--   Destructive operations: ninguna.
--   FK/cascade risk: RESTRICT.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.
-- Apple queda por fuera por ahora (T268): el emisor guarda sus datos, pero no se
-- crean las tablas de dispositivos ni el token del pase; se agregan con esa parte.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "loyalty_wallet_issuers" (
    "id" SERIAL NOT NULL,
    "platform" VARCHAR(10) NOT NULL,
    "owner" VARCHAR(20) NOT NULL,
    "organization_id" INTEGER,
    "label" VARCHAR(80) NOT NULL,
    "team_id" VARCHAR(20),
    "pass_type_id" VARCHAR(120),
    "cert_enc" TEXT,
    "key_pass_enc" TEXT,
    "cert_serial" VARCHAR(80),
    "cert_expires_at" TIMESTAMPTZ(6),
    "issuer_id" VARCHAR(40),
    "service_account_email" VARCHAR(255),
    "key_id" VARCHAR(80),
    "key_enc" TEXT,
    "multi_brand_approved" BOOLEAN NOT NULL DEFAULT false,
    "approval_note" VARCHAR(500),
    "approved_by" INTEGER,
    "approved_at" TIMESTAMPTZ(6),
    "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
    "last_check_at" TIMESTAMPTZ(6),
    "last_error" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_wallet_issuers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_wallet_issuers_platform_check" CHECK ("platform" IN ('apple', 'google')),
    CONSTRAINT "loyalty_wallet_issuers_owner_check" CHECK (("owner" = 'platform' AND "organization_id" IS NULL) OR ("owner" = 'organization' AND "organization_id" IS NOT NULL)),
    CONSTRAINT "loyalty_wallet_issuers_status_check" CHECK ("status" IN ('draft', 'testing', 'active', 'disabled', 'revoked'))
);

CREATE TABLE IF NOT EXISTS "loyalty_passes" (
    "id" SERIAL NOT NULL,
    "serial" UUID NOT NULL DEFAULT gen_random_uuid(),
    "card_id" INTEGER NOT NULL,
    "platform" VARCHAR(10) NOT NULL,
    "issuer_id" INTEGER NOT NULL,
    "object_ref" VARCHAR(255),
    "status" VARCHAR(20) NOT NULL DEFAULT 'created',
    "content_hash" CHAR(64),
    "content_version" BIGINT NOT NULL DEFAULT 0,
    "synced_version" BIGINT NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" VARCHAR(500),
    "installed_at" TIMESTAMPTZ(6),
    "removed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_passes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_passes_platform_check" CHECK ("platform" IN ('apple', 'google')),
    CONSTRAINT "loyalty_passes_status_check" CHECK ("status" IN ('created', 'installed', 'removed', 'voided'))
);

CREATE INDEX IF NOT EXISTS "loyalty_wallet_issuers_organization_id_idx" ON "loyalty_wallet_issuers"("organization_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_passes_serial_key" ON "loyalty_passes"("serial");
CREATE INDEX IF NOT EXISTS "loyalty_passes_issuer_id_idx" ON "loyalty_passes"("issuer_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_passes_card_id_platform_key" ON "loyalty_passes"("card_id", "platform");

-- Un emisor activo por billetera: el de Vendix y uno por organización.
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_wallet_issuers_active_platform_uq"
  ON "loyalty_wallet_issuers" ("platform") WHERE "owner" = 'platform' AND "status" = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_wallet_issuers_active_organization_uq"
  ON "loyalty_wallet_issuers" ("platform", "organization_id") WHERE "owner" = 'organization' AND "status" = 'active';
-- Cola de pases por actualizar.
CREATE INDEX IF NOT EXISTS "loyalty_passes_pending_idx"
  ON "loyalty_passes" ("platform", "next_attempt_at") WHERE "synced_version" < "content_version";

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_wallet_issuers_organization_id_fkey') THEN
    ALTER TABLE "loyalty_wallet_issuers"
      ADD CONSTRAINT "loyalty_wallet_issuers_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_passes_card_id_fkey') THEN
    ALTER TABLE "loyalty_passes"
      ADD CONSTRAINT "loyalty_passes_card_id_fkey"
      FOREIGN KEY ("card_id") REFERENCES "loyalty_cards"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_passes_issuer_id_fkey') THEN
    ALTER TABLE "loyalty_passes"
      ADD CONSTRAINT "loyalty_passes_issuer_id_fkey"
      FOREIGN KEY ("issuer_id") REFERENCES "loyalty_wallet_issuers"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
