import { RequestContextService } from '@common/context/request-context.service';
import { ServiceSessionsService } from './service-sessions.service';
import { resolveLineDestinations } from '../orders/utils/line-destination.loader';
import { reserveSessionLineStock } from './utils/session-order-lines.util';

jest.mock('../orders/utils/line-destination.loader', () => ({
  resolveLineDestinations: jest.fn(),
}));
jest.mock('./utils/session-order-lines.util', () => ({
  ...jest.requireActual('./utils/session-order-lines.util'),
  reserveSessionLineStock: jest.fn(),
}));

/**
 * QUI-1192 — station items follow the table: pending delivery until «Entregar», kitchen dishes go
 * through fire → KDS → ready → deliver. The station only owns its own checks; delivery itself is the
 * shared `OrderFlowService.deliverOrderItem` seam (same as `TableSessionsService.markItemDelivered`).
 */
describe('ServiceSessionsService — entrega y cocina como en mesa (QUI-1192)', () => {
  let service: ServiceSessionsService;
  let prisma: any;
  let orderFlow: { deliverOrderItem: jest.Mock };
  let progress: jest.Mock;
  let loggedEvent: jest.Mock;
  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };
  const resolver = resolveLineDestinations as jest.Mock;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 9, roles: ['admin'], permissions: [] } as any);
    orderFlow = { deliverOrderItem: jest.fn().mockResolvedValue({ id: 200 }) };
    progress = jest.fn().mockResolvedValue({});
    loggedEvent = jest.fn().mockResolvedValue(null);
    emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    prisma = {
      $transaction: jest.fn((fn: any) =>
        fn({
          $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'draft' }]),
          service_progress_events: { create: progress, findFirst: loggedEvent },
        }),
      ),
      service_sessions: { findFirst: jest.fn() },
      order_items: { findFirst: jest.fn() },
      production_orders: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: { findFirst: jest.fn().mockResolvedValue({ state: 'draft' }) },
    };
    service = new ServiceSessionsService(
      prisma, { push: jest.fn() } as any, { getStoreCurrency: jest.fn().mockResolvedValue('COP') } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, orderFlow as any, emitter as any, {} as any,
      { send: jest.fn().mockResolvedValue(null) } as any,
      {} as any,
    );
    jest.spyOn(service as any, 'emit').mockImplementation(() => undefined);
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 30, order: { id: 200 } } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resolver.mockReset();
    (reserveSessionLineStock as jest.Mock).mockReset();
  });

  describe('agregar un ítem lo deja pendiente de entrega (S1.1, S1.4)', () => {
    const buildTx = (product: Record<string, unknown>) => ({
      products: { findFirst: jest.fn().mockResolvedValue({ id: 5, name: 'Hamburguesa', base_price: 30000, track_inventory: false, allow_pos_price_override: false, ...product }) },
      product_variants: { count: jest.fn().mockResolvedValue(0) },
      product_tax_assignments: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { create: jest.fn(({ data }: any) => Promise.resolve({ id: 1, ...data })) },
      service_progress_events: { create: jest.fn() },
    });
    const add = (tx: any) =>
      (service as any).addItemTx(tx, 1, 9, { id: 30, order_id: 200 }, { product_id: 5, quantity: 1 }, new Date());

    it('un plato de cocina en restaurante queda para el KDS, sin entregar ni enviar', async () => {
      resolver.mockResolvedValue([{ destination: 'kds', skip_kds: false }]);
      const tx = buildTx({ product_type: 'prepared' });
      await add(tx);
      expect(resolver).toHaveBeenCalledWith(tx, 1, [{ product_id: 5, product_variant_id: null, quantity: 1, requested: null }], { orderId: 200 });
      const data = tx.order_items.create.mock.calls[0][0].data;
      expect(data).toMatchObject({ skip_kds: false, fulfillment_destination: 'kds', inventory_consumed_at_fire: false });
      expect(data.delivered_at).toBeUndefined();
    });

    it('un producto que sale del stock salta el KDS y queda pendiente de entrega', async () => {
      resolver.mockResolvedValue([{ destination: 'stock', skip_kds: true }]);
      const tx = buildTx({ product_type: 'physical' });
      await add(tx);
      const data = tx.order_items.create.mock.calls[0][0].data;
      expect(data).toMatchObject({ skip_kds: true, fulfillment_destination: 'stock' });
      expect(data.delivered_at).toBeUndefined();
    });

    it('una línea de producción no reserva el producto terminado (igual que la mesa); una de stock sí', async () => {
      resolver.mockResolvedValue([{ destination: 'production', skip_kds: true }]);
      await add(buildTx({ product_type: 'physical', track_inventory: true }));
      expect(reserveSessionLineStock).not.toHaveBeenCalled();
      resolver.mockResolvedValue([{ destination: 'stock', skip_kds: true }]);
      const tx = buildTx({ product_type: 'physical', track_inventory: true });
      await add(tx);
      expect(reserveSessionLineStock).toHaveBeenCalledTimes(1);
      expect((reserveSessionLineStock as jest.Mock).mock.calls[0][1]).toBe(tx);
    });

    it('fuera de restaurante (sin destino) la línea conserva los valores por defecto', async () => {
      resolver.mockResolvedValue([null]);
      const tx = buildTx({ product_type: 'physical' });
      await add(tx);
      const data = tx.order_items.create.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('skip_kds');
      expect(data).not.toHaveProperty('fulfillment_destination');
    });
  });

  describe('deliverItem — botón «Entregar» (S1.2)', () => {
    const activeSession = { id: 30, status: 'paused', order_id: 200 };
    const line = { id: 7, product_name: 'Gaseosa', quantity: 2, service_line_kind: null, cancelled_at: null, delivered_at: null };

    it('delega en el seam compartido de entrega, deja registro y devuelve la atención', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(activeSession);
      prisma.order_items.findFirst.mockResolvedValue(line);
      const result = await service.deliverItem(30, 7);
      expect(prisma.order_items.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7, order_id: 200 } }));
      expect(orderFlow.deliverOrderItem).toHaveBeenCalledWith(200, 7, { from: 'station' });
      expect(progress).toHaveBeenCalledWith({
        data: expect.objectContaining({ store_id: 1, session_id: 30, event_type: 'item_delivered', actor_user_id: 9, public_text: 'Se entregó 2x Gaseosa' }),
      });
      expect((service as any).emit).toHaveBeenCalledWith(1, 30, 'item_delivered', { order_id: 200, item_id: 7 });
      expect(result).toEqual({ id: 30, order: { id: 200 } });
    });

    it('una segunda entrega no duplica el registro (la primera es la que ocurrió)', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(activeSession);
      prisma.order_items.findFirst.mockResolvedValue({ ...line, delivered_at: new Date() });
      loggedEvent.mockResolvedValue({ id: 55 });
      await service.deliverItem(30, 7);
      expect(orderFlow.deliverOrderItem).toHaveBeenCalledWith(200, 7, { from: 'station' });
      // Decided under the order lock from the entries already written, not from a read taken before delivering.
      expect(loggedEvent).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ session_id: 30, event_type: 'item_delivered', metadata: { path: ['order_item_id'], equals: 7 } }) }),
      );
      expect(progress).not.toHaveBeenCalled();
      expect((service as any).emit).not.toHaveBeenCalled();
    });

    it('dos «Entregar» simultáneos: el que llega segundo ve el registro del primero y no duplica', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(activeSession);
      // Both read the line before delivering (delivered_at null); only the log under the lock decides.
      prisma.order_items.findFirst.mockResolvedValue(line);
      loggedEvent.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 55 });
      await Promise.all([service.deliverItem(30, 7), service.deliverItem(30, 7)]);
      expect(progress).toHaveBeenCalledTimes(1);
      expect((service as any).emit).toHaveBeenCalledTimes(1);
    });

    it('si el registro falla, la entrega igual se confirma y un reintento lo escribe', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(activeSession);
      prisma.order_items.findFirst.mockResolvedValue(line);
      progress.mockRejectedValueOnce(new Error('db down'));
      const logSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      await expect(service.deliverItem(30, 7)).resolves.toEqual({ id: 30, order: { id: 200 } });
      expect(logSpy).toHaveBeenCalled();
      // Retry: the line is already delivered, but no entry exists yet → it is logged now.
      prisma.order_items.findFirst.mockResolvedValue({ ...line, delivered_at: new Date() });
      await service.deliverItem(30, 7);
      expect(progress).toHaveBeenCalledTimes(2);
      expect((service as any).emit).toHaveBeenCalledTimes(1);
    });

    it('propaga el rechazo del seam (plato aún no listo en cocina) sin registrar nada', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(activeSession);
      prisma.order_items.findFirst.mockResolvedValue(line);
      orderFlow.deliverOrderItem.mockRejectedValue(new Error('El plato todavía no está listo'));
      await expect(service.deliverItem(30, 7)).rejects.toThrow('El plato todavía no está listo');
      expect(progress).not.toHaveBeenCalled();
    });

    it('no entrega un ítem que no es de la cuenta de esta atención', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(activeSession);
      prisma.order_items.findFirst.mockResolvedValue(null);
      await expect(service.deliverItem(30, 99)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'ORD_ITEM_NOTES_NOT_FOUND_001' }) });
      expect(orderFlow.deliverOrderItem).not.toHaveBeenCalled();
    });

    it('el tiempo de la estación no se entrega', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(activeSession);
      prisma.order_items.findFirst.mockResolvedValue({ ...line, service_line_kind: 'rental' });
      await expect(service.deliverItem(30, 7)).rejects.toMatchObject({ message: 'El tiempo de la estación no se entrega: solo los productos de la cuenta.' });
      expect(orderFlow.deliverOrderItem).not.toHaveBeenCalled();
    });

    it('una atención cerrada no entrega', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ ...activeSession, status: 'completed' });
      await expect(service.deliverItem(30, 7)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'STATION_006' }) });
      expect(orderFlow.deliverOrderItem).not.toHaveBeenCalled();
    });

    it('una atención de otra tienda no existe', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(null);
      await expect(service.deliverItem(30, 7)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'STATION_004' }) });
      expect(prisma.service_sessions.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 30, store_id: 1 } }));
    });
  });

  describe('removeItem — lo enviado a cocina o entregado no se borra (D2)', () => {
    const buildTx = (item: Record<string, unknown>) => {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'draft' }]),
        service_sessions: { findFirst: jest.fn().mockResolvedValue({ settled_at: null }) },
        payments: { findMany: jest.fn().mockResolvedValue([]) },
        order_items: {
          findFirst: jest.fn().mockResolvedValue({ id: 7, product_name: 'Hamburguesa', product_id: 5, quantity: 1, products: null, product_variants: null, delivered_at: null, inventory_consumed_at_fire: false, kitchen_ticket_items: [], ...item }),
          delete: jest.fn(),
        },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, store_id: 1, status: 'open', order_id: 200, settled_at: null });
      return tx;
    };

    it('rechaza quitar un ítem entregado', async () => {
      const tx = buildTx({ delivered_at: new Date() });
      await expect(service.removeItem(30, 7)).rejects.toMatchObject({ message: 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden' });
      expect(tx.order_items.delete).not.toHaveBeenCalled();
    });

    it('rechaza quitar un ítem ya enviado a cocina', async () => {
      const tx = buildTx({ kitchen_ticket_items: [{ id: 3 }] });
      await expect(service.removeItem(30, 7)).rejects.toMatchObject({ message: 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden' });
      expect(tx.order_items.delete).not.toHaveBeenCalled();
    });

    it('rechaza quitar una línea que cocina canceló (ya no se cobra y queda como registro)', async () => {
      const tx = buildTx({ cancelled_at: new Date(), kitchen_ticket_items: [{ id: 3 }] });
      await expect(service.removeItem(30, 7)).rejects.toMatchObject({ message: 'Hamburguesa se canceló: no se cobra y queda como registro.' });
      expect(tx.order_items.delete).not.toHaveBeenCalled();
    });

    it('un ítem sin enviar ni entregar se quita como siempre', async () => {
      const tx = buildTx({});
      jest.spyOn(service as any, 'recalcOrderTotals').mockResolvedValue({ grand_total: 0 });
      jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
      await expect(service.removeItem(30, 7)).resolves.toMatchObject({ deleted: true, itemId: 7 });
      expect(tx.order_items.delete).toHaveBeenCalledWith({ where: { id: 7 } });
    });
  });

  describe('cancelar o no-show con algo ya servido (QUI-1192, revisión r1)', () => {
    const served = (row: Record<string, unknown> | null) => {
      prisma.order_items.findFirst.mockResolvedValue(row);
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: null });
    };

    it.each([
      ['cancel', { product_name: 'Hamburguesa', delivered_at: null }, 'Hamburguesa ya se envió a cocina: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.'],
      ['no_show', { product_name: 'Gaseosa', delivered_at: new Date() }, 'Gaseosa ya se entregó al cliente: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.'],
    ])('%s se rechaza si hay un ítem enviado o entregado', async (action, row, message) => {
      served(row);
      await expect((service as any).runTransition(30, { action }, false)).rejects.toMatchObject({
        message,
        response: expect.objectContaining({ error_code: 'STATION_006' }),
      });
      expect(prisma.order_items.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            order_id: 200,
            cancelled_at: null,
            service_line_kind: null,
            OR: [
              { delivered_at: { not: null } },
              { inventory_consumed_at_fire: true },
              { kitchen_ticket_items: { some: {} } },
            ],
          }),
        }),
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('«Cancelar atención» lo rechaza antes de mover el anticipo', async () => {
      served({ product_name: 'Hamburguesa', delivered_at: null });
      const balanceOf = jest.fn();
      (service as any).deposits = { balanceOf };
      await expect(service.cancelSession(30, { request_id: 'r1', deposit_action: 'refund' } as any)).rejects.toMatchObject({
        message: 'Hamburguesa ya se envió a cocina: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.',
        response: expect.objectContaining({ error_code: 'STATION_006' }),
      });
      expect(balanceOf).not.toHaveBeenCalled();
    });

    it('«Cancelar atención» con anticipo: si algo se sirvió entre la lectura y el movimiento, ni el anticipo se mueve ni la atención se anula (revisiones r6-r7)', async () => {
      // First check (outside) sees nothing; the re-check under the order lock, inside the ONE transaction that moves
      // the money and voids the attention, sees the dish: nothing of the two happens.
      prisma.order_items.findFirst.mockResolvedValue(null);
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: null, booking_id: null, settled_at: null });
      const releaseInTx = jest.fn();
      const refundInTx = jest.fn();
      (service as any).deposits = { balanceOf: jest.fn().mockResolvedValue({ balance: 50000 }), releaseInTx, refundInTx };
      jest.spyOn(service as any, 'depositCustomerOf').mockResolvedValue(77);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'draft' }]),
        orders: { findFirst: jest.fn().mockResolvedValue({ state: 'draft' }) },
        order_items: { findFirst: jest.fn().mockResolvedValue({ product_name: 'Hamburguesa', delivered_at: null }) },
        production_orders: { findFirst: jest.fn().mockResolvedValue(null) },
        service_sessions: { updateMany: jest.fn() },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      const transition = jest.spyOn(service as any, 'runTransition');
      await expect(service.cancelSession(30, { request_id: 'r1', deposit_action: 'credit' } as any)).rejects.toMatchObject({
        message: 'Hamburguesa ya se envió a cocina: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.',
      });
      expect(tx.$queryRaw).toHaveBeenCalled();
      expect(releaseInTx).not.toHaveBeenCalled();
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
      expect(transition).toHaveBeenCalledWith(30, expect.objectContaining({ action: 'cancel' }), false, expect.any(Function));
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('«Cancelar atención» con anticipo y nada servido: el anticipo se mueve y la atención se anula en la misma transacción (revisión r7)', async () => {
      prisma.order_items.findFirst.mockResolvedValue(null);
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: { settled_at: null, balance: 50000 }, booking_id: null, settled_at: null });
      const releaseInTx = jest.fn();
      (service as any).deposits = { balanceOf: jest.fn().mockResolvedValue({ balance: 50000 }), releaseInTx, announceRefunded: jest.fn() };
      jest.spyOn(service as any, 'depositCustomerOf').mockResolvedValue(77);
      jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'draft' }]),
        orders: { findFirst: jest.fn().mockResolvedValue({ state: 'draft' }), updateMany: jest.fn() },
        order_items: { findFirst: jest.fn().mockResolvedValue(null) },
        production_orders: { findFirst: jest.fn().mockResolvedValue(null) },
        service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        service_allocations: { updateMany: jest.fn() },
        service_session_tokens: { updateMany: jest.fn() },
      };
      (service as any).stockLevelManager = { releaseReservationsByReference: jest.fn() };
      jest.spyOn(service as any, 'isPaidBookingOrder').mockResolvedValue(false);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      await expect(service.cancelSession(30, { request_id: 'r1-credit', deposit_action: 'credit' } as any)).resolves.toMatchObject({ status: 'cancelled' });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(releaseInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ customer_id: 77, session_id: 30 }));
      expect(tx.service_sessions.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'cancelled' }) }));
      expect(releaseInTx.mock.invocationCallOrder[0]).toBeLessThan(tx.service_sessions.updateMany.mock.invocationCallOrder[1]);
    });

    it('bajo el lock: si algo se envió a cocina entre la lectura y la cancelación, no se anula la cuenta', async () => {
      // Pre-check (outside the transaction) sees nothing; the re-check under the order lock sees the fired dish.
      prisma.order_items.findFirst.mockResolvedValue(null);
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: null, booking_id: null });
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'draft' }]),
        service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        service_allocations: { updateMany: jest.fn() },
        service_session_tokens: { updateMany: jest.fn() },
        order_items: { findFirst: jest.fn().mockResolvedValue({ product_name: 'Hamburguesa', delivered_at: null }) },
        orders: { findFirst: jest.fn().mockResolvedValue({ state: 'draft' }), updateMany: jest.fn() },
      };
      const release = jest.fn();
      (service as any).stockLevelManager = { releaseReservationsByReference: release };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      await expect((service as any).runTransition(30, { action: 'cancel' }, false)).rejects.toMatchObject({
        message: 'Hamburguesa ya se envió a cocina: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.',
      });
      expect(tx.order_items.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ order_id: 200 }) }));
      expect(release).not.toHaveBeenCalled();
      expect(tx.orders.updateMany).not.toHaveBeenCalled();
    });

    it('sin nada servido la verificación no bloquea', async () => {
      prisma.order_items.findFirst.mockResolvedValue(null);
      await expect((service as any).assertNothingServedBeforeVoid(prisma, 200)).resolves.toBeUndefined();
      await expect((service as any).assertNothingServedBeforeVoid(prisma, null)).resolves.toBeUndefined();
    });
  });

  describe('producción como en mesa (QUI-995, revisión r3)', () => {
    const addSetup = (destination: string | null) => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, status: 'open', order_id: 200, rental_order_id: null, booking_id: null, settled_at: null, accumulates_consumption: true });
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'draft' }]),
        service_sessions: { findFirst: jest.fn().mockResolvedValue({ status: 'open', settled_at: null, deposit_policy: null, deposit_exhausted_policy: null }) },
        store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      jest.spyOn(service as any, 'addItemTx').mockResolvedValue({ id: 11, fulfillment_destination: destination });
      jest.spyOn(service as any, 'recalcOrderTotals').mockResolvedValue({ grand_total: 30000 });
    };

    it('agregar una línea de producción pide su orden de producción después del commit', async () => {
      addSetup('production');
      await service.addItem(30, { product_id: 5, quantity: 1 } as any);
      expect(emitter.emitAsync).toHaveBeenCalledWith('production.sale_sync', { order_id: 200 });
    });

    it('agregar una línea que no es de producción no dispara la sincronización', async () => {
      addSetup('kds');
      await service.addItem(30, { product_id: 5, quantity: 1 } as any);
      expect(emitter.emitAsync).not.toHaveBeenCalled();
    });

    const removeSetup = (item: Record<string, unknown>, produced: unknown = null) => {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'draft' }]),
        service_sessions: { findFirst: jest.fn().mockResolvedValue({ settled_at: null }) },
        payments: { findMany: jest.fn().mockResolvedValue([]) },
        order_items: {
          findFirst: jest.fn().mockResolvedValue({ id: 7, product_name: 'Torta', product_id: 5, quantity: 1, products: null, product_variants: null, delivered_at: null, cancelled_at: null, inventory_consumed_at_fire: false, kitchen_ticket_items: [], ...item }),
          delete: jest.fn(),
        },
        production_orders: { findFirst: jest.fn().mockResolvedValue(produced) },
      };
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30, store_id: 1, status: 'open', order_id: 200, settled_at: null });
      jest.spyOn(service as any, 'recalcOrderTotals').mockResolvedValue({ grand_total: 0 });
      jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
      return tx;
    };

    it('quitar una línea de producción resincroniza su orden de producción', async () => {
      const tx = removeSetup({ fulfillment_destination: 'production' });
      await expect(service.removeItem(30, 7)).resolves.toEqual({ deleted: true, itemId: 7, grand_total: 0 });
      expect(tx.production_orders.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { order_id: 200, product_id: 5, product_variant_id: null, status: { in: ['completed', 'partially_completed'] } } }),
      );
      expect(emitter.emitAsync).toHaveBeenCalledWith('production.sale_sync', { order_id: 200 });
    });

    it('quitar una línea de producción no libera la reserva de una línea hermana de stock del mismo producto (revisión r6)', async () => {
      const tx = removeSetup({ fulfillment_destination: 'production', products: { product_type: 'physical', track_inventory: true }, product_variants: null });
      const release = jest.fn();
      (service as any).stockLevelManager = { releaseReservationQuantity: release };
      await service.removeItem(30, 7);
      expect(release).not.toHaveBeenCalled();
      expect(tx.order_items.delete).toHaveBeenCalledWith({ where: { id: 7 } });
    });

    it('quitar una línea de stock libera solo sus unidades', async () => {
      removeSetup({ fulfillment_destination: 'stock', products: { product_type: 'physical', track_inventory: true }, product_variants: null, quantity: 2 });
      const release = jest.fn();
      (service as any).stockLevelManager = { releaseReservationQuantity: release };
      await service.removeItem(30, 7);
      expect(release).toHaveBeenCalledWith('order', 200, 5, undefined, 2, 'cancelled', expect.anything(), { newestFirst: true });
    });

    it('no quita una línea de producción que ya se produjo', async () => {
      const tx = removeSetup({ fulfillment_destination: 'production' }, { id: 4 });
      await expect(service.removeItem(30, 7)).rejects.toMatchObject({ message: 'Torta ya se produjo; no se puede quitar de la cuenta.' });
      expect(tx.order_items.delete).not.toHaveBeenCalled();
      expect(emitter.emitAsync).not.toHaveBeenCalled();
    });

    it('cancelar con producción ya terminada se rechaza como lo servido', async () => {
      prisma.order_items.findFirst.mockResolvedValue(null);
      prisma.production_orders.findFirst.mockResolvedValue({ id: 4 });
      await expect((service as any).assertNothingServedBeforeVoid(prisma, 200)).rejects.toMatchObject({
        message: 'Producción ya terminó un pedido de esta cuenta: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.',
      });
    });

    it.each([
      ['aplicó el anticipo', { applied: 50000 }, { order_id: 200, applied: 50000 }],
      ['no aplicó dinero', { applied: 0 }, {}],
      ['ya estaba liquidada', { already_settled: true }, {}],
    ])('«Finalizar» dice qué orden cobró solo si %s', async (_name, settled, collected) => {
      const session = { id: 30, status: 'open', order_id: null as number | null, booking_id: null, deposit: null as object | null };
      (service.findOne as jest.Mock)
        .mockResolvedValueOnce({ ...session, order_id: 200, deposit: { settled_at: null, balance: 50000 } })
        .mockResolvedValue(session);
      prisma.service_sessions.findFirst.mockResolvedValue({ deposit_on_order: true });
      jest.spyOn(service, 'getSettlement').mockResolvedValue({ leftover: 0, to_collect: 0 } as any);
      jest.spyOn(service as any, 'rentalOwedCents').mockResolvedValue(0);
      jest.spyOn(service, 'settle').mockResolvedValue(settled as any);
      jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
      prisma.$transaction.mockImplementation((fn: any) => fn({
        service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        service_allocations: { updateMany: jest.fn() },
        service_session_tokens: { updateMany: jest.fn() },
      }));
      await expect(service.transition(30, { action: 'close' } as any)).resolves.toEqual({
        id: 30, status: 'closed', closed_at: expect.any(Date), ...collected,
      });
    });

    it('cancelar la atención cancela la producción no iniciada de su cuenta (mismo evento que cancelOrder)', async () => {
      prisma.order_items.findFirst.mockResolvedValue(null);
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: null, booking_id: null });
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'draft' }]),
        service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        service_allocations: { updateMany: jest.fn() },
        service_session_tokens: { updateMany: jest.fn() },
        order_items: { findFirst: jest.fn().mockResolvedValue(null) },
        production_orders: { findFirst: jest.fn().mockResolvedValue(null) },
        orders: { findFirst: jest.fn().mockResolvedValue({ state: 'draft' }), updateMany: jest.fn() },
      };
      (service as any).stockLevelManager = { releaseReservationsByReference: jest.fn() };
      jest.spyOn(service as any, 'isPaidBookingOrder').mockResolvedValue(false);
      jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      await (service as any).runTransition(30, { action: 'cancel' }, false).catch(() => undefined);
      expect(tx.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'cancelled' }) }));
      expect(emitter.emitAsync).toHaveBeenCalledWith('production.sale_cancelled', { order_id: 200, store_id: 1 });
    });
  });
  describe('D9 (Rafael, 2026-12-08): cancelar desde la orden se refleja en la estación', () => {
    it('una cuenta ya cancelada desde la orden no la frena la guarda de lo servido', async () => {
      prisma.orders.findFirst.mockResolvedValue({ state: 'cancelled' });
      prisma.order_items.findFirst.mockResolvedValue({ product_name: 'Gaseosa', delivered_at: new Date() });
      await expect((service as any).assertNothingServedBeforeVoid(prisma, 200)).resolves.toBeUndefined();
      expect(prisma.order_items.findFirst).not.toHaveBeenCalled();
    });

    it('desde la estación, con la cuenta viva, cancelar y no-show siguen rechazados si algo se entregó', async () => {
      prisma.orders.findFirst.mockResolvedValue({ state: 'draft' });
      prisma.order_items.findFirst.mockResolvedValue({ product_name: 'Gaseosa', delivered_at: new Date() });
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: null });
      for (const action of ['cancel', 'no_show']) {
        await expect((service as any).runTransition(30, { action }, false)).rejects.toMatchObject({
          message: 'Gaseosa ya se entregó al cliente: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.',
        });
      }
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    const cancelledFromOrder = () => {
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30 });
      prisma.orders.findFirst.mockResolvedValue({ state: 'cancelled' });
      prisma.order_items.findFirst.mockResolvedValue({ product_name: 'Gaseosa', delivered_at: new Date() });
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: null, booking_id: 9 });
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 200, state: 'cancelled' }]),
        service_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        service_allocations: { updateMany: jest.fn() },
        service_session_tokens: { updateMany: jest.fn() },
        order_items: { findFirst: jest.fn() },
        // The void re-checks «nothing served» under the lock: the account is already cancelled, so it lets it through.
        orders: { findFirst: jest.fn().mockResolvedValue({ state: 'cancelled' }), updateMany: jest.fn() },
        bookings: { updateMany: jest.fn() },
      };
      const release = jest.fn();
      (service as any).stockLevelManager = { releaseReservationsByReference: release };
      jest.spyOn(service as any, 'writeProgress').mockResolvedValue(undefined);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      return { tx, release };
    };

    it('pedido cancelado desde la orden con un ítem entregado: la atención queda cancelada y la estación libre', async () => {
      const { tx, release } = cancelledFromOrder();
      await expect(service.voidForCancelledOrder(200)).resolves.toBe(30);
      expect(prisma.service_sessions.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { store_id: 1, order_id: 200, status: { in: ['open', 'paused'] } },
      }));
      expect(tx.service_sessions.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 30, store_id: 1, status: 'open' },
        data: expect.objectContaining({ status: 'cancelled' }),
      }));
      expect(tx.service_allocations.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'cancelled' }) }));
      expect(tx.bookings.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'cancelled' }) }));
      expect((service as any).writeProgress).toHaveBeenCalledWith(tx, 1, 30, 'cancelled', expect.anything(), 'La cuenta se canceló desde la orden.');
      // The order already decided its stock (table rules): the attention neither releases nor re-cancels it.
      expect(release).not.toHaveBeenCalled();
      expect(tx.orders.updateMany).not.toHaveBeenCalled();
      expect(tx.order_items.findFirst).not.toHaveBeenCalled();
      expect(emitter.emitAsync).not.toHaveBeenCalled();
    });

    it('sin atención activa o con la cuenta viva no hace nada', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(null);
      await expect(service.voidForCancelledOrder(200)).resolves.toBeNull();
      prisma.service_sessions.findFirst.mockResolvedValue({ id: 30 });
      prisma.orders.findFirst.mockResolvedValue({ state: 'draft' });
      await expect(service.voidForCancelledOrder(200)).resolves.toBeNull();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('con un anticipo y cliente identificado: cancela la atención dejando el anticipo como saldo a favor', async () => {
      cancelledFromOrder();
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: { settled_at: null, balance: 50000 }, booking_id: null });
      jest.spyOn(service as any, 'depositCustomerOf').mockResolvedValue(77);
      const cancel = jest.spyOn(service, 'cancelSession').mockResolvedValue({ id: 30, status: 'cancelled' } as any);
      await expect(service.voidForCancelledOrder(200)).resolves.toBe(30);
      expect(cancel).toHaveBeenCalledWith(30, {
        request_id: 'order-cancelled-200',
        deposit_action: 'credit',
        public_text: 'La cuenta se canceló desde la orden; el anticipo quedó como saldo a favor del cliente.',
      }, expect.objectContaining({ id: 30 }));
      // The attention read once here is handed over, not read again (review r11).
      expect(service.findOne).toHaveBeenCalledTimes(1);
    });

    it('con un anticipo sin cliente identificado la atención queda abierta y su línea de tiempo y el tablero lo avisan', async () => {
      const { tx } = cancelledFromOrder();
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: { settled_at: null, balance: 50000 }, booking_id: null });
      jest.spyOn(service as any, 'depositCustomerOf').mockResolvedValue(null);
      const cancel = jest.spyOn(service, 'cancelSession');
      await expect(service.voidForCancelledOrder(200)).resolves.toBeNull();
      expect(cancel).not.toHaveBeenCalled();
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
      expect((service as any).writeProgress).toHaveBeenCalledWith(
        tx, 1, 30, 'order_cancelled', 9, 'La cuenta se canceló desde la orden; identifica al cliente y decide el anticipo con «Cancelar atención».',
      );
      expect((service as any).emit).toHaveBeenCalledWith(1, 30, 'order_cancelled', { order_id: 200, deposit_pending: true });
    });

    it('«Cancelar atención» (saldo a favor) sobre una cuenta ya cancelada desde la orden no la frena lo servido', async () => {
      prisma.orders.findFirst.mockResolvedValue({ state: 'cancelled' });
      prisma.order_items.findFirst.mockResolvedValue({ product_name: 'Gaseosa', delivered_at: new Date() });
      (service.findOne as jest.Mock).mockResolvedValue({ id: 30, status: 'open', order_id: 200, deposit: null, booking_id: null });
      (service as any).deposits = { balanceOf: jest.fn().mockResolvedValue({ balance: 0 }) };
      const transition = jest.spyOn(service as any, 'runTransition').mockResolvedValue({ updated: { id: 30, status: 'cancelled' } });
      await expect(service.cancelSession(30, { request_id: 'r1' } as any)).resolves.toEqual({ id: 30, status: 'cancelled' });
      expect(transition).toHaveBeenCalled();
      expect(prisma.order_items.findFirst).not.toHaveBeenCalled();
    });

    it('un ítem cancelado desde la orden aparece en la línea de tiempo y avisa en vivo a la atención', async () => {
      const { tx } = cancelledFromOrder();
      prisma.order_items.findFirst.mockResolvedValue({ product_name: 'Hamburguesa' });
      await expect(service.announceItemCancelledFromOrder(200, 501)).resolves.toBe(30);
      expect(prisma.service_sessions.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { store_id: 1, order_id: 200, status: { in: ['open', 'paused'] } },
      }));
      expect((service as any).writeProgress).toHaveBeenCalledWith(tx, 1, 30, 'item_cancelled', 9, 'Se canceló Hamburguesa desde la orden');
      expect((service as any).emit).toHaveBeenCalledWith(1, 30, 'item_cancelled', { order_id: 200, item_id: 501 });
      // Only a notice: the order already cancelled the line with the table rules.
      expect(tx.service_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('QUI-1333 N1: una cancelación parcial dice cuántas unidades se cancelaron', async () => {
      const { tx } = cancelledFromOrder();
      prisma.order_items.findFirst.mockResolvedValue({ product_name: 'Hamburguesa' });
      await expect(service.announceItemCancelledFromOrder(200, 501, 2)).resolves.toBe(30);
      expect((service as any).writeProgress).toHaveBeenCalledWith(tx, 1, 30, 'item_cancelled', 9, 'Se cancelaron 2 de Hamburguesa desde la orden');
    });

    it('sin atención activa para la orden, el ítem cancelado no deja rastro en estaciones', async () => {
      prisma.service_sessions.findFirst.mockResolvedValue(null);
      await expect(service.announceItemCancelledFromOrder(200, 501)).resolves.toBeNull();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect((service as any).emit).not.toHaveBeenCalled();
    });

    it('el tablero recibe el estado de la cuenta para marcar «Cuenta cancelada: decide el anticipo»', async () => {
      prisma.service_sessions.findMany = jest.fn().mockResolvedValue([{ id: 30, station_id: 4, product_id: null, status: 'open' }]);
      prisma.service_stations = { findMany: jest.fn().mockResolvedValue([{ id: 4, name: 'Cancha 1' }]) };
      prisma.products = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.service_subjects = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.service_allocations = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.orders.findMany = jest.fn().mockResolvedValue([
        { id: 200, service_session_id: 30, order_number: 'S-200', state: 'cancelled', grand_total: 0, subtotal_amount: 0, remaining_balance: 0 },
      ]);
      const result: any = await service.listActive();
      expect(prisma.orders.findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ state: true }) }));
      expect(result.items[0].order).toMatchObject({ id: 200, state: 'cancelled' });
    });
  });
});
