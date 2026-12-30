import { Injectable, ForbiddenException, BadRequestException, Logger } from '@nestjs/common';
import {
  Prisma,
  movement_type_enum,
  source_order_type_enum,
} from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { isUnknownCostLayer } from '../../inventory/shared/helpers/cost-layer-units.helper';
import {
  InventoryAnalyticsQueryDto,
  Granularity,
} from '../dto/analytics-query.dto';
import {
  LowStockBySupplierQueryDto,
  LowStockBySupplierAnalyticsQueryDto,
  LowStockStatusFilter,
} from '../dto/low-stock-by-supplier-query.dto';
import { InventoryBySupplierQueryDto } from '../dto/inventory-by-supplier-query.dto';
import type {
  LowStockBySupplierRow,
  LowStockBySupplierAnalyticsEnvelope,
} from '../interfaces/low-stock-by-supplier-row.interface';
import type {
  InventoryBySupplierRow,
  InventoryBySupplierTotals,
} from '../interfaces/inventory-by-supplier-row.interface';
import { fillTimeSeries } from '../utils/fill-time-series.util';
import {
  formatPeriodFromDate,
  parseDateRange,
} from '../utils/date.util';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
  localPeriodSql,
  isInvertedRange,
} from '@common/utils/store-timezone.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { ResponseService } from '@common/responses/response.service';
import { paginatedOrAll } from '@common/reports/report-response.util';
import { mergeStoreSettingsWithDefaults } from '../../settings/defaults/default-store-settings';
import type { StoreSettings } from '../../settings/interfaces/store-settings.interface';
import { resolveProductLowStockThreshold } from '../../inventory/shared/helpers/low-stock-threshold.helper';
import {
  buildCostCoverage,
  classifyStockStatus,
  COMPLETED_SALE_STATES,
  INBOUND_MOVEMENT_TYPES,
  OUTBOUND_MOVEMENT_TYPES,
  PURCHASE_COMMITTED_STATES,
  resolveStockRowValue,
  round2,
  shareOfUniverse,
  TRANSFER_MOVEMENT_TYPE,
  sqlStateList,
  type CostCoverage,
} from '../analytics-metrics.contract';
import {
  formatAggregateQuantity,
  resolveSaleUnitCodes,
  saleUnitScaleFactor,
} from '../../products/services/sale-unit-display.util';

/** Current low-stock snapshot shared by the screen and XLSX export. */
export interface LowStockReportRow {
  product_id: number;
  product_name: string;
  sku: string | null;
  image_url: string | null;
  category_id: number | null;
  category_name: string | null;
  quantity_available: number;
  stock_quantity: number;
  min_stock_level: number;
  reorder_point: number;
  /**
   * QUI-1086: valued like the Resumen/Valoración ({@link resolveStockRowValue}),
   * never with `products.cost_price`.
   */
  stock_value_at_risk: number;
  /**
   * QUI-1086: `false` when part of the on-hand units has no cost layer nor
   * unit cost and entered the value at 0 (the UI warns, like the Resumen).
   */
  has_cost: boolean;
  days_of_stock: null;
  status: 'out_of_stock' | 'low_stock';
}

export function calculateLowStockTotals(rows: readonly LowStockReportRow[]) {
  return {
    stock_quantity: rows.reduce((sum, row) => sum + row.stock_quantity, 0),
    stock_value_at_risk: Math.round(
      rows.reduce((sum, row) => sum + row.stock_value_at_risk, 0) * 100,
    ) / 100,
  };
}

/**
 * One row of the stock-levels report. RAW values only — numbers are plain
 * numbers, there is NO pre-formatting and NO presentation fallback strings.
 * The emission phase (ReportBuilder) owns headers, currency/number formatting,
 * and how `null` fields render.
 */
export interface StockLevelExportRow {
  product_id: number;
  product_name: string;
  sku: string | null;
  image_url: string | null;
  quantity_on_hand: number;
  quantity_reserved: number;
  quantity_available: number;
  reorder_point: number;
  /**
   * QUI-1086: `total_value / quantity_on_hand` (weighted by the same rows
   * Valoración reads). With no units on hand, the average unit cost recorded
   * in its stock rows; never `products.cost_price`.
   */
  cost_per_unit: number;
  /** QUI-1086: identical, per product, to the Valoración value. */
  total_value: number;
  /**
   * QUI-1086: `false` when part of the on-hand units (or, with none on hand,
   * the product itself) has no recorded cost: the UI warns instead of
   * showing a catalog price.
   */
  has_cost: boolean;
  status: 'in_stock' | 'low_stock' | 'out_of_stock' | 'overstock';
  /**
   * Unidad de venta en la que están expresadas las cantidades de la fila.
   * Solo la llena el lector del EXPORT ({@link
   * InventoryAnalyticsService.getStockLevelsForExport}); la tabla de pantalla
   * sigue emitiendo unidades mínimas hasta que el frontend sepa rotularlas.
   */
  unit?: string;
}

/**
 * One row of the inventory-movements report. RAW values only: `created_at` is a
 * raw `Date` (NOT a `YYYY-MM-DD` string), `movement_type` is the raw enum, and
 * absent related names are `null` (not `'-'`/`'Desconocido'`). The emission
 * phase formats the date in the store timezone and resolves display fallbacks.
 */
export interface MovementExportRow {
  id: number;
  created_at: Date | null;
  product_id: number;
  product_name: string | null;
  sku: string | null;
  movement_type: movement_type_enum;
  quantity: number;
  /** Unidad de venta en la que va `quantity`. Vacío = sin unidad que declarar. */
  unit: string;
  from_location: string | null;
  to_location: string | null;
  user_name: string | null;
  reason: string | null;
  reference_id: string | null;
  /** Kind of document `reference_id` points to (see {@link resolveMovementReference}). */
  reference_type: source_order_type_enum | null;
}

/**
 * Movements export payload. `truncated` is true only when the hard ceiling
 * ({@link MOVEMENT_EXPORT_HARD_LIMIT}) cut rows that exist: an explicit signal,
 * never a mute cut (same contract as `getOrdersForExport`).
 */
export interface MovementsExportResult {
  rows: MovementExportRow[];
  truncated: boolean;
}

/**
 * One row of the movements log shown on screen (`GET inventory/movements`).
 * RAW values (QUI-618): `date` is the ISO instant (UTC) and the UI formats it
 * in the store timezone; an absent name is `null` and the UI decides how it
 * looks. The fields after `reference_id` are additive.
 */
export interface StockMovementRow {
  id: number;
  date: string | null;
  product_id: number;
  product_name: string | null;
  sku: string | null;
  movement_type: movement_type_enum;
  quantity: number;
  from_location: string | null;
  to_location: string | null;
  reason: string | null;
  user_name: string | null;
  reference_id: string | null;
  reference_type: source_order_type_enum | null;
  source_module: string | null;
}

/**
 * `GET inventory/movements` result. With `page` + `limit` it is a DB page with
 * its COUNT; without them it is the newest `limit` rows (100 by default) and
 * `truncated` says whether older rows of the window were left out.
 */
export type StockMovementsResult =
  | {
      data: StockMovementRow[];
      meta: {
        pagination: {
          total: number;
          page: number;
          limit: number;
          total_pages: number;
        };
      };
    }
  | {
      data: StockMovementRow[];
      meta: { limit: number; truncated: boolean };
    };

/** Default cap of the non-paginated movements reader (historical value). */
export const MOVEMENT_LOG_DEFAULT_LIMIT = 100;
/** Rows per DB round-trip of the movements export. */
export const MOVEMENT_EXPORT_BATCH_SIZE = 1000;
/**
 * Safety ceiling of the movements export (historical `take: 10000`). Kept: the
 * workbook is built in memory, and the backend heap has little headroom.
 */
export const MOVEMENT_EXPORT_HARD_LIMIT = 10_000;

/** Relations every movements-log reader needs (screen and export alike). */
const MOVEMENT_LOG_INCLUDE = {
  products: { select: { name: true, sku: true } },
  from_location: { select: { name: true } },
  to_location: { select: { name: true } },
  users: { select: { username: true } },
} satisfies Prisma.inventory_movementsInclude;

/**
 * Newest first. `id` breaks ties between movements of the same instant so a
 * page or an export batch never repeats or skips a row.
 */
const MOVEMENT_LOG_ORDER: Prisma.inventory_movementsOrderByWithRelationInput[] =
  [{ created_at: 'desc' }, { id: 'desc' }];

type MovementLogRecord = Prisma.inventory_movementsGetPayload<{
  include: typeof MOVEMENT_LOG_INCLUDE;
}>;

/**
 * Traceable reference of a movement, read from the origin columns that EXIST
 * on `inventory_movements` (schema.prisma): `source_order_type` (`purchase` |
 * `sale` | `transfer` | `return`), `source_order_id` and `source_module`.
 *
 * Before QUI-618 only `source_order_id` was read, so a bare `"45"` did not say
 * whether it was purchase order 45 or sale order 45. The id now travels with
 * its kind. Nothing is inferred: without `source_order_id` the id is `null`
 * even when the kind or the module say where the movement came from.
 */
export function resolveMovementReference(movement: {
  source_order_type?: source_order_type_enum | null;
  source_order_id?: number | null;
  source_module?: string | null;
}): {
  reference_id: string | null;
  reference_type: source_order_type_enum | null;
  source_module: string | null;
} {
  return {
    reference_id:
      movement.source_order_id != null
        ? String(movement.source_order_id)
        : null,
    reference_type: movement.source_order_type ?? null,
    source_module: movement.source_module || null,
  };
}

/**
 * Spanish label of each reference kind in the movements XLSX. Same wording as
 * the inventory movement detail (`movement-detail-modal.component.ts`).
 */
export const MOVEMENT_REFERENCE_LABELS: Record<source_order_type_enum, string> =
  {
    purchase: 'Orden de Compra',
    sale: 'Orden de Venta',
    transfer: 'Transferencia',
    return: 'Devolución',
  };

/**
 * Text of the last row of a truncated movements XLSX. The figure is
 * {@link MOVEMENT_EXPORT_HARD_LIMIT}, written out so the text does not depend
 * on the runtime's ICU data.
 */
export const MOVEMENT_EXPORT_TRUNCATION_NOTICE =
  'AVISO: el archivo trae los 10.000 movimientos más recientes del período; hay más. Acota las fechas o el tipo de movimiento para ver el resto.';

/**
 * Rows the movements XLSX writes (emission phase): the reference kind as its
 * label and, when the export was cut, a closing AVISO row so the warning lives
 * inside the spreadsheet (ADR-5 pattern of the low-stock-by-supplier export).
 */
export function toMovementExportSheetRows(
  result: MovementsExportResult,
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = result.rows.map((row) => ({
    ...row,
    reference_type: row.reference_type
      ? MOVEMENT_REFERENCE_LABELS[row.reference_type]
      : null,
  }));
  if (result.truncated) {
    rows.push({ product_name: MOVEMENT_EXPORT_TRUNCATION_NOTICE });
  }
  return rows;
}

/** Screen row of a movement: raw values, `null` where there is no data. */
function toStockMovementRow(m: MovementLogRecord): StockMovementRow {
  return {
    id: m.id,
    date: m.created_at ? m.created_at.toISOString() : null,
    product_id: m.product_id,
    product_name: m.products?.name || null,
    sku: m.products?.sku || null,
    movement_type: m.movement_type,
    quantity: Number(m.quantity || 0),
    from_location: m.from_location?.name || null,
    to_location: m.to_location?.name || null,
    reason: m.reason ?? null,
    user_name: m.users?.username || null,
    ...resolveMovementReference(m),
  };
}

/**
 * One row of the ingredient-consumption nested report.
 */
export interface IngredientConsumptionRow {
  section: string;
  ingredient_id: number;
  ingredient_name: string;
  ingredient_sku: string | null;
  ingredient_unit: string;
  dish_id: number | null;
  dish_name: string;
  dish_quantity: number;
  consumed_quantity: number;
  unit: string;
  unit_cost: number;
  total_cost: number;
  orders_count: number;
}

export interface IngredientConsumptionExportSummaryRow {
  ingredient_name: string;
  sku: string | null;
  unit: string;
  total_consumed: number;
  avg_unit_cost: number;
  total_cost: number;
  associated_dishes: string;
}

export interface IngredientConsumptionExportDetailRow {
  ingredient_name: string;
  sku: string | null;
  dish_name: string;
  dish_quantity: number;
  consumed_quantity: number;
  unit: string;
  unit_cost: number;
  total_cost: number;
}

/**
 * Tracked product of the current store: the SKU universe of the summary and
 * the source of each SKU's low-stock threshold. Its quantity is NEVER read
 * from here (`products.stock_quantity` is denormalized), only from stock_levels.
 */
interface SummaryProductRow {
  id: number;
  min_stock_level: number | null;
  reorder_point: number | null;
}

/**
 * One stock_levels row of the current store, valued with the current
 * valuation rule ({@link resolveStockRowValue}). getInventoryValuation() and
 * getInventorySummary() read these SAME rows, so their totals cannot diverge.
 */
interface ValuedStockRow {
  location_id: number;
  location_name: string;
  product_id: number;
  quantity: number;
  /** `stock_levels.quantity_reserved` (QUI-1086: Info de Stock). */
  reserved: number;
  /** `stock_levels.cost_per_unit` when one was recorded; `null` otherwise. */
  unit_cost: number | null;
  value: number;
  /** Units with no known cost: entered the value at 0. */
  units_without_cost: number;
}

/**
 * QUI-1086: one product (= SKU) of the current stock snapshot, summing its
 * variants and every location of the store, from the SAME valued rows the
 * Resumen and Valoración read.
 */
interface ProductStockSnapshot {
  quantity: number;
  reserved: number;
  value: number;
  /** On-hand units that entered the value at 0 (no cost layer, no unit cost). */
  units_without_cost: number;
  /** Recorded `stock_levels.cost_per_unit` values (for products with no units). */
  recorded_unit_costs: number[];
}

/** Cost coverage of a current valuation total. */
export interface StockValueCoverage extends CostCoverage {
  /** `false` when part of the on-hand units entered the value at 0. */
  is_authoritative: boolean;
}

/**
 * Resumen de Inventario: a snapshot of the PRESENT stock of the current store.
 * Counts, value and units come from ONE stock_levels read.
 */
export interface InventorySummaryResult {
  /** Active, inventory-tracked products of the store (SKU = product). */
  total_sku_count: number;
  /** Identical to the Valoración total for the same store and location. */
  total_stock_value: number;
  low_stock_count: number;
  out_of_stock_count: number;
  /** Over `total_sku_count`. */
  low_stock_percentage: number;
  /** Over `total_sku_count`. */
  out_of_stock_percentage: number;
  total_quantity_on_hand: number;
  /**
   * SKUs (tracked products, same universe as `total_sku_count`) with on-hand
   * units that entered the value at 0 (no cost layer, no unit cost). Untracked
   * products still count in `coverage` units, not here.
   */
  skus_without_cost_layer: number;
  coverage: StockValueCoverage;
  /** ISO instant the snapshot was taken. */
  as_of: string;
  /** Store IANA timezone to render `as_of` ("hora de la tienda"). */
  timezone: string;
}

/**
 * Builds the synthetic "AVISO" row appended to the XLSX export when the
 * 10.000-row cap is hit (ADR-5). Every numeric field is `0` or `null`,
 * every text field is `null` except `product_name`, which carries the
 * Spanish warning so it surfaces in the spreadsheet itself even when the
 * user skims only the data rows.
 *
 * Shape is a {@link LowStockBySupplierRow} so the same `ReportColumn[]`
 * mapping that renders real rows can render this one without branching.
 */
function buildLowStockTruncationAvisoRow(): LowStockBySupplierRow {
  return {
    product_id: 0,
    product_name:
      'AVISO: Dataset truncado a 10.000 filas. Refinar filtros para ver el resto.',
    sku: null,
    current_stock: 0,
    previous_stock: null,
    previous_stock_source: 'na',
    delta: null,
    min_threshold: 0,
    status: 'low_stock',
    supplier_id: null,
    supplier_name: null,
    supplier_sku: null,
    last_purchase_date: null,
    last_purchase_cost: null,
    last_purchase_po_number: null,
    days_without_sale: null,
    units_per_package: 0,
  };
}

@Injectable()
export class InventoryAnalyticsService {
  // QUI-553: OperatingScopeService is no longer injected here. This reader is
  // store-scoped in every operating scope, so there is no scope decision left
  // to resolve; org-wide consolidation belongs to the organization domain.
  //
  // Cap of 10.000 rows (ADR-5): the universe is bounded at the DB query so a
  // store with > 10k active inventory-tracked SKUs cannot fan out into an
  // unbounded export. When the cap is hit, callers emit a footer warning so
  // the user knows to refine filters — see {@link getLowStockBySupplierForExport}.
  private static readonly LOW_STOCK_EXPORT_CAP = 10000;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly responseService: ResponseService,
    private readonly costingMethodResolver: CostingMethodResolverService,
  ) {
    // Logger kept as an instance field (not via @InjectLogger) so the class
    // declares its logging surface at construction time — easier to grep and
    // to stub in unit tests.
    this.logger = new Logger(InventoryAnalyticsService.name);
  }

  private readonly logger: Logger;

  /**
   * Resolves the current request's store timezone (single source of truth).
   * Falls back to the default when there is no store context (the scoped
   * client would already reject such a call before reaching real data).
   */
  private async getStoreTimezone(): Promise<string> {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      return DEFAULT_STORE_TIMEZONE;
    }
    return resolveStoreTimezone(this.prisma, context.store_id);
  }

  /**
   * Resumen de Inventario (QUI-616): the state of THIS store's stock right now.
   *
   * Every figure comes from ONE read of the store's stock_levels (+ open cost
   * layers), the same rows Valoración reads:
   *  - value, units and cost coverage: every row, with the valuation rule, so
   *    `total_stock_value` is identical to getInventoryValuation();
   *  - counts: SKU = product. Its variants and every location of the store are
   *    summed; a tracked product with no stock row counts as out of stock.
   *    Percentages divide by that same SKU universe.
   *
   * It is a snapshot, not a period: the date window and `as_of` are ignored
   * (historical value lives in getInventoryValuation's `as_of`), and the
   * response carries the instant it was taken.
   *
   * Scope is ALWAYS the current store, never the organization (QUI-553);
   * org-wide inventory lives in /organization/reports/inventory/*.
   */
  async getInventorySummary(
    query: InventoryAnalyticsQueryDto,
  ): Promise<InventorySummaryResult> {
    const context = this.requireStoreContext();
    const asOf = new Date();
    // Independent reads: run them together (QUI-616 review, P3-2).
    const [settings, timezone, products, stockRows] = await Promise.all([
      this.loadMergedSettings(),
      this.getStoreTimezone(),
      this.loadScopedSummaryProducts(),
      this.loadCurrentValuedStockRows(context, query.location_id),
    ]);
    // SKU universe of the counts: tracked products of the store.
    const skuIds = new Set(products.map((product) => product.id));

    let totalValue = 0;
    let totalQuantity = 0;
    let unitsWithoutCost = 0;
    const quantityByProduct = new Map<number, number>();
    const productsWithoutCost = new Set<number>();

    for (const row of stockRows) {
      totalValue += row.value;
      totalQuantity += row.quantity;
      if (row.units_without_cost > 0) {
        unitsWithoutCost += row.units_without_cost;
        // Only SKUs of the counts' universe; an untracked product still
        // enters the value and the unit coverage, never a SKU figure.
        if (skuIds.has(row.product_id)) productsWithoutCost.add(row.product_id);
      }
      quantityByProduct.set(
        row.product_id,
        (quantityByProduct.get(row.product_id) ?? 0) + row.quantity,
      );
    }

    let lowStockCount = 0;
    let outOfStockCount = 0;
    for (const product of products) {
      const status = classifyStockStatus(
        quantityByProduct.get(product.id) ?? 0,
        resolveProductLowStockThreshold(settings, product),
      );
      if (status === 'out_of_stock') outOfStockCount++;
      else if (status === 'low_stock') lowStockCount++;
    }
    const totalSkuCount = products.length;

    return {
      total_sku_count: totalSkuCount,
      total_stock_value: totalValue,
      low_stock_count: lowStockCount,
      out_of_stock_count: outOfStockCount,
      low_stock_percentage: shareOfUniverse(lowStockCount, totalSkuCount),
      out_of_stock_percentage: shareOfUniverse(outOfStockCount, totalSkuCount),
      total_quantity_on_hand: totalQuantity,
      skus_without_cost_layer: productsWithoutCost.size,
      coverage: this.buildStockValueCoverage(totalQuantity, unitsWithoutCost),
      as_of: asOf.toISOString(),
      timezone,
    };
  }

  /**
   * Loads the active, inventory-tracked products of the CURRENT STORE (the
   * scoped client already restricts products to it). QUI-553: never widened to
   * the organization, not even when operating_scope = ORGANIZATION.
   */
  private async loadScopedSummaryProducts(): Promise<SummaryProductRow[]> {
    return this.prisma.products.findMany({
      where: { state: 'active', track_inventory: true },
      select: { id: true, min_stock_level: true, reorder_point: true },
    });
  }

  /** Organization + store of the request, or a typed context error. */
  private requireStoreContext(): { organization_id: number; store_id: number } {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    if (!context.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return {
      organization_id: context.organization_id,
      store_id: context.store_id,
    };
  }

  /**
   * Current stock_levels of the store's locations (active products only), each
   * valued with {@link resolveStockRowValue} against its open cost layers.
   * Single reader behind Valoración and the Resumen de Inventario.
   *
   * withoutScope() is needed because this joins through inventory_locations
   * and inventory_cost_layers; store isolation is reinstated explicitly by the
   * `store_id` filter on every read.
   */
  private async loadCurrentValuedStockRows(
    context: { organization_id: number; store_id: number },
    locationId?: number,
  ): Promise<ValuedStockRow[]> {
    const baseClient = this.prisma.withoutScope() as any;
    const locationScope = {
      organization_id: context.organization_id,
      store_id: context.store_id,
    };

    // Independent reads (QUI-616 review, P3-2).
    const [costingMethod, stockLevels, layers] = await Promise.all([
      this.costingMethodResolver.resolveCostingMethod(
        context.organization_id,
        context.store_id,
      ),
      baseClient.stock_levels.findMany({
        where: {
          ...(locationId && { location_id: locationId }),
          inventory_locations: locationScope,
          // Archived/inactive products are left out of the stock value.
          products: {
            state: 'active',
          },
        },
        // Only the location is read; catalog cost_price is never used (QUI-619).
        include: {
          inventory_locations: {
            select: {
              id: true,
              name: true,
              store_id: true,
            },
          },
        },
      }),
      baseClient.inventory_cost_layers.findMany({
        where: {
          quantity_remaining: { gt: 0 },
          inventory_locations: locationScope,
          ...(locationId && { location_id: locationId }),
        },
        select: {
          product_id: true,
          product_variant_id: true,
          location_id: true,
          quantity_remaining: true,
          unit_cost: true,
          purchase_order_id: true,
        },
      }),
    ]);

    const layersByStockKey = new Map<
      string,
      { value: number; units: number; unitsWithoutCost: number }
    >();
    for (const layer of layers) {
      const key = this.getStockKey(
        layer.location_id,
        layer.product_id,
        layer.product_variant_id,
      );
      const units = Number(layer.quantity_remaining || 0);
      const entry = layersByStockKey.get(key) ?? {
        value: 0,
        units: 0,
        unitsWithoutCost: 0,
      };
      entry.value += units * Number(layer.unit_cost || 0);
      entry.units += units;
      if (isUnknownCostLayer(layer)) entry.unitsWithoutCost += units;
      layersByStockKey.set(key, entry);
    }

    return stockLevels.map((sl: any): ValuedStockRow => {
      const quantity = Number(sl.quantity_on_hand || 0);
      const unitCost = sl.cost_per_unit ? Number(sl.cost_per_unit) : null;
      const rowLayers = layersByStockKey.get(
        this.getStockKey(sl.location_id, sl.product_id, sl.product_variant_id),
      );
      const { value, unitsWithoutCost } = resolveStockRowValue({
        quantity,
        layerValue: rowLayers?.value,
        layerUnits: rowLayers?.units ?? 0,
        layerUnitsWithoutCost: rowLayers?.unitsWithoutCost ?? 0,
        unitCost,
        costingMethod,
      });
      return {
        location_id: sl.inventory_locations?.id || 0,
        location_name: sl.inventory_locations?.name || 'Sin ubicación',
        product_id: sl.product_id,
        quantity,
        reserved: Number(sl.quantity_reserved || 0),
        unit_cost: unitCost,
        value,
        units_without_cost: unitsWithoutCost,
      };
    });
  }

  /**
   * QUI-1086: the current stock snapshot per product (SKU = product: its
   * variants and every location of the store summed), built from the SAME
   * valued rows as the Resumen and Valoración. Info de Stock and the low-stock
   * alerts read quantities and values ONLY from here, never from the
   * denormalized `products.stock_quantity` nor the catalog `cost_price`.
   */
  private async loadProductStockSnapshot(
    locationId?: number,
  ): Promise<Map<number, ProductStockSnapshot>> {
    const context = this.requireStoreContext();
    const rows = await this.loadCurrentValuedStockRows(context, locationId);
    const byProduct = new Map<number, ProductStockSnapshot>();
    for (const row of rows) {
      const entry = byProduct.get(row.product_id) ?? {
        quantity: 0,
        reserved: 0,
        value: 0,
        units_without_cost: 0,
        recorded_unit_costs: [],
      };
      entry.quantity += row.quantity;
      entry.reserved += row.reserved;
      entry.value += row.value;
      if (row.units_without_cost > 0) {
        entry.units_without_cost += row.units_without_cost;
      }
      if (row.unit_cost !== null) entry.recorded_unit_costs.push(row.unit_cost);
      byProduct.set(row.product_id, entry);
    }
    return byProduct;
  }

  /**
   * Coverage of a current valuation total: a value built on units without a
   * real cost is UNDERESTIMATED, and without this figure "vale poco" and "no
   * sabemos cuánto vale" look identical. It travels with the number.
   */
  private buildStockValueCoverage(
    totalQuantity: number,
    unitsWithoutCost: number,
  ): StockValueCoverage {
    return {
      ...buildCostCoverage(totalQuantity, unitsWithoutCost),
      is_authoritative: unitsWithoutCost === 0,
    };
  }

  /**
   * Builds the COMPLETE, unpaginated set of stock-level rows for the current
   * scope, honoring the `category_id`, `location_id` and `status` filters.
   * Pagination/capping is applied by the callers that need it, never here — so
   * the export reader can return every row.
   *
   * QUI-1086: same universe and rule as the Resumen de Inventario (QUI-616).
   * Quantities, reservations and values come from the current stock snapshot
   * ({@link loadProductStockSnapshot}); a tracked product with no stock row is
   * out of stock; `total_value` is the Valoración value of the product and a
   * product without a recorded cost is flagged (`has_cost: false`), never
   * valued at the catalog `cost_price`.
   */
  private async buildStockLevelRows(
    query: InventoryAnalyticsQueryDto,
  ): Promise<StockLevelExportRow[]> {
    this.requireStoreContext();

    const productWhere: Prisma.productsWhereInput = {
      state: 'active',
      track_inventory: true,
      ...(query.category_id && {
        product_categories: {
          some: {
            category_id: query.category_id,
          },
        },
      }),
    };

    const [settings, snapshot, products] = await Promise.all([
      this.loadMergedSettings(),
      this.loadProductStockSnapshot(query.location_id),
      this.prisma.products.findMany({
        where: productWhere,
        select: {
          id: true,
          name: true,
          sku: true,
          product_images: {
            select: { image_url: true },
            take: 1,
          },
          min_stock_level: true,
          max_stock_level: true,
          reorder_point: true,
        },
      }),
    ]);

    let results: StockLevelExportRow[] = products.map((product) => {
      const stock = snapshot.get(product.id);
      const qty = stock?.quantity ?? 0;
      const value = stock?.value ?? 0;
      const quantityReserved = stock?.reserved ?? 0;
      const recordedCosts = stock?.recorded_unit_costs ?? [];
      const costPerUnit =
        qty > 0
          ? value / qty
          : recordedCosts.length > 0
            ? recordedCosts.reduce((sum, cost) => sum + cost, 0) /
              recordedCosts.length
            : 0;
      const hasCost =
        qty > 0
          ? (stock?.units_without_cost ?? 0) === 0
          : recordedCosts.length > 0;
      const reorderPoint = resolveProductLowStockThreshold(settings, product);
      const maxStock = Number(product.max_stock_level || 1000);

      const baseStatus = classifyStockStatus(qty, reorderPoint);
      const status: StockLevelExportRow['status'] =
        baseStatus === 'in_stock' && qty > maxStock ? 'overstock' : baseStatus;

      return {
        product_id: product.id,
        product_name: product.name,
        sku: product.sku,
        image_url: product.product_images?.[0]?.image_url || null,
        quantity_on_hand: qty,
        quantity_reserved: quantityReserved,
        quantity_available: Math.max(0, qty - quantityReserved),
        reorder_point: reorderPoint,
        cost_per_unit: costPerUnit,
        total_value: value,
        has_cost: hasCost,
        status,
      };
    });

    // Historical order: lowest stock first (was `orderBy stock_quantity asc`).
    results.sort(
      (a, b) =>
        a.quantity_on_hand - b.quantity_on_hand || a.product_id - b.product_id,
    );

    // Filter by status if specified
    if (query.status) {
      results = results.filter((r) => r.status === query.status);
    }

    return results;
  }

  async getStockLevels(query: InventoryAnalyticsQueryDto) {
    const results = await this.buildStockLevelRows(query);

    const isPaginated = query.page !== undefined && query.limit !== undefined;
    if (isPaginated) {
      const page = query.page!;
      const limit = query.limit!;
      const totalCount = results.length;
      const paginatedData = results.slice((page - 1) * limit, page * limit);

      return {
        data: paginatedData,
        meta: {
          pagination: {
            total: totalCount,
            page,
            limit,
            total_pages: Math.ceil(totalCount / limit),
          },
        },
      };
    }

    // Non-paginated: respect original limit behavior
    return results.slice(0, query.limit || 100);
  }

  /**
   * DATA-COMPLETE-7 fix: dedicated export reader for stock levels.
   *
   * getStockLevels() returns a paginated `{ data, meta }` envelope for the UI
   * table when page+limit are present, and otherwise a list silently capped at
   * `limit || 100`. Feeding that to the export made the CSV/XLSX come out empty
   * (`.length` on the envelope object is `undefined`) or truncated to 100 rows.
   *
   * This method ALWAYS returns the COMPLETE array of rows for the current
   * scope/filters — never an envelope, never capped. `category_id` and `status`
   * still narrow the report; `page`/`limit` are intentionally ignored.
   */
  async getStockLevelsForExport(
    query: InventoryAnalyticsQueryDto,
  ): Promise<StockLevelExportRow[]> {
    const rows = await this.buildStockLevelRows(query);
    return this.expressStockRowsInSaleUnit(rows);
  }

  /**
   * Reexpresa las cantidades del reporte de inventario en la unidad de venta.
   *
   * Solo el EXPORT pasa por acá, no la tabla de pantalla: el archivo tiene una
   * columna "Unidad" donde rotular la conversión y la pantalla todavía no, y
   * mostrar `3` sin decir "metros" sería menos claro que mostrar `3000`.
   *
   * `cost_per_unit` se reescala junto con la cantidad porque "unitario" se
   * refiere a la unidad que la fila muestra: con existencias en metros y costo
   * por milímetro, `Valor Total` dejaría de ser el producto de sus dos vecinos.
   * `total_value` no se toca — es el mismo dinero, decidido antes de convertir.
   */
  private async expressStockRowsInSaleUnit(
    rows: StockLevelExportRow[],
  ): Promise<StockLevelExportRow[]> {
    if (rows.length === 0) return rows;

    const saleUnits = await resolveSaleUnitCodes(
      this.prisma as any,
      rows.map((r) => r.product_id),
    );
    if (saleUnits.size === 0) return rows;

    return rows.map((row) => {
      const info = saleUnits.get(row.product_id);
      if (!info) return row;

      const onHand = formatAggregateQuantity(row.quantity_on_hand, info);
      const factor = saleUnitScaleFactor(info);

      return {
        ...row,
        quantity_on_hand: onHand.value,
        quantity_reserved: formatAggregateQuantity(
          row.quantity_reserved,
          info,
        ).value,
        quantity_available: formatAggregateQuantity(
          row.quantity_available,
          info,
        ).value,
        reorder_point: formatAggregateQuantity(row.reorder_point, info).value,
        cost_per_unit:
          factor > 1 ? Number((row.cost_per_unit * factor).toFixed(4)) : row.cost_per_unit,
        unit: onHand.suffix,
      };
    });
  }

  private async buildLowStockRows(
    query: InventoryAnalyticsQueryDto,
  ): Promise<LowStockReportRow[]> {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    // QUI-1086: quantities and value from the same snapshot as the Resumen.
    const settings = await this.loadMergedSettings();
    const snapshot = await this.loadProductStockSnapshot(query.location_id);
    const products = await this.prisma.products.findMany({
      where: {
        store_id: context.store_id,
        state: 'active',
        track_inventory: true,
        ...(query.category_id !== undefined && {
          product_categories: { some: { category_id: query.category_id } },
        }),
      },
      select: {
        id: true,
        name: true,
        sku: true,
        product_images: { select: { image_url: true }, take: 1 },
        product_categories: {
          ...(query.category_id !== undefined && {
            where: { category_id: query.category_id },
          }),
          select: { categories: { select: { id: true, name: true } } },
          orderBy: { category_id: 'asc' },
          take: 1,
        },
        min_stock_level: true,
        reorder_point: true,
      },
      orderBy: { id: 'asc' },
    });

    const rows: LowStockReportRow[] = products
      .filter(
        (product) =>
          classifyStockStatus(
            snapshot.get(product.id)?.quantity ?? 0,
            resolveProductLowStockThreshold(settings, product),
          ) !== 'in_stock',
      )
      .map((product): LowStockReportRow => {
        const stock = snapshot.get(product.id);
        const qty = stock?.quantity ?? 0;
        return {
          product_id: product.id,
          product_name: product.name,
          sku: product.sku,
          image_url: product.product_images?.[0]?.image_url ?? null,
          category_id: product.product_categories?.[0]?.categories?.id ?? null,
          category_name: product.product_categories?.[0]?.categories?.name ?? null,
          quantity_available: qty,
          stock_quantity: qty,
          min_stock_level: Number(product.min_stock_level ?? 0),
          reorder_point: resolveProductLowStockThreshold(settings, product),
          stock_value_at_risk: round2(stock?.value ?? 0),
          has_cost: (stock?.units_without_cost ?? 0) === 0,
          days_of_stock: null,
          status: qty === 0 ? 'out_of_stock' : 'low_stock',
        };
      });

    const direction = query.sort_direction === 'desc' ? -1 : 1;
    return rows.sort((a, b) => {
      const comparison = query.sort_by === 'name'
        ? a.product_name.localeCompare(b.product_name, 'es')
        : a.stock_quantity - b.stock_quantity;
      return comparison * direction || a.product_id - b.product_id;
    });
  }

  async getLowStockAlerts(query: InventoryAnalyticsQueryDto) {
    const rows = await this.buildLowStockRows(query);
    if (query.page !== undefined && query.limit !== undefined) {
      const page = query.page;
      const limit = query.limit;
      return {
        data: rows.slice((page - 1) * limit, page * limit),
        meta: {
          pagination: { total: rows.length, page, limit, total_pages: Math.ceil(rows.length / limit) },
          totals: calculateLowStockTotals(rows),
        },
      };
    }
    // Preserve the non-paginated screen contract; export never applies this cap.
    return rows.slice(0, query.limit || 100);
  }

  /** Complete current snapshot, with the same filters, projection and order as the screen. */
  async getLowStockForExport(query: InventoryAnalyticsQueryDto): Promise<LowStockReportRow[]> {
    return this.buildLowStockRows(query);
  }

  private async loadMergedSettings(): Promise<StoreSettings> {
    const row = await this.prisma.store_settings.findFirst({
      select: { settings: true },
    });
    return mergeStoreSettingsWithDefaults(row?.settings);
  }

  /**
   * QUI-550: Inventario agrupado por proveedor via `supplier_products`.
   * Para cada proveedor con productos en la tienda calcula:
   *   - product_count: cantidad de productos vinculados
   *   - total_units_on_hand: existencias en mano
   *   - total_units_reserved: unidades reservadas
   *   - total_units_available: existencias disponibles
   *   - total_stock_value: valor total de existencias (stock * costo unitario)
   *   - avg_unit_cost: costo unitario promedio del inventario del proveedor
   *   - top_product_name: producto con mayor valor monetario de stock
   */
  private async buildInventoryBySupplierRows(
    query: InventoryBySupplierQueryDto,
  ): Promise<{
    rows: InventoryBySupplierRow[];
    totals: InventoryBySupplierTotals;
  }> {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context.organization_id) {
      throw new ForbiddenException('Store context required');
    }
    const storeId = context.store_id;
    const organizationId = context.organization_id;

    const links = await this.prisma.supplier_products.findMany({
      where: {
        suppliers: {
          organization_id: organizationId,
          state: 'active',
          supplier_category: 'goods',
          OR: [{ store_id: storeId }, { store_id: null }],
          ...(query.supplier_id ? { id: query.supplier_id } : {}),
        },
        products: {
          store_id: storeId,
          state: 'active',
          track_inventory: true,
        },
      },
      select: {
        supplier_id: true,
        product_id: true,
        cost_per_unit: true,
        is_preferred: true,
        suppliers: {
          select: {
            id: true,
            name: true,
            code: true,
            tax_id: true,
            verification_digit: true,
          },
        },
        products: {
          select: {
            id: true,
            name: true,
            sku: true,
            stock_quantity: true,
            cost_price: true,
          },
        },
      },
      take: 10000,
    });

    // Tier 1: Links from explicit catalog (supplier_products)
    const combinedLinks: Array<{
      supplier_id: number;
      product_id: number;
      cost_per_unit: number | null;
      is_preferred?: boolean;
      suppliers: {
        id: number;
        name: string;
        code: string | null;
        tax_id: string | null;
        verification_digit: string | null;
      };
      products: {
        id: number;
        name: string;
        sku: string | null;
        stock_quantity: number | null;
        cost_price: any;
      };
    }> = links ? [...(links as any)] : [];

    const productsWithSupplier = new Set<number>(
      combinedLinks.map((l) => l.product_id),
    );

    // Tier 2: Supplier links derived from purchase orders (committed purchases: approved, partial, received)
    // For products without an explicit supplier_products assignment in this store.
    try {
      const untyped = (this.prisma as any).withoutScope() as {
        $queryRaw: <T>(query: any) => Promise<T>;
      };
      const poRows = await untyped.$queryRaw<
        Array<{
          supplier_id: number;
          product_id: number;
          cost_per_unit: string | number | null;
          s_id: number;
          s_name: string;
          s_code: string | null;
          s_tax_id: string | null;
          s_verification_digit: string | null;
          p_id: number;
          p_name: string;
          p_sku: string | null;
          p_stock_quantity: string | number | null;
          p_cost_price: string | number | null;
        }>
      >(Prisma.sql`
        SELECT DISTINCT ON (poi.product_id)
          po.supplier_id          AS supplier_id,
          poi.product_id         AS product_id,
          poi.unit_cost          AS cost_per_unit,
          s.id                   AS s_id,
          s.name                 AS s_name,
          s.code                 AS s_code,
          s.tax_id               AS s_tax_id,
          s.verification_digit   AS s_verification_digit,
          p.id                   AS p_id,
          p.name                 AS p_name,
          p.sku                  AS p_sku,
          p.stock_quantity       AS p_stock_quantity,
          p.cost_price           AS p_cost_price
        FROM purchase_order_items poi
        INNER JOIN purchase_orders po ON po.id = poi.purchase_order_id
        INNER JOIN suppliers s ON s.id = po.supplier_id
        INNER JOIN inventory_locations il ON il.id = po.location_id
        INNER JOIN products p ON p.id = poi.product_id
        WHERE il.store_id = ${storeId}
          AND po.organization_id = ${organizationId}
          AND po.status IN (${sqlStateList(PURCHASE_COMMITTED_STATES)})
          AND s.state = 'active'
          AND s.supplier_category = 'goods'
          AND (s.store_id = ${storeId} OR s.store_id IS NULL)
          AND p.store_id = ${storeId}
          AND p.state = 'active'
          AND p.track_inventory = true
          ${query.supplier_id ? Prisma.sql`AND po.supplier_id = ${query.supplier_id}` : Prisma.empty}
        ORDER BY poi.product_id, po.created_at DESC
      `);

      if (Array.isArray(poRows)) {
        for (const r of poRows) {
          const pid = Number(r.product_id);
          if (!productsWithSupplier.has(pid)) {
            productsWithSupplier.add(pid);
            combinedLinks.push({
              supplier_id: Number(r.supplier_id),
              product_id: pid,
              cost_per_unit:
                r.cost_per_unit != null ? Number(r.cost_per_unit) : null,
              is_preferred: false,
              suppliers: {
                id: Number(r.s_id),
                name: r.s_name,
                code: r.s_code,
                tax_id: r.s_tax_id,
                verification_digit: r.s_verification_digit,
              },
              products: {
                id: Number(r.p_id),
                name: r.p_name,
                sku: r.p_sku,
                stock_quantity:
                  r.p_stock_quantity != null ? Number(r.p_stock_quantity) : 0,
                cost_price: r.p_cost_price != null ? Number(r.p_cost_price) : 0,
              },
            });
          }
        }
      }
    } catch {
      // Fallback for mocked testing or environments without raw purchase_orders query
    }

    if (combinedLinks.length === 0) {
      return {
        rows: [],
        totals: {
          product_count: 0,
          total_units_on_hand: 0,
          total_units_reserved: 0,
          total_units_available: 0,
          total_stock_value: 0,
        },
      };
    }

    const productIds = Array.from(new Set(combinedLinks.map((l) => l.product_id)));
    const stockByProduct = new Map<
      number,
      {
        on_hand: number;
        reserved: number;
        available: number;
        cost_per_unit: number;
      }
    >();

    try {
      if (productIds.length > 0) {
        const untyped = (this.prisma as any).withoutScope() as {
          $queryRaw: <T>(query: any) => Promise<T>;
        };
        const stockRows = await untyped.$queryRaw<
          Array<{
            product_id: number;
            on_hand: string | number;
            reserved: string | number;
            available: string | number;
            cost_per_unit: string | number;
          }>
        >(Prisma.sql`
          SELECT
            sl.product_id AS product_id,
            COALESCE(SUM(sl.quantity_on_hand), 0)::int AS on_hand,
            COALESCE(SUM(sl.quantity_reserved), 0)::int AS reserved,
            COALESCE(SUM(sl.quantity_available), 0)::int AS available,
            CASE WHEN SUM(sl.quantity_on_hand) > 0
                 THEN SUM(sl.quantity_on_hand * COALESCE(sl.cost_per_unit, 0)) / SUM(sl.quantity_on_hand)
                 ELSE 0::decimal
            END AS cost_per_unit
          FROM stock_levels sl
          INNER JOIN inventory_locations il ON il.id = sl.location_id
          WHERE il.store_id = ${storeId}
            AND il.organization_id = ${organizationId}
            AND sl.product_id IN (${Prisma.join(productIds)})
          GROUP BY sl.product_id
        `);

        if (Array.isArray(stockRows)) {
          for (const r of stockRows) {
            stockByProduct.set(Number(r.product_id), {
              on_hand: Number(r.on_hand),
              reserved: Number(r.reserved),
              available: Number(r.available),
              cost_per_unit: Number(r.cost_per_unit),
            });
          }
        }
      }
    } catch {
      // Fallback for mocked testing or environments without raw stock_levels query
    }

    const supplierBuckets = new Map<
      number,
      {
        supplier_id: number;
        supplier_name: string;
        supplier_document: string;
        product_count: number;
        total_units_on_hand: number;
        total_units_reserved: number;
        total_units_available: number;
        total_stock_value: number;
        top_product_name: string;
        top_product_value: number;
      }
    >();

    for (const link of combinedLinks) {
      const sup = (link as any).suppliers ?? (link as any).supplier;
      if (!sup) continue;

      let bucket = supplierBuckets.get(link.supplier_id);
      if (!bucket) {
        const doc = sup.tax_id
          ? sup.verification_digit
            ? `${sup.tax_id}-${sup.verification_digit}`
            : sup.tax_id
          : sup.code ?? '';

        bucket = {
          supplier_id: link.supplier_id,
          supplier_name: sup.name,
          supplier_document: doc,
          product_count: 0,
          total_units_on_hand: 0,
          total_units_reserved: 0,
          total_units_available: 0,
          total_stock_value: 0,
          top_product_name: '',
          top_product_value: -1,
        };
        supplierBuckets.set(link.supplier_id, bucket);
      }

      const prod = (link as any).products ?? (link as any).product;
      const snapshot = prod ? stockByProduct.get(prod.id) : undefined;

      const onHand = snapshot ? snapshot.on_hand : Number(prod?.stock_quantity ?? 0);
      const reserved = snapshot ? snapshot.reserved : 0;
      const available = snapshot ? snapshot.available : Math.max(0, onHand - reserved);

      // Cost resolution: stock_levels -> supplier_products -> product.cost_price -> 0
      let unitCost = 0;
      if (snapshot && snapshot.cost_per_unit > 0) {
        unitCost = snapshot.cost_per_unit;
      } else if (link.cost_per_unit != null && Number(link.cost_per_unit) > 0) {
        unitCost = Number(link.cost_per_unit);
      } else if (prod?.cost_price != null && Number(prod.cost_price) > 0) {
        unitCost = Number(prod.cost_price);
      }

      const productStockValue = onHand * unitCost;

      bucket.product_count += 1;
      bucket.total_units_on_hand += onHand;
      bucket.total_units_reserved += reserved;
      bucket.total_units_available += available;
      bucket.total_stock_value += productStockValue;

      const prodName = prod?.name ?? '';
      if (
        productStockValue > bucket.top_product_value ||
        (productStockValue === bucket.top_product_value &&
          (!bucket.top_product_name || prodName.localeCompare(bucket.top_product_name) < 0))
      ) {
        bucket.top_product_name = prodName;
        bucket.top_product_value = productStockValue;
      }
    }

    const searchTerm = query.search ? query.search.trim().toLowerCase() : '';

    let rows: InventoryBySupplierRow[] = Array.from(supplierBuckets.values())
      .map((b) => {
        const avgUnitCost =
          b.total_units_on_hand > 0
            ? Math.round((b.total_stock_value / b.total_units_on_hand) * 100) / 100
            : 0;

        return {
          supplier_id: b.supplier_id,
          supplier_name: b.supplier_name,
          supplier_document: b.supplier_document,
          product_count: b.product_count,
          total_units_on_hand: b.total_units_on_hand,
          total_units_reserved: b.total_units_reserved,
          total_units_available: b.total_units_available,
          total_stock_value: Math.round(b.total_stock_value * 100) / 100,
          avg_unit_cost: avgUnitCost,
          top_product_name: b.top_product_name,
        };
      })
      .filter((r) => {
        if (!searchTerm) return true;
        return (
          r.supplier_name.toLowerCase().includes(searchTerm) ||
          r.supplier_document.toLowerCase().includes(searchTerm)
        );
      })
      .sort(
        (a, b) =>
          b.total_stock_value - a.total_stock_value ||
          a.supplier_name.localeCompare(b.supplier_name),
      );

    const totals: InventoryBySupplierTotals = rows.reduce(
      (acc, r) => ({
        product_count: acc.product_count + r.product_count,
        total_units_on_hand: acc.total_units_on_hand + r.total_units_on_hand,
        total_units_reserved: acc.total_units_reserved + r.total_units_reserved,
        total_units_available: acc.total_units_available + r.total_units_available,
        total_stock_value:
          Math.round((acc.total_stock_value + r.total_stock_value) * 100) / 100,
      }),
      {
        product_count: 0,
        total_units_on_hand: 0,
        total_units_reserved: 0,
        total_units_available: 0,
        total_stock_value: 0,
      },
    );

    return { rows, totals };
  }

  async getInventoryBySupplier(query: InventoryBySupplierQueryDto) {
    const { rows, totals } = await this.buildInventoryBySupplierRows(query);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 50));
    const total = rows.length;
    const totalPages = Math.ceil(total / limit) || 1;
    const offset = (page - 1) * limit;
    const paginatedRows = rows.slice(offset, offset + limit);

    return {
      data: paginatedRows,
      meta: {
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
          hasPreviousPage: page > 1,
        },
        totals,
      },
    };
  }

  async getInventoryBySupplierForExport(query: InventoryBySupplierQueryDto) {
    return this.buildInventoryBySupplierRows(query);
  }

  /**
   * Movements log (QUI-618): what moved, how much, from where to where, who,
   * why and when. `date` is the raw instant; the UI formats it in the store
   * timezone. Same filter as the export ({@link buildMovementLogWhere}).
   */
  async getStockMovements(
    query: InventoryAnalyticsQueryDto,
  ): Promise<StockMovementsResult> {
    const storeId = this.requireStoreId();
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const { startDate, endDate } = parseDateRange(query, tz);
    const where = this.buildMovementLogWhere(query, storeId, startDate, endDate);

    if (query.page !== undefined && query.limit !== undefined) {
      const page = query.page;
      const limit = query.limit;
      const totalCount = await this.prisma.inventory_movements.count({ where });

      const movements = await this.prisma.inventory_movements.findMany({
        where,
        include: MOVEMENT_LOG_INCLUDE,
        orderBy: MOVEMENT_LOG_ORDER,
        skip: (page - 1) * limit,
        take: limit,
      });

      return {
        data: movements.map(toStockMovementRow),
        meta: {
          pagination: {
            total: totalCount,
            page,
            limit,
            total_pages: Math.ceil(totalCount / limit),
          },
        },
      };
    }

    // Non-paginated (retrocompatible): the newest `limit` rows. One extra row
    // is read to tell "there is more" apart from "exactly `limit`" without a
    // COUNT, so the cut is signalled instead of silent.
    const limit = query.limit || MOVEMENT_LOG_DEFAULT_LIMIT;
    const movements = await this.prisma.inventory_movements.findMany({
      where,
      include: MOVEMENT_LOG_INCLUDE,
      orderBy: MOVEMENT_LOG_ORDER,
      take: limit + 1,
    });

    return {
      data: movements.slice(0, limit).map(toStockMovementRow),
      meta: { limit, truncated: movements.length > limit },
    };
  }

  /**
   * Filter of the movements log, shared by the screen and the export so the
   * file holds the same rows the table shows (QUI-618).
   *  - Window: `created_at` is an INSTANT (UTC) -> `parseDateRange(query, tz)`.
   *  - Store: the exact predicate StorePrismaService registers for
   *    `inventory_movements`, made explicit. Having the same shape, the scope
   *    extension sees it as equal and does not add it twice (mergeScopedWhere).
   *  - Location: the same `from_location_id = X OR to_location_id = X` that
   *    getMovementSummary/getMovementTrends apply. It lives inside `AND` so it
   *    cannot collide with the store `OR`. It only narrows the store rows.
   */
  private buildMovementLogWhere(
    query: InventoryAnalyticsQueryDto,
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Prisma.inventory_movementsWhereInput {
    return {
      created_at: { gte: startDate, lte: endDate },
      ...(query.movement_type && {
        movement_type: query.movement_type as movement_type_enum,
      }),
      OR: [
        { products: { store_id: storeId } },
        { from_location: { store_id: storeId } },
        { to_location: { store_id: storeId } },
      ],
      ...(query.location_id != null && {
        AND: [
          {
            OR: [
              { from_location_id: query.location_id },
              { to_location_id: query.location_id },
            ],
          },
        ],
      }),
    };
  }

  /** Store of the request; the movements log never runs without one. */
  private requireStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return storeId;
  }

  /**
   * Valuation of the CURRENT STORE's inventory: only locations whose
   * `store_id` is the request store.
   *
   * QUI-553: when operating_scope = ORGANIZATION this used to drop the store
   * filter entirely, so the store panel valued every store's stock plus the
   * org-level central warehouse (`inventory_locations.store_id = NULL`). That
   * contradicts `enforceLocationAccess({ allowCentral: false })`, which forbids
   * a store-scoped caller from reaching the central warehouse. The store filter
   * now applies in every scope; consolidated valuation lives in
   * /organization/reports/inventory/*.
   */
  async getInventoryValuation(query: InventoryAnalyticsQueryDto) {
    const context = this.requireStoreContext();
    const asOf = (query as any).as_of ? new Date((query as any).as_of) : null;

    if (asOf) {
      // withoutScope(): the snapshot read reinstates the store filter itself.
      return this.getHistoricalInventoryValuation(
        this.prisma.withoutScope() as any,
        {
          organizationId: context.organization_id,
          storeId: context.store_id,
          locationId: query.location_id,
          asOf,
        },
      );
    }

    // QUI-616: same reader (and value rule) as getInventorySummary(), so the
    // Resumen de Inventario total is identical to this one.
    const stockRows = await this.loadCurrentValuedStockRows(
      context,
      query.location_id,
    );

    // Aggregate by location
    const locationMap = new Map<
      number,
      {
        name: string;
        quantity: number;
        value: number;
        unauditable_quantity: number;
      }
    >();
    let totalValue = 0;
    let totalQuantity = 0;
    // Unidades cuyo valor NO salió de una capa de costo ni de un costo unitario
    // conocido: entraron al total valuadas en cero.
    let unitsWithoutCost = 0;

    for (const row of stockRows) {
      // QUI-619: a row with no cost layer AND no stock_levels.cost_per_unit
      // contributes 0 to the value (never products.cost_price) and rolls its
      // qty into `unauditable_quantity`, so the UI renders "X unidades sin
      // costo registrado — este valor no es auditable" instead of a silent,
      // mixed number. See resolveStockRowValue in the metrics contract.
      const unauditableQty = row.units_without_cost;
      totalValue += row.value;
      totalQuantity += row.quantity;
      if (row.units_without_cost > 0) {
        unitsWithoutCost += row.units_without_cost;
      }

      const existing = locationMap.get(row.location_id) || {
        name: row.location_name,
        quantity: 0,
        value: 0,
        unauditable_quantity: 0,
      };
      existing.quantity += row.quantity;
      existing.value += row.value;
      existing.unauditable_quantity += unauditableQty;
      locationMap.set(row.location_id, existing);
    }

    const rows = Array.from(locationMap.entries())
      .map(([id, data]) => ({
        location_id: id,
        location_name: data.name,
        total_quantity: data.quantity,
        total_value: data.value,
        // QUI-619: rows with no cost layer AND no stock_levels.cost_per_unit
        // contribute 0 to value but roll their qty into unauditable_quantity
        // so the UI can warn instead of presenting a mixed/unauditable
        // number silently.
        unauditable_quantity: data.unauditable_quantity,
        average_cost: data.quantity > 0 ? data.value / data.quantity : 0,
        percentage_of_total:
          totalValue > 0 ? (data.value / totalValue) * 100 : 0,
      }))
      .sort((a, b) => b.total_value - a.total_value);

    return {
      rows,
      /**
       * El total NO es autoritativo cuando parte del físico entró valuado en
       * cero. Sin esta cifra el informe firma como definitivo un valor
       * subestimado, y quien lo lee no tiene forma de distinguir "vale poco" de
       * "no sabemos cuánto vale": los dos se ven idénticos. La cobertura viaja
       * junto al número, nunca aparte.
       */
      coverage: this.buildStockValueCoverage(totalQuantity, unitsWithoutCost),
      totals: {
        total_quantity: totalQuantity,
        total_value: totalValue,
        average_cost: totalQuantity > 0 ? totalValue / totalQuantity : 0,
        total_locations: rows.length,
      },
    };
  }

  async getInventoryAging(query: InventoryAnalyticsQueryDto) {
    const daysThreshold = query.days_threshold || 90;
    const now = new Date();

    const stockLevels = await this.prisma.stock_levels.findMany({
      where: {
        quantity_on_hand: { gt: 0 },
        ...(query.location_id && { location_id: query.location_id }),
      },
      include: {
        products: {
          select: {
            id: true,
            name: true,
            sku: true,
          },
        },
      },
      orderBy: {
        quantity_on_hand: 'desc',
      },
      take: query.limit || 100,
    });

    const productIds = stockLevels.map((level) => level.product_id);
    const lastMovementByProduct =
      productIds.length > 0
        ? await this.prisma.inventory_movements.groupBy({
            by: ['product_id'],
            where: {
              product_id: { in: productIds },
              ...(query.location_id && {
                OR: [
                  { from_location_id: query.location_id },
                  { to_location_id: query.location_id },
                ],
              }),
            },
            _max: {
              created_at: true,
            },
          })
        : [];

    const lastMovementMap = new Map<number | null, Date | null>(
      lastMovementByProduct.map((movement) => [
        movement.product_id,
        movement._max.created_at,
      ]),
    );

    return stockLevels.map((level) => {
      const lastMovementDate = lastMovementMap.get(level.product_id) || null;
      const daysWithoutMovement = lastMovementDate
        ? Math.floor(
            (now.getTime() - lastMovementDate.getTime()) /
              (1000 * 60 * 60 * 24),
          )
        : daysThreshold + 1;

      return {
        product_id: level.product_id,
        product_name: level.products?.name || 'Desconocido',
        sku: level.products?.sku || '',
        quantity_on_hand: Number(level.quantity_on_hand || 0),
        days_without_movement: daysWithoutMovement,
        last_movement_date: lastMovementDate?.toISOString() || null,
        status:
          daysWithoutMovement <= 30
            ? 'active'
            : daysWithoutMovement <= daysThreshold
              ? 'slow'
              : 'dead',
      };
    });
  }

  async getExpiringProducts(query: InventoryAnalyticsQueryDto) {
    const daysThreshold = query.days_threshold || 30;
    const now = new Date();
    const thresholdDate = new Date(now);
    thresholdDate.setUTCDate(thresholdDate.getUTCDate() + daysThreshold);

    const batches = await this.prisma.inventory_batches.findMany({
      where: {
        quantity: { gt: 0 },
        expiration_date: { // tz-audit:ignore — umbral de vencimiento futuro, no ventana de período
          not: undefined,
          lte: thresholdDate,
        },
        ...(query.location_id && { location_id: query.location_id }),
      },
      include: {
        products: {
          select: {
            id: true,
            name: true,
            sku: true,
          },
        },
      },
      orderBy: {
        expiration_date: 'asc',
      },
      take: query.limit || 100,
    });

    return batches.map((batch) => {
      const expirationDate = batch.expiration_date!;
      const daysUntilExpiry = Math.ceil(
        (expirationDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
      );

      return {
        product_id: batch.product_id,
        product_name: batch.products?.name || 'Desconocido',
        sku: batch.products?.sku || '',
        lot_number: batch.batch_number,
        expiration_date: expirationDate.toISOString(),
        quantity: Number(batch.quantity || 0),
        days_until_expiry: daysUntilExpiry,
        status:
          daysUntilExpiry < 0
            ? 'expired'
            : daysUntilExpiry <= 7
              ? 'critical'
              : daysUntilExpiry <= daysThreshold
                ? 'warning'
                : 'ok',
      };
    });
  }

  private async getHistoricalInventoryValuation(
    baseClient: any,
    params: {
      organizationId: number;
      storeId?: number | null;
      locationId?: number;
      asOf: Date;
    },
  ) {
    const snapshots = await baseClient.inventory_valuation_snapshots.findMany({
      where: {
        organization_id: params.organizationId,
        snapshot_at: { lte: params.asOf },
        ...(params.storeId && { store_id: Number(params.storeId) }),
        ...(params.locationId && { location_id: params.locationId }),
      },
      include: {
        inventory_location: {
          select: { id: true, name: true },
        },
      },
      orderBy: { snapshot_at: 'desc' },
    });

    const latestByStockKey = new Map<string, any>();
    for (const snapshot of snapshots) {
      const key = this.getStockKey(
        snapshot.location_id,
        snapshot.product_id,
        snapshot.product_variant_id,
      );
      if (!latestByStockKey.has(key)) latestByStockKey.set(key, snapshot);
    }

    const locationMap = new Map<
      number,
      { name: string; quantity: number; value: number }
    >();
    let totalValue = 0;

    for (const snapshot of latestByStockKey.values()) {
      const locationId = snapshot.location_id;
      const quantity = Number(snapshot.quantity_on_hand || 0);
      const value = Number(snapshot.total_value || 0);
      totalValue += value;

      const existing = locationMap.get(locationId) || {
        name: snapshot.inventory_location?.name || 'Sin ubicación',
        quantity: 0,
        value: 0,
      };
      existing.quantity += quantity;
      existing.value += value;
      locationMap.set(locationId, existing);
    }

    const rows = Array.from(locationMap.entries())
      .map(([id, data]) => ({
        location_id: id,
        location_name: data.name,
        total_quantity: data.quantity,
        total_value: data.value,
        average_cost: data.quantity > 0 ? data.value / data.quantity : 0,
        percentage_of_total:
          totalValue > 0 ? (data.value / totalValue) * 100 : 0,
      }))
      .sort((a, b) => b.total_value - a.total_value);

    const totalQuantity = rows.reduce((sum, r) => sum + r.total_quantity, 0);

    // La valuación histórica lee instantáneas ya valuadas: cada fila trae su
    // `total_value` congelado, así que no hay unidades "sin costo" que detectar
    // aquí. Se devuelve la misma forma que la valuación actual para que quien
    // consume no tenga que preguntar por cuál de los dos caminos vino.
    return {
      rows,
      coverage: {
        ...buildCostCoverage(totalQuantity, 0),
        is_authoritative: true,
      },
      totals: {
        total_quantity: totalQuantity,
        total_value: totalValue,
        average_cost: totalQuantity > 0 ? totalValue / totalQuantity : 0,
        total_locations: rows.length,
      },
    };
  }

  private getStockKey(
    locationId: number,
    productId: number,
    variantId?: number | null,
  ): string {
    return `${locationId}:${productId}:${variantId ?? 'base'}`;
  }

  async getMovementSummary(query: InventoryAnalyticsQueryDto) {
    const context = RequestContextService.getContext();

    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;

    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const { startDate, endDate } = parseDateRange(query, tz);

    // withoutScope() needed: $queryRaw is not available on the scoped client.
    // storeId is validated above and used in the WHERE clause. Cast through
    // a typed handle for $queryRaw<T>: same TS2347 fix as in buildStockLevelRows.
    const untypedMovement = (this.prisma.withoutScope() as any) as {
      $queryRaw: <T>(query: any) => Promise<T>;
    };
    const results = await untypedMovement.$queryRaw<Array<{
      movement_type: string;
      count: bigint;
      total_quantity: any;
    }>>(
      Prisma.sql`
      SELECT
        im.movement_type,
        COUNT(*)::bigint AS count,
        COALESCE(SUM(ABS(im.quantity)), 0) AS total_quantity
      FROM inventory_movements im
      INNER JOIN products p ON p.id = im.product_id
      WHERE p.store_id = ${storeId}
        AND im.created_at >= ${startDate}
        AND im.created_at <= ${endDate}
        ${query.location_id ? Prisma.sql`AND (im.from_location_id = ${query.location_id} OR im.to_location_id = ${query.location_id})` : Prisma.empty}
      GROUP BY im.movement_type
      ORDER BY count DESC
    `);

    const totalCount = results.reduce((sum, r) => sum + Number(r.count), 0);

    return results.map((r) => ({
      movement_type: r.movement_type,
      count: Number(r.count),
      total_quantity: Number(r.total_quantity),
      percentage: totalCount > 0 ? (Number(r.count) / totalCount) * 100 : 0,
    }));
  }

  async getMovementTrends(query: InventoryAnalyticsQueryDto) {
    const granularity = query.granularity || Granularity.DAY;
    const context = RequestContextService.getContext();

    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;

    // Resolve the store timezone ONCE and drive both the date range and the
    // bucketing with it (single source of truth).
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const { startDate, endDate } = parseDateRange(query, tz);

    // Bucket by the store's LOCAL calendar. `localPeriodSql` emits the period as
    // an authoritative TEXT label (to_char(DATE_TRUNC(..., im.created_at AT TIME
    // ZONE 'UTC' AT TIME ZONE tz))); the fill below reproduces the exact same
    // labels by walking the local calendar.
    const periodSql = localPeriodSql('im.created_at', tz, granularity);

    // withoutScope() needed: $queryRaw is not available on the scoped client.
    // storeId is validated above and used in the WHERE clause.
    const results = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{
        period: string;
        stock_in: any;
        stock_out: any;
        adjustments: any;
        transfers: any;
        total: any;
      }>
    >`
      SELECT
        ${periodSql} AS period,
        -- QUI-620: stock_in (positive inflow) and stock_out (negative outflow)
        -- carry their SIGN so net = stock_in + stock_out + adjustments reconciles
        -- with the actual stock_levels change. ABS removed because it erased
        -- the direction of the flow — the dashboard summed "all magnitudes"
        -- and the net was always 0 or positive even when the store bled stock.
        COALESCE(SUM(CASE WHEN im.movement_type IN (${sqlStateList(INBOUND_MOVEMENT_TYPES)}) THEN im.quantity ELSE 0 END), 0) AS stock_in,
        COALESCE(SUM(CASE WHEN im.movement_type IN (${sqlStateList(OUTBOUND_MOVEMENT_TYPES)}) THEN im.quantity ELSE 0 END), 0) AS stock_out,
        COALESCE(SUM(CASE WHEN im.movement_type = 'adjustment' THEN im.quantity ELSE 0 END), 0) AS adjustments,
        -- Transfers move stock between locations but don't change total
        -- stock at the store level — keep ABS here so the net (which the
        -- summary endpoint exposes) doesn't double-count.
        COALESCE(SUM(CASE WHEN im.movement_type = ${TRANSFER_MOVEMENT_TYPE} THEN ABS(im.quantity) ELSE 0 END), 0) AS transfers,
        COALESCE(SUM(im.quantity), 0) AS total
      FROM inventory_movements im
      INNER JOIN products p ON p.id = im.product_id
      WHERE p.store_id = ${storeId}
        AND im.created_at >= ${startDate}
        AND im.created_at <= ${endDate}
        ${query.location_id ? Prisma.sql`AND (im.from_location_id = ${query.location_id} OR im.to_location_id = ${query.location_id})` : Prisma.empty}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const mapped = results.map((r) => ({
      // period is already the authoritative local label from SQL — do NOT
      // re-derive it in JS (that reintroduces the tz-ambiguity bug).
      period: r.period,
      stock_in: Number(r.stock_in),
      stock_out: Number(r.stock_out),
      adjustments: Number(r.adjustments),
      transfers: Number(r.transfers),
      total: Number(r.total),
    }));

    return fillTimeSeries(
      mapped,
      startDate,
      endDate,
      granularity,
      { stock_in: 0, stock_out: 0, adjustments: 0, transfers: 0, total: 0 },
      formatPeriodFromDate,
      tz,
    );
  }

  /**
   * Movements export (QUI-618): the same filter as the screen
   * ({@link buildMovementLogWhere}), read in stable batches by cursor instead
   * of one silent `take`. At {@link MOVEMENT_EXPORT_HARD_LIMIT} it stops and
   * says so with `truncated`, the `getOrdersForExport` contract.
   */
  async getMovementsForExport(
    query: InventoryAnalyticsQueryDto,
  ): Promise<MovementsExportResult> {
    const storeId = this.requireStoreId();
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const { startDate, endDate } = parseDateRange(query, tz);
    const where = this.buildMovementLogWhere(query, storeId, startDate, endDate);

    const movements: MovementLogRecord[] = [];
    let truncated = false;
    let cursorId: number | undefined;

    for (;;) {
      const room = MOVEMENT_EXPORT_HARD_LIMIT - movements.length;
      // Asking for one row past the ceiling tells "rows were left out" apart
      // from "the window holds exactly the ceiling".
      const take = Math.min(MOVEMENT_EXPORT_BATCH_SIZE, room + 1);
      const batch = await this.prisma.inventory_movements.findMany({
        where,
        include: MOVEMENT_LOG_INCLUDE,
        orderBy: MOVEMENT_LOG_ORDER,
        take,
        ...(cursorId !== undefined && { cursor: { id: cursorId }, skip: 1 }),
      });

      if (batch.length > room) {
        movements.push(...batch.slice(0, room));
        truncated = true;
        break;
      }
      movements.push(...batch);
      if (batch.length < take) break;
      cursorId = batch[batch.length - 1].id;
    }

    // Phase B (data correctness): emit RAW values with clear field keys.
    // No Spanish header keys, no `.toISOString().split('T')[0]`, no presentation
    // fallbacks. `created_at` stays a raw Date so the emission phase
    // (ReportBuilder) formats it in the store timezone.
    // Un movimiento se registra en unidades mínimas; el reporte lo cuenta en la
    // unidad de venta del producto para que "entraron 3000" deje de parecer un
    // error de digitación cuando lo que entraron fueron 3 metros.
    const saleUnits = await resolveSaleUnitCodes(
      this.prisma as any,
      movements.map((m) => m.product_id),
    );

    const rows = movements.map((m): MovementExportRow => {
      const info =
        m.product_id != null ? saleUnits.get(Number(m.product_id)) : undefined;
      const qty = formatAggregateQuantity(Number(m.quantity ?? 0), info);
      const reference = resolveMovementReference(m);

      return {
        id: m.id,
        created_at: m.created_at,
        product_id: m.product_id,
        product_name: m.products?.name ?? null,
        sku: m.products?.sku ?? null,
        movement_type: m.movement_type,
        quantity: qty.value,
        unit: qty.suffix,
        from_location: m.from_location?.name ?? null,
        to_location: m.to_location?.name ?? null,
        user_name: m.users?.username ?? null,
        reason: m.reason ?? null,
        reference_id: reference.reference_id,
        reference_type: reference.reference_type,
      };
    });

    return { rows, truncated };
  }

  // ===========================================================================
  // Report: Stock Bajo por Proveedor (CP-low-stock-by-supplier, FB-01..FB-06)
  // ===========================================================================

  /**
   * In-app paginated view of the "Stock Bajo por Proveedor" report.
   *
   * Returns the same row shape as {@link getLowStockBySupplierForExport} but
   * wrapped with the centralized {@link paginatedOrAll} helper so the
   * controller can simply `return` the value without re-implementing the
   * `if (Array.isArray)` branch.
   *
   * Contract: FB-01 (rows), ERR-01 (invalid supplier_id), ERR-02 (invalid
   * status). The cap of 10.000 rows lives in
   * {@link buildLowStockBySupplierRows} and is documented in
   * {@link getLowStockBySupplierForExport}.
   */
  async getLowStockBySupplier(query: LowStockBySupplierQueryDto) {
    this.assertLowStockBySupplierQuery(query);
    await this.assertSupplierExistsForQuery(query.supplier_id);
    const settings = await this.loadMergedSettings();
    const { rows } = await this.buildLowStockBySupplierRows(query, settings);
    return paginatedOrAll(this.responseService, query, rows);
  }

  /**
   * Shape returned by {@link InventoryAnalyticsService.getLowStockBySupplierForExport}.
   *
   * - `rows`     — the COMPLETE, un-paginated row array for the XLSX export.
   *                When `truncated` is true, the LAST entry of `rows` is a
   *                synthetic `aviso` row (every numeric field is `0` or
   *                `null`, every text field is `null` except `product_name`
   *                which carries the warning message). Treat the aviso row
   *                as display-only — it is NOT a product and must never be
   *                counted, summed, or imported.
   * - `truncated` — `true` when the active-inventory product universe hit
   *                 {@link InventoryAnalyticsService.LOW_STOCK_EXPORT_CAP}.
   *                 The controller always renders the footer warning in this
   *                 case; the aviso row in `rows` is the in-sheet marker.
   *
   * Contract: FB-02 (XLSX), ERR-01, ERR-02.
   */
  async getLowStockBySupplierForExport(
    query: LowStockBySupplierQueryDto,
  ): Promise<{ rows: LowStockBySupplierRow[]; truncated: boolean }> {
    const startedAt = Date.now();
    this.logger.debug(
      { query: { ...query } },
      'getLowStockBySupplierForExport start',
    );

    this.assertLowStockBySupplierQuery(query);
    await this.assertSupplierExistsForQuery(query.supplier_id);
    const settings = await this.loadMergedSettings();
    const { rows, truncated } = await this.buildLowStockBySupplierRows(
      query,
      settings,
    );

    if (truncated) {
      // Loud warning: a hit at the cap means a store's dataset is too large
      // to show in one XLSX without narrowing the filters. Easier to spot
      // here in the logs than to chase from a user complaint about a missing
      // product.
      this.logger.warn(
        'getLowStockBySupplierForExport cap reached — dataset may be truncated at 10k rows',
      );
      rows.push(buildLowStockTruncationAvisoRow());
    }

    const elapsedMs = Date.now() - startedAt;
    this.logger.debug(
      { rowCount: rows.length, ms: elapsedMs },
      'getLowStockBySupplierForExport end',
    );

    return { rows, truncated };
  }

  /**
   * Aggregated analytics envelope for the "Stock Bajo por Proveedor"
   * analytics shell view (FB-06). Reuses
   * {@link getLowStockBySupplierForExport} so the rows and the aggregates
   * cannot drift apart — single source of truth for the universe of
   * "low stock by supplier" rows.
   *
   * `history_30d` is omitted when no daily stock snapshot table exists
   * (ADR-2 — confirmed absent in Phase A.2).
   *
   * Contract: FB-06, ERR-05 (date_from > date_to).
   */
  async getLowStockBySupplierAnalytics(
    query: LowStockBySupplierAnalyticsQueryDto,
  ): Promise<LowStockBySupplierAnalyticsEnvelope> {
    // ERR-05: defensive — class-validator already rejects malformed date
    // strings, but the service still has to enforce the ordering invariant.
    // Uses the inherited `date_from` / `date_to` from BaseReportQueryDto
    // (see LowStockBySupplierAnalyticsQueryDto JSDoc).
    if (query.date_from && query.date_to) {
      if (isInvertedRange(query.date_from, query.date_to)) {
        throw new VendixHttpException(ErrorCodes.ANALYTICS_DATE_RANGE_001);
      }
    }
    this.assertLowStockBySupplierQuery(query);
    await this.assertSupplierExistsForQuery(query.supplier_id);
    const settings = await this.loadMergedSettings();
    const { rows } = await this.buildLowStockBySupplierRows(query, settings);
    return this.buildLowStockBySupplierAnalytics(rows);
  }

  // --------------------------- helpers --------------------------------------

  /**
   * Defensive status validation — class-validator already filters at the DTO
   * boundary, but the service must still reject internally-constructed
   * payloads that bypassed the DTO (e.g. tests, internal callers).
   *
   * Emits ERR-02 (`LOW_STOCK_BY_SUPPLIER_002`) on invalid input.
   */
  private assertLowStockBySupplierQuery(query: LowStockBySupplierQueryDto) {
    const validStatuses: ReadonlyArray<LowStockStatusFilter | undefined> = [
      undefined,
      LowStockStatusFilter.LOW_STOCK,
      LowStockStatusFilter.OUT_OF_STOCK,
    ];
    if (!validStatuses.includes(query.status)) {
      throw new VendixHttpException(ErrorCodes.LOW_STOCK_BY_SUPPLIER_002);
    }
  }

  /**
   * Validates that `supplier_id` resolves to an active supplier visible to
   * the current store. Suppliers are org-scoped (`organization_id`) and may
   * belong to a specific store (`store_id`) or be org-wide (`store_id IS
   * NULL`); both are accepted for the user-facing filter.
   *
   * Emits ERR-01 (`LOW_STOCK_BY_SUPPLIER_001`) when the supplier does not
   * exist or does not belong to the current organization. No-op when
   * `supplierId` is undefined.
   */
  private async assertSupplierExistsForQuery(
    supplierId: number | undefined,
  ): Promise<void> {
    if (supplierId === undefined) return;
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    if (!context.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const supplier = await this.prisma.suppliers.findFirst({
      where: {
        id: supplierId,
        organization_id: context.organization_id,
        state: 'active',
        OR: [{ store_id: context.store_id }, { store_id: null }],
      },
      select: { id: true },
    });
    if (!supplier) {
      throw new VendixHttpException(ErrorCodes.LOW_STOCK_BY_SUPPLIER_001);
    }
  }

  /**
   * Builds the COMPLETE, unpaginated row set shared by the in-app view
   * ({@link getLowStockBySupplier}), the XLSX export
   * ({@link getLowStockBySupplierForExport}) and the analytics envelope
   * ({@link getLowStockBySupplierAnalytics}). The cap of 10.000 rows
   * (ADR-5) is enforced here so all three callers stay aligned.
   *
   * Pipeline:
   *  1. Active, inventory-tracked product universe (cap 10.000).
   *  2. Aggregate `stock_levels.quantity_available` per product, filtered
   *     to in-scope locations (ADR-1).
   *  3. Resolve preferred supplier per product (ADR-3, desempate by
   *     `cost_per_unit ASC NULLS LAST`, fallback to cheapest active goods
   *     supplier, then to `null`).
   *  4. Resolve last purchase (commitment + unit_price_net).
   *  5. Resolve days without sale (delivered/finished).
   *  6. Estimate previous stock from 24h movements (ADR-2).
   *  7. Apply user filters (supplier_id, category_id already in WHERE,
   *     status here in memory).
   */
  private async buildLowStockBySupplierRows(
    query: LowStockBySupplierQueryDto,
    settings: StoreSettings,
  ): Promise<{ rows: LowStockBySupplierRow[]; truncated: boolean }> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    if (!context.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;
    const organizationId = context.organization_id;

    // 1. Product universe — capped at 10.000 rows (ADR-5). When the cap is
    // hit (products.length === LOW_STOCK_EXPORT_CAP) the dataset may be
    // truncated; the caller decides whether to emit a footer warning.
    const cap = InventoryAnalyticsService.LOW_STOCK_EXPORT_CAP;
    const productWhere: Prisma.productsWhereInput = {
      state: 'active',
      track_inventory: true,
      ...(query.category_id !== undefined && {
        product_categories: { some: { category_id: query.category_id } },
      }),
    };

    const products = await this.prisma.products.findMany({
      where: productWhere,
      select: {
        id: true,
        name: true,
        sku: true,
        cost_price: true,
        min_stock_level: true,
        reorder_point: true,
        purchase_to_stock_factor: true,
      },
      take: cap,
    });

    const truncated = products.length === cap;
    if (products.length === 0) return { rows: [], truncated: false };

    const productIds = products.map((p) => p.id);
    const now = new Date();
    const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    // 2. Stock levels aggregated per product (ADR-1).
    // `stock_levels` is the auditable source; `products.stock_quantity` is the
    // denormalized mirror and is intentionally avoided here.
    const stockRaw = await (
      this.prisma.withoutScope() as {
        $queryRaw: <T>(query: any) => Promise<T>;
      }
    ).$queryRaw<Array<{ product_id: number; current_stock: string | number }>>(
      Prisma.sql`
        SELECT sl.product_id AS product_id,
               COALESCE(SUM(sl.quantity_available), 0)::decimal AS current_stock
        FROM stock_levels sl
        INNER JOIN inventory_locations il ON il.id = sl.location_id
        WHERE il.store_id = ${storeId}
          AND il.is_central_warehouse = false
          AND sl.product_id IN (${Prisma.join(productIds)})
        GROUP BY sl.product_id
      `,
    );
    const stockByProduct = new Map<number, number>();
    for (const row of stockRaw) {
      stockByProduct.set(Number(row.product_id), Number(row.current_stock));
    }

    // 3. Preferred supplier per product (ADR-3) — two passes.
    //    Pass A: pick the cheapest preferred (is_preferred=true) active goods
    //    supplier. Pass B: fallback to the cheapest active goods supplier if
    //    the product had no preferred link. Final bucket: products with no
    //    active goods supplier at all show `supplier_id = null`.
    const supplierRaw = await (
      this.prisma.withoutScope() as {
        $queryRaw: <T>(query: any) => Promise<T>;
      }
    ).$queryRaw<
      Array<{
        product_id: number;
        supplier_id: number;
        supplier_name: string;
        supplier_sku: string | null;
        cost_per_unit: string | number | null;
        is_preferred: boolean;
      }>
    >(Prisma.sql`
      SELECT DISTINCT ON (sp.product_id)
        sp.product_id           AS product_id,
        sp.supplier_id          AS supplier_id,
        s.name                  AS supplier_name,
        sp.supplier_sku         AS supplier_sku,
        sp.cost_per_unit        AS cost_per_unit,
        sp.is_preferred         AS is_preferred
      FROM supplier_products sp
      INNER JOIN suppliers s ON s.id = sp.supplier_id
      WHERE sp.product_id IN (${Prisma.join(productIds)})
        AND s.state = 'active'
        AND s.supplier_category = 'goods'
        AND s.organization_id = ${organizationId}
        AND (s.store_id = ${storeId} OR s.store_id IS NULL)
      ORDER BY sp.product_id, sp.is_preferred DESC, sp.cost_per_unit ASC NULLS LAST
    `);

    const supplierByProduct = new Map<
      number,
      {
        supplier_id: number;
        supplier_name: string;
        supplier_sku: string | null;
        cost_per_unit: number | null;
      }
    >();
    // First populate preferred links (already DISTINCT ON with is_preferred DESC).
    for (const row of supplierRaw) {
      if (!row.is_preferred) continue;
      supplierByProduct.set(Number(row.product_id), {
        supplier_id: row.supplier_id,
        supplier_name: row.supplier_name,
        supplier_sku: row.supplier_sku,
        cost_per_unit:
          row.cost_per_unit !== null ? Number(row.cost_per_unit) : null,
      });
    }
    // Fallback: cheapest active goods supplier for products without a
    // preferred link (ADR-3).
    for (const row of supplierRaw) {
      const pid = Number(row.product_id);
      if (supplierByProduct.has(pid)) continue;
      supplierByProduct.set(pid, {
        supplier_id: row.supplier_id,
        supplier_name: row.supplier_name,
        supplier_sku: row.supplier_sku,
        cost_per_unit:
          row.cost_per_unit !== null ? Number(row.cost_per_unit) : null,
      });
    }

    // 4. Last purchase per product (commitment + unit_price_net).
    //
    // Cross-store guard: purchase_orders.location_id points at an
    // inventory_location row; the row carries the owning store_id. We join
    // through inventory_locations and require pol.store_id = context.store_id
    // so a sibling store of the same organization cannot be picked as
    // "última compra" for this store's products. Same pattern the stock_levels
    // pass uses (`inventory_locations.store_id = ${storeId}`), so the universe
    // stays coherent across steps 2 and 4. Audit finding: without this JOIN,
    // a store with no committed purchases of its own still received a
    // last_purchase_date / last_purchase_cost / last_purchase_po_number taken
    // from a sister store's PO — silent cross-tenant leak.
    const purchaseRaw = await (
      this.prisma.withoutScope() as {
        $queryRaw: <T>(query: any) => Promise<T>;
      }
    ).$queryRaw<
      Array<{
        product_id: number;
        last_purchase_date: Date;
        last_purchase_cost: string | number | null;
        last_purchase_po_number: string;
      }>
    >(Prisma.sql`
      SELECT DISTINCT ON (poi.product_id)
        poi.product_id       AS product_id,
        po.created_at        AS last_purchase_date,
        poi.unit_price_net   AS last_purchase_cost,
        po.order_number      AS last_purchase_po_number
      FROM purchase_order_items poi
      INNER JOIN purchase_orders po
        ON po.id = poi.purchase_order_id
      INNER JOIN inventory_locations pol
        ON pol.id = po.location_id
        AND pol.store_id = ${storeId}
      WHERE poi.product_id IN (${Prisma.join(productIds)})
        AND po.status IN (${sqlStateList(PURCHASE_COMMITTED_STATES)})
        AND po.organization_id = ${organizationId}
      ORDER BY poi.product_id, po.created_at DESC
    `);
    const purchaseByProduct = new Map<
      number,
      {
        last_purchase_date: Date;
        last_purchase_cost: number | null;
        last_purchase_po_number: string;
      }
    >();
    for (const row of purchaseRaw) {
      purchaseByProduct.set(Number(row.product_id), {
        last_purchase_date: row.last_purchase_date,
        last_purchase_cost:
          row.last_purchase_cost !== null
            ? Number(row.last_purchase_cost)
            : null,
        last_purchase_po_number: row.last_purchase_po_number,
      });
    }

    // 5. Days without sale per product (delivered/finished, store-scoped).
    const saleRaw = await (
      this.prisma.withoutScope() as {
        $queryRaw: <T>(query: any) => Promise<T>;
      }
    ).$queryRaw<Array<{ product_id: number; last_sale: Date }>>(
      Prisma.sql`
        SELECT oi.product_id AS product_id,
               MAX(o.created_at) AS last_sale
        FROM order_items oi
        INNER JOIN orders o ON o.id = oi.order_id
        WHERE oi.product_id IN (${Prisma.join(productIds)})
          AND o.store_id = ${storeId}
          AND o.state IN (${sqlStateList(COMPLETED_SALE_STATES)})
          AND oi.product_id IS NOT NULL
        GROUP BY oi.product_id
      `,
    );
    const lastSaleByProduct = new Map<number, Date>();
    for (const row of saleRaw) {
      lastSaleByProduct.set(Number(row.product_id), row.last_sale);
    }

    // 6. 24h movements to estimate previous stock (ADR-2).
    //    `im.quantity` is the UNSIGNED magnitude (stock-level-manager writes
    //    `Math.abs(quantity_change)`). We must apply the sign here based on
    //    movement_type, matching the pattern in {@link getMovementTrends}.
    //    Without the CASE, the SUM would add outbound magnitudes as if they
    //    were inbound and invert the delta — blocker audit #2.
    const movementRaw = await (
      this.prisma.withoutScope() as {
        $queryRaw: <T>(query: any) => Promise<T>;
      }
    ).$queryRaw<Array<{ product_id: number; net: string | number }>>(
      Prisma.sql`
        SELECT im.product_id AS product_id,
               COALESCE(SUM(
                 CASE
                   WHEN im.movement_type IN (${sqlStateList([...INBOUND_MOVEMENT_TYPES])})
                     THEN im.quantity
                   WHEN im.movement_type IN (${sqlStateList([...OUTBOUND_MOVEMENT_TYPES])})
                     THEN -im.quantity
                   ELSE 0
                 END
               ), 0)::decimal AS net
        FROM inventory_movements im
        WHERE im.product_id IN (${Prisma.join(productIds)})
          AND im.created_at >= ${since24h}
          AND im.created_at <= ${now}
          AND im.movement_type IN (
            ${sqlStateList([...INBOUND_MOVEMENT_TYPES, ...OUTBOUND_MOVEMENT_TYPES])}
          )
        GROUP BY im.product_id
      `,
    );
    const netMovementByProduct = new Map<number, number>();
    for (const row of movementRaw) {
      netMovementByProduct.set(Number(row.product_id), Number(row.net));
    }

    // 7. Build the rows in memory. The threshold filter is applied HERE
    //    (after the cap, so the universe is bounded first, but only rows
    //    that qualify as low-stock are emitted). Without this guard, the
    //    report would return every active product — blocker audit #1.
    const rows: LowStockBySupplierRow[] = [];
    for (const product of products) {
      const currentStock = stockByProduct.get(product.id) ?? 0;
      const threshold = resolveProductLowStockThreshold(settings, product);
      // Threshold gate: skip products whose stock is at or above the
      // threshold (i.e. NOT low-stock). The status flag below is only
      // emitted for rows that survive this check.
      if (currentStock > threshold) continue;
      const status: LowStockBySupplierRow['status'] =
        currentStock === 0 ? 'out_of_stock' : 'low_stock';

      const supplier = supplierByProduct.get(product.id);
      const purchase = purchaseByProduct.get(product.id);
      const lastSale = lastSaleByProduct.get(product.id);
      const net24h = netMovementByProduct.get(product.id);

      let previousStock: number | null = null;
      let previousStockSource: LowStockBySupplierRow['previous_stock_source'] =
        'na';
      let delta: number | null = null;
      if (net24h !== undefined) {
        previousStock = currentStock - net24h;
        previousStockSource = 'estimated';
        delta = currentStock - previousStock;
      }

      const unitsPerPackage = product.purchase_to_stock_factor ?? 1;

      rows.push({
        product_id: product.id,
        product_name: product.name,
        sku: product.sku ?? null,
        current_stock: currentStock,
        previous_stock: previousStock,
        previous_stock_source: previousStockSource,
        delta: delta,
        min_threshold: threshold,
        status,
        supplier_id: supplier?.supplier_id ?? null,
        supplier_name: supplier?.supplier_name ?? 'Sin proveedor asignado',
        supplier_sku: supplier?.supplier_sku ?? null,
        last_purchase_date: purchase?.last_purchase_date ?? null,
        last_purchase_cost: purchase?.last_purchase_cost ?? null,
        last_purchase_po_number: purchase?.last_purchase_po_number ?? null,
        days_without_sale:
          lastSale !== undefined
            ? Math.floor(
                (now.getTime() - lastSale.getTime()) / (1000 * 60 * 60 * 24),
              )
            : null,
        units_per_package: unitsPerPackage,
      });
    }

    // Apply user filters AFTER the join (status, supplier_id, without_supplier).
    // `category_id` was already pushed into the products WHERE clause above.
    let filtered = rows;
    if (query.status === LowStockStatusFilter.LOW_STOCK) {
      filtered = filtered.filter(
        (r) => r.status === 'low_stock' && r.current_stock > 0,
      );
    } else if (query.status === LowStockStatusFilter.OUT_OF_STOCK) {
      filtered = filtered.filter((r) => r.status === 'out_of_stock');
    }
    if (query.supplier_id !== undefined) {
      filtered = filtered.filter(
        (r) => r.supplier_id === query.supplier_id,
      );
    } else if (query.without_supplier === true) {
      // Major R2-M7: drill-down on the analytics chart's "Sin proveedor"
      // bucket. Mutually exclusive with `supplier_id` (handled by the
      // `else if`).
      filtered = filtered.filter((r) => r.supplier_id === null);
    }

    return { rows: filtered, truncated };
  }

  /**
   * Aggregates the row set into the analytics envelope (FB-06).
   * - `kpis`: counts + value-at-risk + average days without sale.
   * - `by_supplier`: GROUP BY supplier (including the `null` bucket).
   * - `by_category`: re-reads the products→categories mapping once (the row
   *   set already carries the supplier pivot but NOT the category pivot).
   * - `top_critical`: top 10 by `value_at_risk DESC`, excluding unauditable
   *   rows (cost = null/0) — see {@link buildCostCoverage}.
   * - `history_30d`: OMITTED when no daily snapshot table exists.
   */
  private async buildLowStockBySupplierAnalytics(
    rows: LowStockBySupplierRow[],
  ): Promise<LowStockBySupplierAnalyticsEnvelope> {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;

    // Categories — one query for the category name per row.
    let categoryByProduct = new Map<number, { id: number; name: string }>();
    if (rows.length > 0) {
      const links = await this.prisma.product_categories.findMany({
        where: {
          product_id: { in: rows.map((r) => r.product_id) },
        },
        select: {
          product_id: true,
          categories: { select: { id: true, name: true } },
        },
      });
      for (const link of links) {
        categoryByProduct.set(link.product_id, {
          id: link.categories.id,
          name: link.categories.name,
        });
      }
    }

    // Cost for value_at_risk: prefer supplier_products.cost_per_unit
    // (carried on the row as `cost_per_unit` — but the row doesn't expose
    // it, so we re-read by supplier_id for rows with a supplier).
    const supplierIds = Array.from(
      new Set(
        rows
          .map((r) => r.supplier_id)
          .filter((id): id is number => id !== null),
      ),
    );
    const supplierCostMap = new Map<number, number | null>();
    if (supplierIds.length > 0 && storeId) {
      const links = await (
        this.prisma.withoutScope() as {
          $queryRaw: <T>(query: any) => Promise<T>;
        }
      ).$queryRaw<
        Array<{
          product_id: number;
          supplier_id: number;
          cost_per_unit: string | number | null;
        }>
      >(Prisma.sql`
        SELECT DISTINCT ON (product_id)
          product_id, supplier_id, cost_per_unit
        FROM supplier_products
        WHERE product_id IN (${Prisma.join(rows.map((r) => r.product_id))})
          AND supplier_id IN (${Prisma.join(supplierIds)})
          AND is_preferred = true
        ORDER BY product_id, cost_per_unit ASC NULLS LAST
      `);
      for (const link of links) {
        supplierCostMap.set(
          link.product_id,
          link.cost_per_unit !== null ? Number(link.cost_per_unit) : null,
        );
      }
    }

    // Per-row enriched view (category + auditable cost).
    type EnrichedRow = LowStockBySupplierRow & {
      category_id: number | null;
      category_name: string;
      value_at_risk: number | null;
      unauditable: boolean;
    };
    // Cost resolution must reject null, undefined AND NaN/Infinity. A loose
    // `cost !== null` check used to let `undefined` slip through (when the
    // preferred-supplier map has no entry for the product) — `current_stock *
    // undefined` yields NaN, which then poisoned the KPI sum (NaN →
    // JSON null → UI "$0"). We use `Number.isFinite` to gate both the
    // multiplication and the later accumulator, so any non-finite value
    // re-routes to `unauditable` / `unitsWithoutCost` instead of propagating.
    const isFiniteCost = (v: number | null | undefined): v is number =>
      typeof v === 'number' && Number.isFinite(v);
    const enriched: EnrichedRow[] = rows.map((row) => {
      const cat = categoryByProduct.get(row.product_id);
      const preferredCost = supplierCostMap.get(row.product_id);
      // Fallback cost: re-read product.cost_price for rows without a
      // preferred supplier link.
      const cost =
        preferredCost !== undefined
          ? preferredCost
          : null; // resolved below in a second pass for the fallback case
      return {
        ...row,
        category_id: cat?.id ?? null,
        category_name: cat?.name ?? 'Sin categoría',
        // Cost resolution handled by buildCostCoverage semantics below.
        value_at_risk: isFiniteCost(cost) ? row.current_stock * cost : null,
        unauditable: !isFiniteCost(cost),
      };
    });

    // Fallback pass: re-read product.cost_price for rows with no preferred
    // supplier cost (keeps the value_at_risk auditable when possible).
    const needFallback = enriched.filter((r) => r.value_at_risk === null);
    if (needFallback.length > 0) {
      const fallback = await this.prisma.products.findMany({
        where: {
          id: { in: needFallback.map((r) => r.product_id) },
        },
        select: { id: true, cost_price: true },
      });
      const fallbackMap = new Map<number, number | null>();
      for (const p of fallback) {
        fallbackMap.set(
          p.id,
          p.cost_price !== null ? Number(p.cost_price) : null,
        );
      }
      for (const row of enriched) {
        if (row.value_at_risk !== null) continue;
        const fallbackCost = fallbackMap.get(row.product_id);
        if (isFiniteCost(fallbackCost)) {
          row.value_at_risk = row.current_stock * fallbackCost;
          row.unauditable = false;
        }
      }
    }

    // KPIs.
    let totalLowStock = 0;
    let totalOutOfStock = 0;
    let totalValueAtRisk = 0;
    let daysSum = 0;
    let daysCount = 0;
    let productsWithoutSupplier = 0;
    // Tracks rows whose value_at_risk could not be resolved (no preferred
    // supplier cost AND no product.cost_price fallback). They contribute
    // zero to totalValueAtRisk but roll into cost_coverage so the UI can
    // surface "X productos sin costo registrado — valor no auditable"
    // instead of silently swallowing the gap.
    let unitsWithoutCost = 0;
    for (const r of enriched) {
      if (r.status === 'low_stock') totalLowStock++;
      else if (r.status === 'out_of_stock') totalOutOfStock++;
      // `Number.isFinite` rejects NaN/Infinity; before this guard, a single
      // NaN row would poison the SUM (`NaN + finite = NaN`) and bubble up to
      // the frontend as `null` → KPI rendered as `$0`. Now non-finite values
      // are routed to `unitsWithoutCost` so the cost-coverage UI can surface
      // them instead.
      if (Number.isFinite(r.value_at_risk)) {
        totalValueAtRisk += r.value_at_risk as number;
      } else {
        unitsWithoutCost++;
      }
      if (r.days_without_sale !== null) {
        daysSum += r.days_without_sale;
        daysCount++;
      }
      if (r.supplier_id === null) productsWithoutSupplier++;
    }

    // Cost coverage mirrors the contract used by getInventoryValuation so
    // the UI renders "X / Y con costo conocido" the same way across reports.
    const unitsTotal = enriched.length;
    const costCoverage = buildCostCoverage(unitsTotal, unitsWithoutCost);

    // by_supplier (includes the null bucket as 'Sin proveedor asignado').
    const supplierBuckets = new Map<
      number | null,
      {
        supplier_id: number | null;
        supplier_name: string;
        low_stock_count: number;
        out_of_stock_count: number;
        value_at_risk: number;
      }
    >();
    for (const r of enriched) {
      const key = r.supplier_id;
      const bucket =
        supplierBuckets.get(key) ??
        {
          supplier_id: key,
          supplier_name: r.supplier_name ?? 'Sin proveedor asignado',
          low_stock_count: 0,
          out_of_stock_count: 0,
          value_at_risk: 0,
        };
      if (r.status === 'low_stock') bucket.low_stock_count++;
      else if (r.status === 'out_of_stock') bucket.out_of_stock_count++;
      if (Number.isFinite(r.value_at_risk)) bucket.value_at_risk += r.value_at_risk as number;
      supplierBuckets.set(key, bucket);
    }

    // by_category (includes the null bucket as 'Sin categoría').
    const categoryBuckets = new Map<
      number | null,
      {
        category_id: number | null;
        category_name: string;
        low_stock_count: number;
        out_of_stock_count: number;
      }
    >();
    for (const r of enriched) {
      const key = r.category_id;
      const bucket =
        categoryBuckets.get(key) ??
        {
          category_id: key,
          category_name: r.category_name,
          low_stock_count: 0,
          out_of_stock_count: 0,
        };
      if (r.status === 'low_stock') bucket.low_stock_count++;
      else if (r.status === 'out_of_stock') bucket.out_of_stock_count++;
      categoryBuckets.set(key, bucket);
    }

    // top_critical — top 10 by value_at_risk DESC, excluding unauditable.
    const auditable = enriched.filter(
      (r) => !r.unauditable && Number.isFinite(r.value_at_risk),
    );
    const topCritical = auditable
      .sort((a, b) => (b.value_at_risk as number) - (a.value_at_risk as number))
      .slice(0, 10)
      .map((r) => ({
        product_id: r.product_id,
        product_name: r.product_name,
        sku: r.sku,
        current_stock: r.current_stock,
        min_threshold: r.min_threshold,
        status: r.status,
        supplier_name: r.supplier_name,
        value_at_risk: Math.round((r.value_at_risk as number) * 100) / 100,
      }));

    const envelope: LowStockBySupplierAnalyticsEnvelope = {
      kpis: {
        total_low_stock: totalLowStock,
        total_out_of_stock: totalOutOfStock,
        total_value_at_risk: Math.round(totalValueAtRisk * 100) / 100,
        avg_days_without_sale:
          daysCount > 0 ? Math.round((daysSum / daysCount) * 100) / 100 : null,
        products_without_supplier: productsWithoutSupplier,
      },
      by_supplier: Array.from(supplierBuckets.values()).map((b) => ({
        supplier_id: b.supplier_id,
        supplier_name: b.supplier_name,
        low_stock_count: b.low_stock_count,
        out_of_stock_count: b.out_of_stock_count,
        value_at_risk: Math.round(b.value_at_risk * 100) / 100,
      })),
      by_category: Array.from(categoryBuckets.values()),
      top_critical: topCritical,
      // Cobertura del valor-en-riesgo: cuando unidades sin costo > 0,
      // `total_value_at_risk` está subestimado. El frontend usa este campo
      // para mostrar "X / Y con costo conocido" en la card de valor.
      cost_coverage: costCoverage,
      // history_30d intentionally omitted — no daily stock snapshot table
      // exists in the current schema (Phase A.2 decision, ADR-2).
    };

    return envelope;
  }

  /**
   * Consolidado de consumo de insumos por plato y receta.
   *
   * Agrupa las transacciones de salida/consumo (`inventory_transactions`)
   * generadas por `KitchenFireService` o `ProductionOrdersService`, vinculando
   * el insumo gastado con el plato preparado.
   *
   * Descuenta los insumos devueltos por reuso (`REUSO-INSUMO:` en notas) del
   * mismo ítem de orden: sólo se reporta lo realmente consumido.
   *
   * Admite agrupación por `ingredient` (secciones = insumos) o `dish` (secciones = platos).
   */
  async getIngredientConsumption(query: InventoryAnalyticsQueryDto): Promise<{
    data: IngredientConsumptionRow[];
    meta: {
      totals: {
        total_cost: number;
        total_ingredients: number;
        total_dishes: number;
        total_movements: number;
      };
      date_from: string;
      date_to: string;
      group_by: 'ingredient' | 'dish';
    };
  }> {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;

    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const { startDate, endDate } = parseDateRange(query, tz);
    const groupBy = query.group_by === 'dish' ? 'dish' : 'ingredient';

    const untypedClient = (this.prisma.withoutScope() as any) as {
      $queryRaw: <T>(query: any) => Promise<T>;
    };

    const rawResults = await untypedClient.$queryRaw<
      Array<{
        ingredient_id: number;
        ingredient_name: string;
        ingredient_sku: string | null;
        ingredient_unit: string | null;
        dish_id: number | null;
        dish_name: string;
        transaction_count: number | bigint;
        orders_count: number | bigint;
        dish_quantity: any;
        consumed_quantity: any;
        avg_unit_cost: any;
        total_cost: any;
      }>
    >(Prisma.sql`
      WITH consumo AS (
        SELECT
          it.id,
          it.product_id,
          it.product_variant_id,
          it.order_item_id,
          it.notes,
          ABS(it.quantity_change)::numeric AS qty,
          COALESCE(it.total_cost, ABS(it.quantity_change) * COALESCE(it.unit_cost, ing.cost_price, 0))::numeric AS cost,
          COALESCE(it.unit_cost, ing.cost_price, 0)::numeric AS unit_cost
        FROM inventory_transactions it
        JOIN products ing ON ing.id = it.product_id
        WHERE ing.store_id = ${storeId}
          AND it.quantity_change < 0
          AND (it.notes LIKE '%Fire%' OR it.notes LIKE '%Producci%' OR it.order_item_id IS NOT NULL)
          AND COALESCE(it.transaction_date, it.created_at) >= ${startDate}
          AND COALESCE(it.transaction_date, it.created_at) <= ${endDate}
      ),
      -- Devoluciones por REUSO de insumo (plato cancelado cuyos insumos se
      -- reutilizan): el ítem de origen va en las notas. No se filtra por fecha:
      -- la devolución pertenece a su fire y la fecha del fire define el período.
      reuso AS (
        SELECT
          it.product_id,
          it.product_variant_id,
          substring(it.notes from 'ítem #([0-9]+)')::int AS order_item_id,
          SUM(it.quantity_change)::numeric AS qty
        FROM inventory_transactions it
        JOIN products ing ON ing.id = it.product_id
        WHERE ing.store_id = ${storeId}
          AND it.quantity_change > 0
          AND it.notes LIKE 'REUSO-INSUMO:%'
          AND it.notes ~ 'ítem #[0-9]+'
        GROUP BY it.product_id, it.product_variant_id, substring(it.notes from 'ítem #([0-9]+)')::int
      ),
      -- Factor neto por transacción: (consumido - reusado) / consumido, con el
      -- reusado acotado al consumido. Sin order_item (producción) el factor es 1.
      neto AS (
        SELECT
          c.id,
          c.product_id,
          c.order_item_id,
          c.notes,
          c.unit_cost,
          c.qty,
          c.cost,
          CASE
            WHEN c.order_item_id IS NULL OR c.qty_total <= 0 THEN 1
            ELSE GREATEST(c.qty_total - LEAST(COALESCE(r.qty, 0), c.qty_total), 0) / c.qty_total
          END AS factor
        FROM (
          SELECT
            consumo.*,
            SUM(consumo.qty) OVER (
              PARTITION BY consumo.product_id, consumo.product_variant_id, consumo.order_item_id
            ) AS qty_total
          FROM consumo
        ) c
        LEFT JOIN reuso r
          ON r.product_id = c.product_id
         AND r.product_variant_id IS NOT DISTINCT FROM c.product_variant_id
         AND r.order_item_id = c.order_item_id
      ),
      -- Una fila por (insumo, ítem de orden): así oi.quantity se cuenta una vez
      -- aunque el ítem tenga varias transacciones del mismo insumo.
      por_item AS (
        SELECT
          n.product_id,
          n.order_item_id,
          CASE WHEN n.order_item_id IS NULL THEN n.id END AS tx_key,
          oi.product_id AS dish_id,
          COALESCE(dish.name, oi.product_name, n.notes, 'Consumo Interno') AS dish_name,
          MAX(oi.quantity)::numeric AS oi_quantity,
          COUNT(*)::int AS tx_count,
          SUM(n.qty * n.factor)::numeric AS qty,
          SUM(n.cost * n.factor)::numeric AS cost,
          SUM(n.unit_cost)::numeric AS unit_cost_sum
        FROM neto n
        LEFT JOIN order_items oi ON oi.id = n.order_item_id
        LEFT JOIN products dish ON dish.id = oi.product_id
        WHERE n.factor > 0
        GROUP BY
          n.product_id,
          n.order_item_id,
          CASE WHEN n.order_item_id IS NULL THEN n.id END,
          oi.product_id,
          COALESCE(dish.name, oi.product_name, n.notes, 'Consumo Interno')
      )
      SELECT
        pit.product_id AS ingredient_id,
        ing.name AS ingredient_name,
        ing.sku AS ingredient_sku,
        COALESCE(ing.stock_unit, 'und') AS ingredient_unit,
        pit.dish_id,
        pit.dish_name,
        SUM(pit.tx_count)::int AS transaction_count,
        COUNT(DISTINCT pit.order_item_id)::int AS orders_count,
        COALESCE(SUM(pit.oi_quantity), SUM(pit.tx_count))::numeric AS dish_quantity,
        SUM(pit.qty)::numeric AS consumed_quantity,
        (SUM(pit.unit_cost_sum) / NULLIF(SUM(pit.tx_count), 0))::numeric AS avg_unit_cost,
        SUM(pit.cost)::numeric AS total_cost
      FROM por_item pit
      JOIN products ing ON ing.id = pit.product_id
      GROUP BY pit.product_id, ing.name, ing.sku, ing.stock_unit, pit.dish_id, pit.dish_name
      ORDER BY total_cost DESC
    `);

    const rows: IngredientConsumptionRow[] = rawResults.map((r) => {
      const ingName = r.ingredient_name;
      const ingUnit =
        r.ingredient_unit && r.ingredient_unit !== 'und'
          ? ` (${r.ingredient_unit})`
          : '';
      const dishName = r.dish_name;
      const dishQty = Math.max(1, Math.round(Number(r.dish_quantity) || 1));

      const section =
        groupBy === 'dish'
          ? `${dishName} (${dishQty} prep.)`
          : `${ingName}${ingUnit}`;

      return {
        section,
        ingredient_id: Number(r.ingredient_id),
        ingredient_name: ingName,
        ingredient_sku: r.ingredient_sku ?? null,
        ingredient_unit: r.ingredient_unit || 'und',
        dish_id: r.dish_id ? Number(r.dish_id) : null,
        dish_name: dishName,
        dish_quantity: dishQty,
        consumed_quantity: Math.round(Number(r.consumed_quantity) * 1000) / 1000,
        unit: r.ingredient_unit || 'und',
        unit_cost: Math.round(Number(r.avg_unit_cost) * 100) / 100,
        total_cost: Math.round(Number(r.total_cost) * 100) / 100,
        orders_count: Number(r.orders_count) || 1,
      };
    });

    const totalCost = rows.reduce((sum, r) => sum + r.total_cost, 0);
    const distinctIngredients = new Set(rows.map((r) => r.ingredient_id)).size;
    const distinctDishes = new Set(rows.map((r) => r.dish_name)).size;
    const totalMovements = rawResults.reduce(
      (sum, r) => sum + Number(r.transaction_count || 1),
      0,
    );

    return {
      data: rows,
      meta: {
        totals: {
          total_cost: Math.round(totalCost * 100) / 100,
          total_ingredients: distinctIngredients,
          total_dishes: distinctDishes,
          total_movements: totalMovements,
        },
        date_from: startDate.toISOString(),
        date_to: endDate.toISOString(),
        group_by: groupBy,
      },
    };
  }

  /**
   * Prepara los datasets tabulares para la exportación XLSX en dos hojas:
   * 1. Consolidado por Insumo (resumen ejecutivo de materia prima gastada).
   * 2. Detalle Insumos por Plato (trazabilidad plato a plato).
   */
  async getIngredientConsumptionForExport(
    query: InventoryAnalyticsQueryDto,
  ): Promise<{
    summaryRows: IngredientConsumptionExportSummaryRow[];
    detailRows: IngredientConsumptionExportDetailRow[];
  }> {
    const { data } = await this.getIngredientConsumption({
      ...query,
      group_by: 'ingredient',
    });

    const summaryMap = new Map<
      number,
      {
        ingredient_name: string;
        sku: string | null;
        unit: string;
        total_consumed: number;
        cost_sum: number;
        dishes: Set<string>;
      }
    >();

    for (const r of data) {
      const existing = summaryMap.get(r.ingredient_id);
      if (existing) {
        existing.total_consumed += r.consumed_quantity;
        existing.cost_sum += r.total_cost;
        if (r.dish_name) existing.dishes.add(r.dish_name);
      } else {
        summaryMap.set(r.ingredient_id, {
          ingredient_name: r.ingredient_name,
          sku: r.ingredient_sku,
          unit: r.unit,
          total_consumed: r.consumed_quantity,
          cost_sum: r.total_cost,
          dishes: new Set(r.dish_name ? [r.dish_name] : []),
        });
      }
    }

    const summaryRows: IngredientConsumptionExportSummaryRow[] = Array.from(
      summaryMap.values(),
    ).map((s) => ({
      ingredient_name: s.ingredient_name,
      sku: s.sku,
      unit: s.unit,
      total_consumed: Math.round(s.total_consumed * 1000) / 1000,
      avg_unit_cost:
        s.total_consumed > 0
          ? Math.round((s.cost_sum / s.total_consumed) * 100) / 100
          : 0,
      total_cost: Math.round(s.cost_sum * 100) / 100,
      associated_dishes: Array.from(s.dishes).join(', '),
    }));

    const detailRows: IngredientConsumptionExportDetailRow[] = data.map((r) => ({
      ingredient_name: r.ingredient_name,
      sku: r.ingredient_sku,
      dish_name: r.dish_name,
      dish_quantity: r.dish_quantity,
      consumed_quantity: r.consumed_quantity,
      unit: r.unit,
      unit_cost: r.unit_cost,
      total_cost: r.total_cost,
    }));

    return { summaryRows, detailRows };
  }
}
