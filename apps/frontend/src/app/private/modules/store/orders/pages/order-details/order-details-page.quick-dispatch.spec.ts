import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { EMPTY, NEVER } from 'rxjs';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import type { Order } from '../../interfaces/order.interface';
import { OrderDetailSseService } from '../../services/order-detail-sse.service';
import { OrderDetailsPageComponent } from './order-details-page.component';

/** Despacho rápido en el detalle: bloqueo de cocina, entrega en una operación y tiquete. */
describe('OrderDetailsPageComponent — despacho rápido', () => {
  const settings = signal<object | null>(null);
  let denied: string[];
  let confirm: jasmine.Spy;
  let ticket: jasmine.SpyObj<DispatchTicketPrintService>;
  let toast: jasmine.SpyObj<ToastService>;

  const dish = (id: number, product_name: string, status: string) => ({
    id,
    product_name,
    quantity: 1,
    unit_price: '1000',
    total_price: '1000',
    products: { product_type: 'prepared' },
    kitchen_ticket_items: [{ status }],
    available_actions: [],
  });
  const order = (enabled: boolean, ...order_items: object[]) =>
    ({
      id: 7,
      order_number: 'ORD-7',
      state: 'processing',
      delivery_type: 'home_delivery',
      grand_total: '1000',
      payments: [],
      addresses_orders_shipping_address_idToaddresses: { address_line1: 'Calle 1' },
      order_items,
      available_actions: [
        {
          code: 'dispatch_order',
          label_key: 'ORD_ACTION_DISPATCH_ORDER',
          enabled,
          ...(enabled ? {} : { reason: 'ORDER_HAS_PENDING_KITCHEN_ITEMS' }),
        },
      ],
    }) as unknown as Order;

  function open(current: Order) {
    const fixture = TestBed.createComponent(OrderDetailsPageComponent);
    const page = fixture.componentInstance;
    page.order.set(current);
    page.orderId = String(current.id);
    return { page, fixture, http: TestBed.inject(HttpTestingController) };
  }
  const configure = (deliver_dishes_on_dispatch: boolean, kitchen_mode: string, dispatch = {}) =>
    settings.set({
      dispatch: { deliver_dishes_on_dispatch, ...dispatch },
      restaurant: { kitchen_mode },
    });

  beforeEach(() => {
    settings.set(null);
    denied = [];
    confirm = jasmine.createSpy('confirm').and.resolveTo(false);
    toast = jasmine.createSpyObj('ToastService', ['show', 'success', 'info', 'warning', 'error']);
    ticket = jasmine.createSpyObj('DispatchTicketPrintService', [
      'printsOnDispatch', 'printOnDispatch', 'printConfirmed', 'saleDecision', 'saleTicketPrinted',
      'dispatchTicketPrinted', 'autoPrintDispatchTicket', 'announcesOnDispatch', 'checkFormat',
    ]);
    ticket.printsOnDispatch.and.returnValue(true);
    ticket.announcesOnDispatch.and.returnValue(true);
    ticket.checkFormat.and.resolveTo(undefined);
    ticket.printOnDispatch.and.resolveTo(undefined);
    ticket.printConfirmed.and.resolveTo(undefined);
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
        { provide: DialogService, useValue: { confirm } },
        { provide: ToastService, useValue: toast },
        { provide: DispatchTicketPrintService, useValue: ticket },
        { provide: MenuFilterService, useValue: { industryAllowsModule: () => false } },
        {
          provide: AuthFacade,
          useValue: {
            getCurrentUser: () => null,
            hasPermission: (permission: string) => !denied.includes(permission),
            isAdmin: () => true,
            isOwner: () => true,
            isRestaurant: () => true,
            storeIndustries: () => ['restaurant'],
            userPermissions: () => [],
            userRoles: () => ['owner'],
          },
        },
        {
          provide: StoreSettingsFacade,
          useValue: {
            dispatch: () => (settings() as { dispatch?: object } | null)?.dispatch ?? null,
            pos: () => null,
            receipts: () => null,
            settings,
            timezone: () => 'America/Bogota',
            tipPolicy: () => null,
          },
        },
        {
          provide: KitchenTicketPrintService,
          useValue: { isPhysicalKitchen: () => false, isHybridKitchen: () => false, canPrintTickets: () => false },
        },
        {
          provide: OrderDetailSseService,
          useValue: { connect: () => undefined, disconnect: () => undefined, lastRelevantEvent: signal(null), kitchenChange: signal(0) },
        },
      ],
    });
    TestBed.overrideComponent(OrderDetailsPageComponent, { set: { template: '', imports: [] } });
  });

  it('cocina física: con platos sin marcar el servidor deja despachar y la pantalla también', () => {
    configure(true, 'physical');
    const { page } = open(order(true, dish(1, 'Arroz', 'pending')));
    expect(page.kitchenBlocksWholeOrder()).toBeFalse();
    expect(page.deliveryNotice()).toBe(
      'Los platos quedarán como entregados y se imprimirá el tiquete.',
    );
    page.openDispatchSelector();
    expect(page.dispatchBlock()).toBeNull();
    expect(page.showDispatchSelector()).toBeTrue();
  });

  it('con pantalla de cocina y un plato sin listo, «Despachar» dice cuál falta', () => {
    configure(true, 'virtual');
    const { page } = open(order(false, dish(1, 'Arroz', 'ready'), dish(2, 'Sopa', 'in_preparation')));
    page.openDispatchSelector();
    expect(page.showDispatchSelector()).toBeFalse();
    expect(page.dispatchBlock()!.message).toBe('Falta que la cocina marque listo: Sopa.');
    expect(page.dispatchBlock()!.dishes.map((d) => d.ready)).toEqual([true, false]);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('con el ajuste apagado bloquea y avisa como siempre', () => {
    configure(false, 'virtual');
    const { page } = open(order(false, dish(1, 'Arroz', 'ready')));
    page.openDispatchSelector();
    expect(page.kitchenBlocksWholeOrder()).toBeTrue();
    expect(page.dispatchBlock()).toBeNull();
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it('ajuste viejo en el equipo: si el servidor deja despachar, no se bloquea', () => {
    configure(false, 'physical');
    const { page } = open(order(true, dish(1, 'Arroz', 'pending')));
    expect(page.kitchenBlocksWholeOrder()).toBeFalse();
    page.openDispatchSelector();
    expect(page.showDispatchSelector()).toBeTrue();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('el método predeterminado abre directo la ventana del domiciliario', () => {
    configure(true, 'physical', { default_method: 'direct' });
    const { page } = open(order(true));
    page.openDispatchSelector();
    expect(page.showDispatchSelector()).toBeFalse();
    expect(page.showCourierNameModal()).toBeTrue();
    expect(ticket.checkFormat).toHaveBeenCalledTimes(1);
  });

  it('entrega completa: una sola llamada aunque se toque dos veces, y un tiquete', async () => {
    configure(true, 'physical');
    const { page, http } = open(order(true, dish(1, 'Arroz', 'pending')));
    page.onCourierNameConfirmed('Juan');
    page.onCourierNameConfirmed('Juan');
    const request = http.expectOne((r) => r.url.endsWith('/store/dispatch-notes/from-order/7/deliver'));
    expect(request.request.body).toEqual({ courier_name: 'Juan' });
    request.flush({ success: true, data: { id: 55, already_dispatched: false } });
    await new Promise((resolve) => setTimeout(resolve));
    expect(toast.success).toHaveBeenCalledOnceWith('Orden #ORD-7 entregada');
    expect(ticket.printOnDispatch).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ orderId: '7', noteId: 55, courierName: 'Juan' }),
    );
  });

  it('remisión en borrador: no imprime ni marca la orden enviada; ofrece verla', () => {
    configure(true, 'physical');
    const { page, http } = open(order(true, dish(1, 'Arroz', 'pending')));
    const prompt = spyOn(
      page as unknown as { promptViewDispatchNote(id: number, draft?: boolean): Promise<void> },
      'promptViewDispatchNote',
    ).and.resolveTo();
    page.onDispatchGenerated({ id: 55, status: 'draft' });
    expect(ticket.printOnDispatch).not.toHaveBeenCalled();
    http.expectNone((r) => r.method !== 'GET');
    expect(prompt).toHaveBeenCalledOnceWith(55, true);
  });

  for (const route of [null, { id: 3 }]) {
    it(`un borrador ${route ? 'con' : 'sin'} ruta no se anuncia como remisión generada`, async () => {
      const { page, http } = open(order(true));
      spyOn(page as unknown as { activeRoute(note: unknown): object | null }, 'activeRoute')
        .and.returnValue(route);
      page.onDispatchGenerated({ id: 55, status: 'draft' });
      http.expectOne((r) => r.url.endsWith('/store/dispatch-notes/55')).flush({
        success: true, data: { id: 55, status: 'draft' },
      });
      await new Promise((resolve) => setTimeout(resolve));
      if (route) {
        expect(page.showDispatchGeneratedModal()).toBeTrue();
        expect(page.dispatchGeneratedContext().draft).toBeTrue();
      } else {
        expect(confirm).toHaveBeenCalledOnceWith(
          jasmine.objectContaining({
            title: 'Remisión en borrador',
            message: jasmine.stringContaining('guardada en borrador'),
          }),
        );
      }
    });
  }

  it('sin permiso de entregar no abre la entrega completa predeterminada: ofrece las demás', () => {
    configure(true, 'physical', { default_method: 'direct' });
    denied = ['store:dispatch_notes:deliver'];
    const { page } = open(order(true));
    page.openDispatchSelector();
    expect(page.showCourierNameModal()).toBeFalse();
    expect(page.showDispatchSelector()).toBeTrue();
    expect(page.enabledDispatchMethods()).toEqual(['with-note', 'to-dispatch']);
  });

  it('sin permiso de despachar lo dice, sin culpar a los ajustes de la tienda', () => {
    configure(true, 'physical');
    denied = ['store:dispatch_notes:create'];
    const { page } = open(order(true));
    page.openDispatchSelector();
    expect(toast.warning).toHaveBeenCalledOnceWith('No tienes permiso para despachar órdenes.');
  });

  it('«Enviar a despacho» imprime el tiquete de cada remisión confirmada, aunque se salga', () => {
    configure(true, 'physical', { default_method: 'to-dispatch' });
    const { page, http, fixture } = open(order(true));
    page.openDispatchSelector();
    const request = http.expectOne((r) => r.url.endsWith('/orders/7/send-to-dispatch'));
    fixture.destroy();
    const confirmed_dispatch_notes = [{ id: 55, order_id: 7 }, { id: 56, order_id: 7 }];
    request.flush({
      success: true,
      data: { order_id: 7, already_pooled: false, confirmed_dispatch_notes },
    });
    expect(ticket.printConfirmed).toHaveBeenCalledOnceWith(confirmed_dispatch_notes);
  });

  for (const [state, message] of [
    ['shipped', 'Orden despachada y marcada como enviada'],
    ['processing', 'Remisión generada. La orden sigue en preparación: falta despachar el resto.'],
    [null, 'Remisión generada'],
  ] as const) {
    it(`remisión confirmada y orden releída ${state ?? 'sin respuesta'}: lo dice y refresca`, () => {
      const { page, http } = open(order(true));
      const reload = spyOn(page, 'loadData');
      const prompt = spyOn(
        page as unknown as { promptViewDispatchNote(id: number): Promise<void> },
        'promptViewDispatchNote',
      ).and.resolveTo();
      page.onDispatchGenerated({ id: 55, status: 'confirmed' });
      const read = http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/orders/7'));
      if (state) read.flush({ success: true, data: { ...order(true), state } });
      else read.flush('sin red', { status: 500, statusText: 'Error' });
      http.expectNone((r) => r.method !== 'GET');
      expect(toast.success).toHaveBeenCalledOnceWith(message);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledOnceWith(55);
    });
  }

  for (const prints of [true, false]) {
    it(`«Enviar» sin remisión ${prints ? 'imprime' : 'no imprime'} según el ajuste`, () => {
      const { page, http } = open(order(true));
      const print = spyOn(
        page as unknown as { autoPrintDispatchTicket(order: Order, moment: string): Promise<void> },
        'autoPrintDispatchTicket',
      ).and.resolveTo();
      ticket.printsOnDispatch.and.returnValue(prints);
      page.submitShipment();
      http
        .expectOne((r) => r.method !== 'GET' && r.url.includes('/7/'))
        .flush({ success: true, data: { id: 7 } });
      expect(print).toHaveBeenCalledTimes(prints ? 1 : 0);
    });
  }

  it('confirmar el pago no repite el tiquete de la venta ni contradice la elección', async () => {
    const { page } = open(order(true));
    const print = (moment: string) =>
      (page as unknown as {
        autoPrintDispatchTicket(order: Order, moment: string): Promise<void>;
      }).autoPrintDispatchTicket(order(true), moment);

    ticket.saleDecision.and.returnValue(false);
    ticket.printsOnDispatch.and.returnValue(false);
    for (const moment of ['sale', 'dispatch', 'finish']) await print(moment);
    expect(ticket.autoPrintDispatchTicket).not.toHaveBeenCalled();

    ticket.saleDecision.and.returnValue(true);
    ticket.saleTicketPrinted.and.returnValue(true);
    await print('sale');
    expect(ticket.autoPrintDispatchTicket).not.toHaveBeenCalled();
    ticket.saleTicketPrinted.and.returnValue(false);
    await print('sale');
    expect(ticket.autoPrintDispatchTicket).toHaveBeenCalledTimes(1);
  });

  it('despachada en otro equipo: finalizar no repite el tiquete; con un borrador sí sale', async () => {
    const { page } = open(order(true));
    const finish = () =>
      (page as unknown as {
        autoPrintDispatchTicket(order: Order, moment: string): Promise<void>;
      }).autoPrintDispatchTicket(order(true), 'finish');
    const note = (status: string) => ({ id: 9, status, created_at: '2026-12-30T10:00:00Z' }) as never;
    ticket.saleDecision.and.returnValue(null);
    ticket.dispatchTicketPrinted.and.returnValue(false);

    page.dispatchNotes.set([note('delivered')]);
    await finish();
    expect(ticket.autoPrintDispatchTicket).not.toHaveBeenCalled();

    page.dispatchNotes.set([note('draft')]);
    await finish();
    expect(ticket.autoPrintDispatchTicket).toHaveBeenCalledTimes(1);

    // Si no rige «al despachar», nadie lo imprimió allá.
    ticket.printsOnDispatch.and.returnValue(false);
    page.dispatchNotes.set([note('delivered')]);
    await finish();
    expect(ticket.autoPrintDispatchTicket).toHaveBeenCalledTimes(2);
  });

  it('cocina física sin elección: finalizar imprime si el despacho no lo hizo, y no lo repite', async () => {
    const { page } = open(order(true));
    const finish = () =>
      (page as unknown as {
        autoPrintDispatchTicket(order: Order, moment: string): Promise<void>;
      }).autoPrintDispatchTicket(order(true), 'finish');
    ticket.saleDecision.and.returnValue(null);
    ticket.printsOnDispatch.and.returnValue(true);

    // «Enviar a despacho» no imprimió: sale al finalizar, como siempre.
    ticket.dispatchTicketPrinted.and.returnValue(false);
    await finish();
    expect(ticket.autoPrintDispatchTicket).toHaveBeenCalledTimes(1);

    // «Entrega completa» ya lo imprimió.
    ticket.dispatchTicketPrinted.and.returnValue(true);
    await finish();
    expect(ticket.autoPrintDispatchTicket).toHaveBeenCalledTimes(1);
  });
});
