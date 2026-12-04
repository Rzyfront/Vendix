import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_COST_CENTERS } from './cost-center.shared';

/**
 * FV6 fix1 (P-FV6.1 = A, P-FV6.2 = A): contrato estático de la migración de
 * centros de costo. Aditiva: crea la tabla, siembra los tres de siempre en
 * cada tienda, liga a cada empleado con el centro de su grupo y agrega el
 * campo opcional a las líneas de asiento. Nada se borra ni se pisa.
 * (Dry-run sobre PostgreSQL real documentado en el resultado de FV6 fix1.)
 */
const NAME = '20270210090000_cost_centers';
const sql = readFileSync(
  resolve(__dirname, `../../../../../prisma/migrations/${NAME}/migration.sql`),
  'utf8',
);
const executable = sql.replace(/--[^\n]*/g, '');

describe(`migration ${NAME}`, () => {
  it('declara su impacto en datos y nunca borra, vacía, elimina ni cascadea', () => {
    expect(sql).toContain('-- DATA IMPACT:');
    expect(sql).toContain('-- Approval: Rafael');
    // `ON DELETE …` de las FKs no es un borrado.
    expect(executable).not.toMatch(/(?<!ON )\b(?:DROP|TRUNCATE|DELETE)\b/i);
    expect(executable).not.toMatch(/CASCADE/i);
  });

  it('es idempotente: tabla, índices, columnas y FKs con guarda', () => {
    expect(executable).toMatch(/CREATE TABLE IF NOT EXISTS "cost_centers"/);
    expect(executable).not.toMatch(/CREATE (?:UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    expect(executable.match(/ADD COLUMN (?!IF NOT EXISTS)/g)).toBeNull();
    const fks = executable.match(/ADD CONSTRAINT "(\w+)"/g) ?? [];
    expect(fks).toHaveLength(4);
    for (const fk of fks) {
      const name = fk.match(/"(\w+)"/)![1];
      expect(executable).toContain(`conname = '${name}'`);
    }
  });

  it('el código es único por tienda y las líneas y empleados quedan SET NULL si se borrara un centro', () => {
    expect(executable).toMatch(/UNIQUE INDEX IF NOT EXISTS "cost_centers_store_id_code_key" ON "cost_centers"\("store_id", "code"\)/);
    expect(executable).toMatch(/"employees_cost_center_id_fkey"[\s\S]*?ON DELETE SET NULL/);
    expect(executable).toMatch(/"accounting_entry_lines_cost_center_id_fkey"[\s\S]*?ON DELETE SET NULL/);
    expect(executable).toMatch(/ALTER TABLE "accounting_entry_lines" ADD COLUMN IF NOT EXISTS "cost_center_id" INTEGER;/);
  });

  it('siembra en cada tienda los tres centros de siempre, los mismos que siembra el servicio', () => {
    const seed = executable.match(/INSERT INTO "cost_centers"[\s\S]*?ON CONFLICT \("store_id", "code"\) DO NOTHING/);
    expect(seed).not.toBeNull();
    expect(seed![0]).toContain('FROM "stores" s');
    const rows = [...seed![0].matchAll(/\('(\w+)', '([^']+)', '(\w+)'\)/g)].map((m) => ({
      code: m[1],
      name: m[2],
      kind: m[3],
    }));
    expect(rows).toEqual(DEFAULT_COST_CENTERS.map((c) => ({ ...c })));
    expect(rows.map((r) => r.name)).toEqual(['Administrativo', 'Ventas', 'Operativo']);
  });

  it('liga solo empleados sin centro, al sembrado de su tienda con el mismo grupo', () => {
    const update = executable.match(/UPDATE "employees" e[\s\S]*$/)![0];
    expect(update).toContain('AND e."cost_center_id" IS NULL');
    expect(update).toContain('cc."kind" = e."cost_center"');
    expect(update).toContain(`cc."code" IN ('ADM', 'VEN', 'OPE')`);
    expect(update).toContain('ORDER BY es."employee_id", es."is_primary" DESC');
    // Solo se escribe cost_center_id: el grupo (51/52/72) no cambia.
    expect(update).toMatch(/SET "cost_center_id" = cc."id"\s+FROM/);
    expect((executable.match(/(?<!ON )\bUPDATE\b/g) ?? []).length).toBe(1);
  });
});
