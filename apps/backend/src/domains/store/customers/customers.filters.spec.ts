import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';

/**
 * Filtros del listado de clientes por segmento y etiqueta.
 *
 * Lo que se protege aquí es que el filtro llegue a la CONSULTA (no se filtre en
 * memoria) y que el scope de tienda sea explícito en la etiqueta: una etiqueta
 * de otra tienda nunca puede matchear aunque su id venga en la URL.
 */
describe('CustomersService — filtros por etiqueta y segmento', () => {
  const STORE = 7;

  function build() {
    const users = { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) };
    const tags = { findMany: jest.fn().mockResolvedValue([]) };
    const segments = { findMany: jest.fn().mockResolvedValue([]) };
    const prisma = { users, crm_tags: tags, crm_segments: segments };
    const service = new CustomersService(prisma as never, {} as never);
    return { service, users, tags, segments };
  }

  it('la etiqueta filtra en la consulta con store_id explícito', async () => {
    const { service, users } = build();

    await service.findAll(STORE, { tag_ids: [11, 12] } as never);

    const where = users.findMany.mock.calls[0][0].where;
    expect(where.crm_customer_tags).toEqual({
      some: { store_id: STORE, tag_id: { in: [11, 12] } },
    });
    expect(where.id).toBeUndefined();
  });

  it('segmento vacío devuelve una página vacía sin consultar clientes', async () => {
    const { service, users } = build();

    const result = await service.findAll(STORE, { customer_ids: [] } as never);

    expect(users.findMany).toHaveBeenCalled();
    expect(users.findMany.mock.calls[0][0].where.id).toEqual({ in: [] });
    expect(result.data).toEqual([]);
  });

  it('segmento resuelto se aplica como id IN (...) y se combina con la etiqueta', async () => {
    const { service, users } = build();

    await service.findAll(STORE, { customer_ids: [3, 9], tag_ids: [11] } as never);

    const where = users.findMany.mock.calls[0][0].where;
    expect(where.id).toEqual({ in: [3, 9] });
    expect(where.crm_customer_tags).toEqual({
      some: { store_id: STORE, tag_id: { in: [11] } },
    });
  });

  describe('import_run («Ver clientes importados», e2-11)', () => {
    const RUN = '00000000-0000-4000-8000-000000000012';
    const withRun = (rows: { from: number; to: number }[]) => {
      const world = build();
      const queryRaw = jest.fn().mockResolvedValue(rows);
      (world.service as any).prisma.$queryRaw = queryRaw;
      return { ...world, queryRaw };
    };

    it('se suma al segmento, la etiqueta y la búsqueda, con la tienda explícita', async () => {
      const { service, users, queryRaw } = withRun([{ from: 40, to: 79 }]);

      await service.findAll(STORE, { import_run: RUN, customer_ids: [41, 90], tag_ids: [11], search: 'Ana' });

      const where = users.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        // Del segmento, los que son de la importación.
        AND: [{ id: { in: [41] } }],
        store_users: { some: { store_id: STORE } },
        crm_customer_tags: { some: { store_id: STORE } },
      });
      expect(where.id).toBeUndefined();
      expect(where.OR.length).toBeGreaterThan(0);
      expect(users.count.mock.calls[0][0].where).toEqual(where);
      expect(queryRaw.mock.calls[0][0].values).toEqual(expect.arrayContaining([STORE, RUN, 'customers']));
    });

    it('de otra tienda, o ilegible, no deja a nadie y no da error', async () => {
      const { service, users, queryRaw } = withRun([]);

      await service.findAll(STORE, { import_run: RUN });
      await service.findAll(STORE, { import_run: "x' OR 1=1" });

      for (const [{ where }] of users.findMany.mock.calls) {
        expect(where.AND).toEqual([{ id: { in: [] } }]);
      }
      expect(queryRaw).toHaveBeenCalledTimes(1);
    });

    it('el controlador lo lee de la URL, solo o junto a un segmento', async () => {
      const findAll = jest.fn().mockResolvedValue({ data: [] });
      const none = {} as never;
      const segments = { resolveSaved: jest.fn(), memberIds: jest.fn().mockResolvedValue([41]) };
      const controller = new CustomersController(
        { findAll, segmentsOfStore: jest.fn().mockResolvedValue([{ id: 5, filter: {}, is_dynamic: true }]) } as never,
        none, none, none, none, segments as never,
      );
      const list = (segment?: string, run?: string) =>
        controller.findAll({ user: { store_id: STORE } } as never, undefined, undefined, undefined, undefined, undefined, undefined, segment, run);

      await list(undefined, RUN);
      await list('5', RUN);
      await list(undefined, '');

      expect(findAll.mock.calls[0]).toEqual([STORE, expect.objectContaining({ import_run: RUN })]);
      expect(findAll.mock.calls[1]).toEqual([STORE, expect.objectContaining({ import_run: RUN, customer_ids: [41] })]);
      expect(findAll.mock.calls[2][1]).not.toHaveProperty('import_run');
    });
  });

  it('sin filtros nuevos la consulta queda como antes', async () => {
    const { service, users } = build();

    await service.findAll(STORE, {} as never);

    const where = users.findMany.mock.calls[0][0].where;
    expect(where.crm_customer_tags).toBeUndefined();
    expect(where.id).toBeUndefined();
  });

  it('las opciones ocultan etiquetas sin clientes y segmentos contados en cero', async () => {
    const { service, tags, segments } = build();
    tags.findMany.mockResolvedValue([
      { id: 1, name: 'VIP', color: '#f00', group_name: null, _count: { customer_tags: 4 } },
      { id: 2, name: 'Sin uso', color: null, group_name: null, _count: { customer_tags: 0 } },
    ]);
    segments.findMany.mockResolvedValue([
      { id: 5, name: 'Compradores', last_count: 12 },
      { id: 6, name: 'Nunca contado', last_count: null },
    ]);

    const options = await service.filterOptions(STORE);

    expect(options.tags).toEqual([{ id: 1, name: 'VIP', color: '#f00', group_name: null }]);
    expect(options.segments).toEqual([
      { id: 5, name: 'Compradores', count: 12 },
      { id: 6, name: 'Nunca contado', count: null },
    ]);
  });

  it('las opciones solo miran la tienda del contexto', async () => {
    const { service, tags, segments } = build();

    await service.filterOptions(STORE);

    expect(tags.findMany.mock.calls[0][0].where).toEqual({ store_id: STORE });
    expect(segments.findMany.mock.calls[0][0].where).toMatchObject({ store_id: STORE });
  });
});
