import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import { DispatchNoteFlowService } from '../../../dispatch-notes/dispatch-note-flow/dispatch-note-flow.service';
import { DispatchNoteEventsListener } from '../../../dispatch-notes/listeners/dispatch-note-events.listener';
import { createPosOrderWithLines } from '../../../payments/utils/pos-order-lines.util';
import { InventoryTransactionsService } from '../../transactions/inventory-transactions.service';
import { runStockBatch } from '../helpers/stock-batch.helper';
import { CostingMethodResolverService } from './costing-method-resolver.service';
import { CostingService } from './costing.service';
import { StockLevelManager } from './stock-level-manager.service';

/**
 * QUI-1396 — juntar escrituras no puede cambiar nada de lo guardado: ni el orden
 * de las líneas del recibo, ni las existencias, ni los costos. Se compara contra
 * el camino de siempre en Postgres, que es donde el orden y los candados existen.
 */
describeDestructiveE2E('Escrituras juntas de inventario y ventas contra Postgres (QUI-1396)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let userId: number;
  let sequence = 0;

  const emitted: Array<[string, any]> = [];
  const scope = new OperatingScopeService(prisma);
  const stock = new StockLevelManager(
    prisma,
    new InventoryTransactionsService(prisma),
    { emit: (name: string, payload: any) => emitted.push([name, payload]) } as any,
    scope,
    new CostingService(prisma, globalPrisma, scope),
    new CostingMethodResolverService(globalPrisma),
  );
  const listener = new DispatchNoteEventsListener(prisma, stock, {} as any);

  type Shop = { storeId: number; locationId: number };

  const asStaff = <T>(shop: Shop, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: shop.storeId,
        organization_id: organizationId,
        user_id: userId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  async function openShop(): Promise<Shop> {
    sequence += 1;
    const store = await db.stores.create({
      data: {
        name: `Tanda ${run}-${sequence}`,
        slug: `tanda-${run}-${sequence}`,
        organization_id: organizationId,
        store_settings: { create: { settings: {} } },
      },
    });
    const location = await db.inventory_locations.create({
      data: {
        organization_id: organizationId,
        store_id: store.id,
        name: 'Principal',
        code: `TA-${run}-${sequence}`,
        is_default: true,
      },
    });
    return { storeId: store.id, locationId: location.id };
  }

  const addProduct = (shop: Shop, n: number, onHand: number | null, extra = {}) => {
    sequence += 1;
    return db.products.create({
      data: {
        store_id: shop.storeId,
        name: `Producto ${n}`,
        slug: `tanda-p-${run}-${sequence}`,
        base_price: 1000 * n,
        cost_price: 600 * n,
        track_inventory: true,
        ...(onHand === null
          ? {}
          : {
              stock_levels: {
                create: {
                  location_id: shop.locationId,
                  quantity_on_hand: onHand,
                  quantity_available: onHand,
                  cost_per_unit: 500 * n,
                },
              },
            }),
        ...extra,
      },
    });
  };

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: {
        name: `Tanda ${run}`,
        slug: `tanda-${run}`,
        email: `tanda-${run}@example.com`,
        tax_id: `TA${run}`,
        state: 'active',
      },
    });
    organizationId = org.id;
    const user = await db.users.create({
      data: {
        username: `tanda-${run}`,
        email: `tanda-u-${run}@example.com`,
        password: 'x',
        first_name: 'Ana',
        last_name: 'Prueba',
        organization_id: organizationId,
      },
    });
    userId = user.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await globalPrisma.$disconnect();
  });

  describe('orden de las líneas de una venta', () => {
    it.each([
      ['solo catálogo', 'cccc'],
      ['solo personalizadas', 'xxxx'],
      ['catálogo primero, mezcladas', 'cxcx'],
      ['personalizada primero, mezcladas', 'xcxc'],
    ])('%s: queda igual que con el guardado de siempre', async (_name, kinds) => {
      const shop = await openShop();
      const product = await addProduct(shop, 1, null);
      const build = () => {
        sequence += 1;
        return {
          stores: { connect: { id: shop.storeId } },
          order_number: `TA-${run}-${sequence}`,
          subtotal_amount: 4000,
          grand_total: 4000,
          order_items: {
            create: [...kinds].map((kind, i) => ({
              product_name: `L${i + 1}`,
              quantity: 1,
              unit_price: 1000,
              total_price: 1000,
              ...(kind === 'c' ? { products: { connect: { id: product.id } } } : {}),
              order_item_taxes: {
                create: [{ tax_name: `T${i + 1}`, tax_rate: 0.19, tax_amount: 190 }],
              },
            })),
          },
        };
      };
      const nested = await db.orders.create({ data: build() as any });
      const batched = await db.$transaction((tx) => createPosOrderWithLines(tx, build()));
      const receipt = async (order_id: number) =>
        (
          await db.order_items.findMany({
            where: { order_id },
            orderBy: { id: 'asc' },
            include: { order_item_taxes: true },
          })
        ).map((l) => [l.product_name, l.product_id, l.order_item_taxes.map((t) => t.tax_name)]);
      expect(await receipt(batched.id)).toEqual(await receipt(nested.id));
    });
  });

  it('primera existencia de un producto: entran 10 y salen 4 y 1 a la vez, quedan 5', async () => {
    const shop = await openShop();
    const product = await addProduct(shop, 1, null);
    const move = (quantity_change: number) => ({
      product_id: product.id,
      location_id: shop.locationId,
      quantity_change,
      movement_type: 'adjustment' as const,
      user_id: userId,
    });
    let slowExit: Promise<unknown> = Promise.resolve();
    const original = (stock as any).getOrCreateStockLevel.bind(stock);
    // La salida de 1 ya intentó bloquear y no había fila. En ese instante entran
    // 10 y otra salida de 4 queda a medio guardar.
    const spy = jest
      .spyOn(stock as any, 'getOrCreateStockLevel')
      .mockImplementationOnce(async (...args: unknown[]) => {
        await stock.updateStock(move(10));
        let written!: () => void;
        const taken = new Promise<void>((resolve) => (written = resolve));
        slowExit = db.$transaction(async (tx) => {
          await stock.updateStock(move(-4), tx as any);
          written();
          await new Promise((resolve) => setTimeout(resolve, 300));
        });
        await taken;
        return original(...args);
      });
    try {
      await asStaff(shop, () =>
        db.$transaction((tx) =>
          runStockBatch(tx, () => stock.updateStock(move(-1), tx as any)),
        ),
      );
      await slowExit;
    } finally {
      spy.mockRestore();
    }
    const levels = await db.stock_levels.findMany({ where: { product_id: product.id } });
    expect(levels.map((l) => [l.quantity_on_hand, l.quantity_available])).toEqual([[5, 5]]);
  });

  describe('recibir una remisión con varias líneas', () => {
    type Line = { product_id: number; product_variant_id?: number; dispatched_quantity: number; unit_price: number };

    /** Dos tiendas gemelas reciben lo mismo; se compara todo lo que quedó. */
    async function stockShop() {
      const shop = await openShop();
      const plain: number[] = [];
      for (let n = 1; n <= 6; n += 1) plain.push((await addProduct(shop, n, n % 2 ? n : null)).id);
      const untracked = await addProduct(shop, 7, null, { track_inventory: false });
      const withVariant = await addProduct(shop, 8, null, {
        product_variants: { create: { sku: `TA-V-${run}-${sequence}`, cost_price: 900 } },
      });
      const variant = await db.product_variants.findFirstOrThrow({
        where: { product_id: withVariant.id },
      });
      const lines: Line[] = [
        ...plain.map((product_id, i) => ({
          product_id, dispatched_quantity: i + 1, unit_price: 700 + i,
        })),
        { product_id: untracked.id, dispatched_quantity: 3, unit_price: 100 },
        { product_id: withVariant.id, product_variant_id: variant.id, dispatched_quantity: 4, unit_price: 950 },
        // El mismo producto dos veces, a otro costo.
        { product_id: plain[0], dispatched_quantity: 2, unit_price: 1111 },
      ];
      return { shop, lines, ids: [...plain, untracked.id, withVariant.id] };
    }

    async function noteOf(shop: Shop, lines: Line[], subtype: 'purchase_receipt' | 'transfer_in') {
      sequence += 1;
      const note = await db.dispatch_notes.create({
        data: {
          store_id: shop.storeId,
          dispatch_number: `TA-${run}-N${sequence}`,
          status: 'confirmed',
          direction: 'inbound',
          subtype,
          to_location_id: shop.locationId,
          dispatch_note_items: { createMany: { data: lines } },
        },
      });
      return {
        dispatch_note_id: note.id,
        dispatch_number: note.dispatch_number,
        store_id: shop.storeId,
        direction: 'inbound',
        subtype,
      };
    }

    async function saved(shop: Shop, ids: number[], noteId: number) {
      const product_id = { in: ids };
      const orderBy = { id: 'asc' as const };
      const where = { product_id };
      const [levels, movements, transactions, snapshots, layers, products, variants] =
        await Promise.all([
          db.stock_levels.findMany({ where, orderBy }),
          db.inventory_movements.findMany({ where, orderBy }),
          db.inventory_transactions.findMany({ where, orderBy }),
          db.inventory_valuation_snapshots.findMany({ where, orderBy }),
          db.inventory_cost_layers.findMany({ where, orderBy }),
          db.products.findMany({ where: { id: product_id }, orderBy, select: { id: true, stock_quantity: true, cost_price: true } }),
          db.product_variants.findMany({ where, orderBy, select: { id: true, product_id: true, stock_quantity: true } }),
        ]);
      const movementIds = transactions.map((t) => t.id);
      const plain = JSON.parse(JSON.stringify({ levels, movements, transactions, snapshots, layers, products, variants }));
      // Solo se igualan identificadores propios de cada tienda y las fechas.
      const clean = (value: any, key = ''): any => {
        if (Array.isArray(value)) return value.map((entry) => clean(entry));
        if (value && typeof value === 'object') {
          return Object.fromEntries(
            Object.entries(value)
              .filter(([name]) => !/_at$|last_updated|^transaction_date$|^accounting_entity_id$/.test(name))
              .map(([name, entry]) => [name, clean(entry, name)]),
          );
        }
        if (key === 'product_id') return ids.indexOf(value);
        if (key === 'source_id') return movementIds.indexOf(value);
        if (/^id$|store_id|location_id|variant_id/.test(key)) return value === null ? null : 'id';
        return typeof value === 'string' ? value.split(`#${noteId}`).join('#N') : value;
      };
      return clean(plain);
    }

    it.each(['purchase_receipt', 'transfer_in'] as const)(
      '%s: juntas o de una en una queda lo mismo',
      async (subtype) => {
        const together = await stockShop();
        const oneByOne = await stockShop();
        const a = await noteOf(together.shop, together.lines, subtype);
        const b = await noteOf(oneByOne.shop, oneByOne.lines, subtype);

        emitted.length = 0;
        await asStaff(together.shop, () => listener.handleReceived(a as any));
        const noticesTogether = emitted.map(([name]) => name).sort();

        emitted.length = 0;
        const batch = jest.spyOn(listener as any, 'receiveTogether').mockResolvedValue(null);
        await asStaff(oneByOne.shop, () => listener.handleReceived(b as any));
        batch.mockRestore();

        const result = await saved(together.shop, together.ids, a.dispatch_note_id);
        expect(result.movements).toHaveLength(8);
        expect(result).toEqual(await saved(oneByOne.shop, oneByOne.ids, b.dispatch_note_id));
        expect(noticesTogether).toEqual(emitted.map(([name]) => name).sort());
      },
    );

    it('si una línea no puede entrar, las demás entran una sola vez', async () => {
      const { shop, lines, ids } = await stockShop();
      const update = stock.updateStock.bind(stock);
      const spy = jest.spyOn(stock, 'updateStock').mockImplementation(async (params, tx) => {
        if (params.product_id === ids[2]) throw new Error('línea dañada');
        return update(params, tx);
      });
      const event = await noteOf(shop, lines, 'purchase_receipt');
      try {
        await asStaff(shop, () => listener.handleReceived(event as any));
      } finally {
        spy.mockRestore();
      }
      const { movements } = await saved(shop, ids, event.dispatch_note_id);
      expect(movements.map((m: any) => m.product_id)).toEqual([0, 1, 3, 4, 5, 7, 0]);
    });

    it('dos remisiones a la vez con los productos al revés: entra todo, una vez', async () => {
      const { shop, lines, ids } = await stockShop();
      const events = [
        await noteOf(shop, lines, 'purchase_receipt'),
        await noteOf(shop, [...lines].reverse(), 'purchase_receipt'),
      ];
      const before = await db.stock_levels.aggregate({
        where: { product_id: { in: ids } }, _sum: { quantity_on_hand: true },
      });
      await Promise.all(events.map((e) => asStaff(shop, () => listener.handleReceived(e as any))));
      const after = await db.stock_levels.aggregate({
        where: { product_id: { in: ids } }, _sum: { quantity_on_hand: true },
      });
      const received = lines.reduce((sum, l) => sum + l.dispatched_quantity, 0) - 3;
      expect(after._sum.quantity_on_hand! - before._sum.quantity_on_hand!).toBe(received * 2);
    });

    // El candado real: los dos toques llegan a la vez por conexiones distintas.
    const flow = new DispatchNoteFlowService(
      prisma,
      {
        emit: () => true,
        emitAsync: async (_name: string, event: any) => [await listener.handleReceived(event)],
      } as any,
      {} as any,
      {} as any,
    );
    const twoTaps = async (shop: Shop, tap: () => Promise<unknown>) =>
      (await Promise.allSettled([asStaff(shop, tap), asStaff(shop, tap)])).map((r) => r.status).sort();

    it('dos toques a la vez en «Recibir»: la mercancía entra una sola vez', async () => {
      const { shop, lines, ids } = await stockShop();
      const { dispatch_note_id } = await noteOf(shop, lines, 'purchase_receipt');
      expect(await twoTaps(shop, () => flow.receive(dispatch_note_id))).toEqual(['fulfilled', 'rejected']);
      expect((await saved(shop, ids, dispatch_note_id)).movements).toHaveLength(8);
    });

    it('dos toques a la vez en «Entregar»: solo uno cambia la remisión', async () => {
      const { shop, lines } = await stockShop();
      const { dispatch_note_id } = await noteOf(shop, lines, 'purchase_receipt');
      await db.dispatch_notes.update({
        where: { id: dispatch_note_id },
        data: { direction: 'outbound', subtype: 'customer_delivery' },
      });
      expect(await twoTaps(shop, () => flow.deliver(dispatch_note_id, {}))).toEqual(['fulfilled', 'rejected']);
    });

    it('más recepciones a la vez que conexiones: entran todas', async () => {
      const { shop, lines } = await stockShop();
      const notes: number[] = [];
      for (let n = 0; n < 25; n += 1) {
        notes.push((await noteOf(shop, lines.slice(0, 1), 'purchase_receipt')).dispatch_note_id);
      }
      await Promise.all(notes.map((id) => asStaff(shop, () => flow.receive(id))));
      expect(await db.dispatch_notes.count({ where: { id: { in: notes }, status: 'received' } })).toBe(25);
    });
  });
});
