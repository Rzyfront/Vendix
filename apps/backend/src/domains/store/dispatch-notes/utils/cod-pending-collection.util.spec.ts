import {
  CodPendingCollectionInput,
  resolveCodPendingCollection,
} from './cod-pending-collection.util';

const base = (
  overrides: Partial<CodPendingCollectionInput> = {},
): CodPendingCollectionInput => ({
  status: 'delivered',
  direction: 'outbound',
  order_id: 10,
  sales_order_id: null,
  dispatch_route_stops: [],
  order: { remaining_balance: '50000.00', payment_form: '1', payments: [] },
  ...overrides,
});

describe('resolveCodPendingCollection', () => {
  it('returns the order balance for a delivered off-route remisión with balance', () => {
    expect(resolveCodPendingCollection(base())).toBe(50000);
  });

  it('returns 0 when the balance was already collected', () => {
    expect(
      resolveCodPendingCollection(
        base({ order: { remaining_balance: '0.00', payment_form: '1', payments: [] } }),
      ),
    ).toBe(0);
  });

  it('returns 0 when the order has an active financial split (cuentas divididas)', () => {
    expect(
      resolveCodPendingCollection(
        base({
          order: {
            remaining_balance: '50000.00',
            payment_form: '1',
            active_financial_split_id: 77,
            payments: [],
          },
        }),
      ),
    ).toBe(0);
  });

  it('returns 0 once the remisión is closed (invoiced)', () => {
    expect(resolveCodPendingCollection(base({ status: 'invoiced' }))).toBe(0);
  });

  it('returns 0 when it is not delivered yet', () => {
    expect(resolveCodPendingCollection(base({ status: 'confirmed' }))).toBe(0);
  });

  it('returns 0 for a remisión on an active route stop (collected at planilla close)', () => {
    expect(
      resolveCodPendingCollection(
        base({ dispatch_route_stops: [{ status: 'delivered' }] }),
      ),
    ).toBe(0);
  });

  it('ignores released route stops', () => {
    expect(
      resolveCodPendingCollection(
        base({ dispatch_route_stops: [{ status: 'released' }] }),
      ),
    ).toBe(50000);
  });

  it('ignores rejected route stops (QUI-1130: they no longer hold the remisión)', () => {
    expect(
      resolveCodPendingCollection(
        base({ dispatch_route_stops: [{ status: 'rejected' }] }),
      ),
    ).toBe(50000);
  });

  it('still returns 0 when a rejected stop coexists with an active one', () => {
    expect(
      resolveCodPendingCollection(
        base({
          dispatch_route_stops: [{ status: 'rejected' }, { status: 'pending' }],
        }),
      ),
    ).toBe(0);
  });

  it('returns 0 for a legacy sales-order remisión', () => {
    expect(resolveCodPendingCollection(base({ sales_order_id: 7 }))).toBe(0);
  });

  it('returns 0 without an order', () => {
    expect(resolveCodPendingCollection(base({ order_id: null, order: null }))).toBe(0);
  });

  it('returns 0 for a pure credit sale (stays in cartera)', () => {
    expect(
      resolveCodPendingCollection(
        base({ order: { remaining_balance: 50000, payment_form: '2', payments: [] } }),
      ),
    ).toBe(0);
  });

  it('returns the balance for a credit sale with a contra entrega promise', () => {
    expect(
      resolveCodPendingCollection(
        base({
          order: { remaining_balance: 50000, payment_form: '2', payments: [{ id: 3 }] },
        }),
      ),
    ).toBe(50000);
  });

  it('returns 0 for an inbound remisión', () => {
    expect(resolveCodPendingCollection(base({ direction: 'inbound' }))).toBe(0);
  });
});
