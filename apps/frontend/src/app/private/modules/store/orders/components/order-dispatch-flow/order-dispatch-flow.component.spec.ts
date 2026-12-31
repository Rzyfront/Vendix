import { HttpErrorResponse } from '@angular/common/http';
import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components/index';
import { DispatchNotesService } from '../../../dispatch-notes/services/dispatch-notes.service';
import { RepartosService } from '../../../../store-delivery/services/repartos.service';
import type { DispatchNote } from '../../../dispatch-notes/interfaces/dispatch-note.interface';
import type { Order } from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import type { DispatchBlock } from '../../utils/dispatch-dishes.util';
import { CourierNameModalComponent } from '../courier-name-modal/courier-name-modal.component';
import { DispatchBlockedModalComponent } from '../dispatch-blocked-modal/dispatch-blocked-modal.component';
import {
  DispatchMethod,
  DispatchMethodSelectorModalComponent,
} from '../dispatch-method-selector-modal/dispatch-method-selector-modal.component';
import { GenerateDispatchWizardComponent } from '../generate-dispatch-wizard/generate-dispatch-wizard.component';
import { ShippingAddressModalComponent } from '../shipping-address-modal/shipping-address-modal.component';
import { OrderDispatchFlowComponent } from './order-dispatch-flow.component';

@Component({ selector: 'app-dispatch-method-selector-modal', standalone: true, template: '' })
class SelectorStub {
  readonly isOpen = input(false);
  readonly enabledMethods = input<DispatchMethod[]>([]);
  readonly selected = output<DispatchMethod>();
  readonly closed = output<void>();
}
@Component({ selector: 'app-courier-name-modal', standalone: true, template: '' })
class CourierStub {
  readonly isOpen = input(false);
  readonly hint = input('');
  readonly orderNumber = input('');
  readonly notice = input('');
  readonly isOpenChange = output<boolean>();
  readonly confirmed = output<string>();
  readonly closed = output<void>();
}
@Component({ selector: 'app-dispatch-blocked-modal', standalone: true, template: '' })
class BlockedStub {
  readonly block = input<DispatchBlock | null>(null);
  readonly closed = output<void>();
}
@Component({ selector: 'app-generate-dispatch-wizard', standalone: true, template: '' })
class WizardStub {
  readonly isOpen = input(false);
  readonly order = input<Order | null>(null);
  readonly generated = output<Pick<DispatchNote, 'id' | 'status'>>();
  readonly requestAddress = output<void>();
  readonly closed = output<void>();
}
@Component({ selector: 'app-shipping-address-modal', standalone: true, template: '' })
class AddressStub {
  readonly customerId = input<number | null>(null);
  readonly customerName = input('');
  readonly saving = input(false);
  readonly close = output<void>();
  readonly submitForm = output<unknown>();
  readonly submitEdit = output<unknown>();
  readonly locationSelected = output<number>();
}

describe('OrderDispatchFlowComponent (QUI-1460)', () => {
  let fixture: ComponentFixture<OrderDispatchFlowComponent>;
  let orders: jasmine.SpyObj<StoreOrdersService>;
  let notes: jasmine.SpyObj<DispatchNotesService>;
  let pool: jasmine.SpyObj<RepartosService>;
  let toast: jasmine.SpyObj<ToastService>;
  let finished: jasmine.Spy;
  let print: jasmine.SpyObj<DispatchTicketPrintService>;
  const settings = signal<any>(null);

  const order = (over: Partial<Order> = {}): Order =>
    ({
      id: 12,
      order_number: 'ORD-12',
      state: 'processing',
      delivery_type: 'home_delivery',
      customer_id: 7,
      shipping_address_id: 3,
      available_actions: [{ code: 'dispatch_order', label_key: 'x', enabled: true }],
      ...over,
    }) as Order;
  const child = <T>(type: new () => T): T | undefined =>
    fixture.debugElement.query(By.directive(type))?.componentInstance as T | undefined;

  async function open(
    methods: DispatchMethod[],
    fresh: Order = order(),
    // Lo activo en la tienda; `methods` es lo que además permite el rol.
    storeMethods: DispatchMethod[] = methods,
  ): Promise<void> {
    settings.set({
      ...settings(),
      dispatch: {
        ...settings()?.dispatch,
        enable_dispatch_with_remision: storeMethods.includes('with-note'),
        enable_dispatch_direct_delivery: storeMethods.includes('direct'),
        enable_dispatch_to_pool: storeMethods.includes('to-dispatch'),
      },
    });
    orders.getOrderById.and.returnValue(of(fresh));
    fixture = TestBed.createComponent(OrderDispatchFlowComponent);
    fixture.componentRef.setInput('order', order());
    fixture.componentRef.setInput('methods', methods);
    fixture.componentInstance.finished.subscribe(finished);
    await settle();
  }
  async function settle(): Promise<void> {
    await fixture.whenStable();
    await Promise.resolve();
    await fixture.whenStable();
  }

  beforeEach(() => {
    orders = jasmine.createSpyObj('StoreOrdersService', [
      'getOrderById', 'flowShipOrder', 'updateOrderStatus', 'updateOrderShippingAddress', 'createCustomerAddress',
    ]);
    notes = jasmine.createSpyObj('DispatchNotesService', ['deliverFromOrder']);
    pool = jasmine.createSpyObj('RepartosService', ['publishToPool']);
    toast = jasmine.createSpyObj('ToastService', ['show', 'success', 'info', 'warning', 'error']);
    finished = jasmine.createSpy('finished');
    print = jasmine.createSpyObj('DispatchTicketPrintService', [
      'announcesOnDispatch', 'checkFormat', 'printOnDispatch', 'printConfirmed', 'dispatchTicketPrinted',
    ]);
    print.printConfirmed.and.resolveTo(undefined);
    print.dispatchTicketPrinted.and.returnValue(false);
    print.announcesOnDispatch.and.returnValue(true);
    print.checkFormat.and.resolveTo(undefined);
    print.printOnDispatch.and.resolveTo(undefined);
    settings.set(null);
    TestBed.configureTestingModule({
      imports: [OrderDispatchFlowComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: orders },
        { provide: DispatchNotesService, useValue: notes },
        { provide: RepartosService, useValue: pool },
        { provide: ToastService, useValue: toast },
        { provide: DispatchTicketPrintService, useValue: print },
        { provide: AuthFacade, useValue: { hasPermission: () => true, isRestaurant: () => true } },
        {
          provide: StoreSettingsFacade,
          useValue: { settings, dispatch: () => settings()?.dispatch ?? null },
        },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
      ],
    }).overrideComponent(OrderDispatchFlowComponent, {
      remove: {
        imports: [
          CourierNameModalComponent, DispatchBlockedModalComponent, DispatchMethodSelectorModalComponent,
          GenerateDispatchWizardComponent, ShippingAddressModalComponent,
        ],
      },
      add: { imports: [SelectorStub, CourierStub, BlockedStub, WizardStub, AddressStub] },
    });
  });

  it('una sola forma activa: se ejecuta sin preguntar y termina una vez', async () => {
    pool.publishToPool.and.returnValue(of({ already_pooled: false }) as never);
    await open(['to-dispatch']);
    expect(pool.publishToPool).toHaveBeenCalledOnceWith(12);
    expect(toast.success).toHaveBeenCalledOnceWith('Orden enviada a despacho');
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('con dos formas en la tienda y permiso para una sola, pregunta antes de enviar', async () => {
    await open(['to-dispatch'], order(), ['with-note', 'to-dispatch']);
    expect(child(SelectorStub)!.isOpen()).toBeTrue();
    expect(pool.publishToPool).not.toHaveBeenCalled();
  });

  it('varias formas: abre la ventana solo con las activas; cerrarla no despacha', async () => {
    await open(['with-note', 'to-dispatch']);
    expect(child(SelectorStub)!.isOpen()).toBeTrue();
    expect(child(SelectorStub)!.enabledMethods()).toEqual(['with-note', 'to-dispatch']);
    expect(finished).not.toHaveBeenCalled();
    child(SelectorStub)!.closed.emit();
    await settle();
    expect(finished).toHaveBeenCalledTimes(1);
    expect(pool.publishToPool).not.toHaveBeenCalled();
  });

  it('entrega completa: una confirmación que avisa que la orden finaliza, y una sola operación', async () => {
    const created = new Subject<{ id: number; already_dispatched: boolean }>();
    notes.deliverFromOrder.and.returnValue(created as never);
    await open(['direct']);
    expect(print.checkFormat).toHaveBeenCalledTimes(1);
    const courier = child(CourierStub)!;
    expect(courier.isOpen()).toBeTrue();
    expect(courier.hint()).toContain('finalizada');
    expect(notes.deliverFromOrder).not.toHaveBeenCalled();
    courier.confirmed.emit('Ana');
    courier.confirmed.emit('Ana');
    await settle();
    expect(finished).not.toHaveBeenCalled();
    created.next({ id: 55, already_dispatched: false });
    created.complete();
    await settle();
    await settle();
    expect(notes.deliverFromOrder).toHaveBeenCalledOnceWith(12, { courier_name: 'Ana' });
    expect(print.printOnDispatch).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ orderId: '12', noteId: 55, courierName: 'Ana' }),
    );
    expect(toast.success).toHaveBeenCalledOnceWith('Orden #ORD-12 entregada');
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('si el servidor rechaza la entrega dice el motivo y termina', async () => {
    notes.deliverFromOrder.and.returnValue(throwError(() => new Error('Sin existencias')));
    await open(['direct']);
    child(CourierStub)!.confirmed.emit('Ana');
    await settle();
    await settle();
    expect(toast.error).toHaveBeenCalledOnceWith('Sin existencias');
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('«Enviar a despacho» imprime el tiquete de cada remisión que confirmó', async () => {
    const confirmed_dispatch_notes = [{ id: 55, order_id: 12 }, { id: 56, order_id: 12 }];
    pool.publishToPool.and.returnValue(
      of({ already_pooled: false, confirmed_dispatch_notes }) as never,
    );
    await open(['to-dispatch']);
    expect(print.printConfirmed).toHaveBeenCalledOnceWith(confirmed_dispatch_notes);
  });

  it('salir del listado mientras se envía no la deja sin tiquete', async () => {
    const sent = new Subject<object>();
    pool.publishToPool.and.returnValue(sent as never);
    await open(['to-dispatch']);
    fixture.destroy();
    sent.next({ order_id: 12, confirmed_dispatch_notes: [{ id: 55, order_id: 12 }] });
    expect(print.printConfirmed).toHaveBeenCalledOnceWith([{ id: 55, order_id: 12 }]);
  });

  it('si se perdió la respuesta, repetir el envío pide el tiquete de las que quedaron confirmadas', async () => {
    const confirmed_dispatch_notes = [{ id: 55, order_id: 12 }];
    pool.publishToPool.and.returnValue(
      of({ already_pooled: true, confirmed_dispatch_notes }) as never,
    );
    await open(['to-dispatch']);
    expect(print.printConfirmed).toHaveBeenCalledOnceWith(confirmed_dispatch_notes);
  });

  it('si ya estaba en despacho no imprime de nuevo', async () => {
    pool.publishToPool.and.returnValue(of({ already_pooled: true }) as never);
    await open(['to-dispatch']);
    expect(print.printOnDispatch).not.toHaveBeenCalled();
    expect(print.printConfirmed).toHaveBeenCalledOnceWith(undefined);
  });

  it('con un plato sin terminar dice cuál falta en vez de «ya no se puede enviar»', async () => {
    settings.set({
      dispatch: { deliver_dishes_on_dispatch: true },
      restaurant: { kitchen_mode: 'virtual' },
    });
    await open(['direct'], order({
      available_actions: [{
        code: 'dispatch_order', label_key: 'x', enabled: false, reason: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
      }],
      order_items: [
        { id: 2, product_name: 'Sopa', quantity: 1, kitchen_ticket_items: [{ status: 'in_preparation' }] },
      ] as never,
    }));
    expect(child(BlockedStub)!.block()!.message).toBe('Falta que la cocina marque listo: Sopa.');
    expect(toast.warning).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
    child(BlockedStub)!.closed.emit();
    await settle();
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('reintento de una entrega cuya respuesta se perdió: imprime si no había salido', async () => {
    notes.deliverFromOrder.and.returnValue(of({ id: 55, already_dispatched: true }) as never);
    await open(['direct']);
    child(CourierStub)!.confirmed.emit('Ana');
    await settle();
    await settle();
    expect(print.printOnDispatch).toHaveBeenCalledTimes(1);
    // Pregunta por ESA remisión: la parcial anterior no cuenta.
    expect(print.dispatchTicketPrinted).toHaveBeenCalledOnceWith('12', 55);
  });

  it('si ya estaba despachada y con tiquete no imprime otra vez', async () => {
    print.dispatchTicketPrinted.and.returnValue(true);
    notes.deliverFromOrder.and.returnValue(of({ id: 55, already_dispatched: true }) as never);
    await open(['direct']);
    child(CourierStub)!.confirmed.emit('Ana');
    await settle();
    await settle();
    expect(print.printOnDispatch).not.toHaveBeenCalled();
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('con método predeterminado no pregunta cómo despachar', async () => {
    settings.set({ dispatch: { default_method: 'direct' } });
    await open(['with-note', 'direct', 'to-dispatch']);
    expect(child(SelectorStub)!.isOpen()).toBeFalse();
    expect(child(CourierStub)!.isOpen()).toBeTrue();
    expect(child(CourierStub)!.orderNumber()).toBe('ORD-12');
  });

  it('si falta cocina dice qué plato y no despacha; al cerrar termina', async () => {
    settings.set({
      dispatch: { deliver_dishes_on_dispatch: true },
      restaurant: { kitchen_mode: 'virtual' },
    });
    const item = (id: number, product_name: string, status: string) => ({
      id, product_name, quantity: 1, kitchen_ticket_items: [{ status }],
    });
    notes.deliverFromOrder.and.returnValue(
      throwError(() => new HttpErrorResponse({
        status: 422,
        error: {
          success: false,
          error_code: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
          message: 'Falta que la cocina marque listo: Sopa.',
          details: { dishes: [{ order_item_id: 2, name: 'Sopa', status: 'in_preparation' }] },
        },
      })),
    );
    await open(['direct'], order({
      order_items: [item(1, 'Arroz', 'ready'), item(2, 'Sopa', 'in_preparation')] as never,
    }));
    child(CourierStub)!.confirmed.emit('Ana');
    await settle();
    await settle();
    expect(child(BlockedStub)!.block()!.dishes).toEqual([
      { label: '1 × Arroz', status: 'Listo', ready: true },
      { label: '1 × Sopa', status: 'En preparación', ready: false },
    ]);
    expect(toast.error).not.toHaveBeenCalled();
    expect(print.printOnDispatch).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
    child(BlockedStub)!.closed.emit();
    await settle();
    expect(finished).toHaveBeenCalledTimes(1);
  });

  for (const [state, message] of [
    ['shipped', 'Orden despachada y marcada como enviada'],
    ['processing', 'Remisión generada. La orden sigue en preparación: falta despachar el resto.'],
    [null, 'Remisión generada'],
  ] as const) {
    it(`con remisión y orden releída ${state ?? 'sin respuesta'}: lo dice sin cambiar su estado`, async () => {
      await open(['with-note']);
      expect(child(WizardStub)!.isOpen()).toBeTrue();
      orders.getOrderById.and.returnValue(
        state ? of(order({ state })) : throwError(() => new Error('sin red')),
      );
      child(WizardStub)!.generated.emit({ id: 55, status: 'confirmed' });
      await settle();
      expect(print.printOnDispatch).toHaveBeenCalledOnceWith(jasmine.objectContaining({ noteId: 55 }));
      expect(orders.flowShipOrder).not.toHaveBeenCalled();
      expect(orders.updateOrderStatus).not.toHaveBeenCalled();
      expect(toast.show.calls.mostRecent().args[0]).toEqual(
        jasmine.objectContaining({
          description: message,
          action: jasmine.objectContaining({ label: 'Ver remisión' }),
        }),
      );
      expect(finished).toHaveBeenCalledTimes(1);
    });
  }

  it('remisión en borrador: ni imprime ni marca la orden enviada; dice que falta confirmarla', async () => {
    await open(['with-note']);
    child(WizardStub)!.generated.emit({ id: 55, status: 'draft' });
    await settle();
    expect(print.printOnDispatch).not.toHaveBeenCalled();
    expect(orders.flowShipOrder).not.toHaveBeenCalled();
    expect(orders.updateOrderStatus).not.toHaveBeenCalled();
    const shown = toast.show.calls.mostRecent().args[0] as object;
    expect(JSON.stringify(shown)).toContain('guardada en borrador');
    expect(JSON.stringify(shown)).toContain('Ver remisión');
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('sin dirección la pide ahí mismo y al guardarla sigue con el envío', async () => {
    orders.updateOrderShippingAddress.and.returnValue(of(order()));
    pool.publishToPool.and.returnValue(of({ already_pooled: false }) as never);
    await open(['to-dispatch'], order({ shipping_address_id: undefined }));
    expect(pool.publishToPool).not.toHaveBeenCalled();
    child(AddressStub)!.locationSelected.emit(3);
    await settle();
    expect(orders.updateOrderShippingAddress).toHaveBeenCalledOnceWith('12', 3);
    expect(pool.publishToPool).toHaveBeenCalledOnceWith(12);
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('si otra persona ya la despachó, avisa y no crea nada', async () => {
    await open(['to-dispatch'], order({ dispatch_fulfillment: 'full' }));
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(pool.publishToPool).not.toHaveBeenCalled();
    expect(finished).toHaveBeenCalledTimes(1);
  });
});
