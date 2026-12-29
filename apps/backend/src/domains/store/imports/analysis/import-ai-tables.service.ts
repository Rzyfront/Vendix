import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { localDateString, resolveStoreTimezoneOrDefault } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { CascadeRunResult, CascadeTableInput, CascadeUserReason } from '../classify/cascade/cascade.types';
import { IMPORT_SKIP_CHOICE } from '../classify/cascade/target-labels';
import { IMPORT_ENABLED_SCOPE } from '../contracts/import-decisions';
import { documentTablePage } from '../extract/document/document-check.types';
import type { NormalizedColumn, NormalizedTable } from '../normalize/normalize.types';
import { positionalHeader } from '../normalize/layout-detection';
import { NORMALIZER_DEFAULT_LOCALE, NORMALIZER_SAMPLE_ROWS, TableNormalizer } from '../normalize/table-normalizer';
import { toImportRunContext } from '../runs/import-run.view';
import { isStructuralOp, readColumnMap, readLayoutOps, readRaw } from '../staging/staging-layout';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  STOCK_HISTORY_KEY,
  isTargetNotice,
  type StagingRunRecord,
  type StagingTableRecord,
} from '../staging/staging.types';
import { aiTableGroups, aiTableHeaders, hasNamedColumns, isAiTable, isClassified, isLeftOutByPerson, isUndecided } from './ai-table-groups';
import { ImportCascadePort, ImportDecisionCardsPort, ImportStagingWriterPort } from './import-analysis.ports';

/** What says where a table goes, copied from the page that was classified. */
type AiTable = StagingTableRecord & { atomicity: string; is_payroll: boolean; confidence: unknown };
type AiSource = { id: number; file_name: string; format_class: string | null; pages_pending: number[] | null; pages_failed_ai: unknown };

/** Stops of the classifier that another call of this same pass would only repeat. */
const STOPS_THE_PASS: readonly CascadeUserReason[] = ['platform_unavailable', 'unusable_answer'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;
const isIgnored = (table: Pick<AiTable, 'status'>): boolean => STAGING_IGNORED_TABLE_STATUSES.includes(table.status);

/** Where a table goes, to compare it with another. */
const choiceOf = (t: AiTable): string => JSON.stringify([isIgnored(t) ? t.status : null, t.target_key, t.movement, t.deferred_kind, t.unsupported_kind]);

/**
 * The tables the AI read, classified like a sheet of Excel (u4-09, R12, D10).
 *
 * Como dueño que sube la factura de su proveedor en un PDF escaneado, quiero
 * que Revisar ya la muestre como compra o me pregunte una sola vez a qué
 * módulo va, para no elegirlo página por página.
 *
 * It does not classify: it hands ONE page of each group (`ai-table-groups.ts`)
 * to the same cascade the spreadsheets use, with rows of all of its pages as
 * the sample, and gives its answer to the rest. A page read later follows what
 * its group already is, unless it has a question of its own: that one is for
 * the person. The group ends with its module, or with one open card.
 *
 * Every step can be repeated (a job that died, a resume): a table already
 * classified is not sent again, a call paid twice has the same charge id, and
 * a table whose rows were not validated with its columns is known by its
 * `row_count`.
 */
@Injectable()
export class ImportAiTablesService {
  private readonly logger = new Logger(ImportAiTablesService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly cascade: ImportCascadePort,
    private readonly staging: ImportStagingWriterPort,
    private readonly cards: ImportDecisionCardsPort,
  ) {}

  /**
   * `reading`: the read stopped half way. The pages still waiting for the AI
   * are not touched: what they have is half a page, and it goes or grows when
   * they are answered. `checkpoint` throws once the run was cancelled.
   */
  async classify(
    run: StagingRunRecord,
    { reading = false, checkpoint }: { reading?: boolean; checkpoint?: () => Promise<void> } = {},
  ): Promise<void> {
    const tables = await this.tablesOf(run.id);
    if (!tables.some(isAiTable)) return;
    const sources = new Map((await this.sourcesOf(run.id)).map((s) => [s.id, s]));
    const waits = waitsForAi(sources);
    /** Half read: its rows leave if the person does not read it again. */
    const loose = (t: AiTable) => waits(t) || failedPages(sources.get(t.source_id)?.pages_failed_ai).includes(documentTablePage(t) ?? 0);
    const skip = new Set(reading ? tables.filter(waits).map((t) => t.id) : []);
    await this.countColumns(run, tables.filter((t) => !skip.has(t.id)));

    let previous: Pick<CascadeRunResult, 'k_bad_answers' | 'k_stopped'> = {};
    for (const group of aiTableGroups(tables)) {
      const unclassified = group
        .filter((t) => !skip.has(t.id) && isUndecided(t) && !isClassified(t))
        .sort((x, y) => Number(loose(x)) - Number(loose(y)) || (x.id < y.id ? -1 : 1));
      if (!unclassified.length) continue;
      const asking = await this.cards.asked(run.id, group.filter(isUndecided).map((t) => t.id), 'target');
      // A page with its own question is answered by the person, not by its siblings.
      const fresh = unclassified.filter((t) => !asking.has(t.id));
      if (!fresh.length) continue;
      await checkpoint?.();
      const known = group.filter((t) => isClassified(t) && !isLeftOutByPerson(t));
      const decided = known.filter((t) => !isUndecided(t));
      const like = decided.length ? decided : known;
      if (like.length) {
        // Their pages do not agree: nobody but the person knows which one these follow.
        if (like.every((t) => choiceOf(t) === choiceOf(like[0]))) await this.follow(run, like[0], fresh);
        continue;
      }
      // The person left out the ones there were, or is already being asked.
      if (group.some(isLeftOutByPerson) || asking.size) continue;
      // Nothing to look at, nor to charge, in a page left without rows (u5-43).
      const first = await this.firstWithRows(run.id, fresh);
      if (!first) continue;
      const rest = fresh.filter((t) => t !== first);
      try {
        const { k_bad_answers, k_stopped } = await this.runCascade(run, first, fresh, sources.get(first.source_id), previous);
        previous = { k_bad_answers, ...(k_stopped && STOPS_THE_PASS.includes(k_stopped) ? { k_stopped } : {}) };
      } catch (error) {
        // What was read is already paid: without the cascade, the person says where it goes.
        this.logger.error(`[AiTables] run=${run.public_id} table=${first.id} not classified: ${(error as Error)?.message ?? error}`);
        continue;
      }
      const answered = (await this.tablesOf(run.id, [first.id]))[0];
      if (answered) await this.follow(run, answered, rest);
    }

    await this.askUndecided(run, skip);
    await this.validate(run, skip, checkpoint);
  }

  /**
   * The read stopped half way (balance, spend cap, a reader that died). Never
   * throws: classifying cannot take from the person the pause of what they
   * already paid. What could not be classified asks, and the rest is done when
   * the read goes on.
   */
  async classifyStopped(run: StagingRunRecord): Promise<void> {
    try {
      await this.classify(run, { reading: true });
    } catch (error) {
      this.logger.error(`[AiTables] run=${run.public_id} stopped without classifying: ${(error as Error)?.message ?? error}`);
      await this.staging.askUndecided(run).catch(() => undefined);
    }
  }

  /** A read that ended without its reader: what it left is classified and checked, as when it stops by itself. */
  async settleRead(runId: number): Promise<void> {
    const run = (await this.prisma.import_runs.findFirst({ where: { id: runId, status: 'analyzing' } })) as StagingRunRecord | null;
    if (!run) return;
    await this.classifyStopped(run);
    await this.staging.checkDocuments(run);
  }

  /**
   * The run went back to the person without the rows of a page half read: the
   * tables that lost some and the totals of each document are checked again
   * with what stays (u5-46).
   */
  async recheckStopped(runId: number): Promise<void> {
    const run = (await this.prisma.import_runs.findFirst({ where: { id: runId, status: 'needs_input' } })) as StagingRunRecord | null;
    if (!run) return;
    const waits = waitsForAi(new Map((await this.sourcesOf(run.id)).map((s) => [s.id, s])));
    await this.validate(run, new Set((await this.tablesOf(run.id)).filter(waits).map((t) => t.id)));
    await this.staging.checkDocuments(run);
  }

  /**
   * How many columns a table without names has, when the reader did not say it
   * (no titles, or fewer than its cells): pages are one question only with the
   * same number of them.
   */
  private async countColumns(run: StagingRunRecord, tables: readonly AiTable[]): Promise<void> {
    for (const table of tables) {
      if (!isAiTable(table) || !isUndecided(table) || isClassified(table) || hasNamedColumns(table)) continue;
      const rows = await this.cellsOf(run, table.id, NORMALIZER_SAMPLE_ROWS);
      const width = Math.max(0, ...rows.map((cells) => cells.length));
      const known = readColumnMap(table.column_map);
      const missing = Array.from({ length: width }, (_, i) => i).filter((i) => !known.some((c) => c.column_index === i));
      if (!missing.length) continue;
      const column_map = [...known, ...missing.map((i) => ({ column_index: i, header: positionalHeader(i), field: null, decided_by: 'llm' }))];
      await this.prisma.import_tables.updateMany({
        where: { id: table.id, run_id: run.id, target_key: null, run: { is: { status: 'analyzing', revision: run.revision } } },
        data: { column_map: json(column_map) },
      });
      table.column_map = column_map as unknown as AiTable['column_map'];
    }
  }

  private async firstWithRows(runId: number, tables: readonly AiTable[]): Promise<AiTable | undefined> {
    for (const table of tables) {
      if ((await this.prisma.import_staging_rows.count({ where: { run_id: runId, table_id: table.id } })) > 0) return table;
    }
    return undefined;
  }

  /** The same cascade of the spreadsheets, over one table that speaks for its group. */
  private async runCascade(
    run: StagingRunRecord,
    table: AiTable,
    group: readonly AiTable[],
    source: AiSource | undefined,
    previous: Pick<CascadeRunResult, 'k_bad_answers' | 'k_stopped'>,
  ): Promise<CascadeRunResult> {
    const sample = await this.sampleOf(run, table, group);
    return this.cascade.run({
      run_id: run.id,
      run_public_id: run.public_id,
      revision: run.revision,
      // The charge id: the same table asked again after a crash is the same call.
      attempt: Number(table.id) + 1,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: run.user_id,
      context_hint: toImportRunContext(run.context)?.module ?? null,
      ai_disabled: !IMPORT_ENABLED_SCOPE.classifier,
      today: localDateString(new Date(), await resolveStoreTimezoneOrDefault(this.prisma, run.store_id)),
      k_previous: previous,
      only_these: true,
      tables: [
        {
          table_id: String(table.id),
          source_id: table.source_id,
          table_key: table.table_key,
          locator: table.locator ?? '',
          format: (source?.format_class ?? 'pdf') as CascadeTableInput['format'],
          table: sample,
          // The reader brings the rows, not the title of the page: «EMPLEADOS» may be there.
          titles_unread: true,
          ...(source?.file_name ? { file_names: [source.file_name] } : {}),
          // Nobody read the rest of the rows: what is in them may not be over.
          ...(sample.rows.length >= NORMALIZER_SAMPLE_ROWS ? { beyond_sample: 'current' as const, others_beyond_sample: true as const } : {}),
        },
      ],
    });
  }

  /**
   * Rows of the group as the normalizer reads them, in the columns of the
   * file: it may leave a column out or move it, and what the cascade answers
   * names the columns by their place.
   */
  private async sampleOf(
    run: StagingRunRecord,
    table: AiTable,
    group: readonly AiTable[],
  ): Promise<Pick<NormalizedTable, 'columns' | 'rows'>> {
    const rows: string[][] = [];
    for (const { id } of group) {
      if (rows.length >= NORMALIZER_SAMPLE_ROWS) break;
      rows.push(...(await this.cellsOf(run, id, NORMALIZER_SAMPLE_ROWS - rows.length)));
    }
    const named = aiTableHeaders(table);
    const width = Math.max(named.length, ...rows.map((cells) => cells.length));
    if (width === 0) return { columns: [], rows: [] };
    const headers = Array.from({ length: width }, (_, i) => named[i] ?? '');
    const normalizer = new TableNormalizer({
      locale: NORMALIZER_DEFAULT_LOCALE,
      today: new Date(run.created_at).toISOString().slice(0, 10),
    });
    const [normalized] = normalizer.normalize({ table_key: table.table_key, locator: table.locator ?? '', headers, rows });
    const at = new Map((normalized?.columns ?? []).map((column) => [column.source_index, column]));
    const columns = headers.map((header, i): NormalizedColumn => {
      const column = at.get(i);
      return column
        ? { ...column, index: i }
        : // Nothing in it: it is there only to keep the place of the others.
          { index: i, source_index: i, header, header_key: headerKey(header), semantic: 'text', personal: true, confidence: 0 };
    });
    return {
      columns,
      rows: (normalized?.rows ?? []).map((row) => ({
        row_number: row.row_number,
        cells: headers.map((_, i) => row.cells[at.get(i)?.index ?? -1] ?? { raw: '', value: null }),
      })),
    };
  }

  private async cellsOf(run: StagingRunRecord, tableId: bigint, take: number): Promise<string[][]> {
    const read = (await this.prisma.import_staging_rows.findMany({
      where: { run_id: run.id, table_id: tableId },
      orderBy: { row_number: 'asc' },
      take,
      select: { raw: true },
    })) as { raw: unknown }[];
    return read.map((row) => readRaw(row.raw).cells.map((cell) => String(cell ?? '')));
  }

  /**
   * `tables` go where `from` goes, with its columns. Columns without a name
   * are not followed by their place: only the module is (§7.6, as a reread).
   */
  private async follow(run: StagingRunRecord, from: AiTable, tables: readonly AiTable[]): Promise<void> {
    const decided = isRecord(from.decided_by) ? from.decided_by : {};
    const ops = readLayoutOps(from.layout_ops);
    // Rows dropped or a header set by hand are of that page alone.
    const named = hasNamedColumns(from) && !ops.some(isStructuralOp);
    const notices = (Array.isArray(decided.notices) ? decided.notices : []).filter((n) => !isTargetNotice(n));
    for (const table of tables) {
      await this.prisma.import_tables.updateMany({
        // The run is still this reading's: one cancelled and purged gets nothing back (§4.4).
        where: { id: table.id, run_id: run.id, target_key: null, run: { is: { status: 'analyzing', revision: run.revision } } },
        data: {
          target_key: from.target_key,
          movement: from.movement,
          source_system: from.source_system,
          atomicity: from.atomicity,
          is_payroll: from.is_payroll,
          deferred_kind: from.deferred_kind,
          unsupported_kind: from.unsupported_kind,
          ...(isIgnored(from) ? { status: from.status } : {}),
          confidence: from.confidence as Prisma.Decimal | null,
          decided_by: json({
            target: decided.target,
            movement: decided.movement,
            notices,
            ...(decided[STOCK_HISTORY_KEY] !== undefined ? { [STOCK_HISTORY_KEY]: decided[STOCK_HISTORY_KEY] } : {}),
            ...(decided.ignored_reason ? { ignored_reason: decided.ignored_reason } : {}),
            ...(decided.deferred ? { deferred: decided.deferred } : {}),
          }),
          ...(named
            ? { column_map: json(from.column_map), layout_ops: ops.length ? json(ops) : Prisma.DbNull }
            : {}),
        },
      });
    }
  }

  /**
   * One open card for each group nobody could decide. Without its answer those
   * pages would not load and nothing would say it: it keeps the run in
   * `needs_input(decisions)`, as the question of a page read again.
   */
  private async askUndecided(run: StagingRunRecord, skip: ReadonlySet<bigint>): Promise<void> {
    await this.staging.askUndecided(run, skip);
    const undecided = (await this.tablesOf(run.id)).filter((t) => isAiTable(t) && isUndecided(t));
    if (!undecided.length) return;
    await this.prisma.import_decisions.updateMany({
      where: { run_id: run.id, kind: 'target', status: 'open', impact: 'low', table_id: { in: undecided.map((t) => t.id) } },
      data: { impact: 'high' },
    });
    // The card of the cascade only lists modules: leaving out a document of
    // ten pages is one answer too, as in the card nobody could suggest for.
    const cards = (await this.prisma.import_decisions.findMany({
      where: { run_id: run.id, kind: 'target', status: 'open', table_id: { in: undecided.map((t) => t.id) } },
      select: { id: true, options: true },
    })) as { id: bigint; options: unknown }[];
    for (const card of cards) {
      const options = Array.isArray(card.options) ? (card.options as { value: string }[]) : [];
      if (options.some((o) => o.value === IMPORT_SKIP_CHOICE.value)) continue;
      await this.prisma.import_decisions.updateMany({
        where: { id: card.id, run_id: run.id, status: 'open' },
        data: { options: json([...options, IMPORT_SKIP_CHOICE]) },
      });
    }
  }

  /** Rows read by the AI and not yet seen with the columns of their table. */
  private async validate(run: StagingRunRecord, skip: ReadonlySet<bigint>, checkpoint?: () => Promise<void>): Promise<void> {
    const ids: bigint[] = [];
    for (const table of await this.tablesOf(run.id)) {
      if (!isAiTable(table) || isIgnored(table) || skip.has(table.id)) continue;
      const rows = await this.prisma.import_staging_rows.count({ where: { run_id: run.id, table_id: table.id } });
      if (rows !== table.row_count) ids.push(table.id);
    }
    await this.staging.prepareTables(run, ids, checkpoint);
  }

  private async tablesOf(runId: number, ids?: bigint[]): Promise<AiTable[]> {
    return (await this.prisma.import_tables.findMany({
      where: { run_id: runId, ...(ids ? { id: { in: ids } } : {}) },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as unknown as AiTable[];
  }

  private async sourcesOf(runId: number): Promise<AiSource[]> {
    return (await this.prisma.import_sources.findMany({
      where: { run_id: runId },
      select: { id: true, file_name: true, format_class: true, pages_pending: true, pages_failed_ai: true },
    })) as unknown as AiSource[];
  }
}

/** Its page still waits for the AI. */
const waitsForAi =
  (sources: ReadonlyMap<number, AiSource>) =>
  (t: AiTable): boolean =>
    (sources.get(t.source_id)?.pages_pending ?? []).includes(documentTablePage(t) ?? 0);

const failedPages = (value: unknown): number[] =>
  (Array.isArray(value) ? value : []).flatMap((f) => (isRecord(f) && typeof f.page === 'number' ? [f.page] : []));
