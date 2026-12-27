-- QUI-1208 (parte 4): biblioteca de documentos de referencia (PDF, Excel, CSV).
--
-- DATA IMPACT:
-- Tables affected: official_reference_documents (tabla nueva, vacía).
-- Expected row changes: 0
-- Destructive operations: none
-- FK/cascade risk: none (tabla sin relaciones)
-- Idempotency: IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS "official_reference_documents" (
  "id" SERIAL PRIMARY KEY,
  "title" VARCHAR(200) NOT NULL,
  "source" VARCHAR(255) NOT NULL,
  "year" INTEGER NOT NULL,
  "valid_from" DATE,
  "valid_until" DATE,
  "file_key" VARCHAR(500) NOT NULL,
  "file_name" VARCHAR(255) NOT NULL,
  "mime_type" VARCHAR(120) NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "is_published" BOOLEAN NOT NULL DEFAULT false,
  "archived_at" TIMESTAMP(6),
  "uploaded_by" INTEGER,
  "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "official_reference_documents_is_published_archived_at_idx"
  ON "official_reference_documents" ("is_published", "archived_at");
