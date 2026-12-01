-- QUI-1032 — notas de mesa: control de versión optimista.
-- Aditiva e idempotente: no toca filas existentes más allá del valor por defecto.
ALTER TABLE "table_sessions"
  ADD COLUMN IF NOT EXISTS "informal_notes_version" INTEGER NOT NULL DEFAULT 0;
