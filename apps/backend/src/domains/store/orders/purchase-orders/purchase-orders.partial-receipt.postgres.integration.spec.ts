import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { VatResponsibilityService } from '@common/helpers/vat-responsibility.helper';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { AccountsPayableService } from '../../accounts-payable/accounts-payable.service';
import { ApEventsListener } from '../../accounts-payable/listeners/ap-events.listener';
import { ApSchedulingService } from '../../accounts-payable/services/ap-scheduling.service';
import { PurchaseDueRuleService } from '../../accounts-payable/services/purchase-due-rule.service';
import { pendingInstallments } from '../../accounts-payable/utils/ap-pending-installments.util';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { SuppliersService } from '../../inventory/suppliers/suppliers.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { InvoiceFlowService } from '../../invoicing/invoice-flow/invoice-flow.service';
import { SUPPORT_SETTLEMENT_KEY } from '../../invoicing/support-documents/support-document-settlement.constants';
import { PurchaseOrdersService } from './purchase-orders.service';

const migrationSql = (name: string) =>
  readFileSync(
    join(__dirname, '../../../../../prisma/migrations', name, 'migration.sql'),
    'utf8',
  );
/** Una sola cuenta por compra, contando las castigadas. */
const ONE_PER_PURCHASE = migrationSql(
  '20260720200100_pop_fase5_cxp_one_per_oc_unique_index',
);
/** QUI-1421: una sola cuenta sin castigar por compra. */
const ONE_ACTIVE_PER_PURCHASE = migrationSql(
  '20270609100000_accounts_payable_one_active_per_purchase',
);
/** Un pago de la compra y su copia en la cuenta van uno a uno. */
const PAYMENT_BRIDGE = migrationSql('20260720192919_pop_payment_bridge_links');

/**
 * Recibir una compra en partes: la cuenta por pagar suma lo comprado una sola
 * vez, haya o no contabilidad, y los asientos no cambian. Compra, inventario,
 * cuenta por pagar y pagos son los servicios reales contra Postgres; de la
 * contabilidad solo se guarda la fila del asiento, que es lo que la recepción lee.
 */
type Booking = 'on' | 'off' | 'first-fails' | 'first-late';
type Line = { qty: number; price: number; tax?: number };
type Step = { receive: number[] } | { pay: number };
type Purchase = {
  lines: Line[];
  vat?: 'O-48' | 'O-49';
  discount?: number;
  freight?: number;
  freightMode?: 'prorate' | 'expense';
  /** Plan de pago escogido al crear la compra. */
  plan?: {
    payment_plan: 'partial' | 'deferred' | 'installments';
    down_payment_amount?: number;
    payment_due_date?: string;
    payment_installments?: Array<{ scheduled_date: string; amount: number }>;
  };
};

const MESAS_Y_ARROZ: Line[] = [
  { qty: 20, price: 50_000, tax: 19 },
  { qty: 100, price: 60, tax: 19 },
];
const TOTAL = 1_197_140;

describeDestructiveE2E('Recibir una compra en partes contra Postgres', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let sequence = 0;
  let organizationId: number;
  let userId: number;
  let storeId: number;
  let locationId: number;
  let supplierId: number;
  let entityId: number;
  let periodId: number;

  let vat: 'O-48' | 'O-49';
  let events: Array<[string, any]>;

  const scope = new OperatingScopeService(prisma);
  const stock = new StockLevelManager(
    prisma,
    new InventoryTransactionsService(prisma),
    { emit: jest.fn() } as any,
    scope,
    new CostingService(prisma, globalPrisma, scope),
    new CostingMethodResolverService(globalPrisma),
  );
  const emitter = {
    emit: (name: string, payload: any) => events.push([name, payload]),
  } as any;
  const payables = new AccountsPayableService(prisma, emitter);
  const listener = new ApEventsListener(payables);
  const suppliers = new SuppliersService(prisma, scope, emitter);
  const purchases = new PurchaseOrdersService(
    prisma,
    stock,
    new CostingService(prisma, globalPrisma, scope),
    new CostingMethodResolverService(globalPrisma),
    {} as any,
    { isSerialized: async () => false } as any,
    { log: async () => undefined, logCustom: async () => undefined } as any,
    {} as any,
    {
      getFiscalData: async () => ({ tax_responsibilities: [vat] }),
    } as any,
    {
      resolveAccountingEntityForFiscal: async () => ({ id: entityId }),
    } as any,
    emitter,
    payables,
    new VatResponsibilityService(),
    { reserve: async () => ({ id: 1 }) } as any,
    {
      applyOnPaymentInTx: async () => ({
        withholding_amount: 0,
        lines: [],
        late_withholding_ids: [],
      }),
    } as any,
  );

  const asStaff = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: storeId,
        organization_id: organizationId,
        user_id: userId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /** Guarda el asiento que produciría cada evento, con la misma llave y total. */
  async function book([name, e]: [string, any]) {
    const byName: Record<string, [string, number, number] | undefined> = {
      'purchase_order.received': [
        name,
        e.reception_id,
        Number(e.total_amount) + Number(e.shipping_expense_amount ?? 0),
      ],
      'purchase.vat_recognized': ['purchase_vat', e.reception_id, e.iva_amount],
      'purchase_order.advance_reclass': [name, e.reception_id, e.amount],
      'purchase_order.payment': e.is_advance
        ? ['purchase_order.advance_payment', e.payment_id, e.amount]
        : undefined,
    };
    const entry = byName[name];
    if (!entry || entry[2] <= 0) return;
    sequence += 1;
    await db.accounting_entries.create({
      data: {
        organization_id: organizationId,
        store_id: storeId,
        accounting_entity_id: entityId,
        entry_number: `PR-${run}-${sequence}`,
        status: 'posted',
        fiscal_period_id: periodId,
        entry_date: new Date(),
        source_type: entry[0],
        source_id: entry[1],
        total_debit: entry[2],
        total_credit: entry[2],
      },
    });
  }

  const deliver = (e: any) => asStaff(() => listener.handlePurchaseOrderReceived(e));
  const received = () =>
    events.filter(([name]) => name === 'purchase_order.received').map(([, e]) => e);

  async function order(purchase: Purchase) {
    vat = purchase.vat ?? 'O-48';
    events = [];
    const items: any[] = [];
    for (const line of purchase.lines) {
      sequence += 1;
      const product = await db.products.create({
        data: {
          store_id: storeId,
          name: `Producto ${sequence}`,
          slug: `partes-${run}-${sequence}`,
          base_price: line.price * 2,
          track_inventory: true,
        },
      });
      items.push({
        product_id: product.id,
        quantity: line.qty,
        unit_price: line.price,
        tax_rate: line.tax ?? 0,
      });
    }
    const created: any = await asStaff(() =>
      purchases.create({
        supplier_id: supplierId,
        location_id: locationId,
        items,
        discount_amount: purchase.discount,
        shipping_cost: purchase.freight,
        shipping_cost_allocation: purchase.freightMode,
        prices_include_tax: false,
        ...purchase.plan,
      } as any),
    );
    await db.purchase_orders.update({
      where: { id: created.id },
      // El número que pone `create` es al azar y entre tantas órdenes se repite.
      data: { status: 'approved', order_number: `PR-${run}-${created.id}` },
    });
    return db.purchase_orders.findUniqueOrThrow({
      where: { id: created.id },
      include: { purchase_order_items: { orderBy: { id: 'asc' } } },
    });
  }
  type Order = Awaited<ReturnType<typeof order>>;

  const receive = (po: Order, quantities: number[]) =>
    asStaff(() =>
      purchases.receive(po.id, {
        items: quantities
          .map((quantity_received, i) => ({
            id: po.purchase_order_items[i].id,
            quantity_received,
          }))
          .filter((i) => i.quantity_received > 0),
      } as any),
    );

  const pay = (po: Order, amount: number) =>
    asStaff(() =>
      purchases.registerPayment(po.id, {
        amount,
        payment_date: new Date().toISOString(),
        payment_method: 'transfer',
      } as any),
    );

  async function payable(po: Order) {
    const rows = await db.accounts_payable.findMany({
      where: { source_type: 'purchase_order', source_id: po.id },
    });
    expect(rows).toHaveLength(1);
    const [ap] = rows;
    return {
      debt: Number(ap.original_amount),
      balance: Number(ap.balance),
      status: ap.status,
    };
  }

  async function snapshot(po: Order) {
    const levels = await db.stock_levels.findMany({
      where: {
        product_id: { in: po.purchase_order_items.map((i) => i.product_id!) },
      },
    });
    const { payment_status, status } = await db.purchase_orders.findUniqueOrThrow({
      where: { id: po.id },
    });
    return {
      units: levels.reduce((s, l) => s + Number(l.quantity_on_hand), 0),
      ...(await payable(po)),
      order: `${status}/${payment_status}`,
    };
  }

  /** Lo que se manda a contabilizar, evento por evento. */
  const entries = () =>
    events.flatMap(([name, e]): Array<[string, number]> => {
      if (name === 'purchase_order.received') {
        return [
          ['inventario', e.total_amount],
          ...(e.shipping_expense_amount
            ? [['flete', e.shipping_expense_amount] as [string, number]]
            : []),
        ];
      }
      if (name === 'purchase.vat_recognized') return [['iva', e.iva_amount]];
      if (name === 'purchase_order.advance_reclass') return [['anticipo', e.amount]];
      return [];
    });

  async function play(purchase: Purchase, steps: Step[], booking: Booking = 'on') {
    const po = await order(purchase);
    if (booking !== 'off') for (const event of events) await book(event);
    let late: Array<[string, any]> = [];
    let reception = 0;
    for (const step of steps) {
      const from = events.length;
      if ('pay' in step) await pay(po, step.pay);
      else {
        reception += 1;
        await receive(po, step.receive);
      }
      const fresh = events.slice(from);
      for (const [name, e] of fresh) {
        if (name === 'purchase_order.received') await deliver(e);
      }
      if (booking === 'off') continue;
      const first = 'receive' in step && reception === 1;
      if (first && booking === 'first-fails') continue;
      if (first && booking === 'first-late') {
        late = fresh;
        continue;
      }
      for (const event of [...fresh, ...late]) await book(event);
      late = [];
    }
    return { po, ...(await snapshot(po)) };
  }

  async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    // La base de pruebas sale de `schema.prisma`, que no puede expresar índices
    // únicos parciales: se crean con el SQL de sus migraciones, en su orden. Sin
    // ellos la prueba aceptaba dos cuentas que la base real rechaza.
    await withClient(async (client) => {
      for (const sql of [PAYMENT_BRIDGE, ONE_PER_PURCHASE, ONE_ACTIVE_PER_PURCHASE]) {
        await client.query(sql);
      }
    });
    const org = await db.organizations.create({
      data: {
        name: `Partes ${run}`,
        slug: `partes-${run}`,
        email: `partes-${run}@example.com`,
        tax_id: `PR${run}`,
        state: 'active',
      },
    });
    organizationId = org.id;
    const user = await db.users.create({
      data: {
        username: `partes-${run}`,
        email: `partes-u-${run}@example.com`,
        password: 'x',
        first_name: 'Ana',
        last_name: 'Prueba',
        organization_id: organizationId,
      },
    });
    userId = user.id;
    const store = await db.stores.create({
      data: {
        name: `Partes ${run}`,
        slug: `partes-${run}`,
        organization_id: organizationId,
        store_settings: { create: { settings: {} } },
      },
    });
    storeId = store.id;
    const location = await db.inventory_locations.create({
      data: {
        organization_id: organizationId,
        store_id: storeId,
        name: 'Principal',
        code: `PR-${run}`,
        is_default: true,
      },
    });
    locationId = location.id;
    const supplier = await db.suppliers.create({
      data: {
        organization_id: organizationId,
        store_id: storeId,
        name: 'Proveedor',
        code: `PR-${run}`,
      },
    });
    supplierId = supplier.id;
    const entity = await db.accounting_entities.create({
      data: {
        organization_id: organizationId,
        store_id: storeId,
        scope: 'STORE',
        name: 'Tienda',
      },
    });
    entityId = entity.id;
    const period = await db.fiscal_periods.create({
      data: {
        organization_id: organizationId,
        accounting_entity_id: entityId,
        name: 'Periodo',
        start_date: new Date('2020-01-01'),
        end_date: new Date('2040-01-01'),
      },
    });
    periodId = period.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await globalPrisma.$disconnect();
  });

  const ONE: Step[] = [{ receive: [20, 100] }];
  const TWO: Step[] = [{ receive: [12, 100] }, { receive: [8, 0] }];
  const THREE: Step[] = [
    { receive: [7, 30] },
    { receive: [7, 30] },
    { receive: [6, 40] },
  ];

  describe.each(['on', 'off', 'first-fails', 'first-late'] as Booking[])(
    'contabilidad de compras: %s',
    (booking) => {
      it.each([
        ['una parte', ONE],
        ['dos partes', TWO],
        ['tres partes', THREE],
      ])('%s: se debe lo comprado, una sola vez', async (_name, steps) => {
        const { po, ...state } = await play({ lines: MESAS_Y_ARROZ }, steps, booking);
        expect(Number(po.total_amount)).toBe(TOTAL);
        expect(state).toEqual({
          units: 120,
          debt: TOTAL,
          balance: TOTAL,
          status: 'open',
          order: 'received/unpaid',
        });
      });
    },
  );

  it('si el modo fiscal cambia entre dos entregas, la última solo contabiliza lo suyo', async () => {
    const po = await order({ lines: MESAS_Y_ARROZ });
    await receive(po, [12, 100]);
    for (const event of events) await book(event);
    // Lo ya registrado queda en un libro que dejó de ser el vigente.
    const previous = await db.accounting_entities.create({
      data: {
        organization_id: organizationId,
        scope: 'ORGANIZATION',
        fiscal_scope: 'ORGANIZATION',
        name: 'Libro anterior',
      },
    });
    const [first] = received();
    await db.accounting_entries.updateMany({
      where: { source_type: 'purchase_order.received', source_id: first.reception_id },
      data: { accounting_entity_id: previous.id },
    });
    await receive(po, [8, 0]);
    expect(received().map((e) => e.total_amount)).toEqual([606_000, 400_000]);
  });

  describe('impuestos, flete, descuento y redondeo', () => {
    const cases: Array<[string, Purchase, Step[], Array<[string, number]>]> = [
      [
        'IVA descontable',
        { lines: MESAS_Y_ARROZ },
        TWO,
        [['inventario', 606_000], ['inventario', 400_000], ['iva', 191_140]],
      ],
      [
        'IVA llevado al costo',
        { lines: MESAS_Y_ARROZ, vat: 'O-49' },
        TWO,
        [['inventario', 721_140], ['inventario', 476_000]],
      ],
      [
        'flete repartido en el costo',
        { lines: MESAS_Y_ARROZ, freight: 100_600, freightMode: 'prorate' },
        TWO,
        [['inventario', 666_600], ['inventario', 440_000], ['iva', 191_140]],
      ],
      [
        'flete como gasto',
        { lines: MESAS_Y_ARROZ, freight: 100_000, freightMode: 'expense' },
        TWO,
        [
          ['inventario', 606_000],
          ['inventario', 400_000],
          ['flete', 100_000],
          ['iva', 191_140],
        ],
      ],
      [
        'descuento de la orden',
        { lines: [{ qty: 10, price: 1_000, tax: 19 }], discount: 1_000 },
        [{ receive: [4] }, { receive: [6] }],
        [['inventario', 3_600], ['inventario', 5_400], ['iva', 1_710]],
      ],
    ];

    it.each(cases)('%s: la deuda es el total y los asientos no cambian', async (_n, purchase, steps, expected) => {
      const on = await play(purchase, steps, 'on');
      expect(on.debt).toBe(Number(on.po.total_amount));
      expect(entries()).toEqual(expected);

      const off = await play(purchase, steps, 'off');
      expect(off.debt).toBe(Number(off.po.total_amount));
    });

    it.each(['O-48', 'O-49'] as const)(
      'centavos que no dividen exacto (%s): pagar el total cierra la cuenta en $0',
      async (code) => {
        const { po, ...state } = await play(
          {
            lines: [
              { qty: 3, price: 33.33, tax: 19 },
              { qty: 7, price: 14.29, tax: 5 },
            ],
            vat: code,
            discount: 10,
          },
          [{ receive: [1, 2] }, { receive: [1, 2] }, { receive: [1, 3] }],
          'off',
        );
        const total = Number(po.total_amount);
        expect(state.debt).toBe(total);
        await pay(po, total);
        expect(await snapshot(po)).toMatchObject({
          balance: 0,
          status: 'paid',
          order: 'received/paid',
        });
      },
    );
  });

  describe('pagos desde la orden', () => {
    const settled = { debt: TOTAL, balance: 0, status: 'paid', order: 'received/paid' };

    describe.each(['on', 'off'] as Booking[])('contabilidad %s', (booking) => {
      it('pagar todo después de la última parte', async () => {
        expect(
          await play({ lines: MESAS_Y_ARROZ }, [...TWO, { pay: TOTAL }], booking),
        ).toMatchObject(settled);
      });

      it('pagar todo entre una parte y la otra', async () => {
        expect(
          await play({ lines: MESAS_Y_ARROZ }, [TWO[0], { pay: TOTAL }, TWO[1]], booking),
        ).toMatchObject(settled);
      });

      it('pagar todo antes de recibir', async () => {
        expect(
          await play({ lines: MESAS_Y_ARROZ }, [{ pay: TOTAL }, ...TWO], booking),
        ).toMatchObject(settled);
      });

      it('un anticipo antes de recibir queda descontado de la deuda', async () => {
        expect(
          await play({ lines: MESAS_Y_ARROZ }, [{ pay: 200_000 }, ...TWO], booking),
        ).toMatchObject({
          units: 120,
          debt: TOTAL,
          balance: TOTAL - 200_000,
          order: 'received/partial',
        });
      });

      it('un abono mayor que lo recibido deja debiendo solo la diferencia', async () => {
        const { po, ...state } = await play(
          { lines: MESAS_Y_ARROZ },
          [TWO[0], { pay: 700_000 }, TWO[1]],
          booking,
        );
        expect(state).toMatchObject({
          debt: TOTAL,
          balance: TOTAL - 700_000,
          status: 'partial',
          order: 'received/partial',
        });
        await pay(po, TOTAL - 700_000);
        expect(await snapshot(po)).toMatchObject(settled);
      });
    });
  });

  describe('compra con abono y fecha de pago (QUI-1421)', () => {
    const SILLAS: Line[] = [{ qty: 2, price: 60_000 }];
    const ABONO = {
      payment_plan: 'partial' as const,
      down_payment_amount: 50_000,
    };
    const FECHA = '2099-01-20';
    const TODO: Step[] = [{ receive: [2] }];
    const PARTES: Step[] = [{ receive: [1] }, { receive: [1] }];

    /** La cuenta por pagar con sus abonos, tal como se ve en Cartera. */
    async function account(po: Order) {
      const rows = await db.accounts_payable.findMany({
        where: { source_type: 'purchase_order', source_id: po.id },
        // Por monto: los abonos previos se copian sin un orden garantizado.
        include: { ap_payments: { orderBy: { amount: 'asc' } } },
      });
      expect(rows).toHaveLength(1);
      const [ap] = rows;
      return {
        id: ap.id,
        debt: Number(ap.original_amount),
        paid: Number(ap.paid_amount),
        balance: Number(ap.balance),
        status: ap.status,
        payments: ap.ap_payments.map((p) => Number(p.amount)),
        due: ap.due_date.toISOString().slice(0, 10),
      };
    }

    const cash = () =>
      events
        .filter(([name]) =>
          ['purchase_order.payment', 'ap.payment_registered'].includes(name),
        )
        .map(([, e]) => Number(e.amount));

    describe.each(['on', 'off'] as Booking[])('contabilidad %s', (booking) => {
      it.each([
        ['de una vez', TODO],
        ['por partes', PARTES],
      ])('abono al crear, recibida %s: debe solo el saldo', async (_n, steps) => {
        const { po } = await play({ lines: SILLAS, plan: ABONO }, steps, booking);
        expect(await account(po)).toMatchObject({
          debt: 120_000,
          paid: 50_000,
          balance: 70_000,
          status: 'partial',
          payments: [50_000],
        });
        expect(cash()).toEqual([50_000]);
        // Apagada, los avisos no se contabilizan: no hay asientos que revisar.
        if (booking === 'off') return;
        const sum = (kind: string) =>
          entries()
            .filter(([name]) => name === kind)
            .reduce((total, [, amount]) => total + amount, 0);
        expect(sum('inventario')).toBe(120_000);
        expect(sum('anticipo')).toBe(50_000);
      });

      it('varios abonos antes de recibir se descuentan todos', async () => {
        const { po } = await play(
          { lines: SILLAS, plan: ABONO },
          [{ pay: 20_000 }, { pay: 10_000 }, ...TODO],
          booking,
        );
        expect(await account(po)).toMatchObject({
          debt: 120_000,
          paid: 80_000,
          balance: 40_000,
          payments: [10_000, 20_000, 50_000],
        });
        expect(cash()).toEqual([50_000, 20_000, 10_000]);
      });

      it('pagada completa antes de recibir: queda en $0', async () => {
        const { po } = await play(
          { lines: SILLAS, plan: ABONO },
          [{ pay: 70_000 }, ...PARTES],
          booking,
        );
        expect(await account(po)).toMatchObject({
          debt: 120_000,
          paid: 120_000,
          balance: 0,
          status: 'paid',
          payments: [50_000, 70_000],
        });
      });

      it.each(['la compra', 'Cuentas por Pagar'])(
        'pagar el saldo después de recibir, desde %s, cierra las dos',
        async (from) => {
          const { po } = await play({ lines: SILLAS, plan: ABONO }, TODO, booking);
          const { id } = await account(po);
          if (from === 'la compra') await pay(po, 70_000);
          else {
            await asStaff(() =>
              payables.registerPayment(
                id,
                { amount: 70_000, payment_method: 'transfer' } as any,
                userId,
              ),
            );
          }
          expect(await account(po)).toMatchObject({
            debt: 120_000,
            balance: 0,
            status: 'paid',
            payments: [50_000, 70_000],
          });
          expect(await snapshot(po)).toMatchObject({ order: 'received/paid' });
          expect(cash()).toEqual([50_000, 70_000]);
        },
      );
    });

    it('el mismo aviso varias veces a la vez deja una cuenta y un abono', async () => {
      const po = await order({ lines: SILLAS, plan: ABONO });
      await receive(po, [2]);
      const [notice] = received();
      await Promise.all([deliver(notice), deliver(notice), deliver(notice)]);
      await deliver(notice);
      expect(await account(po)).toMatchObject({
        debt: 120_000,
        balance: 70_000,
        payments: [50_000],
      });
    });

    it('un pago que entra junto con el aviso no se pierde ni se repite', async () => {
      const po = await order({ lines: SILLAS, plan: ABONO });
      await receive(po, [2]);
      const [notice] = received();
      await Promise.all([deliver(notice), pay(po, 20_000)]);
      expect(await account(po)).toMatchObject({
        debt: 120_000,
        paid: 70_000,
        balance: 50_000,
        payments: [20_000, 50_000],
      });
    });

    it.each([
      ['a crédito, de una vez', { payment_plan: 'deferred' as const }, TODO],
      ['a crédito, por partes', { payment_plan: 'deferred' as const }, PARTES],
      ['con abono, de una vez', ABONO, TODO],
      ['con abono, por partes', ABONO, PARTES],
    ])('%s: vence el día escogido en la compra', async (_n, plan, steps) => {
      const po = await order({
        lines: SILLAS,
        plan: { ...plan, payment_due_date: FECHA },
      });
      for (const step of steps) {
        await receive(po, (step as { receive: number[] }).receive);
        await deliver(received().pop());
        expect((await account(po)).due).toBe(FECHA);
      }
    });

    it('sin fecha escogida vence a los 30 días, como siempre', async () => {
      const in30Days = () =>
        new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
      const before = in30Days();
      const { po } = await play({ lines: SILLAS, plan: ABONO }, PARTES);
      expect([before, in30Days()]).toContain((await account(po)).due);
    });

    it('una cuenta ya creada conserva su vencimiento al recibir otra parte', async () => {
      const po = await order({
        lines: SILLAS,
        plan: { payment_plan: 'deferred', payment_due_date: FECHA },
      });
      await receive(po, [1]);
      await deliver(received().pop());
      await db.accounts_payable.updateMany({
        where: { source_type: 'purchase_order', source_id: po.id },
        data: { due_date: new Date('2099-03-01') },
      });
      await receive(po, [1]);
      await deliver(received().pop());
      expect(await account(po)).toMatchObject({ debt: 120_000, due: '2099-03-01' });
    });
  });

  describe('plan de pago configurado desde el detalle (QUI-1421)', () => {
    const SILLAS: Line[] = [{ qty: 2, price: 60_000 }];
    const FECHA = '2099-01-20';
    const configure = (po: Order, plan: Record<string, unknown>) =>
      asStaff(() => purchases.configurePaymentPlan(po.id, plan as any, userId));

    /** Recibe `units` y entrega el aviso que crea o sube la cuenta. */
    async function receiveNow(po: Order, units: number) {
      await receive(po, [units]);
      await deliver(received().pop());
    }

    /** La cuenta con sus abonos y las cuotas que Cartera avisa. */
    async function account(po: Order) {
      const rows = await db.accounts_payable.findMany({
        where: { source_type: 'purchase_order', source_id: po.id },
        include: {
          ap_payments: true,
          ap_payment_schedules: { orderBy: { scheduled_date: 'asc' } },
        },
      });
      expect(rows).toHaveLength(1);
      const [ap] = rows;
      return {
        id: ap.id,
        debt: Number(ap.original_amount),
        paid: Number(ap.paid_amount),
        balance: Number(ap.balance),
        status: ap.status,
        payments: ap.ap_payments.map((p) => Number(p.amount)),
        due: ap.due_date.toISOString().slice(0, 10),
        schedules: ap.ap_payment_schedules
          .filter((s) => s.status === 'scheduled')
          .map((s) => [
            s.scheduled_date.toISOString().slice(0, 10),
            Number(s.amount),
          ]),
      };
    }

    const payments = (po: Order) =>
      db.purchase_order_payments.count({ where: { purchase_order_id: po.id } });

    it.each([
      ['menor que lo recibido', 50_000, 10_000, 'partial'],
      ['mayor que lo recibido', 80_000, 0, 'paid'],
    ])('abono %s entre dos recepciones: baja la deuda', async (_n, down, before, status) => {
      const po = await order({ lines: SILLAS });
      await receiveNow(po, 1);
      await configure(po, { payment_plan: 'partial', down_payment_amount: down });
      expect(await account(po)).toMatchObject({
        debt: 60_000,
        paid: down,
        balance: before,
        status,
        payments: [down],
      });
      await receiveNow(po, 1);
      const final = await account(po);
      expect(final).toMatchObject({
        debt: 120_000,
        paid: down,
        balance: 120_000 - down,
        status: 'partial',
        payments: [down],
      });
      // Una sola salida de caja, y Cartera no deja pagar más de lo que falta.
      expect(
        events.filter(([name]) => name === 'purchase_order.payment'),
      ).toHaveLength(1);
      const payAp = (amount: number) =>
        asStaff(() =>
          payables.registerPayment(
            final.id,
            { amount, payment_method: 'transfer' } as any,
            userId,
          ),
        );
      await expect(payAp(120_000)).rejects.toThrow('excede el saldo');
      await payAp(120_000 - down);
      expect(await snapshot(po)).toMatchObject({
        balance: 0,
        status: 'paid',
        order: 'received/paid',
      });
    });

    it.each([
      ['a crédito', { payment_plan: 'deferred' }, []],
      [
        'con abono',
        { payment_plan: 'partial', down_payment_amount: 50_000 },
        [[FECHA, 70_000]],
      ],
    ])('fecha escogida entre dos recepciones, %s', async (_n, plan, schedules) => {
      const po = await order({ lines: SILLAS });
      await receiveNow(po, 1);
      await configure(po, { ...plan, payment_due_date: FECHA });
      expect(await account(po)).toMatchObject({ due: FECHA, schedules });
      await receiveNow(po, 1);
      expect(await account(po)).toMatchObject({ debt: 120_000, due: FECHA, schedules });
    });

    it('cambiar el plan reemplaza las cuotas del anterior y conserva las hechas a mano', async () => {
      const cuotas = (...dates: string[]) => ({
        payment_plan: 'installments',
        payment_installments: dates.map((scheduled_date) => ({
          scheduled_date,
          amount: 120_000 / dates.length,
        })),
      });
      const po = await order({ lines: SILLAS });
      await configure(po, cuotas('2099-02-01', '2099-03-01'));
      await receiveNow(po, 1);
      const { id, due } = await account(po);
      await db.ap_payment_schedules.create({
        data: {
          accounts_payable_id: id,
          scheduled_date: new Date('2099-12-01'),
          amount: 5_000,
        },
      });
      await configure(po, cuotas('2099-04-01', '2099-05-01', '2099-06-01'));
      expect(await account(po)).toMatchObject({
        due,
        schedules: [
          ['2099-04-01', 40_000],
          ['2099-05-01', 40_000],
          ['2099-06-01', 40_000],
          ['2099-12-01', 5_000],
        ],
      });
      // Escoger una fecha y luego quitarla devuelve los 30 días de siempre.
      await configure(po, { payment_plan: 'deferred', payment_due_date: FECHA });
      expect((await account(po)).due).toBe(FECHA);
      await configure(po, { payment_plan: 'immediate' });
      expect(await account(po)).toMatchObject({
        due,
        schedules: [['2099-12-01', 5_000]],
      });
      // El pago posterior marca la cuota del plan vigente.
      await configure(po, cuotas('2099-04-01', '2099-05-01'));
      await pay(po, 60_000);
      expect((await account(po)).schedules).toEqual([
        ['2099-05-01', 60_000],
        ['2099-12-01', 5_000],
      ]);
    });

    it('una cuenta vencida vuelve a estar al día con una fecha futura', async () => {
      const po = await order({ lines: SILLAS });
      await receiveNow(po, 1);
      const { id } = await account(po);
      await db.accounts_payable.update({
        where: { id },
        data: { status: 'overdue', days_overdue: 4, due_date: new Date('2026-01-01') },
      });
      await configure(po, {
        payment_plan: 'partial',
        down_payment_amount: 50_000,
        payment_due_date: FECHA,
      });
      expect(
        await db.accounts_payable.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ status: 'partial', days_overdue: 0 });
    });

    it.each([
      ['sin recibir', 0],
      ['recibida en parte', 1],
    ])('dos abonos configurados a la vez, %s: entra uno solo', async (_n, units) => {
      const po = await order({ lines: SILLAS });
      if (units) await receiveNow(po, units);
      const plan = { payment_plan: 'partial', down_payment_amount: 50_000 };
      const results = await Promise.allSettled([
        configure(po, plan),
        configure(po, plan),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await payments(po)).toBe(1);
      expect(
        events.filter(([name]) => name === 'purchase_order.payment'),
      ).toHaveLength(1);
      await receiveNow(po, 2 - units);
      expect(await account(po)).toMatchObject({ debt: 120_000, balance: 70_000 });
    });

    it('el abono que llega junto con el aviso de la recepción se descuenta una vez', async () => {
      const po = await order({ lines: SILLAS });
      await receive(po, [1]);
      const notice = received().pop();
      await Promise.all([
        deliver(notice),
        configure(po, { payment_plan: 'partial', down_payment_amount: 50_000 }),
      ]);
      expect(await account(po)).toMatchObject({
        debt: 60_000,
        balance: 10_000,
        payments: [50_000],
      });
    });

    it.each([
      ['se escoge', undefined, { payment_plan: 'deferred', payment_due_date: FECHA }],
      [
        'se cambia',
        '2099-01-05',
        {
          payment_plan: 'partial',
          down_payment_amount: 50_000,
          payment_due_date: FECHA,
        },
      ],
    ])('la fecha que %s antes de que nazca la cuenta manda', async (_n, first, plan) => {
      const po = await order({
        lines: SILLAS,
        plan: first
          ? { payment_plan: 'deferred', payment_due_date: first }
          : undefined,
      });
      await receive(po, [1]);
      const notice = received().pop();
      await configure(po, plan);
      await deliver(notice);
      expect((await account(po)).due).toBe(FECHA);
    });

    it('la fecha que se quita antes de que nazca la cuenta deja los 30 días', async () => {
      const in30Days = () =>
        new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
      const po = await order({
        lines: SILLAS,
        plan: { payment_plan: 'deferred', payment_due_date: FECHA },
      });
      await receive(po, [1]);
      const notice = received().pop();
      await configure(po, { payment_plan: 'immediate' });
      const before = in30Days();
      await deliver(notice);
      expect([before, in30Days()]).toContain((await account(po)).due);
    });

    it('cambiar el plan cancela también las cuotas antiguas sin enlace', async () => {
      const cuotas = (...dates: string[]) => ({
        payment_plan: 'installments',
        payment_installments: dates.map((scheduled_date) => ({
          scheduled_date,
          amount: 120_000 / dates.length,
        })),
      });
      const po = await order({ lines: SILLAS });
      // Dos cuotas iguales el mismo día: cada una encuentra la suya.
      await configure(po, cuotas('2099-02-01', '2099-02-01', '2099-03-01'));
      await receiveNow(po, 1);
      const { id } = await account(po);
      // Así quedaron las copiadas antes de QUI-714.
      await db.purchase_order_payment_schedules.updateMany({
        where: { purchase_order_id: po.id },
        data: { ap_payment_schedule_id: null },
      });
      await db.ap_payment_schedules.create({
        data: {
          accounts_payable_id: id,
          scheduled_date: new Date('2099-12-01'),
          amount: 40_000,
        },
      });
      await configure(po, cuotas('2099-04-01', '2099-05-01'));
      expect((await account(po)).schedules).toEqual([
        ['2099-04-01', 60_000],
        ['2099-05-01', 60_000],
        ['2099-12-01', 40_000],
      ]);
    });

    describe('cuenta castigada', () => {
      const castigar = (id: number) =>
        asStaff(() => payables.writeOff(id, userId));
      const castigos = () =>
        events
          .filter(([name]) => name === 'ap.written_off')
          .map(([, e]) => Number(e.amount));

      /** Empieza `action` con el castigo a medio guardar y la deja esperando. */
      async function duringWriteOff<T>(id: number, action: () => Promise<T>) {
        let running!: Promise<PromiseSettledResult<T>[]>;
        await db.$transaction(
          async (tx) => {
            await tx.accounts_payable.update({
              where: { id },
              data: { status: 'written_off' },
            });
            running = Promise.allSettled([action()]);
            const waiting = async () => {
              const [row] = await db.$queryRaw<Array<{ n: number }>>`
                SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`;
              return row.n > 0;
            };
            const limit = Date.now() + 10_000;
            while (!(await waiting())) {
              if (Date.now() > limit) throw new Error('la acción no esperó al castigo');
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          },
          { timeout: 20_000 },
        );
        return (await running)[0];
      }

      it.each([
        [
          'el abono del plan',
          (po: Order) =>
            configure(po, { payment_plan: 'partial', down_payment_amount: 50_000 }),
        ],
        ['un pago desde la compra', (po: Order) => pay(po, 50_000)],
      ])('%s que esperaba al castigo se rechaza y no la reabre', async (_n, action) => {
        const po = await order({ lines: SILLAS });
        await receiveNow(po, 1);
        const { id } = await account(po);
        const result = await duringWriteOff<unknown>(id, () => action(po));
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { message: expect.stringContaining('ya fue castigada') },
        });
        expect(await account(po)).toMatchObject({
          status: 'written_off',
          paid: 0,
          balance: 60_000,
          payments: [],
        });
        expect(await payments(po)).toBe(0);
        expect(
          events.filter(([name]) => name === 'purchase_order.payment'),
        ).toHaveLength(0);
      });

      it('una fecha o una recepción que esperaban al castigo no la reabren', async () => {
        const po = await order({ lines: SILLAS });
        await receiveNow(po, 1);
        const { id } = await account(po);
        await db.accounts_payable.update({
          where: { id },
          data: { status: 'overdue', days_overdue: 4 },
        });
        const dated = await duringWriteOff<unknown>(id, () =>
          configure(po, { payment_plan: 'deferred', payment_due_date: FECHA }),
        );
        expect(dated.status).toBe('fulfilled');
        expect(await account(po)).toMatchObject({ status: 'written_off', due: FECHA });

        await db.accounts_payable.update({ where: { id }, data: { status: 'open' } });
        await receive(po, [1]);
        const notice = received().pop();
        await duringWriteOff(id, () => deliver(notice));
        const accounts = await db.accounts_payable.findMany({
          where: { source_type: 'purchase_order', source_id: po.id },
          orderBy: { id: 'asc' },
        });
        expect(
          accounts.map((a) => [a.status, Number(a.original_amount), Number(a.balance)]),
        ).toEqual([
          ['written_off', 60_000, 60_000],
          ['open', 60_000, 60_000],
        ]);
      });

      /** Primera parte castigada y la segunda recibida: [castigada, nueva]. */
      async function secondPartAfterWriteOff(paidBefore = 0) {
        const po = await order({ lines: SILLAS });
        await receiveNow(po, 1);
        if (paidBefore) await pay(po, paidBefore);
        await castigar((await account(po)).id);
        await receiveNow(po, 1);
        const accounts = () =>
          db.accounts_payable.findMany({
            where: { source_type: 'purchase_order', source_id: po.id },
            orderBy: { id: 'asc' },
          });
        const state = async () =>
          (await accounts()).map((a) => [
            a.status,
            Number(a.original_amount),
            Number(a.paid_amount),
            Number(a.balance),
          ]);
        return { po, accounts, state };
      }

      it.each(['la compra', 'Cuentas por Pagar'])(
        'lo que llega después del castigo se debe aparte y se paga desde %s',
        async (from) => {
          const { po, accounts, state } = await secondPartAfterWriteOff();
          expect(await state()).toEqual([
            ['written_off', 60_000, 0, 60_000],
            ['open', 60_000, 0, 60_000],
          ]);
          if (from === 'la compra') await pay(po, 60_000);
          else {
            const [, fresh] = await accounts();
            await asStaff(() =>
              payables.registerPayment(
                fresh.id,
                { amount: 60_000, payment_method: 'transfer' } as any,
                userId,
              ),
            );
          }
          expect(await state()).toEqual([
            ['written_off', 60_000, 0, 60_000],
            ['paid', 60_000, 60_000, 0],
          ]);
          expect(await payments(po)).toBe(1);
        },
      );

      it('desde la compra no se puede pagar lo castigado', async () => {
        const { po, state } = await secondPartAfterWriteOff(20_000);
        // El pago anterior es de la cuenta castigada: la nueva no tiene abonos.
        expect(await state()).toEqual([
          ['written_off', 60_000, 20_000, 40_000],
          ['open', 60_000, 0, 60_000],
        ]);
        const detail = await asStaff(() => purchases.findOne(po.id));
        expect(detail.written_off_amount).toBe(40_000);
        await expect(pay(po, 60_001)).rejects.toThrow(
          'lo máximo que puedes pagar es $60.000.',
        );
        expect(await payments(po)).toBe(1);
        await pay(po, 60_000);
        expect(await state()).toEqual([
          ['written_off', 60_000, 20_000, 40_000],
          ['paid', 60_000, 60_000, 0],
        ]);
      });

      it('avisa que no se puede pagar hasta recibir lo que falta', async () => {
        const po = await order({ lines: SILLAS });
        const blocked = async () =>
          (await asStaff(() => purchases.findOne(po.id))).payable_written_off;
        await receiveNow(po, 1);
        expect(await blocked()).toBe(false);
        await castigar((await account(po)).id);
        expect(await blocked()).toBe(true);
        await receiveNow(po, 1);
        expect(await blocked()).toBe(false);
      });

      it('las cuotas que no cubrió el castigo pasan a la cuenta nueva', async () => {
        const po = await order({ lines: SILLAS });
        await configure(po, {
          payment_plan: 'installments',
          payment_installments: ['2099-02-01', '2099-03-01', '2099-04-01'].map(
            (scheduled_date) => ({ scheduled_date, amount: 40_000 }),
          ),
        });
        await receiveNow(po, 1);
        const written_off = await account(po);
        await castigar(written_off.id);
        await receiveNow(po, 1);

        const fresh = await db.accounts_payable.findFirstOrThrow({
          where: {
            source_type: 'purchase_order',
            source_id: po.id,
            status: { not: 'written_off' },
          },
        });
        const owed = async () =>
          (await pendingInstallments(db as any, { id: fresh.id })).map((s) => [
            s.scheduled_date.toISOString().slice(0, 10),
            s.pending_amount,
          ]);
        const plan = async () =>
          (
            await db.purchase_order_payment_schedules.findMany({
              where: { purchase_order_id: po.id },
              orderBy: { scheduled_date: 'asc' },
            })
          ).map((s) => s.status);
        // Los $60.000 castigados cubren la primera cuota y parte de la segunda.
        expect(await plan()).toEqual(['written_off', 'materialized', 'materialized']);
        expect(await owed()).toEqual([
          ['2099-03-01', 40_000],
          ['2099-04-01', 20_000],
        ]);
        expect(
          await db.ap_payment_schedules.count({
            where: { accounts_payable_id: written_off.id, status: 'scheduled' },
          }),
        ).toBe(0);

        await pay(po, 40_000);
        expect(await plan()).toEqual(['written_off', 'paid', 'materialized']);
        expect(await owed()).toEqual([['2099-04-01', 20_000]]);
      });

      it('el aviso repetido de lo que llegó después del castigo no suma otra vez', async () => {
        const { state } = await secondPartAfterWriteOff();
        for (const notice of received()) await deliver(notice);
        expect(await state()).toEqual([
          ['written_off', 60_000, 0, 60_000],
          ['open', 60_000, 0, 60_000],
        ]);
      });

      const TRES: Line[] = [{ qty: 3, price: 60_000 }];
      const cuentas = async (po: Order) =>
        (
          await db.accounts_payable.findMany({
            where: { source_type: 'purchase_order', source_id: po.id },
            orderBy: { id: 'asc' },
          })
        ).map((a) => ({
          id: a.id,
          state: [a.status, Number(a.original_amount), Number(a.paid_amount), Number(a.balance)],
        }));
      const estados = async (po: Order) => (await cuentas(po)).map((c) => c.state);
      /** Compra de $180.000 con la primera parte recibida y castigada. */
      async function firstOfThreeWrittenOff() {
        const po = await order({ lines: TRES });
        await receiveNow(po, 1);
        await castigar((await account(po)).id);
        return po;
      }

      it.each([
        ['en orden', false],
        ['al revés', true],
      ])('dos recepciones a la vez tras el castigo, avisos %s: una sola cuenta nueva', async (_n, reversed) => {
        const po = await firstOfThreeWrittenOff();
        await receive(po, [1]);
        await receive(po, [1]);
        const notices = received().slice(-2);
        if (reversed) notices.reverse();
        // Cada aviso llega además repetido.
        await Promise.all([...notices, ...notices].map((n) => deliver(n)));
        expect(await estados(po)).toEqual([
          ['written_off', 60_000, 0, 60_000],
          ['open', 120_000, 0, 120_000],
        ]);
        expect(
          await db.ap_reception_links.count({
            where: { accounts_payable: { source_type: 'purchase_order', source_id: po.id } },
          }),
        ).toBe(3);
      });

      it('segundo castigo y tercera recepción: tres cuentas y solo se paga la última', async () => {
        const po = await firstOfThreeWrittenOff();
        await receiveNow(po, 1);
        await castigar((await cuentas(po))[1].id);
        await receiveNow(po, 1);
        expect(await estados(po)).toEqual([
          ['written_off', 60_000, 0, 60_000],
          ['written_off', 60_000, 0, 60_000],
          ['open', 60_000, 0, 60_000],
        ]);
        await expect(pay(po, 60_001)).rejects.toThrow('ya fue castigada');
        await pay(po, 20_000);
        const [first, , last] = await cuentas(po);
        const payFrom = (id: number, amount: number) =>
          asStaff(() =>
            payables.registerPayment(
              id,
              { amount, payment_method: 'transfer' } as any,
              userId,
            ),
          );
        await expect(payFrom(first.id, 10_000)).rejects.toThrow('written_off');
        await payFrom(last.id, 40_000);
        for (const notice of received()) await deliver(notice);
        expect(await estados(po)).toEqual([
          ['written_off', 60_000, 0, 60_000],
          ['written_off', 60_000, 0, 60_000],
          ['paid', 60_000, 60_000, 0],
        ]);
        expect(await payments(po)).toBe(2);
        expect(castigos()).toEqual([60_000, 60_000]);
      });

      it('si otra cuenta activa se guarda a la vez, la recepción reintenta y suma en ella', async () => {
        const po = await firstOfThreeWrittenOff();
        await receive(po, [1]);
        const notice = received().pop();
        let delivery!: Promise<void>;
        await db.$transaction(
          async (tx) => {
            await tx.accounts_payable.create({
              data: {
                organization_id: organizationId,
                store_id: storeId,
                supplier_id: supplierId,
                source_type: 'purchase_order',
                source_id: po.id,
                original_amount: 10_000,
                balance: 10_000,
                issue_date: new Date(),
                due_date: new Date(FECHA),
              },
            });
            delivery = deliver(notice);
            const limit = Date.now() + 4_000;
            for (;;) {
              const [row] = await db.$queryRaw<Array<{ n: number }>>`
                SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`;
              if (row.n > 0) break;
              if (Date.now() > limit) throw new Error('la recepción no esperó');
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          },
          { timeout: 20_000 },
        );
        await delivery;
        expect(await estados(po)).toEqual([
          ['written_off', 60_000, 0, 60_000],
          ['open', 70_000, 0, 70_000],
        ]);
      });

      it('dos cuentas activas de la misma compra siguen prohibidas', async () => {
        const { po, accounts } = await secondPartAfterWriteOff();
        const [old] = await accounts();
        await expect(
          asStaff(() =>
            payables.createFromEvent({
              supplier_id: supplierId,
              source_type: 'purchase_order',
              source_id: po.id,
              original_amount: 1_000,
              organization_id: organizationId,
              store_id: storeId,
            }),
          ),
        ).rejects.toMatchObject({ code: 'P2002' });
        await expect(
          db.accounts_payable.update({ where: { id: old.id }, data: { status: 'open' } }),
        ).rejects.toMatchObject({ code: 'P2002' });
        expect(await estados(po)).toEqual([
          ['written_off', 60_000, 0, 60_000],
          ['open', 60_000, 0, 60_000],
        ]);
      });

      describe('estado y próximo pago de la compra', () => {
        /** Como la muestran la lista de compras y la ficha del proveedor. */
        async function shown(po: Order) {
          const [list, supplier] = await asStaff(() =>
            Promise.all([
              purchases.findAll({ search: po.order_number, limit: 100 } as any),
              suppliers.getSupplierPurchaseOrders(supplierId, 1, 1_000),
            ]),
          );
          return [(list as any).data, supplier.data].map((rows: any[]) => {
            const row = rows.find((r) => r.id === po.id);
            return [row.payment_status, row.next_payment_date];
          });
        }
        const both = (status: string, next: string | null) => [
          [status, next],
          [status, next],
        ];

        it.each(['la compra', 'Cuentas por Pagar'])(
          'con una parte castigada y lo demás pagado desde %s queda pagada',
          async (from) => {
            const po = await order({
              lines: SILLAS,
              plan: { payment_plan: 'deferred', payment_due_date: FECHA },
            });
            await receiveNow(po, 1);
            await castigar((await account(po)).id);
            await receiveNow(po, 1);
            const payPart = async (amount: number) => {
              if (from === 'la compra') return pay(po, amount);
              const [, fresh] = await cuentas(po);
              return asStaff(() =>
                payables.registerPayment(
                  fresh.id,
                  { amount, payment_method: 'transfer' } as any,
                  userId,
                ),
              );
            };
            expect(await shown(po)).toEqual(both('unpaid', FECHA));
            await payPart(20_000);
            expect(await shown(po)).toEqual(both('partial', FECHA));
            await payPart(40_000);
            expect(await shown(po)).toEqual(both('paid', null));
          },
        );

        it('castigar lo que faltaba de una compra con pagos la deja pagada', async () => {
          const po = await order({
            lines: SILLAS,
            plan: { payment_plan: 'deferred', payment_due_date: FECHA },
          });
          await receiveNow(po, 2);
          await pay(po, 50_000);
          expect(await shown(po)).toEqual(both('partial', FECHA));
          await castigar((await account(po)).id);
          expect(await shown(po)).toEqual(both('paid', null));
        });

        it('castigada completa y sin pagos: sigue sin pagar y sin próximo pago', async () => {
          const po = await order({
            lines: SILLAS,
            plan: { payment_plan: 'deferred', payment_due_date: FECHA },
          });
          await receiveNow(po, 2);
          await castigar((await account(po)).id);
          expect(await shown(po)).toEqual(both('unpaid', null));
        });
      });

      it('abono y castigo a la vez: se castiga justo lo que quedó debiendo', async () => {
        const po = await order({ lines: SILLAS });
        await receiveNow(po, 1);
        const { id } = await account(po);
        const [abono] = await Promise.allSettled([
          configure(po, { payment_plan: 'partial', down_payment_amount: 50_000 }),
          castigar(id),
        ]);
        const paid = abono.status === 'fulfilled' ? 50_000 : 0;
        expect(await account(po)).toMatchObject({
          status: 'written_off',
          paid,
          balance: 60_000 - paid,
        });
        expect(castigos()).toEqual([60_000 - paid]);
      });
    });
  });

  describe('documento soporte de la compra: una sola deuda (QUI-1421)', () => {
    const SILLAS: Line[] = [{ qty: 2, price: 60_000 }];
    const ABONO = { payment_plan: 'partial' as const, down_payment_amount: 50_000 };
    const none = {} as never;
    const flow = new InvoiceFlowService(
      prisma, none, emitter, none, none, none, none, none, none, none, none, none,
    );

    async function document(data: Record<string, unknown>) {
      sequence += 1;
      const row = await db.invoices.create({
        data: {
          organization_id: organizationId,
          store_id: storeId,
          accounting_entity_id: entityId,
          supplier_id: supplierId,
          invoice_number: `DS-${run}-${sequence}`,
          invoice_type: 'support_document',
          status: 'accepted',
          issue_date: new Date('2026-12-30'),
          ...data,
        } as any,
      });
      await db.accounting_entry_failures.create({
        data: {
          organization_id: organizationId,
          store_id: storeId,
          handler_key: SUPPORT_SETTLEMENT_KEY,
          source_type: SUPPORT_SETTLEMENT_KEY,
          source_id: row.id,
          event_payload: { batches: [] },
          error_message: 'pendiente',
        },
      });
      return row.id;
    }
    /** La DIAN aceptó el documento: aplica sus efectos. */
    const settle = (id: number) => asStaff(() => flow.completeSupportSettlement(id));
    const support = async (po: Order, withheld = 0) => {
      const id = await document({
        purchase_order_id: po.id,
        subtotal_amount: 120_000,
        total_amount: 120_000,
        withholding_amount: withheld,
      });
      await settle(id);
      return id;
    };
    const note = async (related_invoice_id: number, total: number, withheld = 0) => {
      const id = await document({
        invoice_type: 'support_adjustment_note',
        related_invoice_id,
        subtotal_amount: total,
        total_amount: total,
        withholding_amount: withheld,
      });
      await settle(id);
      return id;
    };
    const receiveNow = async (po: Order, units: number) => {
      await receive(po, [units]);
      await deliver(received().pop());
    };
    /** Lo que muestra Cuentas por Pagar: toda la deuda con este documento y compra. */
    async function debts(po: Order, ...documents: number[]) {
      const rows = await db.accounts_payable.findMany({
        where: {
          OR: [
            { source_type: 'purchase_order', source_id: po.id },
            { source_type: 'support_document', source_id: { in: documents } },
          ],
        },
        orderBy: { id: 'asc' },
      });
      return rows.map((ap) => [ap.source_type, Number(ap.balance), ap.status]);
    }
    const one = (balance: number, status = 'partial') => [
      ['purchase_order', balance, status],
    ];

    it.each([
      ['con abono', ABONO, 70_000, 'partial'],
      ['sin abono', undefined, 120_000, 'open'],
    ])('%s: antes o después de recibir, de una vez o por partes', async (_n, plan, owed, status) => {
      for (const parts of [[2], [1, 1]]) {
        for (let at = 0; at <= parts.length; at += 1) {
          const po = await order({ lines: SILLAS, plan });
          let id = 0;
          for (let i = 0; i <= parts.length; i += 1) {
            if (i === at) id = await support(po);
            if (i < parts.length) await receiveNow(po, parts[i]);
          }
          expect(await debts(po, id)).toEqual(one(owed, status));
        }
      }
    });

    it('la retención baja la deuda una sola vez, sin mover caja, en cualquier orden', async () => {
      for (const at of [0, 1, 2]) {
        const po = await order({ lines: SILLAS, plan: ABONO });
        let id = 0;
        for (let i = 0; i <= 2; i += 1) {
          if (i === at) id = await support(po, 3_000);
          if (i < 2) await receiveNow(po, 1);
        }
        await settle(id);
        expect(await debts(po, id)).toEqual(one(67_000));
        // Solo el abono salió de caja.
        const cash = events.filter(([name]) => name === 'purchase_order.payment');
        expect(cash.map(([, e]) => Number(e.amount))).toEqual([50_000]);
        const accepted = events.filter(([name]) => name === 'support_document.accepted');
        expect(accepted).toHaveLength(1);
        expect(accepted[0][1]).toMatchObject({
          purchase_order_id: po.id,
          withholding_amount: 3_000,
        });
        await pay(po, 67_000);
        expect(await snapshot(po)).toMatchObject({
          balance: 0,
          status: 'paid',
          order: 'received/paid',
        });
      }
    });

    it('dos aceptaciones y un pago a la vez: ni se pierde ni se repite nada', async () => {
      const po = await order({ lines: SILLAS, plan: ABONO });
      await receiveNow(po, 2);
      const id = await document({
        purchase_order_id: po.id,
        subtotal_amount: 120_000,
        total_amount: 120_000,
        withholding_amount: 3_000,
      });
      await Promise.all([settle(id), settle(id), pay(po, 10_000)]);
      expect(await debts(po, id)).toEqual(one(57_000));
    });

    it('la nota de ajuste baja la cuenta de la compra, antes o después de recibir', async () => {
      for (const before of [true, false]) {
        const po = await order({ lines: SILLAS, plan: ABONO });
        if (!before) await receiveNow(po, 2);
        const id = await support(po, 3_000);
        // Devuelve $20.000 y deja sin efecto $500 de retención.
        await note(id, 20_000, 500);
        if (before) await receiveNow(po, 2);
        expect(await debts(po, id)).toEqual(one(47_500));
        // La nota conserva su asiento: su aviso no lleva la compra; el del documento, sí.
        const notified = events.filter(([name]) => name === 'support_document.accepted');
        expect(notified.map(([, e]) => e.purchase_order_id)).toEqual([po.id, undefined]);
      }
    });

    it('la nota de una compra ya pagada no deja saldo negativo: queda a favor', async () => {
      const po = await order({ lines: SILLAS });
      await receiveNow(po, 2);
      await pay(po, 120_000);
      const id = await support(po);
      await note(id, 20_000);
      expect(await debts(po, id)).toEqual(one(0, 'paid'));
      const [ap] = await db.accounts_payable.findMany({
        where: { source_type: 'purchase_order', source_id: po.id },
      });
      expect(Number(ap.paid_amount)).toBe(120_000);
      expect(ap.notes).toContain('saldo a favor 20000.00');
    });

    it('cuenta castigada: la retención baja lo castigado y no crea otra', async () => {
      const po = await order({ lines: SILLAS });
      await receiveNow(po, 2);
      const [ap] = await db.accounts_payable.findMany({
        where: { source_type: 'purchase_order', source_id: po.id },
      });
      await asStaff(() => payables.writeOff(ap.id, userId));
      const id = await support(po, 3_000);
      expect(await debts(po, id)).toEqual(one(117_000, 'written_off'));
      expect(events.pop()![1]).toMatchObject({ written_off_amount: 3_000 });
    });

    it('la retención paga primero la cuota más antigua', async () => {
      const po = await order({
        lines: SILLAS,
        plan: {
          payment_plan: 'installments',
          payment_installments: [
            { scheduled_date: '2099-02-01', amount: 60_000 },
            { scheduled_date: '2099-03-01', amount: 60_000 },
          ],
        },
      });
      await receiveNow(po, 2);
      await support(po, 3_000);
      const schedules = await db.ap_payment_schedules.findMany({
        where: { purchase_order_schedule: { purchase_order_id: po.id } },
        orderBy: { scheduled_date: 'asc' },
      });
      expect(schedules.map((s) => Number(s.paid_amount))).toEqual([3_000, 0]);
    });

    it('documento sin compra, o anterior con su propia cuenta: igual que antes', async () => {
      const alone = await document({
        subtotal_amount: 120_000,
        total_amount: 120_000,
        withholding_amount: 3_000,
      });
      await settle(alone);
      const own = () =>
        db.accounts_payable.findFirstOrThrow({
          where: { source_type: 'support_document', source_id: alone },
        });
      expect(Number((await own()).balance)).toBe(117_000);

      // Así quedaron guardados los de antes: ligados a su compra y con cuenta propia.
      const po = await order({ lines: SILLAS });
      await receiveNow(po, 2);
      await db.invoices.update({
        where: { id: alone },
        data: { purchase_order_id: po.id },
      });
      await note(alone, 20_000);
      expect(await debts(po, alone)).toEqual([
        ['support_document', 97_000, 'open'],
        ['purchase_order', 120_000, 'open'],
      ]);
    });
  });

  describe('índices reales de la base (QUI-1421)', () => {
    it('la migración permite otra cuenta tras un castigo y sigue prohibiendo dos activas', async () => {
      await withClient(async (client) => {
        await client.query('BEGIN');
        // Tapa la tabla real: las dos migraciones corren tal cual sobre esta copia.
        await client.query(
          'CREATE TEMP TABLE accounts_payable (LIKE public.accounts_payable INCLUDING DEFAULTS)',
        );
        const insert = (status: string, source_type = 'purchase_order') =>
          client.query(
            `INSERT INTO accounts_payable
               (organization_id, supplier_id, source_type, source_id, original_amount, balance, issue_date, due_date, status)
             VALUES (1, 1, $2, 7, 100, 100, now(), now(), $1)`,
            [status, source_type],
          );
        /** Intenta y devuelve el índice que lo impidió, o `null`. */
        const blockedBy = async (action: () => Promise<unknown>) => {
          await client.query('SAVEPOINT intento');
          try {
            await action();
            await client.query('RELEASE SAVEPOINT intento');
            return null;
          } catch (error: any) {
            await client.query('ROLLBACK TO SAVEPOINT intento');
            return error.constraint;
          }
        };
        const rows = async () =>
          (
            await client.query('SELECT status FROM accounts_payable ORDER BY id')
          ).rows.map((r) => r.status);

        await client.query(ONE_PER_PURCHASE);
        await insert('written_off');
        expect(await blockedBy(() => insert('open'))).toBe(
          'accounts_payable_po_source_unique',
        );

        await client.query(ONE_ACTIVE_PER_PURCHASE);
        expect(await rows()).toEqual(['written_off']);
        expect(await blockedBy(() => insert('open'))).toBeNull();
        for (const status of ['open', 'partial', 'overdue', 'paid']) {
          expect(await blockedBy(() => insert(status))).toBe(
            'accounts_payable_po_active_source_unique',
          );
        }
        expect(await blockedBy(() => insert('written_off'))).toBeNull();
        // Otros documentos con el mismo número no chocan.
        expect(await blockedBy(() => insert('open', 'expense'))).toBeNull();
        // Reabrir una castigada con otra activa: falla y sigue castigada.
        expect(
          await blockedBy(() =>
            client.query(
              `UPDATE accounts_payable SET status = 'open' WHERE status = 'written_off'`,
            ),
          ),
        ).toBe('accounts_payable_po_active_source_unique');
        expect(await rows()).toEqual(['written_off', 'open', 'written_off', 'open']);
        await client.query('ROLLBACK');
      });
    });

    it('correr la migración otra vez no cambia nada', async () => {
      await withClient(async (client) => {
        await client.query(ONE_ACTIVE_PER_PURCHASE);
        const { rows } = await client.query(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname = 'public' AND indexname LIKE 'accounts_payable_po_%'`,
        );
        expect(rows).toEqual([
          { indexname: 'accounts_payable_po_active_source_unique' },
        ]);
      });
    });
  });

  // Con una cuenta por recepción anterior no puede haber: la base solo admite
  // una sin castigar por compra.
  describe('órdenes empezadas antes de enlazar cada recepción con su cuenta', () => {
    it('cerrar la orden completa la deuda sin sumarla otra vez', async () => {
      const po = await order({ lines: MESAS_Y_ARROZ });
      for (const step of TWO) await receive(po, (step as { receive: number[] }).receive);
      const notices = received();
      const last = notices.pop();
      for (const e of notices) {
        await asStaff(() =>
          payables.createFromEvent({
            supplier_id: supplierId,
            source_type: 'purchase_order',
            source_id: po.id,
            original_amount: e.total_amount,
            organization_id: organizationId,
            store_id: storeId,
          }),
        );
      }
      await deliver(last);
      const { _sum } = await db.accounts_payable.aggregate({
        where: { source_type: 'purchase_order', source_id: po.id },
        _sum: { original_amount: true, balance: true },
      });
      expect(Number(_sum.original_amount)).toBe(TOTAL);
      expect(Number(_sum.balance)).toBe(TOTAL);
    });
  });

  /**
   * QUI-1453 — como dueño, elijo cuándo vence una compra a cuotas y Cuentas por
   * Pagar me muestra esa fecha. Ningún saldo cambia.
   */
  describe('cuándo vence una compra a cuotas (QUI-1453)', () => {
    const CUOTAS = ['2099-01-15', '2099-02-15', '2099-03-15'];
    const A_CUOTAS: Purchase = {
      lines: [{ qty: 3, price: 300_000 }],
      plan: {
        payment_plan: 'installments',
        payment_installments: CUOTAS.map((scheduled_date) => ({
          scheduled_date,
          amount: 300_000,
        })),
      },
    };
    const rules = new PurchaseDueRuleService(
      prisma,
      payables,
      { logUpdate: async () => undefined, logCustom: async () => undefined } as any,
      { emit: () => true } as any,
    );
    const save = (dto: any) => asStaff(() => rules.saveStoreRule(dto));
    const debt = async (po: Order) => {
      const ap = await db.accounts_payable.findFirstOrThrow({
        where: { source_type: 'purchase_order', source_id: po.id },
      });
      return {
        id: ap.id,
        due: ap.due_date.toISOString().slice(0, 10),
        in30: new Date(ap.issue_date.getTime() + 30 * 86_400_000).toISOString().slice(0, 10),
        balance: Number(ap.balance),
        status: ap.status,
      };
    };

    afterEach(async () => {
      await db.store_settings.updateMany({
        where: { store_id: storeId },
        data: { settings: {} },
      });
    });

    it('quien no cambia nada sigue con 30 días, también al pagar', async () => {
      const { po } = await play(A_CUOTAS, [{ receive: [3] }]);
      const before = await debt(po);
      expect(before.due).toBe(before.in30);
      await pay(po, 300_000);
      expect(await debt(po)).toMatchObject({ due: before.in30, balance: 600_000 });
    });

    it.each(['la compra', 'Cuentas por Pagar'])(
      '«próxima cuota»: vence la primera; pagada desde %s, pasa a la segunda',
      async (from) => {
        await save({ rule: 'next_installment', apply_to_open: false });
        const { po } = await play(A_CUOTAS, [{ receive: [3] }]);
        const { id, ...first } = await debt(po);
        expect(first).toMatchObject({ due: CUOTAS[0], balance: 900_000, status: 'open' });
        const payment = (amount: number) =>
          from === 'la compra'
            ? pay(po, amount)
            : asStaff(() =>
                payables.registerPayment(
                  id,
                  { amount, payment_method: 'transfer' } as any,
                  userId,
                ),
              );

        // Un pago parcial la deja pendiente por lo que falta.
        await payment(100_000);
        expect(await debt(po)).toMatchObject({ due: CUOTAS[0], balance: 800_000 });
        const [pending] = await pendingInstallments(db as any, { id });
        expect(pending.pending_amount).toBe(200_000);

        await payment(200_000);
        expect(await debt(po)).toMatchObject({ due: CUOTAS[1], balance: 600_000 });
      },
    );

    it('«última cuota» y «a los días»: también con la mercancía por partes', async () => {
      await save({ rule: 'last_installment', apply_to_open: false });
      const last = await play(A_CUOTAS, [{ receive: [1] }, { receive: [2] }]);
      expect(await debt(last.po)).toMatchObject({ due: CUOTAS[2], balance: 900_000 });

      // Mientras solo se debe lo de la primera cuota, vence con ella.
      const partial = await play(A_CUOTAS, [{ receive: [1] }]);
      expect(await debt(partial.po)).toMatchObject({ due: CUOTAS[0], balance: 300_000 });

      await save({ rule: 'days', days: 45, apply_to_open: false });
      const { po } = await play(A_CUOTAS, [{ receive: [3] }]);
      const { due, in30 } = await debt(po);
      expect((Date.parse(due) - Date.parse(in30)) / 86_400_000).toBe(15);
    });

    it('solo compras nuevas, o también las abiertas; las pagadas no cambian', async () => {
      const open = await play(A_CUOTAS, [{ receive: [3] }]);
      const paid = await play(A_CUOTAS, [{ receive: [3] }, { pay: 900_000 }]);
      const openBefore = await debt(open.po);
      const paidBefore = await debt(paid.po);

      await save({ rule: 'next_installment', apply_to_open: false });
      expect(await debt(open.po)).toEqual(openBefore);

      await save({ rule: 'next_installment', apply_to_open: true });
      expect(await debt(open.po)).toEqual({ ...openBefore, due: CUOTAS[0] });
      expect(await debt(paid.po)).toEqual(paidBefore);

      // Repetirlo no mueve nada.
      const again = await save({ rule: 'next_installment', apply_to_open: true });
      expect(again.updated_payables).toBe(0);
    });

    it('la regla de una sola compra y la fecha escogida a mano no las pisa la tienda', async () => {
      const own = await play(A_CUOTAS, [{ receive: [3] }]);
      await asStaff(() => rules.setPurchaseRule(own.po.id, { rule: 'last_installment' }));
      const dated = await play(
        {
          ...A_CUOTAS,
          plan: { payment_plan: 'deferred', payment_due_date: '2099-06-01' },
        },
        [{ receive: [3] }],
      );
      const cash = await play({ lines: A_CUOTAS.lines }, [{ receive: [3] }]);
      const cashBefore = await debt(cash.po);

      await save({ rule: 'next_installment', apply_to_open: true });
      expect((await debt(own.po)).due).toBe(CUOTAS[2]);
      expect((await debt(dated.po)).due).toBe('2099-06-01');
      expect(await debt(cash.po)).toEqual(cashBefore);

      await asStaff(() => rules.setPurchaseRule(own.po.id, { rule: 'store' }));
      expect(await debt(own.po)).toMatchObject({ due: CUOTAS[0], balance: 900_000 });
    });

    it('cancelar la próxima cuota en Cartera pasa el vencimiento a la siguiente', async () => {
      await save({ rule: 'next_installment', apply_to_open: false });
      const { po } = await play(A_CUOTAS, [{ receive: [3] }]);
      const { id } = await debt(po);
      const [first] = await pendingInstallments(db as any, { id });
      await asStaff(() => new ApSchedulingService(prisma).cancelSchedule(first.id));
      expect(await debt(po)).toMatchObject({ due: CUOTAS[1], balance: 900_000 });
    });

    it('otra tienda no puede cambiar la regla de esta compra', async () => {
      const po = await order(A_CUOTAS);
      await expect(
        RequestContextService.runIsolated(
          {
            store_id: storeId + 1_000_000,
            organization_id: organizationId,
            user_id: userId,
            is_super_admin: false,
            is_owner: true,
            permissions: [],
          } as never,
          () => rules.setPurchaseRule(po.id, { rule: 'last_installment' }),
        ),
      ).rejects.toMatchObject({ errorCode: 'PO_FIND_001' });
    });
  });

  describe('avisos y clics repetidos', () => {
    it('el aviso de la primera parte llega después del de la última: no suma otra vez', async () => {
      const po = await order({ lines: MESAS_Y_ARROZ });
      await receive(po, [12, 100]);
      await receive(po, [8, 0]);
      const [first, last] = received();
      await deliver(last);
      await deliver(first);
      expect(await payable(po)).toMatchObject({ debt: TOTAL, balance: TOTAL });
    });

    it('el mismo aviso repetido no suma otra vez', async () => {
      const po = await order({ lines: MESAS_Y_ARROZ });
      await receive(po, [12, 100]);
      await receive(po, [8, 0]);
      for (const e of [...received(), ...received()]) await deliver(e);
      expect(await payable(po)).toMatchObject({ debt: TOTAL, balance: TOTAL });
    });

    it('doble clic en «Recibir todo»: entra una vez y la segunda se rechaza', async () => {
      const po = await order({ lines: MESAS_Y_ARROZ });
      const clicks = await Promise.allSettled([
        receive(po, [20, 100]),
        receive(po, [20, 100]),
      ]);
      expect(clicks.map((c) => c.status).sort()).toEqual(['fulfilled', 'rejected']);
      for (const e of received()) await deliver(e);
      expect(await snapshot(po)).toMatchObject({ units: 120, debt: TOTAL });
    });

    it('dos personas reciben a la vez lo que faltaba: una de las dos cierra la orden', async () => {
      const po = await order({ lines: MESAS_Y_ARROZ });
      await Promise.all([receive(po, [20, 0]), receive(po, [0, 100])]);
      for (const e of received()) await deliver(e);
      expect(await snapshot(po)).toMatchObject({
        units: 120,
        debt: TOTAL,
        order: 'received/unpaid',
      });
      // Los asientos se crean después: cada persona contabiliza solo su parte.
      expect(entries().sort()).toEqual([
        ['inventario', 1_000_000],
        ['inventario', 6_000],
        ['iva', 191_140],
      ]);
    });

    it('recibir de más se rechaza y no mueve la deuda; lo faltante no se cobra', async () => {
      const { po, ...state } = await play({ lines: MESAS_Y_ARROZ }, [TWO[0]], 'off');
      await expect(receive(po, [9, 0])).rejects.toThrow('solo quedan 8');
      expect(state).toMatchObject({ units: 112, debt: 606_000 });
      expect(await snapshot(po)).toEqual(state);
    });
  });
});
