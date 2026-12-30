import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { ToastService } from '../../../../../../shared/components/index';
import { DeliveredItemCancellationComponent } from './delivered-item-cancellation.component';
import { MONEY_REFUND_ISSUE_TEXT } from '../order-money-refund-modal/money-refund-notice.util';
import { canCancelDelivered } from './delivered-cancel.util';

/** QUI-1440 — cancelar lo entregado: qué se envía y qué pasa con el sobrante. */
describe('DeliveredItemCancellationComponent (QUI-1440)', () => {
  let fixture: ComponentFixture<DeliveredItemCancellationComponent>;
  let component: DeliveredItemCancellationComponent;
  let http: HttpTestingController;
  let toast: jasmine.SpyObj<Pick<ToastService, 'success' | 'warning'>>;
  let printCorrection: jasmine.Spy;
  const events: string[] = [];

  beforeEach(async () => {
    events.length = 0;
    printCorrection = jasmine.createSpy('printCorrection');
    toast = jasmine.createSpyObj('ToastService', ['success', 'warning']);
    await TestBed.configureTestingModule({
      imports: [DeliveredItemCancellationComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ToastService, useValue: toast },
        { provide: KitchenTicketPrintService, useValue: { printCorrection } },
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

  it('QUI-1507: si la comanda en papel dice de más, imprime la corrección', () => {
    component.submit(result);
    request().flush({ data: { kitchen_correction_document_ids: ['90:correction:-5:1:3'] } });
    expect(printCorrection).toHaveBeenCalledOnceWith(['90:correction:-5:1:3']);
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

  const surplusAnswer = (refunds: object[], method = 'store_credit') => ({
    returned_surplus: { amount: 10000, method, refunds },
  });

  it('avisa una vez cada problema del dinero devuelto y no dice que quedó a favor', () => {
    component.submit(result);
    request().flush({
      data: surplusAnswer([
        { amount: 6000, wallet_credited: false },
        { amount: 3000, wallet_credited: false },
        { amount: 1000, cash_movement: { status: 'pending' } },
      ]),
    });
    expect(toast.warning.calls.allArgs().map(([text]) => text)).toEqual([
      MONEY_REFUND_ISSUE_TEXT.wallet_failed,
      MONEY_REFUND_ISSUE_TEXT.cash_pending,
    ]);
    expect(toast.success).toHaveBeenCalledOnceWith('1 de 3 canceladas; quedan 2');
  });

  it('el sobrante salió y la cancelación falló: también avisa la salida de caja pendiente', () => {
    component.submit(result);
    request().flush(...conflict('ORD_ITEM_CANCEL_SURPLUS_001', {
      surplus_returned: true,
      ...surplusAnswer([{ amount: 10000, cash_movement: { status: 'pending' } }], 'cash'),
    }));
    expect(toast.warning).toHaveBeenCalledOnceWith(MONEY_REFUND_ISSUE_TEXT.cash_pending);
    expect(events).toEqual(['changed']);
    expect(component.error()).toBeTruthy();
  });

  it('sin respuesta tras enviar el sobrante: no da por hecho nada y vuelve a leer la cuenta', () => {
    component.surplus.set({ surplus: 10000, new_total: 60000, paid: 70000, methods: [] });
    component.surplusMethod.set('cash');
    component.submit(result);
    request().error(new ProgressEvent('error'));
    expect(events).toEqual(['changed']);
    expect(component.surplus()).toBeNull();
    expect(component.error()).toContain('No supimos si el sobrante');
  });

  describe('con cupón en la mesa', () => {
    const lost = {
      coupon: { code: 'DIEZ', discount: 0, lost: { error_code: 'CPN_MIN_001', message: '' } }, new_total: 60000,
    };
    const open = (data: object) => {
      fixture.componentRef.setInput('target', {
        orderId: 200, itemId: 7, itemName: 'Gaseosa', quantity: 1, maxUnits: 1, partialNotice: null,
        currentTotal: 72000, serverPreview: true,
      });
      fixture.detectChanges();
      http.expectOne((r) => r.url.endsWith('/items/7/cancel-delivered/preview')).flush({ data });
    };

    it('muestra el total del servidor y el descuento que sigue', () => {
      open({ subtotal: 60000, tax: 0, tip: 0, new_total: 54000, coupon: { code: 'DIEZ', discount: 6000, lost: null } });
      expect(component.preview()?.previewTotal).toBe(54000);
      expect(component.keptCoupon()?.discount).toBe(6000);
      expect(component.couponLoss()).toBeNull();
    });

    it('si deja de aplicar lo dice antes, y al confirmar envía que se aceptó', () => {
      open({ subtotal: 60000, tax: 0, tip: 0, ...lost });
      expect(component.couponLoss()).toEqual({
        code: 'DIEZ', reason: 'lo que queda no llega a su compra mínima', new_total: 60000,
      });
      component.submit(result);
      const req = request();
      expect(req.request.body.accept_coupon_loss).toBeTrue();
      req.flush({ data: {} });
    });

    it('QUI-1492: si era el premio de la tarjeta, dice que falta su producto', () => {
      const code = 'LOYALTY_REWARD_PRODUCT_MISSING';
      open({ subtotal: 60000, tax: 0, tip: 0, new_total: 60000,
        coupon: { code: 'PREMIO', discount: 0, lost: { error_code: code, message: '' } } });
      expect(component.couponLoss()?.reason).toBe('lo que queda no trae el producto del premio');
    });

    it('si el servidor lo descubre al confirmar, no cancela y pregunta', () => {
      component.submit(result);
      const first = request();
      expect(first.request.body.accept_coupon_loss).toBeUndefined();
      first.flush(...conflict('ORD_ITEM_CANCEL_COUPON_001', lost));
      expect(component.couponLoss()?.code).toBe('DIEZ');
      expect(events).toEqual([]);
    });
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
