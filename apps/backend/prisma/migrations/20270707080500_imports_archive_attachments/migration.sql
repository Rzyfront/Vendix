-- Importador universal u6-14 (D21, ODD §18.2): documentos adjuntos del archivo
-- histórico y borrado de datos personales.
--
-- `import_archive_attachments`: un PDF o una imagen que el dueño trajo del
-- sistema anterior. El contenido va cifrado en S3 (`imports-archive/`); aquí, a
-- qué conjunto y a qué número de documento pertenece. Sin número = «Documentos
-- sin vincular». `import_sources.archive_tables_deleted_at`: el dueño eliminó
-- los datos guardados de ese archivo; el archivo histórico no los vuelve a escribir.
-- `import_sources.archive_erase_requested_at`: ya se borró a una persona de esas
-- filas y falta borrar el original; un borrado que se cortó se termina por aquí.
-- `import_sources.archive_rows_deleted_at`: se eliminó al menos una hoja de ese
-- archivo y su original puede tener todavía lo que decía.
-- `import_archives.erase_started_at`: se borró a una persona de ese conjunto y
-- faltan por quitar versiones anteriores de sus trozos en S3.
--
-- DATA IMPACT:
-- Tables affected: import_archive_attachments (nueva), import_sources (3 columnas
--   nuevas, sin DEFAULT), import_archives (1 columna nueva, sin DEFAULT)
-- Expected row changes: ninguna
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno; la FK de la tabla nueva es RESTRICT y lleva la
--   tienda, como en las demás hijas del archivo
-- Idempotency: IF NOT EXISTS en cada sentencia

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archive_tables_deleted_at" TIMESTAMPTZ(6);
ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archive_erase_requested_at" TIMESTAMPTZ(6);
ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archive_rows_deleted_at" TIMESTAMPTZ(6);
ALTER TABLE "import_archives" ADD COLUMN IF NOT EXISTS "erase_started_at" TIMESTAMPTZ(6);

CREATE TABLE IF NOT EXISTS "import_archive_attachments" (
  "id" SERIAL NOT NULL,
  "archive_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "document_number" VARCHAR(64),
  "file_name" VARCHAR(255) NOT NULL,
  "mime" VARCHAR(64) NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "sha256" CHAR(64) NOT NULL,
  "s3_key" VARCHAR(255) NOT NULL,
  "stored_at" TIMESTAMPTZ(6),
  "deleted_at" TIMESTAMPTZ(6),
  "created_by" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "import_archive_attachments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_archive_attachments_archive_id_store_id_fkey" FOREIGN KEY ("archive_id", "store_id")
    REFERENCES "import_archives" ("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

-- El mismo archivo subido dos veces queda una vez.
CREATE UNIQUE INDEX IF NOT EXISTS "import_archive_attachments_archive_id_sha256_file_name_key"
  ON "import_archive_attachments" ("archive_id", "sha256", "file_name");
CREATE INDEX IF NOT EXISTS "import_archive_attachments_store_id_archive_id_document_num_idx"
  ON "import_archive_attachments" ("store_id", "archive_id", "document_number");
