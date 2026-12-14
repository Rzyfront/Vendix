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
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
} from '../../revert/posterior-activity.probe';
import { contextStoreId } from '../import-adapter.helpers';

/**
 * Expenses target of the universal importer (odd/tasks/importador-universal
 * .md §5.3.3 row «Gastos (`expenses`)», H19, §9.3; unit u3-15).
 *
 * - One row = one expense: date, total > 0, an existing category or «Sin
 *   categoría», optional lines. The rows come from any source of the
 *   pipeline: Excel/CSV through the rules and the classifier (no AI call,
 *   D20), a PDF with text through u4-01, a photo or a scanned receipt
 *   through the generic reader of u4-02 (D10).
 * - Writes through the SAME writer as the expenses screen,
 *   `ExpensesService.create(dto, { tx })` (C1, D4): the expense, its items
 *   and the `expense.created` trigger go into the runner's page transaction
 *   and, when a flow governs expenses, its approval request opens in that
 *   same transaction. The expense is born `pending` and WITHOUT a journal
 *   entry: the entry is born when a person approves it, by today's path
 *   (`expense.approved` → accounting-events.listener). This adapter resolves
 *   no account and writes no entry (accounting contract, 13-dic).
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
/** Lines of one expense; a receipt longer than this is not one expense. */
export const MAX_EXPENSE_LINES = 200;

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
    description: 'Día del gasto (aaaa-mm-dd).',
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
    key: 'items',
    label: 'Líneas',
    type: 'text',
    required: false,
    synonyms: ['lineas', 'líneas', 'items', 'ítems', 'detalle de lineas', 'detalle de líneas', 'lineas del recibo'],
    examples: ['[{"description":"Resma carta","quantity":2,"unit_price":15000,"amount":30000}]'],
    description:
      'Líneas opcionales del recibo: lista con descripción, cantidad, precio unitario y total de cada una.',
  },
];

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

function number(value: unknown): number | null | 'invalid' {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : 'invalid';
}

const twoDecimals = (n: number): boolean => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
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

const NO_CATEGORY_KEYS = new Set(['sin categoria', 'ninguna', 'n/a', 'na', '-']);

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
 * Optional lines of a receipt: an array (what the document reader returns)
 * or its JSON text (a cell of a sheet).
 */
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
    const line = entry as Record<string, unknown>;
    const description = text(pick(line, LINE_DESCRIPTION_KEYS));
    const quantityRaw = number(pick(line, LINE_QUANTITY_KEYS));
    const unitPriceRaw = number(pick(line, LINE_UNIT_PRICE_KEYS));
    const amountRaw = number(pick(line, LINE_AMOUNT_KEYS));
    if (!description) {
      issues.push(issue('items', 'invalid_line', `La línea ${n} no tiene descripción`));
      return;
    }
    if (description.length > MAX_DESCRIPTION) {
      issues.push(issue('items', 'invalid_line', `La descripción de la línea ${n} supera ${MAX_DESCRIPTION} caracteres`));
      return;
    }
    const quantity = quantityRaw === null ? 1 : quantityRaw;
    if (quantity === 'invalid' || quantity <= 0 || quantity > MAX_QUANTITY || !twoDecimals(quantity)) {
      issues.push(issue('items', 'invalid_line', `La cantidad de la línea ${n} debe ser mayor que 0, con máximo dos decimales`));
      return;
    }
    const money = (v: number | null | 'invalid'): v is number | null =>
      v === null || (v !== 'invalid' && v >= 0 && v <= MAX_AMOUNT && twoDecimals(v));
    if (!money(unitPriceRaw) || !money(amountRaw) || (unitPriceRaw === null && amountRaw === null)) {
      issues.push(issue('items', 'invalid_line', `La línea ${n} necesita un precio unitario o un total mayor o igual a 0, con máximo dos decimales`));
      return;
    }
    const amount = amountRaw ?? cents((unitPriceRaw as number) * quantity) / 100;
    const unitPrice = unitPriceRaw ?? cents(amount / quantity) / 100;
    if (amount > MAX_AMOUNT) {
      issues.push(issue('items', 'invalid_line', `El total de la línea ${n} supera el máximo permitido`));
      return;
    }
    items.push({ description, quantity, unit_price: unitPrice, amount, line_index: index });
  });
  return { items, issues };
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
  /** Categories are not imported: nothing must load first (§5.4). */
  readonly dependsOn = [] as const;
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
  ) {}

  /** D13 / SP30: born `pending` and without entry, so not high impact. */
  impact(): 'low' {
    return 'low';
  }

  // ── Parsing and catalog ────────────────────────────────────────────────────

  private parse(data: Record<string, unknown>): { parsed?: ParsedRow; issues: ImportRowIssue[] } {
    const issues: ImportRowIssue[] = [];
    const expenseDate = dateOnly(data.expense_date);
    if (!text(data.expense_date) && !(data.expense_date instanceof Date)) {
      issues.push(issue('expense_date', 'required', 'La fecha es obligatoria'));
    } else if (!expenseDate) {
      issues.push(issue('expense_date', 'invalid', 'La fecha no es válida; usa aaaa-mm-dd'));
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
    let categoryId: number | undefined;
    if (parsed.category) {
      const matches = catalog.get(looseKey(parsed.category)) ?? [];
      if (matches.length === 1) {
        categoryId = matches[0].id;
      } else {
        issues.push(
          issue(
            'category',
            'category_not_found',
            `La categoría «${parsed.category}» no existe en Gastos; el gasto se carga «${NO_CATEGORY_LABEL}»`,
            'warning',
          ),
        );
      }
    }
    const dto: CreateExpenseDto = {
      amount: parsed.amount,
      expense_date: parsed.expense_date,
      ...(categoryId !== undefined ? { category_id: categoryId } : {}),
      ...(parsed.description ? { description: parsed.description } : {}),
      ...(parsed.notes ? { notes: parsed.notes } : {}),
      ...(parsed.items.length > 0 ? { items: parsed.items } : {}),
    };
    return { ok: true, parsed, dto, issues };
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

  async validateRows(stagingRows: ImportStagingRow[], _scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const tenant = this.requestTenant();
    const subset = stagingRows.filter((row) => row.status !== 'excluded');
    if (subset.length === 0) return [];
    const catalog = await this.loadCategories(
      this.prisma.withoutScope() as unknown as Prisma.TransactionClient,
      tenant.organization_id,
    );
    return subset.map((row): ImportRowValidation => {
      if (row.action === 'skip') {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: null, issues: [] };
      }
      const resolution = this.resolve(row, catalog);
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

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * Writes one page through the shared writer inside `ctx.tx`. Each row runs
   * under its own savepoint, so a rejected row leaves the page transaction
   * usable. Rows are re-resolved against the categories visible in `ctx.tx`
   * (one deactivated since the preview loads «Sin categoría»).
   */
  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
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
    let savepoints = 0;

    for (const row of stagingRows) {
      const rowId = BigInt(row.id);
      const fail = (code: string, message: string, field?: string): void => {
        results.push({ row_id: rowId, status: 'error', error: { code, message, ...(field ? { field } : {}) } });
      };
      if (row.action === 'skip' || row.status === 'excluded') {
        results.push({ row_id: rowId, status: 'skipped' });
        continue;
      }
      if (row.action === 'error' || row.status === 'error') {
        const first = (row.issues ?? []).find((i) => i.severity === 'error');
        fail(first?.code ?? 'invalid_row', first?.message ?? 'La fila tiene errores; corrígela en Revisar', first?.field);
        continue;
      }
      const resolution = this.resolve(row, catalog);
      if (!resolution.ok) {
        const first = resolution.issues.find((i) => i.severity === 'error');
        fail(first?.code ?? 'invalid_row', first?.message ?? 'Fila inválida', first?.field);
        continue;
      }

      // Own name per row, prefixed with the handler key: never shadows a
      // savepoint the runner opened around the page.
      savepoints += 1;
      const savepoint = `import_expenses_row_${savepoints}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
      try {
        const created = await this.writer.create(resolution.dto, { tx });
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
        results.push({ row_id: rowId, status: 'created', entity_id: toId(created.id) });
      } catch (error) {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        const message = writerErrorMessage(error);
        if (message === null) throw error;
        fail('writer_rejected', message);
      }
    }
    return results;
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
