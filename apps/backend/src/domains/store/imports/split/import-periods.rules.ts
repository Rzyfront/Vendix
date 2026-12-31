import { IMPORT_ENABLED_SCOPE, IMPORT_MAX_ROWS, IMPORT_PERIOD_MAX_PARTS } from '../contracts/import-decisions';
import type { ImportPeriodPart, ImportPeriodTotals, ImportPeriodsView } from '../contracts/imports-contract';
import type { WholeReading, WholeTable } from '../analysis/import-table-analysis.service';
import { importPeriodsOf } from '../extract/tabular/tabular-limits';
import type { NormalizedRow } from '../normalize/normalize.types';
import type { StagingRunRecord } from '../staging/staging.types';
import { importSplitCount } from './import-split.rules';

/**
 * Entries of several years in one file, shared out by year and month in
 * imports that load one after the other (§18.2, u6-12). Pure.
 *
 * A voucher never comes apart where the load would keep it together
 * (`draftsOf` of the entries): by date only when each of its dates balances by
 * itself, by year only when some year does; otherwise all of it goes to the
 * month of its first date. So each part loads, and leaves out, what the whole
 * file would have.
 */

export const IMPORT_PERIODS_MESSAGE = 'Los asientos de este archivo ya se repartieron por periodos.';

/** Rows one part loads: the cap of any import. */
export const importPeriodMaxRows = (): number => Math.min(IMPORT_ENABLED_SCOPE.max_rows, IMPORT_MAX_ROWS);

/** Undone after loading: if parts remain, the person says whether they go on. */
export const UNDONE_PERIOD: readonly string[] = ['reverted', 'partially_reverted'];

/**
 * The part whose turn it is, of the ones in order: the first that did not end
 * loaded nor was left out. `undefined`: none is left to load.
 */
export function currentPeriodPart<P extends { status: string; context?: unknown }>(parts: readonly P[]): P | undefined {
  const open = parts.filter((p) => p.status !== 'completed' && !importPeriodsOf(p.context)?.left_out);
  return open.some((p) => !UNDONE_PERIOD.includes(p.status)) ? open[0] : undefined;
}

/** What the plan needs of a line of the file. */
export interface PeriodLine {
  /** Voucher, or what stands for it, inside its table. */
  key: string;
  /** `YYYY-MM-DD`; `null` = the line has none. */
  date: string | null;
  /** In cents: the sums of a million lines stay exact. */
  debit: bigint;
  credit: bigint;
  /** «Total» of the file: it is no entry and does not count. */
  total: boolean;
}

export interface PeriodPlan {
  parts: ImportPeriodPart[];
  years: ImportPeriodsView['years'];
  total: ImportPeriodTotals;
  /** The part (1…N) of a line. */
  partOf(line: Pick<PeriodLine, 'key' | 'date'>): number;
}

export type PeriodPlanResult = { ok: true; plan: PeriodPlan } | { ok: false; reason: string };

interface Sums {
  rows: number;
  debit: bigint;
  credit: bigint;
}
const none = (): Sums => ({ rows: 0, debit: 0n, credit: 0n });
const add = (sums: Sums, line: Sums): void => {
  sums.rows += line.rows;
  sums.debit += line.debit;
  sums.credit += line.credit;
};
const text = (cents: bigint): string => {
  const digits = (cents < 0n ? -cents : cents).toString().padStart(3, '0');
  return `${cents < 0n ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
};
const totalsOf = ({ rows, debit, credit }: Sums): ImportPeriodTotals => ({ rows, debit: text(debit), credit: text(credit) });

const NO_DATE = '';
const monthOf = (date: string): string => date.slice(0, 7);
const yearOf = (date: string): string => date.slice(0, 4);

/** Reads every line once and then says which part each one goes to. */
export class PeriodPlanner {
  /** Dates of each voucher, in the order the file brings them. */
  private readonly vouchers = new Map<string, Map<string, Sums>>();
  private readonly years = new Map<string, Sums>();
  private readonly all = none();
  /** Vouchers with something to load: a «Total» without a date is of none. */
  private readonly loads = new Set<string>();

  add(line: PeriodLine): void {
    const mine: Sums = line.total ? { rows: 1, debit: 0n, credit: 0n } : { rows: 1, debit: line.debit, credit: line.credit };
    if (!line.total) this.loads.add(line.key);
    let dates = this.vouchers.get(line.key);
    if (!dates) this.vouchers.set(line.key, (dates = new Map()));
    const date = line.date ?? NO_DATE;
    let sums = dates.get(date);
    if (!sums) dates.set(date, (sums = none()));
    add(sums, mine);
    const year = line.date ? yearOf(line.date) : NO_DATE;
    let ofYear = this.years.get(year);
    if (!ofYear) this.years.set(year, (ofYear = none()));
    add(ofYear, mine);
    add(this.all, mine);
  }

  plan(max: number = importPeriodMaxRows()): PeriodPlanResult {
    /** Rows that go together, by month, in the order of the file. */
    const months = new Map<string, { key: string; sums: Sums }[]>();
    /** Month of each date of a voucher that does come apart. */
    const apart = new Map<string, Map<string, string>>();
    const whole = new Map<string, string>();
    const put = (month: string, key: string, sums: Sums): void => {
      const units = months.get(month) ?? [];
      const last = units[units.length - 1];
      if (last?.key === key) add(last.sums, sums);
      else units.push({ key, sums: { ...sums } });
      months.set(month, units);
    };
    /** Totals without a date: they load nothing, so they open no part of their own. */
    const loose: { key: string; sums: Sums }[] = [];
    for (const [key, dates] of this.vouchers) {
      if (!this.loads.has(key) && this.loads.size > 0 && dates.size === 1 && dates.has(NO_DATE)) {
        loose.push({ key, sums: dates.get(NO_DATE) as Sums });
        continue;
      }
      const homes = monthsOfVoucher(dates);
      if (homes.size === 1) whole.set(key, [...homes.keys()][0]);
      else apart.set(key, new Map([...homes].flatMap(([month, own]) => own.map((date) => [date, month] as const))));
      for (const [month, own] of homes) {
        const sums = none();
        for (const date of own) add(sums, dates.get(date) as Sums);
        if (sums.rows > max) {
          return { ok: false, reason: `Un solo comprobante tiene ${importSplitCount(sums.rows)} líneas y el máximo por importación es ${importSplitCount(max)}: no se puede partir` };
        }
        put(month, key, sums);
      }
    }

    const parts: (Sums & { from: string | null; to: string | null })[] = [];
    /** `month|key` → part. */
    const home = new Map<string, number>();
    let open: (typeof parts)[number] | null = null;
    // Without a date first: whoever has none is told before anything else loads.
    for (const month of [...months.keys()].sort()) {
      const units = months.get(month) as { key: string; sums: Sums }[];
      const rows = units.reduce((sum, u) => sum + u.sums.rows, 0);
      const label = month === NO_DATE ? null : month;
      const joins: boolean = !!open && open.rows + rows <= max && (open.to === null) === (label === null) && open.to?.slice(0, 4) === label?.slice(0, 4);
      if (!joins) parts.push((open = { ...none(), from: label, to: label }));
      for (const { key, sums } of units) {
        let part = open as (typeof parts)[number];
        // A month bigger than an import takes several, voucher by voucher.
        if (part.rows + sums.rows > max) parts.push((part = open = { ...none(), from: label, to: label }));
        add(part, sums);
        part.to = label;
        home.set(`${month}|${key}`, parts.length);
      }
    }
    for (const { key, sums } of loose) {
      let at = parts.length - 1;
      while (at >= 0 && parts[at].rows + sums.rows > max) at -= 1;
      if (at < 0) at = parts.push({ ...none(), from: null, to: null }) - 1;
      add(parts[at], sums);
      whole.set(key, NO_DATE);
      home.set(`${NO_DATE}|${key}`, at + 1);
    }
    if (parts.length > IMPORT_PERIOD_MAX_PARTS) {
      return { ok: false, reason: `Los asientos ocuparían ${importSplitCount(parts.length)} importaciones y el máximo es ${IMPORT_PERIOD_MAX_PARTS}. Divide el archivo por años` };
    }
    return {
      ok: true,
      plan: {
        parts: parts.map(({ from, to, ...sums }, i) => ({ part: i + 1, from, to, ...totalsOf(sums) })),
        years: [...this.years].sort(([a], [b]) => a.localeCompare(b)).map(([year, sums]) => ({ year: year || null, ...totalsOf(sums) })),
        total: totalsOf(this.all),
        partOf: ({ key, date }) => {
          const month = whole.get(key) ?? apart.get(key)?.get(date ?? NO_DATE);
          const part = month === undefined ? undefined : home.get(`${month}|${key}`);
          // The second reading brings a line the first one did not.
          if (part === undefined) throw new Error('IMPORT_PERIODS_CHANGED: a line of the file has no part');
          return part;
        },
      },
    };
  }
}

/** The months a voucher goes to, with the dates of each one. */
function monthsOfVoucher(dates: ReadonlyMap<string, Sums>): Map<string, string[]> {
  const real = [...dates.keys()].filter((date) => date !== NO_DATE).sort();
  const together = (own: readonly string[]): [string, string[]] => [real.length ? monthOf(real[0]) : NO_DATE, [...own]];
  // A line without its own date is of its voucher, whatever its dates.
  if (real.length < 2 || dates.has(NO_DATE)) return new Map([together([...dates.keys()])]);
  const balanced = (own: readonly string[]) => own.every((date) => (dates.get(date) as Sums).debit === (dates.get(date) as Sums).credit);
  const byMonth = (own: readonly string[]) => group(own, monthOf);
  if (balanced(real)) return byMonth(real);
  const years = group(real, yearOf);
  if (years.size < 2 || ![...years.values()].some(balanced)) return new Map([together(real)]);
  const out = new Map<string, string[]>();
  for (const own of years.values()) {
    for (const [month, days] of balanced(own) ? byMonth(own) : new Map([[monthOf(own[0]), own]])) out.set(month, days);
  }
  return out;
}

function group(dates: readonly string[], by: (date: string) => string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const date of dates) out.set(by(date), [...(out.get(by(date)) ?? []), date]);
  return out;
}

// ─── Port of the analysis (its graph never reaches the service) ──────────

/** What sharing out a file needs of its reading. */
export interface PeriodsInput {
  reading: Pick<WholeReading, 'loadable'>;
  /** The lines of the tables that load, in the order of the file; it is asked twice. */
  rows(): AsyncIterable<{ table: WholeTable; rows: NormalizedRow[] }>;
  /** Throws once the run was cancelled or its time is over. */
  checkpoint(): Promise<void>;
}

/**
 * What the fast lane uses of the big migrations. Bound to
 * `ImportYearSplitService` in the module (same guard as `ImportSplitStage`).
 */
export abstract class ImportPeriodsStage {
  /** `null` when those tables can be shared out by periods; otherwise, why not. */
  abstract refusal(run: StagingRunRecord, tables: readonly WholeTable[]): Promise<string | null>;
  /** Shares them out: `run` stays as part 1. Answers why it was not possible, or `null`. */
  abstract divide(run: StagingRunRecord, input: PeriodsInput): Promise<string | null>;
}

// ─── Slices of the file ────────────────────────────────────────────────

const PERIOD_OF = /^period_of:(\d+):(\d+)$/;

/** `import_sources.origin_ref` of a slice: the run and the table of the whole file it comes from. */
export const periodOriginRef = (runId: number, tableId: bigint): string => `period_of:${runId}:${tableId}`;

export function periodOrigin(ref: string | null | undefined): { run_id: number; table_id: bigint } | null {
  const match = PERIOD_OF.exec(ref ?? '');
  return match ? { run_id: Number(match[1]), table_id: BigInt(match[2]) } : null;
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const monthName = (month: string): string => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

/** «ene 2023 a mar 2023», «ene 2023», «sin fecha». */
export function periodName({ from, to }: Pick<ImportPeriodPart, 'from' | 'to'>): string {
  if (!from || !to) return 'sin fecha';
  return from === to ? monthName(from) : `${monthName(from)} a ${monthName(to)}`;
}
