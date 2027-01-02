import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { CreateAdjustmentDto } from '../../../inventory/adjustments/dto/create-adjustment.dto';
import { importScopedQueryRaw, importScopedSql, tenantSql, type ImportTenantScope } from '../../common/import-tenant-sql';
import type { ImportValidateScope, RevertCtx } from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
} from '../../contracts/imports-contract';
import { textKey } from '../../match/import-existing.core';
import { IMPORT_OUTCOME_CODES } from '../../outcomes/import-row-outcomes.types';
import { BATCHES_CARD, type ImportTargetCard, type ImportValidationPass } from '../../staging/staging.types';
import { isIsoDay } from '../accounting/opening-balances.plan';
import type { RunStockOwner } from '../import-run-stock.preview';
import {
  INVENTORY_ADJUSTMENT_IMPORT_FIELDS,
  InventoryAdjustmentsImportTarget,
  STOCK_ALREADY_LOADED,
  chosenValue,
  decisionReader,
  issue,
  StockRowRefused,
  stockKey,
  stockLineKey,
  text,
  type Catalog,
  type Db,
  type InitialStockLine,
  type ParsedRow,
  type ProductRef,
  type RevertReads,
  type RowPlan,
  type RowPlanInput,
  type StoredDecision,
  type WritePlan,
} from '../inventory-adjustments.import-target';
import { NEW_LOCATION_ANSWER, NEW_LOCATION_DECISION } from '../locations/run-locations';
import { BATCHES_KEY, BATCHES_ONLY, BATCH_EMPTY, BATCH_NOT_CHOSEN, liveBatchTables } from './run-batches';

/**
 * Batches and expirations of the initial stock (odd/tasks/importador-universal.md
 * §18.3; unit u6-08). Covers D21.
 *
 * Como dueño de una tienda que vende productos con vencimiento, quiero que el
 * inventario inicial de mi archivo entre por lotes, con su fabricación y su
 * vencimiento, para saber qué se vence primero sin digitar cada lote; y si me
 * equivoco, deshacer la carga y que la existencia de esos lotes salga.
 *
 * One row = one batch = one item. A row with neither batch nor dates is the
 * stock of its product without batch, as many files mix them: it loads as it
 * would from a stock sheet and counts in the same sum. With a date but no
 * number it is an error: that date would be lost. It is the stock target with a batch: same
 * writer (`createAdjustmentInTransaction`), same event `initial_load`, same
 * effects and undo. The batch is born empty in the savepoint of its row and
 * the adjustment, which carries its `batch_id`, fills it: either both are
 * written or none is.
 *
 * The model has one row per (product, batch number), with one warehouse and
 * whole units (`inventory_batches`): the same batch in a second warehouse,
 * or half a unit, does not fit. That row is an error with its reason and goes
 * to the historical file; it is never rounded nor added to the other one.
 *
 * The batches of a product ARE its stock: its «Cantidad» in Products and its
 * rows of a stock sheet are the same units and are not loaded again
 * (`run-batches.ts`). When both do not add up to the same, a card asks which
 * one loads ({@link decisionCards}).
 */

const BATCH_MAX = 100;

const FIELD = new Map(INVENTORY_ADJUSTMENT_IMPORT_FIELDS.map((field) => [field.key, field]));

export const INVENTORY_BATCH_IMPORT_FIELDS: readonly FieldSpec[] = [
  FIELD.get('sku') as FieldSpec,
  { key: 'batch', label: 'Lote', type: 'string', required: true, synonyms: ['lote', 'batch', 'número de lote', 'numero de lote', 'no. lote', 'nro lote', 'código de lote', 'lot'], examples: ['L-2026-01'], max_length: BATCH_MAX, description: 'Número del lote. Vendix lo guarda una sola vez por producto, en una sola bodega. Vacío: esas unidades entran sin lote' },
  FIELD.get('location') as FieldSpec,
  { ...(FIELD.get('quantity') as FieldSpec), examples: ['30'], description: 'Unidades enteras de este lote' },
  FIELD.get('unit_cost') as FieldSpec,
  { key: 'manufacturing_date', label: 'Fabricación', type: 'date', required: false, synonyms: ['fabricación', 'fabricacion', 'fecha de fabricación', 'fecha de elaboración', 'elaboración', 'producido', 'manufacturing date'], description: 'Día en que se fabricó' },
  { key: 'expiration_date', label: 'Vencimiento', type: 'date', required: false, synonyms: ['vencimiento', 'fecha de vencimiento', 'vence', 'caducidad', 'fecha de caducidad', 'expira', 'expiration date'], description: 'Día en que se vence; va después de la fabricación' },
  FIELD.get('description') as FieldSpec,
];

const EXISTING_ISSUE = issue(
  'sku',
  IMPORT_OUTCOME_CODES.stockOfExisting,
  'Este producto ya existe: su inventario y sus lotes no cambian con esta importación',
  'warning',
);
const NOT_CHOSEN_ISSUE = issue(
  'batch',
  BATCH_NOT_CHOSEN,
  'Elegiste cargar la existencia de este producto sin lote: esta fila no se carga y queda en el archivo histórico',
  'warning',
);
const EMPTY_ISSUE = issue('quantity', BATCH_EMPTY, 'Este lote no tiene unidades: no se carga y queda en el archivo histórico', 'warning');
const BATCHES_ONLY_ISSUE = issue(
  'batch',
  BATCHES_ONLY,
  'Elegiste cargar los lotes: mientras todos los lotes de este producto tengan error, el producto entra sin existencia',
  'warning',
);
const BATCH_EXISTS = 'batch_exists';
/** The model keeps each batch of a product once, in one warehouse. */
const BATCH_REPEATED = 'batch_repeated';
const batchExistsMessage = (batch: string): string =>
  `El lote «${batch}» de este producto ya está en tu tienda: escribe otro número de lote`;

/** Answers of the card «la suma de los lotes no es la existencia». */
export const BATCHES_ANSWER = { batches: 'batches', stock: 'stock' } as const;

/** A batch of the file that can load, and its place when it is already known. */
interface FileBatch {
  quantity: number;
  location_id: number | null;
}

/** A product whose batches do not add up to its stock. */
export interface BatchDifference {
  sku: string;
  stock: number;
  batches: number;
  /** Same units, in other warehouses. */
  moved: boolean;
}

/** What the batches of the whole file say, worked out once per pass. */
interface BatchFacts {
  /** What the sheets before this one already take: position → row (0: another sheet). */
  seen: Map<string, number>;
  /** The card goes on the first sheet of batches. */
  first_sheet: string | null;
  differences: BatchDifference[];
  subject: string;
  /** `textKey` of the products the person loads without batches. */
  without: ReadonlySet<string>;
  /** `textKey` of the ones whose batches all have an error, when the person chose the batches. */
  only: ReadonlySet<string>;
  /** Rows whose batch the store already has, with its number. */
  in_store: Map<number, string>;
}

/** What an undo reads of a batch. */
interface UndoneBatch {
  id: number;
  available: number;
  used: number;
}

type Scope = ImportValidateScope & ImportValidationPass;

const subjectOf = (differences: readonly BatchDifference[], lines: ReadonlyMap<string, string>): string =>
  createHash('sha256')
    .update(differences.map((d) => `${textKey(d.sku)}:${d.stock}:${d.batches}:${d.moved ? lines.get(d.sku) : ''}`).sort().join('|'))
    .digest('hex')
    .slice(0, 32);

const byPlace = (rows: readonly { location_id: number | null; quantity: number }[]): Map<number | null, number> => {
  const out = new Map<number | null, number>();
  for (const { location_id, quantity } of rows) out.set(location_id, (out.get(location_id) ?? 0) + quantity);
  return out;
};

const total = (rows: readonly { quantity: number }[]): number => rows.reduce((sum, { quantity }) => sum + quantity, 0);

/** Item of the units without batch of a sheet of batches: its adjustment, in negative, so it is never the id of a batch. */
const looseItemId = (adjustmentId: number): number => -adjustmentId;
const isLooseItem = (item: Pick<ImportRunItem, 'entity_id'>): boolean => item.entity_id !== null && item.entity_id < 0;

/** Batch `b` an import made, its undo left empty and nothing ever used: the next load takes it back. */
const reusableBatch = (store: ImportTenantScope): Prisma.Sql =>
  Prisma.sql`(b."quantity" = 0 AND b."quantity_used" = 0
          AND NOT EXISTS (SELECT 1 FROM "inventory_serial_numbers" s WHERE s."batch_id" = b."id")
          AND NOT EXISTS (SELECT 1 FROM "stock_transfer_items" x WHERE x."batch_id" = b."id")
          AND EXISTS (SELECT 1 FROM "import_run_items" i WHERE ${tenantSql(store, 'i')}
            AND i."entity" = ${BATCHES_KEY} AND i."entity_id" = b."id" AND i."revert_status" = 'reverted'))`;

export class InventoryBatchesImportTarget extends InventoryAdjustmentsImportTarget {
  override readonly key = BATCHES_KEY;
  override readonly movements: readonly MovementKind[] = ['initial_stock'];
  override readonly fields: readonly FieldSpec[] = INVENTORY_BATCH_IMPORT_FIELDS;
  /** No «duplicate» card: it would leave the second warehouse of a batch out without saying why ({@link repeatIssue}). */
  override readonly matchKeys: readonly (readonly string[])[] = [];
  override readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.inventory_batches.load;
  override readonly revertPermission = IMPORT_TARGET_PERMISSIONS.inventory_batches.revert as readonly string[];
  readonly decisionKinds: readonly ImportDecisionKind[] = ['document_total'];

  /** Units without batch the page already took, by warehouse: their items are written after it. */
  private readonly looseInPage = new WeakMap<Catalog, Map<string, number>>();

  /** Batches of the items of an undo, by adjustment, read once per plan. */
  private readonly undone = new WeakMap<RevertReads, Promise<ReadonlyMap<number, UndoneBatch>>>();

  // ── Rows ───────────────────────────────────────────────────────────────────

  protected override parse(data: Record<string, unknown>, movement: MovementKind): { parsed?: ParsedRow; issues: ImportRowIssue[] } {
    const { batch: rawBatch, expiration_date: rawExpiration, ...stock } = data;
    const { parsed, issues } = this.parseStock(stock, movement);
    const own: ImportRowIssue[] = [];
    const number = text(rawBatch);
    if (!number && (text(data.manufacturing_date) ?? text(rawExpiration))) {
      own.push(issue('batch', 'required', 'Falta el número del lote: sin él se perdería su fecha'));
    }
    if (number && number.length > BATCH_MAX) own.push(issue('batch', 'invalid', `El número del lote no puede pasar de ${BATCH_MAX} caracteres`));
    const day = (field: string, label: string, value: unknown): string | null => {
      const written = text(value);
      if (written === null || isIsoDay(written)) return written;
      own.push(issue(field, 'invalid', `La fecha de ${label} «${written}» no es válida`));
      return null;
    };
    const manufacturing_date = day('manufacturing_date', 'fabricación', data.manufacturing_date);
    const expiration_date = day('expiration_date', 'vencimiento', rawExpiration);
    if (manufacturing_date && expiration_date && expiration_date <= manufacturing_date) {
      own.push(issue('expiration_date', 'invalid', `El vencimiento (${expiration_date}) debe ser después de la fabricación (${manufacturing_date})`));
    }
    const all = [...issues, ...own];
    if (!parsed || own.length > 0) return { issues: all };
    if (!number) return { parsed, issues: all };
    return { parsed: { ...parsed, batch: { number, manufacturing_date, expiration_date } }, issues: all };
  }

  protected override get existingIssue(): ImportRowIssue {
    return EXISTING_ISSUE;
  }

  /** One batch number per product, whatever the variant or the warehouse (`@@unique([product_id, batch_number])`). */
  protected override repeatKey(product: Pick<ProductRef, 'product_id' | 'variant_id'>, locationId: number, parsed: ParsedRow): string {
    if (!parsed.batch) return `loose:${stockKey(product, locationId)}`;
    return `p${product.product_id}:${parsed.batch.number}`;
  }

  protected override newRepeatKey(owner: RunStockOwner, locationId: number, parsed: ParsedRow): string {
    if (!parsed.batch) return `loose:${stockLineKey(owner.sku, locationId)}`;
    return `s${textKey(owner.product_sku ?? owner.sku)}:${parsed.batch.number}`;
  }

  protected override repeatIssue(first: number, parsed: ParsedRow): ImportRowIssue {
    const where = first > 0 ? `la fila ${first}` : 'otra hoja';
    if (!parsed.batch) return issue('sku', 'duplicate', `Este producto ya viene sin lote en la misma bodega en ${where}: junta las cantidades en una fila`);
    const batch = parsed.batch.number;
    return issue(
      'batch',
      BATCH_REPEATED,
      `El lote «${batch}» de este producto ya viene en ${where} y Vendix guarda cada lote una sola vez, en una sola bodega. Esta fila no se carga: si es la misma bodega, junta las cantidades en una fila; si es otra, escríbelo con otro número (p. ej. «${batch} B»)`,
    );
  }

  protected override seenInPreview(scope: ImportValidateScope): Map<string, number> {
    return (scope.pass?.get('batch_facts') as BatchFacts | undefined)?.seen ?? new Map();
  }

  // ── The batches of the whole file ──────────────────────────────────────────

  override async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    // The positions taken are kept in the pass: its pages are one table.
    const pass = scope.pass ?? new Map<string, unknown>();
    const { without, only, in_store } = await this.batchFacts({ ...scope, pass });
    const out = await super.validateRows(stagingRows, { ...scope, pass });
    const skuOf = new Map(stagingRows.map((row) => [row.id, textKey(row.data.sku) ?? '']));
    const empty = new Set(stagingRows.flatMap((row) => (text(row.data.batch) && Number(text(row.data.quantity) ?? NaN) === 0 ? [row.id] : [])));
    return out.map((found): ImportRowValidation => {
      const sku = skuOf.get(found.row_id) ?? '';
      const number = in_store.get(found.row_id);
      const result: ImportRowValidation =
        found.action === 'create' && number !== undefined
          ? { ...found, action: 'error', status: 'error', issues: [issue('batch', BATCH_EXISTS, batchExistsMessage(number))] }
          : found;
      if (result.action === 'create' && without.has(sku)) return { ...result, action: 'skip', status: 'warning', issues: [NOT_CHOSEN_ISSUE] };
      if (result.action === 'error' && only.has(sku)) return { ...result, issues: [...result.issues, BATCHES_ONLY_ISSUE] };
      // A list of batches has the ones that ran out too. Another problem of the row still counts.
      if ((result.action === 'error' || result.action === 'create') && empty.has(found.row_id) && result.issues.every(({ field, severity }) => field === 'quantity' || severity !== 'error')) {
        return { ...result, action: 'skip', status: 'warning', issues: [EMPTY_ISSUE] };
      }
      return result;
    });
  }

  /**
   * «La suma de los lotes no es la existencia» (§18.3): one card for the
   * file, on its first sheet of batches. High impact: until it is answered
   * nothing loads. Another difference asks again.
   */
  async decisionCards(scope: Scope): Promise<ImportTargetCard[]> {
    const { first_sheet, differences, subject } = await this.batchFacts(scope);
    if (differences.length === 0 || first_sheet !== String(scope.table_id)) return [];
    const one = differences.length === 1;
    const none = differences.some(({ batches }) => batches === 0);
    const named = differences.slice(0, 3).map(({ sku, stock, batches, moved }) =>
      moved ? `«${sku}»: las mismas ${stock}, en otras bodegas` : `«${sku}»: lotes ${batches}, existencia ${stock}`);
    return [
      {
        kind: 'document_total',
        column: BATCHES_CARD,
        impact: 'high',
        message: `${one ? 'En un producto' : `En ${differences.length} productos`} los lotes no suman la existencia que trae tu archivo (${named.join('; ')}${differences.length > 3 ? '…' : ''}). Los lotes con error no cuentan. ¿Qué cargamos?`,
        options: [
          { value: BATCHES_ANSWER.batches, label: 'Cargar los lotes', description: `La existencia queda en la suma de sus lotes${none ? '; un producto con todos sus lotes con error queda sin existencia' : ''}` },
          { value: BATCHES_ANSWER.stock, label: 'Cargar la existencia sin lote', description: `${one ? 'Los lotes de ese producto' : 'Los lotes de esos productos'} no se cargan y quedan en el archivo histórico` },
        ],
        details: { reason: 'batches_differ', count: differences.length, differences: differences.slice(0, 20) },
        subject,
      },
    ];
  }

  /**
   * Read of the rows themselves and not of how they were validated: the card
   * goes before the rows, and an answer changes what these say. The rules are
   * the ones of `validateRows`: the first of a repeated batch, of a product
   * the run creates and with a warehouse that exists. A product none of whose
   * batches passes them adds up to 0: its stock does not load without batch
   * unless the person says so.
   */
  private async batchFacts(scope: ImportValidateScope): Promise<BatchFacts> {
    const known = scope.pass?.get('batch_facts') as BatchFacts | undefined;
    if (known) return known;
    const facts: BatchFacts = { seen: new Map(), first_sheet: null, differences: [], subject: '', without: new Set(), only: new Set(), in_store: new Map() };
    scope.pass?.set('batch_facts', facts);
    const runId = scope.run_id;
    if (runId === undefined || scope.movement !== 'initial_stock') return facts;
    const storeId = Number(RequestContextService.getStoreId());
    const store: ImportTenantScope = { store_id: storeId };
    const db = this.prisma.withoutScope() as unknown as Db;
    const staged = await importScopedQueryRaw<{ id: bigint | number; table_id: string; data: Record<string, unknown> | null }[]>(
      db,
      importScopedSql`
        SELECT r."id", r."table_id"::text AS table_id, r."data"
        FROM "import_staging_rows" r JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
        WHERE ${tenantSql(store, 'r')} AND r."run_id" = ${runId} AND ${liveBatchTables()} AND r."excluded" = false
        ORDER BY r."table_id", r."row_number", r."id"`,
    );
    if (staged.length === 0) return facts;
    facts.first_sheet = staged[0].table_id;
    const decisions = await importScopedQueryRaw<(StoredDecision & { subject: string | null })[]>(
      db,
      importScopedSql`
        SELECT d."kind", d."chosen", d."table_id"::text AS table_id, d."suggested", d."suggested" ->> 'subject' AS subject
        FROM "import_decisions" d
        WHERE ${tenantSql(store, 'd')} AND d."run_id" = ${runId} AND d."status" = 'resolved'
          AND d."kind" IN ('location', 'document_total')`,
    );
    const decided = decisionReader(decisions);
    const created = (await this.runStockFacts(storeId, scope))?.created;
    const read = await this.loadCatalog(db, storeId, staged.flatMap(({ data }) => text(data?.sku) ?? []), runId);
    const catalog = await this.withFileLocations(read, db, storeId, runId);
    const ownerOf = (sku: string | null) => (sku ? this.stockOwner(sku, catalog, created?.owners) : null);
    const kept = await this.batchesKept(db, storeId, staged.flatMap(({ data }) => {
      const owner = ownerOf(text(data?.sku));
      return owner && !('product_id' in owner) ? (textKey(owner.product_sku ?? owner.sku) ?? []) : [];
    }));
    const batches = new Map<string, { sku: string; own: FileBatch[] }>();
    const taken = new Set<string>();
    // Both sides in the unit of the product: a batch of 10 kg is the 10.000 g of its stock (u5-60).
    const rows = await this.initialRows(
      db,
      storeId,
      runId,
      staged.map(({ id, table_id, data }) => ({ id: Number(id), table_id, data: data ?? {} })),
      (sku) => ownerOf(sku)?.stock_unit,
    );
    for (const { id, table_id, data } of staged) {
      const sku = text(data?.sku);
      const owner = ownerOf(sku);
      const key = textKey(sku);
      if (!sku || !key || !owner) continue;
      const product = batches.get(key) ?? { sku, own: [] };
      batches.set(key, product);
      const parsed = rows.get(Number(id));
      if (!parsed) continue;
      const claimAt = (at: number) => ('product_id' in owner ? this.repeatKey(owner, at, parsed) : this.newRepeatKey(owner, at, parsed));
      if (parsed.batch && kept.has(claimAt(0))) {
        facts.in_store.set(Number(id), parsed.batch.number);
        continue;
      }
      const creates = decided(NEW_LOCATION_DECISION, table_id) === NEW_LOCATION_ANSWER.create;
      const place = this.resolveLocation({ ...catalog, creates }, parsed.location, decided('location', table_id));
      const anywhere = catalog.locations.length > 0 || !!catalog.file?.coming.length;
      if (place.issue?.severity === 'error' && anywhere) continue;
      const claim = claimAt(place.location?.id ?? 0);
      if (taken.has(claim)) continue;
      taken.add(claim);
      if (BigInt(table_id) < BigInt(scope.table_id)) facts.seen.set(claim, 0);
      product.own.push({ quantity: parsed.quantity, location_id: place.location?.id ?? null });
    }
    if (!created || batches.size === 0) return facts;
    const stock = new Map<string, InitialStockLine[]>();
    for (const line of await this.initialStockPlan(storeId, runId, { created, without_batches: true })) {
      const key = textKey(line.sku) ?? '';
      if (batches.has(key)) stock.set(key, [...(stock.get(key) ?? []), line]);
    }
    const places = new Map<string, string>();
    for (const [key, lines] of stock) {
      const { sku, own } = batches.get(key) as { sku: string; own: FileBatch[] };
      const [units, sum] = [total(lines), total(own)];
      // Only a stock sheet that names its warehouses says where the units are.
      const located = lines.every((line) => line.named && line.location_id !== null) && own.every((batch) => batch.location_id !== null);
      const [there, here] = [byPlace(lines), byPlace(own)];
      const moved = units === sum && sum > 0 && located && (there.size !== here.size || [...there].some(([at, quantity]) => here.get(at) !== quantity));
      if (units === sum && !moved) continue;
      facts.differences.push({ sku, stock: units, batches: sum, moved });
      places.set(sku, JSON.stringify([[...there].sort(), [...here].sort()]));
    }
    facts.subject = subjectOf(facts.differences, places);
    const answer = decisions.find(
      (d) => d.kind === 'document_total' && (d.suggested as { column?: unknown } | null)?.column === BATCHES_CARD && d.subject === facts.subject,
    );
    const chosen = answer ? chosenValue(answer.chosen) : null;
    const keysOf = (differences: readonly BatchDifference[]) => new Set(differences.flatMap(({ sku }) => textKey(sku) ?? []));
    if (chosen === BATCHES_ANSWER.stock) facts.without = keysOf(facts.differences);
    if (chosen === BATCHES_ANSWER.batches) facts.only = keysOf(facts.differences.filter(({ batches }) => batches === 0));
    return facts;
  }

  /** Who takes the stock of a SKU: a product the run left in the store, or one it will create. `null`: nobody. */
  private stockOwner(sku: string, catalog: Catalog, owners: ReadonlyMap<string, RunStockOwner> | undefined): ProductRef | RunStockOwner | null {
    const product = catalog.products.get(sku);
    if (product) return 'error' in product || !product.by_run ? null : product;
    const owner = owners?.get(textKey(sku) ?? '');
    return !owner || owner.variant_skus || !owner.tracks ? null : owner;
  }

  /**
   * Positions ({@link newRepeatKey}) of the batches the store already has of
   * those products: a new variant goes in a product that is already there, and
   * its batches are the ones of the product.
   */
  private async batchesKept(db: Db, storeId: number, products: string[]): Promise<ReadonlySet<string>> {
    if (products.length === 0) return new Set();
    const store: ImportTenantScope = { store_id: storeId };
    const found = await importScopedQueryRaw<{ sku: string; batch: string }[]>(
      db,
      importScopedSql`
        SELECT p."sku", b."batch_number" AS batch
        FROM "inventory_batches" b JOIN "products" p ON p."id" = b."product_id"
        WHERE ${tenantSql(store, 'p')} AND lower(btrim(p."sku")) = ANY(${[...new Set(products)]}::text[]) AND NOT ${reusableBatch(store)}`,
    );
    return new Set(found.map(({ sku, batch }) => `s${textKey(sku)}:${batch}`));
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * Its own stock is the one of the batch, which starts at 0: other batches of
   * the product do not count, nor its units without batch when they came in a
   * sheet of batches too. Any others there are the same units another way.
   */
  protected override async planRow(db: Db, catalog: Catalog, input: RowPlanInput): Promise<RowPlan> {
    const { product, parsed, location } = input;
    const storeId = Number(RequestContextService.getStoreId());
    const store: ImportTenantScope = { store_id: storeId };
    if (parsed.batch) {
      const [batch] = await this.batchNumbered(db, storeId, product.product_id, parsed.batch.number);
      if (batch && !batch.reusable) return { error: batchExistsMessage(parsed.batch.number), code: BATCH_EXISTS };
    }
    // Not `input.current`: in the preview it counts the batches of the rows before, which are not in the store yet.
    const [found] = await importScopedQueryRaw<{ loose: number; own: number }[]>(
      db,
      importScopedSql`
        SELECT (s."quantity_on_hand" - COALESCE((SELECT SUM(b."quantity" - b."quantity_used") FROM "inventory_batches" b
            WHERE b."product_id" = s."product_id" AND b."product_variant_id" IS NOT DISTINCT FROM s."product_variant_id"
              AND b."location_id" = s."location_id"), 0))::int AS loose,
          COALESCE((SELECT SUM(a."quantity_change") FROM "inventory_adjustments" a
            JOIN "import_run_items" i ON i."entity" = ${BATCHES_KEY} AND i."entity_id" = -a."id" AND i."revert_status" <> 'reverted' AND ${tenantSql(store, 'i')}
            WHERE a."product_id" = s."product_id" AND a."product_variant_id" IS NOT DISTINCT FROM s."product_variant_id"
              AND a."location_id" = s."location_id"), 0)::int AS own
        FROM "stock_levels" s JOIN "products" p ON p."id" = s."product_id"
        WHERE ${tenantSql(store, 'p')} AND s."product_id" = ${product.product_id}
          AND s."product_variant_id" IS NOT DISTINCT FROM ${product.variant_id}::int AND s."location_id" = ${location.id}`,
    );
    const page = this.looseInPage.get(catalog) ?? new Map<string, number>();
    this.looseInPage.set(catalog, page);
    const place = stockKey(product, location.id);
    const loose = Number(found?.loose ?? 0) - (parsed.batch ? Number(found?.own ?? 0) + (page.get(place) ?? 0) : 0);
    if (loose > 0) {
      return {
        error: `Este producto ya tiene ${loose} unidades sin lote en «${location.name}»: deja la cantidad en un solo lugar`,
        code: STOCK_ALREADY_LOADED,
      };
    }
    if (!parsed.batch) page.set(place, parsed.quantity);
    return super.planRow(db, catalog, { ...input, current: 0 });
  }

  /** The batch of that number. */
  private async batchNumbered(db: Db, storeId: number, productId: number, number: string): Promise<{ id: number; reusable: boolean }[]> {
    const store: ImportTenantScope = { store_id: storeId };
    const found = await importScopedQueryRaw<{ id: number; reusable: boolean }[]>(
      db,
      importScopedSql`
        SELECT b."id", ${reusableBatch(store)} AS reusable
        FROM "inventory_batches" b JOIN "products" p ON p."id" = b."product_id"
        WHERE ${tenantSql(store, 'p')} AND b."product_id" = ${productId} AND b."batch_number" = ${number}`,
    );
    return found.map((row) => ({ id: Number(row.id), reusable: !!row.reusable }));
  }

  /** Creates the batch, empty, or takes back the one an undo left empty. The adjustment fills it. */
  protected override async prepareWrite(
    tx: Db,
    { store_id, parsed, product, plan }: { store_id: number; organization_id: number; parsed: ParsedRow; product: ProductRef; plan: WritePlan },
  ): Promise<WritePlan> {
    const { batch } = parsed;
    if (!batch) return { ...plan, beside_batches: true };
    const store: ImportTenantScope = { store_id };
    const locationId = Number(plan.dto.location_id);
    const [known] = await this.batchNumbered(tx, store_id, product.product_id, batch.number);
    if (known && !known.reusable) throw new StockRowRefused(BATCH_EXISTS, batchExistsMessage(batch.number));
    const dates = [batch.manufacturing_date, batch.expiration_date].map((value) => Prisma.sql`${value}::date::timestamp`);
    const [written] = await importScopedQueryRaw<{ id: number }[]>(
      tx,
      known
        ? importScopedSql`
            UPDATE "inventory_batches" b SET "product_variant_id" = ${product.variant_id}::int, "location_id" = ${locationId},
              "manufacturing_date" = ${dates[0]}, "expiration_date" = ${dates[1]}, "updated_at" = now()
            FROM "products" p
            WHERE b."id" = ${known.id} AND p."id" = b."product_id" AND ${tenantSql(store, 'p')} AND b."quantity" = 0 AND b."quantity_used" = 0
            RETURNING b."id"`
        : importScopedSql`
            INSERT INTO "inventory_batches" ("product_id", "product_variant_id", "batch_number", "quantity", "quantity_used",
              "manufacturing_date", "expiration_date", "location_id", "created_at", "updated_at")
            SELECT p."id", ${product.variant_id}::int, ${batch.number}, 0, 0, ${dates[0]}, ${dates[1]}, ${locationId}, now(), now()
            FROM "products" p WHERE p."id" = ${product.product_id} AND ${tenantSql(store, 'p')}
            ON CONFLICT ("product_id", "batch_number") DO NOTHING
            RETURNING "id"`,
    );
    // Somebody wrote it meanwhile: the row fails and nothing of it stays.
    if (!written) throw new StockRowRefused(BATCH_EXISTS, batchExistsMessage(batch.number));
    return { ...plan, dto: { ...plan.dto, batch_id: Number(written.id) } as CreateAdjustmentDto };
  }

  protected override recordId({ dto }: WritePlan, adjustmentId: number): number {
    return dto.batch_id ?? looseItemId(adjustmentId);
  }

  // ── Undo ───────────────────────────────────────────────────────────────────

  /** The compensation empties the batch, which stays at 0 with its history. Units without batch go back as any stock. */
  protected override async compensationFor(
    item: ImportRunItem,
    db: Db,
    effects?: ImportRunEffect[],
    onHand?: ReadonlyMap<string, number>,
    reads?: RevertReads,
  ): ReturnType<InventoryAdjustmentsImportTarget['compensationFor']> {
    if (isLooseItem(item)) return super.compensationFor(item, db, effects, onHand, reads);
    // Each batch goes back over its own units, whatever the others of its warehouse do.
    const stock = await super.compensationFor(item, db, effects, undefined, reads);
    if (!stock || 'blocked' in stock) return stock;
    const batch = await this.batchOf(item, db, stock.adjustment.ref_id as number, reads);
    if (!batch || batch.used > 0 || batch.available !== stock.change) return { blocked: 'stock_moved_after' };
    return {
      ...stock,
      key: `batch:${batch.id}`,
      dto: { ...stock.dto, batch_id: batch.id, quantity_after: batch.available - stock.change },
      current: stock.current && { ...stock.current, quantity_on_hand: batch.available },
      place: { key: stock.key, quantity: stock.current?.quantity_on_hand ?? 0 },
    };
  }

  /** The batch of an adjustment; with `reads`, the ones of the whole undo at once. */
  private async batchOf(item: ImportRunItem, db: Db, adjustmentId: number, reads?: RevertReads): Promise<UndoneBatch | undefined> {
    if (!reads) return (await this.batchesOf(item, db, adjustmentId)).get(adjustmentId);
    const all = this.undone.get(reads) ?? this.batchesOf(item, db);
    this.undone.set(reads, all);
    return (await all).get(adjustmentId);
  }

  /** Batches of the adjustments of a run, or of one of them. */
  private async batchesOf(item: ImportRunItem, db: Db, adjustmentId: number | null = null): Promise<Map<number, UndoneBatch>> {
    const store: ImportTenantScope = { store_id: item.store_id };
    const found = await importScopedQueryRaw<{ adjustment_id: number; id: number; available: number; used: number }[]>(
      db,
      importScopedSql`
        SELECT a."id" AS adjustment_id, b."id", b."quantity" - b."quantity_used" AS available, b."quantity_used" AS used
        FROM "import_run_effects" f
        JOIN "inventory_adjustments" a ON a."id" = f."ref_id"
        JOIN "inventory_batches" b ON b."id" = a."batch_id"
        JOIN "products" p ON p."id" = b."product_id"
        WHERE ${tenantSql(store, 'f')} AND ${tenantSql(store, 'p')} AND f."run_id" = ${item.run_id} AND f."kind" = 'inventory_adjustment'
          AND (${adjustmentId}::int IS NULL OR f."ref_id" = ${adjustmentId}::int)`,
    );
    return new Map(found.map((row) => [Number(row.adjustment_id), { id: Number(row.id), available: Number(row.available), used: Number(row.used) }]));
  }

  /** The batch is not as the load left it: other units, another warehouse, or serials or transfers that name it. */
  protected override async ownActivity(items: ImportRunItem[], effects: ImportRunEffect[], { tx }: Pick<RevertCtx, 'tx' | 'now'>): Promise<LaterActivity[]> {
    const live = new Set(
      effects.filter((effect) => effect.kind === 'inventory_adjustment' && effect.compensated_by_ref_id === null).map((effect) => effect.item_id),
    );
    const own = items.filter((item) => live.has(item.id) && !isLooseItem(item));
    if (own.length === 0) return [];
    const store: ImportTenantScope = { store_id: own[0].store_id };
    const found = await importScopedQueryRaw<{ item_id: bigint | number; batch_id: number | null }[]>(
      tx,
      importScopedSql`
        SELECT f."item_id", b."id" AS batch_id
        FROM "import_run_effects" f
        LEFT JOIN "inventory_adjustments" a ON a."id" = f."ref_id"
        LEFT JOIN "inventory_batches" b ON b."id" = a."batch_id"
        WHERE ${tenantSql(store, 'f')} AND f."item_id" = ANY(${own.map((item) => item.id)}::bigint[]) AND f."kind" = 'inventory_adjustment'
          AND (b."id" IS NULL OR b."quantity_used" > 0 OR b."quantity" <> a."quantity_change" OR b."location_id" IS DISTINCT FROM a."location_id"
            OR EXISTS (SELECT 1 FROM "inventory_serial_numbers" s WHERE s."batch_id" = b."id")
            OR EXISTS (SELECT 1 FROM "stock_transfer_items" x WHERE x."batch_id" = b."id"))`,
    );
    return found.map(({ item_id, batch_id }) => ({
      item_id: Number(item_id),
      reason: 'stock_moved_after' as const,
      ...(batch_id === null ? {} : { ref: { ref_table: 'inventory_batches', ref_id: Number(batch_id) } }),
    }));
  }
}
