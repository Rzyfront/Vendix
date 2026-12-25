import { createHash } from 'crypto';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type {
  ImportDocumentAdjustmentKind,
  ImportDocumentCheckView,
  ImportDocumentTotalCheck,
} from '../../contracts/imports-contract';
import { headerSemantic } from '../../normalize/semantic-types';
import { isTotalLine } from '../../normalize/layout-detection';
import { TableNormalizer } from '../../normalize/table-normalizer';
import type { NormalizeCellIssue } from '../../normalize/normalize.types';
import {
  cellText,
  isNumericText,
  parseDateCell,
  parseDocumentCell,
  parseNumberCell,
  parseQuantityCell,
} from '../../normalize/value-parsers';

/**
 * Check of what was read from a document (E4, §7.2; u4-03): figures and dates
 * in the local format, the DV of the NITs, lines against the printed total,
 * debits against credits, rows read twice where two strips or pages overlap,
 * and empty columns. Pure rules over the staged rows, without AI: they run
 * again after every edit, so a doubt goes away when the person fixes it.
 *
 * A doubt never blocks by itself: the row stays, with its reason. Only a
 * total that does not match keeps the table from being loaded, until the
 * person fixes it or accepts the difference (§7.5).
 */

// ─── Doubts ─────────────────────────────────────────────────────────────────

/** Row confidence of a doubtful row (uncertain cells). */
export const IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE = 0.5;
/** Row confidence of a row from a cut page or with a marker not restored. */
export const IMPORT_AI_LOW_ROW_CONFIDENCE = 0.3;
/** Why the rows of a page still cut after splitting are doubtful (§7.2). */
export const IMPORT_AI_TRUNCATED_PAGE_REASON = 'La página tiene más filas de las que se pudieron leer';
/** Why a row with an invented or deformed D8 marker is doubtful (§7.2 E3u). */
export const IMPORT_AI_UNRECOVERED_VALUE_REASON = 'El valor no se pudo recuperar';

/** Doubts the extractor writes on a whole row (`raw.doubt`). */
export const IMPORT_AI_ROW_DOUBTS = {
  truncated_page: { code: 'ai_truncated_page', message: IMPORT_AI_TRUNCATED_PAGE_REASON },
  unrecovered_value: { code: 'ai_unrecovered_value', message: IMPORT_AI_UNRECOVERED_VALUE_REASON },
} as const;

export const DOCUMENT_DOUBT_CODES = {
  uncertain: 'ai_uncertain_cell',
  duplicate: 'document_overlap_row',
  summary: 'document_summary_row',
  total: 'document_total_mismatch',
  /** Another printed total that neither the lines nor the charges explain. */
  other_total: 'document_total_unexplained',
  /** Several invoices read together: nobody can tell whose total it is. */
  unassigned_total: 'document_total_unassigned',
  /** «Total cartera»: named like a total, but not as the one of the document. */
  unknown_total: 'document_total_unrecognized',
  /** A printed total and no lines with a value to compare it with. */
  unchecked_total: 'document_total_unchecked',
} as const;

const OTHER_TOTAL_MESSAGE = 'Este total no se explica con las líneas del documento: revísalo';
const UNASSIGNED_TOTAL_MESSAGE = 'Se leyeron varias facturas juntas y no se sabe de cuál es este total: revisa sus líneas';

const UNKNOWN_TOTAL_MESSAGE = 'Parece un total, pero no sabemos de qué: no se comparó con las líneas, revísalo';
const UNCHECKED_TOTAL_MESSAGE = 'Este total no se pudo comparar con las líneas: revísalo';
const BLANK_TOTAL_MESSAGE = 'No se pudo leer la cifra de este total: escríbela para compararla con las líneas';
const STACKED_TOTAL_MESSAGE = 'Trae varios totales en una celda y no se pudieron comparar con las líneas: revísalos';
const MAYBE_TOTAL_MESSAGE = 'Puede ser un total del documento, no una línea: si lo es, exclúyela para no cargarla';

const ISSUE_MESSAGES: Readonly<Record<NormalizeCellIssue, string>> = {
  invalid_number: 'No se entiende como número',
  invalid_date: 'No se entiende como fecha',
  invalid_email: 'No parece un correo',
  invalid_phone: 'No parece un teléfono',
  nit_dv_mismatch: 'El dígito de verificación no corresponde a este NIT',
  invalid_document: 'No parece un número de documento',
};

/** Why a cell (or, without a column, the row) is doubtful. */
export interface DocumentDoubt {
  /** Column ref of the table; `null` = the whole row. */
  column: string | null;
  code: string;
  message: string;
}

// ─── Input ──────────────────────────────────────────────────────────────────

type DocumentTableKey = { table_key: string; is_manual: boolean; locator?: string | null };

/** Name of a table «Escribir a mano» of a page (§7.6); {@link documentTablePage} reads the page back. */
export const manualPageLocator = (page: number): string => `pág. ${page} · a mano`;

/**
 * Whether the table is part of a document: read from a page of it (`ai-p3`,
 * `p3`, `p3t2`), or written by hand for a page that was not read, whose lines
 * also add up to the printed total. A sheet, or a manual table of no page, is not.
 */
export function isDocumentTable(table: DocumentTableKey): boolean {
  return documentTablePage(table) !== null;
}

export function documentTablePage({ table_key, is_manual, locator }: DocumentTableKey): number | null {
  const match = is_manual ? /^pág\. (\d+) · a mano$/.exec(locator ?? '') : /^(?:ai-)?p(\d+)(?:-?t\d+)?$/.exec(table_key);
  return match ? Number(match[1]) : null;
}

export interface DocumentCheckColumn {
  ref: string;
  header: string;
  field: string | null;
}

export interface DocumentCheckRow {
  id: string;
  row_number: number;
  page: number;
  /** Values by column ref with the edits of the person; `null` = a layout op takes the row out. */
  values: Record<string, string> | null;
  /** The cells as read: a total row still tells the total after it was taken out. */
  read: Record<string, string>;
  excluded: boolean;
  /** Columns the person wrote: what the model doubted there no longer holds. */
  edited: ReadonlySet<string>;
  /** Columns the model was not sure of. */
  uncertain: readonly string[];
  /** Columns with a value that could not be put back. */
  unrecovered: readonly string[];
  /** Doubt of the extractor about the row. */
  doubt?: { code: string; message: string };
}

export interface DocumentCheckTable {
  id: string;
  page: number;
  /** `false`: the table is left out, so its lines are not going to be loaded. */
  included: boolean;
  /** One photo cut into strips: a repeated line may be the same one, read twice. */
  photo: boolean;
  /** Written by the person: its lines count, but there is no reading to doubt. */
  manual?: boolean;
  /** Only some rows of the document («Reintentar errores»): they do not add up to its total. */
  partial?: boolean;
  columns: readonly DocumentCheckColumn[];
  rows: readonly DocumentCheckRow[];
  /** `import_tables.document_header`, in any of its stored shapes. */
  header: unknown;
}

export interface DocumentCheckResult {
  rows: Map<string, { doubts: DocumentDoubt[]; confidence: number | null }>;
  tables: Map<string, ImportDocumentCheckView>;
  /** One entry per document of the source with lines to compare with a total. */
  totals: { table_ids: string[]; total: ImportDocumentTotalCheck }[];
}

// ─── Figures ────────────────────────────────────────────────────────────────

/** «$ 1.250.000», «1.250.000 COP», «(5.000)» → the number; `null` when it is not one. */
export function documentAmount(text: string | null | undefined): number | null {
  const clean = cellText(text).replace(/\b(?:pesos|m\s*\/?\s*cte)\b\.?/gi, '').trim();
  return clean ? parseNumberCell(clean) : null;
}

/**
 * {@link documentAmount} of a printed total, which is only compared:
 * «1.250.000.-» and «1'250.000» too. In a line the load does not read them,
 * so there they keep their doubt.
 */
export function printedAmount(text: string | null | undefined): number | null {
  const clean = cellText(text)
    .replace(/(\d)\s*[.,]\s?-{1,2}(?=[^\d]*$)/, '$1')
    .replace(/(?<![\d.,])\d{1,3}(?:[.,]\d{3})*['’´`]\d{3}(?:['’´`.,]\d{3})*(?!\d)/, (whole) => whole.replace(/\D/g, ''));
  return documentAmount(clean);
}

/** «1.250.000», «45,5»: as a Colombian document prints it, whatever the locale data of the server. */
export function documentFigure(value: number): string {
  const [whole, decimals = ''] = Math.abs(value).toFixed(2).split('.');
  const cents = decimals.replace(/0+$/, '');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const sign = value < 0 && Number(`${whole}.${decimals}`) !== 0 ? '-' : '';
  return `${sign}${grouped}${cents ? `,${cents}` : ''}`;
}

const round = (value: number): number => Math.round(value * 100) / 100;

/** A difference the rounding of the document explains: up to $1, less on small totals. */
const tolerance = (total: number): number => Math.min(1, Math.max(0.01, Math.abs(total) * 0.001));

const near = (a: number, b: number): boolean => Math.abs(a - b) <= tolerance(b) + 1e-6;

// ─── Labels of a total ──────────────────────────────────────────────────────

type SummaryKind = 'total' | 'subtotal' | 'count' | ImportDocumentAdjustmentKind;

const CARRIED =
  /^((van|vienen?|pasan?)( (a|de|en))?( la)?( (pagina|hoja|folio))?( (anterior|siguiente))?|sumas? y siguen?|suman y siguen|sumas? (anterior(es)?|que (vienen?|pasan?)))$/;

const SUMMARY_LABELS: readonly [SummaryKind, RegExp][] = [
  [
    'count',
    /^(total|numero|cantidad|cant)( total)?( de)? (unidades|unds?|cantidad(es)?|items?|articulos|lineas|productos|referencias|registros|piezas|cajas|bultos|paquetes|kilos|kg|peso)$/,
  ],
  // What a page carries to the next one: it is already in the lines above it.
  ['count', CARRIED],
  ['subtotal', /^(sub ?total( general)?|(total|valor) bruto|base gravable|((valor|gran) )?(total|neto)( \w+)? (antes de|sin) (iva|impuestos?))$/],
  ['tax', /^((total|valor|vr) )?(iva|inc|impuestos?|impoconsumo|impuesto al consumo|ibua|icui|(impuesto|inc|impoconsumo)( (a|de|al consumo de))?( las?)? bolsas?( plasticas?)?)$/],
  // What was already paid is taken off the total to pay, as a discount is.
  ['discount', /^((total|valor|vr) )?((descuentos?|dcto|dto)( comercial(es)?)?|(menos )?(anticipos?|abonos?|pagos)( recibidos?| aplicados?| anteriores)?)$/],
  ['freight', /^((total|valor|vr) )?(fletes?|transporte|envio|domicilio)$/],
  // The debt of before, which «Total a pagar» adds to the invoice.
  ['charge', /^((total|valor|vr|mas) )?(saldo|deuda|cartera) (pendiente )?(anterior|vencid[oa])$/],
  ['charge', /^((total|valor|vr) )?(propinas?( (voluntaria|sugerida|incluida))?|servicio( voluntario)?|(cargo|recargo)( por| de)?( servicio| financiero)?|(otros )?cargos|recargos|seguro|empaques?|bolsas?|(ajuste|redondeo)( (al|a|por|de))?( la)?( peso| decena| centena| redondeo)?)$/],
  ['withholding', /^((total|valor|vr) )?(retenciones|retencion( en la fuente)?|rete ?(fuente|iva|ica)|retencion (de )?(iva|ica))$/],
];

/** «con IVA», «IVA incluido»: says how the total was made, not that it is another figure. */
const TAX_INCLUDED = /\b(con|mas|incluidos?|incluye|incl) (el )?(iva|impuestos?)\b|\b(iva|impuestos?) (incluidos?|incl)\b/g;
/** Words that name an amount. */
const AMOUNT_WORDS = new Set('gran grand total totales neto valor vr vlr v monto importe precio costo suma amount'.split(' '));
/** Words around them that still speak of the whole document. */
const DOCUMENT_WORDS = new Set(
  (
    'a al de del el en la las los por general final pagar cancelar facturado factura facturas venta ventas compra compras documento doc remision equivalente soporte invoice ' +
    'cuenta cobro recibo tiquete ticket orden pedido cotizacion operacion electronica no nro cop peso pesos colombianos moneda legal corriente m cte mcte'
  ).split(' '),
);
const PAYABLE = /\b(pagar|cancelar|due)\b/;
/** «Cuota a pagar», «Total a pagar USD», «IVA a pagar»: to pay, but not what the document is worth. */
const PAYS_ANOTHER = /\b(usd|dolar(es)?|eur|euros?|cuotas?|minimo|mora|interes(es)?|iva|inc|ica|impuestos?|rete\w*|proxim[oa])\b/;
/** «Total clientes», «Total descuentos especiales»: a total of something else than the lines. */
const COUNTS_ANOTHER =
  /\b(impoconsumo|descuentos?|dctos?|anticipos?|abon\w+|pagad[oa]s?|recibido|cambio|unidades|unds?|cantidad(es)?|items?|articulos|lineas|productos|referencias|registros|clientes|proveedores|empleados|personas|kilos|kg|puntos|horas|dias|cajas|bultos|piezas|paquetes|fletes?|envios?|domicilios?|transporte|propinas?|servicios?|seguro|cargos|debitos?|creditos?|paginas?|hojas?)\b/;

const labelKey = (label: string): string =>
  headerKey(label.replace(/\d+(?:[.,]\d+)?\s*%/g, ' ').replace(/\+/g, ' mas ')).replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * «Valor total neto a pagar COP»: each document names its total its own way,
 * so it is recognized by its words, whatever their order. One word that is
 * not of the document («Total cartera», «Total papelería») and it is not.
 */
function namesTotal(key: string): boolean {
  // «Subtotal + IVA» is the total.
  const words = key.replace(/^sub ?total (?=(con|mas) (el )?(iva|impuestos?)$)/, 'total ').replace(TAX_INCLUDED, ' ').split(' ').filter(Boolean);
  // «Saldo a pagar» is a total; «Saldo total» may be all that a customer owes.
  const payable = words.some((w) => PAYABLE.test(w));
  const isAmount = (w: string): boolean => AMOUNT_WORDS.has(w) || (payable && (w === 'saldo' || w === 'balance'));
  if (!words.some(isAmount) || !words.every((w) => isAmount(w) || w === 'due' || DOCUMENT_WORDS.has(w))) return false;
  if (words.some((w) => /^totale?s?$/.test(w) || PAYABLE.test(w))) return true;
  return words.some((w) => /^(valor|vr|vlr|monto|importe)$/.test(w)) && words.some((w) => /^(neto|factura|facturado|documento)$/.test(w));
}

/** «IVA (19%):» → `tax`; `null` when the text does not name a total. */
export function summaryKind(label: string): SummaryKind | null {
  if (!label || label.length > 80) return null;
  const key = labelKey(label);
  return SUMMARY_LABELS.find(([, pattern]) => pattern.test(key))?.[0] ?? (namesTotal(key) ? 'total' : null);
}

interface LabelFigure {
  label: string;
  amount: number;
  /** «15», without colon, currency or separators: a number of something, or part of the name. */
  loose: boolean;
  /** «Total: 120», see {@link PrintedTotal.bare}. */
  bare: boolean;
}

/** «Total: $ 1.250.000», «TOTAL $ 1.250.000» written in one cell → the label and its figure. */
function labelFigure(text: string): LabelFigure | null {
  if (text.length > 120) return null;
  // Not the end of a date («Total a 31/12/2026») nor of another figure.
  const match = /^(.*?\p{L}.*?)(?<![\d/.,]|\d-)((?:\bcop\s*)?\$?\s*(?:(?<!\p{L})-)?\(?(?:\d{1,3}(?: \d{3})+(?:,\d+)?|\d[\d.,'’´`]*)\)?(?:\s?-{1,2}(?=\s*$))?\s*(?:\bcop|\bpesos(?:\s+m\s*\/?\s*cte)?|m\s*\/?\s*cte)?\.?)$/iu.exec(text);
  if (!match) return null;
  const said = match[2].trim();
  const amount = printedAmount(said.replace(/(\d) (?=\d{3})/g, '$1').replace(/\.$/, ''));
  if (amount === null) return null;
  const plain = /^\d+$/.test(said);
  return { label: match[1].replace(/[\s:=-]+$/, ''), amount, loose: plain && !/[:=]\s*$/.test(match[1]), bare: /^\d{1,3}$/.test(said) };
}

/** The total the document asks to pay, over any other it prints. */
const isPayable = (label: string): boolean => PAYABLE.test(labelKey(label));

/** Named like a total although {@link summaryKind} cannot tell of what: never passed over in silence. */
const soundsLikeTotal = (label: string): boolean =>
  label.length <= 80 && summaryKind(label) === null && (/^((gran|valor|vr|vlr|monto|neto|importe|saldo) )?totale?s?\b|\b(pagar|cancelar)$/.test(labelKey(label)) || asksToPay(label));

/** «Total a pagar cliente», «Total a pagar con descuento»: whatever else it says, it is what the document asks to pay. */
function asksToPay(label: string): boolean {
  const key = labelKey(label).replace(TAX_INCLUDED, ' ');
  return label.length <= 80 && PAYABLE.test(key) && !PAYS_ANOTHER.test(key) && key.split(' ').some((w) => w === 'saldo' || w === 'balance' || AMOUNT_WORDS.has(w));
}

/** «Total bodega norte»: the total of the document when it prints no other (see {@link printedOf}). */
const maybeDocumentTotal = (label: string): boolean => {
  const key = labelKey(label).replace(TAX_INCLUDED, ' ');
  return summaryKind(label) === null && label.length <= 80 && /\btotale?s?\b/.test(key) && !PAYABLE.test(key) && !PAYS_ANOTHER.test(key) && !COUNTS_ANOTHER.test(key);
};

/** The same among the data of the document, where a «Valor…» is not a line. */
const pairSoundsLikeTotal = ({ key, label }: HeaderPair): boolean =>
  [key, label].every((text) => summaryKind(text) === null) &&
  [key, label].some(
    (text) => soundsLikeTotal(text) || maybeDocumentTotal(text) || (/^(valor|vr|vlr|monto|neto|importe)\b/.test(labelKey(text)) && !/\b(unitario|unidad)\b/.test(labelKey(text))),
  );

// ─── Columns ────────────────────────────────────────────────────────────────

/** `balance`: what is left to pay of the value of the line («Valor · Saldo» of a portfolio). */
type ColumnRole = 'balance' | 'amount' | 'value' | 'price' | 'quantity' | 'tax' | 'discount' | 'code' | 'account' | 'debit' | 'credit';

const ROLE_HEADERS: readonly [ColumnRole, RegExp][] = [
  ['debit', /^((valor|total|saldo|movimiento) )?(debitos?|debe)$/],
  ['credit', /^((valor|total|saldo|movimiento) )?(creditos?|haber)$/],
  ['account', /^((codigo|cod|numero|no) (de )?)?(la )?cuenta( (contable|puc))?$|^((codigo|cod) )?puc$|^(codigo|cod) contable$/],
  ['price', /^((precio|valor|vr|vlr|v|p|costo) ?(unitario|unidad|unit|uni|und|u)|precio|costo|unitario|vunit|vrunit)$/],
  [
    'amount',
    /^((((valor|vr|vlr|v|precio|costo|importe) )?(total|parcial|neto|importe)|(valor|vr|vlr|total|importe) bruto)( (linea|item|bruto|neto|venta|cop))?( (con|sin|mas) (iva|impuestos?)| (iva|impuestos?) incluidos?)?|sub ?total|total (de )?(la )?linea)$/,
  ],
  ['quantity', /^(cantidad(es)?|cant|cnt|qty|unidades|und|unds|existencias?|stock)$/],
  ['tax', /^((valor|vr|total|porcentaje|tarifa) )?(de )?(iva|impuestos?|inc|impoconsumo)$/],
  ['discount', /^((valor|vr|total|porcentaje) )?(de )?(descuentos?|dcto|dto)$/],
  ['code', /^(codigo|cod|referencia|ref|sku|item|no|n|numero|codigo de barras|ean)$/],
  ['value', /^(valor|vr|vlr|monto)( (cop|venta))?( (con|mas) (iva|impuestos?))?$/],
];

const ROLE_FIELDS: Readonly<Record<string, ColumnRole>> = {
  quantity: 'quantity',
  unit_cost: 'price',
  unit_price: 'price',
  amount: 'value',
  total: 'amount',
  sku: 'code',
  debit: 'debit',
  credit: 'credit',
  account_code: 'account',
};

/**
 * Where the header says nothing: a table written by hand has the labels of
 * the module, and one read without titles has «Columna 1».
 */
const UNTITLED_ROLE_FIELDS: Readonly<Record<string, ColumnRole>> = { ...ROLE_FIELDS, base_price: 'price', cost_price: 'price', stock_quantity: 'quantity' };

type Roles = Partial<Record<ColumnRole, DocumentCheckColumn>>;

const BALANCE_HEADER = /^((valor|vr) )?saldo( (actual|pendiente|total|final|cop|por pagar|por cobrar))?$/;

const isUntitled = (column: DocumentCheckColumn): boolean => /^(columna \d+)?$/.test(headerKey(column.header));

/** What a column holds, by its header alone. */
const headerRole = (column: DocumentCheckColumn): ColumnRole | undefined => {
  const key = headerKey(column.header.replace(/%/g, ' ').replace(/\+/g, ' mas '));
  return ROLE_HEADERS.find(([, pattern]) => pattern.test(key))?.[0];
};

/** What each column holds: by its header, and by the field it is mapped to when the header says nothing. */
function rolesOf({ columns, rows, manual }: DocumentCheckTable): Roles {
  const roles: Roles = {};
  const byHeader = new Set<string>();
  for (const column of columns) {
    // «Código» may be the one of an account: there the person knows better.
    const role = column.field === 'account_code' ? 'account' : headerRole(column);
    if (!role) continue;
    byHeader.add(column.ref);
    // «Subtotal» next to «Total»: the last one is the total of the line.
    if (role === 'amount' || !roles[role]) roles[role] = column;
  }
  for (const column of columns) {
    const fields = manual || isUntitled(column) ? UNTITLED_ROLE_FIELDS : ROLE_FIELDS;
    const role = column.field && !byHeader.has(column.ref) ? fields[column.field] : undefined;
    if (role && !roles[role]) roles[role] = column;
  }
  roles.balance = columns.find((c) => BALANCE_HEADER.test(headerKey(c.header)));
  // «Código · Nombre · Débito · Crédito»: a journal when the codes are accounts.
  if (roles.debit && roles.credit && !roles.account && roles.code) {
    const { ref } = roles.code;
    const codes = rows.map((row) => cellText((row.values ?? row.read)[ref])).filter((text) => /^\d/.test(text));
    if (codes.length && codes.every((text) => /^[1-9]\d{3,}$/.test(text))) roles.account = roles.code;
  }
  return roles;
}

// ─── Rows of totals ─────────────────────────────────────────────────────────

interface SummaryRow {
  kind: SummaryKind;
  amount: number;
  /** Column the amount was read in. */
  column: string;
  payable: boolean;
  bare?: boolean;
  /** «Total USD»: not known of what, so it says that it was not compared. */
  unnamed?: boolean;
  /** «Total bodega norte»: compared when the document prints no other total. */
  candidate?: boolean;
  /** «SUBTOTAL ⏎ IVA ⏎ TOTAL» in one cell, with the figures in another. */
  stack?: SummaryRow[];
}

/** A table while its rows of totals are told apart: what all of them need, worked out once. */
interface TableScan {
  table: DocumentCheckTable;
  roles: Roles;
  /** See {@link isSummaryTable}. */
  box: boolean;
  /** Last row of the table with anything in it. */
  last: DocumentCheckRow | undefined;
  /** What the other lines add up to in a column: with the edits, and as read. */
  sumOfOthers(row: DocumentCheckRow, ref: string): (number | null)[];
}

function scanOf(table: DocumentCheckTable, roles: Roles): TableScan {
  const cellsOf = (row: DocumentCheckRow, from: 'values' | 'read') => row[from] ?? row.read;
  const lines: Partial<Record<'values' | 'read', Set<DocumentCheckRow>>> = {};
  const linesOf = (from: 'values' | 'read'): Set<DocumentCheckRow> =>
    (lines[from] ??= new Set(
      table.rows.filter((row) => !stackedTotals(table, row) && !table.columns.some((c) => summaryKind(cellText(cellsOf(row, from)[c.ref])) !== null)),
    ));
  const sums = new Map<string, { sum: number; count: number }>();
  const sumOf = (from: 'values' | 'read', ref: string): { sum: number; count: number } => {
    const key = `${from}:${ref}`;
    let found = sums.get(key);
    if (!found) {
      found = { sum: 0, count: 0 };
      for (const row of linesOf(from)) {
        const value = documentAmount(cellsOf(row, from)[ref]);
        if (value === null) continue;
        found.sum += value;
        found.count++;
      }
      sums.set(key, found);
    }
    return found;
  };
  return {
    table,
    roles,
    box: isSummaryTable(table),
    last: [...table.rows].reverse().find((row) => table.columns.some((c) => cellText((row.values ?? row.read)[c.ref]) !== '')),
    sumOfOthers: (row, ref) =>
      (['values', 'read'] as const).map((from) => {
        const { sum, count } = sumOf(from, ref);
        const own = linesOf(from).has(row) ? documentAmount(cellsOf(row, from)[ref]) : null;
        return count - (own === null ? 0 : 1) > 0 ? sum - (own ?? 0) : null;
      }),
  };
}

const CURRENCY = /\$|\b(?:cop|pesos)\b/i;

/**
 * Whether the figure a row of totals has in `column` is money. «TOTAL | 15 |»
 * under «Cantidad» counts units, and the sum of the unit costs is not the value
 * of the goods: comparing either with the lines tells a difference that is not
 * there.
 */
function isMoneyFigure({ roles, sumOfOthers }: TableScan, row: DocumentCheckRow, column: DocumentCheckColumn): boolean {
  const amount = printedAmount((row.values ?? row.read)[column.ref]);
  const role = headerRole(column) ?? (Object.keys(roles) as ColumnRole[]).find((r) => r !== 'balance' && roles[r] === column);
  if (role === 'amount' || role === 'value' || CURRENCY.test((row.values ?? row.read)[column.ref] ?? '')) return true;
  const semantic = headerSemantic(column.header);
  if (role ? role !== 'price' : semantic !== null && semantic !== 'money') return false;
  // Its own column says what it is: the sum of what is above it, or, where the
  // lines have nothing, the place the document prints the total in.
  const sums = sumOfOthers(row, column.ref);
  if (sums.every((sum) => sum === null)) return true;
  if (sums.some((sum) => sum !== null && Math.abs(sum - (amount ?? 0)) <= tolerance(sum))) return false;
  return role === 'price' || semantic === 'money' || column === roles.balance;
}

/**
 * «SUBTOTAL ⏎ IVA ⏎ TOTAL» read in one cell, with the figures in another one or
 * next to each label. Without a figure for each label, `stack` is empty.
 */
function stackedTotals(table: DocumentCheckTable, row: DocumentCheckRow): SummaryRow | null {
  const values = row.values ?? row.read;
  const cells = table.columns.flatMap(({ ref }) => {
    const text = values[ref] ?? '';
    return /[\r\n]|<br/i.test(text) ? [{ ref, lines: text.split(/\r\n?|\n|<br\s*\/?>/i).map((line) => cellText(line)).filter(Boolean) }] : [];
  });
  const labels = cells.find(({ lines }) => lines.length > 1 && lines.every((line) => {
    const label = labelFigure(line)?.label ?? line;
    return summaryKind(label) !== null || soundsLikeTotal(label);
  }));
  if (!labels) return null;
  const beside = cells.filter((c) => c !== labels && c.lines.length === labels.lines.length && c.lines.every((line) => printedAmount(line) !== null)).pop();
  const column = beside?.ref ?? labels.ref;
  const stack = labels.lines.flatMap((line, i): SummaryRow[] => {
    const inLabel = beside ? null : labelFigure(line);
    const label = inLabel?.label ?? line;
    const amount = beside ? printedAmount(beside.lines[i]) : inLabel && !inLabel.loose ? inLabel.amount : null;
    if (amount === null) return [];
    const kind = summaryKind(label) ?? (asksToPay(label) ? 'total' : null);
    return [{ kind: kind ?? 'count', amount, column, payable: isPayable(label), ...(kind ? {} : { unnamed: true, candidate: maybeDocumentTotal(label) }) }];
  });
  return { kind: 'count', amount: 0, column, payable: false, stack };
}

/** «TOTAL | | | 1.250.000» inside the table: it says a total, it is not a line. */
function summaryOf(scan: TableScan, row: DocumentCheckRow): SummaryRow | null {
  const { table, roles, box } = scan;
  const stacked = stackedTotals(table, row);
  if (stacked) return stacked;
  const values = row.values ?? row.read;
  const filled = table.columns.filter((c) => cellText(values[c.ref]) !== '');
  // «TOTAL | 15 und | | 1.250.000»: how many, next to the total.
  const texts = filled.filter((c) => printedAmount(values[c.ref]) === null && !/^(cop|usd|eur|\$|\d[\d.,]* ?\p{L}+\.?)$/iu.test(cellText(values[c.ref])));
  const figures = filled.filter((c) => printedAmount(values[c.ref]) !== null);
  const read = texts.map((c) => {
    const text = cellText(values[c.ref]);
    const inLabel = labelFigure(text);
    return { ref: c.ref, inLabel, label: inLabel?.label ?? text };
  });
  // «Son: un millón… | | TOTAL | 1.250.000»: the only text that names a total,
  // in a row without the quantity or the price of a line.
  const crowded = read.length > 1;
  const named = crowded ? read.filter(({ label }) => ['total', 'subtotal'].includes(summaryKind(label) ?? '')) : read;
  if (named.length !== 1) return null;
  const [{ ref: at, inLabel, label }] = named;
  const payable = isPayable(label);
  // The label itself may be under «Código».
  const blank = (role: ColumnRole): boolean => {
    const ref = roles[role]?.ref;
    return ref === undefined || ref === at || cellText(values[ref]) === '';
  };
  // Only where every line has a quantity or a price, and this row has none.
  const apart = box || ((!!roles.quantity || !!roles.price) && blank('quantity') && blank('price') && blank('code'));
  const notes = roles.code ? cellText(values[roles.code.ref]).includes(' ') : false;
  if (crowded && !((!!roles.quantity || !!roles.price) && blank('quantity') && blank('price') && (blank('code') || notes))) return null;
  let kind = summaryKind(label);
  let unnamed = false;
  // «Van», with its quantity and its price, is a vehicle.
  if (kind === 'count' && CARRIED.test(labelKey(label)) && !(blank('quantity') && blank('price'))) return null;
  if (!kind) {
    // «Total a pagar cliente» at the end of a list of expenses closes it.
    const closes = asksToPay(label) && row === scan.last && /^total\b/.test(labelKey(label));
    // «Total de la bodega»: not a line; the printed total only if there is no other.
    const partial = (apart || closes) && (figures.length > 0 || inLabel !== null) && soundsLikeTotal(label);
    if (!partial && !isTotalLine(table.columns.map((c) => cellText(values[c.ref])))) return null;
    kind = partial && asksToPay(label) ? 'total' : 'count';
    unnamed = partial && kind === 'count';
  }
  // «Transporte» may be an expense of the list, not a charge of the document.
  if (kind !== 'total' && kind !== 'subtotal' && kind !== 'count' && !apart) return null;
  const money = figures.filter((c) => box || isMoneyFigure(scan, row, c));
  const column = money.find((c) => c.ref === (roles.amount ?? roles.value)?.ref) ?? money[money.length - 1];
  const unknown = unnamed ? { unnamed, candidate: maybeDocumentTotal(label) } : {};
  if (!column && inLabel) {
    // «Bolsa 500» is a product; «Total 15», a number of something.
    if (inLabel.loose && kind !== 'total' && kind !== 'subtotal' && kind !== 'count') return null;
    return { kind: inLabel.loose ? 'count' : kind, amount: inLabel.amount, column: at, payable, bare: inLabel.bare, ...(inLabel.loose ? {} : unknown) };
  }
  if (!column) return figures.length ? { kind: 'count', amount: printedAmount(values[figures[0].ref]) as number, column: figures[0].ref, payable } : null;
  return { kind, amount: printedAmount(values[column.ref]) as number, column: column.ref, payable, ...unknown };
}

/** A line whose only text is «Total papelería»: an expense, or a total nobody recognized. */
function mayBeTotal(table: DocumentCheckTable, row: DocumentCheckRow): boolean {
  const values = row.values ?? row.read;
  const texts = table.columns.map((c) => cellText(values[c.ref])).filter((text) => text !== '' && printedAmount(text) === null);
  const inLabel = texts.length === 1 ? labelFigure(texts[0]) : null;
  if (inLabel && soundsLikeTotal(inLabel.label)) return true;
  return texts.length === 1 && soundsLikeTotal(texts[0]) && table.columns.some((c) => printedAmount(values[c.ref]) !== null);
}

/**
 * A box with only «Subtotal», «IVA», «Total»: read as a table of its own.
 * «Transporte» and «Total» alone are a receipt of one expense.
 */
function isSummaryTable(table: DocumentCheckTable): boolean {
  let totals = 0;
  let rows = 0;
  for (const row of table.rows) {
    const values = row.values ?? row.read;
    const texts = table.columns.map((c) => cellText(values[c.ref])).filter((t) => t !== '');
    if (!texts.length) continue;
    rows++;
    const label = labelFigure(texts[0])?.label ?? texts[0];
    const kind = summaryKind(label);
    if (!kind && !soundsLikeTotal(label)) return false;
    if (kind === 'subtotal' || kind === 'tax') totals++;
  }
  return rows > 0 && totals > 0;
}

// ─── Header of the document ─────────────────────────────────────────────────

interface HeaderPair {
  key: string;
  label: string;
  value: string;
}

interface DocumentHeader {
  pairs: HeaderPair[];
  /** Labels read without their value. */
  blank: HeaderPair[];
  /** What the person chose or wrote in «Datos del documento». */
  assigned: Map<string, string>;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function readHeader(stored: unknown): DocumentHeader {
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
function headerDoubts(header: DocumentHeader, { check, unassigned, counts }: HeaderTotals): ImportDocumentCheckView['header_doubts'] {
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
 * bring several invoices. A header with another invoice number starts one; so
 * does another total when no header has a number.
 */
export function groupDocuments<T extends { header: unknown }>(tables: readonly T[]): T[][] {
  const groups: { number: string | null; totals: number[]; tables: T[] }[] = [];
  for (const table of tables) {
    const header = readHeader(table.header);
    const number = invoiceNumberOf(header);
    const totals = totalsOf(header);
    const current = groups[groups.length - 1];
    const another =
      !!current &&
      (number !== null && current.number !== null
        ? number !== current.number
        : number === null && current.number === null && totals.length > 0 && current.totals.length > 0 && !totals.some((t) => current.totals.includes(t)));
    if (!current || another) {
      groups.push({ number: documentNumbers(table.header).pop() ?? number, totals, tables: [table] });
      continue;
    }
    // After a header with several invoices comes a page of the last one.
    current.number = documentNumbers(table.header).pop() ?? current.number;
    current.totals.push(...totals);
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

interface DocumentTables {
  table: DocumentCheckTable;
  roles: Roles;
  summaries: Map<string, SummaryRow>;
}

function readLines(tables: readonly DocumentTables[], as: 'amount' | 'price' | 'balance'): LinesReading | null {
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
      const share = (column: DocumentCheckColumn | undefined, rate: boolean): number => {
        const value = cell(row, column) ?? 0;
        return rate ? (amount * value) / 100 : value;
      };
      tax += share(roles.tax, taxRate);
      discount += share(roles.discount, discountRate);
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
interface TotalCheck {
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
function countsOf(tables: readonly DocumentTables[]): Set<number> {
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
function checkTotals(tables: readonly DocumentTables[]): { checks: TotalCheck[]; unassigned: boolean } {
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

// ─── Debits and credits ─────────────────────────────────────────────────────

/**
 * Entries of a journal: sum of debits = sum of credits. A bank statement (no
 * account column) never balances. It is told here and asked nowhere: keeping
 * an entry that does not balance out of the books is up to the accounting
 * targets, entry by entry (§6.3).
 */
function checkDebitCredit(tables: readonly DocumentTables[]): ImportDocumentCheckView['debit_credit'] | null {
  let [debit, credit, rows] = [0, 0, 0];
  for (const { table, roles, summaries } of tables) {
    if (!table.included || !roles.debit || !roles.credit || !roles.account) continue;
    for (const row of table.rows) {
      if (row.excluded || !row.values || summaries.has(row.id)) continue;
      const [d, c] = [documentAmount(row.values[roles.debit.ref]), documentAmount(row.values[roles.credit.ref])];
      if (d === null && c === null) continue;
      debit += d ?? 0;
      credit += c ?? 0;
      rows++;
    }
  }
  if (!rows) return null;
  [debit, credit] = [round(debit), round(credit)];
  const difference = round(debit - credit);
  return {
    balanced: difference === 0,
    debit,
    credit,
    difference,
    message:
      difference === 0
        ? null
        : `Los débitos (${documentFigure(debit)}) no son iguales a los créditos (${documentFigure(credit)}). Diferencia: ${documentFigure(difference)}.`,
  };
}

// ─── Rows read twice ────────────────────────────────────────────────────────

/** Rows an overlap of two strips or pages can repeat. */
const MAX_OVERLAP_ROWS = 20;

/** Content of a row, whatever the spaces, case or accents of each reading. */
export function rowFingerprint(cells: readonly string[]): string | null {
  const key = cells.map((c) => {
    const text = cellText(c);
    const amount = isNumericText(text) ? documentAmount(text) : null;
    return amount !== null ? String(amount) : headerKey(text);
  });
  return key.some((c) => c !== '') ? key.join('\u001f') : null;
}

/**
 * The last lines of a strip or page read again at the start of the next one:
 * a block of rows followed by the same block. The same line twice in a row
 * within one page of a PDF is what the invoice says, so there it takes two.
 */
function findOverlaps(tables: readonly DocumentTables[]): Map<string, DocumentCheckRow> {
  const rows = tables.flatMap(({ table, summaries }) =>
    table.rows.flatMap((row) => {
      if (table.manual || row.excluded || !row.values || summaries.has(row.id)) return [];
      const key = rowFingerprint(table.columns.map((c) => row.values![c.ref] ?? ''));
      return key === null ? [] : [{ row, key, photo: table.photo }];
    }),
  );
  const repeated = new Map<string, DocumentCheckRow>();
  for (let at = 1; at < rows.length; at++) {
    for (let size = Math.min(MAX_OVERLAP_ROWS, at, rows.length - at); size >= 1; size--) {
      const crossesPage = rows[at - 1].row.page !== rows[at].row.page;
      if (size === 1 && !crossesPage && !rows[at].photo) continue;
      let same = true;
      for (let k = 0; k < size && same; k++) same = rows[at - size + k].key === rows[at + k].key;
      if (!same) continue;
      for (let k = 0; k < size; k++) repeated.set(rows[at + k].row.id, rows[at - size + k].row);
      at += size - 1;
      break;
    }
  }
  return repeated;
}

// ─── Cells ──────────────────────────────────────────────────────────────────

/** Figures, dates, NITs… of the live rows that do not read as their column says. */
function cellIssues(table: DocumentCheckTable, summaries: ReadonlyMap<string, SummaryRow>): Map<string, DocumentDoubt[]> {
  const out = new Map<string, DocumentDoubt[]>();
  const rows = table.rows.filter(
    (row) => !row.excluded && row.values && !summaries.has(row.id) && table.columns.some((c) => cellText(row.values![c.ref]) !== ''),
  );
  if (!rows.length || !table.columns.length) return out;
  const [normalized] = new TableNormalizer().normalize({
    table_key: table.id,
    locator: '',
    headers: table.columns.map((c, i) => c.header || `Columna ${i + 1}`),
    rows: rows.map((row) => table.columns.map((c) => row.values![c.ref] ?? '')),
  });
  for (const read of normalized?.rows ?? []) {
    const row = rows[read.row_number - 1];
    if (!row) continue;
    normalized.columns.forEach((column, i) => {
      const code = read.cells[i]?.issue;
      const target = table.columns[column.source_index];
      if (!code || !target) return;
      out.set(row.id, [...(out.get(row.id) ?? []), { column: target.ref, code, message: ISSUE_MESSAGES[code] }]);
    });
  }
  return out;
}

const NUMERIC_ROLES: readonly ColumnRole[] = ['amount', 'value', 'price', 'quantity', 'debit', 'credit'];

/** A figure column whose header names it, even when most of its cells were misread. */
function misreadFigures(table: DocumentCheckTable, roles: Roles, row: DocumentCheckRow): DocumentDoubt[] {
  return NUMERIC_ROLES.flatMap((role) => {
    const column = roles[role];
    if (!column) return [];
    const text = cellText(row.values?.[column.ref]);
    if (!/\d/.test(text) || documentAmount(text) !== null || parseQuantityCell(text) !== null) return [];
    // A column the header calls something else («Total entregas») is not judged.
    const semantic = headerSemantic(column.header);
    if (semantic && !['money', 'number', 'quantity', 'integer', 'percent'].includes(semantic)) return [];
    return [{ column: column.ref, code: 'invalid_number', message: ISSUE_MESSAGES.invalid_number }];
  });
}

// ─── The check ──────────────────────────────────────────────────────────────

/** Every rule over the tables of ONE file, in page order. */
export function validateDocumentExtraction(tables: readonly DocumentCheckTable[]): DocumentCheckResult {
  const result: DocumentCheckResult = { rows: new Map(), tables: new Map(), totals: [] };
  const read = tables.map((table): DocumentTables => {
    const roles = rolesOf(table);
    const summaries = new Map<string, SummaryRow>();
    const scan = scanOf(table, roles);
    for (const row of table.rows) {
      const summary = summaryOf(scan, row);
      if (summary) summaries.set(row.id, summary);
    }
    return { table, roles, summaries };
  });
  const byTable = new Map(read.map((entry) => [entry.table, entry]));
  for (const group of groupDocuments(tables)) {
    // Only what somebody wrote: there is no reading to check.
    if (group.every((table) => table.manual)) continue;
    const documents = group.map((table) => byTable.get(table)!);
    const repeated = findOverlaps(documents.filter(({ table }) => table.included));
    // Some of its rows do not add up to what the whole document says.
    const partial = group.some((table) => table.partial);
    const debitCredit = partial ? null : checkDebitCredit(documents);
    // A journal prints the totals of two columns, not the one of an invoice.
    const journal = !!debitCredit || documents.some(({ roles }) => roles.debit && roles.credit);
    const { checks, unassigned } = journal || partial ? { checks: [], unassigned: false } : checkTotals(documents);
    // Without lines with a value nothing was compared, unless they were left out.
    const lines = journal || partial ? [] : documents.filter(({ table, summaries }) => table.included && table.rows.some((row) => !row.excluded && row.values && !summaries.has(row.id)));
    const counts = lines.length ? countsOf(lines) : null;
    for (const { tables: mine, total } of checks) result.totals.push({ table_ids: mine.map(({ table }) => table.id), total });

    for (const { table, roles, summaries } of documents) {
      const check = checks.find((c) => c.tables.some((entry) => entry.table === table));
      const total = check?.total;
      const issues = table.manual ? new Map<string, DocumentDoubt[]>() : cellIssues(table, summaries);
      let doubtful = 0;
      for (const row of table.rows) {
        const doubts = table.manual || row.excluded || !row.values ? [] : rowDoubts(row, table, roles, summaries.get(row.id), issues.get(row.id) ?? [], repeated.get(row.id), check, partial);
        const low = doubts.some((d) => d.code === IMPORT_AI_ROW_DOUBTS.truncated_page.code || d.code === IMPORT_AI_ROW_DOUBTS.unrecovered_value.code);
        if (doubts.length) doubtful++;
        result.rows.set(row.id, {
          doubts,
          confidence: doubts.length ? (low ? IMPORT_AI_LOW_ROW_CONFIDENCE : IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE) : null,
        });
      }
      const live = table.rows.filter((row) => !row.excluded && row.values && !summaries.has(row.id));
      result.tables.set(table.id, {
        doubtful_rows: doubtful,
        empty_columns: live.length ? table.columns.filter((c) => live.every((row) => cellText(row.values![c.ref]) === '')).map((c) => c.ref) : [],
        header_doubts: headerDoubts(readHeader(table.header), { check, unassigned, counts }),
        ...(total ? { total } : {}),
        ...(debitCredit ? { debit_credit: debitCredit } : {}),
      });
    }
  }
  return result;
}

function rowDoubts(
  row: DocumentCheckRow,
  table: DocumentCheckTable,
  roles: Roles,
  summary: SummaryRow | undefined,
  issues: readonly DocumentDoubt[],
  twin: DocumentCheckRow | undefined,
  check: TotalCheck | undefined,
  partial: boolean,
): DocumentDoubt[] {
  const doubts: DocumentDoubt[] = [];
  const add = (doubt: DocumentDoubt): void => {
    if (!doubts.some((d) => d.column === doubt.column && d.code === doubt.code)) doubts.push(doubt);
  };
  const known = new Set(table.columns.map((c) => c.ref));
  const unwritten = (ref: string): boolean => known.has(ref) && !row.edited.has(ref);

  // A row of a cut page may also have a value that was lost: both are told.
  for (const column of row.unrecovered.filter(unwritten)) add({ column, ...IMPORT_AI_ROW_DOUBTS.unrecovered_value });
  if (row.doubt && !(row.doubt.code === IMPORT_AI_ROW_DOUBTS.unrecovered_value.code && row.unrecovered.length)) add({ column: null, ...row.doubt });
  for (const column of row.uncertain.filter(unwritten)) {
    add({ column, code: DOCUMENT_DOUBT_CODES.uncertain, message: 'El modelo no estaba seguro' });
  }
  if (summary) {
    add({ column: null, code: DOCUMENT_DOUBT_CODES.summary, message: 'Parece un total del documento, no una línea: exclúyela para no cargarla' });
    const total = check?.total;
    if (summary.stack && !summary.stack.length && !partial) add({ column: summary.column, code: DOCUMENT_DOUBT_CODES.unchecked_total, message: STACKED_TOTAL_MESSAGE });
    for (const { kind, amount, column, unnamed } of summary.stack ?? [summary]) {
      const compared = !!total && (unnamed ? near(total.printed, amount) : kind === total.against);
      if (total && compared && !total.balanced) {
        add({ column, code: DOCUMENT_DOUBT_CODES.total, message: `No cuadra con el total impreso: ${documentFigure(total.printed)} vs ${documentFigure(total.expected)}` });
      }
      if ((compared && check?.unexplained.includes(amount)) || (kind === 'subtotal' && check?.contradicted.includes(amount))) {
        add({ column, code: DOCUMENT_DOUBT_CODES.other_total, message: OTHER_TOTAL_MESSAGE });
      }
      if (unnamed && !partial && !check?.known.some((figure) => near(figure, amount))) {
        add({ column, code: DOCUMENT_DOUBT_CODES.unknown_total, message: UNKNOWN_TOTAL_MESSAGE });
      }
    }
    return doubts;
  }
  for (const doubt of [...issues, ...misreadFigures(table, roles, row)]) add(doubt);
  if (mayBeTotal(table, row)) add({ column: null, code: DOCUMENT_DOUBT_CODES.unknown_total, message: MAYBE_TOTAL_MESSAGE });
  if (twin) {
    const where = twin.page === row.page ? '' : ` de la pág. ${twin.page}`;
    add({ column: null, code: DOCUMENT_DOUBT_CODES.duplicate, message: `Parece repetida: es igual a la fila ${twin.row_number}${where}` });
  }
  return doubts;
}
