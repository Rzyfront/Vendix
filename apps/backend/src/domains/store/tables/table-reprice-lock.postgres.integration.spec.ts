import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { OpenOrderPromotionService } from '../promotions/open-order-promotion.service';
import { TableSessionsService } from './table-sessions.service';

/**
 * QUI-1396 — como mesero, quiero quitar un producto mientras otra persona agrega
 * en la misma mesa, sin que el total quede sin lo que ella agregó.
 *
 * Solo el bloqueo real de la orden muestra que la recotización espera y lee las
 * líneas ya guardadas.
 */
describeDestructiveE2E('Recotizar una mesa mientras otra persona agrega, contra Postgres real (QUI-1396)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let storeId: number;

  const repricer = Object.assign(Object.create(TableSessionsService.prototype), {
    prisma,
    logger: { warn: jest.fn() },
    openOrderPromotion: new OpenOrderPromotionService({
      quoteDiscounts: async () => ({ total_discount: 0, order_promotions_snapshot: [] }),
    } as never),
  });

  const asStaff = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: storeId,
        organization_id: organizationId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /** Espera a que otra conexión quede frenada por un bloqueo de esta base. */
  async function someoneIsWaiting(): Promise<boolean> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const [row] = await db.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      if (row.waiting > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: { name: `Recotiza ${run}`, slug: `recotiza-${run}`, email: `recotiza-${run}@example.com` },
    });
    organizationId = org.id;
    const store = await db.stores.create({
      data: { name: `Recotiza ${run}`, slug: `recotiza-${run}`, organization_id: org.id },
    });
    storeId = store.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('quitar un producto espera al que agrega y guarda el total con las dos cosas', async () => {
    const order = await db.orders.create({
      data: {
        store_id: storeId,
        order_number: `RT-${run}`,
        state: 'draft',
        subtotal_amount: 10_000,
        grand_total: 10_000,
        order_items: {
          create: [{ product_name: 'Almuerzo', quantity: 1, unit_price: 10_000, total_price: 10_000 }],
        },
      },
    });

    let pending: Promise<void> | undefined;
    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id} FOR UPDATE`;
        await tx.order_items.create({
          data: { order_id: order.id, product_name: 'Postre', quantity: 1, unit_price: 5_000, total_price: 5_000 },
        });
        await tx.orders.update({
          where: { id: order.id },
          data: { subtotal_amount: 15_000, grand_total: 15_000 },
        });
        pending = asStaff<void>(() => repricer.repriceOpenAccountAfterItemChange(order.id));
        // Guarda solo cuando la recotización ya está frenada: así el cruce es seguro.
        expect(await someoneIsWaiting()).toBe(true);
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
    await pending;

    const saved = await db.orders.findUniqueOrThrow({ where: { id: order.id } });
    expect(Number(saved.grand_total)).toBe(15_000);
    expect(repricer.logger.warn).not.toHaveBeenCalled();
  });
});
