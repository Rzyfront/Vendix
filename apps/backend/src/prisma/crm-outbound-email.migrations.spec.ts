import { readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';

/**
 * QUI-1198 (P1): the outbound email log migrations must be additive,
 * idempotent and lock-safe (vendix-prisma-migrations Rules 1, 2, 7 and 8),
 * and must create exactly what `schema.prisma` declares, so `migrate deploy`
 * and the generated client never disagree.
 */
const PRISMA_DIR = resolve(__dirname, '../../prisma');
const MIGRATIONS_DIR = join(PRISMA_DIR, 'migrations');
const QUI_1198_PREFIX = '202703040901';
const ENUM_MIGRATION = '20270304090000_crm_outbound_email_log';

const migrationDirs = readdirSync(MIGRATIONS_DIR).filter(
  (name) => name === ENUM_MIGRATION || name.startsWith(QUI_1198_PREFIX),
);

function sqlOf(dir: string): string {
  return readFileSync(join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf8');
}

/** SQL without comments, split into top-level statements (DO blocks kept whole). */
function statementsOf(sql: string): string[] {
  const code = sql.replace(/--[^\n]*/g, '');
  const out: string[] = [];
  let current = '';
  let inDollar = false;
  for (const line of code.split('\n')) {
    current += `${line}\n`;
    if ((line.match(/\$\$/g) ?? []).length % 2 === 1) inDollar = !inDollar;
    if (!inDollar && line.trim().endsWith(';')) {
      if (current.trim()) out.push(current.replace(/\s+/g, ' ').trim());
      current = '';
    }
  }
  if (current.trim()) out.push(current.replace(/\s+/g, ' ').trim());
  return out;
}

function modelBlock(schema: string, model: string): string {
  const match = schema.match(new RegExp(`\\nmodel ${model} \\{([\\s\\S]*?)\\n\\}`));
  if (!match) throw new Error(`model ${model} not found in schema.prisma`);
  return match[1];
}

describe('QUI-1198 · migraciones del registro de correos salientes', () => {
  const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');

  it('existen la migración de enums, la de tablas, 6 índices concurrentes y la validación de la FK', () => {
    expect(migrationDirs).toHaveLength(9);
    expect(migrationDirs).toContain(ENUM_MIGRATION);
    expect(migrationDirs).toContain('20270304090100_crm_outbound_email_tables');
    expect(migrationDirs).toContain('20270304090170_crm_messages_resent_from_fk_validate');
  });

  it.each(migrationDirs)('%s no tiene operaciones destructivas', (dir) => {
    const code = sqlOf(dir).replace(/--[^\n]*/g, '');
    expect(code).not.toMatch(/\bDROP\b/i);
    expect(code).not.toMatch(/\bTRUNCATE\b/i);
    expect(code).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(code).not.toMatch(/\bUPDATE\s+"?\w+"?\s+SET\b/i);
    expect(code).not.toMatch(/ON DELETE CASCADE/i);
    expect(code).not.toMatch(/\bINSERT\s+INTO\b/i);
  });

  it.each(migrationDirs)('%s documenta su DATA IMPACT', (dir) => {
    expect(sqlOf(dir)).toMatch(/-- DATA IMPACT:/);
  });

  it.each(migrationDirs)('%s es idempotente sentencia por sentencia', (dir) => {
    for (const stmt of statementsOf(sqlOf(dir))) {
      if (/^SET LOCAL lock_timeout/i.test(stmt)) continue;
      if (/^DO \$\$/i.test(stmt)) {
        expect(stmt).toMatch(/IF NOT EXISTS \( ?SELECT 1 FROM pg_(constraint|type)/i);
        continue;
      }
      if (/VALIDATE CONSTRAINT/i.test(stmt)) continue; // no-op when already valid
      if (/^ALTER TYPE/i.test(stmt)) {
        expect(stmt).toMatch(/ADD VALUE IF NOT EXISTS/i);
        continue;
      }
      if (/^ALTER TABLE/i.test(stmt)) {
        const adds = stmt.match(/ADD COLUMN/gi) ?? [];
        const guarded = stmt.match(/ADD COLUMN IF NOT EXISTS/gi) ?? [];
        expect(guarded.length).toBe(adds.length);
        continue;
      }
      expect(stmt).toMatch(/^CREATE (UNIQUE )?(INDEX|TABLE)( CONCURRENTLY)? IF NOT EXISTS/i);
    }
  });

  it('los índices sobre crm_messages se crean CONCURRENTLY, uno por archivo', () => {
    const indexDirs = migrationDirs.filter((dir) =>
      /CREATE (UNIQUE )?INDEX[^;]*ON "crm_messages"/i.test(sqlOf(dir)),
    );
    expect(indexDirs).toHaveLength(6);
    for (const dir of indexDirs) {
      const stmts = statementsOf(sqlOf(dir));
      expect(stmts).toHaveLength(1);
      expect(stmts[0]).toMatch(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
    }
  });

  it('las FKs nuevas nunca usan CASCADE y la de reenvío se crea NOT VALID', () => {
    const tables = sqlOf('20270304090100_crm_outbound_email_tables');
    expect(tables).toMatch(/SET LOCAL lock_timeout = '5s'/);
    expect(tables).toMatch(
      /"crm_messages_resent_from_message_id_fkey"[\s\S]*ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID/,
    );
    const code = tables.replace(/--[^\n]*/g, '');
    expect(code.match(/ON DELETE RESTRICT/g)).toHaveLength(4);
    expect(code.match(/FOREIGN KEY/g)).toHaveLength(5);
  });

  it('cada columna nueva de crm_messages está en schema.prisma y en la migración', () => {
    const tables = sqlOf('20270304090100_crm_outbound_email_tables');
    const added = [...tables.matchAll(/ADD COLUMN IF NOT EXISTS "(\w+)"/g)].map((m) => m[1]);
    expect(added).toHaveLength(16);
    const model = modelBlock(schema, 'crm_messages');
    for (const column of added) {
      expect(model).toMatch(new RegExp(`\\n\\s+${column}\\s`));
    }
  });

  it('las tablas hijas de la migración coinciden con los modelos del esquema', () => {
    const tables = sqlOf('20270304090100_crm_outbound_email_tables');
    for (const table of ['crm_message_events', 'crm_message_attachments']) {
      const create = tables.match(
        new RegExp(`CREATE TABLE IF NOT EXISTS "${table}" \\(([\\s\\S]*?)\\n\\);`),
      );
      expect(create).not.toBeNull();
      // Columns added by a later migration (r10 H3: 20270304090600).
      const addedLater = table === 'crm_message_attachments' ? ['description'] : [];
      const sqlColumns = [...[...create![1].matchAll(/^\s+"(\w+)"/gm)].map((m) => m[1]), ...addedLater].sort();
      const modelColumns = [
        ...modelBlock(schema, table).matchAll(/^\s{2}(\w+)\s+(Int|String|Json|DateTime)/gm),
      ]
        .map((m) => m[1])
        .sort();
      expect(sqlColumns).toEqual(modelColumns);
    }
  });

  it('el enum de origen y el estado bounced existen en el esquema y en la migración', () => {
    const enums = sqlOf(ENUM_MIGRATION);
    expect(enums).toMatch(/ADD VALUE IF NOT EXISTS 'bounced'/);
    expect(enums).toMatch(
      /CREATE TYPE "crm_message_origin_enum" AS ENUM \('notification', 'direct', 'campaign', 'flow', 'resend'\)/,
    );
    expect(schema).toMatch(/enum crm_message_status_enum \{[\s\S]*?\n\s+bounced\n\}/);
    expect(schema).toMatch(
      /enum crm_message_origin_enum \{[\s\S]*?notification[\s\S]*?direct\n\s+campaign[\s\S]*?flow[\s\S]*?resend\n\}/,
    );
  });

  it('assert-schema-columns vigila las columnas nuevas que el código escribe', () => {
    const guard = readFileSync(join(PRISMA_DIR, 'assert-schema-columns.js'), 'utf8');
    for (const column of [
      'crm_messages.origin',
      'crm_messages.is_automatic',
      'crm_messages.html_s3_key',
      'crm_messages.provider_message_id_alt',
      'crm_messages.resent_from_message_id',
      'crm_message_events.provider_event_id',
      'crm_message_attachments.s3_key',
    ]) {
      expect(guard).toContain(`'${column}'`);
    }
  });
});

describe('QUI-1198 P6 · migración del buzón de respuestas de la Bandeja', () => {
  const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
  const DIR = '20270304090200_crm_email_reply_mailbox';
  const sql = sqlOf(DIR);
  const code = sql.replace(/--[^\n]*/g, '');

  it('es aditiva, documenta su DATA IMPACT y no muta filas', () => {
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|INSERT\s+INTO|DELETE\s+FROM)\b/i);
    expect(code).not.toMatch(/\bUPDATE\s+"?\w+"?\s+SET\b/i);
    expect(code).not.toMatch(/CASCADE/i);
  });

  it('es idempotente sentencia por sentencia y limita la espera del bloqueo', () => {
    expect(sql).toMatch(/SET LOCAL lock_timeout = '5s'/);
    for (const stmt of statementsOf(sql)) {
      if (/^SET LOCAL lock_timeout/i.test(stmt)) continue;
      if (/^DO \$\$/i.test(stmt)) {
        expect(stmt).toMatch(/IF NOT EXISTS \( ?SELECT 1 FROM pg_constraint/i);
        continue;
      }
      if (/^ALTER TABLE/i.test(stmt)) {
        expect(stmt).toMatch(/^ALTER TABLE "crm_messages" ADD COLUMN IF NOT EXISTS "from_address" VARCHAR\(254\);$/);
        continue;
      }
      expect(stmt).toMatch(/^CREATE (UNIQUE )?(INDEX|TABLE) IF NOT EXISTS/i);
    }
  });

  it('la tabla y la columna coinciden con schema.prisma; token y tienda únicos; FK RESTRICT', () => {
    const create = sql.match(/CREATE TABLE IF NOT EXISTS "crm_email_mailboxes" \(([\s\S]*?)\n\);/);
    expect(create).not.toBeNull();
    const sqlColumns = [...create![1].matchAll(/^\s+"(\w+)"/gm)].map((m) => m[1]).sort();
    const modelColumns = [
      ...modelBlock(schema, 'crm_email_mailboxes').matchAll(/^\s{2}(\w+)\s+(Int|String|DateTime)/gm),
    ]
      .map((m) => m[1])
      .sort();
    expect(sqlColumns).toEqual(modelColumns);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "crm_email_mailboxes_store_id_key"/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "crm_email_mailboxes_local_part_key"/);
    expect(code).toMatch(/REFERENCES "stores"\("id"\) ON DELETE RESTRICT/);
    expect(modelBlock(schema, 'crm_messages')).toMatch(/\n\s+from_address\s+String\?\s+@db\.VarChar\(254\)/);
  });

  it('assert-schema-columns vigila la columna y la tabla nuevas', () => {
    const guard = readFileSync(join(PRISMA_DIR, 'assert-schema-columns.js'), 'utf8');
    expect(guard).toContain("'crm_messages.from_address'");
    expect(guard).toContain("'crm_email_mailboxes.local_part'");
  });
});

describe('QUI-1198 r2 H1 · migración del remitente verificado de las respuestas', () => {
  const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
  const DIR = '20270304090300_crm_email_reply_sender_verified';
  const sql = sqlOf(DIR);

  it('es aditiva, idempotente, documenta su DATA IMPACT y limita la espera del bloqueo', () => {
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(statementsOf(sql)).toEqual([
      "SET LOCAL lock_timeout = '5s';",
      'ALTER TABLE "crm_messages" ADD COLUMN IF NOT EXISTS "sender_verified" BOOLEAN;',
    ]);
  });

  it('la columna coincide con schema.prisma (nula, sin DEFAULT) y la vigila assert-schema-columns', () => {
    expect(modelBlock(schema, 'crm_messages')).toMatch(/\n\s+sender_verified\s+Boolean\?\n/);
    const guard = readFileSync(join(PRISMA_DIR, 'assert-schema-columns.js'), 'utf8');
    expect(guard).toContain("'crm_messages.sender_verified'");
  });
});

describe('QUI-1198 r2 H6 · índice de users.email', () => {
  const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
  const DIR = '20270304090310_users_email_index';
  const sql = sqlOf(DIR);

  it('una sola sentencia CONCURRENTLY e idempotente, con DATA IMPACT, y declarada en schema.prisma', () => {
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(statementsOf(sql)).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_email_idx" ON "users"("email");',
    ]);
    expect(modelBlock(schema, 'users')).toMatch(/\n\s+@@index\(\[email\]\)\n/);
  });
});

describe('QUI-1198 r3 H11 · asunto completo en crm_messages', () => {
  const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
  const DIR = '20270304090400_crm_messages_subject_length';
  const sql = sqlOf(DIR);
  const code = sql.replace(/--[^\n]*/g, '');

  it('solo amplía la columna (nunca la acorta), es idempotente, con DATA IMPACT y espera de bloqueo limitada', () => {
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|INSERT\s+INTO|DELETE\s+FROM)\b/i);
    expect(code).not.toMatch(/\bUPDATE\s+"?\w+"?\s+SET\b/i);
    const stmts = statementsOf(sql);
    expect(stmts).toHaveLength(2);
    expect(stmts[0]).toBe("SET LOCAL lock_timeout = '5s';");
    expect(stmts[1]).toMatch(/^DO \$\$ BEGIN IF EXISTS \( SELECT 1 FROM information_schema\.columns/);
    expect(stmts[1]).toMatch(/character_maximum_length < 998/);
    expect(stmts[1]).toMatch(/ALTER TABLE "crm_messages" ALTER COLUMN "subject" TYPE VARCHAR\(998\);/);
  });

  it('el esquema declara el mismo largo', () => {
    expect(modelBlock(schema, 'crm_messages')).toMatch(/\n\s+subject\s+String\?\s+@db\.VarChar\(998\)/);
  });
});

describe('QUI-1198 r6 H5 · índices trigram de la búsqueda de correos', () => {
  const cases = [
    ['20270304090500_crm_messages_subject_trgm_index', 'subject'],
    ['20270304090510_crm_messages_to_address_trgm_index', 'to_address'],
  ] as const;

  it.each(cases)('%s: una sola sentencia CONCURRENTLY, idempotente, GIN trigram parcial a correo', (dir, column) => {
    const sql = sqlOf(dir);
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(statementsOf(sql)).toEqual([
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "crm_messages_email_${column}_trgm_idx" ON "crm_messages" USING gin ("${column}" gin_trgm_ops) WHERE "channel" = 'email';`,
    ]);
    // pg_trgm comes from an earlier migration; this file never creates it.
    expect(sql.replace(/--[^\n]*/g, '')).not.toMatch(/CREATE EXTENSION/i);
    expect(readdirSync(MIGRATIONS_DIR).some((name) => name === '20260917113922_pos_search_extensions')).toBe(true);
  });

  it('el gate del deploy exige que los dos índices estén válidos', () => {
    const gate = readFileSync(join(PRISMA_DIR, 'assert-schema-columns.js'), 'utf8');
    expect(gate).toContain("'crm_messages_email_subject_trgm_idx'");
    expect(gate).toContain("'crm_messages_email_to_address_trgm_idx'");
  });
});

describe('QUI-1198 r10 H3 · descripción de los adjuntos registrados', () => {
  const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
  const DIR = '20270304090600_crm_message_attachments_description';
  const sql = sqlOf(DIR);

  it('es aditiva, idempotente, documenta su DATA IMPACT y limita la espera del bloqueo', () => {
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(statementsOf(sql)).toEqual([
      "SET LOCAL lock_timeout = '5s';",
      'ALTER TABLE "crm_message_attachments" ADD COLUMN IF NOT EXISTS "description" VARCHAR(160);',
    ]);
  });

  it('la columna coincide con schema.prisma (nula, sin DEFAULT) y la vigila assert-schema-columns', () => {
    expect(modelBlock(schema, 'crm_message_attachments')).toMatch(/\n\s+description\s+String\?\s+@db\.VarChar\(160\)\n/);
    const guard = readFileSync(join(PRISMA_DIR, 'assert-schema-columns.js'), 'utf8');
    expect(guard).toContain("'crm_message_attachments.description'");
  });
});
