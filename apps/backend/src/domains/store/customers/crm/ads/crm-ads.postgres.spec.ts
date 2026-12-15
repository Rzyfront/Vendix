import { Pool } from 'pg';
import { adCountsByAdSql } from './crm-ads.metrics';

/**
 * QUI-1216 · The attribution SQL of the ads report against a real Postgres:
 * window from the first chat, completed orders of the analytics contract
 * (`delivered`/`finished`) valued at operating revenue (ex-VAT), other stores
 * ignored.
 *
 * Needs a disposable database; the suite creates its own schema with the
 * tables the query reads and drops it at the end:
 *
 *   CRM_SEGMENT_TEST_DATABASE_URL=postgresql://… npm run test:path -- \
 *     src/domains/store/customers/crm/ads/crm-ads.postgres.spec.ts
 *
 * Without the variable the suite is skipped.
 */
const DATABASE_URL = process.env.CRM_SEGMENT_TEST_DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

const SCHEMA = `crm_ads_test_${process.pid}_${Date.now()}`;
const A = 1;
const B = 2;

describeDb('ads report SQL · Postgres', () => {
  let admin: Pool;
  let pool: Pool;

  const run = async (storeId: number, windowDays = 30) => {
    const sql = adCountsByAdSql(
      storeId,
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-31T23:59:59Z'),
      windowDays,
    );
    const { rows } = await pool.query(
      `${sql.text} ORDER BY "ad_id"`,
      sql.values as unknown[],
    );
    return rows.map((row) => ({ ...row, sales_amount: String(row.sales_amount) }));
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: DATABASE_URL, max: 1 });
    await admin.query(`CREATE SCHEMA "${SCHEMA}"`);
    pool = new Pool({
      connectionString: DATABASE_URL,
      max: 1,
      options: `-c search_path="${SCHEMA}"`,
    });
    await pool.query(`
      CREATE TABLE "crm_conversations" (id int PRIMARY KEY, store_id int NOT NULL, customer_id int);
      CREATE TABLE "crm_ad_chats" (
        id serial PRIMARY KEY, store_id int NOT NULL, ad_id int NOT NULL,
        conversation_id int NOT NULL, new_contact boolean NOT NULL DEFAULT false,
        first_chat_at timestamp(6) NOT NULL
      );
      CREATE TABLE "crm_opportunities" (id serial PRIMARY KEY, store_id int, customer_id int, created_at timestamp(6));
      CREATE TABLE "orders" (
        id serial PRIMARY KEY, store_id int, customer_id int, state text,
        subtotal_amount numeric(12,2) NOT NULL DEFAULT 0,
        discount_amount numeric(12,2) NOT NULL DEFAULT 0,
        shipping_cost numeric(12,2) NOT NULL DEFAULT 0,
        shipping_tax_amount numeric(12,2),
        tax_amount numeric(12,2) NOT NULL DEFAULT 0,
        grand_total numeric(12,2), created_at timestamp(6), completed_at timestamp(6)
      );

      -- Store A: ad 10 brings customer 100 (Dec 5) and an unknown contact (Dec 6).
      INSERT INTO "crm_conversations" VALUES (1, ${A}, 100), (2, ${A}, NULL), (3, ${A}, 101);
      INSERT INTO "crm_ad_chats" (store_id, ad_id, conversation_id, new_contact, first_chat_at) VALUES
        (${A}, 10, 1, false, '2026-12-05 10:00'),
        (${A}, 10, 2, true,  '2026-12-06 10:00'),
        -- Same customer 100 also came by ad 11: counts for both ads.
        (${A}, 11, 1, false, '2026-12-08 10:00'),
        -- Outside the date filter.
        (${A}, 12, 3, true,  '2026-11-20 10:00');
      INSERT INTO "crm_opportunities" (store_id, customer_id, created_at) VALUES
        (${A}, 100, '2026-12-05 12:00'),  -- in window
        (${A}, 100, '2026-12-01 09:00'),  -- before first chat
        (${A}, 100, '2027-01-10 09:00'),  -- after 30 days
        (${B}, 100, '2026-12-06 09:00');  -- other store
      -- Amount = subtotal - discount + (shipping - shipping tax); VAT and
      -- grand_total never count.
      INSERT INTO "orders" (store_id, customer_id, state, subtotal_amount, discount_amount,
          shipping_cost, shipping_tax_amount, tax_amount, grand_total, created_at, completed_at) VALUES
        (${A}, 100, 'finished',  100000, 0, 0, NULL, 0, 100000, '2026-12-05 11:00', '2026-12-05 11:30'),
        -- Home delivery left in «delivered», with 19 % VAT and taxed freight:
        -- 50000 - 0 + (11900 - 1900) = 60000 (grand_total 71400).
        (${A}, 100, 'delivered',  50000, 0, 11900, 1900, 9500, 71400, '2026-12-09 11:00', NULL),
        (${A}, 100, 'cancelled', 999999, 0, 0, NULL, 0, 999999, '2026-12-06 11:00', NULL),
        (${A}, 100, 'processing', 444444, 0, 0, NULL, 0, 444444, '2026-12-06 12:00', NULL),
        (${A}, 100, 'finished',  777777, 0, 0, NULL, 0, 777777, '2027-01-20 11:00', '2027-01-20 11:00'),
        (${B}, 100, 'finished',  888888, 0, 0, NULL, 0, 888888, '2026-12-06 11:00', '2026-12-06 11:00');

      -- Store B: its own chat with the same ad id must never leak into A.
      INSERT INTO "crm_conversations" VALUES (9, ${B}, 100);
      INSERT INTO "crm_ad_chats" (store_id, ad_id, conversation_id, new_contact, first_chat_at) VALUES
        (${B}, 10, 9, true, '2026-12-05 10:00');
    `);
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await admin?.end();
  });

  it('counts chats, new contacts, opportunities and completed sales (delivered or finished, ex-VAT) inside the window of each ad', async () => {
    expect(await run(A)).toEqual([
      {
        ad_id: 10,
        chats: 2,
        new_customers: 1,
        opportunities: 1,
        sales_count: 2,
        sales_amount: '160000.00',
      },
      {
        // Window from Dec 8: only the delivered order of Dec 9.
        ad_id: 11,
        chats: 1,
        new_customers: 0,
        opportunities: 0,
        sales_count: 1,
        sales_amount: '60000.00',
      },
    ]);
  });

  it('a shorter window drops what falls after it', async () => {
    const [ad10] = await run(A, 2);
    expect(ad10).toMatchObject({ sales_count: 1, sales_amount: '100000.00' });
  });

  it('isolates stores: B only sees its own chat and sales', async () => {
    expect(await run(B)).toEqual([
      {
        ad_id: 10,
        chats: 1,
        new_customers: 1,
        opportunities: 1,
        sales_count: 1,
        sales_amount: '888888.00',
      },
    ]);
  });
});
