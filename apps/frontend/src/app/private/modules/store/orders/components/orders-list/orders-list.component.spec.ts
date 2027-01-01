import { ComponentFixture, DeferBlockState, TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal, type WritableSignal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, Router } from '@angular/router';
import { NEVER, of, throwError } from 'rxjs';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { OrdersListComponent } from './orders-list.component';
import { StoreOrdersService } from '../../services/store-orders.service';
import { DispatchNotesService } from '../../../dispatch-notes/services/dispatch-notes.service';
import { RepartosService } from '../../../../store-delivery/services/repartos.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { OrderPrintService } from '../../services/order-print.service';
import { OrdersListSseService } from '../../services/orders-list-sse.service';
import { KitchenTicketsService } from '../../../restaurant-ops/kds/services/kitchen-tickets.service';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { TablesService } from '../../../restaurant-ops/tables/services/tables.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { CANCEL_REASON_PRESETS } from '../../../../../../shared/constants/cancel-reasons.constant';
import { DialogService, ToastService, ResponsiveDataViewComponent, TableAction } from '../../../../../../shared/components/index';
import { ItemListComponent } from '../../../../../../shared/components/item-list/item-list.component';
import { TableComponent } from '../../../../../../shared/components/table/table.component';
import { OrderPaymentSealsReader } from '../../../payment-center/components/order-payment-seal/order-payment-seal.component';
import { Order, OrderState } from '../../interfaces/order.interface';
import { OrderDispatchFlowComponent } from '../order-dispatch-flow/order-dispatch-flow.component';
import type { DispatchMethod } from '../dispatch-method-selector-modal/dispatch-method-selector-modal.component';

describe('OrdersListComponent semantic mobile actions', () => {
  let fixture: ComponentFixture<OrdersListComponent>, component: OrdersListComponent;
  let service: { updateOrderStatus: jasmine.Spy; exportOrders: jasmine.Spy }, print: { printOrder: jasmine.Spy };
  let dialog: { confirm: jasmine.Spy; prompt: jasmine.Spy }, toast: { error: jasmine.Spy; success: jasmine.Spy; warning: jasmine.Spy };
  const order = (state: OrderState = 'created', canCancel = true): Order => ({
    id: 12, order_number: 'ORD-12', state, list_state: state,
    cancellation_policy: { can_cancel: canCancel, can_cancel_payment: canCancel, reason_code: null }, net_total: 123456,
  } as Order);
  const extra = (label = 'Cocina'): TableAction => ({
    label: () => label, icon: 'flame', action: jasmine.createSpy(label), show: () => true,
  });

  beforeEach(async () => {
    service = { updateOrderStatus: jasmine.createSpy('updateOrderStatus').and.returnValue(of({})), exportOrders: jasmine.createSpy('exportOrders') };
    print = { printOrder: jasmine.createSpy('printOrder').and.returnValue(Promise.resolve()) };
    dialog = {
      confirm: jasmine.createSpy('confirm').and.resolveTo(true),
      prompt: jasmine.createSpy('prompt').and.resolveTo('Demora: esperó mucho'),
    };
    toast = { error: jasmine.createSpy('error'), success: jasmine.createSpy('success'), warning: jasmine.createSpy('warning') };
    await TestBed.configureTestingModule({
      imports: [OrdersListComponent], providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: service },
        // Los inyecta el flujo de «Enviar» al abrirse.
        { provide: RepartosService, useValue: {} }, { provide: DispatchNotesService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { dispatch: signal(null), settings: signal(null) } },
        { provide: OrderPrintService, useValue: print },
        { provide: KitchenTicketsService, useValue: { fireOrderItems: jasmine.createSpy('fireOrderItems').and.returnValue(NEVER) } },
        { provide: KitchenTicketPrintService, useValue: { printAfterFire: jasmine.createSpy('printAfterFire') } },
        { provide: DialogService, useValue: dialog }, { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { format: (value: number) => `$ ${value}` } },
        { provide: HttpClient, useValue: { get: () => of({ data: [] }) } },
        { provide: TablesService, useValue: { getFloorMap: () => of([]) } },
        { provide: AuthFacade, useValue: { isRestaurant: signal(false), isServiceIndustry: signal(false), userStore: signal(null) } },
        { provide: ActivatedRoute, useValue: { queryParamMap: NEVER } },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        { provide: OrdersListSseService, useValue: {
          lastRelevantEvent: signal(null), lastCreatedEvent: signal(null),
          hydrationEvents: signal([]), recoveredConnection: signal(0), connect() {}, disconnect() {},
        } },
      ],
    }).overrideComponent(OrderDispatchFlowComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    }).overrideComponent(OrdersListComponent, {
      set: { imports: [ResponsiveDataViewComponent], schemas: [NO_ERRORS_SCHEMA] },
    }).compileComponents();
    fixture = TestBed.createComponent(OrdersListComponent); component = fixture.componentInstance;
    spyOn(component, 'loadOrders');
  });
  afterEach(() => TestBed.resetTestingModule());

  function core(): TableAction[] { return [component.sendAction, component.printAction, component.cancelAction]; }
  async function render(): Promise<void> { component.orders.set([order()]); await fixture.whenStable(); }

  it('V8: los títulos de la tabla están en español', () => {
    expect(component.columns().map((column) => column.label)).toEqual([
      'Orden', 'Cliente', 'Canal', 'Estado', 'Neto actual', 'Saldo', 'Fecha',
    ]);
  });

  it('QUI-1520: la orden con sello se tiñe y muestra la columna «Pago»; las demás siguen igual', async () => {
    const seal = { payment_ref: 'p', score: 12, alert: null, validated_at: null };
    const read = spyOn(TestBed.inject(OrderPaymentSealsReader), 'read').and.returnValue(of(new Map([
      [12, { ...seal, order_id: 12, status: 'validated' as const }],
      [13, { ...seal, order_id: 13, status: 'possible_fraud' as const }],
    ])));
    component.orders.set([order(), { ...order(), id: 13 } as Order, { ...order(), id: 14 } as Order]);
    await fixture.whenStable();

    expect(read).toHaveBeenCalled();
    expect(component.columns().map((column) => column.label)).toEqual([
      'Orden', 'Cliente', 'Canal', 'Estado', 'Pago', 'Neto actual', 'Saldo', 'Fecha',
    ]);
    expect(component.columns().find((column) => column.key === 'payment_seal')?.template).toBeDefined();
    expect(component.cardConfig().extraTemplate).toBeDefined();
    expect([12, 13, 14].map((id) => component.rowClassFn({ id }, 0))).toEqual([
      'order-row--validated', 'order-row--fraud', undefined,
    ]);
  });

  it('desktop preserves named core order and identity alongside extras', () => {
    const expectedCore = core();
    const desktopCore = component.actions.filter((action) => expectedCore.includes(action));
    expect(desktopCore).toEqual(expectedCore);
    desktopCore.forEach((action, i) => expect(action).toBe(expectedCore[i]));
  });
  it('mobile keeps named core first, and preserves every extra', () => {
    const expectedCore = core();
    const extras = component.actions.filter((action) => !expectedCore.includes(action));
    const mobile = component.mobileActions();
    expect(mobile.slice(0, 3)).toEqual(expectedCore);
    expectedCore.forEach((action, i) => expect(mobile[i]).toBe(action));
    expect(mobile.slice(3)).toEqual(extras);
    extras.forEach((action, i) => expect(mobile[i + 3]).toBe(action));
  });
  it('a prepended kitchen-shaped extra follows core without losing Cancelar', () => {
    const kitchen = extra(); component.actions = [kitchen, ...core()];
    expect(component.mobileActions()).toEqual([...core(), kitchen]);
    expect(component.mobileActions()[2]).toBe(component.cancelAction);
    expect(component.actions[0]).toBe(kitchen);
  });
  it('retains every extra', () => {
    const a = extra('A'), b = extra('B'), c = extra('C'); component.actions = [a, ...core(), b, c];
    expect(component.mobileActions()).toEqual([...core(), a, b, c]);
  });
  it('selects by object identity even when desktop is reordered and labels/icons collide', () => {
    const kitchen = extra('Cancelar orden'); kitchen.icon = 'x-circle';
    component.sendAction.label = () => 'Traducido'; component.printAction.label = 'Traducido';
    component.cancelAction.label = 'Traducido';
    component.actions = [kitchen, component.cancelAction, component.printAction, component.sendAction];
    expect(component.mobileActions()).toEqual([...core(), kitchen]);
    expect(component.actions[0]).toBe(kitchen);
  });
  it('does not duplicate core objects already present among extras', () => {
    const kitchen = extra(); component.actions = [component.cancelAction, kitchen, ...core()];
    expect(component.mobileActions()).toEqual([...core(), kitchen]);
  });
  for (const state of ['created', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded'] as OrderState[]) {
    it(`preserves ${state} print visibility and authoritative cancellation policy`, () => {
      expect(component.printAction.show!(order(state))).toBe(!['cancelled', 'refunded'].includes(state));
      expect(component.cancelAction.show!(order(state, true))).toBeTrue();
      expect(component.cancelAction.show!(order(state, false))).toBeFalse();
    });
  }
  it('missing cancellation policy hides the action and blocks a forced callback', async () => {
    const item = order(); delete item.cancellation_policy;
    expect(component.cancelAction.show!(item)).toBeFalse();
    await component.cancelOrder(item);
    expect(dialog.prompt).not.toHaveBeenCalled(); expect(service.updateOrderStatus).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });
  it('tocar la fila abre el detalle una vez y no cambia el estado', () => {
    const emitted = jasmine.createSpy('viewOrder'); component.viewOrder.subscribe(emitted);
    component.handleViewOrder('12');
    expect(emitted).toHaveBeenCalledOnceWith('12'); expect(service.updateOrderStatus).not.toHaveBeenCalled();
  });
  it('print callback invokes the original printer exactly once', async () => {
    const item = order(); await component.printAction.action(item);
    expect(print.printOrder).toHaveBeenCalledOnceWith(item); expect(service.updateOrderStatus).not.toHaveBeenCalled();
  });
  it('«Exportar» descarga un Excel y, si el servidor lo rechaza, dice el motivo en español', async () => {
    const save = spyOn(TestBed.inject(ReportDownloadService), 'save');
    const file = new Blob(['x']);
    service.exportOrders.and.returnValue(of(file));
    component.exportOrders();
    expect(save).toHaveBeenCalledOnceWith(file, { base: 'ordenes' });

    service.exportOrders.and.returnValue(throwError(() => new HttpErrorResponse({
      status: 422,
      error: new Blob([JSON.stringify({ error_code: 'ORD_EXPORT_TOO_LARGE' })], { type: 'application/json' }),
    })));
    component.exportOrders();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(save).toHaveBeenCalledTimes(1);
    expect(toast.error.calls.mostRecent().args[0]).toContain('máximo 10.000');
  });
  it('print failure preserves its existing actionable error', async () => {
    print.printOrder.and.returnValue(Promise.reject(Error('offline')));
    await component.printAction.action(order());
    expect(toast.error).toHaveBeenCalledTimes(1); expect(service.updateOrderStatus).not.toHaveBeenCalled();
  });
  it('confirmed mobile cancel uses one status update and one refresh, not a second action path', async () => {
    const refresh = jasmine.createSpy('refresh'); component.refresh.subscribe(refresh);
    await component.cancelAction.action(order());
    expect(dialog.prompt).toHaveBeenCalledTimes(1);
    expect(service.updateOrderStatus).toHaveBeenCalledOnceWith('12', 'cancelled', 'Demora: esperó mucho');
    expect(component.loadOrders).toHaveBeenCalledTimes(1); expect(refresh).toHaveBeenCalledTimes(1);
  });
  it('QUI-1349: pide el motivo con la misma lista y no cancela sin él', async () => {
    await component.cancelOrder(order());
    expect(dialog.prompt.calls.mostRecent().args[0].suggestions).toBe(CANCEL_REASON_PRESETS);
    service.updateOrderStatus.calls.reset();
    dialog.prompt.and.resolveTo('  ');
    await component.cancelOrder(order());
    expect(service.updateOrderStatus).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnceWith('El motivo debe tener al menos 3 caracteres');
  });
  it('QUI-1349: el camino con nota crédito guarda el mismo motivo', async () => {
    service.updateOrderStatus.and.returnValue(throwError(() => ({
      error: { error_code: 'ORD_CANCEL_CREDIT_NOTE_REQUIRED_001', details: { invoice_number: 'FE-12' } },
    })));
    const flowCancelOrder = jasmine.createSpy('flowCancelOrder').and.returnValue(of({}));
    Object.assign(service, { flowCancelOrder });
    await component.cancelOrder(order());
    await fixture.whenStable();
    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    expect(flowCancelOrder).toHaveBeenCalledOnceWith('12', { reason: 'Demora: esperó mucho', issueCreditNote: true });
  });
  it('antes de cancelar dice cuánto se le pedirá a Wompi, solo si se pagó por Wompi', async () => {
    dialog.prompt.and.resolveTo(undefined);
    await component.cancelOrder({ ...order(), wompi_money: 60000 });
    expect(dialog.prompt.calls.mostRecent().args[0].message).toContain('Le pediremos a Wompi que devuelva $ 60000');
    await component.cancelOrder(order());
    expect(dialog.prompt.calls.mostRecent().args[0].message).not.toContain('Wompi');
  });
  it('QUI-1151: a cancellation from the list shows each backend notice, and none when there is nothing to warn', async () => {
    const notice = 'La reserva BKG-7 tiene un anticipo: cancélala desde Reservas.';
    service.updateOrderStatus.and.returnValue(of({ success: true, data: { id: 12, state: 'cancelled', warnings: [notice] } }));
    await component.cancelAction.action(order());
    expect(toast.success).toHaveBeenCalledOnceWith('Orden cancelada exitosamente');
    expect(toast.warning).toHaveBeenCalledOnceWith(notice, undefined, 10000);
    expect(component.loadOrders).toHaveBeenCalledTimes(1);

    toast.warning.calls.reset(); toast.success.calls.reset();
    service.updateOrderStatus.and.returnValue(of({ success: true, data: { id: 12, state: 'cancelled' } }));
    await component.cancelAction.action(order());
    expect(toast.success).toHaveBeenCalledOnceWith('Orden cancelada exitosamente');
    expect(toast.warning).not.toHaveBeenCalled();
  });
  it('dismissed confirmation never issues a status update', async () => {
    dialog.prompt.and.resolveTo(undefined); await component.cancelAction.action(order());
    expect(service.updateOrderStatus).not.toHaveBeenCalled(); expect(component.loadOrders).not.toHaveBeenCalled();
  });
  it('production template passes desktop order unchanged and mobile core first', async () => {
    const kitchen = extra(); component.actions = [kitchen, ...core()]; await render();
    const table = fixture.debugElement.query(By.directive(TableComponent)).componentInstance as TableComponent;
    const cards = fixture.debugElement.query(By.directive(ItemListComponent)).componentInstance as ItemListComponent;
    expect(table.actions()).toBe(component.actions);
    expect(cards.actions()).toBe(component.mobileActions());
    // «Enviar» se oculta: esta orden no es despachable.
    expect(cards.getMenuActions(order())).toEqual([component.printAction, component.cancelAction, kitchen]);
  });
  it('production card cancel click does not also trigger view and preserves single PATCH', async () => {
    const viewed = jasmine.createSpy('viewed'); component.viewOrder.subscribe(viewed); await render();
    const cards = fixture.debugElement.query(By.directive(ItemListComponent));
    cards.query(By.css('.row-actions-trigger')).nativeElement.click(); await fixture.whenStable();
    cards.query(By.css('.row-actions-item--danger')).nativeElement.click(); await fixture.whenStable();
    expect(service.updateOrderStatus).toHaveBeenCalledOnceWith('12', 'cancelled', 'Demora: esperó mucho'); expect(viewed).not.toHaveBeenCalled();
  });

  describe('QUI-1460 — «Enviar» en el listado', () => {
    const sendable = (over: Partial<Order> = {}): Order => ({ ...order('processing'), can_send: true, ...over });
    /** Opciones del «⋯» de la primera fila: etiquetas visibles, con el menú ya cerrado. */
    async function menuLabels(view: typeof ItemListComponent | typeof TableComponent): Promise<string[]> {
      const host = fixture.debugElement.query(By.directive(view));
      const trigger = host.query(By.css('.row-actions-trigger')).nativeElement as HTMLButtonElement;
      trigger.click(); await fixture.whenStable();
      const labels = host.queryAll(By.css('.row-actions-label')).map((el) => el.nativeElement.textContent.trim());
      trigger.click(); await fixture.whenStable();
      return labels;
    }
    async function show(row: Order, methods: DispatchMethod[] = ['with-note']): Promise<void> {
      fixture.componentRef.setInput('dispatchMethods', methods);
      component.orders.set([row]);
      await fixture.whenStable();
    }

    it('sale con su texto en órdenes despachables, y el ojito ya no está', async () => {
      await show(sendable());
      expect(await menuLabels(ItemListComponent)).toContain('Enviar');
      // El cuerpo de la tabla espera a entrar en pantalla (`@defer (on viewport)`).
      for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
      expect(await menuLabels(TableComponent)).toContain('Enviar');
      expect(fixture.nativeElement.textContent).not.toContain('Ver detalle');
    });

    it('no sale si el servidor dice que no, si ya cambió de estado o sin forma de despacho', async () => {
      await show(sendable({ can_send: false }));
      expect(await menuLabels(ItemListComponent)).not.toContain('Enviar');
      await show(sendable({ state: 'shipped' }));
      expect(await menuLabels(ItemListComponent)).not.toContain('Enviar');
      await show(sendable(), []);
      expect(await menuLabels(ItemListComponent)).not.toContain('Enviar');
    });

    it('un doble toque abre un solo envío; al terminar relee la página en silencio', async () => {
      // La orden ya no se puede enviar: el flujo avisa y se cierra solo.
      const getOrderById = jasmine.createSpy('getOrderById').and.returnValue(of(sendable({ can_send: false })));
      Object.assign(service, { getOrderById });
      const stats = jasmine.createSpy('stats'); component.statsChanged.subscribe(stats);
      const viewed = jasmine.createSpy('viewed'); component.viewOrder.subscribe(viewed);
      await show(sendable());
      const closed = new Promise<void>((resolve) => component.statsChanged.subscribe(() => resolve()));
      void component.sendOrder(sendable());
      void component.sendOrder(sendable());
      expect(component.sendAction.disabled!(sendable())).toBeTrue();
      await closed;
      expect(getOrderById).toHaveBeenCalledTimes(1);
      expect(toast.warning).toHaveBeenCalledTimes(1);
      expect(component.loadOrders).toHaveBeenCalledOnceWith({ silent: true });
      expect(stats).toHaveBeenCalledTimes(1);
      expect(component.sendingOrderId()).toBeNull();
      expect(viewed).not.toHaveBeenCalled();
    });

    it('la tarjeta se abre también con Tab y Enter', async () => {
      const viewed = jasmine.createSpy('viewed'); component.viewOrder.subscribe(viewed);
      await show(sendable());
      const card = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('.item-card')!;
      expect(card.tabIndex).toBe(0);
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      expect(viewed).toHaveBeenCalledOnceWith('12');
      // Enter sobre un botón de adentro es del botón, no de la tarjeta.
      card.querySelector('.row-actions-trigger')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(viewed).toHaveBeenCalledTimes(1);
    });
  });

  it('QUI-1386: el filtro «Mesa» conserva el orden que manda el servidor', () => {
    component.tables.set([
      { id: 2, name: 'Mesa 2' }, { id: 10, name: 'Mesa 10' }, { id: 1, name: 'Mesa 1' },
    ] as never);
    const filter = component.filterConfigs().find((config) => config.key === 'table_id');
    expect(filter?.options?.map((option) => option.label))
      .toEqual(['Todas las Mesas', 'Mesa 2', 'Mesa 10', 'Mesa 1']);
  });

  describe('QUI-1314 — «Sin pagar»', () => {
    const filters = () => (component as unknown as { _filters: { pending_balance?: boolean; page?: number } })._filters;
    const navigatedParams = (): Record<string, unknown> => {
      const router = TestBed.inject(Router) as unknown as { navigate: jasmine.Spy };
      return router.navigate.calls.mostRecent().args[1].queryParams;
    };

    it('el botón filtra por saldo pendiente, vuelve a la página 1 y lo deja en la URL; otro toque lo quita', () => {
      filters().page = 3;
      component.togglePendingBalance();
      expect(component.pendingBalanceFilter()).toBeTrue();
      expect(filters().pending_balance).toBeTrue();
      expect(filters().page).toBe(1);
      expect(component.loadOrders).toHaveBeenCalledTimes(1);
      expect(navigatedParams()['pending_balance']).toBe('true');
      expect(component.hasFilters()).toBeTrue();

      component.togglePendingBalance();
      expect(component.pendingBalanceFilter()).toBeFalse();
      expect(filters().pending_balance).toBeUndefined();
      expect(navigatedParams()['pending_balance']).toBeNull();
      expect(component.hasFilters()).toBeFalse();
    });

    it('«Limpiar filtros» también lo quita', () => {
      component.togglePendingBalance();
      component.clearFilters();
      expect(component.pendingBalanceFilter()).toBeFalse();
      expect(filters().pending_balance).toBeUndefined();
      expect(navigatedParams()['pending_balance']).toBeNull();
    });

    it('la tarjeta muestra mesa o estación, solo la que tenga la orden', () => {
      const auth = TestBed.inject(AuthFacade) as unknown as Record<string, WritableSignal<boolean>>;
      auth['isRestaurant'].set(true);
      auth['isServiceIndustry'].set(true);
      component.tables.set([{ id: 3, name: 'Mesa 3' } as never]);
      component.hasStations.set(true);
      const shown = (item: object) =>
        component.cardConfig().detailKeys!
          .filter((d) => d.show?.(item) ?? true)
          .map((d) => d.label)
          .filter((label) => label === 'Mesa' || label === 'Estación');
      expect(shown({ mesa: 'Mesa 3', estacion: null })).toEqual(['Mesa']);
      expect(shown({ mesa: null, estacion: 'Silla 1' })).toEqual(['Estación']);
      expect(shown({ mesa: 'Mesa 3', estacion: 'Silla 1' })).toEqual(['Mesa']);
      expect(shown({ mesa: null, estacion: null })).toEqual([]);
    });

    it('la fila y la tarjeta muestran lo que falta por cobrar, o «—» si no debe nada', () => {
      const column = component.columns().find((c) => c.key === 'pending_balance');
      expect(column?.label).toBe('Saldo');
      expect(column?.transform?.(30000)).toBe('$ 30000');
      expect(column?.transform?.(0)).toBe('—');
      expect(column?.cellClass?.(30000)).toContain('text-warning');
      expect(column?.cellClass?.(0)).not.toContain('text-warning');

      const detail = component.cardConfig().detailKeys?.find((d) => d.key === 'pending_balance');
      expect(detail?.label).toBe('Saldo');
      expect(detail?.transform?.(12500)).toBe('$ 12500');
      expect(detail?.transform?.(null)).toBe('—');
    });
  });
});
