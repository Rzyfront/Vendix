import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import { DatePipe, NgClass, NgTemplateOutlet } from '@angular/common';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { EMPTY, NEVER } from 'rxjs';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { ProviderNamePipe } from '../../../../../../shared/pipes/provider-name/provider-name.pipe';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { OrderDetailSseService } from '../../services/order-detail-sse.service';
import { OrderDetailsPageComponent } from './order-details-page.component';
import { PanelClockPipe } from '../../../../../../shared/pipes/panel-clock.pipe';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

/** QUI-1368 — «Entregar» aparece solo cuando la Barra marca listo. */
describe('OrderDetailsPageComponent — «Entregar» en vivo', () => {
  const kitchenChange = signal(0);
  const printCorrection = jasmine.createSpy('printCorrection');
  const order = (canDeliver: boolean, over: Record<string, unknown> = {}) => ({
    id: 1596,
    order_number: 'ORD-1596',
    state: 'processing',
    grand_total: '5000.00',
    payments: [],
    available_actions: [],
    order_items: [
      {
        id: 1,
        product_id: 10,
        product_name: 'Cerveza',
        quantity: 1,
        unit_price: '5000.00',
        total_price: '5000.00',
        products: { product_type: 'physical' },
        fulfillment_destination: 'stock',
        available_actions: canDeliver ? [{ code: 'deliver', enabled: true }] : [],
      },
    ],
    ...over,
  });

  beforeEach(() => {
    kitchenChange.set(0);
    jasmine.clock().install().mockDate(); // debounceTime mira la hora además del temporizador
    TestBed.configureTestingModule({
      imports: [OrderDetailsPageComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: Actions, useValue: EMPTY },
        {
          provide: Store,
          useValue: { dispatch: () => undefined, select: () => NEVER, pipe: () => NEVER, selectSignal: () => signal(null) },
        },
        { provide: DialogService, useValue: {} },
        { provide: MenuFilterService, useValue: { industryAllowsModule: () => false } },
        {
          provide: AuthFacade,
          useValue: {
            getCurrentUser: () => null,
            hasPermission: () => false,
            isAdmin: () => true,
            isOwner: () => true,
            isRestaurant: () => false,
            storeIndustries: () => [],
            userPermissions: () => [],
            userRoles: () => ['owner'],
          },
        },
        {
          provide: StoreSettingsFacade,
          useValue: {
            dispatch: () => undefined,
            pos: () => null,
            receipts: () => null,
            settings: () => null,
            timezone: () => 'America/Bogota',
            tipPolicy: () => null,
          },
        },
        { provide: SaleTicketAutoPrintService, useValue: { checkPending: () => Promise.resolve() } },
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: () => false, isHybridKitchen: () => false, canPrintTickets: () => false, printCorrection } },
        {
          provide: OrderDetailSseService,
          useValue: { connect: () => undefined, disconnect: () => undefined, lastRelevantEvent: signal(null), kitchenChange },
        },
      ],
    });
    TestBed.overrideComponent(OrderDetailsPageComponent, {
      set: {
        imports: [
          BadgeComponent,
          CdkConnectedOverlay,
          CdkOverlayOrigin,
          CurrencyPipe,
          DatePipe,
          PanelClockPipe,
          PanelDatePipe,
          IconComponent,
          NgClass,
          NgTemplateOutlet,
          ProviderNamePipe,
          TooltipComponent,
        ],
        schemas: [NO_ERRORS_SCHEMA],
      },
    });
  });
  afterEach(() => jasmine.clock().uninstall());

  it('QUI-1512 — la nota de la orden se guarda y su corrección se imprime', () => {
    printCorrection.calls.reset();
    const { page } = open();
    page.openOrderNoteEditor();
    page.noteEditorText.set(' todo sin sal ');
    page.saveItemNote();
    const request = TestBed.inject(HttpTestingController).expectOne((r) =>
      r.url.endsWith('/store/orders/1596/flow/notes'),
    );
    expect(request.request.method).toBe('PATCH');
    expect(request.request.body).toEqual({ notes: 'todo sin sal' });
    const correction_document_ids = ['90:correction:details:7'];
    request.flush({ success: true, data: { id: 1596, notes: 'todo sin sal', correction_document_ids } });
    expect(printCorrection).toHaveBeenCalledOnceWith(correction_document_ids);
    expect(page.noteEditorOpen()).toBeFalse();
  });

  it('QUI-1512 — con la orden ya entregada avisa que cocina no recibe la nota', () => {
    const success = spyOn(TestBed.inject(ToastService), 'success');
    const warning = spyOn(TestBed.inject(ToastService), 'warning');
    const save = (state: string, status: string, over: Record<string, unknown> = {}) => {
      success.calls.reset();
      warning.calls.reset();
      const { page } = open();
      const [item] = order(false).order_items;
      page.order.set(order(false, {
        state,
        order_items: [{ ...item, kitchen_ticket_items: [{ kitchen_ticket_id: 90, status }] }],
        ...over,
      }) as never);
      page.openOrderNoteEditor();
      page.noteEditorText.set('sin sal');
      page.saveItemNote();
      TestBed.inject(HttpTestingController)
        .expectOne((r) => r.url.endsWith('/flow/notes'))
        .flush({ success: true, data: { id: 1596, notes: 'sin sal' } });
      return [success.calls.count(), warning.calls.count()];
    };
    expect(save('delivered', 'delivered')).toEqual([0, 1]);
    expect(save('delivered', 'ready')).toEqual([1, 0]); // sigue en la pantalla de cocina
    expect(save('processing', 'delivered')).toEqual([1, 0]);
    // QUI-1518 — solo salió una hoja con productos que no se preparan.
    expect(save('delivered', '', { order_items: [], kitchen_paper_ticket_ids: [91] })).toEqual([0, 1]);
  });

  it('QUI-1512 — el detalle dice qué líneas van «Para llevar»', () => {
    const t = open();
    const label = () => t.row()!.querySelector('[data-testid="order-item-takeaway"]');
    expect(label()).toBeNull();
    const [item] = order(false).order_items;
    t.page.order.set(order(false, { order_items: [{ ...item, is_takeaway: true }] }) as never);
    t.paint();
    expect(label()!.textContent).toContain('Para llevar');
  });

  function open() {
    const fixture = TestBed.createComponent(OrderDetailsPageComponent);
    const page = fixture.componentInstance;
    const http = TestBed.inject(HttpTestingController);
    page.orderId = '1596';
    page.isLoading.set(false);
    page.order.set(order(false) as never);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return {
      page,
      /** `waiting` = aún no se puede entregar. */
      deliver: () =>
        el.querySelector('[data-testid="order-item-deliver-toggle"]')!.getAttribute('data-delivery'),
      row: () => el.querySelector('[data-testid="order-item-row"]'),
      notify: () => {
        kitchenChange.update((n) => n + 1);
        fixture.detectChanges();
      },
      wait: () => {
        jasmine.clock().tick(300);
        return http.match((r) => /\/orders\/1596$/.test(r.url));
      },
      paint: () => fixture.detectChanges(),
    };
  }

  it('varios avisos seguidos hacen una sola lectura, sin tapar la pantalla', () => {
    const t = open();
    expect(t.row()).not.toBeNull();
    expect(t.deliver()).toBe('waiting');
    expect(t.wait().length).toBe(0);

    t.notify();
    t.notify();
    const reads = t.wait();
    expect(reads.length).toBe(1);
    expect(t.page.isLoading()).toBeFalse();
    reads[0].flush({ success: true, data: order(true) });
    t.paint();
    expect(t.deliver()).toBe('deliverable');
    expect(t.page.order()!.grand_total).toBe(5000);
  });

  it('QUI-1507: «Imprimir comanda» pone primero la hoja de los platos', () => {
    const t = open();
    const [item] = order(false).order_items;
    t.page.order.set(order(false, {
      order_items: [{ ...item, kitchen_ticket_items: [{ kitchen_ticket_id: 90, status: 'delivered' }] }],
      kitchen_paper_ticket_ids: [91, 90],
    }) as never);
    expect(t.page.printableTicketIds()).toEqual([90, 91]);
  });

  it('una lectura vieja no pisa la orden que cambió mientras tanto: vuelve a leer', () => {
    const t = open();
    t.notify();
    const [stale] = t.wait();
    t.page.order.set(order(false, { state: 'finished' }) as never);
    stale.flush({ success: true, data: order(true) });
    expect(t.page.order()!.state).toBe('finished');
    const again = t.wait();
    expect(again.length).toBe(1);
    again[0].flush({ success: true, data: order(false, { state: 'finished' }) });
    expect(t.wait().length).toBe(0);
  });

  it('si la lectura falla, la orden queda como estaba y el siguiente aviso funciona', () => {
    const t = open();
    t.notify();
    t.wait()[0].flush('x', { status: 500, statusText: 'error' });
    expect(t.page.order()!.id).toBe(1596);
    t.notify();
    t.wait()[0].flush({ success: true, data: order(true) });
    t.paint();
    expect(t.deliver()).toBe('deliverable');
  });

  it('si la lectura falla, reintenta sola aunque no llegue otro aviso', () => {
    const t = open();
    t.notify();
    t.wait()[0].flush('x', { status: 503, statusText: 'error' });
    expect(t.wait().length).toBe(0);
    jasmine.clock().tick(2000);
    const [retry] = t.wait();
    retry.flush({ success: true, data: order(true) });
    t.paint();
    expect(t.deliver()).toBe('deliverable');
  });

  it('con una carga general en curso espera a que termine y lee una sola vez', () => {
    const t = open();
    t.page.isLoading.set(true);
    t.notify();
    expect(t.wait().length).toBe(0);
    expect(t.wait().length).toBe(0);
    t.page.isLoading.set(false);
    t.paint();
    expect(t.wait().length).toBe(1);
  });

  it('releer la orden no cambia el origen de «Cambiar mesa» si la mesa es la misma', () => {
    const t = open();
    const seated = (tableId: number) =>
      order(false, { table_sessions: [{ table_id: tableId, table: { name: `Mesa ${tableId}`, zone: 'Sala' } }] }) as never;
    t.page.order.set(seated(4));
    const before = t.page.assignTableSource();
    t.page.order.set(seated(4));
    expect(t.page.assignTableSource()).toBe(before);
    t.page.order.set(seated(5));
    expect(t.page.assignTableSource()!.id).toBe(5);
  });

  /** QUI-1396 — el tope de 5 UVT se pide una vez y solo si puede haber aviso. */
  describe('aviso de 5 UVT', () => {
    const big = (over: Record<string, unknown> = {}) => order(false, { grand_total: 300000, ...over });
    const limit = { enforced: true, uvt_value: 50000, uvt_limit: 5, limit_cop: 250000, year: 2026 };

    function visit(value: Record<string, unknown>, isLive: boolean) {
      const t = open();
      const http = TestBed.inject(HttpTestingController);
      t.page.order.set(value as never);
      http
        .match((r) => r.url.includes('emission-status'))
        .forEach((r) => r.flush({ success: true, data: { is_live: isLive } }));
      t.paint();
      return { ...t, asked: () => http.match((r) => r.url.includes('uvt-threshold')) };
    }

    it('una venta sin factura sobre el tope avisa, con una sola consulta', () => {
      const t = visit(big(), true);
      const asked = t.asked();
      expect(asked.length).toBe(1);
      expect(t.page.uvtInvoiceNotice()).toBeFalse();
      asked[0].flush({ success: true, data: limit });
      expect(t.page.uvtInvoiceNotice()).toBeTrue();
      t.page.order.set(big({ grand_total: 250000 }) as never);
      t.paint();
      expect(t.page.uvtInvoiceNotice()).toBeFalse();
      expect(t.asked().length).toBe(0);
    });

    it('sin facturación en vivo no consulta', () => {
      expect(visit(big(), false).asked().length).toBe(0);
    });

    it('cancelada o ya facturada no consulta hasta que el aviso pueda salir', () => {
      const t = visit(big({ state: 'cancelled' }), true);
      expect(t.asked().length).toBe(0);
      t.page.order.set(big({ invoices: [{ id: 1, status: 'accepted' }] }) as never);
      t.paint();
      expect(t.asked().length).toBe(0);
      t.page.order.set(big() as never);
      t.paint();
      expect(t.asked().length).toBe(1);
    });
  });
});
