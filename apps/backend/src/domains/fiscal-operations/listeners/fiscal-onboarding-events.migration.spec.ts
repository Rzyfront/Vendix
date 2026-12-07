import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * QUI-1081 — contrato SQL estático de la migración que crea el historial
 * append-only del onboarding fiscal. No se conecta a ninguna base.
 */
const MIGRATION = '20270227090000_fiscal_onboarding_events';

const sql = readFileSync(
  join(__dirname, '../../../../prisma/migrations', MIGRATION, 'migration.sql'),
  'utf8',
);
const code = sql.replace(/--[^\n]*/g, '');
const squash = (text: string) => text.replace(/\s+/g, ' ');

describe(`${MIGRATION} (fiscal_onboarding_events append-only)`, () => {
  it('declara su cabecera DATA IMPACT', () => {
    expect(sql).toMatch(/^-- DATA IMPACT:/);
  });

  it('es aditiva e idempotente', () => {
    const flat = squash(code);
    expect(flat).toContain('CREATE TABLE IF NOT EXISTS "fiscal_onboarding_events"');
    // Sentencias destructivas (no las cláusulas BEFORE UPDATE/DELETE/TRUNCATE
    // de los triggers, que son justo la protección).
    expect(flat).not.toMatch(
      /\bDROP\s|\bDELETE\s+FROM\b|\bUPDATE\s+"|\bTRUNCATE\s+(TABLE\s+)?"|\bCASCADE\b/i,
    );
    expect(flat.match(/CREATE INDEX IF NOT EXISTS/g)).toHaveLength(4);
    expect(flat.match(/IF NOT EXISTS \( SELECT 1 FROM pg_trigger/g)).toHaveLength(2);
  });

  it('no declara FKs: el historial sobrevive al borrado de la config o la resolución', () => {
    expect(squash(code)).not.toMatch(/FOREIGN KEY|REFERENCES/i);
  });

  it('bloquea UPDATE, DELETE y TRUNCATE sin excepciones', () => {
    const flat = squash(code);
    expect(flat).toContain(
      'CREATE TRIGGER "fiscal_onboarding_events_append_only" BEFORE UPDATE OR DELETE ON "fiscal_onboarding_events" FOR EACH ROW EXECUTE FUNCTION "fiscal_onboarding_events_block_mutation"();',
    );
    expect(flat).toContain(
      'CREATE TRIGGER "fiscal_onboarding_events_no_truncate" BEFORE TRUNCATE ON "fiscal_onboarding_events" FOR EACH STATEMENT EXECUTE FUNCTION "fiscal_onboarding_events_block_mutation"();',
    );
    const fn = squash(
      code.slice(
        code.indexOf('CREATE OR REPLACE FUNCTION "fiscal_onboarding_events_block_mutation"'),
        code.indexOf('$$;'),
      ),
    );
    expect(fn).toContain(
      "RAISE EXCEPTION 'fiscal_onboarding_events is append-only: % is not allowed', TG_OP USING ERRCODE = 'P0001';",
    );
    expect(fn).not.toMatch(/RETURN /);
  });
});
