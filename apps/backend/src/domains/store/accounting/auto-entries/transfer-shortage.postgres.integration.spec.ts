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
import { InventoryAnalyticsService } from '../../analytics/services/inventory-analytics.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { StockTransfersService } from '../../orders/stock-transfers/stock-transfers.service';
import { transferArrivalCosts } from '../../orders/stock-transfers/transfer-cost';
import { StoreTransferShortageService } from '../../orders/stock-transfers/store-transfer-shortage.service';
import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';
import { AccountingEntryRetryProcessor } from './processors/accounting-entry-retry.processor';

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
  let sharedChart: number | undefined;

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
  const retry = new AccountingEntryRetryProcessor(
    autoEntry,
    failures,
    {} as any,
    {} as any,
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
  const storeTransfers = new StockTransfersService(
    prisma,
    stockLevels,
    events,
    operatingScope,
    {} as any,
  );
  const fromStore = new StoreTransferShortageService(
    prisma,
    storeTransfers,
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

  const addLocation = async (storeId: number | null) =>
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
    // Con una sola contabilidad el plan de cuentas es de todas: se crea una vez.
    if (sharedChart !== organizationId) {
      await new DefaultChartOfAccountsSeederService(global, scope).seed({
        organization_id: organizationId,
        store_id: store.id,
      });
      if ((await scope.getFiscalScope(organizationId)) === 'ORGANIZATION') {
        sharedChart = organizationId;
      }
    }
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
    // También vive solo en una migración: dos asientos no comparten número.
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_entity_number_uidx"
       ON "accounting_entries" ("accounting_entity_id", "entry_number")
       WHERE "accounting_entity_id" IS NOT NULL`,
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

  it('en una misma petición, «viene en camino» no borra lo que se pide de nuevo', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);
    await org(() =>
      transfers.receive(
        id,
        receive(line, 8, [
          { id: line, action: 'resend', quantity: 1 },
          { id: line, action: 'in_transit', quantity: 1 },
        ]) as any,
      ),
    );
    const { quantity_resend_requested } =
      await db.stock_transfer_items.findUniqueOrThrow({ where: { id: line } });
    expect(quantity_resend_requested).toBe(1);
  });

  it('desde la organización, repetir la misma decisión no registra dos veces la pérdida ni la devolución', async () => {
    const north = await openShop();
    const south = await openShop();
    const lost = await send(north, south.locationId);
    // No llegó nada: `items` va vacío, como lo manda la pantalla.
    const lose = {
      items: [],
      shortages: [
        {
          id: lost.line,
          action: 'lost',
          quantity: 4,
          loss_bearer: 'sender',
          reason: 'Se rompió en el camino',
          expected_pending: 10,
          expected_resent: 0,
        },
      ],
    } as any;
    await org(() => transfers.receive(lost.id, lose));
    await expect(
      org(() => transfers.receive(lost.id, lose)),
    ).rejects.toThrow('Otra persona acaba de registrar algo');
    expect(await state(lost.id)).toMatchObject({ lost: 4, pending: 6 });
    expect(await book(lost.id)).toEqual([await lossBook(north, 200_000)]);

    const back = await send(north, south.locationId);
    const giveBack = {
      items: [],
      shortages: [
        {
          id: back.line,
          action: 'returned',
          quantity: 4,
          expected_pending: 10,
          expected_resent: 0,
        },
      ],
    } as any;
    const twice = await Promise.allSettled([
      org(() => transfers.receive(back.id, giveBack)),
      org(() => transfers.receive(back.id, giveBack)),
    ]);
    expect(twice.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(await state(back.id)).toMatchObject({
      returned: 4,
      pending: 6,
      origin: 14,
    });
  });

  it('recibir y decidir a la vez compara lo que se veía antes de sumar lo recibido', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);
    await org(() =>
      transfers.receive(id, {
        items: [
          { stock_transfer_item_id: line, quantity_received: 8, expected_pending: 10 },
        ],
        shortages: [
          {
            id: line,
            action: 'returned',
            quantity: 2,
            expected_pending: 10,
            expected_resent: 0,
          },
        ],
      } as any),
    );
    expect(await state(id)).toMatchObject({
      status: 'received',
      received: 8,
      returned: 2,
      origin: 12,
    });
  });

  it('dos personas con la misma pantalla no reenvían ni recuperan dos veces las mismas unidades', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line } = await send(north, south.locationId);
    await org(() =>
      transfers.receive(
        id,
        receive(line, 8, [{ id: line, action: 'resend', quantity: 2 }]) as any,
      ),
    );
    // Le piden 2 y las dos personas reponen la misma.
    const resend = [
      {
        id: line,
        quantity: 1,
        missing_were: 'lost' as const,
        expected_requested: 2,
      },
    ];
    await org(() => transfers.resendShortage(id, resend));
    await expect(
      org(() => transfers.resendShortage(id, resend)),
    ).rejects.toThrow('Otra persona acaba de registrar algo');
    expect(await state(id)).toMatchObject({ lost: 1, pending: 2, origin: 9 });

    // El destino seguía viendo 2 pendientes, pero una ya se repuso.
    await expect(
      org(() =>
        transfers.resolveShortage(id, [
          {
            id: line,
            action: 'lost',
            quantity: 2,
            loss_bearer: 'sender',
            reason: 'No llegaron',
            expected_pending: 2,
            expected_resent: 0,
          },
        ]),
      ),
    ).rejects.toThrow('Otra persona acaba de registrar algo');

    await org(() =>
      transfers.resolveShortage(id, [
        {
          id: line,
          action: 'lost',
          quantity: 2,
          loss_bearer: 'sender',
          reason: 'No llegaron',
          expected_pending: 2,
          expected_resent: 1,
        },
      ]),
    );
    const loss = await db.stock_transfer_events.findFirstOrThrow({
      where: { stock_transfer_id: id, event_type: 'lost', quantity: 2 },
    });
    const recover = [
      { event_id: loss.id, quantity: 1, expected_outstanding: 2 },
    ];
    await org(() => transfers.recoverLoss(id, recover));
    await expect(
      org(() => transfers.recoverLoss(id, recover)),
    ).rejects.toThrow('Otra persona acaba de registrar algo');
    expect(await state(id)).toMatchObject({
      received: 9,
      lost: 2,
      destination: 9,
    });
  });

  /** Costo vigente de las existencias y valor de lo que entró, en una bodega. */
  async function valuation(product_id: number, location_id: number) {
    const level = await db.stock_levels.findFirstOrThrow({
      where: { product_id, location_id },
    });
    const entries = await db.inventory_transactions.findMany({
      where: {
        organization_id: organizationId,
        product_id,
        quantity_change: { gt: 0 },
        notes: { contains: 'received' },
      },
    });
    return {
      units: level.quantity_on_hand,
      cost: Number(level.cost_per_unit),
      entered: entries.reduce((sum, e) => sum + Number(e.total_cost), 0),
    };
  }

  it('lo que nunca salió vuelve al origen al costo con el que salió, aunque el origen haya comprado más caro', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line, product_id } = await send(north, south.locationId, 10);
    // Salieron las 10 a $50.000 y el origen compra otras 10 a $80.000.
    await db.stock_levels.updateMany({
      where: { product_id, location_id: north.locationId },
      data: {
        quantity_on_hand: 10,
        quantity_available: 10,
        cost_per_unit: 80_000,
      },
    });
    await org(() =>
      transfers.receive(
        id,
        receive(line, 8, [
          { id: line, action: 'returned', quantity: 2 },
        ]) as any,
      ),
    );
    // Libros: 500.000 + 800.000 − 400.000 = 900.000 = 12 × 75.000.
    expect(await valuation(product_id, north.locationId)).toMatchObject({
      units: 12,
      cost: 75_000,
    });
    expect(await book(id)).toEqual(
      (await transferBook(north, south, 400_000)).sort(),
    );
  });

  it('si lo repuesto salió a otro costo, las existencias del destino valen lo mismo que los asientos', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line, product_id } = await send(north, south.locationId);
    await org(() =>
      transfers.receive(
        id,
        receive(line, 8, [{ id: line, action: 'resend', quantity: 2 }]) as any,
      ),
    );
    await db.stock_levels.updateMany({
      where: { product_id, location_id: north.locationId },
      data: { cost_per_unit: 60_000 },
    });
    await org(() =>
      transfers.resendShortage(id, [
        { id: line, quantity: 2, missing_were: 'lost' },
      ]),
    );
    await org(() => transfers.receive(id, receive(line, 2) as any));

    // 8 a $50.000 y 2 a $60.000.
    expect(await valuation(product_id, south.locationId)).toEqual({
      units: 10,
      cost: 52_000,
      entered: 520_000,
    });
    expect(await book(id)).toEqual(
      [
        ...(await transferBook(north, south, 520_000)),
        await lossBook(north, 100_000),
      ].sort(),
    );
  });

  it('si el envío de ajuste también llega incompleto, se vuelve a decidir y cada pérdida va a su costo', async () => {
    const north = await openShop();
    const south = await openShop();
    const { id, line, product_id } = await send(north, south.locationId);
    await org(() =>
      transfers.receive(
        id,
        receive(line, 8, [{ id: line, action: 'resend', quantity: 2 }]) as any,
      ),
    );
    await db.stock_levels.updateMany({
      where: { product_id, location_id: north.locationId },
      data: { cost_per_unit: 60_000 },
    });
    await org(() =>
      transfers.resendShortage(id, [
        { id: line, quantity: 2, missing_were: 'lost' },
      ]),
    );
    await org(() =>
      transfers.receive(
        id,
        receive(line, 1, [
          {
            id: line,
            action: 'lost',
            quantity: 1,
            loss_bearer: 'sender',
            reason: 'Otra vez incompleto',
          },
        ]) as any,
      ),
    );
    expect(await state(id)).toEqual({
      status: 'closed_with_loss',
      sent: 12,
      received: 9,
      returned: 0,
      lost: 3,
      pending: 0,
      origin: 8,
      destination: 9,
    });
    expect((await valuation(product_id, south.locationId)).entered).toBe(
      460_000,
    );
    expect(await book(id)).toEqual(
      [
        ...(await transferBook(north, south, 460_000)),
        await lossBook(north, 100_000),
        await lossBook(north, 60_000),
      ].sort(),
    );
  });

  it('lo que aparece después entra al costo con el que salió, no al de la ficha ni pisando lo que ya había', async () => {
    const north = await openShop();
    const south = await openShop();
    for (const existing of [0, 10]) {
      const { id, line, product_id } = await send(north, south.locationId);
      await db.products.update({
        where: { id: product_id },
        data: { cost_price: 40_000 },
      });
      if (existing > 0) {
        await db.stock_levels.create({
          data: {
            product_id,
            location_id: south.locationId,
            quantity_on_hand: existing,
            quantity_available: existing,
            cost_per_unit: 30_000,
          },
        });
      }
      await org(() =>
        transfers.receive(id, {
          items: [],
          shortages: [
            {
              id: line,
              action: 'lost',
              quantity: 10,
              loss_bearer: 'sender',
              reason: 'Se perdió todo',
            },
          ],
        } as any),
      );
      const loss = await db.stock_transfer_events.findFirstOrThrow({
        where: { stock_transfer_id: id, event_type: 'lost' },
      });
      await org(() =>
        transfers.recoverLoss(id, [{ event_id: loss.id, quantity: 10 }]),
      );
      expect(await valuation(product_id, south.locationId)).toEqual({
        units: 10 + existing,
        cost: existing > 0 ? 40_000 : 50_000,
        entered: 500_000,
      });
    }
  });

  /** Pendientes de la bandeja de esas tiendas. */
  async function pendingOf(...shops: Shop[]) {
    await settle();
    return db.accounting_entry_failures.findMany({
      where: {
        organization_id: organizationId,
        store_id: { in: shops.map((shop) => shop.storeId) },
        resolved_at: null,
      },
      orderBy: { id: 'asc' },
    });
  }

  it.each(['sender', 'receiver'] as const)(
    '20 productos perdidos en una recepción (%s): quedan todos los asientos, sin fallos en la bandeja',
    async (loss_bearer) => {
      const products = 20;
      const north = await openShop();
      const south = await openShop();
      const items: Array<{ product_id: number; quantity: number }> = [];
      for (let n = 0; n < products; n++) {
        items.push({ product_id: await stock(north), quantity: 2 });
      }
      const { id }: any = await org(() =>
        transfers.create({
          from_location_id: north.locationId,
          to_location_id: south.locationId,
          items,
        } as any),
      );
      await org(() => transfers.approve(id));
      await org(() => transfers.dispatch(id));
      const lines = await db.stock_transfer_items.findMany({
        where: { stock_transfer_id: id },
      });
      await org(() =>
        transfers.receive(id, {
          items: lines.map((line) => ({
            stock_transfer_item_id: line.id,
            quantity_received: 1,
          })),
          shortages: lines.map((line) => ({
            id: line.id,
            action: 'lost',
            quantity: 1,
            loss_bearer,
            reason: 'Se volcó el camión',
          })),
        } as any),
      );

      const posted = await book(id);
      expect(await pendingOf(north, south)).toEqual([]);
      const transfer = await transferBook(north, south, products * 50_000);
      expect(posted).toEqual(expect.arrayContaining(transfer));
      // Si la asume la que recibe, cada pérdida son dos asientos.
      const per_loss = loss_bearer === 'sender' ? 1 : 2;
      expect(posted).toHaveLength(transfer.length + products * per_loss);
      const bearer = loss_bearer === 'sender' ? north : south;
      const expense = `${await shrinkage(bearer)} D 50000`;
      expect(posted.filter((entry) => entry.includes(expense))).toHaveLength(
        products,
      );
    },
  );

  it.each(['sender', 'receiver'] as const)(
    'una pérdida sin costo queda pendiente (%s); con el costo puesto, reintentarla la registra, y si llega después se corrige por lo mismo',
    async (loss_bearer) => {
      const north = await openShop();
      const south = await openShop();
      const product_id = await stock(north, { cost: 0 });
      const { id }: any = await org(() =>
        transfers.create({
          from_location_id: north.locationId,
          to_location_id: south.locationId,
          items: [{ product_id, quantity: 10 }],
        } as any),
      );
      await org(() => transfers.approve(id));
      await org(() => transfers.dispatch(id));
      const line = await db.stock_transfer_items.findFirstOrThrow({
        where: { stock_transfer_id: id },
      });
      await org(() =>
        transfers.receive(id, {
          items: [],
          shortages: [
            {
              id: line.id,
              action: 'lost',
              quantity: 10,
              loss_bearer,
              reason: 'Se perdió todo',
            },
          ],
        } as any),
      );

      const retryAll = async () => {
        for (const row of await pendingOf(north, south)) {
          await retry.process({ data: { failure_id: row.id } } as any);
        }
      };
      const legs = loss_bearer === 'sender' ? 1 : 2;
      const rows = await pendingOf(north, south);
      expect(rows).toHaveLength(legs);
      for (const row of rows) {
        expect(row.error_message).toContain('SKIPPED_ZERO_AMOUNT');
        expect(row.error_message).toContain('La pérdida del traslado');
      }
      // Todavía sin costo: sigue pendiente, sin asiento en cero ni otra fila.
      await retryAll();
      expect(await book(id)).toEqual([]);
      expect(await pendingOf(north, south)).toHaveLength(legs);

      const setCost = (cost_price: number) =>
        db.products.update({ where: { id: product_id }, data: { cost_price } });
      await setCost(50_000);
      await retryAll();
      const bearer = loss_bearer === 'sender' ? north : south;
      const expense = await shrinkage(bearer);
      const posted = await book(id);
      expect(posted).toHaveLength(legs);
      expect(
        posted.filter((entry) => entry.includes(`${expense} D 500000`)),
      ).toHaveLength(1);
      expect(await pendingOf(north, south)).toEqual([]);

      // Aparece cuando el producto ya vale otra cosa: se quita el mismo gasto.
      await setCost(70_000);
      const loss = await db.stock_transfer_events.findFirstOrThrow({
        where: { stock_transfer_id: id, event_type: 'lost' },
      });
      await org(() =>
        transfers.recoverLoss(id, [{ event_id: loss.id, quantity: 10 }]),
      );
      expect((await pendingOf(north, south)).length).toBeGreaterThan(0);
      await retryAll();
      expect(await pendingOf(north, south)).toEqual([]);
      expect(
        (await book(id)).filter((entry) => entry.includes(' 700000')),
      ).toEqual([]);
      expect(
        (await book(id)).filter((entry) =>
          entry.includes(`${expense} C 500000`),
        ),
      ).toHaveLength(1);
    },
  );

  /** La organización lleva una sola contabilidad para todas sus tiendas. */
  async function withSharedBooks(work: () => Promise<void>) {
    const separate = organizationId;
    const tag = `ic-one-${run}-${++sequence}`;
    organizationId = (
      await db.organizations.create({
        data: {
          name: tag,
          slug: tag,
          tax_id: `9${run}${sequence}`,
          email: `${tag}@example.com`,
          account_type: 'MULTI_STORE_ORG',
          operating_scope: 'ORGANIZATION',
          fiscal_scope: 'ORGANIZATION',
        },
      })
    ).id;
    try {
      await work();
    } finally {
      await settle();
      organizationId = separate;
    }
  }

  it('dos tiendas con la misma contabilidad: el traslado y la pérdida, sin cuentas entre tiendas', () =>
    withSharedBooks(async () => {
      const north = await openShop();
      const south = await openShop();
      const { id, line } = await send(north, south.locationId);
      await inContext(south.storeId, () =>
        fromStore.receive(id, {
          items: [{ id: line, quantity_received: 8 }],
          shortages: [
            {
              id: line,
              action: 'lost',
              quantity: 2,
              loss_bearer: 'receiver',
              reason: 'Se dañó al descargar',
            },
          ],
        } as any),
      );
      expect(await state(id)).toMatchObject({
        status: 'closed_with_loss',
        origin: 10,
        destination: 8,
      });
      // El gasto queda en la tienda que lo asume; no hay deuda entre las dos.
      const arrived = await code(
        'stock_transfer.completed.inventory_destination',
        south.storeId,
      );
      const left = await code(
        'stock_transfer.completed.inventory_origin',
        south.storeId,
      );
      expect(await book(id)).toEqual(
        [
          `stock_transfer@null: ${arrived} D 400000, ${left} C 400000`,
          await lossBook(south, 100_000),
        ].sort(),
      );
      // Cada línea lleva su tienda: lo que llegó sale de una y entra a la otra.
      expect(
        await entryLines({ source_type: 'stock_transfer', source_id: id }),
      ).toEqual([
        `${arrived} D 400000 @${south.storeId}`,
        `${left} C 400000 @${north.storeId}`,
      ]);
      expect(await lossLines(id)).toEqual([
        `${await shrinkage(south)} D 100000 @${south.storeId}`,
        `${left} C 100000 @${north.storeId}`,
      ]);
      expect(
        await db.intercompany_transactions.count({
          where: { organization_id: organizationId },
        }),
      ).toBe(0);
    }));

  /** Salen 10 de una bodega central y se pierden 2; decide la tienda que recibe. */
  async function loseFromCentral(
    south: Shop,
    loss_bearer: 'sender' | 'receiver',
  ) {
    const central = await addLocation(null);
    const { id, line } = await send(
      { storeId: south.storeId, locationId: central },
      south.locationId,
    );
    await inContext(south.storeId, () =>
      fromStore.receive(id, {
        items: [{ id: line, quantity_received: 8 }],
        shortages: [
          {
            id: line,
            action: 'lost',
            quantity: 2,
            loss_bearer,
            reason: 'Se rompió en el camino',
          },
        ],
      } as any),
    );
    await settle();
    return id;
  }

  /** Líneas de las pérdidas y llegadas del traslado. */
  async function lossLines(id: number) {
    const losses = await db.stock_transfer_events.findMany({
      where: { stock_transfer_id: id },
      select: { id: true },
    });
    return entryLines({
      source_type: { startsWith: 'stock_transfer.' },
      source_id: { in: losses.map((event) => event.id) },
    });
  }

  /** Líneas de esos asientos: «cuenta lado valor @tienda». */
  async function entryLines(source: Record<string, unknown>) {
    await settle();
    const lines = await db.accounting_entry_lines.findMany({
      where: { entry: { organization_id: organizationId, ...source } },
      include: { account: { select: { code: true } } },
      orderBy: { id: 'asc' },
    });
    return lines.map((l) =>
      Number(l.debit_amount) > 0
        ? `${l.account.code} D ${Number(l.debit_amount)} @${l.store_id}`
        : `${l.account.code} C ${Number(l.credit_amount)} @${l.store_id}`,
    );
  }

  it('bodega central con una sola contabilidad: lo que asume la central no es gasto de la tienda que recibe', () =>
    withSharedBooks(async () => {
      const south = await openShop();
      await openShop();
      const expense = await shrinkage(south);
      const left = await code(
        'stock_transfer.completed.inventory_origin',
        south.storeId,
      );
      const arrived = await code(
        'stock_transfer.completed.inventory_destination',
        south.storeId,
      );

      const id = await loseFromCentral(south, 'sender');
      expect(await lossLines(id)).toEqual([
        `${expense} D 100000 @null`,
        `${left} C 100000 @null`,
      ]);

      // Si después llega, entra a la tienda y se corrige el gasto de la empresa.
      const loss = await db.stock_transfer_events.findFirstOrThrow({
        where: { stock_transfer_id: id, event_type: 'lost' },
      });
      await inContext(south.storeId, () =>
        fromStore.recoverLoss(id, [{ event_id: loss.id, quantity: 2 }]),
      );
      expect((await lossLines(id)).slice(2)).toEqual([
        `${arrived} D 100000 @${south.storeId}`,
        `${expense} C 100000 @null`,
      ]);

      // Si la asume la tienda, el gasto es suyo; el inventario era de la central.
      const own = await loseFromCentral(south, 'receiver');
      expect(await lossLines(own)).toEqual([
        `${expense} D 100000 @${south.storeId}`,
        `${left} C 100000 @null`,
      ]);
    }));

  it('bodega central con contabilidad por tienda: la pérdida no entra en los libros de ninguna, la asuma quien la asuma', async () => {
    const south = await openShop();
    await openShop();
    const id = await loseFromCentral(south, 'sender');
    expect(await state(id)).toMatchObject({
      status: 'closed_with_loss',
      lost: 2,
      origin: 10,
      destination: 8,
    });
    expect(await book(id)).toEqual([]);

    // Esa mercancía nunca entró a los libros de la tienda: no se le descuenta.
    const own = await loseFromCentral(south, 'receiver');
    expect(await book(own)).toEqual([]);
    const loss = await db.stock_transfer_events.findFirstOrThrow({
      where: { stock_transfer_id: own, event_type: 'lost' },
    });
    await inContext(south.storeId, () =>
      fromStore.recoverLoss(own, [{ event_id: loss.id, quantity: 2 }]),
    );
    expect(await state(own)).toMatchObject({
      status: 'received',
      destination: 10,
    });
    expect(await book(own)).toEqual([]);
  });

  it('variante con lote y serial: se repone una parte eligiendo cuál se perdió', async () => {
    const north = await openShop();
    const south = await openShop();
    const tag = `${run}-${++sequence}`;
    const product = await db.products.create({
      data: {
        store_id: north.storeId,
        name: 'Taladro',
        slug: `ic-s-${tag}`,
        base_price: 90_000,
        cost_price: 50_000,
        track_inventory: true,
        requires_serial_numbers: true,
        product_variants: { create: { sku: `V-${tag}`, name: 'Azul' } },
      },
      include: { product_variants: true },
    });
    const variant = product.product_variants[0].id;
    const batch = await db.inventory_batches.create({
      data: {
        product_id: product.id,
        product_variant_id: variant,
        location_id: north.locationId,
        batch_number: `L-${tag}`,
        quantity: 10,
      },
    });
    await db.stock_levels.create({
      data: {
        product_id: product.id,
        product_variant_id: variant,
        location_id: north.locationId,
        quantity_on_hand: 10,
        quantity_available: 10,
        cost_per_unit: 50_000,
      },
    });
    const serial = (n: number) => `S-${tag}-${n}`;
    await db.inventory_serial_numbers.createMany({
      data: Array.from({ length: 10 }, (_, n) => ({
        product_id: product.id,
        product_variant_id: variant,
        location_id: north.locationId,
        batch_id: batch.id,
        serial_number: serial(n),
      })),
    });
    const { id }: any = await org(() =>
      transfers.create({
        from_location_id: north.locationId,
        to_location_id: south.locationId,
        items: [
          {
            product_id: product.id,
            product_variant_id: variant,
            batch_id: batch.id,
            quantity: 5,
          },
        ],
      } as any),
    );
    await org(() => transfers.approve(id));
    await org(() => transfers.dispatch(id));
    const line = await db.stock_transfer_items.findFirstOrThrow({
      where: { stock_transfer_id: id },
    });
    expect(line.batch_id).toBe(batch.id);

    await org(() =>
      transfers.receive(
        id,
        receive(line.id, 3, [
          {
            id: line.id,
            action: 'resend',
            quantity: 2,
            serial_numbers: [serial(0), serial(1)],
          },
        ]) as any,
      ),
    );
    const one = { id: line.id, quantity: 1, missing_were: 'lost' as const };
    await expect(
      org(() => transfers.resendShortage(id, [one])),
    ).rejects.toThrow('Elige exactamente 1 serial');
    await org(() =>
      transfers.resendShortage(id, [{ ...one, serial_numbers: [serial(1)] }]),
    );
    // De los que pidió el destino solo queda uno: ya no hay que elegir.
    await org(() => transfers.resendShortage(id, [one]));

    const damaged = await db.inventory_serial_numbers.findMany({
      where: { product_id: product.id, status: 'damaged' },
      orderBy: { serial_number: 'asc' },
    });
    expect(damaged.map((s) => s.serial_number)).toEqual([serial(0), serial(1)]);
    await org(() => transfers.receive(id, receive(line.id, 2) as any));
    expect(await state(id)).toEqual({
      status: 'received',
      sent: 7,
      received: 5,
      returned: 0,
      lost: 2,
      pending: 0,
      origin: 3,
      destination: 5,
    });
    const arrived = await db.stock_levels.findFirstOrThrow({
      where: { product_id: product.id, location_id: south.locationId },
    });
    expect(arrived.product_variant_id).toBe(variant);
  });

  // QUI-1497 — Como dueño, quiero que el costo del inventario quede bien al
  // recibir un traslado, para saber cuánto vale mi mercancía.
  describe('el costo del destino se promedia (QUI-1497)', () => {
    const onHand = (
      product_id: number,
      location_id: number,
      quantity: number,
      cost_per_unit: number,
    ) =>
      db.stock_levels.create({
        data: {
          product_id,
          location_id,
          quantity_on_hand: quantity,
          quantity_available: quantity,
          cost_per_unit,
        },
      });

    async function level(product_id: number, location_id: number) {
      const row = await db.stock_levels.findFirstOrThrow({
        where: { product_id, location_id },
      });
      return {
        units: row.quantity_on_hand,
        value: Math.round(row.quantity_on_hand * Number(row.cost_per_unit)),
      };
    }

    type Mode = 'recepción' | 'movimiento masivo' | 'movimiento rápido';
    const dtoOf = (from: number, to: number, product_id: number, quantity: number) =>
      ({
        from_location_id: from,
        to_location_id: to,
        items: [{ product_id, quantity }],
      }) as any;

    /** Desde organización, entre dos tiendas, o desde el panel de una tienda. */
    async function move(
      surface: 'organización' | 'tienda',
      mode: Mode,
      shop: Shop,
      to: number,
      product_id: number,
      quantity: number,
      parts = [quantity],
    ): Promise<number> {
      const store = surface === 'tienda';
      const run = <T>(fn: () => Promise<T>) =>
        inContext(store ? shop.storeId : undefined, fn);
      const service: any = store ? storeTransfers : transfers;
      const dto = dtoOf(shop.locationId, to, product_id, quantity);
      if (mode === 'movimiento rápido') {
        return ((await run(() => service.createAndComplete(dto))) as any).id;
      }
      if (mode === 'movimiento masivo') dto.movement_mode = 'mass_only';
      const { id } = (await run(() => service.create(dto))) as any;
      await run(() => service.approve(id));
      await run(() => service.dispatch(id));
      if (mode === 'recepción') {
        const line = await db.stock_transfer_items.findFirstOrThrow({
          where: { stock_transfer_id: id },
        });
        for (const part of parts) {
          await run(() =>
            store
              ? service.receive(id, [{ id: line.id, quantity_received: part }])
              : service.receive(id, receive(line.id, part)),
          );
        }
      }
      return id;
    }

    const modes: Mode[] = ['recepción', 'movimiento masivo', 'movimiento rápido'];

    it.each(modes)(
      'entre tiendas, %s: 100 a $1.000 más 1 a $2.000 valen $102.000, igual que los asientos',
      async (mode) => {
        const north = await openShop();
        const south = await openShop();
        const product_id = await stock(north, { quantity: 5, cost: 2_000 });
        await onHand(product_id, south.locationId, 100, 1_000);

        const id = await move('organización', mode, north, south.locationId, product_id, 1);

        expect(await level(product_id, south.locationId)).toEqual({
          units: 101,
          value: 102_000,
        });
        expect(await level(product_id, north.locationId)).toEqual({
          units: 4,
          value: 8_000,
        });
        expect(await book(id)).toEqual(
          (await transferBook(north, south, 2_000)).sort(),
        );
      },
    );

    it.each(modes)(
      'entre dos bodegas de la tienda, %s: el inventario vale lo mismo antes y después',
      async (mode) => {
        const shop = await openShop();
        const second = await addLocation(shop.storeId);
        const product_id = await stock(shop, { quantity: 5, cost: 2_000 });
        await onHand(product_id, second, 100, 1_000);

        await move('tienda', mode, shop, second, product_id, 1);

        expect(await level(product_id, second)).toEqual({
          units: 101,
          value: 102_000,
        });
        expect(await level(product_id, shop.locationId)).toEqual({
          units: 4,
          value: 8_000,
        });
      },
    );

    it.each(['organización', 'tienda'] as const)(
      'recibido en dos partes desde %s: cada parte se promedia una vez',
      async (surface) => {
        const shop = await openShop();
        const second = await addLocation(shop.storeId);
        const product_id = await stock(shop, { quantity: 10, cost: 2_000 });
        await onHand(product_id, second, 100, 1_000);

        await move(surface, 'recepción', shop, second, product_id, 10, [4, 6]);

        expect(await level(product_id, second)).toEqual({
          units: 110,
          value: 120_000,
        });
      },
    );

    it.each(modes)(
      'bodega vacía, %s: conserva el costo de origen, no el de la ficha',
      async (mode) => {
        const north = await openShop();
        const south = await openShop();
        const product_id = await stock(north, { quantity: 5, cost: 2_000 });
        await db.products.update({
          where: { id: product_id },
          data: { cost_price: 500 },
        });

        await move('organización', mode, north, south.locationId, product_id, 3);

        expect(await level(product_id, south.locationId)).toEqual({
          units: 3,
          value: 6_000,
        });
      },
    );

    // Las que ya había no tienen capa, como el stock inicial de un producto.
    const fifo = { inventory: { costing_method: 'fifo' } };
    it.each([
      ['promedio', undefined, 100, 1_000, 1, 2_000, 102_000],
      ['PEPS', fifo, 100, 1_000, 1, 2_000, 102_000],
      ['PEPS', fifo, 100, 1_000, 100, 2_000, 300_000],
      ['PEPS', fifo, 100, 2_000, 100, 1_000, 300_000],
    ] as const)(
      'con %s (%#): Valoración y el costo de venderlo todo son lo que ya había más lo que llegó',
      async (_name, settings, had, hadCost, arrives, cost, expected) => {
        const shop = await openShop(settings as any);
        const second = await addLocation(shop.storeId);
        const product_id = await stock(shop, { quantity: arrives, cost });
        await onHand(product_id, second, had, hadCost);

        await move('tienda', 'recepción', shop, second, product_id, arrives);

        const analytics = new InventoryAnalyticsService(
          prisma,
          {} as any,
          new CostingMethodResolverService(global),
        );
        const { totals } = await inContext(shop.storeId, () =>
          analytics.getInventoryValuation({ location_id: second } as any),
        );
        expect(totals.total_quantity).toBe(had + arrives);
        expect(Math.round(totals.total_value)).toBe(expected);

        const sold = await inContext(shop.storeId, () =>
          stockLevels.updateStock({
            product_id,
            location_id: second,
            quantity_change: -(had + arrives),
            movement_type: 'sale',
            reason: 'Venta de todo',
          } as any),
        );
        expect(Math.round(sold.cost_snapshot!.total_cost)).toBe(expected);
      },
    );

    it.each([
      ['promedio', undefined, 150_000, 150_000],
      ['PEPS', fifo, 200_000, 100_000],
    ] as const)(
      'con %s: trasladar la mitad a una bodega vacía no cambia el total de Valoración',
      async (_name, settings, stays, moves) => {
        const shop = await openShop(settings as any);
        const second = await addLocation(shop.storeId);
        // Dos compras: 100 a $1.000 y 100 a $2.000.
        const product_id = await stock(shop, {
          quantity: 200,
          cost: 1_500,
          layers: [
            [100, 1_000],
            [100, 2_000],
          ],
        });

        await move('tienda', 'recepción', shop, second, product_id, 100);

        const analytics = new InventoryAnalyticsService(
          prisma,
          {} as any,
          new CostingMethodResolverService(global),
        );
        const { rows } = await inContext(shop.storeId, () =>
          analytics.getInventoryValuation({} as any),
        );
        expect(
          Object.fromEntries(rows.map((r) => [r.location_id, r.total_value])),
        ).toEqual({ [shop.locationId]: stays, [second]: moves });
      },
    );

    it('con PEPS, lo que no tiene costo sigue avisado después de una entrada', async () => {
      const shop = await openShop(fifo);
      const second = await addLocation(shop.storeId);
      const product_id = await stock(shop, { quantity: 1, cost: 2_000 });
      await db.products.update({
        where: { id: product_id },
        data: { cost_price: 0 },
      });
      await onHand(product_id, second, 100, 0);

      await move('tienda', 'recepción', shop, second, product_id, 1);

      const analytics = new InventoryAnalyticsService(
        prisma,
        {} as any,
        new CostingMethodResolverService(global),
      );
      const { totals, coverage } = await inContext(shop.storeId, () =>
        analytics.getInventoryValuation({ location_id: second } as any),
      );
      expect(totals.total_value).toBe(2_000);
      expect(coverage.units_without_cost).toBe(100);
    });

    it('entre tiendas manda el método de la que recibe', async () => {
      const north = await openShop();
      const south = await openShop(fifo);
      const product_id = await stock(north, { quantity: 1, cost: 2_000 });
      await onHand(product_id, south.locationId, 100, 1_000);

      await move('organización', 'recepción', north, south.locationId, product_id, 1);

      const layers = await db.inventory_cost_layers.findMany({
        where: { product_id, location_id: south.locationId },
        orderBy: { received_at: 'asc' },
      });
      expect(
        layers.map((l) => [l.quantity_remaining, Number(l.unit_cost)]),
      ).toEqual([
        [100, 1_000],
        [1, 2_000],
      ]);
    });

    it('con PEPS: el inventario se promedia y cada capa conserva su costo', async () => {
      const shop = await openShop({ inventory: { costing_method: 'fifo' } });
      const second = await addLocation(shop.storeId);
      // El promedio del origen ($2.500) no es lo que cuesta la primera unidad.
      const product_id = await stock(shop, {
        quantity: 2,
        cost: 2_500,
        layers: [
          [1, 2_000],
          [1, 3_000],
        ],
      });
      await onHand(product_id, second, 100, 1_000);
      await db.inventory_cost_layers.create({
        data: {
          organization_id: organizationId,
          product_id,
          location_id: second,
          quantity_remaining: 100,
          unit_cost: 1_000,
          received_at: new Date(Date.UTC(2026, 0, 1)),
        },
      });

      await move('tienda', 'movimiento rápido', shop, second, product_id, 1);

      expect(await level(product_id, second)).toEqual({
        units: 101,
        value: 102_000,
      });
      const layers = await db.inventory_cost_layers.findMany({
        where: { product_id, location_id: second },
        orderBy: { id: 'asc' },
      });
      expect(
        layers.map((l) => [l.quantity_remaining, Number(l.unit_cost)]),
      ).toEqual([
        [100, 1_000],
        [1, 2_000],
      ]);
    });

    it('dos primeras llegadas a la vez a una bodega sin registro: la segunda espera y promedia', async () => {
      const shop = await openShop();
      const second = await addLocation(shop.storeId);
      const product_id = await stock(shop, { quantity: 5, cost: 2_000 });

      let arrived!: () => void;
      const firstArrived = new Promise<void>((resolve) => (arrived = resolve));
      let commit!: () => void;
      const release = new Promise<void>((resolve) => (commit = resolve));
      // La primera llegada (100 a $1.000) ya calculó y guardó, sin confirmar.
      const first = db.$transaction(
        async (tx) => {
          const { unit_cost } = await transferArrivalCosts(
            tx,
            { product_id, product_variant_id: null },
            second,
            100,
            1_000,
          );
          await tx.stock_levels.create({
            data: {
              product_id,
              location_id: second,
              quantity_on_hand: 100,
              quantity_available: 100,
              cost_per_unit: unit_cost,
            },
          });
          arrived();
          await release;
        },
        { timeout: 20_000 },
      );
      // Si la primera falla, la prueba lo dice en vez de quedarse esperando.
      await Promise.race([firstArrived, first]);
      const other = move('tienda', 'movimiento rápido', shop, second, product_id, 1);
      await Promise.race([
        other.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
      commit();
      await Promise.all([first, other]);

      expect(
        await db.stock_levels.count({ where: { product_id, location_id: second } }),
      ).toBe(1);
      expect(await level(product_id, second)).toEqual({
        units: 101,
        value: 102_000,
      });
    });

    it.each(['organización', 'tienda'] as const)(
      'cancelado desde %s: vuelve al origen al costo con el que salió',
      async (surface) => {
        const shop = await openShop();
        const second = await addLocation(shop.storeId);
        const { id, product_id } = await send(shop, second, 10);
        // Salieron las 10 a $50.000 y el origen compra otras 10 a $80.000.
        await db.stock_levels.updateMany({
          where: { product_id, location_id: shop.locationId },
          data: {
            quantity_on_hand: 10,
            quantity_available: 10,
            cost_per_unit: 80_000,
          },
        });

        await (surface === 'tienda'
          ? inContext(shop.storeId, () => storeTransfers.cancel(id))
          : org(() => transfers.cancel(id, {})));

        expect(await level(product_id, shop.locationId)).toEqual({
          units: 20,
          value: 1_300_000,
        });
      },
    );
  });
});
