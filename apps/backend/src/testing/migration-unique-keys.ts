import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Unique keys as the database enforces them, read from the REAL migration
 * files, so a spec's in-memory table rejects exactly what Postgres would
 * after (or before) a given migration. Supports what Vendix migrations use:
 * `CREATE UNIQUE INDEX [IF NOT EXISTS] name ON table (cols) [WHERE col IS
 * [NOT] NULL]`, `DROP INDEX IF EXISTS name` and `DROP CONSTRAINT name`.
 */
export interface UniqueKey {
  name: string;
  table: string;
  columns: string[];
  /** Partial index predicate: the key only covers rows where it holds. */
  where: { column: string; is_null: boolean } | null;
}

const unquote = (s: string) => s.trim().replace(/"/g, '');

export function readMigrationSql(name: string): string {
  return readFileSync(
    resolve(__dirname, `../../prisma/migrations/${name}/migration.sql`),
    'utf8',
  );
}

/** Migration SQL without `--` comments. */
export function executableSql(sql: string): string {
  return sql.replace(/--[^\n]*/g, '');
}

export function parseUniqueIndexes(sql: string): UniqueKey[] {
  const re =
    /CREATE\s+UNIQUE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("?\w+"?)\s+ON\s+(?:"?public"?\.)?("?\w+"?)\s*\(([^)]*)\)(?:\s+WHERE\s+("?\w+"?)\s+IS\s+(NOT\s+)?NULL)?/gi;
  const keys: UniqueKey[] = [];
  for (const m of executableSql(sql).matchAll(re)) {
    keys.push({
      name: unquote(m[1]),
      table: unquote(m[2]),
      columns: m[3].split(',').map(unquote),
      where: m[4] ? { column: unquote(m[4]), is_null: !m[5] } : null,
    });
  }
  return keys;
}

export function parseDroppedKeyNames(sql: string): string[] {
  const re = /DROP\s+(?:INDEX|CONSTRAINT)\s+(?:IF\s+EXISTS\s+)?("?\w+"?)/gi;
  return [...new Set([...executableSql(sql).matchAll(re)].map((m) => unquote(m[1])))];
}

/** Keys left after running `sql` over `keys` (drops, then IF NOT EXISTS creates). */
export function applyMigration(keys: UniqueKey[], sql: string): UniqueKey[] {
  const dropped = new Set(parseDroppedKeyNames(sql));
  const next = keys.filter((k) => !dropped.has(k.name));
  for (const key of parseUniqueIndexes(sql)) {
    if (!next.some((k) => k.name === key.name)) next.push(key);
  }
  return next;
}

const covers = (key: UniqueKey, row: Record<string, unknown>) =>
  !key.where || (row[key.where.column] == null) === key.where.is_null;

/**
 * First key of `table` that `candidate` would violate against `rows`, with
 * Postgres semantics: NULLs are distinct, partial keys only see their rows.
 */
export function uniqueViolation(
  keys: UniqueKey[],
  table: string,
  rows: Record<string, unknown>[],
  candidate: Record<string, unknown>,
): UniqueKey | null {
  for (const key of keys.filter((k) => k.table === table)) {
    if (!covers(key, candidate)) continue;
    if (key.columns.some((c) => candidate[c] == null)) continue;
    const clash = rows.some(
      (row) =>
        row !== candidate &&
        covers(key, row) &&
        key.columns.every((c) => row[c] === candidate[c]),
    );
    if (clash) return key;
  }
  return null;
}
