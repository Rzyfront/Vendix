-- Numeración POR TIENDA · R5 «recuperar huecos» (Rafael, 2026-12-10):
--   «si por algún motivo se corrompió alguno por error al facturar, poder usarlo
--   después».
--
-- Tabla de registro de consecutivos LIBERADOS. Un número entra aquí solo cuando
-- el documento que lo tenía se descarta del todo sin que la DIAN lo aceptara
-- (fallo interno al crear el documento, borrador descartado sin enviar, rechazo
-- definitivo anulado). El generador toma el más bajo disponible de la misma
-- resolución, bajo el candado de la resolución, antes de mover el cursor.
--
-- DATA IMPACT:
-- Tables affected: invoice_number_recycles (NUEVA, vacía)
-- Expected row changes: 0 filas (solo DDL; no se toca ninguna tabla existente)
-- Destructive operations: ninguna (sin DELETE, sin DROP, sin TRUNCATE)
-- FK/cascade risk: ninguno. Las 4 FK son ON DELETE RESTRICT (nunca CASCADE):
--   borrar una organización, entidad, tienda o resolución con números
--   registrados falla en vez de borrar el registro. source_document_id y
--   reused_by_document_id NO tienen FK a propósito: un borrador se borra físico
--   (InvoicingService.remove) y su número liberado tiene que sobrevivir.
-- Índice único PARCIAL (resolution_id, number) WHERE reused_at IS NULL: un
--   número no puede estar disponible dos veces. No está en schema.prisma
--   (Prisma no soporta índices parciales); si un `migrate dev` propone
--   borrarlo, rechazarlo.
-- Locks: tabla nueva y vacía, CREATE INDEX instantáneo.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS y FK guardadas con pg_constraint.

CREATE TABLE IF NOT EXISTS "invoice_number_recycles" (
  "id"                    SERIAL PRIMARY KEY,
  "organization_id"       INTEGER NOT NULL,
  "accounting_entity_id"  INTEGER NOT NULL,
  "store_id"              INTEGER,
  "resolution_id"         INTEGER NOT NULL,
  "document_type"         "fiscal_document_type_enum" NOT NULL,
  "prefix"                VARCHAR(10) NOT NULL,
  "number"                INTEGER NOT NULL,
  "reason"                VARCHAR(40) NOT NULL,
  "source_document_id"    INTEGER,
  "released_at"           TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reused_at"             TIMESTAMP(6),
  "reused_by_document_id" INTEGER,
  "created_at"            TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_number_recycles_organization_fkey') THEN
    ALTER TABLE "invoice_number_recycles"
      ADD CONSTRAINT "invoice_number_recycles_organization_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_number_recycles_accounting_entity_fkey') THEN
    ALTER TABLE "invoice_number_recycles"
      ADD CONSTRAINT "invoice_number_recycles_accounting_entity_fkey"
      FOREIGN KEY ("accounting_entity_id") REFERENCES "accounting_entities"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_number_recycles_store_fkey') THEN
    ALTER TABLE "invoice_number_recycles"
      ADD CONSTRAINT "invoice_number_recycles_store_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_number_recycles_resolution_fkey') THEN
    ALTER TABLE "invoice_number_recycles"
      ADD CONSTRAINT "invoice_number_recycles_resolution_fkey"
      FOREIGN KEY ("resolution_id") REFERENCES "invoice_resolutions"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "idx_invoice_number_recycles_resolution_available"
  ON "invoice_number_recycles"("resolution_id", "reused_at", "number");
CREATE INDEX IF NOT EXISTS "idx_invoice_number_recycles_org_entity"
  ON "invoice_number_recycles"("organization_id", "accounting_entity_id");
CREATE INDEX IF NOT EXISTS "idx_invoice_number_recycles_store"
  ON "invoice_number_recycles"("store_id");
CREATE UNIQUE INDEX IF NOT EXISTS "invoice_number_recycles_available_key"
  ON "invoice_number_recycles"("resolution_id", "number")
  WHERE "reused_at" IS NULL;
