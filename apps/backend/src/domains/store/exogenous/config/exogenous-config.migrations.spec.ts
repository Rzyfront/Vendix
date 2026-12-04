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

describe('M7 — plantilla 1001: cada cuenta en un solo concepto (P1 · TF1.1)', () => {
  type Rule = { column_code: string; account_pattern: string; match_type: string; exclude: boolean; movement: string };
  const block = M7.slice(M7.indexOf("VALUES (2026, '1001'"), M7.indexOf("VALUES (2026, '1003'"));
  const concepts = [
    ...block.matchAll(/SELECT t\."id", '(\d{4})', '[^']*', '[A-Z]+', [^,]+, '(\[.*?\])'::jsonb/g),
  ].map((m) => ({ code: m[1], rules: JSON.parse(m[2]) as Rule[] }));

  const takes = (rules: Rule[], account: string) => {
    const payments = rules.filter((r) => r.column_code === 'pago_deducible' && r.movement === 'DEBIT');
    const hit = (r: Rule) => (r.match_type === 'EXACT' ? account === r.account_pattern : account.startsWith(r.account_pattern));
    return payments.some((r) => !r.exclude && hit(r)) && !payments.some((r) => r.exclude && hit(r));
  };
  const conceptsOf = (account: string) => concepts.filter((c) => takes(c.rules, account)).map((c) => c.code);

  it.each([
    ['510506', '5001'], ['520506', '5001'], ['510530', '5001'],
    ['510568', '5011'], ['510569', '5011'], ['510570', '5011'], ['520568', '5011'], ['520570', '5011'],
    ['510572', '5010'], ['510575', '5010'], ['510578', '5010'], ['520572', '5010'], ['520578', '5010'],
    ['511005', '5002'], ['521005', '5002'], ['513505', '5004'], ['523595', '5004'],
    ['512010', '5005'], ['522005', '5005'], ['529505', '5003'],
    ['513005', '5016'], ['519595', '5016'], ['524505', '5016'], ['529595', '5016'],
  ])('la cuenta %s va solo al concepto %s', (account, code) => {
    expect(conceptsOf(account)).toEqual([code]);
  });

  it.each(['516005', '516505', '519905', '526005', '526505', '529905'])(
    'la cuenta %s (depreciación, amortización o provisión) no es un pago a terceros',
    (account) => {
      expect(conceptsOf(account)).toEqual([]);
    },
  );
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

describe('M9 — la llave vieja solo cubre lo generado con el motor anterior (P2-1 · DT-50)', () => {
  const M9 = readFileSync(
    join(MIGRATIONS, '20270205090200_exogenous_reports_legacy_unique_partial/migration.sql'),
    'utf8',
  );

  it('crea la llave parcial antes de retirar la completa y no toca filas', () => {
    const partial = M9.indexOf(
      'CREATE UNIQUE INDEX IF NOT EXISTS "exogenous_reports_legacy_org_year_format_key"\n  ON "exogenous_reports"("organization_id", "fiscal_year", "format_code")\n  WHERE "generation_number" IS NULL;',
    );
    const drop = M9.indexOf('DROP INDEX IF EXISTS "exogenous_reports_organization_id_fiscal_year_format_code_key";');
    expect(partial).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(partial);
    expect(M9).toContain('-- DATA IMPACT:');
    const sql = M9.replace(/^--.*$/gm, '');
    expect(sql).not.toMatch(/\b(DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM|CASCADE)\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
  });

  it('el schema ya no declara la llave completa', () => {
    const schema = readFileSync(join(__dirname, '../../../../../prisma/schema.prisma'), 'utf8');
    const model = schema.slice(schema.indexOf('model exogenous_reports {'), schema.indexOf('model exogenous_report_lines {'));
    expect(model).not.toContain('@@unique([organization_id, fiscal_year, format_code])');
    expect(model).toContain('@@unique([accounting_entity_id, fiscal_year, format_code, generation_number]');
  });
});
