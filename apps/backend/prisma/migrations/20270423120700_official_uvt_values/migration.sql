-- QUI-1207: UVT oficial por año, administrada por el súper admin y heredada por
-- todas las organizaciones. `uvt_values` no se toca: sus filas siguen siendo la
-- sobrescritura de cada organización.
--
-- DATA IMPACT:
-- Tables affected: official_uvt_values (tabla nueva).
-- Expected row changes: 3 filas nuevas (UVT 2024, 2025 y 2026).
-- Destructive operations: none
-- FK/cascade risk: none (tabla sin relaciones)
-- Idempotency: IF NOT EXISTS y ON CONFLICT DO NOTHING; reejecutar no pisa un
--   valor corregido por el súper admin.
-- Fuentes: Resolución DIAN 000187 del 28-nov-2023 (Diario Oficial 52.613),
--   Resolución DIAN 000193 del 4-dic-2024 (Diario Oficial 52.961) y
--   Resolución DIAN 000238 del 15-dic-2025 (Diario Oficial 53.338).

CREATE TABLE IF NOT EXISTS "official_uvt_values" (
  "id" SERIAL PRIMARY KEY,
  "year" INTEGER NOT NULL,
  "value_cop" DECIMAL(12, 2) NOT NULL,
  "effective_from" DATE NOT NULL,
  "source_ref" VARCHAR(255),
  "updated_by" INTEGER,
  "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "official_uvt_values_year_key"
  ON "official_uvt_values" ("year");

INSERT INTO "official_uvt_values" ("year", "value_cop", "effective_from", "source_ref")
VALUES
  (2024, 47065, DATE '2024-01-01', 'Resolución DIAN 000187 del 28 de noviembre de 2023'),
  (2025, 49799, DATE '2025-01-01', 'Resolución DIAN 000193 del 4 de diciembre de 2024'),
  (2026, 52374, DATE '2026-01-01', 'Resolución DIAN 000238 del 15 de diciembre de 2025')
ON CONFLICT ("year") DO NOTHING;
