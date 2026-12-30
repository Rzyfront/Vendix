import {
  canPay,
  canCancelPayment,
  canCancelPaymentAsRole,
  canRefund,
  PRE_DELIVERY_REFUNDABLE_ORDER_STATES,
  orderOverpaidAfterRemoving,
  canCancel,
  canConfirmPayment,
  canAssignShipping,
  canConfirmDelivery,
  canEditOrder,
  canReactivate,
  canReactivateAsRole,
  canFastTrack,
  canCreditPayment,
  requiresPaymentRegistration,
  canDispatchOrder,
  canManualShip,
  canReadyForPickupBeforePayment,
  canDirectDeliver,
  canSendFromList,
  canCollectViaShip,
  hasKitchenLinesAwaitingHandoff,
  kitchenHandoffBlocker,
  kitchenDispatchBlocker,
  kitchenDispatchError,
  describeKitchenHandoffBlocker,
  canDeliverItem,
  canCancelItem,
  isCreditSaleWithAbono,
  canReverseDeliveredItem,
  canResendItem,
  computeItemActions,
  computeOrderActions,
  REFUNDABLE_ORDER_STATES,
  OrderActionSnapshot,
  OrderItemActionSnapshot,
  isServiceOnlyOrder,
  isZeroTotalServiceOrder,
  isZeroTotalFinishCandidate,
  hasLiveOrderLine,
  canFinishZeroTotalOrder,
  getUnpaidBalanceForFinish,
} from './order-action-policy.util';
import { ErrorCodes } from 'src/common/errors/error-codes';

const ALREADY_PAID = 'ORD_PAY_ALREADY_PAID_001';
const CANCEL_FINISHED = 'ORD_PAYMENT_CANCEL_FINISHED_001';
const REVERSAL_REQUIRED = 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001';
const INVOICED = 'ORD_PAYMENT_CANCEL_INVOICED_001';
const SPLIT_LOCKED = 'SPLIT_ACCOUNT_LOCKED';
const ITEM_NOT_DELIVERABLE = 'ORDER_ITEM_NOT_DELIVERABLE';

function order(
  overrides: Partial<OrderActionSnapshot> & { remaining_balance?: number | null } = {},
): OrderActionSnapshot {
  return {
    state: 'created',
    grand_total: 100,
    payments: [],
    refunds: [],
    order_items: [{ inventory_committed: false, inventory_consumed_at_fire: false }],
    ...overrides,
  };
}

function directPayment(amount: number): NonNullable<OrderActionSnapshot['payments']>[number] {
  return {
    state: 'succeeded',
    amount,
    withheld_amount: 0,
    store_payment_method: { system_payment_method: { processing_mode: 'DIRECT', type: 'cash' } },
  };
}

function gatewayPayment(amount: number): NonNullable<OrderActionSnapshot['payments']>[number] {
  return {
    state: 'succeeded',
    amount,
    withheld_amount: 0,
    store_payment_method: { system_payment_method: { processing_mode: 'ONLINE', type: 'wompi' } },
  };
}

function bankTransferPayment(amount: number): NonNullable<OrderActionSnapshot['payments']>[number] {
  // Sembrada `processing_mode: 'ONLINE'` en todas las tiendas, pero se
  // confirma a mano: no hay pasarela que reversar.
  return {
    state: 'succeeded',
    amount,
    withheld_amount: 0,
    store_payment_method: { system_payment_method: { processing_mode: 'ONLINE', type: 'bank_transfer' } },
  };
}

describe('order-action-policy — canPay (B1b)', () => {
  it('QUI-1488: no cobra una mesa que ya espera una transferencia; si Pagos la rechazó, sí', () => {
    const awaited = (metadata: Record<string, unknown>, table_session_id: number | null = 7) => ({
      ...bankTransferPayment(60),
      state: 'pending',
      gateway_response: { table_session_id, metadata: { awaiting_bank: true, ...metadata } },
    });
    expect(canPay(order({ state: 'draft', payments: [awaited({})] }))).toEqual({
      enabled: false,
      reason: 'POS_TABLE_AWAITING_TRANSFER_001',
    });
    const rejected = awaited({ bank_rejected_at: '2026-12-29T10:00:00.000Z' });
    expect(canPay(order({ state: 'draft', payments: [rejected] }))).toEqual({ enabled: true });
    // Una venta de caja en espera se puede completar con otro medio, como antes.
    expect(canPay(order({ state: 'pending_payment', payments: [awaited({}, null)] }))).toEqual({ enabled: true });
  });

  it.each(['delivered', 'finished'])(
    'entrega parcial en ruta («%s»): cobrado lo entregado y condonado el resto, no ofrece cobrar $0',
    (state) => {
      const routed = { state, grand_total: 100, payments: [directPayment(60)] };
      expect(canPay(order({ ...routed, remaining_balance: 0 }))).toEqual({
        enabled: false,
        reason: ALREADY_PAID,
      });
      expect(canPay(order({ ...routed, remaining_balance: 40 }))).toEqual({ enabled: true });
    },
  );

  it.each(['draft', 'created', 'pending_payment', 'shipped', 'delivered', 'finished'])(
    'enables pay on unpaid %s',
    (state) => {
      expect(canPay(order({ state, payments: [] }))).toEqual({ enabled: true });
    },
  );

  it.each(['processing', 'cancelled', 'refunded'])(
    'disables pay outside the payable state set: %s',
    (state) => expect(canPay(order({ state })).enabled).toBe(false),
  );

  it('rejects a fully-settled order with ORD_PAY_ALREADY_PAID_001', () => {
    const result = canPay(order({ state: 'shipped', payments: [directPayment(100)] }));
    expect(result).toEqual({ enabled: false, reason: ALREADY_PAID });
  });

  it('an active financial split locks pay even when unpaid', () => {
    const result = canPay(order({ state: 'created', active_financial_split_id: 42 }));
    expect(result).toEqual({ enabled: false, reason: SPLIT_LOCKED });
  });

  it('the split lock takes precedence over the already-paid check', () => {
    const result = canPay(
      order({ state: 'shipped', active_financial_split_id: 42, payments: [directPayment(100)] }),
    );
    expect(result.reason).toBe(SPLIT_LOCKED);
  });

  it('pay stays enabled on delivered when not yet fully settled (settles money only, does not finalize)', () => {
    expect(canPay(order({ state: 'delivered', grand_total: 100, payments: [directPayment(40)] }))).toEqual({
      enabled: true,
    });
  });
});

describe('order-action-policy — canCancelPayment (B4/B1b)', () => {
  it('hard-rejects finished — use a refund instead', () => {
    expect(canCancelPayment(order({ state: 'finished', payments: [directPayment(100)] }))).toEqual({
      enabled: false,
      reason: CANCEL_FINISHED,
    });
  });

  it('an active financial split locks cancel_payment even on an otherwise-eligible state', () => {
    expect(
      canCancelPayment(
        order({ state: 'shipped', active_financial_split_id: 7, payments: [directPayment(100)] }),
      ),
    ).toEqual({ enabled: false, reason: SPLIT_LOCKED });
  });

  it.each(['shipped', 'delivered'])(
    'enables a DIRECT settled payment reversal on %s with no invoice issued',
    (state) => {
      expect(canCancelPayment(order({ state, payments: [directPayment(100)] }))).toEqual({
        enabled: true,
      });
    },
  );

  it.each(['shipped', 'delivered'])(
    'requires a gateway reversal instead on %s for a non-direct settled payment',
    (state) => {
      expect(canCancelPayment(order({ state, payments: [gatewayPayment(100)] }))).toEqual({
        enabled: false,
        reason: REVERSAL_REQUIRED,
      });
    },
  );

  it.each(['shipped', 'delivered', 'pending_payment', 'processing'])(
    'enables cancel_payment on %s for a settled bank transfer seeded ONLINE (local void, like cash)',
    (state) => {
      expect(canCancelPayment(order({ state, payments: [bankTransferPayment(100)] }))).toEqual({
        enabled: true,
      });
    },
  );

  it('keeps requiring a gateway reversal when a bank transfer is mixed with a Wompi leg', () => {
    expect(
      canCancelPayment(
        order({ state: 'delivered', payments: [bankTransferPayment(50), gatewayPayment(50)] }),
      ),
    ).toEqual({ enabled: false, reason: REVERSAL_REQUIRED });
  });

  it.each(['shipped', 'delivered'])(
    'rejects on %s once a sales invoice has already been issued',
    (state) => {
      expect(
        canCancelPayment(
          order({ state, payments: [directPayment(100)], hasIssuedSalesInvoice: true }),
        ),
      ).toEqual({ enabled: false, reason: INVOICED });
    },
  );

  it.each(['shipped', 'delivered'])(
    'disables on %s with no settled payment at all',
    (state) => expect(canCancelPayment(order({ state, payments: [] })).enabled).toBe(false),
  );

  it.each(['pending_payment', 'processing'])(
    'delegates to the cancellation policy on %s (reservations only, no blockers)',
    (state) => {
      expect(canCancelPayment(order({ state, payments: [] }))).toEqual({ enabled: true });
    },
  );

  it.each(['draft', 'created', 'cancelled', 'refunded'])(
    'disables cancel_payment on %s (not a payment-cancelable state)',
    (state) => expect(canCancelPayment(order({ state })).enabled).toBe(false),
  );
});

describe('order-action-policy — canCancelPaymentAsRole', () => {
  const eligible = order({ state: 'shipped', payments: [directPayment(100)] });

  it('permits owner/admin (case-insensitive)', () => {
    expect(canCancelPaymentAsRole(eligible, { roles: ['OWNER'] })).toEqual({ enabled: true });
    expect(canCancelPaymentAsRole(eligible, { roles: ['admin'] })).toEqual({ enabled: true });
  });

  it('forbids a non owner/admin role regardless of state eligibility', () => {
    expect(canCancelPaymentAsRole(eligible, { roles: ['cashier'] })).toEqual({
      enabled: false,
      reason: 'FORBIDDEN',
    });
  });

  it('stays permissive (delegates to the state/payment predicate) when roles are not resolved', () => {
    expect(canCancelPaymentAsRole(eligible, {})).toEqual({ enabled: true });
  });
});

describe('order-action-policy — canRefund', () => {
  it('exposes the exact refundable-state list refund-flow.service.ts reuses', () => {
    expect([...REFUNDABLE_ORDER_STATES].sort()).toEqual([
      'created', 'delivered', 'finished', 'pending_delivery', 'pending_payment', 'processing', 'shipped',
    ]);
    expect([...PRE_DELIVERY_REFUNDABLE_ORDER_STATES].sort()).toEqual([
      'created', 'pending_delivery', 'pending_payment', 'processing', 'shipped',
    ]);
  });

  it.each(['delivered', 'finished'])('enables refund on %s', (state) =>
    expect(canRefund(order({ state }))).toEqual({ enabled: true }),
  );

  it.each(['draft', 'cancelled', 'refunded'])(
    'disables refund on %s',
    (state) => expect(canRefund(order({ state })).enabled).toBe(false),
  );

  // QUI-1210 S4.2 — a charged order can be refunded before delivery.
  it.each(['created', 'pending_payment', 'processing', 'shipped', 'pending_delivery'])(
    'QUI-1210: enables refund on %s when the order is fully paid',
    (state) =>
      expect(canRefund(order({ state, payments: [directPayment(100)] }))).toEqual({ enabled: true }),
  );

  it.each(['created', 'processing', 'pending_delivery'])(
    'QUI-1210: disables refund on %s with a partial payment and says how to go on',
    (state) => {
      const result = canRefund(order({ state, payments: [directPayment(30)] }));
      expect(result).toEqual({
        enabled: false,
        reason: ErrorCodes.REFUND_PRE_DELIVERY_NOT_FULLY_PAID_001.code,
      });
    },
  );

  it('QUI-1210: disables refund on processing without any payment', () =>
    expect(canRefund(order({ state: 'processing' })).enabled).toBe(false),
  );

  it('QUI-1210: disables refund before delivery on an invoiced order, with the server reason', () =>
    expect(
      canRefund(order({ state: 'processing', payments: [directPayment(100)], invoiceLocked: true })),
    ).toEqual({ enabled: false, reason: ErrorCodes.ORD_INVOICED_LOCKED_001.code }),
  );

  it('QUI-1210: disables refund before delivery on a split order, with the server reason', () =>
    expect(
      canRefund(
        order({ state: 'processing', payments: [directPayment(100)], active_financial_split_id: 7 } as any),
      ),
    ).toEqual({ enabled: false, reason: 'SPLIT_ACCOUNT_LOCKED' }),
  );

  it.each(['delivered', 'finished'])('QUI-1210: an invoiced %s order still refunds as before', (state) =>
    expect(canRefund(order({ state, invoiceLocked: true }))).toEqual({ enabled: true }),
  );

  it.each(['delivered', 'finished'])('P3-3: disables refund on %s with the guard reason when a deposit advance is live', (state) => {
    const result = canRefund(order({ state, hasLiveDepositAdvance: true } as any));
    expect(result.enabled).toBe(false);
    expect(result.reason).toContain('anticipo de una reserva o de una atención');
  });
});

describe('order-action-policy — canCancel', () => {
  it.each(['draft', 'created', 'pending_payment', 'processing'])(
    'enables cancel on %s with no blockers',
    (state) => expect(canCancel(order({ state }))).toEqual({ enabled: true }),
  );

  it.each(['delivered', 'finished', 'refunded'])(
    'disables forced cancellation on %s (stock/delivery blocker)',
    (state) =>
      expect(canCancel(order({ state }))).toEqual({
        enabled: false,
        reason: 'ORD_CANCEL_STOCK_COMMITTED_001',
      }),
  );
});

describe('order-action-policy — canAssignShipping', () => {
  it('enables when no method is assigned and it is not a direct-delivery order', () => {
    expect(canAssignShipping(order({ shipping_method_id: null, delivery_type: 'shipping' }))).toEqual({
      enabled: true,
    });
  });

  it('disables once a method is already assigned', () => {
    expect(canAssignShipping(order({ shipping_method_id: 5, delivery_type: 'shipping' })).enabled).toBe(
      false,
    );
  });

  it('disables for direct_delivery even with no method assigned', () => {
    expect(
      canAssignShipping(order({ shipping_method_id: null, delivery_type: 'direct_delivery' })).enabled,
    ).toBe(false);
  });
});

describe('order-action-policy — canConfirmDelivery', () => {
  it.each(['delivered', 'processing'])('enables on %s with no pending kitchen items (paid)', (state) =>
    expect(
      canConfirmDelivery(order({ state, remaining_balance: 0, payments: [directPayment(100)] })),
    ).toEqual({ enabled: true }),
  );

  it.each(['delivered', 'processing'])('disables on %s with an unpaid non-credit balance', (state) =>
    expect(canConfirmDelivery(order({ state }))).toEqual({
      enabled: false,
      reason: 'ORD_FINISH_UNPAID_BALANCE_001',
    }),
  );

  it('enables an unpaid credit sale (payment_form 2)', () =>
    expect(canConfirmDelivery(order({ state: 'delivered', payment_form: '2' }))).toEqual({ enabled: true }),
  );

  it.each(['delivered', 'processing'])('disables on %s while kitchen items are still pending', (state) =>
    expect(canConfirmDelivery(order({ state, hasPendingKitchen: true }))).toEqual({
      enabled: false,
      reason: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    }),
  );

  it.each(['created', 'shipped', 'finished', 'cancelled'])('disables outside delivered/processing: %s', (state) =>
    expect(canConfirmDelivery(order({ state })).enabled).toBe(false),
  );
});

function item(overrides: Partial<OrderItemActionSnapshot> = {}): OrderItemActionSnapshot {
  return { order_state: 'processing', ...overrides };
}

describe('order-action-policy — canDeliverItem (B1b)', () => {
  it.each(['cancelled', 'refunded'])(
    'rejects delivering an item whose ORDER is %s, even before checking kitchen readiness',
    (order_state) =>
      expect(canDeliverItem(item({ order_state, item_type: 'prepared', latestKitchenStatus: 'ready' }))).toEqual({
        enabled: false,
        reason: ITEM_NOT_DELIVERABLE,
      }),
  );

  it('is idempotent: an already-delivered item reads as done regardless of order state otherwise', () => {
    expect(canDeliverItem(item({ delivered_at: new Date(), item_type: 'prepared', latestKitchenStatus: 'firing' }))).toEqual(
      { enabled: true },
    );
  });

  it('blocks a prepared item until the kitchen marks it ready', () => {
    expect(canDeliverItem(item({ item_type: 'prepared', latestKitchenStatus: 'firing' }))).toEqual({
      enabled: false,
      reason: ITEM_NOT_DELIVERABLE,
    });
  });

  describe('QUI-999 B7 — lines the KDS does not manage', () => {
    it.each(['stock', 'production'])(
      'a prepared-typed line sent to %s (skip_kds=true) is deliverable per item',
      (fulfillment_destination) =>
        expect(
          canDeliverItem(item({ item_type: 'prepared', product_type: 'prepared', skip_kds: true, fulfillment_destination })),
        ).toEqual({ enabled: true }),
    );

    it('a legacy prepared line with skip_kds=true is deliverable per item', () =>
      expect(
        canDeliverItem(item({ item_type: 'prepared', skip_kds: true, fulfillment_destination: null })),
      ).toEqual({ enabled: true }));

    it('control: a `kds` line still needs the kitchen to mark it ready', () =>
      expect(
        canDeliverItem(item({ item_type: 'prepared', skip_kds: false, fulfillment_destination: 'kds' })),
      ).toEqual({ enabled: false, reason: ITEM_NOT_DELIVERABLE }));

    it('control: a legacy prepared line with skip_kds=false still needs the kitchen', () =>
      expect(canDeliverItem(item({ item_type: 'prepared', skip_kds: false }))).toEqual({
        enabled: false,
        reason: ITEM_NOT_DELIVERABLE,
      }));

    it('an existing kitchen ticket always wins, even on a stock line', () =>
      expect(
        canDeliverItem(
          item({ item_type: 'prepared', skip_kds: true, fulfillment_destination: 'stock', latestKitchenStatus: 'firing' }),
        ),
      ).toEqual({ enabled: false, reason: ITEM_NOT_DELIVERABLE }));
  });

  describe('kitchen_mode', () => {
    it.each(['pending', 'in_preparation'])(
      'physical + %s => enabled',
      (latestKitchenStatus) =>
        expect(
          canDeliverItem(item({ kitchen_mode: 'physical', item_type: 'prepared', latestKitchenStatus })),
        ).toEqual({ enabled: true }),
    );

    it.each(['pending', 'in_preparation'])('virtual + %s => disabled', (latestKitchenStatus) =>
      expect(
        canDeliverItem(item({ kitchen_mode: 'virtual', item_type: 'prepared', latestKitchenStatus })),
      ).toEqual({ enabled: false, reason: ITEM_NOT_DELIVERABLE }),
    );

    it('ausente + in_preparation => disabled (igual que hoy)', () =>
      expect(canDeliverItem(item({ item_type: 'prepared', latestKitchenStatus: 'in_preparation' }))).toEqual({
        enabled: false,
        reason: ITEM_NOT_DELIVERABLE,
      }));

    it('physical + estado de cocina terminal cancelled => sigue bloqueado', () =>
      expect(
        canDeliverItem(item({ kitchen_mode: 'physical', item_type: 'prepared', latestKitchenStatus: 'cancelled' })),
      ).toEqual({ enabled: false, reason: ITEM_NOT_DELIVERABLE }));

    it('physical + sin ticket de cocina => igual que hoy (prepared exige cocina)', () =>
      expect(canDeliverItem(item({ kitchen_mode: 'physical', item_type: 'prepared' }))).toEqual({
        enabled: false,
        reason: ITEM_NOT_DELIVERABLE,
      }));
  });

  it('allows a prepared item once ready', () => {
    expect(canDeliverItem(item({ item_type: 'prepared', latestKitchenStatus: 'ready' }))).toEqual({
      enabled: true,
    });
  });

  it('gates a physical order item whose product is prepared and KDS is pending', () => {
    expect(canDeliverItem(item({ item_type: 'physical', product_type: 'prepared', latestKitchenStatus: 'pending' }))).toEqual({
      enabled: false,
      reason: ITEM_NOT_DELIVERABLE,
    });
  });

  it('allows a prepared stock item to bypass KDS only without a ticket', () => {
    expect(canDeliverItem(item({ item_type: 'physical', product_type: 'prepared', skip_kds: true }))).toEqual({ enabled: true });
    expect(canDeliverItem(item({ item_type: 'physical', product_type: 'prepared', skip_kds: true, latestKitchenStatus: 'pending' }))).toEqual({
      enabled: false,
      reason: ITEM_NOT_DELIVERABLE,
    });
  });

  it('allows a non-prepared (retail) item with no kitchen gate at all', () => {
    expect(canDeliverItem(item({ item_type: 'retail' }))).toEqual({ enabled: true });
  });

  describe('QUI-761 P2-1 (opción B) — última fila expired: se entrega como una lista', () => {
    // Antes (r2, opción A) se exigía el bloqueo ORDER_ITEM_EXPIRED. Decisión
    // de Rafael (1-dic): el mesero SÍ puede marcar entregada una línea vencida.
    it.each(['virtual', 'physical', undefined] as const)(
      'kitchen_mode %s => entrega permitida',
      (kitchen_mode) =>
        expect(
          canDeliverItem(item({ kitchen_mode, item_type: 'prepared', latestKitchenStatus: 'expired' })),
        ).toEqual({ enabled: true }),
    );

    it('también en una tienda que ya no es restaurante (la fila real manda)', () =>
      expect(
        canDeliverItem(
          item({ item_type: 'physical', latestKitchenStatus: 'expired', isRestaurant: false }),
        ),
      ).toEqual({ enabled: true }));

    it.each(['cancelled', 'refunded'])(
      'orden %s => sigue bloqueada con ORDER_ITEM_NOT_DELIVERABLE (motivo verdadero)',
      (order_state) =>
        expect(
          canDeliverItem(item({ order_state, item_type: 'prepared', latestKitchenStatus: 'expired' })),
        ).toEqual({ enabled: false, reason: ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE.code }),
    );

    it('reenvío y cancelación siguen disponibles como antes', () => {
      const expired = item({ item_type: 'prepared', latestKitchenStatus: 'expired' });
      expect(canResendItem(expired)).toEqual({ enabled: true });
      expect(canCancelItem(expired)).toEqual({ enabled: true });
    });
  });
});

describe('order-action-policy — canCancelItem', () => {
  it.each(['finished', 'cancelled', 'refunded'])('rejects on order state %s', (order_state) =>
    expect(canCancelItem(item({ order_state }))).toEqual({
      enabled: false,
      reason: 'ORD_ITEM_CANCEL_STATE_001',
    }),
  );

  it('rejects once the order has a settled payment', () => {
    expect(canCancelItem(item({ orderHasSettledPayment: true }))).toEqual({
      enabled: false,
      reason: 'TABLE_SESSION_ITEM_NOT_REMOVABLE',
    });
  });

  // QUI-1210 S3.3 — a deposit that the remaining lines still cover keeps the
  // cancel available; a cancel that would leave the order overpaid points to
  // the refund (same reason code as before).
  it('QUI-1210: allows cancel with a partial payment the remaining lines still cover', () => {
    expect(
      canCancelItem(item({ orderHasSettledPayment: true, cancelLeavesOrderOverpaid: false })),
    ).toEqual({ enabled: true });
  });

  it('QUI-1210: rejects cancel when the payment would exceed the remaining total', () => {
    expect(
      canCancelItem(item({ orderHasSettledPayment: true, cancelLeavesOrderOverpaid: true })),
    ).toEqual({ enabled: false, reason: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' });
  });

  it('QUI-1210: an unpaid order ignores the overpaid flag (previous behavior)', () => {
    expect(canCancelItem(item({ cancelLeavesOrderOverpaid: true }))).toEqual({ enabled: true });
  });

  it('QUI-1210: a credit sale with an abono never offers cancel, even if the abono fits', () => {
    expect(
      canCancelItem(
        item({
          creditSaleWithAbono: true,
          orderHasSettledPayment: true,
          cancelLeavesOrderOverpaid: false,
        }),
      ),
    ).toEqual({ enabled: false, reason: 'ORD_ITEM_CANCEL_CREDIT_PAID_001' });
  });

  it('rejects an already-delivered item', () => {
    expect(canCancelItem(item({ delivered_at: new Date() }))).toEqual({
      enabled: false,
      reason: 'ITEM_ALREADY_DELIVERED',
    });
  });

  it('allows cancelling an ordinary unpaid, undelivered item', () => {
    expect(canCancelItem(item())).toEqual({ enabled: true });
  });

  it('rejects an item of an order with a current electronic invoice', () => {
    expect(canCancelItem(item({ invoiceLocked: true }))).toEqual({
      enabled: false,
      reason: 'ORD_INVOICED_LOCKED_001',
    });
  });
});

describe('order-action-policy — isCreditSaleWithAbono (QUI-1210)', () => {
  it.each([
    ['crédito con abono cobrado en caja', { payment_form: '2', total_paid: 20, payments: [directPayment(20)] }, true],
    ['crédito con abono de Cuentas por Cobrar (sin fila de pago)', { payment_form: '2', total_paid: '20.00', payments: [] }, true],
    ['crédito sin abono', { payment_form: '2', total_paid: 0, payments: [] }, false],
    ['crédito con un cobro que no se concretó', { payment_form: '2', total_paid: 0, payments: [{ state: 'failed', amount: 20 }] }, false],
    ['contado con abono', { payment_form: '1', total_paid: 20, payments: [directPayment(20)] }, false],
    ['orden sin forma de pago', { payment_form: null, total_paid: 20, payments: [directPayment(20)] }, false],
  ])('%s → %s', (_label, snapshot, expected) => {
    expect(isCreditSaleWithAbono(snapshot as any)).toBe(expected);
  });
});

describe('order-action-policy — canReverseDeliveredItem', () => {
  it('QUI-1210: a credit sale with an abono never offers the reversal, even without a payment row', () => {
    expect(
      canReverseDeliveredItem(item({ delivered_at: new Date(), creditSaleWithAbono: true })),
    ).toEqual({ enabled: false, reason: 'ORD_ITEM_CANCEL_CREDIT_PAID_001' });
    // Credit without abono keeps offering it.
    expect(
      canReverseDeliveredItem(item({ delivered_at: new Date(), creditSaleWithAbono: false })),
    ).toEqual({ enabled: true });
  });

  it('QUI-1440: the open account of a hotel guest never offers it; once checked out it is a normal sale', () => {
    const line = { delivered_at: new Date(), lodging_folio: { id: 40 } };
    expect(canReverseDeliveredItem(item({ ...line, order_state: 'draft' }))).toEqual({
      enabled: false,
      reason: 'ORD_RESERVATION_LOCKED_001',
    });
    expect(canReverseDeliveredItem(item({ ...line, order_state: 'processing' }))).toEqual({ enabled: true });
  });

  it('does not offer a second reversal after a delivered item was cancelled', () => {
    expect(canReverseDeliveredItem(item({
      delivered_at: new Date(), cancelled_at: new Date(),
    }))).toEqual({ enabled: false, reason: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' });
  });

  it.each(['cancelled', 'refunded', 'finished'])('rejects on order state %s', (order_state) =>
    expect(canReverseDeliveredItem(item({ order_state, delivered_at: new Date() }))).toEqual({
      enabled: false,
      reason: 'ORD_ITEM_CANCEL_STATE_001',
    }),
  );

  it('rejects once the order has a settled payment', () => {
    expect(
      canReverseDeliveredItem(item({ delivered_at: new Date(), orderHasSettledPayment: true })),
    ).toEqual({ enabled: false, reason: 'ORD_ITEM_CANCEL_PAID_001' });
  });

  it('rejects a delivered item of an order with a current electronic invoice', () => {
    expect(
      canReverseDeliveredItem(item({ delivered_at: new Date(), invoiceLocked: true })),
    ).toEqual({ enabled: false, reason: 'ORD_INVOICED_LOCKED_001' });
  });

  it('rejects an item that was never delivered', () => {
    expect(canReverseDeliveredItem(item({ delivered_at: null }))).toEqual({
      enabled: false,
      reason: 'TABLE_SESSION_ITEM_NOT_REMOVABLE',
    });
  });

  it('allows reversing a delivered, unpaid item', () => {
    expect(canReverseDeliveredItem(item({ delivered_at: new Date() }))).toEqual({ enabled: true });
  });
});

describe('order-action-policy — canResendItem', () => {
  it('disables for a non-prepared item', () => {
    expect(canResendItem(item({ item_type: 'retail', latestKitchenStatus: 'firing' })).enabled).toBe(false);
  });

  it('disables a prepared item that was never fired', () => {
    expect(canResendItem(item({ item_type: 'prepared', latestKitchenStatus: null })).enabled).toBe(false);
  });

  it.each(['delivered', 'cancelled'])('rejects a terminal kitchen status %s', (latestKitchenStatus) =>
    expect(canResendItem(item({ item_type: 'prepared', latestKitchenStatus }))).toEqual({
      enabled: false,
      reason: 'KITCHEN_FIRE_NOT_RESENDABLE',
    }),
  );

  it('QUI-761 P3-5: permite reenviar una línea vencida y no entregada (es la vía de recuperación)', () => {
    expect(
      canResendItem(item({ item_type: 'prepared', latestKitchenStatus: 'expired', delivered_at: null })),
    ).toEqual({ enabled: true });
  });

  it('QUI-761 r4 P1-1: una línea vencida y ya entregada no es reenviable', () => {
    expect(
      canResendItem(
        item({ item_type: 'prepared', latestKitchenStatus: 'expired', delivered_at: new Date('2026-12-01T20:00:00Z') }),
      ),
    ).toEqual({ enabled: false, reason: 'KITCHEN_FIRE_NOT_RESENDABLE' });
  });

  it('QUI-761 r4 P1-1: en orden cancelada el veto por delivered_at se levanta (remake post-cancelación)', () => {
    expect(
      canResendItem(
        item({
          order_state: 'cancelled',
          item_type: 'prepared',
          latestKitchenStatus: 'expired',
          delivered_at: new Date('2026-12-01T20:00:00Z'),
        }),
      ),
    ).toEqual({ enabled: true });
  });

  it('allows resending a prepared item still in flight', () => {
    expect(canResendItem(item({ item_type: 'prepared', latestKitchenStatus: 'firing' }))).toEqual({
      enabled: true,
    });
  });
});

describe('order-action-policy — computeItemActions', () => {
  it('returns all four item action codes', () => {
    const actions = computeItemActions(item({ item_type: 'retail' }));
    expect(actions.map((a) => a.code).sort()).toEqual(
      ['cancel', 'deliver', 'resend', 'reverse_delivered'].sort(),
    );
  });
});

describe('order-action-policy — computeOrderActions', () => {
  it('matches the manual getAvailableActions computation for a fresh unpaid created order', () => {
    const actions = computeOrderActions(
      order({ state: 'created', shipping_method_id: null, delivery_type: 'shipping' }),
    );
    expect(actions).toEqual([
      { code: 'pay', enabled: true },
      { code: 'cancel_payment', enabled: false },
      { code: 'cancel', enabled: true },
      { code: 'refund', enabled: false },
      { code: 'assign_shipping', enabled: true },
      { code: 'confirm_delivery', enabled: false },
    ]);
  });

  it('a finished, fully-paid order: pay/cancel_payment closed, refund open', () => {
    const actions = computeOrderActions(
      order({
        state: 'finished',
        payments: [directPayment(100)],
        shipping_method_id: 10,
        delivery_type: 'shipping',
      }),
      { roles: ['admin'] },
    );
    expect(actions).toEqual([
      { code: 'pay', enabled: false, reason: ALREADY_PAID },
      { code: 'cancel_payment', enabled: false, reason: CANCEL_FINISHED },
      { code: 'cancel', enabled: false, reason: 'ORD_CANCEL_STOCK_COMMITTED_001' },
      { code: 'refund', enabled: true },
      { code: 'assign_shipping', enabled: false },
      { code: 'confirm_delivery', enabled: false },
    ]);
  });

  it('a cashier cannot cancel_payment even when the state/payment predicate alone would allow it', () => {
    const actions = computeOrderActions(
      order({ state: 'shipped', payments: [directPayment(100)] }),
      { roles: ['cashier'] },
    );
    const cancelPayment = actions.find((a) => a.code === 'cancel_payment');
    expect(cancelPayment).toEqual({ code: 'cancel_payment', enabled: false, reason: 'FORBIDDEN' });
  });
});

// ---------------------------------------------------------------------------
// order-truth-and-invoice-tz plan — Step 1b predicates (new order-level
// action codes added alongside `getAvailableActions`'s rewrite).
// ---------------------------------------------------------------------------

describe('order-action-policy — canEditOrder', () => {
  it.each(['draft', 'created'])('enables edit for owner/admin on %s', (state) =>
    expect(canEditOrder(order({ state }), { roles: ['owner'] })).toEqual({ enabled: true }),
  );

  it.each(['pending_payment', 'processing', 'shipped', 'delivered', 'finished', 'cancelled'])(
    'disables edit outside draft/created: %s',
    (state) => expect(canEditOrder(order({ state }), { roles: ['owner'] }).enabled).toBe(false),
  );

  it('rejects a non-owner/admin role with FORBIDDEN', () => {
    expect(canEditOrder(order({ state: 'draft' }), { roles: ['cashier'] })).toEqual({
      enabled: false,
      reason: 'FORBIDDEN',
    });
  });

  it('rejects when the order is financial-split locked, even for owner', () => {
    expect(
      canEditOrder(order({ state: 'draft', active_financial_split_id: 9 }), { roles: ['owner'] }),
    ).toEqual({ enabled: false, reason: SPLIT_LOCKED });
  });

  // QUI-1259 — misma regla que rechazan los dos editores.
  it.each([
    ['crédito con abono de Cuentas por Cobrar', '2', 20, false],
    ['crédito sin abono', '2', 0, true],
    ['contado con pago', '1', 20, true],
  ])('%s', (_label, payment_form, total_paid, enabled) =>
    expect(
      canEditOrder(order({ state: 'created', payment_form, total_paid }), { roles: ['owner'] }),
    ).toEqual(enabled ? { enabled } : { enabled, reason: 'ORD_EDIT_CREDIT_PAID_001' }),
  );
});

describe('order-action-policy — canReactivate', () => {
  it('enables only on cancelled', () => {
    expect(canReactivate({ state: 'cancelled' })).toEqual({ enabled: true });
  });

  it.each(['draft', 'created', 'pending_payment', 'processing', 'shipped', 'delivered', 'finished'])(
    'disables outside cancelled: %s',
    (state) => expect(canReactivate({ state }).enabled).toBe(false),
  );

  // QUI-1063 — la orden de una reserva de hotel no se reactiva desde Órdenes:
  // el botón debe salir deshabilitado con el motivo, no fallar al confirmar.
  it('disables a cancelled hotel-reservation order with ORD_RESERVATION_LOCKED_001', () => {
    expect(canReactivate({ state: 'cancelled', lodging_folio: { id: 40 } })).toEqual({
      enabled: false,
      reason: 'ORD_RESERVATION_LOCKED_001',
    });
  });

  it('keeps a cancelled non-hotel order reactivable (lodging_folio null)', () => {
    expect(canReactivate({ state: 'cancelled', lodging_folio: null })).toEqual({ enabled: true });
  });
});

describe('order-action-policy — canReactivateAsRole', () => {
  const eligible = { state: 'cancelled' };

  it('permits owner/admin (case-insensitive)', () => {
    expect(canReactivateAsRole(eligible, { roles: ['OWNER'] })).toEqual({ enabled: true });
    expect(canReactivateAsRole(eligible, { roles: ['admin'] })).toEqual({ enabled: true });
  });

  it('forbids a non owner/admin role regardless of state eligibility', () => {
    expect(canReactivateAsRole(eligible, { roles: ['cashier'] })).toEqual({
      enabled: false,
      reason: 'FORBIDDEN',
    });
  });

  it('stays permissive (delegates to the state predicate) when roles are not resolved', () => {
    expect(canReactivateAsRole(eligible, {})).toEqual({ enabled: true });
  });

  it('still disables outside cancelled, even for owner/admin', () => {
    expect(canReactivateAsRole({ state: 'processing' }, { roles: ['owner'] }).enabled).toBe(false);
  });

  it('QUI-1063 — disables a hotel-reservation order even for owner/admin, with the reason', () => {
    expect(
      canReactivateAsRole({ state: 'cancelled', lodging_folio: { id: 40 } }, { roles: ['owner'] }),
    ).toEqual({ enabled: false, reason: 'ORD_RESERVATION_LOCKED_001' });
  });
});

describe('order-action-policy — canFastTrack', () => {
  const FAST_TRACK_STATE = 'ORD_FAST_TRACK_INVALID_STATE_001';
  const SHIP_REQUIRED_FOR_FLOW = 'ORD_SHIP_REQUIRED_FOR_FLOW_001';

  it.each(['finished', 'cancelled', 'refunded'])('rejects a terminal state: %s', (state) =>
    expect(canFastTrack({ state, delivery_type: 'direct_delivery', hasOrderItems: true })).toEqual({
      enabled: false,
      reason: FAST_TRACK_STATE,
    }),
  );

  it('requires a shipping method for a non-direct-delivery order', () => {
    expect(
      canFastTrack({
        state: 'processing',
        delivery_type: 'shipping',
        shipping_method_id: null,
        hasOrderItems: true,
      }),
    ).toEqual({ enabled: false, reason: SHIP_REQUIRED_FOR_FLOW });
  });

  it('rejects an order with no items', () => {
    expect(
      canFastTrack({ state: 'processing', delivery_type: 'direct_delivery', hasOrderItems: false }),
    ).toEqual({ enabled: false });
  });

  it('allows a direct_delivery order with items in a non-terminal state', () => {
    expect(
      canFastTrack({ state: 'pending_payment', delivery_type: 'direct_delivery', hasOrderItems: true }),
    ).toEqual({ enabled: true });
  });

  it('allows a shipping order once a method is assigned', () => {
    expect(
      canFastTrack({
        state: 'processing',
        delivery_type: 'shipping',
        shipping_method_id: 4,
        hasOrderItems: true,
      }),
    ).toEqual({ enabled: true });
  });

  // Task B — fast track exempts pickup/dine_in from the shipping-method
  // requirement too (mirrors OrderFlowService's widened
  // SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES, fast-track-only).
  it.each(['pickup', 'dine_in'])('allows %s with no shipping method assigned', (delivery_type) => {
    expect(
      canFastTrack({
        state: 'processing',
        delivery_type,
        shipping_method_id: null,
        hasOrderItems: true,
      }),
    ).toEqual({ enabled: true });
  });

  it('still rejects home_delivery with no shipping method — same error as always, NOT in the exempt set', () => {
    expect(
      canFastTrack({
        state: 'processing',
        delivery_type: 'home_delivery',
        shipping_method_id: null,
        hasOrderItems: true,
      }),
    ).toEqual({ enabled: false, reason: SHIP_REQUIRED_FOR_FLOW });
  });
});

describe('order-action-policy — canCreditPayment', () => {
  it('disables for a non-credit order (payment_form !== "2")', () => {
    expect(canCreditPayment({ state: 'pending_payment', payment_form: '1' })).toEqual({
      enabled: false,
    });
  });

  it('disables when financial-split locked, even a credit order in pending_payment', () => {
    expect(
      canCreditPayment({ state: 'pending_payment', payment_form: '2', active_financial_split_id: 3 }),
    ).toEqual({ enabled: false, reason: SPLIT_LOCKED });
  });

  it('enables unconditionally for a credit order in pending_payment', () => {
    expect(canCreditPayment({ state: 'pending_payment', payment_form: '2' })).toEqual({
      enabled: true,
    });
  });

  it('enables in finished only while remaining_balance exceeds the 0.01 threshold', () => {
    expect(canCreditPayment({ state: 'finished', payment_form: '2', remaining_balance: 50 })).toEqual({
      enabled: true,
    });
    expect(canCreditPayment({ state: 'finished', payment_form: '2', remaining_balance: 0 })).toEqual({
      enabled: false,
    });
  });

  it('disables outside pending_payment/finished', () => {
    expect(canCreditPayment({ state: 'processing', payment_form: '2' })).toEqual({ enabled: false });
  });
});

function dispatchOrder(
  overrides: Partial<{ state: string; delivery_type: string | null; isKitchenOrder: boolean; hasPendingKitchen: boolean }> = {},
) {
  return {
    state: 'pending_payment',
    delivery_type: 'direct_delivery',
    isKitchenOrder: false,
    ...overrides,
  };
}

describe('order-action-policy — canDispatchOrder', () => {
  it('blocks whole-order dispatch until kitchen hand-off', () => {
    expect(canDispatchOrder(dispatchOrder({ state: 'processing', delivery_type: 'home_delivery', hasPendingKitchen: true }))).toEqual({
      enabled: false, reason: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
  });
  it.each(['pending_payment', 'processing'])('enables for a home_delivery order in %s', (state) =>
    expect(canDispatchOrder(dispatchOrder({ state, delivery_type: 'home_delivery' }))).toEqual({
      enabled: true,
    }),
  );

  it('enables for a kitchen order (mesa/mostrador) headed home', () => {
    expect(
      canDispatchOrder(dispatchOrder({ delivery_type: 'home_delivery', isKitchenOrder: true })),
    ).toEqual({ enabled: true });
  });

  it('disables for a plain direct_delivery order with no kitchen involvement', () => {
    expect(canDispatchOrder(dispatchOrder({ delivery_type: 'direct_delivery' })).enabled).toBe(false);
  });

  it('disables for a kitchen pickup order (nothing to route home)', () => {
    expect(
      canDispatchOrder(dispatchOrder({ delivery_type: 'pickup', isKitchenOrder: true })).enabled,
    ).toBe(false);
  });

  it.each(['draft', 'created', 'shipped', 'delivered', 'finished', 'cancelled'])(
    'disables outside pending_payment/processing: %s',
    (state) =>
      expect(canDispatchOrder(dispatchOrder({ state, delivery_type: 'home_delivery' })).enabled).toBe(
        false,
      ),
  );
});

describe('order-action-policy — kitchen hand-off', () => {
  const prepared = (status?: string, skip_kds = false) => ({
    cancelled_at: null,
    skip_kds,
    products: { product_type: 'prepared' },
    kitchen_ticket_items: status ? [{ status }] : [],
  });

  it('blocks an unfired, pending or ready dish in a mixed order', () => {
    const direct = { products: { product_type: 'physical' }, kitchen_ticket_items: [] };
    for (const status of [undefined, 'pending', 'in_preparation', 'ready']) {
      expect(hasKitchenLinesAwaitingHandoff([direct, prepared(status)])).toBe(true);
    }
  });

  it('allows handed-off, financially cancelled and stocked skip-KDS dishes', () => {
    expect(hasKitchenLinesAwaitingHandoff([prepared('delivered')])).toBe(false);
    expect(hasKitchenLinesAwaitingHandoff([prepared('cancelled')])).toBe(true);
    expect(hasKitchenLinesAwaitingHandoff([prepared(undefined, true)])).toBe(false);
    expect(hasKitchenLinesAwaitingHandoff([prepared('pending', true)])).toBe(true);
    expect(hasKitchenLinesAwaitingHandoff([{
      products: { product_type: 'physical' },
      skip_kds: true,
      kitchen_ticket_items: [{ status: 'pending' }],
    }])).toBe(true);
    expect(hasKitchenLinesAwaitingHandoff([{ ...prepared('pending'), cancelled_at: new Date() }])).toBe(false);
  });

  // H3 fix (regression): a store that dropped the `restaurant` industry but
  // kept legacy `prepared`/`skip_kds:false` catalog rows must not get stuck
  // unable to ship/deliver/finish/remisionar those orders — a never-fired
  // line only blocks when the store IS a restaurant. Once a real kitchen
  // ticket exists the flag is irrelevant (a real ticket already happened).
  it('gates the never-fired branch on isRestaurant, but a real ticket always blocks regardless', () => {
    const neverFired = prepared(undefined, false);
    expect(hasKitchenLinesAwaitingHandoff([neverFired], { isRestaurant: false })).toBe(false);
    expect(hasKitchenLinesAwaitingHandoff([neverFired], { isRestaurant: true })).toBe(true);
    // Default (no ctx) preserves historic behavior — same as isRestaurant: true.
    expect(hasKitchenLinesAwaitingHandoff([neverFired])).toBe(true);

    const stillPending = prepared('pending', false);
    expect(hasKitchenLinesAwaitingHandoff([stillPending], { isRestaurant: false })).toBe(true);
    expect(hasKitchenLinesAwaitingHandoff([stillPending], { isRestaurant: true })).toBe(true);

    const delivered = prepared('delivered', false);
    expect(hasKitchenLinesAwaitingHandoff([delivered], { isRestaurant: false })).toBe(false);
    expect(hasKitchenLinesAwaitingHandoff([delivered], { isRestaurant: true })).toBe(false);
  });

  it('reports a distinct cancelled_ticket reason with the item name, separate from a merely pending one', () => {
    const cancelledTicket = { ...prepared('cancelled', false), product_name: 'Bandeja Paisa' };
    const blocker = kitchenHandoffBlocker([cancelledTicket], { isRestaurant: true });
    expect(blocker).toEqual({ reason: 'cancelled_ticket', itemName: 'Bandeja Paisa' });
    expect(describeKitchenHandoffBlocker(blocker!)).toBe(
      'El plato "Bandeja Paisa" tiene su comanda cancelada en cocina: reenvíala a cocina o cancela el ítem antes de despachar.',
    );

    const pendingTicket = { ...prepared('pending', false), product_name: 'Bandeja Paisa' };
    const pendingBlocker = kitchenHandoffBlocker([pendingTicket], { isRestaurant: true });
    expect(pendingBlocker).toEqual({ reason: 'pending', itemName: 'Bandeja Paisa' });
    // `pending` keeps the entry's own generic devMessage — no override.
    expect(describeKitchenHandoffBlocker(pendingBlocker!)).toBeUndefined();
  });

  it('returns null (no blocker) once nothing in the order blocks', () => {
    expect(kitchenHandoffBlocker([prepared('delivered')], { isRestaurant: true })).toBeNull();
    expect(kitchenHandoffBlocker([prepared(undefined, false)], { isRestaurant: false })).toBeNull();
  });

  it('QUI-761 — an expired kitchen row (business day closed) no longer blocks the order', () => {
    expect(kitchenHandoffBlocker([prepared('expired', false)], { isRestaurant: true })).toBeNull();
    expect(hasKitchenLinesAwaitingHandoff([prepared('expired', false)], { isRestaurant: true })).toBe(false);
  });
});

describe('order-action-policy — canDeliverItem restaurant gate (H3 fix)', () => {
  const baseItem = {
    order_state: 'processing',
    delivered_at: null,
    item_type: 'physical',
    product_type: 'prepared',
    skip_kds: false,
  };

  it('blocks a never-fired prepared line when the store is a restaurant', () => {
    expect(canDeliverItem({ ...baseItem, isRestaurant: true })).toEqual({
      enabled: false,
      reason: ITEM_NOT_DELIVERABLE,
    });
  });

  it('allows a never-fired prepared line when the store is NOT a restaurant', () => {
    expect(canDeliverItem({ ...baseItem, isRestaurant: false })).toEqual({ enabled: true });
  });

  it('defaults to the historic (restaurant) behavior when isRestaurant is unresolved', () => {
    expect(canDeliverItem(baseItem).enabled).toBe(false);
  });

  it('still requires reaching ready once a real ticket exists, regardless of isRestaurant', () => {
    expect(
      canDeliverItem({ ...baseItem, isRestaurant: false, latestKitchenStatus: 'pending' }),
    ).toEqual({ enabled: false, reason: ITEM_NOT_DELIVERABLE });
    expect(
      canDeliverItem({ ...baseItem, isRestaurant: false, latestKitchenStatus: 'ready' }),
    ).toEqual({ enabled: true });
  });
});

describe('order-action-policy — canManualShip', () => {
  it('enables a kitchen "other" order in pending_payment that cannot generate a remisión', () => {
    expect(canManualShip(dispatchOrder({ delivery_type: 'other', isKitchenOrder: true }))).toEqual({
      enabled: true,
    });
  });

  it('disables a home_delivery order (it can always generate a remisión instead)', () => {
    expect(
      canManualShip(dispatchOrder({ delivery_type: 'home_delivery', isKitchenOrder: true })).enabled,
    ).toBe(false);
  });

  it('disables a pickup order', () => {
    expect(canManualShip(dispatchOrder({ delivery_type: 'pickup', isKitchenOrder: true })).enabled).toBe(
      false,
    );
  });

  it('disables outside pending_payment', () => {
    expect(
      canManualShip(
        dispatchOrder({ state: 'processing', delivery_type: 'other', isKitchenOrder: true }),
      ).enabled,
    ).toBe(false);
  });
});

describe('order-action-policy — canReadyForPickupBeforePayment', () => {
  it('enables a pickup order in pending_payment regardless of kitchen status', () => {
    expect(canReadyForPickupBeforePayment(dispatchOrder({ delivery_type: 'pickup' }))).toEqual({
      enabled: true,
    });
  });

  it('disables a non-pickup order', () => {
    expect(
      canReadyForPickupBeforePayment(dispatchOrder({ delivery_type: 'home_delivery' })).enabled,
    ).toBe(false);
  });

  it('disables outside pending_payment', () => {
    expect(
      canReadyForPickupBeforePayment(dispatchOrder({ state: 'processing', delivery_type: 'pickup' }))
        .enabled,
    ).toBe(false);
  });
});

describe('order-action-policy — canSendFromList (QUI-1460)', () => {
  const RESTAURANT = { isRestaurant: true };
  const line = (status?: string) => ({
    products: { product_type: 'prepared' },
    skip_kds: false,
    kitchen_ticket_items: status ? [{ status }] : [],
  });
  const row = (overrides: Record<string, unknown> = {}) => ({
    state: 'processing',
    delivery_type: 'home_delivery',
    dispatch_fulfillment: 'none',
    order_items: [],
    ...overrides,
  });

  it.each(['processing', 'pending_payment'])('un domicilio en %s se puede enviar', (state) => {
    expect(canSendFromList(row({ state }), RESTAURANT)).toBe(true);
  });

  it.each(['draft', 'created', 'shipped', 'delivered', 'finished', 'cancelled', 'refunded'])(
    'en %s no',
    (state) => expect(canSendFromList(row({ state }), RESTAURANT)).toBe(false),
  );

  it.each(['direct_delivery', 'dine_in', 'pickup', 'other', null])('entrega %s: no', (delivery_type) => {
    expect(canSendFromList(row({ delivery_type }), RESTAURANT)).toBe(false);
  });

  it('ya remitida por completo no; con una parte pendiente sí', () => {
    expect(canSendFromList(row({ dispatch_fulfillment: 'full' }), RESTAURANT)).toBe(false);
    expect(canSendFromList(row({ dispatch_fulfillment: 'partial' }), RESTAURANT)).toBe(true);
  });

  it('con platos sin entregar en cocina espera; entregados, se puede', () => {
    expect(canSendFromList(row({ order_items: [line()] }), RESTAURANT)).toBe(false);
    expect(canSendFromList(row({ order_items: [line('ready')] }), RESTAURANT)).toBe(false);
    expect(canSendFromList(row({ order_items: [line('delivered')] }), RESTAURANT)).toBe(true);
    // Una tienda que ya no es restaurante no espera a una cocina que no usa.
    expect(canSendFromList(row({ order_items: [line()] }), { isRestaurant: false })).toBe(true);
  });
});

describe('order-action-policy — canDirectDeliver', () => {
  it('enables a kitchen pickup order in processing (self-caught fix: was permanently disabled)', () => {
    expect(
      canDirectDeliver(
        dispatchOrder({ state: 'processing', delivery_type: 'pickup', isKitchenOrder: true }),
      ),
    ).toEqual({ enabled: true });
  });

  it('disables a non-kitchen pickup order in processing (nothing was ever fired)', () => {
    expect(
      canDirectDeliver(
        dispatchOrder({ state: 'processing', delivery_type: 'pickup', isKitchenOrder: false }),
      ).enabled,
    ).toBe(false);
  });

  it('disables a non-pickup order', () => {
    expect(
      canDirectDeliver(
        dispatchOrder({ state: 'processing', delivery_type: 'home_delivery', isKitchenOrder: true }),
      ).enabled,
    ).toBe(false);
  });

  it('disables outside processing', () => {
    expect(
      canDirectDeliver(
        dispatchOrder({ state: 'pending_payment', delivery_type: 'pickup', isKitchenOrder: true }),
      ).enabled,
    ).toBe(false);
  });
});

function collectOrder(
  overrides: Partial<OrderActionSnapshot & { delivery_type: string | null; isKitchenOrder: boolean }> = {},
) {
  return {
    state: 'processing',
    grand_total: 100,
    payments: [],
    refunds: [],
    delivery_type: 'direct_delivery',
    isKitchenOrder: false,
    ...overrides,
  };
}

describe('order-action-policy — canCollectViaShip', () => {
  it('enables a direct_delivery, non-kitchen, unpaid order in processing — restores the web\'s removed `ship` ("Pasar a Cobro")', () => {
    expect(canCollectViaShip(collectOrder())).toEqual({ enabled: true });
  });

  it('enables a pickup/other, non-kitchen, unpaid order in processing (same "no fulfillment" formula, independent of delivery_type)', () => {
    expect(canCollectViaShip(collectOrder({ delivery_type: 'pickup' }))).toEqual({ enabled: true });
    expect(canCollectViaShip(collectOrder({ delivery_type: 'other' }))).toEqual({ enabled: true });
  });

  it('disables a home_delivery order — always offers `dispatch_order` instead (canOfferDispatchFlow is true)', () => {
    expect(canCollectViaShip(collectOrder({ delivery_type: 'home_delivery' })).enabled).toBe(false);
  });

  it('disables a kitchen order — offers `dispatch_order`/`direct_deliver`/`confirm_delivery` instead', () => {
    expect(canCollectViaShip(collectOrder({ isKitchenOrder: true })).enabled).toBe(false);
  });

  it('disables when financial-split locked, even with no fulfillment', () => {
    expect(canCollectViaShip(collectOrder({ active_financial_split_id: 7 }))).toEqual({
      enabled: false,
      reason: SPLIT_LOCKED,
    });
  });

  it('disables once fully paid (mirrors `canPay`\'s already-paid reason)', () => {
    expect(
      canCollectViaShip(collectOrder({ payments: [directPayment(100)] })),
    ).toEqual({ enabled: false, reason: ALREADY_PAID });
  });

  it('disables outside processing', () => {
    expect(canCollectViaShip(collectOrder({ state: 'pending_payment' })).enabled).toBe(false);
  });
});

describe('D — canCancelPayment: el stock comprometido NO bloquea cancelar el pago (regla del dueño)', () => {
  const committed = [{ inventory_committed: true, inventory_consumed_at_fire: false }];

  it.each(['processing', 'pending_payment'])(
    '%s con stock comprometido + pago directo → cancelar pago habilitado; cancelar orden sigue bloqueado',
    (state) => {
      const snap = order({ state, order_items: committed, payments: [directPayment(100)] });
      expect(canCancelPayment(snap)).toEqual({ enabled: true });
      expect(canCancel(snap)).toEqual(
        expect.objectContaining({ enabled: false, reason: 'ORD_CANCEL_STOCK_COMMITTED_001' }),
      );
    },
  );

  it('processing con factura de venta emitida → ORD_PAYMENT_CANCEL_INVOICED_001 (misma regla que el servicio)', () => {
    expect(
      canCancelPayment(order({
        state: 'processing',
        order_items: committed,
        payments: [directPayment(100)],
        hasIssuedSalesInvoice: true,
      })),
    ).toEqual({ enabled: false, reason: INVOICED });
  });

  it('processing con pasarela liquidada → sigue exigiendo reversa, con o sin stock comprometido', () => {
    for (const order_items of [committed, [{ inventory_committed: false, inventory_consumed_at_fire: false }]]) {
      expect(
        canCancelPayment(order({ state: 'processing', order_items, payments: [gatewayPayment(100)] })),
      ).toEqual({ enabled: false, reason: REVERSAL_REQUIRED });
    }
  });

  it('finished sigue rechazando aunque el stock esté comprometido y el pago sea efectivo', () => {
    expect(
      canCancelPayment(order({ state: 'finished', order_items: committed, payments: [directPayment(100)] })),
    ).toEqual({ enabled: false, reason: CANCEL_FINISHED });
  });
});

describe('order-action-policy — requiresPaymentRegistration (Fase 2 paso 6)', () => {
  const manualPending = (type = 'bank_transfer', processing_mode = 'ONLINE') => ({
    state: 'pending',
    amount: 100,
    withheld_amount: 0,
    store_payment_method: { system_payment_method: { processing_mode, type } },
  });

  it.each([
    ['bank_transfer pendiente', manualPending('bank_transfer', 'ONLINE')],
    ['voucher pendiente', manualPending('voucher', 'ONLINE')],
    ['card DIRECT pendiente', manualPending('card', 'DIRECT')],
  ])('pago manual pendiente → registra (%s)', (_label, payment) => {
    expect(
      requiresPaymentRegistration(order({ state: 'pending_payment', remaining_balance: 0, payments: [payment] })),
    ).toBe(true);
  });

  it('saldo parcial sin marcador pendiente → registra (remaining_balance > 0)', () => {
    expect(
      requiresPaymentRegistration(order({
        state: 'pending_payment',
        grand_total: 100,
        remaining_balance: 40,
        payments: [directPayment(60)],
      })),
    ).toBe(true);
  });

  it.each([
    ['wompi pendiente saldado', { remaining_balance: 0, payments: [{ state: 'pending', amount: 100, withheld_amount: 0, store_payment_method: { system_payment_method: { processing_mode: 'ONLINE', type: 'wompi' } } }] }],
    ['wallet pendiente saldado', { remaining_balance: 0, payments: [{ state: 'pending', amount: 100, withheld_amount: 0, store_payment_method: { system_payment_method: { processing_mode: 'DIRECT', type: 'wallet' } } }] }],
    ['contra entrega saldada', { remaining_balance: 0, payments: [{ state: 'pending', amount: 100, withheld_amount: 0, store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY', type: 'cash_on_delivery' } } }] }],
    ['pending sin método resoluble saldado (fail-closed)', { remaining_balance: 0, payments: [{ state: 'pending', amount: 100, withheld_amount: 0, store_payment_method: null }] }],
    ['sin pagos y sin saldo', { remaining_balance: 0, payments: [] }],
  ])('%s → no registra (sigue confirm_payment)', (_label, snapshot) => {
    expect(requiresPaymentRegistration(order({ state: 'pending_payment', ...snapshot }))).toBe(false);
  });

  it('fuera de pending_payment nunca registra aunque haya saldo', () => {
    for (const state of ['created', 'processing', 'shipped', 'delivered', 'finished']) {
      expect(
        requiresPaymentRegistration(order({ state, remaining_balance: 40, payments: [manualPending()] })),
      ).toBe(false);
    }
  });
});

describe('order-action-policy — bloqueo por cuenta dividida (cobro de la orden principal)', () => {
  it('canCancel queda deshabilitado con SPLIT_ACCOUNT_LOCKED si hay split activo', () => {
    expect(canCancel(order({ state: 'created', active_financial_split_id: 5 }))).toEqual({
      enabled: false,
      reason: SPLIT_LOCKED,
    });
  });

  it('canConfirmPayment: habilitado sin split, bloqueado con split', () => {
    expect(canConfirmPayment(order({ state: 'pending_payment' }))).toEqual({ enabled: true });
    expect(
      canConfirmPayment(order({ state: 'pending_payment', active_financial_split_id: 5 })),
    ).toEqual({ enabled: false, reason: SPLIT_LOCKED });
  });
});

describe('reparto financiero saldado — cierre de ciclo de vida habilitado, dinero bloqueado', () => {
  const settledSplit = (
    overrides: Partial<OrderActionSnapshot> & { remaining_balance?: number | null } = {},
  ) =>
    order({
      state: 'processing',
      grand_total: 100,
      active_financial_split_id: 3,
      remaining_balance: 0,
      payments: [directPayment(60), directPayment(40)],
      ...overrides,
    });

  it('happy: canConfirmDelivery habilitado en processing con split saldado', () => {
    expect(canConfirmDelivery(settledSplit())).toEqual({ enabled: true });
  });

  it('happy: canFastTrack habilitado desde draft con split saldado', () => {
    expect(
      canFastTrack({
        ...settledSplit({ state: 'draft' }),
        delivery_type: 'dine_in',
        hasOrderItems: true,
      }),
    ).toEqual({ enabled: true });
  });

  it('sad: split sin saldar mantiene confirm_delivery y fast_track bloqueados', () => {
    const unsettled = settledSplit({ payments: [directPayment(60)], remaining_balance: 40 });
    expect(canConfirmDelivery(unsettled)).toEqual({ enabled: false, reason: SPLIT_LOCKED });
    expect(
      canFastTrack({ ...unsettled, state: 'draft', delivery_type: 'dine_in', hasOrderItems: true }),
    ).toEqual({ enabled: false, reason: SPLIT_LOCKED });
  });

  it('sad: con split saldado pay/cancel/edit/confirm_payment/credit_payment siguen bloqueados', () => {
    const s = settledSplit({ state: 'created' });
    expect(canPay(s)).toEqual({ enabled: false, reason: SPLIT_LOCKED });
    expect(canCancel(s)).toEqual({ enabled: false, reason: SPLIT_LOCKED });
    expect(canEditOrder(s, { roles: ['owner'] })).toMatchObject({ enabled: false, reason: SPLIT_LOCKED });
    expect(canConfirmPayment({ ...s, state: 'pending_payment' })).toEqual({ enabled: false, reason: SPLIT_LOCKED });
    expect(canCreditPayment({ state: 'finished', payment_form: '2', remaining_balance: 5, active_financial_split_id: 3 }))
      .toEqual({ enabled: false, reason: SPLIT_LOCKED });
  });

  it('sin split el comportamiento de fast_track no cambia', () => {
    expect(canFastTrack({ state: 'draft', delivery_type: 'dine_in', hasOrderItems: true })).toEqual({ enabled: true });
  });
});

describe('QUI-1160 (PR #1683 P2-4) — orden de $0 solo de servicios', () => {
  const line = (product_type: string | null, cancelled_at: Date | null = null) => ({
    cancelled_at,
    products: product_type ? { product_type } : null,
  });

  it('solo servicios vivos: es de servicios; con $0 toma el camino sin cobro', () => {
    const order = { grand_total: '0.00', order_items: [line('service'), line('service')] };
    expect(isServiceOnlyOrder(order)).toBe(true);
    expect(isZeroTotalServiceOrder(order)).toBe(true);
  });

  it('un producto vivo (cupón del 100 %), una línea sin producto o sin líneas: no es de servicios', () => {
    expect(isZeroTotalServiceOrder({ grand_total: 0, order_items: [line('service'), line('physical')] })).toBe(false);
    expect(isZeroTotalServiceOrder({ grand_total: 0, order_items: [line('prepared')] })).toBe(false);
    expect(isZeroTotalServiceOrder({ grand_total: 0, order_items: [line(null)] })).toBe(false);
    expect(isZeroTotalServiceOrder({ grand_total: 0, order_items: [] })).toBe(false);
    expect(isZeroTotalServiceOrder({ grand_total: 0 })).toBe(false);
  });

  it('las líneas canceladas no cuentan; un total con valor o sin cargar no es $0', () => {
    const cancelledProduct = line('physical', new Date('2026-12-01T00:00:00Z'));
    expect(isZeroTotalServiceOrder({ grand_total: 0, order_items: [line('service'), cancelledProduct] })).toBe(true);
    expect(isZeroTotalServiceOrder({ grand_total: 0, order_items: [cancelledProduct] })).toBe(false);
    expect(isZeroTotalServiceOrder({ grand_total: 35000, order_items: [line('service')] })).toBe(false);
    expect(isZeroTotalServiceOrder({ grand_total: null, order_items: [line('service')] })).toBe(false);
  });
});

describe('QUI-1307 — la orden de $0 (cupón del 100 %) se finaliza sin cobro', () => {
  const zeroDraft = (
    overrides: Partial<OrderActionSnapshot> & { delivery_type?: string | null } = {},
  ) => ({ ...order({ state: 'draft', grand_total: '0.00' }), ...overrides });

  it('borrador o creada, $0 y con una línea viva: se finaliza sin cobro', () => {
    expect(isZeroTotalFinishCandidate(zeroDraft())).toBe(true);
    expect(isZeroTotalFinishCandidate(zeroDraft({ state: 'created' }))).toBe(true);
    expect(canFinishZeroTotalOrder(zeroDraft())).toEqual({ enabled: true });
    // El cobro sigue cerrado: nada que pagar.
    expect(canPay(zeroDraft())).toEqual({ enabled: false, reason: ALREADY_PAID });
  });

  it('con saldo, sin cargar, sin líneas vivas, domicilio u otro estado: no aplica', () => {
    expect(isZeroTotalFinishCandidate(zeroDraft({ grand_total: 157000 }))).toBe(false);
    expect(isZeroTotalFinishCandidate(zeroDraft({ grand_total: null }))).toBe(false);
    expect(isZeroTotalFinishCandidate(zeroDraft({ order_items: [] }))).toBe(false);
    expect(
      isZeroTotalFinishCandidate(
        zeroDraft({ order_items: [{ cancelled_at: new Date('2026-12-01T00:00:00Z') }] }),
      ),
    ).toBe(false);
    expect(isZeroTotalFinishCandidate(zeroDraft({ delivery_type: 'home_delivery' }))).toBe(false);
    expect(isZeroTotalFinishCandidate(zeroDraft({ state: 'processing' }))).toBe(false);
    expect(canFinishZeroTotalOrder(zeroDraft({ grand_total: 157000 }))).toEqual({ enabled: false });
  });

  it('reparto financiero activo o cocina pendiente: visible pero deshabilitado con su motivo', () => {
    expect(canFinishZeroTotalOrder(zeroDraft({ active_financial_split_id: 5 }))).toEqual({
      enabled: false,
      reason: SPLIT_LOCKED,
    });
    expect(canFinishZeroTotalOrder(zeroDraft({ hasPendingKitchen: true }))).toEqual({
      enabled: false,
      reason: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
  });

  it('hasLiveOrderLine exige al menos una línea sin cancelar (r3 MINOR-2)', () => {
    expect(hasLiveOrderLine({ order_items: [{ cancelled_at: null }] })).toBe(true);
    expect(
      hasLiveOrderLine({
        order_items: [
          { cancelled_at: new Date('2026-12-01T00:00:00Z') },
          { cancelled_at: null },
        ],
      }),
    ).toBe(true);
    expect(
      hasLiveOrderLine({
        order_items: [{ cancelled_at: new Date('2026-12-01T00:00:00Z') }],
      }),
    ).toBe(false);
    expect(hasLiveOrderLine({ order_items: [] })).toBe(false);
    expect(hasLiveOrderLine({ order_items: undefined })).toBe(false);
  });
});

describe('order-action-policy — orderOverpaidAfterRemoving (QUI-1210 S3.3)', () => {
  it('un abono que cabe en lo que queda no deja la orden sobrepagada', () => {
    expect(orderOverpaidAfterRemoving(order({ payments: [directPayment(30)] }), 40)).toBe(false);
  });

  it('una orden pagada por completo queda sobrepagada al quitar una línea', () => {
    expect(orderOverpaidAfterRemoving(order({ payments: [directPayment(100)] }), 40)).toBe(true);
  });

  it('descuenta los reembolsos completados de lo pagado', () => {
    expect(
      orderOverpaidAfterRemoving(
        order({ grand_total: 60, payments: [directPayment(100)], refunds: [{ state: 'completed', amount: 40 }] }),
        0,
      ),
    ).toBe(false);
  });
});

describe('order-action-policy — un cobro devuelto sin quitar productos se vuelve a deber', () => {
  const returned = (amount: number) => ({
    state: 'completed', amount, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [],
  });
  const sale = (overrides: Parameters<typeof order>[0] = {}) => order({
    tip_amount: 0, payments: [{ ...directPayment(30), id: 1 }, { ...directPayment(70), id: 2 }], refunds: [returned(30)], ...overrides,
  });

  it.each(['shipped', 'delivered', 'finished'])('%s: se puede cobrar lo devuelto', (state) => {
    expect(canPay(sale({ state }))).toEqual({ enabled: true });
    expect(getUnpaidBalanceForFinish(sale({ state, remaining_balance: 0 }))).toBe(30);
  });

  it('QUI-1397: lo que quedó como descuento no se cobra', () => {
    const discounted = sale({
      state: 'finished', grand_total: 70, remaining_balance: 0,
      refunds: [{ ...returned(30), order_effect: 'discount', order_discount_amount: 30 }],
    });
    expect(getUnpaidBalanceForFinish(discounted)).toBe(0);
    expect(canPay(discounted).enabled).toBe(false);
  });

  it('en proceso, sin despacho: se cobra al entregar', () => {
    expect(canCollectViaShip(sale({ state: 'processing' }) as Parameters<typeof canCollectViaShip>[0])).toEqual({ enabled: true });
  });

  it('límite 3 de #2090: 60 + 40 con 50 de productos entregados devueltos y los 40 anulados ofrece cobrar', () => {
    const owes = order({
      state: 'delivered',
      payments: [{ ...directPayment(60), id: 1, state: 'partially_refunded' }, { ...directPayment(40), id: 2, state: 'cancelled' }],
      refunds: [{
        state: 'completed', amount: 50, payment_id: 1,
        refund_items: [{ refund_amount: 50, tax_amount: 0, order_items: { cancelled_at: null } }],
      }],
    });
    expect(canPay(owes)).toEqual({ enabled: true });
  });

  it('una cuenta dividida sigue cobrándose por su cuenta, y pagada del todo no se cobra otra vez', () => {
    expect(getUnpaidBalanceForFinish(sale({ active_financial_split_id: 9, remaining_balance: 0 }))).toBe(0);
    expect(canPay(sale({ payments: [{ ...directPayment(50), id: 1 }, { ...directPayment(100), id: 2 }],
      refunds: [returned(50)] })).enabled).toBe(false);
  });
});

describe('order-action-policy — «Despachar» entrega los platos (despacho rápido)', () => {
  const dish = (id: number, product_name: string, status?: string) => ({
    id,
    product_name,
    cancelled_at: null,
    skip_kds: false,
    products: { product_type: 'prepared' },
    kitchen_ticket_items: status ? [{ status }] : [],
  });
  const block = (items: ReturnType<typeof dish>[], deliverDishes: 'off' | 'ready' | 'all') => {
    const blocker = kitchenDispatchBlocker(items, { isRestaurant: true, deliverDishes });
    return blocker && kitchenDispatchError(blocker, deliverDishes);
  };

  it.each(['pending', 'in_preparation', 'ready'])('física: %s no frena', (status) => {
    expect(block([dish(1, 'Bandeja', status)], 'all')).toBeNull();
  });

  it('pantalla: listo no frena; los demás se nombran', () => {
    expect(block([dish(1, 'Bandeja', 'ready')], 'ready')).toBeNull();
    const error = block(
      [dish(1, 'Bandeja', 'ready'), dish(2, 'Sopa', 'pending'), dish(3, 'Arroz', 'in_preparation')],
      'ready',
    );
    expect(error?.errorCode).toBe('ORDER_HAS_PENDING_KITCHEN_ITEMS');
    expect(error?.message).toContain('Falta que la cocina marque listo: Sopa, Arroz.');
  });

  it.each(['ready', 'all'] as const)('%s: lo que nunca fue a cocina frena siempre', (policy) => {
    expect(block([dish(1, 'Bandeja')], policy)?.message).toContain('Falta enviar a cocina: Bandeja.');
  });

  it.each(['off', 'ready', 'all'] as const)('%s: una comanda cancelada frena con su mensaje', (policy) => {
    const items = [dish(1, 'Bandeja', 'cancelled')];
    expect(block(items, policy)?.message).toBe(
      describeKitchenHandoffBlocker(kitchenHandoffBlocker(items, { isRestaurant: true })!),
    );
  });

  it.each(['pending', 'in_preparation', 'ready', 'delivered', 'expired', 'cancelled', undefined])(
    'apagado: %s frena igual que siempre',
    (status) => {
      const items = [dish(1, 'Bandeja', status)];
      expect(block(items, 'off') !== null).toBe(
        kitchenHandoffBlocker(items, { isRestaurant: true }) !== null,
      );
    },
  );

  it('el listado y el detalle siguen la misma regla; sin ella, la de siempre', () => {
    const row = {
      state: 'processing',
      delivery_type: 'home_delivery',
      dispatch_fulfillment: 'none',
      order_items: [dish(1, 'Bandeja', 'in_preparation')],
    };
    expect(canSendFromList(row, { isRestaurant: true })).toBe(false);
    expect(canSendFromList(row, { isRestaurant: true, deliverDishes: 'ready' })).toBe(false);
    expect(canSendFromList(row, { isRestaurant: true, deliverDishes: 'all' })).toBe(true);

    const detail = { state: 'processing', delivery_type: 'home_delivery', hasPendingKitchen: true };
    expect(canDispatchOrder(detail).enabled).toBe(false);
    expect(canDispatchOrder({ ...detail, hasKitchenBlockingDispatch: false }).enabled).toBe(true);
  });
});
