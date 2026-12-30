-- =====================================================
-- QUI-1492 · seed_puc_523560_propaganda_y_publicidad
-- =====================================================
-- DATA IMPACT:
-- - Tablas afectadas: chart_of_accounts (SOLO INSERT).
-- - Cambios de filas: por cada cuenta 5235 «Servicios» de gastos de ventas crea la
--   hoja 523560 «Propaganda y Publicidad» (gasto, débito, nivel 4, recibe
--   movimientos). `is_active` se hereda del padre. Es la cuenta de fábrica del
--   premio en saldo a favor; cada tienda puede cambiarla en Mapeos.
-- - Conteo esperado: hasta 1 fila por cada 5235 que no la tenga; 0 al repetirla.
-- - Un plan propio donde 5235 no es «Servicios» de gasto, o recibe movimientos, no
--   se toca: ahí el asiento se resuelve por el significado de la cuenta.
-- - Operaciones destructivas: NINGUNA (sin UPDATE, DELETE, DROP ni CASCADE).
-- - FK/cascade risk: ninguno (parent_id -> chart_of_accounts.id existente).
-- - Idempotencia: NOT EXISTS por organización, código y entidad contable, y
--   ON CONFLICT DO NOTHING para los únicos parciales.
-- - Patrón: 20260719170000_seed_puc_133005_anticipos_proveedores.
-- =====================================================

INSERT INTO chart_of_accounts
  (accounting_entity_id, organization_id, code, name, account_type, level, parent_id, nature, accepts_entries, is_active, created_at)
SELECT
  p.accounting_entity_id,
  p.organization_id,
  '523560',
  'Propaganda y Publicidad',
  'expense',
  4,
  p.id,
  'debit',
  TRUE,
  p.is_active,
  CURRENT_TIMESTAMP
FROM chart_of_accounts p
WHERE p.code = '5235'
  AND p.account_type = 'expense'
  AND p.accepts_entries = FALSE
  AND p.name ILIKE 'servicio%'
  AND NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.organization_id = p.organization_id
      AND c.code = '523560'
      AND c.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
  )
ON CONFLICT DO NOTHING;
