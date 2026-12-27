/* eslint-disable @typescript-eslint/no-explicit-any */
import { Prisma } from '@prisma/client';

import { RequestContextService } from '@common/context/request-context.service';

/**
 * In-memory doubles for the u2-06 specs (original deletion, Vex attachment,
 * S3 lifecycle): a Prisma delegate subset over plain rows and a versioned S3
 * bucket. Enough for the queries `ImportSourceDisposalService`,
 * `ImportCleanupService` and `VexiAttachmentsService.deleteImportedAttachment`
 * run; never a model of Postgres (no isolation, `$queryRaw` returns `[]`).
 *
 * Where: equality (Date by time, `null`), `in`, `notIn`, `not`, `lt`, `lte`,
 * `gt`, `gte`, `startsWith`, `equals`, `OR`, `AND`, `Prisma.AnyNull` /
 * `Prisma.DbNull` as SQL NULL, and the `run` relation of `import_sources`
 * (joined by `run_id` + `store_id`). Data: plain values, `{ increment }`,
 * `Prisma.DbNull`; `updated_at` follows the double's clock unless written.
 */

type Row = Record<string, any>;
/** A stored row: the columns the services under test read by name. */
type StoredRow = Row & { id: any; store_id: any };

const NULLS = new Set<unknown>([Prisma.AnyNull, Prisma.DbNull, Prisma.JsonNull]);
const isNullish = (v: unknown): boolean => v === null || v === undefined || NULLS.has(v);

const same = (a: unknown, b: unknown): boolean => {
  if (isNullish(a)) return isNullish(b);
  if (isNullish(b)) return false;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a === 'bigint' || typeof b === 'bigint') return String(a) === String(b);
  return a === b;
};

/** Deep copy that keeps `Date` in this realm (the platform clone does not under Jest). */
const deepCopy = <T>(v: T): T => {
  if (v instanceof Date) return new Date(v.getTime()) as T;
  if (Array.isArray(v)) return v.map(deepCopy) as T;
  if (v && typeof v === 'object' && !NULLS.has(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepCopy(x)])) as T;
  }
  return v;
};

const num = (v: unknown): number => (v instanceof Date ? v.getTime() : Number(v));

const isOperator = (cond: unknown): cond is Row =>
  !!cond &&
  typeof cond === 'object' &&
  !(cond instanceof Date) &&
  !Array.isArray(cond) &&
  !NULLS.has(cond);

const RELATIONS: Record<string, Record<string, { table: string; on: [string, string][] }>> = {
  import_sources: { run: { table: 'import_runs', on: [['run_id', 'id'], ['store_id', 'store_id']] } },
};

export class MemoryImportDb {
  readonly tables: Record<string, Row[]> = {
    import_runs: [],
    import_sources: [],
    import_tables: [],
    import_decisions: [],
    import_staging_rows: [],
    import_run_items: [],
    import_row_outcomes: [],
    ai_attachments: [],
    audit_logs: [],
  };
  private seq = 1000;
  /** Clock of `updated_at` writes. */
  now: () => Date = () => new Date();
  /** Every `$queryRaw` statement (the group lock of «Dividir»). */
  readonly rawQueries: Prisma.Sql[] = [];
  /** Throws on the next `deleteMany` of this table (a lost race / DB error). */
  failNext: Record<string, Error | undefined> = {};

  insert(table: string, row: Row): StoredRow {
    const full = { id: row.id ?? this.seq++, ...row } as StoredRow;
    this.tables[table].push(full);
    return full;
  }

  matches(table: string, row: Row, where: Row | undefined): boolean {
    for (const [key, cond] of Object.entries(where ?? {})) {
      if (cond === undefined) continue;
      if (key === 'OR') {
        if (!(cond as Row[]).some((c) => this.matches(table, row, c))) return false;
        continue;
      }
      if (key === 'AND') {
        if (!(cond as Row[]).every((c) => this.matches(table, row, c))) return false;
        continue;
      }
      if (key === 'NOT') {
        if (this.matches(table, row, cond as Row)) return false;
        continue;
      }
      const relation = RELATIONS[table]?.[key];
      if (relation) {
        const target = this.tables[relation.table].find((r) =>
          relation.on.every(([from, to]) => same(row[from], r[to])),
        );
        if (!target || !this.matches(relation.table, target, cond as Row)) return false;
        continue;
      }
      const value = row[key];
      if (isOperator(cond)) {
        if ('equals' in cond && !same(cond.equals, value)) return false;
        if ('in' in cond && !(cond.in as unknown[]).some((x) => same(x, value))) return false;
        if ('notIn' in cond && (isNullish(value) || (cond.notIn as unknown[]).some((x) => same(x, value)))) {
          return false;
        }
        if ('not' in cond) {
          if (isNullish(cond.not) ? isNullish(value) : isNullish(value) || same(cond.not, value)) return false;
        }
        if ('lt' in cond && !(isNullish(value) ? false : num(value) < num(cond.lt))) return false;
        if ('lte' in cond && !(isNullish(value) ? false : num(value) <= num(cond.lte))) return false;
        if ('gt' in cond && !(isNullish(value) ? false : num(value) > num(cond.gt))) return false;
        if ('gte' in cond && !(isNullish(value) ? false : num(value) >= num(cond.gte))) return false;
        if ('startsWith' in cond && !(typeof value === 'string' && value.startsWith(cond.startsWith))) return false;
        continue;
      }
      if (!same(cond, value)) return false;
    }
    return true;
  }

  private pick(row: Row, select?: Row): Row {
    const copy = deepCopy(row);
    if (!select) return copy;
    return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, copy[k]]));
  }

  private apply(table: string, row: Row, data: Row): void {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (isOperator(value) && 'increment' in value) row[key] = Number(row[key] ?? 0) + Number(value.increment);
      else row[key] = NULLS.has(value) ? null : deepCopy(value);
    }
    // Like Prisma's `@updatedAt`: an explicit value wins over the clock.
    if ((table === 'import_sources' || table === 'import_runs') && data.updated_at === undefined) {
      row.updated_at = this.now();
    }
  }

  private rows(table: string, args: Row = {}): Row[] {
    let rows = this.tables[table].filter((r) => this.matches(table, r, args.where));
    const order = Array.isArray(args.orderBy) ? args.orderBy : args.orderBy ? [args.orderBy] : [];
    for (const o of [...order].reverse()) {
      const [k, dir] = Object.entries(o)[0] as [string, string];
      rows = [...rows].sort((a, b) => (num(a[k]) - num(b[k])) * (dir === 'desc' ? -1 : 1));
    }
    if (args.take !== undefined) rows = rows.slice(0, args.take);
    return rows;
  }

  delegate(table: string) {
    return {
      findMany: async (args: Row = {}) => this.rows(table, args).map((r) => this.pick(r, args.select)),
      findFirst: async (args: Row = {}) => {
        const [row] = this.rows(table, { ...args, take: 1 });
        return row ? this.pick(row, args.select) : null;
      },
      count: async (args: Row = {}) => this.rows(table, args).length,
      create: async (args: Row) => this.pick(this.insert(table, args.data), args.select),
      createMany: async (args: Row) => {
        (args.data as Row[]).forEach((row) => this.insert(table, row));
        return { count: args.data.length };
      },
      updateMany: async (args: Row) => {
        const rows = this.rows(table, { where: args.where });
        rows.forEach((r) => this.apply(table, r, args.data));
        return { count: rows.length };
      },
      deleteMany: async (args: Row) => {
        const fail = this.failNext[table];
        if (fail) {
          this.failNext[table] = undefined;
          throw fail;
        }
        const rows = this.rows(table, { where: args.where });
        this.tables[table] = this.tables[table].filter((r) => !rows.includes(r));
        return { count: rows.length };
      },
    };
  }

  /** The client: `withoutScope()` of `StorePrismaService` returns it. */
  client(): any {
    const client: Row = {
      $queryRaw: async (sql: Prisma.Sql) => {
        this.rawQueries.push(sql);
        return [];
      },
      $executeRaw: async () => 0,
      $transaction: async (arg: any) => (typeof arg === 'function' ? arg(client) : Promise.all(arg)),
    };
    for (const table of Object.keys(this.tables)) client[table] = this.delegate(table);
    return client;
  }

  /**
   * A `StorePrismaService` stand-in: `withoutScope()` is the unscoped client;
   * the scoped `ai_attachments` getter adds the context's `store_id` like the
   * real scope does (no store in context → no row).
   */
  prisma(): any {
    const client = this.client();
    const raw = this.delegate('ai_attachments');
    const scope = (where: Row | undefined): Row => ({
      AND: [where ?? {}, { store_id: RequestContextService.getContext()?.store_id ?? -1 }],
    });
    return {
      withoutScope: () => client,
      $transaction: client.$transaction,
      ai_attachments: {
        findMany: (args: Row = {}) => raw.findMany({ ...args, where: scope(args.where) }),
        findFirst: (args: Row = {}) => raw.findFirst({ ...args, where: scope(args.where) }),
        updateMany: (args: Row) => raw.updateMany({ ...args, where: scope(args.where) }),
      },
    };
  }
}

/** One stored object version. */
export interface MemoryS3Version {
  key: string;
  version_id: string;
}

/**
 * A versioned bucket: `put` adds a version, a delete without `VersionId`
 * only adds a delete marker (the bytes stay), a delete WITH it removes that
 * version. `down = true` makes every call throw (S3 unreachable).
 */
export class MemoryVersionedS3 {
  readonly versions: MemoryS3Version[] = [];
  private seq = 1;
  down = false;
  readonly calls: string[] = [];

  put(key: string, versions = 1): void {
    for (let i = 0; i < versions; i++) this.versions.push({ key, version_id: `v${this.seq++}` });
  }

  keys(prefix = ''): string[] {
    return [...new Set(this.versions.filter((v) => v.key.startsWith(prefix)).map((v) => v.key))].sort();
  }

  private guard(op: string): void {
    this.calls.push(op);
    if (this.down) throw new Error('S3 unavailable');
  }

  async listObjectVersions(prefix: string, opts: { keyMarker?: string; versionIdMarker?: string } = {}) {
    this.guard(`list:${prefix}`);
    const all = this.versions.filter((v) => v.key.startsWith(prefix));
    let start = 0;
    if (opts.keyMarker) {
      const at = all.findIndex((v) => v.key === opts.keyMarker && v.version_id === opts.versionIdMarker);
      start = at + 1;
    }
    const page = all.slice(start, start + 2);
    const truncated = start + 2 < all.length;
    const last = page[page.length - 1];
    return {
      versions: page.map((v) => ({ ...v, is_latest: true, is_delete_marker: false, last_modified: null })),
      next_key_marker: truncated ? last.key : null,
      next_version_id_marker: truncated ? last.version_id : null,
    };
  }

  async deleteFile(key: string, versionId?: string): Promise<void> {
    this.guard(`delete:${key}:${versionId ?? '-'}`);
    if (!versionId) {
      // Versioned bucket: a plain delete only hides the object.
      this.versions.push({ key, version_id: `marker${this.seq++}` });
      return;
    }
    const i = this.versions.findIndex((v) => v.key === key && v.version_id === versionId);
    if (i >= 0) this.versions.splice(i, 1);
  }

  async getPresignedUrl(key: string): Promise<string> {
    this.guard(`sign:${key}`);
    return `https://s3.test/${key}?signed`;
  }
}
