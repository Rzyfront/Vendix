import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Historial de auditoría inmutable — contrato SQL estático de la migración que
 * hace `order_events` append-only y registra `order_created` en la misma
 * transacción del INSERT de la orden. No se conecta a ninguna base: fija el
 * texto que garantiza la inmutabilidad para que un cambio en los triggers, en
 * su excepción del `ON DELETE SET NULL` o en sus guardas idempotentes rompa CI.
 */
const MIGRATION = '20261231200000_order_events_append_only';

const sql = readFileSync(
  join(__dirname, '../../../../../prisma/migrations', MIGRATION, 'migration.sql'),
  'utf8',
);
// Sin comentarios: los asserts miran solo SQL ejecutable.
const code = sql.replace(/--[^\n]*/g, '');
const squash = (text: string) => text.replace(/\s+/g, ' ');

describe(`${MIGRATION} (order_events append-only)`, () => {
  it('declares its DATA IMPACT header', () => {
    expect(sql).toMatch(/^-- DATA IMPACT:/);
  });

  it('blocks UPDATE and DELETE on every order_events row', () => {
    expect(squash(code)).toContain(
      'CREATE TRIGGER "order_events_append_only" BEFORE UPDATE OR DELETE ON "order_events" FOR EACH ROW EXECUTE FUNCTION "order_events_block_mutation"();',
    );
  });

  it('blocks TRUNCATE on order_events at statement level', () => {
    expect(squash(code)).toContain(
      'CREATE TRIGGER "order_events_no_truncate" BEFORE TRUNCATE ON "order_events" FOR EACH STATEMENT EXECUTE FUNCTION "order_events_block_mutation"();',
    );
  });

  it('only lets through the FK SET NULL of actor_user_id with the rest of the row unchanged', () => {
    const fn = squash(
      code.slice(
        code.indexOf('CREATE OR REPLACE FUNCTION "order_events_block_mutation"'),
        code.indexOf('$$;'),
      ),
    );
    // La excepción solo aplica a UPDATE (en TRUNCATE no existen OLD/NEW).
    expect(fn).toContain("IF TG_OP = 'UPDATE' THEN");
    expect(fn).toContain(
      "IF OLD.actor_user_id IS NOT NULL AND NEW.actor_user_id IS NULL AND (to_jsonb(NEW) - 'actor_user_id') = (to_jsonb(OLD) - 'actor_user_id') THEN RETURN NEW;",
    );
    // Todo lo demás se rechaza.
    expect(fn).toMatch(
      /RAISE EXCEPTION 'order_events is append-only: % is not allowed', TG_OP USING ERRCODE = 'P0001';/,
    );
    // Ningún otro RETURN deja pasar la mutación.
    expect(fn.match(/RETURN /g)).toHaveLength(1);
  });

  it('records order_created AFTER INSERT on orders, in the same transaction', () => {
    const flat = squash(code);
    expect(flat).toContain(
      'CREATE TRIGGER "orders_order_created_event" AFTER INSERT ON "orders" FOR EACH ROW EXECUTE FUNCTION "orders_record_created_event"();',
    );
    expect(flat).toMatch(
      /INSERT INTO "order_events" \([^)]*"order_id", "event_type"[^)]*\) VALUES \( NEW\.store_id, \(SELECT s\.organization_id FROM "stores" s WHERE s\.id = NEW\.store_id\), NEW\.id, 'order_created',/,
    );
  });

  it('is idempotent: every trigger is guarded by pg_trigger and functions use CREATE OR REPLACE', () => {
    for (const name of [
      'order_events_append_only',
      'order_events_no_truncate',
      'orders_order_created_event',
    ]) {
      expect(squash(code)).toContain(
        `IF NOT EXISTS ( SELECT 1 FROM pg_trigger WHERE tgname = '${name}'`,
      );
    }
    expect(code.match(/CREATE TRIGGER/g)).toHaveLength(3);
    expect(code.match(/CREATE OR REPLACE FUNCTION/g)).toHaveLength(2);
    expect(code).not.toMatch(/CREATE FUNCTION/);
  });

  it('mutates no existing rows and drops nothing', () => {
    expect(code).not.toMatch(/\b(?:DROP|CASCADE)\b/i);
    expect(code).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(code).not.toMatch(/\bUPDATE\s+"?\w+"?\s+SET\b/i);
    expect(code).not.toMatch(/\bTRUNCATE\s+(?:TABLE\s+)?"?\w+"?\s*(?:;|CASCADE|RESTART)/i);
  });
});
