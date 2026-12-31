import { Prisma } from '@prisma/client';
import { importOutcomeReasonText } from '../../outcomes/import-row-outcomes.labels';
import type { ImportRowOutcome } from '../../contracts/imports-contract';
import {
  RECONCILIATION_BASES,
  baseOf,
  isCountLine,
  isMoneyLine,
  yearOf,
  type DeclaredTotals,
  type MissingGroup,
  type ReconciliationBase,
  type ReconciliationLineView,
  type ReconciliationReason,
  type ReconciliationStatus,
  type RetriedFigures,
  type StoredReconciliationTable,
} from './reconciliation.types';

/**
 * How the totals are compared (S26b). Pure and exact: decimals, never a
 * float. The rule above all: what the previous system said is only known when
 * its file has a total or the person writes it; without it nothing «Cuadra».
 */

type Decimal = Prisma.Decimal;
const dec = (value: string): Decimal => new Prisma.Decimal(value);
const sum = (values: readonly string[]): Decimal => values.reduce((total, value) => total.add(value), dec('0'));

export const STATUS_TEXTS: Readonly<Record<ReconciliationStatus, string>> = {
  match: 'Cuadra',
  review: 'Revisar',
  no_data: 'Sin dato para comparar',
};

/** `−$50.000`, `$1.234,50`, `12,5`: the same text in the screen, the PDF and the workbook. */
export function figureText(value: string | Decimal, money: boolean, currency: string): string {
  const amount = money ? new Prisma.Decimal(value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : new Prisma.Decimal(value);
  const [whole, cents] = (money && !amount.isInteger() ? amount.abs().toFixed(2) : amount.abs().toFixed()).split('.');
  const digits = `${whole.replace(/\B(?=(\d{3})+$)/g, '.')}${cents ? `,${cents}` : ''}`;
  return `${amount.isNegative() && !amount.isZero() ? '−' : ''}${money ? (currency === 'COP' ? '$' : `${currency} `) : ''}${digits}`;
}

const LABELS: Readonly<Record<ReconciliationBase, string>> = {
  products: 'Productos',
  inventory_units: 'Unidades en inventario',
  inventory_value: 'Valor del inventario',
  customers: 'Clientes',
  receivables: 'Por cobrar',
  payables: 'Por pagar',
  wallets: 'Saldos a favor',
  layaway: 'Planes separe (abonado)',
  opening_debit: 'Débitos de los saldos iniciales',
  opening_credit: 'Créditos de los saldos iniciales',
  journal_debit: 'Débitos',
  journal_credit: 'Créditos',
};

export function lineLabel(key: string): string {
  const year = yearOf(key);
  const label = LABELS[baseOf(key)];
  if (year === null) return label;
  return year === 'none' ? `${label} sin fecha` : year === 'all' ? `${label} de todos los años` : `${label} de ${year}`;
}

/** What one row of the line is, one and several. */
const ROW_NAMES: Readonly<Record<ReconciliationBase, readonly [string, string]>> = {
  products: ['producto', 'productos'],
  inventory_units: ['fila de inventario', 'filas de inventario'],
  inventory_value: ['fila de inventario', 'filas de inventario'],
  customers: ['cliente', 'clientes'],
  receivables: ['factura', 'facturas'],
  payables: ['cuenta por pagar', 'cuentas por pagar'],
  wallets: ['saldo a favor', 'saldos a favor'],
  layaway: ['plan separe', 'planes separe'],
  opening_debit: ['cuenta', 'cuentas'],
  opening_credit: ['cuenta', 'cuentas'],
  journal_debit: ['línea de asiento', 'líneas de asiento'],
  journal_credit: ['línea de asiento', 'líneas de asiento'],
};

const count = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, '.');

export function missingReasonText(outcome: string, code: string | null): string {
  const text = importOutcomeReasonText(outcome as ImportRowOutcome, code);
  if (text) return text;
  if (outcome === 'existing') return 'Ya existe en la tienda.';
  return outcome === 'pending' ? 'La carga terminó antes de llegar a la fila.' : 'La fila no se cargó.';
}

/** By year, its debits next to its credits; what has no year goes last. */
const orderOf = (key: string): string => {
  const base = baseOf(key);
  const at = RECONCILIATION_BASES.indexOf(base === 'journal_credit' ? 'journal_debit' : base);
  const year = yearOf(key);
  return [String(at).padStart(2, '0'), year === null ? '' : year === 'none' ? 'x' : year === 'all' ? 'z' : year, base === 'journal_credit' ? 1 : 0].join('|');
};

export interface CountedRun {
  run_id: number;
  /** Parts of the same file («Dividir») add up; the same file imported twice counts once. */
  split_group_id: string | null;
  tables: readonly StoredReconciliationTable[];
}

export interface ReconciliationInput {
  runs: readonly CountedRun[];
  missing: readonly MissingGroup[];
  retried: readonly RetriedFigures[];
  declared: DeclaredTotals;
  currency: string;
}

/** Tables whose rows are the ones of the previous system: each table of each file once. */
function readings(runs: readonly CountedRun[]): StoredReconciliationTable[][] {
  const files = new Map<string, Map<string, StoredReconciliationTable[]>>();
  for (const run of runs) {
    for (const table of run.tables.filter((t) => !t.retry)) {
      const key = `${table.sha256}|${table.table_key}`;
      const by = files.get(key) ?? new Map<string, StoredReconciliationTable[]>();
      const group = run.split_group_id ?? String(run.run_id);
      by.set(group, [...(by.get(group) ?? []), table]);
      files.set(key, by);
    }
  }
  // The last time it was imported: the one whose results count.
  return [...files.values()].map((by) => [...by.values()].at(-1)!);
}

export function reconcile({ runs, missing, retried, declared, currency }: ReconciliationInput): ReconciliationLineView[] {
  const all = runs.flatMap((run) => run.tables);
  const files = readings(runs);
  const counted = [...files.flat(), ...all.filter((t) => t.retry)];

  /** The total of the files, only when every file of the line has one. */
  const printedOf = (key: string): string | null => {
    const base = baseOf(key);
    const has = (table: StoredReconciliationTable) => (yearOf(key) === 'all' ? Object.keys(table.lines).some((line) => baseOf(line) === base) : key in table.lines);
    const own = files.filter((tables) => tables.some(has));
    const totals = own.map((tables) => tables.find((table) => table.printed[key] !== undefined)?.printed[key]);
    return own.length > 0 && totals.every((total): total is string => total !== undefined) ? sum(totals).toFixed() : null;
  };

  const keys = new Set([...all.flatMap((table) => Object.keys(table.lines)), ...Object.keys(declared)]);
  // The file adds its years together: the only thing to compare is all of them.
  for (const base of ['journal_debit', 'journal_credit']) {
    const years = [...keys].filter((key) => baseOf(key) === base && yearOf(key) !== 'all');
    if (years.length > 1 && printedOf(`${base}:all`) !== null && years.some((key) => printedOf(key) === null)) keys.add(`${base}:all`);
  }

  return [...keys]
    .sort((a, b) => (orderOf(a) < orderOf(b) ? -1 : 1))
    .map((key) => {
      const base = baseOf(key);
      const own = (line: string): boolean => (yearOf(key) === 'all' ? baseOf(line) === base : line === key);
      const money = isMoneyLine(key);
      const text = (value: string | Decimal) => figureText(value, money, currency);
      const linesOf = (tables: readonly StoredReconciliationTable[]) =>
        tables.flatMap((table) => Object.entries(table.lines).filter(([line]) => own(line)).map(([, line]) => line));

      const mine = missing.filter((group) => own(group.line) && group.rows > 0);
      const again = retried.filter((group) => own(group.line));
      const fileLines = linesOf(counted);
      const known = fileLines.length > 0 && fileLines.every((line) => line.file !== null);
      const rows = known ? sum(fileLines.map((line) => line.file as string)).sub(sum(again.map((group) => group.amount))) : null;
      const unread = known ? fileLines.reduce((n, line) => n + line.unread, 0) - again.reduce((n, group) => n + group.unread, 0) : 0;
      const missed = sum(mine.map((group) => group.amount));
      // Rows on both sides: what is in Vendix is what the files brought and did not miss.
      const vendix = isCountLine(key) && rows ? rows.sub(missed) : sum(linesOf(all).map((line) => line.vendix));

      const written = declared[key]?.amount ?? null;
      const printed = written === null ? printedOf(key) : null;
      const total = written ?? printed;
      const missing_rows = mine.reduce((n, group) => n + group.rows, 0);

      let status: ReconciliationStatus;
      let origin: Decimal | null = total === null ? null : dec(total);
      if (origin) status = vendix.equals(origin) ? 'match' : 'review';
      else if (isCountLine(key) && rows) {
        origin = rows;
        status = vendix.equals(rows) ? 'match' : 'review';
      } else if (rows && (!vendix.equals(rows) || missing_rows > 0 || unread > 0)) {
        origin = rows;
        status = 'review';
      } else status = missing_rows > 0 ? 'review' : 'no_data';

      const difference = origin ? vendix.sub(origin) : null;
      const reasons: ReconciliationReason[] = mine.map((group) => ({
        ...group,
        amount_text: text(group.amount),
        text: missingReasonText(group.outcome, group.code),
      }));

      const notes: string[] = [];
      if (status === 'no_data' && rows && !rows.isZero()) {
        notes.push(`Lo que cargaste suma ${text(rows)}, pero el archivo no trae el total de tu sistema anterior. Escríbelo para compararlo.`);
      } else if (status === 'no_data') notes.push('El archivo no trae el total de tu sistema anterior. Escríbelo para compararlo.');
      if (status === 'review' && total === null && rows && !isCountLine(key)) notes.push('El archivo no trae un total: se compara con la suma de sus filas.');
      if (unread > 0) notes.push(unread === 1 ? '1 fila trae una cifra que no se pudo leer.' : `${count(unread)} filas traen una cifra que no se pudo leer.`);
      const unexplained = status === 'review' && difference ? difference.add(missed) : dec('0');
      if (unexplained.isPositive() && !unexplained.isZero()) {
        notes.push(`En Vendix quedaron ${text(unexplained)} de más: puede ser una fila que agregaste o corregiste en Revisar, o un archivo cargado dos veces.`);
      } else if (unexplained.isNegative()) {
        notes.push(`${text(unexplained.abs())} de la diferencia no están en ninguna fila que se quedara por fuera: revisa el total o las filas que cambiaste en Revisar.`);
      }

      return {
        key,
        label: lineLabel(key),
        money,
        origin: origin?.toFixed() ?? null,
        origin_text: origin ? text(origin) : 'Sin dato',
        origin_from: written !== null ? 'person' : printed !== null ? 'file_total' : origin ? 'file_rows' : null,
        vendix: vendix.toFixed(),
        vendix_text: text(vendix),
        difference: difference?.toFixed() ?? null,
        difference_text: difference ? text(difference) : null,
        status,
        status_text: STATUS_TEXTS[status],
        headline: headlineOf(base, reasons, missing_rows, missed, text, isCountLine(key)),
        reasons,
        missing_rows,
        notes,
      };
    });
}

/** «Falta 1 factura de $50.000: el saldo no es válido». */
function headlineOf(base: ReconciliationBase, reasons: readonly ReconciliationReason[], rows: number, amount: Decimal, text: (value: Decimal) => string, counts: boolean): string | null {
  if (rows === 0) return null;
  const [one, many] = ROW_NAMES[base];
  const worth = counts || amount.isZero() ? '' : base === 'inventory_units' ? ` (${text(amount)} unidades)` : rows === 1 ? ` de ${text(amount)}` : ` por ${text(amount)}`;
  const why = reasons.length === 1 ? `: ${reasons[0].text.charAt(0).toLowerCase()}${reasons[0].text.slice(1).replace(/\.$/, '')}` : '';
  return `${rows === 1 ? `Falta 1 ${one}` : `Faltan ${count(rows)} ${many}`}${worth}${why}`;
}

/** Of the whole report: it only «Cuadra» when every line does. */
export function overallStatus(lines: readonly Pick<ReconciliationLineView, 'status'>[]): ReconciliationStatus {
  if (lines.some((line) => line.status === 'review')) return 'review';
  return lines.length > 0 && lines.every((line) => line.status === 'match') ? 'match' : 'no_data';
}
