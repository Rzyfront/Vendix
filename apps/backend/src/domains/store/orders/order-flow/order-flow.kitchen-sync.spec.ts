import { OrderFlowService } from './order-flow.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ErrorCodes } from 'src/common/errors';

/**
 * Sincronía cancelado/entregado orden↔cocina (regla del dueño, store Pollo
 * Arabe): entregado y cancelado SIEMPRE iguales entre la orden y el KDS.
 * Cubre R1 (seam desde cocina), R2 (cancelación deja la fila KDS cancelled
 * aunque estuviera delivered) y R4 (no finalizar con platos vivos en cocina).
 */
describe('OrderFlowService — sincronía cancelado/entregado orden↔cocina', () => {
  const ORDER_ID = 9001;
  const ITEM_ID = 9002;
  const TICKET_ID = 9003;
  const STORE_ID = 4;

  const buildService = (opts: {
    order?: Record<string, unknown>;
    item?: Record<string, unknown>;
    latestKti?: { id: number; status: string; kitchen_ticket_id: number } | null;
    ticketRows?: Array<{ status: string }>;
    settledPayment?: boolean;
    activeLines?: Array<Record<string, unknown>>;
  } = {}) => {
    const latestKti =
      opts.latestKti === undefined
        ? { id: 900, status: 'delivered', kitchen_ticket_id: TICKET_ID }
        : opts.latestKti;
    const txMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]),
      kitchen_tickets: {
        findFirst: jest.fn().mockResolvedValue({ status: 'delivered' }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      kitchen_ticket_items: {
        findFirst: jest.fn().mockResolvedValue(latestKti),
        findMany: jest.fn().mockResolvedValue(opts.ticketRows ?? [{ status: 'cancelled' }]),
        update: jest.fn().mockResolvedValue({}),
      },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
      audit_logs: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      inventory_cost_layers: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      payments: {
        findFirst: jest
          .fn()
          .mockResolvedValue(opts.settledPayment ? { id: 55 } : null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      order_items: {
        // Se vuelve a leer con la orden bloqueada (QUI-1440).
        findFirst: jest.fn().mockResolvedValue({ cancelled_at: null, quantity: 1 }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue(
          opts.activeLines ?? [{ id: ITEM_ID }],
        ),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({
          id: ITEM_ID,
          product_id: 1,
          product_variant_id: null,
          quantity: 1,
          stock_units_consumed: null,
          inventory_committed: false,
          inventory_consumed_at_fire: false,
          product_name: 'Pollo',
          products: { product_type: 'physical' },
          cancelled_at: null,
          delivered_at: null,
          kitchen_ticket_items: [
            {
              id: 900,
              status: 'ready',
              kitchen_ticket_id: TICKET_ID,
              kitchen_ticket: { id: TICKET_ID, status: 'ready' },
            },
          ],
          ...(opts.item ?? {}),
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      orders: { findUnique: jest.fn().mockResolvedValue({ state: 'processing' }) },
      payments: { findFirst: jest.fn().mockResolvedValue(opts.settledPayment ? { id: 55 } : null) },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const kitchenFireService = {
      cancelTicketItemInTx: jest.fn().mockResolvedValue('cancelled'),
      emitTicketCancelledEvent: jest.fn().mockResolvedValue(undefined),
      emitTicketUpdatedEvent: jest.fn().mockResolvedValue(undefined),
    };
    const history = { record: jest.fn().mockResolvedValue(undefined) };
    const eventEmitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      eventEmitter as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
        updateStock: jest.fn().mockResolvedValue({}),
        releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      } as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      kitchenFireService as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      history as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      store_id: STORE_ID,
      state: 'processing',
      payments: [],
      stores: { organization_id: 1 },
      ...(opts.order ?? {}),
    });
    return { service, prismaMock, txMock, kitchenFireService, history, eventEmitter };
  };

  describe('R2 — cancelLatestKitchenItemInTx', () => {
    it('fila delivered cuyo ticket queda todo cancelado → fila y ticket cancelled', async () => {
      const { service, txMock } = buildService({ ticketRows: [{ status: 'cancelled' }] });

      const res = await (service as any).cancelLatestKitchenItemInTx(txMock, ORDER_ID, ITEM_ID);

      expect(res).toEqual({ ticketId: TICKET_ID, result: 'cancelled' });
      expect(txMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect(txMock.kitchen_tickets.update).toHaveBeenCalledWith({
        where: { id: TICKET_ID },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
    });

    it('con hermano aún pendiente → solo la fila cambia, ticket intacto (updated)', async () => {
      const { service, txMock } = buildService({
        ticketRows: [{ status: 'cancelled' }, { status: 'pending' }],
      });

      const res = await (service as any).cancelLatestKitchenItemInTx(txMock, ORDER_ID, ITEM_ID);

      expect(res).toEqual({ ticketId: TICKET_ID, result: 'updated' });
      expect(txMock.kitchen_tickets.update).not.toHaveBeenCalled();
    });

    it('con hermanos todos terminales (uno delivered) → ticket queda delivered', async () => {
      const { service, txMock } = buildService({
        ticketRows: [{ status: 'cancelled' }, { status: 'delivered' }],
      });

      const res = await (service as any).cancelLatestKitchenItemInTx(txMock, ORDER_ID, ITEM_ID);

      expect(res?.result).toBe('updated');
      expect(txMock.kitchen_tickets.update).toHaveBeenCalledWith({
        where: { id: TICKET_ID },
        data: expect.objectContaining({ status: 'delivered' }),
      });
    });

    it('fila ya cancelled o sin filas → no escribe (idempotente)', async () => {
      const cancelled = buildService({
        latestKti: { id: 900, status: 'cancelled', kitchen_ticket_id: TICKET_ID },
      });
      expect(
        await (cancelled.service as any).cancelLatestKitchenItemInTx(cancelled.txMock, ORDER_ID, ITEM_ID),
      ).toBeNull();
      expect(cancelled.txMock.kitchen_ticket_items.update).not.toHaveBeenCalled();

      const none = buildService({ latestKti: null });
      expect(
        await (none.service as any).cancelLatestKitchenItemInTx(none.txMock, ORDER_ID, ITEM_ID),
      ).toBeNull();
    });
  });

  describe('QUI-761 — filas expired ceden ante la cancelación del lado orden', () => {
    const expiredPreparedItem = {
      inventory_consumed_at_fire: true,
      products: { product_type: 'prepared' },
      kitchen_ticket_items: [
        {
          id: 900,
          status: 'expired',
          kitchen_ticket_id: TICKET_ID,
          kitchen_ticket: { id: TICKET_ID, status: 'expired' },
        },
      ],
    };

    it('cancelLatestKitchenItemInTx con última fila expired → fila y ticket cancelled', async () => {
      const { service, txMock } = buildService({
        latestKti: { id: 900, status: 'expired', kitchen_ticket_id: TICKET_ID },
        ticketRows: [{ status: 'cancelled' }],
      });

      const res = await (service as any).cancelLatestKitchenItemInTx(txMock, ORDER_ID, ITEM_ID);

      expect(res).toEqual({ ticketId: TICKET_ID, result: 'cancelled' });
      expect(txMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect(txMock.kitchen_tickets.update).toHaveBeenCalledWith({
        where: { id: TICKET_ID },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
    });

    it('con un hermano aún expired → solo la fila cambia y el ticket sigue expired', async () => {
      const { service, txMock } = buildService({
        latestKti: { id: 900, status: 'expired', kitchen_ticket_id: TICKET_ID },
        ticketRows: [{ status: 'cancelled' }, { status: 'expired' }],
      });

      const res = await (service as any).cancelLatestKitchenItemInTx(txMock, ORDER_ID, ITEM_ID);

      expect(res).toEqual({ ticketId: TICKET_ID, result: 'updated' });
      expect(txMock.kitchen_tickets.update).not.toHaveBeenCalled();
    });

    it('excepción P3-4 (1): cancelar el expired con un hermano delivered → la cabecera pasa de expired a delivered', async () => {
      const { service, txMock } = buildService({
        latestKti: { id: 900, status: 'expired', kitchen_ticket_id: TICKET_ID },
        ticketRows: [{ status: 'cancelled' }, { status: 'delivered' }],
      });

      const res = await (service as any).cancelLatestKitchenItemInTx(txMock, ORDER_ID, ITEM_ID);

      expect(res).toEqual({ ticketId: TICKET_ID, result: 'updated' });
      expect(txMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect(txMock.kitchen_tickets.update).toHaveBeenCalledTimes(1);
      expect(txMock.kitchen_tickets.update).toHaveBeenCalledWith({
        where: { id: TICKET_ID },
        data: expect.objectContaining({ status: 'delivered' }),
      });
    });

    it('excepción P3-4 (2): la entrega por despacho (fromDispatch) reescribe la fila expired a delivered', async () => {
      const { service, prismaMock, kitchenFireService } = buildService();
      // r4 P3-4 — filas en memoria y mocks que aplican el `where` real (como
      // `kitchen-ticket-expiry.job.spec.ts`), no respuestas por orden de llamada.
      type Row = { id: number; order_item_id: number; status: string; kitchen_ticket_id: number };
      const rows: Row[] = [
        { id: 900, order_item_id: ITEM_ID, status: 'expired', kitchen_ticket_id: TICKET_ID },
      ];
      const matches = (r: Row, where: any) =>
        (where.id === undefined ||
          (typeof where.id === 'number' ? r.id === where.id : where.id.lt === undefined || r.id < where.id.lt)) &&
        (where.order_item_id === undefined || r.order_item_id === where.order_item_id) &&
        (where.kitchen_ticket_id === undefined || r.kitchen_ticket_id === where.kitchen_ticket_id) &&
        (where.status?.notIn === undefined || !where.status.notIn.includes(r.status));
      prismaMock.kitchen_ticket_items = {
        findFirst: jest.fn(async ({ where }: any) =>
          rows.filter((r) => matches(r, where)).sort((a, b) => b.id - a.id)[0] ?? null,
        ),
        findMany: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where))),
        update: jest.fn(async ({ where, data }: any) => {
          rows.filter((r) => matches(r, where)).forEach((r) => (r.status = data.status));
          return {};
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = rows.filter((r) => matches(r, where));
          hit.forEach((r) => (r.status = data.status));
          return { count: hit.length };
        }),
      };
      prismaMock.kitchen_tickets = {
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      };

      await (service as any).syncKitchenOnOrderItemDelivered(ORDER_ID, ITEM_ID, STORE_ID, {
        fromDispatch: true,
      });

      expect(rows[0].status).toBe('delivered');
      expect(prismaMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'delivered' }),
      });
      expect(prismaMock.kitchen_tickets.update).toHaveBeenCalledWith({
        where: { id: TICKET_ID },
        data: expect.objectContaining({ status: 'delivered' }),
      });
      expect(kitchenFireService.emitTicketUpdatedEvent).toHaveBeenCalledWith(TICKET_ID);
    });

    it('sin despacho, la entrega del lado orden no toca una fila expired', async () => {
      const { service, prismaMock } = buildService();
      prismaMock.kitchen_ticket_items = {
        findFirst: jest.fn().mockResolvedValue({ id: 900, status: 'expired', kitchen_ticket_id: TICKET_ID }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn(),
        findMany: jest.fn(),
      };

      await (service as any).syncKitchenOnOrderItemDelivered(ORDER_ID, ITEM_ID, STORE_ID);

      expect(prismaMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
    });

    it('classifyOrderItemCancellation: plato preparado con última fila expired exige disposición (como ready)', async () => {
      const { service, prismaMock } = buildService({ item: expiredPreparedItem });

      const c = await service.classifyOrderItemCancellation(prismaMock, { id: ORDER_ID }, ITEM_ID);

      expect(c).toEqual(
        expect.objectContaining({
          wasFired: true,
          preparedFired: true,
          isPendingTicket: false,
          requiresCancellationType: true,
          blocked: expect.objectContaining({
            phase: 'cancellation_type',
            message: 'El plato venció sin entregarse: elige reutilizar o desechar los insumos.',
          }),
        }),
      );
    });

    it('classifyOrderItemCancellation: control ready exige la misma disposición', async () => {
      const { service, prismaMock } = buildService({
        item: {
          ...expiredPreparedItem,
          kitchen_ticket_items: [
            { id: 900, status: 'ready', kitchen_ticket_id: TICKET_ID, kitchen_ticket: { id: TICKET_ID, status: 'ready' } },
          ],
        },
      });

      const c = await service.classifyOrderItemCancellation(prismaMock, { id: ORDER_ID }, ITEM_ID);

      expect(c).toEqual(
        expect.objectContaining({
          isPendingTicket: false,
          requiresCancellationType: true,
          blocked: expect.objectContaining({ phase: 'cancellation_type' }),
        }),
      );
    });

    it('classifyOrderItemCancellation: control pending sigue reutilizando sin preguntar', async () => {
      const { service, prismaMock } = buildService({
        item: {
          ...expiredPreparedItem,
          kitchen_ticket_items: [
            { id: 900, status: 'pending', kitchen_ticket_id: TICKET_ID, kitchen_ticket: { id: TICKET_ID, status: 'pending' } },
          ],
        },
      });

      const c = await service.classifyOrderItemCancellation(prismaMock, { id: ORDER_ID }, ITEM_ID);

      expect(c).toEqual(
        expect.objectContaining({
          isPendingTicket: true,
          requiresCancellationType: false,
          resolvedType: 'after_fire_reused',
          blocked: null,
        }),
      );
    });

    it.each([
      ['after_fire_reused', 'reuse'],
      ['after_fire_waste', 'waste'],
    ] as const)(
      'cancelOrderItem de un plato expired con %s → la fila expired queda cancelled y la disposición es %s',
      async (cancellationType, disposition) => {
        const { service, txMock, kitchenFireService } = buildService({
          item: expiredPreparedItem,
          latestKti: { id: 900, status: 'expired', kitchen_ticket_id: TICKET_ID },
          ticketRows: [{ status: 'cancelled' }],
        });
        txMock.order_items.findFirst = jest.fn().mockResolvedValue({ cancelled_at: null });
        txMock.order_items.findMany.mockResolvedValue([{ total_price: 1000, order_item_taxes: [] }]);
        const dispose = jest
          .spyOn(service as any, 'disposeConsumedPreparedLeaves')
          .mockResolvedValue([]);
        jest.spyOn(service as any, 'auditPreparedDispositionInTx').mockResolvedValue(undefined);

        await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se fue', cancellationType);

        // Not the pending path: the KDS row yields via the order↔kitchen sync.
        expect(kitchenFireService.cancelTicketItemInTx).not.toHaveBeenCalled();
        expect(txMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
          where: { id: 900 },
          data: expect.objectContaining({ status: 'cancelled' }),
        });
        expect(txMock.kitchen_tickets.update).toHaveBeenCalledWith({
          where: { id: TICKET_ID },
          data: expect.objectContaining({ status: 'cancelled' }),
        });
        expect(dispose).toHaveBeenCalledWith(
          txMock,
          ORDER_ID,
          ITEM_ID,
          expect.anything(),
          disposition,
          'cliente se fue',
          expect.anything(),
          TICKET_ID,
        );
        expect(kitchenFireService.emitTicketCancelledEvent).toHaveBeenCalledWith(TICKET_ID);
      },
    );

    it('cancelOrderItem de un plato expired sin disposición → bloqueado, no toca cocina', async () => {
      const { service, txMock, kitchenFireService } = buildService({
        item: expiredPreparedItem,
        latestKti: { id: 900, status: 'expired', kitchen_ticket_id: TICKET_ID },
      });

      await expect(service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se fue')).rejects.toBeDefined();

      expect(kitchenFireService.cancelTicketItemInTx).not.toHaveBeenCalled();
      expect(txMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
    });
  });

  describe('R2 — cancelOrderItem / cancelDeliveredOrderItem', () => {
    it('cancelOrderItem con fila KDS delivered (línea aún sin delivered_at) → fila cancelled in-tx + SSE ticket', async () => {
      const { service, txMock, kitchenFireService, eventEmitter } = buildService({
        item: {
          kitchen_ticket_items: [
            {
              id: 900,
              status: 'delivered',
              kitchen_ticket_id: TICKET_ID,
              kitchen_ticket: { id: TICKET_ID, status: 'delivered' },
            },
          ],
        },
      });
      // Los recálculos leen order_items.findMany con `total_price`.
      txMock.order_items.findMany.mockResolvedValue([{ total_price: 1000, order_item_taxes: [] }]);

      await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió');

      expect(txMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect(kitchenFireService.emitTicketCancelledEvent).toHaveBeenCalledWith(TICKET_ID);
      // D9: the station attention showing this account learns about the cancelled line.
      expect(eventEmitter.emit).toHaveBeenCalledWith('order.item_cancelled', {
        store_id: STORE_ID,
        order_id: ORDER_ID,
        order_item_id: ITEM_ID,
      });
    });

    it('cancelDeliveredOrderItem: la línea entregada (fila KDS delivered) deja cocina cancelled y emite SSE', async () => {
      const { service, txMock, kitchenFireService, eventEmitter } = buildService({
        item: {
          delivered_at: new Date('2026-09-20T12:00:00Z'),
          kitchen_ticket_items: [{ kitchen_ticket_id: TICKET_ID }],
        },
      });
      txMock.order_items.findMany.mockResolvedValue([{ total_price: 1000, order_item_taxes: [] }]);

      await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'devolución', 'restock');

      expect(txMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect(kitchenFireService.emitTicketCancelledEvent).toHaveBeenCalledWith(TICKET_ID);
      expect(eventEmitter.emit).toHaveBeenCalledWith('order.item_cancelled', {
        store_id: STORE_ID,
        order_id: ORDER_ID,
        order_item_id: ITEM_ID,
      });
    });
  });

  describe('R4 — no finalizar con platos vivos en cocina', () => {
    it('findLineAwaitingKitchenDelivery devuelve la línea con fila ready/pending y null si todo delivered/cancelled', async () => {
      const blocked = buildService();
      blocked.prismaMock.order_items.findMany.mockResolvedValue([
        { product_name: 'Bandeja', kitchen_ticket_items: [{ status: 'ready' }] },
        { product_name: 'Jugo', kitchen_ticket_items: [{ status: 'delivered' }] },
      ]);
      expect(await (blocked.service as any).findLineAwaitingKitchenDelivery(ORDER_ID)).toBe('Bandeja');

      const clear = buildService();
      clear.prismaMock.order_items.findMany.mockResolvedValue([
        { product_name: 'Bandeja', kitchen_ticket_items: [{ status: 'delivered' }] },
        { product_name: 'Jugo', kitchen_ticket_items: [{ status: 'cancelled' }] },
      ]);
      expect(await (clear.service as any).findLineAwaitingKitchenDelivery(ORDER_ID)).toBeNull();
    });

    it('updateOrderState(finished) con plato sin entregar lanza ORDER_HAS_PENDING_KITCHEN_ITEMS y no escribe el estado', async () => {
      const { service, prismaMock } = buildService();
      prismaMock.order_items.findMany.mockResolvedValue([
        { product_name: 'Bandeja', kitchen_ticket_items: [{ status: 'pending' }] },
      ]);
      prismaMock.orders.update = jest.fn();

      await expect(
        (service as any).updateOrderState(ORDER_ID, 'finished', {}),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code });
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });
  });

  describe('QUI-892 — syncKitchenOnOrderItemDelivered cierra filas superadas', () => {
    it('cancela la fila vieja, recalcula su ticket y emite ticket.updated de ambos', async () => {
      const { service, prismaMock, kitchenFireService } = buildService();
      const OLD_TICKET = 7001;
      // Última fila (ready) -> se entrega; la vieja (otro ticket) queda viva.
      prismaMock.kitchen_ticket_items = {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 900, status: 'ready', kitchen_ticket_id: TICKET_ID })
          .mockResolvedValueOnce({ id: 900, status: 'delivered' }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest
          .fn()
          .mockResolvedValueOnce([{ kitchen_ticket_id: OLD_TICKET }]) // filas viejas
          .mockResolvedValueOnce([{ status: 'cancelled' }]) // recalculo ticket viejo
          .mockResolvedValueOnce([{ status: 'delivered' }]), // filas ticket vigente
      };
      prismaMock.kitchen_tickets = {
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ status: 'delivered' }]),
      };

      await (service as any).syncKitchenOnOrderItemDelivered(ORDER_ID, ITEM_ID, STORE_ID);

      expect(prismaMock.kitchen_ticket_items.updateMany).toHaveBeenCalledWith({
        where: { order_item_id: ITEM_ID, id: { lt: 900 }, status: { notIn: ['delivered', 'cancelled', 'expired'] } },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect(prismaMock.kitchen_tickets.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: OLD_TICKET }, data: expect.objectContaining({ status: 'cancelled' }) }),
      );
      expect(kitchenFireService.emitTicketUpdatedEvent).toHaveBeenCalledWith(OLD_TICKET);
      expect(kitchenFireService.emitTicketUpdatedEvent).toHaveBeenCalledWith(TICKET_ID);
    });
  });

  describe('R1 — seam cancelItemsFromKitchenInTx / isOrderPaidForKitchenCancel', () => {
    const params = (over: Record<string, unknown> = {}) => ({
      orderId: ORDER_ID,
      orderItemIds: [ITEM_ID],
      disposition: 'reuse' as const,
      reason: 'cocina canceló el plato',
      ticketId: TICKET_ID,
      wasPending: false,
      ...over,
    });

    it('marca la línea after_fire_reused, registra item_cancelled source kitchen y recalcula totales sin tocar inventario ni tickets', async () => {
      const { service, txMock, history, kitchenFireService } = buildService();
      txMock.order_items.findMany
        .mockResolvedValueOnce([{ id: ITEM_ID }])
        .mockResolvedValue([{ total_price: 500, order_item_taxes: [] }]);

      await service.cancelItemsFromKitchenInTx(txMock, params());

      expect(txMock.order_items.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [ITEM_ID] }, order_id: ORDER_ID },
        data: expect.objectContaining({ cancellation_type: 'after_fire_reused' }),
      });
      expect(history.record).toHaveBeenCalledWith(
        txMock,
        expect.objectContaining({
          type: 'item_cancelled',
          orderItemId: ITEM_ID,
          payload: expect.objectContaining({ source: 'kitchen' }),
        }),
      );
      expect(txMock.orders.update).toHaveBeenCalled();
      expect(txMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
      expect(kitchenFireService.cancelTicketItemInTx).not.toHaveBeenCalled();
    });

    it.each([
      [[ITEM_ID], true],
      [undefined, undefined],
    ])('QUI-1349 — el historial guarda si el plato ya estaba listo (%j)', async (readyOrderItemIds, ready) => {
      const { service, txMock, history } = buildService();
      txMock.order_items.findMany
        .mockResolvedValueOnce([{ id: ITEM_ID }])
        .mockResolvedValue([]);

      await service.cancelItemsFromKitchenInTx(txMock, params({ readyOrderItemIds }));

      expect(history.record.mock.calls[0][1].payload.kitchen_ready).toBe(ready);
    });

    it('waste → after_fire_waste', async () => {
      const { service, txMock } = buildService();
      txMock.order_items.findMany
        .mockResolvedValueOnce([{ id: ITEM_ID }])
        .mockResolvedValue([]);

      await service.cancelItemsFromKitchenInTx(txMock, params({ disposition: 'waste' }));

      expect(txMock.order_items.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ cancellation_type: 'after_fire_waste' }),
        }),
      );
    });

    it('orden con pago registrado → error de "ya cobrada" y no muta', async () => {
      const { service, txMock } = buildService({ settledPayment: true });

      await expect(service.cancelItemsFromKitchenInTx(txMock, params())).rejects.toMatchObject({
        errorCode: ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE.code,
      });
      expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
    });

    it('QUI-1210 — crédito con abono de Cuentas por Cobrar (sin fila de pago) → rechaza y no muta', async () => {
      const { service, txMock } = buildService({ order: { payment_form: '2', total_paid: 20 } });

      await expect(service.cancelItemsFromKitchenInTx(txMock, params())).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_ITEM_CANCEL_CREDIT_PAID_001.code,
      });
      expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
      expect(txMock.orders.update).not.toHaveBeenCalled();
    });

    it.each([
      ['crédito sin abono', { payment_form: '2', total_paid: 0 }],
      ['contado sin cobrar', { payment_form: '1', total_paid: 0 }],
    ])('QUI-1210 — %s: cancela como antes', async (_label, order) => {
      const { service, txMock } = buildService({ order });
      txMock.order_items.findMany
        .mockResolvedValueOnce([{ id: ITEM_ID }])
        .mockResolvedValue([{ total_price: 500, order_item_taxes: [] }]);

      await service.cancelItemsFromKitchenInTx(txMock, params());

      expect(txMock.order_items.updateMany).toHaveBeenCalledTimes(1);
      expect(txMock.orders.update).toHaveBeenCalled();
    });

    it('isOrderPaidForKitchenCancel refleja el predicado de pagos liquidados', async () => {
      const paid = buildService({ settledPayment: true });
      expect(await paid.service.isOrderPaidForKitchenCancel(ORDER_ID)).toBe(true);
      const unpaid = buildService();
      expect(await unpaid.service.isOrderPaidForKitchenCancel(ORDER_ID, unpaid.txMock)).toBe(false);
    });
  });
});
