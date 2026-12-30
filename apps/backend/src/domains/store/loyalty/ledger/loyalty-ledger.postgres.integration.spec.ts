import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Prisma } from '@prisma/client';
import { Client } from 'pg';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import type { LoyaltySource } from '../rules/loyalty-rules.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LoyaltyLedgerService } from './loyalty-ledger.service';

const CORE = join(__dirname, '../../../../../prisma/migrations/20270626090000_loyalty_core/migration.sql');
const HOUR = 3_600_000;
const NOON = new Date('2027-07-05T17:00:00Z');
const at = (hours: number) => new Date(NOON.getTime() + hours * HOUR);
/** Más allá de la espera de 4 horas entre una y otra. */
const day = (n: number) => at(n * 24);
const LONG_AGO = new Date('2027-01-01T00:00:00Z');

type Rules = Partial<Prisma.loyalty_program_versionsUncheckedCreateInput>;
interface World {
  organization_id: number;
  store_id: number;
  customer_id: number;
  program_id: number;
  version_id: number;
  account_id: number;
}

describeDestructiveE2E('Libro de sellos contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const prisma = new GlobalPrismaService();
  /** El cliente completo: `GlobalPrismaService` solo expone los modelos que declara. */
  const raw = prisma.withoutScope();
  const settings = new LoyaltySettingsService(prisma, { log: jest.fn().mockResolvedValue(undefined) } as never);
  const ledger = new LoyaltyLedgerService(prisma, settings, { report: jest.fn() } as never, { announce: jest.fn() } as never);
  const run = Date.now();
  let db: Client;
  let organization_id: number;
  let next = 0;

  beforeAll(async () => {
    assertDisposableDatabase();
    db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    // El CI arma la base desde el esquema, que no trae el disparador del libro ni
    // los únicos parciales: los pone la migración de verdad.
    await db.query(readFileSync(CORE, 'utf8'));
    organization_id = (
      await prisma.organizations.create({
        data: { name: 'Sellos', slug: `sellos-${run}`, email: `sellos-${run}@example.com` },
      })
    ).id;
    await settings.updatePlatform({ enabled: true, all_stores: true }, null);
  });

  afterAll(async () => {
    await db.end();
    await prisma.$disconnect();
  });

  const newCustomer = async () => {
    const key = `${run}-${++next}`;
    return (
      await prisma.users.create({
        data: {
          organization_id, email: `c-${key}@example.com`, username: `c-${key}`, password: 'x',
          first_name: 'Cliente', last_name: 'Prueba',
        },
      })
    ).id;
  };

  const newStore = async () => {
    const key = `${run}-${++next}`;
    const { id } = await prisma.stores.create({
      data: { name: `Sellos ${key}`, slug: `sellos-${key}`, organization_id, industries: ['retail'], timezone: 'America/Bogota' },
    });
    await prisma.store_loyalty_settings.create({ data: { store_id: id, enabled: true } });
    return id;
  };

  /** Tienda, programa de los ejemplos (8 sellos, mínima $15.000, espera 4 h) y tarjeta. */
  const world = async (rules: Rules = {}): Promise<World> => {
    const store_id = await newStore();
    const customer_id = await newCustomer();
    const program = await prisma.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: store_id, name: 'Prueba', status: 'active',
        stores: { create: { store_id, joined_at: LONG_AGO } },
      },
    });
    const version = await prisma.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', min_purchase: 15_000, stamps_required: 8,
        welcome_stamps: 1, cooldown_minutes: 240, reward_type: 'percent', reward_value: 10, claim_days: 30,
        ...rules,
      },
    });
    await prisma.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
    const account = await prisma.loyalty_accounts.create({
      data: {
        organization_id, program_id: program.id, customer_id, cycle_version_id: version.id,
        enrolled_store_id: store_id, created_at: LONG_AGO,
      },
    });
    return {
      organization_id, store_id, customer_id, program_id: program.id, version_id: version.id, account_id: account.id,
    };
  };

  interface Sale {
    lines?: Array<{ price: number; quantity?: number; product_id?: number }>;
    pays?: Array<{ amount: number; at?: Date }>;
    paid_at?: Date;
    store_id?: number;
    order?: Partial<Prisma.ordersUncheckedCreateInput>;
  }

  const sell = async (w: World, amount: number, sale: Sale = {}) => {
    const lines = sale.lines ?? [{ price: amount }];
    const paid_at = sale.paid_at ?? NOON;
    return prisma.orders.create({
      data: {
        store_id: sale.store_id ?? w.store_id, customer_id: w.customer_id, order_number: `S-${run}-${++next}`,
        state: 'finished', subtotal_amount: amount, grand_total: amount, ...sale.order,
        order_items: {
          create: lines.map((line) => ({
            product_name: 'Producto', quantity: line.quantity ?? 1, unit_price: line.price,
            total_price: line.price * (line.quantity ?? 1), product_id: line.product_id,
          })),
        },
        payments: {
          create: (sale.pays ?? [{ amount }]).map((pay) => ({
            amount: pay.amount, state: 'succeeded' as const, paid_at: pay.at ?? paid_at,
          })),
        },
      },
      include: { payments: true, order_items: { orderBy: { id: 'asc' } } },
    });
  };
  type Order = Awaited<ReturnType<typeof sell>>;

  const giveBack = (order: Order, index: number, quantity = 1, amount?: number) => {
    const item = order.order_items[index];
    const refund_amount = amount ?? Number(item.unit_price) * quantity;
    return prisma.refunds.create({
      data: {
        order_id: order.id, payment_id: order.payments[0].id, amount: refund_amount, subtotal_refund: refund_amount,
        state: 'completed',
        refund_items: { create: { order_item_id: item.id, quantity, refund_amount } },
      },
    });
  };

  const setState = (order: { id: number }, state: 'cancelled' | 'finished') =>
    prisma.orders.update({ where: { id: order.id }, data: { state } });
  const evaluate = (order: { id: number }) => ledger.evaluate({ type: 'order', id: order.id });

  /** Suma del libro, copia del avance, premios y sellos por venta. */
  const card = async (w: World) => {
    const account = await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: w.account_id } });
    const { _sum } = await prisma.loyalty_ledger.aggregate({
      where: { account_id: w.account_id }, _sum: { stamps: true },
    });
    const rewards = await prisma.loyalty_rewards.findMany({
      where: { account_id: w.account_id }, orderBy: { id: 'asc' },
    });
    expect(account.stamps_balance).toBe(_sum.stamps ?? 0);
    return { balance: account.stamps_balance, cycle_no: account.cycle_no, rewards: rewards.map((r) => r.status) };
  };
  const stampsOf = async (order: { id: number }) =>
    (
      await prisma.loyalty_ledger.aggregate({
        where: { source_type: 'order', source_id: order.id }, _sum: { stamps: true },
      })
    )._sum.stamps ?? 0;
  const rowsOf = (w: World) => prisma.loyalty_ledger.count({ where: { account_id: w.account_id } });

  /** Deja la tarjeta en `stamps` con compras de días anteriores. */
  const fill = async (w: World, stamps: number) => {
    const orders: Order[] = [];
    for (let n = 0; n < stamps; n++) {
      const order = await sell(w, 30_000, { paid_at: day(-30 + n) });
      await evaluate(order);
      orders.push(order);
    }
    return orders;
  };

  describe('los 14 ejemplos del plan', () => {
    it('1, 6 y 7 · $30.000 da un sello; sin la limonada se conserva y sin la hamburguesa se pierde', async () => {
      const w = await world();
      const lines = [{ price: 22_000 }, { price: 8_000 }];
      const [keeps, loses] = [await sell(w, 30_000, { lines }), await sell(w, 30_000, { lines, paid_at: day(1) })];
      expect(await evaluate(keeps)).toEqual({ account_id: w.account_id, stamps: 1, reason: null, balance: 1 });
      expect(await evaluate(loses)).toMatchObject({ stamps: 1, balance: 2 });

      await giveBack(keeps, 1);
      expect(await evaluate(keeps)).toMatchObject({ stamps: 1, balance: 2 });
      await giveBack(loses, 0);
      expect(await evaluate(loses)).toMatchObject({ stamps: 0, reason: 'below_minimum', balance: 1 });
      expect(await stampsOf(loses)).toBe(0);
    });

    it('2, 8 y 9 · $12.000, $14.000 con envío y $18.000 con cupón de $4.000 no llegan a la mínima', async () => {
      const w = await world();
      const small = await sell(w, 12_000);
      const shipped = await sell(w, 14_000, { pays: [{ amount: 20_000 }], order: { shipping_cost: 6_000, grand_total: 20_000 } });
      const coupon = await sell(w, 18_000, { pays: [{ amount: 14_000 }], order: { discount_amount: 4_000, grand_total: 14_000 } });
      for (const order of [small, shipped, coupon]) {
        expect(await evaluate(order)).toMatchObject({ stamps: 0, reason: 'below_minimum', balance: 0 });
      }
      const saved = await prisma.loyalty_evaluations.findMany({
        where: { account_id: w.account_id }, orderBy: { source_id: 'asc' },
      });
      expect(saved.map((row) => Number(row.qualifying_amount))).toEqual([12_000, 14_000, 14_000]);
    });

    it('3 · a las 12:00 suma 1 y a las 14:00 no', async () => {
      const w = await world();
      await evaluate(await sell(w, 30_000));
      expect(await evaluate(await sell(w, 25_000, { paid_at: at(2) }))).toMatchObject({ stamps: 0, reason: 'cooldown' });
    });

    it('4 · dos pagos de la misma venta: un sello, y solo cuando está completa', async () => {
      const w = await world();
      const order = await sell(w, 30_000, { pays: [{ amount: 20_000 }], order: { remaining_balance: 10_000 } });
      expect(await evaluate(order)).toMatchObject({ stamps: 0, reason: 'not_paid' });
      await prisma.payments.create({ data: { order_id: order.id, amount: 10_000, state: 'succeeded', paid_at: at(1) } });
      await prisma.orders.update({ where: { id: order.id }, data: { remaining_balance: 0 } });
      expect(await evaluate(order)).toMatchObject({ stamps: 1, balance: 1 });
      expect(await rowsOf(w)).toBe(1);
    });

    it('5 · crédito de $100.000: el sello llega con el tercer abono', async () => {
      const w = await world();
      const order = await sell(w, 100_000, { pays: [], order: { payment_form: '2', remaining_balance: 100_000 } });
      const seen = [(await evaluate(order))!.stamps];
      let paid = 0;
      for (const amount of [40_000, 40_000, 20_000]) {
        paid += amount;
        await prisma.payments.create({ data: { order_id: order.id, amount, state: 'succeeded', paid_at: day(paid / 20_000) } });
        await prisma.orders.update({ where: { id: order.id }, data: { total_paid: paid, remaining_balance: 100_000 - paid } });
        seen.push((await evaluate(order))!.stamps);
      }
      expect(seen).toEqual([0, 0, 0, 1]);
    });

    it('10 · 1 por cada $20.000: $65.000 da 3 y devolver $30.000 escribe −2', async () => {
      const w = await world({ earn_mode: 'amount', amount_per_stamp: 20_000, max_stamps_per_sale: 10 });
      const order = await sell(w, 65_000, { lines: [{ price: 30_000 }, { price: 35_000 }] });
      expect(await evaluate(order)).toMatchObject({ stamps: 3, balance: 3 });
      await giveBack(order, 0);
      expect(await evaluate(order)).toMatchObject({ stamps: 1, balance: 1 });
      const rows = await prisma.loyalty_ledger.findMany({ where: { account_id: w.account_id }, orderBy: { id: 'asc' } });
      expect(rows.map((row) => [row.kind, row.stamps])).toEqual([['purchase', 3], ['reversal', -2]]);
    });

    it('11 y 12 · completa, gana el premio y queda en 0; al anular esa compra vuelve a 7 de 8', async () => {
      const w = await world();
      await fill(w, 7);
      const last = await sell(w, 30_000);
      expect(await evaluate(last)).toMatchObject({ stamps: 1, balance: 0 });
      expect(await card(w)).toEqual({ balance: 0, cycle_no: 2, rewards: ['available'] });

      await setState(last, 'cancelled');
      expect(await evaluate(last)).toMatchObject({ stamps: 0, reason: 'sale_void', balance: 7 });
      expect(await card(w)).toEqual({ balance: 7, cycle_no: 1, rewards: ['voided'] });

      await setState(last, 'finished');
      await evaluate(last);
      expect(await card(w)).toEqual({ balance: 0, cycle_no: 2, rewards: ['voided', 'available'] });
    });

    it.each(['used', 'reserved'])('13 · con el premio %s, anular esa compra deja −1', async (status) => {
      const w = await world();
      await fill(w, 7);
      const last = await sell(w, 30_000);
      await evaluate(last);
      await prisma.loyalty_rewards.updateMany({ where: { account_id: w.account_id }, data: { status } });
      await setState(last, 'cancelled');
      await evaluate(last);
      expect(await card(w)).toEqual({ balance: -1, cycle_no: 2, rewards: [status] });

      if (status !== 'reserved') return;
      // La otra cuenta suelta el premio: queda anulado, no disponible.
      await prisma.loyalty_rewards.updateMany({ where: { account_id: w.account_id }, data: { status: 'available' } });
      await evaluate(last);
      expect(await card(w)).toEqual({ balance: 7, cycle_no: 1, rewards: ['voided'] });
    });

    it('14 · doble sello: 2, solo para quien lo recibió y mientras duró', async () => {
      const w = await world();
      const benefit = await prisma.loyalty_benefits.create({
        data: {
          program_id: w.program_id, store_id: w.store_id, kind: 'double_stamp', multiplier: 2,
          starts_at: at(-1), ends_at: at(1), accounts: { create: { account_id: w.account_id } },
        },
      });
      const order = await sell(w, 30_000);
      expect(await evaluate(order)).toMatchObject({ stamps: 2, balance: 2 });
      expect(await evaluate(await sell(w, 30_000, { paid_at: day(1) }))).toMatchObject({ stamps: 1, balance: 3 });
      // Cerrar la campaña antes no le quita el doble a una venta que ya lo tuvo.
      await prisma.loyalty_benefits.update({ where: { id: benefit.id }, data: { ends_at: at(-0.5) } });
      expect(await evaluate(order)).toMatchObject({ stamps: 2, balance: 3 });
    });
  });

  describe('crédito: solo cuenta lo que se pagó', () => {
    const BY_AMOUNT: Rules = { earn_mode: 'amount', amount_per_stamp: 20_000, max_stamps_per_sale: 10, min_purchase: 0 };
    const credit = (total_paid: number, remaining_balance: number) => ({
      order: { payment_form: '2', total_paid, remaining_balance },
    });
    const returnMoney = (order: Order, amount: number, over: Partial<Prisma.refundsUncheckedCreateInput> = {}) =>
      prisma.refunds.create({
        data: { order_id: order.id, payment_id: order.payments[0].id, amount, state: 'completed', ...over },
      });

    it.each([
      [10_000, 0],
      [60_000, 3],
    ])('una nota por lo no entregado deja pagados $%i de $100.000: %i sellos', async (paid, stamps) => {
      const w = await world(BY_AMOUNT);
      const order = await sell(w, 100_000, { pays: [{ amount: paid }], ...credit(paid, 100_000 - paid) });
      expect(await evaluate(order)).toMatchObject({ stamps: 0, reason: 'not_paid' });
      // Lo que hace `applyReturnNotePart`: baja el saldo, no el total ni las líneas.
      await prisma.orders.update({ where: { id: order.id }, data: { remaining_balance: 0 } });
      expect(await evaluate(order)).toMatchObject({ stamps });
      const saved = await prisma.loyalty_evaluations.findFirstOrThrow({ where: { source_type: 'order', source_id: order.id } });
      expect(Number(saved.qualifying_amount)).toBe(paid);
    });

    it('una cuota condonada no da sellos, y el abono de Cuentas por cobrar sí', async () => {
      const w = await world(BY_AMOUNT);
      const order = await sell(w, 100_000, { pays: [{ amount: 20_000 }], ...credit(60_000, 0) });
      await raw.order_installments.create({
        data: {
          order_id: order.id, installment_number: 1, amount: 40_000, capital_amount: 40_000, remaining_balance: 0,
          due_date: NOON, state: 'forgiven',
        },
      });
      await prisma.accounts_receivable.create({
        data: {
          store_id: w.store_id, organization_id, customer_id: w.customer_id, source_type: 'credit_sale',
          source_id: order.id, original_amount: 80_000, paid_amount: 40_000, cancelled_amount: 40_000, balance: 0,
          issue_date: NOON, due_date: NOON, status: 'paid',
          ar_payments: { create: { amount: 40_000, payment_date: at(1) } },
        },
      });
      expect(await evaluate(order)).toMatchObject({ stamps: 3 });
    });

    it('los intereses pagados no suman', async () => {
      const w = await world(BY_AMOUNT);
      const order = await sell(w, 100_000, {
        pays: [{ amount: 120_000 }],
        order: { payment_form: '2', total_paid: 120_000, remaining_balance: 0, total_with_interest: 120_000 },
      });
      expect(await evaluate(order)).toMatchObject({ stamps: 5 });
    });

    it('lo reembolsado no se resta dos veces', async () => {
      const w = await world(BY_AMOUNT);
      const lines = [{ price: 60_000 }, { price: 40_000 }];
      const order = await sell(w, 100_000, { lines, pays: [{ amount: 80_000 }], ...credit(80_000, 0) });
      // De los $40.000 no entregados, $20.000 no se debían y $20.000 se le devolvieron.
      await giveBack(order, 1, 1, 20_000);
      expect(await evaluate(order)).toMatchObject({ stamps: 3 });
    });

    it('un abono que no llegó, devuelto y pagado de nuevo, da el sello', async () => {
      const w = await world(BY_AMOUNT);
      const order = await sell(w, 100_000, { ...credit(100_000, 0) });
      await raw.payment_validation_records.create({
        data: {
          store_id: w.store_id, source_type: 'order_payment', source_id: order.payments[0].id,
          status: 'rejected', collected: true,
        },
      });
      expect(await evaluate(order)).toMatchObject({ stamps: 0, reason: 'not_paid' });
      // Lo que deja `addReturnedChargeToBalance`: el pago dice cuánto se volvió a deber.
      await returnMoney(order, 100_000, { order_effect: 'owed' });
      await prisma.payments.update({
        where: { id: order.payments[0].id }, data: { gateway_response: { given_back_amount: 100_000 } },
      });
      await prisma.payments.create({ data: { order_id: order.id, amount: 100_000, state: 'succeeded', paid_at: at(1) } });
      expect(await evaluate(order)).toMatchObject({ stamps: 5 });
    });
  });

  it('evaluar dos veces no escribe nada nuevo', async () => {
    const w = await world();
    const orders = await fill(w, 8);
    const before = await rowsOf(w);
    for (const order of [...orders, ...orders]) await evaluate(order);
    expect(await rowsOf(w)).toBe(before);
    expect(await card(w)).toEqual({ balance: 0, cycle_no: 2, rewards: ['available'] });
  });

  it('20 evaluaciones a la vez dan un sello', async () => {
    const w = await world();
    const order = await sell(w, 30_000);
    await Promise.all(Array.from({ length: 20 }, () => evaluate(order)));
    expect(await rowsOf(w)).toBe(1);
    expect((await card(w)).balance).toBe(1);
  });

  it('20 a la vez de la compra que completa: un solo premio del ciclo', async () => {
    const w = await world({ cooldown_minutes: 0 });
    await fill(w, 6);
    const orders = [await sell(w, 30_000), await sell(w, 30_000), await sell(w, 30_000)];
    await Promise.all(Array.from({ length: 20 }, (_, n) => evaluate(orders[n % 3])));
    expect(await card(w)).toEqual({ balance: 1, cycle_no: 2, rewards: ['available'] });
  });

  it('devolver mientras se evalúa deja 0 sellos: la venta se lee con el turno tomado', async () => {
    const w = await world();
    const order = await sell(w, 30_000);
    await db.query('BEGIN');
    await db.query('SELECT id FROM loyalty_accounts WHERE id = $1 FOR UPDATE', [w.account_id]);
    const evaluating = evaluate(order);
    // Ya leyó la venta pagada y espera el turno de la tarjeta.
    for (let waiting = 0; waiting === 0; ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const { rows } = await db.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%loyalty_accounts%'`,
      );
      waiting = rows[0].n;
    }
    await setState(order, 'cancelled');
    await db.query('COMMIT');
    expect(await evaluating).toMatchObject({ stamps: 0, reason: 'sale_void', balance: 0 });
    expect(await rowsOf(w)).toBe(0);
  });

  describe('la espera entre sellos', () => {
    it('A 12:00 da 1 y B 14:00 da 0; al anular A, B pasa a 1, y al volver A, B vuelve a 0', async () => {
      const w = await world();
      const [a, b] = [await sell(w, 30_000), await sell(w, 25_000, { paid_at: at(2) })];
      // El aviso de B llega primero.
      await evaluate(b);
      await evaluate(a);
      expect([await stampsOf(a), await stampsOf(b)]).toEqual([1, 0]);

      await setState(a, 'cancelled');
      await evaluate(a);
      expect([await stampsOf(a), await stampsOf(b)]).toEqual([0, 1]);
      await setState(a, 'finished');
      await evaluate(a);
      expect([await stampsOf(a), await stampsOf(b)]).toEqual([1, 0]);
    });

    it('recalcula en cadena: 12:00, 14:00, 17:00 y 20:00', async () => {
      const w = await world();
      const orders: Order[] = [];
      for (const hours of [0, 2, 5, 8]) orders.push(await sell(w, 30_000, { paid_at: at(hours) }));
      for (const order of orders) await evaluate(order);
      const stamps = () => Promise.all(orders.map(stampsOf));
      expect(await stamps()).toEqual([1, 0, 1, 0]);
      await setState(orders[0], 'cancelled');
      await evaluate(orders[0]);
      expect(await stamps()).toEqual([0, 1, 0, 1]);
    });
  });

  it('con los avisos en cualquier orden, la tarjeta queda igual', async () => {
    // Semilla fija: si falla, falla siempre igual.
    let seed = 7;
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const outcomes = new Set<string>();
    for (let round = 0; round < 8; round++) {
      const w = await world({ stamps_required: 3, welcome_stamps: 0 });
      const orders: Order[] = [];
      for (const hours of [0, 2, 5, 30, 33, 60, 90, 120]) {
        orders.push(await sell(w, 30_000, { paid_at: at(hours) }));
      }
      // Cada venta avisa dos veces y dos se anulan entre un aviso y el otro.
      const notices = [...orders, ...orders].sort(() => random() - 0.5);
      const cancelAt = Math.floor(random() * notices.length);
      for (const [index, order] of notices.entries()) {
        if (index === cancelAt) for (const n of [0, 5]) await setState(orders[n], 'cancelled');
        await evaluate(order);
      }
      for (const n of [5, 0]) await evaluate(orders[n]);
      const { balance, rewards } = await card(w);
      outcomes.add(JSON.stringify({
        balance, rewards: rewards.filter((status) => status !== 'voided'),
        stamps: await Promise.all(orders.map(stampsOf)),
      }));
    }
    // 2 h, 30 h, 90 h y 120 h: 4 sellos, un premio y sobra 1.
    expect([...outcomes]).toEqual([
      JSON.stringify({ balance: 1, rewards: ['available'], stamps: [0, 1, 0, 1, 0, 0, 1, 1] }),
    ]);
  });

  it('por producto: solo los elegidos, y la unidad en $0 no cuenta', async () => {
    const w = await world({ earn_mode: 'product', min_purchase: 0, max_stamps_per_sale: 5 });
    const [burger, soda] = await Promise.all(
      ['Hamburguesa', 'Gaseosa'].map((name) =>
        prisma.products.create({
          data: { store_id: w.store_id, name, slug: `${name}-${run}-${w.store_id}`, base_price: 22_000 },
        }),
      ),
    );
    await prisma.loyalty_program_items.create({ data: { version_id: w.version_id, product_id: burger.id } });
    const order = await sell(w, 68_000, {
      lines: [{ price: 22_000, quantity: 3, product_id: burger.id }, { price: 2_000, product_id: soda.id }],
    });
    expect(await evaluate(order)).toMatchObject({ stamps: 3 });
    await giveBack(order, 0);
    expect(await evaluate(order)).toMatchObject({ stamps: 2 });

    const free = await sell(w, 2_000, {
      paid_at: day(1),
      lines: [{ price: 0, product_id: burger.id }, { price: 2_000, product_id: soda.id }],
    });
    expect(await evaluate(free)).toMatchObject({ stamps: 0, reason: 'no_products' });
  });

  it.each([
    ['primero la pagada', [22_000, 0]],
    ['primero la del premio', [0, 22_000]],
  ])('el premio descuenta su línea en $0, no la hamburguesa pagada: %s', async (_, prices) => {
    const w = await world({ earn_mode: 'product', min_purchase: 0, reward_type: 'product', reward_value: null });
    const burger = await prisma.products.create({
      data: { store_id: w.store_id, name: 'Hamburguesa', slug: `linea-${run}-${w.store_id}`, base_price: 22_000 },
    });
    await prisma.loyalty_program_items.create({ data: { version_id: w.version_id, product_id: burger.id } });
    const order = await sell(w, 22_000, { lines: prices.map((price) => ({ price, product_id: burger.id })) });
    await prisma.loyalty_rewards.create({
      data: {
        organization_id, account_id: w.account_id, program_version_id: w.version_id, cycle_no: 90, source: 'manual',
        earned_store_id: w.store_id, reward_type: 'product', product_id: burger.id, status: 'used', order_id: order.id,
      },
    });
    expect(await evaluate(order)).toMatchObject({ stamps: 1 });
  });

  it('una transferencia «No llegó» quita el sello, y al revertirlo vuelve', async () => {
    const w = await world();
    const order = await sell(w, 30_000, { pays: [{ amount: 10_000 }, { amount: 20_000 }] });
    expect(await evaluate(order)).toMatchObject({ stamps: 1 });
    const record = await raw.payment_validation_records.create({
      data: {
        store_id: w.store_id, source_type: 'order_payment', source_id: order.payments[1].id,
        status: 'rejected', collected: true,
      },
    });
    expect(await evaluate(order)).toMatchObject({ stamps: 0, reason: 'not_paid', balance: 0 });
    await raw.payment_validation_records.update({ where: { id: record.id }, data: { status: 'pending' } });
    expect(await evaluate(order)).toMatchObject({ stamps: 1, balance: 1 });
  });

  it('un separado da sello al completarse', async () => {
    const w = await world();
    const { id: product_id } = await prisma.products.create({
      data: { store_id: w.store_id, name: 'Bolso', slug: `bolso-${run}`, base_price: 80_000 },
    });
    const plan = await prisma.layaway_plans.create({
      data: {
        store_id: w.store_id, customer_id: w.customer_id, plan_number: `P-${run}`, total_amount: 80_000,
        remaining_amount: 80_000, num_installments: 2,
        layaway_items: { create: { product_id, product_name: 'Bolso', quantity: 1, unit_price: 80_000, subtotal: 80_000 } },
      },
    });
    const source: LoyaltySource = { type: 'layaway', id: plan.id };
    expect(await ledger.evaluate(source)).toMatchObject({ stamps: 0, reason: 'not_paid' });
    await prisma.layaway_plans.update({
      where: { id: plan.id }, data: { state: 'completed', remaining_amount: 0, completed_at: NOON },
    });
    expect(await ledger.evaluate(source)).toMatchObject({ stamps: 1, balance: 1 });
  });

  describe('a quién le toca el sello', () => {
    it('poner el cliente después de pagar no da sello', async () => {
      const w = await world();
      const order = await sell(w, 30_000);
      await raw.order_events.create({
        data: {
          store_id: w.store_id, order_id: order.id, event_type: 'customer_changed', actor_source: 'http',
          payload: { from_customer_id: null, to_customer_id: w.customer_id }, created_at: at(1),
        },
      });
      expect(await evaluate(order)).toEqual({ account_id: null, stamps: 0, reason: 'no_customer', balance: null });
    });

    it('cambiar el cliente de una venta ya sellada no mueve el sello', async () => {
      const w = await world();
      const order = await sell(w, 30_000);
      await evaluate(order);
      await prisma.orders.update({ where: { id: order.id }, data: { customer_id: await newCustomer() } });
      expect(await evaluate(order)).toMatchObject({ account_id: w.account_id, stamps: 1, balance: 1 });
    });

    it('una compra anterior a la tarjeta no cuenta, salvo que se inscriba desde esa compra', async () => {
      const w = await world();
      await prisma.loyalty_accounts.update({ where: { id: w.account_id }, data: { created_at: at(1) } });
      const order = await sell(w, 30_000);
      expect(await evaluate(order)).toMatchObject({ stamps: 0, reason: 'before_card' });
      await prisma.loyalty_cards.create({
        data: {
          account_id: w.account_id, token_hash: `${w.account_id}`.padStart(64, '0'), token_enc: 'x',
          scan_code: `VXF${w.account_id}`, created_via: 'checkout', orders: { create: { order_id: order.id } },
        },
      });
      expect(await evaluate(order)).toMatchObject({ stamps: 1, balance: 1 });
    });

    it('sin tarjeta queda dicho el motivo, y no toca el libro', async () => {
      const w = await world();
      const order = await sell({ ...w, customer_id: await newCustomer() }, 30_000);
      expect(await evaluate(order)).toMatchObject({ reason: 'no_card' });
      expect(await evaluate(order)).toMatchObject({ reason: 'no_card' });
      expect(await prisma.loyalty_evaluations.findMany({ where: { source_id: order.id } })).toEqual([
        expect.objectContaining({ status: 'skipped', reason_code: 'no_card', account_id: null }),
      ]);
    });
  });

  it('cambiar las reglas no toca la tarjeta empezada: las nuevas llegan al completarla', async () => {
    const w = await world({ stamps_required: 3 });
    const first = await fill(w, 2);
    const strict = await prisma.loyalty_program_versions.create({
      data: {
        program_id: w.program_id, version: 2, earn_mode: 'purchase', min_purchase: 50_000, stamps_required: 5,
        reward_type: 'percent', reward_value: 10, claim_days: 30,
      },
    });
    await prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { current_version_id: strict.id } });
    await evaluate(await sell(w, 30_000));
    expect(await card(w)).toEqual({ balance: 0, cycle_no: 2, rewards: ['available'] });
    expect(await evaluate(await sell(w, 30_000, { paid_at: day(1) }))).toMatchObject({ reason: 'below_minimum' });
    // Las ventas ya medidas conservan las reglas con que se midieron.
    expect(await evaluate(first[0])).toMatchObject({ stamps: 1, balance: 0 });
  });

  it('con el programa en pausa no hay sellos nuevos, pero anular sí los quita', async () => {
    const w = await world();
    const [order] = await fill(w, 1);
    await prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { status: 'paused' } });
    const during = await sell(w, 30_000);
    expect(await evaluate(during)).toMatchObject({ stamps: 0, reason: 'program_inactive' });
    await setState(order, 'cancelled');
    expect(await evaluate(order)).toMatchObject({ stamps: 0, balance: 0 });
    await prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { status: 'active' } });
    expect(await evaluate(during)).toMatchObject({ stamps: 0, reason: 'program_inactive' });
  });

  it('lo pagado antes de pausar conserva su sello aunque se mida después; lo de la pausa no', async () => {
    const w = await world();
    const pay = (days: number) => sell(w, 30_000, { paid_at: day(days) });
    const [before, during, after] = [await pay(1), await pay(3), await pay(5)];
    const change = (data: Prisma.loyalty_programsUncheckedUpdateInput) =>
      prisma.loyalty_programs.update({ where: { id: w.program_id }, data });
    await change({ status: 'paused', paused_at: day(2) });
    expect(await evaluate(before)).toMatchObject({ stamps: 1, balance: 1 });
    await change({ status: 'active', resumed_at: day(4) });
    expect(await evaluate(during)).toMatchObject({ stamps: 0, reason: 'program_inactive' });
    expect(await evaluate(after)).toMatchObject({ stamps: 1, balance: 2 });
  });

  it('«Termina» al completar: no da más sellos, y si se anula el premio entran las que esperaban', async () => {
    const w = await world({ stamps_required: 3, on_complete: 'stop' });
    const [first] = await fill(w, 3);
    const later = await sell(w, 30_000);
    expect(await evaluate(later)).toMatchObject({ stamps: 0, reason: 'card_full', balance: 0 });
    await setState(first, 'cancelled');
    await evaluate(first);
    expect(await stampsOf(later)).toBe(1);
    expect(await card(w)).toEqual({ balance: 0, cycle_no: 2, rewards: ['voided', 'available'] });
  });

  it('el premio guarda lo prometido y vence a las 11:59 p. m. de la sede', async () => {
    const w = await world({ stamps_required: 3, reward_type: 'product', reward_value: null });
    const product = await prisma.products.create({
      data: { store_id: w.store_id, name: 'Hamburguesa sencilla', slug: `premio-${run}`, base_price: 22_000 },
    });
    const variant = await prisma.product_variants.create({
      data: { product_id: product.id, name: 'Doble', sku: `premio-doble-${run}` },
    });
    await prisma.loyalty_program_versions.update({ where: { id: w.version_id }, data: { reward_product_id: product.id, reward_variant_id: variant.id } });
    await fill(w, 2);
    const last = await sell(w, 30_000);
    await ledger.evaluate({ type: 'order', id: last.id }, NOON);
    const reward = await prisma.loyalty_rewards.findFirstOrThrow({ where: { account_id: w.account_id } });
    expect(reward).toMatchObject({
      product_id: product.id, variant_id: variant.id, product_name: 'Hamburguesa sencilla · Doble', earned_store_id: w.store_id,
      earned_source_type: 'order', earned_source_id: last.id, order_id: null, status: 'available',
    });
    expect(Number(reward.fallback_value)).toBe(22_000);
    expect(reward.expires_at!.toISOString()).toBe('2027-08-05T04:59:59.999Z');
  });

  describe('regalo y vencimientos', () => {
    it('el sello de regalo se da una vez, aunque se pida varias a la vez', async () => {
      const w = await world();
      await Promise.all(Array.from({ length: 5 }, () => ledger.welcome(w.account_id)));
      expect((await card(w)).balance).toBe(1);
    });

    it('si el regalo es el sello que faltaba, entrega el premio de una vez', async () => {
      const w = await world({ stamps_required: 3 });
      const [, last] = await fill(w, 2);
      await ledger.welcome(w.account_id);
      expect(await card(w)).toEqual({ balance: 0, cycle_no: 2, rewards: ['available'] });
      expect(await prisma.loyalty_rewards.findFirst({ where: { account_id: w.account_id } })).toMatchObject({
        earned_source_type: 'order', earned_source_id: last.id, earned_store_id: w.store_id,
      });
    });

    it('un vencimiento no perdona los sellos que ya gastó un premio', async () => {
      const w = await world({ stamps_required: 3, inactivity_months: 1 });
      const orders = await fill(w, 5);
      await prisma.loyalty_rewards.updateMany({ where: { account_id: w.account_id }, data: { status: 'used' } });
      await ledger.expire(w.account_id, new Date('2099-01-01T00:00:00Z'));
      expect((await card(w)).balance).toBe(0);
      // La quinta venció: no queda debiendo. La primera pagó el premio usado: sí.
      await setState(orders[4], 'cancelled');
      expect(await evaluate(orders[4])).toMatchObject({ stamps: 0, balance: 0 });
      await setState(orders[0], 'cancelled');
      expect(await evaluate(orders[0])).toMatchObject({ stamps: 0, balance: -1 });
    });

    it('vence por meses sin comprar; devolver después una compra vencida no deja debiendo', async () => {
      const w = await world({ inactivity_months: 6 });
      const [order] = await fill(w, 3);
      const last_purchase = day(-28);
      const months = (n: number) => new Date(Date.UTC(2027, last_purchase.getUTCMonth() + n, last_purchase.getUTCDate() + 1));
      await ledger.expire(w.account_id, months(5));
      expect((await card(w)).balance).toBe(3);
      await ledger.expire(w.account_id, months(6));
      await ledger.expire(w.account_id, months(6));
      expect((await card(w)).balance).toBe(0);
      expect(await rowsOf(w)).toBe(4);

      await setState(order, 'cancelled');
      await evaluate(order);
      expect((await card(w)).balance).toBe(0);
      await setState(order, 'finished');
      await evaluate(order);
      expect((await card(w)).balance).toBe(0);
    });

    it('un premio sin reclamar vence y ya no se devuelve; uno apartado no vence', async () => {
      const w = await world({ stamps_required: 3 });
      const orders = await fill(w, 3);
      const late = new Date('2099-01-01T00:00:00Z');
      await prisma.loyalty_rewards.updateMany({ where: { account_id: w.account_id }, data: { status: 'reserved' } });
      await ledger.expire(w.account_id, late);
      expect((await card(w)).rewards).toEqual(['reserved']);
      await prisma.loyalty_rewards.updateMany({ where: { account_id: w.account_id }, data: { status: 'available' } });
      await ledger.expire(w.account_id, late);
      await setState(orders[0], 'cancelled');
      await evaluate(orders[0]);
      expect(await card(w)).toEqual({ balance: -1, cycle_no: 2, rewards: ['expired'] });
    });
  });

  it('dos sedes comparten la tarjeta: la espera y el avance son uno solo', async () => {
    const w = await world();
    const branch = await newStore();
    await prisma.loyalty_program_stores.create({
      data: { program_id: w.program_id, store_id: branch, joined_at: LONG_AGO },
    });
    await evaluate(await sell(w, 30_000));
    expect(await evaluate(await sell(w, 30_000, { store_id: branch, paid_at: at(1) }))).toMatchObject({
      reason: 'cooldown', balance: 1,
    });
    expect(await evaluate(await sell(w, 30_000, { store_id: branch, paid_at: day(1) }))).toMatchObject({ balance: 2 });
  });

  it('con la función apagada en Vendix o en la tienda no escribe nada', async () => {
    const w = await world({ inactivity_months: 1 });
    const [sealed] = await fill(w, 1);
    const order = await sell(w, 30_000);
    await setState(sealed, 'cancelled');
    const untouched = async () => {
      expect(await evaluate(order)).toBeNull();
      expect(await evaluate(sealed)).toBeNull();
      expect(await rowsOf(w)).toBe(1);
      expect(await prisma.loyalty_evaluations.count({ where: { store_id: w.store_id } })).toBe(1);
    };
    await prisma.store_loyalty_settings.update({ where: { store_id: w.store_id }, data: { enabled: false } });
    await untouched();
    // Apagada, lo ganado queda guardado: no vence.
    await ledger.welcome(w.account_id);
    await ledger.expire(w.account_id, new Date('2099-01-01T00:00:00Z'));
    expect(await rowsOf(w)).toBe(1);
    await prisma.store_loyalty_settings.update({ where: { store_id: w.store_id }, data: { enabled: true } });
    try {
      await settings.updatePlatform({ enabled: false }, null);
      await untouched();
      await ledger.welcome(w.account_id);
      await ledger.expire(w.account_id, new Date('2099-01-01T00:00:00Z'));
      expect(await rowsOf(w)).toBe(1);
    } finally {
      await settings.updatePlatform({ enabled: true }, null);
    }
    expect(await evaluate(order)).toMatchObject({ stamps: 1 });
  });
});
