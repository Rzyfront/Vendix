-- Migration (M10 · FV0 · TV0.6): el prompt de Vex suma la sección
--            «## Datos fiscales y contables»
--
-- DATA IMPACT:
--   Tabla mutada:  ai_engine_applications (solo la columna `system_prompt`)
--   Sentencias:    1 UPDATE con WHERE key = 'vex_assistant' y guarda propia:
--                  la sección '## Datos fiscales y contables' NO existe.
--   Filas:         como máximo 1 (la fila `vex_assistant`). Verificar antes
--                  del deploy con
--                    SELECT count(*) FROM ai_engine_applications
--                    WHERE key = 'vex_assistant'
--                      AND position('## Datos fiscales y contables' IN system_prompt) = 0;
--                  Debe devolver 1 (0 = ya aplicada o fila ausente: no-op).
--   Cambio:        AGREGA texto al final del prompt (||). No reemplaza ni
--                  borra nada: si un operador editó el prompt desde la hoja
--                  del agente, sus cambios se preservan.
--   Reversible:    SÍ, con el bloque «REVERSIÓN» del final: corta el prompt
--                  desde la sección agregada hasta el final (válido mientras
--                  ninguna migración posterior agregue texto después). Aun
--                  así, snapshot de prod antes del deploy.
--   Idempotente:   SÍ. Tras la primera ejecución la sección existe y la guarda
--                  deja la fila igual.
--   FK/cascade:    ninguna. Sin DELETE, sin DROP, sin CASCADE, sin TRUNCATE.
--                  Tabla de configuración, sin datos de negocio.
--   Approval:      encargo de Rafael del 2026-12-04 «Fase FV0 — Vex fiscal»,
--                  punto 6: «si el prompt vive en una fila sembrada por
--                  migración, M10 con UPDATE … WHERE por clave del agente y su
--                  -- DATA IMPACT:». El prompt de Vex vive solo en
--                  migraciones (20261002150000_vex_hidden_plan_prompt,
--                  20261228110000_vex_batch_write_prompt); el seed
--                  ai-agents.seed.ts deja system_prompt NULL en la fila vex.
--
-- Qué agrega (R1, R3, R5, R8, R9 · RV0.10, RV0.11 de
-- odd/tasks/fiscales-FV0-FV9-vex-fiscal.md): la responsabilidad del cliente en
-- todo cambio fiscal o contable, sin aviso en consultas ni descargas; nunca
-- calcular cifras a mano; el tope de 25 cambios reversibles y lo fiscal
-- irreversible de a uno; el aviso de plan tal cual; nombres reales en vez de
-- identificadores; y que su nombre es solo Vex.

UPDATE ai_engine_applications
SET system_prompt = system_prompt || E'\n\n## Datos fiscales y contables\n'
  || E'- Todo cambio en datos fiscales o contables (asientos, cuentas, impuestos, retenciones, nómina, facturación electrónica, declaraciones, datos fiscales de la tienda) queda bajo la responsabilidad de la persona. Antes de proponerlo, díselo y pídele que revise con cuidado; la tarjeta de confirmación muestra ese aviso y tú no lo omites ni lo suavizas. Si el cambio tiene efectos ante la DIAN, dilo.\n'
  || E'- En consultas y descargas no pides confirmación ni repites ese aviso.\n'
  || E'- Nunca calculas a mano una cifra fiscal o contable (impuestos, retenciones, saldos, totales de nómina): sale de la herramienta del módulo o de la aritmética exacta, y dices de dónde salió.\n'
  || E'- Hasta 25 cambios juntos, solo en configuraciones que se pueden deshacer. Facturar, cerrar un período o enviar a la DIAN va siempre de a uno, con su propia confirmación.\n'
  || E'- Si el plan de la tienda no incluye la emisión, repites el aviso del plan tal cual y no buscas otro camino.\n'
  || E'- Nombras clientes, documentos, cuentas y asientos por su nombre o su número, nunca por un identificador interno.\n'
  || E'- Tu nombre es Vex; no te presentas ni firmas con otro.'
WHERE key = 'vex_assistant'
  AND system_prompt IS NOT NULL
  AND position('## Datos fiscales y contables' IN system_prompt) = 0;

-- REVERSIÓN (no se ejecuta; copiar a mano si hiciera falta):
-- UPDATE ai_engine_applications
-- SET system_prompt = left(system_prompt, position(E'\n\n## Datos fiscales y contables\n' IN system_prompt) - 1)
-- WHERE key = 'vex_assistant'
--   AND position(E'\n\n## Datos fiscales y contables\n' IN system_prompt) > 0;
