import { provideZonelessChangeDetection } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { LayawayDetailPageComponent } from './layaway-detail-page.component';
import { LayawayApiService } from '../../services/layaway.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PaymentMethodsService } from '../../../settings/payments/services/payment-methods.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import type { LayawayInstallment, LayawayPlan } from '../../interfaces/layaway.interface';

/**
 * QUI-893 — a cancellation the backend blocks (no open cash session, missing
 * refund method, plan already cancelled) must never read as success: the
 * modal stays open with the real reason and no green "Plan cancelado" toast.
 */
describe('LayawayDetailPageComponent — cancel errors (QUI-893)', () => {
  let fixture: ComponentFixture<LayawayDetailPageComponent>;
  let api: jasmine.SpyObj<LayawayApiService>;
  let toast: jasmine.SpyObj<ToastService>;

  const PLAN = {
    id: 5,
    plan_number: 'LAY-00001',
    state: 'overdue',
    paid_amount: 14500,
    layaway_installments: [],
  } as unknown as LayawayPlan;

  const method = (id: number, type: string, state = 'enabled') => ({
    id, state, display_name: null, system_payment_method: { type, display_name: type },
  });
  // El servicio entrega la lista sin envoltura, aunque su tipo diga otra cosa.
  const METHODS = [
    method(4, 'cash'), method(5, 'wallet'), method(6, 'card', 'disabled'), method(7, 'bank_transfer'),
  ] as any;

  const httpError = (status: number, error_code: string, message: string) =>
    new HttpErrorResponse({
      status,
      error: { statusCode: status, error_code, message },
    });

  beforeEach(async () => {
    api = jasmine.createSpyObj<LayawayApiService>('LayawayApiService', [
      'getById',
      'cancel',
      'makePayment',
    ]);
    api.getById.and.returnValue(of({ success: true, data: PLAN }));
    toast = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
    ]);

    await TestBed.configureTestingModule({
      imports: [LayawayDetailPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LayawayApiService, useValue: api },
        { provide: ToastService, useValue: toast },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: new Map([['id', '5']]) } },
        },
        {
          provide: PaymentMethodsService,
          useValue: { getStorePaymentMethods: () => of(METHODS) },
        },
        { provide: CurrencyFormatService, useValue: { format: String } },
      ],
    })
      .overrideComponent(LayawayDetailPageComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(LayawayDetailPageComponent);
  });

  afterEach(() => fixture.destroy());

  function openWithCash(): LayawayDetailPageComponent {
    const component = fixture.componentInstance;
    component.openCancelModal();
    component.cancelReason.set('Cliente desiste');
    component.cancelRefundMethod.set('cash');
    return component;
  }

  it('CASH_SESSION_REQUIRED_001 → modal stays open with the backend reason, no success', () => {
    api.cancel.and.returnValue(
      throwError(() =>
        httpError(409, 'CASH_SESSION_REQUIRED_001', 'Abre tu caja para registrar pagos.'),
      ),
    );
    const component = openWithCash();

    component.submitCancel();

    expect(component.showCancelModal()).toBeTrue();
    expect(component.cancelError()).toBe('Abre tu caja para registrar pagos.');
    expect(toast.error).toHaveBeenCalledWith('Abre tu caja para registrar pagos.');
    expect(toast.success).not.toHaveBeenCalled();
    expect(component.isProcessingCancel()).toBeFalse();
    expect(api.getById).toHaveBeenCalledTimes(1);
  });

  it('LAY_STATE_001 → shows the curated message, never "Plan cancelado"', () => {
    api.cancel.and.returnValue(
      throwError(() =>
        httpError(409, 'LAY_STATE_001', 'Invalid layaway plan state transition'),
      ),
    );
    const component = openWithCash();

    component.submitCancel();

    expect(component.showCancelModal()).toBeTrue();
    expect(component.cancelError()).toBe(
      'No se puede realizar esta acción en el estado actual del plan.',
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('reopening the modal clears a previous error', () => {
    api.cancel.and.returnValue(
      throwError(() =>
        httpError(400, 'LAY_REFUND_METHOD_REQUIRED_001', 'x'),
      ),
    );
    const component = openWithCash();
    component.submitCancel();
    expect(component.cancelError()).toBeTruthy();

    component.closeCancelModal();
    component.openCancelModal();

    expect(component.cancelError()).toBeNull();
  });

  it('2xx → closes the modal, reloads the plan and shows "Plan cancelado"', () => {
    api.cancel.and.returnValue(
      of({ success: true, data: { ...PLAN, state: 'cancelled' } as LayawayPlan }),
    );
    const component = openWithCash();

    component.submitCancel();

    expect(component.showCancelModal()).toBeFalse();
    expect(component.cancelError()).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('Plan cancelado');
    expect(toast.error).not.toHaveBeenCalled();
    expect(api.getById).toHaveBeenCalledTimes(2);
  });

  describe('abono de una cuota (QUI-1498)', () => {
    const open = () => {
      const component = fixture.componentInstance;
      component.openPaymentModal({ id: 8, amount: 50000, state: 'pending' } as LayawayInstallment);
      return component;
    };

    it('sin medio de pago no se puede guardar', () => {
      const component = open();
      expect(component.canSubmitPayment()).toBeFalse();
      component.submitPayment();
      expect(api.makePayment).not.toHaveBeenCalled();
    });

    it('un doble toque envía un solo abono, con su medio', () => {
      api.makePayment.and.returnValue(new Subject());
      const component = open();
      component.paymentMethodId.set(4);
      component.submitPayment();
      component.submitPayment();
      expect(api.makePayment).toHaveBeenCalledOnceWith(
        5,
        jasmine.objectContaining({ amount: 50000, installment_id: 8, store_payment_method_id: 4 }),
        jasmine.any(String),
      );
    });

    it('no ofrece los medios apagados ni el saldo del cliente', () => {
      expect(fixture.componentInstance.paymentMethods().map((m) => m.type)).toEqual([
        'cash',
        'bank_transfer',
      ]);
    });

    it('reintentar tras una falla de red lleva la misma clave, aunque se cierre la ventana', () => {
      api.makePayment.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
      const pay = () => {
        const component = open();
        component.paymentMethodId.set(4);
        component.submitPayment();
        component.closePaymentModal();
      };
      pay();
      pay();
      const [first, second] = api.makePayment.calls.allArgs().map(([, , key]) => key);
      expect(first).toBeTruthy();
      expect(second).toBe(first);
    });

    it('si el intento anterior ya quedó con otros datos, muestra el plan al día', () => {
      api.makePayment.and.returnValue(
        throwError(() => httpError(409, 'LAY_REQUEST_CHANGED_001', 'ya se guardó')),
      );
      const component = open();
      component.paymentMethodId.set(4);
      component.submitPayment();
      expect(component.showPaymentModal()).toBeFalse();
      expect(api.getById).toHaveBeenCalledTimes(2);
    });
  });
});
