/* eslint-disable @typescript-eslint/no-explicit-any */
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { FieldSpec, ImportRowValidation, ImportStagingRow, MovementKind, RelationSpec } from '../../contracts/imports-contract';
import { IMPORT_LOOKUPS, type ImportLookupHit, type ImportLookupSpec, type StagingDuplicateGroup, type StagingErrorReason, type StagingInsertRow, type StagingLiveRun, type StagingRowCount, type StagingTenant } from '../import-staging.repository';
import { IMPORT_NEW_REFERENCE, STAGING_IGNORED_TABLE_STATUSES, type StagingRowUpdate } from '../staging.types';
import { IMPORT_RUN_LIVE_STAGING_STATUSES } from '../../contracts/imports-contract';

/**
 * In-memory doubles of the staging persistence for the u2-04 specs: a Prisma
 * delegate subset (where with equality, in, notIn, gt, not, startsWith, array_contains,
 * OR; orderBy, take, skip, select) and a repository whose raw-SQL methods
 * apply the same rules on the same rows (tenant by `store_id`, GROUP BY
 * duplicates, ON CONFLICT DO NOTHING).
 */

type Row = Record<string, any>;
/** A stored row: the columns the services under test read by name. */
type StoredRow = Row & { id: any; store_id: any; public_id: any; context: any };

const same = (a: unknown, b: unknown): boolean => {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (typeof a === 'bigint' || typeof b === 'bigint') return b !== null && b !== undefined && String(a) === String(b);
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
};

const contains = (haystack: unknown, needle: Row): boolean =>
  Array.isArray(haystack) && haystack.some((el) => el && Object.entries(needle).every(([k, v]) => same(v, el[k])));

const isOperator = (cond: unknown): cond is Row =>
  !!cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond);

export function matches(row: Row, where: Row | undefined): boolean {
  for (const [key, cond] of Object.entries(where ?? {})) {
    if (cond === undefined) continue;
    if (key === 'OR') {
      if (!(cond as Row[]).some((c) => matches(row, c))) return false;
      continue;
    }
    if (key === 'AND') {
      if (!(cond as Row[]).every((c) => matches(row, c))) return false;
      continue;
    }
    if (key === 'NOT') {
      if (matches(row, cond as Row)) return false;
      continue;
    }
    const value = row[key];
    if (isOperator(cond)) {
      if ('path' in cond && !same(cond.equals, (cond.path as string[]).reduce<any>((at, k) => at?.[k], value))) return false;
      if ('in' in cond && !(cond.in as unknown[]).some((x) => same(x, value))) return false;
      if ('notIn' in cond && (cond.notIn as unknown[]).some((x) => same(x, value))) return false;
      if ('gt' in cond && !(Number(value) > Number(cond.gt))) return false;
      if ('startsWith' in cond && !(typeof value === 'string' && value.startsWith(cond.startsWith))) return false;
      if ('lt' in cond && !(Number(value) < Number(cond.lt))) return false;
      if ('not' in cond && same(cond.not, value)) return false;
      if ('array_contains' in cond && !(cond.array_contains as Row[]).every((n) => contains(value, n))) return false;
      continue;
    }
    if (!same(cond, value)) return false;
  }
  return true;
}

/** A NULL written with `Prisma.DbNull` reads back as `null`. */
const clone = <T>(v: T): T => ((v as unknown) === Prisma.DbNull ? (null as T) : v === undefined ? v : (structuredClone(v) as T));

const SEQ_BIGINT = new Set(['import_tables', 'import_staging_rows', 'import_decisions']);

const DEFAULTS: Record<string, () => Row> = {
  import_runs: () => ({ revision: 0, counters: {}, context: null, needs_input_reason: null, ai_consent: null, ai_estimate: null }),
  import_sources: () => ({ storage_status: 'pending_upload', pages_pending: [], pages_failed_ai: null, ai_batches: null, origin_ref: null }),
  import_tables: () => ({
    column_map: [],
    decided_by: null,
    status: 'pending',
    deferred_kind: null,
    unsupported_kind: null,
    is_manual: false,
    layout: null,
    layout_ops: null,
    document_header: null,
    row_count: 0,
    source_system: null,
    locator: null,
    target_key: null,
    movement: null,
  }),
  import_staging_rows: () => ({
    data: {},
    raw: null,
    match_key: null,
    action: 'create',
    status: 'valid',
    existing_id: null,
    matched_by: null,
    existing_choice: 'keep',
    errors: [],
    edited: false,
    excluded: false,
    row_version: 0,
    extraction_confidence: null,
    group_key: null,
  }),
  import_decisions: () => ({ options: [], suggested: null, suggested_by: null, chosen: null, chosen_by: null, chosen_at: null, status: 'open' }),
};

export class MemoryDb {
  readonly tables: Record<string, StoredRow[]> = {
    import_runs: [],
    import_sources: [],
    import_tables: [],
    import_staging_rows: [],
    import_decisions: [],
    import_run_items: [],
    categories: [],
    brands: [],
  };
  /** Records the relation resolver finds (`lookup`), per entity. */
  readonly lookups: {
    entity: string;
    store_id: number | null;
    organization_id: number;
    key: string;
    hit: ImportLookupHit;
    /** Chart of accounts: fiscal accounting entity of the record. */
    accounting_entity_id?: number;
    /** Column `key` is in (default: the entity's `key_column`), e.g. `name` for `alt_keys`. */
    column?: string;
  }[] = [];
  /** Fiscal accounting entity of each store (`FiscalScopeService.findFiscalAccountingEntityId`). */
  readonly accountingEntities = new Map<number, number>();
  private seq = 0;
  private readonly index = new Map<string, Map<string, StoredRow>>();

  nextId(model: string): number | bigint {
    this.seq += 1;
    return SEQ_BIGINT.has(model) ? BigInt(this.seq) : this.seq;
  }

  insert(model: string, data: Row): StoredRow {
    const now = new Date();
    const row = { ...(DEFAULTS[model]?.() ?? {}), created_at: now, updated_at: now, ...clone(data) } as Row as StoredRow;
    if (row.id === undefined) row.id = this.nextId(model);
    this.tables[model].push(row);
    this.indexOf(model).set(String(row.id), row);
    return row;
  }

  private indexOf(model: string): Map<string, StoredRow> {
    let map = this.index.get(model);
    if (!map) {
      map = new Map();
      this.index.set(model, map);
    }
    return map;
  }

  /** Rows matching `where`; a scalar `id` goes through the index. */
  rows(model: string, where?: Row): StoredRow[] {
    const id = where?.id;
    if (id !== undefined && id !== null && (typeof id !== 'object')) {
      const row = this.indexOf(model).get(String(id));
      return row && matches(row, where) ? [row] : [];
    }
    if (id && typeof id === 'object' && Array.isArray((id as Row).in)) {
      const out: StoredRow[] = [];
      for (const k of (id as Row).in as unknown[]) {
        const row = this.indexOf(model).get(String(k));
        if (row && matches(row, where)) out.push(row);
      }
      return out;
    }
    return this.tables[model].filter((r) => matches(r, where));
  }

  /** Every row as it is now; the returned function puts them back (same objects). */
  snapshot(): () => void {
    const before = Object.entries(this.tables).map(([model, rows]) => ({ model, rows: rows.map((r) => ({ r, was: clone({ ...r }) })) }));
    return () => {
      for (const { model, rows } of before) {
        for (const { r, was } of rows) {
          for (const k of Object.keys(r)) if (!(k in was)) delete r[k];
          Object.assign(r, was);
        }
        this.tables[model].splice(0, this.tables[model].length, ...rows.map(({ r }) => r));
        this.index.set(model, new Map(rows.map(({ r }) => [String(r.id), r])));
      }
    };
  }

  remove(model: string, where?: Row): number {
    const doomed = new Set(this.rows(model, where));
    if (!doomed.size) return 0;
    const keep = this.tables[model].filter((r) => !doomed.has(r));
    this.tables[model].splice(0, this.tables[model].length, ...keep);
    for (const r of doomed) this.indexOf(model).delete(String(r.id));
    return doomed.size;
  }
}

function project(row: Row, select?: Row): Row {
  if (!select) return clone(row);
  const out: Row = {};
  for (const [k, on] of Object.entries(select)) if (on) out[k] = clone(row[k]);
  return out;
}

function order(rows: Row[], orderBy?: Row | Row[]): Row[] {
  const list = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  if (!list.length) return rows;
  return [...rows].sort((a, b) => {
    for (const o of list) {
      const [k, dir] = Object.entries(o)[0];
      const x = a[k];
      const y = b[k];
      if (same(x, y)) continue;
      const cmp = (typeof x === 'bigint' || typeof y === 'bigint' ? Number(x) - Number(y) : x < y ? -1 : 1) < 0 ? -1 : 1;
      return dir === 'desc' ? -cmp : cmp;
    }
    return 0;
  });
}

function delegate(db: MemoryDb, model: string) {
  return {
    findFirst: async (args: Row = {}) => {
      const found = order(db.rows(model, args.where), args.orderBy)[0];
      return found ? project(found, args.select) : null;
    },
    findMany: async (args: Row = {}) => {
      let rows = order(db.rows(model, args.where), args.orderBy);
      if (args.skip) rows = rows.slice(args.skip);
      if (args.take !== undefined) rows = rows.slice(0, args.take);
      return rows.map((r) => project(r, args.select));
    },
    /** Of the relations, only the table of each row (`rowsToLoad`). */
    count: async (args: Row = {}) => {
      const rows = db.rows(model, args.where);
      const table = args.where?.table?.is as Row | undefined;
      return table ? rows.filter((r) => db.rows('import_tables', { ...table, id: r.table_id }).length > 0).length : rows.length;
    },
    create: async (args: Row) => project(db.insert(model, args.data), args.select),
    updateMany: async (args: Row) => {
      const rows = db.rows(model, args.where);
      for (const r of rows) {
        for (const [k, v] of Object.entries(args.data ?? {})) {
          r[k] = v && typeof v === 'object' && 'increment' in (v as Row) ? (r[k] ?? 0) + (v as Row).increment : clone(v);
        }
        r.updated_at = new Date();
      }
      return { count: rows.length };
    },
    deleteMany: async (args: Row = {}) => ({ count: db.remove(model, args.where) }),
  };
}

/** The `StorePrismaService` subset the staging uses (store scope applied by the specs' data). */
export function memoryPrisma(db: MemoryDb): any {
  const prisma: Row = {
    // Raw reads of a whole column (`quantityDecimals`): nothing in the file settles it.
    withoutScope: () => ({ ...prisma, $queryRaw: async () => [] }),
    /** Interactive transaction over the same delegates: an error puts every row back. */
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => {
      const undo = db.snapshot();
      try {
        return await fn(prisma);
      } catch (error) {
        undo();
        throw error;
      }
    },
    import_runs: delegate(db, 'import_runs'),
    import_sources: delegate(db, 'import_sources'),
    import_tables: delegate(db, 'import_tables'),
    import_staging_rows: delegate(db, 'import_staging_rows'),
    import_decisions: delegate(db, 'import_decisions'),
    import_run_items: delegate(db, 'import_run_items'),
  };
  return prisma;
}

const keyText = (v: unknown) => String(v ?? '').trim().toLowerCase();

/** `ImportStagingRepository` over `MemoryDb`, same semantics as its SQL. */
export class MemoryStagingRepository {
  readonly calls: { lookup: number; maxRowNumber: number } = { lookup: 0, maxRowNumber: 0 };
  /** Rows after which `insertChunk` throws once (a worker killed mid-analysis). */
  failAfterRows: number | null = null;

  /** What `pendingAdjustments` answers: its SQL is tested against Postgres. */
  adjustments = 0;

  constructor(private readonly db: MemoryDb) {}

  async pendingAdjustments(): Promise<number> {
    return this.adjustments;
  }

  private runOk(tenant: StagingTenant, runId: number, statuses: readonly string[]): boolean {
    return this.db.rows('import_runs', { id: runId, store_id: tenant.store_id }).some((r) => statuses.includes(r.status));
  }

  async ensureTable(tenant: StagingTenant, runId: number, table: Row, statuses: readonly string[]): Promise<bigint | null> {
    if (!this.runOk(tenant, runId, statuses)) return null;
    const found = this.db.rows('import_tables', { run_id: runId, source_id: table.source_id, table_key: table.table_key })[0];
    if (found) return found.id;
    return this.db.insert('import_tables', {
      run_id: runId,
      store_id: tenant.store_id,
      organization_id: tenant.organization_id,
      source_id: table.source_id,
      table_key: table.table_key,
      locator: table.locator ?? null,
      layout: table.layout ?? null,
      is_manual: table.is_manual ?? false,
      target_key: table.target_key ?? null,
      movement: table.movement ?? null,
      column_map: table.column_map ?? [],
    }).id;
  }

  async insertChunk(tenant: StagingTenant, runId: number, tableId: bigint, rows: StagingInsertRow[], statuses: readonly string[]): Promise<number> {
    if (!this.runOk(tenant, runId, statuses)) return 0;
    let n = 0;
    const existing = this.db.rows('import_staging_rows', { table_id: tableId });
    const numbers = new Set(existing.map((e) => e.row_number));
    let count = existing.length;
    for (const r of rows) {
      if (this.failAfterRows !== null && count >= this.failAfterRows) {
        this.failAfterRows = null;
        throw new Error('worker killed');
      }
      if (numbers.has(r.row_number)) continue;
      numbers.add(r.row_number);
      count++;
      this.db.insert('import_staging_rows', {
        run_id: runId,
        store_id: tenant.store_id,
        organization_id: tenant.organization_id,
        table_id: tableId,
        row_ref: r.row_ref,
        row_number: r.row_number,
        group_key: r.group_key,
        raw: r.raw,
        data: r.data ?? {},
        extraction_confidence: r.extraction_confidence ?? null,
      });
      n++;
    }
    return n;
  }

  async maxRowNumber(tenant: StagingTenant, runId: number, tableId: bigint): Promise<number> {
    this.calls.maxRowNumber++;
    const rows = this.db.rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, table_id: tableId });
    return rows.reduce((m, r) => Math.max(m, r.row_number), 0);
  }

  async updateRows(tenant: StagingTenant, runId: number, updates: StagingRowUpdate[]): Promise<number> {
    let n = 0;
    for (const u of updates) {
      const row = this.db.rows('import_staging_rows', { id: u.id, run_id: runId, store_id: tenant.store_id })[0];
      if (!row) continue;
      if (u.data !== undefined) row.data = clone(u.data);
      if (u.raw !== undefined) row.raw = clone(u.raw);
      if (u.match_key !== undefined) row.match_key = u.match_key;
      if (u.action !== undefined) row.action = u.action;
      if (u.status !== undefined) row.status = u.status;
      if (u.existing_id !== undefined) row.existing_id = u.existing_id;
      if (u.matched_by !== undefined) row.matched_by = u.matched_by;
      if (u.existing_choice !== undefined) row.existing_choice = u.existing_choice;
      if (u.errors !== undefined) row.errors = clone(u.errors);
      if (u.excluded !== undefined) row.excluded = u.excluded;
      if (u.extraction_confidence !== undefined) row.extraction_confidence = u.extraction_confidence;
      n++;
    }
    return n;
  }

  async duplicateGroups(tenant: StagingTenant, runId: number, tableId: bigint, keys?: string[]): Promise<StagingDuplicateGroup[]> {
    if (keys && keys.length === 0) return [];
    const groups = new Map<string, number[]>();
    for (const r of this.db.rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, table_id: tableId, excluded: false })) {
      if (!r.match_key || (keys && !keys.includes(r.match_key))) continue;
      groups.set(r.match_key, [...(groups.get(r.match_key) ?? []), r.row_number]);
    }
    return [...groups.entries()]
      .filter(([, n]) => n.length > 1)
      .map(([match_key, n]) => ({ match_key, count: n.length, first_row: Math.min(...n), last_row: Math.max(...n) }));
  }

  async rowIdsByKeys(tenant: StagingTenant, runId: number, tableId: bigint, keys: string[], without: bigint[]): Promise<bigint[]> {
    return this.db
      .rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, table_id: tableId, excluded: false })
      .filter((r) => keys.includes(r.match_key) && !without.includes(r.id))
      .sort((a, b) => (a.match_key === b.match_key ? a.row_number - b.row_number : a.match_key < b.match_key ? -1 : 1))
      .map((r) => r.id);
  }

  async rowsWithCells(tenant: StagingTenant, runId: number, tableId: bigint, { cells, refs }: { cells: number[]; refs: string[] }, after: bigint | null, limit: number) {
    const written = (v: unknown) => v !== null && v !== undefined && String(v) !== '';
    return this.db
      .rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, table_id: tableId, excluded: false })
      .filter((r) => after === null || r.id > after)
      .filter((r) => cells.some((i) => written((Array.isArray(r.raw) ? r.raw : r.raw?.cells)?.[i])) || refs.some((ref) => written(r.raw?.edits?.[ref]) || written(r.raw?.file?.[ref])))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map((r) => ({ id: r.id as bigint, row_ref: r.row_ref as string, raw: clone(r.raw) as unknown }));
  }

  private reasonsOf(tenant: StagingTenant, runId: number, tableId: bigint) {
    return this.db
      .rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, table_id: tableId, excluded: false, action: 'error' })
      .sort((a, b) => a.row_number - b.row_number)
      .flatMap((row) => ((row.errors ?? []) as Row[]).filter((e) => e.severity === 'error').map((e) => ({ row, code: e.code as string, field: (e.field || null) as string | null, message: e.message as string })));
  }

  async errorReasons(tenant: StagingTenant, runId: number, tableId: bigint, apart: readonly string[], limit: number): Promise<{ reasons: StagingErrorReason[]; total: number }> {
    const out = new Map<string, StagingErrorReason & { rows: Set<string> }>();
    for (const { row, code, field, message } of this.reasonsOf(tenant, runId, tableId)) {
      const key = JSON.stringify([code, field, apart.includes(code) ? message : null]);
      const known = out.get(key) ?? { code, field, message, count: 0, row_id: row.id, rows: new Set<string>() };
      known.rows.add(String(row.id));
      out.set(key, known);
    }
    const reasons = [...out.values()]
      .map(({ rows, ...reason }) => ({ ...reason, count: rows.size }))
      .sort((a, b) => b.count - a.count)
      .slice(0, limit);
    return { reasons, total: out.size };
  }

  async rowsWithReason(tenant: StagingTenant, runId: number, tableId: bigint, reason: { code: string; field: string | null; message?: string }): Promise<bigint[]> {
    const found = this.reasonsOf(tenant, runId, tableId).filter(
      (r) => r.code === reason.code && r.field === reason.field && (reason.message === undefined || r.message === reason.message),
    );
    return [...new Set(found.map((r) => r.row.id as bigint))];
  }

  async liveStagingRuns(tenant: StagingTenant, excludeRunId: number): Promise<StagingLiveRun[]> {
    return this.db
      .rows('import_runs', { store_id: tenant.store_id })
      .filter((r) => r.id !== excludeRunId && (IMPORT_RUN_LIVE_STAGING_STATUSES as readonly string[]).includes(r.status))
      .map((r) => ({ public_id: r.public_id, number: r.number, created_at: r.created_at, rows: this.db.rows('import_staging_rows', { run_id: r.id }).length }))
      .filter((r) => r.rows > 0);
  }

  async maxWidth(tenant: StagingTenant, runId: number, tableId: bigint): Promise<number> {
    return this.db
      .rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, table_id: tableId })
      .reduce((m, r) => Math.max(m, Array.isArray(r.raw?.cells) ? r.raw.cells.length : 0), 0);
  }

  async receivedRows(tenant: StagingTenant, runId: number): Promise<Map<string, number>> {
    return new Map(
      this.db
        .rows('import_tables', { store_id: tenant.store_id, run_id: runId })
        .filter((t) => STAGING_IGNORED_TABLE_STATUSES.includes(t.status) && t.row_ledger?.received !== undefined)
        .map((t) => [String(t.id), t.row_ledger.received]),
    );
  }

  async tableCounts(tenant: StagingTenant, runId: number, { ahead = false } = {}) {
    const groups = new Map<string, Row>();
    const all = this.db.rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId });
    const last = new Map(this.db.rows('import_tables', { run_id: runId }).map((t) => [String(t.id), t.apply_cursor?.last_row_id]));
    const isPast = (r: Row) => !!last.get(String(r.table_id)) && BigInt(r.id) <= BigInt(last.get(String(r.table_id)));
    const past = new Set(all.filter((r) => isPast(r) && r.group_key).map((r) => `${r.table_id}|${r.group_key}`));
    for (const r of all) {
      if (ahead && (isPast(r) || past.has(`${r.table_id}|${r.group_key}`))) continue;
      const k = `${r.table_id}|${r.action}|${r.status}|${r.excluded}|${r.matched_by}|${r.existing_choice}`;
      const g = groups.get(k) ?? { table_id: r.table_id, action: r.action, status: r.status, excluded: r.excluded, matched_by: r.matched_by, existing_choice: r.existing_choice, n: 0 };
      g.n++;
      groups.set(k, g);
    }
    return [...groups.values()] as StagingRowCount[];
  }

  async createdValues(tenant: StagingTenant, runId: number, tableId: bigint, field: string): Promise<{ value: string; n: number }[]> {
    const out = new Map<string, number>();
    for (const r of this.db.rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, table_id: tableId, excluded: false, action: 'create' })) {
      const value = r.data?.[field];
      if (value !== null && value !== undefined) out.set(String(value), (out.get(String(value)) ?? 0) + 1);
    }
    return [...out].map(([value, n]) => ({ value, n }));
  }

  async newReferenceCells(tenant: StagingTenant, runId: number, tableIds: bigint[]): Promise<{ kind: 'categories' | 'brands'; value: string }[]> {
    const out = new Map<string, { kind: 'categories' | 'brands'; value: string }>();
    for (const r of this.db.rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, excluded: false })) {
      if (!tableIds.some((t) => same(t, r.table_id)) || !['create', 'update'].includes(r.action) || !['valid', 'warning'].includes(r.status)) continue;
      for (const [kind, field] of [['categories', 'category_names'], ['brands', 'brand_name']] as const) {
        const value = String(r.data?.[field] ?? '').trim();
        const announced =
          r.action === 'update' && r.matched_by
            ? (r.raw?.shown?.changes ?? []).some((c: Row) => c.field === field)
            : (r.errors ?? []).some((e: Row) => e.code === IMPORT_NEW_REFERENCE && e.field === field);
        if (value && announced) out.set(`${kind}:${value}`, { kind, value });
      }
    }
    return [...out.values()];
  }

  async catalogReferences(tenant: StagingTenant, keys: { slugs: string[]; brands: string[] }) {
    const own = (model: string) => this.db.rows(model, { store_id: tenant.store_id });
    return {
      slugs: new Set<string>(own('categories').map((c) => c.slug).filter((slug) => keys.slugs.includes(slug))),
      brands: new Set<string>(own('brands').map((b) => b.name.toLowerCase()).filter((name) => keys.brands.includes(name))),
    };
  }

  async distinctValues(tenant: StagingTenant, runId: number, tableId: bigint, field: string, limit: number): Promise<string[]> {
    const set = new Set<string>();
    for (const r of this.db.rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, table_id: tableId, excluded: false })) {
      const v = keyText(r.data?.[field]);
      if (v) set.add(v);
    }
    return [...set].slice(0, limit);
  }

  async valuesInTables(tenant: StagingTenant, runId: number, tableIds: bigint[], field: string, values: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (const r of this.db.rows('import_staging_rows', { store_id: tenant.store_id, run_id: runId, excluded: false })) {
      if (!tableIds.some((t) => same(t, r.table_id))) continue;
      const v = keyText(r.data?.[field]);
      if (values.includes(v)) out.add(v);
    }
    return out;
  }

  async lookup(spec: ImportLookupSpec, tenant: StagingTenant, keys: string[]): Promise<Map<string, ImportLookupHit>> {
    this.calls.lookup++;
    const out = new Map<string, ImportLookupHit>();
    for (const rec of this.db.lookups) {
      if (rec.entity !== spec.entity || !keys.includes(rec.key)) continue;
      if ((rec.column ?? IMPORT_LOOKUPS[rec.entity]?.key_column) !== spec.key_column) continue;
      const entityId = await this.accountingEntityOf(tenant);
      const tenantOk =
        spec.tenant === 'store'
          ? rec.store_id === tenant.store_id
          : rec.organization_id === tenant.organization_id &&
            (spec.tenant !== 'organization_shared_store' || rec.store_id === null || rec.store_id === tenant.store_id) &&
            (spec.tenant !== 'accounting_entity' || (entityId !== null && rec.accounting_entity_id === entityId));
      if (!tenantOk) continue;
      const current = out.get(rec.key);
      if (current && !current.inactive) continue;
      out.set(rec.key, clone(rec.hit));
    }
    return out;
  }

  async accountingEntityOf(tenant: StagingTenant): Promise<number | null> {
    return this.db.accountingEntities.get(tenant.store_id) ?? null;
  }

  async revertedCreations(
    tenant: StagingTenant,
    entity: string,
    ids: number[],
    scope: ImportLookupSpec['tenant'] = 'store',
  ): Promise<Set<number>> {
    const where = scope === 'store' ? { store_id: tenant.store_id } : { organization_id: tenant.organization_id };
    return new Set(
      this.db
        .rows('import_run_items', { ...where, entity, action: 'created', revert_status: 'reverted' })
        .filter((i) => ids.includes(i.entity_id))
        .map((i) => i.entity_id as number),
    );
  }
}

/** A fake target handler: fields, match keys and a deterministic `validateRows`. */
export interface FakeHandlerOptions {
  key: string;
  fields: FieldSpec[];
  matchKeys?: string[][];
  relations?: RelationSpec[];
  movements?: MovementKind[];
  /** Extra rule per row: issues to add. */
  rule?: (row: ImportStagingRow) => { code: string; field?: string; message: string; severity: 'error' | 'warning' }[];
}

export function fakeHandler(opts: FakeHandlerOptions) {
  return {
    key: opts.key,
    fields: opts.fields,
    relations: opts.relations ?? [],
    matchKeys: opts.matchKeys ?? [],
    movements: opts.movements ?? ['create', 'update', 'upsert'],
    atomicity: 'page' as const,
    impact: () => 'low' as const,
    validateRows: jest.fn(async (rows: ImportStagingRow[]): Promise<ImportRowValidation[]> =>
      rows.map((row) => {
        const issues = [
          ...opts.fields
            .filter((f) => f.required && !String(row.data[f.key] ?? '').trim())
            .map((f) => ({ code: 'required', field: f.key, message: `Falta ${f.label}`, severity: 'error' as const })),
          ...(opts.rule?.(row) ?? []),
        ];
        const error = issues.some((i) => i.severity === 'error');
        return {
          row_id: row.id,
          status: error ? 'error' : issues.length ? 'warning' : 'valid',
          action: error ? 'error' : row.action === 'skip' ? 'skip' : (row.existing_id ? 'update' : 'create'),
          existing_id: row.existing_id ?? null,
          issues,
        };
      }),
    ),
  };
}

/** A registry with the given handlers (get / require / has). */
export function fakeRegistry(handlers: ReturnType<typeof fakeHandler>[]): any {
  const byKey = new Map(handlers.map((h) => [h.key, h]));
  return {
    get: (k: string) => byKey.get(k),
    has: (k: string) => byKey.has(k),
    require: (k: string) => {
      const h = byKey.get(k);
      if (!h) throw new Error(`no handler ${k}`);
      return h;
    },
    /** The order the handlers were given in. */
    loadOrder: (keys: string[]) => [...byKey.keys()].filter((k) => keys.includes(k)),
  };
}

/** Runs `fn` as `user` of `store` (the request context the services read). */
export function asUser<T>(
  ctx: { store_id: number; organization_id: number; user_id: number; permissions?: string[] },
  fn: () => Promise<T>,
): Promise<T> {
  return RequestContextService.runIsolated(
    {
      is_super_admin: false,
      is_owner: false,
      store_id: ctx.store_id,
      organization_id: ctx.organization_id,
      user_id: ctx.user_id,
      roles: [],
      permissions: ctx.permissions ?? ['store:imports:use'],
    } as any,
    fn,
  );
}
