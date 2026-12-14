import { IMPORT_MAX_ROWS } from '../contracts/import-decisions';
import type { ImportRunStatus } from '../contracts/imports-contract';
import { importRowLimitMessage, type ImportRowLimit } from '../extract/tabular/tabular-limits';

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

/** Copy of 409 `IMPORT_SPLIT_ORDER` (§14.9). */
export const IMPORT_SPLIT_ORDER_MESSAGE = 'Carga primero la parte 1';

// ─── Cut rules (§12.1), pure ───────────────────────────────────────────────

/** One staged table as the cut sees it: its groups in row order. */
export interface ImportSplitTable {
  id: bigint;
  /** «Productos», «Hoja1»: only for the reason of an impossible cut. */
  label: string;
  target_key: string | null;
  /** `'table'` = accounting (D9): never split. */
  atomicity: string | null;
  /** Read with AI (`table_key` `ai-…`): whole in part 1, never paid twice. */
  ai: boolean;
  groups: readonly { key: string; rows: number }[];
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
 *    part 1; a table read with AI too. Alone over `max` → impossible.
 * 2. An accounting table (`atomicity = 'table'`) is never split: whole into
 *    the part with more room; if it fits in none → impossible.
 * 3. Any other table is spread by `group_key`, never inside a group, so both
 *    parts end with about the same rows and none over `max`.
 */
export function planImportSplit(
  tables: readonly ImportSplitTable[],
  parents: ReadonlySet<bigint>,
  max: number = IMPORT_MAX_ROWS,
): ImportSplitPlan {
  const live = tables.filter((t) => rowsOf(t) > 0);
  const total = live.reduce((sum, t) => sum + rowsOf(t), 0);
  if (total > 2 * max) return { ok: false, reason: importRowLimitMessage(total) };

  const alone = (t: ImportSplitTable) =>
    `La tabla ${t.label} sola tiene ${importSplitCount(rowsOf(t))} filas y no se puede partir`;

  let part1 = 0;
  let part2 = 0;
  const fixed = live.filter((t) => parents.has(t.id) || t.ai);
  for (const t of fixed) {
    if (rowsOf(t) > max) return { ok: false, reason: alone(t) };
    part1 += rowsOf(t);
  }
  if (part1 > max) {
    return {
      ok: false,
      reason: `Las tablas que usan las demás suman ${importSplitCount(part1)} filas y deben cargarse juntas en la parte 1; el máximo es ${importSplitCount(max)}`,
    };
  }

  const moves: { table_id: bigint; whole: boolean; groups: string[]; rows: number }[] = [];
  const wholes = live
    .filter((t) => !fixed.includes(t) && t.atomicity === 'table')
    .sort((a, b) => rowsOf(b) - rowsOf(a));
  for (const t of wholes) {
    const rows = rowsOf(t);
    if (rows > max) return { ok: false, reason: alone(t) };
    const first = part1 <= part2 ? 1 : 2;
    const fits = (part: 1 | 2) => (part === 1 ? part1 : part2) + rows <= max;
    const part = fits(first) ? first : fits(first === 1 ? 2 : 1) ? (first === 1 ? 2 : 1) : null;
    if (part === null) {
      return {
        ok: false,
        reason: `La tabla ${t.label} (${importSplitCount(rows)} filas) no cabe entera en ninguna de las dos partes y no se puede partir`,
      };
    }
    if (part === 1) part1 += rows;
    else {
      part2 += rows;
      moves.push({ table_id: t.id, whole: true, groups: t.groups.map((g) => g.key), rows });
    }
  }

  const spread = live.filter((t) => !fixed.includes(t) && t.atomicity !== 'table');
  const target = Math.ceil(total / 2);
  let toPart2 = false;
  for (const t of spread) {
    const groups: string[] = [];
    let moved = 0;
    for (const g of t.groups) {
      if (g.rows > max) return { ok: false, reason: alone(t) };
      if (!toPart2) {
        const after = part1 + g.rows;
        if (after <= target) {
          part1 = after;
          continue;
        }
        // The group that crosses the middle stays in part 1 when that is
        // closer to the middle (and still fits); every group after it goes
        // to part 2, so each part keeps a run of whole groups.
        toPart2 = true;
        if (after <= max && after - target <= target - part1) {
          part1 = after;
          continue;
        }
      }
      if (part2 + g.rows > max && part1 + g.rows <= max) {
        part1 += g.rows;
        continue;
      }
      part2 += g.rows;
      moved += g.rows;
      groups.push(g.key);
    }
    if (groups.length) {
      moves.push({ table_id: t.id, whole: groups.length === t.groups.length, groups, rows: moved });
    }
  }
  if (part1 > max || part2 > max || part2 === 0) {
    return {
      ok: false,
      reason: `No pudimos repartir las ${importSplitCount(total)} filas en dos partes de máximo ${importSplitCount(max)} sin separar registros que van juntos`,
    };
  }
  return { ok: true, part1_rows: part1, part2_rows: part2, moves };
}


// ─── Stage 5 port (the analysis graph never reaches the service) ─────────

/** What closing stage 5 did with a run (read by the fast lane). */
export type ImportSplitOutcome =
  /** «Dividir» was not asked (or the run is already a part 2). */
  | { kind: 'not_requested' }
  /** AI readings still pending: the cut waits for L and its final count. */
  | { kind: 'waiting_ai' }
  /** Everything fits one run: the split mark is cleared. */
  | { kind: 'not_needed' }
  /** The count says more rows than the staging holds: nothing to cut yet. */
  | { kind: 'unstaged' }
  | { kind: 'split'; row_limit: ImportRowLimit; sibling: { public_id: string; number: number } }
  /** Cut impossible: blocking `row_limit` card open, original kept. */
  | { kind: 'row_limit'; row_limit: ImportRowLimit };

/**
 * What the fast lane calls when stage 5 closes (§12.1 point 4). Bound to
 * `ImportSplitService` in the module: the analysis workers only know this
 * port, never the staging/registry graph behind it (u2-03 guard).
 */
export abstract class ImportSplitStage {
  /**
   * `ai_pending`: AI readings still pending or running (the cut waits for L).
   * `estimated_rows`: the E0 count of the run's sources (0 when unknown).
   */
  abstract closeStructure(
    run: { id: number },
    opts: { ai_pending: boolean; estimated_rows: number },
  ): Promise<ImportSplitOutcome>;
}
