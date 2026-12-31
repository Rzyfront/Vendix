import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ManufacturingPlantsService, OPEN_ORDER_STATUSES } from './manufacturing-plants.service';

type Row = Record<string, any>;

/**
 * QUI-1013 — production plants. The Prisma double stands for the store-scoped
 * client: a row of another store is simply not returned by `findFirst`
 * (the scoping itself is pinned in store-prisma.manufacturing-plants.spec.ts).
 */
describe('ManufacturingPlantsService', () => {
  let prisma: any;
  let service: ManufacturingPlantsService;
  let plants: Row[];
  /** QUI-1013 fase 2 — rows of manufacturing_plant_users of the store. */
  let assignments: Row[];

  const plant = (over: Row = {}): Row => ({
    id: 1,
    store_id: 1,
    name: 'Planta principal',
    input_location_id: 10,
    output_location_id: 20,
    manager_user_id: null,
    is_active: true,
    assigned_users: [],
    ...over,
  });

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 1, user_id: 42 } as any);
    plants = [plant()];
    assignments = [];
    prisma = {
      manufacturing_plants: {
        findMany: jest.fn(async ({ where, take }: Row = {}) => {
          const rows = plants
            .filter((p) => where?.is_active === undefined || p.is_active === where.is_active)
            .filter((p) => !where?.id?.in || where.id.in.includes(p.id))
            .sort((a, b) => a.id - b.id);
          return take ? rows.slice(0, take) : rows;
        }),
        findFirst: jest.fn(async ({ where }: Row) => {
          if (where?.name) return null; // no name clash unless a test says so
          if (where?.code) return plants.find((p) => p.code === where.code && p.id !== where.NOT?.id) ?? null;
          if (where?.id === undefined) {
            // findDefaultPlantId: active plant marked is_default, else lowest id.
            const active = plants
              .filter((p) => p.is_active)
              .sort((a, b) => Number(!!b.is_default) - Number(!!a.is_default) || a.id - b.id);
            return active[0] ? { id: active[0].id } : null;
          }
          return plants.find((p) => p.id === where.id) ?? null;
        }),
        create: jest.fn(async ({ data }: Row) => {
          const row = { id: 99, assigned_users: [], ...data };
          plants.push(row);
          return { id: row.id };
        }),
        updateMany: jest.fn(async () => ({ count: 1 })),
        count: jest.fn(async ({ where }: Row) =>
          plants.filter((p) => p.is_active === where.is_active && p.id !== where.NOT?.id).length,
        ),
      },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
      inventory_locations: { findFirst: jest.fn().mockResolvedValue({ id: 10 }) },
      store_users: {
        findFirst: jest.fn().mockResolvedValue({ id: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      products: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn(async ({ where }: Row) => where.id.in.length),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      production_orders: { count: jest.fn().mockResolvedValue(0) },
      manufacturing_plant_users: {
        findMany: jest.fn(async ({ where }: Row) =>
          where.plant_id !== undefined
            ? assignments.filter((a) => a.plant_id === where.plant_id)
            : assignments.filter((a) => a.store_id === where.store_id && a.user_id === where.user_id),
        ),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    service = new ManufacturingPlantsService(prisma);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('create', () => {
    const dto = { name: 'Camisas', input_location_id: 11, output_location_id: 12 };

    it('creates the plant in the current store, active, without manager by default', async () => {
      const created = await service.create(dto);
      expect(prisma.manufacturing_plants.create).toHaveBeenCalledWith({
        data: {
          store_id: 1,
          name: 'Camisas',
          input_location_id: 11,
          output_location_id: 12,
          manager_user_id: null,
          is_active: true,
        },
        select: { id: true },
      });
      expect(created).toMatchObject({ id: 99, name: 'Camisas' });
    });

    it('rejects a location that is not in the store', async () => {
      prisma.inventory_locations.findFirst.mockResolvedValueOnce(null);
      await expect(service.create(dto)).rejects.toMatchObject({
        errorCode: 'MFG_INVALID_LOCATION',
      });
      expect(prisma.manufacturing_plants.create).not.toHaveBeenCalled();
    });

    it('rejects a manager who is not active staff of the store', async () => {
      prisma.store_users.findFirst.mockResolvedValueOnce(null);
      await expect(service.create({ ...dto, manager_user_id: 7 })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_INVALID_MANAGER',
      });
      expect(prisma.store_users.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ user_id: 7 }) }),
      );
      expect(prisma.manufacturing_plants.create).not.toHaveBeenCalled();
    });

    it('rejects a repeated name, ignoring case', async () => {
      prisma.manufacturing_plants.findFirst.mockResolvedValueOnce({ id: 1 });
      await expect(service.create({ ...dto, name: 'planta PRINCIPAL' })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_NAME_DUPLICATE',
      });
      expect(prisma.manufacturing_plants.findFirst.mock.calls[0][0].where).toEqual({
        name: { equals: 'planta PRINCIPAL', mode: 'insensitive' },
      });
      expect(prisma.manufacturing_plants.create).not.toHaveBeenCalled();
    });

    it('maps a unique-index race (P2002) to the duplicate-name error', async () => {
      prisma.manufacturing_plants.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
      );
      await expect(service.create(dto)).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_NAME_DUPLICATE',
      });
    });

    it('requires a store in context', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({} as any);
      await expect(service.create(dto)).rejects.toMatchObject({
        errorCode: 'STORE_CONTEXT_001',
      });
    });
  });

  describe('update / deactivate', () => {
    it('edits only the fields sent, with a store-scoped write', async () => {
      await service.update(1, { name: 'Pantalones', manager_user_id: null });
      const args = prisma.manufacturing_plants.updateMany.mock.calls[0][0];
      expect(args.where).toEqual({ id: 1, store_id: 1 });
      expect(args.data).toMatchObject({ name: 'Pantalones', manager_user_id: null });
      expect(args.data).not.toHaveProperty('input_location_id');
      expect(args.data).not.toHaveProperty('is_active');
    });

    it('does not deactivate a plant with orders still in production', async () => {
      prisma.production_orders.count.mockResolvedValueOnce(2);
      await expect(service.update(1, { is_active: false })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_HAS_OPEN_ORDERS',
      });
      expect(prisma.production_orders.count).toHaveBeenCalledWith({
        where: { plant_id: 1, status: { in: [...OPEN_ORDER_STATUSES] } },
      });
      expect(prisma.manufacturing_plants.updateMany).not.toHaveBeenCalled();
    });

    it('deactivates a plant without open orders', async () => {
      await service.update(1, { is_active: false });
      expect(prisma.manufacturing_plants.updateMany.mock.calls[0][0].data.is_active).toBe(false);
    });

    it("another store's plant is not found and nothing is written", async () => {
      await expect(service.update(555, { name: 'X' })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_NOT_FOUND',
      });
      expect(prisma.manufacturing_plants.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1532: código y productos de la planta', () => {
    const dto = { name: 'Panadería', input_location_id: 11, output_location_id: 12 };
    const repeated = (target: string) =>
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: [target] },
      });

    it('crea la planta con su código y le asigna los productos elegidos, sin repetir', async () => {
      await service.create({ ...dto, code: 'PAN', product_ids: [5, 6, 5] });
      expect(prisma.manufacturing_plants.create.mock.calls[0][0].data.code).toBe('PAN');
      expect(prisma.products.updateMany).toHaveBeenLastCalledWith({
        where: { store_id: 1, id: { in: [5, 6] } },
        data: { production_plant_id: 99 },
      });
    });

    it('un código que ya usa otra planta se rechaza al crear y al editar; el propio no choca', async () => {
      plants = [plant({ code: 'PAN' }), plant({ id: 2, name: 'Otra' })];
      const error = { errorCode: 'MFG_PLANT_CODE_DUPLICATE' };
      await expect(service.create({ ...dto, code: 'PAN' })).rejects.toMatchObject(error);
      await expect(service.update(2, { code: 'PAN' })).rejects.toMatchObject(error);
      await service.update(1, { code: 'PAN' });
      expect(prisma.manufacturing_plants.updateMany).toHaveBeenCalledTimes(1);
    });

    it('la carrera contra el índice único dice cuál se repite: el código o el nombre', async () => {
      prisma.manufacturing_plants.create.mockRejectedValueOnce(repeated('code'));
      await expect(service.create({ ...dto, code: 'PAN' })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_CODE_DUPLICATE',
      });
      prisma.manufacturing_plants.create.mockRejectedValueOnce(repeated('name'));
      await expect(service.create(dto)).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_NAME_DUPLICATE',
      });
    });

    it('un producto que la tienda no produce se rechaza y no se guarda nada', async () => {
      prisma.products.count.mockResolvedValueOnce(1);
      await expect(service.update(1, { product_ids: [5, 6] })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_INVALID_PRODUCT',
      });
      expect(prisma.products.updateMany).not.toHaveBeenCalled();
      expect(prisma.manufacturing_plants.updateMany).not.toHaveBeenCalled();
    });

    it('al editar, los que se quitan vuelven a la planta por defecto; los archivados no se tocan', async () => {
      await service.update(1, { product_ids: [] });
      expect(prisma.products.updateMany.mock.calls).toEqual([
        [
          {
            where: {
              store_id: 1,
              production_plant_id: 1,
              id: { notIn: [] },
              state: { not: 'archived' },
            },
            data: { production_plant_id: null },
          },
        ],
      ]);
    });

    it('la lista de productos trae lo que se produce y lo ya asignado, nunca lo archivado', async () => {
      await service.producibleProducts();
      expect(prisma.products.findMany.mock.calls[0][0].where).toEqual({
        OR: [
          { is_batch_produced: true },
          { recipes: { some: { is_active: true } } },
          { production_plant_id: { not: null } },
        ],
        state: { not: 'archived' },
      });
    });

    it('editar sin product_ids ni código no los toca', async () => {
      await service.update(1, { name: 'Nueva' });
      expect(prisma.products.updateMany).not.toHaveBeenCalled();
      expect(prisma.manufacturing_plants.updateMany.mock.calls[0][0].data).not.toHaveProperty('code');
    });
  });

  describe('findAll', () => {
    it('marks the main plant (first active by id) and hides inactive ones by default', async () => {
      plants = [plant({ id: 1, is_active: false }), plant({ id: 2, name: 'B' }), plant({ id: 3, name: 'C' })];
      const rows = await service.findAll();
      expect(rows.map((r) => [r.id, r.is_main])).toEqual([
        [2, true],
        [3, false],
      ]);
      const all = await service.findAll({ include_inactive: true });
      expect(all.map((r) => [r.id, r.is_main])).toEqual([
        [1, false],
        [2, true],
        [3, false],
      ]);
    });

    it('cuenta los productos asignados a cada planta sin contar los archivados', async () => {
      plants = [
        plant({ id: 1, _count: { products_produced: 4 } }),
        plant({ id: 2, name: 'B', _count: { products_produced: 0 } }),
      ];
      const rows = await service.findAll();
      expect(rows.map((r) => [r.id, r.product_count])).toEqual([
        [1, 4],
        [2, 0],
      ]);
      expect(rows[0]).not.toHaveProperty('_count');
      const include = prisma.manufacturing_plants.findMany.mock.calls[0][0].include;
      expect(include._count).toEqual({
        select: { products_produced: { where: { state: { not: 'archived' } } } },
      });
    });
  });

  describe('resolveForOrder', () => {
    it('one active plant: the order gets it without choosing', async () => {
      await expect(service.resolveForOrder()).resolves.toBe(1);
    });

    it('no plant: the order stays without plant (pre-plant behavior)', async () => {
      plants = [];
      await expect(service.resolveForOrder()).resolves.toBeNull();
    });

    it('several active plants and none chosen: MFG_PLANT_REQUIRED', async () => {
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B' })];
      await expect(service.resolveForOrder()).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_REQUIRED',
      });
    });

    it('several plants, one inactive: the only active one is used', async () => {
      plants = [plant({ id: 1, is_active: false }), plant({ id: 2, name: 'B' })];
      await expect(service.resolveForOrder()).resolves.toBe(2);
    });

    it('an explicit active plant is kept', async () => {
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B' })];
      await expect(service.resolveForOrder(2)).resolves.toBe(2);
    });

    it('an explicit inactive plant is rejected', async () => {
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B', is_active: false })];
      await expect(service.resolveForOrder(2)).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_INACTIVE',
      });
    });

    it("another store's plant id is not found", async () => {
      await expect(service.resolveForOrder(555)).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_NOT_FOUND',
      });
    });
  });

  describe('planta por defecto', () => {
    /** Applies the real updateMany writes, enforcing the one-default-per-store partial index. */
    const applyWrites = () => {
      prisma.manufacturing_plants.updateMany.mockImplementation(async ({ where, data }: Row) => {
        const rows = plants.filter(
          (p) =>
            (where.id === undefined || p.id === where.id) &&
            (where.store_id === undefined || p.store_id === where.store_id) &&
            (where.is_default === undefined || !!p.is_default === where.is_default) &&
            (where.NOT?.id === undefined || p.id !== where.NOT.id),
        );
        rows.forEach((p) => Object.assign(p, data));
        const defaults = plants.filter((p) => p.store_id === 1 && p.is_default);
        if (defaults.length > 1) throw Object.assign(new Error('unique'), { code: 'P2002' });
        return { count: rows.length };
      });
    };

    it('marcar una planta desmarca la anterior en la misma transacción: queda una sola por tienda', async () => {
      plants = [plant({ id: 1, is_default: true }), plant({ id: 2, name: 'Panadería' })];
      applyWrites();

      const result = await service.setDefault(2);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(plants.filter((p) => p.is_default).map((p) => p.id)).toEqual([2]);
      expect(result).toMatchObject({ id: 2 });
      // The previous default is cleared before the new one is set.
      const writes = prisma.manufacturing_plants.updateMany.mock.calls.map((c: Row[]) => c[0].data.is_default);
      expect(writes).toEqual([false, true]);
    });

    it('una planta inactiva no puede ser la por defecto', async () => {
      plants = [plant({ id: 1 }), plant({ id: 2, is_active: false })];
      await expect(service.setDefault(2)).rejects.toMatchObject({ errorCode: 'MFG_PLANT_INACTIVE' });
      expect(prisma.manufacturing_plants.updateMany).not.toHaveBeenCalled();
    });

    it('no se desactiva la planta por defecto sin elegir otra', async () => {
      plants = [plant({ id: 1, is_default: true }), plant({ id: 2, name: 'Panadería' })];
      await expect(service.update(1, { is_active: false })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_DEFAULT_LOCKED',
      });
      expect(prisma.manufacturing_plants.updateMany).not.toHaveBeenCalled();
    });

    it('sin ninguna marcada, la por defecto efectiva (menor id activa) tampoco se desactiva', async () => {
      plants = [plant({ id: 1, is_default: false }), plant({ id: 2, name: 'Panadería', is_default: false })];
      await expect(service.update(1, { is_active: false })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_DEFAULT_LOCKED',
      });
      expect(prisma.manufacturing_plants.updateMany).not.toHaveBeenCalled();
    });

    it('sin ninguna marcada, una planta que no es la por defecto efectiva sí se desactiva', async () => {
      plants = [plant({ id: 1, is_default: false }), plant({ id: 2, name: 'Panadería', is_default: false })];
      await service.update(2, { is_active: false });
      expect(prisma.manufacturing_plants.updateMany.mock.calls[0][0].data.is_active).toBe(false);
    });

    it('la única planta activa, aunque sea la por defecto, sí se desactiva y deja de serlo', async () => {
      plants = [plant({ id: 1, is_default: true })];
      await service.update(1, { is_active: false });
      expect(prisma.manufacturing_plants.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ is_active: false, is_default: false }) }),
      );
    });

    it('findAll marca la planta por defecto (la marcada; sin marca, la activa de menor id)', async () => {
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'Panadería', is_default: true })];
      prisma.manufacturing_plants.findMany.mockResolvedValueOnce(plants.map((p) => ({ ...p })));
      const marked = await service.findAll();
      expect(marked.map((p: Row) => [p.id, p.is_default, p.is_main])).toEqual([
        [1, false, false],
        [2, true, true],
      ]);

      plants = [plant({ id: 3 }), plant({ id: 4, name: 'Panadería' })];
      prisma.manufacturing_plants.findMany.mockResolvedValueOnce(plants.map((p) => ({ ...p })));
      const unmarked = await service.findAll();
      expect(unmarked.map((p: Row) => p.is_default)).toEqual([true, false]);
    });
  });

  describe('personas con acceso a la planta (QUI-1013 fase 2)', () => {
    const asUser = (over: Row = {}) =>
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 1, organization_id: 1, user_id: 42, roles: ['employee'], ...over } as any);
    const assign = (...plantIds: number[]) => {
      assignments = plantIds.map((plant_id) => ({ store_id: 1, user_id: 42, plant_id }));
    };

    it('crear con user_ids valida que sean del equipo activo y guarda las asignaciones', async () => {
      asUser({ roles: ['owner'] });
      prisma.store_users.findMany.mockResolvedValueOnce([{ user_id: 7 }, { user_id: 8 }]);
      await service.create({ name: 'Camisas', input_location_id: 11, output_location_id: 12, user_ids: [7, 8] });
      expect(prisma.store_users.findMany).toHaveBeenCalledWith({
        where: {
          user_id: { in: [7, 8] },
          user: { state: 'active', user_roles: { some: { roles: { name: { not: 'customer' } } } } },
        },
        select: { user_id: true },
      });
      expect(prisma.manufacturing_plant_users.deleteMany).toHaveBeenCalledWith({
        where: { store_id: 1, plant_id: 99, user_id: { notIn: [7, 8] } },
      });
      expect(prisma.manufacturing_plant_users.createMany).toHaveBeenCalledWith({
        data: [
          { store_id: 1, plant_id: 99, user_id: 7, created_by: 42 },
          { store_id: 1, plant_id: 99, user_id: 8, created_by: 42 },
        ],
        skipDuplicates: true,
      });
    });

    it('un usuario que no es del equipo activo → MFG_PLANT_INVALID_USER y no se crea la planta', async () => {
      asUser({ roles: ['admin'] });
      prisma.store_users.findMany.mockResolvedValueOnce([{ user_id: 7 }]);
      await expect(
        service.create({ name: 'Camisas', input_location_id: 11, output_location_id: 12, user_ids: [7, 9] }),
      ).rejects.toMatchObject({ errorCode: 'MFG_PLANT_INVALID_USER' });
      expect(prisma.manufacturing_plants.create).not.toHaveBeenCalled();
      expect(prisma.manufacturing_plant_users.createMany).not.toHaveBeenCalled();
    });

    it('editar con user_ids reemplaza el conjunto; [] quita a todos', async () => {
      asUser({ roles: ['owner'] });
      prisma.store_users.findMany.mockResolvedValueOnce([{ user_id: 5 }]);
      await service.update(1, { user_ids: [5] });
      expect(prisma.manufacturing_plant_users.deleteMany).toHaveBeenLastCalledWith({
        where: { store_id: 1, plant_id: 1, user_id: { notIn: [5] } },
      });
      await service.update(1, { user_ids: [] });
      expect(prisma.manufacturing_plant_users.deleteMany).toHaveBeenLastCalledWith({
        where: { store_id: 1, plant_id: 1, user_id: { notIn: [] } },
      });
      expect(prisma.manufacturing_plant_users.createMany).toHaveBeenCalledTimes(1);
    });

    it('QUI-1013 r1: la planta y sus personas se guardan en la MISMA transacción (crear y editar)', async () => {
      asUser({ roles: ['owner'] });
      let inTx = false;
      const seen: string[] = [];
      prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => {
        inTx = true;
        try {
          return await cb(prisma);
        } finally {
          inTx = false;
        }
      });
      const track = (name: string, result: unknown) =>
        jest.fn(async () => {
          seen.push(`${name}:${inTx ? 'tx' : 'outside'}`);
          return result;
        });
      prisma.manufacturing_plants.create = track('create', { id: 99 });
      prisma.manufacturing_plants.updateMany = track('update', { count: 1 });
      prisma.manufacturing_plant_users.deleteMany = track('users', { count: 0 });
      prisma.store_users.findMany.mockResolvedValue([{ user_id: 7 }]);
      plants.push(plant({ id: 99 }));

      await service.create({ name: 'Camisas', input_location_id: 11, output_location_id: 12, user_ids: [7] });
      await service.update(1, { name: 'Otra', user_ids: [7] });
      expect(seen).toEqual(['create:tx', 'users:tx', 'update:tx', 'users:tx']);
    });

    it('QUI-1013 r1: si guardar las personas falla, la edición de la planta tampoco queda (un solo $transaction)', async () => {
      asUser({ roles: ['owner'] });
      prisma.store_users.findMany.mockResolvedValue([{ user_id: 7 }]);
      prisma.manufacturing_plant_users.createMany.mockRejectedValueOnce(new Error('boom'));
      await expect(service.update(1, { name: 'Otra', user_ids: [7] })).rejects.toThrow('boom');
      // Both writes ran inside the single transaction callback that rejected.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.manufacturing_plants.updateMany).toHaveBeenCalledTimes(1);
    });

    it('QUI-1013 r1: un usuario que no es dueño/admin no asigna personas: ni a sí mismo al crear, ni a otros al editar', async () => {
      asUser({ roles: ['employee'] });
      await expect(
        service.create({ name: 'Camisas', input_location_id: 11, output_location_id: 12, user_ids: [42] }),
      ).rejects.toMatchObject({ errorCode: 'MFG_PLANT_USERS_FORBIDDEN' });
      expect(prisma.manufacturing_plants.create).not.toHaveBeenCalled();

      assign(2);
      plants.push(plant({ id: 2 }));
      await expect(service.update(2, { user_ids: [42, 8] })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_USERS_FORBIDDEN',
      });
      await expect(service.update(2, { user_ids: [] })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_USERS_FORBIDDEN',
      });
      expect(prisma.manufacturing_plants.updateMany).not.toHaveBeenCalled();
      expect(prisma.manufacturing_plant_users.deleteMany).not.toHaveBeenCalled();

      // Saving with the same people (e.g. only renaming) is allowed.
      prisma.store_users.findMany.mockResolvedValueOnce([{ user_id: 42 }]);
      await service.update(2, { name: 'Otra', user_ids: [42] });
      expect(prisma.manufacturing_plants.updateMany).toHaveBeenCalledTimes(1);
    });

    it('QUI-1013 r1: un operario restringido a otra planta crea una sin personas y la recibe (sin 403 después de escribir)', async () => {
      asUser({ roles: ['employee'] });
      assign(2);
      plants.push(plant({ id: 2 }));
      await expect(
        service.create({ name: 'Camisas', input_location_id: 11, output_location_id: 12 }),
      ).resolves.toMatchObject({ id: 99, user_count: 0 });
    });

    it('editar sin user_ids no toca las asignaciones', async () => {
      await service.update(1, { name: 'Otra' });
      expect(prisma.manufacturing_plant_users.deleteMany).not.toHaveBeenCalled();
      expect(prisma.manufacturing_plant_users.createMany).not.toHaveBeenCalled();
    });

    it('la planta devuelve las personas con acceso y cuántas son', async () => {
      plants = [
        plant({
          id: 1,
          assigned_users: [{ user: { id: 7, first_name: 'Ana', last_name: 'Ruiz' } }],
        }),
      ];
      const [row] = await service.findAll();
      expect(row).toMatchObject({
        users: [{ id: 7, first_name: 'Ana', last_name: 'Ruiz' }],
        user_count: 1,
      });
      expect(row).not.toHaveProperty('assigned_users');
      await expect(service.findOne(1)).resolves.toMatchObject({ user_count: 1 });
    });

    it('operario asignado a la planta 2: la lista solo trae esa planta', async () => {
      asUser();
      assign(2);
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B' }), plant({ id: 3, name: 'C' })];
      const rows = await service.findAll();
      expect(rows.map((r) => r.id)).toEqual([2]);
      expect(prisma.manufacturing_plants.findMany.mock.calls[0][0].where).toEqual({
        is_active: true,
        id: { in: [2] },
      });
    });

    it('operario asignado a la planta 2: abrir la planta 1 → 403 MFG_PLANT_ACCESS_DENIED', async () => {
      asUser();
      assign(2);
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B' })];
      await expect(service.findOne(1)).rejects.toMatchObject({ errorCode: 'MFG_PLANT_ACCESS_DENIED' });
      await expect(service.findOne(2)).resolves.toMatchObject({ id: 2 });
    });

    it('usuario sin asignación ve todas las plantas (como antes)', async () => {
      asUser();
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B' })];
      const rows = await service.findAll();
      expect(rows.map((r) => r.id)).toEqual([1, 2]);
    });

    it('dueño o administrador ve todas aunque esté asignado, sin leer asignaciones', async () => {
      for (const roles of [['owner'], ['admin'], ['super_admin']]) {
        asUser({ roles });
        assign(2);
        plants = [plant({ id: 1 }), plant({ id: 2, name: 'B' })];
        const rows = await service.findAll();
        expect(rows.map((r) => r.id)).toEqual([1, 2]);
      }
      expect(prisma.manufacturing_plant_users.findMany).not.toHaveBeenCalled();
    });

    it('orden nueva de un operario con una sola planta suya: se asigna sola aunque haya varias', async () => {
      asUser();
      assign(2);
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B' }), plant({ id: 3, name: 'C' })];
      await expect(service.resolveForOrder()).resolves.toBe(2);
    });

    it('orden nueva en una planta que no es suya → 403; con dos suyas y ninguna elegida → MFG_PLANT_REQUIRED', async () => {
      asUser();
      assign(2, 3);
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B' }), plant({ id: 3, name: 'C' })];
      await expect(service.resolveForOrder(1)).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_ACCESS_DENIED',
      });
      await expect(service.resolveForOrder()).rejects.toMatchObject({ errorCode: 'MFG_PLANT_REQUIRED' });
      await expect(service.resolveForOrder(3)).resolves.toBe(3);
    });

    it('operario cuyas plantas están todas inactivas no crea órdenes sin planta', async () => {
      asUser();
      assign(2);
      plants = [plant({ id: 1 }), plant({ id: 2, name: 'B', is_active: false })];
      await expect(service.resolveForOrder()).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_ACCESS_DENIED',
      });
    });
  });
});
