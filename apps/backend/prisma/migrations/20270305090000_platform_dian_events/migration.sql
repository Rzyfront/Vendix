-- QUI-1188 — Eventos RADIAN de las facturas de plataforma.
--
-- DATA IMPACT: ninguno. No se borra ni se modifica ninguna fila.
--   - platform_dian_events: tabla nueva y vacía, ligada a fiscal_transmissions
--     (las facturas de plataforma viven ahí, no en invoices).
--   - dian_document_events (riel tienda) no se toca.
-- Destructive operations: none.
-- FK/cascade risk: FKs nuevas con ON DELETE RESTRICT (datos fiscales).
-- Idempotente: IF NOT EXISTS / guardas en pg_constraint.

CREATE TABLE IF NOT EXISTS "platform_dian_events" (
  "id" SERIAL NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "fiscal_transmission_id" INTEGER NOT NULL,
  "dian_configuration_id" INTEGER,
  "event_code" VARCHAR(3) NOT NULL,
  "source" VARCHAR(20) NOT NULL,
  "event_number" VARCHAR(50),
  "cude" VARCHAR(255),
  "referenced_cufe" VARCHAR(255),
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "event_date" TIMESTAMP(6),
  "dian_status_code" VARCHAR(20),
  "dian_status_message" TEXT,
  "request_xml" TEXT,
  "response_xml" TEXT,
  "issued_at" TIMESTAMP(6),
  "synced_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_dian_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "platform_dian_events_fiscal_transmission_id_event_code_key"
  ON "platform_dian_events"("fiscal_transmission_id", "event_code");
CREATE INDEX IF NOT EXISTS "platform_dian_events_organization_id_idx"
  ON "platform_dian_events"("organization_id");
CREATE INDEX IF NOT EXISTS "platform_dian_events_status_created_at_idx"
  ON "platform_dian_events"("status", "created_at");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_dian_events_organization_id_fkey') THEN
    ALTER TABLE "platform_dian_events"
      ADD CONSTRAINT "platform_dian_events_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_dian_events_fiscal_transmission_id_fkey') THEN
    ALTER TABLE "platform_dian_events"
      ADD CONSTRAINT "platform_dian_events_fiscal_transmission_id_fkey"
      FOREIGN KEY ("fiscal_transmission_id") REFERENCES "fiscal_transmissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
