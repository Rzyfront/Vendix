import { RequestContextService } from '@common/context/request-context.service';
import { ManufacturingReportsService } from './manufacturing-reports.service';

type Row = Record<string, any>;

/**
 * QUI-1013 fase 2 — reports by plant. The Prisma double stands for the
 * store-scoped client: a small in-memory `groupBy` over delivery rows applies
 * the period and plant filters the service builds, so the tests pin both the
 * `where` and the aggregation (per delivery date, never per order).
 */
describe('ManufacturingReportsService', () => {
  let prisma: any;
  let service: ManufacturingReportsService;
  let outputs: Row[];
  let outputLines: Row[];
  let legacyOrders: Row[];
  let legacyLines: Row[];
  let assignments: Row[];

  const plants = [
    { id: 1, name: 'Planta Norte' },
    { id: 2, name: 'Planta Sur' },
  ];
  const products = [
    { id: 7, name: 'Harina', sku: 'H-1', stock_unit: 'kg' },
    { id: 8, name: 'Azúcar', sku: 'A-1', stock_unit: 'g' },
  ];

  const matchesPlant = (row: Row, filter: unknown) => {
    if (filter === undefined) return true;
    if (filter && typeof filter === 'object' && 'in' in (filter as Row)) {
      return ((filter as Row).in as number[]).includes(row.plant_id);
    }
    return row.plant_id === filter;
  };
  const inPeriod = (row: Row, where: Row) =>
    row.produced_at >= where.produced_at.gte && row.produced_at <= where.produced_at.lte;

  /** Minimal Prisma `groupBy`: filter by period + plant, group by `by`, sum `_sum`. */
  const groupBy = (rows: () => Row[]) =>
    jest.fn(async (args: Row) => {
      const groups = new Map<string, Row>();
      for (const row of rows()) {
        if (!inPeriod(row, args.where) || !matchesPlant(row, args.where.plant_id)) continue;
        const key = args.by.map((k: string) => row[k]).join('|');
        const g = groups.get(key) ?? {
          ...Object.fromEntries(args.by.map((k: string) => [k, row[k]])),
          _sum: Object.fromEntries(Object.keys(args._sum).map((k) => [k, 0])),
        };
        for (const k of Object.keys(args._sum)) g._sum[k] += Number(row[k] ?? 0);
        groups.set(key, g);
      }
      return [...groups.values()];
    });

  const setContext = (over: Row = {}) =>
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 1, user_id: 42, roles: ['owner'], ...over } as any);

  const day = (iso: string) => new Date(`${iso}T15:00:00.000Z`);
  const output = (over: Row = {}): Row => ({
    plant_id: 1,
    production_order_id: 1,
    produced_qty: 10,
    standard_cost: 100,
    actual_cost: 110,
    produced_at: day('2026-11-10'),
    ...over,
  });

  beforeEach(() => {
    setContext();
    outputs = [];
    outputLines = [];
    legacyOrders = [];
    legacyLines = [];
    assignments = [];
    prisma = {
      store_settings: { findFirst: jest.fn(async () => null) },
      production_order_outputs: { groupBy: groupBy(() => outputs) },
      production_order_output_lines: { groupBy: groupBy(() => outputLines) },
      production_orders: {
        // Legacy orders, paged by id cursor like the service reads them.
        findMany: jest.fn(async (args: Row) => {
          const after = args.where.AND?.[1]?.id?.gt ?? 0;
          return legacyOrders.filter((o) => o.id > after).slice(0, args.take);
        }),
        groupBy: jest.fn(async () => [...new Set(legacyOrders.map((o) => o.plant_id))].map((plant_id) => ({ plant_id }))),
      },
      production_order_lines: {
        groupBy: jest.fn(async (args: Row) => {
          const plantId = args.where.order.AND[1].plant_id;
          return legacyLines
            .filter((l) => l.plant_id === plantId)
            .map((l) => ({
              component_product_id: l.component_product_id,
              _sum: { consumed_qty: l.consumed_qty, total_cost: l.total_cost },
            }));
        }),
      },
      manufacturing_plants: {
        findMany: jest.fn(async (args: Row) => plants.filter((p) => args.where.id.in.includes(p.id))),
      },
      products: {
        findMany: jest.fn(async (args: Row) => products.filter((p) => args.where.id.in.includes(p.id))),
      },
      manufacturing_plant_users: { findMany: jest.fn(async () => assignments) },
    };
    service = new ManufacturingReportsService(prisma);
  });

  afterEach(() => jest.restoreAllMocks());

  const november = { date_from: '2026-11-01', date_to: '2026-11-30' };
  const december = { date_from: '2026-12-01', date_to: '2026-12-31' };

  it('aggregates two plants separately; totals add costs, never quantities', async () => {
    outputs = [
      output({ production_order_id: 1, produced_qty: 100, standard_cost: 1000, actual_cost: 1100 }),
      output({ production_order_id: 2, produced_qty: 50, standard_cost: 500, actual_cost: 450 }),
      output({ plant_id: 2, production_order_id: 3, produced_qty: 10, standard_cost: 200, actual_cost: 260 }),
    ];
    const res = await service.getProductionByPlant(november);

    expect(res.data).toEqual([
      {
        plant_id: 1,
        plant_name: 'Planta Norte',
        orders_count: 2,
        produced_qty: 150,
        standard_cost: 1500,
        actual_cost: 1550,
        cost_variance: 50,
        avg_unit_cost: 10.33,
      },
      {
        plant_id: 2,
        plant_name: 'Planta Sur',
        orders_count: 1,
        produced_qty: 10,
        standard_cost: 200,
        actual_cost: 260,
        cost_variance: 60,
        avg_unit_cost: 26,
      },
    ]);
    expect(res.meta.totals).toEqual({
      orders_count: 3,
      standard_cost: 1700,
      actual_cost: 1810,
      cost_variance: 110,
      plants_count: 2,
    });
    expect(res.meta.totals).not.toHaveProperty('produced_qty');
  });

  it('splits a partially produced order between the periods of its deliveries', async () => {
    // Order 1: 40 units in November, the remaining 60 in December.
    outputs = [
      output({ produced_qty: 40, standard_cost: 400, actual_cost: 430, produced_at: day('2026-11-20') }),
      output({ produced_qty: 60, standard_cost: 600, actual_cost: 640, produced_at: day('2026-12-05') }),
    ];
    outputLines = [
      { plant_id: 1, component_product_id: 7, consumed_qty: 4, total_cost: 40, produced_at: day('2026-11-20') },
      { plant_id: 1, component_product_id: 7, consumed_qty: 6, total_cost: 60, produced_at: day('2026-12-05') },
    ];

    const nov = await service.getProductionByPlant(november);
    const dec = await service.getProductionByPlant(december);
    expect(nov.data[0]).toMatchObject({ orders_count: 1, produced_qty: 40, actual_cost: 430, standard_cost: 400 });
    expect(dec.data[0]).toMatchObject({ orders_count: 1, produced_qty: 60, actual_cost: 640, standard_cost: 600 });

    const novUse = await service.getConsumptionByPlant(november);
    const decUse = await service.getConsumptionByPlant(december);
    expect(novUse.data[0]).toMatchObject({ product_id: 7, consumed_qty: 4, total_cost: 40 });
    expect(decUse.data[0]).toMatchObject({ product_id: 7, consumed_qty: 6, total_cost: 60 });
  });

  it('aggregates in SQL with no row cap: 12 000 deliveries all count', async () => {
    outputs = Array.from({ length: 12000 }, (_, i) =>
      output({ production_order_id: i + 1, produced_qty: 1, standard_cost: 1, actual_cost: 2 }),
    );
    const res = await service.getProductionByPlant(november);
    expect(res.meta.totals).toMatchObject({ orders_count: 12000, actual_cost: 24000, standard_cost: 12000 });
    const args = prisma.production_order_outputs.groupBy.mock.calls[0][0];
    expect(args.by).toEqual(['plant_id', 'production_order_id']);
    expect(args).not.toHaveProperty('take');
  });

  it('reads every legacy order (pre-log) page by page, never truncating', async () => {
    legacyOrders = Array.from({ length: 2500 }, (_, i) => ({
      id: i + 1,
      plant_id: 1,
      planned_qty: 100,
      produced_qty: 40,
      planned_cost: 1000,
      actual_cost: 5,
    }));
    const res = await service.getProductionByPlant(november);
    expect(prisma.production_orders.findMany).toHaveBeenCalledTimes(3);
    // Partial legacy order: standard cost prorated (1000 × 40 / 100).
    expect(res.data[0]).toMatchObject({ orders_count: 2500, actual_cost: 12500, standard_cost: 1000000 });
    const where = prisma.production_orders.findMany.mock.calls[0][0].where;
    expect(where.outputs).toEqual({ none: {} });
    expect(where.status).toEqual({ in: ['completed', 'partially_completed'] });
    expect(where.order_number).toEqual({ not: null });
    expect(where.produced_at.gte).toBeInstanceOf(Date);
  });

  it('adds a «Sin planta» row for deliveries without plant', async () => {
    outputs = [output({ plant_id: null })];
    const res = await service.getProductionByPlant(november);
    expect(res.data[0].plant_id).toBeNull();
    expect(res.data[0].plant_name).toBe('Sin planta');
  });

  it('passes the plant filter, the period and the Planta order set to the where', async () => {
    outputs = [output({ plant_id: 1 }), output({ plant_id: 2, production_order_id: 2 })];
    const res = await service.getProductionByPlant({ ...november, plant_id: 2 });
    expect(res.data.map((r) => r.plant_id)).toEqual([2]);
    const where = prisma.production_order_outputs.groupBy.mock.calls[0][0].where;
    expect(where.plant_id).toBe(2);
    expect(where.order.order_number).toEqual({ not: null });
    expect(where.order.AND).toBeDefined();
  });

  it('restricts a user with assigned plants and denies another plant', async () => {
    setContext({ roles: ['operator'] });
    assignments = [{ plant_id: 2 }];
    outputs = [output({ plant_id: 1 }), output({ plant_id: 2, production_order_id: 2 })];

    const res = await service.getProductionByPlant(november);
    expect(res.data.map((r) => r.plant_id)).toEqual([2]);
    const where = prisma.production_order_outputs.groupBy.mock.calls[0][0].where;
    expect(where.plant_id).toEqual({ in: [2] });

    const denied: Promise<any> = service.getProductionByPlant({ ...november, plant_id: 3 });
    await expect(denied).rejects.toMatchObject({ errorCode: 'MFG_PLANT_ACCESS_DENIED' });
  });

  it('groups consumption by plant × supply, merging deliveries and legacy orders', async () => {
    outputLines = [
      { plant_id: 1, component_product_id: 7, consumed_qty: 2, total_cost: 20, produced_at: day('2026-11-03') },
      { plant_id: 1, component_product_id: 7, consumed_qty: 3, total_cost: 30, produced_at: day('2026-11-04') },
      { plant_id: 1, component_product_id: 8, consumed_qty: 1, total_cost: 5, produced_at: day('2026-11-04') },
      { plant_id: 2, component_product_id: 7, consumed_qty: 4, total_cost: 40, produced_at: day('2026-11-05') },
    ];
    legacyOrders = [{ id: 99, plant_id: 2 }];
    legacyLines = [{ plant_id: 2, component_product_id: 7, consumed_qty: 1, total_cost: 10 }];

    const res = await service.getConsumptionByPlant(november);
    expect(res.data).toEqual([
      { row_key: '1:8', plant_id: 1, plant_name: 'Planta Norte', product_id: 8, supply_name: 'Azúcar', sku: 'A-1', unit: 'g', consumed_qty: 1, total_cost: 5 },
      { row_key: '1:7', plant_id: 1, plant_name: 'Planta Norte', product_id: 7, supply_name: 'Harina', sku: 'H-1', unit: 'kg', consumed_qty: 5, total_cost: 50 },
      { row_key: '2:7', plant_id: 2, plant_name: 'Planta Sur', product_id: 7, supply_name: 'Harina', sku: 'H-1', unit: 'kg', consumed_qty: 5, total_cost: 50 },
    ]);
    expect(res.meta.totals).toEqual({ total_cost: 105, consumed_lines: 3, plants_count: 2 });

    const where = prisma.production_order_output_lines.groupBy.mock.calls[0][0].where;
    expect(where.consumed_qty).toEqual({ gt: 0 });
    expect(where.output.order.order_number).toEqual({ not: null });
    const legacyWhere = prisma.production_order_lines.groupBy.mock.calls[0][0].where;
    expect(legacyWhere.order.AND[0].outputs).toEqual({ none: {} });
  });
});
