import { HttpClient } from '@angular/common/http';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, Router } from '@angular/router';
import { EMPTY, of, Subject, throwError } from 'rxjs';
import { Action } from '@ngrx/store';
import { Actions } from '@ngrx/effects';
import { receivedNotification } from '../../../../../../../core/store/notifications/notifications.actions';
import { DialogService, ToastService } from '../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { PaymentMethodsService } from '../../../../settings/payments/services/payment-methods.service';
import { SaleTicketAutoPrintService } from '../../../../pos/services/sale-ticket-auto-print.service';
import { ServiceRegistryService } from '../../service-reminders-page/service-registry.service';
import { ServiceStationsService } from '../service-stations.service';
import { ServiceSessionPageComponent } from './service-session-page.component';
import { AddItemsModalComponent } from '../../../../restaurant-ops/tables/components/add-items-modal/add-items-modal.component';

/** Shared by every TestBed of the page: each charging test resets it. */
const afterCharge = jasmine.createSpy('afterCharge');

describe('ServiceSessionPageComponent — QUI-1170 products modal', () => {
  let fixture: ComponentFixture<ServiceSessionPageComponent>;
  let api: jasmine.SpyObj<Pick<ServiceStationsService, 'addItemsBulk' | 'addItem' | 'undoAddedItems'>>;
  let toast: jasmine.SpyObj<Pick<ToastService, 'success' | 'error' | 'warning' | 'show' | 'dismiss'>>;
  let actions$: Subject<Action>;
  const settings = signal<{ restaurant: { auto_delivery: boolean } } | null>(null);

  beforeEach(async () => {
    settings.set(null);
    actions$ = new Subject<Action>();
    api = jasmine.createSpyObj('ServiceStationsService', ['addItemsBulk', 'addItem', 'undoAddedItems']);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'show', 'dismiss']);
    await TestBed.configureTestingModule({
      imports: [ServiceSessionPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        // An invalid id keeps the page from loading anything on creation.
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 'x' })), snapshot: { queryParamMap: convertToParamMap({}) } } },
        { provide: Router, useValue: { getCurrentNavigation: () => null, navigate: () => Promise.resolve(true) } },
        { provide: HttpClient, useValue: {} },
        { provide: ServiceStationsService, useValue: api },
        { provide: StoreOrdersService, useValue: {} },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: (id: number) => afterCharge(id), recoverCharge: () => Promise.resolve() } },
        { provide: ServiceRegistryService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: AuthFacade, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota'), settings } },
        { provide: Actions, useValue: new Actions(actions$) },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP'), format: (v: number) => String(v) } },
      ],
    })
      .overrideComponent(ServiceSessionPageComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    fixture = TestBed.createComponent(ServiceSessionPageComponent);
  });

  afterEach(() => fixture.destroy());

  const withSession = (): ServiceSessionPageComponent => {
    const c = fixture.componentInstance;
    c.session.set({ id: 30 } as never);
    c.showAddItemsModal.set(true);
    return c;
  };

  it('sends the modal lines to the session account in one bulk call, with variant and note, and closes the modal', () => {
    api.addItemsBulk.and.returnValue(of({}));
    const c = withSession();
    spyOn(c, 'refreshSession');
    c.onModalAddItems([
      { product_id: 5, quantity: 2, notes: 'Sin cera' },
      { product_id: 7, product_variant_id: 9, quantity: 1, is_takeaway: true },
    ]);
    expect(api.addItemsBulk).toHaveBeenCalledOnceWith(30, [
      { product_id: 5, product_variant_id: undefined, quantity: 2, notes: 'Sin cera' },
      { product_id: 7, product_variant_id: 9, quantity: 1, notes: undefined },
    ]);
    expect(c.showAddItemsModal()).toBeFalse();
    expect(c.addingItem()).toBeFalse();
    expect(c.refreshSession).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('2 ítems agregados a la cuenta de la estación.');
  });

  it('QUI-1458: with «Entregas automáticas», what is not prepared waits without «Entregar» and can be undone', () => {
    settings.set({ restaurant: { auto_delivery: true } });
    api.addItemsBulk.and.returnValue(
      of({ order_id: 80, items: [{ id: 1, fulfillment_destination: 'stock' }, { id: 2, fulfillment_destination: 'kitchen' }] }),
    );
    api.undoAddedItems.and.returnValue(of({}));
    const c = withSession();
    spyOn(c, 'refreshSession');
    c.onModalAddItems([{ product_id: 5, quantity: 1 }, { product_id: 7, quantity: 1 }]);
    expect([...c.autoDelivery.waiting()]).toEqual([1]);

    const action = toast.show.calls.mostRecent().args[0].action;
    expect(action?.label).toBe('Deshacer');
    action?.onClick();
    action?.onClick(); // a double tap undoes only once
    expect(api.undoAddedItems).toHaveBeenCalledOnceWith(80, [1]);
  });

  it('QUI-1458: agua y cerveza de barra: «Deshacer» solo para el agua; solo cerveza, el aviso de siempre', () => {
    settings.set({ restaurant: { auto_delivery: true } });
    const beer = { id: 2, fulfillment_destination: 'stock', sent_to_bar: true };
    api.addItemsBulk.and.returnValue(of({ order_id: 80, items: [{ id: 1, fulfillment_destination: 'stock' }, beer] }));
    api.undoAddedItems.and.returnValue(of({}));
    const c = withSession();
    spyOn(c, 'refreshSession');
    c.onModalAddItems([{ product_id: 5, quantity: 1 }, { product_id: 7, quantity: 1 }]);
    expect([...c.autoDelivery.waiting()]).toEqual([1]);
    toast.show.calls.mostRecent().args[0].action?.onClick();
    expect(api.undoAddedItems).toHaveBeenCalledOnceWith(80, [1]);

    toast.show.calls.reset();
    api.addItemsBulk.and.returnValue(of({ order_id: 80, items: [beer] }));
    c.onModalAddItems([{ product_id: 7, quantity: 1 }]);
    expect(toast.show).not.toHaveBeenCalled();
  });

  it('QUI-1458: «Deshacer» says so when something could not be removed', () => {
    settings.set({ restaurant: { auto_delivery: true } });
    api.addItemsBulk.and.returnValue(
      of({ order_id: 80, items: [{ id: 1, fulfillment_destination: 'stock' }, { id: 2, fulfillment_destination: 'stock' }] }),
    );
    api.undoAddedItems.and.returnValue(of({ data: { undone: [1], failed: [2] } }));
    const c = withSession();
    spyOn(c, 'refreshSession');
    c.onModalAddItems([{ product_id: 5, quantity: 1 }, { product_id: 7, quantity: 1 }]);
    toast.success.calls.reset();
    toast.show.calls.mostRecent().args[0].action?.onClick();
    expect(toast.warning).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps the modal open and shows the error when the account rejects the lines', () => {
    api.addItemsBulk.and.returnValue(throwError(() => ({ error: { message: 'Sin stock' } })));
    const c = withSession();
    c.onModalAddItems([{ product_id: 5, quantity: 1 }]);
    expect(c.showAddItemsModal()).toBeTrue();
    expect(c.addingItem()).toBeFalse();
    expect(toast.error).toHaveBeenCalled();
  });

  describe('QUI-1189 recharge when the deposit is exhausted (SERVICE_DEPOSIT_007)', () => {
    const exhausted = () =>
      throwError(() => ({
        error: { error_code: 'SERVICE_DEPOSIT_007', message: 'El consumo supera el anticipo recibido por $20.000. Recarga el anticipo para continuar.' },
      }));
    let openRecharge: jasmine.Spy;

    const withDepositPanel = (): ServiceSessionPageComponent => {
      const c = fixture.componentInstance;
      c.session.set({ id: 30, deposit: { remaining_for_consumption: 30000 } } as never);
      c.addProductId.set(5);
      c.addQuantity.set(2);
      c.addUnitPrice.set(25000);
      openRecharge = jasmine.createSpy('openRecharge');
      spyOn(c as unknown as { depositPanel: () => unknown }, 'depositPanel').and.returnValue({ openRecharge });
      spyOn(c, 'refreshSession');
      return c;
    };

    it('opens the recharge modal with the shortfall and explains why, instead of only a toast', () => {
      api.addItem.and.returnValue(exhausted());
      const c = withDepositPanel();
      c.addItem();
      expect(openRecharge).toHaveBeenCalledOnceWith(20000);
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledWith(jasmine.stringContaining('Recarga el anticipo'));
    });

    it('prefers the shortfall reported by the backend (decimal string) over the local estimate', () => {
      api.addItem.and.returnValue(
        throwError(() => ({
          error: { error_code: 'SERVICE_DEPOSIT_007', message: 'x', details: { shortfall_amount: '35000.50', received_amount: '10000' } },
        })),
      );
      const c = withDepositPanel();
      c.addItem();
      expect(openRecharge).toHaveBeenCalledOnceWith(35000.5);
    });

    it('after the recharge is saved, adds the same item once more', () => {
      api.addItem.and.returnValues(exhausted(), of({}));
      const c = withDepositPanel();
      c.addItem();
      expect(api.addItem).toHaveBeenCalledTimes(1);
      c.onDepositRecharged();
      expect(api.addItem).toHaveBeenCalledTimes(2);
      expect(api.addItem.calls.argsFor(1)).toEqual(api.addItem.calls.argsFor(0));
      // A second recharge event never replays it.
      c.onDepositRecharged();
      expect(api.addItem).toHaveBeenCalledTimes(2);
    });

    it('the retry resends the captured item even if the form changed while the modal was open', () => {
      api.addItem.and.returnValues(exhausted(), of({}));
      const c = withDepositPanel();
      c.addItem();
      const first = api.addItem.calls.argsFor(0);
      c.addProductId.set(9);
      c.addQuantity.set(5);
      c.addUnitPrice.set(1000);
      c.onDepositRecharged();
      expect(api.addItem).toHaveBeenCalledTimes(2);
      expect(api.addItem.calls.argsFor(1)).toEqual(first);
      // The cashier's edited form is left as is.
      expect(c.addProductId()).toBe(9);
      expect(c.addQuantity()).toBe(5);
    });

    it('a «closed» emitted by the programmatic close after a saved recharge does not undo the retry', () => {
      api.addItem.and.returnValues(exhausted(), of({}));
      const c = withDepositPanel();
      c.addItem();
      c.onDepositRecharged();
      c.onRechargeClosed();
      expect(api.addItem).toHaveBeenCalledTimes(2);
    });

    it('forgets the item when the recharge dialog closes without a recharge', () => {
      api.addItem.and.returnValue(exhausted());
      const c = withDepositPanel();
      c.addItem();
      c.onRechargeClosed();
      c.onDepositRecharged();
      expect(api.addItem).toHaveBeenCalledTimes(1);
    });

    it('other refusals keep the plain error toast and never open the recharge', () => {
      api.addItem.and.returnValue(throwError(() => ({ error: { error_code: 'INV_STOCK_002', message: 'Sin stock' } })));
      const c = withDepositPanel();
      c.addItem();
      expect(openRecharge).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalled();
    });

    it('the products modal gets the same recharge prompt and resends its lines once', () => {
      api.addItemsBulk.and.returnValues(exhausted(), of({}));
      const c = withDepositPanel();
      c.showAddItemsModal.set(true);
      const lines = [{ product_id: 5, quantity: 1 }];
      c.onModalAddItems(lines);
      expect(openRecharge).toHaveBeenCalledTimes(1);
      expect(c.showAddItemsModal()).toBeTrue();
      c.onDepositRecharged();
      expect(api.addItemsBulk).toHaveBeenCalledTimes(2);
      expect(c.showAddItemsModal()).toBeFalse();
    });
  });

  it('the modal offers what the old selector offered: services limited to the station ones', () => {
    const c = fixture.componentInstance;
    c.stations.set([{ id: 1, services: [{ product_id: 5 }] }] as never);
    c.session.set({ id: 30, station_id: 1 } as never);
    const filter = c.stationProductFilter();
    expect(filter({ id: 5, name: 'Lavado', product_type: 'service' })).toBeTrue();
    expect(filter({ id: 6, name: 'Pulido', product_type: 'service' })).toBeFalse();
    expect(filter({ id: 8, name: 'Cera', product_type: 'physical' })).toBeTrue();
  });

  describe('D9: la estación no cancela lo servido (se cancela desde la orden)', () => {
    const withAccount = (state: string, items: unknown[], voidBlockedReason: string | null = null): ServiceSessionPageComponent => {
      const c = fixture.componentInstance;
      c.session.set({ id: 30, void_blocked_reason: voidBlockedReason } as never);
      c.order.set({ id: 9, order_number: 'S-9', state, grand_total: 6000, subtotal_amount: 6000, order_items: items } as never);
      return c;
    };

    it('«Cancelar atención» con un ítem entregado muestra el motivo del backend y no abre el diálogo', () => {
      const reason = 'Gaseosa ya se entregó al cliente: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.';
      const c = withAccount('draft', [{ id: 1, product_name: 'Gaseosa', delivered_at: '2026-12-08T15:00:00Z' }], reason);
      c.onHeaderAction('cancel-session');
      expect(toast.warning).toHaveBeenCalledWith(reason);
      expect(c.showCancelModal()).toBeFalse();
    });

    it('con algo servido «Cancelar atención» se ve deshabilitado con el motivo; sin motivo, activo (revisión r8)', () => {
      const reason = 'Gaseosa ya se entregó al cliente: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.';
      const c = withAccount('draft', [], reason);
      spyOn(c, 'canCancelSession').and.returnValue(true);
      spyOn(c, 'isClosed').and.returnValue(false);
      const cancel = () => c.headerActions().find((action) => action.id === 'cancel-session');
      expect(cancel()).toEqual(jasmine.objectContaining({ disabled: true, title: reason }));
      // Visible text too: a tooltip does not show on touch screens (review r9).
      expect(c.cancelBlockedReason()).toBe(reason);
      c.session.set({ id: 30, void_blocked_reason: null } as never);
      expect(cancel()?.disabled).toBeFalsy();
      expect(c.cancelBlockedReason()).toBeNull();
    });

    it('con la cuenta cancelada desde la orden (anticipo por decidir) abre el diálogo y lo avisa', () => {
      const c = withAccount('cancelled', [{ id: 1, product_name: 'Gaseosa', delivered_at: '2026-12-08T15:00:00Z' }]);
      expect(c.accountCancelledFromOrder()).toBeTrue();
      c.onHeaderAction('cancel-session');
      expect(toast.warning).not.toHaveBeenCalled();
      expect(c.showCancelModal()).toBeTrue();
    });

    it('el evento en vivo de ESTA atención (p. ej. cancelada desde la orden) la recarga una vez por ráfaga; el de otra no', () => {
      jasmine.clock().install();
      // debounceTime compares scheduler time (Date.now) too.
      jasmine.clock().mockDate(new Date('2026-12-08T15:00:00Z'));
      const c = fixture.componentInstance;
      c.sessionId.set(30);
      const refresh = spyOn(c, 'refreshSession');
      const progress = (session_id: number) =>
        actions$.next(receivedNotification({ notification: { id: 1, type: 'service_session.progress', title: '', body: '', data: { session_id, event_type: 'cancelled' }, is_read: false, created_at: '' } as never }));
      progress(31);
      jasmine.clock().tick(400);
      expect(refresh).not.toHaveBeenCalled();
      // Several deliveries in a row: one reload after the burst.
      progress(30);
      progress(30);
      progress(30);
      expect(refresh).not.toHaveBeenCalled();
      jasmine.clock().tick(400);
      expect(refresh).toHaveBeenCalledTimes(1);
      jasmine.clock().uninstall();
    });

    it('sin motivo de bloqueo (nada servido o ya cancelado desde la orden) abre el diálogo', () => {
      const c = withAccount('draft', [
        { id: 1, product_name: 'Gaseosa' },
        { id: 2, product_name: 'Cerveza', delivered_at: '2026-12-08T15:00:00Z', cancelled_at: '2026-12-08T15:05:00Z' },
      ]);
      c.onHeaderAction('cancel-session');
      expect(toast.warning).not.toHaveBeenCalled();
      expect(c.showCancelModal()).toBeTrue();
    });
  });
});

describe('ServiceSessionPageComponent — QUI-1170 layout (real template)', () => {
  let fixture: ComponentFixture<ServiceSessionPageComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ServiceSessionPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 'x' })), snapshot: { queryParamMap: convertToParamMap({}) } } },
        { provide: Router, useValue: { getCurrentNavigation: () => null, navigate: () => Promise.resolve(true), events: of() } },
        { provide: HttpClient, useValue: {} },
        { provide: ServiceStationsService, useValue: {} },
        { provide: StoreOrdersService, useValue: {} },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: (id: number) => afterCharge(id), recoverCharge: () => Promise.resolve() } },
        { provide: ServiceRegistryService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: AuthFacade, useValue: { userRoles: signal([]), userPermissions: signal([]) } },
        // QUI-1192: the items panel reads the kitchen mode (physical / virtual) from the store settings.
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota'), settings: signal(null) } },
        { provide: Actions, useValue: new Actions(EMPTY) },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP'), format: (v: number) => String(v), loadCurrency: () => Promise.resolve() } },
      ],
    })
      // The products modal is covered by its own spec; here only its place in the page matters.
      .overrideComponent(ServiceSessionPageComponent, { remove: { imports: [AddItemsModalComponent] }, add: { schemas: [NO_ERRORS_SCHEMA] } })
      .compileComponents();
    fixture = TestBed.createComponent(ServiceSessionPageComponent);
  });

  afterEach(() => fixture.destroy());

  it('shows customer and payments in the side panel and the items, with their note pill, in the other panel', async () => {
    const c = fixture.componentInstance;
    c.loading.set(false);
    c.loadError.set(null);
    c.session.set({ id: 30, status: 'open', station_id: 1, customer_name: 'Ana Pérez' } as never);
    c.order.set({
      id: 200,
      order_number: 'SVC-200',
      grand_total: '70000',
      subtotal_amount: '70000',
      remaining_balance: '20000',
      notes: 'Cliente frecuente',
      order_items: [
        { id: 1, product_id: 5, product_name: 'Lavado', quantity: 1, unit_price: 50000, total_price: 50000, item_type: 'service', notes: 'Sin cera' },
        { id: 2, product_id: 8, product_name: 'Ambientador', quantity: 1, unit_price: 20000, total_price: 20000, item_type: 'physical' },
      ],
      payments: [{ id: 9, amount: '50000', state: 'succeeded', store_payment_method: { display_name: 'Efectivo' } }],
    } as never);
    fixture.detectChanges();
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    const side = el.querySelector('[data-testid="session-side-panel"]')!;
    const items = el.querySelector('[data-testid="session-items-panel"]')!;
    expect(side.querySelector('[data-testid="session-customer"]')).not.toBeNull();
    expect(side.querySelector('[data-testid="session-payments-summary"]')?.textContent).toContain('Efectivo');
    expect(items.querySelector('[data-testid="session-items"]')?.textContent).toContain('Lavado');
    expect(items.querySelector('[data-testid="item-note"]')?.textContent).toContain('Sin cera');
    expect(items.querySelector('[data-testid="order-note"]')?.textContent).toContain('Cliente frecuente');
    expect(items.querySelector('[data-testid="open-add-items"]')).not.toBeNull();
    expect(el.querySelector('app-add-items-modal')).not.toBeNull();
  });
});


describe('ServiceSessionPageComponent — QUI-1169 r2 charge with a held anticipo', () => {
  let fixture: ComponentFixture<ServiceSessionPageComponent>;
  let ordersApi: jasmine.SpyObj<Pick<StoreOrdersService, 'flowPayOrder'>>;
  let toast: jasmine.SpyObj<Pick<ToastService, 'success' | 'error' | 'info'>>;

  beforeEach(async () => {
    ordersApi = jasmine.createSpyObj('StoreOrdersService', ['flowPayOrder']);
    ordersApi.flowPayOrder.and.returnValue(of({}) as never);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    await TestBed.configureTestingModule({
      imports: [ServiceSessionPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 'x' })), snapshot: { queryParamMap: convertToParamMap({}) } } },
        { provide: Router, useValue: { getCurrentNavigation: () => null, navigate: () => Promise.resolve(true) } },
        { provide: HttpClient, useValue: {} },
        { provide: ServiceStationsService, useValue: jasmine.createSpyObj('ServiceStationsService', ['getSession']) },
        { provide: StoreOrdersService, useValue: ordersApi },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: (id: number) => afterCharge(id), recoverCharge: () => Promise.resolve() } },
        { provide: ServiceRegistryService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: AuthFacade, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota'), settings: signal(null), tipPolicy: signal({ manualEnabled: false, suggested: null }) } },
        { provide: Actions, useValue: new Actions(EMPTY) },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP'), format: (v: number) => String(v) } },
      ],
    })
      .overrideComponent(ServiceSessionPageComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    fixture = TestBed.createComponent(ServiceSessionPageComponent);
  });

  afterEach(() => fixture.destroy());

  /** Consumption of 500.000 in a draft account, anticipo held of `held`, abonos already paid of `paid`. */
  const setup = (held: number, total = 500000, paid = 0): ServiceSessionPageComponent => {
    const c = fixture.componentInstance;
    c.session.set({ id: 30, charge: { total, paid, deposit_held: held, due: 0, deposit_leftover: 0, lines: [] } } as never);
    c.order.set({ id: 9, order_number: 'S-9', state: 'draft', grand_total: total, subtotal_amount: total, remaining_balance: total - paid });
    return c;
  };
  const submit = (amount: number) =>
    ({ amount, storePaymentMethodId: 3, methodType: 'card', mode: 'contado', method: { id: '3', name: 'Datáfono', type: 'card', icon: 'credit-card', enabled: true } }) as never;

  it('an anticipo alone does not open the editable abono mode: the modal gets the net balance and the anticipo apart', () => {
    const c = setup(200000);
    expect(c.payHasPartial()).toBeFalse();
    expect(c.payHeldDeposit()).toBe(200000);
    expect(c.payBalance()).toBe(300000);
  });

  it('charging the net balance does not send an amount (the backend applies the anticipo and charges the rest)', () => {
    const c = setup(200000);
    c.onPaymentSubmitted(submit(300000));
    expect(ordersApi.flowPayOrder).toHaveBeenCalledTimes(1);
    const dto = ordersApi.flowPayOrder.calls.mostRecent().args[1] as { amount?: number };
    expect(dto.amount).toBeUndefined();
  });

  it('refuses a partial amount on the draft session account instead of recording it as the whole balance', () => {
    const c = setup(200000, 500000, 100000);
    expect(c.payHasPartial()).toBeTrue();
    c.onPaymentSubmitted(submit(100000));
    expect(ordersApi.flowPayOrder).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it('when the anticipo covers the whole account the balance to charge is 0', () => {
    const c = setup(500000, 300000);
    expect(c.payBalance()).toBe(0);
    expect(c.payHeldDeposit()).toBe(300000);
    expect(c.payHasPartial()).toBeFalse();
  });

  it('no regression: without anticipo or abonos the account is charged as before (no amount, no abono mode)', () => {
    const c = setup(0);
    expect(c.payHasPartial()).toBeFalse();
    expect(c.payBalance()).toBe(500000);
    c.onPaymentSubmitted(submit(500000));
    const dto = ordersApi.flowPayOrder.calls.mostRecent().args[1] as { amount?: number };
    expect(dto.amount).toBeUndefined();
  });

  it('cobrar la cuenta pide el ticket de venta una vez, con la orden', () => {
    afterCharge.calls.reset();
    const c = setup(0);
    spyOn(c, 'refreshSession');
    ordersApi.flowPayOrder.and.returnValue(of({ payment: {} }) as never);
    c.onPaymentSubmitted(submit(500000));
    expect(afterCharge).toHaveBeenCalledOnceWith(9);
  });

  it('un cobro rechazado no pide el ticket', () => {
    afterCharge.calls.reset();
    const c = setup(0);
    ordersApi.flowPayOrder.and.returnValue(throwError(() => ({ message: 'Caja cerrada', cause: { status: 409 } })));
    c.onPaymentSubmitted(submit(500000));
    expect(afterCharge).not.toHaveBeenCalled();
  });

  it('si se pierde la respuesta del cobro, pide el ticket igual', () => {
    afterCharge.calls.reset();
    const c = setup(0);
    ordersApi.flowPayOrder.and.returnValue(throwError(() => ({ message: 'Sin red', cause: { status: 0 } })));
    c.onPaymentSubmitted(submit(500000));
    expect(afterCharge).toHaveBeenCalledOnceWith(9);
  });

  // QUI-1362 — la cuenta de $100.000 vuelve con la propina de $10.000 del cobro anulado.
  describe('propina de un cobro anulado', () => {
    const charge = (extra: Record<string, unknown>) => {
      const c = setup(0, 110000);
      c.order.update((order) => ({ ...order!, subtotal_amount: 100000, tip_amount: 10000 }));
      c.onPaymentSubmitted({ ...(submit(110000) as object), ...extra } as never);
      return ordersApi.flowPayOrder.calls.mostRecent().args[1] as { tip_amount?: number; amount?: number };
    };

    it('«Quitar propina» envía 0 para que el servidor la descuente', () => {
      const dto = charge({ removesPriorTip: true });
      expect(dto.tip_amount).toBe(0);
      expect(dto.amount).toBeUndefined();
    });

    it('una propina nueva la reemplaza', () => {
      (TestBed.inject(StoreSettingsFacade) as unknown as { tipPolicy: unknown }).tipPolicy = signal({ manualEnabled: true, suggested: null });
      expect(charge({ tip: 4000, tipType: 'fixed', tipValue: 4000 }).tip_amount).toBe(4000);
    });

    it('si no se toca, no envía propina y se cobra la que ya trae la cuenta', () => {
      expect('tip_amount' in charge({})).toBeFalse();
    });
  });
});

describe('ServiceStationsService — ticket al liquidar el anticipo', () => {
  it('liquidar pide el ticket de la cuenta; consultar la liquidación no', () => {
    const ticket = jasmine.createSpy('afterCharge');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: HttpClient,
          useValue: { get: () => of({ data: { order_id: 9 } }), post: () => of({ data: { order_id: 9, applied: '50000.00' } }) },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: ticket, recoverCharge: () => Promise.resolve() } },
      ],
    });
    const service = TestBed.inject(ServiceStationsService);
    service.getSettlement(30).subscribe();
    expect(ticket).not.toHaveBeenCalled();
    service.settleDeposit(30, { request_id: 'r-1' }).subscribe();
    expect(ticket).toHaveBeenCalledOnceWith(9);
  });
});

describe('ServiceStationsService — ticket al liquidar', () => {
  it('pide el ticket solo si la liquidación aplicó dinero', () => {
    let data: unknown;
    afterCharge.calls.reset();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: HttpClient, useValue: { post: () => of({ data }) } },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: (id: number) => afterCharge(id), recoverCharge: () => Promise.resolve() } },
        { provide: CurrencyFormatService, useValue: {} },
      ],
    });
    const service = TestBed.inject(ServiceStationsService);
    const settle = (result: object) => {
      data = result;
      service.settleDeposit(30, { request_id: 'r' }).subscribe();
    };

    settle({ order_id: 200, applied: '0.00' });
    settle({ order_id: 200, already_settled: true });
    settle({ order_id: 200, applied: '5000.00', no_ticket: true });
    expect(afterCharge).not.toHaveBeenCalled();
    settle({ order_id: 200, applied: '5000.00' });
    expect(afterCharge).toHaveBeenCalledOnceWith(200);
  });

  it('«Finalizar» y «Dejar por cobrar» lo piden solo si el cierre aplicó el anticipo', () => {
    let data: unknown;
    afterCharge.calls.reset();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: HttpClient, useValue: { post: () => of({ data }), patch: () => of({ data }) } },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: (id: number) => afterCharge(id), recoverCharge: () => Promise.resolve() } },
        { provide: CurrencyFormatService, useValue: {} },
      ],
    });
    const service = TestBed.inject(ServiceStationsService);

    data = { id: 30, status: 'closed' };
    service.closeSession(30).subscribe();
    service.closeSessionPending(30).subscribe();
    expect(afterCharge).not.toHaveBeenCalled();
    data = { id: 30, status: 'closed', order_id: 200, applied: 50000 };
    service.closeSession(30).subscribe();
    expect(afterCharge).toHaveBeenCalledOnceWith(200);
  });
});
