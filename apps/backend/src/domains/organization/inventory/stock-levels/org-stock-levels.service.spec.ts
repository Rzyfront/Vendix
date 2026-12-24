import { BadRequestException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { OrgStockLevelsController } from './org-stock-levels.controller';
import { OrgStockLevelsService } from './org-stock-levels.service';

/**
 * QUI-1269. Historia: como administrador de una organización con varias
 * tiendas, en Inventario › Niveles de stock, quiero ver todas las tiendas y
 * bodegas con stock y totales de todo el inventario, no solo de la página.
 */
describe('OrgStockLevelsService (QUI-1269)', () => {
  const ORG_ID = 7;
  let prisma: any;
  let orgPrisma: any;
  let service: OrgStockLevelsService;

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORG_ID);
    prisma = {
      stock_levels: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest.fn().mockResolvedValue({
          _count: { _all: 60 },
          _sum: { quantity_available: 900, quantity_reserved: 12 },
        }),
      },
      inventory_locations: { findMany: jest.fn().mockResolvedValue([]) },
    };
    orgPrisma = {
      getScopedWhere: jest.fn(async ({ organization_id, store_id_filter }) =>
        store_id_filter == null
          ? { organization_id }
          : { organization_id, store_id: store_id_filter },
      ),
    };
    service = new OrgStockLevelsService(prisma, orgPrisma, {} as any);
  });

  afterEach(() => jest.restoreAllMocks());

  const listArgs = () => prisma.stock_levels.findMany.mock.calls[0][0];

  it('sin parámetros nuevos, la lista conserva filtro, orden y página de siempre', async () => {
    await service.findAll({});

    expect(listArgs()).toEqual(
      expect.objectContaining({
        where: { inventory_locations: { organization_id: ORG_ID } },
        orderBy: [{ id: 'asc' }],
        skip: 0,
        take: 25,
      }),
    );
  });

  it('pagina más allá de los primeros 25 registros y devuelve el total', async () => {
    prisma.stock_levels.count.mockResolvedValue(60);

    const result = await service.findAll({ page: 3, limit: 25 });

    expect(listArgs()).toEqual(expect.objectContaining({ skip: 50, take: 25 }));
    expect(result.meta).toEqual(
      expect.objectContaining({ total: 60, page: 3, total_pages: 3 }),
    );
  });

  it('una ubicación siempre se cruza con la organización del contexto', async () => {
    await service.findAll({ location_id: 999 });
    await service.getSummary({ location_id: 999 });

    const where = {
      location_id: 999,
      inventory_locations: { organization_id: ORG_ID },
    };
    expect(listArgs().where).toEqual(where);
    expect(prisma.stock_levels.aggregate.mock.calls[0][0].where).toEqual(where);
  });

  it('una tienda de otra organización no consulta nada', async () => {
    orgPrisma.getScopedWhere.mockRejectedValue(
      new BadRequestException('Store does not belong'),
    );

    for (const read of [
      () => service.findAll({ store_id: 99 }),
      () => service.getSummary({ store_id: 99 }),
      () => service.getFilterOptions({ store_id: 99 }),
    ]) {
      await expect(read()).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(prisma.stock_levels.findMany).not.toHaveBeenCalled();
    expect(prisma.stock_levels.aggregate).not.toHaveBeenCalled();
    expect(prisma.inventory_locations.findMany).not.toHaveBeenCalled();
  });

  it('los totales usan los mismos filtros que la lista y no la página', async () => {
    prisma.stock_levels.count.mockResolvedValue(4);
    const query = { store_id: 3, search: 'camisa  norte', page: 2, limit: 25 };

    await service.findAll(query);
    const summary = await service.getSummary(query);

    const args = prisma.stock_levels.aggregate.mock.calls[0][0];
    expect(args.where).toEqual(listArgs().where);
    expect(args).not.toHaveProperty('take');
    expect(args.where.AND).toHaveLength(2);
    expect(args.where.inventory_locations).toEqual({
      organization_id: ORG_ID,
      store_id: 3,
    });
    expect(summary).toEqual({
      total: 60,
      available_quantity: 900,
      reserved_quantity: 12,
      out_of_stock: 4,
    });
  });

  it('totales en cero cuando no hay registros', async () => {
    prisma.stock_levels.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _sum: { quantity_available: null, quantity_reserved: null },
    });

    await expect(service.getSummary({})).resolves.toEqual({
      total: 0,
      available_quantity: 0,
      reserved_quantity: 0,
      out_of_stock: 0,
    });
  });

  it('filtra sin stock y ordena en el servidor con desempate estable', async () => {
    await service.findAll({
      only_out_of_stock: true,
      sort_by: 'store_name',
      sort_order: 'desc',
    });

    expect(listArgs().where.quantity_available).toEqual({ lte: 0 });
    expect(listArgs().orderBy).toEqual([
      { inventory_locations: { stores: { name: 'desc' } } },
      { id: 'asc' },
    ]);
  });

  it('opciones: todas las ubicaciones con stock y sus tiendas activas, sin repetir', async () => {
    const store = (id: number, name: string, is_active = true) => ({
      id,
      name,
      is_active,
    });
    prisma.inventory_locations.findMany.mockResolvedValue([
      { id: 1, name: 'Bodega', store_id: 3, stores: store(3, 'Sur') },
      { id: 2, name: 'Bodega', store_id: 2, stores: store(2, 'Norte') },
      { id: 3, name: 'Central', store_id: null, stores: null },
      { id: 4, name: 'Vitrina', store_id: 3, stores: store(3, 'Sur') },
      { id: 5, name: 'Vieja', store_id: 9, stores: store(9, 'Cerrada', false) },
    ]);

    const options = await service.getFilterOptions({});

    expect(prisma.inventory_locations.findMany.mock.calls[0][0].where).toEqual({
      organization_id: ORG_ID,
      stock_levels: { some: {} },
    });
    expect(options.stores).toEqual([
      { id: 2, name: 'Norte' },
      { id: 3, name: 'Sur' },
    ]);
    expect(options.locations.map((l) => l.id)).toEqual([1, 2, 3, 4, 5]);
    expect(options.locations[2].store_name).toBeNull();
  });

  it('las rutas literales se declaran antes de `:id`', () => {
    const methods = Object.getOwnPropertyNames(
      OrgStockLevelsController.prototype,
    );
    expect(methods.indexOf('getSummary')).toBeLessThan(
      methods.indexOf('findOne'),
    );
    expect(methods.indexOf('getFilterOptions')).toBeLessThan(
      methods.indexOf('findOne'),
    );
  });

  it('el endpoint de totales responde con el sobre estándar', async () => {
    const controller = new OrgStockLevelsController(
      service,
      new ResponseService(),
    );
    await expect(controller.getSummary({})).resolves.toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ total: 60 }),
      }),
    );
  });
});
