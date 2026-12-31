import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OrderFlowService } from './order-flow.service';
import { OrdersService } from '../orders.service';
import {
  OrderDeliverySyncItem,
  areAllActiveItemsDelivered,
  resolveOrderDeliverySync,
} from './order-delivery-sync.util';

/**
 * Regla única "la orden refleja la entrega de sus ítems".
 *
 * Como mesero o cajero en el detalle de una orden de mesa / mostrador /
 * para recoger, quiero que al entregar el último ítem la orden pase sola a
 * "Entregado", y que si algo deja de estar entregado (reversa en cocina o
 * una línea nueva) vuelva a "En proceso", para no tener órdenes "Entregadas"
 * con ítems pendientes ni órdenes "En proceso" con todo ya servido.
 */

const AT = new Date('2026-11-30T12:00:00.000Z');
const delivered = (): OrderDeliverySyncItem => ({ delivered_at: AT, cancelled_at: null });
const pending = (): OrderDeliverySyncItem => ({ delivered_at: null, cancelled_at: null });
const cancelled = (): OrderDeliverySyncItem => ({ delivered_at: null, cancelled_at: AT });

describe('resolveOrderDeliverySync — regla pura', () => {
  it('todos los ítems entregados en mostrador → Entregado', () => {
    expect(
      resolveOrderDeliverySync({
        state: 'processing',
        delivery_type: 'direct_delivery',
        items: [delivered(), delivered()],
        direction: 'advance',
      }),
    ).toBe('delivered');
  });

  it.each(['dine_in', 'pickup', 'direct_delivery', 'other', null])(
    'aplica a entrega en sitio (%s)',
    (deliveryType) => {
      expect(
        resolveOrderDeliverySync({
          state: 'processing',
          delivery_type: deliveryType,
          items: [delivered()],
          direction: 'advance',
        }),
      ).toBe('delivered');
    },
  );

  it('falta un ítem por entregar → sigue en proceso', () => {
    expect(
      resolveOrderDeliverySync({
        state: 'processing',
        delivery_type: 'dine_in',
        items: [delivered(), pending()],
        direction: 'advance',
      }),
    ).toBeNull();
  });

  it('domicilio → no aplica (la entrega la gobierna el despacho)', () => {
    expect(
      resolveOrderDeliverySync({
        state: 'processing',
        delivery_type: 'home_delivery',
        items: [delivered(), delivered()],
        direction: 'advance',
      }),
    ).toBeNull();
  });

  it('los ítems cancelados no cuentan', () => {
    expect(
      resolveOrderDeliverySync({
        state: 'processing',
        delivery_type: 'dine_in',
        items: [delivered(), cancelled()],
        direction: 'advance',
      }),
    ).toBe('delivered');
    // Orden toda cancelada: nada que reflejar.
    expect(
      resolveOrderDeliverySync({
        state: 'processing',
        delivery_type: 'dine_in',
        items: [cancelled()],
        direction: 'advance',
      }),
    ).toBeNull();
  });

  it('solo avanza desde processing (respeta la máquina de estados)', () => {
    for (const state of ['created', 'pending_payment', 'shipped', 'pending_delivery', 'finished', 'delivered']) {
      expect(
        resolveOrderDeliverySync({
          state,
          delivery_type: 'dine_in',
          items: [delivered()],
          direction: 'advance',
        }),
      ).toBeNull();
    }
  });

  it('uno reversado tras Entregado → vuelve a processing', () => {
    expect(
      resolveOrderDeliverySync({
        state: 'delivered',
        delivery_type: 'dine_in',
        items: [delivered(), pending()],
        direction: 'reopen',
      }),
    ).toBe('processing');
  });

  it('agregar un ítem tras Entregado → vuelve a processing', () => {
    expect(
      resolveOrderDeliverySync({
        state: 'delivered',
        delivery_type: 'direct_delivery',
        items: [delivered(), delivered(), pending()],
        direction: 'reopen',
      }),
    ).toBe('processing');
  });

  it('reopen sin ítems pendientes o fuera de delivered → no-op', () => {
    expect(
      resolveOrderDeliverySync({
        state: 'delivered',
        delivery_type: 'dine_in',
        items: [delivered()],
        direction: 'reopen',
      }),
    ).toBeNull();
    expect(
      resolveOrderDeliverySync({
        state: 'finished',
        delivery_type: 'dine_in',
        items: [pending()],
        direction: 'reopen',
      }),
    ).toBeNull();
  });

  it('advance nunca reabre y reopen nunca entrega', () => {
    expect(
      resolveOrderDeliverySync({
        state: 'delivered',
        delivery_type: 'dine_in',
        items: [pending()],
        direction: 'advance',
      }),
    ).toBeNull();
    expect(
      resolveOrderDeliverySync({
        state: 'processing',
        delivery_type: 'dine_in',
        items: [delivered()],
        direction: 'reopen',
      }),
    ).toBeNull();
  });

  it('areAllActiveItemsDelivered exige al menos un ítem activo', () => {
    expect(areAllActiveItemsDelivered([])).toBe(false);
    expect(areAllActiveItemsDelivered([cancelled()])).toBe(false);
    expect(areAllActiveItemsDelivered([delivered(), cancelled()])).toBe(true);
    expect(areAllActiveItemsDelivered([delivered(), pending()])).toBe(false);
  });
});

describe('OrderFlowService.syncOrderDeliveryAfterItemChange — escritura + SSE', () => {
  const ORDER_ID = 501;
  const STORE_ID = 4;

  /**
   * `updateOrderState` se reemplaza por un doble que respeta su contrato real:
   * tras el commit emite `order.status_changed` (con `store_id`) por el
   * EventEmitter. El listener real `OrdersService.onOrderStatusChanged` queda
   * conectado a ese emisor, así el test cuenta los SSE que de verdad llegan al
   * canal de la tienda por cada transición.
   */
  const buildService = (
    order: { state: string; delivery_type?: string | null },
    items: OrderDeliverySyncItem[],
  ) => {
    const prismaMock: any = {
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          order_number: 'ORD-501',
          delivery_type: 'direct_delivery',
          ...order,
        }),
      },
      order_items: { findMany: jest.fn().mockResolvedValue(items) },
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );
    const orderSse = { pushOrderEvent: jest.fn() };
    (service as any).orderSse = orderSse;
    const emitter = new EventEmitter2();
    emitter.on('order.status_changed', (payload) =>
      OrdersService.prototype.onOrderStatusChanged.call({ orderSse }, payload),
    );
    (service as any).eventEmitter = emitter;
    const updateSpy = jest
      .spyOn(service as any, 'updateOrderState')
      .mockImplementation(async (_id: unknown, state: unknown) => {
        emitter.emit('order.status_changed', {
          store_id: STORE_ID,
          order_id: ORDER_ID,
          order_number: 'ORD-501',
          old_state: order.state,
          new_state: state,
          source: 'kitchen_bridge',
        });
        return { id: ORDER_ID, order_number: 'ORD-501', state };
      });
    return { service, prismaMock, orderSse, updateSpy };
  };

  it('QUI-1458: si la entregó «Entregas automáticas», el cambio dice con qué aviso', async () => {
    const { service, updateSpy } = buildService({ state: 'processing' }, [delivered()]);
    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'advance', 'ready');
    expect(updateSpy).toHaveBeenCalledWith(ORDER_ID, 'delivered', expect.any(Object), {
      source: 'kitchen_bridge',
      autoDelivery: 'ready',
    });
  });

  it('entregar el último ítem en mostrador → Entregado y un solo order.status_changed por SSE', async () => {
    const { service, orderSse, updateSpy } = buildService({ state: 'processing' }, [
      delivered(),
      delivered(),
    ]);

    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'advance');

    expect(updateSpy).toHaveBeenCalledWith(
      ORDER_ID,
      'delivered',
      expect.objectContaining({ delivered_at: expect.any(Date), all_items_delivered: true }),
      { source: 'kitchen_bridge' },
    );
    expect(orderSse.pushOrderEvent).toHaveBeenCalledTimes(1);
    expect(orderSse.pushOrderEvent).toHaveBeenCalledWith(
      STORE_ID,
      ORDER_ID,
      'order.status_changed',
      { old_state: 'processing', new_state: 'delivered', order_number: 'ORD-501' },
    );
  });

  it('domicilio con todo entregado → no cambia ni publica', async () => {
    const { service, orderSse, updateSpy } = buildService(
      { state: 'processing', delivery_type: 'home_delivery' },
      [delivered()],
    );

    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'advance');

    expect(updateSpy).not.toHaveBeenCalled();
    expect(orderSse.pushOrderEvent).not.toHaveBeenCalled();
  });

  it('línea nueva en una orden Entregada → vuelve a processing con un solo order.status_changed', async () => {
    const { service, orderSse, updateSpy } = buildService({ state: 'delivered' }, [
      delivered(),
      pending(),
    ]);
    const validateSpy = jest.spyOn(service as any, 'validateTransition');

    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'reopen');

    expect(validateSpy).toHaveBeenCalledWith('delivered', 'processing', 'kitchen_bridge');
    expect(updateSpy).toHaveBeenCalledWith(
      ORDER_ID,
      'processing',
      expect.objectContaining({ items_pending_delivery: true }),
      { source: 'kitchen_bridge' },
    );
    expect(orderSse.pushOrderEvent).toHaveBeenCalledTimes(1);
    expect(orderSse.pushOrderEvent).toHaveBeenCalledWith(
      STORE_ID,
      ORDER_ID,
      'order.status_changed',
      { old_state: 'delivered', new_state: 'processing', order_number: 'ORD-501' },
    );
  });

  it('domicilio: si lo que faltaba se canceló, la orden se pone al día con sus remisiones', async () => {
    const { service, prismaMock } = buildService(
      { state: 'processing', delivery_type: 'home_delivery' },
      [delivered(), cancelled()],
    );
    const reconcile = jest
      .spyOn(service, 'reconcileOrderFromDispatch')
      .mockResolvedValue(undefined);
    const withNotes = (dispatch_notes: number, state = 'processing') =>
      prismaMock.orders.findFirst.mockResolvedValue({
        id: ORDER_ID, store_id: STORE_ID, state, delivery_type: 'home_delivery',
        _count: { dispatch_notes },
      });
    // Sin remisiones vigentes (o ya entregada) no se toca, ni cuesta otra consulta.
    prismaMock.orders.findFirst.mockClear();
    withNotes(0);
    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'advance');
    expect(prismaMock.orders.findFirst).toHaveBeenCalledTimes(1);
    // Confirmada pero esperando repartidor, o en una planilla sin despachar: no ha salido.
    expect(prismaMock.orders.findFirst.mock.calls[0][0].select._count.select.dispatch_notes.where).toEqual({
      OR: [
        { status: { in: ['delivered', 'invoiced'] } },
        {
          status: 'confirmed',
          NOT: {
            OR: [
              { order: { dispatch_pool_at: { not: null }, claimed_by_carrier_user_id: null } },
              {
                dispatch_route_stops: {
                  some: { status: { notIn: ['released', 'rejected'] }, route: { status: 'draft' } },
                },
              },
              // Rechazada o liberada de su planilla: volvió a la tienda.
              { dispatch_route_stops: { some: {}, none: { status: { notIn: ['released', 'rejected'] } } } },
            ],
          },
        },
      ],
    });
    withNotes(1, 'delivered');
    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'advance');
    expect(reconcile).not.toHaveBeenCalled();
    // Enviada con unidades por remitir que ahora se cancelaron: ya puede avanzar.
    withNotes(1, 'shipped');
    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'advance');
    expect(reconcile).toHaveBeenCalledWith(ORDER_ID, STORE_ID);
    reconcile.mockClear();

    withNotes(1);
    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'advance');
    expect(reconcile).toHaveBeenCalledWith(ORDER_ID, STORE_ID);
    reconcile.mockClear();
    await service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'reopen');
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('best-effort: si la transición falla no lanza (el ítem ya quedó entregado)', async () => {
    const { service, orderSse, updateSpy } = buildService({ state: 'processing' }, [delivered()]);
    updateSpy.mockRejectedValueOnce(new Error('INV_STOCK_002'));

    await expect(
      service.syncOrderDeliveryAfterItemChange(ORDER_ID, 'advance'),
    ).resolves.toBeUndefined();
    expect(orderSse.pushOrderEvent).not.toHaveBeenCalled();
  });
});
