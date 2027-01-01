import { HttpException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  RequestContextService,
  type RequestContext,
} from '../../../../../common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { CreateExpenseDto, ExpenseLineItemDto } from '../../../expenses/dto/create-expense.dto';
import type { ExpenseFlowService } from '../../../expenses/expense-flow/expense-flow.service';
import type { ExpensesService } from '../../../expenses/expenses.service';
import type { ImportApplyPageCtx } from '../../apply/import-apply.types';
import { STAGING_IGNORED_TABLE_STATUSES } from '../../staging/staging.types';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { parseDateCell, parseNumberCell } from '../../normalize/value-parsers';
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
} from '../../revert/posterior-activity.probe';
import { contextStoreId } from '../import-adapter.helpers';
import {
  OPENING_EXPENSES_CHANGED,
  openingCutoffOf,
  openingExpenseIncludedText,
  openingExpensesCard,
  readOpeningExpensesAnswer,
  type ExpensesOpeningDeps,
  type OpeningExpensesCard,
} from './expenses-opening';

/**
 * Expenses target of the universal importer (odd/tasks/importador-universal
 * .md §5.3.3 row «Gastos (`expenses`)», H19, §9.3; unit u3-15).
 *
 * - List (Excel/CSV, a PDF report): one row = one expense: date, total > 0,
 *   an existing category or «Sin categoría», optional lines (a JSON cell, or
 *   the quantity / unit price of the row as its single line). Excel/CSV come
 *   through the rules and the classifier (no AI call, D20).
 * - Document (a receipt or an expense invoice: a photo or a scanned PDF read
 *   by the generic reader of u4-02, a PDF with text by u4-01, D10): the
 *   reader stores the printed header («Fecha», «Total», «Proveedor», «NIT»,
 *   «Factura N.º»…) in `import_tables.document_header` and the lines as the
 *   rows of the table. When the table has a header with a date or a total
 *   and no column mapped to the date, the WHOLE table is ONE expense: date
 *   and total from the header (what the person assigned in «Datos del
 *   documento» wins over what was detected), each row one `expense_items`
 *   line. The first loadable row carries the expense and warns that the
 *   whole table loads as ONE expense (map a date column to make it a list);
 *   the other rows are folded into it (`skipped`, with a warning in
 *   Revisar). Any line in error
 *   keeps the whole document out of the load. A table with an unmapped date
 *   column stays a list. In document mode `headerCoveredFields` tells the
 *   preview that date and total come from the header, so «Cargar» does not
 *   ask for a date column (the fold enforces them on every line).
 * - Writes through the SAME writer as the expenses screen,
 *   `ExpensesService.create(dto, { tx })` (C1, D4): the expense, its items
 *   and the `expense.created` trigger go into the runner's page transaction
 *   and, when a flow governs expenses, its approval request opens in that
 *   same transaction. The expense is born `pending` and WITHOUT a journal
 *   entry: the entry is born when a person approves it, by today's path
 *   (`expense.approved` → accounting-events.listener). This adapter resolves
 *   no account and writes no entry (accounting contract, 13-dic).
 * - Opening balances (u5-41, `expenses-opening.ts`): expenses dated up to
 *   their cut-off ask, once for the whole import, whether the balances already
 *   include them. «Sí» leaves them out (`skip`, `excluded_by_decision`), «No»
 *   loads them pending. The load compares that cut-off again: with other
 *   balances the row fails instead of following an old answer.
 * - Undo (D2), in the item's Serializable transaction:
 *   `ExpenseFlowService.cancel(id, { tx })` only while it is still `pending`
 *   (→ `cancelled`, no accounting event). Approved or linked to a received
 *   document → `used_downstream` («Ya se aprobó; anúlalo desde Gastos»);
 *   paid or refunded → `payment_registered`; already rejected or cancelled
 *   by someone else → `reverted` with `already_reverted`.
 * - «Escanear Factura» (`expense-scanner.service.ts`) is not used nor
 *   changed: it reads ONE document to prefill the form.
 */

// ─── Catalog ────────────────────────────────────────────────────────────────

/** Columns of `expenses` kept in `after` / `after_hash`. */
export const EXPENSE_TRACKED_COLUMNS = [
  'amount',
  'expense_date',
  'category_id',
  'description',
  'state',
] as const;

/** Column limits of `expenses` and `expense_items` (schema.prisma). */
const MAX_AMOUNT = 9_999_999_999.99; // Decimal(12, 2)
const MAX_QUANTITY = 99_999_999.99; // Decimal(10, 2)
const MAX_DESCRIPTION = 500;
/**
 * Lines of one expense written from a sheet row (JSON or array cell). A
 * receipt read as a document is capped lower, at `MAX_DOCUMENT_LINES`.
 */
export const MAX_EXPENSE_LINES = 200;
/**
 * Lines of one document (receipt): at most one apply page, so the row that
 * carries the expense and every line it folds are always written together.
 */
export const MAX_DOCUMENT_LINES = Math.min(MAX_EXPENSE_LINES, IMPORT_LIMITS.applyPageSize);

/** «Sin categoría»: the expense loads without a category (`category_id` null). */
export const NO_CATEGORY_LABEL = 'Sin categoría';

export const EXPENSE_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'expense_date',
    label: 'Fecha',
    type: 'date',
    required: true,
    synonyms: [
      'fecha', 'fecha del gasto', 'fecha de gasto', 'fecha factura', 'fecha de la factura',
      'fecha recibo', 'fecha del recibo', 'fecha de compra', 'fecha de pago', 'date',
    ],
    examples: ['2026-12-01'],
    description: 'Día del gasto (aaaa-mm-dd o dd/mm/aaaa).',
  },
  {
    key: 'amount',
    label: 'Total',
    type: 'money',
    required: true,
    synonyms: [
      'total', 'valor', 'monto', 'importe', 'valor total', 'total a pagar', 'total factura',
      'valor del gasto', 'valor gasto', 'total gasto', 'amount',
    ],
    examples: ['185000'],
    description: 'Total del gasto, mayor que 0 y con máximo dos decimales.',
  },
  {
    key: 'category',
    label: 'Categoría',
    type: 'reference',
    required: false,
    max_length: 100,
    synonyms: [
      'categoria', 'categoría', 'categoria de gasto', 'categoría de gasto', 'tipo de gasto',
      'clase de gasto', 'rubro', 'category',
    ],
    examples: ['Servicios públicos', NO_CATEGORY_LABEL],
    description: `Nombre de una categoría de gastos activa; vacío o «${NO_CATEGORY_LABEL}» la deja sin categoría.`,
  },
  {
    key: 'description',
    label: 'Descripción',
    type: 'string',
    required: false,
    max_length: MAX_DESCRIPTION,
    synonyms: ['descripcion', 'descripción', 'concepto', 'detalle', 'gasto', 'gastos', 'description'],
    examples: ['Factura de energía de noviembre'],
    description: 'Concepto del gasto.',
  },
  {
    key: 'notes',
    label: 'Notas',
    type: 'text',
    required: false,
    synonyms: ['notas', 'nota', 'observaciones', 'observacion', 'observación', 'comentarios', 'notes'],
    examples: ['Pagado en efectivo por la administradora'],
    description: 'Notas internas del gasto.',
  },
  {
    key: 'quantity',
    label: 'Cantidad',
    type: 'number',
    required: false,
    synonyms: ['cantidad', 'cant', 'unidades', 'qty', 'quantity'],
    examples: ['2'],
    description: 'Cantidad de la línea (recibo) o de la fila; vacía cuenta como 1.',
  },
  {
    key: 'unit_price',
    label: 'Precio unitario',
    type: 'money',
    required: false,
    synonyms: ['precio unitario', 'valor unitario', 'precio unit', 'vr unitario', 'unit price', 'unit_price'],
    examples: ['15000'],
    description: 'Precio de una unidad de la línea (recibo) o de la fila.',
  },
  {
    key: 'items',
    label: 'Líneas',
    type: 'text',
    required: false,
    synonyms: ['lineas', 'líneas', 'items', 'ítems', 'detalle de lineas', 'detalle de líneas', 'lineas del recibo'],
    examples: ['[{"description":"Resma carta","quantity":2,"unit_price":15000,"amount":30000}]'],
    description:
      'Líneas opcionales del gasto en una celda: lista JSON con descripción, cantidad, precio unitario y total de cada una.',
  },
];

/** Code of the notice of a row the opening balances already include. */
const INCLUDED_CODE = 'excluded_by_decision';

/** Expense categories are not an importable lookup: resolved by name here. */
const RELATIONS: readonly RelationSpec[] = [];

/** Copy keys of the undo outcomes, with the text the history screen shows (§4.4). */
export const EXPENSE_REVERT_MESSAGES = {
  'imports.revert.expenses.cancelled': 'Gasto cancelado',
  'imports.revert.expenses.approved': 'Ya se aprobó; anúlalo desde Gastos',
  'imports.revert.expenses.received_document': 'Ya está vinculado a un documento recibido; gestiónalo desde Gastos',
  'imports.revert.expenses.payment_registered': 'Ya se pagó; gestiónalo desde Gastos',
} as const;

export type ExpenseRevertMessageKey = keyof typeof EXPENSE_REVERT_MESSAGES;

// ─── Helpers ────────────────────────────────────────────────────────────────

const issue = (
  field: string | undefined,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ImportRowIssue => ({ ...(field ? { field } : {}), code, message, severity });

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out === '' ? null : out;
}

/**
 * A numeric cell: a number as is; a text through `parseNumberCell`, the
 * pipeline's money reader («$ 25.000», «1.234,56», «2.5») so the preview and
 * the writer never disagree. Hex, exponents and words are `invalid`.
 */
function number(value: unknown): number | null | 'invalid' {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 'invalid';
  const raw = String(value).trim();
  if (raw === '') return null;
  const parsed = parseNumberCell(raw);
  return parsed === null || !Number.isFinite(parsed) ? 'invalid' : parsed;
}

/**
 * At most two decimals. Compared on the rounded value, not on `n * 100`: the
 * float product of a large amount with cents (4.500.000.000,15) is off by
 * more than any fixed epsilon, and a fixed epsilon rejected it.
 */
const twoDecimals = (n: number): boolean => Math.round(n * 100) / 100 === n;
const cents = (n: number): number => Math.round(n * 100);

/** Accent- and case-insensitive key of a category name. */
function looseKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// «NA» is not here: it can be the name of a real category.
const NO_CATEGORY_KEYS = new Set(['sin categoria', 'ninguna', 'n/a', '-']);

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/;

/**
 * Date-only string (`YYYY-MM-DD`) of a cell, like the expense form sends it;
 * `null` when it is not a real calendar date.
 */
function dateOnly(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  const raw = text(value);
  if (!raw) return null;
  const match = DATE_ONLY.exec(raw);
  if (!match) return null;
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (
    date.getUTCFullYear() !== Number(y) ||
    date.getUTCMonth() !== Number(m) - 1 ||
    date.getUTCDate() !== Number(d) ||
    Number(y) < 1900
  ) {
    return null;
  }
  return `${y}-${m}-${d}`;
}

const toId = (value: unknown): number => Number(value);

function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const withJson = value as { toJSON?: () => unknown };
    if (typeof withJson.toJSON === 'function') return withJson.toJSON();
  }
  return value;
}

/** Business error of a writer (its 400/404/409), not a database failure. */
function writerErrorMessage(error: unknown): string | null {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'string') return response;
    const message = (response as { message?: unknown })?.message;
    if (Array.isArray(message)) return message.join('; ');
    if (typeof message === 'string') return message;
    return error.message;
  }
  return null;
}

/** First value of `source` under any of `keys`. */
function pick(source: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (key in source) return source[key];
  }
  return undefined;
}

const LINE_DESCRIPTION_KEYS = ['description', 'descripcion', 'descripción', 'concepto', 'detalle', 'name'];
const LINE_QUANTITY_KEYS = ['quantity', 'cantidad', 'qty', 'cant'];
const LINE_UNIT_PRICE_KEYS = ['unit_price', 'precio_unitario', 'precio unitario', 'valor_unitario', 'valor unitario', 'precio'];
const LINE_AMOUNT_KEYS = ['amount', 'total', 'valor', 'subtotal'];

/** What a row asks for, already checked. */
interface ParsedRow {
  expense_date: string;
  amount: number;
  /** Category name as written; `null` = «Sin categoría». */
  category: string | null;
  description: string | null;
  notes: string | null;
  items: ExpenseLineItemDto[];
}

/**
 * One line (description, quantity — 1 when empty —, unit price and/or
 * total). `label` names it in the messages («la línea 2», «esta línea»).
 */
function parseLine(
  line: Record<string, unknown>,
  index: number,
  label: string,
  field: string | undefined,
): { item: ExpenseLineItemDto } | { issue: ImportRowIssue } {
  const Label = label.charAt(0).toUpperCase() + label.slice(1);
  const fail = (message: string, at = field) => ({ issue: issue(at, 'invalid_line', message) });
  const description = text(pick(line, LINE_DESCRIPTION_KEYS));
  const quantityRaw = number(pick(line, LINE_QUANTITY_KEYS));
  const unitPriceRaw = number(pick(line, LINE_UNIT_PRICE_KEYS));
  const amountRaw = number(pick(line, LINE_AMOUNT_KEYS));
  if (!description) return fail(`${Label} no tiene descripción`, field ?? 'description');
  if (description.length > MAX_DESCRIPTION) {
    return fail(`La descripción de ${label} supera ${MAX_DESCRIPTION} caracteres`, field ?? 'description');
  }
  const quantity = quantityRaw === null ? 1 : quantityRaw;
  if (quantity === 'invalid' || quantity <= 0 || quantity > MAX_QUANTITY || !twoDecimals(quantity)) {
    return fail(`La cantidad de ${label} debe ser mayor que 0, con máximo dos decimales`, field ?? 'quantity');
  }
  const money = (v: number | null | 'invalid'): v is number | null =>
    v === null || (v !== 'invalid' && v >= 0 && v <= MAX_AMOUNT && twoDecimals(v));
  if (!money(unitPriceRaw) || !money(amountRaw) || (unitPriceRaw === null && amountRaw === null)) {
    return fail(
      `${Label} necesita un precio unitario o un total mayor o igual a 0, con máximo dos decimales`,
      field ?? 'amount',
    );
  }
  const amount = amountRaw ?? cents((unitPriceRaw as number) * quantity) / 100;
  const unitPrice = unitPriceRaw ?? cents(amount / quantity) / 100;
  if (amount > MAX_AMOUNT) return fail(`El total de ${label} supera el máximo permitido`, field ?? 'amount');
  return { item: { description, quantity, unit_price: unitPrice, amount, line_index: index } };
}

/** Optional lines of a list row: an array or its JSON text (a cell of a sheet). */
function parseLines(value: unknown): { items: ExpenseLineItemDto[]; issues: ImportRowIssue[] } {
  const issues: ImportRowIssue[] = [];
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
    return { items: [], issues };
  }
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      issues.push(issue('items', 'invalid', 'Las líneas deben venir como una lista (descripción, cantidad, precio unitario y total)'));
      return { items: [], issues };
    }
  }
  if (!Array.isArray(list)) {
    issues.push(issue('items', 'invalid', 'Las líneas deben venir como una lista (descripción, cantidad, precio unitario y total)'));
    return { items: [], issues };
  }
  if (list.length > MAX_EXPENSE_LINES) {
    issues.push(issue('items', 'too_many_lines', `Un gasto admite hasta ${MAX_EXPENSE_LINES} líneas`));
    return { items: [], issues };
  }
  const items: ExpenseLineItemDto[] = [];
  list.forEach((entry, index) => {
    const n = index + 1;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      issues.push(issue('items', 'invalid_line', `La línea ${n} no es válida`));
      return;
    }
    const line = parseLine(entry as Record<string, unknown>, index, `la línea ${n}`, 'items');
    if ('issue' in line) issues.push(line.issue);
    else items.push(line.item);
  });
  return { items, issues };
}

// ─── Document mode (receipt / expense invoice, D10) ─────────────────────────

/** Header fields this target reads from `import_tables.document_header`. */
export type ExpenseDocumentHeaderKey =
  | 'date'
  | 'total'
  | 'supplier'
  | 'nit'
  | 'invoice_number'
  | 'category'
  | 'description'
  | 'notes';

/** Header values as printed or assigned (texts; parsed by the fold). */
export type ExpenseDocumentHeader = Partial<Record<ExpenseDocumentHeaderKey, string>>;

/** Key of a header label: no accents, case, dots or symbols («N.I.T.» → «nit»). */
function headerKey(value: string): string {
  return looseKey(value.replace(/\./g, ''))
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Labels a reader may print for each field: the canonical keys of u4-01
 * (`DocumentHeaderKey`), what the generic reader of u4-02 transcribes and the
 * field keys of this target (its hint). Compared with {@link headerKey}.
 */
const HEADER_ALIASES: Record<ExpenseDocumentHeaderKey, readonly string[]> = {
  date: [
    'date', 'fecha', 'expense_date', 'fecha de emision', 'fecha emision', 'fecha de expedicion',
    'fecha expedicion', 'fecha factura', 'fecha de la factura', 'fecha del recibo', 'fecha recibo',
    'fecha de compra', 'fecha del gasto', 'fecha de pago',
  ],
  total: [
    'total', 'amount', 'total a pagar', 'valor total', 'total factura', 'total pagado', 'neto a pagar',
    'total del gasto', 'monto', 'importe', 'valor',
  ],
  supplier: ['supplier', 'proveedor', 'razon social', 'establecimiento', 'emisor', 'comercio', 'vendedor', 'tercero'],
  nit: ['nit', 'nit proveedor', 'nit del proveedor', 'nit emisor', 'rut'],
  invoice_number: [
    'invoice_number', 'invoice number', 'factura', 'factura n', 'factura no', 'numero de factura', 'no factura',
    'n factura', 'factura electronica de venta n', 'factura electronica n', 'recibo n', 'recibo no',
    'numero de recibo', 'numero',
  ],
  category: ['category', 'categoria', 'categoria de gasto', 'tipo de gasto', 'clase de gasto', 'rubro'],
  description: ['description', 'descripcion', 'concepto', 'detalle'],
  notes: ['notes', 'notas', 'nota', 'observaciones', 'observacion', 'comentarios'],
};

const HEADER_KEY_OF = new Map<string, ExpenseDocumentHeaderKey>();
for (const [field, aliases] of Object.entries(HEADER_ALIASES) as [ExpenseDocumentHeaderKey, readonly string[]][]) {
  for (const alias of aliases) {
    const key = headerKey(alias);
    if (!HEADER_KEY_OF.has(key)) HEADER_KEY_OF.set(key, field);
  }
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * `import_tables.document_header` → the values this target uses; `null`
 * without a header. Accepts the three stored shapes: the detected pairs
 * (`[{ key, value }]`, u4-01 and u4-02) and, after «Datos del documento»
 * (`PATCH …/header`, u2-04), `{ detected, assigned }`, where an assigned
 * `{ value }` or `{ header_key }` wins over the detected pair.
 */
export function readExpenseDocumentHeader(stored: unknown): ExpenseDocumentHeader | null {
  if (stored === null || stored === undefined) return null;
  const record = asRecord(stored);
  const detected = (
    Array.isArray(stored)
      ? stored
      : Array.isArray(record.detected)
        ? record.detected
        : Array.isArray(record.fields)
          ? record.fields
          : []
  ).map(asRecord);
  const header: ExpenseDocumentHeader = {};
  for (const pair of detected) {
    const label = text(pair.key);
    const value = text(pair.value);
    if (!label || !value) continue;
    const field = HEADER_KEY_OF.get(headerKey(label));
    if (field && header[field] === undefined) header[field] = value;
  }
  for (const [key, choice] of Object.entries(asRecord(record.assigned))) {
    const field = HEADER_KEY_OF.get(headerKey(key));
    if (!field) continue;
    const assigned = asRecord(choice);
    const value =
      typeof assigned.value === 'string'
        ? text(assigned.value)
        : typeof assigned.header_key === 'string'
          ? text(detected.find((pair) => pair.key === assigned.header_key)?.value)
          : null;
    if (value) header[field] = value;
  }
  return Object.keys(header).length > 0 ? header : null;
}

/** A column map entry that maps some column to `field`. */
function mapsField(columnMap: unknown, field: string): boolean {
  return Array.isArray(columnMap) && columnMap.some((entry) => asRecord(entry).field === field);
}

/** Header keys that name the expense date (its synonyms and label). */
const DATE_COLUMN_KEYS: ReadonlySet<string> = new Set(
  EXPENSE_IMPORT_FIELDS.filter((f) => f.key === 'expense_date').flatMap((f) => [f.label, ...f.synonyms].map(headerKey)),
);

/** An unmapped column whose header names a date (the rows carry their own). */
function hasUnmappedDateColumn(columnMap: unknown): boolean {
  return (
    Array.isArray(columnMap) &&
    columnMap.some((entry) => {
      const column = asRecord(entry);
      const header = text(column.header);
      return !column.field && header !== null && DATE_COLUMN_KEYS.has(headerKey(header));
    })
  );
}

/**
 * No column gives the rows their own date, mapped or still to map: the table
 * can only load as the lines of one document, whatever its header says so far.
 */
export function expenseTableMayBeDocument(table: { column_map?: unknown }): boolean {
  return !mapsField(table.column_map, 'expense_date') && !hasUnmappedDateColumn(table.column_map);
}

/**
 * Document mode (see the file header): a header with a date or a total and
 * no column mapped to the date nor left unmapped with a date header. A list
 * whose rows carry their own date (a PDF report with a «Fecha:» line on top)
 * stays one expense per row, and asks for its date column.
 */
export function expenseDocumentHeaderOf(table: {
  document_header: unknown;
  column_map: unknown;
}): ExpenseDocumentHeader | null {
  const header = readExpenseDocumentHeader(table.document_header);
  if (!header || (!header.date && !header.total)) return null;
  return expenseTableMayBeDocument(table) ? header : null;
}

/**
 * Required fields a document supplies (handler hook of the preview): in
 * document mode the date and the total come from «Datos del documento»
 * (or the total from the lines) and the fold enforces them on every line.
 */
export const EXPENSE_DOCUMENT_COVERED_FIELDS: readonly string[] = ['expense_date', 'amount'];

/** «Continuar» of a receipt whose header retention already erased (§4.4). */
export const EXPENSE_DOCUMENT_ERASED_MESSAGE =
  'Esta importación ya no se puede continuar: la fecha y el total de la factura se borraron a los 7 días de crearla. Haz una importación nueva solo con los gastos que faltan.';

/** Outcome of folding one document (header + lines) into one expense. */
export interface ExpenseDocumentFold {
  /** Row that carries the expense: the first line, by id. */
  head_row_id: number | null;
  /** Issues per line row (document-level errors go to every row). */
  issues: Map<number, ImportRowIssue[]>;
  /** Writer payload; `null` when the document cannot load. */
  dto: CreateExpenseDto | null;
}

/** Date of a document: ISO or day/month/year, like «Datos del documento» reads it. */
function documentDate(value: string | undefined): string | null {
  if (!value) return null;
  const parsed = parseDateCell(value.trim(), 'dmy', false);
  return parsed ? dateOnly(parsed) : null;
}

/**
 * Header + line rows (`action !== 'skip'`, ascending id) → one expense.
 * Pure: the category comes already resolved (`categoryId`, or `null` with
 * its warning in `categoryIssues`).
 */
export function foldExpenseDocument(
  header: ExpenseDocumentHeader,
  rows: readonly Pick<ImportStagingRow, 'id' | 'data' | 'action'>[],
  category: { id: number | null; issues: ImportRowIssue[] },
): ExpenseDocumentFold {
  const lineRows = rows.filter((row) => row.action !== 'skip');
  const issues = new Map<number, ImportRowIssue[]>(lineRows.map((row) => [row.id, []]));
  const headRowId = lineRows[0]?.id ?? null;
  const documentErrors: ImportRowIssue[] = [];
  const headWarnings: ImportRowIssue[] = [...category.issues];

  if (lineRows.length > MAX_DOCUMENT_LINES) {
    documentErrors.push(
      issue(undefined, 'too_many_lines', `Un recibo admite hasta ${MAX_DOCUMENT_LINES} líneas; divídelo o cárgalo como lista`),
    );
  }

  const items: ExpenseLineItemDto[] = [];
  lineRows.forEach((row, index) => {
    const data = row.data ?? {};
    const line = parseLine(
      { description: data.description, quantity: data.quantity, unit_price: data.unit_price, amount: data.amount },
      index,
      'esta línea',
      undefined,
    );
    if ('issue' in line) issues.get(row.id)!.push(line.issue);
    else items.push(line.item);
  });
  const linesOk = items.length === lineRows.length && lineRows.length > 0;
  const linesSum = items.reduce((sum, line) => sum + line.amount, 0);

  const expenseDate = documentDate(header.date);
  if (!header.date) {
    documentErrors.push(
      issue('expense_date', 'document_date_required', 'Falta la fecha del documento; asígnala en «Datos del documento»'),
    );
  } else if (!expenseDate) {
    documentErrors.push(
      issue('expense_date', 'document_date_invalid', `La fecha del documento «${header.date}» no es válida; corrígela en «Datos del documento»`),
    );
  }

  let total: number | null = null;
  if (header.total) {
    const parsed = number(header.total);
    if (parsed === null || parsed === 'invalid' || parsed <= 0 || parsed > MAX_AMOUNT || !twoDecimals(parsed)) {
      documentErrors.push(
        issue('amount', 'document_total_invalid', `El total del documento «${header.total}» no es un monto válido mayor que 0; corrígelo en «Datos del documento»`),
      );
    } else {
      total = parsed;
      if (linesOk && cents(linesSum) !== cents(parsed)) {
        headWarnings.push(
          issue('amount', 'lines_total_mismatch', 'La suma de las líneas no coincide con el total del documento; se carga el total del documento', 'warning'),
        );
      }
    }
  } else if (linesOk) {
    if (linesSum > 0 && linesSum <= MAX_AMOUNT) {
      total = cents(linesSum) / 100;
      headWarnings.push(
        issue('amount', 'document_total_from_lines', 'El documento no trae total; se carga la suma de las líneas', 'warning'),
      );
    } else {
      documentErrors.push(
        issue('amount', 'document_total_required', 'Falta el total del documento; asígnalo en «Datos del documento»'),
      );
    }
  }

  for (const row of lineRows) issues.get(row.id)!.push(...documentErrors);
  // One bad line keeps the whole document out: the other lines say why.
  if (!linesOk && lineRows.length > 0) {
    for (const row of lineRows) {
      const own = issues.get(row.id)!;
      if (!own.some((i) => i.code === 'invalid_line')) {
        own.push(
          issue(undefined, 'document_lines_invalid', 'Otra línea del documento tiene errores; corrígela o exclúyela para cargarlo'),
        );
      }
    }
  }
  if (headRowId !== null) issues.get(headRowId)!.push(...headWarnings);
  // Revisar must not count N expenses: the other lines say they fold.
  for (const row of lineRows) {
    if (row.id === headRowId) continue;
    const own = issues.get(row.id)!;
    if (!own.some((i) => i.severity === 'error')) {
      own.push(
        issue(undefined, 'document_line', 'Se carga como línea del gasto del documento (lo lleva la primera línea)', 'warning'),
      );
    }
  }

  const loadable = linesOk && documentErrors.length === 0 && expenseDate !== null && total !== null;
  if (!loadable) return { head_row_id: headRowId, issues, dto: null };
  // Document mode is inferred from the header: the table says, before
  // «Cargar», that it becomes ONE expense and how to turn it into a list.
  issues.get(headRowId!)!.push(
    issue(
      undefined,
      'document_folded',
      `Toda la tabla se carga como 1 gasto de ${lineRows.length} ${lineRows.length === 1 ? 'línea' : 'líneas'} con la fecha y el total del documento; si cada fila es un gasto, asigna la columna de fecha`,
      'warning',
    ),
  );

  const firstLine = items[0]?.description ?? null;
  const description = (header.description ?? header.supplier ?? firstLine)?.slice(0, MAX_DESCRIPTION) ?? null;
  const notes = [
    header.notes,
    header.supplier && header.description ? `Proveedor: ${header.supplier}` : undefined,
    header.nit ? `NIT ${header.nit}` : undefined,
    header.invoice_number ? `Factura N.º ${header.invoice_number}` : undefined,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
  return {
    head_row_id: headRowId,
    issues,
    dto: {
      amount: total as number,
      expense_date: expenseDate as string,
      ...(category.id !== null ? { category_id: category.id } : {}),
      ...(description ? { description } : {}),
      ...(notes ? { notes } : {}),
      items,
    },
  };
}

/** Active expense categories of the organization, by loose name. */
type CategoryCatalog = Map<string, { id: number; name: string }[]>;

type Resolution =
  | { ok: true; parsed: ParsedRow; dto: CreateExpenseDto; issues: ImportRowIssue[] }
  | { ok: false; issues: ImportRowIssue[] };

// ─── Adapter ────────────────────────────────────────────────────────────────

export class ExpensesImportTarget implements ImportTargetHandler {
  private readonly logger = new Logger(ExpensesImportTarget.name);

  readonly key = 'expenses' as const;
  readonly movements: readonly MovementKind[] = ['create'];
  readonly fields = EXPENSE_IMPORT_FIELDS;
  readonly relations = RELATIONS;
  /** The opening balances go first: the load compares each expense with their cut-off (u5-41). */
  readonly dependsOn = ['opening_balances'] as const;
  /** Every row is a new expense: there is no natural key to match. */
  readonly matchKeys = [] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.expenses.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.expenses.revert as readonly string[];
  readonly atomicity = 'page' as const;
  /** The writer takes `ctx.tx` (§5.3.3). */
  readonly undo = 'exact' as const;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly writer: ExpensesService,
    private readonly flow: ExpenseFlowService,
    private readonly opening: ExpensesOpeningDeps,
  ) {}

  /** D13 / SP30: born `pending` and without entry, so not high impact. */
  impact(): 'low' {
    return 'low';
  }

  /** A receipt (document mode) takes its date and total from its header. */
  headerCoveredFields(table: { document_header: unknown; column_map: unknown }): readonly string[] {
    return expenseDocumentHeaderOf(table) ? EXPENSE_DOCUMENT_COVERED_FIELDS : [];
  }

  /**
   * A confirmed table without a date column can only be a receipt: a list
   * without it never passes «Cargar». So, with no header left, it was erased.
   */
  documentHeaderErased(table: { document_header: unknown; column_map: unknown }): string | null {
    const erased = table.document_header == null && !mapsField(table.column_map, 'expense_date');
    return erased ? EXPENSE_DOCUMENT_ERASED_MESSAGE : null;
  }

  // ── Parsing and catalog ────────────────────────────────────────────────────

  private parse(data: Record<string, unknown>): { parsed?: ParsedRow; issues: ImportRowIssue[] } {
    const issues: ImportRowIssue[] = [];
    // ISO, or day/month/year as a person types it in Revisar or «Escribir a
    // mano» (`raw.edits` keeps the text; only file columns are normalized).
    const expenseDate =
      dateOnly(data.expense_date) ??
      (typeof data.expense_date === 'string' ? documentDate(data.expense_date) : null);
    if (!text(data.expense_date) && !(data.expense_date instanceof Date)) {
      issues.push(issue('expense_date', 'required', 'La fecha es obligatoria'));
    } else if (!expenseDate) {
      issues.push(issue('expense_date', 'invalid', 'La fecha no es válida; usa aaaa-mm-dd o dd/mm/aaaa'));
    }
    const amount = number(data.amount);
    if (amount === null) {
      issues.push(issue('amount', 'required', 'El total es obligatorio'));
    } else if (amount === 'invalid' || amount <= 0 || amount > MAX_AMOUNT || !twoDecimals(amount)) {
      issues.push(issue('amount', 'invalid', 'El total debe ser un monto mayor que 0, con máximo dos decimales'));
    }
    const rawCategory = text(data.category);
    const category = rawCategory && !NO_CATEGORY_KEYS.has(looseKey(rawCategory)) ? rawCategory : null;
    const description = text(data.description);
    if (description && description.length > MAX_DESCRIPTION) {
      issues.push(issue('description', 'too_long', `La descripción admite hasta ${MAX_DESCRIPTION} caracteres`));
    }
    const notes = text(data.notes);
    const lines = parseLines(data.items);
    issues.push(...lines.issues);
    // No JSON lines but a quantity or a unit price: the row is its own line.
    if (lines.items.length === 0 && lines.issues.length === 0 && (text(data.quantity) || text(data.unit_price))) {
      const line = parseLine(
        {
          description: description ?? 'Gasto',
          quantity: data.quantity,
          unit_price: data.unit_price,
          ...(text(data.unit_price) ? {} : { amount: data.amount }),
        },
        0,
        'la línea de la fila',
        undefined,
      );
      if ('issue' in line) {
        lines.issues.push(line.issue);
        issues.push(line.issue);
      } else {
        lines.items.push(line.item);
      }
    }
    if (
      typeof amount === 'number' &&
      lines.items.length > 0 &&
      lines.issues.length === 0 &&
      cents(lines.items.reduce((sum, line) => sum + line.amount, 0)) !== cents(amount)
    ) {
      issues.push(
        issue('items', 'lines_total_mismatch', 'La suma de las líneas no coincide con el total; se carga el total de la fila', 'warning'),
      );
    }
    if (issues.some((i) => i.severity === 'error')) return { issues };
    return {
      parsed: {
        expense_date: expenseDate as string,
        amount: amount as number,
        category,
        description,
        notes,
        items: lines.items,
      },
      issues,
    };
  }

  private async loadCategories(db: Prisma.TransactionClient, organizationId: number): Promise<CategoryCatalog> {
    const found = await db.expense_categories.findMany({
      where: { organization_id: organizationId, is_active: true },
      select: { id: true, name: true },
      orderBy: { id: 'asc' },
    });
    const catalog: CategoryCatalog = new Map();
    for (const category of found) {
      const key = looseKey(category.name);
      catalog.set(key, [...(catalog.get(key) ?? []), { id: category.id, name: category.name }]);
    }
    return catalog;
  }

  /**
   * Row → writer payload. An unknown category does not stop the row: the
   * expense loads «Sin categoría» with a warning (it is born `pending`, so
   * whoever approves it can still categorize it).
   */
  private resolve(row: ImportStagingRow, catalog: CategoryCatalog): Resolution {
    const { parsed, issues } = this.parse(row.data);
    if (!parsed) return { ok: false, issues };
    const category = this.resolveCategory(parsed.category, catalog);
    issues.push(...category.issues);
    const dto: CreateExpenseDto = {
      amount: parsed.amount,
      expense_date: parsed.expense_date,
      ...(category.id !== null ? { category_id: category.id } : {}),
      ...(parsed.description ? { description: parsed.description } : {}),
      ...(parsed.notes ? { notes: parsed.notes } : {}),
      ...(parsed.items.length > 0 ? { items: parsed.items } : {}),
    };
    return { ok: true, parsed, dto, issues };
  }

  /**
   * Category name → id. Empty or «Sin categoría» → none. Unknown or
   * ambiguous (two active categories with the same name once accents and
   * case are ignored) → none, with a warning: the expense is born `pending`
   * and whoever approves it can still categorize it.
   */
  private resolveCategory(
    name: string | null,
    catalog: CategoryCatalog,
  ): { id: number | null; issues: ImportRowIssue[] } {
    if (!name || NO_CATEGORY_KEYS.has(looseKey(name))) return { id: null, issues: [] };
    const matches = catalog.get(looseKey(name)) ?? [];
    if (matches.length === 1) return { id: matches[0].id, issues: [] };
    const message =
      matches.length === 0
        ? `La categoría «${name}» no existe en Gastos; el gasto se carga «${NO_CATEGORY_LABEL}»`
        : `Hay ${matches.length} categorías de Gastos llamadas «${name}»; el gasto se carga «${NO_CATEGORY_LABEL}»`;
    return {
      id: null,
      issues: [issue('category', matches.length === 0 ? 'category_not_found' : 'category_ambiguous', message, 'warning')],
    };
  }

  /**
   * Document mode of a staging table (see the file header); `null` for a
   * list. Store (and run, when known) explicit: `db` may be unscoped.
   */
  private async documentOf(
    db: Prisma.TransactionClient,
    tableId: string,
    storeId: number,
    runId?: number,
  ): Promise<ExpenseDocumentHeader | null> {
    if (!/^\d+$/.test(tableId)) return null;
    const table = await db.import_tables.findFirst({
      where: { id: BigInt(tableId), store_id: storeId, ...(runId !== undefined ? { run_id: runId } : {}) },
      select: { document_header: true, column_map: true },
    });
    return table ? expenseDocumentHeaderOf(table) : null;
  }

  /**
   * Line rows (not excluded, not `skip`) of a document table, ascending id.
   * At most `MAX_DOCUMENT_LINES + 1`: one more already means «too many lines».
   */
  private async documentRows(
    db: Prisma.TransactionClient,
    tableId: string,
    storeId: number,
    runId: number | undefined,
  ): Promise<ImportStagingRow[]> {
    const found = await db.import_staging_rows.findMany({
      where: {
        table_id: BigInt(tableId),
        store_id: storeId,
        excluded: false,
        // Rows kept out by the person are not lines: never counted nor folded.
        // The ones her answer left out are: with another answer they load.
        OR: [{ action: { not: 'skip' } }, { errors: { array_contains: [{ code: INCLUDED_CODE }] } }],
        ...(runId !== undefined ? { run_id: runId } : {}),
      },
      orderBy: { id: 'asc' },
      take: MAX_DOCUMENT_LINES + 1,
      select: { id: true, table_id: true, row_ref: true, row_number: true, data: true, action: true, status: true },
    });
    return found.map((row) => ({
      id: Number(row.id),
      table_id: String(row.table_id),
      row_ref: row.row_ref,
      row_number: row.row_number,
      data: asRecord(row.data),
      // A `skip` here is the one of the answer.
      action: row.action === 'skip' ? 'create' : (row.action as ImportStagingRow['action']),
      status: row.status as ImportStagingRow['status'],
      issues: [],
    }));
  }

  /** Rows `skip` because of the answer about the opening balances: the answer of now decides them again. */
  private async reconsidered(db: Prisma.TransactionClient, rows: ImportStagingRow[], storeId: number): Promise<ImportStagingRow[]> {
    const skipped = rows.filter((row) => row.action === 'skip').map((row) => BigInt(row.id));
    if (skipped.length === 0) return rows;
    const found = await db.import_staging_rows.findMany({
      where: { id: { in: skipped }, store_id: storeId, errors: { array_contains: [{ code: INCLUDED_CODE }] } },
      select: { id: true },
    });
    const own = new Set(found.map((row) => Number(row.id)));
    return rows.map((row) => (own.has(row.id) ? { ...row, action: 'create' as const } : row));
  }

  /**
   * «¿Tus saldos iniciales ya incluyen estos gastos?» (u5-41): one card for the
   * whole import, over the expenses of all its sheets that load and are dated
   * up to the cut-off. `null` = there is nothing to ask.
   */
  async openingCard(tenant: { store_id: number; organization_id: number }, run_id: number): Promise<OpeningExpensesCard | null> {
    const db = this.prisma.withoutScope() as unknown as Prisma.TransactionClient;
    const sheets = (
      await db.import_tables.findMany({
        where: {
          run_id,
          store_id: tenant.store_id,
          target_key: this.key,
          status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES, 'applied'] },
        },
        select: { id: true, document_header: true, column_map: true, decided_by: true },
        orderBy: { id: 'asc' },
      })
    ).filter((sheet) => asRecord(sheet.decided_by).replaced_by == null);
    if (sheets.length === 0) return null;
    const cutoff = await openingCutoffOf(db, this.prisma, this.opening, tenant, run_id);
    if (!cutoff) return null;
    let count = 0;
    let amount = new Prisma.Decimal(0);
    const add = (expense: { expense_date: string; amount: number } | null | undefined): void => {
      if (!expense || expense.expense_date > cutoff) return;
      count += 1;
      amount = amount.plus(expense.amount);
    };
    for (const sheet of sheets) {
      const header = expenseDocumentHeaderOf(sheet);
      if (header) {
        const rows = await this.documentRows(db, String(sheet.id), tenant.store_id, run_id);
        add(foldExpenseDocument(header, rows, { id: null, issues: [] }).dto as { expense_date: string; amount: number } | null);
        continue;
      }
      for (let cursor = 0n; ; ) {
        const page = await db.import_staging_rows.findMany({
          where: {
            table_id: sheet.id,
            store_id: tenant.store_id,
            excluded: false,
            id: { gt: cursor },
            OR: [{ action: { not: 'skip' } }, { errors: { array_contains: [{ code: INCLUDED_CODE }] } }],
          },
          orderBy: { id: 'asc' },
          take: IMPORT_LIMITS.validatePageSize,
          select: { id: true, data: true },
        });
        for (const row of page) add(this.parse(asRecord(row.data)).parsed);
        if (page.length < IMPORT_LIMITS.validatePageSize) break;
        cursor = page[page.length - 1].id;
      }
    }
    return count === 0 ? null : openingExpensesCard(cutoff, count, amount);
  }

  /** Category of a document: the header's, else the first line that names one. */
  private documentCategory(
    header: ExpenseDocumentHeader,
    rows: readonly ImportStagingRow[],
    catalog: CategoryCatalog,
  ): { id: number | null; issues: ImportRowIssue[] } {
    const fromRows = rows.map((row) => text(row.data?.category)).find((name): name is string => Boolean(name));
    return this.resolveCategory(header.category ?? fromRows ?? null, catalog);
  }

  /** Request context of the run (API or the worker's `runIsolated`). */
  private requestTenant(): { store_id: number; organization_id: number } {
    const storeId = contextStoreId();
    const organizationId = RequestContextService.asyncLocalStorage.getStore()?.organization_id;
    if (storeId === null || typeof organizationId !== 'number' || organizationId <= 0) {
      throw new Error('expenses import target needs a store and an organization in the request context');
    }
    return { store_id: storeId, organization_id: organizationId };
  }

  async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const tenant = this.requestTenant();
    const live = stagingRows.filter((row) => row.status !== 'excluded');
    if (live.length === 0) return [];
    const db = this.prisma.withoutScope() as unknown as Prisma.TransactionClient;
    const subset = await this.reconsidered(db, live, tenant.store_id);
    const included = this.includedUntil(scope.decisions?.opening_includes_expenses);
    const catalog = await this.loadCategories(db, tenant.organization_id);
    const header = await this.documentOf(db, scope.table_id, tenant.store_id, scope.run_id);
    if (header) return this.validateDocument(db, header, subset, scope, tenant.store_id, catalog, included);
    return subset.map((row): ImportRowValidation => {
      if (row.action === 'skip') {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: null, issues: [] };
      }
      const resolution = this.resolve(row, catalog);
      if (resolution.ok && included && resolution.parsed.expense_date <= included) return this.leftOut(row.id, included);
      const hasError = resolution.issues.some((i) => i.severity === 'error');
      const hasWarning = resolution.issues.some((i) => i.severity === 'warning');
      return {
        row_id: row.id,
        status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
        action: hasError ? 'error' : 'create',
        existing_id: null,
        issues: resolution.issues,
      };
    });
  }

  /** Cut-off up to which the person said her balances already include the expenses. */
  private includedUntil(answer: string | undefined): string | null {
    const given = readOpeningExpensesAnswer(answer);
    return given?.answer === 'included' ? given.cutoff : null;
  }

  private leftOut(row_id: number, cutoff: string): ImportRowValidation {
    return {
      row_id,
      status: 'warning',
      action: 'skip',
      existing_id: null,
      issues: [issue(undefined, INCLUDED_CODE, openingExpenseIncludedText(cutoff), 'warning')],
    };
  }

  /**
   * A document is validated whole: every line row of the table (the edited
   * ones as they come, the siblings as stored) is returned, so a change in
   * one line refreshes the total check and the errors of the others.
   */
  private async validateDocument(
    db: Prisma.TransactionClient,
    header: ExpenseDocumentHeader,
    subset: ImportStagingRow[],
    scope: ImportValidateScope,
    storeId: number,
    catalog: CategoryCatalog,
    included: string | null,
  ): Promise<ImportRowValidation[]> {
    const edited = new Map(subset.map((row) => [row.id, row]));
    const stored = await this.documentRows(db, scope.table_id, storeId, scope.run_id);
    const rows = [...stored.map((row) => edited.get(row.id) ?? row), ...subset.filter((row) => !stored.some((s) => s.id === row.id))]
      .sort((a, b) => a.id - b.id);
    const fold = foldExpenseDocument(header, rows, this.documentCategory(header, rows, catalog));
    return rows.map((row): ImportRowValidation => {
      if (row.action === 'skip') {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: null, issues: [] };
      }
      if (included && fold.dto && fold.dto.expense_date <= included) return this.leftOut(row.id, included);
      const issues = fold.issues.get(row.id) ?? [];
      const hasError = issues.some((i) => i.severity === 'error');
      const hasWarning = issues.some((i) => i.severity === 'warning');
      return {
        row_id: row.id,
        status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
        action: hasError ? 'error' : 'create',
        existing_id: null,
        issues,
      };
    });
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * Writes one page through the shared writer inside `ctx.tx`. Each row runs
   * under its own savepoint, so a rejected row leaves the page transaction
   * usable. Rows are re-resolved against the categories visible in `ctx.tx`
   * (one deactivated since the preview loads «Sin categoría»).
   */
  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx & Partial<Pick<ImportApplyPageCtx, 'options'>>): Promise<ApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    // The writer reads the store from the request context: it must be the
    // run's (the worker's `runIsolated(snapshot)`), never another one.
    const tenant = this.requestTenant();
    if (tenant.store_id !== snapshot.store_id || tenant.organization_id !== snapshot.organization_id) {
      throw new Error(
        `expenses import: request context store ${tenant.store_id} is not the run store ${snapshot.store_id}`,
      );
    }
    const catalog = await this.loadCategories(tx, snapshot.organization_id);
    const results: ApplyRowResult[] = [];
    // The balances may be others since the review, also the ones of this run
    // (they went first): an old answer neither loads an expense nor drops it.
    const cutoff = await openingCutoffOf(tx, this.prisma, this.opening, tenant, null);
    const answer = readOpeningExpensesAnswer(ctx.options?.decisions.opening_includes_expenses);
    /** Up to the cut-off of today without an answer about it. */
    const unasked = (expense_date: string): boolean => cutoff !== null && expense_date <= cutoff && answer?.cutoff !== cutoff;
    let savepoints = 0;
    /** Writes one expense under its own savepoint; a business refusal → message. */
    const writeOne = async (dto: CreateExpenseDto): Promise<{ id: number } | { message: string }> => {
      // Own name per expense, prefixed with the handler key: never shadows a
      // savepoint the runner opened around the page.
      savepoints += 1;
      const savepoint = `import_expenses_row_${savepoints}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
      try {
        const created = await this.writer.create(dto, { tx });
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
        return { id: toId(created.id) };
      } catch (error) {
        try {
          await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        } catch (rollbackError) {
          // The transaction is gone: the writer's error is the one to report.
          this.logger.error(
            `expenses import: rollback to ${savepoint} failed: ${(rollbackError as Error)?.message ?? rollbackError}`,
          );
          throw error;
        }
        const message = writerErrorMessage(error);
        if (message === null) throw error;
        return { message };
      }
    };
    /** Document outcome per table of the page (see {@link applyDocument}). */
    const documents = new Map<string, Map<number, ApplyRowResult> | null>();

    for (const row of stagingRows) {
      const rowId = BigInt(row.id);
      const fail = (code: string, message: string, field?: string): void => {
        results.push({ row_id: rowId, status: 'error', error: { code, message, ...(field ? { field } : {}) } });
      };
      const included = row.action === 'skip' && (row.issues ?? []).some((i) => i.code === INCLUDED_CODE);
      if (included && row.status !== 'excluded' && (answer?.answer !== 'included' || answer.cutoff !== cutoff)) {
        fail('opening_changed', OPENING_EXPENSES_CHANGED);
        continue;
      }
      if (row.action === 'skip' || row.status === 'excluded') {
        results.push({ row_id: rowId, status: 'skipped' });
        continue;
      }
      if (row.action === 'error' || row.status === 'error') {
        const first = (row.issues ?? []).find((i) => i.severity === 'error');
        fail(first?.code ?? 'invalid_row', first?.message ?? 'La fila tiene errores; corrígela en Revisar', first?.field);
        continue;
      }
      if (!documents.has(row.table_id)) {
        const header = await this.documentOf(tx, row.table_id, snapshot.store_id, snapshot.run_id);
        documents.set(
          row.table_id,
          header ? await this.applyDocument(header, row.table_id, stagingRows, ctx, catalog, writeOne, unasked) : null,
        );
      }
      const document = documents.get(row.table_id);
      if (document) {
        // A line of the document: its outcome was decided with the whole document.
        results.push(document.get(row.id) ?? { row_id: rowId, status: 'skipped' });
        continue;
      }
      const resolution = this.resolve(row, catalog);
      if (!resolution.ok) {
        const first = resolution.issues.find((i) => i.severity === 'error');
        fail(first?.code ?? 'invalid_row', first?.message ?? 'Fila inválida', first?.field);
        continue;
      }
      if (unasked(resolution.parsed.expense_date)) {
        fail('opening_changed', OPENING_EXPENSES_CHANGED);
        continue;
      }
      const written = await writeOne(resolution.dto);
      if ('id' in written) results.push({ row_id: rowId, status: 'created', entity_id: written.id });
      else fail('writer_rejected', written.message);
    }
    return results;
  }

  /**
   * One document (header + every loadable line of its table, read in
   * `ctx.tx`) → ONE expense. The first line carries it (`created`), the
   * other lines of the page are folded into it (`skipped`). If any line of
   * the table is still in error, or the fold or the writer refuses, every
   * line of the page fails with the same message and nothing is written.
   * A document has at most `MAX_DOCUMENT_LINES` lines (one apply page); if
   * another table pushed its first line into the previous page, the lines
   * here fold only when that page wrote the expense (its run item exists),
   * and fail otherwise.
   */
  private async applyDocument(
    header: ExpenseDocumentHeader,
    tableId: string,
    pageRows: ImportStagingRow[],
    ctx: ApplyCtx,
    catalog: CategoryCatalog,
    writeOne: (dto: CreateExpenseDto) => Promise<{ id: number } | { message: string }>,
    unasked: (expense_date: string) => boolean,
  ): Promise<Map<number, ApplyRowResult>> {
    const { tx, snapshot } = ctx;
    const mine = pageRows.filter((row) => row.table_id === tableId && row.action !== 'skip' && row.status !== 'excluded');
    const out = new Map<number, ApplyRowResult>();
    const failAll = (code: string, message: string, field?: string): Map<number, ApplyRowResult> => {
      for (const row of mine) {
        out.set(row.id, { row_id: BigInt(row.id), status: 'error', error: { code, message, ...(field ? { field } : {}) } });
      }
      return out;
    };
    const all = await this.documentRows(tx, tableId, snapshot.store_id, snapshot.run_id);
    if (all.some((row) => row.status === 'error' && row.action !== 'skip')) {
      return failAll('document_lines_invalid', 'El documento tiene líneas con errores; corrígelas o exclúyelas en Revisar');
    }
    // Fail closed on money: a line that was never validated (`pending`) is
    // neither an error nor a line; loading without it would drop it silently.
    if (all.some((row) => row.status !== 'valid' && row.status !== 'warning')) {
      return failAll('document_lines_unvalidated', 'El documento tiene líneas sin validar; vuelve a validar la tabla en Revisar');
    }
    const loadable = all;
    const fold = foldExpenseDocument(header, loadable, this.documentCategory(header, loadable, catalog));
    if (!fold.dto || fold.head_row_id === null) {
      const first = [...fold.issues.values()].flat().find((i) => i.severity === 'error');
      return failAll(first?.code ?? 'document_invalid', first?.message ?? 'El documento no se puede cargar', first?.field);
    }
    if (!mine.some((row) => row.id === fold.head_row_id)) {
      // The head line was in an earlier page (another table filled the start
      // of the page). Never write twice: these lines are folded (`skipped`)
      // only if that page wrote the expense; otherwise the document was not
      // loaded and they say so (`error`), never «omitted».
      const head = all.find((row) => row.id === fold.head_row_id);
      const loaded = head
        ? await tx.import_run_items.findFirst({
            where: {
              run_id: snapshot.run_id,
              store_id: snapshot.store_id,
              table_id: BigInt(tableId),
              row_ref: head.row_ref,
              entity: this.key,
            },
            select: { entity_id: true },
          })
        : null;
      if (!loaded) {
        return failAll('document_head_not_loaded', 'La primera línea del documento no se cargó; el gasto no se escribió');
      }
      const { entity_id } = loaded;
      for (const row of mine) out.set(row.id, { row_id: BigInt(row.id), status: 'skipped', ...(entity_id === null ? {} : { entity_id }) });
      return out;
    }
    if (unasked(fold.dto.expense_date)) return failAll('opening_changed', OPENING_EXPENSES_CHANGED);
    const written = await writeOne(fold.dto);
    if (!('id' in written)) return failAll('writer_rejected', written.message);
    for (const row of mine) {
      out.set(
        row.id,
        row.id === fold.head_row_id
          ? { row_id: BigInt(row.id), status: 'created', entity_id: written.id }
          : { row_id: BigInt(row.id), status: 'skipped', entity_id: written.id },
      );
    }
    return out;
  }

  /** Tracked columns of `ids` before the write (only creations here). */
  snapshotBefore(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  /** Same columns after the write (source of `after` and `after_hash`). */
  captureAfter(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  private async readTracked(ids: number[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const unique = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (unique.length === 0) return {};
    const found = await ctx.tx.expenses.findMany({
      where: { id: { in: unique }, store_id: ctx.snapshot.store_id },
      select: { id: true, amount: true, expense_date: true, category_id: true, description: true, state: true },
    });
    const out: Record<number, object> = {};
    for (const record of found) {
      const values: Record<string, unknown> = {};
      for (const column of EXPENSE_TRACKED_COLUMNS) values[column] = jsonSafe(record[column]);
      out[record.id] = values;
    }
    return out;
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  /**
   * §5.3.3 «Posterior» for expenses, plus the window and foreign items. Read
   * only, inside `ctx.tx`; database errors propagate (u3-01).
   */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(
    items: ImportRunItem[],
    ctx: RevertCtx,
  ): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[]; states: Map<number, string> }> {
    const states = new Map<number, string>();
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) {
      return { probe, states, blocks: items.map((item) => ({ item_id: item.id, reason: 'not_found' as const })) };
    }
    const probed = probe.probed(items).filter((item) => item.entity === this.key);
    const known = probed.filter((item) => item.action === 'created' && item.entity_id !== null);
    const unknown = probed
      .filter((item) => item.action !== 'created' || item.entity_id === null)
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const foreign = items
      .filter((item) => item.entity !== this.key)
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));

    // Store explicit: the item's transaction has no store scope.
    const rows = known.length
      ? await ctx.tx.expenses.findMany({
          where: { id: { in: known.map((item) => item.entity_id as number) }, store_id: probe.run.store_id },
          select: { id: true, state: true },
        })
      : [];
    for (const row of rows) states.set(row.id, String(row.state));
    // A rejected expense never reached the books: it is already undone, like
    // one cancelled by someone else (the probe of u3-01 reports that one).
    const rejected: LaterActivity[] = known
      .filter((item) => states.get(item.entity_id as number) === 'rejected')
      .map((item) => ({
        item_id: item.id,
        reason: 'already_reverted' as const,
        ref: { ref_table: 'expenses', ref_id: item.entity_id as number },
      }));

    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      foreign,
      unknown,
      probe.windowExpired(items),
      rejected,
      await probe.expenses(known),
    );
    return { probe, blocks, states };
  }

  /**
   * One item at a time inside `ctx.tx` (the item's Serializable
   * transaction): the blocks are decided again first, without writing; only
   * a free (`pending`) expense is cancelled, through the shared writer with
   * `{ tx }`, which emits no accounting event.
   */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks, states } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((b) => [b.item_id, b]));
    const outcomes: RevertOutcome[] = [];
    for (const item of items) {
      if (item.revert_status === 'reverted' || item.revert_status === 'not_applicable') {
        outcomes.push({
          item_id: item.id,
          status: item.revert_status,
          ...(item.revert_status === 'reverted' ? { reason: 'already_reverted' as const } : {}),
        });
        continue;
      }
      const block = blocked.get(item.id);
      if (block || !probe) {
        outcomes.push(this.blockedOutcome(item, block?.reason ?? 'not_found', block?.ref, states));
        continue;
      }
      outcomes.push(await this.cancelPending(item, probe.run, ctx));
    }
    return outcomes;
  }

  private blockedOutcome(
    item: ImportRunItem,
    reason: RevertBlockReason,
    ref: { ref_table: string; ref_id: number } | undefined,
    states: Map<number, string>,
  ): RevertOutcome {
    if (reason === 'not_found') {
      return { item_id: item.id, status: 'not_applicable', reason, message_key: 'imports.revert.blocked.not_found' };
    }
    if (reason === 'already_reverted') {
      return { item_id: item.id, status: 'reverted', reason, ...(ref ? { ref } : {}) };
    }
    let messageKey: string = `imports.revert.blocked.${reason}`;
    if (reason === 'used_downstream' && ref?.ref_table === 'received_document_links') {
      messageKey = 'imports.revert.expenses.received_document' satisfies ExpenseRevertMessageKey;
    } else if (reason === 'used_downstream' && states.get(item.entity_id as number) === 'approved') {
      messageKey = 'imports.revert.expenses.approved' satisfies ExpenseRevertMessageKey;
    } else if (reason === 'payment_registered') {
      messageKey = 'imports.revert.expenses.payment_registered' satisfies ExpenseRevertMessageKey;
    }
    return { item_id: item.id, status: 'blocked', reason, message_key: messageKey, ...(ref ? { ref } : {}) };
  }

  /**
   * §9.4 `created`: `pending → cancelled` through
   * `ExpenseFlowService.cancel(id, { tx })`. The writer reads the store from
   * the request context: it runs with the run's store, and a context of
   * another store fails the item without writing.
   */
  private async cancelPending(
    item: ImportRunItem,
    run: { store_id: number; organization_id: number },
    ctx: RevertCtx,
  ): Promise<RevertOutcome> {
    const contextStore = contextStoreId();
    if (contextStore !== null && contextStore !== run.store_id) {
      this.logger.warn(
        `undo of expense item ${item.id}: context store ${contextStore} is not the run store ${run.store_id}; left untouched`,
      );
      return { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    }
    const cancel = () => this.flow.cancel(item.entity_id as number, { tx: ctx.tx });
    try {
      if (contextStore === null) {
        await RequestContextService.runIsolated(
          {
            store_id: run.store_id,
            organization_id: run.organization_id,
            is_super_admin: false,
            is_owner: false,
          } as RequestContext,
          cancel,
        );
      } else {
        await cancel();
      }
    } catch (error) {
      // Decided free in this same transaction: a business refusal here is a
      // race the Serializable transaction did not stop; nothing was written.
      if (writerErrorMessage(error) === null) throw error;
      this.logger.warn(`undo of expense item ${item.id}: ${(error as Error).message}`);
      return { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    }
    return {
      item_id: item.id,
      status: 'reverted',
      message_key: 'imports.revert.expenses.cancelled' satisfies ExpenseRevertMessageKey,
    };
  }
}
