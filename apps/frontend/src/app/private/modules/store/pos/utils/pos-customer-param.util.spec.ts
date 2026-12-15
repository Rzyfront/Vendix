import { Subject } from 'rxjs';
import { convertToParamMap } from '@angular/router';
import {
  applyCustomerParam,
  CLEAR_CUSTOMER_PARAM_EXTRAS,
  readCustomerParam,
  resolveCustomerParamAction,
} from './pos-customer-param.util';

describe('resolveCustomerParamAction', () => {
  const item = { id: 'a' } as never;
  const cust = (id: number) => ({ id }) as never;

  it('applies on an empty cart', () => {
    expect(
      resolveCustomerParamAction({ items: [], customer: null, linkedOrderId: null }, 5),
    ).toBe('apply');
  });

  it('blocks an anonymous counter sale with items (r5 H1)', () => {
    expect(
      resolveCustomerParamAction({ items: [item], customer: null, linkedOrderId: null }, 5),
    ).toBe('blocked');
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
    const response = new Subject<
      { status: 'found'; customer: { id: number } } | { status: 'not_found' } | { status: 'error' }
    >();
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
    response.next({ status: 'found', customer: { id: 5 } });

    expect(deps.selectCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith(BLOCKED_MESSAGE);
    expect(deps.clearParam).toHaveBeenCalledTimes(1);
  });

  it('a recovered linked order blocks the change too', () => {
    const { deps, response, setState } = setup(empty);
    applyCustomerParam(5, deps as never);
    setState({ items: [], customer: null, linkedOrderId: 10 });
    response.next({ status: 'found', customer: { id: 5 } });
    expect(deps.selectCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith(BLOCKED_MESSAGE);
  });

  it('with the cart still free, the customer is selected', () => {
    const { deps, response } = setup(empty);
    applyCustomerParam(5, deps as never);
    response.next({ status: 'found', customer: { id: 5 } });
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
    response.next({ status: 'not_found' });
    expect(deps.selectCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith('No se encontró el cliente en esta tienda.');
    expect(deps.clearParam).toHaveBeenCalledTimes(1);
  });

  it('an anonymous cart recovered while the customer loads keeps its sale (r5 H1)', () => {
    const { deps, response, setState } = setup(empty);
    applyCustomerParam(5, deps as never);
    setState({ items: [item], customer: null, linkedOrderId: null });
    response.next({ status: 'found', customer: { id: 5 } });
    expect(deps.selectCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith(BLOCKED_MESSAGE);
  });

  it('a network error is not reported as a missing customer (r5 H13)', () => {
    const { deps, response } = setup(empty);
    applyCustomerParam(5, deps as never);
    response.next({ status: 'error' });
    expect(deps.selectCustomer).not.toHaveBeenCalled();
    expect(deps.warn).toHaveBeenCalledWith('No se pudo cargar el cliente; reintenta.');
    expect(deps.clearParam).toHaveBeenCalledTimes(1);
  });
});

/** QUI-1219 r5 H16 · the POS wiring, as pure decisions. */
describe('readCustomerParam', () => {
  it('reads a valid customer id', () => {
    expect(readCustomerParam(convertToParamMap({ customer: '7' }))).toBe(7);
    expect(readCustomerParam(convertToParamMap({ customer: '7', mode: 'quotation' }))).toBe(7);
  });

  it('ignores missing or invalid ids', () => {
    expect(readCustomerParam(convertToParamMap({}))).toBeNull();
    expect(readCustomerParam(convertToParamMap({ customer: 'abc' }))).toBeNull();
    expect(readCustomerParam(convertToParamMap({ customer: '0' }))).toBeNull();
  });

  it('ignores the param while editing an order or a quotation', () => {
    expect(readCustomerParam(convertToParamMap({ customer: '7', editOrder: '3' }))).toBeNull();
    expect(
      readCustomerParam(
        convertToParamMap({ customer: '7', mode: 'quotation', editQuotation: '4' }),
      ),
    ).toBeNull();
  });
});

describe('CLEAR_CUSTOMER_PARAM_EXTRAS', () => {
  it('drops only ?customer and keeps mode=quotation (merge, replaceUrl)', () => {
    expect(CLEAR_CUSTOMER_PARAM_EXTRAS).toEqual({
      queryParams: { customer: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });
});
