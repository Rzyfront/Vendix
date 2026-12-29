import { createHash } from 'crypto';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { ImportDocumentAdjustmentKind, ImportDocumentCheckView, ImportDocumentTotalCheck } from '../../contracts/imports-contract';
import { sameDocument } from '../../match/import-existing.core';
import type { NormalizeCellIssue } from '../../normalize/normalize.types';
import { cellText, parseDateCell, parseDocumentCell, parseQuantityCell } from '../../normalize/value-parsers';
import {
  DOCUMENT_DOUBT_CODES,
  OTHER_TOTAL_MESSAGE,
  UNASSIGNED_TOTAL_MESSAGE,
  UNKNOWN_TOTAL_MESSAGE,
  UNCHECKED_TOTAL_MESSAGE,
  BLANK_TOTAL_MESSAGE,
  ISSUE_MESSAGES,
  type DocumentCheckColumn,
  type DocumentCheckRow,
  type DocumentCheckTable,
} from './document-check.types';
import { documentAmount, printedAmount, documentFigure, round, tolerance, near } from './document-figures';
import {
  type SummaryKind,
  labelKey,
  summaryKind,
  isPayable,
  asksToPay,
  maybeDocumentTotal,
  type HeaderPair,
  pairSoundsLikeTotal,
} from './document-labels';
import { type Roles, type SummaryRow, CURRENCY } from './document-rows';

/** The lines of each document against the total it prints (§7.2 E4, §7.5). */

// ─── Header of the document ─────────────────────────────────────────────────

interface DocumentHeader {
  pairs: HeaderPair[];
  /** Labels read without their value. */
  blank: HeaderPair[];
  /** What the person chose or wrote in «Datos del documento». */
  assigned: Map<string, string>;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function readHeader(stored: unknown): DocumentHeader {
  const box = asRecord(stored);
  const list = Array.isArray(stored) ? stored : Array.isArray(box.detected) ? box.detected : Array.isArray(box.fields) ? box.fields : [];
  const read = list.map(asRecord).flatMap((pair): HeaderPair[] => {
    const key = cellText(pair.key);
    return key ? [{ key, label: cellText(pair.label) || key, value: cellText(pair.value) }] : [];
  });
  const pairs = read.filter((pair) => pair.value);
  const assigned = new Map<string, string>();
  for (const [key, choice] of Object.entries(asRecord(box.assigned))) {
    const { value, header_key } = asRecord(choice);
    const text = typeof value === 'string' ? cellText(value) : pairs.find((p) => p.key === header_key)?.value;
    if (text) assigned.set(key, text);
  }
  return { pairs, blank: read.filter((pair) => !pair.value), assigned };
}

const INVOICE_NUMBER =
  /^(invoice number|(numero|no|n|nro)( de)?( la)? (factura|documento|remision)|(factura|documento|remision)( electronica)?( de venta)?( (numero|no|n|nro))?)$/;

function invoiceNumberOf(header: DocumentHeader): string | null {
  const value =
    header.assigned.get('invoice_number') ??
    header.pairs.find((p) => INVOICE_NUMBER.test(headerKey(p.key)) || INVOICE_NUMBER.test(headerKey(p.label)))?.value;
  const key = value?.toLowerCase().replace(/[^a-z0-9]/g, '');
  return key || null;
}

/** The NIT of who sells, never the one of the buyer («NIT cliente»): the labels a purchase reads. */
const SUPPLIER_NIT = /^(nit( (del )?(proveedor|emisor|vendedor))?|rut)$/;

/** A NIT that can tell two suppliers apart; one whose verification digit is wrong was misread. */
function nitNumber(value: string | undefined): string | null {
  const read = value ? parseDocumentCell(value, 'nit') : null;
  return read && !read.dv_mismatch ? read.document.number : null;
}

/** NIT of the supplier of one document, as its pages say it. */
interface SupplierNit {
  /** The first one read, or the one the person wrote. */
  own: string | null;
  assigned: boolean;
  /** Every one read: a page may also print the one of the buyer as «NIT». */
  all: string[];
}

function supplierNitOf(header: DocumentHeader): SupplierNit {
  const read = header.pairs.flatMap((p) => (SUPPLIER_NIT.test(headerKey(p.key)) ? (nitNumber(p.value) ?? []) : []));
  const written = nitNumber(header.assigned.get('nit'));
  return { own: written ?? read[0] ?? null, assigned: written !== null, all: written ? [written, ...read] : read };
}

/**
 * Another supplier, as the purchases tell it: both NIT were read and neither
 * page says the one of the other. What the person corrected in the first page
 * is not held against the next ones, which still have the misread one.
 */
function anotherSupplier(current: SupplierNit, next: SupplierNit): boolean {
  if (!current.own || !next.own || (current.assigned && !next.assigned)) return false;
  const says = (nit: SupplierNit, number: string) => nit.all.some((n) => sameDocument({ number: n, type: 'NIT' }, { number, type: 'NIT' }));
  return !says(current, next.own) && !says(next, current.own);
}

/**
 * A flat header with the data of several invoices (the reader takes two pages
 * at a time): one part per invoice. The same label with another number starts
 * one; without numbers, a total printed again MAY start one (`certain: false`).
 */
function headerParts(header: DocumentHeader): { parts: DocumentHeader[]; certain: boolean } {
  const split = (starts: (pair: HeaderPair, current: HeaderPair[]) => boolean): DocumentHeader[] => {
    const parts: HeaderPair[][] = [[]];
    for (const pair of header.pairs) {
      if (starts(pair, parts[parts.length - 1])) parts.push([]);
      parts[parts.length - 1].push(pair);
    }
    return parts.map((pairs) => ({ pairs, blank: [], assigned: new Map() }));
  };
  const number = (pair: HeaderPair) => pair.value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const isNumber = (pair: HeaderPair) => INVOICE_NUMBER.test(headerKey(pair.key)) || INVOICE_NUMBER.test(headerKey(pair.label));
  const same = (a: HeaderPair, b: HeaderPair) => headerKey(a.key) === headerKey(b.key);
  if (header.assigned.has('total') || header.assigned.has('invoice_number')) return { parts: [header], certain: true };
  const byNumber = split((pair, current) => isNumber(pair) && current.some((p) => isNumber(p) && same(p, pair) && number(p) !== number(pair)));
  if (byNumber.length > 1) return { parts: byNumber, certain: true };
  return { parts: split((pair, current) => pairKind(pair) === 'total' && current.some((p) => pairKind(p) === 'total' && same(p, pair))), certain: false };
}

/** Numbers of the invoices a stored header names, in its order. */
export function documentNumbers(stored: unknown): string[] {
  const { parts } = headerParts(readHeader(stored));
  return parts.flatMap((part) => invoiceNumberOf(part) ?? []);
}

const pairKind = ({ key, label }: HeaderPair): SummaryKind | null =>
  summaryKind(key) ?? summaryKind(label) ?? (asksToPay(key) || asksToPay(label) ? 'total' : null);

const totalsOf = (header: DocumentHeader): number[] =>
  header.pairs.flatMap((pair) => {
    const amount = pairKind(pair) === 'total' ? printedAmount(pair.value) : null;
    return amount === null ? [] : [amount];
  });

/** What the check says of the totals of a header. */
interface HeaderTotals {
  check?: TotalCheck;
  unassigned: boolean;
  /** Figures that only count lines or units; `null` when there is nothing to compare. */
  counts: ReadonlySet<number> | null;
}

/** Data of the header that cannot be read or explained: shown there, never blocking. */
export function headerDoubts(header: DocumentHeader, { check, unassigned, counts }: HeaderTotals): ImportDocumentCheckView['header_doubts'] {
  const out: ImportDocumentCheckView['header_doubts'] = [];
  const add = (key: string, code: NormalizeCellIssue) => out.push({ key, code, message: ISSUE_MESSAGES[code] });
  const said = [
    ...header.pairs.map((p) => ({ key: p.key, names: [headerKey(p.key), headerKey(p.label)], kind: pairKind(p), value: header.assigned.get(p.key) ?? p.value })),
    ...[...header.assigned].filter(([key]) => !header.pairs.some((p) => p.key === key)).map(([key, value]) => ({ key, names: [headerKey(key)], kind: summaryKind(key), value })),
  ];
  for (const { key, names, kind, value } of said) {
    if (names.some((n) => /^nit\b/.test(n))) {
      if (parseDocumentCell(value, 'nit')?.dv_mismatch) add(key, 'nit_dv_mismatch');
    } else if (names.some((n) => /^(date|fecha)\b/.test(n))) {
      const day = value.replace(/[T ]\d{1,2}:\d{2}.*$/, '');
      if (!parseDateCell(day, 'dmy')) add(key, 'invalid_date');
    } else if (kind === 'total' && printedAmount(value) === null) {
      add(key, 'invalid_number');
    }
  }
  for (const pair of header.assigned.has('total') ? [] : header.pairs) {
    const amount = printedAmount(pair.value);
    if (amount === null) continue;
    const doubt = (code: string, message: string) => out.push({ key: pair.key, code, message });
    const kind = pairKind(pair);
    if (kind === 'total' && unassigned) doubt(DOCUMENT_DOUBT_CODES.unassigned_total, UNASSIGNED_TOTAL_MESSAGE);
    else if (kind === 'total' && check?.unexplained.includes(amount)) doubt(DOCUMENT_DOUBT_CODES.other_total, OTHER_TOTAL_MESSAGE);
    else if (kind === 'subtotal' && check?.contradicted.includes(amount)) doubt(DOCUMENT_DOUBT_CODES.other_total, OTHER_TOTAL_MESSAGE);
    else if (!counts || unassigned) continue;
    else if ((kind === 'total' || kind === 'subtotal') && !check) {
      if (CURRENCY.test(pair.value) || !counts.has(amount)) doubt(DOCUMENT_DOUBT_CODES.unchecked_total, UNCHECKED_TOTAL_MESSAGE);
    } else if (pairSoundsLikeTotal(pair) && !counts.has(amount) && !check?.known.some((figure) => near(figure, amount))) {
      doubt(DOCUMENT_DOUBT_CODES.unknown_total, UNKNOWN_TOTAL_MESSAGE);
    }
  }
  // «Total» without its figure, and no other total to compare with.
  if (counts && check?.total.against !== 'total' && !header.assigned.has('total') && !header.pairs.some((pair) => pairKind(pair) === 'total')) {
    for (const { key } of header.blank.filter((pair) => pairKind(pair) === 'total')) {
      out.push({ key, code: DOCUMENT_DOUBT_CODES.unchecked_total, message: BLANK_TOTAL_MESSAGE });
    }
  }
  return out;
}

// ─── One document per printed total ─────────────────────────────────────────

/**
 * Tables of one file, in page order, by the document they come from: a PDF may
 * bring several invoices. A header with another invoice number, or with the
 * NIT of another supplier (u5-46), starts one; so does another total when no
 * header has a number. A page that does not say its NIT is told by the rest.
 */
export function groupDocuments<T extends { header: unknown }>(tables: readonly T[]): T[][] {
  const groups: { number: string | null; totals: number[]; nit: SupplierNit; tables: T[] }[] = [];
  for (const table of tables) {
    const header = readHeader(table.header);
    const number = invoiceNumberOf(header);
    const totals = totalsOf(header);
    const nit = supplierNitOf(header);
    const current = groups[groups.length - 1];
    const another =
      !!current &&
      (anotherSupplier(current.nit, nit) ||
        (number !== null && current.number !== null
          ? number !== current.number
          : number === null && current.number === null && totals.length > 0 && current.totals.length > 0 && !totals.some((t) => current.totals.includes(t))));
    if (!current || another) {
      groups.push({ number: documentNumbers(table.header).pop() ?? number, totals, nit, tables: [table] });
      continue;
    }
    // After a header with several invoices comes a page of the last one.
    current.number = documentNumbers(table.header).pop() ?? current.number;
    current.totals.push(...totals);
    const wins = nit.assigned && !current.nit.assigned;
    current.nit = {
      own: wins ? nit.own : (current.nit.own ?? nit.own),
      assigned: current.nit.assigned || nit.assigned,
      all: [...current.nit.all, ...nit.all],
    };
    current.tables.push(table);
  }
  return groups.map((group) => group.tables);
}

interface Adjustment {
  kind: ImportDocumentAdjustmentKind;
  amount: number;
}

const SUBTRACTS: readonly ImportDocumentAdjustmentKind[] = ['discount', 'withholding'];
const signed = (kind: ImportDocumentAdjustmentKind, amount: number): number =>
  round(SUBTRACTS.includes(kind) ? -Math.abs(amount) : amount);

/** Charges tried together to explain a total; a document never prints this many. */
const MAX_ADJUSTMENTS = 10;

/**
 * The charges that bring `lines` to `total`, or `null` when none do. The fewest
 * first: a total equal to the lines needs no VAT to explain it.
 */
function explain(total: number, lines: number, adjustments: readonly Adjustment[], margin: number): Adjustment[] | null {
  const list = adjustments.slice(0, MAX_ADJUSTMENTS);
  const count = (mask: number): number => list.filter((_, i) => mask & (1 << i)).length;
  const masks = Array.from({ length: 1 << list.length }, (_, mask) => mask).sort((a, b) => count(a) - count(b));
  for (const mask of masks) {
    const used = list.filter((_, i) => mask & (1 << i));
    if (Math.abs(total - lines - used.reduce((sum, a) => sum + a.amount, 0)) <= margin + 1e-6) return used;
  }
  return null;
}

/** One way to read the lines of the document as money. */
interface LinesReading {
  sum: number;
  count: number;
  /** Quantity × price: each line may be rounded on paper. */
  computed: boolean;
  charges: Adjustment[];
  /** Lines written by hand without what it takes to add them. */
  unvalued: number;
  /** The smallest line with a value. */
  least: number;
}

export interface DocumentTables {
  table: DocumentCheckTable;
  roles: Roles;
  summaries: Map<string, SummaryRow>;
}

/** `net`: the tax of each line is of its value after its own discount, as an invoice works it out. */
function readLines(tables: readonly DocumentTables[], as: 'amount' | 'price' | 'balance', net = false): LinesReading | null {
  const reading: LinesReading = { sum: 0, count: 0, computed: false, charges: [], unvalued: 0, least: Infinity };
  let tax = 0;
  let discount = 0;
  const quantities = tables.some(({ table, roles }) => !table.manual && roles.quantity);
  for (const { table, roles, summaries } of tables) {
    const total = as === 'balance' ? roles.balance : (roles.amount ?? (as === 'amount' ? roles.value : undefined));
    const price = as === 'balance' ? undefined : (roles.price ?? (as === 'price' ? roles.value : undefined));
    const live = table.rows.filter((row) => !row.excluded && row.values && !summaries.has(row.id));
    const cell = (row: DocumentCheckRow, column?: DocumentCheckColumn) => (column ? documentAmount(row.values![column.ref]) : null);
    const isRate = (column?: DocumentCheckColumn): boolean =>
      !!column && (column.header.includes('%') || live.every((row) => Math.abs(cell(row, column) ?? 0) <= 100));
    const [taxRate, discountRate] = [isRate(roles.tax), isRate(roles.discount)];
    for (const row of live) {
      let amount = cell(row, total);
      // A unit price without its quantity, next to lines that have one, is not
      // the value of the line.
      if (amount === null && price && !(table.manual && quantities && !roles.quantity)) {
        const quantityText = roles.quantity ? cellText(row.values![roles.quantity.ref]) : '';
        const quantity = roles.quantity ? (documentAmount(quantityText) ?? parseQuantityCell(quantityText)?.value ?? null) : 1;
        const unit = cell(row, price);
        if (quantity !== null && unit !== null) {
          amount = quantity * unit;
          reading.computed = true;
        }
      }
      if (amount === null) {
        if (table.manual && table.columns.some((c) => cellText(row.values![c.ref]) !== '')) reading.unvalued++;
        continue;
      }
      reading.sum += amount;
      reading.count++;
      if (amount > 0) reading.least = Math.min(reading.least, amount);
      const share = (column: DocumentCheckColumn | undefined, rate: boolean, base: number): number => {
        const value = cell(row, column) ?? 0;
        return rate ? (base * value) / 100 : value;
      };
      const off = share(roles.discount, discountRate, amount);
      tax += share(roles.tax, taxRate, net ? amount - Math.abs(off) : amount);
      discount += off;
    }
    if ((taxRate && tax) || (discountRate && discount)) reading.computed = true;
  }
  if (!reading.count) return null;
  reading.sum = round(reading.sum);
  if (round(tax)) reading.charges.push({ kind: 'tax', amount: signed('tax', tax) });
  if (round(discount)) reading.charges.push({ kind: 'discount', amount: signed('discount', discount) });
  return reading;
}

/** Lines of some tables against a printed total. */
export interface TotalCheck {
  tables: readonly DocumentTables[];
  total: ImportDocumentTotalCheck;
  /** Other printed totals nothing explains. */
  unexplained: number[];
  /** Printed subtotals that agree neither with the lines nor with the total that does. */
  contradicted: number[];
  /** Figures already accounted for: the lines, the total, the ones of each page. */
  known: number[];
  /** How far the printed totals are from the lines: the reading that fits best has the least. */
  cost: number;
}

interface PrintedTotal {
  amount: number;
  money: boolean;
  /** «Total: 120», without separators or currency. */
  bare: boolean;
  payable: boolean;
}

/** Of several totals, in the order they are printed: the one to pay, or else the last one. */
const finalOf = <T extends PrintedTotal>(totals: readonly T[]): T | undefined => {
  const last = [...totals].reverse();
  return last.find((t) => t.payable) ?? last[0];
};

/** What the document prints apart from its lines. */
interface PrintedFigures {
  against: 'total' | 'subtotal';
  /** In the order they are printed. */
  totals: PrintedTotal[];
  adjustments: Adjustment[];
  /** Printed next to a total: what the goods are worth before the charges. */
  subtotals: number[];
  /** Of them, the ones of all the goods: a «Base gravable» may leave some out. */
  goods: number[];
  /** The only total has a name that does not say it is the one of the document. */
  unnamed: boolean;
  /** Sum of the totals of several invoices read together. */
  several: boolean;
}

function printedOf(tables: readonly DocumentTables[], headers: readonly DocumentHeader[], withRows = true): PrintedFigures | null {
  const totals: PrintedFigures['totals'] = [];
  const subtotals: PrintedFigures['totals'] = [];
  const unnamed: PrintedFigures['totals'] = [];
  const bases = new Set<number>();
  const adjustments: Adjustment[] = [];
  let chosen: number | null = null;
  const take = (kind: SummaryKind | null, amount: number | null, said: Omit<PrintedTotal, 'amount'>): void => {
    if (!kind || kind === 'count' || amount === null) return;
    if (kind === 'total' || kind === 'subtotal') {
      const list = kind === 'total' ? totals : subtotals;
      const same = list.find((t) => t.amount === amount);
      if (same) same.payable ||= said.payable;
      else list.push({ amount, ...said });
      return;
    }
    const next = { kind, amount: signed(kind, amount) };
    // The same VAT in the header and in the table is one VAT.
    if (next.amount && !adjustments.some((a) => a.kind === kind && a.amount === next.amount)) adjustments.push(next);
  };
  for (const header of headers) {
    chosen ??= printedAmount(header.assigned.get('total'));
    for (const pair of header.pairs) {
      const payable = isPayable(pair.key) || isPayable(pair.label);
      const [kind, amount] = [pairKind(pair), printedAmount(pair.value)];
      const said = { money: CURRENCY.test(pair.value), bare: /^\d{1,3}$/.test(pair.value), payable };
      take(kind, amount, said);
      if (amount === null) continue;
      if (kind === 'subtotal' && /^base\b/.test(labelKey(pair.label))) bases.add(amount);
      if (kind === null && [pair.key, pair.label].some(maybeDocumentTotal)) unnamed.push({ amount, ...said });
    }
  }
  for (const { table, summaries } of withRows ? tables : []) {
    // «Total bodega norte» with more lines below is the total of a part.
    const open = table.rows.reduce((at, row, i) => (summaries.has(row.id) || !table.columns.some((c) => cellText((row.values ?? row.read)[c.ref]) !== '') ? at : i), -1);
    table.rows.forEach((row, i) => {
      const read = summaries.get(row.id);
      for (const summary of read?.stack ?? (read ? [read] : [])) {
        const said = { money: !summary.bare, bare: !!summary.bare, payable: summary.payable };
        take(summary.kind, summary.amount, said);
        if (summary.candidate && i > open) unnamed.push({ amount: summary.amount, ...said });
      }
    });
  }
  const figures = { adjustments, subtotals: subtotals.map((t) => t.amount), goods: subtotals.map((t) => t.amount).filter((amount) => !bases.has(amount)), several: false };
  if (chosen !== null) return { ...figures, against: 'total', totals: [{ amount: chosen, money: true, bare: false, payable: true }], unnamed: false };
  // One total that is not known of what, and no other: it is the one there is
  // to compare. Of several, nobody can tell which one: they stay as doubts.
  if (!totals.length && new Set(unnamed.map((t) => t.amount)).size === 1) return { ...figures, against: 'total', totals: [unnamed[0]], unnamed: true };
  if (!totals.length && !subtotals.length) return null;
  // «Total a pagar: 0» of an invoice already paid is not what it is worth.
  const worth = totals.some((t) => t.amount) ? totals.filter((t) => t.amount) : totals;
  return { ...figures, against: totals.length ? 'total' : 'subtotal', totals: totals.length ? worth : subtotals, unnamed: false };
}

/**
 * The tables whose lines are the ones of the total: next to one with quantities
 * or prices, a list of taxes or payments of the same page is not merchandise.
 */
function lineTablesOf(tables: readonly DocumentTables[]): DocumentTables[] {
  const live = tables.filter(({ table }) => table.included);
  const priced = live.filter(({ table, roles }) => table.manual || roles.quantity || roles.price);
  return priced.some(({ table }) => !table.manual) ? priced : live;
}

/** Lines of each page, and what they add up to so far: a document may print them as «Total» or «Subtotal». */
function pageFigures(tables: readonly DocumentTables[], whole: number): number[] {
  const out: number[] = [];
  let sum = 0;
  for (const table of tables.length > 1 ? tables : []) {
    const page = readLines([table], 'amount');
    if (!page) continue;
    sum = round(sum + page.sum);
    out.push(page.sum, sum);
  }
  return out.filter((figure) => !near(figure, whole));
}

function compare(tables: readonly DocumentTables[], printed: PrintedFigures | null): TotalCheck | null {
  if (!printed) return null;
  const { against, adjustments, several } = printed;
  const lineTables = lineTablesOf(tables);
  const hasTotals = lineTables.some(({ roles }) => roles.amount);
  const readings = [
    readLines(lineTables, 'amount'),
    ...(lineTables.some(({ roles }) => roles.discount && roles.tax) ? [readLines(lineTables, 'amount', true)] : []),
    // «Cant · Descripción · Valor»: the value may be the one of a unit.
    ...(!hasTotals && lineTables.some(({ roles }) => roles.value && roles.quantity && !roles.price) ? [readLines(lineTables, 'price')] : []),
    // «Valor · Saldo» of a portfolio: the total may be the one of what is owed.
    ...(lineTables.length && lineTables.every(({ roles }) => roles.balance && (roles.amount || roles.value) && !roles.quantity && !roles.price) ? [readLines(lineTables, 'balance')] : []),
  ].filter((r): r is LinesReading => r !== null);
  if (!readings.length) return null;

  const known = (reading: LinesReading): Adjustment[] => {
    if (against === 'subtotal') return [];
    const charges = [...adjustments, ...reading.charges.filter((c) => !adjustments.some((a) => a.kind === c.kind && Math.abs(a.amount - c.amount) <= 1))];
    // The lines are the subtotal with its VAT: adding it again would explain a
    // total that is wrong by just that much.
    const tax = adjustments.reduce((sum, a) => sum + (a.kind === 'tax' ? a.amount : 0), 0);
    return tax && printed.subtotals.some((subtotal) => near(reading.sum, subtotal + tax)) ? charges.filter((c) => c.kind !== 'tax') : charges;
  };
  const marginOf = (reading: LinesReading, total: number): number =>
    reading.computed ? Math.max(tolerance(total), Math.min(reading.count * 0.5, Math.abs(total) * 0.001)) : tolerance(total);
  const balance = (total: number): ImportDocumentTotalCheck | null => {
    for (const reading of readings) {
      const used = explain(total, reading.sum, known(reading), marginOf(reading, total));
      if (used) return totalCheck(against, total, reading, used, true, several);
    }
    return null;
  };
  // A header and its last row may print two totals («Total», «Neto a pagar»).
  const checked = printed.totals.map((t) => ({ ...t, check: balance(t.amount) }));
  // «Total: 24» of 24 lines or units is a count, not a value; neither is a
  // «120» below any of the lines.
  const counts = countsOf(lineTables);
  const least = Math.min(...readings.map((r) => r.least));
  const isCount = (t: PrintedTotal) => !t.money && (counts.has(t.amount) || (t.bare && readings[0].count > 1 && t.amount < least));
  const unmatched = checked.filter((t) => !t.check && !isCount(t));
  const pages = pageFigures(lineTables, readings[0].sum);
  const whole = unmatched.filter((t) => t.payable || !pages.some((figure) => near(figure, t.amount)));
  // The total agrees with the lines, but a subtotal says something else: with a
  // charge that was not read it may be right, so only when that cannot be.
  const contradicts = (subtotal: number, total: number): boolean =>
    (adjustments.length > 0 || subtotal > total) &&
    !pages.some((figure) => near(figure, subtotal)) &&
    !explain(total, subtotal, adjustments, tolerance(total)) &&
    readings.every((r) => !explain(subtotal, r.sum, adjustments, marginOf(r, subtotal)) && !explain(r.sum, subtotal, adjustments, marginOf(r, subtotal)));
  const result = (total: ImportDocumentTotalCheck, others: readonly PrintedTotal[]): TotalCheck => ({
    tables,
    total,
    unexplained: total.balanced ? others.map((t) => t.amount) : [],
    contradicted: total.balanced && against === 'total' ? printed.goods.filter((subtotal) => contradicts(subtotal, total.printed)) : [],
    known: [total.printed, total.lines, total.expected, ...pages, ...checked.flatMap((t) => (t.check ? [t.amount] : []))],
    cost: others.reduce((sum, t) => sum + Math.abs(t.amount - total.expected), 0),
  });

  const found = finalOf(checked.filter((t) => t.check));
  // A total that matches does not cover for another that does not: the one to
  // pay, or a bigger one (the lines of a page that was not read). «Total
  // compra» before its VAT is the subtotal of the total that comes after.
  const isGoods = !!found && adjustments.length > 0 && !found.check!.adjustments.length;
  const contested =
    found && against === 'total'
      ? whole.filter((t) =>
          t.payable
            ? !found.payable || !pages.some((figure) => near(figure, t.amount))
            : Math.abs(t.amount) > Math.abs(found.amount) || (isGoods && !found.payable && checked.indexOf(t) > checked.indexOf(found)),
        )
      : [];
  if (found && !contested.length) return result(found.check!, whole);
  // Pages with a total each and none of the document: only their own lines can
  // tell. If those do not, the last one is what there is to compare.
  // Without a name for it, the figure of a page is not the one of the document.
  const pending = whole.length || printed.unnamed ? whole : unmatched;
  const main = finalOf(contested.length ? contested : pending);
  if (!main) return null;
  // Nothing explains it: the difference is told by the closest reading.
  const total = readings
    .flatMap((reading) => [[], mainCharges(known(reading))].map((charges) => totalCheck(against, main.amount, reading, charges, false, several)))
    .reduce((best, next) => (Math.abs(next.difference) < Math.abs(best.difference) ? next : best));
  return result(total, pending);
}

/** How many lines there are and how many units they add up to. */
export function countsOf(tables: readonly DocumentTables[]): Set<number> {
  let [lines, units] = [0, 0];
  for (const { table, roles, summaries } of tables) {
    for (const row of table.rows) {
      if (row.excluded || !row.values || summaries.has(row.id)) continue;
      if (!table.columns.some((c) => cellText(row.values![c.ref]) !== '')) continue;
      lines++;
      units += roles.quantity ? (documentAmount(row.values[roles.quantity.ref]) ?? 0) : 0;
    }
  }
  return new Set([lines, ...(units ? [round(units)] : [])]);
}

/** The totals of several invoices read together, added: together they are the total of all the lines. */
function severalPrinted(parts: readonly PrintedFigures[]): PrintedFigures {
  return {
    against: 'total',
    totals: [{ amount: round(parts.reduce((sum, p) => sum + (finalOf(p.totals)?.amount ?? 0), 0)), money: true, bare: false, payable: true }],
    adjustments: parts.flatMap((p) => p.adjustments),
    subtotals: [],
    goods: [],
    unnamed: false,
    several: true,
  };
}

/**
 * Lines of a document against the total it prints. Several invoices may have
 * come as one (read in the same batch, or receipts without a number): a
 * difference is only told when it can be put down to some lines.
 */
export function checkTotals(tables: readonly DocumentTables[]): { checks: TotalCheck[]; unassigned: boolean } {
  const headers = tables.map(({ table }) => readHeader(table.header));
  const isBalanced = (check: TotalCheck) => check.total.balanced;
  const joined = compare(tables, printedOf(tables, headers));
  const joinedOnly = { checks: joined ? [joined] : [], unassigned: false };

  const split = headers.map(headerParts);
  const certain = split.some(({ parts, certain: sure }) => sure && parts.length > 1);
  const parts: DocumentHeader[] = [];
  for (const part of split.flatMap((s) => s.parts)) {
    if (!part.pairs.length && !part.assigned.size) continue;
    // The header of an invoice may be repeated on its next page.
    const number = invoiceNumberOf(part);
    const same = number ? parts.find((p) => invoiceNumberOf(p) === number) : undefined;
    if (same) same.pairs.push(...part.pairs);
    else parts.push({ pairs: [...part.pairs], blank: [], assigned: part.assigned });
  }
  if (joined && isBalanced(joined) && (!certain || !joined.unexplained.length)) return joinedOnly;

  const ways: TotalCheck[][] = [];
  // Each table with lines and the total printed with it (or after it).
  const own: DocumentTables[][] = [[]];
  for (const entry of tables) {
    const current = own[own.length - 1];
    if (current.some((e) => printedOf([e], [readHeader(e.table.header)])) && entry.table.included && entry.summaries.size < entry.table.rows.length) own.push([entry]);
    else current.push(entry);
  }
  const each = (groups: readonly (readonly DocumentTables[])[], printed: (group: readonly DocumentTables[], i: number) => PrintedFigures | null) => {
    const checks = groups.map((group, i) => compare(group, printed(group, i)));
    if (groups.length > 1 && checks.every((c): c is TotalCheck => c !== null)) ways.push(checks);
  };
  each(own, (group) => printedOf(group, group.map(({ table }) => readHeader(table.header))));
  if (parts.length > 1) {
    // One table per invoice, in the order of the header.
    const lines = lineTablesOf(tables).filter(({ table, summaries }) => summaries.size < table.rows.length);
    if (lines.length === parts.length) each(lines.map((entry) => [entry]), (group, i) => printedOf(group, [parts[i]]));
    const printed = parts.map((part) => printedOf(tables, [part], false));
    if (printed.every((p): p is PrintedFigures => p?.against === 'total')) {
      const together = compare(tables, severalPrinted(printed));
      if (together) ways.push([together]);
    }
  }

  if (!certain) {
    // Pages of one invoice, or receipts without a number: only the figures tell.
    // The lines go with the totals they are closest to, so an invoice is not
    // compared page by page with a difference that is not the one it has.
    const costOf = (way: readonly TotalCheck[]) => way.reduce((sum, check) => sum + check.cost, 0);
    const fits = (way: readonly TotalCheck[]) =>
      way.every(isBalanced) || (!!joined && way.length > 1 && way.every((check) => check.total.against === way[0].total.against));
    const best = ways.filter(fits).sort((a, b) => costOf(a) - costOf(b))[0];
    return best && (!joined || costOf(best) < joined.cost) ? { checks: best, unassigned: false } : joinedOnly;
  }
  const whole = ways.find((way) => way.every(isBalanced));
  if (whole) return { checks: whole, unassigned: false };
  // Some invoice is right by itself: the others are really the wrong ones.
  const partial = ways.find((way) => way.some(isBalanced));
  if (partial) return { checks: partial, unassigned: false };
  const together = ways.find((way) => way.length === 1);
  if (together) return { checks: together, unassigned: false };
  return joined && isBalanced(joined) ? joinedOnly : { checks: [], unassigned: true };
}

/** What the difference is counted with: the first charge of each kind. */
const mainCharges = (charges: readonly Adjustment[]): Adjustment[] =>
  charges.filter((c, i) => charges.findIndex((other) => other.kind === c.kind) === i);

function totalCheck(
  against: 'total' | 'subtotal',
  printed: number,
  reading: LinesReading,
  adjustments: Adjustment[],
  balanced: boolean,
  several: boolean,
): ImportDocumentTotalCheck {
  const expected = round(reading.sum + adjustments.reduce((sum, a) => sum + a.amount, 0));
  const difference = balanced ? 0 : round(printed - expected);
  const name = several ? 'La suma de los totales impresos' : against === 'total' ? 'El total impreso' : 'El subtotal impreso';
  const unvalued = reading.unvalued ? ' Las filas escritas a mano sin cantidad o sin valor no están sumadas.' : '';
  const sum = adjustments.length
    ? `la suma de las líneas con sus impuestos, descuentos y cargos (${documentFigure(expected)})`
    : `la suma de las líneas (${documentFigure(expected)})`;
  return {
    against,
    balanced,
    printed: round(printed),
    lines: reading.sum,
    line_count: reading.count,
    adjustments,
    expected,
    difference,
    message: balanced ? null : `${name} (${documentFigure(printed)}) no coincide con ${sum}. Diferencia: ${documentFigure(difference)}.${unvalued}`,
  };
}

/**
 * Short fingerprint of a difference: an accepted one only holds while the
 * figures are the same. The card does not write them down; it is not a secret.
 */
export function documentTotalDigest(total: ImportDocumentTotalCheck): string {
  return createHash('sha256').update(JSON.stringify([total.against, total.printed, total.expected])).digest('hex').slice(0, 12);
}
