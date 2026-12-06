-- FV6 fix1 (P-FV6.1 = A, P-FV6.2 = A): centros de costo por tienda.
--
-- DATA IMPACT:
-- Tables affected: cost_centers (nueva), employees, accounting_entry_lines
-- Expected row changes:
--   * cost_centers: INSERT de 3 filas por tienda existente (ADM Administrativo,
--     VEN Ventas, OPE Operativo). ON CONFLICT DO NOTHING: re-ejecutar no duplica.
--   * employees: UPDATE solo de filas con cost_center_id IS NULL y con tienda
--     asignada; toman el centro sembrado de su tienda principal (o la primera
--     asignada) cuyo grupo coincide con su cost_center actual. Ningún otro
--     campo cambia; cost_center (51/52/72) queda igual.
--   * accounting_entry_lines: solo la columna nueva (NULL). Ninguna fila cambia.
-- Destructive operations: none (sin DROP, DELETE, TRUNCATE ni CASCADE).
-- FK/cascade risk: FKs nuevas con ON DELETE SET NULL (hijos) y RESTRICT hacia
--   organizations/stores. Ninguna tabla existente pierde filas.
-- Idempotency: CREATE ... IF NOT EXISTS, constraints guardadas por
--   pg_constraint, ON CONFLICT DO NOTHING y UPDATE ... WHERE cost_center_id IS NULL.
-- Approval: Rafael, chat 2026-12-04 13:51 (P-FV6.1 = A y P-FV6.2 = A).

CREATE TABLE IF NOT EXISTS "cost_centers" (
  "id" SERIAL NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "code" VARCHAR(20) NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "kind" "cost_center_enum" NOT NULL DEFAULT 'administrative',
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cost_centers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "cost_centers_store_id_code_key" ON "cost_centers"("store_id", "code");
CREATE INDEX IF NOT EXISTS "cost_centers_organization_id_idx" ON "cost_centers"("organization_id");

ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "cost_center_id" INTEGER;
CREATE INDEX IF NOT EXISTS "employees_cost_center_id_idx" ON "employees"("cost_center_id");

ALTER TABLE "accounting_entry_lines" ADD COLUMN IF NOT EXISTS "cost_center_id" INTEGER;
CREATE INDEX IF NOT EXISTS "accounting_entry_lines_cost_center_id_idx" ON "accounting_entry_lines"("cost_center_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cost_centers_organization_id_fkey') THEN
    ALTER TABLE "cost_centers" ADD CONSTRAINT "cost_centers_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cost_centers_store_id_fkey') THEN
    ALTER TABLE "cost_centers" ADD CONSTRAINT "cost_centers_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employees_cost_center_id_fkey') THEN
    ALTER TABLE "employees" ADD CONSTRAINT "employees_cost_center_id_fkey"
      FOREIGN KEY ("cost_center_id") REFERENCES "cost_centers"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounting_entry_lines_cost_center_id_fkey') THEN
    ALTER TABLE "accounting_entry_lines" ADD CONSTRAINT "accounting_entry_lines_cost_center_id_fkey"
      FOREIGN KEY ("cost_center_id") REFERENCES "cost_centers"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

-- Siembra: los tres centros de siempre en cada tienda.
INSERT INTO "cost_centers" ("organization_id", "store_id", "code", "name", "kind")
SELECT s."organization_id", s."id", seed."code", seed."name", seed."kind"::"cost_center_enum"
FROM "stores" s
CROSS JOIN (VALUES
  ('ADM', 'Administrativo', 'administrative'),
  ('VEN', 'Ventas', 'sales'),
  ('OPE', 'Operativo', 'operational')
) AS seed("code", "name", "kind")
ON CONFLICT ("store_id", "code") DO NOTHING;

-- Empleados: el centro sembrado de su tienda con el mismo grupo que ya tenían.
UPDATE "employees" e
SET "cost_center_id" = cc."id"
FROM (
  SELECT DISTINCT ON (es."employee_id") es."employee_id", es."store_id"
  FROM "employee_stores" es
  ORDER BY es."employee_id", es."is_primary" DESC, (es."status" = 'active') DESC, es."id" ASC
) home
JOIN "cost_centers" cc ON cc."store_id" = home."store_id"
WHERE home."employee_id" = e."id"
  AND cc."kind" = e."cost_center"
  AND cc."code" IN ('ADM', 'VEN', 'OPE')
  AND e."cost_center_id" IS NULL;
