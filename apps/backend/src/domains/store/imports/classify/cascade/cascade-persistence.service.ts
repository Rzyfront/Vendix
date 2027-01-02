import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../../../../common/audit/audit.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { DEFERRED_CHOICE_PREFIX, UNSUPPORTED_CHOICE_PREFIX } from './classifier-level';
import { IMPORT_CASCADE_NOTICES, IMPORT_IGNORE_COLUMN } from './target-labels';
import { cascadeTableRef } from './cascade.types';
import type { CascadeFormatOp, CascadeRunResult, CascadeTableInput, CascadeTableResult } from './cascade.types';
import type { MovementKind } from '../../contracts/imports-contract';
import { IMPORT_ARCHIVE_PERMISSIONS_KEY } from '../../archive/import-archive-payroll';
import { columnsByHeader, movedRef } from '../../staging/staging-layout';
import { STAGING_REPLACED_BY_KEY, STOCK_HISTORY_KEY } from '../../staging/staging.types';
import { RECEIVED_DOCUMENT_KEY } from '../../extract/xml-ubl-derive/received-xml-delivery';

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
 * - What the person did WITHOUT a card also survives: «Importar esta hoja» /
 *   «Cambiar» (`decided_by.target.decided_by = 'user'`), a table they left out
 *   (stays `skipped`), the movement and the fields set in Columnas.
 * - A corrected file takes over the person's choices of the table it replaces
 *   (`inheritCorrected`).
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
 * - `decided_by`: `{ target, movement, notices, stock_history?, ignored_reason?, cache_hit?, deferred?, classifier_payload_sha256?, received_document? }`.
 * - `row_ledger`: `ImportRowLedger`, row numbers and reasons, never a value.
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
  skipped: 'skipped',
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
/**
 * Cards the cascade writes, and so the only ones it replaces. The rest
 * (repeated rows, inactive records…) belong to the staging, which refreshes
 * them with the rows and keeps the person's answer while the table stays in
 * the same module.
 */
const CASCADE_KINDS: readonly string[] = ['target', 'movement', 'column', 'column_movement', 'format'];
/**
 * What a part of a file shared out by periods takes from the first one: how it
 * is read. Its dates and figures are already written one way (no `format`),
 * and what was answered about the books of some months says nothing of others.
 */
const PERIOD_CARD_KINDS: readonly string[] = ['target', 'movement', 'column', 'column_movement', 'journal_grouping'];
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
  // The cards of the staging name the column by its ref.
  const column = suggestedField<string>(value, 'column', 'string');
  if (column !== null) return column;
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

/** The table as it was before this analysis: what the person set there. */
interface PreviousTable {
  id: bigint;
  status: string;
  target_key: string | null;
  movement: string | null;
  column_map: unknown;
  decided_by: unknown;
  layout_ops: unknown;
}

function decider(decidedBy: unknown, part: 'target' | 'movement'): { key?: unknown; kind?: unknown; decided_by?: unknown } {
  const value = isRecord(decidedBy) ? decidedBy[part] : undefined;
  return isRecord(value) ? value : {};
}

/** A corrected file is another XML: what was registered was the one it replaces. */
function withoutDelivery(decidedBy: unknown): unknown {
  if (!isRecord(decidedBy)) return decidedBy;
  const { [RECEIVED_DOCUMENT_KEY]: _delivery, ...rest } = decidedBy;
  return rest;
}

/** The first part keeps the table of the whole file as replaced; its slices are not. */
function withoutReplaced(decidedBy: unknown): unknown {
  if (!isRecord(decidedBy)) return decidedBy;
  const { [STAGING_REPLACED_BY_KEY]: _replaced, ...rest } = decidedBy;
  return rest;
}

/** The person answered «No importar» for the whole table. */
function leftOutByPerson(previous: PreviousTable | null): boolean {
  if (previous?.status !== 'skipped') return false;
  const target = decider(previous.decided_by, 'target');
  // The cascade also writes `key: null` + `user` (nobody recognised it), with
  // its `confidence`; the person's «No importar» carries none.
  return target.decided_by === 'user' && (target.key ?? null) === null && !('confidence' in target);
}

@Injectable()
export class ImportCascadePersistenceService {
  private readonly logger = new Logger(ImportCascadePersistenceService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /**
   * Persists every table; returns `table_id` (cascade) → `import_tables.id`.
   * `only_these`: the other tables of those sources are not stale.
   */
  async persist(run: CascadePersistRun, result: CascadeRunResult, opts: { only_these?: boolean } = {}): Promise<Map<string, bigint>> {
    const ids = new Map<string, bigint>();
    for (const table of result.tables) {
      const id = await this.persistTable(run, table);
      ids.set(table.table_id, id);
      if (table.classifier_payload_sha256) await this.auditPayload(run, id, table);
    }
    if (!opts.only_these) await this.skipStaleTables(run, result, ids);
    return ids;
  }

  /**
   * One table, its cards and what the person had set there, all or nothing:
   * a worker killed between the new mapping and the person's choices would
   * leave a retry with nothing to restore them from.
   */
  private async persistTable(run: CascadePersistRun, table: CascadeTableResult): Promise<bigint> {
    const write = () =>
      this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const { id, previous } = await this.upsertTable(tx, run, table);
        const { kept, asked } = await this.replaceDecisions(tx, run, id, table, previous?.target_key ?? null);
        const uncarded = this.uncardedChoices(table, previous, kept, asked);
        if (uncarded.length) await this.answerCards(tx, run, id, uncarded);
        const choices = [...kept, ...uncarded];
        if (choices.length) {
          await this.followPerson(tx, run, id, { ...table, notices: this.noticesLeft(table, choices) }, choices, previous);
        }
        if (leftOutByPerson(previous)) await this.keepLeftOut(tx, run, id, previous!);
        return id;
      }) as Promise<bigint>;
    try {
      return await write();
    } catch (err) {
      // A concurrent attempt created it: same row, update it.
      if ((err as { code?: string })?.code !== 'P2002') throw err;
      return write();
    }
  }

  /**
   * Starts each table of a corrected file (`corrects`) from what the person
   * decided in the table it replaces, before anything is classified. The new
   * row is born as that table was — with its cards, its columns found again
   * by header — so the analysis keeps those choices exactly as when it reads
   * the same file again. What the levels decided there is decided anew. A
   * table that already exists (job retry, a first try without room in the
   * staging) is left as it is, unless the person touched the old one later.
   */
  async inheritCorrected(run: CascadePersistRun, tables: readonly CascadeTableInput[]): Promise<void> {
    for (const table of tables) {
      if (table.corrects === undefined) continue;
      const where = { run_id: run.run_id, store_id: run.store_id };
      const key = { source_id: table.source_id, table_key: table.table_key };
      const from = table.corrects_period ? { ...where, run_id: table.corrects_period.run_id } : where;
      const mine = (await this.prisma.import_tables.findFirst({
        where: { ...where, ...key },
        select: { id: true, updated_at: true },
      })) as { id: bigint; updated_at: Date } | null;
      const old = (await this.prisma.import_tables.findFirst({
        where: { ...from, id: table.corrects },
        select: {
          id: true,
          status: true,
          target_key: true,
          movement: true,
          column_map: true,
          decided_by: true,
          layout_ops: true,
          updated_at: true,
        },
      })) as (PreviousTable & { updated_at: Date }) | null;
      if (!old || (mine && mine.updated_at >= old.updated_at)) continue;
      const cards = await this.prisma.import_decisions.findMany({
        where: {
          ...from,
          table_id: old.id,
          status: { not: 'obsolete' },
          ...(table.corrects_period ? { kind: { in: [...PERIOD_CARD_KINDS] } } : {}),
        },
        select: {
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
      const entries = (Array.isArray(old.column_map) ? old.column_map : []).filter(isRecord);
      const at = columnsByHeader(entries, table.table?.columns ?? []);
      const moved = <T extends Record<string, unknown>>(value: T, prop: string): T | null => {
        if (typeof value[prop] !== 'number') return value;
        const index = at.get(value[prop] as number);
        return index === undefined ? null : { ...value, [prop]: index };
      };
      const columns = entries.flatMap((e) => {
        const entry = moved(e, typeof e.column_index === 'number' ? 'column_index' : 'split_of');
        return entry ? [entry] : [];
      });
      const layout = (Array.isArray(old.layout_ops) ? old.layout_ops : []).filter(isRecord).flatMap((op) => {
        const next = !op.suggested_by && typeof op.col === 'number' ? moved(op, 'col') : null;
        return next ? [next] : [];
      });
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        // Left out with all of a big file (u6-12), not by itself: the corrected one is decided anew.
        const { target, ...others } = isRecord(old.decided_by) ? old.decided_by : ({} as Record<string, unknown>);
        const keptWhole = isRecord(target) && target.kept_whole === true;
        const decided = keptWhole ? others : old.decided_by;
        const inherited = {
          status: table.corrects_period || keptWhole ? 'pending' : old.status,
          target_key: old.target_key,
          movement: old.movement,
          column_map: json(columns),
          decided_by: decided === null ? Prisma.DbNull : json(withoutDelivery(table.corrects_period ? withoutReplaced(decided) : decided)),
          layout_ops: layout.length ? json(layout) : Prisma.DbNull,
        };
        if (mine) {
          await tx.import_tables.updateMany({ where: { ...where, id: mine.id }, data: inherited });
          await tx.import_decisions.updateMany({
            where: { ...where, table_id: mine.id, status: { not: 'obsolete' } },
            data: { status: 'obsolete' },
          });
        }
        const created = mine ?? (await tx.import_tables.create({
          data: {
            ...where,
            ...key,
            ...inherited,
            organization_id: run.organization_id,
            locator: table.locator.slice(0, 120),
            layout: 'grid',
          },
          select: { id: true },
        }));
        const data = (cards as Record<string, unknown>[]).flatMap((card) => {
          const ref = suggestedColumnRef(card.suggested);
          const about = card.suggested as Record<string, unknown>;
          let suggested: unknown = about;
          if (ref && typeof about.column === 'string') {
            const column = movedRef(ref, at);
            suggested = column === null ? null : { ...about, column };
          } else if (ref) {
            suggested = moved(about, ref.startsWith('~') ? 'split_of' : 'column_index');
          }
          if (ref && !suggested) return [];
          return [
            {
              ...card,
              ...where,
              organization_id: run.organization_id,
              table_id: created.id,
              options: json(card.options),
              suggested: suggested === null ? Prisma.DbNull : json(suggested),
              chosen: card.chosen === null ? Prisma.DbNull : json(card.chosen),
            },
          ];
        });
        if (data.length) await tx.import_decisions.createMany({ data: data as unknown as Prisma.import_decisionsCreateManyInput[] });
      });
    }
  }

  /**
   * Targets the person chose in Revisar for tables of this run (live
   * `target` cards resolved by `user`, or the table itself when it had no
   * card: «Importar esta hoja»), by `cascadeTableRef`. Read before a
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
      select: { id: true, source_id: true, table_key: true, target_key: true, decided_by: true },
    });
    const wanted = new Set(tables.map((t) => cascadeTableRef(t.source_id, t.table_key)));
    const refById = new Map<bigint, string>();
    const out: Record<string, string> = {};
    for (const row of rows as (Pick<PreviousTable, 'id' | 'target_key' | 'decided_by'> & { source_id: number; table_key: string })[]) {
      const ref = cascadeTableRef(row.source_id, row.table_key);
      if (!wanted.has(ref)) continue;
      refById.set(row.id, ref);
      // A table left out keeps its old `target_key`, with `key: null` in `decided_by`.
      const target = decider(row.decided_by, 'target');
      if (row.target_key && target.decided_by === 'user' && target.key === row.target_key) out[ref] = row.target_key;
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

  /**
   * Movement and fields the person set in Columnas or in the table's menu,
   * which leave no card: `decided_by: 'user'` on the table. Only while the
   * table keeps its target. A column without field and `user` is also what an
   * unanswered column looks like, so it counts as «No importar» only when no
   * card asked about it.
   */
  private uncardedChoices(
    table: CascadeTableResult,
    previous: PreviousTable | null,
    kept: readonly KeptChoice[],
    asked: ReadonlySet<string>,
  ): KeptChoice[] {
    if (!previous || !table.target.key || previous.target_key !== table.target.key) return [];
    const done = new Set(kept.map((c) => decisionKey(c.kind, c.column)));
    const out: KeptChoice[] = [];
    const add = (kind: string, column: string, value: string) => {
      const key = decisionKey(kind, column);
      if (!done.has(key)) out.push({ kind, column, value });
    };
    const movements: string[] = [table.movement.kind, ...table.movement.alternatives].filter((m): m is MovementKind => !!m);
    if (
      previous.movement &&
      movements.includes(previous.movement) &&
      decider(previous.decided_by, 'movement').decided_by === 'user'
    ) {
      add('movement', '', previous.movement);
    }
    const refs = new Set(table.column_map.map((c) => columnRef(c.column_index, c.split_of)));
    for (const entry of Array.isArray(previous.column_map) ? previous.column_map : []) {
      if (!isRecord(entry) || entry.decided_by !== 'user') continue;
      const ref = columnRef(entry.column_index as number | null, entry.split_of as number | undefined);
      if (!ref || !refs.has(ref)) continue;
      if (typeof entry.field === 'string') add('column', ref, entry.field);
      else if (!asked.has(decisionKey('column', ref)) && !asked.has(decisionKey('column_movement', ref))) {
        add('column', ref, IMPORT_IGNORE_COLUMN);
      }
    }
    return out;
  }

  /** The notices that still hold after what the person had answered: a doubt they settled is not one. */
  private noticesLeft(table: CascadeTableResult, choices: readonly KeptChoice[]): CascadeTableResult['notices'] {
    const answered = new Map(choices.map((c) => [decisionKey(c.kind, c.column), c.value]));
    const given = (index: number) => {
      const field = answered.get(decisionKey('column', columnRef(index)));
      return field !== undefined && field !== IMPORT_IGNORE_COLUMN;
    };
    const doubts = table.decisions.filter((d) => d.kind === 'format' && d.status === 'open');
    const settled = new Set<string>();
    if (table.supplier_columns?.every(given)) settled.add(IMPORT_CASCADE_NOTICES.supplierColumnNotLoaded);
    if (doubts.length && doubts.every((d) => answered.has(decisionKey('format', columnRef(d.column_index, d.split_of))))) {
      settled.add(IMPORT_CASCADE_NOTICES.doubtfulFormat);
    }
    return table.notices.filter((n) => !settled.has(n.key));
  }

  /** Cards this analysis opened about something the person had already set. */
  private async answerCards(
    db: Prisma.TransactionClient,
    run: CascadePersistRun,
    tableId: bigint,
    choices: readonly KeptChoice[],
  ): Promise<void> {
    const values = new Map(choices.map((c) => [decisionKey(c.kind, c.column), c.value]));
    const open = await db.import_decisions.findMany({
      where: { run_id: run.run_id, store_id: run.store_id, table_id: tableId, status: 'open' },
      select: { id: true, kind: true, suggested: true },
    });
    for (const card of open as { id: bigint; kind: string; suggested: unknown }[]) {
      const value = values.get(decisionKey(card.kind, suggestedColumnRef(card.suggested)));
      if (value === undefined) continue;
      await db.import_decisions.updateMany({
        where: { id: card.id, run_id: run.run_id, store_id: run.store_id },
        data: { status: 'resolved', chosen: json({ value }), chosen_by: 'user', chosen_at: new Date() },
      });
    }
  }

  /** A table the person left out stays out, with its cards closed. */
  private async keepLeftOut(
    db: Prisma.TransactionClient,
    run: CascadePersistRun,
    tableId: bigint,
    previous: PreviousTable,
  ): Promise<void> {
    await db.import_tables.updateMany({
      where: { id: tableId, run_id: run.run_id, store_id: run.store_id },
      data: { status: 'skipped', decided_by: json(previous.decided_by) },
    });
    await db.import_decisions.updateMany({
      where: { table_id: tableId, run_id: run.run_id, store_id: run.store_id, status: 'open' },
      data: { status: 'obsolete' },
    });
  }

  /** The table follows the movement / columns the person chose (carried over by `replaceDecisions`). */
  private async followPerson(
    db: Prisma.TransactionClient,
    run: CascadePersistRun,
    tableId: bigint,
    table: CascadeTableResult,
    kept: readonly KeptChoice[],
    previous: PreviousTable | null,
  ): Promise<void> {
    const movement = kept.find((c) => c.kind === 'movement');
    const data: Record<string, unknown> = {
      ...(movement ? { movement: movement.value } : {}),
      decided_by: json({
        ...this.decidedBy(table, previous),
        ...(movement ? { movement: { kind: movement.value, decided_by: 'user' } } : {}),
      }),
    };
    const columns = new Map(kept.filter((c) => c.kind === 'column' && c.column).map((c) => [c.column, c.value]));
    const taken = new Set([...columns.values()].filter((field) => field !== IMPORT_IGNORE_COLUMN));
    // Stock column inside a non-inventory table (§5.3.2 b): the chosen movement
    // lives in `column_map[col].movement`; «No es stock» leaves it unmapped.
    const stock = new Map(kept.filter((c) => c.kind === 'column_movement' && c.column).map((c) => [c.column, c.value]));
    // «Relacionar con…» has no card of its own: it follows its column.
    const relations = new Map(
      ((previous?.target_key === table.target.key ? (previous?.column_map ?? []) : []) as unknown[])
        .filter((e): e is Record<string, unknown> => isRecord(e) && !!e.relation && e.decided_by === 'user')
        .map((e) => [columnRef(e.column_index as number | null, e.split_of as number | undefined), e]),
    );
    if (columns.size || stock.size) {
      data.column_map = json(
        this.columnMap(table, previous).map((c) => {
          const ref = columnRef(c.column_index, c.split_of);
          let entry: ReturnType<ImportCascadePersistenceService['columnMap']>[number] = c;
          if (columns.has(ref)) {
            entry = {
              ...entry,
              field: columns.get(ref) === IMPORT_IGNORE_COLUMN ? null : columns.get(ref)!,
              confidence: null,
              decided_by: 'user',
            };
          } else if (entry.field && taken.has(entry.field)) {
            // A field goes to one column: the person gave it to another one.
            entry = { ...entry, field: null, confidence: null, decided_by: 'user' };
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
          const related = relations.get(ref);
          return related && entry.field && related.field === entry.field ? { ...entry, relation: related.relation } : entry;
        }),
      );
    }
    await db.import_tables.updateMany({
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

  private columnMap(table: CascadeTableResult, previous: PreviousTable | null = null) {
    const parts = this.partsByHand(table, previous);
    const taken = new Set(parts.map((p) => p.field).filter(Boolean));
    const columns = table.column_map.map((c) => ({
      column_index: c.column_index,
      header: c.column,
      // A field goes to one column: the person gave it to a part of a split.
      field: c.field && taken.has(c.field) ? null : c.field,
      confidence: c.confidence,
      decided_by: c.decided_by as string,
      ...(c.movement ? { movement: c.movement } : {}),
      ...(c.split_of !== undefined ? { split_of: c.split_of } : {}),
      ...(c.history ? { history: true } : {}),
    }));
    return [...columns, ...(parts as unknown as typeof columns)];
  }

  /** Columns of the splits made by hand: the op survives the analysis, and so do they. */
  private partsByHand(table: CascadeTableResult, previous: PreviousTable | null): Record<string, unknown>[] {
    if (!previous || previous.target_key !== table.target.key) return [];
    const split = new Set(
      (Array.isArray(previous.layout_ops) ? (previous.layout_ops as LayoutOp[]) : [])
        .filter((op) => op?.op === 'split' && !op.suggested_by)
        .map((op) => op.col),
    );
    const known = new Set(table.column_map.map((c) => c.split_of).filter((of) => of !== undefined));
    return (Array.isArray(previous.column_map) ? previous.column_map : [])
      .filter(isRecord)
      .filter((c) => typeof c.split_of === 'number' && split.has(c.split_of) && !known.has(c.split_of));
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

  private decidedBy(table: CascadeTableResult, previous: PreviousTable | null) {
    const byHand = this.layoutOps(table, previous?.layout_ops ?? null).some((op) => !op.suggested_by && op.op === 'header_row');
    return {
      target: table.target,
      movement: table.movement,
      notices: table.notices,
      // With a layout set by hand (its header row) the analysis read other columns: Revisar looks again.
      ...(table.stock_history !== undefined && !byHand ? { [STOCK_HISTORY_KEY]: table.stock_history } : {}),
      ...(table.ignored_reason ? { ignored_reason: table.ignored_reason } : {}),
      ...(table.cache_hit ? { cache_hit: table.cache_hit } : {}),
      ...(table.deferred ? { deferred: { label_key: table.deferred.label_key, ...(table.deferred.route ? { route: table.deferred.route } : {}) } } : {}),
      ...(table.classifier_payload_sha256
        ? { classifier_payload_sha256: table.classifier_payload_sha256 }
        : {}),
      // «Registrar en Documentos recibidos» already answered for this XML: reading it again changes nothing.
      ...(isRecord(previous?.decided_by) && previous!.decided_by[RECEIVED_DOCUMENT_KEY]
        ? { [RECEIVED_DOCUMENT_KEY]: previous!.decided_by[RECEIVED_DOCUMENT_KEY] }
        : {}),
      // A list of employees moved by hand to another module; `is_payroll` alone asks for more.
      ...(this.keepsPermission(table, previous)
        ? { [IMPORT_ARCHIVE_PERMISSIONS_KEY]: (previous!.decided_by as Record<string, unknown>)[IMPORT_ARCHIVE_PERMISSIONS_KEY] }
        : {}),
    };
  }

  private keepsPermission(table: CascadeTableResult, previous: PreviousTable | null): boolean {
    return !table.is_payroll && isRecord(previous?.decided_by) && Array.isArray(previous!.decided_by[IMPORT_ARCHIVE_PERMISSIONS_KEY]);
  }

  private tableData(table: CascadeTableResult, previous: PreviousTable | null) {
    const layout = this.layoutOps(table, previous?.layout_ops ?? null);
    return {
      locator: table.locator.slice(0, 120),
      target_key: table.target.key,
      movement: table.movement.kind,
      source_system: table.source_system?.slice(0, 32) ?? null,
      column_map: json(this.columnMap(table, previous)),
      decided_by: json(this.decidedBy(table, previous)),
      confidence:
        table.target.confidence === null || table.target.confidence === undefined
          ? null
          : new Prisma.Decimal(Math.max(0, Math.min(1, table.target.confidence)).toFixed(3)),
      status: TABLE_STATUS[table.status],
      deferred_kind: table.deferred_kind ?? null,
      unsupported_kind: table.unsupported_kind ?? null,
      is_payroll: table.is_payroll || this.keepsPermission(table, previous),
      // Together: a file read again without its total no longer has it.
      ...(table.row_ledger
        ? { row_ledger: json(table.row_ledger), source_totals: table.source_totals ? json(table.source_totals) : Prisma.DbNull }
        : {}),
      layout: 'grid',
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
    db: Prisma.TransactionClient,
    run: CascadePersistRun,
    table: CascadeTableResult,
  ): Promise<{ id: bigint; previous: PreviousTable | null }> {
    const where = {
      run_id: run.run_id,
      store_id: run.store_id,
      source_id: table.source_id,
      table_key: table.table_key,
    };
    const find = async (): Promise<PreviousTable | null> => {
      const row = (await db.import_tables.findFirst({
        where,
        select: {
          id: true,
          status: true,
          target_key: true,
          movement: true,
          column_map: true,
          decided_by: true,
          layout_ops: true,
        },
      })) as PreviousTable | null;
      return row ? { ...row } : null;
    };
    const existing = await find();
    if (existing) {
      await db.import_tables.updateMany({
        where: { id: existing.id, run_id: run.run_id, store_id: run.store_id },
        data: this.tableData(table, existing),
      });
      return { id: existing.id, previous: existing };
    }
    const created = await db.import_tables.create({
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
    return { id: created.id, previous: null };
  }

  /**
   * Replaces the decisions of a table and returns the person's choices that
   * were kept: on the matching new card, or carried over as their own card
   * when the new analysis has none for it (target / movement, or a column
   * the table still has) — and the cards the table had (`asked`).
   */
  private async replaceDecisions(
    tx: Prisma.TransactionClient,
    run: CascadePersistRun,
    tableId: bigint,
    table: CascadeTableResult,
    previousTarget: string | null,
  ): Promise<{ kept: KeptChoice[]; asked: Set<string> }> {
    const drafts = table.decisions;
    const columnRefs = new Set(table.column_map.map((c) => columnRef(c.column_index, c.split_of)));
    const outcome = tableOutcome(table);
    const movements = new Set<string>([table.movement.kind, ...table.movement.alternatives].filter((m): m is NonNullable<typeof m> => !!m));
    const previous = await tx.import_decisions.findMany({
      where: {
        run_id: run.run_id,
        store_id: run.store_id,
        table_id: tableId,
        status: { not: 'obsolete' },
        // In another module those questions are about other records.
        ...(table.target.key && previousTarget === table.target.key ? { kind: { in: [...CASCADE_KINDS] } } : {}),
      },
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
      // A card of the staging does not name the module: it was the table's.
      const sameTarget =
        (suggestedField<string>(choice.row.suggested, 'target_key', 'string') ?? previousTarget) === table.target.key;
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
    const asked = new Set(previous.map((d) => decisionKey(d.kind, suggestedColumnRef(d.suggested))));
    return { kept, asked };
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
