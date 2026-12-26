-- QUI-1377: datos completos del proveedor y de la compra en los documentos
-- soporte de la plataforma (Super Admin). Plan en odd/tasks/documento-soporte-superadmin.md.
--
-- DATA IMPACT:
--   Tables affected: vendor_support_documents (solo columnas nuevas, todas
--   opcionales y sin valor por defecto: no se reescribe ninguna fila).
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno (no se crean ni se quitan llaves foráneas).
--   Idempotency: ADD COLUMN IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "vendor_support_documents"
  ADD COLUMN IF NOT EXISTS "vendor_document_type" VARCHAR(5),
  ADD COLUMN IF NOT EXISTS "vendor_nit_dv" VARCHAR(1),
  ADD COLUMN IF NOT EXISTS "vendor_person_type" VARCHAR(1),
  ADD COLUMN IF NOT EXISTS "vendor_country_code" VARCHAR(2),
  ADD COLUMN IF NOT EXISTS "vendor_department_code" VARCHAR(5),
  ADD COLUMN IF NOT EXISTS "vendor_department_name" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "vendor_city_code" VARCHAR(5),
  ADD COLUMN IF NOT EXISTS "vendor_city_name" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "vendor_address" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "vendor_postal_code" VARCHAR(10),
  ADD COLUMN IF NOT EXISTS "vendor_email" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "items" JSONB,
  ADD COLUMN IF NOT EXISTS "tax_rate" DECIMAL(5,2),
  ADD COLUMN IF NOT EXISTS "withholdings" JSONB,
  ADD COLUMN IF NOT EXISTS "withholding_amount" DECIMAL(18,4),
  ADD COLUMN IF NOT EXISTS "payment_form" VARCHAR(1),
  ADD COLUMN IF NOT EXISTS "payment_means_code" VARCHAR(5),
  ADD COLUMN IF NOT EXISTS "due_date" DATE;
