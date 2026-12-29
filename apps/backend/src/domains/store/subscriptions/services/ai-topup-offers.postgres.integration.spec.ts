import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';

const sqlOf = (migration: string): string =>
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  );

/**
 * QUI-1475 — the migration itself, against Postgres: CI builds its database
 * from the schema, so its SQL would otherwise first run on deploy. Everything
 * happens in a schema of its own inside a transaction that is rolled back.
 */
describeDestructiveE2E('ai_topup_offers migration (Postgres)', () => {
  let db: Client;

  beforeAll(async () => {
    assertDisposableDatabase();
    db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA ai_topup_offers_spec');
    await db.query('SET LOCAL search_path TO ai_topup_offers_spec');
    // The table as it is before this migration, with a purchase in it.
    const table = /CREATE TABLE IF NOT EXISTS "store_ai_topups" \([\s\S]*?\n\);/.exec(
      sqlOf('20270119100000_store_ai_topups'),
    );
    await db.query(table![0]);
    await db.query(`
      INSERT INTO store_ai_topups
        (store_id, tokens_purchased, tokens_used, amount, state, idempotency_key, reference, expires_at)
      VALUES (1, 100000000, 10, 25000, 'paid', 'k', 'r', '2027-01-27 12:00:00')`);
  });

  afterAll(async () => {
    await db.query('ROLLBACK');
    await db.end();
  });

  it('creates the three sizes, keeps old purchases and never overwrites a changed price', async () => {
    const migration = sqlOf('20270622110000_ai_topup_offers');
    await db.query(migration);
    await db.query("UPDATE ai_topup_offers SET price = 26000, is_active = false WHERE code = 'medium'");
    await db.query(migration);

    const offers = await db.query(
      'SELECT code, tokens, price::int AS price, validity_days, is_active FROM ai_topup_offers ORDER BY sort_order',
    );
    expect(offers.rows).toEqual([
      { code: 'small', tokens: 40_000_000, price: 12_000, validity_days: 30, is_active: true },
      { code: 'medium', tokens: 100_000_000, price: 26_000, validity_days: 30, is_active: false },
      { code: 'large', tokens: 250_000_000, price: 55_000, validity_days: 30, is_active: true },
    ]);

    const old = await db.query(`
      SELECT tokens_purchased, tokens_used, amount::int AS amount, state, offer_code, validity_days,
             payment_method, gateway_payment_method, expires_at::text AS expires_at
        FROM store_ai_topups`);
    expect(old.rows).toEqual([
      {
        tokens_purchased: 100_000_000,
        tokens_used: 10,
        amount: 25_000,
        state: 'paid',
        offer_code: null,
        validity_days: 30,
        payment_method: 'card',
        gateway_payment_method: null,
        expires_at: '2027-01-27 12:00:00',
      },
    ]);
  });

  it('refuses a size worth nothing', async () => {
    await db.query('SAVEPOINT zero');
    await expect(
      db.query("UPDATE ai_topup_offers SET price = 0 WHERE code = 'small'"),
    ).rejects.toMatchObject({ constraint: 'ai_topup_offers_positive_chk' });
    await db.query('ROLLBACK TO SAVEPOINT zero');
  });
});
