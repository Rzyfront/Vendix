import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components/index';
import { DispatchNotesService } from '../../../dispatch-notes/services/dispatch-notes.service';
import { RepartosService } from '../../../../store-delivery/services/repartos.service';
import type { Order } from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';
import { CourierNameModalComponent } from '../courier-name-modal/courier-name-modal.component';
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
  readonly isOpenChange = output<boolean>();
  readonly confirmed = output<string>();
  readonly closed = output<void>();
}
@Component({ selector: 'app-generate-dispatch-wizard', standalone: true, template: '' })
class WizardStub {
  readonly isOpen = input(false);
  readonly order = input<Order | null>(null);
  readonly generated = output<number>();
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

  async function open(methods: DispatchMethod[], fresh: Order = order()): Promise<void> {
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
    notes = jasmine.createSpyObj('DispatchNotesService', ['createFromOrder', 'deliver']);
    pool = jasmine.createSpyObj('RepartosService', ['publishToPool']);
    toast = jasmine.createSpyObj('ToastService', ['show', 'success', 'info', 'warning', 'error']);
    finished = jasmine.createSpy('finished');
    TestBed.configureTestingModule({
      imports: [OrderDispatchFlowComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: orders },
        { provide: DispatchNotesService, useValue: notes },
        { provide: RepartosService, useValue: pool },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { dispatch: signal(null) } },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
      ],
    }).overrideComponent(OrderDispatchFlowComponent, {
      remove: {
        imports: [
          CourierNameModalComponent, DispatchMethodSelectorModalComponent,
          GenerateDispatchWizardComponent, ShippingAddressModalComponent,
        ],
      },
      add: { imports: [SelectorStub, CourierStub, WizardStub, AddressStub] },
    });
  });

  it('una sola forma activa: se ejecuta sin preguntar y termina una vez', async () => {
    pool.publishToPool.and.returnValue(of({ already_pooled: false }) as never);
    await open(['to-dispatch']);
    expect(pool.publishToPool).toHaveBeenCalledOnceWith(12);
    expect(toast.success).toHaveBeenCalledOnceWith('Orden enviada a despacho');
    expect(finished).toHaveBeenCalledTimes(1);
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

  it('entrega completa: una confirmación que avisa que la orden finaliza, y una sola remisión', async () => {
    const created = new Subject<{ id: number }>();
    notes.createFromOrder.and.returnValue(created as never);
    notes.deliver.and.returnValue(of({}) as never);
    await open(['direct']);
    const courier = child(CourierStub)!;
    expect(courier.isOpen()).toBeTrue();
    expect(courier.hint()).toContain('finalizada');
    expect(notes.createFromOrder).not.toHaveBeenCalled();
    courier.confirmed.emit('Ana');
    courier.confirmed.emit('Ana');
    await settle();
    expect(finished).not.toHaveBeenCalled();
    created.next({ id: 55 });
    created.complete();
    await settle();
    await settle();
    expect(notes.createFromOrder).toHaveBeenCalledTimes(1);
    expect(notes.deliver).toHaveBeenCalledOnceWith(55, { courier_name: 'Ana' });
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('si el servidor rechaza la entrega dice el motivo y termina', async () => {
    notes.createFromOrder.and.returnValue(throwError(() => new Error('Sin existencias')));
    await open(['direct']);
    child(CourierStub)!.confirmed.emit('Ana');
    await settle();
    await settle();
    expect(toast.error).toHaveBeenCalledOnceWith('Sin existencias');
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('con remisión: la orden queda enviada, como en el detalle, y ofrece ver la remisión', async () => {
    orders.flowShipOrder.and.returnValue(of(order({ state: 'shipped' })));
    await open(['with-note']);
    expect(child(WizardStub)!.isOpen()).toBeTrue();
    child(WizardStub)!.generated.emit(55);
    await settle();
    expect(orders.flowShipOrder).toHaveBeenCalledOnceWith('12', {});
    expect(toast.show.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ action: jasmine.objectContaining({ label: 'Ver remisión' }) }),
    );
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
