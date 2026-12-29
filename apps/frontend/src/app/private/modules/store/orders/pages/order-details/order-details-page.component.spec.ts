import { signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { DatePipe } from '@angular/common';
import { of, Subject } from 'rxjs';
import {
  ORDER_DELIVERY_CONFIG, ORDER_DELIVERY_STEP_LABELS, pendingKitchenLabelsFromError,
  cancellationBody, isOrderItemCancellationPaid, shippingTaxModePrefix,
  lifecycleLookupState, kitchenStateForItem, isItemActionEnabled, isOrderCreateLog,
  isRefundAuditRow, isConfirmedStateTransition, buildOrderActionButtons,
  orderStateLabel, orderEventLabel, orderEventActorLabel, isRefundOrderEvent,
  cancelPaymentCopy,
  isCodAwaitingConfirmation, isOrderEligibleForSplitCreation,
  isManualPaymentPending, isOrderSplitLocked, OrderDetailsPageComponent,
  productionDetailTarget,
  getUnpaidBalanceForFinish, hasUnregisteredOrderBalance, buildOrderWithholdingSettlement,
  addresslessDeliveryNotice, hideDeadDispatchButton,
} from './order-details-page.component';
import { Order, OrderItem, OrderEvent } from '../../interfaces/order.interface';
import {
  previewItemCancellation,
  rederivePercentageTip,
  cancellationTypeForDestination,
} from '../../../../../../shared/components/item-cancellation-modal/item-cancellation-totals';

describe('OrderDetailsPageComponent — vocabulario de entrega', () => {
  it('distingue Para llevar, recogida real y consumo en mesa', () => {
    expect(ORDER_DELIVERY_CONFIG.direct_delivery.label).toBe('Entrega directa en mostrador');
    expect(ORDER_DELIVERY_CONFIG.pickup.label).toBe('Recogida en tienda');
    expect(ORDER_DELIVERY_CONFIG.dine_in.label).toBe('Consumo en mesa');
    expect(ORDER_DELIVERY_STEP_LABELS.direct_delivery['shipped']).toBe('Entregada en mostrador');
    expect(ORDER_DELIVERY_STEP_LABELS.pickup['shipped']).toBe('Lista para recogida');
    expect(ORDER_DELIVERY_STEP_LABELS.pickup['delivered']).toBe('Recogida en tienda');
    expect(ORDER_DELIVERY_STEP_LABELS.dine_in['delivered']).toBe('Servida en mesa');
  });
});

describe('OrderDetailsPageComponent — contra entrega y cuentas', () => {
  it('recognizes only an unsettled ON_DELIVERY marker as COD awaiting actual tender', () => {
    const marker = { state: 'pending', store_payment_method: { system_payment_method: { type: 'cash_on_delivery', processing_mode: 'ON_DELIVERY' } } };
    expect(isCodAwaitingConfirmation({ payments: [marker] } as any)).toBeTrue();
    expect(isCodAwaitingConfirmation({ payments: [{ ...marker, state: 'cancelled' }] } as any)).toBeFalse();
  });

  it('permits split creation only for an eligible order with outstanding balance', () => {
    const order = {
      id: 1, state: 'created', grand_total: 100, payment_form: '1',
      order_items: [{ id: 1, cancelled_at: null }], payments: [], invoices: [],
    } as unknown as Order;
    expect(isOrderEligibleForSplitCreation(order)).toBeTrue();
    expect(isOrderEligibleForSplitCreation({ ...order, payments: [{ state: 'pending' }] } as Order)).toBeFalse();
    expect(isOrderEligibleForSplitCreation({ ...order, state: 'cancelled' })).toBeFalse();
    expect(isOrderEligibleForSplitCreation({ ...order, payments: [{ state: 'succeeded', amount: 100 }] } as Order)).toBeFalse();
  });
});

describe('Fase 2 (paso 8) — isManualPaymentPending', () => {
  const manual = (over: Record<string, unknown> = {}) => ({
    state: 'pending',
    store_payment_method: {
      system_payment_method: { type: 'bank_transfer', processing_mode: 'DIRECT' },
    },
    ...over,
  });
  const order = (over: Record<string, unknown> = {}) => ({
    state: 'pending_payment',
    remaining_balance: 0,
    payments: [],
    ...over,
  });

  it('es true con pago manual pendiente o con saldo parcial', () => {
    expect(isManualPaymentPending(order({ payments: [manual()] }) as any)).toBeTrue();
    expect(isManualPaymentPending(order({ payments: [manual({ store_payment_method: { system_payment_method: { type: 'voucher', processing_mode: 'DIRECT' } } })] }) as any)).toBeTrue();
    expect(isManualPaymentPending(order({ remaining_balance: 40000 }) as any)).toBeTrue();
  });

  it('es false para wallet/wompi/contraentrega, otros estados y orden saldada', () => {
    const wompi = manual({ store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } } });
    const wallet = manual({ store_payment_method: { system_payment_method: { type: 'wallet', processing_mode: 'DIRECT' } } });
    const cod = manual({ store_payment_method: { system_payment_method: { type: 'cash_on_delivery', processing_mode: 'ON_DELIVERY' } } });
    expect(isManualPaymentPending(order({ payments: [wompi] }) as any)).toBeFalse();
    expect(isManualPaymentPending(order({ payments: [wallet] }) as any)).toBeFalse();
    expect(isManualPaymentPending(order({ payments: [cod] }) as any)).toBeFalse();
    expect(isManualPaymentPending(order({ payments: [{ ...manual(), state: 'cancelled' }] }) as any)).toBeFalse();
    expect(isManualPaymentPending(order({ payments: [{ state: 'pending' }] }) as any)).toBeFalse();
    expect(isManualPaymentPending(order({ state: 'processing', payments: [manual()] }) as any)).toBeFalse();
    expect(isManualPaymentPending(order() as any)).toBeFalse();
    expect(isManualPaymentPending(null)).toBeFalse();
  });

  it('QUI-1376: una orden enviada que se paga con datáfono deja registrar lo cobrado', () => {
    const voucher = manual({ store_payment_method: { system_payment_method: { type: 'voucher', processing_mode: 'DIRECT' } } });
    const shipped = (over: Record<string, unknown> = {}) =>
      order({ state: 'shipped', payments: [voucher], ...over }) as any;
    expect(isManualPaymentPending(shipped())).toBeTrue();
    expect(isManualPaymentPending(shipped({ payment_form: '2' }))).toBeFalse();
    expect(isManualPaymentPending(shipped({ payments: [manual()] }))).toBeFalse();
    expect(isManualPaymentPending(shipped({ payments: [] }))).toBeFalse();
  });

  it('rotula "Registrar Pago" la acción pay de una orden manual pendiente', () => {
    const buttons = buildOrderActionButtons(
      order({
        payments: [manual()],
        available_actions: [{ code: 'pay', enabled: true }],
      }) as any,
    );
    expect(buttons.map((b) => b.label)).toEqual(['Registrar Pago']);
  });
});

describe('OrderDetailsPageComponent — destino de cancelación', () => {
  it('uses the backend-supported canonical type for a fired dish sent to waste', () => {
    expect(cancellationBody('Plato caído', 'waste', true)).toEqual({
      reason: 'Plato caído', cancellation_type: 'after_fire_waste',
    });
  });

  it('does not send a destination/type for an unfired item', () => {
    expect(cancellationBody('Error de comanda', 'waste', false)).toEqual({
      reason: 'Error de comanda',
    });
  });

  it('does not label an unfired item as reused even if the modal retains that choice', () => {
    expect(cancellationBody('Error de comanda', 'reuse', false)).toEqual({
      reason: 'Error de comanda',
    });
  });

  it('sends the canonical reuse type for a fired dish', () => {
    expect(cancellationBody('Reutilizar plato', 'reuse', true)).toEqual({
      reason: 'Reutilizar plato', cancellation_type: 'after_fire_reused',
    });
  });

  it('blocks all settled payment states but not pending payment', () => {
    for (const state of ['succeeded', 'captured', 'partially_refunded', 'refunded']) {
      expect(isOrderItemCancellationPaid({ payments: [{ state }] } as Order)).toBeTrue();
    }
    expect(isOrderItemCancellationPaid({ payments: [{ state: 'pending' }] } as Order)).toBeFalse();
    expect(isOrderItemCancellationPaid(null)).toBeFalse();
  });
});

describe('ItemCancellationModal — preview D.4 (espejo del recálculo backend)', () => {
  const lines = [
    { id: 1, total_price: 100, cancelled_at: null, order_item_taxes: [{ tax_amount: 19 }] },
    { id: 2, total_price: 50, cancelled_at: null, order_item_taxes: [{ tax_amount: 9.5 }] },
    // Ya cancelada antes: no entra en la base viva.
    { id: 3, total_price: 999, cancelled_at: '2026-09-01', order_item_taxes: [{ tax_amount: 999 }] },
  ];

  it('excludes the target line and re-derives a percentage tip on the live base', () => {
    const p = previewItemCancellation(lines, 2, {
      shipping_cost: 10, discount_amount: 5, tip_amount: 20, tip_type: 'percentage', tip_value: 10,
    });
    // Base viva = línea 1: 100 + 19 = 119 → propina 10% = 11.9.
    expect(p).toEqual({
      liveSubtotal: 100, liveTax: 19, currentTip: 20, newTip: 11.9,
      tipRederived: true, previewTotal: 100 + 19 + 10 + 11.9 - 5,
    });
  });

  it('respects a fixed tip and keeps it in the total', () => {
    const p = previewItemCancellation(lines, 1, {
      shipping_cost: 0, discount_amount: 0, tip_amount: 7, tip_type: 'fixed', tip_value: 7,
    });
    expect(p?.tipRederived).toBeFalse();
    expect(p?.newTip).toBe(7);
    expect(p?.previewTotal).toBe(50 + 9.5 + 0 + 7 - 0);
  });

  it('keeps the persisted tip when there is no percentage type', () => {
    const p = previewItemCancellation(lines, 1, { tip_amount: 3 });
    expect(p?.tipRederived).toBeFalse();
    expect(p?.newTip).toBe(3);
  });

  it('rounds the re-derived tip exactly like the backend (half-up + EPSILON)', () => {
    // 10% de 119 = 11.9 exacto; el caso flotante se verifica contra la
    // expresión literal del backend para que el espejo no diverja.
    const raw = (100 + 19) * (10 / 100);
    expect(rederivePercentageTip('percentage', 10, 100, 19))
      .toBe(Math.round((raw + Number.EPSILON) * 100) / 100);
    expect(rederivePercentageTip('percentage', 0, 100, 19)).toBeNull();
    expect(rederivePercentageTip('fixed', 10, 100, 19)).toBeNull();
    expect(rederivePercentageTip(null, 10, 100, 19)).toBeNull();
  });

  it('QUI-1440 · lo entregado se lleva el descuento guardado en su línea', () => {
    const discounted = [
      { id: 1, total_price: 20000, discount_amount: 2000 },
      { id: 2, total_price: 60000, discount_amount: 6000 },
    ];
    const order = { discount_amount: 8000 };
    expect(previewItemCancellation(discounted, 1, order, null, true)?.previewTotal).toBe(54000);
    expect(previewItemCancellation(discounted, 1, order)?.previewTotal).toBe(52000);
  });

  it('clamps the preview total at zero and returns null without the target line', () => {
    const p = previewItemCancellation(lines, 1, { discount_amount: 1000 });
    expect(p?.previewTotal).toBe(0);
    expect(previewItemCancellation(lines, 4242, {})).toBeNull();
  });

  it('maps the mesa destination to the canonical cancellation type', () => {
    expect(cancellationTypeForDestination('waste', true)).toBe('after_fire_waste');
    expect(cancellationTypeForDestination('reuse', true)).toBe('after_fire_reused');
    expect(cancellationTypeForDestination('waste', false)).toBeUndefined();
  });
});

describe('OrderDetailsPageComponent — platos pendientes al finalizar', () => {
  it('usa la lista fresca del error tipado, incluyendo variante y cantidad', () => {
    expect(pendingKitchenLabelsFromError({
      details: { pending_items: [
        { product_name: 'Hamburguesa', variant_label: 'Grande', quantity: 2 },
        { product_name: 'Papas', variant_label: null, quantity: 1 },
      ] },
    })).toEqual(['Hamburguesa (Grande) ×2', 'Papas']);
  });

  it('tolera errores sin una lista válida', () => {
    expect(pendingKitchenLabelsFromError({ details: { pending_items: null } })).toEqual([]);
    expect(pendingKitchenLabelsFromError(null)).toEqual([]);
  });
});

describe('OrderDetailsPageComponent — prefijo del modo del impuesto del envío', () => {
  it('dice "Base +" cuando el impuesto se agregó encima (is_inclusive=false)', () => {
    expect(shippingTaxModePrefix(false)).toBe('Base +');
  });

  it('dice "Incluye" cuando va dentro del costo o la copia legacy no trae modo', () => {
    expect(shippingTaxModePrefix(true)).toBe('Incluye');
    expect(shippingTaxModePrefix(null)).toBe('Incluye');
    expect(shippingTaxModePrefix(undefined)).toBe('Incluye');
  });
});

describe('B13 (release-855) — lifecycleLookupState', () => {
  it('aliasa draft→created y pending_delivery→processing para el índice', () => {
    expect(lifecycleLookupState('draft' as any)).toBe('created');
    expect(lifecycleLookupState('pending_delivery' as any)).toBe('processing');
  });

  it('deja pasar cualquier otro estado sin cambios', () => {
    for (const state of ['created', 'pending_payment', 'processing', 'shipped', 'delivered', 'finished', 'cancelled', 'refunded']) {
      expect(lifecycleLookupState(state as any)).toBe(state as any);
    }
  });
});

describe('B16 (release-855) — kitchenStateForItem', () => {
  it('kitchenStateForItem retorna null sin filas de cocina', () => {
    expect(kitchenStateForItem({ kitchen_ticket_items: [] } as any)).toBeNull();
    expect(kitchenStateForItem({ kitchen_ticket_items: undefined } as any)).toBeNull();
  });

  it('kitchenStateForItem prioriza la fila en vuelo sobre una terminal más reciente', () => {
    const item = { kitchen_ticket_items: [
      { status: 'delivered', kitchen_ticket_id: 1 },
      { status: 'in_preparation', kitchen_ticket_id: 2 },
    ] } as any;
    expect(kitchenStateForItem(item)).toEqual({ status: 'in_preparation', kitchen_ticket_id: 2 });
  });

  it('kitchenStateForItem cae a la primera fila (más reciente, pre-ordenada) sin fila en vuelo', () => {
    const item = { kitchen_ticket_items: [{ status: 'delivered', kitchen_ticket_id: 1 }] } as any;
    expect(kitchenStateForItem(item)).toEqual({ status: 'delivered', kitchen_ticket_id: 1 });
  });
});

describe('order-truth-and-invoice-tz plan (Objetivo 3) — isItemActionEnabled', () => {
  it('lee el code correspondiente desde item.available_actions', () => {
    const item = {
      available_actions: [
        { code: 'deliver', enabled: true },
        { code: 'cancel', enabled: false, reason: 'ORD_ITEM_CANCEL_PAID_001' },
        { code: 'reverse_delivered', enabled: false },
        { code: 'resend', enabled: true },
      ],
    } as unknown as OrderItem;
    expect(isItemActionEnabled(item, 'deliver')).toBeTrue();
    expect(isItemActionEnabled(item, 'cancel')).toBeFalse();
    expect(isItemActionEnabled(item, 'reverse_delivered')).toBeFalse();
    expect(isItemActionEnabled(item, 'resend')).toBeTrue();
  });

  it('sin available_actions (respuesta vieja) no habilita ningún code — nunca cae a un predicado local', () => {
    const item = {} as OrderItem;
    expect(isItemActionEnabled(item, 'deliver')).toBeFalse();
    expect(isItemActionEnabled(item, 'cancel')).toBeFalse();
    expect(isItemActionEnabled(item, 'reverse_delivered')).toBeFalse();
    expect(isItemActionEnabled(item, 'resend')).toBeFalse();
  });

  it('ignora un code presente pero con enabled:false, y uno ausente del arreglo', () => {
    const item = { available_actions: [{ code: 'deliver', enabled: false }] } as unknown as OrderItem;
    expect(isItemActionEnabled(item, 'deliver')).toBeFalse();
    expect(isItemActionEnabled(item, 'resend')).toBeFalse();
  });
});

describe('order-truth-and-invoice-tz plan (Objetivos 3/11/12) — buildOrderActionButtons', () => {
  it('labels a shipped unpaid COD order Confirmar Pago without turning COD into the actual tender', () => {
    const order = {
      state: 'shipped', delivery_type: 'home_delivery',
      payments: [{ state: 'pending', store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } } }],
      available_actions: [{ code: 'pay', label_key: 'ORD_ACTION_PAY', enabled: true }],
    } as any;
    expect(buildOrderActionButtons(order)).toEqual([
      jasmine.objectContaining({ id: 'pay', label: 'Confirmar Pago', enabled: true }),
    ]);
  });
  it('sin available_actions (respuesta vieja) no pinta ningún botón', () => {
    expect(buildOrderActionButtons({ state: 'created', available_actions: undefined } as any)).toEqual([]);
    expect(buildOrderActionButtons({ state: 'created', available_actions: [] } as any)).toEqual([]);
  });

  it('pinta exactamente los botones del backend, en orden presentacional, e ignora codes ajenos al arreglo', () => {
    const order = {
      state: 'created',
      available_actions: [
        { code: 'cancel', label_key: 'ORD_ACTION_CANCEL', enabled: true },
        { code: 'pay', label_key: 'ORD_ACTION_PAY', enabled: true },
        { code: 'edit_order', label_key: 'ORD_ACTION_EDIT_ORDER', enabled: false, reason: 'FORBIDDEN' },
        // assign_shipping no tiene botón en este arreglo — vive en la UI de envío.
        { code: 'assign_shipping', label_key: 'ORD_ACTION_ASSIGN_SHIPPING', enabled: false },
      ],
    } as any;
    const buttons = buildOrderActionButtons(order);
    expect(buttons.map((b) => b.id)).toEqual(['edit-order', 'pay', 'cancel']);
    expect(buttons.find((b) => b.id === 'edit-order')).toEqual(
      jasmine.objectContaining({ enabled: false, reason: 'FORBIDDEN' }),
    );
    expect(buttons.find((b) => b.id === 'pay')).toEqual(jasmine.objectContaining({ enabled: true }));
  });

  it('mapea ready_for_pickup a un botón solo en pending_payment, no en processing (esa vive en la UI de envío)', () => {
    const pending = {
      state: 'pending_payment',
      available_actions: [{ code: 'ready_for_pickup', label_key: 'ORD_ACTION_READY_FOR_PICKUP', enabled: true }],
    } as any;
    expect(buildOrderActionButtons(pending).map((b) => b.id)).toEqual(['manual-ready-pickup']);

    const processing = {
      state: 'processing',
      available_actions: [{ code: 'ready_for_pickup', label_key: 'ORD_ACTION_READY_FOR_PICKUP', enabled: true }],
    } as any;
    expect(buildOrderActionButtons(processing)).toEqual([]);
  });

  it('etiqueta mark_delivered según delivery_type (home_delivery / pickup / otro)', () => {
    const base = { state: 'shipped', available_actions: [{ code: 'mark_delivered', label_key: 'ORD_ACTION_MARK_DELIVERED', enabled: true }] };
    expect(buildOrderActionButtons({ ...base, delivery_type: 'home_delivery' } as any)[0].label).toBe('Marcar como Entregado');
    expect(buildOrderActionButtons({ ...base, delivery_type: 'pickup' } as any)[0].label).toBe('Confirmar recogida en tienda');
    expect(buildOrderActionButtons({ ...base, delivery_type: 'direct_delivery' } as any)[0].label).toBe('Confirmar Entrega');
  });

  it('un mismo code repetido con distinto enabled/reason se traduce 1:1 a su botón (objetivo 12: pay + credit_payment simultáneos)', () => {
    const order = {
      state: 'finished',
      available_actions: [
        { code: 'pay', label_key: 'ORD_ACTION_PAY', enabled: false, reason: 'ORD_PAY_CREDIT_ORDER_001' },
        { code: 'credit_payment', label_key: 'ORD_ACTION_CREDIT_PAYMENT', enabled: true },
        { code: 'refund', label_key: 'ORD_ACTION_REFUND', enabled: true },
      ],
    } as any;
    const buttons = buildOrderActionButtons(order);
    // pay y credit_payment comparten peso presentacional: el orden de
    // salida para pesos iguales sigue el orden del arreglo del backend
    // (sort estable), por eso pay aparece primero aquí.
    expect(buttons.map((b) => b.id)).toEqual(['pay', 'credit-payment', 'refund']);
    expect(buttons.find((b) => b.id === 'pay')?.enabled).toBeFalse();
    expect(buttons.find((b) => b.id === 'credit-payment')?.enabled).toBeTrue();
  });

  it('reactivate se pinta sin gate de rol propio — la verdad de rol ya la aplicó el backend', () => {
    const order = {
      state: 'cancelled',
      available_actions: [{ code: 'reactivate', label_key: 'ORD_ACTION_REACTIVATE', enabled: true }],
    } as any;
    expect(buildOrderActionButtons(order)).toEqual([
      jasmine.objectContaining({ id: 'reactivate', enabled: true }),
    ]);
  });

  it('mapea collect_payment al botón "ship" ("Pasar a Cobro") — restaura el botón removido en commit cbebc40db8f', () => {
    const order = {
      state: 'processing',
      delivery_type: 'direct_delivery',
      available_actions: [
        { code: 'collect_payment', label_key: 'ORD_ACTION_COLLECT_PAYMENT', enabled: true },
      ],
    } as any;
    expect(buildOrderActionButtons(order)).toEqual([
      jasmine.objectContaining({
        id: 'ship',
        label: 'Pasar a Cobro',
        icon: 'credit-card',
        variant: 'primary',
        enabled: true,
      }),
    ]);
  });
});

describe('B3 (release-855) — isOrderCreateLog / isRefundAuditRow / isConfirmedStateTransition', () => {
  it('isOrderCreateLog sólo marca la fila CREATE cuyo new_values.id ES la orden', () => {
    expect(isOrderCreateLog({ action: 'CREATE', new_values: { id: 42 } }, 42)).toBeTrue();
    expect(isOrderCreateLog({ action: 'CREATE', new_values: { id: 42 } }, null)).toBeFalse();
    // Sub-acción (ítem, cupón…): CREATE pero con su propio id, no el de la orden.
    expect(isOrderCreateLog({ action: 'CREATE', new_values: { id: 7, order_id: 42 } }, 42)).toBeFalse();
    expect(isOrderCreateLog({ action: 'UPDATE', new_values: { id: 42 } }, 42)).toBeFalse();
  });

  it('isRefundAuditRow identifica filas de refund por su propia forma, no por el valor del estado', () => {
    expect(isRefundAuditRow({ metadata: { flow_action: 'refund' } })).toBeTrue();
    expect(isRefundAuditRow({ new_values: { order_id: 42 } })).toBeTrue();
    expect(isRefundAuditRow({ old_values: { order_id: 42 } })).toBeTrue();
    // Fila de orden común: sin order_id ni flow_action=refund.
    expect(isRefundAuditRow({ new_values: { id: 42, state: 'processing' } })).toBeFalse();
    expect(isRefundAuditRow({})).toBeFalse();
  });

  it('isConfirmedStateTransition exige una transición real u origen FLOW', () => {
    expect(isConfirmedStateTransition({}, 'pending_payment', 'processing')).toBeTrue();
    // Snapshot repetido (mismo estado en old/new): no hubo transición.
    expect(isConfirmedStateTransition({}, 'processing', 'processing')).toBeFalse();
    // Sin old_values pero marcado FLOW: sigue siendo una transición real.
    expect(isConfirmedStateTransition({ metadata: { method: 'FLOW' } }, null, 'processing')).toBeTrue();
    // Sin old_values y sin marca FLOW: no se puede confirmar la transición.
    expect(isConfirmedStateTransition({}, null, 'processing')).toBeFalse();
  });
});

describe('order-truth-and-invoice-tz plan (Paso 7) — orderStateLabel / orderEventLabel / orderEventActorLabel / isRefundOrderEvent', () => {
  const baseEvent = (overrides: Partial<OrderEvent>): OrderEvent => ({
    id: 1,
    event_type: 'customer_changed',
    from_state: null,
    to_state: null,
    actor: null,
    actor_source: 'system',
    payment_id: null,
    order_item_id: null,
    amount: null,
    payload: null,
    created_at: '2026-09-01T00:00:00.000Z',
    ...overrides,
  });
  const formatAmount = (amount: number | string | null | undefined) => `$${amount}`;

  it('orderStateLabel traduce los estados conocidos y deja pasar el resto', () => {
    expect(orderStateLabel('processing')).toBe('Procesando');
    expect(orderStateLabel('finished')).toBe('Finalizada');
    expect(orderStateLabel(null)).toBe('Desconocido');
    expect(orderStateLabel(undefined)).toBe('Desconocido');
    expect(orderStateLabel('unknown_state' as any)).toBe('unknown_state');
  });

  it('orderEventLabel arma "Estado: X → Y" para state_changed reusando orderStateLabel', () => {
    const evt = baseEvent({ event_type: 'state_changed', from_state: 'pending_payment' as any, to_state: 'processing' as any });
    expect(orderEventLabel(evt, formatAmount)).toBe('Estado: Pago Pendiente → Procesando');
  });

  it('orderEventLabel dice que la orden se finalizó sola al validar el pago y qué lo validó (QUI-1489)', () => {
    const label = (payload: Record<string, unknown>) =>
      orderEventLabel(
        baseEvent({ event_type: 'state_changed', from_state: 'delivered' as any, to_state: 'finished' as any, payload }),
        formatAmount,
      );
    expect(label({ auto_finished_by: 'payment_validated', validated_by: 'manual' })).toBe('Finalizada automáticamente al validar el pago');
    expect(label({ auto_finished_by: 'payment_validated', validated_by: 'assistant' })).toContain('lo validó el asistente');
    expect(label({ auto_finished_by: 'payment_validated', validated_by: 'manual', validated_from: 'vex' })).toContain('desde Vex');
    expect(label({})).toBe('Estado: Entregada → Finalizada');
  });

  it('QUI-1505: el historial dice desde dónde se entregó', () => {
    const label = (event_type: OrderEvent['event_type'], payload: Record<string, unknown> | null) =>
      orderEventLabel(baseEvent({ event_type, payload }), formatAmount);
    expect(label('item_delivered', null)).toBe('Ítem entregado');
    expect(label('item_delivered', { from: 'order' })).toBe('Entregado desde la orden');
    expect(label('item_delivered', { from: 'table' })).toBe('Entregado desde la mesa');
    expect(label('item_delivered', { from: 'station' })).toBe('Entregado desde la estación');
    expect(label('item_delivered', { from: 'kitchen', station_name: 'Barra' })).toBe('Entregado desde cocina · Barra');
    expect(label('kitchen_delivered', { station_name: null })).toBe('Entregado desde cocina');
    expect(label('item_delivered', { automatic: true, from: 'kitchen' })).toBe('Entregado automáticamente');
  });

  it('orderEventLabel arma payment_registered con monto y método cuando el payload los trae', () => {
    const evt = baseEvent({ event_type: 'payment_registered', amount: 5000, payload: { method: 'cash' } });
    expect(orderEventLabel(evt, formatAmount)).toBe('Pago registrado — $5000 — cash');
  });

  it('orderEventLabel se degrada a la etiqueta simple sin monto ni método', () => {
    const evt = baseEvent({ event_type: 'payment_registered' });
    expect(orderEventLabel(evt, formatAmount)).toBe('Pago registrado');
  });

  it('#1512: orderEventLabel nombra las reservas liberadas sin pago o al cancelar el pedido', () => {
    expect(orderEventLabel(baseEvent({ event_type: 'bookings_auto_released', payload: { booking_ids: [12], reason: 'abandoned_plan_booking' } }), formatAmount))
      .toBe('Reserva liberada por falta de pago');
    expect(orderEventLabel(baseEvent({ event_type: 'bookings_auto_released', payload: { booking_ids: [12, 13], reason: 'payment_failed' } }), formatAmount))
      .toBe('2 reservas liberadas al cancelar el pedido');
  });

  it('QUI-1127: orderEventLabel arma balance_adjusted con el monto descontado y la devolución', () => {
    expect(orderEventLabel(baseEvent({ event_type: 'balance_adjusted', amount: 100000, payload: { return_dispatch_number: 'REM-9' } }), formatAmount))
      .toBe('Saldo ajustado por entrega parcial: −$100000 — devolución REM-9');
    expect(orderEventLabel(baseEvent({ event_type: 'balance_adjusted', amount: 100000 }), formatAmount))
      .toBe('Saldo ajustado por entrega parcial: −$100000');
  });

  it('QUI-1398: dice qué se decidió con los intereses, y cuándo una nota no los tocó', () => {
    expect(orderEventLabel(baseEvent({ event_type: 'refund_created', amount: 1000, payload: { interest: { forgiven: 60, refunded: 40 } } }), formatAmount))
      .toBe('Reembolso creado. Intereses: $60 quitados, $40 devueltos');
    const note = { reason: 'partial_delivery_credit_note', credit_note_number: 'NC-1' };
    const event = (payload: object) => baseEvent({ event_type: 'balance_adjusted', amount: 100, payload: { ...note, ...payload } });
    expect(orderEventLabel(event({}), formatAmount)).toBe('La deuda bajó $100 por la nota crédito NC-1');
    expect(orderEventLabel(event({ interest_unchanged: true }), formatAmount))
      .toBe('La deuda bajó $100 por la nota crédito NC-1. Los intereses de la venta no cambiaron');
  });

  it('orderEventLabel arma invoice_issued con el número de factura cuando el payload lo trae', () => {
    expect(orderEventLabel(baseEvent({ event_type: 'invoice_issued', payload: { invoice_number: 'FE-001' } }), formatAmount))
      .toBe('Factura emitida — FE-001');
    expect(orderEventLabel(baseEvent({ event_type: 'invoice_issued' }), formatAmount)).toBe('Factura emitida');
  });

  it('orderEventLabel arma kitchen_fired con el número de platos y distingue el reenvío', () => {
    expect(orderEventLabel(baseEvent({ event_type: 'kitchen_fired', payload: { ticket_ids: [9], order_item_ids: [1, 2] } }), formatAmount))
      .toBe('Enviado a cocina — 2 platos');
    expect(orderEventLabel(baseEvent({ event_type: 'kitchen_fired', payload: { order_item_ids: [1], resend: true } }), formatAmount))
      .toBe('Reenviado a cocina — 1 plato');
    expect(orderEventLabel(baseEvent({ event_type: 'kitchen_fired' }), formatAmount)).toBe('Enviado a cocina');
  });

  it('una bebida que sale por KDS espera a su estación hasta «Listo» (QUI-1366)', () => {
    const waits = (status: string, physical = false) =>
      OrderDetailsPageComponent.prototype.awaitsStation.call(
        {
          kitchenStateFor: (item: any) => item.kitchen_ticket_items[0],
          kitchenTicketPrint: { isPhysicalKitchen: () => physical },
        } as any,
        { kitchen_ticket_items: [{ status, is_delivery_only: true }] } as any,
      );
    expect(waits('pending')).toBeTrue();
    expect(waits('ready')).toBeFalse();
    expect(waits('pending', true)).toBeFalse();
  });

  it('orderEventLabel dice qué estación dejó listo el producto (QUI-1366)', () => {
    const payload = { station_name: 'Barra', product_name: 'Cerveza' };
    expect(orderEventLabel(baseEvent({ event_type: 'item_ready', payload }), formatAmount)).toBe('Listo en Barra — Cerveza');
    expect(orderEventLabel(baseEvent({ event_type: 'item_ready' }), formatAmount)).toBe('Listo en barra');
  });

  it('orderEventLabel cubre el resto del mapa determinístico por event_type', () => {
    const cases: Array<[OrderEvent['event_type'], string]> = [
      ['payment_cancelled', 'Pago anulado'],
      ['refund_created', 'Reembolso creado'],
      ['refund_resolved', 'Reembolso resuelto'],
      ['customer_changed', 'Cliente cambiado'],
      ['item_delivered', 'Ítem entregado'],
      ['item_cancelled', 'Ítem cancelado'],
      ['item_delivery_reverted', 'Entrega de ítem revertida'],
      ['shipping_assigned', 'Envío asignado'],
    ];
    for (const [event_type, label] of cases) {
      expect(orderEventLabel(baseEvent({ event_type }), formatAmount)).toBe(label);
    }
  });

  it('orderEventActorLabel usa el nombre del actor cuando existe', () => {
    const evt = baseEvent({ actor: { user_id: 9, name: 'Ana Pérez' }, actor_source: 'http' });
    expect(orderEventActorLabel(evt)).toBe('Ana Pérez');
  });

  it('orderEventActorLabel marca al cliente y usa la etiqueta congelada aunque el usuario ya no exista', () => {
    expect(
      orderEventActorLabel(baseEvent({ actor: { user_id: null, name: 'Luis Cliente', type: 'customer' }, actor_source: 'http' })),
    ).toBe('Luis Cliente (cliente)');
    expect(
      orderEventActorLabel(baseEvent({ actor: { user_id: null, name: 'Ana Pérez', type: 'user' }, actor_source: 'http' })),
    ).toBe('Ana Pérez');
  });

  it('orderEventActorLabel cae al label fijo por actor_source sin actor', () => {
    expect(orderEventActorLabel(baseEvent({ actor: null, actor_source: 'system' }))).toBe('Sistema');
    expect(orderEventActorLabel(baseEvent({ actor: null, actor_source: 'webhook' }))).toBe('Pasarela de pago');
    expect(orderEventActorLabel(baseEvent({ actor: null, actor_source: 'job' }))).toBe('Proceso automático');
    expect(orderEventActorLabel(baseEvent({ actor: null, actor_source: 'listener' }))).toBe('Cocina/Despacho');
    expect(orderEventActorLabel(baseEvent({ actor: null, actor_source: 'http' }))).toBe('Sistema');
  });

  it('isRefundOrderEvent es true SOLO para refund_created/refund_resolved, nunca por colisión de nombre con un estado', () => {
    expect(isRefundOrderEvent(baseEvent({ event_type: 'refund_created' }))).toBeTrue();
    expect(isRefundOrderEvent(baseEvent({ event_type: 'refund_resolved' }))).toBeTrue();
    // state_changed hacia un to_state que en el enum de refunds se llamaría
    // igual ('processing'/'cancelled') NO activa el badge — a diferencia de
    // la heurística legacy `isRefundAuditRow`, acá sólo manda el event_type.
    expect(isRefundOrderEvent(baseEvent({ event_type: 'state_changed', to_state: 'processing' as any }))).toBeFalse();
    expect(isRefundOrderEvent(baseEvent({ event_type: 'payment_cancelled' }))).toBeFalse();
  });
});

describe('cancelPaymentCopy — el texto de «Cancelar pago» dice lo que hace el backend', () => {
  it('shipped/delivered conservan el estado: nunca prometen volver a «Creada»', () => {
    for (const state of ['shipped', 'delivered']) {
      const copy = cancelPaymentCopy(state);
      expect(copy.confirm).toContain('conserva su estado');
      expect(copy.confirm).not.toContain('Creada');
      expect(copy.success).not.toContain('Creada');
    }
  });

  it('pending_payment/processing vuelven a «Creada» y avisan que no se re-descuenta stock', () => {
    for (const state of ['pending_payment', 'processing']) {
      const copy = cancelPaymentCopy(state);
      expect(copy.confirm).toContain('"Creada"');
      expect(copy.confirm).toContain('no se vuelven a descontar');
      expect(copy.success).toContain('"Creada"');
    }
  });
});

describe('OrderDetailsPageComponent — cuenta dividida fija los importes', () => {
  it('bloquea cancelar/procesar completa solo con división activa', () => {
    expect(isOrderSplitLocked({ active_financial_split_id: 5 })).toBeTrue();
    expect(isOrderSplitLocked({ active_financial_split_id: null })).toBeFalse();
    expect(isOrderSplitLocked(null)).toBeFalse();
  });
});

describe('QUI-650 — Modificar Orden abre el modal de ítems', () => {
  const build = (order: unknown) => {
    const showItemsEditModal = signal(false);
    const router = jasmine.createSpyObj('Router', ['navigate']);
    const self = {
      order: () => order,
      showItemsEditModal,
      router,
      editLockedByInvoice: () => false,
      openItemsEditModal: OrderDetailsPageComponent.prototype.openItemsEditModal,
    };
    return { self, showItemsEditModal, router };
  };

  it("executeAction('edit-order') abre el modal y no navega al POS", () => {
    const { self, showItemsEditModal, router } = build({ id: 5 });
    OrderDetailsPageComponent.prototype.executeAction.call(self as any, 'edit-order');
    expect(showItemsEditModal()).toBeTrue();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('no hace nada si la orden tiene una cuenta dividida activa', () => {
    const { self, showItemsEditModal, router } = build({ id: 5, active_financial_split_id: 9 });
    OrderDetailsPageComponent.prototype.executeAction.call(self as any, 'edit-order');
    expect(showItemsEditModal()).toBeFalse();
    expect(router.navigate).not.toHaveBeenCalled();
  });
});

describe('Consumidor final de una orden sin pagar pide confirmación', () => {
  const proto = OrderDetailsPageComponent.prototype as any;
  const build = (unpaid: boolean, answer: boolean) => {
    const self: any = {
      hasUnpaidBalance: () => unpaid,
      dialogService: { confirm: jasmine.createSpy('confirm').and.resolveTo(answer) },
      showCreditModal: signal(true),
      showHolderModal: signal(true),
      creditHolderIdentified: signal(false),
      customerDisplayName: () => 'ESPUMADOS DEL LITORAL S.A.',
      holderEmitKey: 'order',
      emitAllowFinalConsumer: false,
      runEmit: jasmine.createSpy('runEmit'),
    };
    self.confirmFinalConsumerCash = proto.confirmFinalConsumerCash.bind(self);
    self.emitAsFinalConsumerCash = proto.emitAsFinalConsumerCash.bind(self);
    return self;
  };

  it('modal de crédito con titular completo: confirma a nombre del cliente, sin Consumidor final', async () => {
    const self = build(true, true);
    self.creditHolderIdentified.set(true);
    await proto.onCreditUseFinalConsumer.call(self);
    const data = self.dialogService.confirm.calls.mostRecent().args[0];
    expect(data.message).toContain('a nombre de ESPUMADOS DEL LITORAL S.A.');
    expect(data.message).not.toContain('Consumidor final');
    expect(data.confirmText).toBe('Sí, emitir de contado');
    expect(self.runEmit).toHaveBeenCalledWith('order', null, undefined, true);
  });

  it('modal de crédito → «Volver» no emite y el modal sigue abierto', async () => {
    const self = build(true, false);
    await proto.onCreditUseFinalConsumer.call(self);
    const data = self.dialogService.confirm.calls.mostRecent().args[0];
    expect(data.title).toBe('Orden sin pagar');
    expect(data.message).toContain('se recomienda emitir la factura a crédito');
    expect(data.message).toContain('se necesitan los datos del cliente');
    expect(data.message).toContain('de contado, como ya pagada');
    expect(data.message).toContain('¿Deseas continuar?');
    expect(data.confirmText).toBe('Sí, emitir a Consumidor final');
    expect(data.cancelText).toBe('Volver');
    expect(self.runEmit).not.toHaveBeenCalled();
    expect(self.showCreditModal()).toBeTrue();
  });

  it('modal de crédito → «Sí» cierra el modal y emite a Consumidor final', async () => {
    const self = build(true, true);
    await proto.onCreditUseFinalConsumer.call(self);
    expect(self.showCreditModal()).toBeFalse();
    expect(self.runEmit).toHaveBeenCalledWith('order', null, undefined, true);
  });

  it('modal del titular en orden sin pagar también confirma', async () => {
    const self = build(true, false);
    await proto.onHolderUseFinalConsumer.call(self);
    expect(self.dialogService.confirm).toHaveBeenCalled();
    expect(self.runEmit).not.toHaveBeenCalled();
    expect(self.showHolderModal()).toBeTrue();
  });

  it('orden pagada: emite directo sin confirmación', async () => {
    const self = build(false, false);
    await proto.onHolderUseFinalConsumer.call(self);
    expect(self.dialogService.confirm).not.toHaveBeenCalled();
    expect(self.showHolderModal()).toBeFalse();
    expect(self.runEmit).toHaveBeenCalledWith('order', null, undefined, true);
  });
});

describe('Cambiar a consumidor final desde el cambio de titular', () => {
  it('quita el cliente de la orden y ofrece restaurar la tarifa', () => {
    const proto = OrderDetailsPageComponent.prototype as any;
    const updateOrderCustomer = jasmine
      .createSpy('updateOrderCustomer')
      .and.returnValue(of({}));
    const self: any = {
      order: () => ({ id: 7, customer_id: 42 }),
      showTitularSearchModal: signal(true),
      changingCustomer: signal(false),
      ordersService: { updateOrderCustomer },
      destroyRef: { onDestroy: () => () => undefined },
      toastService: jasmine.createSpyObj('ToastService', ['success', 'error']),
      refreshOrder: jasmine.createSpy('refreshOrder'),
      offerCustomerTier: jasmine.createSpy('offerCustomerTier'),
      handleChangeCustomerError: jasmine.createSpy('handleChangeCustomerError'),
    };
    proto.onTitularSearchUseFinalConsumer.call(self);
    expect(updateOrderCustomer).toHaveBeenCalledWith('7', null);
    expect(self.showTitularSearchModal()).toBeFalse();
    expect(self.toastService.success).toHaveBeenCalledWith(
      'La orden quedó a nombre de Consumidor final',
    );
    expect(self.refreshOrder).toHaveBeenCalled();
    expect(self.offerCustomerTier).toHaveBeenCalledWith(42, null);
  });
});

/**
 * QUI-1320 — Como administrador en Órdenes › detalle, quiero elegir o crear el
 * titular con el mismo modal del POS (solo el nombre obligatorio), para que
 * cambiar o asignar el cliente siga funcionando igual.
 */
describe('Cambiar titular con el modal del POS (QUI-1320)', () => {
  const proto = OrderDetailsPageComponent.prototype as any;
  const build = () => {
    const updateOrderCustomer = jasmine
      .createSpy('updateOrderCustomer')
      .and.returnValue(of({}));
    const self: any = {
      order: () => ({ id: 7, customer_id: 42 }),
      showTitularSearchModal: signal(true),
      changingCustomer: signal(false),
      ordersService: { updateOrderCustomer },
      destroyRef: { onDestroy: () => () => undefined },
      toastService: jasmine.createSpyObj('ToastService', ['success', 'error']),
      refreshOrder: jasmine.createSpy('refreshOrder'),
      offerCustomerTier: jasmine.createSpy('offerCustomerTier'),
      handleChangeCustomerError: jasmine.createSpy('handleChangeCustomerError'),
    };
    return self;
  };

  it('el cliente elegido o recién creado (solo con nombre) queda como titular', () => {
    const self = build();
    proto.onTitularSearchSelected.call(self, { id: 51, first_name: 'Ana', email: '' });

    expect(self.ordersService.updateOrderCustomer).toHaveBeenCalledWith('7', 51);
    expect(self.showTitularSearchModal()).toBeFalse();
    expect(self.toastService.success).toHaveBeenCalledWith('Titular de la orden actualizado');
    expect(self.refreshOrder).toHaveBeenCalled();
    expect(self.offerCustomerTier).toHaveBeenCalledWith(42, 51);
  });

  it('un cliente sin id (entrada de cola) no cambia el titular', () => {
    const self = build();
    proto.onTitularSearchSelected.call(self, { id: 0 });

    expect(self.ordersService.updateOrderCustomer).not.toHaveBeenCalled();
  });
});

describe('Facturar una orden de comprador no identificado nunca queda bloqueado', () => {
  const proto = OrderDetailsPageComponent.prototype as any;
  const build = () => {
    const self: any = {
      showCreditModal: signal(false),
      creditCustomerRequired: signal(false),
      creditHolderIdentified: signal(false),
      creditBalance: signal(0),
      showHolderModal: signal(false),
      holderIssue: signal(null),
      holderEmitKey: 'order',
      holderEmitCredit: undefined,
      emitAllowFinalConsumer: false,
      setEmitError: jasmine.createSpy('setEmitError'),
      toastService: jasmine.createSpyObj('ToastService', ['show', 'error']),
      runEmit: jasmine.createSpy('runEmit'),
      openChangeCustomer: jasmine.createSpy('openChangeCustomer').and.resolveTo(),
    };
    return self;
  };

  it('sin pagar y sin cliente (customer_required): abre el modal de crédito para asignar cliente, sin toast de error', () => {
    const self = build();
    const handled = proto.handleUnpaidEmitRejection.call(self, 'order', {
      errorCode: 'INVOICING_ORDER_UNPAID_001',
      details: { remaining_balance: '53000.00', credit_eligible: false, credit_blocker: 'customer_required' },
    });
    expect(handled).toBeTrue();
    expect(self.showCreditModal()).toBeTrue();
    expect(self.creditCustomerRequired()).toBeTrue();
    expect(self.creditBalance()).toBe(53000);
    expect(self.toastService.show).not.toHaveBeenCalled();
    expect(self.toastService.error).not.toHaveBeenCalled();
  });

  it('sin pagar con cliente: abre el modal de crédito normal', () => {
    const self = build();
    proto.handleUnpaidEmitRejection.call(self, 'order', {
      errorCode: 'INVOICING_ORDER_UNPAID_001',
      details: { remaining_balance: '100', credit_eligible: true, credit_blocker: null },
    });
    expect(self.showCreditModal()).toBeTrue();
    expect(self.creditCustomerRequired()).toBeFalse();
    expect(self.creditHolderIdentified()).toBeFalse();
  });

  it('sin pagar con titular completo (holder_identified): el modal ofrece contado a su nombre', () => {
    const self = build();
    proto.handleUnpaidEmitRejection.call(self, 'order', {
      errorCode: 'INVOICING_ORDER_UNPAID_001',
      details: { remaining_balance: '100', credit_eligible: true, credit_blocker: null, holder_identified: true },
    });
    expect(self.showCreditModal()).toBeTrue();
    expect(self.creditHolderIdentified()).toBeTrue();
  });

  it('abonos con titular completo: la acción del aviso dice «Emitir de contado»', () => {
    const self = build();
    proto.handleUnpaidEmitRejection.call(self, 'order', {
      errorCode: 'INVOICING_ORDER_UNPAID_001',
      details: { remaining_balance: '100', credit_eligible: false, credit_blocker: 'partial_payment', holder_identified: true },
    });
    const toast = self.toastService.show.calls.mostRecent().args[0];
    expect(toast.action.label).toBe('Emitir de contado');
    expect(toast.description).not.toContain('Consumidor final');
  });

  it('409 de titular sin customer_id (invitado): abre el modal, no sólo un toast', () => {
    const self = build();
    const handled = proto.handleHolderIncomplete.call(self, 'order', {
      errorCode: 'INVOICING_HOLDER_INCOMPLETE_001',
      details: {
        customer_id: null,
        customer_name: 'Andrea león',
        issue_code: 'missing_name',
        missing_fields: ['last_name'],
        message: 'Al comprador…',
        cf_overridable: true,
      },
    });
    expect(handled).toBeTrue();
    expect(self.showHolderModal()).toBeTrue();
    expect(self.holderIssue()?.customer_id).toBeNull();
  });

  it('«Asignar cliente» cierra los modales y abre «Cambiar cliente»', async () => {
    const self = build();
    self.showCreditModal.set(true);
    self.showHolderModal.set(true);
    await proto.onAssignCustomerForInvoice.call(self);
    expect(self.showCreditModal()).toBeFalse();
    expect(self.showHolderModal()).toBeFalse();
    expect(self.openChangeCustomer).toHaveBeenCalled();
  });

  it('completar los datos tras pedir crédito reintenta el MISMO crédito', () => {
    const self = build();
    const credit = { due_date: '2026-11-27' };
    self.holderEmitCredit = credit;
    proto.onHolderCompleted.call(self);
    expect(self.runEmit).toHaveBeenCalledWith('order', null, credit, false);
  });
});

describe('S4 — factura revertida por completo libera el cambio de titular', () => {
  const proto = OrderDetailsPageComponent.prototype as any;
  const build = (active: unknown) => {
    const self: any = {
      order: () => ({ id: 7, active_sales_invoice: active }),
      showTitularSearchModal: signal(false),
      notifyTitularLocked: jasmine.createSpy('notifyTitularLocked').and.resolveTo(),
    };
    self.hasActiveSalesInvoice = proto.hasActiveSalesInvoice.bind(self);
    return self;
  };

  it('accepted con fully_reversed: abre el buscador de titular', async () => {
    const self = build({ id: 1, status: 'accepted', fully_reversed: true });
    await proto.openChangeCustomer.call(self);
    expect(self.showTitularSearchModal()).toBeTrue();
    expect(self.notifyTitularLocked).not.toHaveBeenCalled();
  });

  it('NO-REGRESIÓN: accepted sin reversión total sigue bloqueando', async () => {
    const self = build({ id: 1, status: 'accepted', fully_reversed: false });
    await proto.openChangeCustomer.call(self);
    expect(self.showTitularSearchModal()).toBeFalse();
    expect(self.notifyTitularLocked).toHaveBeenCalledWith('ORD_TITULAR_INVOICED_001');
  });
});

/**
 * T8 — cancelar o reversar un plato que choca con una transacción vencida o
 * con el pool agotado llega como 503 SYS_BUSY_001. La página muestra el
 * mensaje exacto, libera el botón y no envía dos veces mientras hay una
 * cancelación en vuelo.
 */
describe('T8 — cancelar un plato con el sistema ocupado (503)', () => {
  const BUSY = 'El sistema está ocupado, intenta de nuevo en unos segundos';
  const proto = OrderDetailsPageComponent.prototype as any;
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const busyError = () =>
    new HttpErrorResponse({
      status: 503,
      error: { statusCode: 503, error_code: 'SYS_BUSY_001', message: BUSY },
    });

  const build = () => {
    const pending: Subject<unknown>[] = [];
    const self: any = {
      splitLocked: () => false,
      cancellationBlockedByPayment: () => false,
      canCancelItem: () => true,
      order: () => ({ id: 30 }),
      kitchenStateFor: () => null,
      cancellationTarget: signal<unknown>(null),
      cancellationError: signal<string | null>(null),
      cancellationNeedsDisposition: () => false,
      cancellationMaxUnits: () => 1,
      kitchenTicketPrint: { printCorrection: jasmine.createSpy('printCorrection') },
      cancellingItemId: signal<number | null>(null),
      reversingItemId: signal<number | null>(null),
      dialogService: {
        confirm: jasmine.createSpy('confirm').and.resolveTo(true),
        prompt: jasmine.createSpy('prompt').and.resolveTo('Cliente se fue'),
      },
      ordersFlowService: {
        cancelOrderItem: jasmine.createSpy('cancelOrderItem').and.callFake(() => {
          const s = new Subject<unknown>();
          pending.push(s);
          return s.asObservable();
        }),
      },
      http: { post: jasmine.createSpy('post') },
      destroyRef: { onDestroy: () => () => undefined },
      toastService: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']),
      closeItemCancellationModal: jasmine.createSpy('closeItemCancellationModal'),
      openItemCancellationModal: jasmine.createSpy('openItemCancellationModal'),
      openRefundModal: jasmine.createSpy('openRefundModal'),
      refreshOrder: jasmine.createSpy('refreshOrder'),
    };
    return { self, pending };
  };
  const simpleItem = { id: 12, product_name: 'Gaseosa', products: { product_type: 'physical' } };
  const preparedItem = { id: 11, product_name: 'Pollo', products: { product_type: 'prepared' } };

  it('modal: muestra el 503, queda abierto, bloquea el doble envío y permite reintentar', () => {
    const { self, pending } = build();
    self.cancellationTarget.set({ item: preparedItem });
    const submit = { reason: 'Cliente se fue', destination: 'reuse' };

    proto.submitItemCancellation.call(self, submit);
    proto.submitItemCancellation.call(self, submit);
    expect(self.ordersFlowService.cancelOrderItem).toHaveBeenCalledTimes(1);

    pending[0].error(busyError());

    expect(self.cancellationError()).toBe(BUSY);
    expect(self.cancellingItemId()).toBeNull();
    expect(self.closeItemCancellationModal).not.toHaveBeenCalled();
    expect(self.toastService.success).not.toHaveBeenCalled();

    proto.submitItemCancellation.call(self, submit);
    expect(self.ordersFlowService.cancelOrderItem).toHaveBeenCalledTimes(2);
  });

  it('cancelItem (no preparado) muestra el mensaje 503 exacto y libera el botón', async () => {
    const { self, pending } = build();

    proto.cancelItem.call(self, simpleItem);
    await flush();
    pending[0].error(busyError());

    expect(self.toastService.error).toHaveBeenCalledOnceWith(BUSY);
    expect(self.cancellingItemId()).toBeNull();
    expect(self.refreshOrder).not.toHaveBeenCalled();
  });

  it('cancelItem con doble clic envía una sola cancelación', async () => {
    const { self } = build();

    proto.cancelItem.call(self, simpleItem);
    proto.cancelItem.call(self, simpleItem);
    await flush();

    expect(self.ordersFlowService.cancelOrderItem).toHaveBeenCalledTimes(1);
    expect(self.cancellingItemId()).toBe(12);
  });

  it('cancelItem no abre otro flujo mientras una cancelación o reversa sigue en vuelo', () => {
    const { self } = build();
    self.reversingItemId.set(99);

    proto.cancelItem.call(self, simpleItem);
    proto.cancelItem.call(self, preparedItem);

    expect(self.dialogService.confirm).not.toHaveBeenCalled();
    expect(self.openItemCancellationModal).not.toHaveBeenCalled();
  });

  it('cancelItem conserva el copy previo ante un error que no es 503', async () => {
    const { self, pending } = build();

    proto.cancelItem.call(self, simpleItem);
    await flush();
    pending[0].error(new Error('boom'));

    expect(self.toastService.error).toHaveBeenCalledOnceWith('Error al cancelar el plato');
  });
});

describe('QUI-1001 (revisión #1460) — pastilla de producción según la industria', () => {
  const po = { id: 42, order_number: 'PO-42', status: 'in_progress' } as any;

  const build = (industries: string[]) => {
    const showProductionDetail = signal(false);
    const productionDetailId = signal<number | null>(null);
    const router = jasmine.createSpyObj('Router', ['navigate']);
    const self = {
      productionDetailTarget: () => productionDetailTarget(industries),
      showProductionDetail,
      productionDetailId,
      router,
    };
    OrderDetailsPageComponent.prototype.openProductionDetail.call(self as any, po);
    return { showProductionDetail, productionDetailId, router };
  };

  it('restaurante (solo o combinado): abre el modal de siempre, sin navegar', () => {
    for (const industries of [['restaurant'], ['restaurant', 'manufacturing']]) {
      const { showProductionDetail, productionDetailId, router } = build(industries);
      expect(showProductionDetail()).toBeTrue();
      expect(productionDetailId()).toBe(42);
      expect(router.navigate).not.toHaveBeenCalled();
    }
  });

  it('solo manufacturing: no abre el modal (su API da 403) y va al detalle de Planta', () => {
    const { showProductionDetail, router } = build(['manufacturing']);
    expect(showProductionDetail()).toBeFalse();
    expect(router.navigate).toHaveBeenCalledWith(['/admin/manufacturing/orders', 42]);
  });

  it('retail/service: la pastilla es informativa, no abre ni navega', () => {
    for (const industries of [['retail'], ['service'], []]) {
      expect(productionDetailTarget(industries)).toBeNull();
      const { showProductionDetail, router } = build(industries);
      expect(showProductionDetail()).toBeFalse();
      expect(router.navigate).not.toHaveBeenCalled();
    }
  });
});

/**
 * QUI-1063 — orden nacida de una reserva de hotel.
 * - «Reactivar Orden» llega deshabilitado del backend con
 *   ORD_RESERVATION_LOCKED_001 y su tooltip se lee en español.
 * - Las fechas de estadía son `@db.Date` (medianoche UTC): el template las
 *   pinta con el pipe `date` en 'UTC'; en Bogotá (-0500) sin eso salían un día
 *   antes.
 */
describe('QUI-1063 — orden de reserva de hotel en el detalle', () => {
  it('reactivate deshabilitado por reserva se pinta deshabilitado con motivo en español', () => {
    const order = {
      state: 'cancelled',
      available_actions: [
        { code: 'reactivate', label_key: 'ORD_ACTION_REACTIVATE', enabled: false, reason: 'ORD_RESERVATION_LOCKED_001' },
      ],
    } as any;
    const [button] = buildOrderActionButtons(order);

    expect(button).toEqual(jasmine.objectContaining({ id: 'reactivate', enabled: false }));
    const reason = OrderDetailsPageComponent.prototype.actionDisabledReason.call({}, button as any);
    expect(reason).toContain('reserva de hotel');
  });

  it("la fecha de llegada @db.Date se lee igual que en la reserva con 'UTC' (sin 'UTC' se corre un día en Bogotá)", () => {
    const pipe = new DatePipe('en-US');
    const arrival = '2026-12-01T00:00:00.000Z';

    expect(pipe.transform(arrival, 'dd/MM/yy', 'UTC')).toBe('01/12/26');
    expect(pipe.transform(arrival, 'dd/MM/yy', '-0500')).toBe('30/11/26');
  });
});

/**
 * M1 (review del release #1505, viene de #1480/QUI-576) — venta POS de contado
 * a un cliente agente retenedor: se cobró el NETO y la retención salda el resto.
 * La retención se muestra como línea informativa, nunca como saldo por cobrar,
 * y no hay «Confirmar/Registrar pago» con saldo 0.
 */
describe('M1 — la retención de una venta saldada no es deuda del cliente', () => {
  const withheldOrder = (over: Record<string, unknown> = {}) =>
    ({
      id: 77,
      state: 'finished',
      grand_total: 100000,
      remaining_balance: 0,
      payment_form: '1',
      order_items: [{ id: 1, cancelled_at: null }],
      invoices: [],
      payments: [
        { id: 1, state: 'succeeded', amount: '97500.00', withheld_amount: '2500.00' },
      ],
      withholding_calculations: [
        { id: 1, withholding_type: 'retefuente', withholding_amount: '2500.00' },
      ],
      ...over,
    }) as unknown as Order;

  it('saldo 0: no hay saldo por registrar ni por cobrar (sin «Registrar pago»)', () => {
    const order = withheldOrder();
    expect(hasUnregisteredOrderBalance(order)).toBeFalse();
    // Aun si el saldo persistido no estuviera sano, el espejo local da 0.
    expect(getUnpaidBalanceForFinish({ ...order, remaining_balance: 2500 } as Order)).toBe(0);
    expect(isOrderEligibleForSplitCreation({ ...order, state: 'created' } as Order)).toBeFalse();
  });

  it('muestra la retención como línea propia, el neto recibido y saldo pendiente 0', () => {
    expect(buildOrderWithholdingSettlement(withheldOrder())).toEqual({
      lines: [{ label: 'Retención en la fuente', amount: 2500 }],
      withheld: 2500,
      received: 97500,
      pending: 0,
    });
  });

  it('retención parcial: el saldo pendiente es solo lo que falta tras neto + retención', () => {
    const order = withheldOrder({
      remaining_balance: 50000,
      payments: [{ id: 1, state: 'succeeded', amount: 47500, withheld_amount: 2500 }],
    });
    expect(hasUnregisteredOrderBalance(order)).toBeTrue();
    expect(getUnpaidBalanceForFinish(order)).toBe(50000);
    expect(buildOrderWithholdingSettlement(order)?.pending).toBe(50000);
  });

  it('venta sin retención: idéntica a hoy y sin bloque de retención', () => {
    const order = withheldOrder({
      payments: [{ id: 1, state: 'succeeded', amount: 97500 }],
      withholding_calculations: [],
      remaining_balance: 2500,
    });
    expect(buildOrderWithholdingSettlement(order)).toBeNull();
    expect(hasUnregisteredOrderBalance(order)).toBeTrue();
    expect(getUnpaidBalanceForFinish(order)).toBe(2500);
    expect(hasUnregisteredOrderBalance(withheldOrder({ payment_form: '2' }))).toBeFalse();
  });
});

/**
 * Detalle de una orden de mostrador: sin «Despachar Orden» muerto y sin pedir
 * dirección de entrega. Domicilio queda igual que antes.
 */
describe('Detalle de orden de mostrador — entrega coherente', () => {
  const dispatchOrder = {
    state: 'processing',
    available_actions: [
      { code: 'dispatch_order', label_key: 'ORD_ACTION_DISPATCH_ORDER', enabled: false },
      { code: 'confirm_delivery', label_key: 'ORD_ACTION_CONFIRM_DELIVERY', enabled: true },
    ],
  };

  it('mostrador (sin remisión posible): no pinta «Despachar Orden»', () => {
    const buttons = buildOrderActionButtons({ ...dispatchOrder, delivery_type: 'direct_delivery' } as any);
    const ids = hideDeadDispatchButton(buttons, false, false).map((b) => b.id);
    expect(ids).not.toContain('dispatch-order');
    expect(ids).toContain('finish');
  });

  it('domicilio: «Despachar Orden» se sigue pintando como hoy', () => {
    const buttons = buildOrderActionButtons({ ...dispatchOrder, delivery_type: 'home_delivery' } as any);
    expect(hideDeadDispatchButton(buttons, true, true)).toEqual(buttons);
    expect(hideDeadDispatchButton(buttons, false, true).map((b) => b.id)).toContain('dispatch-order');
  });

  it('mostrador sin dirección dice «Entrega en mostrador», sin acción de agregar', () => {
    expect(addresslessDeliveryNotice('direct_delivery')).toEqual({ label: 'Entrega en mostrador', icon: 'package' });
    expect(addresslessDeliveryNotice(undefined)?.label).toBe('Entrega en mostrador');
    expect(addresslessDeliveryNotice('pickup')?.label).toBe('Recogida en tienda');
    expect(addresslessDeliveryNotice('dine_in')?.label).toBe('Consumo en mesa');
  });

  it('domicilio sin dirección sigue pidiendo agregarla', () => {
    expect(addresslessDeliveryNotice('home_delivery')).toBeNull();
    expect(addresslessDeliveryNotice('other')).toBeNull();
  });
});
