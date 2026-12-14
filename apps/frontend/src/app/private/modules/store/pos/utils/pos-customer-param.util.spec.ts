import { Subject } from 'rxjs';
import { applyCustomerParam, resolveCustomerParamAction } from './pos-customer-param.util';

describe('resolveCustomerParamAction', () => {
  const item = { id: 'a' } as never;
  const cust = (id: number) => ({ id }) as never;

  it('applies on an empty cart', () => {
    expect(
      resolveCustomerParamAction({ items: [], customer: null, linkedOrderId: null }, 5),
    ).toBe('apply');
  });

  it('applies when items have no customer yet', () => {
    expect(
      resolveCustomerParamAction({ items: [item], customer: null, linkedOrderId: null }, 5),
    ).toBe('apply');
  });

  it('skips when the cart already has that customer', () => {
    expect(
      resolveCustomerParamAction({ items: [item], customer: cust(5), linkedOrderId: null }, 5),
    ).toBe('skip-same');
  });

  it('blocks when a linked order is open', () => {
    expect(
      resolveCustomerParamAction({ items: [], customer: null, linkedOrderId: 10 }, 5),
    ).toBe('blocked');
  });

  it('blocks when the cart has items and another customer', () => {
    expect(
      resolveCustomerParamAction({ items: [item], customer: cust(9), linkedOrderId: null }, 5),
    ).toBe('blocked');
  });
});

/**
 * QUI-1219 r2 H3 · the saved cart is recovered (effect of `PosCartService`)
 * AFTER the decision taken in the constructor and BEFORE the customer arrives:
 * the decision is taken again with the cart as it is when the response lands.
 */
describe('applyCustomerParam', () => {
  const BLOCKED_MESSAGE =
    'Hay una venta en curso; termínala o límpiala para atender a este cliente.';
  type State = Parameters<typeof resolveCustomerParamAction>[0];

  function setup(initial: State) {
    let state = initial;
    const response = new Subject<{ id: number } | null>();
    const deps = {
      getCartState: () => state,
      fetchCustomer: jasmine.createSpy('fetchCustomer').and.returnValue(response),
      selectCustomer: jasmine.createSpy('selectCustomer'),
      warn: jasmine.createSpy('warn'),
      clearParam: jasmine.createSpy('clearParam'),
    };
    return {
      deps,
      response,
      setState: (next: State) => (state = next),
    };
  }

  const empty: State = { items: [], customer: null, linkedOrderId: null };
  const item = { id: 'a' } as never;

  it('a cart recovered while the customer loads is never given the new customer', () => {
    const { deps, response, setState } = setup(empty);
    applyCustomerParam(5, deps as never);
    expect(deps.fetchCustomer).toHaveBeenCalledWith(5);

    setState({ items: [item], customer: { id: 9 } as never, linkedOrderId: null });
    response.next({ id: 5 });

    expect(deps.selectCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith(BLOCKED_MESSAGE);
    expect(deps.clearParam).toHaveBeenCalledTimes(1);
  });

  it('a recovered linked order blocks the change too', () => {
    const { deps, response, setState } = setup(empty);
    applyCustomerParam(5, deps as never);
    setState({ items: [], customer: null, linkedOrderId: 10 });
    response.next({ id: 5 });
    expect(deps.selectCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith(BLOCKED_MESSAGE);
  });

  it('with the cart still free, the customer is selected', () => {
    const { deps, response } = setup(empty);
    applyCustomerParam(5, deps as never);
    response.next({ id: 5 });
    expect(deps.selectCustomer).toHaveBeenCalledWith({ id: 5 });
    expect(deps.warn).not.toHaveBeenCalled();
    expect(deps.clearParam).toHaveBeenCalledTimes(1);
  });

  it('blocked from the start: no request, warning and the param is dropped', () => {
    const { deps } = setup({ items: [item], customer: { id: 9 } as never, linkedOrderId: null });
    applyCustomerParam(5, deps as never);
    expect(deps.fetchCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith(BLOCKED_MESSAGE);
    expect(deps.clearParam).toHaveBeenCalledTimes(1);
  });

  it('a customer missing from the store warns and drops the param', () => {
    const { deps, response } = setup(empty);
    applyCustomerParam(5, deps as never);
    response.next(null);
    expect(deps.selectCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith('No se encontró el cliente en esta tienda.');
    expect(deps.clearParam).toHaveBeenCalledTimes(1);
  });
});
