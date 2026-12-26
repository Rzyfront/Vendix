-- membership_plans: impuesto opcional del plan.
--
-- Mismo mecanismo que `service_stations.rental_tax_category_id`: el plan puede
-- llevar una categoría de impuesto (IVA/INC, una sola tasa > 0) y su modo
-- (incluido en el precio o agregado encima).
-- NULL = sin impuesto = lo que cobran hoy todos los planes existentes.
--
-- DATA IMPACT:
--   Tables affected: membership_plans (2 columnas nuevas, 1 índice, 1 FK).
--   Expected row changes: 0. No DML. Filas existentes: categoría NULL y modo
--   agregado (default false, metadata-only en PG >= 11).
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni CASCADE.
--   FK/cascade risk: FK a tax_categories ON DELETE RESTRICT (una categoría en
--   uso no se borra en silencio; archivarla no toca los planes).
--   Idempotency: ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS y FK
--   protegida con pg_constraint; reejecutar no cambia nada.
--   Approval: T37.4, decisión de Rafael (2026-12-23).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "membership_plans" ADD COLUMN IF NOT EXISTS "tax_category_id" INTEGER;
ALTER TABLE "membership_plans" ADD COLUMN IF NOT EXISTS "tax_is_inclusive" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "membership_plans_tax_category_id_idx" ON "membership_plans"("tax_category_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'membership_plans_tax_category_id_fkey'
  ) THEN
    ALTER TABLE "membership_plans"
      ADD CONSTRAINT "membership_plans_tax_category_id_fkey"
      FOREIGN KEY ("tax_category_id") REFERENCES "tax_categories"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
