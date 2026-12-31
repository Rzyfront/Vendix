import { RequestContextService } from '@common/context/request-context.service';
import {
  ProductionOrdersListService,
  readableProductionSites,
} from './production-orders-list.service';

type Row = Record<string, any>;

const KITCHEN = { name: 'store:production_orders:read' };
const PLANT = { name: 'store:manufacturing:orders:read' };

/** QUI-1532 — the one list of kitchen and plant orders. */
describe('ProductionOrdersListService', () => {
  let prisma: Row;
  let service: ProductionOrdersListService;
  const both = { permissions: [KITCHEN, PLANT] };

  const setContext = (over: Row = {}) =>
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, user_id: 40, roles: ['owner'], ...over } as any);
  const where = () => prisma.production_orders.findMany.mock.calls[0][0].where;
  /** Conditions of each side: [kitchen, plant] when the reader has both. */
  const sides = (): Row[] => where().AND[0].OR;

  beforeEach(() => {
    setContext();
    prisma = {
      production_orders: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      manufacturing_plants: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      manufacturing_plant_users: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = new ProductionOrdersListService(
      prisma as any,
      { withRecipeState: jest.fn(async (_store: number, rows: Row[]) => rows) } as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('each person reads only the orders they could already read', () => {
    expect(readableProductionSites(both)).toEqual(['kitchen', 'plant']);
    expect(readableProductionSites({ permissions: [KITCHEN] })).toEqual(['kitchen']);
    expect(readableProductionSites({ permissions: [PLANT] })).toEqual(['plant']);
    expect(readableProductionSites({ permissions: [{ ...PLANT, status: 'inactive' }] })).toEqual([]);
    expect(readableProductionSites({ roles: ['super_admin'] })).toEqual(['kitchen', 'plant']);
    expect(readableProductionSites(undefined)).toEqual([]);
  });

  it('nobody without permission gets rows: the list matches no side', async () => {
    await service.findAll({} as any, { permissions: [] });
    expect(sides()).toEqual([]);
  });

  it('says which screen owns each row and where it comes from', async () => {
    prisma.production_orders.findMany.mockResolvedValue([
      { id: 4, production_site: 'plant', order_number: 'OP-4', source: 'manual' },
      { id: 3, production_site: 'kitchen', order_number: 'OP-3', source: 'manual' },
      { id: 2, production_site: null, order_number: 'OP-2', source: 'manual' },
      { id: 1, production_site: null, order_number: null, source: 'manual' },
    ]);
    prisma.production_orders.count.mockResolvedValue(4);
    const result = await service.findAll({ page: 2, limit: 4 } as any, both);
    expect(result.data.map((r: Row) => r.site)).toEqual(['plant', 'kitchen', 'plant', 'kitchen']);
    expect(result).toMatchObject({ total: 4, page: 2, limit: 4 });
    expect(prisma.production_orders.findMany.mock.calls[0][0]).toMatchObject({ skip: 4, take: 4 });
  });

  it('the default plant also shows the orders without plant; another plant only its own', async () => {
    await service.findAll({ plant_id: 1 } as any, both);
    for (const side of sides()) {
      expect(side.AND[1]).toEqual({ OR: [{ plant_id: 1 }, { plant_id: null }] });
    }
    prisma.production_orders.findMany.mockClear();
    await service.findAll({ plant_id: 2 } as any, both);
    for (const side of sides()) expect(side.AND[1]).toEqual({ plant_id: 2 });
  });

  it('origin splits orders from sales and warehouse replenishment', async () => {
    await service.findAll({ origin: 'order' } as any, both);
    expect(where().order_id).toEqual({ not: null });
    prisma.production_orders.findMany.mockClear();
    await service.findAll({ origin: 'stock' } as any, both);
    expect(where().order_id).toBeNull();
  });

  it('search matches the number, the product and the sale number', async () => {
    await service.findAll({ search: ' pan ' } as any, both);
    const contains = { contains: 'pan', mode: 'insensitive' };
    expect(where().AND[1].OR).toEqual([
      { order_number: contains },
      { product: { name: contains } },
      { sale_order: { order_number: contains } },
    ]);
  });

  describe('a person assigned to plant 3', () => {
    beforeEach(() => {
      setContext({ roles: ['employee'] });
      prisma.manufacturing_plant_users.findMany.mockResolvedValue([{ plant_id: 3 }]);
    });

    it('plant orders: only theirs; kitchen orders: theirs and those without plant', async () => {
      await service.findAll({} as any, both);
      const [kitchen, plant] = sides();
      expect(kitchen.AND[1]).toEqual({ OR: [{ plant_id: { in: [3] } }, { plant_id: null }] });
      expect(plant.AND[1]).toEqual({ plant_id: { in: [3] } });
    });

    it('another plant is refused and nothing is read', async () => {
      await expect(service.findAll({ plant_id: 4 } as any, both)).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_ACCESS_DENIED',
      });
      expect(prisma.production_orders.findMany).not.toHaveBeenCalled();
    });
  });
});
