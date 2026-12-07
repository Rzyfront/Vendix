-- DATA IMPACT: ninguno sobre filas existentes (tabla nueva, funciones y triggers).
-- Tables affected: fiscal_onboarding_events (nueva, con dos triggers append-only).
-- Existing row changes: ninguno; sin backfill. El historial empieza a llenarse
--   con las transiciones que ocurran desde el deploy (no se inventan eventos pasados).
-- Destructive operations: ninguna; no hay DROP, DELETE, UPDATE, TRUNCATE ni CASCADE.
-- FK/cascade risk: ninguno. La tabla no tiene FKs a propósito: el historial
--   sobrevive al borrado de la configuración DIAN o de la resolución y nunca
--   bloquea esos borrados.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS, CREATE OR REPLACE FUNCTION,
--   triggers guardados con pg_trigger.
-- Approval: QUI-1081 (hijo de QUI-680), migración aditiva.

CREATE TABLE IF NOT EXISTS "fiscal_onboarding_events" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "store_id" INTEGER,
    "fiscal_scope" "fiscal_scope_enum" NOT NULL,
    "accounting_entity_id" INTEGER,
    "event_type" VARCHAR(50) NOT NULL,
    "dian_configuration_id" INTEGER,
    "configuration_type" VARCHAR(50),
    "invoice_resolution_id" INTEGER,
    "actor_user_id" INTEGER,
    "actor_source" VARCHAR(20) NOT NULL,
    "payload" JSONB,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fiscal_onboarding_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "fiscal_onboarding_events_organization_id_created_at_idx"
    ON "fiscal_onboarding_events"("organization_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "fiscal_onboarding_events_store_id_created_at_idx"
    ON "fiscal_onboarding_events"("store_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "fiscal_onboarding_events_dian_configuration_id_idx"
    ON "fiscal_onboarding_events"("dian_configuration_id");
CREATE INDEX IF NOT EXISTS "fiscal_onboarding_events_event_type_idx"
    ON "fiscal_onboarding_events"("event_type");

-- Append-only: ninguna sesión puede editar, borrar ni vaciar el historial.
CREATE OR REPLACE FUNCTION "fiscal_onboarding_events_block_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'fiscal_onboarding_events is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'P0001';
END;
$$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'fiscal_onboarding_events_append_only'
      AND tgrelid = '"fiscal_onboarding_events"'::regclass
  ) THEN
    CREATE TRIGGER "fiscal_onboarding_events_append_only"
      BEFORE UPDATE OR DELETE ON "fiscal_onboarding_events"
      FOR EACH ROW EXECUTE FUNCTION "fiscal_onboarding_events_block_mutation"();
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'fiscal_onboarding_events_no_truncate'
      AND tgrelid = '"fiscal_onboarding_events"'::regclass
  ) THEN
    CREATE TRIGGER "fiscal_onboarding_events_no_truncate"
      BEFORE TRUNCATE ON "fiscal_onboarding_events"
      FOR EACH STATEMENT EXECUTE FUNCTION "fiscal_onboarding_events_block_mutation"();
  END IF;
END $$;
