import { DestroyRef, EnvironmentInjector, createEnvironmentInjector, runInInjectionContext, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';
import { firstValueFrom, NEVER, of, Subject, throwError } from 'rxjs';

import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PosCheckoutShellComponent } from '../components/pos-checkout-shell/pos-checkout-shell.component';
import { PosComponent } from '../pos.component';
import { PosCartService } from './pos-cart.service';
import { PosPaymentService } from './pos-payment.service';
import { PosSaleReplacementNoticeComponent } from '../components/pos-sale-replacement-notice.component';
import { PosSaleReplacementService, REPLACED_SALE_UNREAD_MESSAGE } from './pos-sale-replacement.service';

/**
 * QUI-1341 — como cajero, quiero que la venta nueva diga a cuál reemplaza solo si
 * es del mismo cliente, para no cancelar por error la deuda de otra persona.
 */
describe('PosSaleReplacementService (QUI-1341)', () => {
  const toast = jasmine.createSpyObj('ToastService', ['success', 'warning']);
  let service: PosSaleReplacementService;
  const cart = (customerId: number | null, linkedOrderId: number | null = null): any => ({
    customer: customerId == null ? null : { id: customerId, email: 'a@b.co' },
    linkedOrderId,
    items: [],
    appliedDiscounts: [],
    summary: { subtotal: 1, taxAmount: 0, total: 1, discountAmount: 0 },
  });

  beforeEach(() => {
    toast.success.calls.reset();
    toast.warning.calls.reset();
    TestBed.configureTestingModule({ providers: [{ provide: ToastService, useValue: toast }] });
    service = TestBed.inject(PosSaleReplacementService);
    service.start({
      id: 10, order_number: 'ORD-10', customer_id: 7, refund: 40, customer_credit: 0, terms: { type: 'free' },
    });
  });

  it('solo viaja con una venta nueva del mismo cliente', () => {
    expect(service.payload(cart(7))).toEqual({ replaces_order_id: 10 });
    expect(service.payload(cart(8))).toEqual({});
    expect(service.payload(cart(null))).toEqual({});
    expect(service.payload(cart(7, 99))).toEqual({});
    service.clear();
    expect(service.payload(cart(7))).toEqual({});
  });

  it('al terminar avisa el resultado y la venta siguiente ya no reemplaza nada', () => {
    service.finish({ id: 10, order_number: 'ORD-10', cancelled: true, warnings: ['Falta devolver $5'] });
    expect(service.active()).toBeNull();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.warning.calls.mostRecent().args[0]).toBe('Falta devolver $5');
  });

  it('si la anterior no se pudo cancelar, dice qué hacer', () => {
    service.finish({ id: 10, order_number: 'ORD-10', cancelled: false });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning.calls.mostRecent().args[0]).toContain('Cancelar Orden');
  });

  it('y si se sabe por qué, también dice el motivo', () => {
    service.finish({ id: 10, order_number: 'ORD-10', cancelled: false, reason_code: 'ORD_INVOICED_LOCKED_001' });
    const text = toast.warning.calls.mostRecent().args[0];
    expect(text).toContain(ERROR_MESSAGES['ORD_INVOICED_LOCKED_001']);
    expect(text).toContain('Cancelar Orden');
    expect(text).not.toContain('undefined');
  });

  it('el cobro a crédito la envía y cierra el reemplazo; un borrador no la lleva', async () => {
    const replaced_order = { id: 10, order_number: 'ORD-10', cancelled: true };
    const post = jasmine.createSpy('post').and.callFake(() =>
      of({ data: { success: true, order: { id: 20 }, replaced_order } }));
    const payments = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any, {} as any, {} as any, undefined, undefined, service,
    );
    const terms = { num_installments: 1, frequency: 'monthly', first_installment_date: '2026-01-01' } as any;

    await firstValueFrom(payments.saveDraft(cart(7), 'current_user'));
    expect(post.calls.mostRecent().args[1].replaces_order_id).toBeUndefined();
    expect(service.active()).not.toBeNull();

    await firstValueFrom(payments.processCreditSaleWithTerms(cart(7), terms, 'current_user'));
    expect(post.calls.mostRecent().args[1].replaces_order_id).toBe(10);
    expect(service.active()).toBeNull();
  });

  /** Como cajero, no quiero que la orden anterior siga debiendo sin que nadie lo avise. */
  describe('lo que no confirma la venta no suelta el reemplazo en silencio', () => {
    const filled = (customerId: number) => ({
      ...cart(customerId),
      items: [{ itemType: 'product', quantity: 1, product: { id: 5, product_type: 'prepared' } }],
    });
    const reached = jasmine.createSpy('reached');
    /** Solo lo que toca cada botón antes de guardar; `reached` = siguió de largo. */
    const press = (button: 'kitchen' | 'tableKitchen' | 'station' | 'openRoom' | 'confirmRoom', customerId: number) => {
      const inPos = button === 'kitchen' || button === 'tableKitchen' || button === 'station';
      const host = Object.create((inPos ? PosComponent : PosCheckoutShellComponent).prototype);
      Object.assign(host, {
        saleReplacement: service,
        cartState: () => filled(customerId),
        cartService: { loading: () => false, applyingTier: () => false, couponChecking: () => false },
        cartItems: () => filled(customerId).items,
        chargeStationStartMode: { set: () => undefined },
        showCartModal: { set: () => undefined },
        showChargeStationModal: { set: reached },
        selectedCustomer: () => ({ id: customerId }),
        loading: { set: () => undefined },
        destroyRef: TestBed.inject(DestroyRef),
        restaurantIntegration: {
          currentTableSession: () => (button === 'tableKitchen' ? { id: 3, order_id: 30 } : null),
          createCounterDraftOrder: () => (reached(), NEVER),
          addItemsToTableSession: () => (reached(), NEVER),
        },
        integration: { createCounterDraftOrder: () => (reached(), NEVER) },
        canChargeToRoom: () => true,
        checkoutActionsLocked: () => false,
        customerAliasForPayload: () => undefined,
        roomChargeBusy: Object.assign(() => false, { set: () => undefined }),
        roomChargeOrderId: null,
        roomChargeOpen: { set: reached },
      });
      if (button === 'station') host.onOpenChargeStation();
      else if (inPos) host.onFireKitchen();
      else if (button === 'openRoom') host.openRoomCharge();
      else host.onRoomChargeConfirmed({ reservation_room_id: 1 });
    };

    beforeEach(() => reached.calls.reset());

    for (const button of ['kitchen', 'tableKitchen', 'station', 'openRoom', 'confirmRoom'] as const) {
      it(`${button}: avisa y no guarda nada; sin reemplazo funciona como siempre`, () => {
        press(button, 7);
        expect(reached).not.toHaveBeenCalled();
        expect(toast.warning).toHaveBeenCalledOnceWith(ERROR_MESSAGES['ORD_REPLACE_SALE_001']);
        expect(service.active()).not.toBeNull();

        service.clear();
        press(button, 7);
        expect(reached).toHaveBeenCalledTimes(1);
        expect(toast.warning).toHaveBeenCalledTimes(1);
      });
    }
  });

  /** Como cajero, si salgo del POS y vuelvo por el menú, la venta sigue diciendo a cuál reemplaza. */
  describe('salir del POS y volver', () => {
    const previous = {
      id: 10, order_number: 'ORD-10', customer_id: 7, credit_type: 'free', order_installments: [],
    };
    const replaceable = { ...previous, available_actions: [{ code: 'replace_credit_sale', enabled: true }] };
    let state: ReturnType<typeof signal<any>>;
    let getOrderById: jasmine.Spy;
    let error: jasmine.Spy;
    let lookupCustomerById: jasmine.Spy;
    let navigate: jasmine.Spy;

    /** Abre el POS con lo que usa el reemplazo; devuelve cómo salir de él. */
    const openPos = (query: Record<string, string> = {}, mode: 'quotation' | null = null) => {
      const injector = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
      const host = Object.create(PosComponent.prototype);
      Object.assign(host, {
        saleReplacement: service,
        destroyRef: injector.get(DestroyRef),
        route: { snapshot: { queryParamMap: convertToParamMap(query) } },
        router: { navigate },
        toastService: { warning: toast.warning, error },
        ordersService: { getOrderById },
        customerService: { lookupCustomerById },
        onCustomerSelected: (customer: { id: number }) => state.update((current) => ({ ...current, customer })),
        isQuotationMode: () => mode === 'quotation',
        isLayawayMode: () => false,
        cartService: {
          cartState: state,
          getCurrentState: () => state(),
          setReplacedOrder: PosCartService.prototype.setReplacedOrder,
          loading: () => false,
          applyingTier: () => false,
          couponChecking: () => false,
          couponBlocksCharge: () => false,
        },
      });
      runInInjectionContext(injector, () => host.setupSaleReplacement());
      TestBed.tick();
      currentPos = host;
      return () => injector.destroy();
    };
    let currentPos: any;

    beforeEach(() => {
      service.clear();
      state = signal<any>({ ...cart(7), items: [{ id: 'a' }] });
      error = jasmine.createSpy('error');
      getOrderById = jasmine.createSpy('getOrderById').and.returnValue(of(replaceable));
      lookupCustomerById = jasmine
        .createSpy('lookupCustomerById')
        .and.returnValue(of({ status: 'found', customer: { id: 7 } }));
      navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    });

    const leaveReplacing = () => {
      const leave = openPos({ replaceOrder: '10' });
      expect(service.active()?.id).toBe(10);
      expect(state().replacesOrderId).toBe(10);
      leave();
      expect(service.active()).toBeNull();
      expect(state().replacesOrderId).toBe(10);
    };

    it('al volver sin el parámetro retoma el reemplazo', () => {
      leaveReplacing();
      openPos();
      expect(service.active()?.id).toBe(10);
      expect(service.payload(state())).toEqual({ replaces_order_id: 10 });
    });

    it('«Quitar» y cambiar de cliente la olvidan: al volver no reaparece', () => {
      for (const drop of [
        () => service.clear(),
        () => state.update((current) => ({ ...current, customer: { id: 8 } })),
      ]) {
        state.set({ ...cart(7), items: [{ id: 'a' }] });
        const leave = openPos({ replaceOrder: '10' });
        drop();
        TestBed.tick();
        expect(service.active()).toBeNull();
        expect(state().replacesOrderId).toBeUndefined();
        leave();
        getOrderById.calls.reset();
        openPos()();
        expect(getOrderById).not.toHaveBeenCalled();
      }
    });

    it('si la anterior ya no se puede reemplazar, lo avisa y la olvida', () => {
      leaveReplacing();
      getOrderById.and.returnValue(of(previous));
      openPos();
      expect(service.active()).toBeNull();
      expect(state().replacesOrderId).toBeUndefined();
      expect(toast.warning).toHaveBeenCalledOnceWith(ERROR_MESSAGES['ORD_REPLACE_NOT_AVAILABLE_001']);
    });

    it('si no se pudo leer, avisa una vez y la conserva para reintentar', () => {
      leaveReplacing();
      getOrderById.calls.reset();
      getOrderById.and.returnValue(throwError(() => new Error('sin red')));
      const leave = openPos();
      state.update((current) => ({ ...current, notes: 'x' }));
      TestBed.tick();
      expect(getOrderById).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(state().replacesOrderId).toBe(10);
      leave();
      getOrderById.and.returnValue(of(replaceable));
      openPos();
      expect(service.active()?.id).toBe(10);
    });

    /** Como cajera con mala conexión, no quiero cobrar y que el cliente quede con las dos deudas. */
    describe('mientras la anterior no se ha podido leer', () => {
      /** Pulsa «Cobrar» en el POS; `true` = abrió el cobro. */
      const charge = (mode: 'quotation' | 'edit' | null = null): boolean => {
        const opened = jasmine.createSpy('opened');
        Object.assign(currentPos, {
          hasFinancialSplit: () => false,
          cartState: state,
          isEditMode: () => mode === 'edit',
          replacedSaleUnread: () => mode === null && service.isUnread(state()),
          mode: { set: () => undefined },
          initialEntrega: { set: () => undefined },
          resolveDefaultEntrega: () => null,
          entregaChoiceForEditingOrder: () => null,
          showCheckoutModal: { set: opened },
        });
        Object.defineProperty(currentPos, 'isEmpty', { value: false, configurable: true });
        currentPos.onCheckout();
        return opened.calls.any();
      };
      const post = jasmine.createSpy('post').and.returnValue(of({ data: { success: true, order: { id: 20 } } }));
      const sell = () =>
        firstValueFrom(
          new PosPaymentService(
            { post } as any,
            { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
            { isEnabled: false, getRegisterId: () => null } as any,
            {} as any, {} as any, {} as any, undefined, undefined, service,
          ).processCreditSaleWithTerms(
            { ...state(), items: [] },
            { num_installments: 1, frequency: 'monthly', first_installment_date: '2026-01-01' } as any,
            'current_user',
          ),
        );

      beforeEach(() => {
        post.calls.reset();
        leaveReplacing();
        toast.warning.calls.reset();
      });

      it('no cobra ni guarda mientras responde; al cargar, cobra y la reemplaza', async () => {
        const reply = new Subject<any>();
        getOrderById.and.returnValue(reply);
        openPos();
        expect(service.reading()).toBeTrue();
        expect(charge()).toBeFalse();
        expect(toast.warning).toHaveBeenCalledOnceWith(REPLACED_SALE_UNREAD_MESSAGE);
        expect(service.blocksUnconfirmed(state())).toBeTrue();
        await expectAsync(sell()).toBeRejectedWithError(REPLACED_SALE_UNREAD_MESSAGE);
        expect(post).not.toHaveBeenCalled();

        reply.next(replaceable);
        TestBed.tick();
        expect(charge()).toBeTrue();
        await sell();
        expect(post.calls.mostRecent().args[1].replaces_order_id).toBe(10);
      });

      it('si falló, «Reintentar» la carga y deja cobrar', () => {
        getOrderById.and.returnValue(throwError(() => new Error('sin red')));
        openPos();
        expect(service.reading()).toBeFalse();
        expect(charge()).toBeFalse();
        getOrderById.and.returnValue(of(replaceable));
        currentPos.retrySaleReplacement();
        TestBed.tick();
        expect(service.active()?.id).toBe(10);
        expect(charge()).toBeTrue();
      });

      it('«Quitar» deja cobrar sin reemplazar, y una respuesta tardía no la revive', async () => {
        for (const query of [{}, { replaceOrder: '10' }] as Record<string, string>[]) {
          state.update((current) => ({ ...current, replacesOrderId: 10 }));
          const reply = new Subject<any>();
          getOrderById.and.returnValue(reply);
          const leave = openPos(query);
          expect(charge()).toBeFalse();
          currentPos.dropSaleReplacement();
          reply.next(replaceable);
          TestBed.tick();
          expect(service.active()).toBeNull();
          expect(state().replacesOrderId).toBeUndefined();
          expect(charge()).toBeTrue();
          await sell();
          expect(post.calls.mostRecent().args[1].replaces_order_id).toBeUndefined();
          leave();
        }
      });

      /** Como cajera que llega desde «Hacer venta nueva para este cliente». */
      describe('en la primera entrada', () => {
        const enter = () => openPos({ replaceOrder: '10' });
        const broken = () => throwError(() => new Error('sin red'));

        beforeEach(() => {
          service.clear();
          state.set({ ...cart(7), items: [{ id: 'a' }] });
          navigate.calls.reset();
        });

        it('no cobra ni guarda mientras responde; al cargar, cobra y la reemplaza', async () => {
          const reply = new Subject<any>();
          getOrderById.and.returnValue(reply);
          enter();
          expect(service.isUnread(state())).toBeTrue();
          expect(charge()).toBeFalse();
          expect(toast.warning).toHaveBeenCalledOnceWith(REPLACED_SALE_UNREAD_MESSAGE);
          expect(service.blocksUnconfirmed(state())).toBeTrue();
          await expectAsync(sell()).toBeRejectedWithError(REPLACED_SALE_UNREAD_MESSAGE);
          expect(post).not.toHaveBeenCalled();

          reply.next(replaceable);
          TestBed.tick();
          expect(charge()).toBeTrue();
          await sell();
          expect(post.calls.mostRecent().args[1].replaces_order_id).toBe(10);
        });

        it('vaciar o cambiar el carrito mientras responde no suelta el freno', () => {
          getOrderById.and.returnValue(NEVER);
          enter();
          state.set({ ...cart(8), items: [{ id: 'b' }] });
          TestBed.tick();
          expect(charge()).toBeFalse();
        });

        it('si falló la orden, sigue frenado hasta «Reintentar»', () => {
          getOrderById.and.callFake(broken);
          enter();
          expect(service.reading()).toBeFalse();
          expect(error).toHaveBeenCalledTimes(1);
          expect(navigate).not.toHaveBeenCalled();
          expect(charge()).toBeFalse();
          getOrderById.and.returnValue(of(replaceable));
          currentPos.retrySaleReplacement();
          TestBed.tick();
          expect(service.active()?.id).toBe(10);
          expect(charge()).toBeTrue();
        });

        it('si falló el cliente, «Reintentar» lo trae y reemplaza', () => {
          state.set({ ...cart(null) });
          lookupCustomerById.and.returnValue(of({ status: 'error' }));
          enter();
          expect(charge()).toBeFalse();
          lookupCustomerById.and.returnValue(of({ status: 'found', customer: { id: 7 } }));
          currentPos.retrySaleReplacement();
          TestBed.tick();
          expect(state().customer.id).toBe(7);
          expect(service.payload(state())).toEqual({ replaces_order_id: 10 });
          expect(charge()).toBeTrue();
        });

        it('con productos agregados sin cliente dice a quién elegir y no suelta el reemplazo', () => {
          state.set({ ...cart(null) });
          getOrderById.and.callFake(broken);
          enter();
          state.update((current) => ({ ...current, items: [{ id: 'a' }] }));
          getOrderById.and.returnValue(of(replaceable));
          currentPos.retrySaleReplacement();
          TestBed.tick();
          expect(toast.warning.calls.mostRecent().args[0]).toContain('cliente de la orden ORD-10');
          expect(charge()).toBeFalse();
          state.update((current) => ({ ...current, customer: { id: 7 } }));
          currentPos.retrySaleReplacement();
          TestBed.tick();
          expect(service.active()?.id).toBe(10);
        });

        it('si falló y sale del POS, al volver por el menú se retoma', () => {
          getOrderById.and.callFake(broken);
          enter()();
          getOrderById.and.returnValue(of(replaceable));
          openPos();
          expect(service.active()?.id).toBe(10);
        });

        it('si falta elegir al cliente, el aviso fijo y «Cobrar» lo dicen; no culpan a la carga', () => {
          const fixture = TestBed.createComponent(PosSaleReplacementNoticeComponent);
          const notice = () => {
            fixture.componentRef.setInput('unread', service.isUnread(state()));
            fixture.detectChanges();
            return fixture.nativeElement.textContent as string;
          };
          state.set({ ...cart(null), items: [{ id: 'a' }] });
          enter();
          expect(notice()).toContain('Elige al cliente de la orden ORD-10');
          expect(notice()).not.toContain('No se pudo cargar');
          toast.warning.calls.reset();
          expect(charge()).toBeFalse();
          expect(toast.warning.calls.mostRecent().args[0]).toContain('cliente de la orden ORD-10');

          // Si al reintentar falla la conexión, el motivo vuelve a ser la carga.
          getOrderById.and.callFake(broken);
          currentPos.retrySaleReplacement();
          expect(notice()).toContain('No se pudo cargar');
        });

        it('si vuelve por el menú con el carrito vacío, elige al cliente y la retoma', async () => {
          state.set({ ...cart(null) });
          getOrderById.and.callFake(broken);
          enter()();
          expect(state().replacesOrderId).toBe(10);
          getOrderById.and.returnValue(of(replaceable));
          openPos();
          expect(state().customer?.id).toBe(7);
          expect(service.active()?.id).toBe(10);
          expect(charge()).toBeTrue();
          await sell();
          expect(post.calls.mostRecent().args[1].replaces_order_id).toBe(10);
        });

        it('si vuelve por el menú con productos sin cliente, avisa y sigue frenado hasta elegirlo', async () => {
          state.set({ ...cart(null), items: [{ id: 'a' }] });
          getOrderById.and.callFake(broken);
          enter()();
          getOrderById.and.returnValue(of(replaceable));
          openPos();
          expect(toast.warning.calls.mostRecent().args[0]).toContain('cliente de la orden ORD-10');
          expect(state().replacesOrderId).toBe(10);
          expect(charge()).toBeFalse();
          await expectAsync(sell()).toBeRejected();
          expect(post).not.toHaveBeenCalled();

          state.update((current) => ({ ...current, customer: { id: 7 } }));
          currentPos.retrySaleReplacement();
          TestBed.tick();
          expect(charge()).toBeTrue();
          await sell();
          expect(post.calls.mostRecent().args[1].replaces_order_id).toBe(10);
        });

        it('«Quitar» después de fallar deja cobrar sin reemplazar', async () => {
          getOrderById.and.callFake(broken);
          enter();
          currentPos.dropSaleReplacement();
          TestBed.tick();
          expect(navigate).toHaveBeenCalledTimes(1);
          expect(state().replacesOrderId).toBeUndefined();
          expect(charge()).toBeTrue();
          await sell();
          expect(post.calls.mostRecent().args[1].replaces_order_id).toBeUndefined();
        });

        it('con la venta en curso de otro cliente, o si ya no se puede reemplazar, cobra como siempre', () => {
          state.set({ ...cart(8), items: [{ id: 'b' }] });
          enter()();
          expect(charge()).toBeTrue();
          expect(state().replacesOrderId).toBeUndefined();

          state.set({ ...cart(7), items: [{ id: 'a' }] });
          getOrderById.and.returnValue(of(previous));
          enter();
          expect(toast.warning).toHaveBeenCalledWith(ERROR_MESSAGES['ORD_REPLACE_NOT_AVAILABLE_001']);
          expect(charge()).toBeTrue();
          expect(state().replacesOrderId).toBeUndefined();
        });
      });

      it('editar una orden guardada no se frena', () => {
        getOrderById.and.returnValue(NEVER);
        openPos({ editOrder: '5' });
        expect(charge('edit')).toBeTrue();
      });

      it('el aviso ofrece «Reintentar» y «Quitar» solo mientras falta leerla', () => {
        const fixture = TestBed.createComponent(PosSaleReplacementNoticeComponent);
        const text = () => fixture.nativeElement.textContent as string;
        fixture.detectChanges();
        expect(text().trim()).toBe('');
        fixture.componentRef.setInput('unread', true);
        service.reading.set(true);
        fixture.detectChanges();
        expect(text()).toContain('Cargando');
        expect(text()).not.toContain('Reintentar');
        expect(text()).toContain('Quitar');
        service.reading.set(false);
        fixture.detectChanges();
        const retried = jasmine.createSpy('retried');
        const dismissed = jasmine.createSpy('dismissed');
        fixture.componentInstance.retried.subscribe(retried);
        fixture.componentInstance.dismissed.subscribe(dismissed);
        const [retry, drop] = Array.from<HTMLButtonElement>(fixture.nativeElement.querySelectorAll('button'));
        retry.click();
        drop.click();
        expect(retried).toHaveBeenCalledTimes(1);
        expect(dismissed).toHaveBeenCalledTimes(1);
      });
    });

    it('una venta normal o una cotización no piden nada', () => {
      openPos()();
      expect(getOrderById).not.toHaveBeenCalled();
      state.update((current) => ({ ...current, replacesOrderId: 10 }));
      openPos({ mode: 'quotation' }, 'quotation');
      expect(getOrderById).not.toHaveBeenCalled();
    });
  });

  /** Como cajera, el encabezado en tabla y el paso Cobro muestran al vendedor que de verdad queda. */
  it('el vendedor sale de la venta que reemplaza solo si es del mismo cliente', () => {
    expect(service.replacedIdFor(cart(7))).toBe(10);
    expect(service.replacedIdFor(cart(8))).toBeNull();
    expect(service.replacedIdFor(cart(7, 99))).toBeNull();
  });
});
