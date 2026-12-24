import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  isImportTargetKey,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportStagingRow,
  type MovementKind,
} from '../contracts/imports-contract';
import { decideHomonyms, derivedIssues, type HomonymRow } from '../match/import-existing.core';
import {
  IMPORT_EXISTING_CODES,
  hasExistingHooks,
  importKeepsExisting,
  type ImportExistingHooks,
  type ImportMatchRow,
} from '../match/import-existing.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import {
  ImportStagingDecisionsService,
} from './import-staging-decisions.service';
import {
  IMPORT_LOOKUPS,
  IMPORT_REACTIVATE_DATA_KEY,
  ImportStagingRepository,
  type ImportLookupHit,
  type ImportLookupSpec,
  type StagingDuplicateGroup,
  type StagingTenant,
} from './import-staging.repository';
import {
  compileLayout,
  entryRef,
  fieldReadings,
  layoutRow,
  matchKeyOf,
  readColumnMap,
  readLayoutOps,
  readRaw,
  rowData,
  virtualColumns,
  writtenTexts,
  type CompiledLayout,
  type FieldReading,
} from './staging-layout';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  type StagingRaw,
  type StagingRowRecord,
  type StagingRowUpdate,
  type StagingRunRecord,
  type StagingTableRecord,
} from './staging.types';

/** Minimal handler surface the validation needs (registry entries, F0 or v2). */
interface ValidatingHandler {
  matchKeys: readonly (readonly string[])[];
  fields?: readonly FieldSpec[];
  validateRows(
    rows: ImportStagingRow[],
    scope: {
      table_id: string;
      run_id?: number;
      movement?: MovementKind;
      decisions?: Partial<Record<ImportDecisionKind, string>>;
    },
  ): Promise<ImportRowValidation[]>;
}

interface TableValidationContext {
  run: StagingRunRecord;
  tenant: StagingTenant;
  table: StagingTableRecord;
  layout: CompiledLayout;
  columns: { ref: string; field: string }[];
  /** What each field of the target expects of its cell (`rowData`). */
  fields: ReadonlyMap<string, FieldReading>;
  handler: ValidatingHandler | null;
  lookup: ImportLookupSpec | null;
  /** Rule of the repeated rows (§18.4.1); `null` when the target or the movement has none. */
  existing: ImportExistingHooks | null;
  /** What that rule says of rows that stay in the load, by row id. */
  notices: Map<number, ImportRowIssue[]>;
  decisions: Partial<Record<ImportDecisionKind, string>>;
  /** Resolver hits of this pass, by row id (`null` = looked up, no record). */
  hits: Map<number, ImportLookupHit | null>;
  /** Stops a long pass between pages (`revalidateTable`). */
  checkpoint?: () => Promise<void>;
}

const PAGE = IMPORT_LIMITS.validatePageSize;

const DUPLICATE_OPTIONS = [
  { value: 'keep_last', label: 'Quedarme con la última' },
  { value: 'keep_first', label: 'Quedarme con la primera' },
  { value: 'review', label: 'Revisarlas una por una' },
];

const REACTIVATE_OPTIONS = [
  { value: 'reactivate', label: 'Reactivarlos' },
  { value: 'skip', label: 'Omitirlos' },
];

const issue = (code: string, message: string, severity: 'error' | 'warning' = 'warning'): ImportRowIssue => ({
  code,
  message,
  severity,
});

const DUPLICATE_ISSUE = issue('duplicate_in_file', 'Esta fila se repite en el archivo: se cargará la otra.');
const REACTIVATE_ISSUE = issue('will_reactivate', 'Se reactivará');
const INACTIVE_ISSUE = issue('inactive_record', 'El registro existe pero está inactivo: decide si reactivarlo.');
const INACTIVE_SKIPPED_ISSUE = issue('inactive_skipped', 'El registro está inactivo: la fila se omite.');
const ARCHIVED_NEW_ISSUE = issue(
  'archived_record_new',
  'Se creará un registro nuevo: el anterior quedó archivado.',
);

/** Issues of the repeated rows a validation of the target does not know about. */
const EXISTING_NOTICE_CODES: ReadonlySet<string> = new Set([
  IMPORT_EXISTING_CODES.derived,
  IMPORT_EXISTING_CODES.conflict,
  IMPORT_EXISTING_CODES.sameName,
  IMPORT_EXISTING_CODES.sameNameInFile,
]);

const existingNotices = (errors: unknown): ImportRowIssue[] =>
  (Array.isArray(errors) ? (errors as ImportRowIssue[]) : []).filter((i) => EXISTING_NOTICE_CODES.has(i?.code));

const statusOf = (issues: ImportRowIssue[]): 'valid' | 'warning' | 'error' =>
  issues.some((i) => i.severity === 'error')
    ? 'error'
    : issues.some((i) => i.severity === 'warning')
      ? 'warning'
      : 'valid';

const keyText = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().toLowerCase();
  return text ? text : null;
};

const dataOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * Stages 5–7 of the gateway over the staging (§3.1): projection of every row
 * through the table's layout and column map, in-file duplicates by
 * `match_key` in SQL, existing records by the batched relation resolver,
 * `validateRows` in pages of 500 and the reactivation rule of §9.4. No AI.
 */
@Injectable()
export class ImportStagingValidationService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly repo: ImportStagingRepository,
    private readonly registry: ImportTargetRegistry,
    private readonly decisions: ImportStagingDecisionsService,
  ) {}

  /**
   * Whole table: after the analysis, a mapping or layout change, a move.
   * `checkpoint` (analysis only) runs before each page and stops the work by
   * throwing; running it again starts the table over.
   */
  async revalidateTable(run: StagingRunRecord, tableId: bigint, checkpoint?: () => Promise<void>): Promise<void> {
    const ctx = { ...(await this.contextOf(run, tableId)), checkpoint };

    // 1. Projection, page by page (resets actions; duplicates come next).
    await this.forEachPage(ctx, async (rows) => {
      await this.repo.updateRows(ctx.tenant, run.id, rows.map((row) => this.project(ctx, row)));
    });

    // 2. In-file duplicates of the whole table (GROUP BY match_key).
    const groups = ctx.handler ? await this.repo.duplicateGroups(ctx.tenant, run.id, tableId) : [];
    await this.applyDuplicates(ctx, groups, groups.map((g) => g.match_key));

    // 3. Resolver over the whole table first, so `validateRows` (and the
    //    siblings it reads back from the staging) already sees the record each
    //    row matched (§3.1 etapa 6 before etapa 7).
    await this.forEachPage(ctx, async (rows) => {
      await this.markExisting(ctx, rows);
      await this.resolvePage(ctx, rows);
    });

    // 4. validateRows + reactivation, page by page.
    let personInactive = 0;
    await this.forEachPage(ctx, async (rows) => {
      personInactive += await this.validatePage(ctx, rows);
    });
    await this.syncReactivationCard(ctx, personInactive, true);

    // 5. Homonyms inside the file, in row order, among the rows that will be
    //    created (§18.4.1, R21-6): decided here once, never at load.
    if (ctx.existing?.homonymOf) {
      const candidates: StagingRowRecord[] = [];
      await this.forEachPage(ctx, async (rows) => {
        candidates.push(...rows.filter((row) => !row.excluded && row.action === 'create').map((row) => ({ ...row, raw: null })));
      });
      await this.markHomonyms(ctx, candidates);
    }

    const total = await this.prisma.import_staging_rows.count({ where: { run_id: run.id, table_id: tableId } });
    await this.prisma.import_tables.updateMany({
      where: { id: tableId, run_id: run.id },
      data: { row_count: total },
    });
  }

  /**
   * An edited subset and its siblings (rows that share an old or new match
   * key): «editar una celda revalida la fila y sus hermanas».
   */
  async revalidateRows(run: StagingRunRecord, tableId: bigint, rowIds: bigint[]): Promise<void> {
    if (rowIds.length === 0) return;
    const ctx = await this.contextOf(run, tableId);
    let subset = await this.rowsByIds(run.id, tableId, rowIds);
    // The rows whose verdict depended on what these said before the edit…
    subset = await this.withTogether(ctx, subset, subset);
    const oldKeys = subset.map((r) => r.match_key).filter((k): k is string => !!k);
    let projected = subset.map((row) => this.project(ctx, row));
    await this.repo.updateRows(ctx.tenant, run.id, projected);
    if (ctx.existing) {
      // …and on what they say now.
      const before = subset.length;
      const now = (await this.rowsByIds(run.id, tableId, subset.map((r) => r.id))).filter((r) => !r.excluded);
      subset = await this.withTogether(ctx, subset, now);
      const added = subset.slice(before);
      oldKeys.push(...added.map((r) => r.match_key).filter((k): k is string => !!k));
      const more = added.map((row) => this.project(ctx, row));
      await this.repo.updateRows(ctx.tenant, run.id, more);
      projected = [...projected, ...more];
    }
    const newKeys = projected.map((u) => u.match_key).filter((k): k is string => !!k);
    const keys = [...new Set([...oldKeys, ...newKeys])];

    if (ctx.handler && keys.length) {
      const groups = await this.repo.duplicateGroups(ctx.tenant, run.id, tableId, keys);
      await this.applyDuplicates(ctx, groups, keys, true);
    }
    // Every sibling (keyset pages, no cap), then `validateRows` in pages of
    // at most 500 like the whole-table pass.
    const siblings: StagingRowRecord[] = [];
    for (let i = 0; i < keys.length; i += PAGE) {
      const slice = keys.slice(i, i + PAGE);
      let cursor: bigint | null = null;
      for (;;) {
        const page = (await this.prisma.import_staging_rows.findMany({
          where: {
            run_id: run.id,
            table_id: tableId,
            match_key: { in: slice },
            ...(cursor !== null ? { id: { gt: cursor } } : {}),
          },
          orderBy: { id: 'asc' },
          take: PAGE,
        })) as StagingRowRecord[];
        siblings.push(...page);
        if (page.length < PAGE) break;
        cursor = page[page.length - 1].id;
      }
    }
    const ids = new Set(subset.map((r) => r.id.toString()));
    const seen = new Set<string>();
    const all = [
      ...(await this.rowsByIds(run.id, tableId, subset.map((r) => r.id))),
      ...siblings.filter((r) => !ids.has(r.id.toString())),
    ].filter((r) => !seen.has(r.id.toString()) && !!seen.add(r.id.toString()));
    let personInactive = 0;
    for (let i = 0; i < all.length; i += PAGE) await this.markExisting(ctx, all.slice(i, i + PAGE));
    for (let i = 0; i < all.length; i += PAGE) {
      const page = all.slice(i, i + PAGE);
      await this.resolvePage(ctx, page);
      personInactive += await this.validatePage(ctx, page);
    }
    if (ctx.existing?.homonymOf) {
      const validated = await this.rowsByIds(run.id, tableId, all.map((r) => r.id));
      await this.markHomonyms(ctx, validated.filter((row) => !row.excluded && row.action === 'create'));
    }
    await this.syncReactivationCard(ctx, personInactive, false);
  }

  // ─── Steps ──────────────────────────────────────────────────────────────

  private async contextOf(run: StagingRunRecord, tableId: bigint): Promise<TableValidationContext> {
    const table = (await this.prisma.import_tables.findFirst({
      where: { id: tableId, run_id: run.id },
    })) as StagingTableRecord | null;
    if (!table) throw new Error(`import_tables ${tableId} not found in run ${run.id}`);
    const ignored = STAGING_IGNORED_TABLE_STATUSES.includes(table.status);
    const target = table.target_key && isImportTargetKey(table.target_key) ? table.target_key : null;
    const handler =
      !ignored && target ? ((this.registry.get(target) as unknown as ValidatingHandler | undefined) ?? null) : null;
    const existing = handler && hasExistingHooks(handler) && importKeepsExisting(table.movement) ? handler : null;
    const mapped = readColumnMap(table.column_map)
      .filter((e) => !!e.field)
      .map((e) => ({ ref: entryRef(e), field: e.field as string }))
      .filter((c): c is { ref: string; field: string } => !!c.ref);
    const columns = [...mapped, ...virtualColumns(existing?.derivedFields ?? [], mapped)];
    return {
      run,
      tenant: { store_id: run.store_id, organization_id: run.organization_id },
      table,
      layout: compileLayout(readLayoutOps(table.layout_ops)),
      columns,
      fields: fieldReadings(handler?.fields ?? []),
      handler,
      // With the rule of the repeated rows a record of the store, archived or
      // not, is never reactivated nor updated by the table.
      lookup: !ignored && target && !existing ? (IMPORT_LOOKUPS[target] ?? null) : null,
      existing,
      notices: new Map(),
      decisions: await this.decisions.resolvedOf(run.id, tableId),
      hits: new Map(),
    };
  }

  private async forEachPage(
    ctx: TableValidationContext,
    fn: (rows: StagingRowRecord[]) => Promise<void>,
  ): Promise<void> {
    let cursor: bigint | null = null;
    for (;;) {
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: {
          run_id: ctx.run.id,
          table_id: ctx.table.id,
          ...(cursor !== null ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: PAGE,
      })) as StagingRowRecord[];
      if (rows.length === 0) return;
      await ctx.checkpoint?.();
      await fn(rows);
      cursor = rows[rows.length - 1].id;
      if (rows.length < PAGE) return;
    }
  }

  private async rowsByIds(runId: number, tableId: bigint, ids: bigint[]): Promise<StagingRowRecord[]> {
    return (await this.prisma.import_staging_rows.findMany({
      where: { run_id: runId, table_id: tableId, id: { in: ids } },
      orderBy: { id: 'asc' },
    })) as StagingRowRecord[];
  }

  /** Row → layout → field data + match key. Excluded rows keep their state. */
  private project(ctx: TableValidationContext, row: StagingRowRecord): StagingRowUpdate {
    const raw = readRaw(row.raw);
    const values = layoutRow(row.row_ref, raw, ctx.layout);
    if (!values) {
      return {
        id: row.id,
        raw: { ...raw, layout_dropped: true },
        excluded: true,
        status: 'excluded',
        match_key: null,
      };
    }
    const wasDropped = !!raw.layout_dropped;
    const nextRaw: StagingRaw | undefined = wasDropped ? { ...raw, layout_dropped: undefined } : undefined;
    if (nextRaw) delete nextRaw.layout_dropped;
    const read = rowData(values, ctx.columns, ctx.fields, writtenTexts(raw, ctx.layout));
    // A missing SKU or supplier code comes from another cell of the row
    // before anything compares it (R21-4).
    const { data, issue: derived } = ctx.existing ? ctx.existing.deriveKeys(read) : { data: read, issue: undefined };
    const match_key = ctx.handler ? matchKeyOf(data, ctx.handler.matchKeys) : null;
    if (row.excluded && !wasDropped) {
      return { id: row.id, data, match_key, status: 'excluded' };
    }
    return {
      id: row.id,
      data,
      match_key,
      action: 'create',
      status: 'valid',
      // The resolver sets it again for the current target and key: a record
      // matched under another module or an old key never travels along.
      existing_id: null,
      matched_by: null,
      errors: derived ? [derived] : [],
      excluded: false,
      ...(nextRaw ? { raw: nextRaw } : {}),
    };
  }

  /**
   * The `duplicate` card (§14.5: «7 SKU se repiten», keep the last one by
   * default) and the rows it leaves out (`skip` with a warning).
   */
  private async applyDuplicates(
    ctx: TableValidationContext,
    groups: StagingDuplicateGroup[],
    keys: string[],
    subset = false,
  ): Promise<void> {
    const { run, table } = ctx;
    if (!subset) {
      if (groups.length === 0) {
        await this.decisions.obsolete(run.id, table.id, 'duplicate');
        return;
      }
    }
    let choice = ctx.decisions.duplicate ?? null;
    if (groups.length > 0) {
      const card = await this.decisions.ensure(run, {
        kind: 'duplicate',
        table_id: table.id,
        impact: 'low',
        options: DUPLICATE_OPTIONS,
        suggested: 'keep_last',
        suggested_by: 'rule',
        resolve_with_suggestion: true,
        details: subset ? undefined : { keys: groups.length, rows: groups.reduce((n, g) => n + g.count, 0) },
      });
      const chosen = card.chosen && typeof card.chosen === 'object' ? (card.chosen as { value?: string }).value : null;
      choice = chosen ?? choice ?? 'keep_last';
      ctx.decisions = { ...ctx.decisions, duplicate: choice };
    }
    if (keys.length === 0) return;
    const byKey = new Map(groups.map((g) => [g.match_key, g]));
    const updates: StagingRowUpdate[] = [];
    for (let i = 0; i < keys.length; i += PAGE) {
      const slice = keys.slice(i, i + PAGE);
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: run.id, table_id: table.id, match_key: { in: slice }, excluded: false },
        select: { id: true, row_number: true, match_key: true, action: true, errors: true },
      })) as Pick<StagingRowRecord, 'id' | 'row_number' | 'match_key' | 'action' | 'errors'>[];
      for (const row of rows) {
        const group = row.match_key ? byKey.get(row.match_key) : undefined;
        const loser =
          !!group &&
          ((choice === 'keep_last' && row.row_number !== group.last_row) ||
            (choice === 'keep_first' && row.row_number !== group.first_row));
        const derived = derivedIssues(row.errors);
        // `markExisting` runs next over these rows and says again what they repeat.
        const fresh = { existing_id: null, matched_by: null };
        if (loser) updates.push({ id: row.id, action: 'skip', status: 'warning', errors: [...derived, DUPLICATE_ISSUE], ...fresh });
        else if (subset && row.action === 'skip') updates.push({ id: row.id, action: 'create', status: 'valid', errors: derived, ...fresh });
      }
    }
    for (let i = 0; i < updates.length; i += PAGE) {
      await this.repo.updateRows(ctx.tenant, run.id, updates.slice(i, i + PAGE));
    }
  }

  /**
   * Repeated rows (§18.4.1): the ones that repeat a record of the store stay
   * in the table as «Ya existe» or «Posible repetido» and are never loaded; a
   * row with two keys of two records is an error.
   */
  private async markExisting(ctx: TableValidationContext, rows: StagingRowRecord[]): Promise<void> {
    const live = rows.filter((row) => !row.excluded);
    if (!ctx.existing || live.length === 0) return;
    const verdicts = await ctx.existing.findExisting(live.map((row) => this.stagingRow(ctx, row)), this.scopeOf(ctx));
    const updates: StagingRowUpdate[] = [];
    for (const row of live) {
      const verdict = verdicts.get(Number(row.id));
      if (!verdict) continue;
      // Already out as a repeated row of the file: only a record with its same
      // key says more about it.
      const left_out = row.action === 'skip';
      if (verdict.kind !== 'skip') {
        if (!left_out) ctx.notices.set(Number(row.id), [verdict.issue]);
        continue;
      }
      if (left_out && verdict.matched_by === 'name') continue;
      const update = {
        action: 'skip' as const,
        status: 'warning' as const,
        matched_by: verdict.matched_by,
        existing_id: verdict.existing_id,
        errors: [...derivedIssues(row.errors), verdict.issue],
      };
      Object.assign(row, update);
      updates.push({ id: row.id, ...update });
    }
    await this.repo.updateRows(ctx.tenant, ctx.run.id, updates);
  }

  /** Same name and no key of their own, among rows of the file that will be created. */
  private async markHomonyms(ctx: TableValidationContext, rows: StagingRowRecord[]): Promise<void> {
    const homonymOf = ctx.existing?.homonymOf?.bind(ctx.existing);
    if (!homonymOf || rows.length === 0) return;
    const verdicts = decideHomonyms(
      rows.map((row): HomonymRow => ({ id: Number(row.id), row_ref: row.row_ref, row_number: row.row_number, ...homonymOf(dataOf(row.data)) })),
    );
    const updates: StagingRowUpdate[] = [];
    for (const row of rows) {
      const verdict = verdicts.get(Number(row.id));
      if (!verdict) continue;
      if (verdict.kind === 'skip') {
        updates.push({
          id: row.id,
          action: 'skip',
          status: 'warning',
          matched_by: verdict.matched_by,
          existing_id: verdict.existing_id,
          errors: [...derivedIssues(row.errors), verdict.issue],
        });
      } else {
        const errors = [...(Array.isArray(row.errors) ? (row.errors as ImportRowIssue[]) : []), verdict.issue];
        updates.push({ id: row.id, status: statusOf(errors), errors });
      }
    }
    for (let i = 0; i < updates.length; i += PAGE) {
      await this.repo.updateRows(ctx.tenant, ctx.run.id, updates.slice(i, i + PAGE));
    }
  }

  /** `subset` plus the rows of the table whose verdict depends on `rows`. */
  private async withTogether(
    ctx: TableValidationContext,
    subset: StagingRowRecord[],
    rows: StagingRowRecord[],
  ): Promise<StagingRowRecord[]> {
    if (!ctx.existing || rows.length === 0) return subset;
    // As rows of the table, whatever their state: an excluded row still
    // decided the others until now.
    const asked = rows.map((row): ImportMatchRow => ({
      ...this.stagingRow(ctx, row),
      action: 'create',
      status: 'valid',
      matched_by: null,
    }));
    const known = new Set(subset.map((row) => row.id.toString()));
    const others = (await ctx.existing.rowsTogether(asked, this.scopeOf(ctx))).filter((id) => !known.has(String(id)));
    if (others.length === 0) return subset;
    return [...subset, ...(await this.rowsByIds(ctx.run.id, ctx.table.id, [...new Set(others)].map(BigInt)))];
  }

  private stagingRow(ctx: TableValidationContext, r: StagingRowRecord): ImportMatchRow {
    return {
      id: Number(r.id),
      table_id: r.table_id.toString(),
      row_ref: r.row_ref,
      row_number: r.row_number,
      data: dataOf(r.data),
      action: r.action as ImportStagingRow['action'],
      status: r.status as ImportStagingRow['status'],
      existing_id: this.resolvedExisting(ctx, r),
      issues: [],
      group_key: r.group_key,
      match_key: r.match_key,
      matched_by: r.matched_by ?? null,
    };
  }

  private scopeOf(ctx: TableValidationContext) {
    return {
      table_id: ctx.table.id.toString(),
      run_id: ctx.run.id,
      ...(ctx.table.movement ? { movement: ctx.table.movement as MovementKind } : {}),
      decisions: ctx.decisions,
    };
  }

  /** Resolver + `validateRows` + reactivation for one page; returns person-inactive rows. */
  private async validatePage(ctx: TableValidationContext, rows: StagingRowRecord[]): Promise<number> {
    const live = rows.filter((r) => !r.excluded);
    if (live.length === 0) return 0;
    const byId = new Map(live.map((r) => [Number(r.id), r]));

    await this.resolvePage(ctx, live);
    const hits = new Map<number, ImportLookupHit>();
    for (const row of live) {
      const hit = ctx.hits.get(Number(row.id));
      if (hit) hits.set(Number(row.id), hit);
    }
    let reverted = new Set<number>();
    if (ctx.lookup?.reactivate) {
      const inactiveIds = [...new Set([...hits.values()].filter((h) => h.inactive).map((h) => h.id))];
      if (inactiveIds.length) reverted = await this.repo.revertedCreations(ctx.tenant, ctx.lookup.entity, inactiveIds, ctx.lookup.tenant);
    }

    const stagingRows = live.map((row) => this.stagingRow(ctx, row));
    const validations: ImportRowValidation[] = ctx.handler
      ? await ctx.handler.validateRows(stagingRows, this.scopeOf(ctx))
      : stagingRows.map((r) => ({
          row_id: r.id,
          status: r.action === 'skip' ? 'warning' : 'valid',
          action: r.action === 'skip' ? 'skip' : 'create',
          existing_id: r.existing_id ?? null,
          issues: [],
        }));

    // Rows of other pages the target answered for (same key as one of these):
    // what they repeat is already in the staging.
    const others = new Map<number, StagingRowRecord>();
    if (ctx.existing) {
      const missing = validations.filter((v) => !byId.has(v.row_id)).map((v) => BigInt(v.row_id));
      if (missing.length) {
        for (const row of await this.rowsByIds(ctx.run.id, ctx.table.id, missing)) others.set(Number(row.id), row);
      }
    }
    const answered = validations.filter((v) => {
      const row = byId.get(v.row_id) ?? others.get(v.row_id);
      return !(ctx.existing && row && v.action === 'skip' && (row.matched_by || !byId.has(v.row_id)));
    });

    let personInactive = 0;
    const choice = ctx.decisions.reactivate_inactive ?? null;
    const updates: StagingRowUpdate[] = answered.map((v) => {
      const row = byId.get(v.row_id);
      const hit = hits.get(v.row_id);
      const kept =
        ctx.existing && v.action !== 'skip'
          ? row
            ? [...derivedIssues(row.errors), ...(ctx.notices.get(v.row_id) ?? [])]
            : existingNotices(others.get(v.row_id)?.errors)
          : [];
      const issues = [...kept, ...(v.issues ?? [])];
      let status = kept.length > 0 ? statusOf(issues) : v.status;
      const action = status === 'error' && v.action !== 'skip' ? 'error' : v.action;
      if (row && row.action === 'skip' && v.action === 'skip') {
        // Kept out by the duplicate card: keep its warning (and its status).
        const prior = Array.isArray(row.errors) ? (row.errors as ImportRowIssue[]) : [];
        for (const p of prior) if (!issues.some((i) => i.code === p.code)) issues.push(p);
        if (status === 'valid') status = statusOf(issues);
      }
      const update: StagingRowUpdate = {
        id: BigInt(v.row_id),
        action,
        status,
        // The handler decides: it received the resolver's match as input.
        existing_id: v.existing_id ?? null,
        errors: issues,
        ...(v.data ? { data: v.data } : {}),
      };
      if (hit?.inactive && v.action !== 'skip' && row) {
        if (ctx.lookup?.reactivate) {
          const byImport = reverted.has(hit.id);
          if (byImport || choice === 'reactivate') {
            // The record exists (inactive): «no existe para actualizar» does not apply.
            for (let i = issues.length - 1; i >= 0; i--) if (issues[i].code === 'not_found_for_update') issues.splice(i, 1);
            update.action = issues.some((i) => i.severity === 'error') ? 'error' : 'update';
            update.existing_id = hit.id;
            // The reactivation patch travels under a reserved key: merged into
            // the data it would overwrite a FieldSpec field (customers'
            // `state` is «Departamento»).
            update.data = { ...(v.data ?? dataOf(row.data)), [IMPORT_REACTIVATE_DATA_KEY]: { ...ctx.lookup.reactivate } };
            update.raw = { ...readRaw(row.raw), before: hit.before };
            issues.push(REACTIVATE_ISSUE);
          } else if (choice === 'skip') {
            update.action = 'skip';
            issues.push(INACTIVE_SKIPPED_ISSUE);
          } else {
            personInactive++;
            issues.push(INACTIVE_ISSUE);
          }
        } else {
          issues.push(ARCHIVED_NEW_ISSUE);
        }
        update.status = update.action === 'skip' ? 'warning' : statusOf(issues);
        update.errors = issues;
      }
      return update;
    });
    await this.repo.updateRows(ctx.tenant, ctx.run.id, updates);
    return personInactive;
  }

  /**
   * Batched relation resolver (§3.1 etapa 6, `= ANY($1)` with the explicit
   * tenant): looks up the rows of this pass not resolved yet, remembers the
   * hits and stores each row's active match in `existing_id` (null without
   * one), so a sibling read back from the staging carries it too.
   */
  private async resolvePage(ctx: TableValidationContext, rows: StagingRowRecord[]): Promise<void> {
    const lookup = ctx.lookup;
    if (!lookup) return;
    const pending = rows.filter((r) => !r.excluded && !ctx.hits.has(Number(r.id)));
    if (pending.length === 0) return;
    const keyOfRow = new Map<number, string>();
    for (const row of pending) {
      const key = keyText(dataOf(row.data)[lookup.key_field]);
      if (key) keyOfRow.set(Number(row.id), key);
    }
    const found = keyOfRow.size ? await this.repo.lookup(lookup, ctx.tenant, [...new Set(keyOfRow.values())]) : new Map();
    const updates: StagingRowUpdate[] = [];
    for (const row of pending) {
      const key = keyOfRow.get(Number(row.id));
      const hit = (key ? found.get(key) : undefined) ?? null;
      ctx.hits.set(Number(row.id), hit);
      const existing = hit && !hit.inactive ? hit.id : null;
      if (row.existing_id !== existing) {
        row.existing_id = existing;
        updates.push({ id: row.id, existing_id: existing });
      }
    }
    if (updates.length) await this.repo.updateRows(ctx.tenant, ctx.run.id, updates);
  }

  /** `existing_id` handed to `validateRows`: the resolver's when the target has one. */
  private resolvedExisting(ctx: TableValidationContext, row: StagingRowRecord): number | null {
    if (!ctx.lookup) return row.existing_id;
    const hit = ctx.hits.get(Number(row.id));
    return hit && !hit.inactive ? hit.id : null;
  }

  /**
   * «3 cuentas estaban desactivadas · Reactivarlas · Omitirlas» (§14.5, high
   * impact for accounts only): only for records a PERSON deactivated; one an importer undo
   * deactivated is reactivated without asking (§9.4).
   */
  private async syncReactivationCard(ctx: TableValidationContext, rows: number, complete: boolean): Promise<void> {
    if (ctx.existing && complete) {
      // Nothing is reactivated: a card of another movement has nothing to ask.
      if (!ctx.decisions.reactivate_inactive) await this.decisions.obsolete(ctx.run.id, ctx.table.id, 'reactivate_inactive');
      return;
    }
    if (!ctx.lookup?.reactivate) return;
    if (rows > 0) {
      await this.decisions.ensure(ctx.run, {
        kind: 'reactivate_inactive',
        table_id: ctx.table.id,
        // D13: high impact is only stock and accounting. Customers and
        // suppliers keep the card (it still holds «Importar») without
        // blocking «Listo».
        impact: ctx.lookup.entity === 'chart_of_accounts' ? 'high' : 'low',
        options: REACTIVATE_OPTIONS,
        details: complete ? { rows } : undefined,
      });
    } else if (complete && !ctx.decisions.reactivate_inactive) {
      await this.decisions.obsolete(ctx.run.id, ctx.table.id, 'reactivate_inactive');
    }
  }
}
