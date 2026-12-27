import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ToastService } from '../../../../../../shared/components/index';
import { DeliveredItemCancellationComponent } from './delivered-item-cancellation.component';
import { canCancelDelivered } from './delivered-cancel.util';

/** QUI-1440 — cancelar lo entregado: qué se envía y qué pasa con el sobrante. */
describe('DeliveredItemCancellationComponent (QUI-1440)', () => {
  let fixture: ComponentFixture<DeliveredItemCancellationComponent>;
  let component: DeliveredItemCancellationComponent;
  let http: HttpTestingController;
  let toast: jasmine.SpyObj<Pick<ToastService, 'success' | 'warning'>>;
  const events: string[] = [];

  beforeEach(async () => {
    events.length = 0;
    toast = jasmine.createSpyObj('ToastService', ['success', 'warning']);
    await TestBed.configureTestingModule({
      imports: [DeliveredItemCancellationComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ToastService, useValue: toast },
      ],
    })
      .overrideComponent(DeliveredItemCancellationComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    fixture = TestBed.createComponent(DeliveredItemCancellationComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('target', {
      orderId: 200, itemId: 7, itemName: 'Gaseosa', quantity: 3, maxUnits: 3, partialNotice: null, currentTotal: 80000,
    });
    component.changed.subscribe(() => events.push('changed'));
    component.closed.subscribe(() => events.push('closed'));
    component.refundRequired.subscribe(() => events.push('refund'));
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    fixture.destroy();
  });

  const result = { reason: 'Se equivocaron', destination: 'reuse' as const, quantity: 1 };
  const request = () => http.expectOne((r) => r.url.endsWith('/store/orders/200/flow/items/7/cancel-delivered'));
  const conflict = (error_code: string, details: unknown = null) => [
    { error_code, message: 'Al cancelar queda un sobrante.', details },
    { status: 409, statusText: 'Conflict' },
  ] as const;

  it('cancela 1 de 3 y la devuelve al inventario', () => {
    component.submit(result);
    component.submit(result);
    const req = request();
    expect(req.request.body).toEqual({
      reason: 'Se equivocaron', destination: 'restock', quantity: 1, expected_quantity: 3,
    });
    req.flush({ data: {} });
    expect(toast.success).toHaveBeenCalledOnceWith('1 de 3 canceladas; quedan 2');
    expect(events).toEqual(['changed', 'closed']);
  });

  it('con sobrante pregunta, y solo reenvía con la decisión y el monto que se vio', () => {
    component.submit(result);
    request().flush(...conflict('ORD_ITEM_CANCEL_SURPLUS_001', {
      surplus: 10000, new_total: 60000, paid: 70000,
      methods: [{ value: 'store_credit', label: 'Saldo a favor', available: true }],
    }));
    expect(component.surplus()?.surplus).toBe(10000);
    expect(events).toEqual([]);

    component.submit(result);
    http.expectNone(() => true);

    component.surplusMethod.set('store_credit');
    component.submit(result);
    const req = request();
    expect(req.request.body).toEqual(jasmine.objectContaining({ surplus_method: 'store_credit', surplus_amount: 10000 }));
    req.flush({ data: { returned_surplus: { amount: 10000, method: 'store_credit' } } });
    expect(toast.success).toHaveBeenCalledWith('El sobrante quedó a favor del cliente');
  });

  it('si el impuesto ya asentado no se pudo ajustar, cancela y lo avisa', () => {
    component.submit(result);
    request().flush({ data: { tax_review_needed: true } });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.warning.calls.mostRecent().args[0]).toContain('El impuesto de los pagos anteriores');
    expect(events).toEqual(['changed', 'closed']);
  });

  it('cambiar las unidades vuelve a preguntar por el sobrante', () => {
    component.surplus.set({ surplus: 1, new_total: 1, paid: 2, methods: [] });
    component.surplusMethod.set('cash');
    component.setQuantity(2);
    expect(component.surplus()).toBeNull();
    expect(component.surplusMethod()).toBeNull();
  });

  it('si ya se pagó completa, manda a Reembolso', () => {
    component.submit(result);
    request().flush(...conflict('ORD_ITEM_CANCEL_PAID_001'));
    expect(events).toEqual(['refund']);
  });

  it('otra persona cambió la línea: avisa que no se canceló nada', () => {
    component.submit(result);
    request().flush({ data: { item_cancel_stale: true } });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it('la línea cambió después de devolver el sobrante: no dice que no pasó nada', () => {
    component.submit(result);
    request().flush({ data: { item_cancel_stale: true, returned_surplus: { amount: 10000, method: 'cash' } } });
    expect(toast.warning.calls.mostRecent().args[0]).toContain('el sobrante ya salió');
    expect(toast.success).toHaveBeenCalledOnceWith('El sobrante quedó registrado como devuelto al cliente');
  });

  it('lo pagado cambió: muestra el motivo y al confirmar vuelve a consultar sin decisión', () => {
    component.surplus.set({ surplus: 10000, new_total: 60000, paid: 70000, methods: [] });
    component.surplusMethod.set('cash');
    component.submit(result);
    request().flush(...conflict('ORD_ITEM_CANCEL_SURPLUS_001'));
    expect(component.surplus()).toBeNull();
    expect(component.error()).toBeTruthy();
    component.submit(result);
    const again = request();
    expect(again.request.body.surplus_method).toBeUndefined();
    again.flush({ data: {} });
  });

  it('solo quien tiene el permiso puede; un mesero no', () => {
    const auth = (permissions: string[], roles: string[] = []) => ({
      userPermissions: () => permissions,
      userRoles: () => roles,
    });
    expect(canCancelDelivered(auth(['store:orders:order_flow:cancel_delivered']))).toBeTrue();
    expect(canCancelDelivered(auth(['store:orders:update'], ['waiter']))).toBeFalse();
  });
});
