import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../../../../common/audit/audit.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  isImportTargetKey,
  isImportUnsupportedKind,
  type ImportDeferredKind,
  type ImportFormatOp,
} from '../../contracts/imports-contract';
import { DEFERRED_CHOICE_PREFIX, UNSUPPORTED_CHOICE_PREFIX } from './classifier-level';
import { IMPORT_IGNORE_COLUMN } from './target-labels';
import type { CascadeDecisionDraft, CascadeRunResult, CascadeTableResult } from './cascade.types';

/**
 * Writes the cascade outcome of one analysis (§4.3 «el análisis es
 * idempotente por fuente»):
 *
 * - `import_tables` by upsert on `(run_id, source_id, table_key)`: analysing
 *   again (job retry, «Reintentar análisis») never creates new tables.
 * - `import_decisions` of each table: the previous ones become `obsolete`
 *   and the new ones are created; a choice the PERSON already made for the
 *   same card (kind + column) is kept (`chosen_by = 'user'`), even when the
 *   new analysis decided that part alone (e.g. the store cache): the card is
 *   carried over and the table follows the person (target, movement, column).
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
 * - `import_decisions.suggested`: `{ value, column, confidence, details }`
 *   (`value: null` and `suggested_by: null` = «Elige tú»); `chosen`: `{ value }`.
 * - `layout_ops`: `ImportFormatOp & { suggested_by: 'rule' | 'classifier' }`;
 *   ops without `suggested_by` (made by hand) survive a re-analysis.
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

type LayoutOp = ImportFormatOp & { suggested_by?: string };

/** Statuses of a table that a new analysis may still mark `skipped`. */
const RE_ANALYSABLE_STATUSES = ['pending', 'pending_ai', 'rereading', 'ready', 'deferred', 'unsupported'];
/** Kinds whose card is carried over without a column. */
const TABLE_KINDS = new Set(['target', 'movement']);

interface KeptChoice {
  kind: string;
  column: string | null;
  value: string;
}

function json(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

function decisionKey(kind: string, column: string | null | undefined): string {
  return `${kind}|${column ?? ''}`;
}

function suggestedColumn(value: unknown): string | null {
  return value && typeof value === 'object' && typeof (value as { column?: unknown }).column === 'string'
    ? (value as { column: string }).column
    : null;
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
      const id = await this.upsertTable(run, table);
      ids.set(table.table_id, id);
      const kept = await this.replaceDecisions(run, id, table);
      if (kept.length) await this.followPerson(run, id, table, kept);
      if (table.classifier_payload_sha256) await this.auditPayload(run, id, table);
    }
    await this.skipStaleTables(run, result, ids);
    return ids;
  }

  /** The table follows what the person chose (carried over by `replaceDecisions`). */
  private async followPerson(
    run: CascadePersistRun,
    tableId: bigint,
    table: CascadeTableResult,
    kept: readonly KeptChoice[],
  ): Promise<void> {
    const data: Record<string, unknown> = {};
    const target = kept.find((c) => c.kind === 'target');
    if (target && target.value !== table.target.key) {
      if (isImportTargetKey(target.value)) {
        Object.assign(data, { target_key: target.value, status: TABLE_STATUS.classified, deferred_kind: null, unsupported_kind: null });
      } else if (target.value.startsWith(DEFERRED_CHOICE_PREFIX)) {
        const kind = target.value.slice(DEFERRED_CHOICE_PREFIX.length) as ImportDeferredKind;
        Object.assign(data, { target_key: null, status: TABLE_STATUS.deferred, deferred_kind: kind, unsupported_kind: null });
      } else if (target.value.startsWith(UNSUPPORTED_CHOICE_PREFIX)) {
        const kind = target.value.slice(UNSUPPORTED_CHOICE_PREFIX.length);
        if (isImportUnsupportedKind(kind))
          Object.assign(data, { target_key: null, status: TABLE_STATUS.unsupported, deferred_kind: null, unsupported_kind: kind });
      }
    }
    const movement = kept.find((c) => c.kind === 'movement');
    if (movement && movement.value !== table.movement.kind) data.movement = movement.value;
    const columns = new Map(kept.filter((c) => c.kind === 'column' && c.column).map((c) => [c.column!, c.value]));
    if (columns.size) {
      data.column_map = json(
        this.columnMap(table).map((c) =>
          columns.has(c.header)
            ? {
                ...c,
                field: columns.get(c.header) === IMPORT_IGNORE_COLUMN ? null : columns.get(c.header)!,
                confidence: null,
                decided_by: 'user',
              }
            : c,
        ),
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
        .map((d) => d.column),
    );
    const suggested = table.format_ops
      .filter((op) => !manual.some((m) => m.column === op.column && m.op === op.op))
      .map((op) => ({ ...op, suggested_by: byClassifier.has(op.column) ? 'classifier' : 'rule' }));
    return [...manual, ...suggested];
  }

  private tableData(table: CascadeTableResult, existingLayout: unknown) {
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
                from_table_id: table.derived.from_table_id,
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

  /** Upsert by `(run_id, source_id, table_key)` through the scoped client. */
  private async upsertTable(run: CascadePersistRun, table: CascadeTableResult): Promise<bigint> {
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
        data: this.tableData(table, existing.layout_ops),
      });
      return existing.id;
    }
    try {
      const created = await this.prisma.import_tables.create({
        data: {
          ...this.tableData(table, null),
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
        data: this.tableData(table, row.layout_ops),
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
    const headers = new Set(table.column_map.map((c) => c.column));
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
          userChoices.set(decisionKey(d.kind, suggestedColumn(d.suggested)), { value, at: d.chosen_at, row: d });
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
        const key = decisionKey(draft.kind, draft.column);
        const choice = userChoices.get(key);
        const keep = !!choice && draft.options.some((o) => o.value === choice.value);
        if (choice) userChoices.delete(key);
        if (keep) kept.push({ kind: draft.kind, column: draft.column ?? null, value: choice!.value });
        return {
          ...base,
          kind: draft.kind,
          impact: draft.impact,
          options: json(draft.options),
          suggested: json({
            value: draft.suggested,
            column: draft.column ?? null,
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
      for (const choice of userChoices.values()) {
        const column = suggestedColumn(choice.row.suggested);
        const carry = column === null ? TABLE_KINDS.has(choice.row.kind) : headers.has(column);
        if (!carry) continue;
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
