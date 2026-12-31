import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Workbook } from 'exceljs';
import { Client } from 'pg';
import { buildReportBuffer } from '@common/reports/report-builder';
import { localDateString } from '@common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { LoyaltyProgramsService } from '../programs/loyalty-programs.service';
import { claimLoyaltyRewardInTx, releaseLoyaltyRewardInTx } from '../rewards/loyalty-reward-claim.util';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { loyaltyResultsSheets, NOT_A_CAUSE } from './loyalty-results.export';
import { LoyaltyResultsService } from './loyalty-results.service';

const TZ = 'America/Bogota';
const DAY = 86_400_000;
const NOW = Date.now();
/** El día de la tienda hace `days` días. */
const day = (days: number) => localDateString(new Date(NOW - days * DAY), TZ);
/** Una hora de ese día en el reloj de la tienda. */
const at = (days: number, time: string) => new Date(`${day(days)}T${time}:00-05:00`);

/**
 * QUI-1492 §17 — Como dueño de una tienda, quiero ver qué dejó la tarjeta y cuánto costó,
 * para decidir si sigue. Cada cifra se compara con una consulta escrita aparte.
 */
describeDestructiveE2E('Resultados de la tarjeta contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const prisma = new GlobalPrismaService();
  const raw = prisma.withoutScope();
  const settings = new LoyaltySettingsService(prisma, { log: jest.fn() } as never);
  const ledger = new LoyaltyLedgerService(prisma, settings, { report: jest.fn() } as never, { announce: jest.fn() } as never);
  const results = new LoyaltyResultsService(
    prisma, new LoyaltyProgramsService(prisma, settings, {} as never, {} as never),
  );
  const db = new Client({ connectionString: process.env.DATABASE_URL?.split('?')[0] });
  let organization_id: number;
  let next = 0;

  beforeAll(async () => {
    assertDisposableDatabase();
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    await db.connect();
    await db.query(
      readFileSync(join(__dirname, '../../../../../prisma/migrations/20270626090000_loyalty_core/migration.sql'), 'utf8'),
    );
    const tag = `resultados-${NOW}`;
    organization_id = (await prisma.organizations.create({ data: { name: tag, slug: tag, email: `${tag}@example.com` } })).id;
  });
  beforeEach(() => settings.updatePlatform({ enabled: true, all_stores: true }, null));
  afterAll(async () => {
    await settings.updatePlatform({ enabled: false, all_stores: false }, null);
    jest.restoreAllMocks();
    await db.end();
    await prisma.$disconnect();
  });

  const person = async (first_name: string) => {
    const key = `r-${NOW}-${++next}`;
    return (
      await prisma.users.create({
        data: {
          organization_id, email: `${key}@example.com`, username: key, password: 'x', first_name, last_name: 'Prueba',
          phone: `302${String(next).padStart(7, '0')}`,
        },
      })
    ).id;
  };
  const shop = async () => {
    const key = `resultados-${NOW}-${++next}`;
    const { id } = await prisma.stores.create({
      data: { name: key, slug: key, organization_id, industries: ['retail'], timezone: TZ },
    });
    await prisma.store_loyalty_settings.create({ data: { store_id: id, enabled: true } });
    return id;
  };
  const program = async (stores: number[], started = at(200, '08:00')) => {
    const { id } = await prisma.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: stores[0], name: 'Club', status: 'active', starts_at: started,
        stores: { create: stores.map((store_id) => ({ store_id, joined_at: started })) },
      },
    });
    const version = await prisma.loyalty_program_versions.create({
      data: {
        program_id: id, version: 1, earn_mode: 'purchase', min_purchase: 10_000, stamps_required: 20,
        welcome_stamps: 0, cooldown_minutes: 0, reward_type: 'fixed', reward_value: 5_000, claim_days: 30,
      },
    });
    await prisma.loyalty_programs.update({ where: { id }, data: { current_version_id: version.id } });
    return { id, version_id: version.id };
  };
  const card = async (club: Awaited<ReturnType<typeof program>>, store_id: number, first_name: string, created_at = at(150, '09:00')) => {
    const customer_id = await person(first_name);
    const { id } = await prisma.loyalty_accounts.create({
      data: {
        organization_id, program_id: club.id, customer_id, cycle_version_id: club.version_id,
        enrolled_store_id: store_id, created_at,
      },
    });
    return { id, customer_id, version_id: club.version_id };
  };
  type Card = Awaited<ReturnType<typeof card>>;

  /** $30.000 más $2.400 de impuesto, pagados en ese momento. */
  const buy = async (
    store_id: number, customer_id: number, when: Date, cashier: number | null = null,
    more: Partial<Prisma.ordersUncheckedCreateInput> = {},
  ) => {
    const order = await prisma.orders.create({
      data: {
        store_id, customer_id, order_number: `R-${NOW}-${++next}`, state: 'finished', created_at: when,
        subtotal_amount: 30_000, tax_amount: 2_400, grand_total: 32_400,
        order_items: { create: { product_name: 'Producto', quantity: 3, unit_price: 10_000, total_price: 30_000 } },
        payments: { create: { amount: 32_400, state: 'succeeded', paid_at: when, collected_by_user_id: cashier } },
        ...more,
      },
      include: { order_items: true },
    });
    await ledger.evaluate({ type: 'order', id: order.id });
    return order;
  };
  /** Vuelve una de las tres unidades. */
  const refundOne = async (order: Awaited<ReturnType<typeof buy>>) => {
    await prisma.refunds.create({
      data: {
        order_id: order.id, amount: 10_800, subtotal_refund: 10_000, tax_refund: 800, state: 'completed',
        refund_items: {
          create: { order_item_id: order.order_items[0].id, quantity: 1, refund_amount: 10_800, tax_amount: 800 },
        },
      },
    });
    await ledger.evaluate({ type: 'order', id: order.id });
  };
  const reward = (of: Card, store_id: number, data: Partial<Prisma.loyalty_rewardsUncheckedCreateInput>) =>
    prisma.loyalty_rewards.create({
      data: {
        organization_id, account_id: of.id, program_version_id: of.version_id, cycle_no: ++next, source: 'manual',
        earned_store_id: store_id, reward_type: 'percent', reward_value: 10, status: 'used', used_store_id: store_id, ...data,
      },
    });
  const read = (store_id: number, from: number, to: number) =>
    results.read(store_id, { date_from: day(from), date_to: day(to) });

  it('con Vendix apagado no responde nada', async () => {
    const store_id = await shop();
    await settings.updatePlatform({ enabled: false }, null);
    await expect(read(store_id, 7, 0)).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });
  });

  it('una tienda sin tarjeta no tiene datos, ni un crecimiento ni un porcentaje', async () => {
    const answer = await read(await shop(), 7, 0);
    expect(answer.has_data).toBe(false);
    expect(answer.summary.came_back.percent).toBeNull();
    expect(answer.summary.growth).toEqual({ rewards: null, sales_amount: null });
    expect(loyaltyResultsSheets(answer).filter(({ informative }) => !informative).every(({ rows }) => !rows.length)).toBe(true);
  });

  it('ventas, sellos, cajeros y actividad inusual: con el día de la tienda y sin lo devuelto', async () => {
    const [store_id, branch] = [await shop(), await shop()];
    const club = await program([store_id, branch]);
    const [ana, beto] = [await card(club, store_id, 'Ana'), await card(club, store_id, 'Beto')];
    const [marta, luis] = [await person('Marta'), await person('Luis')];
    await buy(store_id, ana.customer_id, at(10, '10:00'), marta);
    await buy(store_id, ana.customer_id, at(10, '11:00'), marta);
    // 11:30 de la noche: en UTC ya es el otro día.
    await buy(store_id, ana.customer_id, at(10, '23:30'), luis);
    await refundOne(await buy(store_id, beto.customer_id, at(9, '10:00'), luis));
    const undone = await buy(store_id, beto.customer_id, at(9, '12:00'), luis);
    await prisma.orders.update({ where: { id: undone.id }, data: { state: 'refunded' } });
    await ledger.evaluate({ type: 'order', id: undone.id });
    // No cuentan: sin tarjeta, en otra sede y fuera de las fechas.
    await buy(store_id, await person('Sin tarjeta'), at(9, '10:00'), marta);
    await buy(branch, ana.customer_id, at(9, '10:00'), marta);
    await buy(store_id, ana.customer_id, at(8, '00:10'), marta);

    const answer = await read(store_id, 10, 9);
    const { rows: [alone] } = await db.query(
      `SELECT COUNT(DISTINCT o.id)::int AS sales,
              SUM(o.subtotal_amount - o.discount_amount)
                - (SELECT SUM(r.subtotal_refund) FROM refunds r JOIN orders x ON x.id = r.order_id WHERE x.store_id = $1) AS amount
         FROM orders o JOIN loyalty_accounts a ON a.customer_id = o.customer_id
        WHERE o.store_id = $1 AND o.state = 'finished'
          AND (o.created_at AT TIME ZONE 'UTC' AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3`,
      [store_id, day(10), day(9)],
    );
    expect(answer.summary).toMatchObject({ sales: alone.sales, sales_amount: Number(alone.amount) });
    expect(answer.summary).toMatchObject({ sales: 4, sales_amount: 110_000, active_cards: 2 });

    const { rows: [book] } = await db.query(
      `SELECT SUM(stamps)::int AS stamps FROM loyalty_ledger
        WHERE store_id = $1 AND kind IN ('purchase', 'reversal', 'welcome')
          AND (created_at AT TIME ZONE '${TZ}')::date = $2`,
      [store_id, day(0)],
    );
    expect((await read(store_id, 0, 0)).summary.stamps.total).toBe(book.stamps);

    expect(answer.series.points.map(({ period, sales, sales_amount }) => [period, sales, sales_amount])).toEqual([
      [day(10), 3, 90_000],
      [day(9), 1, 20_000],
    ]);
    expect(answer.cashiers.map(({ name, sales, sales_amount }) => [name, sales, sales_amount])).toEqual([
      ['Marta Prueba', 2, 60_000],
      ['Luis Prueba', 2, 50_000],
    ]);
    expect(answer.unusual).toMatchObject([
      { day: day(10), customer_name: 'Ana Prueba', purchases: 3, stamps: 3, collectors: 'Luis Prueba, Marta Prueba' },
    ]);
    expect(answer.unusual[0].phone).toMatch(/^••• \d{4}$/);
  });

  it('el producto cuesta su costo real, el descuento va aparte y un premio devuelto se resta', async () => {
    const [store_id, branch] = [await shop(), await shop()];
    const club = await program([store_id, branch]);
    const ana = await card(club, store_id, 'Ana');
    const cashier = await person('Marta');
    const product = await prisma.products.create({
      data: { store_id, name: 'Gaseosa', slug: `gaseosa-${NOW}-${++next}`, base_price: 8_000 },
    });
    const prize = await reward(ana, store_id, {
      reward_type: 'product', reward_value: null, product_id: product.id, product_name: 'Gaseosa', status: 'available', used_store_id: null,
    });
    const coupon = await prisma.coupons.create({
      data: {
        store_id, code: `R${NOW}${++next}`, name: 'Premio', discount_type: 'PERCENTAGE', discount_value: 100, max_units: 1,
        applies_to: 'SPECIFIC_PRODUCTS', valid_from: new Date(0), valid_until: at(-30, '00:00'),
        loyalty_reward_id: prize.id, coupon_products: { create: { product_id: product.id } },
      },
    });
    // Dos paquetes de seis: cada botella cuesta $500, así que el paquete regalado cuesta $3.000.
    const sale = await buy(store_id, ana.customer_id, new Date(NOW - 60_000), cashier, {
      subtotal_amount: 16_000, discount_amount: 8_000, tax_amount: 0, grand_total: 8_000,
      order_items: {
        create: {
          product_id: product.id, product_name: 'Gaseosa', quantity: 2, stock_units_consumed: 12, cost_price: 500,
          unit_price: 8_000, total_price: 16_000, discount_amount: 8_000,
        },
      },
      payments: { create: { amount: 8_000, state: 'succeeded', paid_at: new Date(NOW - 60_000) } },
    } as never);
    await prisma.$transaction((tx) =>
      claimLoyaltyRewardInTx(tx as never, {
        coupon_id: coupon.id, order_id: sale.id, user_id: cashier, discount_gross: 8_000, settled: true,
      }),
    );
    const used_at = new Date();
    await reward(ana, store_id, { used_at, used_by: cashier, discount_gross: 4_000 });
    await reward(ana, branch, {
      used_store_id: store_id, used_at, used_by: cashier, reward_type: 'product', product_name: 'Café', discount_gross: 5_000,
    });
    await reward(ana, store_id, { used_at, status: 'credited', reward_type: 'store_credit', reward_value: 7_000 });
    await reward(ana, store_id, { used_store_id: branch, used_at, discount_gross: 1_000 });

    const today = () => results.read(store_id, { date_from: day(1), date_to: localDateString(new Date(), TZ) });
    const answer = await today();
    expect(answer.rewards.map(({ cost }) => cost).sort()).toEqual([3_000, 4_000, 7_000, null].sort());
    expect(answer.summary).toMatchObject({
      rewards: 4, rewards_cost: 14_000, rewards_without_cost: 1, rewards_discount: 17_000,
      from_other_stores: { rewards: 1, cost: null }, given_elsewhere: 1,
    });
    expect(answer.cashiers).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Marta Prueba', rewards: 3, rewards_cost: 7_000, discount: 17_000 }),
      expect.objectContaining({ name: 'Saldo abonado solo', rewards: 1, rewards_cost: 7_000 }),
    ]));

    // El archivo dice lo mismo que la pantalla.
    const sheets = loyaltyResultsSheets(answer);
    const book = new Workbook();
    await book.xlsx.load((await buildReportBuffer({ sheets })) as never);
    expect(book.worksheets.map(({ name }) => name)).toEqual([
      'Resumen', 'Por día', 'Por cajero', 'Premios', 'Actividad inusual', 'Campañas',
    ]);
    const figure = (label: string) => {
      let found: unknown;
      book.getWorksheet('Resumen')!.eachRow((row) => {
        if (row.getCell(1).value === label) found = row.getCell(2).value;
      });
      return found;
    };
    expect(figure('Costo de los premios')).toBe(answer.summary.rewards_cost);
    expect(figure('Valor descontado')).toBe(answer.summary.rewards_discount);
    expect(figure('Premios entregados')).toBe(answer.summary.rewards);
    expect(figure('Vendido a clientes con tarjeta')).toBe(answer.summary.sales_amount);
    const cashiers = book.getWorksheet('Por cajero')!;
    const total = cashiers.getRow(cashiers.rowCount);
    expect([total.getCell(4).value, total.getCell(5).value]).toEqual([4, 14_000]);
    expect(JSON.stringify(sheets)).toContain(NOT_A_CAUSE);

    await prisma.$transaction((tx) => releaseLoyaltyRewardInTx(tx as never, { order_id: sale.id }));
    expect((await today()).summary).toMatchObject({ rewards: 3, rewards_cost: 11_000, rewards_discount: 9_000 });
  });

  it('un abono de Cartera es de quien lo recibió; uno devuelto no cuenta', async () => {
    const store_id = await shop();
    const ana = await card(await program([store_id]), store_id, 'Ana');
    const [marta, luis] = [await person('Marta'), await person('Luis')];
    const abono = async (order_id: number) => {
      const { id } = await prisma.accounts_receivable.create({
        data: {
          store_id, organization_id, customer_id: ana.customer_id, source_type: 'credit_sale', source_id: order_id,
          original_amount: 32_400, balance: 0, issue_date: at(10, '10:00'), due_date: at(0, '10:00'),
        },
      });
      return prisma.ar_payments.create({
        data: { accounts_receivable_id: id, amount: 10_000, payment_date: at(5, '10:00'), created_by: luis },
      });
    };
    await abono((await buy(store_id, ana.customer_id, at(10, '10:00'), marta)).id);
    const second = await buy(store_id, ana.customer_id, at(10, '11:00'), marta);
    const returned = await abono(second.id);
    const cashiers = async () =>
      Object.fromEntries((await read(store_id, 10, 10)).cashiers.map(({ name, sales }) => [name, sales]));
    expect(await cashiers()).toEqual({ 'Luis Prueba': 2 });
    await prisma.refunds.create({
      data: { order_id: second.id, amount: 10_000, state: 'completed', ar_payment_id: returned.id },
    });
    expect(await cashiers()).toEqual({ 'Luis Prueba': 1, 'Marta Prueba': 1 });
  });

  it('un premio usado en la tienda en línea sale «En línea» aunque no diga quién lo usó', async () => {
    const store_id = await shop();
    const ana = await card(await program([store_id]), store_id, 'Ana');
    const cashier = await person('Marta');
    const used_at = at(1, '10:00');
    for (const [channel, used_by] of [
      ['ecommerce', null], ['ecommerce', ana.customer_id], ['ecommerce', cashier], ['pos', null],
    ] as const) {
      const order = await buy(store_id, ana.customer_id, used_at, cashier, { channel });
      await reward(ana, store_id, { order_id: order.id, used_at, used_by, discount_gross: 1_000 });
    }
    const { rewards } = await read(store_id, 1, 1);
    expect(rewards.map(({ cashier: name }) => name).sort()).toEqual(
      ['En línea', 'En línea', 'Marta Prueba', 'Sin registro'],
    );
  });

  it('«volvió en 30 días» mira solo a quien ya tuvo los 30 días, y otro día', async () => {
    const store_id = await shop();
    const club = await program([store_id]);
    const [ana, beto, caro, dani] = [
      await card(club, store_id, 'Ana'), await card(club, store_id, 'Beto'), await card(club, store_id, 'Caro'),
      await card(club, store_id, 'Dani'),
    ];
    await buy(store_id, ana.customer_id, at(45, '10:00'));
    await buy(store_id, ana.customer_id, at(20, '10:00'));
    // El mismo día no es volver, y a los 40 días ya pasó el plazo.
    await buy(store_id, beto.customer_id, at(45, '10:00'));
    await buy(store_id, beto.customer_id, at(45, '18:00'));
    await buy(store_id, caro.customer_id, at(45, '10:00'));
    await buy(store_id, caro.customer_id, at(5, '10:00'));
    // Todavía está a tiempo de volver.
    await buy(store_id, dani.customer_id, at(3, '10:00'));
    const { came_back } = (await read(store_id, 7, 0)).summary;
    expect(came_back).toMatchObject({ cards: 3, returned: 1, percent: 33.33 });
  });

  it('solo compara con antes si la tarjeta ya existía todo ese tiempo', async () => {
    const store_id = await shop();
    const club = await program([store_id]);
    const ana = await card(club, store_id, 'Ana');
    await buy(store_id, ana.customer_id, at(13, '10:00'));
    await buy(store_id, ana.customer_id, at(10, '10:00'));
    await buy(store_id, ana.customer_id, at(9, '10:00'));
    // Del día 10 al 8 son tres días; los tres de antes, del 13 al 11.
    expect((await read(store_id, 10, 8)).summary.growth).toEqual({ rewards: null, sales_amount: 100 });
    // Del 16 al 14 no hubo nada: no hay base.
    expect((await read(store_id, 13, 11)).summary.growth.sales_amount).toBeNull();

    const recent = await shop();
    const young = await program([recent], at(12, '08:00'));
    const beto = await card(young, recent, 'Beto', at(12, '08:30'));
    await buy(recent, beto.customer_id, at(12, '10:00'));
    await buy(recent, beto.customer_id, at(10, '10:00'));
    const answer = await read(recent, 10, 8);
    expect(answer.has_data).toBe(true);
    expect(answer.summary).toMatchObject({ sales: 1, growth: { rewards: null, sales_amount: null } });
  });
});
