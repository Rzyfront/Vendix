import {
  getCancellationBlocker,
  getOrderCancellationPolicy,
  hasNonDirectSettledPayment,
  OrderCancellationSnapshot,
  SETTLED_PAYMENT_STATES,
} from './order-cancellation-policy.util';

const STOCK_BLOCKER = 'ORD_CANCEL_STOCK_COMMITTED_001';
const PAYMENT_BLOCKER = 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001';

function snapshot(
  overrides: Partial<OrderCancellationSnapshot> = {},
): OrderCancellationSnapshot {
  return {
    state: 'processing',
    order_items: [{ inventory_committed: false, inventory_consumed_at_fire: false }],
    payments: [],
    ...overrides,
  };
}

function payment(
  state: string,
  processing_mode?: string | null,
  type?: string | null,
): NonNullable<OrderCancellationSnapshot['payments']>[number] {
  return { state, store_payment_method: { system_payment_method: { processing_mode, type } } };
}

describe('Order cancellation policy', () => {
  it('expone el mismo conjunto de pagos liquidados al guard de cancelación de ítem', () => {
    expect([...SETTLED_PAYMENT_STATES].sort()).toEqual([
      'captured', 'partially_refunded', 'refunded', 'succeeded',
    ]);
    expect(SETTLED_PAYMENT_STATES.has('pending')).toBe(false);
  });
  it.each(['draft', 'created', 'pending_payment', 'processing'])(
    'permits cancellation of %s with reservations only',
    (state) => {
      expect(getOrderCancellationPolicy(snapshot({ state }))).toEqual({
        can_cancel: true,
        can_cancel_payment: state !== 'created' && state !== 'draft',
        reason_code: null,
      });
    },
  );

  it.each(['shipped', 'cancelled'])(
    'keeps state eligibility separate from the force-safe blocker: %s',
    (state) => {
      const order = snapshot({ state });
      expect(getCancellationBlocker(order)).toBeNull();
      expect(getOrderCancellationPolicy(order)).toEqual({
        can_cancel: false, can_cancel_payment: false, reason_code: null,
      });
    },
  );

  it('blocks a draft attached to an open table but not a closed one', () => {
    expect(getOrderCancellationPolicy(snapshot({
      state: 'draft', table_sessions: [{ id: 17, closed_at: null }],
    }))).toEqual({
      can_cancel: false, can_cancel_payment: false,
      reason_code: 'ORD_CANCEL_OPEN_TABLE_001',
    });
    expect(getOrderCancellationPolicy(snapshot({
      state: 'draft', table_sessions: [{ id: 17, closed_at: new Date() }],
    })).can_cancel).toBe(true);
  });

  it('a legacy draft with a settled digital payment still requires reversal', () => {
    expect(getOrderCancellationPolicy(snapshot({
      state: 'draft',
      payments: [payment('succeeded', 'ONLINE', 'card')],
    }))).toEqual({
      can_cancel: false,
      can_cancel_payment: false,
      reason_code: PAYMENT_BLOCKER,
    });
  });

  it.each(['delivered', 'finished', 'refunded'])(
    'blocks forced cancellation from %s even without line snapshots',
    (state) => expect(getCancellationBlocker(snapshot({ state }))).toBe(STOCK_BLOCKER),
  );

  it('blocks cancelling a legacy unpaid order with committed stock, but not its (unsettled) payment', () => {
    // Regla del dueño: el stock comprometido bloquea cancelar la ORDEN, nunca
    // cancelar el PAGO. Un wompi `pending` no está liquidado → no pide reversa.
    expect(getOrderCancellationPolicy(snapshot({
      state: 'pending_payment',
      order_items: [{ inventory_committed: true }],
      payments: [payment('pending', 'ONLINE', 'wompi')],
    }))).toEqual({ can_cancel: false, can_cancel_payment: true, reason_code: STOCK_BLOCKER });
  });

  it('gives inventory precedence over a confirmed digital payment', () => {
    expect(getCancellationBlocker(snapshot({
      order_items: [{ inventory_committed: true }],
      payments: [payment('succeeded', 'ONLINE', 'wompi')],
    }))).toBe(STOCK_BLOCKER);
  });

  it.each(['2026-09-20T00:00:00Z', new Date('2026-09-20T00:00:00Z')])(
    'blocks line delivery evidence even when inventory was not committed: %s',
    (delivered_at) => expect(getCancellationBlocker(snapshot({
      order_items: [{ delivered_at }],
    }))).toBe(STOCK_BLOCKER),
  );

  it('recognizes order delivery metadata persisted outside the state column', () => {
    expect(getCancellationBlocker(snapshot({
      internal_notes: JSON.stringify({ _flow_metadata: { delivered_at: '2026-09-20T00:00:00Z' } }),
    }))).toBe(STOCK_BLOCKER);
  });

  it.each(['plain text', '{malformed', 'null', '{}'])(
    'does not invent delivery from legacy notes: %s',
    (internal_notes) => expect(getCancellationBlocker(snapshot({ internal_notes }))).toBeNull(),
  );

  it('leaves fired kitchen lines to the existing reuse/waste lifecycle', () => {
    expect(getCancellationBlocker(snapshot({
      order_items: [{
        inventory_consumed_at_fire: true,
        inventory_committed: true,
        delivered_at: '2026-09-20T00:00:00Z',
      }],
      payments: [payment('succeeded', 'DIRECT', 'cash')],
    }))).toBeNull();
  });

  it('does not let a kitchen line hide committed retail stock in a mixed order', () => {
    expect(getCancellationBlocker(snapshot({ order_items: [
      { inventory_consumed_at_fire: true },
      { inventory_committed: true, inventory_consumed_at_fire: false },
    ] }))).toBe(STOCK_BLOCKER);
  });

  it('a delivered line already cancelled from the order (delivery reversed) no longer blocks the order (D9, QUI-1192)', () => {
    expect(getCancellationBlocker(snapshot({ order_items: [
      { inventory_committed: true, delivered_at: '2026-12-08T15:00:00Z', cancelled_at: '2026-12-08T15:05:00Z' },
      { inventory_committed: false },
    ] }))).toBeNull();
  });

  it('a live delivered line still blocks next to a reversed one (D9, QUI-1192)', () => {
    expect(getCancellationBlocker(snapshot({ order_items: [
      { inventory_committed: true, delivered_at: '2026-12-08T15:00:00Z', cancelled_at: '2026-12-08T15:05:00Z' },
      { inventory_committed: true, delivered_at: '2026-12-08T15:00:00Z', cancelled_at: null },
    ] }))).toBe(STOCK_BLOCKER);
  });

  it.each(['succeeded', 'captured', 'partially_refunded', 'refunded'])(
    'requires processor reversal for %s ONLINE even without committed stock',
    (state) => expect(getOrderCancellationPolicy(snapshot({
      payments: [payment(state, 'ONLINE', 'card')],
    }))).toEqual({ can_cancel: false, can_cancel_payment: false, reason_code: PAYMENT_BLOCKER }),
  );

  it('recognizes legacy deferred type wallet without processing_mode', () => {
    expect(getCancellationBlocker(snapshot({
      payments: [payment('succeeded', undefined, 'wallet')],
    }))).toBe(PAYMENT_BLOCKER);
  });

  it.each([undefined, 'DIRECT', 'ONLINE'])(
    'a whole Wompi payment (%s) lets the order be cancelled (Wompi is asked for it) but never voided by hand',
    (mode) => {
      for (const state of ['succeeded', 'captured']) {
        expect(getOrderCancellationPolicy(snapshot({ payments: [payment(state, mode, 'wompi')] })))
          .toEqual({ can_cancel: true, can_cancel_payment: false, reason_code: null });
      }
    },
  );

  it('a Wompi payment returned only in part still needs its own flow', () => {
    expect(getCancellationBlocker(snapshot({ payments: [payment('partially_refunded', 'ONLINE', 'wompi')] }))).toBe(PAYMENT_BLOCKER);
  });

  it('QUI-1397: a Wompi payment already returned whole lets the order be cancelled, never voided by hand', () => {
    expect(getOrderCancellationPolicy(snapshot({ payments: [payment('refunded', 'ONLINE', 'wompi')] })))
      .toEqual({ can_cancel: true, can_cancel_payment: false, reason_code: null });
  });

  it('a delivered order paid through Wompi is still not cancellable', () => {
    expect(getCancellationBlocker(snapshot({
      order_items: [{ inventory_committed: true, delivered_at: '2026-12-08T15:00:00Z' }],
      payments: [payment('succeeded', 'ONLINE', 'wompi')],
    }))).toBe(STOCK_BLOCKER);
  });

  it.each(['cash', 'card', 'bank_transfer', 'cash_on_delivery'])(
    'preserves known direct settled method %s with no delivery',
    (type) => expect(getOrderCancellationPolicy(snapshot({
      payments: [payment('succeeded', undefined, type)],
    }))).toEqual({ can_cancel: true, can_cancel_payment: true, reason_code: null }),
  );

  it.each(['DIRECT', 'ON_DELIVERY'])(
    'uses explicit processing_mode %s for current methods',
    (mode) => expect(getCancellationBlocker(snapshot({
      payments: [payment('succeeded', mode, 'custom')],
    }))).toBeNull(),
  );

  it.each(['pending', 'failed', 'cancelled', 'authorized'])(
    'does not mistake uncollected payment state %s for captured money',
    (state) => expect(getCancellationBlocker(snapshot({
      payments: [payment(state, 'ONLINE', 'wompi')],
    }))).toBeNull(),
  );

  it.each([
    { state: 'succeeded' },
    { state: 'succeeded', store_payment_method: null },
    { state: 'captured', store_payment_method: { system_payment_method: null } },
    payment('succeeded', undefined, undefined),
    payment('succeeded', undefined, 'unknown'),
  ])('fails closed for a settled payment with missing/unknown method: %j', (row) => {
    expect(getCancellationBlocker(snapshot({ payments: [row] }))).toBe(PAYMENT_BLOCKER);
  });

  it('does not mutate the snapshot or use a cash payment to hide a second online charge', () => {
    const order = snapshot({ payments: [
      payment('succeeded', 'DIRECT', 'cash'),
      payment('succeeded', 'ONLINE', 'card'),
    ] });
    const before = JSON.stringify(order);
    expect(getCancellationBlocker(order)).toBe(PAYMENT_BLOCKER);
    expect(JSON.stringify(order)).toBe(before);
  });

  describe('bank_transfer — cobro confirmado a mano, se anula localmente como el efectivo', () => {
    it.each(['succeeded', 'captured', 'partially_refunded', 'refunded'])(
      'no exige reversa de pasarela para una transferencia %s sembrada ONLINE',
      (state) => {
        expect(hasNonDirectSettledPayment([payment(state, 'ONLINE', 'bank_transfer')])).toBe(false);
        expect(getCancellationBlocker(snapshot({
          payments: [payment(state, 'ONLINE', 'bank_transfer')],
        }))).toBeNull();
      },
    );

    it('processing con transferencia ONLINE: cancelable y con anulación de pago', () => {
      expect(getOrderCancellationPolicy(snapshot({
        payments: [payment('succeeded', 'ONLINE', 'bank_transfer')],
      }))).toEqual({ can_cancel: true, can_cancel_payment: true, reason_code: null });
    });

    it.each(['shipped', 'delivered'])(
      'habilita can_cancel_payment en %s con una transferencia ONLINE liquidada',
      (state) => expect(getOrderCancellationPolicy(snapshot({
        state,
        payments: [payment('succeeded', 'ONLINE', 'bank_transfer')],
      })).can_cancel_payment).toBe(true),
    );

    it('una transferencia o un cobro Wompi no tapan un cobro wallet en la misma orden', () => {
      for (const type of ['bank_transfer', 'wompi']) {
        expect(getCancellationBlocker(snapshot({ payments: [
          payment('succeeded', 'ONLINE', type),
          payment('succeeded', 'ONLINE', 'wallet'),
        ] }))).toBe(PAYMENT_BLOCKER);
      }
    });

    it('otro método ONLINE (card por pasarela) sigue bloqueado', () => {
      expect(hasNonDirectSettledPayment([payment('succeeded', 'ONLINE', 'card')])).toBe(true);
    });
  });

  describe('B4/B1b (release-855 + order-truth-and-invoice-tz) — fulfilled-state payment-only cancellation', () => {
    it.each(['shipped', 'delivered'])(
      'allows can_cancel_payment on %s with a settled direct payment, stock blocker aside',
      (state) => {
        const policy = getOrderCancellationPolicy(snapshot({
          state,
          payments: [payment('succeeded', 'DIRECT', 'cash')],
        }));
        expect(policy.can_cancel).toBe(false);
        expect(policy.reason_code).toBe(state === 'shipped' ? null : STOCK_BLOCKER);
        expect(policy.can_cancel_payment).toBe(true);
      },
    );

    it('rejects can_cancel_payment on finished — B1b hard-reject, use a refund instead (ORD_PAYMENT_CANCEL_FINISHED_001 at the service)', () => {
      const policy = getOrderCancellationPolicy(snapshot({
        state: 'finished',
        payments: [payment('succeeded', 'DIRECT', 'cash')],
      }));
      expect(policy.can_cancel_payment).toBe(false);
    });

    it.each(['delivered', 'finished'])(
      'keeps can_cancel_payment false on %s when the settled payment is non-direct',
      (state) => expect(getOrderCancellationPolicy(snapshot({
        state,
        payments: [payment('succeeded', 'ONLINE', 'wompi')],
      })).can_cancel_payment).toBe(false),
    );

    it.each(['delivered', 'finished'])(
      'keeps can_cancel_payment false on %s with no settled payment at all',
      (state) => expect(getOrderCancellationPolicy(snapshot({
        state,
        payments: [payment('pending', 'DIRECT', 'cash')],
      })).can_cancel_payment).toBe(false),
    );

    it('does not extend the delivered/finished carve-out to refunded orders', () => {
      expect(getOrderCancellationPolicy(snapshot({
        state: 'refunded',
        payments: [payment('succeeded', 'DIRECT', 'cash')],
      })).can_cancel_payment).toBe(false);
    });
  });
});

describe('D — cancelar el PAGO no lo bloquea el stock comprometido (regla del dueño)', () => {
  const stockEvidence = [
    { inventory_committed: true, inventory_consumed_at_fire: false },
    { inventory_committed: false, inventory_consumed_at_fire: false, delivered_at: '2026-09-20T00:00:00Z' },
  ];

  it.each(['processing', 'pending_payment'])(
    '%s con stock comprometido + pago directo: can_cancel_payment=true, can_cancel sigue bloqueado',
    (state) => {
      for (const item of stockEvidence) {
        expect(getOrderCancellationPolicy(snapshot({
          state,
          order_items: [item],
          payments: [payment('succeeded', 'DIRECT', 'cash')],
        }))).toEqual({ can_cancel: false, can_cancel_payment: true, reason_code: STOCK_BLOCKER });
      }
    },
  );

  it('processing con stock comprometido + pasarela liquidada: el pago sigue exigiendo reversa', () => {
    expect(getOrderCancellationPolicy(snapshot({
      state: 'processing',
      order_items: [{ inventory_committed: true }],
      payments: [payment('succeeded', 'ONLINE', 'wompi')],
    }))).toEqual({ can_cancel: false, can_cancel_payment: false, reason_code: STOCK_BLOCKER });
  });

  it('finished nunca habilita cancelar el pago, aunque sea efectivo', () => {
    expect(getOrderCancellationPolicy(snapshot({
      state: 'finished',
      payments: [payment('succeeded', 'DIRECT', 'cash')],
    })).can_cancel_payment).toBe(false);
  });

  describe('anticipo de reserva/atención (QUI-1194)', () => {
    const cash = { processing_mode: 'DIRECT', type: 'cash' };
    it.each(['SVC-12-ADVANCE-1', 'RSV-3-ADVANCE-2'])('%s con método directo cuenta como no directo (nunca se reversa desde Órdenes)', (transaction_id) => {
      const pay = { state: 'succeeded', transaction_id, store_payment_method: { system_payment_method: cash } };
      expect(hasNonDirectSettledPayment([pay])).toBe(true);
      expect(getCancellationBlocker(snapshot({ payments: [pay] }))).toBe(PAYMENT_BLOCKER);
    });
    it('un pago directo común y un anticipo anulado no cambian', () => {
      expect(hasNonDirectSettledPayment([{ state: 'succeeded', transaction_id: 'PAY-1', store_payment_method: { system_payment_method: cash } }])).toBe(false);
      expect(hasNonDirectSettledPayment([{ state: 'cancelled', transaction_id: 'SVC-12-ADVANCE-1', store_payment_method: { system_payment_method: cash } }])).toBe(false);
    });
  });
});
