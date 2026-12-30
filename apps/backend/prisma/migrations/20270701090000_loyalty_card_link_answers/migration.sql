-- QUI-1492 · Fidelidad: lo que respondió la persona en cada enlace de su tarjeta.
--
-- Un enlace sin confirmar no puede cambiar la cuenta de nadie: el nombre que
-- escribió y sus respuestas esperan aquí hasta que la caja la confirme.
--
-- DATA IMPACT:
--   Tables affected: loyalty_cards (+6 columnas opcionales y una llave a stores).
--   Expected row changes: ninguna; la tabla nace vacía y nada la usa todavía.
--   Destructive operations: ninguna.
--   FK/cascade risk: RESTRICT; no borra en cascada.
--   Idempotency: IF NOT EXISTS y guarda por catálogo; se puede correr dos veces.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "loyalty_cards"
  ADD COLUMN IF NOT EXISTS "store_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "holder_name" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "marketing_opt_in" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "marketing_answered_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "notices_enabled" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "terms_version" VARCHAR(20);

CREATE INDEX IF NOT EXISTS "loyalty_cards_store_id_idx" ON "loyalty_cards"("store_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_cards_store_id_fkey') THEN
    ALTER TABLE "loyalty_cards"
      ADD CONSTRAINT "loyalty_cards_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
