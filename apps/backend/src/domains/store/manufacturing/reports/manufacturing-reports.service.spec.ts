import { RequestContextService } from '@common/context/request-context.service';
import { ManufacturingReportsService } from './manufacturing-reports.service';

type Row = Record<string, any>;

/**
 * QUI-1013 fase 2 — reports by plant. The Prisma double stands for the
 * store-scoped client; the assertions pin the `where` the service builds
 * (period, statuses, plant filter, plant access) and the aggregation.
 */
describe('ManufacturingReportsService', () => {
  let prisma: any;
  let service: ManufacturingReportsService;
  let orders: Row[];
  let lines: Row[];
  let assignments: Row[];

  const order = (over: Row = {}): Row => ({
    id: 1,
    plant_id: 1,
    plant: { id: 1, name: 'Planta Norte' },
    planned_qty: 100,
    produced_qty: 100,
    planned_cost: 1000,
    actual_cost: 1100,
    ...over,
  });

  const setContext = (over: Row = {}) =>
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 1, user_id: 42, roles: ['owner'], ...over } as any);

  beforeEach(() => {
    setContext();
    orders = [];
    lines = [];
    assignments = [];
    prisma = {
      store_settings: { findFirst: jest.fn(async () => null) },
      production_orders: { findMany: jest.fn(async () => orders) },
      production_order_lines: { findMany: jest.fn(async () => lines) },
      manufacturing_plant_users: { findMany: jest.fn(async () => assignments) },
    };
    service = new ManufacturingReportsService(prisma);
  });

  afterEach(() => jest.restoreAllMocks());

  const query = { date_from: '2026-11-01', date_to: '2026-11-30' };

  it('aggregates two plants separately with correct totals', async () => {
    orders = [
      order({ id: 1 }),
      order({ id: 2, produced_qty: 50, planned_qty: 50, planned_cost: 500, actual_cost: 450 }),
      order({
        id: 3,
        plant_id: 2,
        plant: { id: 2, name: 'Planta Sur' },
        planned_qty: 10,
        produced_qty: 10,
        planned_cost: 200,
        actual_cost: 260,
      }),
    ];
    const res = await service.getProductionByPlant(query);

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
      produced_qty: 160,
      standard_cost: 1700,
      actual_cost: 1810,
      cost_variance: 110,
      avg_unit_cost: 11.31,
      plants_count: 2,
    });
  });

  it('prorates the standard cost of a partially produced order', async () => {
    orders = [order({ planned_qty: 100, produced_qty: 40, planned_cost: 1000, actual_cost: 430 })];
    const res = await service.getProductionByPlant(query);
    expect(res.data[0].standard_cost).toBe(400);
    expect(res.data[0].cost_variance).toBe(30);
  });

  it('adds a «Sin planta» row for orders without plant', async () => {
    orders = [order({ plant_id: null, plant: null })];
    const res = await service.getProductionByPlant(query);
    expect(res.data[0].plant_id).toBeNull();
    expect(res.data[0].plant_name).toBe('Sin planta');
  });

  it('passes the plant filter, statuses and period to the where', async () => {
    await service.getProductionByPlant({ ...query, plant_id: 2 });
    const where = prisma.production_orders.findMany.mock.calls[0][0].where;
    expect(where.plant_id).toBe(2);
    expect(where.status).toEqual({ in: ['completed', 'partially_completed'] });
    expect(where.order_number).toEqual({ not: null });
    expect(where.produced_at.gte).toBeInstanceOf(Date);
    expect(where.produced_at.lte).toBeInstanceOf(Date);
    expect(where.AND).toBeDefined();
  });

  it('restricts a user with assigned plants and denies another plant', async () => {
    setContext({ roles: ['operator'] });
    assignments = [{ plant_id: 2 }];

    await service.getProductionByPlant(query);
    const where = prisma.production_orders.findMany.mock.calls[0][0].where;
    expect(where.plant_id).toEqual({ in: [2] });

    const denied: Promise<any> = service.getProductionByPlant({ ...query, plant_id: 3 });
    await expect(denied).rejects.toMatchObject({ errorCode: 'MFG_PLANT_ACCESS_DENIED' });
  });

  it('groups consumption by plant × supply and sums cost', async () => {
    const harina = { id: 7, name: 'Harina', sku: 'H-1', stock_unit: 'kg' };
    const sal = { id: 8, name: 'Azúcar', sku: 'A-1', stock_unit: 'kg' };
    const line = (over: Row) => ({
      consumed_qty: 1,
      total_cost: 10,
      component_product_id: 7,
      component_product: harina,
      order: { plant_id: 1, plant: { id: 1, name: 'Planta Norte' } },
      ...over,
    });
    lines = [
      line({ consumed_qty: 2, total_cost: 20 }),
      line({ consumed_qty: 3, total_cost: 30 }),
      line({ component_product_id: 8, component_product: sal, consumed_qty: 1, total_cost: 5 }),
      line({ order: { plant_id: 2, plant: { id: 2, name: 'Planta Sur' } }, consumed_qty: 4, total_cost: 40 }),
    ];
    const res = await service.getConsumptionByPlant(query);

    expect(res.data).toEqual([
      { plant_id: 1, plant_name: 'Planta Norte', product_id: 8, supply_name: 'Azúcar', sku: 'A-1', unit: 'kg', consumed_qty: 1, total_cost: 5 },
      { plant_id: 1, plant_name: 'Planta Norte', product_id: 7, supply_name: 'Harina', sku: 'H-1', unit: 'kg', consumed_qty: 5, total_cost: 50 },
      { plant_id: 2, plant_name: 'Planta Sur', product_id: 7, supply_name: 'Harina', sku: 'H-1', unit: 'kg', consumed_qty: 4, total_cost: 40 },
    ]);
    expect(res.meta.totals).toEqual({ total_cost: 95, consumed_lines: 3, plants_count: 2 });
    const where = prisma.production_order_lines.findMany.mock.calls[0][0].where;
    expect(where.consumed_qty).toEqual({ gt: 0 });
    expect(where.order.status).toEqual({ in: ['completed', 'partially_completed'] });
  });
});
