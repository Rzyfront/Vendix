import { createHash } from 'crypto';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { BulkUploadType } from '../../bulk-uploads/bulk-upload-log.types';
import type {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportDryRunContext,
  BulkImportEntity,
  BulkImportEntityHandler,
  BulkImportHandlerDryRunOutput,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import type {
  ApplyCtx,
  ImportTargetHandler as ImportTargetHandlerV2,
  ImportValidateScope,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import type {
  FieldSpec,
  FieldSpecType,
  ImportLookupEntity,
  ImportProvisioningReceipt,
  ImportRowIssue,
  ImportRowValidation,
  ImportRunEffect,
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
  ImportTargetKey,
  LaterActivity,
  MovementKind,
  RelationSpec,
  RevertBlockReason,
  RevertOutcome as RevertOutcomeV2,
} from '../contracts/imports-contract';
import { tenantWhere, type ImportTenantScope } from '../common/import-tenant-sql';
import { idsByText, MANY_VALUES, requestReadScope, type ExistingRawClient } from '../match/import-existing.reader';

/** A row elsewhere that makes a created record "already used" (§9.2). */
export interface ImportTargetDependent {
  /** Store-scoped Prisma model holding the references (e.g. `sales_order_items`). */
  model: string;
  /** Column of `model` that points to the target record (e.g. `product_id`). */
  foreignKey: string;
  /** Spanish noun for the history screen («ventas», «órdenes de compra»). */
  label: string;
}

/**
 * What a concrete adapter declares about its target. Everything the gateway
 * needs beyond the legacy writer lives here, so the writer stays untouched
 * (§9.1 regla 1).
 */
export interface BulkImportTargetAdapterConfig {
  key: ImportTargetKey;
  movements: readonly MovementKind[];
  fields: readonly FieldSpec[];
  relations?: readonly RelationSpec[];
  dependsOn?: readonly ImportTargetKey[];
  matchKeys?: readonly (readonly string[])[];
  /**
   * Fields of `matchKeys` that may be empty: an empty one counts as an empty
   * part of the key instead of voiding it (e.g. the optional variant of a
   * recipe line). Default: every part is mandatory.
   */
  optionalMatchFields?: readonly string[];
  /**
   * Entity of the wrapped legacy writer when the target reuses another
   * target's writer (e.g. `service_stations` runs on the `services` writer).
   * Default: `key`.
   */
  writerEntity?: BulkImportEntity;
  /** Store-scoped Prisma model of the target records (e.g. `products`). */
  model: string;
  /**
   * Columns of `model` the writer may change. `snapshotBefore`, the after hash
   * and `revert` never read or write any other column.
   */
  columns: readonly string[];
  /**
   * Staging field → string column of `model`, used to find existing records by
   * `matchKeys` (case-insensitive). Omit it to keep the `existing_id` the
   * analysis already set.
   */
  matchColumns?: Readonly<Record<string, string>>;
  /** Tenant column of `model` for the lookup of `matchColumns`: `store_id` unless it is of the organization. */
  matchTenant?: 'store_id' | 'organization_id';
  /**
   * Data that withdraws a created record on undo (archive or soft delete,
   * e.g. `() => ({ state: 'archived' })`). `null`: creations are not undone.
   */
  archive: (() => Record<string, unknown>) | null;
  /**
   * Rows that make a created record "already used". Required on purpose: an
   * adapter with no downstream uses must say so with `[]`.
   */
  dependents: readonly ImportTargetDependent[];
  /**
   * Extra filter of the records that count as existing when matching (e.g.
   * `{ state: { not: 'archived' } }` where uniqueness ignores archived rows).
   */
  matchWhere?: Readonly<Record<string, unknown>>;
  /** `Json` columns among `columns`: undo restores their null as SQL NULL. */
  jsonColumns?: readonly string[];
}

/** Minimal surface of a store-scoped Prisma delegate the adapter uses. */
interface ScopedModelDelegate {
  findMany(args: {
    where: Record<string, unknown>;
    select?: Record<string, boolean>;
    take?: number;
  }): Promise<Record<string, unknown>[]>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
  count(args: { where: Record<string, unknown> }): Promise<number>;
}

/** Store-scoped client or the transaction client it hands out. */
type ScopedClient = Record<string, unknown>;

/** Methods of the target model the tenant-filtered transaction client keeps. */
const TENANT_FILTERED_METHODS: ReadonlySet<string> = new Set([
  'findMany',
  'updateMany',
  'count',
]);

/** `import_run_items` row as the per-item undo of the adapters reads it. */
export interface BulkImportUndoItem {
  id?: number;
  run_id: number;
  store_id: number;
  entity: ImportTargetKey | ImportLookupEntity;
  entity_id: number;
  action: 'created' | 'updated' | 'stock_moved' | 'posted' | 'provisioned';
  /** Only for `updated`: the changed fields before the import. */
  before: Record<string, unknown> | null;
  after_hash: string | null;
  /** Only for `provisioned`. */
  receipt: ImportProvisioningReceipt | null;
  reverted_at: string | null;
}

/** Outcome of the per-item undo, before it is told in the v2 vocabulary. */
export interface BulkImportUndoOutcome {
  status: 'reverted' | 'skipped' | 'blocked' | 'failed';
  reason?: RevertBlockReason;
  /** Spanish explanation for the history screen. */
  message?: string;
  /** Compensating record created instead of deleting (stock, accounting). */
  compensation?: { entity: string; entity_id: number };
}

/** v2 undo surface (§9.3, contract of u0-03) the base adapter serves. */
type ImportTargetUndoV2 = Pick<
  ImportTargetHandlerV2,
  'refineValidations' | 'snapshotBefore' | 'captureAfter' | 'laterActivity' | 'revert'
>;

/** Tenant and identity columns: never snapshotted, hashed or restored. */
const PROTECTED_COLUMNS: ReadonlySet<string> = new Set([
  'id',
  'store_id',
  'organization_id',
]);

/**
 * Columns whose undo needs a compensating stock movement or journal entry
 * (DECISIONES Q2): the generic `updateMany` restore must never own them, so an
 * adapter that lists one in `columns` fails at boot. Stock and accounting
 * adapters undo through their own `revert` (§9.2).
 */
export const IMPORT_GENERIC_REVERT_FORBIDDEN_COLUMNS: ReadonlySet<string> =
  new Set([
    'stock_quantity',
    'quantity_on_hand',
    'quantity_available',
    'quantity_reserved',
    'cost_price',
    'unit_cost',
  ]);

/** Upper bound of sibling rows loaded to recompute in-file duplicates. */
export const IMPORT_VALIDATE_MAX_SIBLINGS = 1000;

const TYPE_LABELS: Partial<Record<FieldSpecType, string>> = {
  number: 'un número',
  money: 'un valor monetario',
  percent: 'un porcentaje',
  integer: 'un número entero',
  boolean: 'sí o no',
  date: 'una fecha válida',
  email: 'un correo válido',
  phone: 'un teléfono válido',
  document: 'un documento válido',
};

const BOOLEAN_WORDS = new Set([
  'true', 'false', 'si', 'sí', 'no', '1', '0', 'yes', 'y', 'n', 's',
  'verdadero', 'falso',
]);

/** JSON-safe, key-sorted copy: Decimal/Date via `toJSON`, BigInt as string. */
function toJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (typeof value === 'object') {
    const withJson = value as { toJSON?: () => unknown };
    if (typeof withJson.toJSON === 'function') {
      return toJsonSafe(withJson.toJSON());
    }
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((key) => [key, toJsonSafe(source[key])]),
    );
  }
  return value;
}

/**
 * Fingerprint of the imported values of one record (§9.1, §9.2): sha256 of
 * the canonical JSON of `fields` (sorted; a missing field counts as `null`).
 * Undo restores `before` only while the record still has this hash.
 */
export function computeImportAfterHash(
  record: Record<string, unknown>,
  fields: readonly string[],
): string {
  const canonical: Record<string, unknown> = {};
  for (const field of [...new Set(fields)].sort()) {
    canonical[field] = toJsonSafe(record[field]);
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === 'string' && value.trim() === '');

/** Comparable form of a key value: trimmed, lower case; `null` when empty. */
const normalizeKeyValue = (value: unknown): string | null =>
  isEmpty(value) ? null : String(value).trim().toLowerCase();

const toFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
};

function matchesType(type: FieldSpecType, value: unknown): boolean {
  switch (type) {
    case 'number':
    case 'money':
    case 'percent':
      return toFiniteNumber(value) !== null;
    case 'integer': {
      const n = toFiniteNumber(value);
      return n !== null && Number.isInteger(n);
    }
    case 'boolean':
      return (
        typeof value === 'boolean' ||
        BOOLEAN_WORDS.has(String(value).trim().toLowerCase())
      );
    case 'date':
      return value instanceof Date
        ? !Number.isNaN(value.getTime())
        : Number.isFinite(Date.parse(String(value)));
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value).trim());
    case 'phone': {
      const digits = String(value).replace(/\D/g, '').length;
      return digits >= 7 && digits <= 15;
    }
    case 'document':
      return /^[0-9A-Za-z.\-\s]{3,}$/.test(String(value).trim()) &&
        /\d/.test(String(value));
    default:
      return true;
  }
}

/**
 * Base adapter of the universal importer (T0.4, S4 · S7): turns an existing
 * `BulkImportEntityHandler` (the legacy writer) into the preview, the capture
 * and the undo of a target. The registry holds the v2 handler that wraps it
 * (`BulkImportTarget`, `PartyImportTarget`), never the adapter.
 *
 * - `dryRun` / `applyPage` are delegated untouched (§9.1 regla 1).
 * - `validateRows` revalidates an edited subset plus its siblings by
 *   `matchKeys` (§4.2), and resolves existing records against the store.
 * - `snapshotBefore` / `computeAfterHashes` read through the store-scoped
 *   Prisma client (the store filter comes from the request context, which the
 *   worker builds with `runIsolated`).
 * - `revert`: `created` → archive/soft delete unless used downstream;
 *   `updated` → restore `before` only while `after_hash` still matches (§9.2).
 *   Other actions (stock, accounting, provisioning) belong to the adapters that
 *   own them, which override `revert`.
 * - Undo v2 (§9.3, u0-01): `laterActivity(items, ctx)` and
 *   `revert(items, effects, ctx)` run inside `ctx.tx` (never a transaction of
 *   their own when it exists). The store scope is not trusted inside a
 *   transaction (its client and store depend on how it was opened), so every
 *   read and write of the target model carries an explicit `store_id`
 *   (`tenantWhere`, u0-03). Organization-level targets (u3-04) override
 *   `tenantClient` with their own predicate. `revert(item)` undoes one item in
 *   a transaction of its own.
 *
 * Concrete adapters (products, customers, …) extend this class with their
 * config and may override `validateRowData` for target-specific rules.
 */
export class BulkImportTargetAdapter
  implements Omit<BulkImportEntityHandler, 'entity'>, ImportTargetUndoV2
{
  readonly key: ImportTargetKey;
  readonly entity: ImportTargetKey;
  readonly defaultUploadType: BulkUploadType;
  readonly defaultApplyEndpoint: string;
  readonly requiredPermission: string;
  readonly movements: readonly MovementKind[];
  readonly fields: readonly FieldSpec[];
  readonly relations: readonly RelationSpec[];
  readonly dependsOn: readonly ImportTargetKey[];
  readonly matchKeys: readonly (readonly string[])[];
  /** Columns snapshotted before an update and hashed after it. */
  readonly trackedColumns: readonly string[];
  protected readonly logger: Logger;

  constructor(
    protected readonly inner: BulkImportEntityHandler,
    protected readonly prisma: StorePrismaService,
    protected readonly config: BulkImportTargetAdapterConfig,
  ) {
    if (inner.entity !== (config.writerEntity ?? config.key)) {
      throw new Error(
        `Import adapter cannot wrap the "${inner.entity}" writer as target "${config.key}"`,
      );
    }
    const forbidden = config.columns.filter((column) =>
      IMPORT_GENERIC_REVERT_FORBIDDEN_COLUMNS.has(column),
    );
    if (forbidden.length > 0) {
      throw new Error(
        `Import adapter "${config.key}" cannot track ${forbidden.join(', ')}: stock and cost need a compensating undo`,
      );
    }
    this.key = config.key;
    this.entity = config.key;
    this.defaultUploadType = inner.defaultUploadType;
    this.defaultApplyEndpoint = inner.defaultApplyEndpoint;
    this.requiredPermission = inner.requiredPermission;
    this.movements = config.movements;
    this.fields = config.fields;
    this.relations = config.relations ?? [];
    this.dependsOn = config.dependsOn ?? [];
    this.matchKeys = config.matchKeys ?? [];
    this.trackedColumns = this.allowedColumns(config.columns);
    this.logger = new Logger(`ImportTarget:${config.key}`);
  }

  // ─── Legacy writer (unchanged) ────────────────────────────────────────────

  dryRun(ctx: BulkImportDryRunContext): Promise<BulkImportHandlerDryRunOutput> {
    return this.inner.dryRun(ctx);
  }

  applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]> {
    return this.inner.applyPage(session, rows, options);
  }

  // ─── Revalidation (§4.2) ──────────────────────────────────────────────────

  async validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const subset = rows.filter((row) => row.status !== 'excluded');
    const subsetIds = new Set(subset.map((row) => row.id));
    const loaded = await this.loadSiblings(subset, scope);
    const siblings = loaded.siblings.filter((row) => !subsetIds.has(row.id));
    if (!loaded.complete) {
      this.logger.warn(
        `validateRows(${this.key}, table ${scope.table_id}): more than ${IMPORT_VALIDATE_MAX_SIBLINGS} sibling rows; siblings are not revalidated`,
      );
    }
    // A partial sibling picture could clear a real duplicate of a sibling, so
    // siblings are only returned when every row sharing their keys was read.
    const all = loaded.complete ? [...subset, ...siblings] : subset;
    const notSkipped = (row: ImportStagingRow) => row.action !== 'skip';
    const candidates = all.filter(notSkipped);

    const duplicates = this.findInFileDuplicates(
      [...subset, ...siblings, ...loaded.context].filter(notSkipped),
    );
    const existing = await this.resolveExisting(candidates);

    const validations = all.map((row): ImportRowValidation => {
      if (row.action === 'skip') {
        return {
          row_id: row.id,
          status: 'valid',
          action: 'skip',
          existing_id: row.existing_id ?? null,
          issues: [],
        };
      }
      const issues: ImportRowIssue[] = [
        ...this.validateFields(row),
        ...this.validateRowData(row, scope),
        ...(duplicates.get(row.id) ?? []),
      ];
      const existingId = existing.get(row.id) ?? null;
      if (scope.movement === 'update' && existingId === null) {
        issues.push({
          code: 'not_found_for_update',
          message: 'No existe un registro con esta clave para actualizar.',
          severity: 'error',
        });
      }
      if (scope.movement === 'create' && existingId !== null) {
        issues.push({
          code: 'exists_in_store',
          message: 'Ya existe un registro con esta clave en la tienda.',
          severity: 'warning',
        });
      }

      const hasError = issues.some((issue) => issue.severity === 'error');
      const hasWarning = issues.some((issue) => issue.severity === 'warning');
      return {
        row_id: row.id,
        status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
        action: hasError
          ? 'error'
          : existingId !== null && scope.movement !== 'create'
            ? 'update'
            : 'create',
        existing_id: existingId,
        issues,
      };
    });
    return this.refineValidations(validations, all, scope);
  }

  /**
   * Last pass over the validations, with the full data of every row they
   * cover (subset and siblings, same order). Adapters whose rows need context
   * beyond one row (e.g. product variants and their parent) override it; the
   * base returns the validations untouched (5c5054099, argument order of the
   * v2 contract).
   */
  refineValidations(
    validations: ImportRowValidation[],
    _rows: ImportStagingRow[],
    _scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    return Promise.resolve(validations);
  }

  /** Target-specific checks of one row; the base adds none. */
  protected validateRowData(
    _row: ImportStagingRow,
    _scope: ImportValidateScope,
  ): ImportRowIssue[] {
    return [];
  }

  private validateFields(row: ImportStagingRow): ImportRowIssue[] {
    const issues: ImportRowIssue[] = [];
    for (const field of this.fields) {
      const value = row.data[field.key];
      if (isEmpty(value)) {
        if (field.required) {
          issues.push({
            field: field.key,
            code: 'required',
            message: `El campo «${field.label}» es obligatorio.`,
            severity: 'error',
          });
        }
        continue;
      }
      if (field.type === 'enum' && field.enum_values?.length) {
        const normalized = String(value).trim().toLowerCase();
        if (!field.enum_values.some((v) => v.toLowerCase() === normalized)) {
          issues.push({
            field: field.key,
            code: 'invalid_enum',
            message: `«${String(value)}» no es un valor válido para «${field.label}». Valores: ${field.enum_values.join(', ')}.`,
            severity: 'error',
          });
          continue;
        }
      } else if (!matchesType(field.type, value)) {
        issues.push({
          field: field.key,
          code: 'invalid_type',
          message: `El valor de «${field.label}» no es ${TYPE_LABELS[field.type] ?? 'válido'}.`,
          severity: 'error',
        });
        continue;
      }
      if (
        field.max_length !== undefined &&
        String(value).trim().length > field.max_length
      ) {
        issues.push({
          field: field.key,
          code: 'too_long',
          message: `«${field.label}» admite máximo ${field.max_length} caracteres.`,
          severity: 'error',
        });
      }
    }
    return issues;
  }

  /** Composite key of `row` for `matchKey`, or `null` when a part is empty. */
  private keyOf(row: ImportStagingRow, matchKey: readonly string[]): string | null {
    const optional = new Set(this.config.optionalMatchFields ?? []);
    const parts = matchKey.map((field) => {
      const value = normalizeKeyValue(row.data[field]);
      return value === null && optional.has(field) ? '' : value;
    });
    if (parts.some((part) => part === null)) return null;
    // A key made only of optional, empty parts identifies nothing.
    if (parts.every((part) => part === '')) return null;
    return parts.join('\u0000');
  }

  /** Same key in two rows of the file: both rows are marked (§4.3). */
  private findInFileDuplicates(
    rows: ImportStagingRow[],
  ): Map<number, ImportRowIssue[]> {
    const result = new Map<number, ImportRowIssue[]>();
    for (const matchKey of this.matchKeys) {
      const groups = new Map<string, ImportStagingRow[]>();
      for (const row of rows) {
        const key = this.keyOf(row, matchKey);
        if (key === null) continue;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      const label = matchKey
        .map((f) => this.fields.find((spec) => spec.key === f)?.label ?? f)
        .join(' + ');
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        for (const row of group) {
          const twins = group
            .filter((other) => other.id !== row.id)
            .map((other) => other.row_ref)
            .join(', ');
          result.set(row.id, [
            ...(result.get(row.id) ?? []),
            {
              field: matchKey[0],
              code: 'duplicate_in_file',
              message: `«${label}» se repite en otra fila del archivo (${twins}).`,
              severity: 'error',
            },
          ]);
        }
      }
    }
    return result;
  }

  /**
   * Staging rows of the same run and table needed to recompute in-file
   * duplicates on both sides of the edit (§4.2):
   * - `siblings`: rows sharing an old (persisted) or new (edited) key value
   *   with the subset; their validation is returned too.
   * - `context`: rows sharing a key value with a sibling, on any match key.
   *   They are only counted, so a sibling never loses a real duplicate it has
   *   with a row the subset does not touch (e.g. same barcode, other SKU).
   * - `complete`: false when a query hit `IMPORT_VALIDATE_MAX_SIBLINGS`; the
   *   sibling picture may then be partial and siblings are not returned.
   * Keys compare trimmed and case-insensitive, like `findInFileDuplicates`.
   */
  private async loadSiblings(
    subset: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<{
    siblings: ImportStagingRow[];
    context: ImportStagingRow[];
    complete: boolean;
  }> {
    const none = { siblings: [], context: [], complete: true };
    if (subset.length === 0 || this.keyFields().length === 0) return none;

    const tableId = toTableId(scope.table_id);
    const staging = this.delegate('import_staging_rows');
    const ids = subset.map((row) => BigInt(row.id));
    // Scoped read: proves the subset belongs to this store and gives its run.
    const persisted = await staging.findMany({
      where: {
        id: { in: ids },
        table_id: tableId,
        ...(scope.run_id !== undefined ? { run_id: scope.run_id } : {}),
      },
      select: { id: true, run_id: true, store_id: true, data: true },
    });
    if (persisted.length === 0) return none;
    const { run_id: runId, store_id: storeId } = persisted[0];
    const target = { storeId, runId, tableId };

    const first = await this.findRowsSharingKeys(
      [
        ...subset.map((row) => row.data),
        ...persisted
          .filter((p) => p.run_id === runId)
          .map((p) => (p.data ?? {}) as Record<string, unknown>),
      ],
      ids,
      target,
    );
    if (first.rows.length === 0) return { ...none, complete: !first.truncated };

    const second = await this.findRowsSharingKeys(
      first.rows.map((row) => row.data),
      [...ids, ...first.rows.map((row) => BigInt(row.id))],
      target,
    );
    return {
      siblings: first.rows,
      context: second.rows,
      complete: !first.truncated && !second.truncated,
    };
  }

  private keyFields(): string[] {
    return [...new Set(this.matchKeys.flat())];
  }

  /**
   * Non-excluded staging rows of the run and table, other than `excludeIds`,
   * whose value of any match-key field equals one in `dataSets`. JSON path
   * filters are case sensitive, so the case-insensitive match runs in SQL.
   * Tenant-safe: store and run come from a scoped read, and the rows are
   * re-read through the scoped client.
   */
  private async findRowsSharingKeys(
    dataSets: Record<string, unknown>[],
    excludeIds: bigint[],
    target: { storeId: unknown; runId: unknown; tableId: bigint },
  ): Promise<{ rows: ImportStagingRow[]; truncated: boolean }> {
    const values = new Map<string, Set<string>>();
    for (const data of dataSets) {
      for (const field of this.keyFields()) {
        const value = normalizeKeyValue(data[field]);
        if (value === null) continue;
        values.set(field, (values.get(field) ?? new Set<string>()).add(value));
      }
    }
    if (values.size === 0) return { rows: [], truncated: false };

    const keyClauses = [...values].map(
      ([field, set]) =>
        Prisma.sql`lower(btrim(data ->> ${field}::text)) = ANY(${[...set]}::text[])`,
    );
    const matched = await (
      this.prisma.withoutScope() as unknown as {
        $queryRaw<T>(query: Prisma.Sql): Promise<T>;
      }
    ).$queryRaw<{ id: bigint }[]>(Prisma.sql`
      SELECT id FROM import_staging_rows
      WHERE store_id = ${Number(target.storeId)}
        AND run_id = ${Number(target.runId)}
        AND table_id = ${target.tableId}
        AND status <> 'excluded'
        AND NOT (id = ANY(${excludeIds}::bigint[]))
        AND (${Prisma.join(keyClauses, ' OR ')})
      ORDER BY row_number
      LIMIT ${IMPORT_VALIDATE_MAX_SIBLINGS + 1}`);
    const truncated = matched.length > IMPORT_VALIDATE_MAX_SIBLINGS;
    const kept = matched.slice(0, IMPORT_VALIDATE_MAX_SIBLINGS);
    if (kept.length === 0) return { rows: [], truncated };

    const found = await this.delegate('import_staging_rows').findMany({
      where: {
        id: { in: kept.map((m) => BigInt(m.id)) },
        run_id: target.runId,
        table_id: target.tableId,
      },
      select: {
        id: true,
        table_id: true,
        row_ref: true,
        row_number: true,
        data: true,
        action: true,
        status: true,
        existing_id: true,
      },
    });

    const rows = found.map((r) => ({
      id: Number(r.id),
      table_id: String(r.table_id),
      row_ref: String(r.row_ref),
      row_number: Number(r.row_number),
      data: (r.data ?? {}) as Record<string, unknown>,
      action: r.action as ImportStagingRow['action'],
      status: r.status as ImportStagingRow['status'],
      existing_id: (r.existing_id as number | null) ?? null,
      issues: [],
    }));
    return { rows, truncated };
  }

  /** Existing record per row, matched by `matchKeys` against the store. */
  private async resolveExisting(
    rows: ImportStagingRow[],
  ): Promise<Map<number, number | null>> {
    const result = new Map<number, number | null>();
    const columns = this.config.matchColumns;
    if (!columns) {
      for (const row of rows) result.set(row.id, row.existing_id ?? null);
      return result;
    }

    // Keys with an optional part are in-file keys only: an empty part has no
    // store column value to compare with.
    const optional = new Set(this.config.optionalMatchFields ?? []);
    const usableKeys = this.matchKeys.filter((key) =>
      key.every((field) => columns[field] !== undefined && !optional.has(field)),
    );
    const clauses = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      for (const key of usableKeys) {
        if (this.keyOf(row, key) === null) continue;
        const parts = key.map((field) => ({
          [columns[field]]: {
            equals: String(row.data[field]).trim(),
            mode: 'insensitive',
          },
        }));
        const clause = parts.length === 1 ? parts[0] : { AND: parts };
        clauses.set(JSON.stringify(clause), clause);
      }
    }
    if (clauses.size === 0) {
      for (const row of rows) result.set(row.id, null);
      return result;
    }

    const select: Record<string, boolean> = { id: true };
    for (const key of usableKeys) {
      for (const field of key) select[columns[field]] = true;
    }
    const keyFilter = clauses.size < MANY_VALUES ? { OR: [...clauses.values()] } : { id: { in: await this.idsOfKeys(rows, usableKeys, columns) } };
    const records = await this.delegate(this.config.model).findMany({
      where: this.config.matchWhere
        ? { AND: [{ ...this.config.matchWhere }, keyFilter] }
        : keyFilter,
      select,
    });

    for (const row of rows) {
      let match: number | null = null;
      for (const key of usableKeys) {
        const rowKey = this.keyOf(row, key);
        if (rowKey === null) continue;
        const record = records.find(
          (r) =>
            key
              .map((field) => normalizeKeyValue(r[columns[field]]))
              .join('\u0000') === rowKey,
        );
        if (record) {
          match = Number(record.id);
          break;
        }
      }
      result.set(row.id, match);
    }
    return result;
  }

  /** Records that may carry a key of `rows`, archived or not: the filters of the target come next. */
  private idsOfKeys(
    rows: readonly ImportStagingRow[],
    keys: readonly (readonly string[])[],
    columns: Readonly<Record<string, string>>,
  ): Promise<number[]> {
    const tenant = requestReadScope(this.key);
    return idsByText(
      (this.prisma as unknown as { withoutScope(): unknown }).withoutScope() as ExistingRawClient,
      this.config.matchTenant === 'organization_id' ? { organization_id: tenant.organization_id } : { store_id: tenant.store_id },
      this.config.model,
      keys.map((key) => {
        const complete = rows.filter((row) => this.keyOf(row, key) !== null);
        return key.map((field) => ({ column: columns[field], values: complete.map((row) => String(row.data[field]).trim()) }));
      }),
    );
  }

  // ─── Undo capture (§9.1) ──────────────────────────────────────────────────

  /**
   * Allowed columns of `ids` before the write. With `ctx.tx` (the runner's
   * transaction; for `atomicity: 'table'` the same one as `applyPage`) it
   * reads inside it with the run's `store_id` explicit; without it, through
   * the store-scoped client.
   */
  async snapshotBefore(
    ids: number[],
    fields: string[],
    ctx?: ApplyCtx,
  ): Promise<Record<number, Record<string, unknown>>> {
    const records = await this.readColumns(ids, fields, this.applyClient(ctx));
    const result: Record<number, Record<string, unknown>> = {};
    for (const { id, values } of records) result[id] = values;
    return result;
  }

  /**
   * Same columns after `applyPage` (source of `after` and `after_hash`), in
   * the same client as `snapshotBefore`.
   */
  async captureAfter(
    ids: number[],
    fields: string[],
    ctx?: ApplyCtx,
  ): Promise<Record<number, Record<string, unknown>>> {
    // Reads directly, not through `snapshotBefore`: adapters override that
    // one (e.g. memberships returns `{}`), and `after` must stay real.
    const records = await this.readColumns(ids, fields, this.applyClient(ctx));
    const result: Record<number, Record<string, unknown>> = {};
    for (const { id, values } of records) result[id] = values;
    return result;
  }

  /**
   * `after_hash` of each written record, over the same columns as `before`.
   * The run calls it right after `applyPage` with the fields it passed to
   * `snapshotBefore` (§9.1 regla 1).
   */
  async computeAfterHashes(
    ids: number[],
    fields: string[],
    ctx?: ApplyCtx,
  ): Promise<Record<number, string>> {
    const columns = this.allowedColumns(fields);
    const after = await this.captureAfter(ids, columns, ctx);
    const result: Record<number, string> = {};
    for (const [id, values] of Object.entries(after)) {
      result[Number(id)] = computeImportAfterHash(values, columns);
    }
    return result;
  }

  // ─── Undo (§9.2, §9.3) ────────────────────────────────────────────────────

  /**
   * Probe of later activity of v2 items (§9.3): never writes, never throws.
   * It reads inside `ctx.tx` with the store explicit. The same checks run
   * again inside `revert`, so a probe that could not read leaves nothing out.
   */
  async laterActivity(
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    const found: LaterActivity[] = [];
    try {
      const scope = this.revertTenant();
      if (!scope) return found;
      const client = this.tenantClient(ctx.tx as unknown as ScopedClient, scope);
      const candidates = items.filter(
        (item) =>
          item.revert_status !== 'reverted' &&
          item.entity === this.key &&
          (item.action === 'created' || item.action === 'updated'),
      );
      const own = candidates.filter((item) => {
        if (item.store_id === scope.store_id) return true;
        this.warnForeignItem(item, scope);
        return false;
      });
      const owned = await this.ownedIds(own, client);
      for (const item of candidates) {
        const reason =
          item.store_id === scope.store_id && owned.has(item.entity_id ?? -1)
            ? await this.probeItem(item, client)
            : 'not_found';
        if (reason) found.push({ item_id: item.id, reason });
      }
    } catch (error) {
      // Keeps what it already found; `revert` checks everything again.
      this.logger.warn(
        `laterActivity(${this.key}, ${items.length} items) could not probe: ${(error as Error)?.message ?? String(error)}`,
      );
    }
    return found;
  }

  /**
   * `revert(item)`: undoes one item in a serializable transaction of its own.
   * v2 (§9.3): undoes `items` inside `ctx.tx` — the undo engine's transaction —
   * without opening another one; only without `ctx.tx` it opens its own
   * serializable transaction. Database errors propagate so the engine rolls
   * the transaction back and retries (`P2034`).
   */
  revert(item: BulkImportUndoItem): Promise<BulkImportUndoOutcome>;
  revert(
    items: ImportRunItemV2[],
    effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcomeV2[]>;
  revert(
    itemOrItems: BulkImportUndoItem | ImportRunItemV2[],
    _effects?: ImportRunEffect[],
    ctx?: RevertCtx,
  ): Promise<BulkImportUndoOutcome | RevertOutcomeV2[]> {
    if (!Array.isArray(itemOrItems)) return this.revertOne(itemOrItems);
    const items = itemOrItems;
    if (ctx?.tx) {
      return this.revertItemsInTx(items, ctx.tx as unknown as ScopedClient);
    }
    return this.prisma.$transaction(
      (tx: ScopedClient) => this.revertItemsInTx(items, tx),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /** v2 items inside `tx`; the target model always filtered by store. */
  private async revertItemsInTx(
    items: ImportRunItemV2[],
    tx: ScopedClient,
  ): Promise<RevertOutcomeV2[]> {
    const scope = this.revertTenant();
    if (!scope) {
      return items.map((item) => this.toOutcomeV2(item.id, { status: 'failed' }));
    }
    const client = this.tenantClient(tx, scope);
    const outcomes = new Map<number, RevertOutcomeV2>();
    const pending: ImportRunItemV2[] = [];
    for (const item of items) {
      const early = this.precheckV2(item, scope);
      if (early) outcomes.set(item.id, this.toOutcomeV2(item.id, early));
      else pending.push(item);
    }

    const owned = await this.ownedIds(pending, client);
    for (const item of pending) {
      if (!owned.has(item.entity_id as number)) {
        outcomes.set(item.id, this.toOutcomeV2(item.id, this.notFound()));
        continue;
      }
      const hookItem = this.toHookItem(item);
      const outcome =
        item.action === 'created'
          ? await this.revertCreated(hookItem, client)
          : await this.revertUpdated(hookItem, client);
      outcomes.set(item.id, this.toOutcomeV2(item.id, outcome));
    }
    return items.map((item) => outcomes.get(item.id) as RevertOutcomeV2);
  }

  /** Outcome decided without reading the target, or `null` to go on. */
  private precheckV2(
    item: ImportRunItemV2,
    scope: { store_id: number },
  ): BulkImportUndoOutcome | null {
    if (item.revert_status === 'reverted') {
      return { status: 'skipped', reason: 'already_reverted' };
    }
    if (item.entity !== this.key) return { status: 'failed' };
    if (item.action !== 'created' && item.action !== 'updated') {
      return { status: 'failed' };
    }
    // An item of another store, or one without a record, has nothing here.
    if (item.entity_id === null) return this.notFound();
    if (item.store_id !== scope.store_id) {
      this.warnForeignItem(item, scope);
      return this.notFound();
    }
    return null;
  }

  /**
   * An item stamped with another store only reaches here through a faulty
   * engine or corrupt data: it is left untouched, with a trace (ids only).
   */
  private warnForeignItem(item: ImportRunItemV2, scope: { store_id: number }): void {
    this.logger.warn(
      `undo of ${this.key}: item ${item.id} of run ${item.run_id} belongs to store ${item.store_id}, not ${scope.store_id}; left untouched`,
    );
  }

  /** Read-only checks of one owned item, as `revertCreated`/`revertUpdated`. */
  private async probeItem(
    item: ImportRunItemV2,
    client: ScopedClient,
  ): Promise<RevertBlockReason | null> {
    const entityId = item.entity_id as number;
    if (item.action === 'created') {
      for (const dependent of this.config.dependents) {
        const uses = await this.delegate(dependent.model, client).count({
          where: { [dependent.foreignKey]: entityId },
        });
        if (uses > 0) return 'used_downstream';
      }
      return null;
    }
    if (!item.before) return 'window_expired';
    const columns = this.allowedColumns(Object.keys(item.before));
    if (columns.length === 0) return null;
    if (!item.after_hash) return 'changed_after_import';
    const [current] = await this.readColumns([entityId], columns, client);
    if (!current) return 'not_found';
    return computeImportAfterHash(current.values, columns) === item.after_hash
      ? null
      : 'changed_after_import';
  }

  /**
   * Ids among `items` whose record belongs to the tenant. `client` is the
   * `tenantClient` of the undo, which adds the tenant predicate to the read;
   * an override of `tenantClient` (organization-level targets) applies here.
   */
  private async ownedIds(
    items: ImportRunItemV2[],
    client: ScopedClient,
  ): Promise<Set<number>> {
    const ids = [
      ...new Set(
        items
          .map((item) => item.entity_id)
          .filter((id): id is number => id !== null),
      ),
    ];
    if (ids.length === 0) return new Set();
    const rows = await this.delegate(this.config.model, client).findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    return new Set(rows.map((row) => Number(row.id)));
  }

  /**
   * Store of the undo, from the request context the worker builds with
   * `runIsolated`. Read from the AsyncLocalStorage only: `getStoreId()` falls
   * back to the static context the last `run(...)` left (§4.5), which would
   * adopt another tenant. `null` (and a warning) when there is none: the undo
   * then fails closed without touching the database.
   */
  private revertTenant(): { store_id: number } | null {
    const storeId = RequestContextService.asyncLocalStorage.getStore()?.store_id;
    if (typeof storeId !== 'number' || !Number.isSafeInteger(storeId) || storeId <= 0) {
      this.logger.warn(`undo of ${this.key} without a store in the request context`);
      return null;
    }
    return { store_id: storeId };
  }

  /** v2 item in the shape the per-item hooks (`revertCreated`…) take. */
  private toHookItem(item: ImportRunItemV2): BulkImportUndoItem {
    return {
      id: item.id,
      run_id: item.run_id,
      store_id: item.store_id,
      entity: item.entity,
      entity_id: item.entity_id as number,
      action: item.action as 'created' | 'updated',
      before: item.before,
      after_hash: item.after_hash,
      receipt: null,
      reverted_at: item.reverted_at,
    };
  }

  /**
   * Per-item outcome in the v2 vocabulary (there is no `skipped`, §4.6):
   * already reverted → `reverted`; not found in this store → `not_applicable`
   * (nothing of the store to undo); changed after the import → `blocked`.
   * Text is a copy key; the screen builds it (§4.4 regla 3).
   */
  private toOutcomeV2(itemId: number, outcome: BulkImportUndoOutcome): RevertOutcomeV2 {
    let status: RevertOutcomeV2['status'];
    if (outcome.status !== 'skipped') status = outcome.status;
    else if (outcome.reason === 'already_reverted') status = 'reverted';
    else if (outcome.reason === 'not_found') status = 'not_applicable';
    else status = 'blocked';
    return {
      item_id: itemId,
      status,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      message_key: `import_revert.${outcome.reason ?? outcome.status}`,
      ...(outcome.compensation
        ? {
            compensation: {
              ref_table: outcome.compensation.entity,
              ref_id: outcome.compensation.entity_id,
            },
          }
        : {}),
    };
  }

  private async revertOne(item: BulkImportUndoItem): Promise<BulkImportUndoOutcome> {
    if (item.reverted_at) {
      return {
        status: 'skipped',
        reason: 'already_reverted',
        message: 'Este registro ya se había deshecho.',
      };
    }
    if (item.entity !== this.key) {
      return {
        status: 'failed',
        message: `El registro pertenece a «${item.entity}», no a «${this.key}».`,
      };
    }
    if (item.action !== 'created' && item.action !== 'updated') {
      return {
        status: 'failed',
        message: `La acción «${item.action}» no se deshace con el adaptador base.`,
      };
    }
    try {
      // The store scope is not trusted inside `$transaction` (its client
      // depends on the service that opens it), so the store ownership of the
      // record is proven first through the store-scoped client; the
      // transaction then works on that id only. Adapters whose hooks apply
      // their own tenant filter inside `tx` (party) keep it as a second check.
      const owned = await this.delegate(this.config.model).findMany({
        where: { id: { in: [item.entity_id] } },
        select: { id: true },
      });
      if (owned.length === 0) return this.notFound();
      // Check and write in one serializable transaction, so a sale or a manual
      // edit that lands in between aborts the undo instead of being overwritten.
      return await this.prisma.$transaction(
        (tx: ScopedClient) =>
          item.action === 'created'
            ? this.revertCreated(item, tx)
            : this.revertUpdated(item, tx),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error) {
      const code = (error as { code?: string }).code;
      // Surface configuration errors (unknown model, wrong foreign key) that
      // the outcome message hides from the history screen.
      this.logger.warn(
        `revert(${this.key} #${item.entity_id}, ${item.action}) failed: ${code ?? 'no code'} ${(error as Error)?.message ?? String(error)}`,
      );
      return {
        status: 'failed',
        message:
          code === 'P2034'
            ? 'El registro cambió mientras se deshacía; vuelve a intentarlo.'
            : 'No se pudo deshacer este registro.',
      };
    }
  }

  /** Archive or soft delete, unless the record was already used (§9.2). */
  protected async revertCreated(
    item: BulkImportUndoItem,
    tx: ScopedClient,
  ): Promise<BulkImportUndoOutcome> {
    const model = this.delegate(this.config.model, tx);
    const found = await model.findMany({
      where: { id: { in: [item.entity_id] } },
      select: { id: true },
    });
    if (found.length === 0) return this.notFound();

    if (!this.config.archive) {
      return {
        status: 'blocked',
        message: 'Este módulo no permite archivar lo creado por la importación.',
      };
    }

    for (const dependent of this.config.dependents) {
      const uses = await this.delegate(dependent.model, tx).count({
        where: { [dependent.foreignKey]: item.entity_id },
      });
      if (uses > 0) {
        return {
          status: 'blocked',
          reason: 'used_downstream',
          message: `Ya se usó en ${dependent.label}; no se archiva.`,
        };
      }
    }

    const { count } = await model.updateMany({
      where: { id: item.entity_id },
      data: this.config.archive(),
    });
    return count > 0 ? { status: 'reverted' } : this.notFound();
  }

  /** Restore `before`, only while nobody changed the record after (§9.2). */
  protected async revertUpdated(
    item: BulkImportUndoItem,
    tx: ScopedClient,
  ): Promise<BulkImportUndoOutcome> {
    if (!item.before) {
      return {
        status: 'blocked',
        reason: 'window_expired',
        message: 'El valor anterior ya no está disponible: venció la ventana para deshacer.',
      };
    }
    const columns = this.allowedColumns(Object.keys(item.before));
    if (columns.length === 0) {
      return {
        status: 'failed',
        message: 'El valor anterior no tiene campos que se puedan restaurar.',
      };
    }

    const [current] = await this.readColumns([item.entity_id], columns, tx);
    if (!current) return this.notFound();

    if (!item.after_hash) {
      return {
        status: 'blocked',
        reason: 'changed_after_import',
        message: 'No hay huella del valor importado; no se puede comprobar que nadie lo cambió.',
      };
    }
    if (computeImportAfterHash(current.values, columns) !== item.after_hash) {
      return {
        status: 'skipped',
        reason: 'changed_after_import',
        message: 'Cambió después de la importación; no se restaura.',
      };
    }

    const jsonColumns = new Set(this.config.jsonColumns ?? []);
    const data: Record<string, unknown> = {};
    for (const column of columns) {
      const value = item.before[column] ?? null;
      data[column] =
        value === null && jsonColumns.has(column) ? Prisma.DbNull : value;
    }
    const { count } = await this.delegate(this.config.model, tx).updateMany({
      where: { id: item.entity_id },
      data,
    });
    return count > 0 ? { status: 'reverted' } : this.notFound();
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private notFound(): BulkImportUndoOutcome {
    return {
      status: 'skipped',
      reason: 'not_found',
      message: 'El registro ya no existe.',
    };
  }

  /** `fields` ∩ `config.columns`, without tenant/identity columns, deduped. */
  private allowedColumns(fields: readonly string[]): string[] {
    const allowed = new Set(this.config.columns);
    return [
      ...new Set(
        fields.filter((f) => allowed.has(f) && !PROTECTED_COLUMNS.has(f)),
      ),
    ];
  }

  /** Allowed columns of `ids`, JSON-safe, through the store-scoped client. */
  private async readColumns(
    ids: number[],
    fields: readonly string[],
    client: ScopedClient = this.scopedClient(),
  ): Promise<{ id: number; values: Record<string, unknown> }[]> {
    const columns = this.allowedColumns(fields);
    if (ids.length === 0 || columns.length === 0) return [];

    const select: Record<string, boolean> = { id: true };
    for (const column of columns) select[column] = true;
    const records = await this.delegate(this.config.model, client).findMany({
      where: { id: { in: ids } },
      select,
    });
    return records.map((record) => {
      const values: Record<string, unknown> = {};
      for (const column of columns) values[column] = toJsonSafe(record[column]);
      return { id: Number(record.id), values };
    });
  }

  private scopedClient(): ScopedClient {
    return this.prisma as unknown as ScopedClient;
  }

  /** Client of the capture: the runner's `tx` with the run store, or scoped. */
  protected applyClient(ctx?: ApplyCtx): ScopedClient {
    if (!ctx?.tx) return this.scopedClient();
    return this.tenantClient(ctx.tx as unknown as ScopedClient, {
      store_id: ctx.snapshot.store_id,
    });
  }

  /**
   * `tx` with an explicit tenant predicate (`tenantWhere`, u0-03) on every
   * `findMany` / `updateMany` / `count` of the target model; its other methods
   * throw, so nothing reaches the model without the predicate. Other
   * models (dependents) pass through: they are only read by the id of a
   * record already proven to be the store's.
   */
  protected tenantClient(tx: ScopedClient, scope: ImportTenantScope): ScopedClient {
    const model = this.config.model;
    return new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== model) {
          return typeof value === 'function' ? value.bind(target) : value;
        }
        const delegate = value as Record<string, unknown>;
        return new Proxy(delegate, {
          get(inner, method) {
            const fn = Reflect.get(inner, method, inner);
            if (typeof method !== 'string') {
              return typeof fn === 'function' ? undefined : fn;
            }
            if (!TENANT_FILTERED_METHODS.has(method)) {
              if (typeof fn !== 'function') return fn;
              return () => {
                throw new Error(
                  `${model}.${method} is not allowed in the tenant-filtered undo client; use findMany, updateMany or count`,
                );
              };
            }
            return (args: { where?: Record<string, unknown> } = {}) =>
              (fn as (a: unknown) => unknown).call(inner, {
                ...args,
                where: tenantWhere(scope, args.where ?? {}),
              });
          },
        });
      },
    });
  }

  private delegate(
    model: string,
    client: ScopedClient = this.scopedClient(),
  ): ScopedModelDelegate {
    const candidate = client[model];
    if (
      !candidate ||
      typeof (candidate as ScopedModelDelegate).findMany !== 'function'
    ) {
      throw new Error(
        `Prisma model "${model}" is not available in the store-scoped client`,
      );
    }
    return candidate as ScopedModelDelegate;
  }
}

/**
 * `import_staging_rows.table_id` is BIGINT; the contract carries it as a
 * string. A non-numeric value can never match a row, so it fails closed.
 */
function toTableId(value: string): bigint {
  if (!/^\d+$/.test(value)) {
    throw new Error(`validateRows: table_id must be a numeric id, got "${value}"`);
  }
  return BigInt(value);
}
