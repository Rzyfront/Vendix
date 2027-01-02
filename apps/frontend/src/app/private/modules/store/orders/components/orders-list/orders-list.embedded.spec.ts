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
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { OrdersListSseService } from '../../services/orders-list-sse.service';
import { KitchenTicketsService } from '../../../restaurant-ops/kds/services/kitchen-tickets.service';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { TablesService } from '../../../restaurant-ops/tables/services/tables.service';
import { ServiceStationsService } from '../../../reservations/components/service-stations/service-stations.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { STORE_TIMEZONE } from '../../../../../../shared/services/store-timezone.token';
import { HOME_PANEL_ID } from '../../../dashboard/home-panels/home-panel-memory.service';
import { DialogService, TableColumn, ToastService } from '../../../../../../shared/components/index';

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
        { provide: HOME_PANEL_ID, useValue: 'my_restaurant' },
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
            userId: signal(1),
          },
        },
        {
          // La URL es del Panel principal: sus params no son filtros de órdenes.
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(convertToParamMap({ status: 'draft' })) },
        },
        { provide: Router, useValue: { navigate } },
        { provide: OrdersListSseService, useValue: sse },
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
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

  it('QUI-1520: el Panel principal no pide ni muestra sellos de pago', () => {
    expect(component.seals().size).toBe(0);
    expect(component.embeddedColumns().some((c) => c.key === 'payment_seal')).toBeFalse();
    expect(component.rowClassFn({ id: 1 }, 0)).toBeUndefined();
  });

  it('siempre es tabla, nunca tarjetas, y ninguna columna se oculta por ancho', () => {
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('app-table')).not.toBeNull();
    expect(el.querySelector('app-responsive-data-view')).toBeNull();
    expect(el.querySelector('app-item-list')).toBeNull();
    expect(el.querySelector('.table-scrollable')).not.toBeNull();
    expect(component.embeddedColumns().map((c) => c.label)).toEqual([
      'Orden', 'Fecha', 'Cliente', 'Canal', 'Mesa', 'Estado', 'Total',
    ]);
    // QUI-1553 — Ventas conserva su Saldo.
    expect(component.columns().some((c) => c.key === 'pending_balance')).toBeTrue();
    expect(component.embeddedColumns().every((c) => c.priority === 1)).toBeTrue();
  });

  it('QUI-1553: código corto, mesa sin zona y «Consumidor Final» sin cliente', () => {
    getOrders.and.callFake(() =>
      page([
        {
          ...row(1),
          order_number: 'POS-2026-0766',
          table_sessions: [{ id: 1, table: { id: 3, name: 'Mesa 4', zone: 'Terraza' } }],
        },
      ]),
    );
    component.loadOrders();
    const order = component.orders()[0] as unknown as Record<string, unknown>;
    const shown = (columns: TableColumn[], key: string): unknown => {
      const column = columns.find((c) => c.key === key)!;
      return column.transform ? column.transform(order[key], order) : order[key];
    };
    expect(shown(component.embeddedColumns(), 'order_number')).toBe('0766');
    expect(shown(component.embeddedColumns(), 'mesa')).toBe('Mesa 4');
    expect(shown(component.embeddedColumns(), 'customer_name')).toBe('Consumidor Final');
    // Ventas los muestra como siempre.
    expect(shown(component.columns(), 'order_number')).toBe('POS-2026-0766');
    expect(shown(component.columns(), 'mesa')).toBe('Mesa 4 (Terraza)');
  });

  it('muestra la fecha corta en 24 h con la hora de la tienda y el canal de venta', () => {
    const text = (key: string, value: unknown) =>
      component.embeddedColumns().find((column) => column.key === key)!.transform!(value, {});
    // 22:21 UTC = 17:21 en Bogotá.
    expect(text('created_at', '2026-06-15T22:21:00.000Z')).toBe('15/06/26 17:21');
    expect(text('created_at', '2026-12-26T11:00:00.000Z')).toBe('26/12/26 06:00');
    expect(text('created_at', 'no es fecha')).toBe('—');
    expect(text('created_at', null)).toBe('—');
    expect(text('channel', 'pos')).toBe('POS');
    expect(text('channel', 'ecommerce')).toBe('Online');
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

  it('QUI-1555: arranca en «24H», se ve en el filtro y se puede cambiar', () => {
    expect(lastQuery().date_range).toBe('last24h');
    expect(component.filterValues()).toEqual(
      jasmine.objectContaining({
        date_range_start: '2026-12-19T07:00',
        date_range_end: '2026-12-20T07:00',
        date_range_preset: 'last24h',
      }),
    );
    expect(component.hasFilters()).toBeTrue();
    liveEvent();
    expect(lastQuery().date_range).toBe('last24h');
    // Otro filtro no lo congela en unas horas fijas.
    component.onFilterChange({ ...component.filterValues(), channel: ['pos'] });
    expect(lastQuery().date_range).toBe('last24h');
    component.onFilterChange({ date_range: 'today' });
    expect(lastQuery().date_range).toBe('today');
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

  it('al cambiar rápido de chip descarta la respuesta vieja, también si falla', () => {
    for (const settle of [
      (r: Subject<unknown>) => r.next({ data: { data: [row(1)], pagination: { total: 1 } } }),
      (r: Subject<unknown>) => r.error(new Error('offline')),
    ]) {
      const slow = new Subject<unknown>();
      getOrders.and.returnValue(slow);
      component.setQuickFilter('unpaid');
      const current = new Subject<unknown>();
      getOrders.and.returnValue(current);
      component.setQuickFilter('all');

      settle(slow);
      expect(component.loading()).toBeTrue();
      expect(toast.error).not.toHaveBeenCalled();

      current.next({ data: { data: [row(8), row(9)], pagination: { total: 2 } } });
      expect(component.loading()).toBeFalse();
      expect(component.orders().map((o) => o.id)).toEqual([8, 9]);
      expect(component.totalItems()).toBe(2);
    }
  });

  it('con eventos seguidos y red lenta hay una sola relectura en vuelo, se aplica y luego otra', () => {
    getOrders.calls.reset();
    const first = new Subject<unknown>();
    getOrders.and.returnValue(first);
    liveEvent();
    liveEvent();
    liveEvent();
    expect(getOrders).toHaveBeenCalledTimes(1);

    const second = new Subject<unknown>();
    getOrders.and.returnValue(second);
    first.next({ data: { data: [row(3)], pagination: { total: 1 } } });
    expect(component.orders().map((o) => o.id)).toEqual([3]);
    expect(getOrders).toHaveBeenCalledTimes(2);

    second.error(new Error('offline'));
    getOrders.and.callFake(() => page([row(4)]));
    liveEvent();
    expect(getOrders).toHaveBeenCalledTimes(3);
    expect(component.orders().map((o) => o.id)).toEqual([4]);
  });

  describe('orden por título', () => {
    const header = (label: string): HTMLElement =>
      Array.from<HTMLElement>(fixture.nativeElement.querySelectorAll('thead th')).find(
        (th) => th.textContent?.trim() === label,
      )!;
    const tap = (label: string): void => {
      header(label).click();
      TestBed.tick();
    };
    const sort = (): unknown[] => [lastQuery().sort_by, lastQuery().sort_order];

    it('«Cliente» no ordena: no pide nada ni deja la lista cargando', () => {
      expect(header('Cliente').classList).not.toContain('sortable-header');
      tap('Cliente');
      expect(getOrders).toHaveBeenCalledTimes(1);
      expect(component.loading()).toBeFalse();
    });

    it('«Estado» pasa por ascendente, descendente y de vuelta a lo más reciente', () => {
      const table = fixture.nativeElement.querySelector('app-table');
      tap('Estado');
      expect(sort()).toEqual(['state', 'asc']);
      tap('Estado');
      expect(sort()).toEqual(['state', 'desc']);
      tap('Estado');
      expect(sort()).toEqual(['created_at', 'desc']);
      expect(fixture.nativeElement.querySelector('app-table')).toBe(table);
    });

    it('«Limpiar» también quita el orden, en la consulta y en la tabla', () => {
      tap('Orden');
      tap('Orden');
      expect(sort()).toEqual(['order_number', 'desc']);
      component.clearFilters();
      TestBed.tick();
      expect(sort()).toEqual(['created_at', 'desc']);
      tap('Orden');
      expect(sort()).toEqual(['order_number', 'asc']);
    });

    it('si la lista quedó vacía y vuelve, la tabla retoma el orden pedido', () => {
      tap('Orden');
      getOrders.and.callFake(() => page([]));
      component.setQuickFilter('unpaid');
      TestBed.tick();
      expect(fixture.nativeElement.querySelector('app-table')).toBeNull();
      getOrders.and.callFake(() => page([row(1)]));
      component.setQuickFilter('all');
      TestBed.tick();
      expect(sort()).toEqual(['order_number', 'asc']);
      tap('Orden');
      expect(sort()).toEqual(['order_number', 'desc']);
    });
  });

  it('un rechazo del backend (200 con success:false) avisa y no bloquea la lista', () => {
    spyOn(console, 'error');
    getOrders.and.returnValue(of({ success: false, message: 'error' }));
    component.setQuickFilter('unpaid');
    expect(component.loading()).toBeFalse();
    expect(toast.error).toHaveBeenCalledOnceWith(
      'No se pudieron cargar las órdenes. Intenta de nuevo.',
    );
    getOrders.and.callFake(() => page([row(6)]));
    component.setQuickFilter('all');
    expect(component.orders().map((o) => o.id)).toEqual([6]);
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

  describe('medidas de la mitad angosta', () => {
    const el = (): HTMLElement => fixture.nativeElement;
    const lines = (node: Element): number => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return new Set(Array.from(range.getClientRects(), (r) => Math.round(r.top))).size;
    };
    const cells = (column: number): HTMLElement[] =>
      Array.from(el().querySelectorAll(`tbody td:nth-child(${column}) .cell-content`));

    // Karma carga como global la hoja sin encapsular del listado de la
    // organización (`.bg-surface { width: 100% }`, `* { overflow-x: hidden }`);
    // el panel de la tienda no la trae y deformaría las medidas.
    let foreign: CSSStyleSheet[] = [];
    const isForeign = (sheet: CSSStyleSheet): boolean =>
      Array.from(sheet.cssRules).some(
        (rule) =>
          rule instanceof CSSStyleRule &&
          rule.selectorText === '.bg-surface' &&
          rule.style.width === '100%',
      );

    const LONG_NAME = 'Distribuidora Internacional de Alimentos del Caribe S.A.S.';

    beforeEach(async () => {
      getOrders.and.callFake(() =>
        page(
          Array.from({ length: 20 }, (_, i) => ({
            ...row(i + 1, 1250000),
            order_number: `ORD-2026-00${i + 10}`,
            net_total: 1250000,
            users: { legal_name: LONG_NAME },
          })),
          60,
        ),
      );
      foreign = Array.from(document.styleSheets).filter(isForeign);
      for (const sheet of foreign) sheet.disabled = true;
      component.loadOrders();
      const currency = TestBed.inject(CurrencyFormatService) as unknown as {
        format: (v: number) => string;
      };
      currency.format = () => '$1.250.000';
      // 398 px: una mitad de «Mi restaurante» con la ventana en 1024 px. Fijo en
      // pantalla: `app-table` pinta sus filas al ser visible (`@defer (on
      // viewport)`) y en la corrida completa queda bajo lo que dejan otros specs.
      Object.assign(el().style, {
        position: 'fixed', top: '0', left: '0', width: '398px', height: '420px',
      });
      TestBed.tick();
      for (let i = 0; i < 60 && cells(1).length === 0; i++) {
        await new Promise((done) => requestAnimationFrame(done));
        TestBed.tick();
      }
    });

    afterEach(() => {
      for (const sheet of foreign) sheet.disabled = false;
    });

    it('orden, fecha, cliente y total van en una línea, el total a la derecha; cede Cliente', () => {
      expect(cells(1).length).toBe(20);
      for (const column of [1, 2, 3, 7]) {
        for (const cell of cells(column)) expect(lines(cell)).toBe(1);
      }
      const total = cells(7)[0];
      expect(total.textContent?.trim()).toBe('$1.250.000');
      expect(total.scrollWidth).toBeLessThanOrEqual(total.clientWidth);
      expect(getComputedStyle(total).textAlign).toBe('right');
      expect(getComputedStyle(total).fontVariantNumeric).toContain('tabular-nums');
      const client = cells(3)[0];
      expect(client.textContent?.trim()).toBe(LONG_NAME);
      expect(client.scrollWidth).toBeGreaterThan(client.clientWidth);
      expect(getComputedStyle(client).textOverflow).toBe('ellipsis');
    });

    it('QUI-1553: en media pantalla de portátil cabe y el número de mesa se lee entero', async () => {
      await document.fonts.load('12px Inter');
      const mesas = ['Mesa 4', 'Mesa 24', 'Mesa 48', 'Mesa 120'];
      getOrders.and.callFake(() =>
        page(
          mesas.map((name, i) => ({
            ...row(i + 1, 1250000),
            order_number: `POS-2026-076${i}`,
            created_at: '2026-12-26T11:00:00.000Z',
            state: 'pending_payment',
            channel: 'whatsapp',
            net_total: 1250000,
            users: { legal_name: LONG_NAME },
            table_sessions: [{ id: i + 1, table: { id: i + 1, name, zone: 'Terraza' } }],
          })),
        ),
      );
      component.loadOrders();
      // (1366 − menú 200 − márgenes 32 − separación 12) / 2, menos los bordes.
      el().style.width = '559px';
      TestBed.tick();
      const text = (cell: Element): string | undefined => cell.textContent?.trim();
      expect(cells(5).map(text)).toEqual(mesas);
      const badges = Array.from(el().querySelectorAll('tbody tr:first-child .status-badge'));
      expect(badges.map(text)).toEqual(['WhatsApp', 'Pago Pendiente']);
      for (const cell of cells(5)) {
        expect(lines(cell)).toBe(1);
        expect(cell.scrollWidth).withContext(text(cell)!).toBeLessThanOrEqual(cell.clientWidth);
      }
      const scroller = el().querySelector<HTMLElement>('.table-container')!;
      expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
    });

    it('QUI-1554: las celdas son compactas y dejan aire entre columnas, más si sobra ancho', () => {
      const td = getComputedStyle(cells(1)[0].closest('td')!);
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      expect(parseFloat(td.paddingTop)).toBeCloseTo(0.375 * rem, 1);
      // 398 y 559 px: 9 px entre columnas; con ancho de sobra, 16 px.
      for (const [width, side] of [['398px', 0.28125], ['559px', 0.28125], ['837px', 0.5]] as const) {
        el().style.width = width;
        // `app-table` anima los cambios de sus celdas: se mide el valor final.
        void getComputedStyle(cells(1)[0].closest('td')!).paddingLeft;
        for (const animation of el().getAnimations({ subtree: true })) {
          if (animation instanceof CSSTransition) animation.finish();
        }
        for (const cell of Array.from(
          el().querySelectorAll('thead th, tbody tr:first-child td'),
          (node) => getComputedStyle(node),
        )) {
          expect(parseFloat(cell.paddingLeft)).withContext(width).toBeCloseTo(side * rem, 1);
          expect(cell.paddingRight).withContext(width).toBe(cell.paddingLeft);
        }
      }
    });

    it('QUI-1554: «Consumidor Final» se lee entero en portátil aunque haya una orden «Online»', async () => {
      await document.fonts.load('12px Inter');
      getOrders.and.callFake(() =>
        page(
          ['pos', 'ecommerce'].map((channel, i) => ({
            ...row(i + 1, 125000),
            order_number: `POS-2026-076${i}`,
            created_at: '2026-12-26T11:00:00.000Z',
            state: 'finished',
            channel,
            net_total: 125000,
            table_sessions: [{ id: i + 1, table: { id: i + 1, name: 'Mesa 12' } }],
          })),
        ),
      );
      const currency = TestBed.inject(CurrencyFormatService) as unknown as {
        format: (v: number) => string;
      };
      currency.format = () => '$125.000';
      component.loadOrders();
      el().style.width = '559px';
      TestBed.tick();
      // `app-table` anima el relleno de celdas y etiquetas: se mide el valor final.
      void el().offsetWidth;
      for (const animation of el().getAnimations({ subtree: true })) {
        if (animation instanceof CSSTransition) animation.finish();
      }
      const badges = Array.from(el().querySelectorAll('tbody td:nth-child(4) .status-badge'));
      expect(badges.map((badge) => badge.textContent?.trim())).toEqual(['POS', 'Online']);
      expect(cells(3).length).toBe(2);
      for (const cell of cells(3)) {
        expect(cell.textContent?.trim()).toBe('Consumidor Final');
        expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth);
      }
    });

    it('ordenar vuelve arriba sin quitar las filas de la pantalla', () => {
      const scroller = el().querySelector<HTMLElement>('.table-container')!;
      scroller.scrollTop = 300;
      getOrders.and.returnValue(new Subject<unknown>());
      el().querySelector<HTMLElement>('thead th')!.click();
      TestBed.tick();
      expect(scroller.isConnected).toBeTrue();
      expect(scroller.scrollTop).toBe(0);
      expect(cells(1).length).toBe(20);
    });

    it('un solo contenedor se desplaza en los dos ejes y los títulos quedan fijos', () => {
      const scroller = el().querySelector<HTMLElement>('.table-container')!;
      const top = scroller.getBoundingClientRect().top;
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
      expect(scroller.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        el().getBoundingClientRect().bottom,
      );
      scroller.scrollTop = 300;
      expect(scroller.scrollTop).toBe(300);
      expect(
        Math.abs(el().querySelector('thead th')!.getBoundingClientRect().top - top),
      ).toBeLessThanOrEqual(2);
      // Ningún ancestro dentro del listado se desplaza también.
      for (let p = scroller.parentElement!; p !== el(); p = p.parentElement!) {
        expect(p.scrollHeight).toBeLessThanOrEqual(p.clientHeight + 1);
      }
    });

    it('la barra queda en una línea, con todos los controles del mismo alto', () => {
      const bar = el().querySelector('[data-testid="orders-embedded-bar"]')!;
      const controls = [
        ...chips(),
        bar.querySelector('.inputsearch-wrapper')!,
        ...Array.from(bar.querySelectorAll('.options-dropdown-trigger')),
      ].map((node) => node.getBoundingClientRect());
      expect(controls.length).toBe(6);
      expect(new Set(controls.map((r) => Math.round(r.height))).size).toBe(1);
      expect(new Set(controls.map((r) => Math.round(r.top))).size).toBe(1);
      expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
    });

    it('en tablet el panel de Filtros se ancla a la derecha y no se sale', () => {
      Object.assign(el().style, { left: 'auto', right: '0' });
      spyOnProperty(window, 'innerWidth', 'get').and.returnValue(800);
      el().querySelector<HTMLElement>('.filters-trigger')!.click();
      TestBed.tick();
      const panel = el().querySelector<HTMLElement>('.filters-dropdown')!;
      expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(
        el().getBoundingClientRect().right,
      );
      expect(panel.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    });
  });

  describe('al cambiar de módulo y volver', () => {
    const comeBack = (): void => {
      TestBed.tick();
      fixture.destroy();
      getOrders.calls.reset();
      fixture = TestBed.createComponent(OrdersListComponent);
      component = fixture.componentInstance;
      TestBed.tick();
    };

    it('sigue con chip, búsqueda, filtros, orden y página, en una sola carga', () => {
      getOrders.and.callFake(() => page([row(1)], 90));
      component.setQuickFilter('to_ship');
      component.onSearchChange('ana');
      component.onFilterChange({ channel: ['pos'], date_range: 'today' });
      component.onSort({ column: 'order_number', direction: 'asc' });
      component.onPageChange(3);
      const before = lastQuery();
      comeBack();

      expect(getOrders).toHaveBeenCalledTimes(1);
      expect(lastQuery()).toEqual(before);
      expect(lastQuery()).toEqual(
        jasmine.objectContaining({
          dispatchable: true,
          search: 'ana',
          channel: ['pos'],
          date_range: 'today',
          sort_by: 'order_number',
          sort_order: 'asc',
          page: 3,
        }),
      );
      expect(chips()[2].getAttribute('aria-pressed')).toBe('true');
      expect(component.searchTerm()).toBe('ana');
      expect(component.filterValues()['channel']).toEqual(['pos']);
    });

    it('«Limpiar» también se recuerda', () => {
      component.setQuickFilter('unpaid');
      component.clearFilters();
      comeBack();
      expect(component.quickFilter()).toBe('all');
      expect(component.hasFilters()).toBeFalse();
      expect(lastQuery().date_range).toBeUndefined();
    });

    it('si la página recordada ya no existe muestra la última que queda', () => {
      getOrders.and.callFake(() => page([row(1)], 90));
      component.onPageChange(5);
      getOrders.and.callFake((q: { page: number }) => page(q.page > 2 ? [] : [row(1)], 25));
      comeBack();
      expect(lastQuery().page).toBe(2);
      expect(component.orders().length).toBe(1);
      expect(component.loading()).toBeFalse();
    });
  });
});
