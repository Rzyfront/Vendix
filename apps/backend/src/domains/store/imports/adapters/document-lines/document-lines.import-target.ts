import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  matchBulkPurchaseLines,
  type BulkLineLookupClient,
} from '../../../orders/purchase-orders/purchase-order-bulk-lines.util';
import {
  MAX_BULK_CHECK_LINES,
  type CheckBulkLineResult,
} from '../../../orders/purchase-orders/dto/check-bulk-lines.dto';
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
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { parseNumberCell } from '../../normalize/value-parsers';
import { contextStoreId } from '../import-adapter.helpers';

/**
 * Longest code check-lines accepts (`CheckBulkPurchaseLineDto`, `@MaxLength(100)`):
 * a longer one is an error of the row, never truncated.
 */
export const DOCUMENT_LINE_CODE_MAX = 100;

/**
 * Destination schema of a line of a purchase order or a dispatch note
 * (§5.3, M9/M10). «Pedido» only helps to recognise the table: the lines go to
 * the assistant, which creates the document with today's flow.
 */
export const DOCUMENT_LINES_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'order_ref',
    label: 'Pedido',
    type: 'string',
    required: false,
    synonyms: [
      'pedido',
      'numero de pedido',
      'n pedido',
      'orden de compra',
      'numero de orden',
      'orden',
      'oc',
      'remision',
      'numero de remision',
      'purchase order',
      'po',
    ],
    description: 'Solo identifica el documento; no se guarda.',
  },
  {
    key: 'sku',
    label: 'SKU',
    type: 'string',
    required: false,
    synonyms: ['sku', 'codigo', 'cod', 'codigo producto', 'referencia', 'ref', 'item code', 'code'],
    max_length: DOCUMENT_LINE_CODE_MAX,
  },
  {
    key: 'barcode',
    label: 'Código de barras',
    type: 'string',
    required: false,
    synonyms: ['codigo de barras', 'codigo barras', 'barras', 'ean', 'upc', 'barcode'],
    max_length: DOCUMENT_LINE_CODE_MAX,
  },
  {
    key: 'name',
    label: 'Producto',
    type: 'string',
    required: false,
    synonyms: ['producto', 'nombre', 'nombre producto', 'descripcion', 'articulo', 'item', 'product', 'name'],
  },
  {
    key: 'quantity',
    label: 'Cantidad',
    type: 'number',
    required: true,
    synonyms: ['cantidad', 'cant', 'unidades', 'cantidad pedida', 'qty', 'quantity'],
  },
  {
    key: 'unit_cost',
    label: 'Costo unitario',
    type: 'money',
    required: false,
    synonyms: ['costo', 'costo unitario', 'precio compra', 'precio de compra', 'valor unitario', 'precio unitario', 'unit cost', 'cost'],
  },
];

/** A line as the assistant receives it (`GET …/document-lines`). */
export interface DocumentLine {
  product_id: number;
  product_variant_id?: number;
  sku: string | null;
  name: string | null;
  quantity: number;
  unit_cost?: number;
}

/** A row that did not become a line: the assistant asks to link it. */
export interface DocumentLineUnmatched {
  row_ref: string;
  label: string;
}

/** What one staging row says, read the same way by the preview and the hand-off. */
export interface DocumentLineInput {
  sku: string | null;
  barcode: string | null;
  name: string | null;
  quantity: number | null;
  unit_cost: number | null;
  /** Errors of the row itself (no product reference, quantity, cost). */
  issues: ImportRowIssue[];
}

export const DOCUMENT_LINE_ISSUES = {
  productMissing: 'document_line_product_missing',
  codeTooLong: 'document_line_code_too_long',
  quantityRequired: 'document_line_quantity_required',
  quantityInvalid: 'document_line_quantity_invalid',
  costInvalid: 'document_line_cost_invalid',
  unmatched: 'document_line_unmatched',
} as const;

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out === '' ? null : out;
};

/** A number cell: numbers as they are, text through the pipeline's reader («1.234,5», «$ 2.500»). */
function number(value: unknown): number | null | 'invalid' {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 'invalid';
  const raw = String(value).trim();
  if (raw === '') return null;
  const parsed = parseNumberCell(raw);
  return parsed === null || !Number.isFinite(parsed) ? 'invalid' : parsed;
}

const error = (field: string, code: string, message: string): ImportRowIssue => ({
  field,
  code,
  message,
  severity: 'error',
});

/**
 * Reads one row: «Producto vinculado; cantidad > 0; costo ≥ 0» (§5.3). The
 * product link itself comes from check-lines ({@link matchDocumentLines}).
 */
export function readDocumentLine(data: Record<string, unknown> | null | undefined): DocumentLineInput {
  const row = data ?? {};
  const issues: ImportRowIssue[] = [];
  const sku = text(row.sku);
  const barcode = text(row.barcode);
  const name = text(row.name);
  if (!sku && !barcode && !name) {
    issues.push(
      error('sku', DOCUMENT_LINE_ISSUES.productMissing, 'Falta el SKU, el código de barras o el nombre del producto'),
    );
  }
  for (const [field, value] of [['sku', sku], ['barcode', barcode]] as const) {
    if (value && value.length > DOCUMENT_LINE_CODE_MAX) {
      issues.push(
        error(field, DOCUMENT_LINE_ISSUES.codeTooLong, `El código tiene más de ${DOCUMENT_LINE_CODE_MAX} caracteres`),
      );
    }
  }
  const quantity = number(row.quantity);
  if (quantity === null) {
    issues.push(error('quantity', DOCUMENT_LINE_ISSUES.quantityRequired, 'Falta la cantidad'));
  } else if (quantity === 'invalid' || quantity <= 0) {
    issues.push(error('quantity', DOCUMENT_LINE_ISSUES.quantityInvalid, 'La cantidad debe ser un número mayor que 0'));
  }
  const cost = number(row.unit_cost);
  if (cost === 'invalid' || (typeof cost === 'number' && cost < 0)) {
    issues.push(error('unit_cost', DOCUMENT_LINE_ISSUES.costInvalid, 'El costo debe ser un número mayor o igual a 0'));
  }
  return {
    sku,
    barcode,
    name,
    quantity: typeof quantity === 'number' && quantity > 0 ? quantity : null,
    unit_cost: typeof cost === 'number' && cost >= 0 ? cost : null,
    issues,
  };
}

/**
 * The product of each line by the logic of `POST
 * store/orders/purchase-orders/bulk/check-lines` (`matchBulkPurchaseLines`,
 * what `PurchaseOrdersService.checkBulkLines` runs, unchanged): SKU or
 * barcode against the products and variants of the store, in batches of its
 * own cap. A line without a code, with errors, or that check-lines would
 * create (`will_create`) has no product: `null`.
 */
export async function matchDocumentLines(
  client: BulkLineLookupClient,
  storeId: number,
  lines: readonly DocumentLineInput[],
): Promise<(CheckBulkLineResult | null)[]> {
  const out: (CheckBulkLineResult | null)[] = lines.map(() => null);
  const asked = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.issues.length === 0 && (line.sku || line.barcode));
  for (let i = 0; i < asked.length; i += MAX_BULK_CHECK_LINES) {
    const batch = asked.slice(i, i + MAX_BULK_CHECK_LINES);
    const results = await matchBulkPurchaseLines(
      client,
      storeId,
      batch.map(({ line }) => ({
        ...(line.sku ? { sku: line.sku } : {}),
        ...(line.barcode ? { barcode: line.barcode } : {}),
      })),
    );
    results.forEach((result, k) => {
      if (!result.error && !result.will_create && result.product_id) out[batch[k].index] = result;
    });
  }
  return out;
}

/** The line handed to the assistant for a matched row. */
export function documentLineOf(input: DocumentLineInput, match: CheckBulkLineResult): DocumentLine {
  return {
    product_id: match.product_id as number,
    ...(match.product_variant_id ? { product_variant_id: match.product_variant_id } : {}),
    sku: match.sku ?? input.sku,
    name: match.product_name ?? input.name,
    quantity: input.quantity as number,
    ...(input.unit_cost !== null ? { unit_cost: input.unit_cost } : {}),
  };
}

/** What the assistant shows for a row it must link: name, else a code. */
export function documentLineLabel(input: DocumentLineInput, rowRef: string): string {
  return input.name ?? input.sku ?? input.barcode ?? rowRef;
}

const UNMATCHED_ISSUE: ImportRowIssue = {
  field: 'sku',
  code: DOCUMENT_LINE_ISSUES.unmatched,
  message: 'No encontramos este producto en tu catálogo; lo vinculas en el asistente',
  severity: 'warning',
};

/**
 * Lines of a purchase order (POP, M9) or a dispatch note (Remisiones, M10)
 * read by the universal importer (u3-16, §5.3 «Entrega sin escritura»).
 *
 * - Writes NOTHING: 0 business rows, 0 items, 0 effects and no undo
 *   (`revertPermission: null`). The table goes to the assistant of POP or
 *   Remisiones («Llevar al asistente»), which reads it with `GET
 *   …/document-lines` and creates the document with today's flow (D4).
 * - The preview validates with check-lines: a row with a product of the
 *   store is `valid`, one without (name only, or a code nobody has) is a
 *   `warning` the assistant links, and a row without a product reference,
 *   quantity > 0 or cost ≥ 0 is an `error`. Every row is `skip` or `error`,
 *   never `create`: a table of lines adds nothing to «Cargar».
 * - If a mixed run is loaded anyway, `applyPage` skips every row.
 */
export class DocumentLinesImportTarget implements ImportTargetHandler {
  readonly key = 'document_lines' as const;
  readonly movements: readonly MovementKind[] = ['document_lines'];
  readonly fields = DOCUMENT_LINES_IMPORT_FIELDS;
  readonly relations = [] as const;
  readonly dependsOn = [] as const;
  /** The same product may come twice in one order: no in-file duplicates. */
  readonly matchKeys = [] as const;
  /**
   * §5.5 accepts POP OR Remisiones (`load_any_of`); the declaration is the
   * first list. The hand-off endpoints check either of them.
   */
  readonly requiredPermission: Readonly<Partial<Record<MovementKind, readonly string[]>>> = {
    document_lines: IMPORT_TARGET_PERMISSIONS.document_lines.load_any_of![0],
  };
  readonly revertPermission = null;
  readonly atomicity = 'page' as const;
  readonly undo = 'exact' as const;

  constructor(private readonly prisma: StorePrismaService) {}

  impact(): 'low' {
    return 'low';
  }

  async validateRows(rows: ImportStagingRow[], _scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const live = rows.filter((row) => row.status !== 'excluded');
    if (live.length === 0) return [];
    const storeId = contextStoreId();
    if (storeId === null) {
      throw new Error('document lines import target needs a store in the request context');
    }
    const inputs = live.map((row) => readDocumentLine(row.data));
    const client = this.prisma.withoutScope() as unknown as BulkLineLookupClient;
    const matches = await matchDocumentLines(client, storeId, inputs);
    return live.map((row, index): ImportRowValidation => {
      const input = inputs[index];
      if (input.issues.length > 0) {
        return { row_id: row.id, status: 'error', action: 'error', existing_id: null, issues: input.issues };
      }
      if (!matches[index]) {
        return { row_id: row.id, status: 'warning', action: 'skip', existing_id: null, issues: [UNMATCHED_ISSUE] };
      }
      return { row_id: row.id, status: 'valid', action: 'skip', existing_id: null, issues: [] };
    });
  }

  /** Never writes (§5.3): a confirmed mixed run skips the lines. */
  async applyPage(rows: ImportStagingRow[], _ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    return rows.map((row) => ({ row_id: BigInt(row.id), status: 'skipped' }));
  }

  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  async captureAfter(): Promise<Record<number, object>> {
    return {};
  }

  async laterActivity(_items: ImportRunItem[], _ctx: RevertCtx): Promise<LaterActivity[]> {
    return [];
  }

  /** There is nothing to undo: the run never has items of this target. */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], _ctx: RevertCtx): Promise<RevertOutcome[]> {
    return items.map((item) => ({ item_id: item.id, status: 'not_applicable' }));
  }
}
