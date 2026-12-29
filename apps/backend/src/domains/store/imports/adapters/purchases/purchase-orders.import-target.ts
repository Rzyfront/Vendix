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
import type { ImportApplyPageCtx, ImportApplyRowResult } from '../../apply/import-apply.types';
import type {
  ApplyCtx,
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
import { IMPORT_IGNORE_COLUMN } from '../../classify/cascade/target-labels';
import { documentTablePage } from '../../extract/document/document-check.types';
import { printedAmount } from '../../extract/document/document-figures';
import { labelKey, summaryKind } from '../../extract/document/document-labels';
import { compareSupplierNit, differentNames, givesSupplierNit, joinSupplierNit, readSupplierNit, type SupplierNit } from '../../extract/document/document-totals';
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
import { CONSUMPTION_TAX, compileLayout, entryRef, fileCells, isTaxColumn, layoutRow, readColumnMap, readLayoutOps, type CompiledLayout } from '../../staging/staging-layout';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  isStagingTableReplaced,
  type ImportTargetCard,
  type StagingColumnMapEntry,
  type StagingRaw,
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
 * - Two pages with the same lines may be the original and its copy:
 *   the `relation` card asks which one loads, and nothing does until then.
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

/** Lines read of one invoice: more than its cap, so the copy of a long one is told from a longer invoice. */
const MAX_READ_LINES = 4 * MAX_PURCHASE_LINES;

const MAX_QUANTITY = 2_147_483_647; // quantity_ordered Int
const MAX_MONEY = 9_999_999_999.99; // total_cost, discount_amount, total_amount Decimal(12,2)
const MAX_UNIT_COST = 99_999_999.9999; // unit_cost Decimal(12,4)
const MAX_INVOICE_NUMBER = 50;
const MAX_CODE = 100;
/** Options of the supplier card (the ones that look like the invoice go first). */
const MAX_SUPPLIER_OPTIONS = 200;
const ORDER_NUMBER_TRIES = 5;

/** Values of the cards. */
export const PURCHASE_CREATE_SUPPLIER = 'create';
export const PURCHASE_EXCLUDE_LINES = 'exclude';
export const PURCHASE_KEEP_PAGE = 'keep:';
export const PURCHASE_KEEP_ALL_PAGES = 'all';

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
    key: 'discount_percentage',
    label: 'Descuento (%)',
    type: 'percent',
    required: false,
    synonyms: ['descuento', '% descuento', 'descuento %', 'porcentaje descuento', 'porcentaje de descuento', 'dcto', '% dcto', 'dcto %', 'dto', '% dto', 'dto %', 'discount'],
    examples: ['10'],
    description: 'Descuento de la línea.',
  },
  {
    key: 'discount_amount',
    label: 'Descuento ($)',
    type: 'money',
    required: false,
    synonyms: ['valor descuento', 'valor del descuento', 'valor dcto', 'vr descuento', 'vlr descuento', 'monto descuento', 'descuento valor', 'descuento en pesos', 'total descuento', 'discount amount'],
    examples: ['30000'],
    description: 'Descuento de toda la línea en dinero; gana sobre el porcentaje.',
  },
  {
    key: 'tax_rate',
    label: 'IVA (%)',
    type: 'percent',
    required: false,
    // The title says which tax it is ({@link taxNamed}): «INC» never travels as VAT.
    synonyms: ['iva', '% iva', 'iva %', 'tarifa iva', 'porcentaje iva', 'impuesto', 'tax', 'tax rate', 'inc', '% inc', 'inc %', 'tarifa inc', 'impoconsumo', '% impoconsumo', 'impoconsumo %', 'tarifa impoconsumo', 'impo consumo', 'imp. consumo'],
    examples: ['19'],
  },
  {
    key: 'tax_type',
    label: 'Tipo de impuesto',
    type: 'string',
    required: false,
    synonyms: ['tipo de impuesto', 'tipo impuesto', 'clase de impuesto', 'nombre del impuesto', 'nombre impuesto', 'tax type'],
    examples: ['INC'],
    description: 'Qué impuesto es la tarifa: IVA, INC o ICUI. Vacío, solo se toman las tarifas de IVA.',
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

const percentText = (n: number): string => round(n, 4).toLocaleString('es-CO', { maximumFractionDigits: 4 });

const money = (n: number): string => round(n, 2).toLocaleString('es-CO', { maximumFractionDigits: 2 });

/** `YYYY-MM-DD` of an ISO or day/month/year text; `null` when it is not a date. */
function dateOnly(value: string): string | null {
  // «05/12/2026 10:33:00», «2026-12-05T10:33-05:00»: the time says nothing here.
  return parseDateCell(value.trim().replace(/[T\s]+\d{1,2}:\d{2}.*$/, ''), 'dmy', false)?.slice(0, 10) ?? null;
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

export type PurchaseHeader = Partial<Record<PurchaseHeaderKey, HeaderValue>> & {
  /** Every NIT it prints and whose each one is, as the check of the total reads them. */
  seller?: SupplierNit;
};

const headerKey = (value: string): string =>
  (nameKey(value.replace(/\./g, '')) ?? '')
    .replace(/_/g, ' ')
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Labels the readers print (canonical keys of u4-01, free text of u4-02). */
const HEADER_ALIASES: Record<PurchaseHeaderKey, readonly string[]> = {
  supplier: [
    'supplier', 'proveedor', 'razon social', 'emisor', 'vendedor', 'nombre del proveedor', 'nombre proveedor', 'establecimiento',
    'nombre emisor', 'nombre del emisor', 'razon social emisor', 'razon social del emisor',
  ],
  nit: ['nit', 'nit proveedor', 'nit del proveedor', 'nit emisor', 'nit del emisor', 'nit vendedor', 'rut'],
  invoice_number: [
    'invoice_number', 'factura', 'factura n', 'factura no', 'factura nº', 'factura n°', 'numero de factura', 'numero factura', 'numero de la factura', 'no factura', 'n factura',
    'factura de venta', 'factura de venta n', 'factura de venta no', 'factura electronica de venta', 'factura electronica de venta n',
    'factura electronica de venta no', 'factura electronica n', 'factura electronica no',
  ],
  date: [
    'date', 'invoice_date', 'fecha', 'fecha factura', 'fecha de factura', 'fecha de la factura', 'fecha de emision', 'fecha emision',
    'fecha de expedicion', 'fecha expedicion', 'fecha de generacion', 'fecha generacion', 'fecha y hora de generacion',
    'fecha y hora de emision', 'fecha y hora de expedicion',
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
  const seller = readSupplierNit(stored);
  if (seller.own || seller.others.length > 0) header.seller = seller;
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
  const numbered = !!first.invoice_number && !!next.invoice_number;
  const same_number = numbered && invoiceKey(first.invoice_number!.value) === invoiceKey(next.invoice_number!.value);
  const nit = first.seller && next.seller ? compareSupplierNit(first.seller, next.seller, same_number) : null;
  // Two suppliers may use the same number: another NIT is always another invoice.
  // So may be the ones of a NIT that both print and may be the one of the buyer.
  if (nit === 'other' || nit === 'unsure') return false;
  if (numbered) {
    return same_number && (nit === 'same' || compared(first.supplier, next.supplier, (a, b) => !differentNames(a, b)) !== 'other');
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
  for (const { seller, ...header } of headers) {
    // The first page may have given the NIT of the buyer.
    const corrects = !!out.seller && !!seller && givesSupplierNit(out.seller, seller);
    if (seller) out.seller = out.seller ? joinSupplierNit(out.seller, seller) : seller;
    for (const [key, value] of Object.entries(header) as [PurchaseHeaderKey, HeaderValue][]) {
      const known = out[key];
      if (!known || (key === 'nit' && corrects && !known.assigned) || (value.assigned && !known.assigned) || (key === 'total' && value.assigned === known.assigned)) {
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
  is_manual?: boolean;
  locator?: string | null;
  /** What its header prints apart from the lines. */
  figures?: PrintedFigures;
  /** The `document_total` card of its document (u4-03), when it holds the load, and how many lines it adds up. */
  held?: { total: string; lines: unknown } | null;
  /** Titles of its columns, by field (or `#position` without one). */
  titles?: ReadonlyMap<string, string>;
  /** Where the discount of its lines is written. */
  discount_cell?: CellPlace | null;
  /** The person chose the column of the rate. */
  tax_by_person?: boolean;
  /** Columns of a tax that no field took: a line only loads one, the INC or the VAT. */
  unread_taxes?: readonly (CellPlace & { title: string })[];
}

interface CellPlace {
  ref: string;
  layout: CompiledLayout;
}

/** Page of the document the table was read from (or written by hand for); `null` = a sheet. */
const pageOf = ({ table_key, is_manual, locator }: PurchaseTable): number | null =>
  documentTablePage({ table_key, is_manual: is_manual ?? false, locator });

/** Page and position of a table of the document readers (`ai-p2-t1`, `p2t1`); sheets keep their id. */
function tableOrder(table: PurchaseTable): number[] {
  const page = pageOf(table);
  const position = page === null || table.is_manual ? null : /t(\d+)$/.exec(table.table_key);
  return [page ?? 0, position ? Number(position[1]) : 0, Number(table.id)];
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
  /** Discount of the whole line, in money. */
  discount: number;
  /** As the invoice prints it; only provenance: `discount` is what counts. */
  discount_percentage: number | null;
  /** Nothing in the line says whether its figures already have the discount off: the total of the invoice tells. */
  doubt: DiscountDoubt | null;
  /** Percentage (19 = 19 %); `null` when the invoice does not say it, or does not say of which tax. */
  tax_rate: number | null;
  /** The tax the invoice names, when it is not the VAT. */
  tax_type: NamedTax | null;
  /** Printed rate that does not travel: nobody knows of which tax it is. */
  unnamed_rate: number | null;
  /** Printed total of the line. */
  amount: number | null;
  issues: ImportRowIssue[];
}

/** Two readings of the discount of a line; the line itself takes nothing off and says its doubt. */
interface DiscountDoubt {
  /** `cost`: there is a unit cost and the line total ignores the discount; `amount`: there is only the line total. */
  of: 'cost' | 'amount';
  as_read: PurchaseLine;
  other: PurchaseLine;
}

type NamedTax = 'inc' | 'icui';

const VAT_RATES = [0, 5, 19];
/** The ones there are in Colombia: «80» under «Impoconsumo» is money. */
const INC_RATES = [0, 2, 4, 8, 16];

type SaidTax = NamedTax | 'iva' | 'other';

/** Every tax a text names; «Rete IVA» is a withholding, not the VAT. */
function taxesIn(value: string | null | undefined): Set<SaidTax> {
  const key = headerKey((value ?? '').replace(/\d+(?:[.,]\d+)?|%/g, ' ')).replace(/\bret(?:e|encion(?:es)?)(?: (?:de|del|en|la|iva|ica|inc|fuente))*\b/g, 'retefuente');
  const names: readonly [SaidTax, RegExp][] = [
    ['icui', /\bicui\b/],
    ['inc', CONSUMPTION_TAX],
    ['iva', /\biva\b/],
    ['other', /\b(ibua|ica|rete\w*|bolsas?)\b/],
  ];
  return new Set(names.filter(([, pattern]) => pattern.test(key)).map(([name]) => name));
}

/** «INC», «Impoconsumo (%)», «IVA» → which tax the text names; `null` = none (or just «Impuesto»), or several («IVA/INC»): it does not say which. */
function taxNamed(value: string | null | undefined): SaidTax | null {
  const names = [...taxesIn(value)];
  return names.length === 1 ? names[0] : null;
}

const TAX_NAMES: Record<SaidTax, string> = { inc: 'INC', icui: 'ICUI', iva: 'IVA', other: 'impuesto' };

/** «Excluido», «Exento de IVA»: the line pays no VAT. */
const NO_VAT = /^(iva )?(excluid[oa]s?|exent[oa]s?)( (de )?iva)?$/;

/** «8 % INC» → 8, «Excluido» → 0; what the cell says besides the figure is read by {@link taxNamed}. */
function rateOf(value: unknown): number | null | 'invalid' {
  const plain = number(value);
  if (plain !== 'invalid') return plain;
  const figures: string[] = String(value).match(/\d+(?:[.,]\d+)?/g) ?? [];
  if (figures.every((figure) => Number(figure.replace(',', '.')) === 0) && NO_VAT.test(headerKey(String(value).replace(/[\d.,%]+/g, ' ')))) return 0;
  return figures.length === 1 && taxesIn(String(value)).size > 0 ? number(figures[0]) : 'invalid';
}

/** A discount cell: «-» and «N/A» say there is none, and «$ -1.000» only that it is taken off. */
function discountOf(value: unknown): number | null | 'invalid' {
  const said = text(value);
  if (said && /^([-–—−]+|n\s*[./]?\s*a\.?)$/i.test(said)) return null;
  const plain = number(value);
  return plain === 'invalid' && /^\$\s*[-–−]\s*\d/.test(String(said)) ? number(String(said).replace(/[-–−]\s*/, '')) : plain;
}

/** «8.000» or «80» under «Impoconsumo»: neither the cell nor the title says that it is a rate. */
const isBareInc = (cell: unknown, title: string | undefined): boolean =>
  taxNamed(title) === 'inc' && (taxNamed(text(cell)) ?? 'inc') === 'inc' && !/%|porc|tarifa|tasa/i.test(`${text(cell) ?? ''} ${title}`);

/**
 * Tables whose «Impoconsumo» is money: some line of the invoice has there more
 * than 100, so an 80 next to an 8.000 is money too. What the person chose stays
 * a rate.
 */
function inMoneyTaxes({ tables, rows }: Pick<PurchaseDocument, 'tables' | 'rows'>): ReadonlySet<string> {
  const titles = new Map(tables.filter((t) => !t.tax_by_person).map((t) => [t.id, t.titles?.get('tax_rate')]));
  const charged = new Set<string>();
  for (const { table_id, data } of rows) {
    const title = titles.get(table_id);
    const rate = rateOf(data.tax_rate);
    if (isBareInc(data.tax_rate, title) && typeof rate === 'number' && rate > 100) charged.add(headerKey(title as string));
  }
  return new Set([...titles].filter(([, title]) => title && charged.has(headerKey(title))).map(([id]) => id));
}

const round100 = (value: number): number => round(value * 100, 4);

/** What is known of a line besides its data. */
export interface PurchaseLineSource {
  /** Title of the column of the rate: «INC» names the tax. */
  tax_title?: string;
  /** That column holds what was charged, not a rate ({@link inMoneyTaxes}). */
  tax_in_money?: boolean;
  /** The person chose that column: its figures are a rate. */
  tax_by_person?: boolean;
  /** Read from a page, where a figure is what is printed; in a sheet «0,1» may be 10 %. */
  page?: boolean;
  /** «10 %» or «$ 50» in the cell of the discount: the staging keeps only the figure. */
  discount_sign?: DiscountSign | null;
  /** Title of the column of the discount: «% Dcto» says that its figures are percentages. */
  discount_title?: string;
  /** Title of the column of the discount in money: «Total descuento» is of the whole line. */
  discount_amount_title?: string;
}

type DiscountSign = 'percent' | 'money';

/** The sign a discount is written with; `null` = just a figure. */
function discountSign(value: unknown): DiscountSign | null {
  const said = text(value) ?? '';
  if (/%\s*$/.test(said)) return 'percent';
  return /\$|\b(cop|pesos)\b/i.test(said) ? 'money' : null;
}

const PERCENT_TITLE = /%|porc|\btasa\b/i;

/** Doubts of how a discount was read, which the total of the invoice settles. */
const DISCOUNT_READING_CODES: readonly string[] = ['discount_rate_unclear', 'discount_percent_assumed', 'discount_unit_unclear', 'discount_disagrees'];

/** Reads one line; the product comes later. A line with an error keeps zeros. */
export function readPurchaseLine(data: Record<string, unknown> | null | undefined, { tax_title, tax_in_money, tax_by_person, page, discount_sign, discount_title, discount_amount_title }: PurchaseLineSource = {}): PurchaseLine {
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
  const isMoney = (value: number | null | 'invalid'): value is number => typeof value === 'number' && value >= 0;
  const cost = number(row.unit_cost);
  const amount = number(row.amount);
  const units = validQuantity ? (quantity as number) : 0;
  if (cost !== null && !isMoney(cost)) {
    issues.push(issue('unit_cost', 'invalid', 'El costo unitario debe ser un número mayor o igual a 0'));
  }
  if (amount !== null && !isMoney(amount)) {
    issues.push(issue('amount', 'invalid', 'El total de la línea debe ser un número mayor o igual a 0'));
  }
  if (cost === null && amount === null) {
    issues.push(issue('unit_cost', 'required', 'Falta el costo unitario o el total de la línea'));
  }
  let unitCost = isMoney(cost) ? cost : cost === null && isMoney(amount) && units > 0 ? round(amount / units, 4) : 0;
  if (unitCost > MAX_UNIT_COST) {
    issues.push(issue('unit_cost', 'too_large', `El costo unitario (${money(unitCost)}) pasa del máximo de una orden de compra: ${money(Math.floor(MAX_UNIT_COST))}`));
    unitCost = 0;
  }
  const value = unitCost * units;
  if (value > MAX_MONEY || (isMoney(amount) && amount > MAX_MONEY)) {
    issues.push(issue('amount', 'too_large', `El total de la línea pasa del máximo de una orden de compra: ${money(MAX_MONEY)}`));
  }

  // Tax.
  let rate = rateOf(row.tax_rate);
  // A percentage cell of a sheet may arrive as a fraction (0,19): no tax is under 1 %.
  if (typeof rate === 'number' && rate > 0 && rate < 1) rate = round100(rate);
  const named = taxNamed(text(row.tax_rate)) ?? taxNamed(text(row.tax_type)) ?? taxNamed(tax_title);
  if (typeof rate === 'number' && named === 'inc' && !tax_by_person && isBareInc(row.tax_rate, tax_title) && (tax_in_money || !INC_RATES.includes(rate))) {
    if (rate !== 0) issues.push(issue('tax_rate', 'tax_left_out', `La factura trae «${money(rate)}» en «${tax_title}» y no es una tarifa: la línea se carga sin ese impuesto. Revísalo en Compras`, 'warning'));
    rate = null;
  }
  if (rate === 'invalid' || (rate !== null && (rate < 0 || rate > 100))) {
    issues.push(issue('tax_rate', 'invalid', `El ${TAX_NAMES[named ?? 'iva']} debe ser un porcentaje entre 0 y 100`));
    rate = null;
  }
  const own = named === 'inc' || named === 'icui' ? named : null;
  // 0 % of another tax does not say that the line has no VAT.
  const travels = rate !== null && (rate === 0 ? own === null && named !== 'other' : own !== null || (named !== 'other' && VAT_RATES.includes(rate)));
  if (rate !== null && rate !== 0 && !travels) {
    const why = named === 'other' ? 'es de un impuesto que la importación no carga' : named === 'iva' ? 'no es una tarifa de IVA' : 'no es una tarifa de IVA y la factura no dice qué impuesto es';
    issues.push(issue('tax_rate', 'tax_rate_unusual', `${money(rate)} % ${why}: la línea se carga sin impuesto. Confírmalo en Compras`, 'warning'));
  }

  // Discount and printed total of the line.
  const withTax = (net: number): number[] => [net, net * (1 + ((rate as number | null) ?? 0) / 100)];
  /** How far the printed total of the line is from `net`, with or without its tax. */
  const gap = (net: number): number => (isMoney(amount) ? Math.min(...withTax(net).map((expected) => Math.abs(expected - amount))) : Infinity);
  const says = (net: number): boolean => gap(net) <= 1;
  const percent = discountOf(row.discount_percentage);
  const inMoney = discountOf(row.discount_amount);
  const sign = discount_sign ?? discountSign(row.discount_percentage);
  const signed = sign === 'percent';
  const taken = (share: number): number => round((value * share) / 100, 2);
  /** «Descuento 100» of 10 × 1.000 = 9.000: only the line total tells that it is of each unit. */
  const isPerUnit = (figure: number): boolean => isMoney(cost) && units > 1 && says(value - figure * units) && gap(value - figure * units) < gap(value - figure);
  /** Money taken off once, although nothing says that it is not of each unit. */
  const askUnit = (field: string, figure: number, title: string | undefined): void => {
    const whole = round(figure * units, 2);
    if (amount !== null || !isMoney(cost) || units <= 1 || value === 0 || whole > value || /\btotal\b/i.test(title ?? '')) return;
    issues.push(issue(field, 'discount_unit_unclear', `El descuento de ${money(figure)} se resta una sola vez y la factura no aclara si es por unidad: revisa que no sean ${money(whole)}`, 'warning'));
  };
  let discount = 0;
  let discountPercentage: number | null = null;
  if (percent === 'invalid') issues.push(issue('discount_percentage', 'invalid', 'El descuento debe ser un porcentaje entre 0 y 100'));
  if (inMoney === 'invalid') issues.push(issue('discount_amount', 'invalid', 'El descuento debe ser un número'));
  if (typeof inMoney === 'number' && inMoney !== 0) {
    // Many invoices print it with a minus sign.
    const figure = round(Math.abs(inMoney), 2);
    const whole = round(figure * units, 2);
    discount = isPerUnit(figure) ? whole : figure;
    if (typeof percent === 'number' && percent !== 0 && Math.abs(percent) <= 100 && sign !== 'money') {
      const share = Math.abs(percent);
      const shares = share < 1 && !signed ? [share, round100(share)] : [share];
      const off = (money: number): number => Math.min(...shares.map((candidate) => Math.abs(taken(candidate) - money)));
      // «10 %» and «100» of 10 × 1.000: the percentage says that the money is of each unit.
      if (amount === null && isMoney(cost) && units > 1 && off(whole) <= 1 && off(whole) < off(figure)) discount = whole;
      discountPercentage = shares.find((candidate) => Math.abs(taken(candidate) - discount) === off(discount)) ?? share;
      // «33 %» may be the rounding of what was taken off.
      if (amount === null && value > 0 && off(discount) > Math.max(1, value * 0.005)) {
        issues.push(issue('discount_amount', 'discount_disagrees', `El descuento dice ${percentText(discountPercentage)} % (${money(taken(discountPercentage))}) y también ${money(figure)}: no coinciden y se restan ${money(discount)}. Revísalo`, 'warning'));
      }
    } else if (discount === figure) askUnit('discount_amount', figure, discount_amount_title);
  } else if (typeof percent === 'number' && percent !== 0 && sign === 'money') {
    const figure = round(Math.abs(percent), 2);
    discount = isPerUnit(figure) ? round(figure * units, 2) : figure;
    if (discount === figure) askUnit('discount_percentage', figure, discount_title);
  } else if (typeof percent === 'number' && percent !== 0) {
    const figure = Math.abs(percent);
    const percentTitle = PERCENT_TITLE.test(discount_title ?? '');
    let share = figure;
    // A sheet keeps «100 %» as 1.
    const isWhole = figure === 1 && !page && (amount === null || says(0));
    if ((figure < 1 || isWhole) && !signed) {
      // «0,5» is 0,5 % or, in a sheet, 50 %: the total of the line tells.
      const fits = [figure, round100(figure)].filter((candidate) => says(value - taken(candidate)));
      const read = page || isWhole ? figure : round100(figure);
      share = fits.length === 1 ? fits[0] : read;
      if (fits.length !== 1 && isMoney(cost) && value > 0) {
        const other = share === figure ? round100(figure) : figure;
        issues.push(issue('discount_percentage', 'discount_rate_unclear', `El descuento dice «${percentText(figure)}» y se tomó como ${percentText(share)} %: revisa que no sea ${percentText(other)} %`, 'warning'));
      }
    }
    // «Descuento: 1.000» is money; up to 100 the line total tells which one it is.
    const fits = says(value - taken(share));
    // In a currency with cents both may be within the margin: the nearest one.
    const isPlainMoney = isMoney(cost) && says(value - figure) && (!fits || (!percentTitle && gap(value - figure) < gap(value - taken(share))));
    if (!signed && !fits && isPerUnit(figure)) discount = round(figure * units, 2);
    else if (!signed && (figure > 100 || isPlainMoney)) {
      discount = round(figure, 2);
      askUnit('discount_percentage', discount, discount_title);
    } else if (share > 100) issues.push(issue('discount_percentage', 'invalid', 'El descuento debe ser un porcentaje entre 0 y 100'));
    else {
      [discount, discountPercentage] = [taken(share), share];
      // Without a line total nothing says that «50» is not money.
      if (!signed && figure >= 1 && !isWhole && amount === null && isMoney(cost) && value > 0 && !percentTitle) {
        issues.push(issue('discount_percentage', 'discount_percent_assumed', `El descuento dice «${percentText(figure)}» sin decir si es porcentaje o dinero: se tomó como ${percentText(share)} % (${money(discount)}). Revisa que no sean ${money(figure)} pesos`, 'warning'));
      }
    }
    if (share === 100 && discount === value && value > 0 && isMoney(amount) && amount > 1) {
      issues.push(issue('discount_percentage', 'invalid', `Un descuento de 100 % deja la línea en 0 y la factura dice ${money(amount)}: corrígelo`));
    }
  }
  // Nothing to take off a line that costs 0.
  if (value === 0) [discount, discountPercentage] = [0, null];
  // Without a unit cost, the line total may have the discount off or not.
  const pending = discount > 0 && !isMoney(cost) ? { discount, discount_percentage: discountPercentage } : null;
  if (pending) [discount, discountPercentage] = [0, null];
  if (Math.max(discount, pending?.discount ?? 0) > value + 0.005) {
    issues.push(issue('discount_amount', 'too_large', `El descuento (${money(pending?.discount ?? discount)}) es mayor que el valor de la línea (${money(value)})`));
    discount = 0;
  }
  let unclear = false;
  if (isMoney(cost) && isMoney(amount) && units > 0 && unitCost === cost && !says(value - discount)) {
    unclear = discount > 0 && says(value);
    issues.push(
      issue(
        'amount',
        'line_total_mismatch',
        unclear
          ? `El total de la línea (${money(amount)}) no resta el descuento de ${money(discount)}; se carga con el descuento`
          : `Cantidad por costo${discount > 0 ? ' menos el descuento' : ''} da ${money(value - discount)} y la factura dice ${money(amount)}; se carga ${discount > 0 ? 'lo primero' : 'cantidad por costo'}`,
        'warning',
      ),
    );
  }
  const line: PurchaseLine = {
    sku,
    barcode,
    name,
    quantity: units,
    unit_cost: unitCost,
    discount,
    discount_percentage: discountPercentage,
    doubt: null,
    tax_rate: travels ? (rate as number) : null,
    tax_type: travels ? own : null,
    unnamed_rate: travels ? null : (rate as number | null),
    amount: isMoney(amount) ? amount : null,
    issues,
  };
  const unsureOf = (what: string, off: number): ImportRowIssue =>
    issue(
      'amount',
      'discount_unsure',
      `No se sabe si ${what} ya trae el descuento de ${money(off)}, y el total de la factura no lo confirma: se carga sin restarlo. Revísalo`,
      'warning',
    );
  if (unclear) {
    // Taking it off would load less than what the line says: only the total of the invoice can tell to.
    const plain = withoutDiscount(line);
    const own = plain.issues.filter((i) => i.code !== 'discount_in_cost' && !DISCOUNT_READING_CODES.includes(i.code));
    return { ...plain, issues: [...own, unsureOf('el costo', discount)], doubt: { of: 'cost', as_read: line, other: plain } };
  }
  if (!pending || hasError(issues)) return line;
  const inCost = issue('amount', 'discount_in_cost', 'El costo sale del total de la línea, que ya trae el descuento: no se resta otra vez', 'warning');
  return {
    ...line,
    issues: [...issues, unsureOf('el total de la línea', pending.discount)],
    doubt: { of: 'amount', as_read: { ...line, issues: [...issues, inCost] }, other: { ...line, ...pending } },
  };
}

/** The cost already had the discount: taking it off again would load less than what was invoiced. */
function withoutDiscount(line: PurchaseLine): PurchaseLine {
  const told = issue('discount_percentage', 'discount_in_cost', 'El costo de la factura ya trae el descuento: no se resta otra vez', 'warning');
  return {
    ...line,
    discount: 0,
    discount_percentage: null,
    issues: line.issues.map((i) => (i.code === 'line_total_mismatch' ? told : i)),
  };
}

type PricedLine = Pick<PurchaseLine, 'quantity' | 'unit_cost' | 'tax_rate'> & { discount?: number };

const lineNet = (line: PricedLine): number => line.quantity * line.unit_cost - (line.discount ?? 0);

/**
 * Whether the unit costs already include the VAT, from the printed total:
 * only when it equals the sum as is and not the sum plus taxes.
 */
export function purchaseTotals(
  lines: readonly PricedLine[],
  printed: number | null,
): { includes_tax: boolean; total: number; matches: boolean } {
  const net = lines.reduce((sum, l) => sum + lineNet(l), 0);
  const gross = lines.reduce((sum, l) => sum + lineNet(l) * (1 + (l.tax_rate ?? 0) / 100), 0);
  const margin = Math.max(1, lines.length);
  const near = (value: number): boolean => printed !== null && Math.abs(value - printed) <= margin;
  if (near(gross) || !near(net)) return { includes_tax: false, total: gross, matches: printed === null || near(gross) };
  return { includes_tax: true, total: net, matches: true };
}

/**
 * {@link purchaseTotals} knowing the charges the invoice prints: a general
 * discount or a withholding worth just what the VAT is does not mean that the
 * costs already include it.
 */
function documentTotals(lines: readonly PurchaseLine[], printed: number | null, figures: PrintedFigures): ReturnType<typeof purchaseTotals> {
  const totals = purchaseTotals(lines, printed);
  if (printed === null || !totals.includes_tax) return totals;
  const { total } = purchaseTotals(lines, null);
  const less = ownCharges(lines, figures).filter((c) => !c.tax && c.amount < 0);
  return explainTotal(printed, total, less, marginOf(lines)) ? { includes_tax: false, total, matches: false } : totals;
}

/**
 * «Total 100.000 · IVA 19.000 · Total a pagar 119.000»: the first one is the
 * sum before the VAT, not costs that include it, when another printed total
 * is the sum with the taxes (and what is charged or taken off apart).
 */
function totalWithTaxes(lines: readonly PurchaseLine[], printed: number, others: readonly number[], figures: PrintedFigures): number {
  const read = settleDiscounts(lines, printed, figures);
  if (!documentTotals(read, printed, figures).includes_tax) return printed;
  const { total } = purchaseTotals(read, null);
  const apart = ownCharges(read, figures).filter((c) => !c.tax);
  return others.find((other) => other !== printed && explainTotal(other, total, apart, marginOf(read)) !== null) ?? printed;
}

// ─── Printed total and charges ──────────────────────────────────────────────

/** «Descuento: 10.000», «Flete: 5.000»; what is taken off is negative. */
interface PrintedCharge {
  label: string;
  amount: number;
  discount: boolean;
  tax: boolean;
  /** «Descuento: 10 %»: `amount` is that percentage until the lines give its value ({@link ownCharges}). */
  percent?: boolean;
  /** What is left of a printed discount without the ones of the lines is just how it was rounded. */
  rounding?: boolean;
}

interface PrintedFigures {
  totals: number[];
  charges: PrintedCharge[];
}

/** Charges tried together to explain a total; an invoice never prints this many. */
const MAX_CHARGES = 10;

const isPercent = (value: string): boolean => /%\s*$/.test(value);

/** Totals and charges of some printed «label: figure» pairs. */
function readFigures(pairs: readonly { label: string; value: string }[]): PrintedFigures {
  const out: PrintedFigures = { totals: [], charges: [] };
  for (const { label, value } of pairs) {
    const kind = summaryKind(label);
    const amount = kind ? printedAmount(value) : null;
    if (!kind || !amount || kind === 'count' || kind === 'subtotal') continue;
    if (kind === 'total') {
      out.totals.push(amount);
      continue;
    }
    const less = kind === 'discount' || kind === 'withholding';
    // An advance already paid is taken off the total too, but it is no discount.
    const discount = kind === 'discount' && /\b(desc|dcto|dto)/.test(labelKey(label));
    const percent = isPercent(value);
    // «IVA: 19 %» is a rate, not 19 pesos.
    if (percent && !discount) continue;
    out.charges.push({
      label,
      amount: less ? -Math.abs(amount) : amount,
      discount,
      tax: kind === 'tax',
      ...(percent ? { percent } : {}),
    });
  }
  return out;
}

/** The figures of a stored header, with the names the document gives them. */
function headerFigures(stored: unknown): PrintedFigures {
  const record = asRecord(stored);
  const detected = [stored, record.detected, record.fields].find(Array.isArray) as unknown[] | undefined;
  return readFigures(
    (detected ?? []).map(asRecord).map((pair) => ({
      label: [text(pair.label), text(pair.key)].find((label) => label && summaryKind(label)) ?? '',
      value: text(pair.value) ?? '',
    })),
  );
}

/** A row left out of the lines that prints a charge: «Descuento comercial | | | 10.000». */
function rowFigures(raw: unknown): PrintedFigures {
  const edits = asRecord(asRecord(raw).edits);
  const cells = (Array.isArray(asRecord(raw).cells) ? (asRecord(raw).cells as unknown[]) : []).map((cell, i) => text(edits[String(i)] ?? cell) ?? '');
  const at = cells.findIndex((cell) => summaryKind(cell) !== null);
  const said = at < 0 ? [] : cells.slice(at + 1).reverse().filter((cell) => printedAmount(cell) !== null);
  const value = said.find((cell) => !isPercent(cell)) ?? said[0];
  return value ? readFigures([{ label: cells[at], value }]) : { totals: [], charges: [] };
}

/** The difference the check of the document (u4-03) left in the header and asks about; `null` = it holds nothing. */
function heldTotal(stored: unknown): PurchaseTable['held'] {
  const total = asRecord(asRecord(asRecord(stored).check).total);
  return total.balanced === false ? { total: JSON.stringify(total), lines: total.line_count } : null;
}

/**
 * Figures of an invoice apart from its lines: its headers, the rows left out
 * and the box of totals. A copy says them again, or misreads them: not read.
 */
function documentFigures({ tables, rows, raws, excluded }: PurchaseDocument, asideTables: ReadonlyMap<string, PurchaseAside>): PrintedFigures {
  const own = tables.filter((t) => asideTables.get(t.id) !== 'copy');
  const ids = new Set(own.map((t) => t.id));
  return joinFigures([
    ...own.flatMap((t) => t.figures ?? []),
    ...excluded.filter((row) => ids.has(row.table_id)).map((row) => rowFigures(row.raw)),
    ...rows.filter((row) => asideTables.get(row.table_id) === 'box').map((row) => rowFigures(raws.get(row.id))),
  ]);
}

/** A cell of the row as the file, or the person, wrote it. */
function writtenCell(rowRef: string, raw: unknown, at: CellPlace): unknown {
  const stored = { ...asRecord(raw), cells: Array.isArray(asRecord(raw).cells) ? asRecord(raw).cells : [] } as StagingRaw;
  const edited = stored.edits?.[at.ref];
  if (edited !== undefined) return edited;
  const whole = /^\d+$/.test(at.ref) && !at.layout.splits.some((op) => String(op.col) === at.ref);
  return whole ? fileCells(stored, at.layout)[Number(at.ref)] : layoutRow(rowRef, stored, at.layout)?.[at.ref];
}

/**
 * «Impoconsumo: 500» next to «IVA: 19», or the other way: the line takes one tax
 * and says the one it leaves out. «Valor INC» next to «INC %» leaves none.
 */
function unreadTaxes(row: Pick<ImportStagingRow, 'row_ref'>, raw: unknown, { unread_taxes = [] }: PurchaseTable, line: PurchaseLine): ImportRowIssue[] {
  const loadsInc = line.tax_type === 'inc' && !!line.tax_rate;
  return unread_taxes.flatMap((at) => {
    if (loadsInc && isTaxColumn(at.title, 'inc')) return [];
    const said = text(writtenCell(row.row_ref, raw, at));
    if (!said || !/[1-9]/.test(said)) return [];
    return [issue(undefined, 'tax_left_out', `La factura trae «${said}» en «${at.title}» y esa columna no se carga en la orden: revísalo en Compras`, 'warning')];
  });
}

/** The same figure in the header and in the table, or on two pages, is one. */
function joinFigures(all: readonly PrintedFigures[]): PrintedFigures {
  const charges = all.flatMap((f) => f.charges);
  const key = (c: PrintedCharge): string => `${c.discount}:${c.tax}:${c.percent ?? false}:${c.amount}`;
  return {
    totals: [...new Set(all.flatMap((f) => f.totals))],
    charges: charges.filter((c, i) => charges.findIndex((other) => key(other) === key(c)) === i).slice(0, MAX_CHARGES),
  };
}

/** The fewest charges that bring `lines` to `total`; `null` when none do. */
function explainTotal(total: number, lines: number, charges: readonly PrintedCharge[], margin: number): PrintedCharge[] | null {
  const subsets = Array.from({ length: 1 << charges.length }, (_, mask) => charges.filter((_c, i) => mask & (1 << i)));
  return (
    subsets
      .sort((a, b) => a.length - b.length)
      .find((used) => Math.abs(total - lines - used.reduce((sum, c) => sum + c.amount, 0)) <= margin) ?? null
  );
}

/** Charges that explain a total; `before_tax` = counted from the lines without their tax. */
interface Explained {
  used: PrintedCharge[];
  before_tax: boolean;
}

/** A difference of rounding: one peso per line. */
const marginOf = (lines: readonly PurchaseLine[]): number => Math.max(1, lines.length);

/**
 * The charges in money. «Total descuentos» of discounts each line already
 * brings is not another one, and neither is «10 %» next to its own value.
 * `general`: the one printed adds a general discount to the ones of the lines
 * (1.500 = 1.000 + 500), or is the same percentage once more.
 */
function ownCharges(lines: readonly PurchaseLine[], { charges }: PrintedFigures, general = false): PrintedCharge[] {
  const margin = marginOf(lines);
  const own = lines.reduce((sum, l) => sum + l.discount, 0);
  const net = lines.reduce((sum, l) => sum + lineNet(l), 0);
  const isOwn = (amount: number): boolean => own > 0 && Math.abs(own + amount) <= margin;
  const inMoney = charges
    .filter((c) => !c.percent && !(c.discount && isOwn(c.amount)))
    .map((c) => {
      if (!general || !c.discount || own <= 0 || own + c.amount >= 0) return c;
      const rest = round(c.amount + own, 2);
      // As far as the check of the document lets a rounded percentage go.
      return { ...c, amount: rest, rounding: -rest <= Math.min(own / 2, Math.max(5, (net + own) * 0.005)) };
    });
  const shares = charges.flatMap((c) => {
    if (!c.percent || (!general && isOwn((c.amount * (net + own)) / 100))) return [];
    const amount = round((c.amount * net) / 100, 2);
    return charges.some((other) => !other.percent && other.discount && Math.abs(other.amount - amount) <= margin) ? [] : [{ ...c, amount }];
  });
  return [...inMoney, ...shares];
}

/**
 * What the discounts of the lines add up to, with the ones that were not taken
 * off because the cost may already have them (0 = no line is in doubt). `gross`:
 * worked out from the price before it, 10 % of 1.000 and not of 900.
 */
function doubtedDiscount(lines: readonly PurchaseLine[], gross: boolean): number {
  if (!lines.some((l) => l.doubt)) return 0;
  return lines.reduce((sum, { doubt, discount, discount_percentage: own }) => {
    const said = doubt && (doubt.of === 'cost' ? doubt.as_read : doubt.other);
    if (!said) return sum + discount;
    const share = said.discount_percentage ?? own ?? 0;
    return sum + (gross && share > 0 && share < 100 ? (said.discount * 100) / (100 - share) : said.discount);
  }, 0);
}

/** The charges between the lines and `total`: from the lines with their tax, before it, or with the discount taken off before it. */
function explainPrinted(lines: readonly PurchaseLine[], whole: number, total: number, charges: readonly PrintedCharge[]): Explained | null {
  const margin = marginOf(lines);
  const net = lines.reduce((sum, l) => sum + lineNet(l), 0);
  const direct = explainTotal(total, whole, charges, margin);
  if (direct) return { used: direct, before_tax: false };
  const plain = explainTotal(total, net, charges, margin);
  if (plain) return { used: plain, before_tax: true };
  const share = net > 0 ? whole / net : 1;
  const scaled = charges.map((c) => (c.discount ? { ...c, amount: c.amount * share } : c));
  const used = explainTotal(total, whole, scaled, margin);
  return used && { used: used.map((c) => charges[scaled.indexOf(c)]), before_tax: false };
}

/**
 * The lines, with each discount in doubt read the way that brings them to the
 * printed total with the fewest charges. When neither does, they stay as they
 * are, saying their doubt.
 */
function settleDiscounts(lines: readonly PurchaseLine[], printed: number | null, figures: PrintedFigures): readonly PurchaseLine[] {
  const kinds = new Set(lines.flatMap((l) => (l.doubt ? [l.doubt.of] : [])));
  if (printed === null) return lines;
  if (kinds.size === 0) return nearestDiscounts(lines, printed, figures);
  const flips = ([[], ['cost'], ['amount'], ['cost', 'amount']] as DiscountDoubt['of'][][]).filter((of) => of.every((kind) => kinds.has(kind)));
  let best: { charges: number; lines: readonly PurchaseLine[] } | null = null;
  for (const flipped of flips) {
    const read = lines.map((l) => (l.doubt ? (flipped.includes(l.doubt.of) ? l.doubt.other : l.doubt.as_read) : l));
    const totals = documentTotals(read, printed, figures);
    const charges = totals.matches ? 0 : explainPrinted(read, totals.total, printed, ownCharges(read, figures))?.used.length;
    if (charges !== undefined && (!best || charges < best.charges)) best = { charges, lines: read };
  }
  return nearestDiscounts(best?.lines ?? lines, printed, figures);
}

/**
 * «Descuento: 1» of 10 × 1,00 with «Total: 9,00»: in a currency with cents, 1 %
 * and 1 are both within the margin of the printed total. The nearest one wins.
 */
function nearestDiscounts(lines: readonly PurchaseLine[], printed: number, figures: PrintedFigures): readonly PurchaseLine[] {
  const asMoney = lines.map((l) => {
    const isAssumed = l.discount_percentage !== null && l.issues.some((i) => i.code === 'discount_percent_assumed');
    return isAssumed && l.discount_percentage! <= l.quantity * l.unit_cost ? { ...l, discount: l.discount_percentage!, discount_percentage: null } : l;
  });
  if (asMoney.every((l, i) => l === lines[i])) return lines;
  const [asShare, asIs] = [lines, asMoney].map((read) => documentTotals(read, printed, figures));
  const nearer =
    asShare.matches && asIs.matches && asShare.includes_tax === asIs.includes_tax && Math.abs(asIs.total - printed) < Math.abs(asShare.total - printed);
  return nearer ? asMoney : lines;
}

/** The printed total agrees with how the discounts were read: nothing to check in them. */
function confirmDiscounts(lines: readonly PurchaseLine[], totals: { total: number; matches: boolean }, printed: number | null, figures: PrintedFigures): readonly PurchaseLine[] {
  const asks = (i: ImportRowIssue): boolean => DISCOUNT_READING_CODES.includes(i.code);
  if (printed === null || !lines.some((l) => l.issues.some(asks))) return lines;
  if (!totals.matches && !explainPrinted(lines, totals.total, printed, ownCharges(lines, figures))) return lines;
  return lines.map((l) => (l.issues.some(asks) ? { ...l, issues: l.issues.filter((i) => !asks(i)) } : l));
}

/** Lines of one invoice against what it prints. */
interface TotalScope {
  /** Every line of the invoice, the ones left out of the order included. */
  lines: readonly PurchaseLine[];
  /** Of all those lines. */
  totals: { includes_tax: boolean; total: number; matches: boolean };
  /** What the order is worth. */
  loaded: number;
  /** Lines the person left out of the order. */
  left_out: number;
  printed: number | null;
  figures: PrintedFigures;
  /** Printed total of each page that has lines. */
  pages: readonly (number | null)[];
  /** The `document_total` card is open for all those pages: it asks, and holds the load. */
  held: boolean;
  /** «1 y 2»: pages with the same lines that the person said are not copies. */
  alike: string | null;
}

/**
 * What the total of the order leaves out of the printed one, comparing every
 * line of the invoice. A difference nothing explains is only kept quiet when
 * the check of the document (u4-03) did open its card for these pages
 * (`held`); it is never guessed here. That check compares all the lines too,
 * so it says nothing of the ones the order leaves out: that is said here.
 */
function totalNotice({ lines, totals, loaded, left_out, printed, figures, pages, held, alike }: TotalScope): ImportRowIssue | null {
  const margin = marginOf(lines);
  const ownTax = totals.total - lines.reduce((sum, l) => sum + lineNet(l), 0);
  const charges = ownCharges(lines, figures);
  const orderIs = `la orden se carga por ${money(loaded)}`;
  const outside = left_out > 0 ? `Sin ${left_out === 1 ? 'la línea que queda fuera' : `las ${left_out} líneas que quedan fuera`}, ${orderIs}${printed === null ? '' : ` y la factura dice ${money(printed)}`}` : null;
  const notice = (code: string, said: readonly (string | null)[]): ImportRowIssue | null => {
    const all = [...said, outside].filter((part): part is string => part !== null);
    return all.length > 0 ? issue('amount', code, all.join('. '), 'warning') : null;
  };
  const leftOut = ({ used, before_tax }: Explained, total: number | null): ImportRowIssue | null => {
    const rounding = -used.filter((c) => c.rounding).reduce((sum, c) => sum + c.amount, 0);
    const discount = -used.filter((c) => c.discount && !c.rounding).reduce((sum, c) => sum + c.amount, 0);
    // Printed apart, but it is the tax the lines already carry.
    const taxes = before_tax && ownTax > 0 ? used.filter((c) => c.tax) : [];
    const printedTax = taxes.reduce((sum, c) => sum + c.amount, 0);
    const others = used.filter((c) => !c.discount && !taxes.includes(c));
    const said: string[] = [];
    if (rounding > 0) {
      said.push(`El descuento impreso y el de las líneas difieren en ${money(rounding)} por el redondeo${total === null || outside ? '' : `: ${orderIs} y la factura dice ${money(total)}`}`);
    }
    if (discount > 0) {
      said.push(
        `La factura trae un descuento general de ${money(discount)} que no es de ninguna línea: ${outside ? 'la orden no lo resta' : `${orderIs}, por encima de lo facturado`}. Ajústalo en Compras`,
      );
    }
    if (others.length > 0) {
      const list = others.map((c) => `«${c.label}» por ${money(Math.abs(c.amount))}`).join(', ');
      said.push(`La factura trae aparte ${list} y la orden no lo lleva${discount > 0 || total === null || outside ? '' : `: ${orderIs} y la factura dice ${money(total)}`}`);
    }
    // Only a total counted before the tax of the lines says anything of it; a
    // general discount lowers the printed one, so there only what is missing is told.
    if (before_tax && (printedTax - ownTax > margin || (discount === 0 && rounding === 0 && ownTax - printedTax > margin))) {
      said.push(
        taxes.length > 0
          ? `La factura trae ${money(printedTax)} de impuestos y sus líneas suman ${money(ownTax)}: revísalos en Compras`
          : `El total de la factura no incluye los ${money(ownTax)} de impuestos de sus líneas: revísalos en Compras`,
      );
    }
    if (used.some((c) => c.tax) && lines.every((l) => l.tax_rate === null)) said.push('Puede faltar el IVA: la factura no lo trae en cada línea');
    return notice(discount > 0 ? 'document_discount' : 'document_total_mismatch', said);
  };
  const explain = (total: number): Explained | null =>
    explainPrinted(lines, totals.total, total, charges) ?? explainPrinted(lines, totals.total, total, ownCharges(lines, figures, true));
  // Without a printed total, a line in doubt still says its discount: it is not a general one.
  const inDoubt = [doubtedDiscount(lines, false), doubtedDiscount(lines, true)].filter((off) => off > 0);
  const discounts = charges.filter((c) => c.discount && !inDoubt.some((off) => Math.abs(off + c.amount) <= margin));
  // Nothing to compare with: the row left out already says so.
  if (printed === null) return discounts.length > 0 ? leftOut({ used: discounts, before_tax: false }, null) : null;
  if (totals.matches) {
    // «Total 100 · Descuento 10 · Neto a pagar 90».
    const lower = figures.totals.filter((t) => t < totals.total - margin);
    const found = lower.map(explain).find((e) => e?.used.some((c) => c.discount));
    return found ? leftOut(found, null) : notice('document_total_mismatch', []);
  }
  const explained = explain(printed);
  if (explained && explained.used.length > 0) return leftOut(explained, printed);
  // The rate that does not travel explains it: its line says so.
  const full = lines.reduce((sum, l) => sum + lineNet(l) * (1 + (l.tax_rate ?? l.unnamed_rate ?? 0) / 100), 0);
  if (Math.abs(full - printed) <= margin) return notice('document_total_mismatch', []);
  if (held) return notice('document_total_mismatch', []);
  const hints = [`El total impreso (${money(printed)}) no coincide con la suma de las líneas (${money(totals.total)}); se carga la suma`];
  const told = pages.filter((page): page is number => page !== null);
  const times = Math.round(totals.total / printed);
  if (pages.length > 1 && told.length === pages.length) hints.push('Cada página imprime su propio total');
  else if (printed < totals.total) hints.push('Puede haber un descuento que la orden no trae');
  else if (lines.every((l) => l.tax_rate === null)) hints.push('Puede faltar el IVA: la factura no lo trae en cada línea');
  if (pages.length > 1) {
    const copies = new Set(told).size < told.length || (times > 1 && Math.abs(totals.total - times * printed) <= margin);
    if (alike) hints.push(`Las páginas ${alike} traen las mismas líneas: si una es copia de la otra, déjala por fuera`);
    else if (copies) hints.push('Si son el original y su copia, deja por fuera las páginas repetidas');
    else hints.push('Si el archivo trae varias facturas, súbelas en archivos separados');
  }
  return notice('document_total_mismatch', hints);
}

// ─── Pages that are not lines to add ────────────────────────────────────────

/** A freight or a bag without its quantity may be a line with an error. */
const BOX_KINDS: readonly (string | null)[] = ['tax', 'withholding', 'subtotal', 'total', 'discount'];
/** The whole label, not its first word: «Base líquida» is a product. */
const TAX_WORDS =
  /^((bienes|productos|servicios|operaciones|ventas|valor|total) )?(base|tarifa( general)?|gravad[oa]s?|exent[oa]s?|excluid[oa]s?|no gravad[oa]s?)( (de|del|iva|inc|impuestos?))*$/;
/** Titles of a table of merchandise, which may have a «Tarifa IVA» of its own. */
const LINE_TITLES = /\b(cantidad|cant|codigo|cod|sku|ref|referencia|producto|articulo|unitario)\b/;

const hasProduct = (row: ImportStagingRow): boolean => [row.data.sku, row.data.barcode, row.data.name].some((v) => text(v) !== null);
const hasQuantity = (row: ImportStagingRow): boolean => {
  const quantity = number(row.data.quantity);
  return typeof quantity === 'number' && quantity > 0;
};

/** «Subtotal», «Valor antes de IVA»: a line total that does not have its tax yet. */
const NET_TITLE = /\b(sub ?total|base|bruto|(antes de|sin) (iva|impuestos?))\b/;

/** Every word of «Impuesto · % · Valor»; its rows must name a tax besides. */
const TAX_TITLES = /^(tipo|nombre|clase|concepto|de|del|valor|vr|vlr|total|monto|importe|porcentaje|tasa|base|gravable|tarifa|impuestos?|iva|inc| )+$/;

const namesTax = (value: unknown): boolean => {
  const said = text(value);
  return said !== null && (taxesIn(said).size > 0 || ['tax', 'withholding'].includes(summaryKind(said) ?? ''));
};

/** The box with the base and the taxes of the invoice, not merchandise. */
function isTaxBox(table: PurchaseTable, rows: readonly ImportStagingRow[]): boolean {
  if (rows.length === 0) return false;
  const titles = [...(table.titles?.values() ?? [])].map(labelKey).join(' ');
  const onlyTaxes = (): boolean =>
    TAX_TITLES.test(titles) && /\bimpuestos?\b/.test(titles) && rows.some(({ data }) => [data.tax_type, data.tax_rate, data.name, data.sku].some(namesTax));
  const titled = !LINE_TITLES.test(titles) && ((/\b(base|tarifa)\b/.test(titles) && /\b(iva|inc|impuestos?|tarifa)\b/.test(titles)) || onlyTaxes());
  return rows.every((row) => {
    if (hasQuantity(row)) return false;
    if (!hasProduct(row)) return titled;
    const labels = [row.data.sku, row.data.barcode, row.data.name].map(text).filter((label): label is string => label !== null);
    if (labels.some((label) => BOX_KINDS.includes(summaryKind(label)))) return true;
    // With a code besides the word it is merchandise.
    return titled && labels.every((label) => TAX_WORDS.test(labelKey(label)));
  });
}

/**
 * Pages of one invoice that bring the same lines, whatever total each prints:
 * the one of a copy may be misread, even as the sum of both. `asked`: the ones
 * a card already asked about. They stay together while they are there, whatever
 * the person corrects in one of them: else fixing a SKU would bring the copy
 * back into the order.
 */
function repeatedPages(
  tables: readonly PurchaseTable[],
  rows: ReadonlyMap<string, readonly ImportStagingRow[]>,
  asked: readonly (readonly string[])[],
): PurchaseTable[][] {
  const said = (row: ImportStagingRow): string => {
    const { data } = row;
    const code = text(data.sku) ?? text(data.barcode);
    const figure = (value: unknown): string => String(number(value) === 'invalid' ? text(value) : number(value));
    return [code ? invoiceKey(code) : (nameKey(text(data.name)) ?? ''), figure(data.quantity), figure(data.unit_cost ?? data.amount)].join('|');
  };
  const groups: { signature: string; tables: PurchaseTable[] }[] = [];
  for (const table of tables) {
    const own = rows.get(table.id) ?? [];
    if (own.length === 0 || pageOf(table) === null) continue;
    const signature = own.map(said).sort().join('\n');
    const same = groups.find((g) => g.signature === signature && !g.tables.some((t) => pageOf(t) === pageOf(table)));
    if (same) same.tables.push(table);
    else groups.push({ signature, tables: [table] });
  }
  let out = groups.filter((g) => g.tables.length > 1).map((g) => new Set(g.tables));
  for (const ids of asked) {
    const joined = new Set(tables.filter((t) => ids.includes(t.id) && (rows.get(t.id) ?? []).length > 0));
    if (joined.size < 2) continue;
    const apart = out.filter((group) => ![...group].some((t) => joined.has(t)));
    for (const group of out) if (!apart.includes(group)) group.forEach((t) => joined.add(t));
    out = [...apart, joined];
  }
  return out.map((group) => tables.filter((t) => group.has(t)));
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
  /** What each row read, by id. */
  raws: ReadonlyMap<number, unknown>;
  /** Rows left out of the lines: they may print a total or a charge. */
  excluded: { table_id: string; raw: unknown }[];
  /** Answers of the cards: `<table_id>:<kind>` → value. */
  answers: Map<string, string>;
  /** Tables of each open or answered question about repeated pages. */
  asked_pages: string[][];
  /** Rows whose discount is printed with «%» or «$». */
  discount_signs: Map<number, DiscountSign>;
  /** Lines without a product each table asked about, by row id. */
  asked_lines: Map<string, ReadonlySet<string>>;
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

/** A table of an invoice that is not lines to add: its box of totals and taxes, or the copy of a page. */
export type PurchaseAside = 'box' | 'copy';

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
  /** Rows that do not go into the order: lines without a product, a copy, the box of taxes. */
  left_out: Set<number>;
  cards: Map<string, ImportTargetCard[]>;
  supplier: SupplierState | null;
  /** `null` while something keeps the order out of the load. */
  dto: InvoicedPurchaseOrder | null;
}

/** What came of one invoice in the load. */
interface DocumentOutcome {
  entity_id?: number;
  head?: number;
  /** Lines the order was written without. */
  left_out?: ReadonlySet<number>;
  notices?: ImportRowIssue[];
  error?: { code: string; message: string; field?: string };
}

const hasError = (issues: readonly ImportRowIssue[]): boolean => issues.some((i) => i.severity === 'error');

/** The cause before «another line has errors». */
function firstError(issues: Assessment['issues']): ImportRowIssue | undefined {
  const errors = [...issues.values()].flat().filter((i) => i.severity === 'error');
  return errors.find((i) => i.code !== LINES_INVALID.code) ?? errors[0];
}

const LINES_INVALID = issue(
  undefined,
  'document_lines_invalid',
  'Otra línea de la factura tiene errores; corrígela o exclúyela para cargar la orden',
);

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
  readonly decisionKinds: readonly ImportDecisionKind[] = ['supplier', 'purchase_lines', 'location', 'relation'];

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
      select: { run_id: true },
    });
    if (!own) return null;
    const documents = await this.allDocuments(db, tenant, own.run_id, tableId);
    const mine = documents.find((d) => d.tables.some((t) => t.id === tableId));
    return mine ? { ...mine, twins: documents.filter((d) => d !== mine && repeatedPurchase(mine.header, d.header)) } : null;
  }

  /** Every invoice of the run. `tableId` is read even when it was left out. */
  private async allDocuments(db: Db, tenant: Tenant, runId: number, tableId?: string): Promise<(Omit<RunDocuments, 'twins'> & PurchaseTwin)[]> {
    const siblings = await db.import_tables.findMany({
      where: { run_id: runId, store_id: tenant.store_id, target_key: this.key },
      select: {
        id: true, source_id: true, table_key: true, is_manual: true, locator: true, document_header: true, column_map: true, layout_ops: true, status: true, decided_by: true,
      },
      orderBy: { id: 'asc' },
    });
    const files = new Map<number, PurchaseTable[]>();
    for (const t of siblings) {
      if (String(t.id) !== tableId && (STAGING_IGNORED_TABLE_STATUSES.includes(t.status) || isStagingTableReplaced(t))) continue;
      const columns = (Array.isArray(t.column_map) ? t.column_map : []).map(asRecord);
      const layout = compileLayout(readLayoutOps(t.layout_ops));
      const placeOf = (entry: StagingColumnMapEntry): CellPlace[] => {
        const ref = entryRef(entry);
        return ref === null ? [] : [{ ref, layout }];
      };
      const mapped = readColumnMap(t.column_map);
      const loadsInc = mapped.some((c) => c.field === 'tax_rate' && taxNamed(c.header) === 'inc');
      const table: PurchaseTable = {
        id: String(t.id),
        table_key: t.table_key,
        is_manual: t.is_manual,
        locator: t.locator,
        header: readPurchaseHeader(t.document_header),
        figures: headerFigures(t.document_header),
        held: heldTotal(t.document_header),
        discount_cell: mapped.filter((c) => c.field === 'discount_percentage').flatMap(placeOf)[0] ?? null,
        tax_by_person: mapped.some((c) => c.field === 'tax_rate' && c.decided_by === 'user'),
        unread_taxes: mapped
          .filter((c) => (!c.field || c.field === IMPORT_IGNORE_COLUMN) && (isTaxColumn(String(c.header), 'inc') || (loadsInc && isTaxColumn(String(c.header), 'iva'))))
          .flatMap((c) => placeOf(c).map((at) => ({ ...at, title: String(c.header) }))),
        titles: new Map(columns.map((c, i) => [text(c.field) ?? `#${i}`, text(c.header) ?? ''])),
      };
      files.set(t.source_id, [...(files.get(t.source_id) ?? []), table]);
    }
    return [...files].flatMap(([source_id, file]) =>
      groupPurchaseDocuments(file).map((tables) => ({ run_id: runId, source_id, file, tables, header: mergeHeaders(tables.map((t) => t.header)) })),
    );
  }

  /** The invoice `tableId` belongs to, with its live rows. */
  private async documentOf(db: Db, tableId: string, tenant: Tenant, runId?: number): Promise<PurchaseDocument | null> {
    const own = await this.runDocuments(db, tableId, tenant, runId);
    return own && this.readDocument(db, own, tenant);
  }

  private async readDocument(db: Db, own: RunDocuments, tenant: Tenant): Promise<PurchaseDocument> {
    const { tables: group, header, twins } = own;
    const ids = group.map((t) => BigInt(t.id));
    const where = { run_id: own.run_id, store_id: tenant.store_id, table_id: { in: ids } };
    const [found, decisions, out] = await Promise.all([
      db.import_staging_rows.findMany({
        where: { ...where, excluded: false },
        orderBy: { id: 'asc' },
        take: MAX_READ_LINES + 1,
        select: { id: true, table_id: true, row_ref: true, row_number: true, raw: true, data: true, action: true, status: true },
      }),
      db.import_decisions.findMany({
        where: { ...where, status: { not: 'obsolete' }, kind: { in: [...this.decisionKinds] } },
        orderBy: { id: 'asc' },
        select: { table_id: true, kind: true, status: true, chosen: true, suggested: true },
      }),
      // The rows of totals and charges are not lines: they say what the invoice adds or takes off.
      db.import_staging_rows.findMany({
        where: { ...where, excluded: true },
        orderBy: { id: 'desc' },
        take: MAX_PURCHASE_LINES,
        select: { table_id: true, raw: true },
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
    const asked_pages: string[][] = [];
    const asked_lines = new Map<string, ReadonlySet<string>>();
    for (const decision of decisions) {
      const subject = text(asRecord(decision.suggested).subject)?.split(',');
      if (subject && decision.kind === 'relation') asked_pages.push(subject);
      if (subject && decision.kind === 'purchase_lines') asked_lines.set(String(decision.table_id), new Set(subject));
      const value = decision.status === 'resolved' ? chosenOf(decision.chosen) : null;
      if (value) answers.set(`${String(decision.table_id)}:${decision.kind}`, value);
    }
    const excluded = out.reverse().map(({ table_id, raw }) => ({ table_id: String(table_id), raw }));
    const raws = new Map(found.map((row) => [Number(row.id), row.raw as unknown]));
    const cells = new Map(group.map((t) => [t.id, t.discount_cell]));
    const discount_signs = new Map(
      found.flatMap((row): [number, DiscountSign][] => {
        // «0,5 %» reaches the data as «0.5»: the sign of its OWN cell, not the one of the VAT next to it.
        const at = cells.get(String(row.table_id));
        const sign = at ? discountSign(writtenCell(row.row_ref, row.raw, at)) : null;
        return sign ? [[Number(row.id), sign]] : [];
      }),
    );
    return { run_id: own.run_id, tables: group, header, twins, rows, raws, excluded, answers, asked_pages, asked_lines, discount_signs };
  }

  /**
   * Everything about one invoice: what each row says, the cards it needs and
   * the order it would write. `loading` = the lines the preview left out stay
   * out, and only those: one that lost its product since then keeps the whole
   * invoice out, because nobody chose to load the order without it.
   */
  private async assess(db: Db, document: PurchaseDocument, tenant: Tenant, loading = false): Promise<Assessment> {
    const headTable = document.tables[0].id;
    const live = loading ? document.rows.filter((row) => row.action !== 'skip') : document.rows;
    const out: Assessment = {
      head_row_id: null,
      issues: new Map(live.map((row) => [row.id, []])),
      left_out: new Set(),
      cards: new Map(),
      supplier: null,
      dto: null,
    };
    if (live.length === 0) return out;
    const ask = (tableId: string, card: ImportTargetCard): void => {
      out.cards.set(tableId, [...(out.cards.get(tableId) ?? []), card]);
    };
    const documentIssues: ImportRowIssue[] = [];
    const { aside, tables: asideTables, unanswered, alike } = this.pagesAside(document, ask);
    for (const [id, why] of aside) {
      out.left_out.add(id);
      out.issues.set(id, [why]);
    }
    if (unanswered) documentIssues.push(unanswered);
    const rows = live.filter((row) => !aside.has(row.id));
    if (rows.length > MAX_PURCHASE_LINES) {
      documentIssues.push(issue(undefined, 'too_many_lines', `Una factura admite hasta ${MAX_PURCHASE_LINES} líneas; divídela en dos archivos`));
    }

    // Lines and their products.
    const tables = new Map(document.tables.map((t) => [t.id, t]));
    const inMoney = inMoneyTaxes(document);
    const readings = new Map(
      document.rows
        .filter((row) => !aside.has(row.id))
        .map((row) => {
          const table = tables.get(row.table_id) as PurchaseTable;
          const source: PurchaseLineSource = {
            tax_title: table.titles?.get('tax_rate'),
            tax_in_money: inMoney.has(table.id),
            tax_by_person: table.tax_by_person,
            page: pageOf(table) !== null,
            discount_sign: document.discount_signs.get(row.id),
            discount_title: table.titles?.get('discount_percentage'),
            discount_amount_title: table.titles?.get('discount_amount'),
          };
          return [row.id, { table, line: readPurchaseLine(row.data, source) }] as [number, { table: PurchaseTable; line: PurchaseLine }];
        }),
    );
    const lines = rows.map((row) => (readings.get(row.id) as { line: PurchaseLine }).line);
    const products = await this.matchProducts(db, tenant, lines);
    const missing = new Map<string, string[]>();
    rows.forEach((row, index) => {
      const table = tables.get(row.table_id) as PurchaseTable;
      (out.issues.get(row.id) as ImportRowIssue[]).push(...lines[index].issues, ...products[index].issues, ...unreadTaxes(row, document.raws.get(row.id), table, lines[index]));
      if (products[index].status === 'missing') missing.set(row.table_id, [...(missing.get(row.table_id) ?? []), String(row.id)]);
    });
    for (const [tableId, ids] of missing) {
      const count = ids.length;
      const asked = document.asked_lines.get(tableId);
      // The answer is about the lines the card counted: with another one it asks again.
      const covers = asked !== undefined && ids.every((id) => asked.has(id));
      ask(tableId, {
        kind: 'purchase_lines',
        impact: 'low',
        message: `${count} ${count === 1 ? 'línea no está' : 'líneas no están'} en tu catálogo`,
        options: [{ value: PURCHASE_EXCLUDE_LINES, label: 'Cargar la orden sin esas líneas' }],
        details: { lines: count },
        subject: (covers ? [...asked] : ids).join(','),
      });
      if (loading || !covers || document.answers.get(`${tableId}:purchase_lines`) !== PURCHASE_EXCLUDE_LINES) continue;
      for (const id of ids.map(Number)) {
        out.left_out.add(id);
        out.issues.set(id, [issue('sku', 'line_left_out', 'No está en tu catálogo: la orden se carga sin esta línea', 'warning')]);
      }
    }
    const kept = rows.map((row, index) => ({ row, line: lines[index], product: products[index] })).filter(({ row }) => !out.left_out.has(row.id));
    if (kept.length === 0) {
      for (const { id } of rows) {
        out.issues.set(id, [issue('sku', 'line_left_out', 'Ninguna de las líneas por cargar está en tu catálogo: no se crea la orden. Crea los productos o corrige su SKU para cargarla', 'warning')]);
      }
    }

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
    const figures = documentFigures(document, asideTables);
    // Every line of the invoice, also the ones the order leaves out: the printed total is of all of them.
    const whole = [...readings.values()];
    const printed = this.printedTotal(document, asideTables, figures, whole.map(({ line }) => line));
    const read = settleDiscounts(whole.map(({ line }) => line), printed, figures);
    const totals = documentTotals(read, printed, figures);
    const settled = confirmDiscounts(read, totals, printed, figures);
    whole.forEach((entry, index) => {
      const next = settled[index];
      if (next === entry.line) return;
      const row = kept.find(({ line }) => line === entry.line);
      if (row) {
        const own = out.issues.get(row.row.id) as ImportRowIssue[];
        out.issues.set(row.row.id, [...next.issues, ...own.slice(entry.line.issues.length)]);
        row.line = next;
      }
      entry.line = next;
    });
    // The writer takes no «prices with tax» without a taxed line, and the ones that were may be left out.
    const includesTax = totals.includes_tax && kept.some(({ line }) => (line.tax_rate ?? 0) > 0);
    const worth = kept.reduce((sum, { line }) => sum + lineNet(line) * (1 + (totals.includes_tax ? 0 : (line.tax_rate ?? 0)) / 100), 0);
    if (worth > MAX_MONEY) {
      documentIssues.push(issue('amount', 'too_large', `El total de la factura pasa del máximo de una orden de compra: ${money(MAX_MONEY)}`));
    }
    const linesOk = kept.length > 0 && kept.every(({ row }) => !hasError(out.issues.get(row.id) ?? []));
    if (linesOk && !unanswered) {
      const pages = document.tables.filter((table) => whole.some((entry) => entry.table === table));
      const notice = totalNotice({
        lines: settled,
        totals,
        loaded: worth,
        left_out: whole.length - kept.length,
        printed,
        figures,
        pages: pages.map((page) => {
          const said = page.header.total ? number(page.header.total.value) : null;
          return typeof said === 'number' ? said : null;
        }),
        // The original and its copy may be short of the same: two equal cards, each of its own lines.
        // Pages that are not copies are compared one by one: the card of the misread one says it all.
        held:
          pages.every((page) => page.held?.lines === settled.length && page.held.total === pages[0].held?.total) ||
          (alike !== null &&
            pages.some((page) => page.held) &&
            pages.every((page) => !!page.header.total && (!page.held || page.held.lines === whole.filter(({ table }) => table === page).length))),
        alike,
      });
      if (notice) notices.push(notice);
      // «Total 11.900» of a line with 19 %, and nothing else printed.
      const unsure = kept.some(({ row, line }) => (line.tax_rate ?? 0) > 0 && number(row.data.unit_cost) === null && !NET_TITLE.test(labelKey(tables.get(row.table_id)?.titles?.get('amount') ?? '')));
      const tax = totals.total - settled.reduce((sum, l) => sum + lineNet(l), 0);
      const told = figures.charges.some((c) => c.tax && Math.abs(c.amount - tax) <= marginOf(settled));
      if (printed === null && unsure && !told) {
        notices.push(issue('amount', 'line_tax_unclear', 'La factura no trae costo unitario ni total: no se sabe si el total de cada línea ya incluye los impuestos. Se suman aparte; revísalo', 'warning'));
      }
    }
    // Compras does not approve the order until somebody says whether they carry VAT.
    const untold = kept.filter(({ line }) => line.tax_rate === null).length;
    if (linesOk && untold > 0) {
      const who = untold === kept.length ? 'La factura no dice' : `${untold} ${untold === 1 ? 'línea no dice' : 'líneas no dicen'}`;
      notices.push(issue('tax_rate', 'tax_unconfirmed', `${who} si lleva IVA: confírmalo en Compras antes de aprobar la orden`, 'warning'));
    }
    if (linesOk && includesTax) {
      const taxes = [...new Set(kept.flatMap(({ line }) => ((line.tax_rate ?? 0) > 0 ? [line.tax_type ?? 'iva'] : [])))];
      const which = taxes.length === 1 ? `el ${taxes[0].toUpperCase()}` : 'los impuestos';
      notices.push(issue('unit_cost', 'costs_include_tax', `Los costos de la factura ya incluyen ${which}`, 'warning'));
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
    if (!linesOk || documentIssues.length > 0 || state.kind !== 'found' || locationId === null) return out;
    out.dto = {
      supplier_id: state.id,
      location_id: locationId,
      ...(invoiceNumber ? { supplier_invoice_number: invoiceNumber } : {}),
      // The writer hands it to Prisma as is, which takes no date without time.
      ...(invoiceDate ? { supplier_invoice_date: `${invoiceDate}T00:00:00.000Z` } : {}),
      prices_include_tax: includesTax,
      notes: invoiceNumber ? `Importada de la factura ${invoiceNumber}` : 'Importada de una factura de proveedor',
      items: kept.map(({ line, product }) => ({
        product_id: product.product_id as number,
        ...(product.product_variant_id ? { product_variant_id: product.product_variant_id } : {}),
        quantity: line.quantity,
        unit_price: line.unit_cost,
        ...(line.discount > 0 ? { discount_amount: line.discount } : {}),
        ...(line.discount > 0 && line.discount_percentage !== null ? { discount_percentage: line.discount_percentage } : {}),
        ...(line.tax_rate !== null ? { tax_rate: line.tax_rate } : {}),
        ...(line.tax_type ? { tax_type: line.tax_type } : {}),
      })),
    } as InvoicedPurchaseOrder;
    return out;
  }

  /** The total the invoice prints: the one of its header, or else the last one below its lines. */
  private printedTotal(
    { tables, header }: PurchaseDocument,
    asideTables: ReadonlyMap<string, PurchaseAside>,
    figures: PrintedFigures,
    lines: readonly PurchaseLine[],
  ): number | null {
    // The one of a copy never counts, unless the person wrote it.
    const said = mergeHeaders(tables.filter((t) => asideTables.get(t.id) !== 'copy').map((t) => t.header)).total ?? (header.total?.assigned ? header.total : undefined);
    const written = said ? number(said.value) : null;
    if (typeof written === 'number' && said?.assigned) return written;
    // «Total: 24» of 24 lines or units is a count.
    const counts = [lines.length, lines.reduce((sum, l) => sum + l.quantity, 0)];
    const totals = figures.totals.filter((figure) => !counts.includes(figure));
    const total = typeof written === 'number' ? written : (totals[totals.length - 1] ?? null);
    return total === null ? null : totalWithTaxes(lines, total, totals, figures);
  }

  /**
   * Rows of the pages that are not lines to add: the box of taxes, and the
   * copy of a page when the person says which one stays. Without an answer the
   * whole invoice waits (`misread`: and their totals are not the same). Read
   * whole also when loading: a line left out must not make two pages look the
   * same, and a copy is still a copy.
   */
  private pagesAside(
    document: PurchaseDocument,
    ask: (tableId: string, card: ImportTargetCard) => void,
  ): { aside: Map<number, ImportRowIssue>; tables: Map<string, PurchaseAside>; unanswered: ImportRowIssue | null; alike: string | null; misread: boolean } {
    const aside = new Map<number, ImportRowIssue>();
    const asideTables = new Map<string, PurchaseAside>();
    const byTable = new Map<string, ImportStagingRow[]>();
    for (const row of document.rows) byTable.set(row.table_id, [...(byTable.get(row.table_id) ?? []), row]);
    const leave = (tableId: string, as: PurchaseAside, why: ImportRowIssue): void => {
      asideTables.set(tableId, as);
      for (const row of byTable.get(tableId) ?? []) aside.set(row.id, why);
    };
    const taxes = document.tables.filter((t) => isTaxBox(t, byTable.get(t.id) ?? []));
    // Alone it is not the box of any lines: it says what is wrong with it.
    if (taxes.length < byTable.size) {
      for (const { id } of taxes) {
        leave(id, 'box', issue(undefined, 'tax_table_aside', 'Es del cuadro de totales e impuestos de la factura: queda aparte y no entra a la orden', 'warning'));
      }
    }
    let unanswered: ImportRowIssue | null = null;
    let alike: string | null = null;
    let misread = false;
    /** Page left out → the one that stays. */
    const copies = new Map<number, { of: number; why: ImportRowIssue }>();
    for (const pages of repeatedPages(document.tables.filter((t) => !taxes.includes(t)), byTable, document.asked_pages)) {
      const numbers = pages.map((t) => pageOf(t) as number);
      const named = `${numbers.slice(0, -1).join(', ')} y ${numbers[numbers.length - 1]}`;
      const options = [
        ...pages.map((t, i) => ({ value: `${PURCHASE_KEEP_PAGE}${t.id}`, label: `Cargar solo la página ${numbers[i]}` })),
        { value: PURCHASE_KEEP_ALL_PAGES, label: 'No son copias: cargar todas' },
      ];
      const totals = pages.map((t) => (t.header.total ? number(t.header.total.value) : null)).filter((total) => typeof total === 'number');
      const differ = new Set(totals).size > 1;
      ask(pages[0].id, {
        kind: 'relation',
        // Asked instead of the difference of the total, it holds the load as that card does.
        impact: differ ? 'high' : 'low',
        message: `Las páginas ${named} se leyeron con las mismas líneas: ¿son el original y su copia?`,
        options,
        details: { pages: numbers },
        subject: pages.map((t) => t.id).join(','),
      });
      const answer = document.answers.get(`${pages[0].id}:relation`);
      const stays = pages.find((t) => answer === `${PURCHASE_KEEP_PAGE}${t.id}`);
      if (stays) {
        const why = issue(undefined, 'page_copy_left_out', `Es copia de la página ${pageOf(stays)}: no se suma a la orden`, 'warning');
        for (const page of pages.filter((t) => t !== stays)) {
          leave(page.id, 'copy', why);
          copies.set(pageOf(page) as number, { of: pageOf(stays) as number, why });
        }
      } else if (answer === PURCHASE_KEEP_ALL_PAGES) {
        alike ??= named;
      } else {
        misread ||= differ;
        unanswered ??= issue(undefined, 'pages_repeated', `Las páginas ${named} se leyeron con las mismas líneas: elige cuál se carga, para no comprar dos veces lo mismo`);
      }
    }
    // The figures of a page go with its lines: a box of totals of the copy (or
    // on the page after it, when the original has its own there) is a copy too.
    const isLines = (t: PurchaseTable): boolean => byTable.has(t.id) && !taxes.includes(t);
    const linePages = document.tables.filter(isLines).map((t) => ({ page: pageOf(t), copy: asideTables.get(t.id) === 'copy' }));
    const boxes = document.tables
      .filter((t) => !isLines(t) && pageOf(t) !== null)
      .map((t) => {
        const page = pageOf(t) as number;
        return { id: t.id, page, owner: Math.max(...linePages.map((l) => l.page ?? 0).filter((l) => l <= page), 0) };
      });
    for (const { id, page, owner } of copies.size > 0 ? boxes : []) {
      const copy = copies.get(owner);
      if (!copy || linePages.some((l) => l.page === owner && !l.copy)) continue;
      if (page === owner || boxes.some((b) => b.owner === copy.of && b.page !== b.owner)) leave(id, 'copy', copy.why);
    }
    return { aside, tables: asideTables, unanswered, alike, misread };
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
    const options: ImportDecisionOption[] = [...withNit, ...active.filter((s) => !withNit.includes(s)), ...others].map((s) => ({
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
    if (withNit.length > 1) {
      const names = withNit.map((s) => `«${s.name}»`).join(', ');
      return missing('supplier_ambiguous', `Hay ${withNit.length} proveedores activos con el NIT ${nit}: ${names}. Elige cuál es el de esta factura`);
    }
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

  /**
   * Tables of the run, or of one file, that are not lines of their invoice, so that the check
   * of the document (u4-03) adds up the same lines the order loads.
   */
  async asideTables(scope: { run_id: number; source_id?: number }): Promise<ReadonlyMap<string, PurchaseAside>> {
    const tenant = this.requestTenant();
    const db = this.db();
    const out = new Map<string, PurchaseAside>();
    for (const own of await this.allDocuments(db, tenant, scope.run_id)) {
      // A box or a copy always goes with other pages.
      if (own.tables.length < 2 || (scope.source_id !== undefined && own.source_id !== scope.source_id)) continue;
      const { tables, misread } = this.pagesAside(await this.readDocument(db, { ...own, twins: [] }, tenant), () => undefined);
      // Original and copy with different totals: the card that asks which one
      // stays holds the load, and what the total is compared with depends on it.
      if (misread) for (const { id } of own.tables) out.set(id, 'copy');
      else tables.forEach((as, id) => out.set(id, as));
    }
    return out;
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
      const { supplier, issues } = await this.assess(ctx.tx, document, tenant, true);
      const handler = this.suppliersTarget();
      // An invoice that is not going to load leaves no supplier behind.
      if (supplier?.kind !== 'create' || !handler || firstError(issues)) continue;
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

  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    const tenant = this.loadTenant(ctx);
    const outcomes = new Map<string, DocumentOutcome>();
    const results: ImportApplyRowResult[] = [];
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
        results.push({ row_id: rowId, status: 'created', entity_id: outcome.entity_id, ...(outcome.notices ? { notices: outcome.notices } : {}) });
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
  ): Promise<DocumentOutcome> {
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
    if (written) {
      if (written.entity_id === null) return {};
      const own = document.rows.filter((row) => row.table_id === tableId);
      return { entity_id: written.entity_id, left_out: await this.notInOrder(tx, tenant, written.entity_id, own) };
    }
    if (document.rows.some((row) => row.status === 'error')) {
      return fail('document_lines_invalid', 'La factura tiene líneas con errores; corrígelas o exclúyelas en Revisar');
    }
    if (document.rows.some((row) => row.status !== 'valid' && row.status !== 'warning')) {
      return fail('document_lines_unvalidated', 'La factura tiene líneas sin validar; vuelve a Revisar');
    }
    const assessment = await this.assess(tx, document, tenant, true);
    const cause = firstError(assessment.issues);
    if (!cause && assessment.supplier?.kind === 'create') {
      return fail('supplier_not_created', 'No se pudo crear el proveedor; créalo en Proveedores y vuelve a cargar', 'supplier');
    }
    if (!assessment.dto) {
      return fail(cause?.code ?? 'document_invalid', cause?.message ?? 'La factura no se puede cargar', cause?.field);
    }
    const { dto } = assessment;
    if (dto.supplier_invoice_number) {
      const twin = await this.orderOfInvoice(tx, tenant, dto.supplier_id, dto.supplier_invoice_number, snapshot.run_id);
      if (twin) return fail('invoice_repeated_in_run', `Esta factura está repetida en la importación: ya se cargó en la orden ${twin}. Si son páginas de la misma factura, súbelas juntas en un solo PDF`, 'invoice_number');
    }
    const created = await this.write(dto, tx);
    if ('message' in created) return fail('writer_rejected', created.message);
    const live = document.rows.filter((row) => row.action !== 'skip' && pageRowIds.includes(row.id));
    return {
      entity_id: created.id,
      head: live[0]?.id,
      left_out: assessment.left_out,
      ...(created.tax_warning ? { notices: [issue('tax_rate', 'tax_warning', created.tax_warning, 'warning')] } : {}),
    };
  }

  /**
   * Rows without their line in an order that was already written: a product
   * deleted since then takes its line with it. What cannot be told is not there.
   */
  private async notInOrder(tx: Db, tenant: Tenant, orderId: number, rows: readonly ImportStagingRow[]): Promise<Set<number>> {
    const [lines, items] = [
      rows.map((row) => readPurchaseLine(row.data)),
      await tx.purchase_order_items.findMany({
        where: { purchase_order_id: orderId, purchase_orders: { organization_id: tenant.organization_id, location: { store_id: tenant.store_id } } },
        select: { product_id: true, product_variant_id: true, quantity_ordered: true, products: { select: { sku: true, name: true } }, product_variants: { select: { sku: true } } },
      }),
    ];
    const products = await this.matchProducts(tx, tenant, lines);
    const out = new Set<number>();
    rows.forEach(({ id }, index) => {
      const [{ sku, name, quantity }, { product_id, product_variant_id }] = [lines[index], products[index]];
      const has = items.some((item) => {
        if (item.quantity_ordered !== quantity) return false;
        if (product_id !== undefined) return item.product_id === product_id && (item.product_variant_id ?? null) === (product_variant_id ?? null);
        // Archived since then: the order still has it.
        const code = item.product_variant_id === null ? item.products.sku : item.product_variants?.sku;
        return sku ? nameKey(sku) === nameKey(code) : !!name && nameKey(name) === nameKey(item.products.name);
      });
      if (!has) out.add(id);
    });
    return out;
  }

  /** The writer under its own savepoint: a refusal leaves the page usable. */
  private async write(dto: CreatePurchaseOrderDto, tx: Db): Promise<{ id: number; tax_warning?: string } | { message: string }> {
    for (let attempt = 1; ; attempt++) {
      await tx.$executeRawUnsafe('SAVEPOINT import_purchase_order');
      try {
        const created = (await this.writer.create(dto, { tx })) as { id: number; tax_warning?: string };
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT import_purchase_order');
        return { id: Number(created.id), ...(created.tax_warning ? { tax_warning: created.tax_warning } : {}) };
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
