import { mockRequestContext } from 'src/testing/prisma-mock';
import { DispatchNotesService } from './dispatch-notes.service';
import {
  dispatchShortage,
  type DispatchStockFacts,
} from './utils/dispatch-stock-shortage.util';

describe('dispatchShortage: regla única de existencias de la remisión', () => {
  const facts = (extra: Partial<DispatchStockFacts> = {}): DispatchStockFacts => ({
    requested: 5,
    available: 0,
    on_hand: 0,
    reserved_total: 0,
    reserved_for_order: 0,
    is_base_line: true,
    variants_available: 0,
    allow_oversell: false,
    ...extra,
  });

  it.each([
    ['alcanza justo', { available: 5 }, null],
    ['no hay', {}, 'no_stock'],
    ['apartado para otras', { on_hand: 9, reserved_total: 9 }, 'reserved_by_others'],
    ['falta la variante', { variants_available: 3 }, 'variant_required'],
    ['la tienda vende sin existencias', { allow_oversell: true }, 'oversold'],
    [
      'vender sin existencias no arregla la variante',
      { allow_oversell: true, variants_available: 3 },
      'variant_required',
    ],
  ] as const)('%s', (_name, extra, expected) => {
    expect(dispatchShortage(facts(extra))).toBe(expected);
  });
});

describe('DispatchNotesService.findStockBlockers (QUI-1412)', () => {
  const level = (
    product_id: number,
    location_id: number,
    quantity_available: number,
    extra: object = {},
  ) => ({
    product_id,
    product_variant_id: null,
    location_id,
    quantity_on_hand: quantity_available,
    quantity_reserved: 0,
    quantity_available,
    ...extra,
  });
  const line = (product_id: number, quantity: number) => ({
    product_id,
    product_variant_id: null,
    quantity,
  });

  function build(
    opts: {
      levels?: object[];
      reservations?: object[];
      allowOversell?: boolean;
      storeLocation?: number | null;
    } = {},
  ) {
    const findMany = (rows: object[]) => jest.fn().mockResolvedValue(rows);
    const prisma = {
      products: {
        findMany: findMany([
          { id: 1, name: 'Camisa', track_inventory: true },
          { id: 2, name: 'Servicio', track_inventory: false },
        ]),
      },
      product_variants: { findMany: findMany([]) },
      stock_levels: { findMany: findMany(opts.levels ?? []) },
      stock_reservations: { findMany: findMany(opts.reservations ?? []) },
    };
    const validator = {
      resolveInventoryPolicy: jest
        .fn()
        .mockResolvedValue({ allowOversell: opts.allowOversell ?? false }),
      resolveEffectiveTracking: (product: { track_inventory: boolean }) =>
        product.track_inventory,
    };
    const service = new DispatchNotesService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      validator as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(service as any, 'resolveStoreDispatchLocation')
      .mockResolvedValue(opts.storeLocation === undefined ? 50 : opts.storeLocation);
    return { service, prisma };
  }

  beforeEach(() => {
    mockRequestContext({ store_id: 1, organization_id: 5, user_id: 7 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('dice qué falta y deja pasar lo que alcanza o no lleva inventario', async () => {
    const { service, prisma } = build({ levels: [level(1, 50, 3)] });
    const blockers = await service.findStockBlockers([
      { id: 10, lines: [line(1, 3), line(2, 99)] },
      { id: 11, lines: [line(1, 4)] },
    ]);
    expect([...blockers.keys()]).toEqual([11]);
    expect(blockers.get(11)).toBe(
      'No alcanzan las existencias de «Camisa»: hay 3 y se necesitan 4',
    );
    expect(prisma.stock_levels.findMany).toHaveBeenCalledTimes(1);
  });

  it('lo apartado para la misma orden cuenta; lo de otras, no', async () => {
    const { service } = build({
      levels: [level(1, 60, 0, { quantity_on_hand: 5, quantity_reserved: 5 })],
      reservations: [
        {
          reserved_for_id: 10,
          product_id: 1,
          product_variant_id: null,
          location_id: 60,
          quantity: 5,
        },
      ],
    });
    const blockers = await service.findStockBlockers([
      { id: 10, lines: [line(1, 5)] },
    ]);
    expect(blockers.size).toBe(0);
  });

  it('con «Permitir sobreventa» no bloquea; sin bodega, siempre', async () => {
    const orders = [{ id: 10, lines: [line(1, 5)] }];
    const oversell = build({ allowOversell: true });
    expect((await oversell.service.findStockBlockers(orders)).size).toBe(0);
    const unset = build({ allowOversell: true, storeLocation: null });
    expect((await unset.service.findStockBlockers(orders)).get(10)).toContain(
      'no tiene bodega de despacho',
    );
  });
});

describe('DispatchNotesService.validateFromOrdersBatch (QUI-1412)', () => {
  it('lo cancelado no pide existencias; lo vivo sí', async () => {
    const orders = [
      {
        id: 10,
        order_items: [
          { product_id: 1, quantity: 2, cancelled_at: null },
          { product_id: 2, quantity: 9, cancelled_at: new Date() },
        ],
      },
      {
        id: 11,
        order_items: [{ product_id: 2, quantity: 3, cancelled_at: null }],
      },
    ];
    const prisma = {
      orders: {
        // Aplica el filtro de líneas que pide el servicio, como la base.
        findMany: jest.fn(async ({ select }: any) =>
          orders.map((order) => ({
            ...order,
            order_items: order.order_items.filter(
              (line) =>
                select.order_items.where?.cancelled_at !== null ||
                line.cancelled_at === null,
            ),
          })),
        ),
      },
      stock_levels: {
        groupBy: jest.fn().mockResolvedValue([
          { product_id: 1, _sum: { quantity: 5, reserved_quantity: 0 } },
          { product_id: 2, _sum: { quantity: 1, reserved_quantity: 0 } },
        ]),
      },
    };
    const none = {} as any;
    const service = new DispatchNotesService(
      prisma as any,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
    );
    expect(await service.validateFromOrdersBatch([10, 11])).toEqual({
      ok: false,
      issues: [
        { order_id: 11, product_id: 2, missing_units: 2, reason: 'no_stock' },
      ],
    });
  });
});
