import { RequestContextService } from '@common/context/request-context.service';
import { ServiceSessionOrderCancelledListener } from './service-session-order-cancelled.listener';

describe('ServiceSessionOrderCancelledListener (D9: cancelar desde la orden se refleja en la estación)', () => {
  const build = (impl: () => Promise<number | null>) => {
    const sessions = { voidForCancelledOrder: jest.fn(async () => {
      seen.push(RequestContextService.getContext()?.store_id);
      return impl();
    }) };
    return { listener: new ServiceSessionOrderCancelledListener(sessions as any), sessions };
  };
  let seen: Array<number | undefined>;

  beforeEach(() => { seen = []; });

  it('una orden cancelada cancela su atención en la tienda de la orden', async () => {
    const { listener, sessions } = build(async () => 30);
    await listener.handle({ store_id: 7, order_id: 200, new_state: 'cancelled' });
    expect(sessions.voidForCancelledOrder).toHaveBeenCalledWith(200);
    expect(seen).toEqual([7]);
  });

  it.each([
    [{ store_id: 7, order_id: 200, new_state: 'processing' }],
    [{ store_id: 7, new_state: 'cancelled' }],
    [{ order_id: 200, new_state: 'cancelled' }],
  ])('ignora otros cambios de estado o eventos incompletos: %o', async (event) => {
    const { listener, sessions } = build(async () => null);
    await listener.handle(event);
    expect(sessions.voidForCancelledOrder).not.toHaveBeenCalled();
  });

  it('un fallo no rompe la cancelación de la orden (se registra y sigue)', async () => {
    const { listener } = build(async () => { throw new Error('anticipo sin decidir'); });
    await expect(listener.handle({ store_id: 7, order_id: 200, new_state: 'cancelled' })).resolves.toBeUndefined();
  });
});
