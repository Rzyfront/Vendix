-- Numeración POR TIENDA · reserva de prefijo+número en la ORGANIZACIÓN
-- (revisión ciega r2, hallazgo bloqueante: dos resoluciones con el mismo
-- prefijo —dos tiendas, o una serie heredada y una nueva— podían entregar el
-- mismo número porque la comprobación se hacía en memoria y no en la base).
--
-- El generador inserta aquí el número que va a usar, en la MISMA transacción
-- que mueve el cursor (o que toma un reciclado). El único
-- `(organization_id, prefix, number)` es la garantía dura: si dos peticiones
-- compiten, una inserta y la otra recibe conflicto y salta al siguiente número
-- libre. Nunca se borra: un número reciclado vuelve a salir solo desde la
-- resolución que lo reservó.
--
-- DATA IMPACT:
-- Tables affected: invoice_number_reservations (NUEVA, vacía)
-- Expected row changes: 0 (tabla nueva)
-- Destructive operations: ninguna (sin DELETE, sin DROP, sin TRUNCATE, sin UPDATE)
-- FK/cascade risk: ninguna. Las 4 FK son ON DELETE RESTRICT: borrar una
--   organización, entidad, tienda o resolución con números reservados falla en
--   vez de perder la reserva (perderla reabriría la puerta a repetir un número).
-- Locks: tabla nueva y vacía; CREATE INDEX sobre tabla vacía es instantáneo.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS y FK guardadas con pg_constraint.

CREATE TABLE IF NOT EXISTS "invoice_number_reservations" (
  "id"                   SERIAL PRIMARY KEY,
  "organization_id"      INTEGER NOT NULL,
  "accounting_entity_id" INTEGER NOT NULL,
  "store_id"             INTEGER,
  "resolution_id"        INTEGER NOT NULL,
  "document_type"        "fiscal_document_type_enum" NOT NULL,
  "prefix"               VARCHAR(10) NOT NULL,
  "number"               INTEGER NOT NULL,
  "created_at"           TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_number_reservations_organization_fkey') THEN
    ALTER TABLE "invoice_number_reservations"
      ADD CONSTRAINT "invoice_number_reservations_organization_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_number_reservations_accounting_entity_fkey') THEN
    ALTER TABLE "invoice_number_reservations"
      ADD CONSTRAINT "invoice_number_reservations_accounting_entity_fkey"
      FOREIGN KEY ("accounting_entity_id") REFERENCES "accounting_entities"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_number_reservations_store_fkey') THEN
    ALTER TABLE "invoice_number_reservations"
      ADD CONSTRAINT "invoice_number_reservations_store_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_number_reservations_resolution_fkey') THEN
    ALTER TABLE "invoice_number_reservations"
      ADD CONSTRAINT "invoice_number_reservations_resolution_fkey"
      FOREIGN KEY ("resolution_id") REFERENCES "invoice_resolutions"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- La garantía: un prefijo+número pertenece a UNA sola resolución de la organización.
CREATE UNIQUE INDEX IF NOT EXISTS "invoice_number_reservations_org_prefix_number_key"
  ON "invoice_number_reservations"("organization_id", "prefix", "number");
CREATE INDEX IF NOT EXISTS "idx_invoice_number_reservations_resolution"
  ON "invoice_number_reservations"("resolution_id");
