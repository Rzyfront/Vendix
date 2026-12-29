import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { TransferMark } from '../../interfaces/payment-center.interface';
import { PaymentCenterService } from '../../services/payment-center.service';
import { TransferMarkComponent } from './transfer-mark.component';

const mark = (overrides: Partial<TransferMark> = {}): TransferMark => ({
  payment_id: 10,
  ref: 'order_payment:10',
  validation_state: 'pending',
  collected: true,
  bank_connected: true,
  ...overrides,
});

describe('TransferMarkComponent (QUI-1488)', () => {
  let read: jasmine.Spy;
  let allowed: boolean;

  beforeEach(() => {
    allowed = true;
    read = jasmine.createSpy('orderVerification').and.returnValue(of([mark(), mark({ payment_id: 11, ref: 'order_payment:11', validation_state: 'rejected' })]));
    TestBed.configureTestingModule({
      imports: [TransferMarkComponent],
      providers: [
        provideRouter([]),
        { provide: PaymentCenterService, useValue: { orderVerification: read } },
        { provide: AuthFacade, useValue: { hasPermission: () => allowed } },
      ],
    });
  });

  const render = (order: { id: number }, paymentId: number) => {
    const fixture = TestBed.createComponent(TransferMarkComponent);
    fixture.componentRef.setInput('order', order);
    fixture.componentRef.setInput('paymentId', paymentId);
    fixture.detectChanges();
    TestBed.tick();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  it('cada transferencia dice su marca y la orden se consulta una sola vez', () => {
    const order = { id: 7 };
    expect(render(order, 10).textContent).toContain('Por verificar');
    expect(render(order, 11).textContent).toContain('No llegó');
    expect(read).toHaveBeenCalledOnceWith(7);
    render({ id: 7 }, 10);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('sin permiso, sin marca o con error no muestra nada', () => {
    expect(render({ id: 7 }, 99).textContent?.trim()).toBe('');
    read.and.returnValue(throwError(() => new Error('sin conexión')));
    expect(render({ id: 7 }, 10).textContent?.trim()).toBe('');
    allowed = false;
    read.calls.reset();
    expect(render({ id: 7 }, 10).textContent?.trim()).toBe('');
    expect(read).not.toHaveBeenCalled();
  });
});
