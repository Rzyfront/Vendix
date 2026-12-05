import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * F1-Q3 = A (DT-89): contrato estático del backfill de dueño de presupuestos y
 * activos fijos. Solo asigna `store_id` a filas que lo tienen NULL, deja traza
 * en audit_logs por cada fila asignada y nunca borra ni reasigna.
 */
const NAME = '20270126100000_backfill_budgets_fixed_assets_store_owner';
const sql = readFileSync(
  resolve(__dirname, `../../../../prisma/migrations/${NAME}/migration.sql`),
  'utf8',
);
const executable = sql.replace(/--[^\n]*/g, '');
const statements = executable
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean);

describe(`migration ${NAME}`, () => {
  it('declares its data impact and never drops, truncates, deletes, alters or cascades', () => {
    expect(sql).toContain('-- DATA IMPACT:');
    expect(sql).toContain('No inventes dueños.');
    expect(executable).not.toMatch(/\b(?:DROP|TRUNCATE|DELETE|ALTER)\b/i);
    expect(executable).not.toMatch(/CASCADE/i);
  });

  it('has three statements: assets by entries, assets by single store, budgets by single store', () => {
    expect(statements).toHaveLength(3);
    const updates = executable.match(/UPDATE\s+(\w+)/gi) ?? [];
    expect(updates.map((u) => u.split(/\s+/)[1])).toEqual([
      'fixed_assets',
      'fixed_assets',
      'budgets',
    ]);
  });

  it('rows that already have store_id are never selected nor updated', () => {
    for (const statement of statements) {
      const [evidence, assigned] = statement.split(/assigned AS \(/);
      expect(evidence).toMatch(/WHERE (?:fa|b)\.store_id IS NULL/);
      expect(assigned).toMatch(/AND (?:fa|b)\.store_id IS NULL\s+RETURNING/);
      expect(assigned).toMatch(/SET store_id = e\.store_id\s+FROM evidence e/);
    }
  });

  it('assigns only stores of the same organization, and single-store evidence requires exactly one store', () => {
    expect(statements[0]).toContain('s.organization_id = fa.organization_id');
    expect(statements[0]).toContain('HAVING COUNT(DISTINCT ae.store_id) = 1');
    expect(statements[1]).toContain(
      '(SELECT COUNT(*) FROM stores s2 WHERE s2.organization_id = fa.organization_id) = 1',
    );
    expect(statements[2]).toContain(
      '(SELECT COUNT(*) FROM stores s2 WHERE s2.organization_id = b.organization_id) = 1',
    );
    expect(statements[1]).toContain('s.created_at <= fa.created_at');
    expect(statements[2]).toContain('s.created_at <= b.created_at');
  });

  it('budgets skip rows that would break the (organization, store, period, name) key', () => {
    expect(statements[2]).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM budgets o/);
    expect(statements[2]).toContain('(o.store_id IS NULL OR o.store_id = s.id)');
  });

  it('writes one audit_logs row per assigned row, only from the rows it updated', () => {
    for (const statement of statements) {
      expect(statement).toMatch(/INSERT INTO audit_logs/);
      expect(statement).toMatch(/FROM assigned a$/);
      expect(statement).toContain(`'migration', '${NAME}'`);
    }
    expect(executable.match(/INSERT INTO (\w+)/g)).toEqual([
      'INSERT INTO audit_logs',
      'INSERT INTO audit_logs',
      'INSERT INTO audit_logs',
    ]);
  });
});
