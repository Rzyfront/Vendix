import { Prisma } from '@prisma/client';
import { importOutcomeReasonText } from '../../outcomes/import-row-outcomes.labels';
import type { ImportRowOutcome } from '../../contracts/imports-contract';
import { MAX_REPEATED, NO_REPEATED, type RecordChain, type RepeatedRecords } from './reconciliation.records';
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
  type StoredLine,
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

/** What rounding can change in a row, or in a total: half a cent. */
const HALF_CENT = dec('0.005');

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

const ALREADY_THERE = 'Ya existe en la tienda.';

export function missingReasonText(outcome: string, code: string | null): string {
  const text = importOutcomeReasonText(outcome as ImportRowOutcome, code);
  if (text) return text;
  if (outcome === 'existing') return ALREADY_THERE;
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
  /** The same record in several files, or counted again. */
  repeated?: RepeatedRecords;
  currency: string;
}

/** A table of a file of the previous system: once, however many imports or parts read it. */
interface Reading {
  tables: StoredReconciliationTable[];
  /** Imports that read it. */
  runs: ReadonlySet<number>;
}

const last = (chain: RecordChain): RecordChain['said'][number] => chain.said[chain.said.length - 1];

/** A file of these imports, as `import_sources` has it. */
export interface ReportedFile {
  id: number;
  sha256: string;
  file_name: string;
  origin_ref: string | null;
  storage_status: string;
}

/**
 * Names of the files nobody could read (with a password, damaged or empty):
 * they have no sheet, so no total says that something of them is missing. One
 * that was changed for another, or is read under the same name, is solved.
 */
export function unreadFiles(files: readonly ReportedFile[], read: ReadonlySet<number>): string[] {
  const good = files.filter((file) => read.has(file.id));
  const replaced = new Set(files.map((file) => /^replaces_source:(\d+)$/.exec(file.origin_ref ?? '')?.[1]));
  const left = files.filter(
    (file) =>
      !read.has(file.id) && file.storage_status !== 'pending_upload' && !replaced.has(String(file.id)) && !good.some((other) => other.sha256 === file.sha256 || other.file_name === file.file_name),
  );
  return [...new Set(left.map((file) => file.file_name))];
}

export const fileOf = (table: StoredReconciliationTable): string => table.whole ?? `${table.sha256}|${table.table_key}`;

function readings(runs: readonly CountedRun[]): Map<string, Reading> {
  const files = new Map<string, { by: Map<string, StoredReconciliationTable[]>; runs: Set<number> }>();
  for (const run of runs) {
    for (const table of run.tables.filter((t) => !t.retry)) {
      const file = files.get(fileOf(table)) ?? { by: new Map<string, StoredReconciliationTable[]>(), runs: new Set<number>() };
      const group = run.split_group_id ?? String(run.run_id);
      file.by.set(group, [...(file.by.get(group) ?? []), table]);
      file.runs.add(run.run_id);
      // In the order of the last time each one was loaded.
      files.delete(fileOf(table));
      files.set(fileOf(table), file);
    }
  }
  // The last time it was imported: the one whose results count.
  return new Map([...files].map(([key, { by, runs: read }]) => [key, { tables: [...by.values()].at(-1)!, runs: read }]));
}

/** What the previous system said of a line, and who says it. */
interface Said {
  total: Decimal | null;
  from: 'person' | 'file_total' | null;
  /** Totals the person wrote that were added up. */
  written: number;
  /** The person wrote one, but only of some of these imports. */
  partial: boolean;
}

export function reconcile({ runs, missing, retried, declared, repeated = NO_REPEATED, currency }: ReconciliationInput): ReconciliationLineView[] {
  const all = runs.flatMap((run) => run.tables);
  const files = readings(runs);
  const once = [...files.values()].flatMap((file) => file.tables);
  const again = all.filter((t) => t.retry);
  /** Its rows are the ones of a file that is already here. */
  const alone = again.filter((t, i) => !files.has(fileOf(t)) && again.findIndex((other) => fileOf(other) === fileOf(t)) === i);

  const chainsIn = (key: string): RecordChain[] =>
    repeated.chains.filter((chain) => (yearOf(key) === 'all' ? baseOf(chain.line) === baseOf(key) : chain.line === key));

  /**
   * The total of every file of the line: the one the person wrote for its
   * import, or the one it brings. With one missing there is none: it would be
   * compared with what the other files loaded too.
   */
  const saidOf = (key: string): Said => {
    const base = baseOf(key);
    const chains = chainsIn(key);
    const has = (table: StoredReconciliationTable) => (yearOf(key) === 'all' ? Object.keys(table.lines).some((line) => baseOf(line) === base) : key in table.lines);
    const own = [...files].flatMap(([name, file]) => (file.tables.some(has) ? [{ ...file, name }] : []));
    const covered = new Set<(typeof own)[number]>();
    const spoken = new Set<number>();
    const totals: { files: Set<string>; amount: string }[] = [];
    // The last one written wins over the ones of the same files.
    for (const entry of [...(declared[key] ?? [])].sort((a, b) => b.at.localeCompare(a.at))) {
      const of = own.filter((file) => entry.runs.some((id) => file.runs.has(id)));
      if (!runs.some((run) => entry.runs.includes(run.run_id)) || of.some((file) => covered.has(file)) || entry.runs.some((id) => spoken.has(id))) continue;
      for (const file of of) covered.add(file);
      for (const id of entry.runs) spoken.add(id);
      totals.push({ files: new Set(of.map((file) => file.name)), amount: entry.amount });
    }
    const written = totals.length;
    const silent: string[] = [];
    for (const file of own.filter((f) => !covered.has(f))) {
      const amount = file.tables.find((table) => table.printed[key] !== undefined)?.printed[key];
      if (amount === undefined) silent.push(file.name);
      else totals.push({ files: new Set([file.name]), amount });
    }
    const none: Said = { total: null, from: null, written, partial: written > 0 };
    const spokenFor = new Set(totals.flatMap((total) => [...total.files]));
    // A file without a total adds nothing when everything it brings is in the ones that have it.
    const brings = (file: string) => chains.filter((chain) => chain.said.some((said) => said.file === file));
    if (silent.some((file) => brings(file).length === 0 || brings(file).some((chain) => !chain.said.some((said) => spokenFor.has(said.file))))) return none;
    if (totals.length === 0) return none;
    // What two totals have in common counts in the last one that was loaded.
    const names = [...files.keys()];
    const turn = (total: { files: Set<string> }) => Math.max(-1, ...[...total.files].map((file) => names.indexOf(file)));
    totals.sort((a, b) => turn(b) - turn(a));
    let total = sum(totals.map((one) => one.amount));
    for (const chain of chains) {
      if (chain.said.length < 2) continue;
      const [, ...again] = totals.filter((one) => chain.said.some((said) => one.files.has(said.file)));
      for (const one of again) {
        const { amount } = chain.said.filter((said) => one.files.has(said.file)).at(-1)!;
        if (amount === null) return none;
        total = total.sub(amount);
      }
    }
    return { total, from: written > 0 ? 'person' : 'file_total', written, partial: false };
  };

  const keys = new Set([...all.flatMap((table) => Object.keys(table.lines)), ...Object.keys(declared)]);
  // The file adds its years together: the only thing to compare is all of them.
  for (const base of ['journal_debit', 'journal_credit']) {
    const years = [...keys].filter((key) => baseOf(key) === base && yearOf(key) !== 'all');
    if (saidOf(`${base}:all`).total !== null && years.some((key) => saidOf(key).total === null)) keys.add(`${base}:all`);
  }

  return [...keys]
    .sort((a, b) => (orderOf(a) < orderOf(b) ? -1 : 1))
    .map((key) => {
      const base = baseOf(key);
      const own = (line: string): boolean => (yearOf(key) === 'all' ? baseOf(line) === base : line === key);
      const money = isMoneyLine(key);
      const counts = isCountLine(key);
      const text = (value: string | Decimal) => figureText(value, money, currency);
      const linesOf = (tables: readonly StoredReconciliationTable[]) =>
        tables.flatMap((table) => Object.entries(table.lines).filter(([line]) => own(line)).map(([, line]) => line));
      const adds = (lines: readonly StoredLine[], field: 'unread' | 'silent' | 'unvalued' | 'inexact') => lines.reduce((n, line) => n + (line[field] ?? 0), 0);

      const mine = missing.filter((group) => own(group.line) && group.rows > 0);
      // A product loaded again is one of the file, even if only the row of one of its variants was.
      const before = counts ? [] : retried.filter((group) => own(group.line));
      const chains = chainsIn(key);
      const twice = chains.filter((chain) => chain.said.length > 1);
      // Said again in full by the files that came later: not even what it does not say matters.
      const gone = new Set(before.length > 0 || twice.length === 0 ? [] : [...files.keys()].filter((file) => chains.some((c) => c.said.some((s) => s.file === file)) && chains.every((c) => last(c).file !== file)));
      const fileLines = linesOf([...once, ...(counts ? alone : again)].filter((table) => !gone.has(fileOf(table))));
      const repeats = twice.flatMap((chain) => chain.said.slice(0, -1).filter(({ file }) => !gone.has(file)));
      const known = fileLines.length > 0 && fileLines.every((line) => line.file !== null);
      // Rows come exact: only what they add up to is rounded.
      const cents = (value: Decimal) => (money ? value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : value);
      const rows = known
        ? cents(sum(fileLines.map((line) => line.file as string)).sub(sum(before.map((group) => group.amount))).sub(sum(repeats.map(({ amount }) => amount ?? '0'))))
        : null;
      const unread = Math.max(0, adds(fileLines, 'unread') - before.reduce((n, group) => n + group.unread, 0) - repeats.filter(({ amount }) => amount === null).length);
      const silent = adds(fileLines, 'silent');
      const missed = sum(mine.map((group) => group.amount));
      // Rows on both sides: what is in Vendix is what the files brought and did not miss.
      const vendix = counts && rows ? rows.sub(missed) : cents(sum(linesOf(all).map((line) => line.vendix)).sub(repeated.replaced[key] ?? '0'));
      const rounding = sum(linesOf(all).map((line) => line.rounding ?? '0'));
      /** Each row Vendix rounded may be half a cent away, and the total of the other system another half. */
      const inexact = adds(linesOf(all), 'inexact');
      const slack = inexact > 0 ? HALF_CENT.mul(inexact + 1) : dec('0');
      const close = (one: Decimal, other: Decimal): boolean => one.sub(other).abs().lte(slack);

      const { total, from, written, partial } = saidOf(key);
      const missing_rows = mine.reduce((n, group) => n + group.rows, 0);
      const short = missing_rows > 0 || unread > 0;
      /** Too many repeated records to look for them: what is in two files counts twice. */
      const over = repeated.over?.includes(base) ?? false;
      /** The file has one total for all its years, and it is compared in a line of its own. */
      const inAll = yearOf(key) !== null && yearOf(key) !== 'all' && keys.has(`${base}:all`);

      let status: ReconciliationStatus;
      let origin: Decimal | null = total;
      if (origin) status = close(vendix, origin) && !short && !over ? 'match' : 'review';
      else if (rows && (short || !close(vendix.sub(rounding), rows))) {
        origin = rows;
        status = 'review';
      } else status = short ? 'review' : 'no_data';

      const difference = origin ? vendix.sub(origin) : null;
      const reasons: ReconciliationReason[] = mine.map((group) => ({
        ...group,
        amount_text: text(group.amount),
        text: missingReasonText(group.outcome, group.code),
      }));

      const notes: string[] = [];
      if (twice.length > 0) {
        const [one, many] = ROW_NAMES[base];
        notes.push(`${count(twice.length)} ${twice.length === 1 ? `${one} está en más de un archivo o en más de una hoja: cuenta` : `${many} están en más de un archivo o en más de una hoja: cada una cuenta`} una sola vez, con lo último que cargaste.`);
      }
      if (over) notes.push(`Estos archivos tienen más de ${count(MAX_REPEATED)} registros repetidos y no los comparé uno por uno: lo que está en dos archivos cuenta dos veces. Quita del informe la importación que repite los datos.`);
      if (partial) notes.push('El total que escribiste es solo de una parte de estas importaciones. Escribe el de todas juntas para compararlo.');
      else if (status === 'no_data' && inAll) notes.push(`El archivo trae un solo total para todos los años: está comparado en «${lineLabel(`${base}:all`)}».`);
      else if (status === 'no_data' && rows && !rows.isZero()) {
        const brings = counts ? `El archivo trae ${text(rows)} ${ROW_NAMES[base][rows.equals(1) ? 0 : 1]}` : `Lo que cargaste suma ${text(rows)}`;
        notes.push(`${brings}, pero no trae el total de tu sistema anterior. Escríbelo para compararlo.`);
      } else if (status === 'no_data') notes.push('El archivo no trae el total de tu sistema anterior. Escríbelo para compararlo.');
      if (written > 1 && !partial) notes.push('El total del sistema anterior es la suma de los que escribiste en cada importación.');
      if (status === 'review' && total === null && origin) notes.push('El archivo no trae un total: se compara con la suma de sus filas.');
      if (!counts && reasons.some((reason) => reason.text === ALREADY_THERE)) notes.push('Si lo que ya estaba lo cargaste en otra importación, agrégala con «Sumar otras importaciones».');
      if (unread > 0) notes.push(unread === 1 ? '1 fila trae una cifra que no se pudo leer.' : `${count(unread)} filas traen una cifra que no se pudo leer.`);
      if (silent > 0) notes.push(`El archivo no trae el costo de ${count(silent)} ${silent === 1 ? 'fila' : 'filas'}.`);
      const unvalued = adds(linesOf(all), 'unvalued');
      if (unvalued > 0) notes.push(`Vendix ya tenía la existencia de ${count(unvalued)} de ellas: su valor no está sumado aquí.`);
      if (difference && !rounding.isZero()) {
        notes.push(`${text(rounding.abs())} ${rounding.isNegative() ? 'de menos' : 'de más'} en Vendix son del costo por unidad de inventario, que se guarda con dos decimales.`);
      }
      if (status === 'match' && difference && !difference.isZero()) {
        notes.push(`${text(difference.abs())} de diferencia son del redondeo: Vendix guarda el valor de cada fila con dos decimales.`);
      }
      const left = status === 'review' && difference ? difference.add(missed).sub(rounding) : dec('0');
      const unexplained = left.abs().lte(slack) ? dec('0') : left;
      if (difference?.isZero() && !unexplained.isZero()) {
        notes.push('El total coincide aunque falten filas: revisa si una fila que agregaste o corregiste en Revisar compensa lo que falta.');
      } else if (unexplained.isPositive() && !unexplained.isZero()) {
        notes.push(`En Vendix quedaron ${text(unexplained)} de más: puede ser ${surplusOf(base, { unread, silent, several: runs.length > 1 })}.`);
      } else if (unexplained.isNegative()) {
        notes.push(`${text(unexplained.abs())} de la diferencia no salen en las filas que faltan. Mira si tu archivo trae filas repetidas, que se cargan una sola vez; si no, revisa el total o las filas que cambiaste en Revisar.`);
      }

      return {
        key,
        label: lineLabel(key),
        money,
        origin: origin?.toFixed() ?? null,
        origin_text: origin ? text(origin) : 'Sin dato',
        origin_from: from ?? (origin ? 'file_rows' : null),
        vendix: vendix.toFixed(),
        vendix_text: text(vendix),
        difference: difference?.toFixed() ?? null,
        difference_text: difference ? text(difference) : null,
        status,
        status_text: STATUS_TEXTS[status],
        headline: headlineOf(base, reasons, missing_rows, missed, text, counts),
        reasons,
        missing_rows,
        notes,
      };
    });
}

/** Where a figure Vendix has and the previous system does not may come from: only what can have happened. */
function surplusOf(base: ReconciliationBase, { unread, silent, several }: { unread: number; silent: number; several: boolean }): string {
  const causes = [
    ...(unread > 0 ? ['lo que valen las filas que no se pudieron leer'] : []),
    ...(silent > 0 ? ['el costo que esos productos ya tenían en Vendix'] : []),
    ...(base === 'opening_debit' || base === 'opening_credit' ? ['la línea de cuadre que Vendix agrega a los saldos iniciales'] : []),
    'una fila que agregaste o corregiste en Revisar',
    ...(several ? ['un archivo cargado dos veces'] : []),
  ];
  return causes.length === 1 ? causes[0] : `${causes.slice(0, -1).join(', ')} o ${causes.at(-1)}`;
}

const areThere = (reasons: readonly ReconciliationReason[]): boolean => reasons.length > 0 && reasons.every(({ text }) => text === ALREADY_THERE);

/** «Falta 1 factura de $50.000: el saldo no es válido». */
function headlineOf(base: ReconciliationBase, reasons: readonly ReconciliationReason[], rows: number, amount: Decimal, text: (value: Decimal) => string, counts: boolean): string | null {
  if (rows === 0) return null;
  const [one, many] = ROW_NAMES[base];
  const worth = counts || amount.isZero() ? '' : base === 'inventory_units' ? ` (${text(amount)} unidades)` : rows === 1 ? ` de ${text(amount)}` : ` por ${text(amount)}`;
  // In Vendix from before: it is this load that did not bring it.
  if (areThere(reasons)) return `${rows === 1 ? `Ya estaba en la tienda 1 ${one}` : `Ya estaban en la tienda ${count(rows)} ${many}`}${worth} que esta carga no sumó`;
  const why = reasons.length === 1 ? `: ${reasons[0].text.charAt(0).toLowerCase()}${reasons[0].text.slice(1).replace(/\.$/, '')}` : '';
  return `${rows === 1 ? `Falta 1 ${one}` : `Faltan ${count(rows)} ${many}`}${worth}${why}`;
}

/** Rows each line of a file gets when they do not all fit: the short ones whole, and the rest in equal parts. */
export function shareRows(wanted: readonly number[], max: number): number[] {
  const given = wanted.map(() => 0);
  let left = max;
  const order = wanted.map((_, i) => i).sort((a, b) => wanted[a] - wanted[b]);
  order.forEach((i, at) => {
    given[i] = Math.min(wanted[i], Math.floor(left / (order.length - at)));
    left -= given[i];
  });
  return given;
}

/** Of the whole report: it only «Cuadra» when every line does. A year without a total goes with the one of all of them. */
export function overallStatus(all: readonly Pick<ReconciliationLineView, 'key' | 'status'>[]): ReconciliationStatus {
  const together = new Set(all.filter(({ key, status }) => yearOf(key) === 'all' && status !== 'no_data').map(({ key }) => baseOf(key)));
  const lines = all.filter(({ key, status }) => !(status === 'no_data' && yearOf(key) !== null && together.has(baseOf(key))));
  if (lines.some((line) => line.status === 'review')) return 'review';
  return lines.length > 0 && lines.every((line) => line.status === 'match') ? 'match' : 'no_data';
}
