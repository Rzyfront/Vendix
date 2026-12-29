import { createHash } from 'crypto';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { ImportDocumentAdjustmentKind, ImportDocumentCheckView, ImportDocumentTotalCheck } from '../../contracts/imports-contract';
import { nameKey, sameDocument } from '../../match/import-existing.core';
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

/** The NIT of who sells, never the one of the buyer («NIT cliente», {@link OTHER_NIT}): the labels a purchase reads. */
const SUPPLIER_NIT = /^(nit( (del )?(proveedor|emisor|vendedor))?|rut)$/;

interface PrintedNit {
  /** Without its verification digit. */
  number: string;
  /** Its verification digit is wrong: it does not say who it is, but it still tells two numbers apart. */
  misread: boolean;
}

function readNit(value: string | undefined): PrintedNit | null {
  const read = value ? parseDocumentCell(value, 'nit') : null;
  return read && { number: read.document.number, misread: read.dv_mismatch };
}

/**
 * A NIT the page itself says is not the one of who sells: of the buyer, or of
 * the company that issues the electronic invoice for the supplier.
 */
const OTHER_NIT =
  /^((cc |cedula )?nit( o cc| cc| cedula)?( (del |de la )?(cliente|comprador|adquir?iente|adquirente|receptor|(proveedor|empresa) (tecnologic[oa]|de software)|fabricante( de| del)? software))|(cliente|comprador|adquir?iente|adquirente|receptor|(proveedor|empresa) (tecnologic[oa]|de software)|fabricante( de| del)? software) nit|identificacion (del |de la )?(cliente|comprador|adquir?iente|adquirente|receptor)|(cliente|comprador|adquir?iente|adquirente|receptor) (nit( o)? cc|cc( o)? nit|identificacion))$/;

/** «NIT proveedor»: the page says who sells, not just «NIT». */
const NAMED_SUPPLIER_NIT = /^nit (del )?(proveedor|emisor|vendedor)$/;

/** NIT of the supplier of one document, as its pages say it. */
export interface SupplierNit {
  /** The first one read, or the one the person wrote. */
  own: string | null;
  /** Written by the person. */
  assigned: boolean;
  /** The verification digit of `own` is wrong on every page that prints it. */
  misread: boolean;
  /** `own`, the one the person corrected and the ones the next pages gave as theirs. */
  heads: string[];
  /** Every one read: a page may also print the one of the buyer as «NIT». */
  all: string[];
  /** The ones a page says are of somebody else («NIT cliente»). */
  others: string[];
  /** `own` is written, or its label says it is of the supplier. */
  named: boolean;
  /** Name of the supplier in the first page that says it: the one the person wrote and the one printed. */
  names: string[];
}

/** The labels a purchase reads the name of the supplier from. */
const SUPPLIER_NAME = /^(supplier|proveedor|(razon social|nombre)( (del )?(emisor|proveedor))?|emisor|vendedor|establecimiento)$/;

/** Two names with no word in common. */
export function differentNames(a: string, b: string): boolean {
  const words = (value: string): string[] => (nameKey(value) ?? '').split(/[^a-z0-9ñ]+/).filter((w) => w.length > 2);
  const [left, right] = [words(a), new Set(words(b))];
  return left.length > 0 && right.size > 0 && !left.some((word) => right.has(word));
}

/** Two pages that name their supplier, and it is not the same one. */
const saysOtherName = (one: SupplierNit, other: SupplierNit): boolean =>
  one.names.length > 0 && other.names.length > 0 && one.names.every((a) => other.names.every((b) => differentNames(a, b)));

/** NIT of the supplier in a stored header (`import_tables.document_header`). */
export function readSupplierNit(stored: unknown): SupplierNit {
  return supplierNitOf(readHeader(stored));
}

function supplierNitOf(header: DocumentHeader): SupplierNit {
  const nits = (label: RegExp) => header.pairs.flatMap((p) => (label.test(headerKey(p.key)) ? (readNit(p.value) ?? []) : []));
  const numbers = (list: readonly PrintedNit[]) => [...new Set(list.map((n) => n.number))];
  const read = nits(SUPPLIER_NIT);
  const printed = read.find((n) => !n.misread) ?? read[0];
  const written = readNit(header.assigned.get('nit'));
  const own = written ?? printed ?? null;
  return {
    own: own && own.number,
    assigned: written !== null,
    misread: own !== null && own.misread,
    heads: numbers([...(written ? [written] : []), ...(printed ? [printed] : [])]),
    all: numbers([...(written ? [written] : []), ...read]),
    others: numbers(nits(OTHER_NIT)),
    named: written !== null || nits(NAMED_SUPPLIER_NIT).some((n) => n.number === own?.number),
    names: [header.assigned.get('supplier'), header.pairs.find((p) => SUPPLIER_NAME.test(headerKey(p.key)))?.value].filter((name): name is string => !!name),
  };
}

const saysNit = (nits: readonly string[], number: string): boolean => nits.some((n) => sameDocument({ number: n, type: 'NIT' }, { number, type: 'NIT' }));

/** Both give the same NIT as theirs, a corrected one also as it was read. */
const sameHead = (current: SupplierNit, next: SupplierNit): boolean => current.heads.some((n) => saysNit(next.heads, n));

/**
 * The NIT the person wrote in one page and the one of the other are not the
 * same: written in both, they are two suppliers, whatever the pages print. In
 * one only, what the other repeats is the misread one, or the one of the buyer
 * that two suppliers print: another name of who sells tells.
 */
function isWrittenApart(current: SupplierNit, next: SupplierNit): boolean {
  if (!current.own || !next.own || !(current.assigned || next.assigned) || saysNit([current.own], next.own)) return false;
  return (current.assigned && next.assigned) || (sameHead(current, next) && saysOtherName(current, next));
}

/** One only repeats NIT that the other prints: it may be the one of the buyer, which two suppliers share. */
function repeatsNit(current: SupplierNit, next: SupplierNit): boolean {
  const within = (some: SupplierNit, every: SupplierNit): boolean => some.all.every((n) => saysNit(every.all, n));
  return within(next, current) || within(current, next);
}

/**
 * `one` just says «NIT» where one of the two pages says that this number is not
 * of who sells. With another buyer, or another name of who sells, it is a doubt:
 * they stay apart.
 */
function isOthersNit(one: SupplierNit, other: SupplierNit): boolean {
  if (one.named || !one.all.every((n) => saysNit([...one.others, ...other.others], n))) return false;
  if (saysOtherName(one, other)) return false;
  return !one.others.length || !other.others.length || one.others.some((n) => saysNit(other.others, n));
}

/**
 * What the NIT of two pages say of their supplier; `null` = one does not say
 * it, `unsure` = one only repeats a NIT the other prints, and no invoice number
 * tells that they are the same. The check of the total and the purchases ask
 * the same here (u5-50); only `unsure` is of each: the purchases keep those
 * pages apart, and the check tells by their totals. A page whose «NIT» is the
 * one another page calls «NIT cliente» is of the same invoice only when both
 * print the same invoice number (`same_number`; two suppliers may use one
 * number), or when its verification digit is wrong: it names nobody.
 */
export function compareSupplierNit(current: SupplierNit, next: SupplierNit, same_number: boolean): 'same' | 'other' | 'unsure' | null {
  if (!current.own || !next.own) return null;
  if (isWrittenApart(current, next)) return 'other';
  if (sameHead(current, next)) return 'same';
  if (repeatsNit(current, next)) return saysOtherName(current, next) ? 'other' : same_number ? 'same' : 'unsure';
  const ofOther = (one: SupplierNit, other: SupplierNit): boolean => (same_number || one.misread) && isOthersNit(one, other);
  return ofOther(next, current) || ofOther(current, next) ? null : 'other';
}

/** The NIT of the pages put together so far, with one more. */
export function joinSupplierNit(current: SupplierNit, next: SupplierNit): SupplierNit {
  const wins = givesSupplierNit(current, next);
  const agrees = !current.own || sameHead(current, next);
  return {
    own: wins ? next.own : current.own,
    assigned: current.assigned || next.assigned,
    misread: (wins ? next : current).misread && !(agrees && current.own !== null && !next.misread),
    heads: agrees ? [...new Set([...current.heads, ...next.heads])] : wins ? next.heads : current.heads,
    all: [...new Set([...current.all, ...next.all])],
    others: [...new Set([...current.others, ...next.others])],
    named: wins ? next.named : current.named,
    names: current.names.length ? current.names : next.names,
  };
}

/** The NIT of the document is the one of `next`: nobody said it before, the person wrote it, or the one before was of the buyer. */
export function givesSupplierNit(current: SupplierNit, next: SupplierNit): boolean {
  if (!next.own || current.assigned) return false;
  return !current.own || next.assigned || (!sameHead(current, next) && !repeatsNit(current, next) && isOthersNit(current, next) && !isOthersNit(next, current));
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
      (compareSupplierNit(current.nit, nit, number !== null && number === current.number) === 'other' ||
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
    current.nit = joinSupplierNit(current.nit, nit);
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
 * first: a total equal to the lines needs no VAT to explain it. `valid`:
 * whether those charges can go together.
 */
function explain(total: number, lines: number, adjustments: readonly Adjustment[], margin: number, valid: (used: readonly Adjustment[]) => boolean = () => true): Adjustment[] | null {
  const list = adjustments.slice(0, MAX_ADJUSTMENTS);
  const count = (mask: number): number => list.filter((_, i) => mask & (1 << i)).length;
  const masks = Array.from({ length: 1 << list.length }, (_, mask) => mask).sort((a, b) => count(a) - count(b));
  for (const mask of masks) {
    const used = list.filter((_, i) => mask & (1 << i));
    if (Math.abs(total - lines - used.reduce((sum, a) => sum + a.amount, 0)) <= margin + 1e-6 && valid(used)) return used;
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
  /** The tax is of the lines after their own discount: it only goes with that discount taken off. */
  net: boolean;
  /** What the discount of each line adds up to. */
  off: number;
  /** What the total of the lines already took off quantity × price. */
  taken: number;
  /** Every line with a discount is worth quantity × price: its discount is still to be taken off. */
  gross: boolean;
}

export interface DocumentTables {
  table: DocumentCheckTable;
  roles: Roles;
  summaries: Map<string, SummaryRow>;
}

/** `net`: the tax of each line is of its value after its own discount, as an invoice works it out. */
function readLines(tables: readonly DocumentTables[], as: 'amount' | 'price' | 'balance', net = false): LinesReading | null {
  const reading: LinesReading = { sum: 0, count: 0, computed: false, charges: [], unvalued: 0, least: Infinity, net, off: 0, taken: 0, gross: true };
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
      let whole: number | null = null;
      // A unit price without its quantity, next to lines that have one, is not
      // the value of the line.
      if (price && !(table.manual && quantities && !roles.quantity)) {
        const quantityText = roles.quantity ? cellText(row.values![roles.quantity.ref]) : '';
        const quantity = roles.quantity ? (documentAmount(quantityText) ?? parseQuantityCell(quantityText)?.value ?? null) : 1;
        const unit = cell(row, price);
        if (quantity !== null && unit !== null) {
          whole = quantity * unit;
          if (amount === null) reading.computed = true;
          amount ??= whole;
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
      if (off && (whole === null || Math.abs(whole - amount) > 1)) reading.gross = false;
      if (off && whole !== null && whole - amount > 1) reading.taken += whole - amount;
      tax += share(roles.tax, taxRate, net ? amount - Math.abs(off) : amount);
      discount += off;
    }
    if ((taxRate && tax) || (discountRate && discount)) reading.computed = true;
  }
  if (!reading.count) return null;
  reading.sum = round(reading.sum);
  reading.off = Math.abs(round(discount));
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
  /** Of them, the discounts, which may be taken off before the tax: an advance never is. */
  general: number[];
  /** Of them, the ones named «Descuento general»: they never join the ones of the lines. */
  apart: number[];
  /** «Descuento: 10 %»: of the lines, not 10 pesos. */
  shares: number[];
  /** Printed next to a total: what the goods are worth before the charges. */
  subtotals: number[];
  /** Of them, the ones of all the goods: a «Base gravable» may leave some out. */
  goods: number[];
  /** The only total has a name that does not say it is the one of the document. */
  unnamed: boolean;
  /** Sum of the totals of several invoices read together. */
  several: boolean;
}

/** What makes a printed charge a discount, and not money already paid. */
const IS_DISCOUNT = /\b(desc|dcto|dto)/;
const IS_GENERAL = /\b(general|global)\b/;
const IS_ADVANCE = /\b(anticip|abono|pago)/;

function printedOf(tables: readonly DocumentTables[], headers: readonly DocumentHeader[], withRows = true): PrintedFigures | null {
  const totals: PrintedFigures['totals'] = [];
  const subtotals: PrintedFigures['totals'] = [];
  const unnamed: PrintedFigures['totals'] = [];
  const bases = new Set<number>();
  const adjustments: Adjustment[] = [];
  const general = new Set<number>();
  const named = new Set<number>();
  const shares = new Set<number>();
  let chosen: number | null = null;
  /** `label` and `value`: as printed. */
  const take = (kind: SummaryKind | null, amount: number | null, said: Omit<PrintedTotal, 'amount'>, label: string, value: string): void => {
    if (!kind || kind === 'count' || amount === null) return;
    if (kind === 'total' || kind === 'subtotal') {
      const list = kind === 'total' ? totals : subtotals;
      const same = list.find((t) => t.amount === amount);
      if (same) same.payable ||= said.payable;
      else list.push({ amount, ...said });
      return;
    }
    const discount = kind === 'discount' && IS_DISCOUNT.test(label) && !IS_ADVANCE.test(label);
    if (/%\s*$/.test(value)) {
      // «IVA: 19 %» is a rate, not 19 pesos.
      if (discount && amount) shares.add(Math.abs(amount));
      return;
    }
    const next = { kind, amount: signed(kind, amount) };
    if (discount && next.amount) general.add(next.amount);
    if (discount && IS_GENERAL.test(label)) named.add(next.amount);
    // The same VAT in the header and in the table is one VAT.
    if (next.amount && !adjustments.some((a) => a.kind === kind && a.amount === next.amount)) adjustments.push(next);
  };
  for (const header of headers) {
    chosen ??= printedAmount(header.assigned.get('total'));
    for (const pair of header.pairs) {
      const payable = isPayable(pair.key) || isPayable(pair.label);
      const [kind, amount] = [pairKind(pair), printedAmount(pair.value)];
      const said = { money: CURRENCY.test(pair.value), bare: /^\d{1,3}$/.test(pair.value), payable };
      take(kind, amount, said, labelKey(`${pair.key} ${pair.label}`), pair.value);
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
      const cells = row.values ?? row.read;
      const label = read ? labelKey(table.columns.map((c) => cellText(cells[c.ref])).join(' ')) : '';
      for (const summary of read?.stack ?? (read ? [read] : [])) {
        const said = { money: !summary.bare, bare: !!summary.bare, payable: summary.payable };
        take(summary.kind, summary.amount, said, label, read?.stack ? '' : cellText(cells[summary.column]));
        if (summary.candidate && i > open) unnamed.push({ amount: summary.amount, ...said });
      }
    });
  }
  const figures = { adjustments, general: [...general], apart: [...named], shares: [...shares], subtotals: subtotals.map((t) => t.amount), goods: subtotals.map((t) => t.amount).filter((amount) => !bases.has(amount)), several: false };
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

/**
 * «Descuento: 10 %» in money. The same one that each line already brings, or
 * that is printed with its value too, is not another one. `again`: the same
 * percentage may be one more, over what the lines leave.
 */
function sharesOf(reading: LinesReading, { shares, adjustments, general }: PrintedFigures, again = false): Adjustment[] {
  // With its value next to it, it is that one.
  if (again && general.length) return [];
  return shares.flatMap((share): Adjustment[] => {
    if (!again && reading.off && Math.abs((reading.sum * share) / 100 - reading.off) <= 1) return [];
    const amount = signed('discount', ((reading.sum - (reading.net ? reading.off : 0)) * share) / 100);
    return !amount || adjustments.some((a) => a.kind === 'discount' && Math.abs(a.amount - amount) <= 1) ? [] : [{ kind: 'discount', amount }];
  });
}

/**
 * «Descuento 1.500» of lines that already took 1.000 off is that one and a
 * general one of 500: only the rest is still to be taken off. `null` = no
 * printed discount goes beyond the ones of the lines, or theirs is printed
 * apart, and then the other one is whole.
 */
function withoutTaken(printed: PrintedFigures, { taken }: LinesReading): PrintedFigures | null {
  const isJoint = (amount: number): boolean => taken > 1 && printed.general.includes(amount) && !printed.apart.includes(amount) && -amount - taken > 1;
  const rest = (amount: number): number => (isJoint(amount) ? round(amount + taken) : amount);
  if (printed.several || !printed.general.some(isJoint) || printed.general.some((amount) => Math.abs(amount + taken) <= 1)) return null;
  return {
    ...printed,
    // The rest may also be printed apart: it is one.
    adjustments: printed.adjustments.flatMap((a) => {
      if (a.kind !== 'discount' || !isJoint(a.amount)) return [a];
      return printed.general.includes(rest(a.amount)) ? [] : [{ ...a, amount: rest(a.amount) }];
    }),
    general: [...new Set(printed.general.map(rest))],
  };
}

/** The tax next to the rest of a joint discount is the one of the lines, lowered by that rest or not: another one says it is not joint. */
function hasTaxOfLines(reading: LinesReading, used: readonly Adjustment[]): boolean {
  const sumOf = (list: readonly Adjustment[], kind: Adjustment['kind']): number => list.reduce((sum, a) => sum + (a.kind === kind ? a.amount : 0), 0);
  const [own, said] = [sumOf(reading.charges, 'tax'), sumOf(used, 'tax')];
  const lowered = own * (1 + sumOf(used, 'discount') / reading.sum);
  return !own || !said || [own, lowered].some((tax) => Math.abs(tax - said) <= Math.max(1, reading.count * 0.5));
}

/**
 * «Descuento 1.500» of lines that already took 1.000 off leaves 500, and the
 * printed tax is the one of the lines lowered by those 500 («IVA 1.615» of
 * 9.000 at 19 %): a total that does not take them off is wrong by just that
 * much (10.615 and not 10.115). With a tax that is not the lowered one nobody
 * can tell, and of several printed totals one may be the one before it.
 */
function leavesRestIn(first: LinesReading, printed: PrintedFigures, joint: PrintedFigures | null): (used: readonly Adjustment[]) => boolean {
  const rests = joint ? printed.general.filter((amount) => !printed.apart.includes(amount) && -amount - first.taken > 1).map((amount) => round(-amount - first.taken)) : [];
  const own = first.charges.find((c) => c.kind === 'tax')?.amount ?? 0;
  if (rests.length !== 1 || !own || printed.totals.length > 1) return () => false;
  const [rest] = rests;
  const margin = Math.max(1, first.count * 0.5);
  const lowered = own * (1 - rest / first.sum);
  return (used) => {
    const tax = used.reduce((sum, a) => sum + (a.kind === 'tax' ? a.amount : 0), 0);
    if (Math.abs(tax - own) <= margin || Math.abs(tax - lowered) > margin) return false;
    return !used.some((a) => a.kind === 'discount' && (Math.abs(-a.amount - rest) <= 1 || printed.general.includes(a.amount)));
  };
}

/** VAT and INC a tax without a rate in the lines may be of. */
const KNOWN_RATES: readonly number[] = [0.19, 0.05, 0.08];

/**
 * The lines, their tax and a percentage taken off them are of one base: what is
 * worked out after the discount of each line only goes with that discount taken
 * off. 10.000 with 10 % and 19 % is 10.710, never 10.000 + 1.710.
 */
function sameBase(readings: readonly LinesReading[], printed: PrintedFigures): (reading: LinesReading, used: readonly Adjustment[]) => boolean {
  const net = readings.find((r) => r.net && r.off) ?? readings.find((r) => r.off);
  if (!net) return () => true;
  const taxOf = (reading: LinesReading | undefined): number => reading?.charges.find((c) => c.kind === 'tax')?.amount ?? 0;
  const [after, before] = [taxOf(net), taxOf(readings.find((r) => !r.net))];
  // «5 %» may be the rounding of what was taken off, and the discount printed
  // below may add a general one to the ones of the lines. An advance is none.
  const slack = Math.min(net.off / 2, Math.max(5, net.sum * 0.005));
  // The tax worked out from that rounded discount moves along with it.
  const near = Math.max(1, (Math.abs(before - after) / net.off) * slack);
  const isGeneral = (amount: number): boolean => Math.abs(Math.abs(amount) - net.off) > 1;
  const sumOf = (amounts: readonly number[]): number => Math.abs(amounts.filter(isGeneral).reduce((sum, amount) => sum + amount, 0));
  /**
   * A tax worked out after the discount of the lines, and after a general one
   * too («IVA 1.615» of 10.000 − 1.000 − 500). Where no line says its rate, the
   * known ones tell: 1.710 is 19 % of 9.000 and no rate of 10.000.
   */
  const isAfter = (a: Adjustment, used: readonly Adjustment[]): boolean => {
    if (a.kind !== 'tax') return false;
    const byRate = Math.abs(after - before) > 1;
    const own = Math.max(1, net.count * 0.5);
    // The value of the lines may already have their discount off, and this is
    // their tax with the general one that is taken off next to it.
    const less = net.gross ? 0 : sumOf(used.filter(isDiscount).map((d) => d.amount));
    if (byRate && less > 0 && Math.abs(a.amount - before * (1 - less / net.sum)) <= own) return false;
    if (byRate && Math.abs(a.amount - after) <= near) return true;
    // A line that may already have its discount off says nothing of the base of the tax.
    if (!net.gross) return false;
    const general = [...new Set([sumOf(used.filter(isDiscount).map((d) => d.amount)), sumOf(printed.general)])].filter((g) => g > 0 && g < net.sum - net.off);
    const taxes = [...(byRate ? [] : [0]), ...general].flatMap((g) =>
      byRate
        ? [{ early: before * (1 - g / net.sum), late: after * (1 - g / (net.sum - net.off)), margin: near }]
        : KNOWN_RATES.map((rate) => ({ early: (net.sum - g) * rate, late: (net.sum - net.off - g) * rate, margin: Math.max(1, slack * rate) })),
    );
    return !taxes.some((t) => Math.abs(a.amount - t.early) <= own) && taxes.some((t) => Math.abs(a.amount - t.late) <= t.margin);
  };
  const isDiscount = ({ kind, amount }: Adjustment): boolean =>
    kind === 'discount' && (Math.abs(Math.abs(amount) - net.off) <= 1 || printed.general.includes(amount));
  const takesOff = (used: readonly Adjustment[]): boolean =>
    used.reduce((sum, a) => sum + (isDiscount(a) ? Math.abs(a.amount) : 0), 0) >= net.off - slack;
  return (reading, used) => {
    const shares = reading.net ? [...sharesOf(reading, printed), ...sharesOf(reading, printed, true)] : [];
    const isShare = (a: Adjustment): boolean => a.kind === 'discount' && shares.some((s) => s.amount === a.amount);
    return used.some(isShare) ? takesOff(used.filter((a) => !isShare(a))) : !used.some((a) => isAfter(a, used)) || takesOff(used);
  };
}

/**
 * A general discount taken off before the tax, which the document does not
 * print: 150.000 with 19 % and «Descuento 15.000» is 135.000 + 25.650. The
 * discount lowers the lines and their tax alike, whatever the rate of each.
 */
function explainBeforeTax(total: number, reading: LinesReading, printed: PrintedFigures, margin: number, again = false): Adjustment[] | null {
  const tax = reading.charges.find((c) => c.kind === 'tax')?.amount ?? 0;
  const base = reading.sum - (reading.net ? reading.off : 0);
  if (printed.several || !tax || base <= 0 || printed.adjustments.some((a) => a.kind === 'tax')) return null;
  const isOwn = (amount: number): boolean => reading.off > 0 && Math.abs(Math.abs(amount) - reading.off) <= 1;
  const general = [...printed.general, ...sharesOf(reading, printed, again).map((a) => a.amount)].filter((amount) => !isOwn(amount));
  const apart = printed.adjustments.filter((a) => !(a.kind === 'discount' && (printed.general.includes(a.amount) || isOwn(a.amount))));
  const ways = [...general.map((amount) => [amount]), ...(general.length > 1 ? [general] : [])];
  for (const way of ways) {
    const less = way.reduce((sum, amount) => sum + amount, 0);
    if (-less >= base) continue;
    const lowered: Adjustment[] = [
      ...(reading.net && reading.off ? [{ kind: 'discount' as const, amount: -reading.off }] : []),
      ...way.map((amount) => ({ kind: 'discount' as const, amount })),
      { kind: 'tax', amount: round(tax * (1 + less / base)) },
    ];
    const used = explain(total, round(reading.sum + lowered.reduce((sum, a) => sum + a.amount, 0)), apart, margin);
    if (used) return [...lowered, ...used];
  }
  return null;
}

function compare(tables: readonly DocumentTables[], printed: PrintedFigures | null): TotalCheck | null {
  if (!printed) return null;
  const { against, adjustments, several } = printed;
  const lineTables = lineTablesOf(tables);
  const hasTotals = lineTables.some(({ roles }) => roles.amount);
  const readings = [
    readLines(lineTables, 'amount'),
    ...(lineTables.some(({ roles }) => roles.discount && (roles.tax || printed.shares.length)) ? [readLines(lineTables, 'amount', true)] : []),
    // «Cant · Descripción · Valor»: the value may be the one of a unit.
    ...(!hasTotals && lineTables.some(({ roles }) => roles.value && roles.quantity && !roles.price) ? [readLines(lineTables, 'price')] : []),
    // «Valor · Saldo» of a portfolio: the total may be the one of what is owed.
    ...(lineTables.length && lineTables.every(({ roles }) => roles.balance && (roles.amount || roles.value) && !roles.quantity && !roles.price) ? [readLines(lineTables, 'balance')] : []),
  ].filter((r): r is LinesReading => r !== null);
  if (!readings.length) return null;

  const known = (reading: LinesReading, again = false, said = printed): Adjustment[] => {
    if (against === 'subtotal') return [];
    const own = [...said.adjustments, ...sharesOf(reading, said, again)];
    const charges = [...own, ...reading.charges.filter((c) => !own.some((a) => a.kind === c.kind && Math.abs(a.amount - c.amount) <= 1))];
    // The lines are the subtotal with its VAT: adding it again would explain a
    // total that is wrong by just that much.
    const tax = adjustments.reduce((sum, a) => sum + (a.kind === 'tax' ? a.amount : 0), 0);
    return tax && printed.subtotals.some((subtotal) => near(reading.sum, subtotal + tax)) ? charges.filter((c) => c.kind !== 'tax') : charges;
  };
  const marginOf = (reading: LinesReading, total: number): number =>
    reading.computed ? Math.max(tolerance(total), Math.min(reading.count * 0.5, Math.abs(total) * 0.001)) : tolerance(total);
  const joint = withoutTaken(printed, readings[0]);
  const leavesRest = leavesRestIn(readings[0], printed, joint);
  const isOneBase = sameBase(readings, printed);
  const oneBase: typeof isOneBase = (reading, used) => isOneBase(reading, used) && !leavesRest(used);
  const isOneJointBase = joint && sameBase(readings, joint);
  const jointBase = isOneJointBase && ((reading: LinesReading, used: readonly Adjustment[]) => hasTaxOfLines(reading, used) && !leavesRest(used) && isOneJointBase(reading, used));
  const balance = (total: number): ImportDocumentTotalCheck | null =>
    balanceWith(total, printed, oneBase) ?? (joint && jointBase && balanceWith(total, joint, jointBase));
  const balanceWith = (total: number, said: PrintedFigures, isOneBase: ReturnType<typeof sameBase>): ImportDocumentTotalCheck | null => {
    // Last, «10 %» of the invoice next to the 10 % of each line: one more.
    const twice = said.shares.length ? readings.filter((r) => r.net && r.off) : [];
    for (const [list, again] of [[readings, false], [twice, true]] as const) {
      for (const reading of list) {
        const used = explain(total, reading.sum, known(reading, again, said), marginOf(reading, total), (charges) => isOneBase(reading, charges));
        if (used) return totalCheck(against, total, reading, used, true, several);
      }
      for (const reading of against === 'total' ? list : []) {
        const used = explainBeforeTax(total, reading, said, marginOf(reading, total), again);
        if (used) return totalCheck(against, total, reading, used, true, several);
      }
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
  // Only the rest of a joint discount is missing: that is the difference.
  const jointCharges = joint && jointBase ? mainCharges(joint.adjustments) : [];
  const isMissingRest = jointBase && leavesRest(jointCharges.filter((c) => c.kind === 'tax')) && jointBase(readings[0], jointCharges);
  if (isMissingRest) return result(totalCheck(against, main.amount, readings[0], jointCharges, false, several), pending);
  // Nothing explains it: the difference is told by the closest reading, never by one already ruled out.
  const total = readings
    .flatMap((reading) => [[], mainCharges(known(reading))].filter((charges) => oneBase(reading, charges)).map((charges) => totalCheck(against, main.amount, reading, charges, false, several)))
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
    general: parts.flatMap((p) => p.general),
    apart: parts.flatMap((p) => p.apart),
    // Each one is of the lines of its own invoice.
    shares: [],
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
