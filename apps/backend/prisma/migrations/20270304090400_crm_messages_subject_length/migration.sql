-- QUI-1198 r3 H11 · El asunto de un correo se guarda completo.
--
-- crm_messages.subject pasa de VARCHAR(200) a VARCHAR(998), el largo máximo de
-- una línea de cabecera (RFC 5322 §2.1.1). Así «Reenviar» manda el mismo
-- asunto que recibió el cliente aunque pase de 200 caracteres.
--
-- DATA IMPACT:
--   Tables affected: crm_messages (solo esquema: se amplía el largo de una
--     columna; PostgreSQL no reescribe la tabla ni revalida filas al ampliar
--     un varchar).
--   Expected row changes: 0. Sin backfill.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni CASCADE.
--   FK/cascade risk: ninguno.
--   Idempotency: protegido por information_schema; solo amplía, nunca acorta.
--   Approval: plan ODD QUI-1198 (odd/tasks/bandeja-correos-enviados.md, D80).

-- ALTER COLUMN espera ACCESS EXCLUSIVE (breve, sin reescritura): si una
-- lectura larga retiene crm_messages, mejor fallar rápido que encolar envíos.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'crm_messages'
      AND column_name = 'subject'
      AND character_maximum_length < 998
  ) THEN
    ALTER TABLE "crm_messages" ALTER COLUMN "subject" TYPE VARCHAR(998);
  END IF;
END $$;
