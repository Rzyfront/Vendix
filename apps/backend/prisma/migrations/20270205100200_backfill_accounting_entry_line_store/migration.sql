-- =====================================================================
-- FT1 · M6 — Relleno de accounting_entry_lines.store_id (mutates rows).
--
-- ⚠️ MIGRATION ALERT: UPDATE of existing rows (scoped by WHERE, batched).
--
-- DATA IMPACT:
-- Decision: FT1 brief (Rafael, 4-dic): "M6 rellena accounting_entry_lines.store_id;
--   no mutar filas históricas más allá de eso."
-- Tables affected:
--   accounting_entry_lines.store_id  NULL -> accounting_entries.store_id of its entry.
--   Only that column of that table. Amounts, accounts, third party fields,
--   accounting_entries (incl. source_type/source_id) are never written.
-- Rows touched: lines whose store_id IS NULL and whose entry has a store
--   (entries of the organization entity, store_id NULL, keep NULL lines).
--   Count before deploy:
--     SELECT count(*) FROM accounting_entry_lines l
--       JOIN accounting_entries e ON e.id = l.entry_id
--      WHERE l.store_id IS NULL AND e.store_id IS NOT NULL;
-- Destructive operations: none. No DELETE, no DROP, no TRUNCATE, no schema change.
-- FK/cascade risk: none. The column is new (M5) and has no FK; values copied are
--   the entry's own store (already FK-checked on accounting_entries.store_id).
-- Batching: 20,000 line ids per UPDATE so each statement stays short.
-- Idempotency: WHERE l.store_id IS NULL; a second run updates nothing.
-- Rollback: not needed for correctness (column did not exist before M5);
--   readers use COALESCE(line.store_id, entry.store_id), so NULL and the
--   copied value read the same.
-- Approval: brief of FT1 (chat). Take a prod snapshot before deploy.
-- =====================================================================

DO $$
DECLARE
  batch_size CONSTANT INTEGER := 20000;
  min_id INTEGER;
  max_id INTEGER;
  cursor_id INTEGER;
BEGIN
  SELECT MIN(id), MAX(id) INTO min_id, max_id FROM accounting_entry_lines;
  IF min_id IS NULL THEN
    RETURN;
  END IF;

  cursor_id := min_id;
  WHILE cursor_id <= max_id LOOP
    UPDATE accounting_entry_lines l
       SET store_id = e.store_id
      FROM accounting_entries e
     WHERE l.entry_id = e.id
       AND l.id BETWEEN cursor_id AND cursor_id + batch_size - 1
       AND l.store_id IS NULL
       AND e.store_id IS NOT NULL;
    cursor_id := cursor_id + batch_size;
  END LOOP;
END $$;
