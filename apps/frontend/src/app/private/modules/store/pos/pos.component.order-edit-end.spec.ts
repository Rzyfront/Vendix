import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { PosComponent } from './pos.component';

/**
 * Como cajero, quiero que después de cobrar (o soltar) una orden que abrí con
 * «Modificar», la venta siguiente sea una venta nueva con botón «Cobrar».
 *
 * Pasos en pantalla: guarda una venta, ábrela con «Modificar», «Actualizar»,
 * «Cobrar», «Nueva compra», agrega un producto: dice «Cobrar $…» y crea otra orden.
 */
describe('POS: al terminar con una orden guardada, la venta siguiente es nueva', () => {
  const orderA = { id: 22, order_number: 'POS-22', state: 'created' };
  const orderB = { id: 33, order_number: 'POS-33', state: 'created' };
  const line = { id: 'l1', product: { id: '1', name: 'Café' }, quantity: 1, unitPrice: 100, totalPrice: 100 };
  const emptyCart = { items: [], customer: null, linkedOrderId: null };
  const cartOf = (order: { id: number }) => ({ items: [line], customer: { id: 7 }, linkedOrderId: order.id });

  const editing = (session: unknown = null) => {
    const component = Object.create(PosComponent.prototype) as any;
    const cart = signal<any>(cartOf(orderA));
    const tableSession = signal<any>(session);
    const cancelOrder = jasmine.createSpy('cancelOrder');
    const savedTotalDiffers$ = new Subject<any>();
    const saleTotalChanged$ = new Subject<any>();
    const showServerTotals = jasmine.createSpy('showServerTotals');
    const syncWithSavedOrder = jasmine.createSpy('sync').and.returnValue(false);
    let params: Record<string, string> = { editOrder: '22' };
    const navigate = jasmine.createSpy('navigate').and.callFake(() => {
      params = {};
      return Promise.resolve(true);
    });
    Object.assign(component, {
      cartService: {
        cartState: cart,
        getCurrentState: cart,
        savedDiscountRows: () => ({ promotions: {}, coupon: null }),
        loading: signal(false),
        applyingTier: signal(false),
        couponChecking: signal(false),
        couponBlocksCharge: () => false,
        restoreEditAfterUpdate: () => false,
        loadFromOrder: (order: { id: number }) => {
          cart.set(cartOf(order));
          return of(cart());
        },
        clearCart: () => {
          if (cart().linkedOrderId != null) cancelOrder(cart().linkedOrderId);
          cart.set(emptyCart);
          return of(cart());
        },
        clearCartAfterCompletedSale: () => {
          cart.set(emptyCart);
          return of(cart());
        },
        addToCart: () => of(cart()),
        syncWithSavedOrder,
        showServerTotals,
      },
      paymentService: {
        savedTotalDiffers$,
        saleTotalChanged$,
        whenOrderSaved: (_cart: unknown, _id: unknown, pay: () => unknown) => pay(),
      },
      cartState: cart,
      cartSummary: () => ({ subtotal: 100, taxAmount: 0, discountAmount: 0, total: 100 }),
      isEditMode: signal(true),
      editingOrderId: signal<string | null>('22'),
      editingOrderNumber: signal<string | null>('POS-22'),
      editingOrder: signal<any>(orderA),
      readyToPayOrder: signal<any>(orderA),
      mode: signal('edit'),
      chargeModalOpen: signal(false),
      isCharging: signal(false),
      saleTicket: { afterCharge: jasmine.createSpy('afterCharge') },
      loading: signal(false),
      showCheckoutModal: signal(true),
      showCartModal: signal(false),
      showOrderConfirmation: signal(false),
      completedOrder: signal<any>(null),
      currentOrderId: signal<any>(null),
      currentOrderNumber: signal<any>(null),
      paymentFulfillment: signal<any>(null),
      paymentTableId: signal<any>(null),
      productRefreshCounter: signal(0),
      selectedCustomer: signal<any>({ id: 7, first_name: 'Ana', last_name: 'Ruiz' }),
      initialEntrega: signal('llevar'),
      hasUnfiredPreparedItems: signal(false),
      hasFinancialSplit: () => false,
      replacedSaleUnread: () => false,
      resolveDefaultEntrega: () => 'llevar',
      entregaChoiceForEditingOrder: () => 'enviar',
      focusSearchSoon: () => undefined,
      fetchPaymentMethodsCatalog: () => undefined,
      printDispatchTicketIfNeededForOrder: () => Promise.resolve(),
      restaurantIntegration: {
        currentTableSession: tableSession,
        clearTableSession: () => tableSession.set(null),
      },
      toastService: jasmine.createSpyObj('toast', ['success', 'error', 'warning', 'info']),
      ordersService: {
        getOrderById: jasmine.createSpy('getOrderById').and.returnValue(of(orderB)),
        extractApiError: () => ({ message: 'x' }),
      },
      router: { navigate },
      route: {
        snapshot: {
          get queryParamMap() {
            return convertToParamMap(params);
          },
        },
      },
      destroyRef: { onDestroy: () => () => undefined },
    });
    Object.defineProperty(component, 'isEmpty', { get: () => cart().items.length === 0 });
    component.editingOrderIdAsNumber = () =>
      component.editingOrderId() == null ? null : Number(component.editingOrderId());
    TestBed.runInInjectionContext(() => {
      component.setupOrderEditEnd();
      component.setupSavedOrderGuard();
    });
    TestBed.tick();
    return { component, cart, cancelOrder, navigate, tableSession, savedTotalDiffers$, syncWithSavedOrder, saleTotalChanged$, showServerTotals };
  };

  /** Agrega un producto y pulsa el botón grande: abre un cobro nuevo, no una edición. */
  const expectNewSale = ({ component, cart, tableSession }: ReturnType<typeof editing>) => {
    TestBed.tick();
    expect(component.isEditMode()).toBeFalse();
    expect(component.editingOrderId()).toBeNull();
    expect(component.editingOrderNumber()).toBeNull();
    expect(component.editingOrder()).toBeNull();
    expect(component.readyToPayOrder()).toBeNull();
    expect(component.route.snapshot.queryParamMap.has('editOrder')).toBeFalse();
    expect(tableSession()).toBeNull();
    expect(cart().linkedOrderId).toBeNull();

    cart.set({ ...emptyCart, items: [line] });
    TestBed.tick();
    component.onCheckout();
    expect(component.mode()).toBe('create-payment');
    expect(component.initialEntrega()).toBe('llevar');
  };

  const paid = { success: true, order: { ...orderA, state: 'finished' } };

  it('sigue en edición mientras el carrito sea de esa orden', () => {
    const pos = editing();
    pos.cart.update((state) => ({ ...state, items: [line, { ...line, id: 'l2' }] }));
    TestBed.tick();
    pos.component.onCheckout();
    expect(pos.component.isEditMode()).toBeTrue();
    expect(pos.component.mode()).toBe('edit');
    expect(pos.navigate).not.toHaveBeenCalled();
  });

  it('cobrar y cerrar la confirmación', () => {
    const pos = editing();
    pos.component.onPaymentCompleted(paid);
    // La confirmación imprime este cobro: pedirlo aquí saldría doble.
    expect(pos.component.saleTicket.afterCharge).not.toHaveBeenCalled();
    expect(pos.component.isEditMode()).toBeFalse();
    expect(pos.navigate.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ queryParams: { editOrder: null }, replaceUrl: true }),
    );
    pos.component.onOrderConfirmationClosed();
    expect(pos.component.selectedCustomer()).toBeNull();
    expectNewSale(pos);
    expect(pos.cancelOrder).not.toHaveBeenCalled();
  });

  it('cobrar y «Nueva compra»', () => {
    const pos = editing();
    pos.component.onPaymentCompleted(paid);
    pos.component.onStartNewSale();
    expectNewSale(pos);
    expect(pos.cancelOrder).not.toHaveBeenCalled();
  });

  it('cobrar con envío', () => {
    const pos = editing();
    pos.component.onShippingCompleted(paid);
    expect(pos.component.isEditMode()).toBeFalse();
    expectNewSale(pos);
  });

  it('cobrar la orden de una mesa suelta también la mesa', () => {
    const pos = editing({ id: 5, table_id: 9, order_id: 22 });
    pos.component.onShippingCompleted(paid);
    expectNewSale(pos);
  });

  it('«Nueva compra» nunca cancela una orden que siga en el carrito', () => {
    const pos = editing();
    pos.component.onStartNewSale();
    expectNewSale(pos);
    expect(pos.cancelOrder).not.toHaveBeenCalled();
  });

  it('vaciar el carrito desde cualquier botón', () => {
    const pos = editing();
    // Escritorio y tabla vacían directo en el servicio, sin pasar por el POS.
    pos.component.cartService.clearCart();
    expectNewSale(pos);
  });

  it('cancelar el cobro no termina la edición', () => {
    const pos = editing();
    pos.component.onCheckoutModalClosed();
    TestBed.tick();
    expect(pos.component.isEditMode()).toBeTrue();
    expect(pos.component.editingOrderId()).toBe('22');
  });

  it('abrir otra orden guardada no arrastra la anterior', () => {
    const pos = editing({ id: 5, table_id: 9, order_id: 22 });
    const answer = new Subject<any>();
    pos.component.ordersService.getOrderById.and.returnValue(answer);
    pos.component.loadOrderForEditing('33');
    TestBed.tick();
    expect(pos.component.editingOrderId()).toBeNull();
    expect(pos.component.readyToPayOrder()).toBeNull();
    // El cobro vuelve a pedir «Actualizar» en la orden nueva.
    expect(pos.component.mode()).toBe('create-draft');

    answer.next(orderB);
    TestBed.tick();
    expect(pos.component.isEditMode()).toBeTrue();
    expect(pos.component.editingOrderId()).toBe('33');
    expect(pos.component.editingOrderNumber()).toBe('POS-33');
    expect(pos.component.mode()).toBe('edit');
    expect(pos.tableSession()).toBeNull();
    expect(pos.navigate).not.toHaveBeenCalled();
    expect(pos.cancelOrder).not.toHaveBeenCalled();
  });

  it('abrir una cotización no cancela la orden que estaba en el carrito', () => {
    const pos = editing();
    Object.assign(pos.component, {
      editingQuotationId: signal<string | null>(null),
      quotationsService: {
        getQuotationById: () => of({ quotation_number: 'C-1', quotation_items: [], customer: null }),
      },
    });
    pos.component.loadQuotationForEditing('4');
    expect(pos.cancelOrder).not.toHaveBeenCalled();
    expect(pos.cart().linkedOrderId).toBeNull();
    TestBed.tick();
    expect(pos.component.isEditMode()).toBeFalse();
  });

  describe('QUI-1435: salir de la caja sin guardar, volver y cobrar', () => {
    const saved = { ...orderA, subtotal_amount: '17900', tax_amount: '0' };
    /** La caja se creó de nuevo: el carrito sigue con la orden, sin modo edición. */
    const returning = (order: object, unsaved = true) => {
      const pos = editing();
      pos.component.resetEditState();
      pos.component.showCheckoutModal.set(false);
      pos.cart.set({ ...cartOf(orderA), hasUnsavedChanges: unsaved, savedTipBase: 17900, appliedCoupon: { code: 'DIEZ' } });
      pos.component.ordersService.getOrderById.and.returnValue(of(order));
      TestBed.tick();
      return pos;
    };

    it('retoma la edición: el cobro pide «Actualizar» y conserva el cupón', () => {
      const pos = returning(saved);
      pos.component.onCheckout();
      TestBed.tick();
      expect(pos.component.showCheckoutModal()).toBeTrue();
      expect(pos.component.mode()).toBe('edit');
      expect(pos.component.isEditMode()).toBeTrue();
      expect(pos.component.editingOrderId()).toBe('22');
      expect(pos.cart().appliedCoupon).toEqual({ code: 'DIEZ' });
      expect(pos.cart().hasUnsavedChanges).toBeTrue();
    });

    it('sin cambios pendientes cobra como siempre', () => {
      const pos = returning(saved, false);
      pos.component.onCheckout();
      expect(pos.component.ordersService.getOrderById).not.toHaveBeenCalled();
      expect(pos.component.mode()).toBe('create-payment');
      expect(pos.component.showCheckoutModal()).toBeTrue();
    });

    it('si la orden cambia con el cobro abierto, el cobro pide «Actualizar»', () => {
      const pos = returning(saved, false);
      pos.component.onCheckout();
      expect(pos.component.mode()).toBe('create-payment');
      pos.cart.update((state) => ({ ...state, customer: { id: 8 }, hasUnsavedChanges: true }));
      TestBed.tick();
      expect(pos.component.mode()).toBe('edit');
      expect(pos.component.isEditMode()).toBeTrue();
      expect(pos.component.editingOrderId()).toBe('22');
      expect(pos.component.showCheckoutModal()).toBeTrue();
      expect(pos.cart().customer).toEqual({ id: 8 });
    });

    it('si la orden no se puede leer con el cobro abierto, lo dice una vez y no insiste solo', () => {
      const pos = returning(saved, false);
      pos.component.onCheckout();
      pos.component.ordersService.getOrderById.and.returnValue(throwError(() => new Error('red')));
      pos.cart.update((state) => ({ ...state, hasUnsavedChanges: true }));
      TestBed.tick();
      TestBed.tick();
      expect(pos.component.ordersService.getOrderById).toHaveBeenCalledTimes(1);
      expect(pos.component.toastService.error).toHaveBeenCalledTimes(1);
    });

    it('si el cobro encontró otro total guardado, pone la orden al día y solo avisa si la recargó', () => {
      const pos = returning(saved, false);
      pos.savedTotalDiffers$.next(saved);
      expect(pos.syncWithSavedOrder).toHaveBeenCalledOnceWith(saved);
      expect(pos.component.toastService.warning).not.toHaveBeenCalled();
      pos.syncWithSavedOrder.and.returnValue(true);
      pos.savedTotalDiffers$.next(saved);
      expect(pos.component.toastService.warning).toHaveBeenCalledTimes(1);
    });

    it('venta nueva: si para el servidor vale otra cosa, la caja muestra sus montos', () => {
      const pos = editing();
      const sale = { total: 15300 };
      pos.saleTotalChanged$.next(sale);
      expect(pos.showServerTotals).toHaveBeenCalledOnceWith(sale);
    });

    it('orden guardada: si el servidor calcula otro total, queda en «Actualizar» con las promociones al día', () => {
      const pos = returning(saved, false);
      const reloadPromotions = jasmine.createSpy('reloadPromotions');
      pos.component.desktopCart = () => ({ reloadPromotions });
      pos.showServerTotals.and.callFake(() =>
        pos.cart.update((state) => ({ ...state, hasUnsavedChanges: true })));
      pos.component.onCheckout();
      pos.saleTotalChanged$.next({ total: 11900, order_id: 22 });
      TestBed.tick();
      expect(reloadPromotions).toHaveBeenCalledTimes(1);
      expect(pos.component.mode()).toBe('edit');
      expect(pos.component.showCheckoutModal()).toBeTrue();
    });

    it('si otra persona cambió la orden, la recarga y no abre el cobro', () => {
      const pos = returning({ ...saved, subtotal_amount: '25000' });
      pos.component.onCheckout();
      TestBed.tick();
      expect(pos.component.showCheckoutModal()).toBeFalse();
      expect(pos.component.toastService.warning).toHaveBeenCalled();
      expect(pos.component.isEditMode()).toBeTrue();
      expect(pos.cart().hasUnsavedChanges).toBeUndefined();
    });

    it('si la orden ya no se puede editar, no abre el cobro y lleva a su detalle', () => {
      const pos = returning({ ...saved, state: 'processing' });
      pos.component.onCheckout();
      expect(pos.component.showCheckoutModal()).toBeFalse();
      expect(pos.navigate).toHaveBeenCalledWith(['/admin/orders', 22]);
    });

    it('si no se puede leer la orden, no abre el cobro y deja reintentar', () => {
      const pos = returning(saved);
      pos.component.ordersService.getOrderById.and.returnValue(throwError(() => new Error('red')));
      pos.component.onCheckout();
      expect(pos.component.showCheckoutModal()).toBeFalse();
      expect(pos.component.loading()).toBeFalse();
      pos.component.ordersService.getOrderById.and.returnValue(of(saved));
      pos.component.onCheckout();
      expect(pos.component.showCheckoutModal()).toBeTrue();
    });
  });

  describe('«Cobrar saldo» desde la confirmación', () => {
    const collecting = () => {
      const pos = editing();
      pos.component.onPaymentCompleted(paid);
      pos.component.ordersService.getOrderById.and.returnValue(of(orderA));
      pos.component.onCollectBalance({ orderId: '22', balance: 50 });
      expect(pos.component.readyToPayOrder()).toEqual(orderA);
      return pos;
    };
    const pay = (pos: ReturnType<typeof editing>) =>
      pos.component.onPaymentSubmitted({ storePaymentMethodId: 3, methodType: 'cash', amount: 50 });

    it('si el carrito es de esa misma orden, pasa por la puerta común', () => {
      const pos = collecting();
      const cart = { ...cartOf(orderA), hasUnsavedChanges: true };
      pos.component.cartService.getCurrentState = () => cart;
      pos.component.ordersService.flowPayOrder = jasmine.createSpy('pay').and.returnValue(of({}));
      const gate = jasmine.createSpy('gate').and.returnValue(throwError(() => new Error('sin guardar')));
      pos.component.paymentService.whenOrderSaved = gate;
      pay(pos);
      expect(gate).toHaveBeenCalledOnceWith(cart, 22, jasmine.any(Function));
      expect(pos.component.ordersService.flowPayOrder).not.toHaveBeenCalled();
    });

    it('cerrarlo sin pagar no deja la orden anterior para cobrar en la venta siguiente', () => {
      const pos = collecting();
      pos.component.onChargeModalClosed();
      expectNewSale(pos);
    });

    it('pagado, no vuelve a ofrecer cobrarla aunque falle la relectura', () => {
      for (const read of [of({ ...orderA, state: 'processing' }), throwError(() => new Error('red'))]) {
        const pos = collecting();
        pos.component.ordersService.flowPayOrder = jasmine.createSpy('pay').and.returnValue(of({}));
        pos.component.ordersService.getOrderById.and.returnValue(read);
        pay(pos);
        expect(pos.component.ordersService.flowPayOrder).toHaveBeenCalledTimes(1);
        expectNewSale(pos);
      }
    });

    it('si el pago falla se puede reintentar en la misma ventana', () => {
      const pos = collecting();
      pos.component.ordersService.flowPayOrder = () => throwError(() => new Error('red'));
      pay(pos);
      expect(pos.component.chargeModalOpen()).toBeTrue();
      expect(pos.component.readyToPayOrder()).toEqual(orderA);
    });
  });
});
