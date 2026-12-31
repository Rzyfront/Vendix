import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { PaymentMethodsService } from '../../../settings/payments/services/payment-methods.service';
import { PaymentRequest } from '../../interfaces/payment-request.interface';
import { PaymentRequestsService } from '../../services/payment-requests.service';
import { PaymentRequestDetailModalComponent } from './payment-request-detail-modal.component';

describe('PaymentRequestDetailModalComponent: ticket al confirmar', () => {
  let api: jasmine.SpyObj<PaymentRequestsService>;
  let afterCharge: jasmine.Spy;

  beforeEach(() => {
    api = jasmine.createSpyObj<PaymentRequestsService>('PaymentRequestsService', ['confirm', 'reject', 'recoverTicket']);
    afterCharge = jasmine.createSpy('afterCharge').and.resolveTo();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: PaymentRequestsService, useValue: api },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: {} },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge } },
      ],
    });
    TestBed.overrideComponent(PaymentRequestDetailModalComponent, { set: { template: '', imports: [] } });
  });

  function create(): PaymentRequestDetailModalComponent {
    const fixture = TestBed.createComponent(PaymentRequestDetailModalComponent);
    fixture.componentRef.setInput('request', { id: 3, status: 'awaiting_confirmation' } as PaymentRequest);
    fixture.componentRef.setInput('canManage', true);
    return fixture.componentInstance;
  }

  it('confirmar una reserva pide una vez el ticket de la orden que devuelve el servidor', () => {
    api.confirm.and.returnValue(of({ data: { order_id: 7, await_payment: true, invoice: false } }));
    create().confirmPayment();
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { awaitPayment: true, invoice: false });
  });

  it('sin orden en la respuesta no hay a qué sacarle ticket', () => {
    api.confirm.and.returnValue(of({ data: {} }));
    create().confirmPayment();
    expect(afterCharge).toHaveBeenCalledOnceWith(undefined, {});
  });

  it('si se pierde la respuesta al confirmar, manda a revisar si quedó cobrada', () => {
    const lost = { status: 0 };
    api.confirm.and.returnValue(throwError(() => lost));
    create().confirmPayment();
    expect(api.recoverTicket).toHaveBeenCalledOnceWith(3, lost, jasmine.any(Number));
  });

  it('un confirmar fallido o un rechazo no piden ticket', () => {
    api.confirm.and.returnValue(throwError(() => new Error('red')));
    api.reject.and.returnValue(of({}));
    const component = create();
    component.confirmPayment();
    component.rejectReason.set('No llegó el dinero');
    component.pendingAction.set('reject');
    component.rejectReceipt();
    expect(afterCharge).not.toHaveBeenCalled();
  });
});
