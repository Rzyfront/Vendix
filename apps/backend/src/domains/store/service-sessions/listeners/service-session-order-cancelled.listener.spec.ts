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

  it('sin contexto de petición (un job cancela la orden) corre con la tienda del evento y sin usuario', async () => {
    const contexts: unknown[] = [];
    const sessions = { voidForCancelledOrder: jest.fn(async () => { contexts.push(RequestContextService.getContext()); return 30; }) };
    const listener = new ServiceSessionOrderCancelledListener(sessions as any);
    // No request around the event: the listener reads no context (first call), then its own isolated one.
    jest.spyOn(RequestContextService, 'getContext').mockReturnValueOnce(undefined);
    await listener.handle({ store_id: 7, order_id: 200, new_state: 'cancelled' });
    jest.restoreAllMocks();
    expect(contexts).toEqual([{ is_super_admin: false, is_owner: false, store_id: 7 }]);
  });

  it('con contexto de petición conserva el usuario y fija la tienda del evento', async () => {
    const contexts: any[] = [];
    const sessions = { voidForCancelledOrder: jest.fn(async () => { contexts.push(RequestContextService.getContext()); return 30; }) };
    const listener = new ServiceSessionOrderCancelledListener(sessions as any);
    await RequestContextService.runIsolated({ user_id: 9, store_id: 7, organization_id: 3, is_super_admin: false, is_owner: false }, () =>
      listener.handle({ store_id: 7, order_id: 200, new_state: 'cancelled' }),
    );
    expect(contexts[0]).toMatchObject({ user_id: 9, organization_id: 3, store_id: 7 });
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

  describe('ítem cancelado desde la orden', () => {
    const buildItem = (impl: () => Promise<number | null>) => {
      const stores: Array<number | undefined> = [];
      const sessions = { announceItemCancelledFromOrder: jest.fn(async () => {
        stores.push(RequestContextService.getContext()?.store_id);
        return impl();
      }) };
      return { listener: new ServiceSessionOrderCancelledListener(sessions as any), sessions, stores };
    };

    it('lo anuncia en la atención de esa orden, en la tienda del evento', async () => {
      const { listener, sessions, stores } = buildItem(async () => 30);
      await listener.handleItem({ store_id: 7, order_id: 200, order_item_id: 501 });
      expect(sessions.announceItemCancelledFromOrder).toHaveBeenCalledWith(200, 501, undefined);
      expect(stores).toEqual([7]);
    });

    it.each([
      [{ store_id: 7, order_id: 200 }],
      [{ store_id: 7, order_item_id: 501 }],
      [{ order_id: 200, order_item_id: 501 }],
    ])('ignora eventos incompletos: %o', async (event) => {
      const { listener, sessions } = buildItem(async () => null);
      await listener.handleItem(event);
      expect(sessions.announceItemCancelledFromOrder).not.toHaveBeenCalled();
    });

    it('un fallo no rompe la cancelación del ítem', async () => {
      const { listener } = buildItem(async () => { throw new Error('boom'); });
      await expect(listener.handleItem({ store_id: 7, order_id: 200, order_item_id: 501 })).resolves.toBeUndefined();
    });
  });
});
