import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  AdjustmentTransactionResult,
  InventoryAdjustmentsService,
} from '../../inventory/adjustments/inventory-adjustments.service';
import type { CreateAdjustmentDto } from '../../inventory/adjustments/dto/create-adjustment.dto';
import type { AdjustmentType } from '../../inventory/adjustments/interfaces/inventory-adjustment.interface';
import {
  GATE_RETRY_BY_REQUESTER,
  gateRequestHash,
  operationIsGoverned,
  requestApproval,
  type ApprovalGateInput,
  type GateDecision,
  type GateRow,
} from '../../workflows/gates/approval-gate';
import { runStockBatch } from '../../inventory/shared/helpers/stock-batch.helper';
import { lockStockLevel } from '../../inventory/shared/helpers/stock-lock.helper';
import { withdrawGate, type GateRequestCanceller } from '../../workflows/gates/gate-resolution';
import { rememberFixedReads } from './import-fixed-reads';
import { IMPORT_WITHDRAW_BATCH, countWithdrawTry, importRequestsToWithdraw, markImportRequests, takeRequestToWithdraw } from './import-approval-marks';
import {
  ImportEntryReversalAdapter,
  withEntryReversalRetry,
} from '../accounting/import-entry-reversal.adapter';
import {
  SUBLEDGERS_KIND,
  SUBLEDGERS_NO,
  countsOnBoth,
  countsOnRun,
  isSubledgersYes,
  subledgerColumnOf,
  subledgersPostsIn,
  subledgersSeenOf,
  subledgersSpeakFor,
  subledgersStoresOf,
  subledgersSubject,
  withoutBookFigures,
  hideBookFigures,
  ANSWER_AGAIN,
  type SubledgerColumn,
  type SubledgersNow,
  newlyBrought,
} from './import-subledgers-answer';
import { keptInBalance } from '../accounting/included-in-balance';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import { ImportStockWriteLostError, isStockWorthRetrying, watchDbFailure } from '../apply/import-apply-db-failure';
import { IMPORT_COUNT_EXCLUDED, IMPORT_STOCK_NOT_LOADED, type ImportApplyPageCtx } from '../apply/import-apply.types';
import { computeImportAfterHash } from './bulk-import-target.adapter';
import {
  MEASURE_CODES,
  STOCKED_KEY,
  costInStock,
  exactCost,
  fileStock,
  type FileStock,
  costUnitIn,
  measureNumber,
  needsColumn,
  readInStock,
  stockUnitOf,
  withStatedUnits,
  type ColumnDecimal,
  type MeasureColumn,
} from './products-measure';
import { quantityDecimals } from '../staging/quantity-decimals';
import { IMPORT_NEVER_REPEATS, MATCH_KEY_SEPARATOR, columnRef, compileLayout, entryRef, isFileNumber, layoutRow, readColumnMap, readLayoutOps, readRaw, writtenTexts } from '../staging/staging-layout';
import { importRetriedRuns, leftWithoutStock } from '../common/import-retried-runs';
import { importSplitOtherParts } from '../common/import-split-runs';
import type { UomRef } from '@common/money-kernel/uom-conversion';
import {
  type ImportDecisionOption,
  IMPORT_TARGET_PERMISSIONS,
  importCanLoad,
  importRevertSourceModule,
  importSourceModule,
  importTargetEnabled,
  type EffectKind,
  type EffectRefStatus,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type ImportTargetKey,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertBlockReason,
  type RevertOutcome,
} from '../contracts/imports-contract';
import type {
  ApplyCtx,
  ApplyRowEffect,
  ApplyRowResult,
  ImportJobSnapshot,
  ImportTargetHandler,
  ImportValidateScope,
  PreparedRunItem,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import {
  INVENTORY_ADJUSTED_SOURCE_TYPE,
  PosteriorActivityProbe,
  mergeLaterActivity,
  sameDecimal,
  type RevertItemReference,
} from '../revert/posterior-activity.probe';
import { LAYAWAY_RESERVED_KEY } from '../revert/import-revert-words';
import { textKey } from '../match/import-existing.core';
import type { ExistingRawClient } from '../match/import-existing.reader';
import { fileRowOf, fileRowsWith, type ImportFileRepeatHooks, type ImportFileRow, type ImportFileScope } from '../match/import-file-repeats';
import type { ImportShownStock } from '../match/import-existing-choice';
import type { ImportExistingVerdict } from '../match/import-existing.types';
import { IMPORT_OUTCOME_CODES, STOCK_BY_HAND } from '../outcomes/import-row-outcomes.types';
import { STAGING_IGNORED_TABLE_STATUSES, STAGING_REPLACED_BY_KEY, importDecisionKey, isStagingTableReplaced } from '../staging/staging.types';
import type { OpeningBalancesImportTarget } from './accounting/opening-balances.import-target';
import { formatAmount } from './accounting/opening-balances.plan';
import { discountedByOpening } from './accounting/opening-discount';
import type { ImportRunStockPreview, RunStockCatalog, RunStockOwner } from './import-run-stock.preview';
import type { LocationsImportTarget } from './locations/locations.import-target';
import { BATCHES_KEY, STOCK_IN_BATCHES, readBatchedSkus } from './inventory-batches/run-batches';
import {
  NEW_LOCATIONS_MAX,
  NEW_LOCATION_ANSWER,
  NEW_LOCATION_COLUMN,
  NEW_LOCATION_DECISION,
  canNameLocation,
  comingLocationId,
  freeLocationCode,
  readFileLocations,
  type FileLocation,
  type FileLocations,
} from './locations/run-locations';

/**
 * Stock target of the universal importer (odd/tasks/importador-universal.md
 * §5.3.2, §9.2, §9.4; unit u3-05). Covers R8, D2, D7, D17.
 *
 * Como dueño de una tienda que carga su inventario con el Importador, quiero
 * cargar stock inicial, un conteo físico o ajustes (±) por SKU y bodega para
 * tener el stock correcto sin digitarlo; y si me equivoco, deshacer la carga
 * con una «Reversión de importación #N» que deje el kardex, las capas de
 * costo, el costo del producto y el asiento como estaban antes.
 *
 * Writer (C1): `createAdjustmentInTransaction`, the same one the legacy paths
 * use, inside the runner's transaction (`ctx.tx`) with
 * `source_module = importSourceModule(run.public_id)`. The compensation of the
 * undo is a `manual_correction` with `reason_code = 'import_revert'` and
 * `source_module = importRevertSourceModule(revert.public_id)`, never
 * announced to accounting (no 5295 line): the original entry is reverted
 * with u3-02 instead.
 *
 * Tenancy: `ctx.tx` has no store scope, so every read and write carries the
 * store or organization explicitly (`importScopedSql` + `tenantSql`).
 *
 * What the runner (u2-05) and the undo engine (u3-13) need beyond the frozen
 * handler contract (`ApplyRowResult` / `ApplyRowEffect` have no slot for it):
 * - each effect also carries `product_id`, `variant_id` and, for
 *   `accounting_entry`, `ref_status` ({@link InventoryApplyRowEffect});
 * - `initial_stock` only writes over products and variants the SAME run
 *   created (§18.4.2, u6-22): a row of any other record is «Ya existe»
 *   (`stock_of_existing`) and it never becomes a count;
 * - {@link initialStockPlan} says before loading what stock the run will
 *   write and with what cost, for the entries of the preview;
 * - {@link afterCommit} emits the pending `inventory.adjusted` events after
 *   the page commits and again when a run resumes (idempotent);
 * - {@link approvalCard} (read-only) feeds the preview card `approval`
 *   («Solicitar aprobación para las N filas» / «Excluir conteos y ajustes»);
 * - {@link requestApprovals} / {@link requestRevertApprovals} open the
 *   approval requests BEFORE the transaction (SP21), never reopen a rejected
 *   one, and throw {@link ImportApprovalRequiredError} while any is pending.
 *
 * The organization adjustments (u3-19, `./org-adjustments/`) extend this
 * class: same writer, effects and undo, in the store of each location. Their
 * seams are the `protected` members under «Tenant of a row».
 */

// ─── Public constants and types ─────────────────────────────────────────────

/** `reason_code` of the compensating adjustment of an undo (§9.4). */
export const INVENTORY_IMPORT_REVERT_REASON_CODE = 'import_revert';
/** What a flow governs to hold an adjustment. */
const ADJUSTMENT_OPERATION = 'inventory_adjustment.create' as const;

/** Adjustment types a `stock_adjustment` row may carry (`schema.prisma`). */
export const STOCK_ADJUSTMENT_TYPES = [
  'damage',
  'loss',
  'theft',
  'expiration',
  'manual_correction',
] as const;

/**
 * What a file may say in the «Motivo» column (compared accent- and
 * case-insensitively, `_`/`-` as spaces) → adjustment type.
 */
const ADJUSTMENT_TYPE_SYNONYMS: ReadonlyMap<string, AdjustmentType> = new Map(
  (
    [
      ['damage', ['damage', 'dano', 'danado', 'averia', 'rotura', 'roto']],
      ['loss', ['loss', 'perdida', 'merma', 'faltante', 'extravio']],
      ['theft', ['theft', 'robo', 'hurto']],
      ['expiration', ['expiration', 'vencimiento', 'vencido', 'caducado', 'caducidad', 'expiracion', 'expirado']],
      ['manual_correction', ['manual correction', 'manual', 'correccion manual', 'correccion', 'ajuste manual', 'ajuste']],
    ] as const
  ).flatMap(([type, words]) => words.map((w) => [w, type] as [string, AdjustmentType])),
);

/** Types that only take stock out (a positive change is a data error). */
const OUTBOUND_ONLY_TYPES: ReadonlySet<string> = new Set([
  'damage',
  'loss',
  'theft',
  'expiration',
]);

/**
 * D17 card of the stock (§6.4, owned by u3-12): `opening_includes_subledgers`
 * answered «Sí: cargarlo sin asiento» → the stock is written with no
 * entry and its `accounting_entry` effect stays `skipped_by_decision`.
 */
const STOCK_SUBLEDGER = 'stock' satisfies SubledgerColumn;
export const INVENTORY_SUBLEDGERS_KEY = importDecisionKey(SUBLEDGERS_KIND, STOCK_SUBLEDGER) as ImportDecisionKind;

const STOCK_DISCOUNTED_NOTICE =
  'Tus saldos iniciales se cargaron descontando este inventario: si lo deshaces, contabilidad quedará con menos de lo que trae tu balance. Ajústalo con un asiento o reemplaza los saldos iniciales.';
/** An opening balance appeared after the review and D17 has no answer. */
export const INVENTORY_OPENING_UNANSWERED = 'opening_unanswered';
/** Why the answer does not hold. What to do about it: {@link OPENING_RETRIES}. */
const OPENING_CHANGED_MESSAGE = 'Los saldos iniciales ya no son los que revisaste y falta decir si los nuevos incluyen el inventario';
const OPENING_UNANSWERED_MESSAGE = 'Se publicaron saldos iniciales después de revisar esta carga y falta decir si ya incluyen el inventario';
const OPENING_GONE_MESSAGE = 'Dijiste que tus saldos contables ya incluyen este inventario, pero esos saldos ya no están en tu contabilidad';
export const openingLeftMessage = (seen: Prisma.Decimal, now: Prisma.Decimal): string =>
  `Dijiste que tus saldos contables ya incluyen este inventario, pero ${now.gt(0) ? `ahora traen $${formatAmount(now)} para él y no los $${formatAmount(seen)} que revisaste` : 'ya no les queda saldo de inventario'}`;
const OPENING_BRINGS_MESSAGE = 'Cuando revisaste, tus saldos iniciales no traían inventario y ahora sí lo traen: falta decir si ya incluyen este';
/** «Sí» with no balance in the books: like the portfolio, the row does not load (PERLA-ASIENTOS 4). */
const OPENING_NOT_POSTED_MESSAGE = 'Dijiste que tus saldos contables ya incluyen este inventario, pero no hay ningún balance publicado: sin él, este inventario no quedaría en tus libros';
/** The balance of this same import loaded without an entry (all recorded, or its rows were left out): trying it again would bring nothing else. */
const OPENING_RECORDED_MESSAGE = 'Dijiste que tus saldos contables ya incluyen este inventario, pero tu balance no publicó ningún asiento: lo que traía ya estaba registrado o quedó por fuera de la carga. Sin asiento, este inventario no quedaría en tus libros';
const OPENING_RECORDED_RETRY = 'Si es inventario nuevo, usa «Corregir ahora» y responde «No» para cargarlo con su asiento; si ya está en tu inventario, no lo cargues otra vez';
/** The balance that was in the books is gone: without another one, the next try loads it with its entry. */
const OPENING_GONE_RETRY = 'Vuelve a cargar tu balance y usa «Corregir ahora» para responder otra vez; sin balance, «Corregir ahora» lo carga con su asiento';
const OPENING_NOT_POSTED_RETRY = 'Corrige el balance y usa «Corregir ahora» para cargar las dos hojas, o responde «No» para cargarlo con su asiento';
/**
 * What to do about the ones that are not just answered again. «Corregir ahora»
 * reads them all again (`IMPORT_MISSED_TURN_CODES`), and they are still the
 * initial stock of their products ({@link leftWithoutStock}).
 */
const OPENING_RETRIES: ReadonlyMap<string, string> = new Map([
  [OPENING_GONE_MESSAGE, OPENING_GONE_RETRY],
  [OPENING_NOT_POSTED_MESSAGE, OPENING_NOT_POSTED_RETRY],
  [OPENING_RECORDED_MESSAGE, OPENING_RECORDED_RETRY],
]);
type AsksSubledgers = Pick<OpeningBalancesImportTarget, 'balanceNow' | 'loadedWithoutEntry' | 'takeTurns' | 'readsBooks'>;

/**
 * Preview card of a governed store (§5.3.2 «Vista previa»): `request` asks
 * the approvals before the load; `exclude` leaves the table out (0 writes).
 */
export const INVENTORY_APPROVAL_DECISION = {
  kind: 'approval',
  request: 'request',
  exclude: 'exclude',
} as const;

/** What {@link InventoryAdjustmentsImportTarget.approvalCard} returns. */
export interface InventoryApprovalCard {
  kind: 'approval';
  impact: 'high';
  /** Rows whose adjustment a flow of the store governs (with its amount). */
  governed: number;
  message: string;
  options: { value: string; label: string }[];
}

/** Message keys of the undo outcomes (copy lives in the history screen, §14.9). */
export const INVENTORY_REVERT_MESSAGE_KEYS = {
  no_entry: 'imports.revert.stock.no_entry',
  skipped_entry_resolved: 'imports.revert.stock.skipped_entry_resolved',
  request_approval: 'imports.revert.stock.request_approval',
  cost_changed: 'imports.revert.stock.cost_changed',
  entry_pending: 'imports.revert.stock.entry_pending',
  entry_without_entity: 'imports.revert.stock.entry_without_entity',
  effect_incomplete: 'imports.revert.stock.effect_incomplete',
} as const;

/** One effect of a stock row, with the columns `import_run_effects` keeps. */
export interface InventoryApplyRowEffect extends ApplyRowEffect {
  product_id: number;
  variant_id: number | null;
  location_id: number;
  /** Only `accounting_entry`: `emit_pending`, `skipped_by_decision` or `none`. */
  ref_status?: EffectRefStatus;
}

/** State of the approval requests of a table or of an undo. */
export interface InventoryApprovalCounts {
  required: number;
  approved: number;
  rejected: number;
  pending: number;
  /**
   * Only of an undo: the rejected items, with the request that says who and
   * why. Also the ones somebody else asked for: `rejected` only counts the own.
   */
  rejections?: { item_id: number; gate_id: number }[];
}

/** Result of one stock row: the frozen contract plus what the runner records. */
export interface InventoryApplyRowResult extends ApplyRowResult {
  effects?: InventoryApplyRowEffect[];
  movement?: MovementKind;
  adjustment_type?: AdjustmentType;
  /** `skipped` because the run did not create the record: the row is «Ya existe». */
  existing?: Omit<Extract<ImportExistingVerdict, { kind: 'skip' }>, 'kind'>;
  /** Shown on the row. */
  warnings?: string[];
}

/**
 * Some adjustments of the table (or of the undo) need an approval that is
 * still pending (SP21). The runner leaves the run in `needs_input` with
 * reason `approval` («Esperando aprobación · n de m»); the undo engine
 * leaves the items `approval_required`. A rejected request is never
 * reopened and does not make the run wait: its row fails with «Aprobación
 * rechazada» (§5.3.2). `status` stays a union for callers that render it.
 */
export class ImportApprovalRequiredError extends Error {
  constructor(
    readonly status: 'pending' | 'rejected',
    /** Adjustments that need an approval (governed). */
    readonly required: number,
    /** Of them, already approved and not used. */
    readonly approved: number,
    readonly gate_id: number | null,
    /** Of them, already rejected: they do not wait, and each row says so. */
    readonly rejected: number = 0,
  ) {
    super(
      status === 'rejected'
        ? 'Aprobación rechazada'
        : `Esperando aprobación · ${approved} de ${required}`,
    );
    this.name = 'ImportApprovalRequiredError';
  }
}

/**
 * The entry of the original adjustment could not be reverted after the
 * compensation was written (a concurrent change won the race). Thrown so the
 * item's transaction rolls back: never compensated stock with a live entry.
 */
export class InventoryRevertRollbackError extends Error {
  constructor(readonly reason: RevertBlockReason) {
    super(`import stock undo rolled back: entry ${reason}`);
    this.name = 'InventoryRevertRollbackError';
  }
}

// ─── Fields ─────────────────────────────────────────────────────────────────

export const INVENTORY_ADJUSTMENT_IMPORT_FIELDS: readonly FieldSpec[] = [
  { key: 'sku', label: 'SKU', type: 'string', required: true, synonyms: ['sku', 'código', 'codigo', 'referencia', 'ref', 'código de barras', 'item', 'código producto', 'código artículo', 'código interno', 'cod', 'cod producto', 'sku producto', 'referencia producto'], max_length: 100, description: 'SKU del producto o de la variante' },
  { key: 'location', label: 'Bodega', type: 'string', required: false, synonyms: ['bodega', 'ubicación', 'ubicacion', 'almacén', 'almacen', 'sede', 'sucursal', 'location', 'warehouse'], examples: ['Bodega Principal'], description: 'Nombre o código de la bodega; si falta y hay una sola, se usa esa' },
  { key: 'quantity', label: 'Cantidad', type: 'integer', required: true, synonyms: ['cantidad', 'stock', 'existencia', 'existencias', 'unidades', 'conteo', 'contado', 'cantidad contada', 'conteo físico', 'cantidad física', 'existencia física', 'existencias físicas', 'inventario físico', 'stock físico', 'stock inicial', 'stock actual', 'existencia actual', 'cantidad actual', 'cantidad inicial', 'cantidad disponible', 'saldo', 'qty', 'quantity'], examples: ['12', '-3'], description: 'Stock inicial o contado: la cantidad final. Ajuste: lo que suma (+) o resta (−)' },
  { key: 'unit_cost', label: 'Costo unitario', type: 'money', required: false, synonyms: ['costo', 'costo unitario', 'precio compra', 'precio de compra', 'costo promedio', 'unit cost', 'cost'], description: 'Solo stock inicial; sin él se usa el costo del producto' },
  { key: 'adjustment_type', label: 'Motivo del ajuste', type: 'enum', required: false, synonyms: ['motivo', 'tipo', 'tipo de ajuste', 'razón', 'razon', 'causa'], enum_values: [...STOCK_ADJUSTMENT_TYPES], description: 'Solo ajustes: daño, pérdida, robo, vencimiento o corrección manual' },
  { key: 'description', label: 'Descripción', type: 'text', required: false, synonyms: ['descripción', 'descripcion', 'observación', 'observacion', 'nota', 'notas', 'comentario'], max_length: 500 },
  { key: 'batch', label: 'Lote', type: 'string', required: false, synonyms: ['lote', 'batch', 'número de lote'], description: 'No se carga en esta versión: el stock entra sin lote' },
  { key: 'expiration_date', label: 'Vencimiento', type: 'date', required: false, synonyms: ['vencimiento', 'fecha de vencimiento', 'caducidad', 'expira'], description: 'No se carga en esta versión: el stock entra sin lote' },
];

const RELATIONS: readonly RelationSpec[] = [
  { field: 'sku', target: 'products', target_field: 'sku', cardinality: 'many_to_one', on_missing: 'error', required: true },
  { field: 'location', target: 'locations', target_field: 'name', cardinality: 'many_to_one', on_missing: 'error' },
];

const STOCK_KEY = 'inventory_adjustments' satisfies ImportTargetKey;

const MOVEMENTS = ['initial_stock', 'stock_count', 'stock_adjustment'] as const;

/** A stock movement of this target, or `null` (missing or foreign: fail closed). */
function stockMovement(value: unknown): MovementKind | null {
  return typeof value === 'string' &&
    (MOVEMENTS as readonly string[]).includes(value)
    ? (value as MovementKind)
    : null;
}

const MOVEMENT_REQUIRED_MESSAGE =
  'Elige si la tabla es stock inicial, conteo o ajuste en la tarjeta de la tabla';
const MOVEMENT_INVALID_MESSAGE =
  'La tabla no tiene un movimiento de inventario válido (stock inicial, conteo o ajuste)';

const APPROVAL_ERROR_CODES: ReadonlySet<string> = new Set([
  'WORKFLOW_APPROVAL_PENDING',
  'WORKFLOW_APPROVAL_REJECTED',
]);

const COST_WARNING =
  'El costo no se carga: un conteo o un ajuste usa el que ya tiene el producto. Cambia con una compra';
const NO_STOCK_COST_WARNING =
  'Sin existencias no se carga inventario, así que este costo no se guarda. Ponlo en la hoja de productos';
const BATCH_WARNING =
  'El lote y el vencimiento no se cargan en esta versión; el stock entra sin lote';
/** Existencias de un producto ya cargado: since O2 the person can count it from Revisar. */
export const STOCK_OF_EXISTING_MESSAGE =
  'Este producto ya existe: su inventario no cambia. Para que quede la cantidad de tu archivo, elige «Conteo» en Revisar';
/** The file brings the stock of a product twice for one warehouse. */
export const STOCK_ALREADY_LOADED = 'stock_already_loaded';
const stockAlreadyLoadedMessage = (quantity: number) =>
  `Otra hoja o columna de esta importación ya le pone ${quantity} a este producto en la misma bodega: deja la cantidad en un solo lugar`;
const STOCK_REPEATED_MESSAGE =
  'Otra hoja o columna de esta importación ya trae esta misma cantidad: no se suma dos veces';

// ─── Internal shapes ────────────────────────────────────────────────────────

export type Db = Prisma.TransactionClient;

export interface ParsedRow {
  sku: string;
  location: string | null;
  quantity: number;
  unit_cost: number | null;
  adjustment_type: AdjustmentType | null;
  description: string | null;
  /** The table brings a batch this target does not load. */
  has_batch: boolean;
  /** Only the batches target (u6-08). */
  batch?: { number: string; manufacturing_date: string | null; expiration_date: string | null };
}

export interface ProductRef {
  product_id: number;
  variant_id: number | null;
  name: string;
  /** Created by the run that asks, or by the other part of its file. */
  by_run: boolean;
  /** Its unit of inventory, when it is kept by weight, volume or length (u5-60). */
  stock_unit?: UomRef;
}

/** A row of a product kept by weight, volume or length, already in its unit; written when it is validated. */
interface StockedCells {
  unit: string;
  /** The cells as the file wrote them, to read them again. */
  from: { quantity: unknown; unit_cost: unknown };
  file?: FileStock;
}

const stockedCells = (data: Record<string, unknown>): StockedCells | null => (data[STOCKED_KEY] as StockedCells | undefined) ?? null;

/** `data` as it was before it was converted. */
function asWritten(data: Record<string, unknown>): Record<string, unknown> {
  const marked = stockedCells(data);
  if (!marked) return data;
  const { [STOCKED_KEY]: _marked, quantity: _quantity, unit_cost: _cost, ...rest } = data;
  const from = Object.fromEntries(Object.entries(marked.from ?? {}).filter(([, value]) => value !== undefined && value !== null));
  return { ...rest, ...from };
}

/**
 * All that is wrong with row `r` may have been said before its product, or the
 * unit of it, was known («15 kg» of a product not yet by weight): its cells
 * are read again to compare them, and what still cannot be read does not count.
 */
const STALE_ERRORS = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r."errors") = 'array' THEN r."errors" ELSE '[]'::jsonb END) e
  WHERE e ->> 'severity' = 'error'
    AND NOT (e ->> 'field' IN ('quantity', 'unit_cost') OR (e ->> 'field' = 'sku' AND e ->> 'code' = 'not_found')))`;

/** The cells of this sheet by the names {@link withStatedUnits} reads. */
const MEASURED_FIELDS: Readonly<Record<string, string>> = { quantity: 'stock_quantity', unit_cost: 'cost_price' };

/** What the file wrote in the rows of a page, and how the column of the quantity writes its decimals. */
interface WrittenPage {
  columns: ReadonlyMap<number, MeasureColumn[]>;
  decimal: ColumnDecimal;
  units: ReadonlyMap<string, UomRef>;
}

/** The unit of the product is not the one its row was read in (u5-60). */
const STOCK_UNIT_CHANGED_MESSAGE =
  'La unidad de inventario de este producto no es la que tenía cuando revisaste el archivo: la fila no se cargó. Revisa la cantidad y vuelve a cargarla.';

/** A record of the store that takes no stock by this SKU. */
export interface ProductRefusal {
  error: string;
  product_id: number;
  by_run: boolean;
  /** Several records of the store fit the SKU: none of them is the one of the row. */
  ambiguous?: true;
}

/** One initial stock a run will write, before loading (§18.4.2). */
export interface InitialStockLine {
  table_id: string;
  row_id: number;
  sku: string;
  /** `null`: nobody said yet to which warehouse it goes (card `location`), so it is not loaded. */
  location_id: number | null;
  quantity: number;
  /** Cost the writer will give the entry (0 = none). */
  unit_cost: number;
  /** `false`: the opening balances already include the inventory (D17). */
  emits: boolean;
  /** Store of the location (`null`: central warehouse), when the file goes to several. */
  store_id?: number | null;
  /** Only `without_batches`: its row says the warehouse. */
  named?: boolean;
}

/** One count over a product the store has, before loading (§18.4.3). */
export interface ExistingCountLine {
  row_id: number;
  /** Units it adds (surplus) or takes (shrinkage). */
  change: number;
  /** Cost the writer values them at (0 = none). */
  unit_cost: number;
  /** As {@link InitialStockLine.store_id}. */
  store_id?: number | null;
}

/** A repeated product whose quantity the load sets, in `import_staging_rows r`. */
const CHOSEN_COUNT = Prisma.sql`(r."excluded" = false AND r."action" = 'update' AND r."matched_by" IS NOT NULL
  AND r."existing_choice" IN ('update', 'replace') AND r."status" IN ('valid', 'warning')
  AND r."raw" #> '{shown,count}' IS NOT NULL)`;

const COUNT_EXCLUDED = IMPORT_COUNT_EXCLUDED.reason;

/** Reason left on the requests of the rows the person decided not to load. */
const REQUEST_WITHDRAWN = 'La persona que importaba siguió sin estos ajustes: ya no se van a cargar.';

/** What the run says of a stock row besides the row itself. */
export interface RunStockFacts {
  owners: RunStockCatalog['owners'];
  /** Quantity that loads before this table, by `stockLineKey`. */
  taken: Map<string, number>;
  /** Everything the Products tables create, already read. */
  created?: RunStockCatalog;
}

/** What the card `location` of a table offers (§5.3.2, §14.5). */
export interface StockLocationCard {
  options: ImportDecisionOption[];
  /** Warehouse the person had chosen for the table and is no longer active. */
  unavailable: string | null;
}

/** What the card «Crear esta bodega» of a stock sheet offers (u6-07). */
export interface NewLocationsCard {
  column: string;
  names: string[];
  options: ImportDecisionOption[];
}

export interface StoredDecision {
  kind: string;
  chosen: unknown;
  table_id: string | null;
  /** Read of D17, what its card is about and the stores it named, and of `location`, which of its two cards it is. */
  suggested?: unknown;
}

const stockCardOf = (decisions: readonly StoredDecision[]): StoredDecision | undefined =>
  decisions.find((d) => d.kind === SUBLEDGERS_KIND && subledgerColumnOf(d.suggested) === STOCK_SUBLEDGER);

/**
 * Answer of D17 for the stock of a store: `null` when nobody asked about its
 * balance. A card that names no store is only about the one of the import.
 */
export const subledgersAnswer = (decisions: readonly StoredDecision[], store_id: number | null, run_store_id: number): string | null => {
  const card = stockCardOf(decisions);
  // Its balance brings no stock: the card said that it posts, and asked about the others.
  if (card && subledgersPostsIn(card.suggested, store_id)) return SUBLEDGERS_NO;
  if (!card || !subledgersSpeakFor(subledgersStoresOf(card.suggested), store_id, run_store_id)) return null;
  return chosenValue(card.chosen);
};

/** «Crear esta bodega» among the answers of a table. */
const createsLocations = (decisions: ImportValidateScope['decisions']): boolean =>
  (decisions as Readonly<Record<string, string | undefined>> | undefined)?.[NEW_LOCATION_DECISION] === NEW_LOCATION_ANSWER.create;

/** Two cards of a table are of kind `location`: which warehouse it goes to, and whether to create the ones it names. */
const answerKey = ({ kind, suggested }: StoredDecision): string =>
  kind === 'location' ? importDecisionKey(kind, (suggested as { column?: string | null } | null | undefined)?.column) : kind;

/** Answer of a card of the table, else of the run. */
export const decisionReader = (decisions: readonly StoredDecision[]) =>
  (kind: string, tableId: string): string | null => {
    const own = decisions.find((d) => answerKey(d) === kind && d.table_id === tableId);
    const runWide = decisions.find((d) => answerKey(d) === kind && d.table_id === null);
    return chosenValue((own ?? runWide)?.chosen);
  };

const isAmbiguous = (product: ProductRef | ProductRefusal): boolean => 'ambiguous' in product;

const ambiguousSkuMessage = (sku: string, found: readonly string[]): string =>
  `Tu tienda tiene varios SKU que solo cambian en mayúsculas o minúsculas (${found.slice(0, 5).join(', ')}) y ninguno está escrito como «${sku}». Escríbelo igual al del producto`;

export const stockLineKey = (sku: string, locationId: number): string => `${textKey(sku)}:${locationId}`;

export interface LocationRow {
  id: number;
  name: string;
  code: string;
}

export interface StockRow {
  id: number;
  quantity_on_hand: number;
  quantity_reserved: number;
  cost_per_unit: string | null;
}

interface LayerRow {
  id: number;
  quantity_remaining: number;
  unit_cost: string;
}

/** What the row writes, decided with the current stock (§5.3.2). */
export interface WritePlan {
  dto: CreateAdjustmentDto;
  movement: MovementKind;
  /** Said on the row, in the preview and in the result. */
  warning?: string;
  /** Code of `warning` in the preview; without it, `count_fallback`. */
  warning_code?: string;
  /** Units without batch next to the batches of their product (u6-08). */
  beside_batches?: true;
}

export interface RowPlanInput {
  parsed: ParsedRow;
  movement: MovementKind;
  product: ProductRef;
  location: LocationRow;
  /** Stock the row finds. */
  current: number;
  emits: boolean;
}

export type RowPlan = WritePlan | { skip: string } | { error: string; code: string };

type ApprovalState =
  | { state: 'free' | 'missing' }
  | { state: 'approved' | 'pending' | 'rejected'; decision: GateDecision; gate: GateRow };

/** Compensation of one item of an undo and how its request is. */
interface RevertApproval {
  item_id: number;
  dto: CreateAdjustmentDto;
  state: ApprovalState['state'];
  /** The request that said no, whoever asked for it; `null` while another one can still say yes. */
  rejected_gate_id: number | null;
  waits: boolean;
}

/** What the undo of an item needs of its run. */
interface RunHead {
  number: number;
  organization_id: number;
}

/** What `revertApprovals` needs of a request. */
interface RevertGate {
  id: number;
  entity_id: number;
  status: GateRow['status'];
  amount: string | null;
  consumed_at: Date | null;
  requested_by_user_id: number | null;
  hash: string | null;
}

/** What the compensations of an undo read of the store, once for all its items. */
export interface RevertReads {
  runs: ReadonlyMap<number, { organization_id: number; number: number }>;
  /** By `positionKey`. */
  stock: ReadonlyMap<string, StockRow>;
  /** Requests of each product, the newest revision first. */
  gates: ReadonlyMap<number, readonly RevertGate[]>;
}

const stockRowOf = (row: StockRow): StockRow => ({
  id: toId(row.id),
  quantity_on_hand: toNum(row.quantity_on_hand ?? 0),
  quantity_reserved: toNum(row.quantity_reserved ?? 0),
  cost_per_unit: row.cost_per_unit,
});

const positionKey = (at: { product_id: number | null; variant_id: number | null; location_id: number | null }): string =>
  `${at.product_id}:${at.variant_id ?? 0}:${at.location_id}`;

const revertDescription = (runNumber: number): string => `Reversión de importación #${runNumber}`;

/** Closing a started request without the approvals module is a failure, never a silent success. */
const NO_REQUESTS: GateRequestCanceller = {
  cancel: () => Promise.reject(new Error('The approvals service is not available')),
};

/** How a request is for an adjustment that moves `amount`: an approved one is used once and up to its amount. */
function gateStateOf(
  gate: { status: string; amount: unknown; consumed_at: Date | null },
  amount: number,
): 'pending' | 'rejected' | 'approved' | 'missing' {
  if (gate.status === 'pending' || gate.status === 'rejected') return gate.status;
  const approved = gate.amount === null ? null : Number(gate.amount);
  const usable = gate.status === 'approved' && !gate.consumed_at && (approved === null || Math.abs(amount) <= approved);
  return usable ? 'approved' : 'missing';
}

function effectsByItem(effects: readonly ImportRunEffect[]): Map<number, ImportRunEffect[]> {
  const out = new Map<number, ImportRunEffect[]>();
  for (const effect of effects) {
    const list = out.get(effect.item_id);
    if (list) list.push(effect);
    else out.set(effect.item_id, [effect]);
  }
  return out;
}

export interface Catalog {
  /** By the SKU as the file wrote it. */
  products: Map<string, ProductRef | ProductRefusal>;
  locations: LocationRow[];
  /** Quantity of each stock record of its products ({@link stockKey}), read at once; absent, each row asks for its own. */
  on_hand?: ReadonlyMap<string, number>;
  /** Warehouses the same file brings (u6-07); absent, only the ones of the store count. */
  file?: FileLocations;
  /** The person chose «Crear esta bodega» for the ones the table names and nobody has. */
  creates?: boolean;
}

/** The warehouse a cell names: by its code, then by its name. */
const namedLocation = <T extends { name: string; code: string }>(locations: readonly T[], value: string): T | undefined => {
  const key = looseKey(value);
  return locations.find((l) => l.code !== '' && looseKey(l.code) === key) ?? locations.find((l) => looseKey(l.name) === key);
};

const toNum = (value: unknown): number => Number(value);
/** As the cost columns of products and variants keep it. */
const money = (value: number): number => new Prisma.Decimal(value).toDecimalPlaces(2).toNumber();
const toId = (value: unknown): number => Number(value);

function rows<T>(db: Pick<Db, '$queryRaw'>, query: ImportScopedSql): Promise<T[]> {
  return importScopedQueryRaw<T[]>(db, query);
}

/** Refusals of the writer whose text is for the person; the rest is for whoever reads the log, often in English. */
const TOLD_REFUSALS: ReadonlySet<string> = new Set([
  ErrorCodes.WORKFLOW_APPROVAL_REQUIRED.code,
  ErrorCodes.WORKFLOW_APPROVAL_USED.code,
]);

/** The write came back without its row: of the moment, whatever the row says. */
const isWriteLost = (error: unknown): boolean => error instanceof VendixHttpException && error.errorCode === ErrorCodes.SYS_BUSY_001.code;

/** Refusal found while writing, with the code and the text of the row (the batch somebody made meanwhile). */
export class StockRowRefused extends HttpException {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message, HttpStatus.CONFLICT);
  }
}

/** Text of the row for a refusal of the writer (its 400/404/409): never the internal one (u5-56). */
function refusalMessage(error: HttpException): string {
  // The writer says this one without a code of its own.
  const told =
    error instanceof VendixHttpException ? TOLD_REFUSALS.has(error.errorCode) : error.message.startsWith('Carga inicial solo permitida');
  return told ? error.message : 'No se pudo registrar la existencia';
}

export const issue = (
  field: string | undefined,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ImportRowIssue => ({ ...(field ? { field } : {}), code, message, severity });

/** Reference of a stock whose product has no batch in the import: no batch has this id. */
const NO_BATCH = 0;
/** The quantity of the row is already in the batches of the product. */
const STOCK_IN_BATCHES_ISSUE = issue(
  'quantity',
  STOCK_IN_BATCHES,
  'La existencia de este producto entra con sus lotes: esta cantidad no se suma otra vez',
  'warning',
);
const STOCK_OF_EXISTING_ISSUE = issue('sku', IMPORT_OUTCOME_CODES.stockOfExisting, STOCK_OF_EXISTING_MESSAGE, 'warning');

/** The same product or variant twice for one warehouse. */
const repeatedSkuMessage = (first: number): string => `SKU repetido en el archivo para la misma bodega (fila ${first})`;

export function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out === '' ? null : out;
}

function number(value: unknown): number | null | 'invalid' {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : 'invalid';
}

/** Unit of inventory of `p`, joined as `u`. */
const STOCK_UNIT = Prisma.sql`CASE WHEN u."id" IS NOT NULL
  THEN jsonb_build_object('code', u."code", 'dimension', u."dimension"::text, 'factor_to_base', u."factor_to_base"::text) END`;

const measuredIn = (unit: UomRef | null | undefined): Pick<ProductRef, 'stock_unit'> => {
  const stock_unit = stockUnitOf({ stock_uom: unit });
  return stock_unit ? { stock_unit } : {};
};

/** `import_decisions.chosen` (JSON): a scalar or `{ value }`. */
export function chosenValue(chosen: unknown): string | null {
  if (chosen === null || chosen === undefined) return null;
  if (typeof chosen === 'object' && 'value' in (chosen as object)) {
    return chosenValue((chosen as { value: unknown }).value);
  }
  return typeof chosen === 'object' ? null : String(chosen);
}

/** Notice of a product two sheets, two files or two spellings of its SKU count in one warehouse. */
const COUNTED_IN_ANOTHER_SHEET = 'counted_in_another_sheet';
/** What the duplicate card writes on the rows it leaves out. */
export const DUPLICATE_CODE = 'duplicate_in_file';

/** Key of one stock position: (product, variant, location). */
export function stockKey(product: Pick<ProductRef, 'product_id' | 'variant_id'>, locationId: number): string {
  return `${product.product_id}:${product.variant_id ?? 'base'}:${locationId}`;
}

const variantSkuMessage = (name: string, skus: readonly string[]): string =>
  `El producto ${name} maneja variantes: usa el SKU de la variante (p. ej. ${skus.slice(0, 3).join(', ')})`;

/** Lower-case, trimmed, accent-free key used to match locations by name or code. */
export function looseKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase();
}

// ─── Adapter ────────────────────────────────────────────────────────────────

export class InventoryAdjustmentsImportTarget implements ImportTargetHandler, ImportFileRepeatHooks {
  private readonly logger = new Logger(InventoryAdjustmentsImportTarget.name);

  readonly key: ImportTargetKey = 'inventory_adjustments';
  readonly movements: readonly MovementKind[] = MOVEMENTS;
  readonly fields: readonly FieldSpec[] = INVENTORY_ADJUSTMENT_IMPORT_FIELDS;
  readonly relations = RELATIONS;
  readonly dependsOn = ['products'] as const;
  readonly matchKeys: readonly (readonly string[])[] = [['sku', 'location']];
  readonly requiredPermission: ImportTargetHandler['requiredPermission'] =
    IMPORT_TARGET_PERMISSIONS.inventory_adjustments.load;
  readonly revertPermission =
    IMPORT_TARGET_PERMISSIONS.inventory_adjustments.revert as readonly string[];
  readonly atomicity = 'page' as const;
  readonly undo = 'exact' as const;
  readonly fileRepeatCodes: readonly string[] = [COUNTED_IN_ANOTHER_SHEET];
  readonly repeatsAcrossFiles = true;

  constructor(
    protected readonly prisma: StorePrismaService,
    private readonly adjustments: InventoryAdjustmentsService,
    private readonly reversal: ImportEntryReversalAdapter = new ImportEntryReversalAdapter(),
    /** What the Products tables of the run will create; without it nothing is new. */
    protected readonly created?: Pick<ImportRunStockPreview, 'read'>,
    /** The opening balances, once registered: whether D17 has to be asked. */
    private readonly opening: () => AsksSubledgers | null = () => null,
    /** Who cancels a started approval request; without it only the ones not started can be closed. */
    private readonly requests: () => GateRequestCanceller | null = () => null,
    /** The warehouses, once registered: the ones the file brings (u6-07). */
    private readonly locations: () => LocationsImportTarget | null = () => null,
  ) {}

  /** D13: stock is always high impact. */
  impact(): 'high' {
    return 'high';
  }

  // ── Tenant of a row (seams of the organization adjustments, u3-19) ─────────

  /** Runs `fn` with the tenant of the location's store. Here it is the run's. */
  protected inStoreTenant<T>(_locationStoreId: number | null, fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  /** Store whose flows govern the adjustment. Here it is the run's. */
  protected gateStoreId(runStoreId: number): number {
    return runStoreId;
  }

  /** Store that owns the product of a row. Here it is the run's. */
  protected async productStoreId(
    _db: Pick<Db, '$queryRaw'>,
    _organizationId: number,
    _productId: number,
    runStoreId: number,
  ): Promise<number> {
    return runStoreId;
  }

  /** Store of the stock a page writes, whose balance D17 asks about. Here it is the run's. */
  protected stockStoreId(runStoreId: number): number | null {
    return runStoreId;
  }

  /** Why the row does not load and what to do about it, for whoever loads. */
  private openingRefusal(question: string, derived: boolean, reads_books: boolean): string {
    // Created by the row itself, the product is already there and its sheet has nothing to retry: only by hand.
    if (derived) return `${reads_books ? question : hideBookFigures(question)}. ${STOCK_BY_HAND}`;
    const message = `${question}. ${OPENING_RETRIES.get(question) ?? ANSWER_AGAIN}`;
    return reads_books ? message : withoutBookFigures(message);
  }

  /** The balance that may include the stock of those stores, and what it leaves for it; `null` = none. */
  private async balanceNow(tx: Db, tenant: { store_id: number; organization_id: number }, runId: number, stores: readonly (number | null)[]): Promise<SubledgersNow | null> {
    return (await this.opening()?.balanceNow(tx, tenant, runId, STOCK_SUBLEDGER, stores)) ?? null;
  }

  /** The turn of the balances of several stores at once, before any row ({@link balanceNow}). */
  protected async takeTurns(tx: Db, tenant: { store_id: number; organization_id: number }, stores: readonly (number | null)[]): Promise<void> {
    await this.opening()?.takeTurns(tx, tenant, stores);
  }

  /** At the load: whether a product has a cost for its initial stock (`resolveInitialLoadEntryCost`: the row, else the variant, else the product). Without one there is no entry. */
  protected async costsSomething(tx: Db, organizationId: number, runStoreId: number, product: ProductRef, locationId: number, own: number | null): Promise<boolean> {
    if (own !== null) return own > 0;
    const storeId = await this.productStoreId(tx, organizationId, product.product_id, runStoreId);
    const costs = await this.costColumns(tx, { organizationId, storeId }, product.product_id, product.variant_id, locationId);
    return costs.some((c) => c.ref_table !== 'stock_levels' && Number(c.value ?? 0) > 0);
  }

  /** Whether the entries of that store exist at all: without its own books, the stock loads and announces nothing. */
  protected async postsStock(_storeId: number | null): Promise<boolean> {
    return true;
  }

  /** Names for the approval requests, when a product may be of another store than the location. */
  protected async approvalProductNames(_db: Db, _dtos: readonly CreateAdjustmentDto[]): Promise<ReadonlyMap<number, string> | undefined> {
    return undefined;
  }

  /** Reads at once the stock a page is compared with ({@link Catalog.on_hand}). Here, each row asks for its own. */
  protected async readOnHand(_db: Db, _catalog: Catalog): Promise<void> {}

  /** Whether the initial stock of a location makes its entry, in the preview (D17). */
  protected async emitsInPreview(
    _db: Db,
    scope: ImportValidateScope,
    _location: LocationRow,
  ): Promise<boolean> {
    return !isSubledgersYes(scope.decisions?.[INVENTORY_SUBLEDGERS_KEY]);
  }

  /** §9.3 «Regla de costo» over the columns of the products of the run. */
  protected costRule(
    probe: PosteriorActivityProbe,
    items: ImportRunItem[],
    costEffects: ImportRunEffect[],
    _ctx: Pick<RevertCtx, 'tx' | 'now'>,
  ): Promise<LaterActivity[]> {
    return probe.costRule(items, costEffects);
  }

  /** Product and location of a row, or why it has none. */
  protected async resolvePlace(
    _db: Db,
    catalog: Catalog,
    parsed: ParsedRow,
    decided: string | null | undefined,
  ): Promise<{ product: ProductRef; location: LocationRow } | { issue: ImportRowIssue }> {
    const product = catalog.products.get(parsed.sku);
    if (!product) {
      return { issue: issue('sku', 'not_found', `Producto con SKU «${parsed.sku}» no encontrado`) };
    }
    if ('error' in product) return { issue: issue('sku', product.ambiguous ? 'ambiguous' : 'invalid', product.error) };
    const found = this.resolveLocation(catalog, parsed.location, decided);
    return found.location
      ? { product, location: found.location }
      : { issue: found.issue ?? issue('location', 'not_found', 'Bodega inválida') };
  }

  /** Left out by «Quedarme con la última»: the other row loads. */
  protected leftOut(row: ImportStagingRow, movement: MovementKind | null): boolean {
    if (row.action !== 'skip') return false;
    // A count with no change then is compared again with the stock of now: only the card leaves it out.
    return movement === 'initial_stock' || (row.issues ?? []).some((i) => i.code === DUPLICATE_CODE);
  }

  /** The staging hands the rows without their issues: the ones the duplicate card left out are read back. */
  protected async withDuplicates(db: Db, storeId: number, stagingRows: ImportStagingRow[]): Promise<ImportStagingRow[]> {
    const skipped = stagingRows.filter((row) => row.action === 'skip' && !(row.issues ?? []).some((i) => i.code === DUPLICATE_CODE)).map((row) => row.id);
    if (skipped.length === 0) return stagingRows;
    const found = await rows<{ id: bigint | number }>(
      db,
      importScopedSql`SELECT r."id" FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."id" = ANY(${skipped}::bigint[])
          AND r."errors" @> ${JSON.stringify([{ code: DUPLICATE_CODE }])}::jsonb`,
    );
    const left = new Set(found.map((r) => Number(r.id)));
    return stagingRows.map((row) =>
      left.has(row.id) ? { ...row, issues: [issue(undefined, DUPLICATE_CODE, DUPLICATE_CODE, 'warning')] } : row,
    );
  }

  /** Whether rows of a table with this movement may need an approval: here an initial load never does (§5.3.2). */
  protected mayNeedApproval(movement: MovementKind): boolean {
    return movement !== 'initial_stock';
  }

  /** Rows the preview already saw, by position: a second one is repeated. Here, the ones of the page. */
  protected seenInPreview(_scope: ImportValidateScope): Map<string, number> {
    return new Map();
  }

  /** The same for the load. Here, the ones of the page: the duplicate card compared the others. */
  protected async seenInLoad(
    _tx: Db,
    _run: { id: number; store_id: number },
    _catalog: Catalog,
  ): Promise<Map<string, number>> {
    return new Map();
  }

  /** What a row writes over the stock of now ({@link plan}). `emits`: its entry is not silenced (D17). */
  protected async planRow(
    _db: Db,
    _catalog: Catalog,
    input: RowPlanInput,
  ): Promise<RowPlan> {
    return this.plan(input.parsed, input.movement, input.product, input.location.id, input.current);
  }

  // ── Batch of a row (seams of the batches, u6-08) ───────────────────────────

  /** What the row of a product the run did not create says. */
  protected get existingIssue(): ImportRowIssue {
    return STOCK_OF_EXISTING_ISSUE;
  }

  /** What a second row may not repeat, and what it says then. Here, a product or variant in a warehouse. */
  protected repeatKey(product: ProductRef, locationId: number, _parsed: ParsedRow): string {
    return stockKey(product, locationId);
  }

  /** The same for a product or variant the run will create. */
  protected newRepeatKey(owner: RunStockOwner, locationId: number, _parsed: ParsedRow): string {
    return stockLineKey(owner.sku, locationId);
  }

  protected repeatIssue(first: number, _parsed: ParsedRow): ImportRowIssue {
    return issue('sku', 'duplicate', repeatedSkuMessage(first));
  }

  /** What the row needs written before its adjustment, in the same savepoint. Here, nothing. */
  protected async prepareWrite(
    _tx: Db,
    _input: { store_id: number; organization_id: number; parsed: ParsedRow; product: ProductRef; plan: WritePlan },
  ): Promise<WritePlan> {
    return _input.plan;
  }

  /** Record a written row is, for its item and its result. Here, its adjustment. */
  protected recordId(_plan: WritePlan, adjustmentId: number): number {
    return adjustmentId;
  }

  /** Why else the stock of an item stays, besides what the probe sees. Here, nothing. */
  protected async ownActivity(_items: ImportRunItem[], _effects: ImportRunEffect[], _ctx: Pick<RevertCtx, 'tx' | 'now'>): Promise<LaterActivity[]> {
    return [];
  }

  /** Products of the run whose stock is the one of their batches: nothing else of the file loads it. */
  private async inBatches(db: Pick<Db, '$queryRaw'>, storeId: number, runId: number | null | undefined): Promise<ReadonlySet<string>> {
    return this.key === STOCK_KEY ? readBatchedSkus(db as Db, storeId, runId) : new Set();
  }

  /**
   * Without a warehouse every row goes to the same one, so the SKU alone is
   * what repeats: of two counts only one may stay, and the card of the whole
   * table asks which. Two adjustments of a product are two facts and both load.
   * As it is written: a store may have «ab-1» and «AB-1» as two products.
   */
  matchKeyOf(data: Record<string, unknown>, movement: MovementKind | null): string | null {
    if (this.key !== STOCK_KEY) return null;
    if (movement === 'stock_adjustment') return IMPORT_NEVER_REPEATS;
    const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, ' ');
    const sku = text(data.sku);
    const location = text(data.location);
    if (sku === null) return IMPORT_NEVER_REPEATS;
    return [clean(sku), ...(location === null ? [] : [clean(looseKey(location))])].join(MATCH_KEY_SEPARATOR).slice(0, 200);
  }

  /**
   * One product counted in two sheets or files for the same warehouse: each
   * count replaces the stock, so only the last one stays. Nothing is joined,
   * the preview says it. Inside one sheet the duplicate card already asks,
   * unless the SKU is written in two ways («AB-1», «ab-1»).
   */
  async fileRepeats(scope: ImportFileScope): Promise<Map<number, ImportRowIssue>> {
    const out = new Map<number, ImportRowIssue>();
    if (this.key !== STOCK_KEY || scope.table_ids.length === 0) return out;
    const db = this.prisma.withoutScope() as unknown as Db;
    const store: ImportTenantScope = { store_id: scope.store_id };
    const counts = await rows<{ id: string }>(
      db,
      importScopedSql`SELECT t."id"::text AS id FROM "import_tables" t
        WHERE t."run_id" = ${scope.run_id} AND ${tenantSql(store, 't')} AND t."id"::text = ANY(${[...scope.table_ids]}::text[]) AND t."movement" = 'stock_count'`,
    );
    if (counts.length === 0) return out;
    const found = await fileRowsWith(db as unknown as ExistingRawClient, { ...scope, table_ids: counts.map((t) => t.id) }, 'sku', {
      unchanged: true,
      only: Prisma.sql`AND r."action" <> 'error' AND NOT (coalesce(r."errors", '[]'::jsonb) @> ${JSON.stringify([{ code: DUPLICATE_CODE }])}::jsonb)`,
    });
    const places = new Map<string, Set<string>>();
    const placeOf = (row: ImportFileRow) => `${row.table_id}:${text(row.data.sku)}`;
    for (const row of found) {
      const sku = textKey(row.data.sku) as string;
      places.set(sku, (places.get(sku) ?? new Set()).add(placeOf(row)));
    }
    const shared = found.filter((row) => (places.get(textKey(row.data.sku) as string)?.size ?? 0) > 1);
    if (shared.length === 0) return out;
    const catalog = await this.loadCatalog(db, scope.store_id, shared.flatMap((row) => text(row.data.sku) ?? []), scope.run_id);
    await this.withFileLocations(catalog, db, scope.store_id, scope.run_id);
    const decided = decisionReader(
      await rows<StoredDecision>(
        db,
        importScopedSql`SELECT d."kind", d."chosen", d."table_id"::text AS table_id, d."suggested" FROM "import_decisions" d
          WHERE d."run_id" = ${scope.run_id} AND ${tenantSql(store, 'd')} AND d."status" = 'resolved' AND d."kind" = 'location'`,
      ),
    );
    const last = new Map<string, ImportFileRow>();
    for (const row of shared) {
      const sku = text(row.data.sku) ?? '';
      const product = catalog.products.get(sku);
      if (!product || 'error' in product) continue;
      const written = text(row.data.location);
      const { location } = this.resolveLocation(catalog, written, decided('location', row.table_id));
      const key = location ? stockKey(product, location.id) : `${product.product_id}:${product.variant_id ?? 'base'}:«${looseKey(written ?? '')}»`;
      const before = last.get(key);
      last.set(key, row);
      if (!before || placeOf(before) === placeOf(row)) continue;
      out.set(
        row.id,
        issue('quantity', COUNTED_IN_ANOTHER_SHEET, `«${sku}» también está contado en la ${fileRowOf(before, row)}: al cargar queda solo esta cantidad, no la suma. Si son dos zonas de la misma bodega, escribe aquí el total y excluye la otra fila.`, 'warning'),
      );
    }
    return out;
  }

  // ── Parsing and catalog ────────────────────────────────────────────────────

  protected parse(data: Record<string, unknown>, movement: MovementKind): { parsed?: ParsedRow; issues: ImportRowIssue[] } {
    return this.parseStock(data, movement);
  }

  /** What any row with stock says, whatever else its target asks of it. */
  protected parseStock(
    data: Record<string, unknown>,
    movement: MovementKind,
  ): { parsed?: ParsedRow; issues: ImportRowIssue[] } {
    const issues: ImportRowIssue[] = [];
    const sku = text(data.sku);
    if (!sku) issues.push(issue('sku', 'required', 'El SKU es obligatorio'));
    const quantity = number(data.quantity);
    if (quantity === null) {
      issues.push(issue('quantity', 'required', 'La cantidad es obligatoria'));
    } else if (quantity === 'invalid' || !Number.isInteger(quantity)) {
      issues.push(issue('quantity', 'invalid', 'La cantidad debe ser un número entero'));
    } else if (movement === 'initial_stock' && quantity < 0) {
      issues.push(issue('quantity', 'invalid', 'El stock inicial no puede ser negativo'));
    } else if (movement === 'stock_count' && quantity < 0) {
      issues.push(issue('quantity', 'invalid', 'La cantidad contada no puede ser negativa'));
    } else if (movement === 'stock_adjustment' && quantity === 0) {
      issues.push(issue('quantity', 'invalid', 'El ajuste no puede ser 0'));
    }
    const unitCost = number(data.unit_cost);
    if (unitCost === 'invalid' || (typeof unitCost === 'number' && unitCost < 0)) {
      issues.push(issue('unit_cost', 'invalid', 'El costo debe ser un monto mayor o igual a 0'));
    }
    if (movement === 'initial_stock' && quantity === 0 && typeof unitCost === 'number' && unitCost > 0) {
      issues.push(issue('unit_cost', 'ignored', NO_STOCK_COST_WARNING, 'warning'));
    }
    if (typeof unitCost === 'number' && unitCost > 0 && movement !== 'initial_stock') {
      issues.push(issue('unit_cost', 'ignored', COST_WARNING, 'warning'));
    }
    let adjustmentType: AdjustmentType | null = null;
    if (movement === 'stock_adjustment') {
      const raw = text(data.adjustment_type);
      const type: string =
        raw === null
          ? 'manual_correction'
          : (ADJUSTMENT_TYPE_SYNONYMS.get(looseKey(raw).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')) ?? raw);
      if (!(STOCK_ADJUSTMENT_TYPES as readonly string[]).includes(type)) {
        issues.push(
          issue('adjustment_type', 'invalid', 'Motivo inválido: usa daño, pérdida, robo, vencimiento o corrección manual'),
        );
      } else {
        adjustmentType = type as AdjustmentType;
        if (
          typeof quantity === 'number' &&
          quantity > 0 &&
          OUTBOUND_ONLY_TYPES.has(type)
        ) {
          issues.push(
            issue('quantity', 'invalid', 'Un daño, pérdida, robo o vencimiento solo resta: usa una cantidad negativa'),
          );
        }
      }
    }
    const hasBatch = text(data.batch) !== null || text(data.expiration_date) !== null;
    if (hasBatch) issues.push(issue('batch', 'ignored', BATCH_WARNING, 'warning'));
    if (issues.some((i) => i.severity === 'error')) return { issues };
    return {
      parsed: {
        sku: sku as string,
        location: text(data.location),
        quantity: quantity as number,
        unit_cost:
          movement === 'initial_stock' && typeof unitCost === 'number'
            ? unitCost
            : null,
        adjustment_type: adjustmentType,
        description: text(data.description),
        has_batch: hasBatch,
      },
      issues,
    };
  }

  /**
   * SKU → product or variant of the store, and the store's active locations.
   * As the rule of the repeated rows, capitals and outer spaces do not matter;
   * the SKU written exactly the same wins, and without one several SKUs that
   * only differ in that are nobody's. `runId`: marks what that run created, or
   * brought back after an undo had archived it (u6-17), it or the other part
   * of its same file («Dividir»).
   */
  protected async loadCatalog(
    db: Pick<Db, '$queryRaw'>,
    storeId: number,
    skus: string[],
    runId: number | null,
  ): Promise<Catalog> {
    const store: ImportTenantScope = { store_id: storeId };
    const products = new Map<string, ProductRef | ProductRefusal>();
    const keys = [...new Set(skus.map((sku) => textKey(sku)).filter((key): key is string => !!key))];
    if (keys.length > 0) {
      // The parts of «Dividir» are one file: the products go in part 1 and
      // their stock may come in part 2 (§12.1).
      const parts = runId === null ? [] : await importSplitOtherParts(db, storeId, runId);
      const runIds = runId === null ? [] : [runId, ...parts.map((part) => part.id)];
      const own = runId === null ? { retried: [], marks: [] } : await importRetriedRuns(db, storeId, runId);
      const family = { ...own, marks: [...own.marks, ...parts.map((part) => importSourceModule(part.public_id))] };
      const createdByRun = (entity: 'products' | 'product_variants', id: Prisma.Sql): Prisma.Sql =>
        runId === null
          ? Prisma.sql`false`
          : Prisma.sql`(${leftWithoutStock(storeId, family, entity, id)} OR EXISTS (SELECT 1 FROM "import_run_items" own
              WHERE own."run_id" = ANY(${runIds}::int[]) AND ${tenantSql(store, 'own')}
                AND ((own."entity" = ${entity} AND own."entity_id" = ${id} AND own."action" = 'created')
                  OR (own."entity" = 'products' AND own."entity_id" = p."id" AND own."action" = 'updated'
                    AND own."before" ->> 'state' = 'archived'))))`;
      const found = await rows<{
        id: number;
        sku: string;
        name: string;
        track_inventory: boolean | null;
        variant_skus: string[] | null;
        by_run: boolean;
        unit: UomRef | null;
      }>(
        db,
        importScopedSql`
          SELECT p."id", p."sku", p."name", p."track_inventory",
            (SELECT array_agg(v."sku" ORDER BY v."id") FROM "product_variants" v
              WHERE v."product_id" = p."id") AS variant_skus,
            ${createdByRun('products', Prisma.sql`p."id"`)} AS by_run, ${STOCK_UNIT} AS unit
          FROM "products" p
          LEFT JOIN "units_of_measure" u ON u."id" = p."stock_uom_id"
          WHERE ${tenantSql(store, 'p')} AND lower(btrim(p."sku")) = ANY(${keys}::text[])
            AND p."state"::text <> 'archived'
          ORDER BY p."id"`,
      );
      const variants = await rows<{
        id: number;
        sku: string;
        product_id: number;
        name: string | null;
        product_name: string;
        tracks: boolean | null;
        by_run: boolean;
        unit: UomRef | null;
      }>(
        db,
        importScopedSql`
          SELECT v."id", v."sku", v."product_id", v."name", p."name" AS product_name,
            COALESCE(v."track_inventory_override", p."track_inventory") AS tracks,
            ${createdByRun('product_variants', Prisma.sql`v."id"`)} AS by_run, ${STOCK_UNIT} AS unit
          FROM "product_variants" v
          JOIN "products" p ON p."id" = v."product_id"
          LEFT JOIN "units_of_measure" u ON u."id" = p."stock_uom_id"
          WHERE ${tenantSql(store, 'p')} AND lower(btrim(v."sku")) = ANY(${keys}::text[])
            AND p."state"::text <> 'archived'
          ORDER BY v."id"`,
      );
      const untracked = 'El producto no tiene seguimiento de inventario habilitado';
      const records: { sku: string; ref: ProductRef | ProductRefusal }[] = [
        ...found.map((p) => {
          const at = { product_id: toId(p.id), by_run: !!p.by_run };
          if (p.variant_skus && p.variant_skus.length > 0) {
            return { sku: p.sku, ref: { ...at, error: variantSkuMessage(p.name, p.variant_skus) } };
          }
          return { sku: p.sku, ref: p.track_inventory ? { ...at, ...measuredIn(p.unit), variant_id: null, name: p.name } : { ...at, error: untracked } };
        }),
        ...variants.map((v) => {
          const at = { product_id: toId(v.product_id), by_run: !!v.by_run };
          return {
            sku: v.sku,
            ref: v.tracks
              ? { ...at, ...measuredIn(v.unit), variant_id: toId(v.id), name: v.name ? `${v.product_name} - ${v.name}` : v.product_name }
              : { ...at, error: untracked },
          };
        }),
      ];
      const exact = new Map<string, ProductRef | ProductRefusal>();
      const loose = new Map<string, { ref: ProductRef | ProductRefusal; skus: Set<string> }>();
      for (const { sku, ref } of records) {
        const key = textKey(sku) as string;
        if (!exact.has(sku)) exact.set(sku, ref);
        const alike = loose.get(key);
        if (alike) alike.skus.add(sku.trim());
        else loose.set(key, { ref, skus: new Set([sku.trim()]) });
      }
      for (const sku of new Set(skus)) {
        const alike = loose.get(textKey(sku) ?? '');
        const ref =
          exact.get(sku) ??
          (alike && alike.skus.size > 1
            ? { product_id: alike.ref.product_id, by_run: alike.ref.by_run, ambiguous: true as const, error: ambiguousSkuMessage(sku, [...alike.skus]) }
            : alike?.ref);
        if (ref) products.set(sku, ref);
      }
    }
    const locations = await rows<LocationRow>(
      db,
      importScopedSql`
        SELECT l."id", l."name", l."code" FROM "inventory_locations" l
        WHERE ${tenantSql(store, 'l')} AND l."is_active" = true
        ORDER BY l."id"`,
    );
    return {
      products,
      locations: locations.map((l) => ({ ...l, id: toId(l.id) })),
    };
  }

  /**
   * Location of a row: its column (name or code), else the table decision
   * `location` (id), else the only active location of the store. A decision
   * for a warehouse that is no longer active never becomes another one.
   */
  protected resolveLocation(
    catalog: Catalog,
    value: string | null,
    decided: string | null | undefined,
  ): { location?: LocationRow; issue?: ImportRowIssue } {
    if (value) {
      const found = namedLocation(catalog.locations, value) ?? this.fileLocation(catalog, value);
      if (found) return { location: found };
      return {
        issue:
          catalog.file && namedLocation(catalog.file.off, value)
            ? issue('location', 'inactive', `La bodega «${value}» está inactiva. Actívala en Inventario → Bodegas`)
            : issue('location', 'not_found', `La bodega «${value}» no existe en esta tienda`),
      };
    }
    if (decided) {
      const found = catalog.locations.find((l) => String(l.id) === String(decided));
      return found
        ? { location: found }
        : {
            issue: issue('location', 'decision_required', 'La bodega que elegiste ya no está activa. Elige otra en la tarjeta de la tabla', 'warning'),
          };
    }
    // Only the warehouses the store already had: the ones the file brings are named by it.
    const had = catalog.file ? catalog.locations.filter((l) => !catalog.file?.created.has(l.id)) : catalog.locations;
    if (had.length === 1) return { location: had[0] };
    if (had.length === 0) {
      const brought = [...catalog.locations, ...(catalog.file?.coming ?? []).filter((l) => l.id < 0)];
      if (brought.length === 1) return { location: brought[0] };
      return {
        issue:
          brought.length === 0
            ? issue('location', 'not_found', 'La tienda no tiene bodegas activas')
            : issue('location', 'required', 'El archivo trae varias bodegas: escribe en esta fila a cuál entra'),
      };
    }
    // Table-level card `location` (blocking): the row waits, it is not wrong.
    return {
      issue: issue('location', 'decision_required', '¿A qué bodega entra este stock? Elígela en la tarjeta de la tabla', 'warning'),
    };
  }

  /** A warehouse the store does not have yet, or that the file calls another way. */
  private fileLocation({ locations, file, creates }: Catalog, value: string): FileLocation | undefined {
    if (!file) return undefined;
    const coming = namedLocation(file.coming, value);
    if (coming) return coming.id < 0 ? coming : locations.find((l) => l.id === coming.id);
    if (!creates || !canNameLocation(value) || namedLocation(file.off, value)) return undefined;
    return { id: comingLocationId(looseKey(value)), name: value, code: '' };
  }

  /**
   * Warehouses of the file, for its stock (§18.3): the ones its Bodegas sheet
   * brings and, with «Crear esta bodega», the ones the table names. Only for
   * the stock of a store and while that target is on; otherwise a row still
   * needs a warehouse of the store.
   */
  protected async withFileLocations<C extends Catalog>(
    catalog: C,
    db: Pick<Db, '$queryRaw'>,
    storeId: number,
    runId: number | null | undefined,
    { loading = false, creates = false }: { loading?: boolean; creates?: boolean } = {},
  ): Promise<C> {
    if (!runId || !this.warehouses()) return catalog;
    return Object.assign(catalog, { file: await readFileLocations(db as never, storeId, runId, { loading }), creates: creates && !loading });
  }

  /** Run of a stored table, only when the warehouses of its file count. */
  private async runOfTable(db: Pick<Db, '$queryRaw'>, storeId: number, tableId: unknown): Promise<number | null> {
    if (!this.warehouses() || !/^\d+$/.test(String(tableId ?? ''))) return null;
    const [table] = await rows<{ run_id: number }>(
      db,
      importScopedSql`SELECT t."run_id" FROM "import_tables" t WHERE t."id" = ${BigInt(tableId as string)} AND ${tenantSql({ store_id: storeId }, 't')}`,
    );
    return table ? toId(table.run_id) : null;
  }

  /** The warehouses target, when this stock may use it. */
  private warehouses(): LocationsImportTarget | null {
    return (this.key === STOCK_KEY || this.key === BATCHES_KEY) && importTargetEnabled('locations') ? this.locations() : null;
  }

  protected async stockOf(
    db: Pick<Db, '$queryRaw'>,
    organizationId: number,
    productId: number,
    variantId: number | null,
    locationId: number,
  ): Promise<StockRow | null> {
    const found = await rows<StockRow>(
      db,
      importScopedSql`
        SELECT s."id", s."quantity_on_hand", s."quantity_reserved", s."cost_per_unit"::text AS cost_per_unit
        FROM "stock_levels" s
        JOIN "inventory_locations" l ON l."id" = s."location_id"
        WHERE ${tenantSql({ organization_id: organizationId }, 'l')}
          AND s."product_id" = ${productId}
          AND s."product_variant_id" IS NOT DISTINCT FROM ${variantId}::int
          AND s."location_id" = ${locationId}
        LIMIT 1`,
    );
    return found[0] ? stockRowOf(found[0]) : null;
  }

  /**
   * Stock a row of the preview sees: what the previous rows of the file left
   * for the same (product, variant, location), else the stored stock. The
   * load reads it inside its transaction after writing those rows, so both
   * agree (two `-3` over 5 → the second one is rejected in the preview too).
   */
  private async runningStock(
    running: Map<string, number>,
    db: Pick<Db, '$queryRaw'>,
    organizationId: number,
    product: ProductRef,
    locationId: number,
    onHand?: Catalog['on_hand'],
  ): Promise<number> {
    const key = stockKey(product, locationId);
    const known = running.get(key);
    if (known !== undefined) return known;
    if (onHand) return onHand.get(key) ?? 0;
    const stock = await this.stockOf(db, organizationId, product.product_id, product.variant_id, locationId);
    return stock?.quantity_on_hand ?? 0;
  }

  /**
   * The ONE builder of the adjustment of a row. The approval request and the
   * write use the same DTO, so the request found at write time is the one
   * approved (§5.3.2). `initial_stock` is always an `initial_load`, over a
   * record this run created: with stock already there it writes nothing.
   */
  private plan(
    parsed: ParsedRow,
    movement: MovementKind,
    product: ProductRef,
    locationId: number,
    current: number,
  ): RowPlan {
    const base = {
      product_id: product.product_id,
      ...(product.variant_id ? { product_variant_id: product.variant_id } : {}),
      location_id: locationId,
    };
    const description = (fallback: string) => parsed.description ?? fallback;
    if (movement === 'initial_stock') {
      // Nothing to load: the product is already without stock.
      if (parsed.quantity === 0 && current === 0) return { skip: 'Sin existencias: no hay nada que cargar' };
      if (current === 0) {
        return {
          dto: {
            ...base,
            type: 'initial_load',
            quantity_after: parsed.quantity,
            ...(parsed.unit_cost !== null ? { unit_cost: parsed.unit_cost } : {}),
            description: description('Carga inicial (importación)'),
          } as CreateAdjustmentDto,
          movement: 'initial_stock',
        };
      }
      if (parsed.quantity === current) {
        return { skip: 'Sin cambios: la cantidad es igual a la actual' };
      }
      return { error: stockAlreadyLoadedMessage(current), code: STOCK_ALREADY_LOADED };
    }
    if (movement === 'stock_count') {
      if (parsed.quantity === current) {
        return { skip: 'Sin cambios: la cantidad es igual a la actual' };
      }
      return {
        dto: {
          ...base,
          type: 'count_variance',
          quantity_after: parsed.quantity,
          description: description('Conteo (importación)'),
        } as CreateAdjustmentDto,
        movement: 'stock_count',
      };
    }
    const after = current + parsed.quantity;
    if (after < 0) {
      return {
        error: `El ajuste dejaría el stock en ${after}: hoy hay ${current} unidades`,
        code: 'negative_stock',
      };
    }
    return {
      dto: {
        ...base,
        type: parsed.adjustment_type ?? 'manual_correction',
        quantity_after: after,
        description: description('Ajuste (importación)'),
      } as CreateAdjustmentDto,
      movement: 'stock_adjustment',
    };
  }

  // ── Validation (§5.3.2 «Valida») ───────────────────────────────────────────

  async validateRows(
    stagingRows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const storeId = Number(RequestContextService.getStoreId());
    const organizationId = Number(RequestContextService.getOrganizationId());
    // What an earlier validation converted is read again as the file wrote it.
    const asked = stagingRows.flatMap((r) => (r.status === 'excluded' ? [] : [stockedCells(r.data) ? { ...r, data: asWritten(r.data) } : r]));
    const movement = stockMovement(scope.movement);
    if (!movement) {
      // Never guess: a count REPLACES the stock and an adjustment ADDS to it.
      // Missing = the table card `movement` is still open (the row waits).
      const pending = scope.movement === undefined || scope.movement === null;
      return asked.map((row): ImportRowValidation => ({
        row_id: row.id,
        status: pending ? 'warning' : 'error',
        action: pending ? 'create' : 'error',
        existing_id: null,
        issues: [
          pending
            ? issue(undefined, 'decision_required', MOVEMENT_REQUIRED_MESSAGE, 'warning')
            : issue(undefined, 'invalid_movement', MOVEMENT_INVALID_MESSAGE),
        ],
      }));
    }
    const db = this.prisma.withoutScope() as unknown as Db;
    const live = movement === 'stock_count' ? await this.withDuplicates(db, storeId, asked) : asked;
    const parsedRows = live.map((row) => ({ row, ...this.parse(row.data, movement) }));
    const catalog = await this.loadCatalog(
      db,
      storeId,
      live.flatMap((row) => text(row.data.sku) ?? []),
      scope.run_id ?? null,
    );
    await this.withFileLocations(catalog, db, storeId, scope.run_id, { creates: createsLocations(scope.decisions) });
    await this.readOnHand(db, catalog);
    const initial = movement === 'initial_stock';
    const facts = initial ? await this.runStockFacts(storeId, scope) : null;
    const batched = initial ? await this.inBatches(db, storeId, scope.run_id) : null;
    const seen = this.seenInPreview(scope);
    const running = new Map<string, number>();
    const out: ImportRowValidation[] = [];
    let written: Promise<WrittenPage> | undefined;
    const readWritten = (): Promise<WrittenPage> => (written ??= this.writtenPage(db, storeId, scope, live, [...(facts?.owners.values() ?? [])].flatMap((owner) => owner.stock_unit ?? [])));
    for (const { row, parsed: read, issues } of [...parsedRows].sort(
      (a, b) => a.row.row_number - b.row.row_number,
    )) {
      const result: ImportRowValidation = {
        row_id: row.id,
        status: 'valid',
        action: 'create',
        existing_id: null,
        issues: [...issues],
      };
      out.push(result);
      const product = catalog.products.get(text(row.data.sku) ?? '');
      if (initial && product && !product.by_run && !isAmbiguous(product)) {
        // Whatever its quantity says: only what this run creates gets stock.
        result.action = 'skip';
        result.existing_id = product.product_id;
        result.issues = [this.existingIssue];
        continue;
      }
      if (this.leftOut(row, movement)) {
        result.action = 'skip';
        result.issues = [];
        continue;
      }
      if (batched?.has(textKey(row.data.sku) ?? '')) {
        result.action = 'skip';
        result.issues = [STOCK_IN_BATCHES_ISSUE];
        continue;
      }
      let parsed = read;
      const owner = product ? undefined : facts?.owners.get(textKey(row.data.sku) ?? '');
      let found: Awaited<ReturnType<typeof this.resolvePlace>> | undefined;
      if (!product && !owner) {
        // Of which product it is may depend on the place: a quantity nobody could read yet does not change it.
        const asked = read ?? this.parse({ ...row.data, quantity: movement === 'stock_adjustment' ? -1 : 1, unit_cost: undefined }, movement).parsed;
        if (asked) found = await this.resolvePlace(db, catalog, asked, scope.decisions?.location);
      }
      const measured = owner ? owner.stock_unit : product ? ('error' in product ? undefined : product.stock_unit) : found && 'product' in found ? found.product.stock_unit : undefined;
      if (measured) {
        const page = await readWritten();
        const unit = typeof measured === 'string' ? page.units.get(measured) : measured;
        const inUnit = unit ? this.inStockUnit(row, movement, unit, page) : { issues: [issue('quantity', 'stock_unit_changed', STOCK_UNIT_CHANGED_MESSAGE)] };
        parsed = inUnit.parsed;
        result.issues = inUnit.issues;
        if (inUnit.data) result.data = inUnit.data;
      }
      if (!parsed) continue;
      if (facts && owner) {
        this.validateNewOwner(result, { row, parsed, owner, catalog, facts, seen, decided: scope.decisions?.location });
        continue;
      }
      const place = found ?? (await this.resolvePlace(db, catalog, parsed, scope.decisions?.location));
      if ('issue' in place) {
        result.issues.push(place.issue);
        // «Crear esta bodega» does not help a row that takes from it: it starts empty.
        const coming = movement === 'stock_adjustment' && place.issue.field === 'location' && parsed.location
          ? this.fileLocation({ ...catalog, creates: true }, parsed.location)
          : undefined;
        if (coming && product && !('error' in product)) {
          const key = stockKey(product, coming.id);
          const after = (running.get(key) ?? 0) + parsed.quantity;
          if (after < 0) result.issues.push(issue('quantity', 'negative_stock', `La bodega «${parsed.location}» no existe: no tiene unidades para restar`));
          else running.set(key, after);
        }
        continue;
      }
      const { product: at, location: loc } = place;
      if (movement !== 'stock_adjustment') {
        const key = this.repeatKey(at, loc.id, parsed);
        const first = seen.get(key);
        if (first !== undefined) {
          result.issues.push(this.repeatIssue(first, parsed));
          continue;
        }
        seen.set(key, row.row_number);
      }
      result.existing_id = at.product_id;
      // Part 2 of «Dividir»: only the file knows the cost of a variant part 1 created.
      const fileCost = facts?.owners.get(textKey(parsed.sku) ?? '')?.cost ?? 0;
      if (parsed.unit_cost === null && fileCost > 0) result.data = { ...(result.data ?? row.data), unit_cost: money(fileCost) };
      const current = await this.runningStock(running, db, organizationId, at, loc.id, catalog.on_hand);
      const emits = !initial || (await this.emitsInPreview(db, scope, loc));
      const plan = await this.planRow(db, catalog, { parsed, movement, product: at, location: loc, current, emits });
      if ('dto' in plan) running.set(stockKey(at, loc.id), Number(plan.dto.quantity_after));
      if ('error' in plan) {
        result.issues.push(issue('quantity', plan.code, plan.error));
      } else if ('skip' in plan) {
        result.action = 'skip';
      } else if (plan.warning) {
        result.issues.push(issue('quantity', plan.warning_code ?? 'count_fallback', plan.warning, 'warning'));
      }
    }
    for (const result of out) {
      const hasError = result.issues.some((i) => i.severity === 'error');
      result.status = hasError
        ? 'error'
        : result.issues.length > 0
          ? 'warning'
          : 'valid';
      if (hasError) result.action = 'error';
    }
    return out;
  }

  /**
   * A row of a product kept by weight, volume or length (u5-60): its quantity,
   * and the cost of an initial stock, in the unit of its inventory. The row
   * says how it was read; what cannot be converted says why.
   */
  private inStockUnit(
    row: ImportStagingRow,
    movement: MovementKind,
    unit: UomRef,
    { columns, decimal, units }: WrittenPage,
    parse: InventoryAdjustmentsImportTarget['parse'] = (data, kind) => this.parse(data, kind),
  ): { parsed?: ParsedRow; issues: ImportRowIssue[]; data?: Record<string, unknown> } {
    const { quantity, unit_cost } = row.data;
    const own = columns.get(row.id) ?? [{ field: 'stock_quantity', text: text(quantity) ?? '' }];
    const stated = withStatedUnits({ stock_quantity: quantity }, own, decimal);
    const reading = readInStock(stated, unit, units, null, true);
    if (reading.kind !== 'read') {
      const { parsed, issues } = parse(row.data, movement);
      if (reading.kind !== 'error') return { parsed, issues };
      return { issues: [...issues.filter((i) => i.field !== 'quantity' || i.severity !== 'error'), issue('quantity', reading.code, reading.message)] };
    }
    const data: Record<string, unknown> = { ...row.data, quantity: reading.quantity };
    const notices = reading.notice ? [issue('quantity', 'sold_by_measure', reading.notice, 'warning')] : [];
    const cost = number(unit_cost);
    if (movement === 'initial_stock' && typeof cost === 'number' && cost > 0) {
      const from = costUnitIn(stated, unit, units);
      const kept = from && costInStock(cost, from, unit);
      if (!kept) {
        notices.push(issue('unit_cost', 'measure_units_differ', `El costo está en otra medida y este producto lo guarda por ${unit.code}: no se puede convertir. Escríbelo por ${unit.code}.`));
      } else {
        data.unit_cost = kept.cost;
        const said = `El costo ${measureNumber(cost)} por ${from.code} se guarda como ${measureNumber(kept.cost)} por ${unit.code}`;
        notices.push(issue('unit_cost', 'measure_cost_rounded', from.code === unit.code ? `El costo ${measureNumber(cost)} se toma por ${unit.code}.` : `${said}${kept.exact ? '' : ', redondeado a dos decimales'}.`, 'warning'));
      }
    }
    const { parsed, issues } = parse(data, movement);
    const failed = notices.some((i) => i.severity === 'error');
    const exact = typeof cost === 'number' ? exactCost(cost, costUnitIn(stated, unit, units), unit) : null;
    const file = fileStock(reading.said, reading.quantity, exact);
    const marked = { ...data, [STOCKED_KEY]: { unit: unit.code, from: { quantity, unit_cost }, file } satisfies StockedCells };
    return { ...(failed ? {} : { parsed }), issues: [...notices, ...issues], ...(parsed && !failed ? { data: marked } : {}) };
  }

  /**
   * Initial stock of rows read apart from their validation, to compare the
   * batches of a product with its stock (u6-08): in the unit of its inventory
   * whether or not their sheet was validated already. `unitOf`: the unit of
   * the product of a SKU.
   */
  protected async initialRows(
    db: Db,
    storeId: number,
    runId: number,
    staged: readonly { id: number; table_id: string; data: Record<string, unknown> }[],
    unitOf: (sku: string | null) => UomRef | string | undefined,
    parse: InventoryAdjustmentsImportTarget['parse'] = (data, kind) => this.parse(data, kind),
  ): Promise<Map<number, ParsedRow>> {
    const codeOf = (unit: UomRef | string | undefined): string | null => (typeof unit === 'string' ? unit : (unit?.code ?? null));
    const out = new Map<number, ParsedRow>();
    const pending = new Map<string, { row: ImportStagingRow; unit: UomRef | string }[]>();
    for (const { id, table_id, data } of staged) {
      const unit = unitOf(text(data.sku));
      if ((stockedCells(data)?.unit ?? null) === codeOf(unit)) {
        const { parsed } = parse(data, 'initial_stock');
        if (parsed) out.set(id, parsed);
        continue;
      }
      const written = asWritten(data);
      if (!unit) {
        const { parsed } = parse(written, 'initial_stock');
        if (parsed) out.set(id, parsed);
        continue;
      }
      const row = { id, data: written } as ImportStagingRow;
      pending.set(table_id, [...(pending.get(table_id) ?? []), { row, unit }]);
    }
    for (const [table_id, sheet] of pending) {
      const page = await this.writtenPage(db, storeId, { run_id: runId, table_id }, sheet.map(({ row }) => row), sheet.flatMap(({ unit }) => codeOf(unit) ?? []));
      for (const { row, unit: kept } of sheet) {
        const unit = typeof kept === 'string' ? page.units.get(kept) : kept;
        const parsed = unit && this.inStockUnit(row, 'initial_stock', unit, page, parse).parsed;
        if (parsed) out.set(row.id, parsed);
      }
    }
    return out;
  }

  /** The cells of a page as the file wrote them, with their titles: `data` no longer has the unit of «10 und» nor the one of «Cantidad (kg)». */
  private async writtenPage(
    db: Db,
    storeId: number,
    scope: Pick<ImportValidateScope, 'run_id' | 'table_id'>,
    page: readonly ImportStagingRow[],
    kept: readonly string[],
  ): Promise<WrittenPage> {
    const codes = new Set([...MEASURE_CODES, ...kept]);
    const found = (await this.prisma.units_of_measure.findMany({
      where: { code: { in: [...codes] }, is_active: true },
      select: { code: true, dimension: true, factor_to_base: true },
    })) as UomRef[];
    const units = new Map(found.map((unit) => [unit.code, unit]));
    const columns = new Map<number, MeasureColumn[]>();
    if (scope.run_id === undefined || scope.table_id === undefined || page.length === 0) return { columns, decimal: null, units };
    const store: ImportTenantScope = { store_id: storeId };
    const [table] = await rows<{ id: bigint; run_id: number; store_id: number; column_map: unknown; layout_ops: unknown; decided_by: unknown }>(
      db,
      importScopedSql`SELECT t."id", t."run_id", t."store_id", t."column_map", t."layout_ops", t."decided_by" FROM "import_tables" t
        WHERE t."id" = ${BigInt(scope.table_id)} AND t."run_id" = ${scope.run_id} AND ${tenantSql(store, 't')}`,
    );
    if (!table) return { columns, decimal: null, units };
    const map = readColumnMap(table.column_map).map((entry) => ({ ...entry, field: entry.field ? (MEASURED_FIELDS[entry.field] ?? entry.field) : null }));
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const raws = await rows<{ id: bigint | number; row_ref: string; raw: unknown }>(
      db,
      importScopedSql`SELECT r."id", r."row_ref", r."raw" FROM "import_staging_rows" r
        WHERE r."table_id" = ${table.id} AND r."id" = ANY(${page.map((row) => row.id)}::bigint[]) AND ${tenantSql(store, 'r')}`,
    );
    for (const { id, row_ref, raw } of raws) {
      const cells = readRaw(raw);
      const values = layoutRow(row_ref, cells, layout);
      if (!values) continue;
      const texts = writtenTexts(cells, layout);
      columns.set(
        Number(id),
        map.flatMap((entry) => {
          const ref = entryRef(entry);
          if (!ref) return [];
          const decimal = layout.parses.find((op) => columnRef(op.col) === ref && !!op.decimal)?.decimal;
          return [{ field: entry.field, header: entry.header, text: texts[ref] ?? values[ref] ?? '', decimal, typed: cells.edits?.[ref] !== undefined, native: isFileNumber(cells, ref, layout) }];
        }),
      );
    }
    const doubtful = [...columns.values()].some((own) => {
      const quantity = own.find((c) => c.field === 'stock_quantity');
      return !!quantity && !quantity.native && needsColumn(quantity.text);
    });
    // The figures of the column are read as the ones of a products table: the rule is the same.
    const told = doubtful ? await quantityDecimals(db, { ...table, target_key: 'products', column_map: map }) : null;
    return { columns, decimal: told?.decimal ?? null, units };
  }

  /** A row whose product or variant another table of the run will create. */
  private validateNewOwner(
    result: ImportRowValidation,
    input: {
      row: ImportStagingRow;
      parsed: ParsedRow;
      owner: RunStockOwner;
      catalog: Catalog;
      facts: RunStockFacts;
      seen: Map<string, number>;
      decided: string | null | undefined;
    },
  ): void {
    const { row, parsed, owner, catalog, facts, seen } = input;
    if (owner.variant_skus) {
      result.issues.push(issue('sku', 'invalid', variantSkuMessage(owner.name, owner.variant_skus)));
      return;
    }
    if (!owner.tracks) {
      result.issues.push(issue('sku', 'invalid', 'El producto no tiene seguimiento de inventario habilitado'));
      return;
    }
    // Without a cost of its own the row takes the one the file gives in
    // Products. It travels in the row: the products writer saves no cost of a
    // variant, so at load time only the file knows it.
    if (parsed.unit_cost === null && owner.cost > 0) result.data = { ...(result.data ?? row.data), unit_cost: money(owner.cost) };
    const { location, issue: problem } = this.resolveLocation(catalog, parsed.location, input.decided);
    if (!location) {
      // Without any warehouse the row is right: the whole import waits until
      // the store has one (`stock_entry.block`), and then it loads there.
      if (problem && (catalog.locations.length > 0 || catalog.file?.coming.length)) result.issues.push(problem);
      return;
    }
    const key = this.newRepeatKey(owner, location.id, parsed);
    const first = seen.get(key);
    if (first !== undefined) {
      result.issues.push(this.repeatIssue(first, parsed));
      return;
    }
    seen.set(key, row.row_number);
    const taken = facts.taken.get(stockLineKey(owner.sku, location.id));
    if (taken === undefined) return;
    result.issues.push(
      taken === parsed.quantity
        ? issue('quantity', STOCK_ALREADY_LOADED, STOCK_REPEATED_MESSAGE, 'warning')
        : issue('quantity', STOCK_ALREADY_LOADED, stockAlreadyLoadedMessage(taken)),
    );
  }

  /** Read once per pass over the table (`scope.pass`). */
  protected async runStockFacts(storeId: number, scope: ImportValidateScope): Promise<RunStockFacts | null> {
    if (scope.run_id === undefined || !this.created) return null;
    const known = scope.pass?.get('run_stock') as RunStockFacts | undefined;
    if (known) return known;
    const created = await this.created.read(storeId, scope.run_id);
    // The batches are the stock of their product: nothing loads before them.
    const lines = this.key === BATCHES_KEY ? [] : await this.initialStockPlan(storeId, scope.run_id, { created, before_table: scope.table_id });
    const facts: RunStockFacts = {
      created,
      owners: created.owners,
      taken: new Map(
        lines.flatMap((line) => (line.location_id === null ? [] : [[stockLineKey(line.sku, line.location_id), line.quantity] as const])),
      ),
    };
    scope.pass?.set('run_stock', facts);
    return facts;
  }

  /**
   * Every initial stock the run will write, in the order of the load: the
   * «Cantidad» of its Products tables, then its batches, then its stock
   * sheets. A product with batches only has the units of them (u6-08). Same rules as
   * the load: one per product or variant and warehouse, only what the run
   * creates, and the cost of the writer (`resolveInitialLoadEntryCost`). A row
   * of a sheet already carries the cost the file gives in Products; without
   * any, a second warehouse sees the average the first one left, and a variant
   * takes the cost of its product.
   * `without_batches`: what the file says apart from its batches, to compare
   * it with them; also of a stock sheet not validated yet.
   */
  async initialStockPlan(
    storeId: number,
    runId: number,
    options: { created?: RunStockCatalog; before_table?: string; without_batches?: boolean } = {},
  ): Promise<InitialStockLine[]> {
    const created = options.created ?? (await this.created?.read(storeId, runId));
    if (!created || created.owners.size === 0) return [];
    const db = this.prisma.withoutScope() as unknown as Db;
    const { locations } = await this.loadCatalog(db, storeId, [], null);
    const at: Catalog = await this.withFileLocations({ products: new Map(), locations }, db, storeId, runId);
    const answers: StoredDecision[] = (
      (await this.prisma.import_decisions.findMany({
        where: { run_id: runId, status: 'resolved' },
        select: { kind: true, chosen: true, table_id: true, suggested: true },
      })) as { kind: string; chosen: unknown; suggested: unknown; table_id: bigint | null }[]
    ).map((d) => ({
        ...d,
        table_id: d.table_id === null ? null : String(d.table_id),
      }));
    const decided = decisionReader(answers);
    const emits = !isSubledgersYes(subledgersAnswer(answers, storeId, storeId));
    const apart = !!options.without_batches;
    const batched = apart ? new Set<string>() : await this.inBatches(db, storeId, runId);
    const target: string = apart ? STOCK_KEY : this.key;
    const loads = apart
      ? Prisma.sql`(((r."action" = 'create' OR r."errors" @> ${JSON.stringify([{ code: STOCK_IN_BATCHES }])}::jsonb) AND r."status" NOT IN ('error', 'excluded'))
          OR (r."status" = 'error' AND ${STALE_ERRORS}))`
      : Prisma.sql`r."action" = 'create' AND r."status" IN ('valid', 'warning')`;
    const out: InitialStockLine[] = [];
    const taken = new Set<string>();
    const received = new Map<string, { units: number; value: number }>();
    const add = (
      row: { table_id: string; row_id: number; sku: string; quantity: number; unit_cost: number | null },
      where: string | null,
      batch = false,
    ) => {
      const key = textKey(row.sku) ?? '';
      if (!batch && batched.has(key)) return;
      const owner = created.owners.get(key);
      const creates = decided(NEW_LOCATION_DECISION, row.table_id) === NEW_LOCATION_ANSWER.create;
      const location = this.resolveLocation({ ...at, creates }, where, decided('location', row.table_id)).location;
      if (!owner || owner.variant_skus || !owner.tracks) return;
      const line = location ? stockLineKey(row.sku, location.id) : `${key}:`;
      if (!batch && taken.has(line)) return;
      taken.add(line);
      const before = received.get(key);
      const current = before ? money(before.value / before.units) : money(owner.cost);
      const unit_cost = row.unit_cost ?? (current > 0 ? current : money(owner.product_cost));
      if (location) {
        received.set(key, {
          units: (before?.units ?? 0) + row.quantity,
          value: (before?.value ?? 0) + row.quantity * unit_cost,
        });
      }
      out.push({
        table_id: row.table_id,
        row_id: row.row_id,
        sku: owner.sku,
        location_id: location?.id ?? null,
        quantity: row.quantity,
        unit_cost,
        emits,
        ...(apart ? { named: where !== null } : {}),
      });
    };

    for (const row of created.column) add(row, null);
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: runId, target_key: batched.size > 0 ? { in: [target, BATCHES_KEY] } : target, movement: 'initial_stock' },
      select: { id: true, target_key: true, status: true, decided_by: true },
      orderBy: { id: 'asc' },
    })) as { id: bigint; target_key: string; status: string; decided_by: unknown }[];
    const isBatches = (sheet: { target_key: string }): boolean => sheet.target_key === BATCHES_KEY;
    // Whatever their order in the file, the batches load first.
    for (const sheet of [...sheets.filter(isBatches), ...sheets.filter((s) => !isBatches(s))]) {
      const tableId = String(sheet.id);
      if (!isBatches(sheet) && options.before_table !== undefined && sheet.id >= BigInt(options.before_table)) break;
      if (STAGING_IGNORED_TABLE_STATUSES.includes(sheet.status) || isStagingTableReplaced(sheet)) continue;
      if (decided(INVENTORY_APPROVAL_DECISION.kind, tableId) === INVENTORY_APPROVAL_DECISION.exclude) continue;
      const staged = await rows<{ id: bigint | number; data: Record<string, unknown> | null }>(
        db,
        importScopedSql`SELECT r."id", r."data" FROM "import_staging_rows" r
          WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."run_id" = ${runId} AND r."table_id" = ${sheet.id}
            AND r."excluded" = false AND ${loads}
          ORDER BY r."id"`,
      );
      const read = await this.initialRows(
        db,
        storeId,
        runId,
        staged.map((row) => ({ id: Number(row.id), table_id: tableId, data: row.data ?? {} })),
        (sku) => created.owners.get(textKey(sku) ?? '')?.stock_unit,
        (data, kind) => this.parseStock(data, kind),
      );
      for (const row of staged) {
        const parsed = read.get(Number(row.id));
        if (!parsed) continue;
        add({ table_id: tableId, row_id: Number(row.id), sku: parsed.sku, quantity: parsed.quantity, unit_cost: parsed.unit_cost }, parsed.location, isBatches(sheet));
      }
    }
    return out;
  }

  /**
   * Card `location` of a table (§5.3.2): the active warehouses of the store,
   * when it has several and some row with stock does not say its own. With a
   * single one there is nothing to ask, unless the person had chosen another
   * that is gone: their stock never changes of warehouse in silence.
   * `null` = nothing to ask. A valid answer does not change it.
   */
  async locationCard(
    storeId: number,
    runId: number,
    table: { id: bigint; target_key: string | null },
  ): Promise<StockLocationCard | null> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const { locations } = await this.loadCatalog(db, storeId, [], null);
    const unavailable = await this.unavailableLocation(runId, table.id, locations);
    if (locations.length < (unavailable ? 1 : 2)) return null;
    let asks: boolean;
    if (table.target_key === this.key) {
      const [found] = await rows<{ yes: boolean }>(
        db,
        importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_staging_rows" r
          WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."run_id" = ${runId} AND r."table_id" = ${table.id}
            AND r."excluded" = false AND r."action" NOT IN ('skip', 'error') AND r."status" IN ('valid', 'warning')
            AND COALESCE(btrim(r."data" ->> 'location'), '') = '') AS yes`,
      );
      asks = !!found?.yes;
    } else {
      const created = await this.created?.read(storeId, runId);
      const batched = created ? await this.inBatches(db, storeId, runId) : new Set<string>();
      asks =
        !!created?.column.some((row) => row.table_id === String(table.id) && !batched.has(textKey(row.sku) ?? '')) ||
        (await this.countsOfTable(db, storeId, runId, table.id));
    }
    if (!asks) return null;
    return { options: locations.map((l) => ({ value: String(l.id), label: l.name, description: l.code })), unavailable };
  }

  /**
   * Card «Crear esta bodega» of a stock sheet (§5.3.2, §18.3): the warehouses
   * its rows name that neither the store nor the Bodegas sheet of the file
   * has. Low impact: without an answer those rows keep their error and the
   * rest loads. `null` = nothing to ask. Not offered where the stock needs an
   * approval: the request names the warehouse, which does not exist yet.
   */
  async newLocationsCard(
    storeId: number,
    runId: number,
    table: { id: bigint; target_key: string | null; movement: string | null },
  ): Promise<NewLocationsCard | null> {
    const movement = stockMovement(table.movement);
    if (!movement || table.target_key !== this.key || !this.warehouses()) return null;
    if (!importCanLoad('locations', 'create', RequestContextService.getContext()?.permissions ?? [])) return null;
    const db = this.prisma.withoutScope() as unknown as Db;
    // Only rows with nothing else wrong: the others would leave an empty warehouse.
    const found = await rows<{ name: string }>(
      db,
      importScopedSql`
        SELECT btrim(r."data" ->> 'location') AS name FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."run_id" = ${runId} AND r."table_id" = ${table.id}
          AND r."excluded" = false AND r."action" <> 'skip' AND COALESCE(btrim(r."data" ->> 'location'), '') <> ''
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r."errors") e
            WHERE e ->> 'severity' = 'error' AND COALESCE(e ->> 'field', '') <> 'location')
        GROUP BY 1 ORDER BY MIN(r."id")`,
    );
    if (found.length === 0) return null;
    const { locations } = await this.loadCatalog(db, storeId, [], null);
    const catalog = await this.withFileLocations({ products: new Map(), locations } as Catalog, db, storeId, runId);
    const names = this.unknownLocations(catalog, found.map(({ name }) => name));
    if (names.length === 0 || names.length > NEW_LOCATIONS_MAX) return null;
    if (this.mayNeedApproval(movement) && (await this.storeIsGoverned())) return null;
    const one = names.length === 1;
    return {
      column: NEW_LOCATION_COLUMN,
      names,
      options: [
        {
          value: NEW_LOCATION_ANSWER.create,
          label: one ? 'Crear esta bodega' : `Crear estas ${names.length} bodegas`,
          description: names.join(', '),
        },
        {
          value: NEW_LOCATION_ANSWER.leave,
          label: one ? 'No crearla' : 'No crearlas',
          description: 'Las filas de esa existencia no se cargan',
        },
      ],
    };
  }

  /** Of `names`, the ones a new warehouse can have and nobody has: each one once, as first written. */
  private unknownLocations(catalog: Catalog, names: readonly string[]): string[] {
    const out = new Map<string, string>();
    for (const name of names) {
      const known = namedLocation(catalog.locations, name) ?? this.fileLocation({ ...catalog, creates: false }, name);
      const created = known ? undefined : this.fileLocation({ ...catalog, creates: true }, name);
      if (created && !out.has(looseKey(name))) out.set(looseKey(name), name);
    }
    return [...out.values()];
  }

  /** Some repeated product of the table sets its stock («Actualizar», «Reemplazar»). */
  private async countsOfTable(db: Db, storeId: number, runId: number, tableId: bigint): Promise<boolean> {
    const [found] = await rows<{ yes: boolean }>(
      db,
      importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."run_id" = ${runId} AND r."table_id" = ${tableId}
          AND ${CHOSEN_COUNT}) AS yes`,
    );
    return !!found?.yes;
  }

  // ── Stock of the products the store already has (§18.4.3) ──────────────────

  /**
   * The count each repeated product of a table asks for, at its warehouse and
   * over the stock of now: the «antes y después» of the preview. Read-only.
   * `issue`: why it moves nothing.
   */
  async existingCounts(
    storeId: number,
    runId: number,
    tableId: string,
    counts: readonly { row_id: number; sku: string; quantity: number }[],
  ): Promise<Map<number, { stock?: ImportShownStock; issue?: ImportRowIssue }>> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const out = new Map<number, { stock?: ImportShownStock; issue?: ImportRowIssue }>();
    if (counts.length === 0) return out;
    const catalog = await this.loadCatalog(db, storeId, counts.map((count) => count.sku), null);
    const decisions = (await this.prisma.import_decisions.findMany({
      where: { run_id: runId, status: 'resolved' },
      select: { kind: true, chosen: true, table_id: true, suggested: true },
    })) as { kind: string; chosen: unknown; suggested: unknown; table_id: bigint | null }[];
    const decided = decisionReader(decisions.map((d) => ({ ...d, table_id: d.table_id === null ? null : String(d.table_id) })));
    const excluded = decided(INVENTORY_APPROVAL_DECISION.kind, tableId) === INVENTORY_APPROVAL_DECISION.exclude;
    const { location, issue: nowhere } = this.resolveLocation(catalog, null, decided('location', tableId));
    const found: { row_id: number; quantity: number; sku: string; product: ProductRef }[] = [];
    for (const { row_id, sku, quantity } of counts) {
      const product = catalog.products.get(sku);
      if (excluded) out.set(row_id, { issue: issue('stock_quantity', COUNT_EXCLUDED, IMPORT_COUNT_EXCLUDED.message, 'warning') });
      else if (!Number.isInteger(quantity) || quantity < 0) {
        out.set(row_id, { issue: issue('stock_quantity', 'invalid', 'La cantidad contada debe ser un número entero mayor o igual a 0') });
      } else if (!product || 'error' in product) {
        out.set(row_id, { issue: issue('stock_quantity', IMPORT_STOCK_NOT_LOADED, `Su inventario no cambia: ${product?.error ?? 'el producto ya no está activo'}`, 'warning') });
      } else if (!location) {
        out.set(row_id, { issue: { ...(nowhere as ImportRowIssue), field: 'stock_quantity', severity: 'warning' } });
      } else found.push({ row_id, quantity, sku, product });
    }
    if (!location || found.length === 0) return out;
    const stocks = await rows<{ product_id: number; variant_id: number | null; quantity: number }>(
      db,
      importScopedSql`
        SELECT s."product_id", s."product_variant_id" AS variant_id, s."quantity_on_hand" AS quantity
        FROM "stock_levels" s JOIN "products" p ON p."id" = s."product_id"
        WHERE ${tenantSql({ store_id: storeId }, 'p')} AND s."location_id" = ${location.id}
          AND s."product_id" = ANY(${[...new Set(found.map(({ product }) => product.product_id))]}::int[])`,
    );
    const onHand = new Map(stocks.map((s) => [stockKey({ product_id: toId(s.product_id), variant_id: s.variant_id === null ? null : toId(s.variant_id) }, location.id), toNum(s.quantity)]));
    for (const { row_id, quantity, sku, product } of found) {
      const before = onHand.get(stockKey(product, location.id)) ?? 0;
      out.set(row_id, {
        ...(before === quantity
          ? {}
          : { stock: { sku, product_id: product.product_id, variant_id: product.variant_id, location_id: location.id, location: location.name, before, after: quantity } }),
      });
    }
    return out;
  }

  /** Every count of a run over products the store has, with what its entry will be worth. */
  async existingCountPlan(storeId: number, runId: number): Promise<ExistingCountLine[]> {
    const found = await rows<{ row_id: bigint | number; change: number; unit_cost: string | null }>(
      this.prisma.withoutScope() as unknown as Db,
      importScopedSql`
        SELECT r."id" AS row_id,
          (r."raw" #>> '{shown,stock,after}')::int - (r."raw" #>> '{shown,stock,before}')::int AS change,
          COALESCE(NULLIF(s."cost_per_unit", 0), NULLIF(v."cost_price", 0), p."cost_price", 0)::text AS unit_cost
        FROM "import_staging_rows" r
        JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
        JOIN "products" p ON p."id" = (r."raw" #>> '{shown,stock,product_id}')::int AND ${tenantSql({ store_id: storeId }, 'p')}
        LEFT JOIN "product_variants" v ON v."id" = (r."raw" #>> '{shown,stock,variant_id}')::int AND v."product_id" = p."id"
        LEFT JOIN "stock_levels" s ON s."product_id" = p."id" AND s."product_variant_id" IS NOT DISTINCT FROM v."id"
          AND s."location_id" = (r."raw" #>> '{shown,stock,location_id}')::int
        WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."run_id" = ${runId} AND ${CHOSEN_COUNT}
          AND r."raw" #> '{shown,stock}' IS NOT NULL
          AND t."target_key" = 'products' AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[])
          AND COALESCE(t."decided_by" ->> ${STAGING_REPLACED_BY_KEY}, '') = ''
        ORDER BY r."id"`,
    );
    return found.map((line) => ({ row_id: Number(line.row_id), change: toNum(line.change), unit_cost: Number(line.unit_cost ?? 0) }));
  }

  /** The warehouse chosen for a table (or the one its open card asks to replace) when it is not active. */
  private async unavailableLocation(runId: number, tableId: bigint, locations: readonly LocationRow[]): Promise<string | null> {
    const cards = (await this.prisma.import_decisions.findMany({
      where: { run_id: runId, table_id: tableId, kind: 'location', status: { not: 'obsolete' } },
      select: { kind: true, table_id: true, chosen: true, suggested: true },
      orderBy: { id: 'asc' },
    })) as (Omit<StoredDecision, 'table_id'> & { table_id: unknown })[];
    const card = cards.find((d) => answerKey(d as StoredDecision) === 'location');
    const details = (card?.suggested as { details?: { unavailable?: unknown } | null } | null)?.details;
    const id = chosenValue(card?.chosen) ?? (typeof details?.unavailable === 'string' ? details.unavailable : null);
    return id && !locations.some((l) => String(l.id) === id) ? id : null;
  }

  // ── Approval gate (SP21, §5.3.2) ───────────────────────────────────────────

  /**
   * Gate input of `dto` when a flow governs it FOR ITS AMOUNT. The writer's
   * `adjustmentGateInput` only asks whether any flow governs the operation;
   * `requestApproval` then applies `min_amount` and opens nothing below it
   * (`approval-gate.ts:157-160`). Without this check a row under the
   * threshold would wait forever for a request that never opens.
   */
  private async gateInputOf(
    dto: CreateAdjustmentDto,
    db?: Db,
  ): Promise<ApprovalGateInput | null> {
    const input = (await this.adjustments.adjustmentGateInput(dto, db)) ?? (await this.firstCountGateInput(dto, db));
    if (!input) return null;
    const governed = await operationIsGoverned(
      this.prisma as unknown as Parameters<typeof operationIsGoverned>[0],
      input.operation,
      Math.abs(input.amount),
    );
    return governed ? input : null;
  }

  /**
   * The gate input the writer does not give for a count over a product with no
   * stock record in the warehouse: it would refuse that count, but the load
   * creates the record at 0 first ({@link ensureStockLevel}), so what moves is
   * the whole count. `null` = it is not one.
   */
  private async firstCountGateInput(dto: CreateAdjustmentDto, db?: Db): Promise<ApprovalGateInput | null> {
    if (dto.type !== 'count_variance') return null;
    const reader = db ?? (this.prisma.withoutScope() as unknown as Db);
    const organizationId = Number(RequestContextService.getOrganizationId());
    const level = await this.stockOf(reader, organizationId, dto.product_id, dto.product_variant_id ?? null, dto.location_id);
    const quantity_after = Number(dto.quantity_after);
    const change = quantity_after - (level?.quantity_on_hand ?? 0);
    return {
      operation: ADJUSTMENT_OPERATION,
      entity_type: 'product',
      entity_id: dto.product_id,
      amount: Math.abs(change),
      context: {
        product_id: dto.product_id,
        product_name: null,
        location_id: dto.location_id,
        quantity_change: change,
        quantity_after,
        adjustment_type: dto.type,
        reason: dto.description ?? null,
      },
    };
  }

  /**
   * Opens the requests of `dtos`. The writer opens its own; the ones of
   * {@link firstCountGateInput} it takes as free, so they are opened here with
   * the same request, which is how the load finds them.
   */
  private async openRequests(db: Db, dtos: readonly CreateAdjustmentDto[]): Promise<void> {
    const product_names = await this.approvalProductNames(db, dtos);
    const ofWriter: CreateAdjustmentDto[] = [];
    for (const dto of dtos) {
      const first = (await this.adjustments.adjustmentGateInput(dto)) ? null : await this.firstCountGateInput(dto);
      if (!first) {
        ofWriter.push(dto);
        continue;
      }
      const product_name =
        product_names?.get(dto.product_id) ??
        (await this.prisma.products.findFirst({ where: { id: dto.product_id }, select: { name: true } }))?.name ??
        null;
      await requestApproval(this.prisma, {
        ...first,
        context: { ...first.context, product_name },
        request: { method: GATE_RETRY_BY_REQUESTER, args: [dto] },
      });
    }
    if (ofWriter.length === 0) return;
    await this.adjustments.requestAdjustmentApprovals(ofWriter, {
      retry_by_requester: true,
      ...(product_names ? { product_names } : {}),
    });
  }

  /**
   * Read-only state of the importer's request for `dto` (`retry_by_requester`
   * request, same requester): never opens one. `free` when no flow governs
   * the adjustment.
   */
  private async approvalOf(
    dto: CreateAdjustmentDto,
    db: Db,
    storeId: number,
    governedStore = true,
  ): Promise<ApprovalState> {
    if (!governedStore) return { state: 'free' };
    const input = await this.gateInputOf(dto, db);
    if (!input) return { state: 'free' };
    const request = { method: GATE_RETRY_BY_REQUESTER, args: [dto] };
    const entityType = input.entity_type ?? 'product';
    const hash = gateRequestHash(
      input.operation,
      entityType,
      input.entity_id,
      RequestContextService.getUserId() ?? null,
      request,
    );
    const gate = (await db.workflow_approval_gates.findFirst({
      where: {
        store_id: this.gateStoreId(storeId),
        operation: input.operation,
        entity_type: entityType,
        entity_id: input.entity_id,
        request: { path: ['hash'], equals: hash },
      },
      orderBy: { revision: 'desc' },
    })) as GateRow | null;
    const state = gate ? gateStateOf(gate, input.amount) : 'missing';
    return !gate || state === 'missing' ? { state: 'missing' } : { state, decision: { status: state, gate }, gate };
  }

  /**
   * Whether ANY flow governs inventory adjustments in the context store. The
   * gate is per store, so a page asks it once and skips every per-row gate
   * read when nothing governs (no second-connection reads inside the page
   * transaction, §13.4 P2028).
   */
  private storeIsGoverned(): Promise<boolean> {
    return this.governs();
  }

  /** What one call of {@link revert} reads once, by its `tx`: it ends with it (u6-12). */
  private readonly undoing = new WeakMap<object, { governed?: Promise<boolean>; heads: Map<string, Promise<RunHead | null>> }>();

  /** {@link storeIsGoverned}, asked once for all the items of the same undo, like a page of the load. A failure is not remembered. */
  private governedIn(db: object): Promise<boolean> {
    const known = this.undoing.get(db);
    if (!known) return this.storeIsGoverned();
    known.governed ??= this.storeIsGoverned().catch((error: unknown) => {
      known.governed = undefined;
      throw error;
    });
    return known.governed;
  }

  /** Whether a flow governs an adjustment of `amount` units, of any amount without it. */
  private governs(amount?: number): Promise<boolean> {
    return operationIsGoverned(
      this.prisma as unknown as Parameters<typeof operationIsGoverned>[0],
      ADJUSTMENT_OPERATION,
      amount,
    );
  }

  /** The DTO of every row that would write, as the load builds it. */
  private async plannedDtos(
    stagingRows: ImportStagingRow[],
    scope: Pick<ImportValidateScope, 'movement' | 'decisions'>,
    db: Db,
    { loading = false }: { loading?: boolean } = {},
  ): Promise<CreateAdjustmentDto[]> {
    const storeId = Number(RequestContextService.getStoreId());
    const organizationId = Number(RequestContextService.getOrganizationId());
    const movement = stockMovement(scope.movement);
    if (!movement || !this.mayNeedApproval(movement)) return [];
    // Same order as the load (row number), and the stock a row sees is the
    // one the previous rows of the same (product, variant, location) left:
    // the DTO requested here is byte for byte the one {@link applyPage}
    // builds inside its transaction after writing those rows.
    const parsed = [...(movement === 'stock_count' ? await this.withDuplicates(db, storeId, stagingRows) : stagingRows)]
      .filter((r) => r.status !== 'excluded' && r.status !== 'error' && !this.leftOut(r, movement))
      .sort((a, b) => a.row_number - b.row_number)
      .map((row) => this.parse(row.data, movement).parsed)
      .filter((p): p is ParsedRow => !!p);
    const catalog = await this.loadCatalog(db, storeId, parsed.map((p) => p.sku), null);
    await this.withFileLocations(catalog, db, storeId, await this.runOfTable(db, storeId, stagingRows[0]?.table_id), { loading });
    await this.readOnHand(db, catalog);
    const dtos: CreateAdjustmentDto[] = [];
    const running = new Map<string, number>();
    for (const p of parsed) {
      const place = await this.resolvePlace(db, catalog, p, scope.decisions?.location);
      if ('issue' in place) continue;
      const { product, location } = place;
      const current = await this.runningStock(running, db, organizationId, product, location.id, catalog.on_hand);
      const plan = await this.planRow(db, catalog, { parsed: p, movement, product, location, current, emits: false });
      if ('dto' in plan) {
        running.set(stockKey(product, location.id), Number(plan.dto.quantity_after));
        dtos.push(plan.dto);
      }
    }
    return dtos;
  }

  /**
   * Preview card `approval` (§5.3.2 «Vista previa»), read-only: never opens
   * a request. `null` when no row of the table is governed (an initial load
   * over empty stock never is; a flow with `min_amount` only governs the rows
   * at or above it). The analyzer opens it as a blocking high-impact card;
   * «Excluir conteos y ajustes» leaves the table `excluded` and
   * {@link applyPage} writes nothing for it.
   */
  async approvalCard(
    stagingRows: ImportStagingRow[],
    scope: Pick<ImportValidateScope, 'movement' | 'decisions'>,
  ): Promise<InventoryApprovalCard | null> {
    const db = this.prisma.withoutScope() as unknown as Db;
    if (!(await this.storeIsGoverned())) return null;
    let governed = 0;
    for (const dto of await this.plannedDtos(stagingRows, scope, db)) {
      if (await this.gateInputOf(dto)) governed += 1;
    }
    return governed === 0 ? null : this.approvalCardOf(governed, 'Esta tienda exige');
  }

  protected approvalCardOf(governed: number, who: string): InventoryApprovalCard {
    const rowsLabel = governed === 1 ? '1 fila' : `${governed} filas`;
    return {
      kind: 'approval',
      impact: 'high',
      governed,
      message: `${who} aprobación para ajustes de inventario: ${rowsLabel}`,
      options: [
        {
          value: INVENTORY_APPROVAL_DECISION.request,
          label:
            governed === 1
              ? 'Solicitar aprobación para la fila'
              : `Solicitar aprobación para las ${governed} filas`,
        },
        { value: INVENTORY_APPROVAL_DECISION.exclude, label: 'Excluir conteos y ajustes' },
      ],
    };
  }

  /**
   * «Solicitar aprobación para las N filas»: called by the runner BEFORE it
   * opens the page transaction (and again by «Revisar aprobaciones» and the
   * reconciler, with the same rows: no duplicate requests, and a rejected
   * request is never reopened). Requests use `retry_by_requester`, so the
   * gate worker applies nothing; the load applies each adjustment once with
   * `options.approval`. Throws {@link ImportApprovalRequiredError} while any
   * request is pending; rejected rows fail at load time with «Aprobación
   * rechazada».
   *
   * Integration contract (u2-05 / u3-13): the request hash includes the
   * requester (`RequestContextService.getUserId()`, as `requestApproval`
   * does), so the load, «Revisar aprobaciones», the reconciler and the undo
   * must run with the user who created the run / the revert in the request
   * context. Another user would not find the approved request and would open
   * a new one. Likewise, if the stock of a row moves between the request and
   * the load, its DTO changes and the row fails «requiere aprobación»
   * (fail closed: nothing applies without its own approval).
   */
  async requestApprovals(
    stagingRows: ImportStagingRow[],
    scope: Pick<ImportValidateScope, 'movement' | 'decisions'>,
  ): Promise<InventoryApprovalCounts> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const storeId = Number(RequestContextService.getStoreId());
    const tables = [...new Set(stagingRows.map((row) => String(row.table_id)))];
    return this.requestGate(await this.plannedDtos(stagingRows, scope, db, { loading: true }), db, storeId, tables);
  }

  /**
   * «Excluir ajustes y seguir»: closes the requests nobody answered that the
   * table `tableId` opened, as «Cancelar solicitud» does, so their history
   * stays. Also the ones a change of stock left behind while it waited. One
   * that another import still waits for is not touched, and an approved one is
   * left as it is: only this person repeating the same adjustment could use it.
   *
   * Idempotent, by stretches: `next` goes in the next call, `null` = the end.
   * `limited`: only the requests this call takes for itself, a number of times.
   */
  async withdrawApprovals(
    tableId: string,
    after = 0,
    { limited = false }: { limited?: boolean } = {},
  ): Promise<{ closed: number; failed: number; next: number | null }> {
    const db = this.prisma.withoutScope() as unknown as Parameters<typeof withdrawGate>[0];
    const user_id = RequestContextService.getUserId();
    const organization_id = Number(RequestContextService.getOrganizationId());
    const out = { closed: 0, failed: 0, next: null as number | null };
    if (!user_id) return out;
    const found = await importRequestsToWithdraw(db, { organization_id }, { user_id, table_id: tableId, after });
    const engine = this.requests() ?? NO_REQUESTS;
    for (const gate of found) {
      if (gate.needed) continue;
      if (limited && !(await takeRequestToWithdraw(db, { organization_id }, gate.id))) continue;
      try {
        // Each request lives in the store of its location.
        const closed = await this.inStoreTenant(gate.store_id, () => withdrawGate(db, engine, gate, REQUEST_WITHDRAWN));
        if (closed) out.closed += 1;
        else if (limited) await countWithdrawTry(db, { organization_id }, gate.id);
      } catch (error) {
        if (limited) await countWithdrawTry(db, { organization_id }, gate.id);
        out.failed += 1;
        this.logger.warn(`Approval request ${gate.id} not closed: ${(error as Error)?.message ?? error}`);
      }
    }
    if (found.length === IMPORT_WITHDRAW_BATCH) out.next = found[found.length - 1].id;
    return out;
  }

  /** «Solicitar aprobación de la reversión» for items left `approval_required`. */
  async requestRevertApprovals(items: ImportRunItem[]): Promise<InventoryApprovalCounts> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const storeId = Number(RequestContextService.getStoreId());
    return this.askRevertApprovals(items.filter((item) => item.store_id === storeId), db);
  }

  /** The requests of items whose stock is of the store of the context. */
  protected async askRevertApprovals(items: ImportRunItem[], db: Db): Promise<InventoryApprovalCounts> {
    const governed = await this.storeIsGoverned();
    const plan = governed ? await this.itemsToUndo(items, db).then((undo) => this.revertApprovals(undo.items, db, undo.effects)) : [];
    return this.requestGate(plan.map((p) => p.dto), db, Number(RequestContextService.getStoreId()));
  }

  /** How those requests are going NOW, read-only (the undo preview). */
  async revertApprovalState(items: ImportRunItem[], db: Db): Promise<InventoryApprovalCounts> {
    const storeId = Number(RequestContextService.getStoreId());
    return this.readRevertApprovals(items.filter((item) => item.store_id === storeId), db);
  }

  /** The same of {@link askRevertApprovals}, read-only. */
  protected async readRevertApprovals(items: ImportRunItem[], db: Db): Promise<InventoryApprovalCounts> {
    const counts = { required: 0, approved: 0, rejected: 0, pending: 0 };
    if (!(await this.storeIsGoverned())) return counts;
    const rejections: NonNullable<InventoryApprovalCounts['rejections']> = [];
    const undo = await this.itemsToUndo(items, db);
    for (const { item_id, state, rejected_gate_id } of await this.revertApprovals(undo.items, db, undo.effects)) {
      if (state === 'free') continue;
      counts.required += 1;
      if (state !== 'missing') counts[state] += 1;
      if (rejected_gate_id !== null) rejections.push({ item_id, gate_id: rejected_gate_id });
    }
    return rejections.length > 0 ? { ...counts, rejections } : counts;
  }

  /**
   * Who said no, read from the requests: a result with thousands of
   * adjustments that wait reads nothing else when nobody rejected any.
   * `closed` = out of time: nothing is undone nor asked for any more, so what
   * was answered stands whatever happened to the stock afterwards. In time it
   * is so for the ones that something else keeps.
   */
  async revertRejections(items: ImportRunItem[], db: Db, closed: boolean): Promise<{ item_id: number; gate_id: number }[]> {
    const storeId = Number(RequestContextService.getStoreId());
    return this.readRevertRejections(items.filter((item) => item.store_id === storeId), db, closed);
  }

  /** The same for items whose stock is of the store of the context. */
  protected async readRevertRejections(
    items: ImportRunItem[],
    db: Db,
    closed: boolean,
  ): Promise<{ item_id: number; gate_id: number }[]> {
    const first = items[0];
    if (!first) return [];
    const store: ImportTenantScope = { store_id: first.store_id };
    // The last answer to each request of the undo of this import.
    const asked = await rows<{ id: number; status: string; product_id: number; variant_id: number | null; location_id: number | null; batch_id?: number | null }>(
      db,
      importScopedSql`
        SELECT DISTINCT ON (g."entity_id", g."request" ->> 'hash') g."id", g."status"::text AS status, g."entity_id" AS product_id,
          (g."request" #>> '{args,0,product_variant_id}')::int AS variant_id,
          (g."request" #>> '{args,0,location_id}')::int AS location_id,
          (g."request" #>> '{args,0,batch_id}')::int AS batch_id
        FROM "workflow_approval_gates" g
        WHERE ${tenantSql({ store_id: this.gateStoreId(first.store_id) }, 'g')}
          AND g."operation" = ${ADJUSTMENT_OPERATION} AND g."entity_type" = 'product'
          AND g."request" #>> '{args,0,reason_code}' = ${INVENTORY_IMPORT_REVERT_REASON_CODE}
          AND g."request" #>> '{args,0,description}' = ${revertDescription(await this.runNumber(db, first))}
        ORDER BY g."entity_id", g."request" ->> 'hash', g."revision" DESC`,
    );
    const products = [...new Set(asked.filter((g) => g.status === 'rejected').map((g) => toId(g.product_id)))];
    if (products.length === 0) return [];
    const placed = await rows<{ item_id: string; product_id: number; variant_id: number | null; location_id: number | null; batch_id?: number | null }>(
      db,
      importScopedSql`
        SELECT f."item_id"::text AS item_id, f."product_id", f."variant_id", f."location_id",
          (SELECT a."batch_id" FROM "inventory_adjustments" a WHERE a."id" = f."ref_id") AS batch_id
        FROM "import_run_effects" f
        WHERE f."run_id" = ${first.run_id} AND ${tenantSql(store, 'f')} AND f."kind" = 'inventory_adjustment'
          AND f."item_id" = ANY(${items.map((item) => item.id)}::bigint[]) AND f."product_id" = ANY(${products}::int[])`,
    );
    // Several batches share a warehouse: each request is of its own.
    const placeOf = (at: (typeof asked)[number] | (typeof placed)[number]): string => `${positionKey(at)}:${at.batch_id ?? ''}`;
    const answers = new Map<string, typeof asked>();
    for (const gate of asked) {
      const key = placeOf(gate);
      answers.set(key, [...(answers.get(key) ?? []), gate]);
    }
    const answered = (list: typeof placed) =>
      list.flatMap((at) => {
        const given = answers.get(placeOf(at)) ?? [];
        // One that nobody answered, or that was approved, is not a no.
        if (given.length === 0 || given.some((gate) => gate.status !== 'rejected')) return [];
        return [{ item_id: Number(at.item_id), gate_id: Math.max(...given.map((gate) => toId(gate.id))) }];
      });
    if (closed) return answered(placed);
    const ids = new Set(placed.map((p) => Number(p.item_id)));
    const undo = await this.itemsToUndo(items.filter((item) => ids.has(item.id)), db);
    const plan = await this.revertApprovals(undo.items, db, undo.effects);
    // What stays for another reason too (sold since) has no compensation to
    // compare with: what was answered stands, as when out of time.
    const compared = new Set(plan.map((p) => p.item_id));
    return [
      ...plan.flatMap(({ item_id, rejected_gate_id }) => (rejected_gate_id === null ? [] : [{ item_id, gate_id: rejected_gate_id }])),
      ...answered(placed.filter((at) => !compared.has(Number(at.item_id)))),
    ];
  }

  /**
   * Items nothing else keeps, as {@link laterActivity} sees them: what stays
   * for another reason is not undone, so it asks for nothing and moves no
   * stock. Both have to agree, or a request would never match.
   */
  private async itemsToUndo(items: ImportRunItem[], db: Db): Promise<{ items: ImportRunItem[]; effects: ImportRunEffect[] }> {
    const { probed, effects, signals } = await this.activityBesidesGate(items, { tx: db, now: new Date() });
    const stays = new Set(signals.map((signal) => signal.item_id));
    return { items: probed.filter((item) => !stays.has(item.id)), effects };
  }

  /** Runs, stock and requests of `items`, in three reads whatever their number. */
  private async revertReads(items: readonly ImportRunItem[], db: Db, effects: ReadonlyMap<number, ImportRunEffect[]>): Promise<RevertReads> {
    const store: ImportTenantScope = { store_id: items[0].store_id };
    const runs = new Map(
      (
        await rows<{ id: number; organization_id: number; number: number }>(
          db,
          importScopedSql`SELECT r."id", r."organization_id", r."number" FROM "import_runs" r
            WHERE r."id" = ANY(${[...new Set(items.map((item) => item.run_id))]}::int[]) AND ${tenantSql(store, 'r')}`,
        )
      ).map((r) => [toId(r.id), { organization_id: toId(r.organization_id), number: toNum(r.number) }]),
    );
    const at = items.flatMap((item) => {
      const effect = effects.get(item.id)?.find((e) => e.kind === 'inventory_adjustment');
      return effect && effect.product_id !== null && effect.location_id !== null ? [effect] : [];
    });
    const organizationId = runs.get(items[0].run_id)?.organization_id;
    if (at.length === 0 || organizationId === undefined) return { runs, stock: new Map(), gates: new Map() };
    const levels = await rows<StockRow & { product_id: number; variant_id: number | null; location_id: number }>(
      db,
      importScopedSql`
        SELECT s."id", s."product_id", s."product_variant_id" AS variant_id, s."location_id",
          s."quantity_on_hand", s."quantity_reserved", s."cost_per_unit"::text AS cost_per_unit
        FROM "stock_levels" s
        JOIN "inventory_locations" l ON l."id" = s."location_id"
        WHERE ${tenantSql({ organization_id: organizationId }, 'l')}
          AND s."product_id" = ANY(${[...new Set(at.map((e) => e.product_id as number))]}::int[])
          AND s."location_id" = ANY(${[...new Set(at.map((e) => e.location_id as number))]}::int[])`,
    );
    const gates = await rows<RevertGate>(
      db,
      importScopedSql`
        SELECT g."id", g."entity_id", g."status"::text AS status, g."amount"::text AS amount, g."consumed_at",
          g."requested_by_user_id", g."request" ->> 'hash' AS hash
        FROM "workflow_approval_gates" g
        WHERE ${tenantSql({ store_id: this.gateStoreId(items[0].store_id) }, 'g')}
          AND g."operation" = ${ADJUSTMENT_OPERATION} AND g."entity_type" = 'product'
          AND g."entity_id" = ANY(${[...new Set(at.map((e) => e.product_id as number))]}::int[])
        ORDER BY g."revision" DESC`,
    );
    const byProduct = new Map<number, RevertGate[]>();
    for (const gate of gates) {
      const id = toId(gate.entity_id);
      const list = byProduct.get(id);
      if (list) list.push(gate);
      else byProduct.set(id, [gate]);
    }
    return { runs, stock: new Map(levels.map((level) => [positionKey(level), stockRowOf(level)])), gates: byProduct };
  }

  /**
   * {@link approvalOf} of a compensation over what `revertReads` read. The
   * amount is the one of `adjustmentGateInput`: what moves from the stock of
   * now; without a stock record no request exists.
   */
  private async revertApprovalOf(
    dto: CreateAdjustmentDto,
    current: StockRow | null,
    gates: readonly RevertGate[],
    governs: (amount: number) => Promise<boolean>,
  ): Promise<Pick<RevertApproval, 'state' | 'rejected_gate_id'>> {
    const amount = current ? Math.abs(Number(dto.quantity_after) - current.quantity_on_hand) : 0;
    if (!current || !(await governs(amount))) return { state: 'free', rejected_gate_id: null };
    const request = { method: GATE_RETRY_BY_REQUESTER, args: [dto] };
    // The latest request of each person for this same compensation.
    const asked = new Map<number | null, RevertGate>();
    const hashes = new Map<number | null, string>();
    for (const gate of gates) {
      const who = gate.requested_by_user_id;
      if (asked.has(who)) continue;
      const hash = hashes.get(who) ?? gateRequestHash(ADJUSTMENT_OPERATION, 'product', dto.product_id, who, request);
      hashes.set(who, hash);
      if (gate.hash === hash) asked.set(who, gate);
    }
    const own = asked.get(RequestContextService.getUserId() ?? null);
    const state = own ? gateStateOf(own, amount) : 'missing';
    if (own && state === 'rejected') return { state, rejected_gate_id: toId(own.id) };
    if (state !== 'missing') return { state, rejected_gate_id: null };
    const states = [...asked.values()].map((gate) => ({ id: toId(gate.id), state: gateStateOf(gate, amount) }));
    const open = states.some((gate) => gate.state === 'pending' || gate.state === 'approved');
    const rejected = open ? [] : states.filter((gate) => gate.state === 'rejected').map(({ id }) => id);
    return { state, rejected_gate_id: rejected.length > 0 ? Math.max(...rejected) : null };
  }

  /**
   * The compensation of each item as the undo will write it, and its request.
   * The undo goes newest first, so the stock an item sees is the one the
   * later adjustments of the same (product, variant, location) left: the
   * request says `quantity_after`, and asked with today's stock it would stop
   * matching as soon as the first of them was undone. A rejected one is not
   * undone, so it moves nothing; behind one that still waits, the others wait
   * too (`waits`).
   */
  private async revertApprovals(
    items: readonly ImportRunItem[],
    db: Db,
    effects: readonly ImportRunEffect[],
    /** Fail closed (the probe): told of an item whose gate cannot be read, instead of throwing. */
    onError?: (item: ImportRunItem, error: Error) => void,
  ): Promise<RevertApproval[]> {
    const out: RevertApproval[] = [];
    if (items.length === 0) return out;
    const own = effectsByItem(effects);
    let reads: RevertReads;
    try {
      reads = await this.revertReads(items, db, own);
    } catch (error) {
      if (!onError) throw error;
      for (const item of items) onError(item, error as Error);
      return out;
    }
    const byAmount = new Map<number, Promise<boolean>>();
    const governs = (amount: number): Promise<boolean> => {
      const known = byAmount.get(amount) ?? this.governs(amount);
      byAmount.set(amount, known);
      return known;
    };
    const onHand = new Map<string, number>();
    const waiting = new Set<string>();
    for (const item of [...items].sort((a, b) => b.id - a.id)) {
      try {
        const comp = await this.compensationFor(item, db, own.get(item.id) ?? [], onHand, reads);
        if (!comp || !('dto' in comp)) continue;
        const { state, rejected_gate_id } = await this.revertApprovalOf(
          comp.dto, comp.current, reads.gates.get(comp.dto.product_id) ?? [], governs,
        );
        const settled = state === 'free' || state === 'approved';
        out.push({
          item_id: item.id,
          dto: comp.dto,
          state,
          rejected_gate_id,
          waits: !settled || waiting.has(comp.key),
        });
        if (state === 'rejected') continue;
        onHand.set(comp.key, Number(comp.dto.quantity_after));
        // What the units without batch of its warehouse will see.
        if (comp.place) onHand.set(comp.place.key, (onHand.get(comp.place.key) ?? comp.place.quantity) - comp.change);
        if (!settled) for (const key of [comp.key, comp.place?.key]) if (key) waiting.add(key);
      } catch (error) {
        if (!onError) throw error;
        onError(item, error as Error);
      }
    }
    return out;
  }

  /**
   * Opens the missing requests of the governed DTOs and reports their state.
   * Approved and rejected requests are not asked again: in a `defer`
   * operation `requestApproval` would open a NEW pending revision over a
   * rejected one (`approval-gate.ts:255-258`), so the rejection would never
   * reach the row. Pending wins over rejected: while any request is pending,
   * the run waits.
   */
  protected async requestGate(
    dtos: CreateAdjustmentDto[],
    db: Db,
    storeId: number,
    /** Import tables the rows are of: each open request keeps who needs it. */
    tables: readonly string[] = [],
  ): Promise<InventoryApprovalCounts> {
    const empty = { required: 0, approved: 0, rejected: 0, pending: 0 };
    if (dtos.length === 0 || !(await this.storeIsGoverned())) return empty;
    const governed: CreateAdjustmentDto[] = [];
    for (const dto of dtos) {
      if (await this.gateInputOf(dto)) governed.push(dto);
    }
    if (governed.length === 0) return empty;
    const before: ApprovalState[] = [];
    for (const dto of governed) before.push(await this.approvalOf(dto, db, storeId));
    const toRequest = governed.filter(
      (_, i) => before[i].state === 'missing' || before[i].state === 'pending',
    );
    if (toRequest.length > 0) {
      try {
        await this.openRequests(db, toRequest);
      } catch (error) {
        // The 409 of a pending request (inventory-adjustments.service.ts
        // :248-267) is read back below as the importer's typed error.
        if (
          !(error instanceof VendixHttpException) ||
          !APPROVAL_ERROR_CODES.has(error.errorCode)
        ) {
          throw error;
        }
      }
    }
    const counts = { ...empty, required: governed.length };
    let gateId: number | null = null;
    const open: GateRow[] = [];
    for (const dto of governed) {
      const state = await this.approvalOf(dto, db, storeId);
      if (state.state === 'approved') counts.approved += 1;
      else if (state.state === 'rejected') counts.rejected += 1;
      else {
        // `missing` right after asking = a request the gate did not open
        // (stock moved under it): it waits like a pending one.
        counts.pending += 1;
        if ('gate' in state) {
          gateId ??= state.gate.id;
          open.push(state.gate);
        }
      }
    }
    const organization_id = Number(RequestContextService.getOrganizationId());
    for (const table of tables) await markImportRequests(db, { organization_id }, open, table);
    if (counts.pending > 0) {
      throw new ImportApprovalRequiredError('pending', counts.required, counts.approved, gateId, counts.rejected);
    }
    return counts;
  }

  // ── Load (§5.3.2, §9.2) ────────────────────────────────────────────────────

  /**
   * «Crear esta bodega» (§5.3.2): writes, with the warehouses target, the ones
   * the rows of the page name and nobody has. Committed before the page, with
   * their own items, so the undo of Bodegas takes them. A row that is not
   * going to load leaves no warehouse behind, and one that is already there
   * (another page, a retry) is not written again.
   */
  async prepareReferences(
    stagingRows: ImportStagingRow[],
    ctx: ApplyCtx,
    decisions?: ImportValidateScope['decisions'],
  ): Promise<PreparedRunItem[]> {
    const target = createsLocations(decisions) ? this.warehouses() : null;
    if (!target || !importCanLoad('locations', 'create', ctx.snapshot.permissions)) return [];
    const { store_id, run_id } = ctx.snapshot;
    const options = (ctx as Partial<ImportApplyPageCtx>).options;
    const movement = stockMovement(options?.movement);
    if (!movement) return [];
    const parsed = stagingRows.flatMap((row) => {
      if (row.status === 'excluded' || row.status === 'error' || this.leftOut(row, movement)) return [];
      const values = this.parse(row.data, movement).parsed;
      return values?.location ? [{ row, sku: values.sku, location: values.location }] : [];
    });
    if (parsed.length === 0) return [];
    const catalog = await this.loadCatalog(ctx.tx, store_id, parsed.map(({ sku }) => sku), run_id);
    await this.withFileLocations(catalog, ctx.tx, store_id, run_id, { loading: true });
    const loads = parsed.filter(({ sku }) => {
      const product = catalog.products.get(sku);
      return !!product && !('error' in product) && (movement !== 'initial_stock' || product.by_run);
    });
    const names = this.unknownLocations(catalog, loads.map(({ location }) => location));
    if (names.length === 0) return [];
    const taken = new Set(
      (await ctx.tx.inventory_locations.findMany({ where: { store_id }, select: { code: true } })).map(({ code }) => textKey(code) as string),
    );
    const items: PreparedRunItem[] = [];
    for (const name of names) {
      const used = loads.filter(({ location }) => looseKey(location) === looseKey(name)).map(({ row }) => row);
      // The one an undo turned off comes back as it was.
      const code = namedLocation(catalog.file?.undone ?? [], name)?.code ?? freeLocationCode(name, taken);
      const [result] = await target.applyPage(
        [{ ...used[0], existing_id: null, action: 'create', status: 'valid', issues: [], data: { name, code } }],
        ctx,
      );
      if (result?.status !== 'created' || !result.entity_id) {
        // Its rows say on the page that the warehouse does not exist.
        this.logger.warn(`inventory import: warehouse not created (${result?.error?.code ?? result?.status})`);
        continue;
      }
      taken.add(textKey(code) as string);
      const id = result.entity_id;
      const after = ((await target.captureAfter([id], [], ctx))[id] ?? {}) as Record<string, unknown>;
      items.push({
        entity: target.key,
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

  async applyPage(
    stagingRows: ImportStagingRow[],
    ctx: ApplyCtx & { options?: { movement?: MovementKind | null; granted?: readonly string[] | 'all' } },
  ): Promise<InventoryApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    const storeId = snapshot.store_id;
    const organizationId = snapshot.organization_id;
    const store: ImportTenantScope = { store_id: storeId };
    const run = (
      await rows<{ id: number }>(
        tx,
        importScopedSql`SELECT r."id" FROM "import_runs" r
          WHERE r."public_id" = ${ctx.run_public_id}::uuid AND ${tenantSql(store, 'r')}`,
      )
    )[0];
    if (!run) throw new Error(`Import run ${ctx.run_public_id} is not of store ${storeId}`);
    const tableIds = [...new Set(stagingRows.map((r) => String(r.table_id)))];
    const decisions = await rows<StoredDecision>(
      tx,
      importScopedSql`
        SELECT d."kind", d."chosen", d."table_id"::text AS table_id,
          CASE WHEN d."kind" IN (${SUBLEDGERS_KIND}, 'location') THEN d."suggested" END AS suggested
        FROM "import_decisions" d
        WHERE d."run_id" = ${toId(run.id)} AND ${tenantSql(store, 'd')}
          AND d."status" = 'resolved'
          AND (d."table_id" IS NULL OR d."table_id"::text = ANY(${tableIds}::text[]))`,
    );
    const decided = decisionReader(decisions);
    // Fail closed: a missing or foreign movement never becomes a count (that
    // REPLACES the stock) nor an adjustment (that ADDS to it).
    const tableMovement = new Map<string, MovementKind | null>();
    /** Tables of another target whose column brings the stock. */
    const derivedTables = new Set<string>();
    for (const tableId of tableIds) {
      const found = await rows<{ movement: string | null; target_key: string | null }>(
        tx,
        importScopedSql`SELECT t."movement", t."target_key" FROM "import_tables" t
          WHERE t."id"::text = ${tableId} AND t."run_id" = ${toId(run.id)} AND ${tenantSql(store, 't')}`,
      );
      // Rows a table of another target derived (its «Cantidad», `stockRows`):
      // the movement is the one of that column, handed over by the runner.
      const target = found[0]?.target_key ?? this.key;
      if (target !== this.key) derivedTables.add(tableId);
      tableMovement.set(
        tableId,
        stockMovement(target === this.key ? found[0]?.movement : ctx.options?.movement),
      );
    }

    const parsedRows = stagingRows.map((row) => {
      const movement = tableMovement.get(String(row.table_id)) ?? null;
      return movement
        ? { row, ...this.parse(row.data, movement) }
        : { row, parsed: undefined, issues: [] as ImportRowIssue[] };
    });
    const catalog = await this.loadCatalog(
      tx,
      storeId,
      stagingRows.flatMap((row) => text(row.data.sku) ?? []),
      toId(run.id),
    );
    await this.withFileLocations(catalog, tx, storeId, toId(run.id), { loading: true });
    const mark = importSourceModule(ctx.run_public_id);
    const results: InventoryApplyRowResult[] = [];
    const seen = await this.seenInLoad(tx, { id: toId(run.id), store_id: storeId }, catalog);
    const batched = [...tableMovement.values()].includes('initial_stock') ? await this.inBatches(tx, storeId, toId(run.id)) : null;
    const governedStore = await this.storeIsGoverned();
    let savepoints = 0;
    const writer = rememberFixedReads(tx);
    const stockStore = this.stockStoreId(storeId);
    const included = subledgersAnswer(decisions, stockStore, storeId);
    const included_yes = isSubledgersYes(included);
    /** What the card had in sight of that balance. */
    const reviewed = included === null ? null : subledgersSeenOf(stockCardOf(decisions)?.suggested, stockStore);
    /** Read once for the page: unread, it would be asked again for each row of its transaction. */
    let posts: boolean | undefined;
    /** Why the answer does not hold for the balance there is now. Read once for the page. */
    let objection: Promise<string | null> | undefined;
    const readAnswer = async (): Promise<string | null> => {
      // «No» to a balance that did bring it is about that stock: it posts.
      if (included !== null && !included_yes && (!reviewed || reviewed.left.gt(0))) return null;
      const now = await this.balanceNow(tx, { store_id: storeId, organization_id: organizationId }, toId(run.id), reviewed?.stores ?? [stockStore]);
      // Neither the balance of this import nor another one: without an entry it would be in no books (PERLA-ASIENTOS 4).
      if (included_yes && !now) {
        if (reviewed && reviewed.subject !== subledgersSubject([], true)) return OPENING_GONE_MESSAGE;
        return (await this.opening()?.loadedWithoutEntry(tx, { store_id: storeId, organization_id: organizationId }, toId(run.id))) ? OPENING_RECORDED_MESSAGE : OPENING_NOT_POSTED_MESSAGE;
      }
      if (!reviewed) return included === null ? now && OPENING_UNANSWERED_MESSAGE : null;
      // «No» was the only answer, because it brought nothing.
      if (!included_yes) return now && newlyBrought(reviewed, now) ? OPENING_BRINGS_MESSAGE : null;
      if (!now) return null;
      if (reviewed.subject !== null && countsOnRun(reviewed.subject)) {
        if (now.subject !== reviewed.subject) return OPENING_CHANGED_MESSAGE;
        if (!countsOnBoth(reviewed.subject)) return null;
        // The one that was already there is compared by itself: another import may have used part of it.
        if (!now.live || !reviewed.live) return OPENING_CHANGED_MESSAGE;
        return now.live.eq(reviewed.live) ? null : openingLeftMessage(reviewed.live, now.live);
      }
      if (now.subject !== reviewed.subject || !now.left) return OPENING_CHANGED_MESSAGE;
      return now.left.gt(0) && now.left.eq(reviewed.left) ? null : openingLeftMessage(reviewed.left, now.left);
    };
    const unanswered = (): Promise<string | null> => (objection ??= readAnswer());
    let may_see: Promise<boolean> | undefined;
    const maySeeBooks = (): Promise<boolean> =>
      (may_see ??= Promise.resolve(this.opening()?.readsBooks({ store_id: storeId, organization_id: organizationId }, ctx.options?.granted ?? [], reviewed?.stores ?? [stockStore]) ?? false));
    // Whoever loads against the same balance takes turns: the turn goes before any row, or two pages could wait for each other.
    const waits = parsedRows.some(({ row, parsed }) =>
      parsed && row.status !== 'excluded' && row.status !== 'error' && tableMovement.get(String(row.table_id)) === 'initial_stock' && !this.leftOut(row, 'initial_stock'));
    if (waits) await unanswered();

    for (const { row, parsed, issues } of parsedRows) {
      const rowId = BigInt(row.id);
      const tableId = String(row.table_id);
      const movement = tableMovement.get(tableId) ?? null;
      // «Excluir conteos y ajustes» (card `approval`) → 0 adjustments. The
      // initial stock of the products the same table creates is not one: it
      // needs no approval, and the preview counts it.
      const excludedByApproval =
        decided(INVENTORY_APPROVAL_DECISION.kind, tableId) === INVENTORY_APPROVAL_DECISION.exclude &&
        !(movement === 'initial_stock' && derivedTables.has(tableId));
      if (row.status === 'excluded' || this.leftOut(row, movement) || excludedByApproval) {
        results.push({ row_id: rowId, status: 'skipped' });
        continue;
      }
      const fail = (code: string, message: string, field?: string): void => {
        results.push({
          row_id: rowId,
          status: 'error',
          error: { code, message, ...(field ? { field } : {}) },
        });
      };
      if (!movement) {
        fail('invalid_movement', MOVEMENT_INVALID_MESSAGE);
        continue;
      }
      if (row.status === 'error') {
        // The preview already rejected it (e.g. a repeated SKU): never write.
        const first = (row.issues ?? []).find((i) => i.severity === 'error');
        fail(first?.code ?? 'invalid', first?.message ?? 'Fila inválida', first?.field);
        continue;
      }
      const product = catalog.products.get(text(row.data.sku) ?? '');
      if (movement === 'initial_stock' && product && !product.by_run && !isAmbiguous(product)) {
        // It was there when its turn came: nobody touches its stock (§18.4.2).
        results.push({
          row_id: rowId,
          status: 'skipped',
          existing: { matched_by: 'sku', existing_id: product.product_id, issue: this.existingIssue },
        });
        continue;
      }
      if (movement === 'initial_stock' && batched?.has(textKey(row.data.sku) ?? '')) {
        results.push({ row_id: rowId, status: 'skipped' });
        continue;
      }
      if (!parsed) {
        const first = issues.find((i) => i.severity === 'error');
        fail(first?.code ?? 'invalid', first?.message ?? 'Fila inválida', first?.field);
        continue;
      }
      const place = await this.resolvePlace(tx, catalog, parsed, decided('location', tableId));
      if ('issue' in place) {
        fail(place.issue.code, place.issue.message, place.issue.field);
        continue;
      }
      const { product: at, location: loc } = place;
      // The rows another table derives go already in the unit of their product.
      if (!derivedTables.has(tableId) && (stockedCells(row.data)?.unit ?? null) !== (at.stock_unit?.code ?? null)) {
        fail('stock_unit_changed', STOCK_UNIT_CHANGED_MESSAGE, 'quantity');
        continue;
      }
      if (movement !== 'stock_adjustment') {
        // Same rule as the preview: a count or an initial load sets the
        // quantity, so a repeated (product, location) in the page is an error.
        const key = `${tableId}:${this.repeatKey(at, loc.id, parsed)}`;
        const first = seen.get(key);
        if (first !== undefined) {
          const repeated = this.repeatIssue(first, parsed);
          fail(repeated.code, repeated.message, repeated.field);
          continue;
        }
        seen.set(key, row.row_number);
      }
      // A sale of this moment waits: the quantity the row leaves is counted from the one read here.
      await lockStockLevel(tx, { product_id: at.product_id, product_variant_id: at.variant_id, location_id: loc.id });
      const stock = await this.stockOf(tx, organizationId, at.product_id, at.variant_id, loc.id);
      // D17 is about the opening balances («¿Tus saldos ya incluyen
      // inventario y cartera?»): it only silences the initial stock of the
      // table; a count or a damage of the same run keeps its 5295 entry.
      const emits =
        movement !== 'initial_stock' || !included_yes;
      const plan = await this.planRow(tx, catalog, {
        parsed, movement, product: at, location: loc, current: stock?.quantity_on_hand ?? 0, emits,
      });
      if ('error' in plan) {
        fail(plan.code, plan.error, 'quantity');
        continue;
      }
      if ('skip' in plan) {
        results.push({ row_id: rowId, status: 'skipped' });
        continue;
      }
      // Asked of what is written: an initial stock that loads as a count says
      // nothing about the balance, and «Revisar» does not ask about it.
      const question = plan.movement === 'initial_stock' ? await unanswered() : null;
      // Without a value it changes no books, and «Revisar» did not ask about it either.
      if (question && (await this.costsSomething(tx, organizationId, storeId, at, loc.id, parsed.unit_cost))) {
        fail(
          // The balance failed with it: the same error as the portfolio, and correcting it reads this sheet again.
          question === OPENING_NOT_POSTED_MESSAGE && !derivedTables.has(tableId) ? 'IMPORT_ROW_INVALID' : INVENTORY_OPENING_UNANSWERED,
          this.openingRefusal(question, derivedTables.has(tableId), await maySeeBooks()),
        );
        continue;
      }
      // SP21: the gate is resolved BEFORE writing and never thrown inside the
      // transaction: a governed row needs its approved request.
      const approval = await this.approvalOf(plan.dto, tx, storeId, governedStore);
      if (approval.state === 'rejected') {
        fail('IMPORT_APPROVAL_REJECTED', 'Aprobación rechazada');
        continue;
      }
      if (approval.state === 'pending' || approval.state === 'missing') {
        fail('IMPORT_APPROVAL_REQUIRED', 'Esta fila requiere aprobación de ajustes de inventario');
        continue;
      }
      const decision: GateDecision =
        approval.state === 'approved' ? approval.decision : { status: 'free' };
      // What `plan` writes as a count is not the opening balance either.
      const emit = emits || plan.movement !== 'initial_stock';

      // Own name per row, prefixed with this writer (the batches use it too): never shadows a
      // savepoint the runner opened around the page.
      savepoints += 1;
      const savepoint = `import_inventory_adjustments_row_${savepoints}`;
      const watched = watchDbFailure(writer);
      await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
      try {
        const ready = await this.prepareWrite(watched.db, { store_id: storeId, organization_id: organizationId, parsed, product: at, plan });
        const written = await this.writeRow(watched.db, {
          organizationId,
          storeId,
          product: at,
          locationId: loc.id,
          plan: ready,
          decision,
          mark,
          emit,
          posts: (posts ??= await this.postsStock(stockStore)),
        });
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
        const warnings = [...(plan.warning ? [plan.warning] : []), ...(parsed.has_batch ? [BATCH_WARNING] : [])];
        results.push({
          row_id: rowId,
          status: 'created',
          entity_id: this.recordId(ready, written.adjustment_id),
          effects: written.effects,
          movement: plan.movement,
          adjustment_type: written.adjustment_type,
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      } catch (error) {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        // Out of time or busy is not a refusal of the row, whoever wrapped it:
        // the runner tries it again.
        const failure = watched.failure();
        if (isStockWorthRetrying(failure)) throw failure;
        if (isWriteLost(error)) throw new ImportStockWriteLostError((error as Error).message);
        if (!(error instanceof HttpException)) throw error;
        this.logger.warn(`[ImportStock] run=${ctx.run_public_id} row=${row.id} refused: ${error.message}`);
        if (error instanceof StockRowRefused) fail(error.code, error.message);
        else fail('write_failed', refusalMessage(error));
      }
    }
    return results;
  }

  /** Layers `(id, quantity_remaining, unit_cost)` of one (product, variant, location). */
  private async layersOf(
    db: Pick<Db, '$queryRaw'>,
    organizationId: number,
    productId: number,
    variantId: number | null,
    locationId: number,
  ): Promise<LayerRow[]> {
    const found = await rows<LayerRow>(
      db,
      importScopedSql`
        SELECT c."id", c."quantity_remaining", c."unit_cost"::text AS unit_cost
        FROM "inventory_cost_layers" c
        WHERE ${tenantSql({ organization_id: organizationId }, 'c')}
          AND c."product_id" = ${productId}
          AND c."product_variant_id" IS NOT DISTINCT FROM ${variantId}::int
          AND c."location_id" = ${locationId}
        ORDER BY c."id"`,
    );
    return found.map((l) => ({
      id: toId(l.id),
      quantity_remaining: toNum(l.quantity_remaining),
      unit_cost: l.unit_cost,
    }));
  }

  /** The cost columns `calculateCostOnReceipt` rewrites (§4.6 rule 5, H6). */
  protected async costColumns(
    db: Pick<Db, '$queryRaw'>,
    scope: { organizationId: number; storeId: number },
    productId: number,
    variantId: number | null,
    locationId: number,
  ): Promise<{ ref_table: string; ref_id: number; value: string | null }[]> {
    const out: { ref_table: string; ref_id: number; value: string | null }[] = [];
    const stock = await this.stockOf(db, scope.organizationId, productId, variantId, locationId);
    if (stock) out.push({ ref_table: 'stock_levels', ref_id: stock.id, value: stock.cost_per_unit });
    if (variantId) {
      const found = await rows<{ value: string | null }>(
        db,
        importScopedSql`SELECT v."cost_price"::text AS value FROM "product_variants" v
          JOIN "products" p ON p."id" = v."product_id"
          WHERE v."id" = ${variantId} AND ${tenantSql({ store_id: scope.storeId }, 'p')}`,
      );
      if (found[0]) out.push({ ref_table: 'product_variants', ref_id: variantId, value: found[0].value });
    }
    const product = await rows<{ value: string | null }>(
      db,
      importScopedSql`SELECT p."cost_price"::text AS value FROM "products" p
        WHERE p."id" = ${productId} AND ${tenantSql({ store_id: scope.storeId }, 'p')}`,
    );
    if (product[0]) out.push({ ref_table: 'products', ref_id: productId, value: product[0].value });
    return out;
  }

  /** A count over a product that never had stock at the warehouse: the writer asks for its row, at 0. */
  private async ensureStockLevel(
    tx: Db,
    { organizationId, storeId }: { organizationId: number; storeId: number },
    product: ProductRef,
    locationId: number,
  ): Promise<void> {
    await importScopedExecuteRaw(
      tx,
      importScopedSql`INSERT INTO "stock_levels" ("product_id", "product_variant_id", "location_id")
        SELECT p."id", ${product.variant_id}::int, l."id" FROM "products" p
        JOIN "inventory_locations" l ON l."id" = ${locationId} AND ${tenantSql({ organization_id: organizationId }, 'l')}
        WHERE p."id" = ${product.product_id} AND ${tenantSql({ store_id: storeId }, 'p')} AND NOT EXISTS (
          SELECT 1 FROM "stock_levels" s WHERE s."product_id" = p."id" AND s."location_id" = l."id"
            AND s."product_variant_id" IS NOT DISTINCT FROM ${product.variant_id}::int)
        ON CONFLICT DO NOTHING`,
    );
  }

  /**
   * Writes one row with the shared writer and captures its effects in the
   * same transaction (§9.2): layers and cost columns read before and after,
   * movements with the run's mark above the watermark read before.
   */
  private async writeRow(
    tx: Db,
    input: {
      organizationId: number;
      storeId: number;
      product: ProductRef;
      locationId: number;
      plan: WritePlan;
      decision: GateDecision;
      mark: string;
      emit: boolean;
      /** The books of the store take its stock ({@link postsStock}). */
      posts: boolean;
    },
  ): Promise<{
    adjustment_id: number;
    adjustment_type: AdjustmentType;
    effects: InventoryApplyRowEffect[];
    result: AdjustmentTransactionResult;
  }> {
    const { organizationId, storeId, product, locationId, plan } = input;
    const org: ImportTenantScope = { organization_id: organizationId };
    const scope = {
      organizationId,
      storeId: await this.productStoreId(tx, organizationId, product.product_id, storeId),
    };
    if (plan.movement === 'stock_count') await this.ensureStockLevel(tx, scope, product, locationId);
    const layersBefore = await this.layersOf(tx, organizationId, product.product_id, product.variant_id, locationId);
    const costBefore = await this.costColumns(tx, scope, product.product_id, product.variant_id, locationId);
    const watermark = toId(
      (
        await rows<{ id: number | null }>(
          tx,
          importScopedSql`SELECT COALESCE(MAX(m."id"), 0) AS id FROM "inventory_movements" m
            WHERE ${tenantSql(org, 'm')} AND m."product_id" = ${product.product_id}`,
        )
      )[0]?.id ?? 0,
    );

    // One batch per row, not per page: the effects below read what it wrote, and a refused row takes only its own.
    const result = await runStockBatch(tx, () =>
      this.adjustments.createAdjustmentInTransaction(tx, plan.dto, {
        approval: input.decision,
        source_module: input.mark,
        ...(plan.beside_batches ? { beside_batches: true } : {}),
      }),
    );
    const adjustmentId = toId(result.adjustment.id);
    const quantityChange = result.quantity_change;
    const base = {
      product_id: product.product_id,
      variant_id: product.variant_id,
      location_id: locationId,
    };
    const effects: InventoryApplyRowEffect[] = [
      {
        ...base,
        kind: 'inventory_adjustment',
        ref_table: 'inventory_adjustments',
        ref_id: adjustmentId,
        qty: String(quantityChange),
      },
    ];

    const movements = await rows<{ id: number; quantity: number; from_location_id: number | null }>(
      tx,
      importScopedSql`
        SELECT m."id", m."quantity", m."from_location_id" FROM "inventory_movements" m
        WHERE ${tenantSql(org, 'm')}
          AND m."product_id" = ${product.product_id}
          AND m."product_variant_id" IS NOT DISTINCT FROM ${product.variant_id}::int
          AND (m."from_location_id" = ${locationId} OR m."to_location_id" = ${locationId})
          AND m."source_module" = ${input.mark}
          AND m."id" > ${watermark}
        ORDER BY m."id"`,
    );
    for (const m of movements) {
      const signed = m.from_location_id === null ? toNum(m.quantity) : -toNum(m.quantity);
      effects.push({
        ...base,
        kind: 'inventory_movement',
        ref_table: 'inventory_movements',
        ref_id: toId(m.id),
        qty: String(signed),
      });
    }

    const layersAfter = await this.layersOf(tx, organizationId, product.product_id, product.variant_id, locationId);
    const before = new Map(layersBefore.map((l) => [l.id, l]));
    for (const layer of layersAfter) {
      const prior = before.get(layer.id);
      if (!prior) {
        if (layer.quantity_remaining <= 0) continue;
        effects.push({
          ...base,
          kind: 'cost_layer',
          ref_table: 'inventory_cost_layers',
          ref_id: layer.id,
          qty: String(layer.quantity_remaining),
          amount: new Prisma.Decimal(layer.unit_cost).mul(layer.quantity_remaining).toString(),
        });
        continue;
      }
      const consumed = prior.quantity_remaining - layer.quantity_remaining;
      if (consumed > 0) {
        effects.push({
          ...base,
          kind: 'cost_layer_consumed',
          ref_table: 'inventory_cost_layers',
          ref_id: layer.id,
          qty: String(consumed),
          amount: new Prisma.Decimal(layer.unit_cost).mul(consumed).toString(),
        });
      }
    }
    // A layer gone during the write (never happens with today's writer) would
    // make the undo unreachable: fail the row instead of losing the trace.
    for (const prior of layersBefore) {
      if (!layersAfter.some((l) => l.id === prior.id)) {
        throw new Error(`cost layer ${prior.id} disappeared while writing the adjustment`);
      }
    }

    const costAfter = await this.costColumns(tx, scope, product.product_id, product.variant_id, locationId);
    for (const after of costAfter) {
      const prior = costBefore.find(
        (c) => c.ref_table === after.ref_table && c.ref_id === after.ref_id,
      );
      const valueBefore = prior ? prior.value : null;
      if (sameDecimal(valueBefore, after.value)) continue;
      effects.push({
        ...base,
        kind: 'cost_price_change',
        ref_table: after.ref_table,
        ref_id: after.ref_id,
        value_before: valueBefore ?? undefined,
        value_after: after.value ?? undefined,
      });
    }

    const costAmount = new Prisma.Decimal(result.cost_amount ?? 0);
    effects.push({
      ...base,
      kind: 'accounting_entry',
      ref_table: 'inventory_adjustments',
      ref_id: adjustmentId,
      qty: String(quantityChange),
      amount: costAmount.toFixed(),
      ref_status: !input.emit
        ? 'skipped_by_decision'
        : input.posts && !costAmount.isZero()
          ? 'emit_pending'
          : 'none',
    });

    return {
      adjustment_id: adjustmentId,
      adjustment_type: result.adjustment_type as AdjustmentType,
      effects,
      result,
    };
  }

  /**
   * After the page commits (and again when a run resumes, §13.4): emits the
   * `inventory.adjusted` event of every `emit_pending` effect of the run and
   * marks it `pending`. The event is rebuilt from the effect (amount and
   * quantity, as at load time) and the adjustment row (type, location →
   * store), read with the organization explicit. Idempotent: an effect is
   * emitted while it is `emit_pending`; a crash between emit and mark emits
   * it again and the auto-entry idempotency by `source_type` + `source_id`
   * (`auto-entry.service.ts:1448-1462`) keeps a single entry.
   *
   * One at a time, waiting for each entry: the engine numbers entries with
   * «last + 1», so a page emitted at once collides on its unique number.
   *
   * Each adjustment is looked up by its id (`OFFSET 0`, `+ 0`): in a store the
   * statistics do not know yet, the planner expects one adjustment and pairs
   * every one of the organization with every effect of the run, on each page.
   */
  async afterCommit(
    runPublicId: string,
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id'>,
  ): Promise<{ emitted: number }> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const store: ImportTenantScope = { store_id: snapshot.store_id };
    const pending = await rows<{
      id: string;
      ref_id: number;
      qty: string | null;
      amount: string | null;
      adjustment_type: string;
      quantity_change: number;
      location_store_id: number | null;
    }>(
      db,
      importScopedSql`
        SELECT f."id"::text AS id, f."ref_id", f."qty"::text AS qty, f."amount"::text AS amount,
          a."adjustment_type"::text AS adjustment_type, a."quantity_change",
          l."store_id" AS location_store_id
        FROM "import_run_effects" f
        JOIN "import_runs" r ON r."id" = f."run_id" AND r."store_id" = f."store_id"
        CROSS JOIN LATERAL (
          SELECT x."adjustment_type", x."quantity_change", x."location_id"
          FROM "inventory_adjustments" x
          WHERE x."id" = f."ref_id" AND x."organization_id" + 0 = ${snapshot.organization_id}
          OFFSET 0
        ) a
        JOIN "inventory_locations" l ON l."id" = a."location_id"
        WHERE ${tenantSql(store, 'f')} AND r."public_id" = ${runPublicId}::uuid
          AND f."kind" = 'accounting_entry' AND f."ref_status" = 'emit_pending'
        ORDER BY f."id"`,
    );
    let emitted = 0;
    for (const effect of pending) {
      await this.inStoreTenant(effect.location_store_id, () =>
        this.adjustments.emitInventoryAdjustedAndWait(
          this.rebuildAdjustedEvent(effect),
          snapshot.organization_id,
          snapshot.user_id ?? null,
        ),
      );
      emitted += 1;
      await importScopedExecuteRaw(
        db,
        importScopedSql`UPDATE "import_run_effects" SET "ref_status" = 'pending'
          WHERE "id" = ${BigInt(effect.id)} AND ${tenantSql(store)} AND "ref_status" = 'emit_pending'`,
      );
    }
    return { emitted };
  }

  /** The event payload of an `emit_pending` effect (same as at load time). */
  rebuildAdjustedEvent(effect: {
    ref_id: number;
    qty: string | null;
    amount: string | null;
    adjustment_type: string;
    quantity_change: number;
    location_store_id: number | null;
  }): AdjustmentTransactionResult {
    return {
      adjustment: {
        id: toId(effect.ref_id),
        inventory_locations: { store_id: effect.location_store_id },
      } as unknown as AdjustmentTransactionResult['adjustment'],
      adjustment_type: effect.adjustment_type,
      quantity_change:
        effect.qty !== null ? Number(effect.qty) : toNum(effect.quantity_change),
      cost_amount: Number(effect.amount ?? 0),
    };
  }

  /** Stock rows store nothing on products: no snapshot of business fields. */
  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  async captureAfter(): Promise<Record<number, object>> {
    return {};
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  /** Number and organization of the run of `item`: they never change, so an undo reads them once. */
  private headOf(db: Pick<Db, '$queryRaw'>, item: ImportRunItem): Promise<RunHead | null> {
    const read = async (): Promise<RunHead | null> => {
      const found = await rows<{ number: number; organization_id: number }>(
        db,
        importScopedSql`SELECT r."number", r."organization_id" FROM "import_runs" r
        WHERE r."id" = ${item.run_id} AND ${tenantSql({ store_id: item.store_id }, 'r')}`,
      );
      return found[0] ? { number: toNum(found[0].number), organization_id: toId(found[0].organization_id) } : null;
    };
    const heads = this.undoing.get(db)?.heads;
    if (!heads) return read();
    const key = `${item.store_id}:${item.run_id}`;
    const known = heads.get(key) ?? read();
    heads.set(key, known);
    return known;
  }

  /** Run number («Importación #N») of an item, store explicit. */
  private async runNumber(db: Pick<Db, '$queryRaw'>, item: ImportRunItem): Promise<number> {
    return (await this.headOf(db, item))?.number ?? 0;
  }

  private async effectsOf(db: Pick<Db, '$queryRaw'>, item: ImportRunItem): Promise<ImportRunEffect[]> {
    const found = await rows<Record<string, unknown>>(
      db,
      importScopedSql`
        SELECT f."id"::text AS id, f."run_id", f."item_id"::text AS item_id, f."kind", f."ref_table",
          f."ref_id", f."product_id", f."variant_id", f."location_id",
          f."qty"::text AS qty, f."amount"::text AS amount,
          f."value_before"::text AS value_before, f."value_after"::text AS value_after,
          f."ref_status", f."compensated_by_ref_id"
        FROM "import_run_effects" f
        WHERE f."run_id" = ${item.run_id} AND f."item_id" = ${BigInt(item.id)}
          AND ${tenantSql({ store_id: item.store_id }, 'f')}
        ORDER BY f."id"`,
    );
    const id = (v: unknown) => (v === null || v === undefined ? null : toId(v));
    return found.map((r) => ({
      id: toId(r.id),
      run_id: toId(r.run_id),
      item_id: toId(r.item_id),
      kind: r.kind as EffectKind,
      ref_table: String(r.ref_table),
      ref_id: id(r.ref_id),
      product_id: id(r.product_id),
      variant_id: id(r.variant_id),
      location_id: id(r.location_id),
      qty: (r.qty as string | null) ?? null,
      amount: (r.amount as string | null) ?? null,
      value_before: (r.value_before as string | null) ?? null,
      value_after: (r.value_after as string | null) ?? null,
      ref_status: (r.ref_status as EffectRefStatus | null) ?? null,
      compensated_by_ref_id: id(r.compensated_by_ref_id),
    }));
  }

  /**
   * The compensating adjustment of an item (§9.4 step 3): a
   * `manual_correction` back to `current − quantity_change`, with
   * `reason_code = 'import_revert'`. `null` when the item has no live stock
   * effect (already compensated or never written).
   */
  protected async compensationFor(
    item: ImportRunItem,
    db: Db,
    effects?: ImportRunEffect[],
    /** Stock that later items of the same undo leave, by `key` ({@link revertApprovals}). */
    onHand?: ReadonlyMap<string, number>,
    /** What was already read for all of them. */
    reads?: RevertReads,
  ): Promise<
    | {
        key: string;
        dto: CreateAdjustmentDto;
        adjustment: ImportRunEffect;
        current: StockRow | null;
        change: number;
        /** Only a batch: the warehouse its units leave too, and what it has now. */
        place?: { key: string; quantity: number };
      }
    | { blocked: RevertBlockReason; incomplete?: true }
    | null
  > {
    const own = effects ?? (await this.effectsOf(db, item));
    const adjustment = own.find((e) => e.kind === 'inventory_adjustment');
    if (!adjustment || adjustment.compensated_by_ref_id !== null) return null;
    // Fail closed: an adjustment effect without its product or location
    // (runner did not persist them) cannot be compensated, and closing it
    // as «not found» would leave the stock of the load in place.
    if (adjustment.ref_id === null || adjustment.product_id === null || adjustment.location_id === null) {
      return { blocked: 'not_found', incomplete: true };
    }
    const change = Math.trunc(Number(adjustment.qty ?? 0));
    const key = positionKey(adjustment);
    const run = reads?.runs.get(item.run_id);
    const current = run
      ? (reads?.stock.get(key) ?? null)
      : await this.stockOf(
          db,
          await this.organizationOf(db, item),
          adjustment.product_id as number,
          adjustment.variant_id,
          adjustment.location_id as number,
        );
    const after = (onHand?.get(key) ?? current?.quantity_on_hand ?? 0) - change;
    if (after < 0) return { blocked: 'stock_moved_after' };
    const runNumber = run?.number ?? (await this.runNumber(db, item));
    return {
      key,
      dto: {
        product_id: adjustment.product_id as number,
        ...(adjustment.variant_id ? { product_variant_id: adjustment.variant_id } : {}),
        location_id: adjustment.location_id as number,
        type: 'manual_correction',
        quantity_after: after,
        reason_code: INVENTORY_IMPORT_REVERT_REASON_CODE,
        description: revertDescription(runNumber),
      } as CreateAdjustmentDto,
      adjustment,
      current,
      change,
    };
  }

  private async organizationOf(db: Pick<Db, '$queryRaw'>, item: ImportRunItem): Promise<number> {
    const head = await this.headOf(db, item);
    if (!head) throw new Error(`Import run ${item.run_id} is not of store ${item.store_id}`);
    return head.organization_id;
  }

  /**
   * §9.3 rows «Ajuste de stock», «Ajuste initial_load con cost_price_change»,
   * «Ajuste con asiento sin resolver» and «Ajuste en tienda gobernada», plus
   * the window and foreign items. Never writes, never throws on a block.
   */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    const { probed, effects, signals } = await this.activityBesidesGate(items, ctx);
    // Asked once, like the load: nothing to read item by item in a store
    // without flows. If it cannot be read, every item asks (fail closed).
    const governed = probed.length > 0 && (await this.governedIn(ctx.tx).catch(() => true));
    if (!governed) return signals;
    const stays = new Set(signals.map((signal) => signal.item_id));
    const approval: LaterActivity[] = [];
    // Never throws (contract): a gate that cannot be evaluated holds the
    // item (fail closed, retried by «Reintentar los bloqueados»).
    const plan = await this.revertApprovals(
      probed.filter((item) => !stays.has(item.id)),
      ctx.tx,
      effects,
      (item, error) => {
        this.logger.warn(
          `import undo ${ctx.revert_public_id}: gate of item ${item.id} not evaluated: ${error.message}`,
        );
        approval.push({ item_id: item.id, reason: 'approval_required' });
      },
    );
    for (const { item_id, waits } of plan) if (waits) approval.push({ item_id, reason: 'approval_required' });
    return mergeLaterActivity(signals, approval);
  }

  /** Every row of {@link laterActivity} but the approval gate. */
  private async activityBesidesGate(
    items: ImportRunItem[],
    ctx: Pick<RevertCtx, 'tx' | 'now'>,
  ): Promise<{ probed: ImportRunItem[]; effects: ImportRunEffect[]; signals: LaterActivity[] }> {
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) {
      return { probed: [], effects: [], signals: items.map((item) => ({ item_id: item.id, reason: 'not_found' as const })) };
    }
    const probed = probe.probed(items);
    const effects = await probe.loadEffects(probed);
    const costEffects = await probe.loadCostEffects(probed);
    // An entry that was never announced (cost 0) is not «pending»: there is
    // nothing the listener could still write (§9.4 step 2, last row).
    const silent = new Set(
      effects
        .filter((e) => e.kind === 'accounting_entry' && e.ref_status === 'none')
        .map((e) => e.item_id),
    );
    const entry = (await probe.entryPending(probed, effects)).filter(
      (signal) => !silent.has(signal.item_id),
    );
    const signals = mergeLaterActivity(
      probe.outOfRun(items),
      probe.windowExpired(items),
      await probe.stockMovedAfter(probed, effects),
      await probe.costLayerConsumed(probed, effects),
      await probe.reservationsShort(probed, effects),
      entry,
      await this.costRule(probe, probed, costEffects, ctx),
      await this.ownActivity(probed, effects, ctx),
    );
    return { probed, effects, signals };
  }

  /** The warehouse of each adjustment: stock that stays only keeps its own (§9.3, u6-07). */
  async revertReferences(items: ImportRunItem[], { tx }: Pick<RevertCtx, 'tx'>): Promise<RevertItemReference[]> {
    if (items.length === 0) return [];
    const found = await rows<{ item_id: bigint | number; location_id: number }>(
      tx,
      importScopedSql`SELECT DISTINCT f."item_id", f."location_id" FROM "import_run_effects" f
        WHERE ${tenantSql({ store_id: items[0].store_id }, 'f')} AND f."item_id" = ANY(${items.map((item) => item.id)}::bigint[])
          AND f."location_id" IS NOT NULL`,
    );
    const places = found.map((row) => ({ item_id: toId(row.item_id), entity: 'locations', entity_id: toId(row.location_id) }));
    return this.key === STOCK_KEY ? [...places, ...(await this.batchReferences(items, tx))] : places;
  }

  /**
   * The batches of the same import a stock item stands on: only the ones of
   * its product or variant. The others are named by nobody (`0`): without a
   * reference, undoing the batches would take with them the stock of every
   * product, and one that stays would hold them all (§9.3, u6-08).
   */
  private async batchReferences(items: ImportRunItem[], tx: Db): Promise<RevertItemReference[]> {
    const store: ImportTenantScope = { store_id: items[0].store_id };
    const batches = await rows<{ batch_id: number; product_id: number; variant_id: number | null }>(
      tx,
      importScopedSql`SELECT DISTINCT i."entity_id" AS batch_id, f."product_id", f."variant_id"
        FROM "import_run_items" i JOIN "import_run_effects" f ON f."item_id" = i."id"
        WHERE ${tenantSql(store, 'i')} AND ${tenantSql(store, 'f')} AND i."run_id" = ANY(${[...new Set(items.map((item) => item.run_id))]}::int[])
          AND i."entity" = ${BATCHES_KEY} AND f."kind" = 'inventory_adjustment'`,
    );
    if (batches.length === 0) return [];
    const own = await rows<{ item_id: bigint | number; product_id: number; variant_id: number | null }>(
      tx,
      importScopedSql`SELECT f."item_id", f."product_id", f."variant_id" FROM "import_run_effects" f
        WHERE ${tenantSql(store, 'f')} AND f."item_id" = ANY(${items.map((item) => item.id)}::bigint[]) AND f."kind" = 'inventory_adjustment'`,
    );
    const batchesOf = new Map<string, number[]>();
    const at = (row: { product_id: number; variant_id: number | null }): string => `${row.product_id}:${row.variant_id ?? 0}`;
    for (const batch of batches) batchesOf.set(at(batch), [...(batchesOf.get(at(batch)) ?? []), toId(batch.batch_id)]);
    return own.flatMap((row) =>
      (batchesOf.get(at(row)) ?? [NO_BATCH]).map((entity_id) => ({ item_id: toId(row.item_id), entity: BATCHES_KEY, entity_id })),
    );
  }

  /** The balance that loaded later already took this stock out of itself (§6.4). */
  async revertNotices(run: { id: number; store_id: number }, undoing: readonly number[], db: Db, may_read = true, going: readonly number[] = undoing): Promise<string[]> {
    return [
      ...((await discountedByOpening(db, run, undoing)) ? [STOCK_DISCOUNTED_NOTICE] : []),
      ...(await keptInBalance(db, run, undoing, STOCK_SUBLEDGER, may_read, going)),
    ];
  }

  /**
   * §9.4 «Stock, paso a paso», one item at a time inside `ctx.tx` (the
   * item's Serializable transaction): blocks are decided first, without
   * writing; then the compensation, the layers, the cost, the kardex, the
   * omitted-entry row and the reversal of the original entry are written in
   * the same transaction. A failure after writing propagates so the engine
   * rolls back the whole item.
   */
  async revert(
    items: ImportRunItem[],
    _effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcome[]> {
    const outcomes: RevertOutcome[] = [];
    // What no item changes (store, location, settings) is read once for all of them.
    const once = { ...ctx, tx: rememberFixedReads(ctx.tx) };
    this.undoing.set(once.tx, { heads: new Map() });
    for (const item of items) outcomes.push(await this.revertItem(item, once));
    return outcomes;
  }

  private blocked(
    item: ImportRunItem,
    reason: RevertBlockReason,
    extra: Partial<RevertOutcome> = {},
  ): RevertOutcome {
    const messageKey =
      reason === 'approval_required'
        ? INVENTORY_REVERT_MESSAGE_KEYS.request_approval
        : reason === 'entry_pending'
          ? INVENTORY_REVERT_MESSAGE_KEYS.entry_pending
          : reason === 'changed_after_import'
            ? INVENTORY_REVERT_MESSAGE_KEYS.cost_changed
            : `imports.revert.blocked.${reason}`;
    return { item_id: item.id, status: 'blocked', reason, message_key: messageKey, ...extra };
  }

  private async revertItem(item: ImportRunItem, ctx: RevertCtx): Promise<RevertOutcome> {
    const tx = ctx.tx;
    if (item.revert_status === 'reverted') {
      return { item_id: item.id, status: 'reverted', reason: 'already_reverted' };
    }
    const effects = await this.effectsOf(tx, item);
    const adjustmentEffect = effects.find((e) => e.kind === 'inventory_adjustment');
    if (adjustmentEffect && adjustmentEffect.compensated_by_ref_id !== null) {
      return {
        item_id: item.id,
        status: 'reverted',
        reason: 'already_reverted',
        compensation: { ref_table: 'inventory_adjustments', ref_id: adjustmentEffect.compensated_by_ref_id },
      };
    }

    // Steps 1-2 (probe, entry) and the gate: decide without writing.
    const signals = await this.laterActivity([item], ctx);
    const signal = signals.find((s) => s.item_id === item.id);
    if (signal) {
      if (signal.reason === 'not_found') {
        return { item_id: item.id, status: 'not_applicable', reason: 'not_found' };
      }
      return this.blocked(item, signal.reason, {
        ...(signal.ref ? { ref: signal.ref } : {}),
        ...(signal.message_key === LAYAWAY_RESERVED_KEY ? { message_key: signal.message_key } : {}),
      });
    }
    const comp = await this.compensationFor(item, tx, effects);
    if (!comp) return { item_id: item.id, status: 'not_applicable', reason: 'not_found' };
    if ('blocked' in comp) {
      return this.blocked(
        item,
        comp.blocked,
        comp.incomplete ? { message_key: INVENTORY_REVERT_MESSAGE_KEYS.effect_incomplete } : {},
      );
    }
    const { dto, adjustment, change } = comp;
    const organizationId = await this.organizationOf(tx, item);
    const org: ImportTenantScope = { organization_id: organizationId };
    const store: ImportTenantScope = { store_id: item.store_id };
    const productId = adjustment.product_id as number;
    const variantId = adjustment.variant_id;
    const locationId = adjustment.location_id as number;
    const adjustmentId = adjustment.ref_id as number;
    const live = (kind: EffectKind) =>
      effects.filter((e) => e.kind === kind && e.compensated_by_ref_id === null);

    // Step 2: the entry of the original adjustment.
    const entryRow = (
      await rows<{ id: number; accounting_entity_id: number | null }>(
        tx,
        importScopedSql`SELECT e."id", e."accounting_entity_id" FROM "accounting_entries" e
          WHERE ${tenantSql(org, 'e')} AND e."source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE}
            AND e."source_id" = ${adjustmentId}
          ORDER BY e."id" LIMIT 1`,
      )
    )[0];
    const accountingEffect = effects.find((e) => e.kind === 'accounting_entry');
    const runNumber = await this.runNumber(tx, item);
    const userId = RequestContextService.getUserId() ?? null;
    // Never compensated stock with a live entry (§9.4 step 4): an entry u3-02
    // cannot revert (no accounting entity, or not found by it) holds the item.
    const entryRef = entryRow
      ? { ref: { ref_table: 'accounting_entries', ref_id: toId(entryRow.id) } }
      : {};
    // `IMPORT_REVERT_BLOCK_REASONS` is closed in the frozen contract and has
    // no «entry not revertible» reason: the closest is `changed_after_import`
    // (the entry is no longer what the load booked); the `message_key`
    // `entry_without_entity` tells the person the real cause.
    if (entryRow && entryRow.accounting_entity_id === null) {
      return this.blocked(item, 'changed_after_import', {
        ...entryRef,
        message_key: INVENTORY_REVERT_MESSAGE_KEYS.entry_without_entity,
      });
    }
    const reversalInput = entryRow
      ? {
          entry_id: toId(entryRow.id),
          organization_id: organizationId,
          accounting_entity_id: toId(entryRow.accounting_entity_id),
          user_id: userId,
          run_number: runNumber,
        }
      : null;
    if (reversalInput) {
      const check = await this.reversal.check(reversalInput, { tx, now: ctx.now });
      if (check.kind === 'blocked') {
        return this.blocked(item, check.reason, check.ref ? { ref: check.ref } : {});
      }
      if (check.kind === 'not_found') {
        return this.blocked(item, 'changed_after_import', {
          ...entryRef,
          message_key: INVENTORY_REVERT_MESSAGE_KEYS.entry_without_entity,
        });
      }
    }

    // Step 3, reads: target layers and cost columns.
    const layersBefore = await this.layersOf(tx, organizationId, productId, variantId, locationId);
    const target = new Map(layersBefore.map((l) => [l.id, l.quantity_remaining]));
    for (const layer of live('cost_layer')) {
      const qty = Math.abs(Number(layer.qty ?? 0));
      const left = target.get(layer.ref_id as number);
      if (left === undefined || left < qty) return this.blocked(item, 'cost_layer_consumed', { ref: { ref_table: 'inventory_cost_layers', ref_id: layer.ref_id as number } });
      target.set(layer.ref_id as number, left - qty);
    }
    for (const layer of live('cost_layer_consumed')) {
      const left = target.get(layer.ref_id as number);
      if (left === undefined) return this.blocked(item, 'cost_layer_consumed', { ref: { ref_table: 'inventory_cost_layers', ref_id: layer.ref_id as number } });
      target.set(layer.ref_id as number, left + Math.abs(Number(layer.qty ?? 0)));
    }
    const costEffects = live('cost_price_change').sort((a, b) => b.id - a.id);
    const productStoreId = await this.productStoreId(tx, organizationId, productId, item.store_id);
    const productStore: ImportTenantScope = { store_id: productStoreId };
    const scope = { organizationId, storeId: productStoreId };
    const costNow = await this.costColumns(tx, scope, productId, variantId, locationId);
    for (const effect of costEffects) {
      const now = costNow.find((c) => c.ref_table === effect.ref_table && c.ref_id === effect.ref_id);
      if (!now || !sameDecimal(now.value, effect.value_after)) {
        return this.blocked(item, 'changed_after_import');
      }
    }
    // Gate (SP21): the compensation is not exempt.
    const approval = await this.approvalOf(dto, tx, item.store_id, await this.governedIn(tx).catch(() => true));
    if (approval.state !== 'free' && approval.state !== 'approved') {
      return this.blocked(item, 'approval_required');
    }

    // Step 3, writes.
    const snapshotMark = toId(
      (
        await rows<{ id: number | null }>(
          tx,
          importScopedSql`SELECT COALESCE(MAX(s."id"), 0) AS id FROM "inventory_valuation_snapshots" s
            WHERE ${tenantSql(org, 's')} AND s."product_id" = ${productId}`,
        )
      )[0]?.id ?? 0,
    );
    const compensation = await runStockBatch(tx, () =>
      this.adjustments.createAdjustmentInTransaction(tx, dto, {
        approval: approval.state === 'approved' ? approval.decision : { status: 'free' },
        source_module: importRevertSourceModule(ctx.revert_public_id),
      }),
    );
    const compensationId = toId(compensation.adjustment.id);

    // Layers back to the target state (the writer consumed by the store's method).
    const layersAfter = await this.layersOf(tx, organizationId, productId, variantId, locationId);
    for (const layer of layersAfter) {
      const wanted = target.get(layer.id) ?? 0;
      if (layer.quantity_remaining === wanted) continue;
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "inventory_cost_layers" SET "quantity_remaining" = ${wanted}
          WHERE "id" = ${layer.id} AND ${tenantSql(org)}`,
      );
    }

    // Cost columns back to `value_before`, newest effect first.
    for (const effect of costEffects) {
      const value = effect.value_before;
      if (effect.ref_table === 'stock_levels') {
        await importScopedExecuteRaw(
          tx,
          importScopedSql`UPDATE "stock_levels" s SET "cost_per_unit" = ${value}::numeric, "updated_at" = now()
            FROM "inventory_locations" l
            WHERE s."id" = ${effect.ref_id} AND l."id" = s."location_id" AND ${tenantSql(org, 'l')}`,
        );
      } else if (effect.ref_table === 'product_variants') {
        await importScopedExecuteRaw(
          tx,
          importScopedSql`UPDATE "product_variants" v SET "cost_price" = ${value}::numeric
            FROM "products" p
            WHERE v."id" = ${effect.ref_id} AND p."id" = v."product_id" AND ${tenantSql(productStore, 'p')}`,
        );
      } else if (effect.ref_table === 'products') {
        await importScopedExecuteRaw(
          tx,
          importScopedSql`UPDATE "products" SET "cost_price" = ${value}::numeric
            WHERE "id" = ${effect.ref_id} AND ${tenantSql(productStore)}`,
        );
      }
    }

    // Kardex and valuation of the compensation carry the cost of the load.
    if (accountingEffect && accountingEffect.qty !== null && Number(accountingEffect.qty) !== 0) {
      const unit = new Prisma.Decimal(accountingEffect.amount ?? 0)
        .div(new Prisma.Decimal(accountingEffect.qty))
        .abs();
      const snapshot = (
        await rows<{ id: number; source_id: number | null; quantity_on_hand: string }>(
          tx,
          importScopedSql`SELECT s."id", s."source_id", s."quantity_on_hand"::text AS quantity_on_hand
            FROM "inventory_valuation_snapshots" s
            WHERE ${tenantSql(org, 's')} AND s."product_id" = ${productId}
              AND s."product_variant_id" IS NOT DISTINCT FROM ${variantId}::int
              AND s."location_id" = ${locationId} AND s."id" > ${snapshotMark}
            ORDER BY s."id" LIMIT 1`,
        )
      )[0];
      if (snapshot?.source_id !== null && snapshot?.source_id !== undefined) {
        await importScopedExecuteRaw(
          tx,
          importScopedSql`UPDATE "inventory_transactions" SET "unit_cost" = ${unit.toString()}::numeric,
            "total_cost" = ${unit.mul(Math.abs(change)).toString()}::numeric
            WHERE "id" = ${toId(snapshot.source_id)} AND ${tenantSql(org)}`,
        );
      }
      if (!snapshot || snapshot.source_id === null) {
        // `recordValuationSnapshot` left no row (or no kardex link): the
        // compensation keeps the writer's cost. Observable, not silent.
        this.logger.warn(
          `import undo ${ctx.revert_public_id}: no valuation snapshot for compensation #${compensationId}; kardex cost not rewritten`,
        );
      }
      if (snapshot) {
        const level = await this.stockOf(tx, organizationId, productId, variantId, locationId);
        const valuation = new Prisma.Decimal(level?.cost_per_unit ?? 0).equals(0)
          ? unit
          : new Prisma.Decimal(level?.cost_per_unit ?? 0);
        await importScopedExecuteRaw(
          tx,
          importScopedSql`UPDATE "inventory_valuation_snapshots" SET "unit_cost" = ${unit.toString()}::numeric,
            "total_value" = ${valuation.mul(new Prisma.Decimal(snapshot.quantity_on_hand)).toString()}::numeric
            WHERE "id" = ${toId(snapshot.id)} AND ${tenantSql(org)}`,
        );
      }
    }

    // Step 2, omission: an open `SKIPPED_*` failure is resolved so a later
    // «Reintentar» does not book 1435/3105 over compensated stock.
    const resolvedOmissions = await importScopedExecuteRaw(
      tx,
      importScopedSql`UPDATE "accounting_entry_failures"
        SET "resolved_at" = (${ctx.now}::timestamptz AT TIME ZONE 'UTC'), "updated_at" = now(),
          "event_payload" = COALESCE("event_payload", '{}'::jsonb) || jsonb_build_object(
            'resolved_by', jsonb_build_object('kind', 'import_revert', 'revert_public_id', ${ctx.revert_public_id}::text))
        WHERE ${tenantSql(org)} AND "source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE}
          AND "source_id" = ${adjustmentId} AND "resolved_at" IS NULL
          AND ("event_payload" ? 'skip_cause' OR "error_message" LIKE 'SKIPPED\\_%')`,
    );

    // Step 4: revert the original entry in the same transaction.
    let reversalId: number | null = null;
    if (reversalInput) {
      // No in-place retry: a P2034 here aborts the item's Serializable
      // transaction, so the whole item is rolled back and the undo engine
      // (u3-13) retries the ITEM (up to 3 times), never this call alone.
      const reverted = await withEntryReversalRetry(
        (attempt) => this.reversal.revert(reversalInput, { ...ctx, attempt }),
        { delays_ms: [] },
      );
      if (reverted.status === 'blocked') throw new InventoryRevertRollbackError(reverted.reason);
      if (reverted.status !== 'reverted') throw new InventoryRevertRollbackError('not_found');
      reversalId = reverted.compensation.ref_id;
    }

    // Effects of the item: compensated (the cost rule and the probe read it).
    await importScopedExecuteRaw(
      tx,
      importScopedSql`UPDATE "import_run_effects" SET "compensated_by_ref_id" = ${compensationId}
        WHERE "run_id" = ${item.run_id} AND "item_id" = ${BigInt(item.id)} AND ${tenantSql(store)}
          AND "kind" <> 'accounting_entry' AND "compensated_by_ref_id" IS NULL`,
    );
    if (reversalId !== null) {
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_run_effects" SET "compensated_by_ref_id" = ${reversalId}
          WHERE "run_id" = ${item.run_id} AND "item_id" = ${BigInt(item.id)} AND ${tenantSql(store)}
            AND "kind" = 'accounting_entry' AND "compensated_by_ref_id" IS NULL`,
      );
    }

    this.logger.log(
      `import undo ${ctx.revert_public_id}: adjustment #${adjustmentId} compensated by #${compensationId}`,
    );
    return {
      item_id: item.id,
      status: 'reverted',
      compensation: { ref_table: 'inventory_adjustments', ref_id: compensationId },
      ...(reversalInput === null
        ? {
            message_key:
              resolvedOmissions > 0
                ? INVENTORY_REVERT_MESSAGE_KEYS.skipped_entry_resolved
                : INVENTORY_REVERT_MESSAGE_KEYS.no_entry,
          }
        : {}),
    };
  }
}
