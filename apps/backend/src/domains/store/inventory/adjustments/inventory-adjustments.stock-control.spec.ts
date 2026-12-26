import { RequestContextService } from '@common/context/request-context.service';
import { InventoryAdjustmentsService } from './inventory-adjustments.service';
import { managesInventory, stockControlBlock } from './stock-control.policy';

/**
 * Como persona que carga existencias, quiero que el sistema no diga que guardó
 * una cantidad que no guardó, y poder encender el control en el mismo paso.
 */
const product = (id: number, over: object = {}) => ({
  id,
  name: `Producto ${id}`,
  state: 'active',
  product_type: 'physical',
  is_combo: false,
  is_batch_produced: false,
  track_inventory: false,
  product_variants: [],
  ...over,
});
const count = (product_id: number, over: object = {}) => ({
  product_id,
  location_id: 4,
  type: 'count_variance' as const,
  quantity_after: 12,
  ...over,
});

function setup(
  products: any[],
  over: { variants?: any[]; reservations?: any[]; level?: any } = {},
) {
  const { variants = [], reservations = [], level = null } = over;
  const prisma: any = {
    products: {
      findMany: jest.fn(async ({ where }: any) =>
        products.filter((row) => where.id.in.includes(row.id)),
      ),
      findFirst: jest.fn(
        async ({ where }: any) =>
          products.find(
            (row) =>
              row.id === where.id &&
              (row.store_id ?? where.store_id) === where.store_id,
          ) ?? null,
      ),
      update: jest.fn(),
    },
    product_variants: {
      findMany: jest.fn(async ({ where }: any) =>
        variants.filter((row) => where.id.in.includes(row.id)),
      ),
      findFirst: jest.fn(
        async ({ where }: any) =>
          variants.find((row) => row.id === where.id) ?? null,
      ),
      count: jest.fn(async () => variants.length),
      update: jest.fn(),
    },
    stock_reservations: {
      count: jest.fn(async () => reservations.length),
      findMany: jest.fn(async () => reservations),
    },
    stock_levels: { findFirst: jest.fn(async () => level) },
    withoutScope: () => ({ stores: { findFirst: async () => null } }),
  };
  prisma.$transaction = jest.fn(async (run: any) => run(prisma));
  const stock = { syncProductStock: jest.fn() };
  const service: any = new InventoryAdjustmentsService(
    prisma,
    stock as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const applied = jest
    .spyOn(service, 'createAdjustmentInTransaction')
    .mockResolvedValue({ id: 1 });
  return { service, prisma, stock, applied };
}

const as = <T>(permissions: string[], run: () => Promise<T>) =>
  RequestContextService.run(
    {
      is_super_admin: false,
      is_owner: false,
      user_id: 3,
      organization_id: 6,
      store_id: 10,
      permissions,
    } as any,
    run,
  );
const editor = <T>(run: () => Promise<T>) => as(['store:products:update'], run);

describe('ajustar un producto con el control apagado', () => {
  it('rechaza el lote nombrando todos los apagados y no mueve ninguno', async () => {
    const { service, applied, prisma } = setup([
      product(1),
      product(2, { track_inventory: true }),
      product(3, { product_type: 'service' }),
    ]);
    const error: any = await editor(() =>
      service.batchCreateAdjustments(5, [count(1), count(2), count(3)]),
    ).catch((e: any) => e);

    expect(error.errorCode).toBe('INV_ADJ_CONTROL_OFF_001');
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().details.items).toEqual([
      expect.objectContaining({
        product_id: 1,
        can_enable: true,
        reason: null,
      }),
      expect.objectContaining({
        product_id: 3,
        can_enable: false,
        reason: expect.stringContaining('servicio'),
      }),
    ]);
    expect(applied).not.toHaveBeenCalled();
    expect(prisma.products.update).not.toHaveBeenCalled();
  });

  it.each([
    ['sin permiso', [], [], 'tu rol no permite'],
    [
      'con unidades apartadas',
      ['store:products:update'],
      [{ product_id: 3, product_variant_id: null }],
      'unidades apartadas',
    ],
  ])(
    'un encendido imposible (%s) detiene el lote antes del primer ajuste',
    async (_name, permissions, reservations, text) => {
      const { service, applied } = setup(
        [product(2, { track_inventory: true }), product(3)],
        { reservations },
      );
      // Primero se intenta sin encender y después aceptando: ninguna aplica nada.
      for (const over of [{}, { enable_inventory_control: true }]) {
        const error: any = await as([...permissions], () =>
          service.batchCreateAndComplete(5, [count(2), count(3, over)]),
        ).catch((e: any) => e);
        expect(error.errorCode).toBe('INV_ADJ_CONTROL_OFF_001');
        const { details } = error.getResponse();
        expect(details.items).toEqual([
          {
            product_id: 3,
            product_variant_id: null,
            name: 'Producto 3',
            can_enable: false,
            reason: expect.stringContaining(text),
          },
        ]);
      }
      expect(applied).not.toHaveBeenCalled();
    },
  );

  it('un producto que ya maneja inventario se ajusta igual que siempre', async () => {
    const { service, applied, prisma } = setup([
      product(2, { track_inventory: true }),
    ]);
    const dto = count(2);
    await editor(() => service.createAdjustment(dto));
    expect(applied.mock.calls[0][1]).toBe(dto);
    expect(prisma.products.update).not.toHaveBeenCalled();
  });

  it('enciende y ajusta en la misma transacción; sin fila previa es carga inicial', async () => {
    const { service, applied, prisma, stock } = setup([product(1)]);
    await editor(() =>
      service.createAdjustment(count(1, { enable_inventory_control: true })),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.products.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({ track_inventory: true }),
      }),
    );
    expect(stock.syncProductStock).toHaveBeenCalledWith(prisma, 1, undefined);
    expect((applied.mock.calls[0][1] as any).type).toBe('initial_load');
  });

  it('con existencias guardadas sigue siendo un conteo', async () => {
    const { service, applied } = setup([product(1)], { level: { id: 9 } });
    await editor(() =>
      service.createAdjustment(count(1, { enable_inventory_control: true })),
    );
    expect((applied.mock.calls[0][1] as any).type).toBe('count_variance');
  });

  it('una variante enciende solo su propio control', async () => {
    const { service, prisma } = setup([product(1)], {
      variants: [{ id: 7, name: 'Roja', track_inventory_override: null }],
    });
    await editor(() =>
      service.createAdjustment(
        count(1, { product_variant_id: 7, enable_inventory_control: true }),
      ),
    );
    expect(prisma.product_variants.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 7 },
        data: expect.objectContaining({ track_inventory_override: true }),
      }),
    );
    expect(prisma.products.update).not.toHaveBeenCalled();
  });

  it.each([
    ['sin permiso', product(1), {}, [], 'AUTH_PERM_001'],
    [
      'combo',
      product(1, { is_combo: true }),
      {},
      null,
      'INV_ADJ_CONTROL_NOT_ALLOWED_001',
    ],
    [
      'con apartados',
      product(1),
      { reservations: [{}] },
      null,
      'PROD_HAS_RESERVATIONS_001',
    ],
  ] as const)('no enciende: %s', async (_n, row, over, permissions, code) => {
    const { service, prisma, applied } = setup([row], over as any);
    const run = () =>
      service.createAdjustment(count(1, { enable_inventory_control: true }));
    const error: any = await (
      permissions ? as([...permissions], run) : editor(run)
    ).catch((e: any) => e);
    expect(error.errorCode).toBe(code);
    expect(prisma.products.update).not.toHaveBeenCalled();
    expect(applied).not.toHaveBeenCalled();
  });
});

describe('una venta mientras se aplica lo aprobado', () => {
  const run = async (onHand: number) => {
    const { service, prisma, applied } = setup(
      [product(1, { track_inventory: true })],
      { level: { id: 9, quantity_on_hand: onHand } },
    );
    applied.mockRestore();
    prisma.$queryRaw = jest.fn(async () => []);
    // Hasta aquí llega solo si el saldo sigue siendo el aprobado.
    prisma.inventory_adjustments = {
      create: jest.fn(async () => {
        throw new Error('llegó a escribir');
      }),
    };
    const error: any = await editor(() =>
      service.createAdjustment(count(1), { expectedQuantityBefore: 24 }),
    ).catch((e: any) => e);
    return { error, create: prisma.inventory_adjustments.create };
  };

  it('no pisa el saldo nuevo', async () => {
    const { error, create } = await run(20);
    expect(error.errorCode).toBe('INV_ADJ_STOCK_CHANGED_001');
    expect(create).not.toHaveBeenCalled();
  });

  it('con el saldo aprobado sí ajusta', async () => {
    const { error, create } = await run(24);
    expect(error.message).toBe('llegó a escribir');
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('dueño del producto', () => {
  it('no enciende un producto de otra tienda: la transacción no trae alcance', async () => {
    const { service, prisma, applied } = setup([product(1, { store_id: 99 })]);
    const error: any = await editor(() =>
      service.createAdjustment(count(1, { enable_inventory_control: true })),
    ).catch((e: any) => e);
    expect(error.errorCode).toBe('PROD_FIND_001');
    expect(prisma.products.update).not.toHaveBeenCalled();
    expect(applied).not.toHaveBeenCalled();
  });

  it('la bodega central, sin tienda en contexto, valida dentro de la organización', async () => {
    const { service, prisma, applied } = setup([]);
    // Con alcance de tienda y sin tienda, `products` responde 403.
    prisma.products.findMany.mockRejectedValue(new Error('store required'));
    const findMany = jest.fn(async (_args: any) => [
      product(2, { track_inventory: true }),
    ]);
    prisma.withoutScope = () => ({ products: { findMany } });
    await RequestContextService.run(
      { user_id: 3, organization_id: 6, permissions: [] } as any,
      () => service.createAdjustment(count(2)),
    );
    expect(findMany.mock.calls[0][0].where).toEqual({
      id: { in: [2] },
      stores: { organization_id: 6 },
    });
    expect(applied).toHaveBeenCalledTimes(1);
  });
});

describe('loadStockControlForAgent', () => {
  it('dice quién maneja inventario y por qué no se puede encender, con dos lecturas', async () => {
    const variants = [
      { id: 7, name: 'Roja', sku: 'R', track_inventory_override: true },
      { id: 8, name: null, sku: 'AZUL', track_inventory_override: null },
    ];
    const { service, prisma } = setup(
      [
        product(1),
        product(2, { track_inventory: true }),
        product(3, { product_type: 'prepared' }),
        product(4, { product_variants: variants }),
        product(5),
      ],
      { reservations: [{ product_id: 5, product_variant_id: null }] },
    );
    const states: any[] = await editor(() =>
      service.loadStockControlForAgent([
        { product_id: 1 },
        { product_id: 1 },
        { product_id: 2 },
        { product_id: 3 },
        { product_id: 4 },
        { product_id: 4, product_variant_id: 7 },
        { product_id: 4, product_variant_id: 8 },
        { product_id: 5 },
      ]),
    );
    expect(
      states.map((s) => [s.name, s.manages_inventory, s.can_enable]),
    ).toEqual([
      ['Producto 1', false, true],
      ['Producto 2', true, false],
      ['Producto 3', false, false],
      ['Producto 4', false, false],
      ['Producto 4 - Roja', true, false],
      ['Producto 4 - AZUL', false, true],
      ['Producto 5', false, false],
    ]);
    expect(states[3].reason).toContain('variantes');
    expect(states[6].reason).toContain('apartadas');
    expect(prisma.products.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.stock_reservations.findMany).toHaveBeenCalledTimes(1);
  });

  it('sin permiso de editar productos no ofrece encender', async () => {
    const { service } = setup([product(1)]);
    const [state]: any[] = await as([], () =>
      service.loadStockControlForAgent([{ product_id: 1 }]),
    );
    expect(state.can_enable).toBe(false);
    expect(state.reason).toContain('rol');
  });
});

describe('reglas por tipo', () => {
  it('la variante manda sobre el producto; sin valor propio, hereda', () => {
    expect(
      managesInventory(
        { track_inventory: true },
        { track_inventory_override: false },
      ),
    ).toBe(false);
    expect(
      managesInventory(
        { track_inventory: false },
        { track_inventory_override: true },
      ),
    ).toBe(true);
    expect(
      managesInventory(
        { track_inventory: true },
        { track_inventory_override: null },
      ),
    ).toBe(true);
    expect(managesInventory({ track_inventory: false }, null)).toBe(false);
  });

  it.each([
    [{ product_type: 'physical' }, null],
    [{ product_type: 'prepared', is_batch_produced: true }, null],
    [{ product_type: 'prepared' }, 'prepared'],
    [{ product_type: 'service' }, 'service'],
    [{ product_type: 'physical', is_combo: true }, 'combo'],
    [{ product_type: 'physical', state: 'archived' }, 'archived'],
  ])('%j → %s', (row, reason) => {
    expect(stockControlBlock(row)?.reason ?? null).toBe(reason);
  });
});
