import { IMPORT_MAX_ROWS } from '../contracts/import-decisions';
import type { ImportRunStatus } from '../contracts/imports-contract';
import { selectAnalysisSources, type FastLaneSourceRow } from '../analysis/analysis-sources';
import { importLargeModeOf, importRowLimitMessage, importRunRowLimit, type ImportRowLimit } from '../extract/tabular/tabular-limits';
import type { ImportRowLedger } from '../normalize/row-ledger';
import { importPendingAnalysis, type StagingRunRecord } from '../staging/staging.types';

/**
 * Statuses of the previous part that let the next one load (§12.1 «Orden de
 * carga»): it loaded (`completed`, `partial`, `partially_reverted`), it was
 * undone (`reverted`), or it will never load (`cancelled`, `expired`,
 * `failed`). Anything else (draft, queued, applying, reverting) blocks.
 */
export const IMPORT_SPLIT_PREVIOUS_DONE: readonly ImportRunStatus[] = [
  'completed',
  'partial',
  'partially_reverted',
  'reverted',
  'cancelled',
  'expired',
  'failed',
];

export const IMPORT_DIVIDED_MESSAGE = 'Esta importación ya se dividió en 2.';

/** The parts share their files: none is added to or taken out of only one of them. */
export const IMPORT_DIVIDED_FILES_MESSAGE = `${IMPORT_DIVIDED_MESSAGE} Para cambiar sus archivos, descarta las dos partes y crea otra importación.`;

/** Copy of 409 `IMPORT_SPLIT_ORDER` (§14.9). */
export const importSplitOrderMessage = (part: number): string => `Carga primero la parte ${part}`;

/**
 * What changed for the person when the relations of part 2 were resolved
 * again, or `null` when they would load what they already saw. `before` and
 * `after`: rows that load; from some to none, «Importar» turns into «Guardar
 * archivo». `now_updating` and `now_skipped`: rows that were going to be
 * created and part 1 made «ya existe».
 */
export function importSplitReviewChanges(c: {
  new_errors: number;
  now_loading: number;
  now_updating: number;
  now_skipped: number;
  before: number;
  after: number;
}): string | null {
  const rows = (n: number, one: string, many: string) => (n === 1 ? `1 fila ${one}` : `${importSplitCount(n)} filas ${many}`);
  const said = [
    ...(c.now_loading > 0 ? [rows(c.now_loading, 'que no entraba ahora sí se cargará', 'que no entraban ahora sí se cargarán')] : []),
    ...(c.now_updating > 0
      ? [rows(c.now_updating, 'que se iba a crear ahora actualizará lo que ya existe', 'que se iban a crear ahora actualizarán lo que ya existe')]
      : []),
    ...(c.now_skipped > 0
      ? [rows(c.now_skipped, 'que se iba a crear ya existe y no se cargará', 'que se iban a crear ya existen y no se cargarán')]
      : []),
    ...(c.new_errors > 0 ? [rows(c.new_errors, 'quedó con error', 'quedaron con error')] : []),
    ...(c.before > 0 && c.after === 0 ? ['ya no queda ninguna fila por cargar'] : []),
  ];
  return said.length ? said.join('; ') : null;
}

// ─── Reading cap of a run (§12.1 point 1), pure ───────────────────────────

/** Files an analysis can read: uploaded, or sent to S3 and not checked yet. */
export const IMPORT_COUNTED_STORAGE: readonly string[] = ['stored', 'pending_upload'];

/** What the reading cap needs of a file. */
export type ImportCountedSource = Pick<FastLaneSourceRow, 'id' | 'origin_ref' | 'row_count_estimate'> & { storage_status: string };

/**
 * The reading cap of a run over ALL its files together: never one a corrected
 * file replaced, nor one that could not be read. The guards of «Analizar» and
 * «Dividir» and the screen both read it here, so what is refused is always
 * explained. `live_ids`: the files that count; `source_id`: the biggest one, where the screen shows it;
 * `message`: why it stops, also while «Dividir» may still solve it.
 */
export function importFilesRowLimit(
  run: Pick<StagingRunRecord, 'context' | 'error_detail'>,
  sources: readonly ImportCountedSource[],
): { files: number; live_ids: number[]; source_id: number | null; limit: ImportRowLimit | undefined; message: string | null } {
  const counted = sources.filter((s) => IMPORT_COUNTED_STORAGE.includes(s.storage_status));
  const pending = importPendingAnalysis(run);
  const failures = (run.error_detail as { sources?: unknown } | null)?.sources;
  const failed = new Set(
    (Array.isArray(failures) ? failures : [])
      .map((f) => (f as { source_id?: number } | null)?.source_id as number)
      .filter((id) => !pending.includes(id)),
  );
  // 0 = no file: only the ones left waiting are «new» here.
  const { selected, kept } = selectAnalysisSources(counted as unknown as FastLaneSourceRow[], [0, ...pending], new Set(), failed);
  const live = [...selected, ...kept].filter((s) => !failed.has(s.id)).sort((a, b) => a.id - b.id);
  const rows = (s: { row_count_estimate?: number | null }): number => s.row_count_estimate ?? 0;
  const biggest = live.reduce<FastLaneSourceRow | null>((top, s) => (!top || rows(s) > rows(top) ? s : top), null);
  // Only kept to be looked up: how many rows it has is no cap (u6-12).
  const limit = importLargeModeOf(run.context) === 'archive' ? undefined : importRunRowLimit(live.map((s) => s.row_count_estimate));
  return {
    files: counted.length,
    live_ids: live.map((s) => s.id),
    source_id: biggest?.id ?? null,
    limit,
    message: limit ? (limit.reason ?? importRowLimitMessage(limit.rows, { files: live.filter((s) => rows(s) > 0).length })) : null,
  };
}

// ─── Cut rules (§12.1), pure ───────────────────────────────────────────────

/** One staged table as the cut sees it: its groups in row order. */
export interface ImportSplitTable {
  id: bigint;
  /** «Productos», «Hoja1»: only for the reason of an impossible cut. */
  label: string;
  target_key: string | null;
  /** `'table'` = accounting (D9): never split. */
  atomicity: string | null;
  /**
   * Read with AI (`table_key` `ai-…`), never paid twice, or written by hand for
   * a page of a document: whole in part 1, which keeps the pages of the file.
   */
  ai: boolean;
  /**
   * The table is the lines of ONE document (an expense, an invoice): never
   * split. Tables with the same value are the same document and go together.
   */
  document?: string | null;
  /** `twin`: groups with the same value, also of other tables, go to the same part (identical movements of one statement). */
  groups: readonly { key: string; rows: number; twin?: string }[];
}

export type ImportSplitPlan =
  | {
      ok: true;
      part1_rows: number;
      part2_rows: number;
      /** Tables with rows going to part 2: `whole` = every row of the table. */
      moves: { table_id: bigint; whole: boolean; groups: string[]; rows: number }[];
    }
  | { ok: false; reason: string };

const rowsOf = (t: ImportSplitTable): number => t.groups.reduce((sum, g) => sum + g.rows, 0);

export const importSplitCount = (n: number): string => String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/**
 * Cut of one run in two parts (§12.1 «Reglas de corte»), over the tables in
 * topological order:
 * 1. A parent table (another table of the run references it) goes whole to
 *    part 1; a table read with AI, or written by hand for a page, too. Alone
 *    over `max` → impossible.
 * 2. An accounting table (`atomicity = 'table'`) is never split: whole into
 *    the part with more room; if it fits in none → impossible. The same for
 *    the lines of one document (`document`), with all the tables it has; if
 *    one of them goes to part 1 by rule 1, all of them do.
 * 3. Any other table is spread by `group_key`, never inside a group nor
 *    between twins, so both parts end with about the same rows and none over
 *    `max`.
 */
export function planImportSplit(
  tables: readonly ImportSplitTable[],
  parents: ReadonlySet<bigint>,
  max: number = IMPORT_MAX_ROWS,
): ImportSplitPlan {
  const live = tables.filter((t) => rowsOf(t) > 0);
  const total = live.reduce((sum, t) => sum + rowsOf(t), 0);
  if (total > 2 * max) return { ok: false, reason: importRowLimitMessage(total) };

  // What never comes apart: a table, or every table of one document.
  const units = new Map<string, ImportSplitTable[]>();
  for (const t of live) {
    const key = t.document ? `document:${t.document}` : `table:${t.id}`;
    units.set(key, [...(units.get(key) ?? []), t]);
  }
  const sizeOf = (unit: readonly ImportSplitTable[]) => unit.reduce((sum, t) => sum + rowsOf(t), 0);
  const alone = (unit: readonly ImportSplitTable[]) =>
    `${unit.length > 1 ? 'El documento de' : 'La tabla'} ${unit[0].label} ${unit.length > 1 ? 'solo' : 'sola'} tiene ${importSplitCount(sizeOf(unit))} filas y no se puede partir`;

  let part1 = 0;
  let part2 = 0;
  const fixed = [...units.values()].filter((unit) => unit.some((t) => parents.has(t.id) || t.ai));
  for (const unit of fixed) {
    if (sizeOf(unit) > max) return { ok: false, reason: alone(unit) };
    part1 += sizeOf(unit);
  }
  if (part1 > max) {
    return {
      ok: false,
      reason: `Las tablas que usan las demás suman ${importSplitCount(part1)} filas y deben cargarse juntas en la parte 1; el máximo es ${importSplitCount(max)}`,
    };
  }

  /** Where the first of each twin went: the others follow it. */
  const partOfTwin = new Map<string, 1 | 2>();
  const follow = (unit: readonly ImportSplitTable[], part: 1 | 2) => {
    for (const t of unit) for (const g of t.groups) if (g.twin) partOfTwin.set(g.twin, part);
  };
  for (const unit of fixed) follow(unit, 1);

  const moves: { table_id: bigint; whole: boolean; groups: string[]; rows: number }[] = [];
  const isWhole = (t: ImportSplitTable) => t.atomicity === 'table' || !!t.document;
  const wholes = [...units.values()].filter((unit) => !fixed.includes(unit) && isWhole(unit[0])).sort((a, b) => sizeOf(b) - sizeOf(a));
  for (const unit of wholes) {
    const rows = sizeOf(unit);
    if (rows > max) return { ok: false, reason: alone(unit) };
    const first = part1 <= part2 ? 1 : 2;
    const fits = (part: 1 | 2) => (part === 1 ? part1 : part2) + rows <= max;
    const part = fits(first) ? first : fits(first === 1 ? 2 : 1) ? (first === 1 ? 2 : 1) : null;
    if (part === null) {
      return {
        ok: false,
        reason: `La tabla ${unit[0].label} (${importSplitCount(rows)} filas) no cabe entera en ninguna de las dos partes y no se puede partir`,
      };
    }
    follow(unit, part);
    if (part === 1) part1 += rows;
    else {
      part2 += rows;
      for (const t of unit) moves.push({ table_id: t.id, whole: true, groups: t.groups.map((g) => g.key), rows: rowsOf(t) });
    }
  }

  const spread = live.filter((t) => !isWhole(t) && !fixed.some((unit) => unit.includes(t)));
  const twinRows = new Map<string, number>();
  for (const t of spread) for (const g of t.groups) if (g.twin) twinRows.set(g.twin, (twinRows.get(g.twin) ?? 0) + g.rows);
  for (const t of spread) if (t.groups.some((g) => (g.twin ? (twinRows.get(g.twin) as number) : g.rows) > max)) return { ok: false, reason: alone([t]) };
  // The ones that follow a table already placed take their room first.
  for (const [twin, rows] of twinRows) {
    const part = partOfTwin.get(twin);
    if (part === 1) part1 += rows;
    else if (part === 2) part2 += rows;
  }

  const target = Math.ceil(total / 2);
  /** Shares out the rest in file order, after `first` (twins, biggest first). */
  const share = (first: readonly (readonly [string, number])[]) => {
    let [a, b] = [part1, part2];
    const partOf = new Map(partOfTwin);
    const add = (part: 1 | 2, rows: number): 1 | 2 => {
      if (part === 1) a += rows;
      else b += rows;
      return part;
    };
    for (const [twin, rows] of first) partOf.set(twin, add(a <= b ? 1 : 2, rows));
    let toPart2 = false;
    const place = (rows: number): 1 | 2 => {
      if (!toPart2) {
        const after = a + rows;
        if (after <= target) return 1;
        // The group that crosses the middle stays in part 1 when that is
        // closer to the middle (and still fits); every group after it goes
        // to part 2, so each part keeps a run of whole groups.
        toPart2 = true;
        if (after <= max && after - target <= target - a) return 1;
      }
      return b + rows > max && a + rows <= max ? 1 : 2;
    };
    const shared: typeof moves = [];
    for (const t of spread) {
      const groups: string[] = [];
      let moved = 0;
      for (const g of t.groups) {
        let part = g.twin ? partOf.get(g.twin) : undefined;
        if (!part) {
          const rows = g.twin ? (twinRows.get(g.twin) as number) : g.rows;
          part = add(place(rows), rows);
          if (g.twin) partOf.set(g.twin, part);
        }
        if (part === 1) continue;
        moved += g.rows;
        groups.push(g.key);
      }
      if (groups.length) shared.push({ table_id: t.id, whole: groups.length === t.groups.length, groups, rows: moved });
    }
    return { ok: a <= max && b <= max && b > 0, a, b, shared };
  };
  let result = share([]);
  // In file order a big set of twins may come when neither part has room for it.
  if (!result.ok) {
    result = share([...twinRows].filter(([twin]) => !partOfTwin.has(twin)).sort((x, y) => y[1] - x[1]));
  }
  if (!result.ok) {
    return {
      ok: false,
      reason: `No pudimos repartir las ${importSplitCount(total)} filas en dos partes de máximo ${importSplitCount(max)} sin separar registros que van juntos`,
    };
  }
  return { ok: true, part1_rows: result.a, part2_rows: result.b, moves: [...moves, ...result.shared] };
}

// ─── Count of the rows of the file (§18.1), pure ─────────────────────────

type RowRange = { from: number; to: number };

/** `ranges` (sorted) without the rows of `holes`, inside `[first, last]`. */
function without(ranges: readonly RowRange[], holes: readonly RowRange[]): RowRange[] {
  const out: RowRange[] = [];
  let h = 0;
  const sorted = [...holes].sort((a, b) => a.from - b.from);
  for (const range of ranges) {
    let from = range.from;
    while (h < sorted.length && sorted[h].to < from) h++;
    for (let i = h; i < sorted.length && sorted[i].from <= range.to; i++) {
      if (sorted[i].from > from) out.push({ from, to: sorted[i].from - 1 });
      from = Math.max(from, sorted[i].to + 1);
    }
    if (from <= range.to) out.push({ from, to: range.to });
  }
  return out;
}

/**
 * Shares the ledger of a table between the two parts: the rows that moved
 * count only in part 2; everything else the file brought, also what was
 * discarded, only in part 1. Both `received` add up to the ones of the file.
 * A row written by hand is not of the file, whatever number it took.
 */
export function splitRowLedger(
  ledger: ImportRowLedger,
  moved: readonly RowRange[],
): { part1: ImportRowLedger; part2: ImportRowLedger } {
  const { first_row, last_row } = ledger;
  const inFile =
    first_row === null || last_row === null
      ? []
      : moved
          .map((r) => ({ from: Math.max(r.from, first_row), to: Math.min(r.to, last_row) }))
          .filter((r) => r.from <= r.to);
  const mine = without(inFile, ledger.discarded);
  if (!mine.length) {
    return { part1: ledger, part2: { received: 0, first_row: null, last_row: null, discarded: [] } };
  }
  const rows = mine.reduce((sum, r) => sum + r.to - r.from + 1, 0);
  const first = mine[0].from;
  const last = mine[mine.length - 1].to;
  const rest = without([{ from: first, to: last }], mine);
  return {
    part1: { ...ledger, received: ledger.received - rows, other_part: mine },
    part2: { received: rows, first_row: first, last_row: last, discarded: [], ...(rest.length ? { other_part: rest } : {}) },
  };
}

// ─── Port of the analysis (its graph never reaches the service) ──────────

/** What closing the analysis did with a run (read by the fast lane). */
export type ImportSplitOutcome =
  /** «Dividir» was not asked, or the run moved meanwhile: nothing was cut. */
  | { kind: 'not_requested' }
  /** Everything fits one run: the split mark is cleared. */
  | { kind: 'not_needed' }
  | { kind: 'split'; row_limit: ImportRowLimit }
  /** Cut impossible: blocking `row_limit` card open, original kept. */
  | { kind: 'row_limit'; row_limit: ImportRowLimit; /** Kept in `error_detail` next to it; no screen receives it. */ detail?: Readonly<Record<string, string>> };

/**
 * What the fast lane uses of «Dividir» (§12.1 point 4). Bound to
 * `ImportSplitService` in the module: the analysis workers only know this
 * port, never the staging/registry graph behind it (u2-03 guard).
 */
export abstract class ImportSplitStage {
  /** Part 2 already exists: the file must not be read again into part 1. */
  abstract isDivided(run: { id: number; split_group_id?: string | null }): Promise<boolean>;
  /** Every row is written and related: cuts the run if it was asked to. */
  abstract closeStructure(run: { id: number }): Promise<ImportSplitOutcome>;
}
