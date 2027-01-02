import { signal } from '@angular/core';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { HttpErrorResponse } from '@angular/common/http';
import { PosComponent, resolvePosPaymentCustomerName } from './pos.component';

describe('POS paid-order customer name', () => {
  it('shows the persisted alias instead of an anonymous placeholder', () => {
    expect(resolvePosPaymentCustomerName(
      { customer_alias: 'QA H3 E2E POS mesa sin IVA', customer_name: 'Consumidor Final' },
      null,
      true,
    )).toBe('QA H3 E2E POS mesa sin IVA');
  });

  it('keeps a genuinely anonymous sale as Consumidor Final', () => {
    expect(resolvePosPaymentCustomerName({}, null, true)).toBe('Consumidor Final');
  });

  it('keeps a formal customer name', () => {
    expect(resolvePosPaymentCustomerName(
      { customer_name: 'Ana Gómez' },
      { first_name: 'Ana', last_name: 'Gómez' },
      false,
    )).toBe('Ana Gómez');
  });
});

describe('POS dispatch ticket after successful checkout callbacks', () => {
  const createCallbackHarness = () => {
    const component = Object.create(PosComponent.prototype) as any;
    const dispatchTicketPrint = {
      holdForSale: jasmine.createSpy('holdForSale'),
    };
    Object.assign(component, {
      cartState: signal({
        items: [{ product: { id: '1', name: 'Producto' }, quantity: 1, unitPrice: 100, totalPrice: 100 }],
      }),
      loading: signal(false),
      showCheckoutModal: signal(true),
      paymentFulfillment: signal(null),
      paymentTableId: signal(null),
      currentOrderId: signal(null),
      currentOrderNumber: signal(null),
      completedOrder: signal(null),
      showOrderConfirmation: signal(false),
      productRefreshCounter: signal(0),
      selectedCustomer: signal(null),
      editingOrderId: signal(22),
      editingOrder: signal({ id: 22 }),
      readyToPayOrder: signal({ id: 22 }),
      isEditMode: signal(true),
      editingOrderNumber: signal('POS-22'),
      chargeModalOpen: signal(false),
      route: { snapshot: { queryParamMap: new Map() } },
      mode: signal('create-payment'),
      initialEntrega: signal(null),
      hasUnfiredPreparedItems: signal(true),
      storeTimezone: () => 'America/Bogota',
      cartSummary: () => ({ subtotal: 100, taxAmount: 0, discountAmount: 0, total: 100 }),
      cartService: { savedDiscountRows: () => ({ promotions: { 5: 5000 }, coupon: null }) },
      toastService: { success: jasmine.createSpy('success') },
      clearCartAfterCompletedSale: jasmine.createSpy('clearCartAfterCompletedSale'),
      focusSearchSoon: jasmine.createSpy('focusSearchSoon'),
      resolveDefaultEntrega: () => 'consumo',
      restaurantIntegration: {
        clearTableSession: jasmine.createSpy('clearTableSession'),
        currentTableSession: () => null,
      },
      settingsFacade: {
        receipts: () => ({ print_dispatch_ticket_on_counter: true }),
      },
      authFacade: { getCurrentUser: () => ({ store: { name: 'Tienda POS' } }) },
      dispatchTicketPrint,
    });
    return { component, dispatchTicketPrint };
  };

  const settledOrder = () => ({
    id: 41,
    order_number: 'POS-41',
    created_at: '2026-10-10T12:00:00.000Z',
    state: 'finished',
    payment_status: 'paid',
    delivery_type: 'dine_in',
    grand_total: '119.25',
    total_paid: '119.25',
    remaining_balance: '0',
    items: [],
  });

  it('does not request a dispatch ticket when payment or shipping reports failure', () => {
    const payment = createCallbackHarness();
    const shipping = createCallbackHarness();

    payment.component.onPaymentCompleted({ success: false, order: settledOrder() });
    shipping.component.onShippingCompleted({ success: false, order: settledOrder() });

    expect(payment.dispatchTicketPrint.holdForSale).not.toHaveBeenCalled();
    expect(shipping.dispatchTicketPrint.holdForSale).not.toHaveBeenCalled();
  });

  it('passes the raw successful payment snapshot and counter context to the sale policy', () => {
    const { component, dispatchTicketPrint } = createCallbackHarness();
    const order = settledOrder();

    component.onPaymentCompleted({ success: true, order });

    expect(dispatchTicketPrint.holdForSale).toHaveBeenCalledWith(
      jasmine.objectContaining({ orderId: order.id }),
      jasmine.objectContaining({
        origin: 'sale_completed',
        order,
        counterEnabled: true,
      }),
      { pickup: false },
    );
    expect(component.completedOrder().kitchenExpected).toBeTrue();
    expect(component.completedOrder().cart_discount_rows).toEqual({ promotions: { 5: 5000 }, coupon: null });
  });

  it('la confirmación sabe si el crédito fue de una orden guardada', () => {
    for (const isSavedOrder of [true, false]) {
      const { component } = createCallbackHarness();
      component.onPaymentCompleted({ success: true, order: settledOrder(), isCreditSale: true, isSavedOrder });
      expect(component.completedOrder()).toEqual(jasmine.objectContaining({ isCreditSale: true, isSavedOrder }));
    }
  });

  it('QUI-1436: la confirmación usa los montos guardados, con propina, también tras pagar con Wompi', () => {
    const totals = { grand_total: '19900', tax_amount: '1900', tip_amount: '2000' };
    const saved = createCallbackHarness().component;
    saved.onPaymentCompleted({ success: true, order: { ...settledOrder(), ...totals, subtotal_amount: '16000' } });
    const wompi = createCallbackHarness();
    wompi.component.onPaymentCompleted({ success: true, saleTotals: { ...totals, subtotal: '16000' } });

    for (const component of [saved, wompi.component]) {
      expect(component.completedOrder()).toEqual(jasmine.objectContaining({ ...totals, subtotal: '16000' }));
    }
    expect(wompi.dispatchTicketPrint.holdForSale).not.toHaveBeenCalled();
  });

  it('una venta para recoger no avisa que va con envío', () => {
    const { component, dispatchTicketPrint } = createCallbackHarness();

    component.onShippingCompleted({ success: true, order: settledOrder(), deliveryType: 'pickup' });

    expect(component.completedOrder().isPickupSale).toBeTrue();
    expect(component.toastService.success).toHaveBeenCalledOnceWith('Pedido para recoger creado correctamente');
    expect(dispatchTicketPrint.holdForSale.calls.mostRecent().args[2]).toEqual({ pickup: true });
  });

  it('sin líneas del servidor, el tiquete lleva caja, adición, nota y peso del carrito', () => {
    const line = { product: { id: '1', name: 'Producto' }, unitPrice: 100, totalPrice: 100 };
    const cart = [
      { ...line, quantity: 2, units_per_package: 6, is_package_unit: true },
      {
        ...line,
        quantity: 1,
        variant_attributes: 'Talla: M',
        option_ids: [7],
        option_labels: ['Tocineta'],
        option_notes: [{ option_id: 7, note: 'poca' }],
        notes: 'Regalo',
      },
      { ...line, quantity: 750, sale_unit_code: 'g', stock_units_per_sale_unit: 1 },
      { ...line, quantity: 3 },
    ];
    for (const complete of ['onPaymentCompleted', 'onShippingCompleted']) {
      const { component, dispatchTicketPrint } = createCallbackHarness();
      component.cartState.set({ items: cart });
      const { items: _items, ...order } = settledOrder();

      component[complete]({ success: true, order });

      const [box, shirt, cheese, simple] =
        dispatchTicketPrint.holdForSale.calls.mostRecent().args[0].items;
      expect(box.orderedQty).toBe(2);
      expect(box.details).toEqual(['2 cajas ×6 (12 unidades)']);
      expect(shirt.details).toEqual(['Talla: M', '+ Tocineta — poca', 'Nota: Regalo']);
      expect(cheese.quantityText).toBe('750 g');
      expect(simple.details).toEqual([]);
      expect(simple.quantityText).toBeUndefined();
      // La confirmación lee las mismas líneas.
      expect(component.completedOrder().items[0].dispatch_texts.details).toEqual(box.details);
    }
  });

  it('al guardar la orden, la confirmación lleva caja, nota y peso del carrito', () => {
    const line = { product: { id: '1', name: 'Producto' }, unitPrice: 100, totalPrice: 100 };
    const { component } = createCallbackHarness();
    component.cartState.set({
      items: [
        { ...line, quantity: 2, units_per_package: 6, is_package_unit: true, notes: 'Regalo' },
        { ...line, quantity: 750, sale_unit_code: 'g', stock_units_per_sale_unit: 1 },
      ],
    });

    component.onCreateOrderConfirmed({ order: { id: 5 }, fulfillment: null, tableId: null });

    const [box, cheese] = component.completedOrder().items;
    expect(box.dispatch_texts.details).toEqual(['2 cajas ×6 (12 unidades)', 'Nota: Regalo']);
    expect(cheese.dispatch_texts.quantityText).toBe('750 g');
  });

  it('passes the raw successful shipping snapshot and rejects a successful response without an order', () => {
    const shipping = createCallbackHarness();
    const missingPaymentOrder = createCallbackHarness();
    const missingShippingOrder = createCallbackHarness();
    const order = { ...settledOrder(), delivery_type: 'home_delivery' };

    shipping.component.onShippingCompleted({ success: true, order });
    expect(shipping.component.completedOrder().kitchenExpected).toBeTrue();
    expect(shipping.component.completedOrder().isPickupSale).toBeFalse();
    expect(shipping.component.toastService.success).toHaveBeenCalledWith('Orden con envío creada correctamente');
    missingPaymentOrder.component.onPaymentCompleted({ success: true });
    missingShippingOrder.component.onShippingCompleted({ success: true });

    expect(shipping.dispatchTicketPrint.holdForSale).toHaveBeenCalledWith(
      jasmine.objectContaining({ orderId: order.id }),
      jasmine.objectContaining({
        origin: 'sale_completed',
        order: { ...order, isShippingSale: true },
        counterEnabled: true,
      }),
      { pickup: false },
    );
    expect(missingPaymentOrder.dispatchTicketPrint.holdForSale).not.toHaveBeenCalled();
    expect(missingShippingOrder.dispatchTicketPrint.holdForSale).not.toHaveBeenCalled();
  });
});

describe('el aviso del cierre de caja dice si falta o sobra', () => {
  const closed = (difference: unknown) => {
    const component = Object.create(PosComponent.prototype) as any;
    const info = jasmine.createSpy('info');
    Object.assign(component, {
      cashRegisterService: { activeSession: signal({}) },
      showSessionCloseModal: signal(true),
      closedSessionIdForSummary: signal(null),
      showAISummaryModal: signal(false),
      focusSearchSoon: () => undefined,
      toastService: { info },
      currencyService: {
        format: (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('de-DE')}`,
      },
    });
    component.onSessionClosed({ id: 1, difference });
    return info.calls.mostRecent().args[0];
  };

  it('en pesos con puntos', () => {
    expect(closed('-5000.00')).toBe('Caja cerrada. Diferencia: -$5.000 (falta)');
    expect(closed('5000.00')).toBe('Caja cerrada. Diferencia: +$5.000 (sobra)');
    expect(closed('0')).toBe('Caja cerrada. Diferencia: $0');
  });
});

describe('QUI-1358 — el resumen sabe si la venta lleva platos a cocina', () => {
  const harness = (prepared: boolean) => {
    const component = Object.create(PosComponent.prototype) as any;
    Object.assign(component, {
      cartState: signal({ items: [] }),
      cartService: { savedDiscountRows: () => ({ promotions: { 5: 5000 }, coupon: null }) },
      hasUnfiredPreparedItems: signal(prepared),
      mode: signal(null),
      currentOrderId: signal(null),
      currentOrderNumber: signal(null),
      selectedCustomer: signal(null),
      completedOrder: signal(null),
      showOrderConfirmation: signal(false),
      paymentTableId: signal(null),
      restaurantIntegration: { clearTableSession: () => undefined },
    });
    return component;
  };

  for (const firedToKitchen of [true, false]) {
    it(`guardar la orden: enviado a cocina = ${firedToKitchen}`, () => {
      const component = harness(true);
      component.onCreateOrderConfirmed({ order: { id: 5 }, fulfillment: null, tableId: null, firedToKitchen });
      expect(component.completedOrder().kitchenExpected).toBe(firedToKitchen);
    });
  }
});

describe('POS Guardar al modificar un borrador', () => {
  const editor = () => {
    // These entrypoints only read component signals and invoke the existing
    // editor seam. A lightweight instance keeps this regression independent
    // of unrelated POS template/services.
    const component = Object.create(PosComponent.prototype) as PosComponent;
    Object.assign(component, {
      cartState: signal({ items: [{ product: { id: '1' }, quantity: 1 }] }),
      isEditMode: signal(true),
      loading: signal(false),
      cartService: { loading: signal(false), applyingTier: signal(false), couponChecking: signal(false) },
      showCartModal: signal(true),
      showCheckoutModal: signal(false),
      mode: signal<'create-draft' | 'edit' | 'create-payment'>('edit'),
      toastService: { warning: jasmine.createSpy('warning') },
    });
    return component;
  };

  it('Guardar actualiza la orden existente sin abrir el wizard de creación', () => {
    const component = editor();
    const update = spyOn<any>(component, 'updateExistingOrder').and.stub();

    component.onSaveDraft();

    expect(update).toHaveBeenCalledTimes(1);
    expect(component.showCheckoutModal()).toBeFalse();
    expect(component.mode()).toBe('edit');
    expect(component.showCartModal()).toBeFalse();
  });

  it('Crear/Guardar del carrito usa la misma actualización al editar', () => {
    const component = editor();
    const update = spyOn<any>(component, 'updateExistingOrder').and.stub();

    component.onOpenCreateModal();

    expect(update).toHaveBeenCalledTimes(1);
    expect(component.showCheckoutModal()).toBeFalse();
  });

  it('no duplica la escritura si la orden todavía se está guardando', () => {
    const component = editor();
    component.loading.set(true);
    const update = spyOn<any>(component, 'updateExistingOrder').and.stub();

    component.onSaveDraft();

    expect(update).not.toHaveBeenCalled();
  });

  it('no guarda si un precio todavía viaja, aunque la copia de la pantalla diga que no', () => {
    const component = editor();
    (component as any).cartService.loading.set(true);
    const update = spyOn<any>(component, 'updateExistingOrder').and.stub();

    component.onSaveDraft();

    expect(component.loading()).toBeFalse();
    expect(update).not.toHaveBeenCalled();
  });

  it('preserva alias y envío existentes sin forzar cliente ni re-cotizar', () => {
    const component = editor();
    Object.assign(component, {
      editingOrder: signal({ customer_id: null, customer_alias: 'Casa azul' }),
      cartBookingsFromChild: null,
    });
    const state = {
      items: [{ product: { id: '1', name: 'Producto', sku: 'SKU-1' },
        quantity: 1, unitPrice: 1000, finalPrice: 1000, taxAmount: 0 }],
      customer: null,
      appliedDiscounts: [],
      shippingContext: { deliveryType: 'home_delivery', shippingCost: 15000 },
    } as any;

    const payload = (component as any).buildEditorRequest(state);

    expect(payload.customer_id).toBeNull();
    expect(payload.customer_alias).toBe('Casa azul');
    expect(payload.shipping_cost).toBeUndefined();
    expect(payload.delivery_type).toBeUndefined();
    expect('weight' in payload.items[0]).toBeFalse();
  });

  it('«Actualizar» manda la cita guardada solo con su id; la reagendada va completa (QUI-1501)', () => {
    const component = editor();
    const moved = { booking_id: 32, provider_id: 5, date: '2030-01-09', start_time: '09:00', end_time: '10:00' };
    Object.assign(component, {
      editingOrder: signal({ customer_id: 1 }),
      cartBookingsFromChild: signal(new Map([['b', moved]])),
    });
    const line = (id: string, booking?: any) => ({ id, product: { id: '7', name: 'Corte' }, quantity: 1,
      unitPrice: 20000, finalPrice: 20000, taxAmount: 0, booking });
    const payload = (component as any).buildEditorRequest({
      items: [line('a', { booking_id: 31, date: '2030-01-07', start_time: '09:00', end_time: '10:00' }), line('b', moved), line('c')],
      customer: null, appliedDiscounts: [],
    });
    expect(payload.items[0].booking).toEqual({ booking_id: 31 });
    expect(payload.items[1].booking).toEqual(jasmine.objectContaining(moved));
    expect('booking' in payload.items[2]).toBeFalse();
  });

  it('guarda el peso de un producto de balanza (QUI-1435)', () => {
    const component = editor();
    Object.assign(component, { editingOrder: signal({ customer_id: 1 }), cartBookingsFromChild: null });
    const payload = (component as any).buildEditorRequest({
      items: [{ product: { id: '1', name: 'Queso' }, quantity: 1, unitPrice: 20000, finalPrice: 20000,
        taxAmount: 0, is_weight_product: true, weight: 0.5, weight_unit: 'kg' }],
      customer: null, appliedDiscounts: [],
    });
    expect(payload.items[0]).toEqual(jasmine.objectContaining({
      quantity: 1, weight: 0.5, weight_unit: 'kg', total_price: 10000,
    }));
  });
});

/** Como cajero, quiero que «Cobrar» espere el precio de la caja que acabo de leer. */
describe('POS con tarjetas — el precio de la caja recién leída', () => {
  const card = () => {
    const component = Object.create(PosComponent.prototype) as any;
    const cartService = {
      loading: signal(false),
      applyingTier: signal(true),
      rejected: 0,
      couponChecking: signal(false),
      couponBlocksCharge: () => cartService.couponChecking(),
      getCurrentState: () => ({ linkedOrderId: null }),
      rejectedSaveCount: () => cartService.rejected,
    };
    Object.assign(component, {
      cartService,
      cartState: signal({ items: [{ product: { id: '1' }, quantity: 1 }] }),
      selectedCustomer: signal({ id: 1 }),
      hasFinancialSplit: signal(false),
      isEditMode: signal(false),
      replacedSaleUnread: signal(false),
      loading: signal(false),
      mode: signal(null),
      initialEntrega: signal(null),
      showCartModal: signal(true),
      showCheckoutModal: signal(false),
      showLayawayConfigModal: signal(false),
      resolveDefaultEntrega: () => 'consumo',
      destroyRef: { destroyed: false, onDestroy: () => () => undefined },
      toastService: { warning: jasmine.createSpy('warning') },
    });
    Object.defineProperty(component, 'isEmpty', { get: () => false });
    return { component, cartService };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 160));

  for (const action of ['onCheckout', 'onCheckoutFromModal', 'onSaveDraft']) {
    it(`${action} abre el cobro solo cuando llegó el precio, y una sola vez`, async () => {
      const { component, cartService } = card();
      const opened = spyOn(component.showCheckoutModal, 'set').and.callThrough();
      component[action]();
      component[action]();
      await wait();
      expect(opened).not.toHaveBeenCalled();
      cartService.applyingTier.set(false);
      await wait();
      expect(opened).toHaveBeenCalledOnceWith(true);
    });
  }

  it('«Separado» también espera', async () => {
    const { component, cartService } = card();
    component.onLayaway();
    expect(component.showLayawayConfigModal()).toBeFalse();
    cartService.applyingTier.set(false);
    await wait();
    expect(component.showLayawayConfigModal()).toBeTrue();
  });

  it('si la caja se rechazó mientras esperaba, el cajero revisa antes de cobrar', async () => {
    const { component, cartService } = card();
    component.onCheckout();
    cartService.rejected += 1;
    cartService.applyingTier.set(false);
    await wait();
    expect(component.showCheckoutModal()).toBeFalse();
    // El siguiente toque cobra normal.
    component.onCheckout();
    expect(component.showCheckoutModal()).toBeTrue();
  });

  it('V12: mientras se recalcula el cupón el cobro espera, y abre con el descuento nuevo', async () => {
    const { component, cartService } = card();
    cartService.applyingTier.set(false);
    cartService.couponChecking.set(true);
    component.onCheckout();
    await wait();
    expect(component.showCheckoutModal()).toBeFalse();
    cartService.couponChecking.set(false);
    await wait();
    expect(component.showCheckoutModal()).toBeTrue();
  });

  it('QUI-1435: al editar tampoco abre con el descuento viejo', () => {
    const { component, cartService } = card();
    cartService.applyingTier.set(false);
    cartService.couponBlocksCharge = () => true;
    component.isEditMode.set(true);
    component.onCheckout();
    component.onCharge();
    expect(component.showCheckoutModal()).toBeFalse();
  });

  it('sin precios en camino el cobro abre de inmediato', () => {
    const { component, cartService } = card();
    cartService.applyingTier.set(false);
    component.onCheckout();
    expect(component.showCheckoutModal()).toBeTrue();
  });
});

describe('POS cotizar: ubicación del cliente', () => {
  const quoting = (preferredId: number | null) => {
    const component = Object.create(PosComponent.prototype) as PosComponent;
    const locations = [
      { id: 10, label: 'Sede Norte', is_primary: true },
      { id: 11, label: 'Sede Sur', is_primary: false },
    ];
    Object.assign(component, {
      selectedCustomer: signal({ id: 1, preferred_address_id: preferredId }),
      cartState: signal({ items: [{ product: { id: '1' }, quantity: 1 }] }),
      editingQuotationId: signal(null),
      loading: signal(false),
      cartService: { loading: signal(false), applyingTier: signal(false), couponChecking: signal(false) },
      showQuoteLocationModal: signal(false),
      quoteLocations: signal([]),
      quoteLocationId: signal(null),
      customerLocations: { listByCustomer: () => of(locations) },
      destroyRef: { onDestroy: () => () => {} },
      toastService: { warning: jasmine.createSpy('warning') },
    });
    Object.defineProperty(component, 'isEmpty', { get: () => false });
    return component;
  };

  it('preselecciona la sede elegida en el buscador', () => {
    const component = quoting(11);
    component.onQuote();
    expect(component.showQuoteLocationModal()).toBeTrue();
    expect(component.quoteLocationId()).toBe(11);
  });

  it('sin sede elegida conserva la primera (principal)', () => {
    const component = quoting(null);
    component.onQuote();
    expect(component.quoteLocationId()).toBe(10);
  });
});

describe('POS editar cotización', () => {
  it('lleva el precio recién escrito, no el de la copia de la pantalla', () => {
    const component = Object.create(PosComponent.prototype) as any;
    const line = (unitPrice: number) => ({
      items: [{ product: { id: '1', name: 'Arroz' }, quantity: 1, unitPrice, totalPrice: unitPrice, taxAmount: 0 }],
    });
    const updateQuotation = jasmine.createSpy('updateQuotation').and.returnValue(of({}));
    Object.assign(component, {
      selectedCustomer: signal({ id: 1 }),
      cartState: signal(line(11900)),
      cartService: {
        getCurrentState: () => line(7000),
        loading: signal(false),
        applyingTier: signal(false),
        couponChecking: signal(false),
      },
      quotationsService: { updateQuotation },
      editingQuotationId: signal('5'),
      loading: signal(false),
      isQuotationMode: () => false,
      emptyCartKeepingOrder: () => undefined,
      destroyRef: { onDestroy: () => () => undefined },
      toastService: { success: () => undefined },
    });

    component.onQuote();

    expect(updateQuotation.calls.mostRecent().args[1].items[0].unit_price).toBe(7000);
  });
});

/**
 * Aplicar la tarifa del cliente desde la orden (botón junto al cliente):
 * relee la tarifa y reutiliza el flujo del aviso con todas las líneas
 * elegibles pendientes.
 */
describe('POS apply customer tier from the order', () => {
  const tierLine = (id: string, appliedTierId: number | null = null) => ({
    id,
    quantity: 1,
    itemType: 'product',
    applied_price_tier_id: appliedTierId,
    product: {
      id: 1,
      name: `Producto ${id}`,
      enabled_price_tier_ids: [7, 8],
      has_multiple_price_tiers: true,
    },
  });

  const harness = (opts: { tier: { id: number; name: string } | null; activeIds?: number[] }) => {
    const component = Object.create(PosComponent.prototype) as any;
    const toastService = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
    };
    const cartService = {
      getCurrentState: () => ({ items: [tierLine('a'), tierLine('b', 7), tierLine('c', 8)] }),
      applyTierToCartItems: jasmine.createSpy('applyTierToCartItems').and.returnValue(of({})),
    };
    Object.assign(component, {
      lastTierCustomerId: 5,
      applyingCustomerTier: false,
      customerTier: signal({ id: 7, name: 'Mayorista' }),
      customerTierPromptState: signal(null),
      customerService: {
        getCustomerPriceTier: jasmine.createSpy('getCustomerPriceTier').and.returnValue(of(opts.tier)),
      },
      priceTierCache: {
        getActiveTiers: () =>
          of((opts.activeIds ?? [7]).map((id) => ({ id, name: `T${id}` }))),
      },
      cartService,
      toastService,
      authFacade: { userPermissions: () => ['store:products:apply_pricing_tier'], userRoles: () => [] },
      destroyRef: { onDestroy: () => () => undefined },
    });
    return { component, toastService, cartService };
  };

  it('aplica a todas las líneas elegibles sin la tarifa y muestra el toast de siempre', () => {
    const { component, toastService, cartService } = harness({ tier: { id: 7, name: 'Mayorista' } });
    component.onApplyCustomerTier();
    expect(component.customerService.getCustomerPriceTier).toHaveBeenCalledWith(5);
    expect(cartService.applyTierToCartItems).toHaveBeenCalledWith(
      ['a', 'c'],
      jasmine.objectContaining({ id: 7 }),
      jasmine.any(Array),
    );
    expect(toastService.success).toHaveBeenCalledWith('Tarifa "Mayorista" aplicada a 2 producto(s)');
    expect(component.customerTierPromptState()).toBeNull();
  });

  it('QUI-1224 T37.2: un precio escrito mientras se confirma la tarifa se compara con el de antes', () => {
    const { component, cartService } = harness({ tier: { id: 7, name: 'Mayorista' } });
    const before = [tierLine('a')];
    const state = signal<any>({ items: before });
    cartService.getCurrentState = state;
    const tiers = new Subject<any>();
    component.priceTierCache.getActiveTiers = () => tiers;
    component.onApplyCustomerTier();
    state.set({ items: [{ ...before[0], finalPrice: 1, isPriceOverridden: true }] });
    tiers.next([{ id: 7, name: 'Mayorista' }]);
    expect(cartService.applyTierToCartItems.calls.mostRecent().args[2]).toBe(before);
  });

  it('si la tarifa del cliente cambió, usa la nueva y avisa si ya no está activa', () => {
    const { component, toastService, cartService } = harness({
      tier: { id: 8, name: 'Distribuidor' },
      activeIds: [7],
    });
    component.onApplyCustomerTier();
    expect(component.customerTier()).toEqual({ id: 8, name: 'Distribuidor' });
    expect(cartService.applyTierToCartItems).not.toHaveBeenCalled();
    expect(toastService.error).toHaveBeenCalledWith('La tarifa Distribuidor ya no está activa');
  });

  it('si el cliente ya no tiene tarifa, avisa y no toca el carrito', () => {
    const { component, toastService, cartService } = harness({ tier: null });
    component.onApplyCustomerTier();
    expect(toastService.error).toHaveBeenCalledWith('El cliente ya no tiene una tarifa asignada');
    expect(cartService.applyTierToCartItems).not.toHaveBeenCalled();
  });
});

describe('POS agenda un servicio desde la grilla (QUI-1089)', () => {
  const destroyRef = { onDestroy: () => () => undefined };
  const stationBooking = { booking_id: 41, date: '2026-12-02', start_time: '09:00', end_time: '09:30' };
  const newSchedule = { station_id: 3, date: '2026-12-02', start_time: '09:00', end_time: '09:30' };
  const line = (id: string, productId: number, booking: any) => ({
    id,
    product: { id: String(productId), name: `Producto ${productId}` },
    quantity: 1,
    booking,
  });
  const harness = (scheduleResult: any, blocker: string | null = null) => {
    const component = Object.create(PosComponent.prototype) as any;
    const cartService = {
      stationBookingOrderBlocker: jasmine.createSpy('stationBookingOrderBlocker').and.returnValue(blocker),
      scheduleServiceLine: jasmine.createSpy('scheduleServiceLine').and.returnValue(scheduleResult),
      addPendingBooking: jasmine.createSpy('addPendingBooking').and.returnValue(of(null)),
    };
    Object.assign(component, {
      cartBookingsFromChild: signal(new Map()),
      cartService,
      selectedCustomer: signal({ id: 99 }),
      pendingBookingProduct: signal({ id: 968, name: 'Cambio de aceite', requires_station: true }),
      pendingBookingVariant: signal(null),
      showReservationModal: signal(true),
      stationPersistBusy: signal(false),
      focusSearchSoon: () => undefined,
      toastService: { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') },
      destroyRef,
    });
    return { component, cartService };
  };

  it('guarda la agenda en el carrito y cierra el agendador', () => {
    const state = { items: [line('new', 968, newSchedule)] };
    const { component, cartService } = harness(of({ state, bookingId: 0 }));
    component.onPosServiceScheduled({ ...newSchedule });
    const args = cartService.scheduleServiceLine.calls.mostRecent().args[0];
    expect(args.block).toEqual(jasmine.objectContaining({ product_id: 968, station_id: 3, customer_id: 99 }));
    expect(args.line.booking).toBeUndefined();
    expect(component.showReservationModal()).toBeFalse();
    expect(component.stationPersistBusy()).toBeFalse();
    expect([...component.cartBookingsFromChild().keys()]).toEqual(['new']);
    expect(component.toastService.error).not.toHaveBeenCalled();
  });

  it('si el servidor rechaza, muestra el mensaje y deja el agendador abierto', () => {
    const { component } = harness(
      throwError(() => ({ status: 409, error: { error_code: 'STATION_008', message: 'Ese horario se cruza con otra asignación.' } })),
    );
    component.onPosServiceScheduled({ ...newSchedule });
    expect(component.toastService.error).toHaveBeenCalledTimes(1);
    expect(component.showReservationModal()).toBeTrue();
    expect(component.stationPersistBusy()).toBeFalse();
    expect(component.cartBookingsFromChild().size).toBe(0);
  });

  it('el bloqueo de estación con adiciones se mantiene y no llama al carrito', () => {
    const { component, cartService } = harness(of(null), 'No admite adiciones');
    component.onPosServiceScheduled({ ...newSchedule });
    expect(component.toastService.error).toHaveBeenCalledWith('No admite adiciones');
    expect(cartService.scheduleServiceLine).not.toHaveBeenCalled();
  });

  it('reagendar una reserva guardada no pasa por el bloqueo de estación', () => {
    const state = { items: [line('x', 968, stationBooking)] };
    const { component, cartService } = harness(of({ state, bookingId: 41 }), 'No admite adiciones');
    component.onPosServiceScheduled({ ...stationBooking });
    expect(cartService.stationBookingOrderBlocker).not.toHaveBeenCalled();
    expect(cartService.scheduleServiceLine).toHaveBeenCalledTimes(1);
  });

  // P3-4
  it('la línea agregada a la orden en curso se identifica por su booking_id', () => {
    const component = Object.create(PosComponent.prototype) as any;
    Object.assign(component, {
      cartBookingsFromChild: signal(new Map()),
      cartService: { addPendingBooking: jasmine.createSpy('addPendingBooking').and.returnValue(of(null)) },
      selectedCustomer: signal(null),
      pendingBookingProduct: signal(null),
      pendingBookingVariant: signal(null),
      toastService: { success: jasmine.createSpy('success') },
      destroyRef,
    });
    const state = {
      items: [line('new', 968, { ...stationBooking, booking_id: 42 }), line('other', 1, undefined)],
    };
    component.afterScheduledServiceAdded(
      { id: 968, name: 'Cambio de aceite' },
      null,
      { ...stationBooking, booking_id: 42, station_id: 3 },
      state,
    );
    expect([...component.cartBookingsFromChild().keys()]).toEqual(['new']);
  });
});

describe('POS escáner con código repetido (QUI-1118)', () => {
  const destroyRef = { onDestroy: () => () => undefined };
  const harness = (result: any) => {
    const component = Object.create(PosComponent.prototype) as any;
    const child = {
      blockedWithoutRegister: () => false,
      onAddToCart: jasmine.createSpy('onAddToCart').and.resolveTo(),
      onVariantSelected: jasmine.createSpy('onVariantSelected').and.resolveTo(),
    };
    const visible = { showScannedProduct: jasmine.createSpy('showScannedProduct') };
    const productService = {
      lookupProductByBarcode: jasmine.createSpy('lookupProductByBarcode').and.returnValue(of(result)),
    };
    const cartService = {
      addToCart: jasmine.createSpy('addToCart'),
      addItem: jasmine.createSpy('addItem'),
    };
    Object.assign(component, {
      barcodeService: { enabled: () => true },
      productSelectionList: () => [child],
      visibleProductSelection: () => visible,
      productService,
      cartService,
      tryVariableBarcodeFallback: jasmine.createSpy('tryVariableBarcodeFallback'),
      toastService: { error: jasmine.createSpy('error'), success: jasmine.createSpy('success') },
      destroyRef,
    });
    return { component, child, visible, cartService };
  };

  it('muestra el error con los productos en conflicto y no toca el carrito', () => {
    const { component, child, visible, cartService } = harness({
      status: 'duplicated',
      matches: ['Gaseosa (GAS-1)', 'Camiseta / Negro (CAM-N)'],
    });

    component.handleBarcodeScan('7700000000001');

    expect(component.toastService.error).toHaveBeenCalledOnceWith(
      'El código 7700000000001 está repetido en: Gaseosa (GAS-1), Camiseta / Negro (CAM-N). ' +
        'Búscalo por nombre para agregar el correcto y corrige el código en Productos.',
    );
    expect(child.onAddToCart).not.toHaveBeenCalled();
    expect(child.onVariantSelected).not.toHaveBeenCalled();
    expect(visible.showScannedProduct).not.toHaveBeenCalled();
    expect(cartService.addToCart).not.toHaveBeenCalled();
    expect(cartService.addItem).not.toHaveBeenCalled();
    expect(component.tryVariableBarcodeFallback).not.toHaveBeenCalled();
  });

  it('un código único de producto simple se sigue agregando', () => {
    const product = { id: 5, name: 'Gaseosa', product_variants: [] };
    const { component, child } = harness({ status: 'found', product });

    component.handleBarcodeScan('7700000000002');

    expect(component.toastService.error).not.toHaveBeenCalled();
    expect(child.onAddToCart).toHaveBeenCalledTimes(1);
  });

  it('QUI-1224: la variante leída no toca la elección pendiente del selector', () => {
    const variant = { id: 9, barcode: '7700000000003' };
    const product = { id: 6, name: 'Camisa', product_variants: [variant] };
    const { component, child } = harness({ status: 'found', product });
    component.handleBarcodeScan('7700000000003');
    expect(child.onVariantSelected).toHaveBeenCalledOnceWith(variant, product);
  });

  it('QUI-1224: con el lector apagado, el código escrito en la tabla entra; si no existe queda la búsqueda', async () => {
    const product = { id: 5, name: 'Gaseosa', product_variants: [] };
    for (const result of [{ status: 'found', product }, { status: 'not_found' }]) {
      const { component, child, visible } = harness(result);
      const search = { codeSettled: jasmine.createSpy('codeSettled'), holdsCode: () => false };
      Object.assign(component, { barcodeService: { enabled: () => false }, documentSearch: () => search });
      component.handleBarcodeScan('7700000000002');
      expect(child.onAddToCart).not.toHaveBeenCalled();
      component.onDocumentCodeEntered('7700000000002');
      await Promise.resolve();
      await Promise.resolve();
      expect(child.onAddToCart).toHaveBeenCalledTimes(result.status === 'found' ? 1 : 0);
      expect(component.tryVariableBarcodeFallback).not.toHaveBeenCalled();
      // Otra lectura ya está entrando en la barra: no se le escribe encima.
      expect(visible.showScannedProduct).not.toHaveBeenCalled();
      expect(search.codeSettled).toHaveBeenCalledTimes(1);
    }
  });
});

/** QUI-1498: un doble toque no crea dos planes ni recibe dos veces el abono inicial. */
describe('POS — crear el plan separé', () => {
  const CONFIG = {
    down_payment_amount: 50000,
    down_payment_method_id: 4,
    installments: [{ amount: 150000, due_date: '2027-01-15' }],
  };
  const build = (create: jasmine.Spy) => {
    const component = Object.create(PosComponent.prototype) as any;
    return Object.assign(component, {
      loading: signal(false),
      showLayawayConfigModal: signal(true),
      cartState: signal({ items: [{ product: { id: '7', name: 'Bicicleta' }, quantity: 1, unitPrice: 200000 }] }),
      selectedCustomer: signal({ id: 3 }),
      destroyRef: { destroyed: false, onDestroy: () => () => undefined },
      toastService: { error: () => undefined, success: () => undefined },
      layawayService: { create },
      router: { navigate: jasmine.createSpy('navigate') },
    });
  };

  it('reintentar tras una falla de red lleva la misma clave; si ya se guardó distinto, cierra y muestra los separados', () => {
    const answers = [
      new HttpErrorResponse({ status: 0 }),
      new HttpErrorResponse({ status: 409, error: { error_code: 'LAY_REQUEST_CHANGED_001' } }),
      new HttpErrorResponse({ status: 0 }),
    ];
    const create = jasmine
      .createSpy('create')
      .and.callFake(() => throwError(() => answers.shift()));
    const component = build(create);
    const navigate = component.router.navigate;

    component.onLayawayConfigSave(CONFIG);
    expect(component.showLayawayConfigModal()).toBeTrue();
    expect(navigate).not.toHaveBeenCalled();
    component.onLayawayConfigSave(CONFIG);
    expect(component.showLayawayConfigModal()).toBeFalse();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/orders/layaway']);
    component.onLayawayConfigSave(CONFIG);

    const [first, second, third] = create.calls.allArgs().map(([, key]) => key);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it('envía el medio del abono inicial y crea un solo plan aunque se toque dos veces', () => {
    const create = jasmine.createSpy('create').and.returnValue(NEVER);
    const component = build(create);

    component.onLayawayConfigSave(CONFIG);
    component.onLayawayConfigSave(CONFIG);

    expect(create).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ down_payment_amount: 50000, down_payment_method_id: 4 }),
      jasmine.any(String),
    );
  });
});
