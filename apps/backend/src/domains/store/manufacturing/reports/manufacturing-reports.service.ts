import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { parseDateRange } from '../../analytics/utils/date.util';
import { productionSiteWhere } from '../../production/production-site.util';
import {
  assertPlantAccess,
  plantAccessWhere,
  type PlantAccessReader,
  resolvePlantAccess,
} from '../plants/plant-access.util';
import { ManufacturingReportQueryDto } from './manufacturing-reports-query.dto';

const NO_PLANT_NAME = 'Sin planta';
/** Page size for the pre-delivery-log orders (read in full, page by page). */
const LEGACY_PAGE = 1000;

export interface ProductionByPlantRow {
  plant_id: number | null;
  plant_name: string;
  orders_count: number;
  /** Units of different products: meaningful per plant, never added across plants. */
  produced_qty: number;
  standard_cost: number;
  actual_cost: number;
  cost_variance: number;
  avg_unit_cost: number;
}

/**
 * No quantity total: plants make different products in different units, so a
 * sum of units across them means nothing. Costs do add up.
 */
export interface ProductionByPlantTotals {
  orders_count: number;
  standard_cost: number;
  actual_cost: number;
  cost_variance: number;
  plants_count: number;
}

export interface ConsumptionByPlantRow {
  /** Row identity for the UI: the same supply appears once per plant. */
  row_key: string;
  plant_id: number | null;
  plant_name: string;
  product_id: number;
  supply_name: string;
  sku: string | null;
  unit: string | null;
  consumed_qty: number;
  total_cost: number;
}

export interface ConsumptionByPlantTotals {
  total_cost: number;
  consumed_lines: number;
  plants_count: number;
}

export interface ReportResult<Row, Totals> {
  data: Row[];
  meta: { totals: Totals };
}

type Decimalish = Prisma.Decimal | number | string | null;
type Sums<K extends string> = { _sum: Partial<Record<K, Decimalish>> };
interface LegacyOrderRow {
  id: number;
  plant_id: number | null;
  planned_qty: Decimalish;
  produced_qty: Decimalish;
  planned_cost: Decimalish;
  actual_cost: Decimalish;
}
type OutputGroup = { plant_id: number | null; production_order_id: number } & Sums<
  'produced_qty' | 'standard_cost' | 'actual_cost'
>;
type OutputLineGroup = { plant_id: number | null; component_product_id: number } & Sums<
  'consumed_qty' | 'total_cost'
>;
type LegacyLineGroup = { component_product_id: number } & Sums<'consumed_qty' | 'total_cost'>;

/**
 * Narrow delegates: the generated `groupBy`/nested-`select` types of the scoped
 * client are very expensive for the type checker, so the rows are typed by hand.
 */
interface Finder<Row> {
  findMany(args: Record<string, unknown>): Promise<Row[]>;
}
interface Grouper<Row> {
  groupBy(args: Record<string, unknown>): Promise<Row[]>;
}

const qty = (n: number) => Math.round(n * 10000) / 10000;
const money = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v));
const byName = (a: string, b: string) => a.localeCompare(b, 'es');
const plantKey = (plantId: number | null) => plantId ?? null;

/** Planta orders the reports cover (both reports and their exports). */
const PLANTA_ORDER_WHERE = {
  order_number: { not: null },
  AND: [productionSiteWhere('plant')],
};

interface ReportScope {
  startDate: Date;
  endDate: Date;
  /** Plant filter: explicit plant (already asserted) or the user's plants. */
  plantWhere: Record<string, unknown>;
}

/**
 * QUI-1013 fase 2 — production, consumption and cost reports by plant.
 *
 * Every delivery of a Planta order (each `complete()`, partial or full) is a
 * `production_order_outputs` row with its real date and the supplies it
 * consumed. The reports add those rows by `produced_at` (store timezone) and
 * plant, in SQL (`groupBy`), with no row cap: a partial production counts in
 * the period where it happened.
 *
 * Orders whose deliveries all predate that log have no rows; for them the only
 * date known is `produced_at` (their last delivery), so they keep that
 * attribution. Read in full, page by page, never truncated.
 */
@Injectable()
export class ManufacturingReportsService {
  constructor(private readonly prisma: StorePrismaService) {}

  /** Store timezone (fallback America/Bogota) for the export dates. */
  async resolveTimezone(): Promise<string> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return DEFAULT_STORE_TIMEZONE;
    return resolveStoreTimezone(this.prisma, storeId);
  }

  private delegate<T>(name: string): T {
    return (this.prisma as unknown as Record<string, T>)[name];
  }

  private async buildScope(query: ManufacturingReportQueryDto): Promise<ReportScope> {
    const tz = await this.resolveTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const access = await resolvePlantAccess(
      // Cast: checking the scoped delegate against the minimal reader shape is
      // prohibitively expensive for the type checker.
      this.prisma as unknown as PlantAccessReader,
    );
    if (query.plant_id != null) assertPlantAccess(access, query.plant_id);
    return {
      startDate,
      endDate,
      // An explicit plant filter wins over the access `in` (already asserted).
      plantWhere: query.plant_id != null ? { plant_id: query.plant_id } : plantAccessWhere(access),
    };
  }

  /** Deliveries of Planta orders in the period. */
  private outputsWhere(scope: ReportScope): Record<string, unknown> {
    return {
      produced_at: { gte: scope.startDate, lte: scope.endDate },
      ...scope.plantWhere,
      order: PLANTA_ORDER_WHERE,
    };
  }

  /** Planta orders produced in the period whose deliveries predate the log. */
  private legacyOrdersWhere(scope: ReportScope): Record<string, unknown> {
    return {
      ...PLANTA_ORDER_WHERE,
      status: { in: ['completed', 'partially_completed'] },
      produced_at: { gte: scope.startDate, lte: scope.endDate },
      outputs: { none: {} },
      ...scope.plantWhere,
    };
  }

  /** All legacy orders of the period, page by page (no cap). */
  private async readLegacyOrders(where: Record<string, unknown>): Promise<LegacyOrderRow[]> {
    const finder = this.delegate<Finder<LegacyOrderRow>>('production_orders');
    const rows: LegacyOrderRow[] = [];
    let cursor: number | undefined;
    for (;;) {
      const page = await finder.findMany({
        where: cursor == null ? where : { AND: [where, { id: { gt: cursor } }] },
        select: {
          id: true,
          plant_id: true,
          planned_qty: true,
          produced_qty: true,
          planned_cost: true,
          actual_cost: true,
        },
        orderBy: { id: 'asc' },
        take: LEGACY_PAGE,
      });
      rows.push(...page);
      if (page.length < LEGACY_PAGE) return rows;
      cursor = page[page.length - 1].id;
    }
  }

  private async plantNames(ids: Array<number | null>): Promise<Map<number, string>> {
    const real = [...new Set(ids.filter((id): id is number => id != null))];
    if (real.length === 0) return new Map();
    const plants = await this.delegate<Finder<{ id: number; name: string }>>(
      'manufacturing_plants',
    ).findMany({ where: { id: { in: real } }, select: { id: true, name: true } });
    return new Map(plants.map((p) => [p.id, p.name]));
  }

  async getProductionByPlant(
    query: ManufacturingReportQueryDto,
  ): Promise<ReportResult<ProductionByPlantRow, ProductionByPlantTotals>> {
    const scope = await this.buildScope(query);
    const [outputGroups, legacy] = await Promise.all([
      this.delegate<Grouper<OutputGroup>>('production_order_outputs').groupBy({
        by: ['plant_id', 'production_order_id'],
        where: this.outputsWhere(scope),
        _sum: { produced_qty: true, standard_cost: true, actual_cost: true },
      }),
      this.readLegacyOrders(this.legacyOrdersWhere(scope)),
    ]);

    const groups = new Map<
      number | null,
      { orders: number; produced: number; standard: number; actual: number }
    >();
    const add = (plantId: number | null, produced: number, standard: number, actual: number) => {
      const key = plantKey(plantId);
      const g = groups.get(key) ?? { orders: 0, produced: 0, standard: 0, actual: 0 };
      g.orders += 1;
      g.produced += produced;
      g.standard += standard;
      g.actual += actual;
      groups.set(key, g);
    };
    // One group per (plant, order) produced in the period.
    for (const o of outputGroups) {
      add(o.plant_id, num(o._sum.produced_qty), num(o._sum.standard_cost), num(o._sum.actual_cost));
    }
    for (const o of legacy) {
      const produced = num(o.produced_qty);
      const plannedQty = num(o.planned_qty);
      const standard =
        o.planned_cost != null && plannedQty > 0 ? (num(o.planned_cost) * produced) / plannedQty : 0;
      add(o.plant_id, produced, standard, num(o.actual_cost));
    }

    const names = await this.plantNames([...groups.keys()]);
    const data = [...groups.entries()]
      .map(([plant_id, g]): ProductionByPlantRow => ({
        plant_id,
        plant_name: (plant_id != null ? names.get(plant_id) : undefined) ?? NO_PLANT_NAME,
        orders_count: g.orders,
        produced_qty: qty(g.produced),
        standard_cost: money(g.standard),
        actual_cost: money(g.actual),
        cost_variance: money(g.actual - g.standard),
        avg_unit_cost: g.produced > 0 ? money(g.actual / g.produced) : 0,
      }))
      .sort((a, b) => byName(a.plant_name, b.plant_name));

    const sum = (f: (r: ProductionByPlantRow) => number) => data.reduce((s, r) => s + f(r), 0);
    const actual = sum((r) => r.actual_cost);
    const standard = sum((r) => r.standard_cost);
    return {
      data,
      meta: {
        totals: {
          orders_count: sum((r) => r.orders_count),
          standard_cost: money(standard),
          actual_cost: money(actual),
          cost_variance: money(actual - standard),
          plants_count: data.length,
        },
      },
    };
  }

  async getConsumptionByPlant(
    query: ManufacturingReportQueryDto,
  ): Promise<ReportResult<ConsumptionByPlantRow, ConsumptionByPlantTotals>> {
    const scope = await this.buildScope(query);
    const legacyWhere = this.legacyOrdersWhere(scope);
    const [lineGroups, legacyPlants] = await Promise.all([
      this.delegate<Grouper<OutputLineGroup>>('production_order_output_lines').groupBy({
        by: ['plant_id', 'component_product_id'],
        where: {
          consumed_qty: { gt: 0 },
          produced_at: { gte: scope.startDate, lte: scope.endDate },
          ...scope.plantWhere,
          output: { order: PLANTA_ORDER_WHERE },
        },
        _sum: { consumed_qty: true, total_cost: true },
      }),
      this.delegate<Grouper<{ plant_id: number | null }>>('production_orders').groupBy({
        by: ['plant_id'],
        where: legacyWhere,
      }),
    ]);

    const totals = new Map<string, { plant_id: number | null; product_id: number; qty: number; cost: number }>();
    const add = (plantId: number | null, productId: number, consumed: number, cost: number) => {
      const key = `${plantId ?? 'none'}:${productId}`;
      const row = totals.get(key) ?? { plant_id: plantKey(plantId), product_id: productId, qty: 0, cost: 0 };
      row.qty += consumed;
      row.cost += cost;
      totals.set(key, row);
    };
    for (const g of lineGroups) {
      add(g.plant_id, g.component_product_id, num(g._sum.consumed_qty), num(g._sum.total_cost));
    }
    // Legacy orders: their accumulated lines, one aggregate per plant.
    const lineGrouper = this.delegate<Grouper<LegacyLineGroup>>('production_order_lines');
    for (const { plant_id } of legacyPlants) {
      const legacyLines = await lineGrouper.groupBy({
        by: ['component_product_id'],
        where: { consumed_qty: { gt: 0 }, order: { AND: [legacyWhere, { plant_id }] } },
        _sum: { consumed_qty: true, total_cost: true },
      });
      for (const g of legacyLines) {
        add(plant_id, g.component_product_id, num(g._sum.consumed_qty), num(g._sum.total_cost));
      }
    }

    const rows = [...totals.values()];
    const [names, products] = await Promise.all([
      this.plantNames(rows.map((r) => r.plant_id)),
      rows.length === 0
        ? Promise.resolve([])
        : this.delegate<
            Finder<{ id: number; name: string; sku: string | null; stock_unit: string | null }>
          >('products').findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.product_id))] } },
            select: { id: true, name: true, sku: true, stock_unit: true },
          }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));

    const data = rows
      .map((r): ConsumptionByPlantRow => {
        const product = productById.get(r.product_id);
        return {
          row_key: `${r.plant_id ?? 'none'}:${r.product_id}`,
          plant_id: r.plant_id,
          plant_name: (r.plant_id != null ? names.get(r.plant_id) : undefined) ?? NO_PLANT_NAME,
          product_id: r.product_id,
          supply_name: product?.name ?? '',
          sku: product?.sku ?? null,
          unit: product?.stock_unit ?? null,
          consumed_qty: qty(r.qty),
          total_cost: money(r.cost),
        };
      })
      .sort((a, b) => byName(a.plant_name, b.plant_name) || byName(a.supply_name, b.supply_name));

    return {
      data,
      meta: {
        totals: {
          total_cost: money(data.reduce((s, r) => s + r.total_cost, 0)),
          consumed_lines: data.length,
          plants_count: new Set(data.map((r) => r.plant_id)).size,
        },
      },
    };
  }
}
