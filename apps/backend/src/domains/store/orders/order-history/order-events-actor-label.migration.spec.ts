import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Etiqueta inmutable del actor — contrato SQL estático de la migración que
 * agrega `actor_label` / `actor_type` a `order_events`, rellena una sola vez
 * los eventos existentes con la protección apagada SOLO dentro de su
 * transacción, y congela el actor de `order_created` (incluido el cliente de
 * la tienda en línea). No se conecta a ninguna base: el dry-run sobre
 * Postgres (PGlite) se documenta en el PR.
 */
const MIGRATION = '20270223090100_order_events_actor_label';

const sql = readFileSync(
  join(__dirname, '../../../../../prisma/migrations', MIGRATION, 'migration.sql'),
  'utf8',
);
const code = sql.replace(/--[^\n]*/g, '');
const squash = (text: string) => text.replace(/\s+/g, ' ');
const flat = squash(code);

describe(`${MIGRATION} (actor_label / actor_type)`, () => {
  it('declares its DATA IMPACT header and the approval', () => {
    expect(sql).toMatch(/^-- DATA IMPACT:/);
    expect(sql).toContain('-- Approval: Rafael 6-dic 17:21');
  });

  it('adds both columns additively and idempotently, nullable', () => {
    expect(flat).toContain('ALTER TABLE "order_events" ADD COLUMN IF NOT EXISTS "actor_label" VARCHAR(255);');
    expect(flat).toContain('ALTER TABLE "order_events" ADD COLUMN IF NOT EXISTS "actor_type" VARCHAR(20);');
    expect(flat).not.toMatch(/NOT NULL;/);
  });

  it('runs inside one explicit transaction, so the trigger is never left disabled', () => {
    expect(code.trim().startsWith('BEGIN;')).toBe(true);
    expect(code.trim().endsWith('COMMIT;')).toBe(true);
    const disable = flat.indexOf('DISABLE TRIGGER "order_events_append_only"');
    const enable = flat.indexOf('ENABLE TRIGGER "order_events_append_only"');
    const firstUpdate = flat.indexOf('UPDATE "order_events"');
    const lastUpdate = flat.lastIndexOf('UPDATE "order_events"');
    expect(disable).toBeGreaterThan(-1);
    expect(disable).toBeLessThan(firstUpdate);
    expect(enable).toBeGreaterThan(lastUpdate);
    expect(flat.match(/DISABLE TRIGGER/g)).toHaveLength(1);
    expect(flat.match(/ENABLE TRIGGER/g)).toHaveLength(1);
  });

  it('backfills only rows without actor_type and touches no other column', () => {
    const updates = flat.match(/UPDATE "order_events"[^;]*;/g) ?? [];
    expect(updates).toHaveLength(2);
    for (const update of updates) {
      expect(update).toMatch(/actor_type"? IS NULL/);
      const assigned = [...update.matchAll(/"(\w+)" = /g)].map((m) => m[1]);
      expect(assigned.every((column) => ['actor_label', 'actor_type'].includes(column))).toBe(true);
    }
  });

  it('freezes the actor of order_created: creator, else the online/WhatsApp customer, else system', () => {
    const fn = flat.slice(flat.indexOf('CREATE OR REPLACE FUNCTION "orders_record_created_event"'));
    expect(fn).toContain("IF v_actor_id IS NULL AND NEW.channel IN ('ecommerce', 'whatsapp') THEN v_actor_id := NEW.customer_id; v_type := 'customer';");
    expect(fn).toContain('v_label := btrim(NEW.customer_alias);');
    expect(fn).toContain("v_type := 'system';");
    expect(fn).toMatch(/"actor_user_id", "actor_source", "actor_label", "actor_type"/);
  });

  it('drops, deletes and truncates nothing', () => {
    expect(code).not.toMatch(/\b(?:DROP|CASCADE)\b/i);
    expect(code).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(code).not.toMatch(/\bTRUNCATE\b/i);
  });
});
