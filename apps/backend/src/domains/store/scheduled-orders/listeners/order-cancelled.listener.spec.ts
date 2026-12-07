import { ScheduledOrderCancelledListener } from './order-cancelled.listener';

describe('ScheduledOrderCancelledListener (QUI-1012)', () => {
  function make() {
    const scheduledOrders = { cancelForOrder: jest.fn(async () => null) };
    const listener = new ScheduledOrderCancelledListener(scheduledOrders as never);
    return { listener, scheduledOrders };
  }

  it('al cancelar la orden cancela su programación y libera el cupo', async () => {
    const { listener, scheduledOrders } = make();
    await listener.handle({ order_id: 60, new_state: 'cancelled' });
    expect(scheduledOrders.cancelForOrder).toHaveBeenCalledWith(60, 'Orden cancelada');
  });

  it('al reembolsar la orden (venta cerrada programada) cancela su programación y libera el cupo', async () => {
    const { listener, scheduledOrders } = make();
    await listener.handle({ order_id: 60, new_state: 'refunded' });
    expect(scheduledOrders.cancelForOrder).toHaveBeenCalledWith(60, 'Orden reembolsada');
  });

  it.each(['finished', 'delivered', 'processing'])('no toca la programación con %s', async (state) => {
    const { listener, scheduledOrders } = make();
    await listener.handle({ order_id: 60, new_state: state });
    expect(scheduledOrders.cancelForOrder).not.toHaveBeenCalled();
  });
});
