import { HttpException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  RequestContextService,
  type RequestContext,
} from '../../../../../common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { CheckBulkLineResult } from '../../../orders/purchase-orders/dto/check-bulk-lines.dto';
import type { CreatePurchaseOrderDto } from '../../../orders/purchase-orders/dto/create-purchase-order.dto';
import type { BulkLineLookupClient } from '../../../orders/purchase-orders/purchase-order-bulk-lines.util';
import type { PurchaseOrdersService } from '../../../orders/purchase-orders/purchase-orders.service';
import type { ImportApplyPageCtx } from '../../apply/import-apply.types';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  PreparedRunItem,
  RevertCtx,
  RowGroup,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  importCanLoad,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportDecisionOption,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { documentForms, documentKey, nameKey, sameDocument, type TypedDocument } from '../../match/import-existing.core';
import {
  candidatesOf,
  partiesWithDocument,
  readExistingProducts,
  readExistingSuppliers,
  type ExistingRawClient,
} from '../../match/import-existing.reader';
import { parseDateCell, parseNumberCell } from '../../normalize/value-parsers';
import type { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  isStagingTableReplaced,
  type ImportTargetCard,
} from '../../staging/staging.types';
import { computeImportAfterHash } from '../bulk-import-target.adapter';
import { matchDocumentLines, type DocumentLineInput } from '../document-lines/document-lines.import-target';
import { contextStoreId } from '../import-adapter.helpers';

/**
 * Purchase orders target of the universal importer (odd/tasks/importador-
 * universal.md §5.3.3 «Órdenes de compra», §7.1, SP3; unit u4-07): supplier
 * invoices (PDF or photos) → DRAFT purchase orders.
 *
 * - ONE document = ONE order. The readers (u4-01, u4-02) leave the printed
 *   header in `import_tables.document_header` and the lines as rows; the AI
 *   reader writes one table per page, so the tables of a file whose header
 *   does not name another invoice are pages of the same one; two invoices of
 *   one file are told apart only by what their headers print
 *   ({@link groupPurchaseDocuments}). The first row written carries the order
 *   (`created`); the others are folded into it (`skipped`).
 * - The supplier is matched by NIT and then by its exact name, the products
 *   by SKU or barcode (`check-lines`) and then by their exact name. What is
 *   not found goes to a card: `supplier` (choose one, or create it with the
 *   suppliers target) and `purchase_lines` (load the order without those
 *   lines). Products are never created: an invoice has no sale price.
 * - Writes with `PurchaseOrdersService.create(dto, { tx })` (C1, D18): always
 *   `draft`, without down payment or payment plan. It moves no stock and
 *   writes no journal entry: that happens on reception, by today's flow.
 * - Undo (D2): `PurchaseOrdersService.cancel(id, reason, { tx })` while it is
 *   still `draft` and unpaid; otherwise `used_downstream`.
 * - The invoice scanner (`invoice_ocr`) and its queues are not used.
 */

// ─── Catalog ────────────────────────────────────────────────────────────────

/** Columns of `purchase_orders` kept in `after` / `after_hash`. */
export const PURCHASE_ORDER_TRACKED_COLUMNS = [
  'order_number',
  'status',
  'supplier_id',
  'location_id',
  'supplier_invoice_number',
  'total_amount',
] as const;

/** Most lines of one invoice: the whole order is written in one page transaction. */
export const MAX_PURCHASE_LINES = 300;

const MAX_QUANTITY = 2_147_483_647; // quantity_ordered Int
const MAX_MONEY = 9_999_999_999.99;
const MAX_INVOICE_NUMBER = 50;
const MAX_CODE = 100;
/** Options of the supplier card (the ones that look like the invoice go first). */
const MAX_SUPPLIER_OPTIONS = 200;
const ORDER_NUMBER_TRIES = 5;

/** Values of the cards. */
export const PURCHASE_CREATE_SUPPLIER = 'create';
export const PURCHASE_EXCLUDE_LINES = 'exclude';

export const PURCHASE_ORDER_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'supplier',
    label: 'Proveedor',
    type: 'reference',
    // Printed in the header, not in a column: `validateRows` is who demands it.
    required: false,
    max_length: 255,
    synonyms: ['proveedor', 'razon social', 'razón social', 'nombre proveedor', 'nombre del proveedor', 'supplier', 'vendor'],
    examples: ['Distribuidora ABC S.A.S.'],
    description: 'Quien vende. En una factura sale de «Datos del documento».',
  },
  {
    key: 'nit',
    label: 'NIT del proveedor',
    type: 'document',
    required: false,
    max_length: 50,
    synonyms: ['nit', 'nit proveedor', 'nit del proveedor', 'tax id'],
    examples: ['900.123.456-7'],
  },
  {
    key: 'invoice_number',
    label: 'Factura N.º',
    type: 'string',
    required: false,
    max_length: MAX_INVOICE_NUMBER,
    synonyms: ['factura', 'numero de factura', 'número de factura', 'factura no', 'no factura', 'factura proveedor', 'invoice number'],
    examples: ['FE-10234'],
  },
  {
    key: 'invoice_date',
    label: 'Fecha de la factura',
    type: 'date',
    required: false,
    synonyms: ['fecha factura', 'fecha de factura', 'fecha de la factura', 'fecha de emision', 'fecha de emisión', 'invoice date'],
    examples: ['2026-12-01'],
  },
  {
    key: 'sku',
    label: 'SKU',
    type: 'string',
    required: false,
    max_length: MAX_CODE,
    synonyms: ['sku', 'codigo', 'código', 'cod', 'codigo producto', 'código producto', 'referencia', 'ref', 'item code', 'code'],
    examples: ['CAM-001'],
    description: 'Código del producto en tu catálogo.',
  },
  {
    key: 'barcode',
    label: 'Código de barras',
    type: 'string',
    required: false,
    max_length: MAX_CODE,
    synonyms: ['codigo de barras', 'código de barras', 'codigo barras', 'barras', 'ean', 'upc', 'barcode'],
  },
  {
    key: 'name',
    label: 'Producto',
    type: 'string',
    required: false,
    synonyms: ['producto', 'descripcion', 'descripción', 'detalle', 'articulo', 'artículo', 'nombre producto', 'item', 'product', 'name'],
    examples: ['Camisa azul M'],
  },
  {
    key: 'quantity',
    label: 'Cantidad',
    type: 'integer',
    required: true,
    synonyms: ['cantidad', 'cant', 'unidades', 'qty', 'quantity'],
    examples: ['12'],
    description: 'Unidades enteras de la línea.',
  },
  {
    key: 'unit_cost',
    label: 'Costo unitario',
    type: 'money',
    required: false,
    synonyms: ['costo', 'costo unitario', 'precio unitario', 'valor unitario', 'vr unitario', 'vlr unitario', 'precio compra', 'precio de compra', 'unit cost', 'unit price', 'cost'],
    examples: ['25000'],
    description: 'Precio de compra de una unidad; vacío se calcula con el total de la línea.',
  },
  {
    key: 'amount',
    label: 'Total de la línea',
    type: 'money',
    required: false,
    synonyms: ['total', 'valor total', 'total linea', 'total línea', 'subtotal', 'importe', 'valor', 'amount'],
    examples: ['300000'],
  },
  {
    key: 'tax_rate',
    label: 'IVA (%)',
    type: 'percent',
    required: false,
    synonyms: ['iva', '% iva', 'iva %', 'tarifa iva', 'porcentaje iva', 'impuesto', 'tax', 'tax rate'],
    examples: ['19'],
  },
];

/** Copy keys of the undo outcomes, with the text the history screen shows (§4.4). */
export const PURCHASE_ORDER_REVERT_MESSAGES = {
  'imports.revert.purchase_orders.cancelled': 'Orden de compra anulada',
  'imports.revert.purchase_orders.approved': 'Ya se aprobó; gestiónala desde Compras',
  'imports.revert.purchase_orders.received': 'Ya se recibió mercancía; gestiónala desde Compras',
  'imports.revert.purchase_orders.paid': 'Ya tiene un pago; gestiónala desde Compras',
} as const;

export type PurchaseOrderRevertMessageKey = keyof typeof PURCHASE_ORDER_REVERT_MESSAGES;

// ─── Values ─────────────────────────────────────────────────────────────────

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

/** Number of a cell, through the pipeline's reader («$ 25.000», «19 %»). */
function number(value: unknown): number | null | 'invalid' {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 'invalid';
  const raw = text(value)?.replace(/%$/, '').trim();
  if (!raw) return null;
  const parsed = parseNumberCell(raw);
  return parsed === null || !Number.isFinite(parsed) ? 'invalid' : parsed;
}

const round = (n: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * factor) / factor;
};

const money = (n: number): string => round(n, 2).toLocaleString('es-CO', { maximumFractionDigits: 2 });

/** `YYYY-MM-DD` of an ISO or day/month/year text; `null` when it is not a date. */
function dateOnly(value: string): string | null {
  return parseDateCell(value.trim(), 'dmy', false)?.slice(0, 10) ?? null;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const chosenOf = (value: unknown): string | null => text(asRecord(value).value);

/** Business refusal of a writer (its 400/404/409), not a database failure. */
function writerErrorMessage(error: unknown): string | null {
  if (!(error instanceof HttpException)) return null;
  const response = error.getResponse();
  if (typeof response === 'string') return response;
  const message = asRecord(response).message;
  if (Array.isArray(message)) return message.join('; ');
  return typeof message === 'string' ? message : error.message;
}

// ─── Printed header ─────────────────────────────────────────────────────────

export type PurchaseHeaderKey = 'supplier' | 'nit' | 'invoice_number' | 'date' | 'total';

/** A header value; `assigned` = the person wrote it in «Datos del documento». */
interface HeaderValue {
  value: string;
  assigned: boolean;
}

export type PurchaseHeader = Partial<Record<PurchaseHeaderKey, HeaderValue>>;

const headerKey = (value: string): string =>
  (nameKey(value.replace(/\./g, '')) ?? '')
    .replace(/_/g, ' ')
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Labels the readers print (canonical keys of u4-01, free text of u4-02). */
const HEADER_ALIASES: Record<PurchaseHeaderKey, readonly string[]> = {
  supplier: ['supplier', 'proveedor', 'razon social', 'emisor', 'vendedor', 'nombre del proveedor', 'nombre proveedor', 'establecimiento'],
  nit: ['nit', 'nit proveedor', 'nit del proveedor', 'nit emisor', 'nit del emisor', 'nit vendedor', 'rut'],
  invoice_number: [
    'invoice_number', 'factura', 'factura n', 'factura no', 'factura nº', 'factura n°', 'numero de factura', 'no factura', 'n factura',
    'factura de venta', 'factura de venta n', 'factura de venta no', 'factura electronica de venta', 'factura electronica de venta n',
    'factura electronica de venta no', 'factura electronica n', 'factura electronica no',
  ],
  date: [
    'date', 'invoice_date', 'fecha', 'fecha factura', 'fecha de factura', 'fecha de la factura', 'fecha de emision', 'fecha emision',
    'fecha de expedicion', 'fecha expedicion', 'fecha de generacion',
  ],
  total: ['total', 'total a pagar', 'valor total', 'total factura', 'total de la factura', 'neto a pagar', 'gran total'],
};

const HEADER_KEY_OF = new Map(
  (Object.entries(HEADER_ALIASES) as [PurchaseHeaderKey, readonly string[]][]).flatMap(([field, aliases]) =>
    aliases.map((alias) => [headerKey(alias), field] as const),
  ),
);

/**
 * `import_tables.document_header` → the values this target uses. Same three
 * stored shapes as the expenses target: the detected pairs, or `{ detected,
 * assigned }` after `PATCH …/header`, where the assigned value wins.
 */
export function readPurchaseHeader(stored: unknown): PurchaseHeader {
  const record = asRecord(stored);
  const detected = [stored, record.detected, record.fields].find(Array.isArray) as unknown[] | undefined;
  const pairs = (detected ?? []).map(asRecord);
  const header: PurchaseHeader = {};
  for (const pair of pairs) {
    const field = HEADER_KEY_OF.get(headerKey(text(pair.key) ?? ''));
    const value = text(pair.value);
    if (field && value && !header[field]) header[field] = { value, assigned: false };
  }
  for (const [key, choice] of Object.entries(asRecord(record.assigned))) {
    const field = HEADER_KEY_OF.get(headerKey(key));
    const assigned = asRecord(choice);
    const value =
      typeof assigned.header_key === 'string'
        ? text(pairs.find((pair) => pair.key === assigned.header_key)?.value)
        : text(assigned.value);
    if (field && value) header[field] = { value, assigned: true };
  }
  return header;
}

const nitOf = (value: string): TypedDocument => ({ number: value, type: 'NIT' });
const invoiceKey = (value: string): string => value.toUpperCase().replace(/[^0-9A-Z]/g, '');

/**
 * What two headers say of one value; `null` = one of them does not say it, or
 * the person corrected it in the first page and the next still has the misread one.
 */
function compared(
  first: HeaderValue | undefined,
  next: HeaderValue | undefined,
  same: (a: string, b: string) => boolean,
): 'same' | 'other' | null {
  if (!first || !next) return null;
  if (same(first.value, next.value)) return 'same';
  return first.assigned && !next.assigned ? null : 'other';
}

const sameNit = (a: string, b: string): boolean => sameDocument(nitOf(a), nitOf(b));

/** `next` is another page of the invoice of `first`, not another invoice. */
function samePurchase(first: PurchaseHeader, next: PurchaseHeader): boolean {
  const nit = compared(first.nit, next.nit, sameNit);
  // Two suppliers may use the same number: another NIT is always another invoice.
  if (nit === 'other') return false;
  if (first.invoice_number && next.invoice_number) {
    if (invoiceKey(first.invoice_number.value) !== invoiceKey(next.invoice_number.value)) return false;
    return nit === 'same' || compared(first.supplier, next.supplier, (a, b) => !differentNames(a, b)) !== 'other';
  }
  if (nit === 'same') return true;
  const name = compared(first.supplier, next.supplier, (a, b) => nameKey(a) === nameKey(b));
  return name ? name === 'same' : !next.invoice_number;
}

/** The same invoice twice in the run (its PDF and its photo): both print its number. */
function repeatedPurchase(a: PurchaseHeader, b: PurchaseHeader): boolean {
  return !!a.invoice_number && !!b.invoice_number && samePurchase(a, b) && samePurchase(b, a);
}

/** What the person wrote wins; the total is the one of the last page, the rest of the first. */
function mergeHeaders(headers: readonly PurchaseHeader[]): PurchaseHeader {
  const out: PurchaseHeader = {};
  for (const header of headers) {
    for (const [key, value] of Object.entries(header) as [PurchaseHeaderKey, HeaderValue][]) {
      const known = out[key];
      if (!known || (value.assigned && !known.assigned) || (key === 'total' && value.assigned === known.assigned)) {
        out[key] = value;
      }
    }
  }
  return out;
}

export interface PurchaseTable {
  id: string;
  table_key: string;
  header: PurchaseHeader;
}

/** Page and position of a table of the document readers (`…p2-t1`); sheets keep their id. */
function tableOrder(table: PurchaseTable): number[] {
  const match = /(?:^|-)p(\d+)(?:-t(\d+))?$/.exec(table.table_key);
  return [match ? Number(match[1]) : 0, match?.[2] ? Number(match[2]) : 0, Number(table.id)];
}

/** Tables of ONE file → invoices, in page order. A sheet without a printed header stands alone. */
export function groupPurchaseDocuments(tables: readonly PurchaseTable[]): PurchaseTable[][] {
  const ordered = [...tables].sort((a, b) => {
    const [x, y] = [tableOrder(a), tableOrder(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });
  const out: PurchaseTable[][] = [];
  for (const table of ordered) {
    const current = out[out.length - 1];
    const first = current && mergeHeaders(current.map((t) => t.header));
    const named = first && (first.supplier || first.nit || first.invoice_number);
    if (named && samePurchase(first, table.header)) current.push(table);
    else out.push([table]);
  }
  return out;
}

// ─── Lines ──────────────────────────────────────────────────────────────────

export interface PurchaseLine {
  sku: string | null;
  barcode: string | null;
  name: string | null;
  quantity: number;
  unit_cost: number;
  /** Percentage (19 = 19 %); `null` when the invoice does not say it. */
  tax_rate: number | null;
  issues: ImportRowIssue[];
}

/** Reads one line; the product comes later. A line with an error keeps zeros. */
export function readPurchaseLine(data: Record<string, unknown> | null | undefined): PurchaseLine {
  const row = data ?? {};
  const issues: ImportRowIssue[] = [];
  const [sku, barcode, name] = [text(row.sku), text(row.barcode), text(row.name)];
  if (!sku && !barcode && !name) {
    issues.push(issue('sku', 'product_required', 'Falta el SKU, el código de barras o el nombre del producto'));
  }
  for (const [field, code] of [['sku', sku], ['barcode', barcode]] as const) {
    if (code && code.length > MAX_CODE) issues.push(issue(field, 'too_long', `El código tiene más de ${MAX_CODE} caracteres`));
  }
  const quantity = number(row.quantity);
  const validQuantity =
    typeof quantity === 'number' && Number.isInteger(quantity) && quantity >= 1 && quantity <= MAX_QUANTITY;
  if (quantity === null) issues.push(issue('quantity', 'required', 'Falta la cantidad'));
  else if (!validQuantity) {
    issues.push(issue('quantity', 'invalid', 'La cantidad debe ser un número entero mayor que 0'));
  }
  const isMoney = (value: number | null | 'invalid'): value is number =>
    typeof value === 'number' && value >= 0 && value <= MAX_MONEY;
  const cost = number(row.unit_cost);
  const amount = number(row.amount);
  if (cost !== null && !isMoney(cost)) {
    issues.push(issue('unit_cost', 'invalid', 'El costo unitario debe ser un número mayor o igual a 0'));
  }
  if (amount !== null && !isMoney(amount)) {
    issues.push(issue('amount', 'invalid', 'El total de la línea debe ser un número mayor o igual a 0'));
  }
  if (cost === null && amount === null) {
    issues.push(issue('unit_cost', 'required', 'Falta el costo unitario o el total de la línea'));
  }
  let rate = number(row.tax_rate);
  // A percentage cell of a sheet arrives as a fraction (0,19).
  if (typeof rate === 'number' && rate > 0 && rate < 1) rate = round(rate * 100, 4);
  if (rate === 'invalid' || (rate !== null && (rate < 0 || rate > 100))) {
    issues.push(issue('tax_rate', 'invalid', 'El IVA debe ser un porcentaje entre 0 y 100'));
    rate = null;
  }
  const units = validQuantity ? (quantity as number) : 0;
  const unitCost = isMoney(cost) ? cost : isMoney(amount) && units > 0 ? round(amount / units, 4) : 0;
  if (rate !== null && ![0, 5, 19].includes(rate)) {
    issues.push(issue('tax_rate', 'tax_rate_unusual', `${rate} % no es una tarifa de IVA; revisa el impuesto en la orden`, 'warning'));
  }
  if (isMoney(cost) && isMoney(amount) && units > 0) {
    const net = cost * units;
    const matches = [net, net * (1 + (rate ?? 0) / 100)].some((expected) => Math.abs(expected - amount) <= 1);
    if (!matches) {
      issues.push(
        issue('amount', 'line_total_mismatch', `Cantidad por costo da ${money(net)} y la factura dice ${money(amount)}; se carga cantidad por costo`, 'warning'),
      );
    }
  }
  return { sku, barcode, name, quantity: units, unit_cost: unitCost, tax_rate: rate, issues };
}

/**
 * Whether the unit costs already include the VAT, from the printed total:
 * only when it equals the sum as is and not the sum plus taxes.
 */
export function purchaseTotals(
  lines: readonly Pick<PurchaseLine, 'quantity' | 'unit_cost' | 'tax_rate'>[],
  printed: number | null,
): { includes_tax: boolean; total: number; matches: boolean } {
  const net = lines.reduce((sum, l) => sum + l.quantity * l.unit_cost, 0);
  const gross = lines.reduce((sum, l) => sum + l.quantity * l.unit_cost * (1 + (l.tax_rate ?? 0) / 100), 0);
  const tolerance = Math.max(1, lines.length);
  const near = (value: number): boolean => printed !== null && Math.abs(value - printed) <= tolerance;
  if (near(gross) || !near(net)) return { includes_tax: false, total: gross, matches: printed === null || near(gross) };
  return { includes_tax: true, total: net, matches: true };
}

// ─── Assessment of one invoice ──────────────────────────────────────────────

type Db = Prisma.TransactionClient;

interface Tenant {
  store_id: number;
  organization_id: number;
}

interface PurchaseDocument {
  run_id: number;
  /** Files (or other pages) of the run that bring this same invoice again. */
  twins: PurchaseTwin[];
  tables: PurchaseTable[];
  header: PurchaseHeader;
  rows: ImportStagingRow[];
  /** Answers of the cards: `<table_id>:<kind>` → value. */
  answers: Map<string, string>;
}

/** Another document of the run that is the same invoice. */
interface PurchaseTwin {
  source_id: number;
  tables: PurchaseTable[];
}

/** Documents of the run, seen from one of its tables. */
interface RunDocuments {
  run_id: number;
  tables: PurchaseTable[];
  header: PurchaseHeader;
  /** Every purchase table of its file, the ones of other invoices included. */
  file: PurchaseTable[];
  twins: PurchaseTwin[];
}

type SupplierState =
  | { kind: 'found'; id: number; warning?: ImportRowIssue }
  | { kind: 'create'; name: string; nit: string }
  | { kind: 'missing'; issue: ImportRowIssue };

/** The writer stores the invoice of the header as is; its public DTO does not name it. */
type InvoicedPurchaseOrder = CreatePurchaseOrderDto & {
  supplier_invoice_number?: string;
  supplier_invoice_date?: string;
};

interface Assessment {
  /** Row that carries the order: the first line that loads. */
  head_row_id: number | null;
  issues: Map<number, ImportRowIssue[]>;
  /** Lines left out by the answer of the `purchase_lines` card. */
  left_out: Set<number>;
  cards: Map<string, ImportTargetCard[]>;
  supplier: SupplierState | null;
  /** `null` while something keeps the order out of the load. */
  dto: InvoicedPurchaseOrder | null;
}

const hasError = (issues: readonly ImportRowIssue[]): boolean => issues.some((i) => i.severity === 'error');

const LINES_INVALID = issue(
  undefined,
  'document_lines_invalid',
  'Otra línea de la factura tiene errores; corrígela o exclúyela para cargar la orden',
);

/** Two names with no word in common: the invoice's code may be another product's. */
function differentNames(a: string, b: string): boolean {
  const words = (value: string): string[] => (nameKey(value) ?? '').split(/[^a-z0-9ñ]+/).filter((w) => w.length > 2);
  const [left, right] = [words(a), new Set(words(b))];
  return left.length > 0 && right.size > 0 && !left.some((word) => right.has(word));
}

// ─── Adapter ────────────────────────────────────────────────────────────────

export class PurchaseOrdersImportTarget implements ImportTargetHandler {
  private readonly logger = new Logger(PurchaseOrdersImportTarget.name);

  readonly key = 'purchase_orders' as const;
  readonly movements: readonly MovementKind[] = ['purchase'];
  readonly fields = PURCHASE_ORDER_IMPORT_FIELDS;
  readonly relations = [] as const;
  readonly dependsOn = ['suppliers', 'products'] as const;
  /** The same product may come twice in one invoice: no in-file duplicates. */
  readonly matchKeys = [] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.purchase_orders.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.purchase_orders.revert as readonly string[];
  readonly atomicity = 'page' as const;
  readonly undo = 'exact' as const;
  readonly decisionKinds: readonly ImportDecisionKind[] = ['supplier', 'purchase_lines', 'location'];

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly writer: PurchaseOrdersService,
    private readonly registry: ImportTargetRegistry,
  ) {}

  /** Born `draft`, without stock nor entry (D13, D18). */
  impact(): 'low' {
    return 'low';
  }

  /** «Datos del documento» says who sells: saving it validates the invoice again. */
  headerCoveredFields(): readonly string[] {
    return ['supplier'];
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  private requestTenant(): Tenant {
    const storeId = contextStoreId();
    const organizationId = RequestContextService.asyncLocalStorage.getStore()?.organization_id;
    if (storeId === null || typeof organizationId !== 'number' || organizationId <= 0) {
      throw new Error('purchase orders import target needs a store and an organization in the request context');
    }
    return { store_id: storeId, organization_id: organizationId };
  }

  private db(): Db {
    return this.prisma.withoutScope() as unknown as Db;
  }

  /** The invoice `tableId` belongs to and the ones around it; the store always explicit. */
  private async runDocuments(db: Db, tableId: string, tenant: Tenant, runId?: number): Promise<RunDocuments | null> {
    if (!/^\d+$/.test(tableId)) return null;
    const own = await db.import_tables.findFirst({
      where: { id: BigInt(tableId), store_id: tenant.store_id, ...(runId !== undefined ? { run_id: runId } : {}) },
      select: { run_id: true, source_id: true },
    });
    if (!own) return null;
    const siblings = await db.import_tables.findMany({
      where: { run_id: own.run_id, store_id: tenant.store_id, target_key: this.key },
      select: { id: true, source_id: true, table_key: true, document_header: true, status: true, decided_by: true },
      orderBy: { id: 'asc' },
    });
    const files = new Map<number, PurchaseTable[]>();
    for (const t of siblings) {
      if (String(t.id) !== tableId && (STAGING_IGNORED_TABLE_STATUSES.includes(t.status) || isStagingTableReplaced(t))) continue;
      const table = { id: String(t.id), table_key: t.table_key, header: readPurchaseHeader(t.document_header) };
      files.set(t.source_id, [...(files.get(t.source_id) ?? []), table]);
    }
    const documents = [...files].flatMap(([source_id, tables]) =>
      groupPurchaseDocuments(tables).map((group) => ({ source_id, tables: group, header: mergeHeaders(group.map((t) => t.header)) })),
    );
    const mine = documents.find((d) => d.tables.some((t) => t.id === tableId));
    if (!mine) return null;
    return {
      run_id: own.run_id,
      tables: mine.tables,
      header: mine.header,
      file: files.get(own.source_id) ?? [],
      twins: documents.filter((d) => d !== mine && repeatedPurchase(mine.header, d.header)),
    };
  }

  /** The invoice `tableId` belongs to, with its live rows. */
  private async documentOf(db: Db, tableId: string, tenant: Tenant, runId?: number): Promise<PurchaseDocument | null> {
    const own = await this.runDocuments(db, tableId, tenant, runId);
    if (!own) return null;
    const { tables: group, header, twins } = own;
    const ids = group.map((t) => BigInt(t.id));
    const where = { run_id: own.run_id, store_id: tenant.store_id, table_id: { in: ids } };
    const [found, decisions] = await Promise.all([
      db.import_staging_rows.findMany({
        where: { ...where, excluded: false },
        orderBy: { id: 'asc' },
        take: MAX_PURCHASE_LINES + 1,
        select: { id: true, table_id: true, row_ref: true, row_number: true, data: true, action: true, status: true },
      }),
      db.import_decisions.findMany({
        where: { ...where, status: 'resolved', kind: { in: [...this.decisionKinds] } },
        select: { table_id: true, kind: true, chosen: true },
      }),
    ]);
    const position = new Map(group.map((t, index) => [t.id, index]));
    const rows = found
      .map(
        (row): ImportStagingRow => ({
          id: Number(row.id),
          table_id: String(row.table_id),
          row_ref: row.row_ref,
          row_number: row.row_number,
          data: asRecord(row.data),
          action: row.action as ImportStagingRow['action'],
          status: row.status as ImportStagingRow['status'],
          issues: [],
        }),
      )
      .sort((a, b) => (position.get(a.table_id) ?? 0) - (position.get(b.table_id) ?? 0) || a.id - b.id);
    const answers = new Map<string, string>();
    for (const decision of decisions) {
      const value = chosenOf(decision.chosen);
      if (value) answers.set(`${String(decision.table_id)}:${decision.kind}`, value);
    }
    return { run_id: own.run_id, tables: group, header, twins, rows, answers };
  }

  /**
   * Everything about one invoice: what each row says, the cards it needs and
   * the order it would write. `loading` = the lines the preview left out stay
   * out, whatever the catalog says now.
   */
  private async assess(db: Db, document: PurchaseDocument, tenant: Tenant, loading = false): Promise<Assessment> {
    const headTable = document.tables[0].id;
    const rows = loading ? document.rows.filter((row) => row.action !== 'skip') : document.rows;
    const out: Assessment = {
      head_row_id: null,
      issues: new Map(rows.map((row) => [row.id, []])),
      left_out: new Set(),
      cards: new Map(),
      supplier: null,
      dto: null,
    };
    if (rows.length === 0) return out;
    const ask = (tableId: string, card: ImportTargetCard): void => {
      out.cards.set(tableId, [...(out.cards.get(tableId) ?? []), card]);
    };
    const documentIssues: ImportRowIssue[] = [];
    if (rows.length > MAX_PURCHASE_LINES) {
      documentIssues.push(issue(undefined, 'too_many_lines', `Una factura admite hasta ${MAX_PURCHASE_LINES} líneas; divídela en dos archivos`));
    }

    // Lines and their products.
    const lines = rows.map((row) => readPurchaseLine(row.data));
    const products = await this.matchProducts(db, tenant, lines);
    const missing = new Map<string, number>();
    rows.forEach((row, index) => {
      const own = out.issues.get(row.id) as ImportRowIssue[];
      own.push(...lines[index].issues, ...products[index].issues);
      if (products[index].status !== 'missing') return;
      missing.set(row.table_id, (missing.get(row.table_id) ?? 0) + 1);
      if (document.answers.get(`${row.table_id}:purchase_lines`) === PURCHASE_EXCLUDE_LINES) out.left_out.add(row.id);
    });
    for (const [tableId, count] of missing) {
      ask(tableId, {
        kind: 'purchase_lines',
        impact: 'low',
        message: `${count} ${count === 1 ? 'línea no está' : 'líneas no están'} en tu catálogo`,
        options: [{ value: PURCHASE_EXCLUDE_LINES, label: 'Cargar la orden sin esas líneas' }],
        details: { lines: count },
      });
    }
    const kept = rows.map((row, index) => ({ row, line: lines[index], product: products[index] })).filter(({ row }) => !out.left_out.has(row.id));

    // Header.
    const value = (key: PurchaseHeaderKey, field: string): string | null => {
      const printed = document.header[key]?.value;
      if (printed) return printed;
      const written = [...new Map(rows.map((row) => text(row.data[field])).filter((v): v is string => !!v).map((v) => [nameKey(v), v])).values()];
      if (written.length > 1) {
        documentIssues.push(issue(field, 'several_invoices', 'La tabla trae varias facturas; súbelas en archivos separados'));
      }
      return written[0] ?? null;
    };
    const supplierName = value('supplier', 'supplier');
    const nit = value('nit', 'nit');
    const invoiceNumber = value('invoice_number', 'invoice_number');
    const rawDate = value('date', 'invoice_date');
    const invoiceDate = rawDate ? dateOnly(rawDate) : null;
    const notices: ImportRowIssue[] = [];
    if (!invoiceNumber) notices.push(issue('invoice_number', 'invoice_number_missing', 'La factura no trae número; puedes escribirlo en «Datos del documento»', 'warning'));
    else if (invoiceNumber.length > MAX_INVOICE_NUMBER) documentIssues.push(issue('invoice_number', 'too_long', `El número de factura admite hasta ${MAX_INVOICE_NUMBER} caracteres`));
    if (!rawDate) notices.push(issue('invoice_date', 'invoice_date_missing', 'La factura no trae fecha; puedes escribirla en «Datos del documento»', 'warning'));
    else if (!invoiceDate) notices.push(issue('invoice_date', 'invoice_date_invalid', `La fecha «${rawDate}» no es válida; la orden se carga sin fecha de factura`, 'warning'));

    // Supplier.
    const { state, card, own_nit } = await this.resolveSupplier(db, tenant, supplierName, nit, document.answers.get(`${headTable}:supplier`) ?? null);
    out.supplier = state;
    if (card) ask(headTable, card);
    if (state.kind === 'missing') documentIssues.push(state.issue);
    if (own_nit) {
      notices.push(issue('nit', 'nit_is_own', 'El NIT que se leyó es el de tu negocio, no el del proveedor; escribe el del proveedor en «Datos del documento»', 'warning'));
    }
    if (state.kind === 'found' && state.warning) notices.push(state.warning);
    if (state.kind === 'create') notices.push(issue('supplier', 'supplier_will_be_created', `Se creará el proveedor «${state.name}»`, 'warning'));

    // Warehouse.
    const locations = await db.inventory_locations.findMany({
      where: { store_id: tenant.store_id, organization_id: tenant.organization_id, is_active: true },
      select: { id: true, name: true, code: true },
      orderBy: { id: 'asc' },
    });
    let locationId: number | null = locations.length === 1 ? locations[0].id : null;
    if (locations.length === 0) {
      documentIssues.push(issue(undefined, 'location_required', 'La tienda no tiene una bodega activa; créala en Inventario'));
    } else if (locations.length > 1) {
      ask(headTable, {
        kind: 'location',
        // D13: the order moves no stock nor books anything.
        impact: 'low',
        message: '¿A qué bodega llega esta compra?',
        options: locations.map((l) => ({ value: String(l.id), label: l.name, description: l.code })),
        details: {},
      });
      const chosen = document.answers.get(`${headTable}:location`);
      locationId = locations.find((l) => String(l.id) === chosen)?.id ?? null;
      if (locationId === null) documentIssues.push(issue(undefined, 'location_required', 'Elige a qué bodega llega esta compra'));
    }

    // Amounts.
    const printed = document.header.total ? number(document.header.total.value) : null;
    const totals = purchaseTotals(kept.map(({ line }) => line), typeof printed === 'number' ? printed : null);
    const linesOk = kept.length > 0 && kept.every(({ row }) => !hasError(out.issues.get(row.id) ?? []));
    if (linesOk && !totals.matches) {
      const hints = [`El total impreso (${money(printed as number)}) no coincide con la suma de las líneas (${money(totals.total)}); se carga la suma`];
      if ((printed as number) < totals.total) hints.push('Puede haber un descuento que la orden no trae');
      else if (kept.every(({ line }) => line.tax_rate === null)) hints.push('Puede faltar el IVA: la factura no lo trae en cada línea');
      if (document.tables.length > 1) hints.push('Si el archivo trae varias facturas, súbelas en archivos separados');
      notices.push(issue('amount', 'document_total_mismatch', hints.join('. '), 'warning'));
    }
    if (linesOk && totals.includes_tax) {
      notices.push(issue('unit_cost', 'costs_include_tax', 'Los costos de la factura ya incluyen el IVA', 'warning'));
    }
    if (invoiceNumber && state.kind === 'found') {
      const repeated = await this.orderOfInvoice(db, tenant, state.id, invoiceNumber);
      if (repeated) notices.push(issue('invoice_number', 'invoice_already_loaded', `La orden ${repeated} ya tiene esta factura del mismo proveedor`, 'warning'));
    }
    if (!loading && document.twins.length > 0) {
      const files = await db.import_sources.findMany({
        where: { id: { in: [...new Set(document.twins.map((t) => t.source_id))] }, run_id: document.run_id, store_id: tenant.store_id },
        select: { file_name: true },
        orderBy: { id: 'asc' },
      });
      const names = files.map((f) => `«${f.file_name}»`).join(', ');
      notices.push(
        issue('invoice_number', 'invoice_repeated_in_run', `Esta factura también viene en ${names}: solo se cargará una. Si son páginas de la misma factura, súbelas juntas en un solo PDF`, 'warning'),
      );
    }
    // Revisar must not count N orders: every line says they make one.
    const folds = linesOk && documentIssues.length === 0 && kept.length > 1;
    if (folds) notices.push(issue(undefined, 'document_folded', `Las ${kept.length} líneas de la factura se cargan como 1 orden de compra`, 'warning'));

    // Document issues go to every line; the notices, to the one that carries the order.
    out.head_row_id = kept[0]?.row.id ?? null;
    for (const { row } of kept) {
      const own = out.issues.get(row.id) as ImportRowIssue[];
      if (!linesOk && !hasError(own)) own.push(LINES_INVALID);
      own.push(...documentIssues);
      if (row.id === out.head_row_id) own.push(...notices);
      else if (folds) own.push(issue(undefined, 'document_line', 'Se carga como línea de la orden de compra (la lleva la primera línea)', 'warning'));
    }
    for (const id of out.left_out) {
      out.issues.set(id, [issue('sku', 'line_left_out', 'No está en tu catálogo: la orden se carga sin esta línea', 'warning')]);
    }
    if (!linesOk || documentIssues.length > 0 || state.kind !== 'found' || locationId === null) return out;
    out.dto = {
      supplier_id: state.id,
      location_id: locationId,
      ...(invoiceNumber ? { supplier_invoice_number: invoiceNumber } : {}),
      // The writer hands it to Prisma as is, which takes no date without time.
      ...(invoiceDate ? { supplier_invoice_date: `${invoiceDate}T00:00:00.000Z` } : {}),
      prices_include_tax: totals.includes_tax,
      notes: invoiceNumber ? `Importada de la factura ${invoiceNumber}` : 'Importada de una factura de proveedor',
      items: kept.map(({ line, product }) => ({
        product_id: product.product_id as number,
        ...(product.product_variant_id ? { product_variant_id: product.product_variant_id } : {}),
        quantity: line.quantity,
        unit_price: line.unit_cost,
        ...(line.tax_rate !== null ? { tax_rate: line.tax_rate } : {}),
      })),
    } as InvoicedPurchaseOrder;
    return out;
  }

  /** SKU or barcode as `check-lines`; else the one active product with that exact name. */
  private async matchProducts(
    db: Db,
    tenant: Tenant,
    lines: readonly PurchaseLine[],
  ): Promise<{ status: 'found' | 'missing' | 'invalid'; product_id?: number; product_variant_id?: number | null; issues: ImportRowIssue[] }[]> {
    const inputs = lines.map(
      ({ sku, barcode, name }): DocumentLineInput => ({ sku, barcode, name, quantity: 1, unit_cost: null, issues: [] }),
    );
    const byCode: (CheckBulkLineResult | null)[] = await matchDocumentLines(db as unknown as BulkLineLookupClient, tenant.store_id, inputs);
    const unnamed = lines.map((line, index) => (byCode[index] ? null : nameKey(line.name)));
    const named = await readExistingProducts(db as unknown as ExistingRawClient, tenant, { skus: [], barcodes: [], names: unnamed });
    const found = lines.map((_line, index) => {
      const match = byCode[index];
      if (match) return { product_id: match.product_id as number, product_variant_id: match.product_variant_id, name: match.product_name, by_name: false };
      const candidates = (named.name.get(unnamed[index] ?? '') ?? []).filter((c) => c.active);
      return candidates.length === 1
        ? { product_id: candidates[0].id, product_variant_id: null, name: candidates[0].label, by_name: true }
        : null;
    });
    const bases = [...new Set(found.flatMap((f) => (f && !f.product_variant_id ? [f.product_id] : [])))];
    const withVariants = new Set(
      bases.length === 0
        ? []
        : (
            await db.product_variants.findMany({
              where: { product_id: { in: bases }, products: { store_id: tenant.store_id } },
              select: { product_id: true },
              distinct: ['product_id'],
            })
          ).map((v) => v.product_id),
    );
    return found.map((match, index) => {
      const line = lines[index];
      if (!line.sku && !line.barcode && !line.name) return { status: 'invalid' as const, issues: [] };
      if (!match) {
        return {
          status: 'missing' as const,
          issues: [
            issue('sku', 'product_not_found', `No encontramos «${line.name ?? line.sku ?? line.barcode}» en tu catálogo; corrige el SKU, créalo en Productos o carga la orden sin esta línea`),
          ],
        };
      }
      if (!match.product_variant_id && withVariants.has(match.product_id)) {
        return {
          status: 'invalid' as const,
          issues: [issue('sku', 'variant_required', `«${match.name}» tiene variantes; escribe el SKU de la variante que compraste`)],
        };
      }
      const issues: ImportRowIssue[] = [];
      if (match.by_name) issues.push(issue('name', 'product_by_name', `Coincide por nombre con «${match.name}»`, 'warning'));
      else if (line.name && match.name && differentNames(line.name, match.name)) {
        issues.push(issue('sku', 'product_name_differs', `Ese código es de «${match.name}» en tu catálogo; revisa que sea el mismo producto`, 'warning'));
      }
      return { status: 'found' as const, product_id: match.product_id, product_variant_id: match.product_variant_id, issues };
    });
  }

  /** The NIT is the store's or its organization's: the reader took the buyer's. */
  private async isOwnNit(db: Db, tenant: Tenant, nit: string): Promise<boolean> {
    const store = await db.stores.findFirst({
      where: { id: tenant.store_id, organization_id: tenant.organization_id },
      select: { tax_id: true, organizations: { select: { tax_id: true } } },
    });
    return [store?.tax_id, store?.organizations?.tax_id].some((own) => !!text(own) && sameNit(own as string, nit));
  }

  /**
   * NIT, then exact name, among the active suppliers the store sees; else the
   * card. The business' own NIT says nothing of who sells, unless a supplier
   * is registered with it.
   */
  private async resolveSupplier(
    db: Db,
    tenant: Tenant,
    name: string | null,
    printedNit: string | null,
    answer: string | null,
  ): Promise<{ state: SupplierState; card?: ImportTargetCard; own_nit?: boolean }> {
    if (printedNit && (await this.isOwnNit(db, tenant, printedNit))) {
      const registered = await this.supplierOf(db, tenant, null, printedNit, null);
      if (registered.state.kind === 'found') return registered;
      return { ...(await this.supplierOf(db, tenant, name, null, answer)), own_nit: true };
    }
    return this.supplierOf(db, tenant, name, printedNit, answer);
  }

  private async supplierOf(
    db: Db,
    tenant: Tenant,
    name: string | null,
    nit: string | null,
    answer: string | null,
  ): Promise<{ state: SupplierState; card?: ImportTargetCard }> {
    const document = nit ? nitOf(nit) : null;
    const forms = document ? documentForms(document) : [];
    const known = await readExistingSuppliers(db as unknown as ExistingRawClient, tenant, {
      codes: forms,
      tax_ids: forms,
      names: [nameKey(name)],
    });
    const byNit = document ? partiesWithDocument(known.tax_id, document) : [];
    const byName = candidatesOf(known.name, [nameKey(name)]);
    const visible = {
      organization_id: tenant.organization_id,
      state: 'active' as const,
      OR: [{ store_id: null }, { store_id: tenant.store_id }],
    };
    const select = { id: true, name: true, tax_id: true, document_type: true } as const;
    const likely = [...new Set([...byNit, ...byName].map((c) => c.id))];
    const active = likely.length
      ? await db.suppliers.findMany({ where: { ...visible, id: { in: likely } }, select, orderBy: { id: 'asc' } })
      : [];
    const withNit = active.filter((s) => byNit.some((c) => c.id === s.id));
    if (withNit.length === 1) return { state: { kind: 'found', id: withNit[0].id } };
    // Same name with ANOTHER NIT is another company: the person decides.
    const withName = active.filter((s) => byName.some((c) => c.id === s.id));
    if (byNit.length === 0 && withName.length === 1 && (!document || !text(withName[0].tax_id))) {
      const warning = issue('supplier', 'supplier_by_name', `Coincide por nombre con «${withName[0].name}»`, 'warning');
      return { state: { kind: 'found', id: withName[0].id, warning } };
    }

    const others = await db.suppliers.findMany({
      where: { ...visible, id: { notIn: active.map((s) => s.id) } },
      select,
      orderBy: { name: 'asc' },
      take: Math.max(0, MAX_SUPPLIER_OPTIONS - active.length),
    });
    const options: ImportDecisionOption[] = [...active, ...others].map((s) => ({
      value: String(s.id),
      label: s.name,
      ...(s.tax_id ? { description: `NIT ${s.tax_id}` } : {}),
    }));
    // A supplier needs a name and a code (its NIT); an archived one with that NIT is not created twice.
    const creatable = !!name && !!document && byNit.length === 0 && candidatesOf(known.code, forms).length === 0 && !!this.suppliersTarget();
    if (creatable) options.unshift({ value: PURCHASE_CREATE_SUPPLIER, label: `Crear «${name}»`, description: `NIT ${nit}` });
    const card: ImportTargetCard | undefined = options.length
      ? {
          kind: 'supplier',
          impact: 'low',
          message: '¿Quién es el proveedor de esta factura?',
          options,
          details: { has_name: !!name, has_nit: !!nit },
          // The answer is about this company: with another NIT it is asked again.
          subject: document ? documentKey(nit) ?? '' : (nameKey(name) ?? ''),
        }
      : undefined;
    const missing = (code: string, message: string) => ({ state: { kind: 'missing' as const, issue: issue('supplier', code, message) }, card });
    if (answer === PURCHASE_CREATE_SUPPLIER && creatable) {
      const permissions = RequestContextService.asyncLocalStorage.getStore()?.permissions;
      if (permissions && !importCanLoad('suppliers', 'create', permissions)) {
        return missing('supplier_permission', 'No tienes permiso para crear proveedores; elige uno que ya exista');
      }
      return { state: { kind: 'create', name, nit: nit as string }, card };
    }
    if (answer && /^\d+$/.test(answer)) {
      const chosen = await db.suppliers.findFirst({ where: { ...visible, id: Number(answer) }, select });
      if (chosen) return { state: { kind: 'found', id: chosen.id }, card };
    }
    if (!name && !nit) return missing('supplier_required', 'Falta el proveedor; escríbelo en «Datos del documento» o elígelo');
    if (byNit.length > 0 && withNit.length === 0) {
      return missing('supplier_inactive', `El proveedor «${byNit[0].label}» está inactivo; actívalo en Proveedores o elige otro`);
    }
    return missing('supplier_not_found', `No encontramos al proveedor «${name ?? nit}»; elige uno o créalo`);
  }

  private suppliersTarget(): ImportTargetHandler | null {
    const handler = this.registry.get('suppliers') as ImportTargetHandler | undefined;
    return typeof handler?.captureAfter === 'function' ? handler : null;
  }

  /** Live order of the supplier with that invoice, however it was written («FE-1», «fe 1»). */
  private async orderOfInvoice(db: Db, tenant: Tenant, supplierId: number, invoiceNumber: string, runId?: number): Promise<string | null> {
    const key = invoiceKey(invoiceNumber);
    if (!key) return null;
    const orders = await db.$queryRaw<{ id: number; order_number: string }[]>`
      SELECT po.id, po.order_number
        FROM purchase_orders po
        JOIN inventory_locations l ON l.id = po.location_id
       WHERE po.organization_id = ${tenant.organization_id}
         AND l.store_id = ${tenant.store_id}
         AND po.supplier_id = ${supplierId}
         AND po.status::text <> 'cancelled'
         AND regexp_replace(upper(po.supplier_invoice_number), '[^0-9A-Z]', '', 'g') = ${key}
       ORDER BY po.id DESC
       LIMIT 20`;
    if (runId === undefined || orders.length === 0) return orders[0]?.order_number ?? null;
    const own = await db.import_run_items.findFirst({
      where: { run_id: runId, store_id: tenant.store_id, entity: this.key, entity_id: { in: orders.map((o) => o.id) } },
      select: { entity_id: true },
    });
    return orders.find((o) => o.id === own?.entity_id)?.order_number ?? null;
  }

  // ── Preview ────────────────────────────────────────────────────────────────

  /** Cards the invoice needs on this table; the staging opens and closes them. */
  async decisionCards(scope: { table_id: string; run_id: number }): Promise<ImportTargetCard[]> {
    const tenant = this.requestTenant();
    const db = this.db();
    const document = await this.documentOf(db, scope.table_id, tenant, scope.run_id);
    if (!document) return [];
    return (await this.assess(db, document, tenant)).cards.get(scope.table_id) ?? [];
  }

  /**
   * The other pages of the same invoice, decided together, and the ones of its
   * repeated copies. `regroup`: every page of the file, because a page that
   * joins or leaves can change the invoice of any other.
   */
  async documentTables(scope: { table_id: string; run_id: number; regroup?: boolean }): Promise<string[]> {
    const own = await this.runDocuments(this.db(), scope.table_id, this.requestTenant(), scope.run_id);
    if (!own) return [];
    const tables = [...(scope.regroup ? own.file : own.tables), ...own.twins.flatMap((twin) => twin.tables)];
    return [...new Set(tables.map((t) => t.id))].filter((id) => id !== scope.table_id);
  }

  /** The whole table is returned: a change in one line changes what the others say. */
  async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const tenant = this.requestTenant();
    const subset = stagingRows.filter((row) => row.status !== 'excluded');
    if (subset.length === 0) return [];
    const db = this.db();
    const document = await this.documentOf(db, scope.table_id, tenant, scope.run_id);
    if (!document) throw new Error(`purchase orders import: table ${scope.table_id} not found in the store`);
    const edited = new Map(subset.map((row) => [row.id, row]));
    document.rows = document.rows.map((row) => edited.get(row.id) ?? row);
    const known = new Set(document.rows.map((row) => row.id));
    const assessment = await this.assess(db, document, tenant);
    const validations = document.rows
      .filter((row) => row.table_id === scope.table_id)
      .map((row): ImportRowValidation => {
        const issues = assessment.issues.get(row.id) ?? [];
        const failed = hasError(issues);
        return {
          row_id: row.id,
          status: failed ? 'error' : issues.length > 0 ? 'warning' : 'valid',
          action: failed ? 'error' : assessment.left_out.has(row.id) ? 'skip' : 'create',
          existing_id: null,
          issues,
        };
      });
    // Past the cap the rows are not read: they say why the invoice does not load.
    const beyond = issue(undefined, 'too_many_lines', `Una factura admite hasta ${MAX_PURCHASE_LINES} líneas; divídela en dos archivos`);
    for (const row of subset) {
      if (!known.has(row.id)) validations.push({ row_id: row.id, status: 'error', action: 'error', existing_id: null, issues: [beyond] });
    }
    return validations;
  }

  /** One table = one group: a page always carries the whole of it. */
  async previewTree(rows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    const live = rows.filter((row) => row.status !== 'excluded');
    const head = live.find((row) => row.action !== 'skip') ?? live[0];
    return head ? [{ head_row_id: head.id, group_key: head.row_ref, row_ids: live.map((row) => row.id) }] : [];
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  private loadTenant(ctx: ApplyCtx): Tenant {
    const tenant = this.requestTenant();
    // The writer reads the store from the request context: it must be the run's.
    if (tenant.store_id !== ctx.snapshot.store_id || tenant.organization_id !== ctx.snapshot.organization_id) {
      throw new Error(`purchase orders import: request context store ${tenant.store_id} is not the run store ${ctx.snapshot.store_id}`);
    }
    return tenant;
  }

  /**
   * Creates, with the suppliers target, the suppliers the person chose to
   * create. Its writer commits on its own connection, so it goes before the
   * page; a supplier that is already there is not written again.
   */
  async prepareReferences(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<PreparedRunItem[]> {
    const tenant = this.loadTenant(ctx);
    const items: PreparedRunItem[] = [];
    for (const tableId of new Set(rows.map((row) => row.table_id))) {
      const document = await this.documentOf(ctx.tx, tableId, tenant, ctx.snapshot.run_id);
      if (!document || document.answers.get(`${document.tables[0].id}:supplier`) !== PURCHASE_CREATE_SUPPLIER) continue;
      const { supplier } = await this.assess(ctx.tx, document, tenant, true);
      const handler = this.suppliersTarget();
      if (supplier?.kind !== 'create' || !handler) continue;
      if (!importCanLoad('suppliers', 'create', ctx.snapshot.permissions)) continue;
      const used = rows.filter((row) => row.table_id === tableId);
      const [digits, dv] = this.nitParts(supplier.nit);
      const supplierCtx: ImportApplyPageCtx = {
        ...(ctx as ImportApplyPageCtx),
        options: { approval: false, movement: 'create', decisions: {} },
      };
      const [result] = await handler.applyPage(
        [
          {
            ...used[0],
            existing_id: null,
            action: 'create',
            status: 'valid',
            issues: [],
            data: { name: supplier.name, code: digits, document_type: 'NIT', tax_id: digits, ...(dv ? { verification_digit: dv } : {}) },
          },
        ],
        supplierCtx,
      );
      if (result?.status !== 'created' || !result.entity_id) {
        this.logger.warn(`purchase orders import: supplier not created (${result?.error?.code ?? result?.status})`);
        continue;
      }
      const id = result.entity_id;
      const after = ((await handler.captureAfter([id], [], supplierCtx))[id] ?? {}) as Record<string, unknown>;
      items.push({
        entity: 'suppliers',
        entity_id: id,
        action: 'created',
        before: null,
        after,
        after_hash: computeImportAfterHash(after, Object.keys(after)),
        row_ids: used.map((row) => row.id),
        group_key: null,
      });
    }
    return items;
  }

  /** `900.123.456-7` → number and verification digit, as the suppliers target reads them. */
  private nitParts(nit: string): [string, string | null] {
    const match = /^([\d.\s]+)-\s*(\d)$/.exec(nit.trim());
    return match ? [match[1].replace(/\D/g, ''), match[2]] : [nit.replace(/[^0-9A-Za-z]/g, ''), null];
  }

  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    const tenant = this.loadTenant(ctx);
    const outcomes = new Map<string, { entity_id?: number; head?: number; left_out?: ReadonlySet<number>; error?: { code: string; message: string; field?: string } }>();
    const results: ApplyRowResult[] = [];
    for (const row of stagingRows) {
      const rowId = BigInt(row.id);
      if (row.action === 'skip' || row.status === 'excluded') {
        results.push({ row_id: rowId, status: 'skipped' });
        continue;
      }
      if (row.action === 'error' || row.status === 'error') {
        const first = (row.issues ?? []).find((i) => i.severity === 'error');
        results.push({
          row_id: rowId,
          status: 'error',
          error: { code: first?.code ?? 'invalid_row', message: first?.message ?? 'La fila tiene errores; corrígela en Revisar' },
        });
        continue;
      }
      let outcome = outcomes.get(row.table_id);
      if (!outcome) {
        const mine = stagingRows.filter((r) => r.table_id === row.table_id).map((r) => r.id);
        outcome = await this.applyDocument(row.table_id, mine, ctx, tenant);
        outcomes.set(row.table_id, outcome);
      }
      if (outcome.error) results.push({ row_id: rowId, status: 'error', error: outcome.error });
      else if (outcome.entity_id !== undefined && outcome.head === row.id) {
        results.push({ row_id: rowId, status: 'created', entity_id: outcome.entity_id });
      } else {
        // Its order was written with another line of the invoice; one the order does not have is of no order.
        const folded = outcome.entity_id !== undefined && !outcome.left_out?.has(row.id);
        results.push({ row_id: rowId, status: 'skipped', ...(folded ? { entity_id: outcome.entity_id } : {}) });
      }
    }
    return results;
  }

  /**
   * One invoice → one draft order, written by the first of its tables that
   * loads. The others find its item in the run and are folded: an invoice is
   * never written twice. Any row in error or not validated keeps it all out.
   */
  private async applyDocument(
    tableId: string,
    pageRowIds: readonly number[],
    ctx: ApplyCtx,
    tenant: Tenant,
  ): Promise<{ entity_id?: number; head?: number; left_out?: ReadonlySet<number>; error?: { code: string; message: string; field?: string } }> {
    const { tx, snapshot } = ctx;
    const fail = (code: string, message: string, field?: string) => ({ error: { code, message, ...(field ? { field } : {}) } });
    const document = await this.documentOf(tx, tableId, tenant, snapshot.run_id);
    if (!document) return fail('document_not_found', 'La factura ya no está en la importación');
    const written = await tx.import_run_items.findFirst({
      where: {
        run_id: snapshot.run_id,
        store_id: tenant.store_id,
        entity: this.key,
        table_id: { in: document.tables.map((t) => BigInt(t.id)) },
      },
      select: { entity_id: true },
    });
    if (written) return written.entity_id === null ? {} : { entity_id: written.entity_id };
    if (document.rows.some((row) => row.status === 'error')) {
      return fail('document_lines_invalid', 'La factura tiene líneas con errores; corrígelas o exclúyelas en Revisar');
    }
    if (document.rows.some((row) => row.status !== 'valid' && row.status !== 'warning')) {
      return fail('document_lines_unvalidated', 'La factura tiene líneas sin validar; vuelve a Revisar');
    }
    const assessment = await this.assess(tx, document, tenant, true);
    if (assessment.supplier?.kind === 'create') {
      return fail('supplier_not_created', 'No se pudo crear el proveedor; créalo en Proveedores y vuelve a cargar', 'supplier');
    }
    if (!assessment.dto) {
      const first = [...assessment.issues.values()].flat().find((i) => i.severity === 'error');
      return fail(first?.code ?? 'document_invalid', first?.message ?? 'La factura no se puede cargar', first?.field);
    }
    const { dto } = assessment;
    if (dto.supplier_invoice_number) {
      const twin = await this.orderOfInvoice(tx, tenant, dto.supplier_id, dto.supplier_invoice_number, snapshot.run_id);
      if (twin) return fail('invoice_repeated_in_run', `Esta factura está repetida en la importación: ya se cargó en la orden ${twin}. Si son páginas de la misma factura, súbelas juntas en un solo PDF`, 'invoice_number');
    }
    const created = await this.write(dto, tx);
    if ('message' in created) return fail('writer_rejected', created.message);
    const live = document.rows.filter((row) => row.action !== 'skip' && pageRowIds.includes(row.id));
    return { entity_id: created.id, head: live[0]?.id, left_out: assessment.left_out };
  }

  /** The writer under its own savepoint: a refusal leaves the page usable. */
  private async write(dto: CreatePurchaseOrderDto, tx: Db): Promise<{ id: number } | { message: string }> {
    for (let attempt = 1; ; attempt++) {
      await tx.$executeRawUnsafe('SAVEPOINT import_purchase_order');
      try {
        const created = (await this.writer.create(dto, { tx })) as { id: number };
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT import_purchase_order');
        return { id: Number(created.id) };
      } catch (error) {
        try {
          await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT import_purchase_order');
        } catch (rollbackError) {
          this.logger.error(`purchase orders import: rollback failed: ${(rollbackError as Error)?.message}`);
          throw error;
        }
        // Another order took the number between its read and this write.
        if ((error as { code?: unknown })?.code === 'P2002' && attempt < ORDER_NUMBER_TRIES) continue;
        const message = writerErrorMessage(error);
        if (message === null) throw error;
        return { message };
      }
    }
  }

  snapshotBefore(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  private async readTracked(ids: number[], ctx: ApplyCtx): Promise<Record<number, object>> {
    if (ids.length === 0) return {};
    const { store_id, organization_id } = ctx.snapshot;
    const found = await ctx.tx.purchase_orders.findMany({
      where: { id: { in: ids }, organization_id, location: { store_id } },
      select: {
        id: true,
        order_number: true,
        status: true,
        supplier_id: true,
        location_id: true,
        supplier_invoice_number: true,
        total_amount: true,
      },
    });
    return Object.fromEntries(
      found.map(({ id, total_amount, ...order }) => [id, { ...order, total_amount: total_amount === null ? null : String(total_amount) }]),
    );
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.blocksOf(items, ctx)).blocks;
  }

  private async blocksOf(
    items: ImportRunItem[],
    ctx: RevertCtx,
  ): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[]; orders: Map<number, { status: string; payment_status: string }> }> {
    const orders = new Map<number, { status: string; payment_status: string }>();
    const notFound = (item: ImportRunItem): LaterActivity => ({ item_id: item.id, reason: 'not_found' });
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) return { probe, orders, blocks: items.map(notFound) };
    const isOrder = (item: ImportRunItem): boolean =>
      item.entity === this.key && item.action === 'created' && item.entity_id !== null;
    const known = probe.probed(items).filter(isOrder);
    const found = known.length
      ? await ctx.tx.purchase_orders.findMany({
          where: {
            id: { in: known.map((item) => item.entity_id as number) },
            organization_id: probe.run.organization_id,
            location: { store_id: probe.run.store_id },
          },
          select: { id: true, status: true, payment_status: true },
        })
      : [];
    for (const { id, status, payment_status } of found) orders.set(id, { status, payment_status });
    // Someone already cancelled it: there is nothing left to undo.
    const cancelled = known
      .filter((item) => orders.get(item.entity_id as number)?.status === 'cancelled')
      .map((item): LaterActivity => ({
        item_id: item.id,
        reason: 'already_reverted',
        ref: { ref_table: 'purchase_orders', ref_id: item.entity_id as number },
      }));
    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      items.filter((item) => !isOrder(item)).map(notFound),
      known.filter((item) => !orders.has(item.entity_id as number)).map(notFound),
      probe.windowExpired(items),
      cancelled,
      await probe.purchaseDrafts(known),
    );
    return { probe, blocks, orders };
  }

  /** Blocks decided again in the item's transaction; only a free draft is cancelled. */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks, orders } = await this.blocksOf(items, ctx);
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
      outcomes.push(
        block || !probe
          ? this.blockedOutcome(item, block?.reason ?? 'not_found', block?.ref, orders.get(item.entity_id as number))
          : await this.cancelDraft(item, probe.run, ctx),
      );
    }
    return outcomes;
  }

  private blockedOutcome(
    item: ImportRunItem,
    reason: RevertBlockReason,
    ref: LaterActivity['ref'],
    order: { status: string; payment_status: string } | undefined,
  ): RevertOutcome {
    if (reason === 'not_found') {
      return { item_id: item.id, status: 'not_applicable', reason, message_key: 'imports.revert.blocked.not_found' };
    }
    if (reason === 'already_reverted') return { item_id: item.id, status: 'reverted', reason, ...(ref ? { ref } : {}) };
    let messageKey = `imports.revert.blocked.${reason}`;
    if (reason === 'used_downstream' && order) {
      const own: PurchaseOrderRevertMessageKey =
        order.status === 'partial' || order.status === 'received'
          ? 'imports.revert.purchase_orders.received'
          : order.payment_status !== 'unpaid'
            ? 'imports.revert.purchase_orders.paid'
            : 'imports.revert.purchase_orders.approved';
      messageKey = own;
    }
    return { item_id: item.id, status: 'blocked', reason, message_key: messageKey, ...(ref ? { ref } : {}) };
  }

  private async cancelDraft(item: ImportRunItem, run: Tenant, ctx: RevertCtx): Promise<RevertOutcome> {
    const failed: RevertOutcome = { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    const contextStore = contextStoreId();
    if (contextStore !== null && contextStore !== run.store_id) {
      this.logger.warn(`undo of purchase order item ${item.id}: context store ${contextStore} is not the run store ${run.store_id}`);
      return failed;
    }
    const source = await ctx.tx.import_runs.findFirst({
      where: { id: item.run_id, store_id: run.store_id },
      select: { number: true },
    });
    const cancel = () =>
      this.writer.cancel(item.entity_id as number, `Reversión de importación #${source?.number ?? item.run_id}`, { tx: ctx.tx });
    try {
      if (contextStore === null) {
        await RequestContextService.runIsolated(
          { store_id: run.store_id, organization_id: run.organization_id, is_super_admin: false, is_owner: false } as RequestContext,
          cancel,
        );
      } else await cancel();
    } catch (error) {
      // A business refusal here is a race: nothing was written.
      if (writerErrorMessage(error) === null) throw error;
      this.logger.warn(`undo of purchase order item ${item.id}: ${(error as Error).message}`);
      return failed;
    }
    return {
      item_id: item.id,
      status: 'reverted',
      message_key: 'imports.revert.purchase_orders.cancelled' satisfies PurchaseOrderRevertMessageKey,
    };
  }
}
