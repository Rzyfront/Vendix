import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../testing/destructive-e2e.guard';

const sqlOf = (migration: string): string =>
  fs.readFileSync(
    path.resolve(__dirname, '../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  );

/**
 * QUI-1474 — the two migrations themselves, run twice against Postgres: CI
 * builds its database from the schema, so their SQL would otherwise first run
 * on deploy. Own schema, inside a transaction that is rolled back.
 */
describeDestructiveE2E('Vex tokens migrations (Postgres)', () => {
  let db: Client;

  beforeAll(async () => {
    assertDisposableDatabase();
    db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA vex_tokens_spec');
    // The tables as they are before these migrations; `public` has the enums.
    for (const table of ['ai_engine_logs', 'ai_engine_applications'])
      await db.query(
        `CREATE TABLE vex_tokens_spec.${table} (LIKE public.${table} INCLUDING ALL)`,
      );
    await db.query('ALTER TABLE vex_tokens_spec.ai_engine_logs DROP COLUMN provider');
    await db.query('SET LOCAL search_path TO vex_tokens_spec, public');
  });

  afterAll(async () => {
    await db.query('ROLLBACK');
    await db.end();
  });

  it('adds the provider column and can run again', async () => {
    const migration = sqlOf('20270622090500_ai_engine_logs_provider');
    await db.query(migration);
    await db.query(migration);
    const column = await db.query(`
      SELECT is_nullable, character_maximum_length AS length
        FROM information_schema.columns
       WHERE table_schema = 'vex_tokens_spec'
         AND table_name = 'ai_engine_logs' AND column_name = 'provider'`);
    expect(column.rows).toEqual([{ is_nullable: 'YES', length: 80 }]);
  });

  it('adds both apps with the model of Vex and never overwrites an edited one', async () => {
    await db.query(`
      INSERT INTO ai_engine_applications (key, name, config_id, fallback_config_id)
      VALUES ('vex_assistant', 'Vex', 7, 8)`);
    const migration = sqlOf('20270622091000_vex_title_and_summary_apps');
    await db.query(migration);
    await db.query(`
      UPDATE ai_engine_applications SET name = 'Editada', is_active = false
       WHERE key = 'vex_title_generator'`);
    await db.query(migration);

    const apps = await db.query(`
      SELECT key, name, config_id, fallback_config_id, is_active, ai_feature_category
        FROM ai_engine_applications WHERE key <> 'vex_assistant' ORDER BY key`);
    const vex = { config_id: 7, fallback_config_id: 8, ai_feature_category: 'vex_agent' };
    expect(apps.rows).toEqual([
      { key: 'vex_context_summarizer', name: 'Vex — Resumen del historial', is_active: true, ...vex },
      { key: 'vex_title_generator', name: 'Editada', is_active: false, ...vex },
    ]);
  });
});
