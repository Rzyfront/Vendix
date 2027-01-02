import { createHmac } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { importArchiveSecret } from '../../archive/import-archive-index';
import { importScopedExecuteRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';

/**
 * Fingerprints of the keys of a record (S26b; u6-13), kept in
 * `import_row_outcomes.record` to know the same invoice or customer in another
 * file. A cédula has ten digits at most: without a secret, whoever reads the
 * table tries them all. So each one is an HMAC-SHA256 with a key of its store
 * (§4.4), as the ones of the historical archive, and they go when a person
 * asks to be erased (u6-14).
 */

type Db = Parameters<typeof importScopedExecuteRaw>[0];

const BLOCK = 64;
/** Characters kept: of a key, and of what only tells two records with the same key apart. */
export const KEY_CHARS = 16;
export const PART_CHARS = 8;

/** The two halves of HMAC (RFC 2104): Postgres has `sha256` and no `hmac` without an extension. */
export interface RecordKey {
  inner: Buffer;
  outer: Buffer;
}

/** Key of a store, derived from the secret: neither the secret nor the key of another store ever gets to Postgres. `null` without a secret. */
export function recordKey(store_id: number, secret: string | null = importArchiveSecret()): RecordKey | null {
  if (!secret) return null;
  const key = Buffer.alloc(BLOCK);
  createHmac('sha256', secret).update(`import-record:v1:store:${store_id}`).digest().copy(key);
  return { inner: Buffer.from(key.map((byte) => byte ^ 0x36)), outer: Buffer.from(key.map((byte) => byte ^ 0x5c)) };
}

/** Fingerprint of a text; NULL of an empty one, and of every one without a key: nothing is kept that could be undone. */
export const fingerprint = (key: RecordKey | null, value: Prisma.Sql, length: number): Prisma.Sql =>
  key === null
    ? Prisma.sql`NULL::text`
    : Prisma.sql`left(encode(sha256(${key.outer}::bytea || sha256(${key.inner}::bytea || convert_to(NULLIF(${value}, ''), 'UTF8'))), 'hex'), ${length}::int)`;

/**
 * «900.123.456-7», «NIT 900123456» and «0900123456» are the same party. Only
 * a check digit goes with its hyphen: «V-12345678» and «V-87654321» are two
 * people, and so are «52-123-456» and «52-999-111».
 */
export const taxIdOf = (text: Prisma.Sql): Prisma.Sql => {
  const bare = Prisma.sql`btrim(regexp_replace(lower(${text}), '^\\s*(n\\.?i\\.?t\\.?|c\\.?c\\.?|c\\.?e\\.?|t\\.?i\\.?|rut)[\\s.:#-]*(?=[0-9])', ''))`;
  const unchecked = Prisma.sql`regexp_replace(${bare}, '^([0-9][0-9.,[:space:]]{4,})-[[:space:]]*[0-9]$', '\\1')`;
  // A numeric cell may come as «900123456.0».
  const whole = Prisma.sql`regexp_replace(${unchecked}, '^([0-9]{5,})[.,]0+$', '\\1')`;
  return Prisma.sql`regexp_replace(regexp_replace(${whole}, '[^[:alnum:]]', '', 'g'), '^0+(?=[0-9]+$)', '')`;
};

/** Without its fingerprints: the figures and the ids of a row are of nobody. */
const forgotten = Prisma.sql`jsonb_set(o."record", '{own}', '{"k": []}'::jsonb)`;

/** The rows of a person in a table of a file, also in the other imports that read that file. */
export async function forgetRows(db: Db, store_id: number, table: { source_id: number; table_key: string }, rows: readonly number[]): Promise<void> {
  if (rows.length === 0) return;
  const store = { store_id };
  await importScopedExecuteRaw(
    db,
    importScopedSql`UPDATE "import_row_outcomes" o SET "record" = ${forgotten}
      WHERE ${tenantSql(store, 'o')} AND o."table_key" = ${table.table_key} AND o."row_number" = ANY(${[...rows]}::int[]) AND jsonb_exists(o."record", 'own')
        AND o."source_id" IN (SELECT c."id" FROM "import_sources" c WHERE ${tenantSql(store, 'c')}
          AND c."sha256" = (SELECT f."sha256" FROM "import_sources" f WHERE f."id" = ${table.source_id} AND ${tenantSql(store, 'f')}))`,
  );
}

/** Every row of the store with that document, also of an import whose archive is gone or was never kept. */
export async function forgetDocument(db: Db, store_id: number, documents: readonly string[]): Promise<void> {
  const key = recordKey(store_id);
  if (!key || documents.length === 0) return;
  const store = { store_id };
  const document = taxIdOf(Prisma.sql`d.text`);
  await importScopedExecuteRaw(
    db,
    importScopedSql`WITH prints AS MATERIALIZED (
        SELECT array_agg(${fingerprint(key, document, PART_CHARS)}) AS parties, array_agg(${fingerprint(key, Prisma.sql`'doc:' || ${document}`, KEY_CHARS)}) AS keys
        FROM unnest(${[...documents]}::text[]) AS d(text)
      )
      UPDATE "import_row_outcomes" o SET "record" = ${forgotten} FROM prints p
      WHERE ${tenantSql(store, 'o')} AND jsonb_exists(o."record", 'own')
        AND (o."record" #>> '{own,p}' = ANY(p.parties) OR jsonb_exists_any(o."record" #> '{own,k}', p.keys))`,
  );
}
