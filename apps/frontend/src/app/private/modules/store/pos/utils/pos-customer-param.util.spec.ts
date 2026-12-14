import { resolveCustomerParamAction } from './pos-customer-param.util';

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
