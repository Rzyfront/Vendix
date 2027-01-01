import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Prisma } from '@prisma/client';
import { Client } from 'pg';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import type { LoyaltySource } from '../rules/loyalty-rules.types';
import { LoyaltySalesService } from '../sales/loyalty-sales.service';
import { loyaltyTicketText } from '../sales/loyalty-ticket.util';
import { LoyaltyHealthService } from '../settings/loyalty-health.service';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LoyaltyEvaluatorService, SWEEP_WINDOWS } from './loyalty-evaluator.service';

const CORE = join(__dirname, '../../../../../prisma/migrations/20270626090000_loyalty_core/migration.sql');
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms);

interface World {
  store_id: number;
  customer_id: number;
  program_id: number;
  version_id: number;
  account_id: number;
}

const NEXT_REWARD = { reward_type: 'percent', reward_value: expect.anything(), max_discount: null, product_name: null };

describeDestructiveE2E('Sellos que despiertan solos contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const prisma = new GlobalPrismaService();
  const raw = prisma.withoutScope();
  const settings = new LoyaltySettingsService(prisma, { log: jest.fn().mockResolvedValue(undefined) } as never);
  const alert = { report: jest.fn().mockResolvedValue(undefined) };
  const ledger = new LoyaltyLedgerService(prisma, settings, alert as never, { announce: jest.fn() } as never);
  /** En vez de Redis: anota lo que se pidió medir y lo mide enseguida. */
  let asked: string[] = [];
  const queue = {
    add: async (sources: LoyaltySource[]) => {
      for (const source of sources) {
        asked.push(`${source.type}:${source.id}`);
        await ledger.evaluate(source);
      }
    },
  };
  const evaluator = new LoyaltyEvaluatorService(prisma, settings, ledger, queue as never, alert as never);
  const sales = new LoyaltySalesService(prisma, settings, ledger);
  const run = Date.now();
  let db: Client;
  let organization_id: number;
  let next = 0;

  beforeAll(async () => {
    assertDisposableDatabase();
    db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    await db.query(readFileSync(CORE, 'utf8'));
    organization_id = (
      await prisma.organizations.create({
        data: { name: 'Barrido', slug: `barrido-${run}`, email: `barrido-${run}@example.com` },
      })
    ).id;
  });
  beforeEach(async () => {
    asked = [];
    alert.report.mockClear();
    await settings.updatePlatform({ enabled: true, all_stores: true }, null);
  });
  afterAll(async () => {
    await settings.updatePlatform({ enabled: false, all_stores: false }, null);
    await db.end();
    await prisma.$disconnect();
  });

  const newCustomer = async () => {
    const key = `${run}-${++next}`;
    const { id } = await prisma.users.create({
      data: {
        organization_id, email: `b-${key}@example.com`, username: `b-${key}`, password: 'x',
        first_name: 'Cliente', last_name: 'Prueba',
      },
    });
    return id;
  };

  const world = async (rules: Partial<Prisma.loyalty_program_versionsUncheckedCreateInput> = {}): Promise<World> => {
    const key = `${run}-${++next}`;
    const { id: store_id } = await prisma.stores.create({
      data: { name: `Barrido ${key}`, slug: `barrido-${key}`, organization_id, industries: ['retail'], timezone: 'America/Bogota' },
    });
    await prisma.store_loyalty_settings.create({ data: { store_id, enabled: true } });
    const customer_id = await newCustomer();
    const program = await prisma.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: store_id, name: 'Prueba', status: 'active',
        stores: { create: { store_id, joined_at: ago(300 * DAY) } },
      },
    });
    const version = await prisma.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', min_purchase: 15_000, stamps_required: 8,
        welcome_stamps: 0, cooldown_minutes: 0, reward_type: 'percent', reward_value: 10, claim_days: 30, ...rules,
      },
    });
    await prisma.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
    const account = await prisma.loyalty_accounts.create({
      data: {
        organization_id, program_id: program.id, customer_id, cycle_version_id: version.id,
        enrolled_store_id: store_id, created_at: ago(300 * DAY),
      },
    });
    return { store_id, customer_id, program_id: program.id, version_id: version.id, account_id: account.id };
  };

  interface Sale {
    pays?: number[];
    at?: Date;
    order?: Partial<Prisma.ordersUncheckedCreateInput>;
  }
  const sell = (w: World, amount = 30_000, { pays = [amount], at = ago(60_000), order = {} }: Sale = {}) =>
    raw.orders.create({
      data: {
        store_id: w.store_id, customer_id: w.customer_id, order_number: `B-${run}-${++next}`, state: 'finished',
        subtotal_amount: amount, grand_total: amount, created_at: at, updated_at: at, ...order,
        order_items: { create: { product_name: 'Producto', quantity: 1, unit_price: amount, total_price: amount } },
        payments: {
          create: pays.map((value) => ({ amount: value, state: 'succeeded' as const, paid_at: at, created_at: at, updated_at: at })),
        },
      },
      include: { payments: true, order_items: true },
    });
  type Order = Awaited<ReturnType<typeof sell>>;

  const wake = (w: World, order: { id: number }) => evaluator.wake(w.store_id, { type: 'order', id: order.id });
  const stamps = async (source: { id: number }, source_type = 'order') =>
    (await prisma.loyalty_ledger.aggregate({ where: { source_type, source_id: source.id }, _sum: { stamps: true } }))
      ._sum.stamps ?? 0;
  /** Como si la medición hubiera sido hace rato: lo que pase ahora es posterior. */
  const measuredLongAgo = (source: { id: number }, source_type = 'order') =>
    prisma.loyalty_evaluations.updateMany({
      where: { source_type, source_id: source.id }, data: { evaluated_at: ago(3_600_000) },
    });
  const sweep = async (window: { hours: number; late: boolean } = SWEEP_WINDOWS.recent) => {
    asked = [];
    await evaluator.sweep(window);
    return asked;
  };
  const setState = (order: { id: number }, state: 'cancelled' | 'finished') =>
    raw.orders.update({ where: { id: order.id }, data: { state } });
  const verification = async (w: World, source_type: string, source_id: number, status: 'rejected' | 'pending') => {
    const { id } = await raw.payment_validation_records.upsert({
      where: { store_id_source_type_source_id: { store_id: w.store_id, source_type, source_id } },
      create: { store_id: w.store_id, source_type, source_id, status, collected: true },
      update: { status },
    });
    await raw.payment_validation_events.create({ data: { store_id: w.store_id, record_id: id, action: status } });
  };

  describe('con el aviso', () => {
    it.each<[string, Partial<Prisma.ordersUncheckedCreateInput>, number[]]>([
      ['caja', { channel: 'pos' }, [30_000]],
      ['mesa', { channel: 'pos', delivery_type: 'dine_in' }, [30_000]],
      ['tienda en línea', { channel: 'ecommerce' }, [30_000]],
      ['contra entrega', { channel: 'ecommerce', delivery_type: 'home_delivery' }, [30_000]],
      ['pago mixto', { channel: 'pos' }, [10_000, 12_000, 8_000]],
    ])('%s: un sello, solo al quedar pagada, aunque avisen tres veces', async (_channel, order, pays) => {
      const w = await world();
      const sale = await sell(w, 30_000, { pays: pays.slice(1), order: { ...order, remaining_balance: pays[0] } });
      await wake(w, sale);
      expect(await stamps(sale)).toBe(0);
      expect(await sales.order(w.store_id, sale.id)).toMatchObject({ status: 'pending', has_card: true, stamps: 0 });

      await raw.payments.create({ data: { order_id: sale.id, amount: pays[0], state: 'succeeded', paid_at: ago(1_000) } });
      await raw.orders.update({ where: { id: sale.id }, data: { remaining_balance: 0 } });
      await Promise.all([wake(w, sale), wake(w, sale), wake(w, sale)]);
      expect(await prisma.loyalty_ledger.count({ where: { account_id: w.account_id } })).toBe(1);
      expect(await sales.order(w.store_id, sale.id)).toEqual({
        status: 'done', has_card: true, stamps: 1, reason: null, reason_facts: null, rewards: [],
        card: { id: w.account_id, stamps_balance: 1, stamps_required: 8, next_reward: NEXT_REWARD },
      });
    });

    it('cuenta dividida: un solo sello, cuando pagan todas las cuentas', async () => {
      const w = await world();
      const sale = await sell(w, 30_000, { pays: [], order: { channel: 'pos', remaining_balance: 30_000 } });
      const split = await raw.order_financial_splits.create({
        data: {
          store_id: w.store_id, source_order_id: sale.id, version: 1, mode: 'equal', source_version: 'v1', request_hash: 'h1',
          idempotency_key: `split-${run}-${++next}`, original_total: 30_000, paid_total_snapshot: 0, remaining_total: 30_000,
          created_by: w.customer_id,
          accounts: {
            create: [1, 2, 3].map((ordinal) => ({
              store_id: w.store_id, ordinal, role: 'payable', label: `Cuenta ${ordinal}`, subtotal_amount: 10_000,
              discount_amount: 0, tax_amount: 0, shipping_cost: 0, tip_amount: 0, grand_total: 10_000,
            })),
          },
        },
        include: { accounts: { orderBy: { ordinal: 'asc' } } },
      });
      await raw.orders.update({ where: { id: sale.id }, data: { active_financial_split_id: split.id } });
      const seen: number[] = [];
      for (const { id: financial_account_id, ordinal } of split.accounts) {
        await raw.payments.create({
          data: { order_id: sale.id, financial_account_id, amount: 10_000, state: 'succeeded', paid_at: ago(1_000) },
        });
        await raw.orders.update({ where: { id: sale.id }, data: { remaining_balance: 30_000 - ordinal * 10_000 } });
        await wake(w, sale);
        seen.push(await stamps(sale));
      }
      expect(seen).toEqual([0, 0, 1]);
    });

    it('cancelar y anular el pago quitan el sello; reactivar lo devuelve', async () => {
      const w = await world();
      const [cancelled, voided] = [await sell(w), await sell(w)];
      await wake(w, cancelled);
      await wake(w, voided);
      await setState(cancelled, 'cancelled');
      await raw.payments.update({ where: { id: voided.payments[0].id }, data: { state: 'cancelled' } });
      await raw.orders.update({ where: { id: voided.id }, data: { remaining_balance: 30_000 } });
      await wake(w, cancelled);
      await wake(w, voided);
      expect([await stamps(cancelled), await stamps(voided)]).toEqual([0, 0]);
      await setState(cancelled, 'finished');
      await wake(w, cancelled);
      expect(await stamps(cancelled)).toBe(1);
    });

    it('«No llegó» quita el sello y deshacerlo lo devuelve', async () => {
      const w = await world();
      const sale = await sell(w);
      const ref = `order_payment:${sale.payments[0].id}`;
      await wake(w, sale);
      await verification(w, 'order_payment', sale.payments[0].id, 'rejected');
      await evaluator.wakeByPayment(w.store_id, ref);
      expect(await stamps(sale)).toBe(0);
      await verification(w, 'order_payment', sale.payments[0].id, 'pending');
      await evaluator.wakeByPayment(w.store_id, ref);
      expect(await stamps(sale)).toBe(1);
    });

    it('un cobro que no es de una venta no pide nada', async () => {
      const w = await world();
      await evaluator.wakeByPayment(w.store_id, 'payment_request:1');
      await evaluator.wakeByPayment(w.store_id, 'order_payment:2147483000');
      expect(asked).toEqual([]);
    });

    it('el cliente agregado después de pagar no recibe sello', async () => {
      const w = await world();
      const sale = await sell(w, 30_000, { order: { customer_id: null } });
      await wake(w, sale);
      await raw.orders.update({ where: { id: sale.id }, data: { customer_id: w.customer_id } });
      await raw.order_events.create({
        data: {
          order_id: sale.id, store_id: w.store_id, event_type: 'customer_changed', actor_source: 'http',
          payload: { from_customer_id: null, to_customer_id: w.customer_id },
        },
      });
      await wake(w, sale);
      expect(await sales.order(w.store_id, sale.id)).toMatchObject({ status: 'done', stamps: 0, reason: 'no_customer' });
    });
  });

  describe('cobrar de nuevo con otro cliente', () => {
    /** Otro cliente con tarjeta en el mismo programa. */
    const another = async (w: World): Promise<World> => {
      const customer_id = await newCustomer();
      const { id } = await prisma.loyalty_accounts.create({
        data: {
          organization_id, program_id: w.program_id, customer_id, cycle_version_id: w.version_id,
          enrolled_store_id: w.store_id, created_at: ago(300 * DAY),
        },
      });
      return { ...w, customer_id, account_id: id };
    };
    const annul = async (order: Order) => {
      await raw.payments.updateMany({ where: { order_id: order.id }, data: { state: 'cancelled' } });
      await raw.orders.update({ where: { id: order.id }, data: { remaining_balance: order.grand_total, state: 'created' } });
    };
    const changeCustomer = async (w: World, order: Order, from: number | null, to: number | null, created_at: Date) => {
      await raw.orders.update({ where: { id: order.id }, data: { customer_id: to } });
      await raw.order_events.create({
        data: {
          order_id: order.id, store_id: w.store_id, event_type: 'customer_changed', actor_source: 'http', created_at,
          payload: { from_customer_id: from, to_customer_id: to },
        },
      });
    };
    const pay = async (order: Order, paid_at: Date, amount = 30_000) => {
      await raw.payments.create({ data: { order_id: order.id, amount, state: 'succeeded', paid_at } });
      await raw.orders.update({ where: { id: order.id }, data: { remaining_balance: 0, state: 'finished' } });
    };
    /** Lo que dice el libro y lo que guarda la tarjeta, que deben ser iguales. */
    const balance = async (w: World) => {
      const { stamps_balance } = await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: w.account_id } });
      const { _sum } = await prisma.loyalty_ledger.aggregate({ where: { account_id: w.account_id }, _sum: { stamps: true } });
      expect(stamps_balance).toBe(_sum.stamps ?? 0);
      return stamps_balance;
    };

    it.each([
      ['midiendo cada paso', true],
      ['si solo se mide al final', false],
    ])('el sello es de quien pagó y vuelve si se corrige otra vez, %s', async (_name, each_step) => {
      const ana = await world();
      const beto = await another(ana);
      const sale = await sell(ana);
      await wake(ana, sale);
      expect([await balance(ana), await balance(beto)]).toEqual([1, 0]);

      await annul(sale);
      if (each_step) await wake(ana, sale);
      await changeCustomer(ana, sale, ana.customer_id, beto.customer_id, ago(30_000));
      await pay(sale, ago(20_000));
      // Pagada y sin medir todavía: la tarjeta que se muestra es la de Beto.
      expect(await sales.order(ana.store_id, sale.id)).toMatchObject({
        status: 'pending', has_card: true, stamps: 0, rewards: [], card: { id: beto.account_id, stamps_balance: 0 },
      });
      await Promise.all([wake(ana, sale), wake(ana, sale), wake(ana, sale)]);
      expect([await balance(ana), await balance(beto)]).toEqual([0, 1]);
      expect(await sales.order(ana.store_id, sale.id)).toMatchObject({
        status: 'done', stamps: 1, card: { id: beto.account_id, stamps_balance: 1 },
      });

      await annul(sale);
      if (each_step) await wake(ana, sale);
      await changeCustomer(ana, sale, beto.customer_id, ana.customer_id, ago(10_000));
      await pay(sale, ago(5_000));
      await wake(ana, sale);
      expect([await balance(ana), await balance(beto)]).toEqual([1, 0]);
    });

    it.each(['sin tarjeta', 'sin cliente'])('si se cobra a alguien %s, el primero no conserva el sello', async (who) => {
      const ana = await world();
      const sale = await sell(ana);
      await wake(ana, sale);
      await annul(sale);
      const to = who === 'sin cliente' ? null : await newCustomer();
      await changeCustomer(ana, sale, ana.customer_id, to, ago(30_000));
      await pay(sale, ago(20_000));
      await wake(ana, sale);
      expect(await balance(ana)).toBe(0);
      expect(await sales.order(ana.store_id, sale.id)).toMatchObject({
        status: 'done', has_card: false, stamps: 0, reason: to == null ? 'no_customer' : 'no_card', card: null,
      });
    });

    it('el premio que ganó con esa compra se anula, y el otro no lo ve', async () => {
      const ana = await world({ stamps_required: 3, earn_mode: 'amount', amount_per_stamp: 10_000, max_stamps_per_sale: 10 });
      const beto = await another(ana);
      const sale = await sell(ana);
      await wake(ana, sale);
      const ask = () =>
        sales.preview(ana.store_id, { customer_id: beto.customer_id, order_id: sale.id, items: [{ quantity: 1, total: 30_000 }] });
      expect(await ask()).toMatchObject({ stamps: 3, card: { id: beto.account_id }, rewards: [] });

      await annul(sale);
      await changeCustomer(ana, sale, ana.customer_id, beto.customer_id, ago(30_000));
      await pay(sale, ago(20_000));
      await wake(ana, sale);
      const rewards = await prisma.loyalty_rewards.findMany({
        where: { earned_source_type: 'order', earned_source_id: sale.id }, orderBy: { id: 'asc' },
      });
      expect(rewards.map((row) => [row.account_id, row.status])).toEqual([
        [ana.account_id, 'voided'], [beto.account_id, 'available'],
      ]);
      expect([await balance(ana), await balance(beto)]).toEqual([0, 0]);
    });

    it('cambiar el cliente después de pagar y cobrar algo más no le quita el sello al primero', async () => {
      const ana = await world();
      const beto = await another(ana);
      const sale = await sell(ana);
      await wake(ana, sale);
      await changeCustomer(ana, sale, ana.customer_id, beto.customer_id, ago(30_000));
      await raw.orders.update({ where: { id: sale.id }, data: { grand_total: 32_000, subtotal_amount: 32_000, remaining_balance: 2_000 } });
      await wake(ana, sale);
      await pay(sale, ago(20_000), 2_000);
      await wake(ana, sale);
      expect([await balance(ana), await balance(beto)]).toEqual([1, 0]);
    });

    it('dos ventas que se cruzan entre las mismas tarjetas, a la vez, no se traban', async () => {
      const ana = await world();
      const beto = await another(ana);
      const pairs = [[ana, beto], [beto, ana]] as const;
      const orders = [await sell(ana), await sell(beto)];
      for (const [index, [from, to]] of pairs.entries()) {
        await wake(from, orders[index]);
        await annul(orders[index]);
        await changeCustomer(from, orders[index], from.customer_id, to.customer_id, ago(30_000));
        await pay(orders[index], ago(20_000));
      }
      await Promise.all(orders.flatMap((order) => [1, 2, 3].map(() => ledger.evaluate({ type: 'order', id: order.id }))));
      expect([await balance(ana), await balance(beto)]).toEqual([1, 1]);
      const saved = await prisma.loyalty_evaluations.findMany({
        where: { source_type: 'order', source_id: { in: orders.map(({ id }) => id) } }, orderBy: { source_id: 'asc' },
      });
      expect(saved.map((row) => row.account_id)).toEqual([beto.account_id, ana.account_id]);
    });
  });

  describe('sin el aviso, lo pone el barrido', () => {
    it('una venta pagada que nadie midió', async () => {
      const w = await world();
      const sale = await sell(w);
      expect(await sweep()).toContain(`order:${sale.id}`);
      expect(await stamps(sale)).toBe(1);
      await prisma.loyalty_evaluations.updateMany({
        where: { source_id: sale.id }, data: { evaluated_at: new Date(Date.now() + 120_000) },
      });
      expect(await sweep()).not.toContain(`order:${sale.id}`);
    });

    it('una devolución, un «No llegó», una cancelación y una reactivación', async () => {
      const w = await world();
      const at = ago(2 * 3_600_000);
      const [refunded, missing, state] = [await sell(w, 30_000, { at }), await sell(w, 30_000, { at }), await sell(w, 30_000, { at })];
      for (const order of [refunded, missing, state]) {
        await wake(w, order);
        await measuredLongAgo(order);
      }
      expect(await sweep()).toEqual(expect.not.arrayContaining([refunded, missing, state].map(({ id }) => `order:${id}`)));
      await raw.refunds.create({
        data: {
          order_id: refunded.id, payment_id: refunded.payments[0].id, amount: 30_000, subtotal_refund: 30_000,
          state: 'completed',
          refund_items: { create: { order_item_id: refunded.order_items[0].id, quantity: 1, refund_amount: 30_000 } },
        },
      });
      await verification(w, 'order_payment', missing.payments[0].id, 'rejected');
      await setState(state, 'cancelled');
      await sweep();
      expect([await stamps(refunded), await stamps(missing), await stamps(state)]).toEqual([0, 0, 0]);
      await setState(state, 'finished');
      await sweep();
      expect(await stamps(state)).toBe(1);
    });

    it('un crédito: el sello llega con el último abono, aunque se haya hecho en Cartera', async () => {
      const w = await world();
      const sale = await sell(w, 60_000, { pays: [], order: { payment_form: '2', remaining_balance: 60_000 } });
      const receivable = await raw.accounts_receivable.create({
        data: {
          store_id: w.store_id, organization_id, customer_id: w.customer_id, source_type: 'credit_sale', source_id: sale.id,
          original_amount: 60_000, balance: 60_000, issue_date: new Date(), due_date: new Date(),
        },
      });
      const seen: number[] = [];
      for (const paid of [30_000, 60_000]) {
        await raw.ar_payments.create({
          data: { accounts_receivable_id: receivable.id, amount: 30_000, payment_date: ago(1_000) },
        });
        await raw.accounts_receivable.update({
          where: { id: receivable.id },
          data: { paid_amount: paid, balance: 60_000 - paid, status: paid === 60_000 ? 'paid' : 'partial' },
        });
        await raw.orders.update({ where: { id: sale.id }, data: { total_paid: paid, remaining_balance: 60_000 - paid } });
        await sweep();
        seen.push(await stamps(sale));
      }
      expect(seen).toEqual([0, 1]);
    });

    it('un separado: da el sello al entregarse, y no hay orden', async () => {
      const w = await world();
      const product = await raw.products.create({
        data: { store_id: w.store_id, name: 'Producto', slug: `p-${run}-${++next}`, base_price: 30_000 },
      });
      const plan = await raw.layaway_plans.create({
        data: {
          store_id: w.store_id, customer_id: w.customer_id, plan_number: `P-${run}-${++next}`, total_amount: 30_000,
          paid_amount: 30_000, remaining_amount: 0, num_installments: 1,
          layaway_items: { create: { product_id: product.id, product_name: 'Producto', quantity: 1, unit_price: 30_000, subtotal: 30_000 } },
          layaway_payments: { create: { amount: 30_000, state: 'succeeded', paid_at: ago(1_000) } },
        },
      });
      expect(await sweep()).not.toContain(`layaway:${plan.id}`);
      await raw.layaway_plans.update({ where: { id: plan.id }, data: { state: 'completed', completed_at: ago(1_000) } });
      expect(await sweep()).toContain(`layaway:${plan.id}`);
      expect(await stamps(plan, 'layaway')).toBe(1);
      expect(await raw.orders.count({ where: { store_id: w.store_id } })).toBe(0);
    });

    it('el de cada 5 minutos mira 72 horas; el nocturno recoge lo más viejo', async () => {
      const w = await world();
      const old = await sell(w, 30_000, { at: ago(10 * DAY) });
      const before_program = await sell(w, 30_000, { at: ago(10 * DAY) });
      expect(await sweep()).not.toContain(`order:${old.id}`);
      await prisma.loyalty_program_stores.updateMany({ where: { store_id: w.store_id }, data: { joined_at: ago(5 * DAY) } });
      expect(await sweep(SWEEP_WINDOWS.nightly)).not.toContain(`order:${before_program.id}`);
      await prisma.loyalty_program_stores.updateMany({ where: { store_id: w.store_id }, data: { joined_at: ago(50 * DAY) } });
      expect(await sweep(SWEEP_WINDOWS.nightly)).toContain(`order:${old.id}`);
      expect(await stamps(old)).toBe(1);
    });
  });

  describe('vencimientos', () => {
    const reward = (w: World, cycle_no: number, status: string) =>
      prisma.loyalty_rewards.create({
        data: {
          organization_id, account_id: w.account_id, program_version_id: w.version_id, cycle_no, source: 'cycle',
          earned_store_id: w.store_id, reward_type: 'percent', reward_value: 10, status, expires_at: ago(DAY),
        },
      });

    it('vence el premio sin reclamar; el apartado, no', async () => {
      const w = await world();
      const rows = [await reward(w, 1, 'available'), await reward(w, 2, 'reserved')];
      await evaluator.expireDue();
      const after = await prisma.loyalty_rewards.findMany({
        where: { id: { in: rows.map((row) => row.id) } }, orderBy: { id: 'asc' },
      });
      expect(after.map((row) => row.status)).toEqual(['expired', 'reserved']);
    });

    it('vence los sellos de la tarjeta sin compras; la que compró hace poco los conserva', async () => {
      const [idle, active] = [await world({ inactivity_months: 3 }), await world({ inactivity_months: 3 })];
      await wake(idle, await sell(idle, 30_000, { at: ago(150 * DAY) }));
      await wake(active, await sell(active, 30_000, { at: ago(20 * DAY) }));
      await evaluator.expireDue();
      const balance = async (w: World) =>
        (await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: w.account_id } })).stamps_balance;
      expect([await balance(idle), await balance(active)]).toEqual([0, 1]);
    });
  });

  it('avisa si el avance guardado no es la suma del libro, sin corregirlo', async () => {
    const w = await world();
    await wake(w, await sell(w));
    await prisma.loyalty_accounts.update({ where: { id: w.account_id }, data: { stamps_balance: 5 } });
    await evaluator.checkBalances();
    expect(alert.report).toHaveBeenCalledWith(organization_id, expect.arrayContaining([w.account_id]));
    expect((await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: w.account_id } })).stamps_balance).toBe(5);
    // La siguiente compra manda por el libro: 1 + 1, y también avisa.
    alert.report.mockClear();
    await wake(w, await sell(w));
    expect((await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: w.account_id } })).stamps_balance).toBe(2);
    expect(alert.report).toHaveBeenCalledWith(organization_id, [w.account_id]);
  });

  describe('lo que preguntan las pantallas', () => {
    it('medida antes de pagarse o cancelada y reactivada: espera, no dice «0 sellos»', async () => {
      const w = await world();
      const sale = await sell(w, 30_000, { pays: [], order: { customer_id: null, remaining_balance: 30_000, state: 'created' } });
      await wake(w, sale);
      expect(await sales.order(w.store_id, sale.id)).toMatchObject({ status: 'pending', has_card: false });
      await raw.payments.create({ data: { order_id: sale.id, amount: 30_000, state: 'succeeded', paid_at: ago(1_000) } });
      await raw.orders.update({
        where: { id: sale.id }, data: { customer_id: w.customer_id, remaining_balance: 0, state: 'finished' },
      });
      expect(await sales.order(w.store_id, sale.id)).toMatchObject({ status: 'pending', has_card: true, stamps: 0, reason: null });
      await wake(w, sale);
      expect(await sales.order(w.store_id, sale.id)).toMatchObject({ status: 'done', stamps: 1 });

      await setState(sale, 'cancelled');
      expect(await sales.order(w.store_id, sale.id)).toMatchObject({ status: 'pending', stamps: 0 });
      await wake(w, sale);
      expect(await sales.order(w.store_id, sale.id)).toMatchObject({ status: 'done', stamps: 0, reason: 'sale_void' });
      await setState(sale, 'finished');
      expect(await sales.order(w.store_id, sale.id)).toMatchObject({ status: 'pending', has_card: true });
    });

    it('preview dice cuántos sellos daría, reparte el descuento y no escribe nada', async () => {
      const w = await world();
      const written = async () => [
        await prisma.loyalty_ledger.count(), await prisma.loyalty_evaluations.count(), await prisma.loyalty_rewards.count(),
      ];
      const before = await written();
      const ask = (total: number, discounts?: number, customer_id = w.customer_id) =>
        sales.preview(w.store_id, { customer_id, discounts, items: [{ quantity: 1, total: total / 2 }, { quantity: 1, total: total / 2 }] });
      expect(await ask(30_000)).toEqual({
        stamps: 1, reason: null, reason_facts: null, rewards: [],
        card: { id: w.account_id, stamps_balance: 0, stamps_required: 8, next_reward: NEXT_REWARD },
      });
      expect(await ask(18_000, 4_000)).toMatchObject({
        stamps: 0, reason: 'below_minimum', reason_facts: { min_purchase: 15_000, last_stamp_at: null },
      });
      expect(await ask(30_000, 0, await newCustomer())).toEqual({
        stamps: 0, reason: 'no_card', reason_facts: null, rewards: [], card: null,
      });
      // Sin productos todavía: el avance se ve al elegir al cliente.
      expect(await sales.preview(w.store_id, { customer_id: w.customer_id, items: [] })).toMatchObject({
        stamps: 0, reason: 'zero_sale', card: { stamps_required: 8 },
      });
      expect(await written()).toEqual(before);
    });

    it('la compra que completa la tarjeta muestra su premio', async () => {
      const w = await world({ stamps_required: 3, earn_mode: 'amount', amount_per_stamp: 10_000, max_stamps_per_sale: 10 });
      const sale = await sell(w);
      await wake(w, sale);
      const result = await sales.order(w.store_id, sale.id);
      expect(result.rewards).toHaveLength(1);
      expect(result.rewards[0].reward_type).toBe('percent');
      const preview = await sales.preview(w.store_id, { customer_id: w.customer_id, items: [{ quantity: 1, total: 30_000 }] });
      expect(preview.rewards.map((row) => row.id)).toEqual([result.rewards[0].id]);
    });

    it('la espera entre sellos dice cuándo sumó la última vez', async () => {
      const w = await world({ cooldown_minutes: 600 });
      const first = await sell(w, 30_000, { at: ago(2 * 3_600_000) });
      await wake(w, first);
      const second = await sell(w);
      await wake(w, second);
      const result = await sales.order(w.store_id, second.id);
      expect(result).toMatchObject({ stamps: 0, reason: 'cooldown' });
      expect(result.reason_facts?.last_stamp_at?.getTime()).toBe(first.payments[0].paid_at?.getTime());
    });

    it('el tiquete lleva el avance de esa venta, también al reimprimirlo', async () => {
      const w = await world({ stamps_required: 3 });
      const text = (order: Order, customer_id: number | null = w.customer_id) =>
        loyaltyTicketText(raw, { id: order.id, store_id: w.store_id, customer_id }, 'America/Bogota');
      const first = await sell(w, 30_000, { at: ago(180_000) });
      expect(await text(first)).toBeNull();
      await wake(w, first);
      expect(await text(first)).toBe('Tarjeta de fidelidad: 1 de 3');
      await wake(w, await sell(w, 30_000, { at: ago(120_000) }));
      const last = await sell(w);
      await wake(w, last);
      expect(await text(last)).toMatch(/^Tarjeta de fidelidad: 3 de 3\. Ganaste: 10 % de descuento, hasta el \d+ de \w+$/);
      expect(await text(first)).toBe('Tarjeta de fidelidad: 1 de 3');
      // A nombre de nadie o de otro, el papel no cuenta el avance de la tarjeta.
      expect(await text(first, null)).toBeNull();
      expect(await text(first, await newCustomer())).toBeNull();
      await settings.updatePlatform({ enabled: false }, null);
      expect(await text(first)).toBeNull();
    });

    it('otra tienda no ve la orden, ni la puede usar para preguntar', async () => {
      const [w, other] = [await world(), await world()];
      const sale = await sell(w);
      await expect(sales.order(other.store_id, sale.id)).rejects.toMatchObject({ errorCode: 'ORD_FIND_001' });
      await expect(
        sales.preview(other.store_id, { customer_id: other.customer_id, order_id: sale.id, items: [{ quantity: 1, total: 30_000 }] }),
      ).rejects.toMatchObject({ errorCode: 'ORD_FIND_001' });
    });
  });

  it('salud: cuenta la venta atrasada y la tarjeta que no cuadra, y nada con la función apagada', async () => {
    const health = new LoyaltyHealthService(prisma, settings, evaluator);
    const w = await world();
    const before = (await health.read())!;
    const [late, recent] = [await sell(w, 30_000, { at: ago(11 * 60_000) }), await sell(w, 30_000, { at: ago(5 * 60_000) })];
    const minute = new Date();
    await prisma.loyalty_accounts.update({ where: { id: w.account_id }, data: { stamps_balance: 5 } });
    expect(await health.read(minute)).toEqual({
      late_sales: before.late_sales + 1, unbalanced_cards: before.unbalanced_cards + 1, google: null,
    });
    await prisma.loyalty_accounts.update({ where: { id: w.account_id }, data: { stamps_balance: 0 } });
    await sweep();
    expect([await stamps(late), await stamps(recent)]).toEqual([1, 1]);
    expect(await health.read()).toMatchObject({ late_sales: before.late_sales, unbalanced_cards: before.unbalanced_cards });
    await settings.updatePlatform({ google: true }, null);
    expect(await health.read()).toMatchObject({ google: { waiting: 0, stuck: 0, limited: 0 } });
    await settings.updatePlatform({ enabled: false, google: false }, null);
    expect(await health.read()).toBeNull();
  });

  it('apagada en Vendix no mide, no barre, no vence y no responde', async () => {
    const w = await world();
    const sale = await sell(w);
    await settings.updatePlatform({ enabled: false }, null);
    await wake(w, sale);
    expect(await sweep(SWEEP_WINDOWS.nightly)).toEqual([]);
    expect(await evaluator.expireDue()).toBe(0);
    expect(await prisma.loyalty_evaluations.count({ where: { store_id: w.store_id } })).toBe(0);
    await expect(sales.order(w.store_id, sale.id)).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });
    await expect(
      sales.preview(w.store_id, { customer_id: w.customer_id, items: [{ quantity: 1, total: 30_000 }] }),
    ).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });
  });
});
