import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalStatusResolverService } from '@common/services/fiscal-status-resolver.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { OrgTransfersService } from '../../../organization/inventory/transfers/org-transfers.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { StockTransfersService } from '../../orders/stock-transfers/stock-transfers.service';
import { StoreTransferShortageService } from '../../orders/stock-transfers/store-transfer-shortage.service';
import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1452 — Como quien recibe un traslado al que le faltan unidades, quiero
 * decir qué pasa con ellas, para que los dos inventarios y las dos
 * contabilidades cuadren.
 *
 * Todo corre contra Postgres: candados, existencias y asientos son los reales.
 */
describeDestructiveE2E('Traslado recibido incompleto (QUI-1452)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const orgPrisma = new OrganizationPrismaService();
  const global = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let userId: number;
  let sequence = 0;

  const events = new EventEmitter2();
  const running: Promise<unknown>[] = [];
  const settle = async () => {
    while (running.length) await Promise.all(running.splice(0));
  };

  const operatingScope = new OperatingScopeService(prisma);
  const scope = new FiscalScopeService(prisma);
  const gate = new FiscalGateService(
    new FiscalStatusResolverService(global, scope),
    global,
  );
  const mapping = new AccountMappingService(
    prisma,
    {
      get: async () => undefined,
      set: async () => undefined,
      del: async () => undefined,
    } as any,
    { keys: async () => [], del: async () => 0 } as any,
    scope,
  );
  const failures = new AccountingEntryFailureService(prisma, {
    add: async () => undefined,
  } as any);
  const autoEntry = new AutoEntryService(prisma, mapping, scope, gate, failures);
  const listener = new AccountingEventsListener(
    autoEntry,
    mapping,
    gate,
    {} as any,
    failures,
  );
  events.on('stock_transfer.loss_booked', (event) => {
    running.push(listener.handleStockTransferLossBooked(event));
  });
  for (const name of ['stock_transfer.completed', 'stock_transfer.ended_partially']) {
    events.on(name, (event) => {
      running.push(listener.handleStockTransferCompleted(event));
    });
  }
  const stockLevels = new StockLevelManager(
    prisma,
    new InventoryTransactionsService(prisma),
    events,
    operatingScope,
    new CostingService(prisma, global, operatingScope),
    new CostingMethodResolverService(global),
  );
  const transfers = new OrgTransfersService(
    orgPrisma,
    operatingScope,
    stockLevels,
    events,
  );
  const fromStore = new StoreTransferShortageService(
    prisma,
    new StockTransfersService(
      prisma,
      stockLevels,
      events,
      operatingScope,
      {} as any,
    ),
    transfers,
  );

  type Shop = { storeId: number; locationId: number };

  const inContext = <T>(store_id: number | undefined, fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      {
        store_id,
        organization_id: organizationId,
        user_id: userId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  const addLocation = async (storeId: number) =>
    (
      await db.inventory_locations.create({
        data: {
          organization_id: organizationId,
          store_id: storeId,
          name: 'Bodega',
          code: `IC-${run}-${++sequence}`,
        },
      })
    ).id;

  async function openShop(settings: Record<string, unknown> = {}): Promise<Shop> {
    const tag = `ic-${run}-${++sequence}`;
    const store = await db.stores.create({
      data: {
        name: tag,
        slug: tag,
        organization_id: organizationId,
        // Sin NIT la tienda no puede tener contabilidad propia.
        tax_id: `${run}${sequence}`,
        store_settings: { create: { settings: settings as any } },
      },
    });
    await new DefaultChartOfAccountsSeederService(global, scope).seed({
      organization_id: organizationId,
      store_id: store.id,
    });
    return { storeId: store.id, locationId: await addLocation(store.id) };
  }

  /** Producto con existencias en la bodega de la tienda; por defecto, 10 a $50.000. */
  async function stock(
    from: Shop,
    { quantity = 10, cost = 50_000, layers = [] as Array<[number, number]> } = {},
  ) {
    const product = await db.products.create({
      data: {
        store_id: from.storeId,
        name: 'Camisa',
        slug: `ic-p-${run}-${++sequence}`,
        base_price: 90_000,
        cost_price: cost,
        track_inventory: true,
        stock_levels: {
          create: {
            location_id: from.locationId,
            quantity_on_hand: quantity,
            quantity_available: quantity,
            cost_per_unit: cost,
          },
        },
        inventory_cost_layers: {
          create: layers.map(([units, unit_cost], day) => ({
            organization_id: organizationId,
            location_id: from.locationId,
            quantity_remaining: units,
            unit_cost,
            received_at: new Date(Date.UTC(2026, 0, day + 1)),
          })),
        },
      },
    });
    return product.id;
  }

  const code = async (mapping_key: string, store_id: number) =>
    (await mapping.resolve({
      organization_id: organizationId,
      store_id,
      mapping_key,
    }))!.account_code;

  const org = <T>(fn: () => Promise<T>) => inContext(undefined, fn);

  /** Salen 10 de `quantity` existencias a $50.000. */
  async function send(from: Shop, to_location_id: number, quantity = 20) {
    const product_id = await stock(from, { quantity });
    const { id }: any = await org(() =>
      transfers.create({
        from_location_id: from.locationId,
        to_location_id,
        items: [{ product_id, quantity: 10 }],
      } as any),
    );
    await org(() => transfers.approve(id));
    await org(() => transfers.dispatch(id));
    const line = await db.stock_transfer_items.findFirstOrThrow({
      where: { stock_transfer_id: id },
    });
    return { id: id as number, line: line.id, product_id };
  }

  /** Estado, conteos que cuadran y existencias de las dos bodegas. */
  async function state(id: number) {
    const transfer = await db.stock_transfers.findUniqueOrThrow({
      where: { id },
      include: { stock_transfer_items: true },
    });
    const [line] = transfer.stock_transfer_items;
    const onHand = async (location_id: number) =>
      (
        await db.stock_levels.findFirst({
          where: { product_id: line.product_id, location_id },
        })
      )?.quantity_on_hand ?? 0;
    return {
      status: transfer.status,
      sent: line.quantity_dispatched,
      received: line.quantity_received,
      returned: line.quantity_returned,
      lost: line.quantity_lost,
      pending:
        (line.quantity_dispatched ?? 0) -
        line.quantity_received -
        line.quantity_returned -
        line.quantity_lost,
      origin: await onHand(transfer.from_location_id),
      destination: await onHand(transfer.to_location_id as number),
    };
  }

  /** Asientos del traslado y de sus pérdidas: «origen@tienda: líneas». */
  async function book(id: number) {
    await settle();
    const lossEvents = await db.stock_transfer_events.findMany({
      where: { stock_transfer_id: id },
      select: { id: true },
    });
    const entries = await db.accounting_entries.findMany({
      where: {
        organization_id: organizationId,
        OR: [
          {
            source_id: id,
            source_type: {
              in: [
                'stock_transfer',
                'intercompany_transfer.shipped',
                'intercompany_transfer.received',
              ],
            },
          },
          {
            source_id: { in: lossEvents.map((event) => event.id) },
            source_type: { startsWith: 'stock_transfer.' },
          },
        ],
      },
      include: {
        accounting_entry_lines: {
          include: { account: { select: { code: true } } },
          orderBy: { id: 'asc' },
        },
      },
    });
    return entries
      .map(
        (entry) =>
          `${entry.source_type}@${entry.store_id}: ` +
          entry.accounting_entry_lines
            .map((l) =>
              Number(l.debit_amount) > 0
                ? `${l.account.code} D ${Number(l.debit_amount)}`
                : `${l.account.code} C ${Number(l.credit_amount)}`,
            )
            .join(', '),
      )
      .sort();
  }

  const shrinkage = (shop: Shop) =>
    code('inventory.adjusted.shrinkage', shop.storeId);

  async function transferBook(from: Shop, to: Shop, amount: number) {
    return [
      `intercompany_transfer.shipped@${from.storeId}: ` +
        `${await code('intercompany_transfer.shipped.receivable', from.storeId)} D ${amount}, ` +
        `${await code('intercompany_transfer.shipped.inventory', from.storeId)} C ${amount}`,
      `intercompany_transfer.received@${to.storeId}: ` +
        `${await code('intercompany_transfer.received.inventory', to.storeId)} D ${amount}, ` +
        `${await code('intercompany_transfer.received.payable', to.storeId)} C ${amount}`,
    ];
  }

  async function lossBook(shop: Shop, amount: number) {
    return (
      `stock_transfer.lost@${shop.storeId}: ${await shrinkage(shop)} D ${amount}, ` +
      `${await code('stock_transfer.completed.inventory_origin', shop.storeId)} C ${amount}`
    );
  }

  const receive = (line: number, received: number, shortages?: any[]) => ({
    items: [{ stock_transfer_item_id: line, quantity_received: received }],
    shortages,
  });

  beforeAll(async () => {
    assertDisposableDatabase();
    // Vive solo en una migración: impide dos asientos del mismo documento.
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"
       ON "accounting_entries" ("organization_id", "source_type", "source_id", "accounting_entity_id")
       WHERE "source_type" IS NOT NULL AND "source_id" IS NOT NULL AND "accounting_entity_id" IS NOT NULL`,
    );
    const tag = `ic-${run}`;
    organizationId = (
      await db.organizations.create({
        data: {
          name: tag,
          slug: tag,
          email: `${tag}@example.com`,
          account_type: 'MULTI_STORE_ORG',
          operating_scope: 'ORGANIZATION',
          fiscal_scope: 'STORE',
        },
      })
    ).id;
    userId = (
      await db.users.create({
        data: {
          organization_id: organizationId,
          username: tag,
          email: `u-${tag}@example.com`,
          password: 'x',
          first_name: 'Ana',
          last_name: 'Prueba',
        },
      })
    ).id;
  });

  afterEach(settle);
  afterAll(async () => {
    await Promise.all([
      prisma.$disconnect(),
      orgPrisma.$disconnect(),
      global.$disconnect(),
    ]);
  });

  it('envío 10, llegan 8, se piden 2 de nuevo y llegan: queda completo', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);

    // La tienda que recibe, desde su propio panel.
    await inContext(south.storeId, () =>
      fromStore.receive(id, {
        items: [{ id: line, quantity_received: 8, expected_pending: 10 }],
        shortages: [{ id: line, action: 'resend', quantity: 2 }],
      } as any),
    );
    expect(await state(id)).toMatchObject({
      status: 'partially_received',
      received: 8,
      pending: 2,
      origin: 10,
      destination: 8,
    });

    // Solo la que envió puede reenviar; las que no salieron ya se descontaron.
    const items = [{ id: line, quantity: 2, missing_were: 'at_origin' as const }];
    await expect(
      inContext(south.storeId, () => fromStore.resendShortage(id, items)),
    ).rejects.toThrow('Solo la tienda que envió');
    await inContext(north.storeId, () => fromStore.resendShortage(id, items));
    // Pulsar dos veces no reenvía dos veces.
    await expect(
      inContext(north.storeId, () => fromStore.resendShortage(id, items)),
    ).rejects.toThrow('Ya no te piden');

    const done: any = await inContext(south.storeId, () =>
      fromStore.receive(id, {
        items: [{ id: line, quantity_received: 2, expected_pending: 2 }],
      } as any),
    );
    expect(await state(id)).toEqual({
      status: 'received',
      sent: 10,
      received: 10,
      returned: 0,
      lost: 0,
      pending: 0,
      origin: 10,
      destination: 10,
    });
    expect(
      done.stock_transfer_events.map((e: any) => [
        e.event_type,
        e.quantity,
        e.created_by.first_name,
      ]),
    ).toEqual([
      ['received', 8, 'Ana'],
      ['resend_requested', 2, 'Ana'],
      ['resent', 2, 'Ana'],
      ['received', 2, 'Ana'],
    ]);
    expect(await book(id)).toEqual(
      (await transferBook(north, south, 500_000)).sort(),
    );
  });

  it('si las que faltan se perdieron y el origen las repone, sale inventario y la pérdida es suya', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);
    await org(() =>
      transfers.receive(
        id,
        receive(line, 8, [{ id: line, action: 'resend', quantity: 2 }]) as any,
      ),
    );
    await org(() =>
      transfers.resendShortage(id, [
        { id: line, quantity: 2, missing_were: 'lost' },
      ]),
    );
    await org(() => transfers.receive(id, receive(line, 2) as any));

    expect(await state(id)).toEqual({
      status: 'received',
      sent: 12,
      received: 10,
      returned: 0,
      lost: 2,
      pending: 0,
      origin: 8,
      destination: 10,
    });
    expect(await book(id)).toEqual(
      [
        ...(await transferBook(north, south, 500_000)),
        await lossBook(north, 100_000),
      ].sort(),
    );
  });

  it('sin existencias para reponer avisa y deja elegir otra opción', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId, 10);
    await org(() =>
      transfers.receive(
        id,
        receive(line, 8, [{ id: line, action: 'resend', quantity: 2 }]) as any,
      ),
    );
    await expect(
      org(() =>
        transfers.resendShortage(id, [
          { id: line, quantity: 2, missing_were: 'lost' },
        ]),
      ),
    ).rejects.toThrow('No hay existencias para reponer');
    expect(await state(id)).toMatchObject({ pending: 2, lost: 0, origin: 0 });

    // Nunca salieron: vuelven al origen y no hay gasto.
    await inContext(north.storeId, () =>
      fromStore.resolveShortage(id, [
        { id: line, action: 'returned', quantity: 2 },
      ]),
    );
    expect(await state(id)).toEqual({
      status: 'received',
      sent: 10,
      received: 8,
      returned: 2,
      lost: 0,
      pending: 0,
      origin: 2,
      destination: 8,
    });
    expect(await book(id)).toEqual(
      (await transferBook(north, south, 400_000)).sort(),
    );
  });

  it('pérdida a cargo de quien envía: gasto en esa tienda; si llega después, se corrige', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);
    await org(() =>
      transfers.receive(
        id,
        receive(line, 8, [
          {
            id: line,
            action: 'lost',
            quantity: 2,
            loss_bearer: 'sender',
            reason: 'Se rompió en el camino',
          },
        ]) as any,
      ),
    );
    expect(await state(id)).toEqual({
      status: 'closed_with_loss',
      sent: 10,
      received: 8,
      returned: 0,
      lost: 2,
      pending: 0,
      origin: 10,
      destination: 8,
    });
    const closed = [
      ...(await transferBook(north, south, 400_000)),
      await lossBook(north, 100_000),
    ];
    expect(await book(id)).toEqual([...closed].sort());

    const loss = await db.stock_transfer_events.findFirstOrThrow({
      where: { stock_transfer_id: id, event_type: 'lost' },
    });
    await inContext(south.storeId, () =>
      fromStore.recoverLoss(id, [{ event_id: loss.id, quantity: 2 }]),
    );
    await expect(
      inContext(south.storeId, () =>
        fromStore.recoverLoss(id, [{ event_id: loss.id, quantity: 1 }]),
      ),
    ).rejects.toThrow('solo quedan 0');
    expect(await state(id)).toMatchObject({
      status: 'received',
      received: 10,
      lost: 0,
      destination: 10,
    });
    expect(await book(id)).toEqual(
      [
        ...closed,
        `stock_transfer.recovery_charged@${north.storeId}: ` +
          `${await code('intercompany_transfer.shipped.receivable', north.storeId)} D 100000, ` +
          `${await shrinkage(north)} C 100000`,
        `stock_transfer.recovery_received@${south.storeId}: ` +
          `${await code('intercompany_transfer.received.inventory', south.storeId)} D 100000, ` +
          `${await code('intercompany_transfer.received.payable', south.storeId)} C 100000`,
      ].sort(),
    );
  });

  it('pérdida a cargo de quien recibe: gasto en esa tienda y le debe a la otra', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);
    const lost = {
      id: line,
      action: 'lost',
      quantity: 2,
      loss_bearer: 'receiver',
      reason: 'Se dañó al descargar',
    };
    // La que envió no puede cobrársela a la otra.
    await expect(
      inContext(north.storeId, () =>
        fromStore.resolveShortage(id, [lost as any]),
      ),
    ).rejects.toThrow('Tu tienda envió este traslado');
    await inContext(south.storeId, () =>
      fromStore.receive(id, {
        items: [{ id: line, quantity_received: 8 }],
        shortages: [lost],
      } as any),
    );

    expect(await book(id)).toEqual(
      [
        ...(await transferBook(north, south, 400_000)),
        `stock_transfer.loss_charged@${north.storeId}: ` +
          `${await code('intercompany_transfer.shipped.receivable', north.storeId)} D 100000, ` +
          `${await code('intercompany_transfer.shipped.inventory', north.storeId)} C 100000`,
        `stock_transfer.loss_assumed@${south.storeId}: ` +
          `${await shrinkage(south)} D 100000, ` +
          `${await code('intercompany_transfer.received.payable', south.storeId)} C 100000`,
      ].sort(),
    );
    const balances = await db.intercompany_transactions.findMany({
      where: { organization_id: organizationId, from_store_id: north.storeId },
      orderBy: { amount: 'asc' },
    });
    expect(balances.map((b) => [b.source_type, Number(b.amount)])).toEqual([
      ['stock_transfer_event', 100_000],
      ['stock_transfer', 400_000],
    ]);
  });

  it('entre bodegas de la misma tienda: un solo asiento de pérdida y ninguna cuenta entre tiendas', async () => {
    const shop = await openShop();
    const { id, line } = await send(shop, await addLocation(shop.storeId));
    await inContext(shop.storeId, () =>
      fromStore.receive(id, {
        items: [{ id: line, quantity_received: 8 }],
        shortages: [
          { id: line, action: 'lost', quantity: 2, reason: 'Se rompió' },
        ],
      } as any),
    );
    expect(await state(id)).toMatchObject({
      status: 'closed_with_loss',
      origin: 10,
      destination: 8,
      pending: 0,
    });
    expect(await book(id)).toEqual([await lossBook(shop, 100_000)]);
    expect(
      await db.intercompany_transactions.count({
        where: { organization_id: organizationId, from_store_id: shop.storeId },
      }),
    ).toBe(0);
  });

  it('dos personas reciben a la vez: solo cuenta una; sin elegir, el resto sigue pendiente', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);
    const body = {
      items: [
        {
          stock_transfer_item_id: line,
          quantity_received: 5,
          expected_pending: 10,
        },
      ],
    };
    const results = await Promise.allSettled([
      org(() => transfers.receive(id, body as any)),
      org(() => transfers.receive(id, body as any)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(await state(id)).toMatchObject({
      status: 'partially_received',
      received: 5,
      pending: 5,
      destination: 5,
    });
    expect(await book(id)).toEqual([]);
  });

  it('nada salió: todo vuelve al origen y el traslado queda cancelado', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);
    await org(() =>
      transfers.receive(id, {
        items: [],
        shortages: [{ id: line, action: 'returned', quantity: 10 }],
      } as any),
    );
    expect(await state(id)).toMatchObject({
      status: 'cancelled',
      returned: 10,
      pending: 0,
      origin: 20,
      destination: 0,
    });
    expect(await book(id)).toEqual([]);
  });
});
