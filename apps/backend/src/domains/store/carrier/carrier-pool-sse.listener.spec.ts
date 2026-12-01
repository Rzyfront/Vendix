import { CarrierPoolSseListener } from './carrier-pool-sse.listener';
import {
  CarrierPoolSseService,
  isSseEventForUser,
} from './carrier-pool-sse.service';

describe('CarrierPoolSseListener — avisos de asignación (QUI-660)', () => {
  let sse: { push: jest.Mock };
  let listener: CarrierPoolSseListener;

  beforeEach(() => {
    sse = { push: jest.fn() };
    listener = new CarrierPoolSseListener(
      sse as unknown as CarrierPoolSseService,
    );
  });

  it('asignación nueva → route_assigned dirigido al repartidor', () => {
    listener.handleCarrierAssigned({
      store_id: 10,
      route_id: 500,
      route_number: 'PLN-500',
      driver_user_id: 7,
      previous_driver_user_id: null,
    });
    expect(sse.push).toHaveBeenCalledTimes(1);
    expect(sse.push).toHaveBeenCalledWith(10, {
      type: 'route_assigned',
      route_id: 500,
      route_number: 'PLN-500',
      driver_user_id: 7,
    });
  });

  it('reasignación → route_assigned al nuevo y route_unassigned al anterior', () => {
    listener.handleCarrierAssigned({
      store_id: 10,
      route_id: 500,
      route_number: 'PLN-500',
      driver_user_id: 7,
      previous_driver_user_id: 8,
    });
    expect(sse.push).toHaveBeenCalledTimes(2);
    expect(sse.push).toHaveBeenCalledWith(10, {
      type: 'route_unassigned',
      route_id: 500,
      route_number: 'PLN-500',
      driver_user_id: 8,
    });
  });

  it('desasignación → solo route_unassigned al anterior', () => {
    listener.handleCarrierAssigned({
      store_id: 10,
      route_id: 500,
      route_number: 'PLN-500',
      driver_user_id: null,
      previous_driver_user_id: 8,
    });
    expect(sse.push).toHaveBeenCalledTimes(1);
    expect(sse.push.mock.calls[0][1].type).toBe('route_unassigned');
  });

  it('planilla actualizada por la tienda → route_updated dirigido al repartidor', () => {
    listener.handleCarrierRouteUpdated({
      store_id: 10,
      route_id: 500,
      route_number: 'PLN-500',
      driver_user_id: 7,
      change: 'dispatched',
    });
    expect(sse.push).toHaveBeenCalledTimes(1);
    expect(sse.push).toHaveBeenCalledWith(10, {
      type: 'route_updated',
      route_id: 500,
      route_number: 'PLN-500',
      driver_user_id: 7,
      change: 'dispatched',
    });
    // El stream solo lo entrega a ese repartidor.
    const payload = sse.push.mock.calls[0][1];
    expect(isSseEventForUser(payload, 7)).toBe(true);
    expect(isSseEventForUser(payload, 8)).toBe(false);
  });

  it('pool_changed sigue siendo broadcast', () => {
    listener.handlePoolChanged({ store_id: 10 });
    expect(sse.push).toHaveBeenCalledWith(10, { type: 'pool_changed' });
  });
});

describe('isSseEventForUser', () => {
  it('broadcast (sin driver_user_id) llega a todos', () => {
    expect(isSseEventForUser({ type: 'pool_changed' }, 5)).toBe(true);
  });

  it('dirigido solo llega a su repartidor', () => {
    const payload = { type: 'route_assigned', route_id: 1, driver_user_id: 5 };
    expect(isSseEventForUser(payload, 5)).toBe(true);
    expect(isSseEventForUser(payload, 6)).toBe(false);
    expect(isSseEventForUser(payload, undefined)).toBe(false);
  });
});
