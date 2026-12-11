-- OPS-37 · Fuente del alta de cada organización.
--
-- organizations.signup_attribution guarda, al registrarse el dueño, de dónde
-- llegó la visita (canal derivado en el backend, UTM, host de referencia y
-- página de entrada). Sin datos personales: ni URL completa, ni IP, ni gclid.
-- Nula en las organizaciones anteriores y en altas sin dato (app, API).
--
-- DATA IMPACT:
--   Tables affected: organizations (solo esquema: 1 columna JSONB nula, sin
--     DEFAULT ni reescritura de la tabla).
--   Expected row changes: 0. Sin backfill.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni CASCADE.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD COLUMN IF NOT EXISTS.
--   Approval: mejora 2 del cierre OPS-37 de noviembre, aprobada por Adel el
--     8-dic; la revisa Rafa en el PR.

-- Un ALTER TABLE espera ACCESS EXCLUSIVE: si una lectura larga retiene la
-- tabla, mejor fallar rápido que encolar el login y el registro detrás.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "signup_attribution" JSONB;
