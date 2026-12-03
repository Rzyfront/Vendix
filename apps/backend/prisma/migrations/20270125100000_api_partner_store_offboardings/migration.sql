-- Factura API F-C · C6 (S19): marca explícita de «comercio dado de baja» por el
-- aliado. Tabla NUEVA y aparte: no agrega columnas a `stores` (todo SELECT de
-- stores las nombraría) ni depende de `store_subscriptions` (los comercios del
-- aliado no siempre tienen suscripción). Con ella, crear llaves para una tienda
-- dada de baja se rechaza.
--
-- DATA IMPACT:
-- Tables affected: api_partner_store_offboardings (NUEVA).
-- Expected row changes: +0 (solo esquema; ninguna fila existente se lee ni se muta).
-- Destructive operations: none (sin DROP / TRUNCATE / UPDATE / DELETE).
-- FK/cascade risk: FK nueva hacia stores ON DELETE RESTRICT; ningún CASCADE.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS, FK guardada por pg_constraint.
-- Skill: vendix-prisma-migrations.

-- CreateTable
CREATE TABLE IF NOT EXISTS "api_partner_store_offboardings" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "offboarded_by_user_id" INTEGER,
    "offboarded_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_partner_store_offboardings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "api_partner_store_offboardings_store_id_key" ON "api_partner_store_offboardings"("store_id");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'api_partner_store_offboardings_store_id_fkey') THEN
    ALTER TABLE "api_partner_store_offboardings" ADD CONSTRAINT "api_partner_store_offboardings_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
