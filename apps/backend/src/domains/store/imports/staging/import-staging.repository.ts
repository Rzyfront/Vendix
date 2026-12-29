import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importPendingAdjustments } from '../apply/import-apply-approvals';
import {
  IMPORT_RUN_LIVE_STAGING_STATUSES,
  type ImportRunStatus,
} from '../contracts/imports-contract';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from '../common/import-tenant-sql';
import { IMPORT_NEW_REFERENCE, STAGING_IGNORED_TABLE_STATUSES, type StagingRaw, type StagingRowUpdate } from './staging.types';

/**
 * The raw SQL of the staging (§4.3, §4.5): everything the scoped client does
 * not reach goes through `importScopedSql` + `tenantSql`, so every statement
 * carries `store_id` (or `organization_id`) explicitly. No method trusts the
 * request context: the tenant is always an argument.
 *
 * Identifiers interpolated with `Prisma.raw` come only from the closed
 * `IMPORT_LOOKUPS` table below, never from a request.
 */

export interface StagingTenant {
  store_id: number;
  organization_id: number;
}

export interface StagingInsertRow {
  row_ref: string;
  row_number: number;
  group_key: string | null;
  raw: StagingRaw;
  data?: Record<string, unknown>;
  extraction_confidence?: number | null;
}

/** One reason of the rows with an error of a table. */
export interface StagingErrorReason {
  code: string;
  field: string | null;
  message: string;
  count: number;
  /** Its first row. */
  row_id: bigint;
}

export interface StagingDuplicateGroup {
  match_key: string;
  count: number;
  first_row: number;
  last_row: number;
}

export interface StagingLiveRun {
  public_id: string;
  number: number;
  created_at: Date;
  rows: number;
}

/** A record found by the relation resolver. */
export interface ImportLookupHit {
  id: number;
  label: string;
  inactive: boolean;
  /** Current values of the columns a reactivation would change. */
  before: Record<string, unknown>;
}

/**
 * How a target (or lookup entity) is found in the store by one key field.
 * `reactivate` = what an `update` writes to bring an inactive record back
 * (§9.4); absent = an inactive record never matches (products, H23).
 */
export interface ImportLookupSpec {
  entity: string;
  /** Staging field that holds the key (`sku`, `code`, `document_number`). */
  key_field: string;
  table: string;
  key_column: string;
  label_column: string;
  /**
   * `accounting_entity`: the store's fiscal accounting entity (the PUC is
   * scoped by `accounting_entity_id`; with fiscal scope STORE two stores of
   * one organization each have their own `110505`).
   */
  tenant: 'store' | 'organization' | 'organization_shared_store' | 'accounting_entity';
  /** SQL predicate (alias `t`) that marks a record inactive. */
  inactive_sql: string;
  /** Columns read as `before` (alias `t`). */
  state_columns: readonly string[];
  /** Extra predicate (alias `t`), e.g. the customer role. */
  extra_sql?: string;
  /**
   * What the load writes to bring the record back. It travels in the row's
   * data under `IMPORT_REACTIVATE_DATA_KEY`, never mixed with FieldSpec
   * fields (customers' `state` is «Departamento»).
   */
  reactivate?: Record<string, unknown>;
  /**
   * Other fields a manual relation may point to (§7.6), with their column:
   * `relations[].matched_count` looks the store up by them too (a relation
   * to `suppliers.name` finds «Andina» when it already exists).
   */
  alt_keys?: Readonly<Record<string, string>>;
}

/** The lookup of `spec` by `field` (its key or an `alt_keys` field); `null` when the store cannot be searched by it. */
export function importLookupBy(spec: ImportLookupSpec, field: string): ImportLookupSpec | null {
  if (field === spec.key_field) return spec;
  const column = spec.alt_keys?.[field];
  return column ? { ...spec, key_field: field, key_column: column } : null;
}

/** Closed lookup table (identifiers below are code, never input). */
export const IMPORT_LOOKUPS: Readonly<Record<string, ImportLookupSpec>> = {
  products: {
    entity: 'products',
    key_field: 'sku',
    table: 'products',
    key_column: 'sku',
    label_column: 'name',
    tenant: 'store',
    inactive_sql: `t.state::text = 'archived'`,
    state_columns: ['state'],
    alt_keys: { name: 'name' },
  },
  chart_of_accounts: {
    entity: 'chart_of_accounts',
    key_field: 'code',
    table: 'chart_of_accounts',
    key_column: 'code',
    label_column: 'name',
    tenant: 'accounting_entity',
    inactive_sql: `t.is_active = false`,
    state_columns: ['is_active'],
    reactivate: { is_active: true },
    alt_keys: { name: 'name' },
  },
  suppliers: {
    entity: 'suppliers',
    key_field: 'code',
    table: 'suppliers',
    key_column: 'code',
    label_column: 'name',
    tenant: 'organization_shared_store',
    inactive_sql: `t.state::text IN ('archived', 'inactive')`,
    state_columns: ['state'],
    reactivate: { state: 'active' },
    alt_keys: { name: 'name' },
  },
  customers: {
    entity: 'customers',
    key_field: 'document_number',
    table: 'users',
    key_column: 'document_number',
    label_column: 'first_name',
    tenant: 'organization',
    inactive_sql: `t.state::text IN ('archived', 'inactive')`,
    state_columns: ['state'],
    extra_sql: `EXISTS (SELECT 1 FROM user_roles ur JOIN roles ro ON ro.id = ur.role_id WHERE ur.user_id = t.id AND ro.name = 'customer')`,
    reactivate: { state: 'active' },
  },
};

/**
 * Reserved key of a staging row's `data` with the reactivation patch of
 * `ImportLookupSpec.reactivate` (§9.4). Target adapters read it on `update`;
 * no FieldSpec field starts with `__`.
 */
export const IMPORT_REACTIVATE_DATA_KEY = '__reactivate';

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
function ident(name: string): Prisma.Sql {
  if (!IDENT.test(name)) throw new Error(`Invalid lookup identifier ${name}`);
  return Prisma.raw(`"${name}"`);
}

const storeScope = (t: StagingTenant) => ({ store_id: t.store_id });

/** Rows of a table by state (`tableCounts`). */
export interface StagingRowCount {
  table_id: bigint;
  action: string;
  status: string;
  excluded: boolean;
  matched_by?: string | null;
  /** What the person does with the record it repeats (§18.4.3). */
  existing_choice?: string | null;
  n: number;
}

@Injectable()
export class ImportStagingRepository {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope?: FiscalScopeService,
  ) {}

  private get client() {
    return this.prisma as unknown as {
      $queryRaw<T>(q: Prisma.Sql): Promise<T>;
      $executeRaw(q: Prisma.Sql): Promise<number>;
    };
  }

  /** Adjustments «Excluir ajustes y seguir» would leave out of a load that waits for approvals at `waiting`. */
  async pendingAdjustments(run: { id: number; store_id: number }, waiting: string): Promise<number> {
    const tables = await importPendingAdjustments(this.client, run, waiting);
    return tables.reduce((sum, t) => sum + t.rows, 0);
  }

  /**
   * `import_tables` upsert by `(run_id, source_id, table_key)` (§4.3): a
   * retried analysis finds the same table. Only while the run is in one of
   * `statuses` (the write is conditioned in the same statement, §13.3);
   * `null` when the run left them (e.g. cancelled).
   */
  async ensureTable(
    tenant: StagingTenant,
    runId: number,
    table: {
      source_id: number;
      table_key: string;
      locator: string | null;
      layout: 'grid' | 'raw' | null;
      is_manual?: boolean;
      target_key?: string | null;
      movement?: string | null;
      column_map?: unknown[];
    },
    statuses: readonly string[],
  ): Promise<bigint | null> {
    const rows = await importScopedQueryRaw<{ id: bigint }[]>(
      this.client,
      importScopedSql`
      INSERT INTO import_tables (run_id, store_id, organization_id, source_id, table_key, locator,
                                 layout, is_manual, target_key, movement, column_map, status, created_at, updated_at)
      SELECT ${runId}, ${tenant.store_id}, ${tenant.organization_id}, ${table.source_id}, ${table.table_key},
             ${table.locator}, ${table.layout}, ${table.is_manual ?? false}, ${table.target_key ?? null},
             ${table.movement ?? null}, ${JSON.stringify(table.column_map ?? [])}::jsonb, 'pending', now(), now()
      WHERE EXISTS (SELECT 1 FROM import_runs r
                    WHERE r.id = ${runId} AND ${tenantSql(storeScope(tenant), 'r')}
                      AND r.status = ANY(${[...statuses]}::text[]))
      ON CONFLICT (run_id, source_id, table_key) DO UPDATE SET updated_at = now()
      RETURNING id`,
    );
    return rows[0]?.id ?? null;
  }

  /**
   * One chunk (≤ 1.000 rows) into staging: `INSERT … SELECT … WHERE EXISTS
   * (run in status) ON CONFLICT (table_id, row_number) DO NOTHING` (§4.3).
   * A retried job writes nothing twice; a cancelled run gets nothing.
   */
  async insertChunk(
    tenant: StagingTenant,
    runId: number,
    tableId: bigint,
    rows: StagingInsertRow[],
    statuses: readonly string[],
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const payload = JSON.stringify(
      rows.map((r) => ({
        row_ref: r.row_ref,
        row_number: r.row_number,
        group_key: r.group_key,
        raw: r.raw,
        data: r.data ?? {},
        conf: r.extraction_confidence ?? null,
      })),
    );
    return importScopedExecuteRaw(
      this.client,
      importScopedSql`
      INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number,
                                       group_key, data, raw, action, status, errors, extraction_confidence,
                                       created_at, updated_at)
      SELECT ${runId}, ${tenant.store_id}, ${tenant.organization_id}, ${tableId}, v.row_ref, v.row_number,
             v.group_key, v.data, v.raw, 'create', 'valid', '[]'::jsonb, v.conf, now(), now()
      FROM jsonb_to_recordset(${payload}::jsonb)
           AS v(row_ref text, row_number int, group_key text, data jsonb, raw jsonb, conf numeric)
      WHERE EXISTS (SELECT 1 FROM import_runs r
                    WHERE r.id = ${runId} AND ${tenantSql(storeScope(tenant), 'r')}
                      AND r.status = ANY(${[...statuses]}::text[]))
      ON CONFLICT (table_id, row_number) DO NOTHING`,
    );
  }

  /** Last row written of a table (0 when none): where a retried extractor resumes. */
  async maxRowNumber(tenant: StagingTenant, runId: number, tableId: bigint): Promise<number> {
    const rows = await importScopedQueryRaw<{ max: number | null }[]>(
      this.client,
      importScopedSql`
      SELECT max(row_number)::int AS max FROM import_staging_rows
      WHERE ${tenantSql(storeScope(tenant))} AND run_id = ${runId} AND table_id = ${tableId}`,
    );
    return rows[0]?.max ?? 0;
  }

  /**
   * Writes many row updates in one statement (pages of ≤ 500), found by their
   * key alone. While a big file is analysed Postgres still has the statistics
   * of a small table: it takes the run for one row and reads all of it again
   * for every page. `run_id + 0` keeps the indexes of the run out of the
   * search (the condition is only checked), so each row of the page is found
   * by its key. Not with `s.id = ANY(…)` as well: with it Postgres reads the
   * rows first and goes over the whole page again for each one (500 × 500).
   */
  async updateRows(tenant: StagingTenant, runId: number, updates: StagingRowUpdate[]): Promise<number> {
    if (updates.length === 0) return 0;
    const payload = JSON.stringify(
      updates.map((u) => ({
        id: u.id.toString(),
        data: u.data ?? null,
        raw: u.raw ?? null,
        set_match_key: u.match_key !== undefined,
        match_key: u.match_key ?? null,
        action: u.action ?? null,
        status: u.status ?? null,
        set_existing: u.existing_id !== undefined,
        existing_id: u.existing_id ?? null,
        set_matched: u.matched_by !== undefined,
        matched_by: u.matched_by ?? null,
        existing_choice: u.existing_choice ?? null,
        errors: u.errors ?? null,
        excluded: u.excluded ?? null,
        set_confidence: u.extraction_confidence !== undefined,
        confidence: u.extraction_confidence ?? null,
      })),
    );
    return importScopedExecuteRaw(
      this.client,
      importScopedSql`
      UPDATE import_staging_rows AS s SET
        data = COALESCE(v.data, s.data),
        raw = COALESCE(v.raw, s.raw),
        match_key = CASE WHEN v.set_match_key THEN v.match_key ELSE s.match_key END,
        action = COALESCE(v.action, s.action),
        status = COALESCE(v.status, s.status),
        existing_id = CASE WHEN v.set_existing THEN v.existing_id ELSE s.existing_id END,
        matched_by = CASE WHEN v.set_matched THEN v.matched_by ELSE s.matched_by END,
        existing_choice = COALESCE(v.existing_choice, s.existing_choice),
        errors = COALESCE(v.errors, s.errors),
        excluded = COALESCE(v.excluded, s.excluded),
        extraction_confidence = CASE WHEN v.set_confidence THEN v.confidence ELSE s.extraction_confidence END,
        updated_at = now()
      FROM jsonb_to_recordset(${payload}::jsonb)
           AS v(id bigint, data jsonb, raw jsonb, set_match_key boolean, match_key text, action text,
                status text, set_existing boolean, existing_id int, set_matched boolean, matched_by text, existing_choice text, errors jsonb, excluded boolean,
                set_confidence boolean, confidence numeric)
      WHERE s.id = v.id AND s.run_id + 0 = ${runId}::int AND ${tenantSql(storeScope(tenant), 's')}`,
    );
  }

  /**
   * In-file duplicates by `match_key` (§3.1 etapa 5) with `GROUP BY`; only
   * the given keys when `keys` is set (an edit revalidates its siblings).
   */
  async duplicateGroups(
    tenant: StagingTenant,
    runId: number,
    tableId: bigint,
    keys?: string[],
  ): Promise<StagingDuplicateGroup[]> {
    const filter = keys
      ? Prisma.sql`AND match_key = ANY(${keys}::text[])`
      : Prisma.empty;
    if (keys && keys.length === 0) return [];
    const rows = await importScopedQueryRaw<
      { match_key: string; n: number; first_row: number; last_row: number }[]
    >(
      this.client,
      importScopedSql`
      SELECT match_key, count(*)::int AS n, min(row_number)::int AS first_row, max(row_number)::int AS last_row
      FROM import_staging_rows
      WHERE ${tenantSql(storeScope(tenant))} AND run_id = ${runId} AND table_id = ${tableId}
        AND excluded = false AND match_key IS NOT NULL ${filter}
      GROUP BY match_key HAVING count(*) > 1`,
    );
    return rows.map((r) => ({
      match_key: r.match_key,
      count: Number(r.n),
      first_row: Number(r.first_row),
      last_row: Number(r.last_row),
    }));
  }

  /** Different figures with a separator the file wrote in a cell of the rows of a table, and how each one was read. `without`: rows that are not data. */
  async figuresOf(tenant: StagingTenant, runId: number, tableId: bigint, cell: number, without: string[]): Promise<{ text: string; value: string }[]> {
    const value = Prisma.sql`raw->'cells'->>${cell}::int`;
    const text = Prisma.sql`coalesce(raw->'file'->>${String(cell)}::text, ${value})`;
    return importScopedQueryRaw<{ text: string; value: string }[]>(
      this.client,
      importScopedSql`
      SELECT DISTINCT ${text} AS text, coalesce(${value}, '') AS value
      FROM import_staging_rows
      WHERE ${tenantSql(storeScope(tenant))} AND run_id = ${runId} AND table_id = ${tableId}
        AND row_ref <> ALL(${without}::text[]) AND ${text} ~ '[.,]'`,
    );
  }

  /**
   * Rows of a table with one of `keys`, by key and in the order of the file,
   * without the ones of `without`. As two arrays: a table may repeat more keys
   * than the parameters a query takes.
   */
  async rowIdsByKeys(tenant: StagingTenant, runId: number, tableId: bigint, keys: string[], without: bigint[]): Promise<bigint[]> {
    if (keys.length === 0) return [];
    const rows = await importScopedQueryRaw<{ id: bigint | number }[]>(
      this.client,
      importScopedSql`
      SELECT s.id FROM import_staging_rows s
      WHERE ${tenantSql(storeScope(tenant), 's')} AND s.run_id = ${runId} AND s.table_id = ${tableId} AND s.excluded = false
        AND s.match_key = ANY(${keys}::text[])
        AND s.id <> ALL(${without.map(String)}::bigint[])
      ORDER BY s.match_key, s.row_number`,
    );
    return rows.map((row) => BigInt(row.id));
  }

  /**
   * Rows that load with something written in one of the `cells` of the file,
   * or, by the person or in the text of the file, in one of the columns
   * `refs`; after the id `after`.
   */
  async rowsWithCells(
    tenant: StagingTenant,
    runId: number,
    tableId: bigint,
    { cells, refs }: { cells: number[]; refs: string[] },
    after: bigint | null,
    limit: number,
  ): Promise<{ id: bigint; row_ref: string; raw: unknown }[]> {
    const rows = await importScopedQueryRaw<{ id: bigint | number; row_ref: string; raw: unknown }[]>(
      this.client,
      importScopedSql`
      SELECT s.id, s.row_ref, s.raw FROM import_staging_rows s
      WHERE ${tenantSql(storeScope(tenant), 's')} AND s.run_id = ${runId} AND s.table_id = ${tableId} AND s.excluded = false
        AND s.id > ${after ?? BigInt(0)}
        AND (EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(s.raw) = 'array' THEN s.raw WHEN jsonb_typeof(s.raw -> 'cells') = 'array' THEN s.raw -> 'cells' ELSE '[]'::jsonb END
          ) WITH ORDINALITY AS c(value, n)
          WHERE c.n - 1 = ANY(${cells}::int[]) AND c.value <> ''
        ) OR EXISTS (
          SELECT 1 FROM (VALUES (s.raw -> 'edits'), (s.raw -> 'file')) AS o(texts)
          CROSS JOIN LATERAL jsonb_each_text(CASE WHEN jsonb_typeof(o.texts) = 'object' THEN o.texts ELSE '{}'::jsonb END) AS e
          WHERE e.key = ANY(${refs}::text[]) AND e.value <> ''
        ))
      ORDER BY s.id LIMIT ${limit}`,
    );
    return rows.map((row) => ({ ...row, id: BigInt(row.id) }));
  }

  /**
   * Why the rows of a table do not load, in the whole table: each reason with
   * its data and how many rows it has. A reason of `apart` is told by its
   * message too. The message and the row are the ones of its first row.
   * `total`: every reason, also the ones past `limit`.
   */
  async errorReasons(tenant: StagingTenant, runId: number, tableId: bigint, apart: readonly string[], limit: number): Promise<{ reasons: StagingErrorReason[]; total: number }> {
    const rows = await importScopedQueryRaw<{ code: string; field: string | null; message: string | null; n: number; row_id: bigint | number; total: number }[]>(
      this.client,
      importScopedSql`
      SELECT code, field, count(DISTINCT id)::int AS n, (array_agg(message ORDER BY row_number))[1] AS message, (array_agg(id ORDER BY row_number))[1] AS row_id, count(*) OVER ()::int AS total
      FROM (
        SELECT s.id, s.row_number, e ->> 'code' AS code, nullif(e ->> 'field', '') AS field, e ->> 'message' AS message
        FROM import_staging_rows s
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.errors) = 'array' THEN s.errors ELSE '[]'::jsonb END) e
        WHERE ${tenantSql(storeScope(tenant), 's')} AND s.run_id = ${runId} AND s.table_id = ${tableId}
          AND s.excluded = false AND s.action = 'error' AND e ->> 'severity' = 'error'
      ) reasons
      GROUP BY code, field, CASE WHEN code = ANY(${[...apart]}::text[]) THEN message END
      ORDER BY n DESC, min(row_number)
      LIMIT ${limit}`,
    );
    const reasons = rows.map((r) => ({ code: r.code, field: r.field, message: r.message ?? '', count: Number(r.n), row_id: BigInt(r.row_id) }));
    return { reasons, total: Number(rows[0]?.total ?? 0) };
  }

  /** The rows {@link errorReasons} counts for one reason; `field: null` is a reason of the whole row. */
  async rowsWithReason(tenant: StagingTenant, runId: number, tableId: bigint, reason: { code: string; field: string | null; message?: string }): Promise<bigint[]> {
    const message = reason.message === undefined ? Prisma.empty : Prisma.sql`AND e ->> 'message' = ${reason.message}`;
    const rows = await importScopedQueryRaw<{ id: bigint | number }[]>(
      this.client,
      importScopedSql`
      SELECT s.id FROM import_staging_rows s
      WHERE ${tenantSql(storeScope(tenant), 's')} AND s.run_id = ${runId} AND s.table_id = ${tableId}
        AND s.excluded = false AND s.action = 'error'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.errors) = 'array' THEN s.errors ELSE '[]'::jsonb END) e
          WHERE e ->> 'severity' = 'error' AND e ->> 'code' = ${reason.code}
            AND nullif(e ->> 'field', '') IS NOT DISTINCT FROM ${reason.field}::text ${message})
      ORDER BY s.id`,
    );
    return rows.map((row) => BigInt(row.id));
  }

  /** Rows of those tables whose issues carry one of `codes`. */
  async rowsWithIssue(tenant: StagingTenant, runId: number, tableIds: readonly string[], codes: readonly string[]): Promise<bigint[]> {
    const rows = await importScopedQueryRaw<{ id: bigint | number }[]>(
      this.client,
      importScopedSql`
      SELECT s.id FROM import_staging_rows s
      WHERE ${tenantSql(storeScope(tenant), 's')} AND s.run_id = ${runId} AND s.table_id::text = ANY(${[...tableIds]}::text[])
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.errors) = 'array' THEN s.errors ELSE '[]'::jsonb END) e
          WHERE e ->> 'code' = ANY(${[...codes]}::text[]))`,
    );
    return rows.map((row) => BigInt(row.id));
  }

  /**
   * Staging rows of the store's live runs (§4.3), other than `excludeRunId`:
   * only `analyzing`, `needs_input`, `ready`, `queued` and `applying` count.
   */
  async liveStagingRuns(tenant: StagingTenant, excludeRunId: number): Promise<StagingLiveRun[]> {
    const statuses = [...IMPORT_RUN_LIVE_STAGING_STATUSES] as ImportRunStatus[];
    const rows = await importScopedQueryRaw<
      { public_id: string; number: number; created_at: Date; rows: number }[]
    >(
      this.client,
      importScopedSql`
      SELECT r.public_id::text AS public_id, r.number, r.created_at, count(s.id)::int AS rows
      FROM import_runs r
      JOIN import_staging_rows s ON s.run_id = r.id AND s.store_id = r.store_id
      WHERE ${tenantSql(storeScope(tenant), 'r')} AND r.status = ANY(${statuses}::text[])
        AND r.id <> ${excludeRunId}
      GROUP BY r.id, r.public_id, r.number, r.created_at
      ORDER BY r.created_at`,
    );
    return rows.map((r) => ({ ...r, number: Number(r.number), rows: Number(r.rows) }));
  }

  /** Widest extracted row of a table (raw cells, before any layout op). */
  async maxWidth(tenant: StagingTenant, runId: number, tableId: bigint): Promise<number> {
    const rows = await importScopedQueryRaw<{ w: number | null }[]>(
      this.client,
      importScopedSql`
      SELECT max(jsonb_array_length(raw -> 'cells'))::int AS w FROM import_staging_rows
      WHERE ${tenantSql(storeScope(tenant))} AND run_id = ${runId} AND table_id = ${tableId}
        AND jsonb_typeof(raw -> 'cells') = 'array'`,
    );
    return Number(rows[0]?.w ?? 0);
  }

  /**
   * Rows of a run that would load (row cap after the AI read, §12.1): not
   * excluded and in a table that is not ignored (`skipped`, `deferred`,
   * `unsupported`) — the same rows `can_confirm` holds to the cap.
   */
  async countRunRows(tenant: StagingTenant, runId: number): Promise<number> {
    const ignored = [...STAGING_IGNORED_TABLE_STATUSES];
    const rows = await importScopedQueryRaw<{ n: number }[]>(
      this.client,
      importScopedSql`
      SELECT count(*)::int AS n FROM import_staging_rows s
      JOIN import_tables t ON t.id = s.table_id AND t.run_id = s.run_id
      WHERE ${tenantSql(storeScope(tenant), 's')} AND s.run_id = ${runId}
        AND s.excluded = false AND NOT (t.status = ANY(${ignored}::text[]))`,
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** `row_ledger.received` of the tables nobody loads, without bringing a ledger that may weigh several MB. */
  async receivedRows(tenant: StagingTenant, runId: number): Promise<Map<string, number>> {
    const ignored = [...STAGING_IGNORED_TABLE_STATUSES];
    const rows = await importScopedQueryRaw<{ id: string; received: number }[]>(
      this.client,
      importScopedSql`
      SELECT id::text AS id, (row_ledger ->> 'received')::int AS received FROM import_tables
      WHERE ${tenantSql(storeScope(tenant))} AND run_id = ${runId}
        AND status = ANY(${ignored}::text[]) AND row_ledger ->> 'received' IS NOT NULL`,
    );
    return new Map(rows.map((r) => [r.id, Number(r.received)]));
  }

  /**
   * Row counters of every table of a run in one `GROUP BY` (view counts).
   * `ahead`: only of the rows a stopped load still has to write, the ones after
   * the cursor of their table whose group did not start before it.
   */
  async tableCounts(
    tenant: StagingTenant,
    runId: number,
    { ahead = false } = {},
  ): Promise<StagingRowCount[]> {
    const scope = storeScope(tenant);
    const cursors = Prisma.sql`SELECT t.id, (t.apply_cursor ->> 'last_row_id')::bigint AS last FROM import_tables t
      WHERE ${tenantSql(scope, 't')} AND t.run_id = ${runId} AND t.apply_cursor ->> 'last_row_id' IS NOT NULL`;
    const left = ahead
      ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM (${cursors}) c WHERE c.id = s.table_id AND s.id <= c.last)
        AND (s.group_key IS NULL OR (s.table_id, s.group_key) NOT IN (
          SELECT p.table_id, p.group_key FROM import_staging_rows p JOIN (${cursors}) c ON c.id = p.table_id
          WHERE ${tenantSql(scope, 'p')} AND p.run_id = ${runId} AND p.id <= c.last AND p.group_key IS NOT NULL))`
      : Prisma.empty;
    const rows = await importScopedQueryRaw<
      StagingRowCount[]
    >(
      this.client,
      importScopedSql`
      SELECT s.table_id, s.action, s.status, s.excluded, s.matched_by, s.existing_choice, count(*)::int AS n FROM import_staging_rows s
      WHERE ${tenantSql(scope, 's')} AND s.run_id = ${runId} ${left}
      GROUP BY s.table_id, s.action, s.status, s.excluded, s.matched_by, s.existing_choice`,
    );
    return rows.map((r) => ({ ...r, table_id: BigInt(r.table_id), n: Number(r.n) }));
  }

  /** Values of a field in the rows of a table that create a record, with how many rows have each. */
  async createdValues(
    tenant: StagingTenant,
    runId: number,
    tableId: bigint,
    field: string,
  ): Promise<{ value: string; n: number }[]> {
    return importScopedQueryRaw<{ value: string; n: number }[]>(
      this.client,
      importScopedSql`
      SELECT s.data ->> ${field}::text AS value, count(*)::int AS n FROM import_staging_rows s
      WHERE ${tenantSql(storeScope(tenant), 's')} AND s.run_id = ${runId} AND s.table_id = ${tableId}
        AND s.excluded = false AND s.action = 'create' AND s.data ->> ${field}::text IS NOT NULL
      GROUP BY 1`,
    );
  }

  /**
   * Categories and brands of Productos the load will create, as their cells
   * bring them: the rows that announce it ({@link IMPORT_NEW_REFERENCE}) and
   * the repeated ones the person chose to change in that field.
   */
  async newReferenceCells(
    tenant: StagingTenant,
    runId: number,
    tableIds: bigint[],
  ): Promise<{ kind: 'categories' | 'brands'; value: string }[]> {
    if (tableIds.length === 0) return [];
    return importScopedQueryRaw<{ kind: 'categories' | 'brands'; value: string }[]>(
      this.client,
      importScopedSql`
      SELECT DISTINCT f.kind, btrim(s.data ->> f.field) AS value
      FROM import_staging_rows s
      CROSS JOIN (VALUES ('categories', 'category_names'), ('brands', 'brand_name')) AS f(kind, field)
      WHERE ${tenantSql(storeScope(tenant), 's')} AND s.run_id = ${runId} AND s.table_id = ANY(${tableIds}::bigint[])
        AND s.excluded = false AND s.action IN ('create', 'update') AND s.status IN ('valid', 'warning')
        AND coalesce(btrim(s.data ->> f.field), '') <> ''
        AND CASE WHEN s.action = 'update' AND s.matched_by IS NOT NULL
          THEN coalesce(s.raw #> '{shown,changes}', '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('field', f.field))
          ELSE s.errors @> jsonb_build_array(jsonb_build_object('code', ${IMPORT_NEW_REFERENCE}::text, 'field', f.field)) END`,
    );
  }

  /** Which category slugs and brand names (lowercase) the store already has, in any state. */
  async catalogReferences(
    tenant: StagingTenant,
    keys: { slugs: string[]; brands: string[] },
  ): Promise<{ slugs: Set<string>; brands: Set<string> }> {
    const [slugs, brands] = await Promise.all([
      keys.slugs.length === 0
        ? []
        : importScopedQueryRaw<{ k: string }[]>(
            this.client,
            importScopedSql`SELECT c.slug AS k FROM categories c
              WHERE ${tenantSql(storeScope(tenant), 'c')} AND c.slug = ANY(${keys.slugs}::text[])`,
          ),
      keys.brands.length === 0
        ? []
        : importScopedQueryRaw<{ k: string }[]>(
            this.client,
            importScopedSql`SELECT lower(b.name) AS k FROM brands b
              WHERE ${tenantSql(storeScope(tenant), 'b')} AND lower(b.name) = ANY(${keys.brands}::text[])`,
          ),
    ]);
    return { slugs: new Set(slugs.map(({ k }) => k)), brands: new Set(brands.map(({ k }) => k)) };
  }

  /** Distinct non-empty values of a field in a table (relation counts). */
  async distinctValues(
    tenant: StagingTenant,
    runId: number,
    tableId: bigint,
    field: string,
    limit: number,
  ): Promise<string[]> {
    const rows = await importScopedQueryRaw<{ v: string }[]>(
      this.client,
      importScopedSql`
      SELECT DISTINCT lower(btrim(data ->> ${field}::text)) AS v FROM import_staging_rows
      WHERE ${tenantSql(storeScope(tenant))} AND run_id = ${runId} AND table_id = ${tableId}
        AND excluded = false AND coalesce(btrim(data ->> ${field}::text), '') <> ''
      LIMIT ${limit}`,
    );
    return rows.map((r) => r.v);
  }

  /** Which of `values` appear in `field` of other tables of the same run. */
  async valuesInTables(
    tenant: StagingTenant,
    runId: number,
    tableIds: bigint[],
    field: string,
    values: string[],
  ): Promise<Set<string>> {
    if (tableIds.length === 0 || values.length === 0) return new Set();
    const rows = await importScopedQueryRaw<{ v: string }[]>(
      this.client,
      importScopedSql`
      SELECT DISTINCT lower(btrim(data ->> ${field}::text)) AS v FROM import_staging_rows
      WHERE ${tenantSql(storeScope(tenant))} AND run_id = ${runId}
        AND table_id = ANY(${tableIds}::bigint[]) AND excluded = false
        AND lower(btrim(data ->> ${field}::text)) = ANY(${values}::text[])`,
    );
    return new Set(rows.map((r) => r.v));
  }

  /**
   * Relation resolver (§3.1 etapa 5): one `WHERE key = ANY($1)` per batch,
   * never a query per row, with the tenant explicit. Keys are compared
   * trimmed and case-insensitive.
   */
  async lookup(spec: ImportLookupSpec, tenant: StagingTenant, keys: string[]): Promise<Map<string, ImportLookupHit>> {
    const out = new Map<string, ImportLookupHit>();
    if (keys.length === 0) return out;
    let entityPredicate: Prisma.Sql = Prisma.empty;
    if (spec.tenant === 'accounting_entity') {
      const entityId = await this.accountingEntityOf(tenant);
      // No fiscal entity yet = no chart of accounts of this store to match.
      if (entityId === null) return out;
      entityPredicate = Prisma.sql`AND t.accounting_entity_id = ${entityId}`;
    }
    const tenantPredicate =
      spec.tenant === 'store'
        ? tenantSql({ store_id: tenant.store_id }, 't')
        : tenantSql({ organization_id: tenant.organization_id }, 't');
    const shared =
      spec.tenant === 'organization_shared_store'
        ? Prisma.sql`AND (t.store_id IS NULL OR t.store_id = ${tenant.store_id})`
        : Prisma.empty;
    const extra = spec.extra_sql ? Prisma.sql`AND ${Prisma.raw(spec.extra_sql)}` : Prisma.empty;
    const state = Prisma.join(
      spec.state_columns.map((c) => Prisma.sql`'${Prisma.raw(c)}', t.${ident(c)}`),
      ', ',
    );
    const rows = await importScopedQueryRaw<
      { id: number; k: string; label: string | null; inactive: boolean; before: Record<string, unknown> }[]
    >(
      this.client,
      importScopedSql`
      SELECT t.id, lower(btrim(t.${ident(spec.key_column)}::text)) AS k,
             t.${ident(spec.label_column)}::text AS label,
             (${Prisma.raw(spec.inactive_sql)}) AS inactive,
             jsonb_build_object(${state}) AS before
      FROM ${ident(spec.table)} t
      WHERE ${tenantPredicate} ${entityPredicate} ${shared} ${extra}
        AND lower(btrim(t.${ident(spec.key_column)}::text)) = ANY(${keys}::text[])
      ORDER BY t.id`,
    );
    for (const row of rows) {
      const current = out.get(row.k);
      // An active record wins over an inactive one with the same key.
      if (current && !current.inactive) continue;
      out.set(row.k, {
        id: Number(row.id),
        label: row.label ?? '',
        inactive: !!row.inactive,
        before: row.before ?? {},
      });
    }
    return out;
  }

  /**
   * The store's fiscal accounting entity (read-only, never creates it):
   * the scope of the chart of accounts (`FiscalScopeService`).
   */
  async accountingEntityOf(tenant: StagingTenant): Promise<number | null> {
    if (!this.fiscalScope) return null;
    return this.fiscalScope.findFiscalAccountingEntityId({
      organization_id: tenant.organization_id,
      store_id: tenant.store_id,
    });
  }

  /**
   * Records an importer undo deactivated (§9.4): an item with `action =
   * 'created'` and `revert_status = 'reverted'`. Records shared by the
   * organization (accounts, customers, suppliers) may have been created and
   * undone from another store of it, so their items are searched by
   * organization (the entity id is already the tenant's record).
   */
  async revertedCreations(
    tenant: StagingTenant,
    entity: string,
    ids: number[],
    scope: ImportLookupSpec['tenant'] = 'store',
  ): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const where =
      scope === 'store'
        ? tenantSql(storeScope(tenant))
        : tenantSql({ organization_id: tenant.organization_id });
    const rows = await importScopedQueryRaw<{ entity_id: number }[]>(
      this.client,
      importScopedSql`
      SELECT DISTINCT entity_id FROM import_run_items
      WHERE ${where} AND entity = ${entity}
        AND entity_id = ANY(${ids}::int[]) AND action = 'created' AND revert_status = 'reverted'`,
    );
    return new Set(rows.map((r) => Number(r.entity_id)));
  }
}
