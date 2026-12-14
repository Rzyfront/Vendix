import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../../../../common/audit/audit.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { DEFERRED_CHOICE_PREFIX, UNSUPPORTED_CHOICE_PREFIX } from './classifier-level';
import { IMPORT_IGNORE_COLUMN } from './target-labels';
import { cascadeTableRef } from './cascade.types';
import type { CascadeFormatOp, CascadeRunResult, CascadeTableResult } from './cascade.types';
import type { MovementKind } from '../../contracts/imports-contract';

/**
 * Writes the cascade outcome of one analysis (§4.3 «el análisis es
 * idempotente por fuente»):
 *
 * - `import_tables` by upsert on `(run_id, source_id, table_key)`: analysing
 *   again (job retry, «Reintentar análisis») never creates new tables.
 * - `import_decisions` of each table: the previous ones become `obsolete`
 *   and the new ones are created; a choice the PERSON already made for the
 *   same card (kind + column position) is kept (`chosen_by = 'user'`), even
 *   when the new analysis decided that part alone (e.g. the store cache):
 *   the card is carried over and the table follows the person (movement,
 *   column). The person's TARGET is not followed here: `ImportCascadeService.run`
 *   reads it first (`personTargets`) and classifies the table for it, so its
 *   movement card, columns and formats belong to that target. Choices made
 *   under another target (movement or column) are not carried over.
 * - Tables of the same sources that the new analysis no longer finds become
 *   `skipped` and their decisions `obsolete` (never loaded, never shown).
 * - `classifier_payload` keeps the masked payload that went out (§3.4 rule
 *   12) and `audit_logs.metadata` its sha256 (the trace that stays, D15).
 *
 * Runs inside the job's tenant context (`runIsolated`): every query goes
 * through `StorePrismaService`, with `store_id` explicit as well.
 *
 * JSON shapes (read by u2-04 / u5-03):
 * - `column_map`: `{ column_index, header, field, confidence, decided_by, split_of? }[]`.
 * - `decided_by`: `{ target, movement, notices, cache_hit?, derived?, deferred?, classifier_payload_sha256? }`.
 * - `import_decisions.suggested`: `{ value, column_index, split_of?, target_key,
 *   confidence, details }` (`value: null` and `suggested_by: null` = «Elige
 *   tú»); `chosen`: `{ value }`. Never a header nor a value: the table lives
 *   as long as the store (§4.2 rule 3, §4.4, D15); the view names the column
 *   from `column_map` while it exists.
 * - `layout_ops` (§7.6 / §7.7, by column index only): `{ op: 'split', col,
 *   separator }` (`separator` = `;` `|` tab, or `{ text: '<literal>' }`) and
 *   `{ op: 'parse', col, date_order? | decimal? | unit? }`, with `suggested_by:
 *   'rule' | 'classifier'`; ops without `suggested_by` (made by hand) survive
 *   a re-analysis and win over a suggestion on the same column.
 */

export interface CascadePersistRun {
  run_id: number;
  run_public_id: string;
  store_id: number;
  organization_id: number;
  user_id?: number;
}

const TABLE_STATUS: Readonly<Record<CascadeTableResult['status'], string>> = {
  classified: 'pending',
  pending_ai: 'pending_ai',
  deferred: 'deferred',
  unsupported: 'unsupported',
};

interface LayoutOp {
  op: string;
  col?: number;
  suggested_by?: string;
  [key: string]: unknown;
}

/** Separators of §7.6 stored as such; any other literal goes as `{ text }`. */
const PLAIN_SEPARATORS = new Set([';', '|', '\t']);

/** The cascade op as `layout_ops` stores it: column index, never the header. */
function layoutOpOf(op: CascadeFormatOp): LayoutOp {
  const col = op.column_index;
  switch (op.op) {
    case 'split':
      return { op: 'split', col, separator: PLAIN_SEPARATORS.has(op.pattern) ? op.pattern : { text: op.pattern } };
    case 'date_order':
      return { op: 'parse', col, date_order: op.order };
    case 'decimal_separator':
      return { op: 'parse', col, decimal: op.separator };
    case 'unit':
      return { op: 'parse', col, unit: op.unit };
  }
}

/** Statuses of a table that a new analysis may still mark `skipped`. */
const RE_ANALYSABLE_STATUSES = ['pending', 'pending_ai', 'rereading', 'ready', 'deferred', 'unsupported'];
/** Kinds whose card is carried over without a column. */
const TABLE_KINDS = new Set(['target', 'movement']);

interface KeptChoice {
  kind: string;
  /** `column_index` (or `split_of` + `null` index) key of the card, `''` for table cards. */
  column: string;
  value: string;
}

function json(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

/** Column position of a card / column_map entry: `3`, or `~3` for the new column of a split of 3. */
function columnRef(index: number | null | undefined, splitOf?: number | null): string {
  if (typeof index === 'number') return String(index);
  if (typeof splitOf === 'number') return `~${splitOf}`;
  return '';
}

function decisionKey(kind: string, column: string): string {
  return `${kind}|${column}`;
}

function suggestedField<T>(value: unknown, key: string, type: 'number' | 'string'): T | null {
  const v = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return typeof v === type ? (v as T) : null;
}

function suggestedColumnRef(value: unknown): string {
  return columnRef(suggestedField<number>(value, 'column_index', 'number'), suggestedField<number>(value, 'split_of', 'number'));
}

/** What the table IS after the analysis, in the values of a target card. */
function tableOutcome(table: CascadeTableResult): string | null {
  if (table.status === 'deferred' && table.deferred_kind) return `${DEFERRED_CHOICE_PREFIX}${table.deferred_kind}`;
  if (table.status === 'unsupported' && table.unsupported_kind) return `${UNSUPPORTED_CHOICE_PREFIX}${table.unsupported_kind}`;
  return table.target.key;
}

/** Tries of the compare-and-set on `import_runs.ai_usage`. */
const K_COUNTER_ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** `ai_usage.classifier_calls` as a non-negative integer (0 when absent). */
function classifierCalls(usage: unknown): number {
  const raw = isRecord(usage) ? Number(usage.classifier_calls) : 0;
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function chosenValue(value: unknown): string | null {
  return value && typeof value === 'object' && typeof (value as { value?: unknown }).value === 'string'
    ? (value as { value: string }).value
    : null;
}

@Injectable()
export class ImportCascadePersistenceService {
  private readonly logger = new Logger(ImportCascadePersistenceService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /** Persists every table; returns `table_id` (cascade) → `import_tables.id`. */
  async persist(run: CascadePersistRun, result: CascadeRunResult): Promise<Map<string, bigint>> {
    const ids = new Map<string, bigint>();
    for (const table of result.tables) {
      const id = await this.upsertTable(run, table, ids);
      ids.set(table.table_id, id);
      const kept = await this.replaceDecisions(run, id, table);
      if (kept.length) await this.followPerson(run, id, table, kept);
      if (table.classifier_payload_sha256) await this.auditPayload(run, id, table);
    }
    await this.skipStaleTables(run, result, ids);
    return ids;
  }

  /**
   * Targets the person chose in Revisar for tables of this run (live
   * `target` cards resolved by `user`), by `cascadeTableRef`. Read before a
   * re-analysis so the cascade classifies each table for that target.
   */
  async personTargets(
    run: CascadePersistRun,
    tables: readonly { source_id: number; table_key: string }[],
  ): Promise<Record<string, string>> {
    const sources = [...new Set(tables.map((t) => t.source_id))];
    if (!sources.length) return {};
    const rows = await this.prisma.import_tables.findMany({
      where: { run_id: run.run_id, store_id: run.store_id, source_id: { in: sources } },
      select: { id: true, source_id: true, table_key: true },
    });
    const wanted = new Set(tables.map((t) => cascadeTableRef(t.source_id, t.table_key)));
    const refById = new Map<bigint, string>();
    for (const row of rows as { id: bigint; source_id: number; table_key: string }[]) {
      const ref = cascadeTableRef(row.source_id, row.table_key);
      if (wanted.has(ref)) refById.set(row.id, ref);
    }
    if (!refById.size) return {};
    const decisions = await this.prisma.import_decisions.findMany({
      where: {
        run_id: run.run_id,
        store_id: run.store_id,
        table_id: { in: [...refById.keys()] },
        kind: 'target',
        chosen_by: 'user',
        status: 'resolved',
      },
      select: { table_id: true, chosen: true },
    });
    const out: Record<string, string> = {};
    for (const d of decisions as { table_id: bigint; chosen: unknown }[]) {
      const ref = refById.get(d.table_id);
      const value = chosenValue(d.chosen);
      if (ref && value) out[ref] = value;
    }
    return out;
  }

  /** K calls the run already made (`import_runs.ai_usage.classifier_calls`): the per-run ceiling (§3.3). */
  async kCallsUsed(run: CascadePersistRun): Promise<number> {
    const row = await this.prisma.import_runs.findFirst({
      where: { id: run.run_id, store_id: run.store_id },
      select: { ai_usage: true },
    });
    return classifierCalls(row?.ai_usage);
  }

  /**
   * Adds this analysis' K calls to `import_runs.ai_usage.classifier_calls`.
   * Compare-and-set on the whole `ai_usage` (other lanes write its other
   * keys), retried a few times; a lost update only logs, never fails the run.
   */
  async addKCalls(run: CascadePersistRun, calls: number): Promise<void> {
    for (let attempt = 0; attempt < K_COUNTER_ATTEMPTS; attempt++) {
      const row = await this.prisma.import_runs.findFirst({
        where: { id: run.run_id, store_id: run.store_id },
        select: { ai_usage: true },
      });
      if (!row) return;
      const usage = isRecord(row.ai_usage) ? row.ai_usage : {};
      const next = { ...usage, classifier_calls: classifierCalls(usage) + calls };
      const updated = await this.prisma.import_runs.updateMany({
        where: { id: run.run_id, store_id: run.store_id, ai_usage: { equals: row.ai_usage as Prisma.InputJsonValue } },
        data: { ai_usage: next as Prisma.InputJsonValue },
      });
      if (updated.count > 0) return;
    }
    this.logger.warn(`IMPORT_CASCADE_K_COUNTER_LOST run=${run.run_public_id} calls=${calls}`);
  }

  /** The table follows the movement / columns the person chose (carried over by `replaceDecisions`). */
  private async followPerson(
    run: CascadePersistRun,
    tableId: bigint,
    table: CascadeTableResult,
    kept: readonly KeptChoice[],
  ): Promise<void> {
    const data: Record<string, unknown> = {};
    const movement = kept.find((c) => c.kind === 'movement');
    if (movement && movement.value !== table.movement.kind) data.movement = movement.value;
    const columns = new Map(kept.filter((c) => c.kind === 'column' && c.column).map((c) => [c.column, c.value]));
    // Stock column inside a non-inventory table (§5.3.2 b): the chosen movement
    // lives in `column_map[col].movement`; «No es stock» leaves it unmapped.
    const stock = new Map(kept.filter((c) => c.kind === 'column_movement' && c.column).map((c) => [c.column, c.value]));
    if (columns.size || stock.size) {
      data.column_map = json(
        this.columnMap(table).map((c) => {
          const ref = columnRef(c.column_index, c.split_of);
          let entry: ReturnType<ImportCascadePersistenceService['columnMap']>[number] = c;
          if (columns.has(ref)) {
            entry = {
              ...entry,
              field: columns.get(ref) === IMPORT_IGNORE_COLUMN ? null : columns.get(ref)!,
              confidence: null,
              decided_by: 'user',
            };
          }
          if (stock.has(ref)) {
            const value = stock.get(ref)!;
            const rest = { ...entry };
            delete rest.movement;
            entry =
              value === IMPORT_IGNORE_COLUMN
                ? { ...rest, field: null, confidence: null, decided_by: 'user' }
                : { ...rest, movement: value as MovementKind, decided_by: 'user' };
          }
          return entry;
        }),
      );
    }
    if (!Object.keys(data).length) return;
    await this.prisma.import_tables.updateMany({
      where: { id: tableId, run_id: run.run_id, store_id: run.store_id },
      data,
    });
  }

  /** Tables of the analysed sources the new analysis no longer finds. */
  private async skipStaleTables(run: CascadePersistRun, result: CascadeRunResult, ids: Map<string, bigint>): Promise<void> {
    const sources = [...new Set(result.tables.map((t) => t.source_id))];
    if (!sources.length) return;
    const current = [...ids.values()];
    const stale = await this.prisma.import_tables.findMany({
      where: {
        run_id: run.run_id,
        store_id: run.store_id,
        source_id: { in: sources },
        id: { notIn: current },
        is_manual: false,
        status: { in: RE_ANALYSABLE_STATUSES },
      },
      select: { id: true },
    });
    const staleIds = stale.map((t: { id: bigint }) => t.id);
    if (!staleIds.length) return;
    await this.prisma.import_tables.updateMany({
      where: { id: { in: staleIds }, run_id: run.run_id, store_id: run.store_id },
      data: { status: 'skipped' },
    });
    await this.prisma.import_decisions.updateMany({
      where: { table_id: { in: staleIds }, run_id: run.run_id, store_id: run.store_id, status: { not: 'obsolete' } },
      data: { status: 'obsolete' },
    });
  }

  private columnMap(table: CascadeTableResult) {
    return table.column_map.map((c) => ({
      column_index: c.column_index,
      header: c.column,
      field: c.field,
      confidence: c.confidence,
      decided_by: c.decided_by,
      ...(c.movement ? { movement: c.movement } : {}),
      ...(c.split_of !== undefined ? { split_of: c.split_of } : {}),
    }));
  }

  private layoutOps(table: CascadeTableResult, existing: unknown): LayoutOp[] {
    const manual = (Array.isArray(existing) ? (existing as LayoutOp[]) : []).filter(
      (op) => op && typeof op === 'object' && !op.suggested_by,
    );
    const byClassifier = new Set(
      table.decisions
        .filter((d) => d.kind === 'format' && d.suggested_by === 'classifier' && d.status === 'resolved')
        .map((d) => d.column_index),
    );
    const suggested = table.format_ops
      .map((op) => ({ ...layoutOpOf(op), suggested_by: byClassifier.has(op.column_index) ? 'classifier' : 'rule' }))
      .filter((op) => !manual.some((m) => m.col === op.col && m.op === op.op));
    return [...manual, ...suggested];
  }

  private tableData(table: CascadeTableResult, existingLayout: unknown, ids: ReadonlyMap<string, bigint>) {
    const layout = this.layoutOps(table, existingLayout);
    return {
      locator: table.locator.slice(0, 120),
      target_key: table.target.key,
      movement: table.movement.kind,
      source_system: table.source_system?.slice(0, 32) ?? null,
      column_map: json(this.columnMap(table)),
      decided_by: json({
        target: table.target,
        movement: table.movement,
        notices: table.notices,
        ...(table.cache_hit ? { cache_hit: table.cache_hit } : {}),
        ...(table.derived
          ? {
              derived: {
                // `import_tables.id` of the parent (persisted first), as text.
                from_table_id: ids.get(table.derived.from_table_id)?.toString() ?? null,
                match_by: table.derived.match_by,
                on_missing: table.derived.on_missing,
                // Column indexes, never headers (no personal data in decided_by).
                from_columns: table.column_map.map((c) => c.column_index),
              },
            }
          : {}),
        ...(table.deferred ? { deferred: { label_key: table.deferred.label_key, route: table.deferred.route } } : {}),
        ...(table.classifier_payload_sha256
          ? { classifier_payload_sha256: table.classifier_payload_sha256 }
          : {}),
      }),
      confidence:
        table.target.confidence === null || table.target.confidence === undefined
          ? null
          : new Prisma.Decimal(Math.max(0, Math.min(1, table.target.confidence)).toFixed(3)),
      status: TABLE_STATUS[table.status],
      deferred_kind: table.deferred_kind ?? null,
      unsupported_kind: table.unsupported_kind ?? null,
      layout_ops: layout.length ? json(layout) : Prisma.DbNull,
      classifier_payload: table.classifier_payload ? json(table.classifier_payload) : Prisma.DbNull,
    };
  }

  /**
   * Upsert by `(run_id, source_id, table_key)` through the scoped client.
   * Precondition (§13.3, owned by u2-03 / u2-04): the run is still in
   * analysis or review; a frozen run (`applying` / `applied`) is never
   * re-analysed, so this does not read the run state.
   */
  private async upsertTable(
    run: CascadePersistRun,
    table: CascadeTableResult,
    ids: ReadonlyMap<string, bigint>,
  ): Promise<bigint> {
    const where = {
      run_id: run.run_id,
      store_id: run.store_id,
      source_id: table.source_id,
      table_key: table.table_key,
    };
    const find = () =>
      this.prisma.import_tables.findFirst({ where, select: { id: true, layout_ops: true } });
    const existing = await find();
    if (existing) {
      await this.prisma.import_tables.updateMany({
        where: { id: existing.id, run_id: run.run_id, store_id: run.store_id },
        data: this.tableData(table, existing.layout_ops, ids),
      });
      return existing.id;
    }
    try {
      const created = await this.prisma.import_tables.create({
        data: {
          ...this.tableData(table, null, ids),
          run_id: run.run_id,
          store_id: run.store_id,
          organization_id: run.organization_id,
          source_id: table.source_id,
          table_key: table.table_key,
        },
        select: { id: true },
      });
      return created.id;
    } catch (err) {
      // A concurrent attempt created it: same row, update it.
      if ((err as { code?: string })?.code !== 'P2002') throw err;
      const row = await find();
      if (!row) throw err;
      await this.prisma.import_tables.updateMany({
        where: { id: row.id, run_id: run.run_id, store_id: run.store_id },
        data: this.tableData(table, row.layout_ops, ids),
      });
      return row.id;
    }
  }

  /**
   * Replaces the decisions of a table and returns the person's choices that
   * were kept: on the matching new card, or carried over as their own card
   * when the new analysis has none for it (target / movement, or a column
   * the table still has).
   */
  private async replaceDecisions(
    run: CascadePersistRun,
    tableId: bigint,
    table: CascadeTableResult,
  ): Promise<KeptChoice[]> {
    const drafts = table.decisions;
    const columnRefs = new Set(table.column_map.map((c) => columnRef(c.column_index, c.split_of)));
    const outcome = tableOutcome(table);
    const movements = new Set<string>([table.movement.kind, ...table.movement.alternatives].filter((m): m is NonNullable<typeof m> => !!m));
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const previous = await tx.import_decisions.findMany({
        where: { run_id: run.run_id, store_id: run.store_id, table_id: tableId, status: { not: 'obsolete' } },
        select: {
          id: true,
          kind: true,
          impact: true,
          options: true,
          suggested: true,
          suggested_by: true,
          chosen: true,
          chosen_by: true,
          chosen_at: true,
          status: true,
        },
      });
      const userChoices = new Map<string, { value: string; at: Date | null; row: (typeof previous)[number] }>();
      for (const d of previous) {
        const value = chosenValue(d.chosen);
        if (d.chosen_by === 'user' && d.status === 'resolved' && value)
          userChoices.set(decisionKey(d.kind, suggestedColumnRef(d.suggested)), { value, at: d.chosen_at, row: d });
      }
      if (previous.length) {
        await tx.import_decisions.updateMany({
          where: { id: { in: previous.map((d) => d.id) }, run_id: run.run_id, store_id: run.store_id },
          data: { status: 'obsolete' },
        });
      }
      const kept: KeptChoice[] = [];
      const base = { run_id: run.run_id, store_id: run.store_id, organization_id: run.organization_id, table_id: tableId };
      const data: Prisma.import_decisionsCreateManyInput[] = drafts.map((draft) => {
        const column = columnRef(draft.column_index, draft.split_of);
        const key = decisionKey(draft.kind, column);
        const choice = userChoices.get(key);
        const keep = !!choice && draft.options.some((o) => o.value === choice.value);
        if (choice) userChoices.delete(key);
        if (keep) kept.push({ kind: draft.kind, column, value: choice!.value });
        return {
          ...base,
          kind: draft.kind,
          impact: draft.impact,
          options: json(draft.options),
          // Ids, field keys and codes only: never the header (§4.2 rule 3, D15).
          suggested: json({
            value: draft.suggested,
            column_index: draft.column_index ?? null,
            ...(draft.split_of !== undefined ? { split_of: draft.split_of } : {}),
            target_key: table.target.key,
            confidence: draft.confidence ?? null,
            details: draft.details ?? null,
          }),
          suggested_by: draft.suggested_by,
          chosen: keep ? json({ value: choice!.value }) : draft.chosen ? json({ value: draft.chosen }) : Prisma.DbNull,
          chosen_by: keep ? 'user' : draft.chosen_by,
          chosen_at: keep ? choice!.at ?? new Date() : draft.chosen ? new Date() : null,
          status: keep ? 'resolved' : draft.status,
        };
      });
      // The new analysis decided alone what the person had chosen: keep it.
      // Only what still fits the table: the same target (a choice made under
      // another target means nothing for this one), a movement it allows, a
      // column it still has.
      for (const choice of userChoices.values()) {
        const column = suggestedColumnRef(choice.row.suggested);
        const sameTarget = suggestedField<string>(choice.row.suggested, 'target_key', 'string') === table.target.key;
        let carry: boolean;
        if (choice.row.kind === 'target') carry = choice.value === outcome;
        else if (choice.row.kind === 'movement') carry = sameTarget && movements.has(choice.value);
        else carry = column !== '' && !TABLE_KINDS.has(choice.row.kind) && sameTarget && columnRefs.has(column);
        if (!carry) {
          if (choice.row.kind === 'target')
            this.logger.warn(`IMPORT_CASCADE_PERSON_TARGET_NOT_FOLLOWED run=${run.run_public_id} table=${tableId}`);
          continue;
        }
        kept.push({ kind: choice.row.kind, column, value: choice.value });
        data.push({
          ...base,
          kind: choice.row.kind,
          impact: choice.row.impact,
          options: json(choice.row.options),
          suggested: choice.row.suggested === null ? Prisma.DbNull : json(choice.row.suggested),
          suggested_by: choice.row.suggested_by,
          chosen: json({ value: choice.value }),
          chosen_by: 'user',
          chosen_at: choice.at ?? new Date(),
          status: 'resolved',
        });
      }
      if (data.length) await tx.import_decisions.createMany({ data });
      return kept;
    });
  }

  private async auditPayload(run: CascadePersistRun, tableId: bigint, table: CascadeTableResult): Promise<void> {
    if (!this.audit) return;
    try {
      await this.audit.log({
        userId: run.user_id,
        storeId: run.store_id,
        organizationId: run.organization_id,
        action: 'import_classifier_call',
        resource: 'import_tables',
        resourceId: Number(tableId),
        metadata: {
          run_public_id: run.run_public_id,
          table_key: table.table_key,
          classifierPayloadSha256: table.classifier_payload_sha256,
        },
      });
    } catch (err) {
      this.logger.warn(`IMPORT_CASCADE_AUDIT_FAILED run=${run.run_public_id}: ${(err as Error)?.message}`);
    }
  }
}
