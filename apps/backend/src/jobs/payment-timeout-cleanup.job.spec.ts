import { PaymentTimeoutCleanupJob } from './payment-timeout-cleanup.job';
import { OrderLineBookingsService } from '../domains/store/reservations/order-line-bookings.service';
import { ServiceAllocationCoordinator } from '../domains/store/reservations/service-allocation-coordinator.service';

describe('PaymentTimeoutCleanupJob', () => {
  function buildJob(opts: { bookings?: any[]; deposits?: any[] } = {}) {
    // QUI-1151: in-memory bookings of the order, mutated by the REAL cascade.
    const bookingRows = (opts.bookings ?? []).map((row) => ({ ...row }));
    const tx = {
      bookings: {
        findMany: jest.fn(async ({ where }: any) =>
          bookingRows.filter((b) => b.store_id === where.store_id && b.order_id === where.order_id && where.status.in.includes(b.status)),
        ),
        findFirst: jest.fn(async ({ where }: any) => bookingRows.find((b) => b.id === where.id) ?? null),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = bookingRows.filter((b) => b.id === where.id && b.store_id === where.store_id && where.status.in.includes(b.status));
          hit.forEach((b) => Object.assign(b, data));
          return { count: hit.length };
        }),
      },
      service_deposits: {
        findMany: jest.fn(async ({ where }: any) =>
          (opts.deposits ?? []).filter((d) => d.store_id === where.store_id && where.booking_id.in.includes(d.booking_id)),
        ),
      },
      service_allocations: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([]),
      stock_reservations: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      stock_levels: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
      orders: {
        update: jest.fn().mockResolvedValue({}),
      },
      payments: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    const prisma = {
      $transaction: jest.fn((callback: any) => callback(tx)),
      orders: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      order_items: { fields: { quantity: 'order_items.quantity' } },
      stock_reservations: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as any;

    const eventEmitter = {
      emit: jest.fn(),
      emitAsync: jest.fn().mockResolvedValue([]),
    } as any;

    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    const orderHistory = { record: jest.fn().mockResolvedValue(null) } as any;

    // The REAL cascade (and allocation release) over the mocked transaction.
    const orderLineBookings = new OrderLineBookingsService(
      new ServiceAllocationCoordinator({} as any, {} as any),
      {} as any,
      eventEmitter,
    );

    const job = new PaymentTimeoutCleanupJob(prisma, eventEmitter, orderHistory, orderLineBookings);
    return { job, prisma, tx, eventEmitter, orderHistory, bookingRows };
  }

  describe('handlePendingPaymentTimeout — selección de pedidos vencidos', () => {
    it('QUI-1160: un pedido de $0 solo de servicios nunca se toma como pago abandonado (no se cancela ni libera su reserva)', async () => {
      const { job, prisma } = buildJob();

      await job.handlePendingPaymentTimeout();

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual(
        {
          NOT: {
            grand_total: { lte: 0 },
            order_items: {
              some: { cancelled_at: null },
              every: {
                OR: [{ cancelled_at: { not: null } }, { products: { product_type: 'service' } }],
              },
            },
          },
        },
      );
      // QUI-1533: el pedido de WhatsApp que registró la tienda no vence, como el de caja.
      expect(where.AND).toContainEqual({ NOT: { channel: 'whatsapp', created_by_user_id: { not: null } } });
      // QUI-1543: pago por acordar por WhatsApp (sin fila de pago) tampoco vence.
      expect(where.AND).toContainEqual({ NOT: { channel: 'whatsapp', payments: { none: {} } } });
      // Lo que ya filtraba sigue igual.
      expect(where.state).toBe('pending_payment');
      expect(where.channel).toEqual({ not: 'pos' });
      expect(where.payments).toEqual({ none: { state: 'succeeded' } });
      expect(where.NOT).toEqual({ delivery_type: 'other', shipping_method_id: null });
    });

    it('datáfono: un pedido pendiente por pagar al recibir o recoger no se cancela a las 2 horas', async () => {
      const { job, prisma } = buildJob();

      await job.handlePendingPaymentTimeout();

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual({
        NOT: {
          payments: {
            some: {
              state: 'pending',
              store_payment_method: { system_payment_method: { type: 'voucher' } },
            },
          },
        },
      });
    });

    it('Addi: un pago que espera su respuesta, o que está en revisión, no se cancela a las 2 horas', async () => {
      const { job, prisma } = buildJob();

      await job.handlePendingPaymentTimeout();

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual({
        NOT: {
          payments: {
            some: {
              state: 'pending',
              store_payment_method: { system_payment_method: { type: 'addi' } },
            },
          },
        },
      });
    });

    it('QUI-1488: una transferencia que cobró la tienda y espera al banco no se cancela a las 2 horas', async () => {
      const { job, prisma } = buildJob();

      await job.handlePendingPaymentTimeout();

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual({
        NOT: {
          payments: {
            some: {
              state: 'pending',
              gateway_response: { path: ['metadata', 'awaiting_bank'], equals: true },
            },
          },
        },
      });
    });

    it('contra entrega: un domicilio por cobrar al entregar no se cancela a las 2 horas, sin importar el canal', async () => {
      const { job, prisma } = buildJob();

      await job.handlePendingPaymentTimeout();

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual({
        NOT: {
          payments: {
            some: {
              state: 'pending',
              store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } },
            },
          },
        },
      });
    });

    it('QUI-1311: una orden que quedó sin ítems activos no se cierra sola', async () => {
      const { job, prisma } = buildJob();

      await job.handlePendingPaymentTimeout();

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual({
        OR: [
          { order_items: { none: {} } },
          {
            order_items: {
              some: {
                cancelled_at: null,
                OR: [{ refunded_qty: null }, { refunded_qty: { lt: 'order_items.quantity' } }],
              },
            },
          },
        ],
      });
    });

    it('QUI-1492: un pedido de $0 por un premio de fidelidad no se cancela; ningún otro de $0 queda por fuera', async () => {
      const { job, prisma } = buildJob();

      await job.handlePendingPaymentTimeout();

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual({ NOT: { grand_total: { lte: 0 }, loyalty_rewards: { some: {} } } });
      expect(where.AND.filter((rule: any) => rule.NOT?.grand_total)).toHaveLength(2);
    });

    it('PR #1683 P2-4: un pedido de $0 con productos (cupón del 100 %) se sigue tomando como antes', async () => {
      const { job, prisma } = buildJob();

      await job.handlePendingPaymentTimeout();

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      // Sin filtro global por total: solo se excluye el $0 cuyas líneas vivas son todas servicios.
      expect(where.grand_total).toBeUndefined();
      expect(where.AND[0].NOT.order_items.every.OR).toContainEqual({ products: { product_type: 'service' } });
    });
  });

  describe('cancelStaleOrder', () => {
    it('registra state_changed con source job dentro de la misma tx que cancela la orden', async () => {
      const { job, tx, orderHistory } = buildJob();

      const order = {
        id: 42,
        order_number: 'ORD-42',
        store_id: 7,
        stores: { organization_id: 3 },
      };

      await (job as any).cancelStaleOrder(order);

      expect(tx.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 42 },
          data: expect.objectContaining({ state: 'cancelled' }),
        }),
      );
      expect(orderHistory.record).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          orderId: 42,
          storeId: 7,
          organizationId: 3,
          type: 'state_changed',
          fromState: 'pending_payment',
          toState: 'cancelled',
          source: 'job',
        }),
      );
    });

    it('avisa a producción tras cancelar para que cancele sus borradores (QUI-995 B2)', async () => {
      const { job, eventEmitter, prisma } = buildJob();

      await (job as any).cancelStaleOrder({
        id: 42,
        order_number: 'ORD-42',
        store_id: 7,
        stores: { organization_id: 3 },
      });

      expect(eventEmitter.emitAsync).toHaveBeenCalledWith('production.sale_cancelled', {
        order_id: 42,
        store_id: 7,
        disposition: 'release',
        reason: 'Pago en línea no completado en 2 horas: cancelación automática',
      });
      expect(eventEmitter.emitAsync.mock.invocationCallOrder[0]).toBeGreaterThan(
        prisma.$transaction.mock.invocationCallOrder[0],
      );
    });

    it('si el aviso a producción falla, la cancelación sigue en pie', async () => {
      const { job, eventEmitter, tx } = buildJob();
      eventEmitter.emitAsync.mockRejectedValueOnce(new Error('boom'));

      await expect(
        (job as any).cancelStaleOrder({ id: 42, order_number: 'ORD-42', store_id: 7, stores: null }),
      ).resolves.toBeUndefined();
      expect(tx.orders.update).toHaveBeenCalled();
    });

    it('sigue cancelando la orden aunque la tienda no tenga organization_id resuelto', async () => {
      const { job, tx, orderHistory } = buildJob();

      const order = {
        id: 43,
        order_number: 'ORD-43',
        store_id: 7,
        stores: null,
      };

      await (job as any).cancelStaleOrder(order);

      expect(orderHistory.record).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          orderId: 43,
          storeId: 7,
          organizationId: undefined,
          type: 'state_changed',
          source: 'job',
        }),
      );
    });
  });

  describe('QUI-1151 — la orden vencida cancela sus reservas', () => {
    const order = { id: 42, order_number: 'ORD-42', store_id: 7, stores: { organization_id: 3 } };
    const reason = 'Pago en línea no completado en 2 horas: cancelación automática';

    it('cancela la reserva con el motivo, libera su estación/profesional y devuelve los cupos del plan', async () => {
      const { job, tx, orderHistory, bookingRows } = buildJob({
        bookings: [
          { id: 1, store_id: 7, order_id: 42, status: 'pending', booking_number: 'BKG-1', product_id: 5, product_variant_id: null, internal_notes: null, product: { requires_station: true }, departure_id: 900, pax_adults: 2, pax_children: 1 },
          { id: 2, store_id: 7, order_id: 42, status: 'completed', booking_number: 'BKG-2', product_id: 5, product_variant_id: null, product: { requires_station: false } },
        ],
      });

      await (job as any).cancelStaleOrder(order);

      expect(bookingRows[0]).toMatchObject({ status: 'cancelled', internal_notes: `Cancelada con la orden ORD-42. Motivo: ${reason}` });
      expect(bookingRows[1].status).toBe('completed');
      expect(tx.service_allocations.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ store_id: 7, booking_id: 1 }),
          data: expect.objectContaining({ state: 'cancelled' }),
        }),
      );
      // Plan seats go back to the departure (3 pax).
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(tx.$executeRaw.mock.calls[0].slice(1)).toEqual(expect.arrayContaining([3, 900]));
      expect(orderHistory.record).toHaveBeenCalledWith(tx, {
        orderId: 42,
        storeId: 7,
        organizationId: 3,
        type: 'bookings_auto_released',
        source: 'job',
        payload: { booking_ids: [1], reason: 'pending_payment_timeout' },
      });
      // Inside the same transaction that cancels the order, after it.
      expect(tx.bookings.updateMany.mock.invocationCallOrder[0]).toBeGreaterThan(tx.orders.update.mock.invocationCallOrder[0]);
    });

    it('una reserva con anticipo se conserva, pero libera su asignación', async () => {
      const { job, tx, orderHistory, bookingRows } = buildJob({
        bookings: [
          { id: 3, store_id: 7, order_id: 42, status: 'confirmed', booking_number: 'BKG-3', product_id: 5, product_variant_id: null, product: { requires_station: true } },
        ],
        deposits: [{ store_id: 7, booking_id: 3 }],
      });

      await (job as any).cancelStaleOrder(order);

      expect(bookingRows[0].status).toBe('confirmed');
      expect(tx.service_allocations.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ store_id: 7, booking_id: 3 }),
          data: expect.objectContaining({ state: 'released' }),
        }),
      );
      expect(orderHistory.record).not.toHaveBeenCalledWith(tx, expect.objectContaining({ type: 'bookings_auto_released' }));
    });

    it('una orden sin reservas no escribe historial de reservas', async () => {
      const { job, tx, orderHistory } = buildJob();

      await (job as any).cancelStaleOrder(order);

      expect(tx.bookings.updateMany).not.toHaveBeenCalled();
      expect(orderHistory.record).toHaveBeenCalledTimes(1);
      expect(orderHistory.record).toHaveBeenCalledWith(tx, expect.objectContaining({ type: 'state_changed' }));
    });
  });
});
