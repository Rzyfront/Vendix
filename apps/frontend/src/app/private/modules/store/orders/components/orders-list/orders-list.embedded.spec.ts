import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { ActivatedRoute, convertToParamMap, Router } from '@angular/router';
import { NEVER, Observable, of, Subject, throwError } from 'rxjs';
import {
  ORDERS_LIST_EMBEDDED,
  ORDERS_LIVE_WINDOW_MS,
  OrdersListComponent,
} from './orders-list.component';
import { StoreOrdersService } from '../../services/store-orders.service';
import { OrderPrintService } from '../../services/order-print.service';
import { OrdersListSseService } from '../../services/orders-list-sse.service';
import { KitchenTicketsService } from '../../../restaurant-ops/kds/services/kitchen-tickets.service';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { TablesService } from '../../../restaurant-ops/tables/services/tables.service';
import { ServiceStationsService } from '../../../reservations/components/service-stations/service-stations.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DialogService, ToastService } from '../../../../../../shared/components/index';

describe('OrdersListComponent incrustado (QUI-1328)', () => {
  let fixture: ComponentFixture<OrdersListComponent>;
  let component: OrdersListComponent;
  let getOrders: jasmine.Spy;
  let navigate: jasmine.Spy;
  let toast: jasmine.SpyObj<ToastService>;
  let sse: {
    lastRelevantEvent: ReturnType<typeof signal<unknown>>;
    lastCreatedEvent: ReturnType<typeof signal<unknown>>;
    hydrationEvents: ReturnType<typeof signal<unknown[]>>;
    recoveredConnection: ReturnType<typeof signal<number>>;
    listChanged: ReturnType<typeof signal<number>>;
    connect: jasmine.Spy;
    disconnect: jasmine.Spy;
  };

  const row = (id: number, pending = 1000) => ({
    id,
    order_number: `ORD-${id}`,
    state: 'processing',
    grand_total: 1000,
    net_total: 1000,
    pending_balance: pending,
    order_items: [],
  });
  const page = (rows: unknown[], total = rows.length): Observable<unknown> =>
    of({ data: { data: rows, pagination: { total } } });
  const lastQuery = () => getOrders.calls.mostRecent().args[0];
  const chips = (): HTMLButtonElement[] =>
    Array.from(fixture.nativeElement.querySelectorAll('[data-testid="orders-quick-filter"]'));
  /** Un evento del stream y la ventana que junta la ráfaga. */
  const liveEvent = (times = 1): void => {
    for (let i = 0; i < times; i++) {
      sse.listChanged.update((n) => n + 1);
      TestBed.tick();
    }
    jasmine.clock().tick(ORDERS_LIVE_WINDOW_MS + 1);
    TestBed.tick();
  };

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-20T12:00:00.000Z'));
    localStorage.setItem(
      'vendix_sales_filters_5',
      JSON.stringify({ status: ['cancelled'] }),
    );
    getOrders = jasmine
      .createSpy('getOrders')
      // Copia: `_filters` se muta después de cada llamada.
      .and.callFake(() => page([row(1), row(2)]));
    navigate = jasmine.createSpy('navigate');
    toast = jasmine.createSpyObj('ToastService', ['info', 'success', 'error', 'warning']);
    sse = {
      lastRelevantEvent: signal<unknown>(null),
      lastCreatedEvent: signal<unknown>(null),
      hydrationEvents: signal<unknown[]>([]),
      recoveredConnection: signal(0),
      listChanged: signal(7),
      connect: jasmine.createSpy('connect'),
      disconnect: jasmine.createSpy('disconnect'),
    };
    TestBed.configureTestingModule({
      imports: [OrdersListComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ORDERS_LIST_EMBEDDED, useValue: true },
        {
          provide: StoreOrdersService,
          useValue: {
            getOrders: (q: object) => getOrders({ ...q }),
            getOrderById: () => NEVER,
          },
        },
        { provide: OrderPrintService, useValue: {} },
        { provide: KitchenTicketsService, useValue: {} },
        { provide: KitchenTicketPrintService, useValue: {} },
        { provide: ServiceStationsService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: toast },
        {
          provide: CurrencyFormatService,
          useValue: { currencySymbol: signal('$'), format: (v: number) => `$ ${v}` },
        },
        { provide: HttpClient, useValue: { get: () => of({ data: [] }) } },
        {
          provide: TablesService,
          useValue: { getFloorMap: () => of([{ id: 3, name: 'Mesa 3' }]) },
        },
        {
          provide: AuthFacade,
          useValue: {
            isRestaurant: signal(true),
            isServiceIndustry: signal(false),
            isModuleVisible: () => true,
            userStore: signal({ id: 5 }),
          },
        },
        {
          // La URL es del Panel principal: sus params no son filtros de órdenes.
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(convertToParamMap({ status: 'draft' })) },
        },
        { provide: Router, useValue: { navigate } },
        { provide: OrdersListSseService, useValue: sse },
      ],
    });
    fixture = TestBed.createComponent(OrdersListComponent);
    component = fixture.componentInstance;
    TestBed.tick();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    jasmine.clock().uninstall();
    localStorage.removeItem('vendix_sales_filters_5');
  });

  it('siempre es tabla, nunca tarjetas, y ninguna columna se oculta por ancho', () => {
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('app-table')).not.toBeNull();
    expect(el.querySelector('app-responsive-data-view')).toBeNull();
    expect(el.querySelector('app-item-list')).toBeNull();
    expect(el.querySelector('.table-scrollable')).not.toBeNull();
    expect(component.embeddedColumns().map((c) => c.label)).toEqual([
      'Orden', 'Cliente', 'Mesa', 'Estado', 'Total', 'Saldo',
    ]);
    expect(component.embeddedColumns().every((c) => c.priority === 1)).toBeTrue();
  });

  it('no lee ni escribe la URL, ni usa o pisa los filtros fijados en Órdenes', () => {
    expect(getOrders).toHaveBeenCalledTimes(1);
    expect(lastQuery().status).toBeUndefined();
    component.onSearchChange('ana');
    component.onFilterChange({ channel: ['pos'] });
    component.clearFilters();
    expect(navigate).not.toHaveBeenCalled();
    expect(localStorage.getItem('vendix_sales_filters_5')).toContain('cancelled');
  });

  it('«Sin pagar» y «Para enviar» usan los filtros del backend, uno a la vez, con su conteo', () => {
    expect(chips().map((c) => c.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Todas (2)', 'Sin pagar', 'Para enviar',
    ]);
    getOrders.and.callFake(() => page([row(1)], 9));
    chips()[1].click();
    TestBed.tick();
    expect(lastQuery()).toEqual(
      jasmine.objectContaining({ pending_balance: true, dispatchable: undefined, page: 1 }),
    );
    expect(chips()[1].textContent).toContain('(9)');
    expect(chips()[1].getAttribute('aria-pressed')).toBe('true');

    chips()[2].click();
    TestBed.tick();
    expect(lastQuery()).toEqual(
      jasmine.objectContaining({ pending_balance: undefined, dispatchable: true }),
    );

    chips()[0].click();
    expect(lastQuery()).toEqual(
      jasmine.objectContaining({ pending_balance: undefined, dispatchable: undefined }),
    );
  });

  it('un evento en vivo relee la tabla con el chip activo, sin «Cargando»', () => {
    component.setQuickFilter('unpaid');
    TestBed.tick();
    getOrders.calls.reset();
    const reply = new Subject<unknown>();
    getOrders.and.returnValue(reply);

    liveEvent(3); // ráfaga: una sola relectura
    expect(getOrders).toHaveBeenCalledTimes(1);
    expect(lastQuery().pending_balance).toBeTrue();
    expect(component.loading()).toBeFalse();

    // La orden 1 se pagó: sale de «Sin pagar» y baja el conteo.
    reply.next({ data: { data: [row(2)], pagination: { total: 1 } } });
    TestBed.tick();
    expect(component.orders().map((o) => o.id)).toEqual([2]);
    expect(chips()[1].textContent).toContain('(1)');
  });

  it('entrar con eventos previos no relee; una orden creada no avisa dos veces', () => {
    jasmine.clock().tick(ORDERS_LIVE_WINDOW_MS + 1);
    expect(getOrders).toHaveBeenCalledTimes(1);
    sse.lastCreatedEvent.set({ data: { order_id: 9 } });
    TestBed.tick();
    expect(sse.lastCreatedEvent()).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('un evento durante una carga visible se relee al terminar', () => {
    const visible = new Subject<unknown>();
    getOrders.and.returnValue(visible);
    component.setQuickFilter('to_ship');
    getOrders.calls.reset();
    liveEvent();
    expect(getOrders).not.toHaveBeenCalled();

    getOrders.and.callFake(() => page([row(5)]));
    visible.next({ data: { data: [], pagination: { total: 0 } } });
    expect(getOrders).toHaveBeenCalledTimes(1);
    expect(component.orders().map((o) => o.id)).toEqual([5]);
  });

  it('una relectura vieja no pisa el filtro que se acaba de elegir', () => {
    const stale = new Subject<unknown>();
    getOrders.and.returnValue(stale);
    liveEvent();
    getOrders.and.callFake(() => page([row(8)]));
    component.setQuickFilter('unpaid');
    stale.next({ data: { data: [row(1)], pagination: { total: 1 } } });
    expect(component.orders().map((o) => o.id)).toEqual([8]);
  });

  it('si la relectura falla conserva lo visible, sin avisos', () => {
    getOrders.and.returnValue(throwError(() => new Error('offline')));
    liveEvent();
    expect(component.orders().length).toBe(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('si la página visible se vacía en vivo muestra la última que queda', () => {
    getOrders.and.callFake(() => page([row(1)], 45));
    component.onPageChange(3);
    getOrders.and.callFake((q: { page: number }) =>
      q.page === 3 ? page([], 40) : page([row(4)], 40),
    );
    liveEvent();
    expect(lastQuery().page).toBe(2);
    expect(component.orders().map((o) => o.id)).toEqual([4]);
  });

  it('abre un solo stream y lo cierra al salir; al reconectar relee', () => {
    expect(sse.connect).toHaveBeenCalledTimes(1);
    getOrders.calls.reset();
    sse.recoveredConnection.set(1);
    TestBed.tick();
    expect(getOrders).toHaveBeenCalledTimes(1);
    fixture.destroy();
    expect(sse.disconnect).toHaveBeenCalledTimes(1);
  });
});
