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
/** Hard cap per report so a runaway period cannot exhaust memory. */
const MAX_ROWS = 10000;

export interface ProductionByPlantRow {
  plant_id: number | null;
  plant_name: string;
  orders_count: number;
  produced_qty: number;
  standard_cost: number;
  actual_cost: number;
  cost_variance: number;
  avg_unit_cost: number;
}

export interface ProductionByPlantTotals {
  orders_count: number;
  produced_qty: number;
  standard_cost: number;
  actual_cost: number;
  cost_variance: number;
  avg_unit_cost: number;
  plants_count: number;
}

export interface ConsumptionByPlantRow {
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
type PlantRef = { id: number; name: string } | null;
interface OrderRow {
  plant_id: number | null;
  planned_qty: Decimalish;
  produced_qty: Decimalish;
  planned_cost: Decimalish;
  actual_cost: Decimalish;
  plant: PlantRef;
}
interface LineRow {
  component_product_id: number;
  consumed_qty: Decimalish;
  total_cost: Decimalish;
  component_product: { name: string; sku: string | null; stock_unit: string | null } | null;
  order: { plant_id: number | null; plant: PlantRef } | null;
}
/**
 * Narrow delegates: the nested `select` payloads of the scoped client are very
 * expensive for the type checker, so the rows are typed here by hand.
 */
interface Finder<Row> {
  findMany(args: Record<string, unknown>): Promise<Row[]>;
}

const qty = (n: number) => Math.round(n * 10000) / 10000;
const money = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v));
const byName = (a: string, b: string) => a.localeCompare(b, 'es');

/**
 * QUI-1013 fase 2 — production, consumption and cost reports by plant.
 *
 * Order set (shared by both reports and their XLSX exports): Planta orders
 * with a consecutive, completed or partially completed, whose `produced_at`
 * falls in the period (store timezone). An order is attributed to the period
 * of its LAST registered production (`produced_at`), so a partially produced
 * order counts once, in the period of its latest batch.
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

  private get orderRows(): Finder<OrderRow> {
    return this.prisma.production_orders as unknown as Finder<OrderRow>;
  }

  private get lineRows(): Finder<LineRow> {
    return this.prisma.production_order_lines as unknown as Finder<LineRow>;
  }

  private async buildOrdersWhere(
    query: ManufacturingReportQueryDto,
  ): Promise<Record<string, unknown>> {
    const tz = await this.resolveTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const access = await resolvePlantAccess(
      // Cast: checking the scoped delegate against the minimal reader shape is
      // prohibitively expensive for the type checker.
      this.prisma as unknown as PlantAccessReader,
    );
    if (query.plant_id != null) assertPlantAccess(access, query.plant_id);
    return {
      order_number: { not: null },
      AND: [productionSiteWhere('plant')],
      status: { in: ['completed', 'partially_completed'] },
      produced_at: { gte: startDate, lte: endDate },
      ...plantAccessWhere(access),
      // An explicit plant filter wins over the access `in` (already asserted).
      ...(query.plant_id != null ? { plant_id: query.plant_id } : {}),
    };
  }

  async getProductionByPlant(
    query: ManufacturingReportQueryDto,
  ): Promise<ReportResult<ProductionByPlantRow, ProductionByPlantTotals>> {
    const where = await this.buildOrdersWhere(query);
    const orders = await this.orderRows.findMany({
      where,
      select: {
        plant_id: true,
        planned_qty: true,
        produced_qty: true,
        planned_cost: true,
        actual_cost: true,
        plant: { select: { id: true, name: true } },
      },
      take: MAX_ROWS,
    });

    const groups = new Map<
      number | null,
      { name: string; orders: number; produced: number; standard: number; actual: number }
    >();
    for (const o of orders) {
      const key = o.plant_id ?? null;
      const g = groups.get(key) ?? {
        name: o.plant?.name ?? NO_PLANT_NAME,
        orders: 0,
        produced: 0,
        standard: 0,
        actual: 0,
      };
      const produced = num(o.produced_qty);
      const plannedQty = num(o.planned_qty);
      g.orders += 1;
      g.produced += produced;
      g.standard += o.planned_cost != null && plannedQty > 0 ? (num(o.planned_cost) * produced) / plannedQty : 0;
      g.actual += num(o.actual_cost);
      groups.set(key, g);
    }

    const data = [...groups.entries()]
      .map(([plant_id, g]): ProductionByPlantRow => ({
        plant_id,
        plant_name: g.name,
        orders_count: g.orders,
        produced_qty: qty(g.produced),
        standard_cost: money(g.standard),
        actual_cost: money(g.actual),
        cost_variance: money(g.actual - g.standard),
        avg_unit_cost: g.produced > 0 ? money(g.actual / g.produced) : 0,
      }))
      .sort((a, b) => byName(a.plant_name, b.plant_name));

    const sum = (f: (r: ProductionByPlantRow) => number) => data.reduce((s, r) => s + f(r), 0);
    const produced = sum((r) => r.produced_qty);
    const actual = sum((r) => r.actual_cost);
    const standard = sum((r) => r.standard_cost);
    return {
      data,
      meta: {
        totals: {
          orders_count: sum((r) => r.orders_count),
          produced_qty: qty(produced),
          standard_cost: money(standard),
          actual_cost: money(actual),
          cost_variance: money(actual - standard),
          avg_unit_cost: produced > 0 ? money(actual / produced) : 0,
          plants_count: data.length,
        },
      },
    };
  }

  async getConsumptionByPlant(
    query: ManufacturingReportQueryDto,
  ): Promise<ReportResult<ConsumptionByPlantRow, ConsumptionByPlantTotals>> {
    const orderWhere = await this.buildOrdersWhere(query);
    const lines = await this.lineRows.findMany({
      where: { consumed_qty: { gt: 0 }, order: orderWhere },
      select: {
        component_product_id: true,
        consumed_qty: true,
        total_cost: true,
        component_product: { select: { name: true, sku: true, stock_unit: true } },
        order: { select: { plant_id: true, plant: { select: { id: true, name: true } } } },
      },
      take: MAX_ROWS,
    });

    const groups = new Map<string, ConsumptionByPlantRow>();
    for (const l of lines) {
      const plantId = l.order?.plant_id ?? null;
      const key = `${plantId ?? 'none'}:${l.component_product_id}`;
      const row = groups.get(key) ?? {
        plant_id: plantId,
        plant_name: l.order?.plant?.name ?? NO_PLANT_NAME,
        product_id: l.component_product_id,
        supply_name: l.component_product?.name ?? '',
        sku: l.component_product?.sku ?? null,
        unit: l.component_product?.stock_unit ?? null,
        consumed_qty: 0,
        total_cost: 0,
      };
      row.consumed_qty += num(l.consumed_qty);
      row.total_cost += num(l.total_cost);
      groups.set(key, row);
    }

    const data = [...groups.values()]
      .map((r) => ({ ...r, consumed_qty: qty(r.consumed_qty), total_cost: money(r.total_cost) }))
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
