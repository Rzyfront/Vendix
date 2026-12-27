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
import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';
import { AccountingEntryRetryProcessor } from './processors/accounting-entry-retry.processor';

/**
 * QUI-1400 — Como dueño de varias tiendas con contabilidad separada, quiero que
 * un traslado quede registrado en las dos, para que el inventario de cada una
 * valga lo correcto.
 *
 * El traslado se completa desde el panel de la organización (sin tienda en
 * contexto) y el asiento corre de verdad: el defecto estaba en el alcance de
 * las consultas y en la compuerta contable, que un doble no muestra.
 */
describeDestructiveE2E('Traslado entre tiendas con contabilidad propia (QUI-1400)', () => {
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
  const retry = new AccountingEntryRetryProcessor(
    autoEntry,
    failures,
    {} as any,
    {} as any,
  );
  const completed: any[] = [];
  events.on('stock_transfer.completed', (event) => {
    completed.push(event);
    running.push(listener.handleStockTransferCompleted(event));
  });
  const transfers = new OrgTransfersService(
    orgPrisma,
    operatingScope,
    new StockLevelManager(
      prisma,
      new InventoryTransactionsService(prisma),
      events,
      operatingScope,
      new CostingService(prisma, global, operatingScope),
      new CostingMethodResolverService(global),
    ),
    events,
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

  /** 10 unidades a $50.000 = $500.000. Sin `context_store`: panel de la organización. */
  async function move(from: Shop, to_location_id: number, context_store?: number) {
    const product = await db.products.create({
      data: {
        store_id: from.storeId,
        name: 'Camisa',
        slug: `ic-p-${run}-${++sequence}`,
        base_price: 90_000,
        cost_price: 50_000,
        track_inventory: true,
        stock_levels: {
          create: {
            location_id: from.locationId,
            quantity_on_hand: 10,
            quantity_available: 10,
            cost_per_unit: 50_000,
          },
        },
      },
    });
    const transfer: any = await inContext(context_store, () =>
      transfers.createAndComplete({
        from_location_id: from.locationId,
        to_location_id,
        items: [{ product_id: product.id, quantity: 10 }],
      } as any),
    );
    await settle();
    return transfer.id as number;
  }

  /** Asientos del traslado, con sus líneas «código D/C valor». */
  async function book(transferId: number) {
    const entries = await db.accounting_entries.findMany({
      where: {
        organization_id: organizationId,
        source_id: transferId,
        source_type: {
          in: [
            'stock_transfer',
            'intercompany_transfer.shipped',
            'intercompany_transfer.received',
          ],
        },
      },
      include: {
        accounting_entity: { select: { store_id: true } },
        accounting_entry_lines: {
          include: {
            account: { select: { code: true, accounting_entity_id: true } },
          },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    });
    return entries.map((entry) => ({
      source: entry.source_type,
      store: entry.store_id,
      entity_store: entry.accounting_entity?.store_id,
      own_accounts: entry.accounting_entry_lines.every(
        (l) => l.account.accounting_entity_id === entry.accounting_entity_id,
      ),
      lines: entry.accounting_entry_lines.map((l) =>
        Number(l.debit_amount) > 0
          ? `${l.account.code} D ${Number(l.debit_amount)}`
          : `${l.account.code} C ${Number(l.credit_amount)}`,
      ),
    }));
  }

  const balances = (transferId: number) =>
    db.intercompany_transactions.findMany({
      where: { organization_id: organizationId, source_id: transferId },
    });

  const code = async (mapping_key: string, store_id: number) =>
    (await mapping.resolve({
      organization_id: organizationId,
      store_id,
      mapping_key,
    }))!.account_code;

  async function expectedBook(from: Shop, to: Shop) {
    const [receivable, sent, arrived, payable] = await Promise.all([
      code('intercompany_transfer.shipped.receivable', from.storeId),
      code('intercompany_transfer.shipped.inventory', from.storeId),
      code('intercompany_transfer.received.inventory', to.storeId),
      code('intercompany_transfer.received.payable', to.storeId),
    ]);
    return [
      {
        source: 'intercompany_transfer.shipped',
        store: from.storeId,
        entity_store: from.storeId,
        own_accounts: true,
        lines: [`${receivable} D 500000`, `${sent} C 500000`],
      },
      {
        source: 'intercompany_transfer.received',
        store: to.storeId,
        entity_store: to.storeId,
        own_accounts: true,
        lines: [`${arrived} D 500000`, `${payable} C 500000`],
      },
    ];
  }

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

  it('un traslado de $500.000 queda en las dos contabilidades y una sola vez', async () => {
    const north = await openShop();
    const south = await openShop();
    const id = await move(north, south.locationId);
    const expected = await expectedBook(north, south);

    expect(await book(id)).toEqual(expected);
    const [balance, ...rest] = await balances(id);
    expect(rest).toEqual([]);
    expect(balance).toMatchObject({
      from_store_id: north.storeId,
      to_store_id: south.storeId,
      status: 'open',
    });
    expect(Number(balance.amount)).toBe(500_000);

    // La misma confirmación otra vez no agrega nada.
    const event = completed.find((e) => e.transfer_id === id);
    await inContext(undefined, () => listener.handleStockTransferCompleted(event));
    expect(await book(id)).toEqual(expected);
    expect(await balances(id)).toHaveLength(1);
    expect(
      await db.accounting_entry_failures.count({
        where: { organization_id: organizationId, source_id: id },
      }),
    ).toBe(0);
  });

  /** Un solo asiento, en la contabilidad de la tienda, que no cambia su inventario total. */
  async function expectSingleEntry(transferId: number, shop: Shop) {
    const [destination, origin] = await Promise.all([
      code('stock_transfer.completed.inventory_destination', shop.storeId),
      code('stock_transfer.completed.inventory_origin', shop.storeId),
    ]);
    expect(await book(transferId)).toEqual([
      {
        source: 'stock_transfer',
        store: shop.storeId,
        entity_store: shop.storeId,
        own_accounts: true,
        lines: [`${destination} D 500000`, `${origin} C 500000`],
      },
    ]);
    expect(await balances(transferId)).toEqual([]);
  }

  it('entre bodegas de la misma tienda queda un solo asiento, como siempre', async () => {
    const shop = await openShop();
    const id = await move(shop, await addLocation(shop.storeId), shop.storeId);
    await expectSingleEntry(id, shop);
  });

  // Sin tienda en contexto, el cliente con alcance rechaza las consultas
  // contables (`resolveFiscalEntityForContext`): el asiento va a pendientes y lo
  // registra el reintento de la cola, que aquí es un doble y se corre a mano.
  it('entre bodegas de la misma tienda desde el panel de la organización, lo registra el reintento', async () => {
    const shop = await openShop();
    const id = await move(shop, await addLocation(shop.storeId));
    const pending = () => inContext(shop.storeId, () => failures.listUnresolved());

    const { data } = await pending();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      store_id: shop.storeId,
      source_type: 'stock_transfer',
      source_id: id,
    });
    expect(data[0].error_message).toContain('store context required');

    await retry.process({ data: { failure_id: data[0].id } } as any);
    await expectSingleEntry(id, shop);
    expect((await pending()).total).toBe(0);
  });

  it('si la otra tienda no lo registra, queda pendiente solo en ella y al reintentar se completa', async () => {
    const north = await openShop();
    const south = await openShop({
      module_flows: { accounting: { enabled: true, stock_transfers: false } },
    });
    const id = await move(north, south.locationId);
    const expected = await expectedBook(north, south);

    expect(await book(id)).toEqual([expected[0]]);
    expect(await balances(id)).toEqual([]);
    const pending = (store: number) =>
      inContext(store, () => failures.listUnresolved());
    expect((await pending(north.storeId)).total).toBe(0);
    const { data } = await pending(south.storeId);
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      store_id: south.storeId,
      source_type: 'intercompany_transfer.received',
      source_id: id,
    });
    expect(data[0].error_message).toContain('SKIPPED_FLOW_DISABLED');

    await retry.process({ data: { failure_id: data[0].id } } as any);
    expect(await book(id)).toEqual(expected);
    expect(await balances(id)).toHaveLength(1);
    expect((await pending(south.storeId)).total).toBe(0);
  });
});
