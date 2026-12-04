import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * FF1 · TF1.1/TF1.2 (A2 · DT-27, RF2.1, RF4.2): contenido de M7 y M8.
 * La prueba real de aplicación (dos corridas sobre PostgreSQL 15 con datos) se
 * registra en el PR; aquí se fija lo que no puede cambiar sin que se note.
 */
const MIGRATIONS = join(__dirname, '../../../../../prisma/migrations');
const M7 = readFileSync(join(MIGRATIONS, '20270205090000_exogenous_format_configs/migration.sql'), 'utf8');
const M8 = readFileSync(join(MIGRATIONS, '20270205090100_exogenous_report_generations/migration.sql'), 'utf8');

const FIRST_DELIVERY = ['1001', '1003', '1005', '1006', '1007', '1008', '1009', '1010', '1012', '2276'];

const templateInserts = () =>
  [...M7.matchAll(/INSERT INTO "exogenous_format_templates"[\s\S]*?VALUES \((\d{4}), '(\d{4})', (\d+), '(\d+)', '[^']*', '([^']*)'/g)].map(
    (m) => ({ year: Number(m[1]), code: m[2], version: Number(m[3]), format_version: m[4], resolution: m[5] }),
  );

describe('M7 — plantillas oficiales de Vendix (FF1)', () => {
  it('publica los 10 formatos de la primera entrega para el año gravable 2026', () => {
    const rows = templateInserts();
    expect(rows.map((r) => r.code)).toEqual(FIRST_DELIVERY);
    expect(new Set(rows.map((r) => r.year))).toEqual(new Set([2026]));
    expect(new Set(rows.map((r) => r.version))).toEqual(new Set([1]));
  });

  it('cada plantilla cita la resolución DIAN y la versión del formato', () => {
    for (const row of templateInserts()) {
      expect(row.resolution).toMatch(/^Resolución DIAN \d+/);
      expect(Number(row.format_version)).toBeGreaterThan(0);
    }
  });

  it('cada formato trae al menos un concepto y las inserciones son idempotentes', () => {
    for (const code of FIRST_DELIVERY) {
      expect(M7).toContain(`t."format_code" = '${code}' AND t."version" = 1`);
    }
    const inserts = M7.match(/INSERT INTO/g) ?? [];
    const guarded = M7.match(/ON CONFLICT \([^)]*\) DO NOTHING;/g) ?? [];
    expect(guarded.length).toBe(inserts.length);
  });

  it('solo FKs ON DELETE RESTRICT y nada destructivo', () => {
    expect(M7.match(/ON DELETE (\w+)/g)?.every((m) => m === 'ON DELETE RESTRICT')).toBe(true);
    for (const sql of [M7, M8]) {
      expect(sql).toContain('-- DATA IMPACT:');
      expect(sql).not.toMatch(/\b(DROP|TRUNCATE|DELETE FROM|ON DELETE CASCADE)\b/i);
      expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    }
  });
});

describe('M8 — cada generación es un registro nuevo (R3 · DT-50)', () => {
  it('agrega las columnas de generación como nulas y deja la llave vieja intacta', () => {
    for (const col of ['config_id', 'accounting_entity_id', 'generation_number', 'format_version', 'config_version']) {
      expect(M8).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS "${col}" [A-Z]+(\\(\\d+\\))?[,;]\\n`));
    }
    expect(M8).toContain('ADD COLUMN IF NOT EXISTS "columns" JSONB');
    expect(M8).toContain(
      '"exogenous_reports_entity_year_format_generation_key"\n  ON "exogenous_reports"("accounting_entity_id", "fiscal_year", "format_code", "generation_number")',
    );
    expect(M8).not.toContain('exogenous_reports_organization_id_fiscal_year_format_code_key');
  });
});
