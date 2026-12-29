import { PriceTiersService } from './price-tiers.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * Regla de la tarifa (odd/tasks/price-tier-adjustments-customers.md S1, S2):
 * el servicio persiste tipo, valor y alcance, y rechaza una regla sin valor.
 */
describe('PriceTiersService — regla de ajuste', () => {
  function makeService(existing: Record<string, unknown> = {}) {
    const prisma = {
      price_tiers: {
        findFirst: jest.fn().mockImplementation(({ where }) =>
          where?.id
            ? Promise.resolve({
                id: where.id,
                name: 'Mayorista',
                kind: 'customer_tier',
                adjustment_type: 'percent_discount',
                adjustment_value: null,
                amount_scope: 'per_unit',
                discount_percentage: 10,
                ...existing,
              })
            : Promise.resolve(null),
        ),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({ id: 1, ...data }),
        ),
        update: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({ id: 1, ...data }),
        ),
        updateMany: jest.fn(),
      },
      order_items: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    return { service: new PriceTiersService(prisma as any), prisma };
  }

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 3 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('crea una tarifa de precio fijo por paquete', async () => {
    const { service, prisma } = makeService();

    await service.create({
      name: 'Fijo',
      adjustment_type: 'fixed_price',
      adjustment_value: 10000,
      amount_scope: 'per_package',
    } as any);

    expect(prisma.price_tiers.create.mock.calls[0][0].data).toMatchObject({
      adjustment_type: 'fixed_price',
      adjustment_value: 10000,
      amount_scope: 'per_package',
    });
  });

  it('sin tipo crea la regla histórica sin adjustment_value', async () => {
    const { service, prisma } = makeService();

    await service.create({ name: 'Mayorista', discount_percentage: 15 } as any);

    expect(prisma.price_tiers.create.mock.calls[0][0].data).toMatchObject({
      discount_percentage: 15,
      adjustment_type: 'percent_discount',
      adjustment_value: null,
      amount_scope: 'per_unit',
    });
  });

  it('rechaza un monto fijo sin valor con PRICE_TIER_ADJUSTMENT_001', async () => {
    const { service, prisma } = makeService();

    await expect(
      service.create({
        name: 'Recargo',
        adjustment_type: 'fixed_amount_surcharge',
      } as any),
    ).rejects.toMatchObject({ errorCode: 'PRICE_TIER_ADJUSTMENT_001' });
    expect(prisma.price_tiers.create).not.toHaveBeenCalled();
  });

  it('al editar valida la regla combinada con lo guardado', async () => {
    const { service, prisma } = makeService();

    await expect(
      service.update(1, { adjustment_type: 'percent_surcharge' } as any),
    ).rejects.toMatchObject({ errorCode: 'PRICE_TIER_ADJUSTMENT_001' });
    expect(prisma.price_tiers.update).not.toHaveBeenCalled();
  });

  it('volver al descuento porcentual limpia adjustment_value', async () => {
    const { service, prisma } = makeService({
      adjustment_type: 'fixed_price',
      adjustment_value: 9000,
    });

    await service.update(1, { adjustment_type: 'percent_discount' } as any);

    expect(prisma.price_tiers.update.mock.calls[0][0].data).toMatchObject({
      adjustment_type: 'percent_discount',
      adjustment_value: null,
    });
  });

  it('editar solo el nombre no toca la regla', async () => {
    const { service, prisma } = makeService();

    await service.update(1, { name: 'Mayorista 2' } as any);

    const data = prisma.price_tiers.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('adjustment_type');
    expect(data).not.toHaveProperty('adjustment_value');
  });
});

/**
 * Un override con `variant_id` de OTRO producto se guardaba igual: la
 * búsqueda de la variante solo leía su costo y, sin fila, caía al costo del
 * producto. El precio quedaba atado a una variante ajena. Spec S11.
 */
describe('PriceTiersService — override de variante ajena', () => {
  it('rechaza una variante que no pertenece al producto sin escribir nada', async () => {
    const prisma = {
      price_tiers: {
        findFirst: jest.fn().mockResolvedValue({
          id: 4,
          name: 'Mayorista',
          kind: 'customer_tier',
          units_per_package: null,
        }),
      },
      products: {
        findFirst: jest.fn().mockResolvedValue({
          id: 7,
          store_id: 3,
          cost_price: 1000,
          price_unit_quantity: null,
        }),
      },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
      product_price_tier_overrides: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        update: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 3 } as any);
    const service = new PriceTiersService(prisma as any);

    await expect(
      service.upsertProductOverride(7, 4, {
        variant_id: 999,
        override_price: 5000,
      } as any),
    ).rejects.toMatchObject({ errorCode: 'PRICE_TIER_OVERRIDE_VARIANT_001' });
    expect(prisma.product_variants.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 999, product_id: 7 },
      }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });
});

/**
 * u3-08 (odd/tasks/importador-universal.md §5.3.1, H13): `upsertProductOverride`
 * y `removeProductOverride` reciben `{ tx? }` aditivo. Sin `tx` escriben
 * igual que hoy (cliente con scope y su propia transacción); con `tx` leen y
 * escriben SOLO por ese cliente, con la tienda explícita, sin abrir otra
 * transacción.
 */
describe('PriceTiersService — overrides con y sin tx (u3-08)', () => {
  const tierRow = {
    id: 4,
    name: 'Mayorista',
    kind: 'customer_tier',
    units_per_package: null,
  };
  const productRow = {
    id: 7,
    store_id: 3,
    cost_price: 1000,
    price_unit_quantity: null,
  };

  /** A client double with every delegate the override writers touch. */
  function client(existing: Record<string, unknown> | null = null) {
    const db: any = {
      price_tiers: { findFirst: jest.fn().mockResolvedValue(tierRow) },
      products: { findFirst: jest.fn().mockResolvedValue(productRow) },
      product_variants: {
        findFirst: jest.fn().mockResolvedValue({ cost_price: null }),
        count: jest.fn().mockResolvedValue(0),
      },
      product_price_tier_overrides: {
        findFirst: jest.fn().mockResolvedValue(existing),
        create: jest
          .fn()
          .mockImplementation(({ data }) => Promise.resolve({ id: 50, ...data })),
        update: jest
          .fn()
          .mockImplementation(({ data }) => Promise.resolve({ id: 9, ...data })),
        delete: jest.fn().mockResolvedValue({ id: 9 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      product_price_tier_assignments: {
        updateMany: jest.fn(),
        upsert: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    return db;
  }

  function scoped(existing: Record<string, unknown> | null = null) {
    const prisma = client(existing);
    const inner = client(existing);
    prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(inner));
    return { prisma, inner };
  }

  const withStore = <T>(fn: () => Promise<T>, storeId = 3) =>
    RequestContextService.runIsolated({ store_id: storeId } as any, fn);

  afterEach(() => jest.restoreAllMocks());

  describe('sin tx (no regresión: igual que hoy)', () => {
    it('crea con el cliente con scope, sin filtro de tienda extra, dentro de su propia $transaction', async () => {
      const { prisma, inner } = scoped();
      const service = new PriceTiersService(prisma);

      const row = await service.upsertProductOverride(7, 4, {
        override_price: 12000,
      } as any);

      expect(prisma.price_tiers.findFirst).toHaveBeenCalledWith({ where: { id: 4 } });
      expect(prisma.products.findFirst).toHaveBeenCalledWith({
        where: { id: 7 },
        select: {
          id: true,
          store_id: true,
          cost_price: true,
          price_unit_quantity: true,
          requires_station: true,
        },
      });
      expect(prisma.product_price_tier_overrides.findFirst).toHaveBeenCalledWith({
        where: { product_id: 7, variant_id: null, price_tier_id: 4 },
      });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(inner.product_price_tier_overrides.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          product_id: 7,
          variant_id: null,
          price_tier_id: 4,
          override_price: 12000,
          override_units_per_package: null,
        }),
      });
      expect(row).toMatchObject({ id: 50, override_price: 12000 });
    });

    it('actualiza el override existente por id dentro de su propia $transaction', async () => {
      const { prisma, inner } = scoped({ id: 9, override_units_per_package: null });
      const service = new PriceTiersService(prisma);

      await service.upsertProductOverride(7, 4, { override_price: 9000 } as any);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(inner.product_price_tier_overrides.update).toHaveBeenCalledWith({
        where: { id: 9 },
        data: expect.objectContaining({ override_price: 9000 }),
      });
      expect(inner.product_price_tier_overrides.create).not.toHaveBeenCalled();
    });

    it('removeProductOverride borra por id con el cliente con scope; sin fila es idempotente', async () => {
      const { prisma } = scoped({ id: 9 });
      const service = new PriceTiersService(prisma);

      await expect(service.removeProductOverride(7, 4)).resolves.toEqual({ deleted: true });
      expect(prisma.product_price_tier_overrides.findFirst).toHaveBeenCalledWith({
        where: { product_id: 7, variant_id: null, price_tier_id: 4 },
      });
      expect(prisma.product_price_tier_overrides.delete).toHaveBeenCalledWith({
        where: { id: 9 },
      });

      const empty = scoped(null);
      await expect(
        new PriceTiersService(empty.prisma).removeProductOverride(7, 4, 2),
      ).resolves.toEqual({ deleted: false });
      expect(empty.prisma.product_price_tier_overrides.delete).not.toHaveBeenCalled();
    });
  });

  describe('con tx (importador)', () => {
    it('lee y escribe solo por tx, con la tienda explícita, sin abrir otra transacción', async () => {
      const { prisma } = scoped();
      const tx = client();
      const service = new PriceTiersService(prisma);

      const row = await withStore(() =>
        service.upsertProductOverride(7, 4, { override_price: 12000 } as any, { tx }),
      );

      expect(tx.price_tiers.findFirst).toHaveBeenCalledWith({
        where: { id: 4, store_id: 3 },
      });
      expect(tx.products.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 7, store_id: 3 } }),
      );
      expect(tx.product_price_tier_overrides.findFirst).toHaveBeenCalledWith({
        where: {
          product_id: 7,
          variant_id: null,
          price_tier_id: 4,
          product: { store_id: 3 },
        },
      });
      expect(tx.product_price_tier_overrides.create).toHaveBeenCalledTimes(1);
      expect(row).toMatchObject({ id: 50, override_price: 12000 });
      // Nothing went through the scoped client nor a nested transaction.
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.price_tiers.findFirst).not.toHaveBeenCalled();
      expect(prisma.products.findFirst).not.toHaveBeenCalled();
      expect(prisma.product_price_tier_overrides.findFirst).not.toHaveBeenCalled();
    });

    it('una lista de otra tienda no se encuentra (PRICE_TIER_FIND_001) y no escribe', async () => {
      const { prisma } = scoped();
      const tx = client();
      tx.price_tiers.findFirst.mockResolvedValue(null);
      const service = new PriceTiersService(prisma);

      await expect(
        withStore(() =>
          service.upsertProductOverride(7, 4, { override_price: 1 } as any, { tx }),
        ),
      ).rejects.toMatchObject({ errorCode: 'PRICE_TIER_FIND_001' });
      expect(tx.product_price_tier_overrides.create).not.toHaveBeenCalled();
    });

    it('sin tienda en el contexto falla cerrado (STORE_CONTEXT_001) sin leer ni escribir', async () => {
      const { prisma } = scoped();
      const tx = client();
      const service = new PriceTiersService(prisma);

      await expect(
        service.upsertProductOverride(7, 4, { override_price: 1 } as any, { tx }),
      ).rejects.toMatchObject({ errorCode: 'STORE_CONTEXT_001' });
      await expect(service.removeProductOverride(7, 4, undefined, { tx })).rejects.toMatchObject({
        errorCode: 'STORE_CONTEXT_001',
      });
      expect(tx.products.findFirst).not.toHaveBeenCalled();
      expect(tx.product_price_tier_overrides.deleteMany).not.toHaveBeenCalled();
    });

    it('removeProductOverride con tx borra solo el override del producto de la tienda', async () => {
      const { prisma } = scoped();
      const tx = client({ id: 9 });
      const service = new PriceTiersService(prisma);

      await expect(
        withStore(() => service.removeProductOverride(7, 4, undefined, { tx })),
      ).resolves.toEqual({ deleted: true });
      expect(tx.product_price_tier_overrides.findFirst).toHaveBeenCalledWith({
        where: {
          product_id: 7,
          variant_id: null,
          price_tier_id: 4,
          product: { store_id: 3 },
        },
        select: { id: true },
      });
      expect(tx.product_price_tier_overrides.deleteMany).toHaveBeenCalledWith({
        where: { id: 9, product: { store_id: 3 } },
      });
      expect(prisma.product_price_tier_overrides.findFirst).not.toHaveBeenCalled();
      expect(prisma.product_price_tier_overrides.delete).not.toHaveBeenCalled();
    });

    it('removeProductOverride con tx y overrideId borra solo esa fila (nunca un gemelo con la misma llave)', async () => {
      const { prisma } = scoped();
      const tx = client({ id: 12 });
      const service = new PriceTiersService(prisma);

      await expect(
        withStore(() => service.removeProductOverride(7, 4, undefined, { tx, overrideId: 12 })),
      ).resolves.toEqual({ deleted: true });
      expect(tx.product_price_tier_overrides.findFirst).toHaveBeenCalledWith({
        where: {
          product_id: 7,
          variant_id: null,
          price_tier_id: 4,
          product: { store_id: 3 },
          id: 12,
        },
        select: { id: true },
      });
      expect(tx.product_price_tier_overrides.deleteMany).toHaveBeenCalledWith({
        where: { id: 12, product: { store_id: 3 } },
      });
    });

    it('removeProductOverride con tx no borra nada cuando el override es de otra tienda', async () => {
      const { prisma } = scoped();
      const tx = client(null);
      const service = new PriceTiersService(prisma);

      await expect(
        withStore(() => service.removeProductOverride(7, 4, undefined, { tx })),
      ).resolves.toEqual({ deleted: false });
      expect(tx.product_price_tier_overrides.deleteMany).not.toHaveBeenCalled();
    });
  });
});
