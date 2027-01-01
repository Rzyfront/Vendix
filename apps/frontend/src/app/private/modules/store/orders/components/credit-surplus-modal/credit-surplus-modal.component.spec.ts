import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { StoreOrdersService } from '../../services/store-orders.service';
import { CarteraService } from '../../../accounting/services/cartera.service';
import { CreditSurplusModalComponent } from './credit-surplus-modal.component';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';

/** QUI-1360 — devolver o abonar lo que el cliente pagó de más en línea. */
describe('CreditSurplusModalComponent', () => {
  let fixture: ComponentFixture<CreditSurplusModalComponent>;
  let orders: jasmine.SpyObj<StoreOrdersService>;
  let toast: jasmine.SpyObj<ToastService>;
  let events: string[];
  let afterCharge: jasmine.Spy;
  let recoverCharge: jasmine.Spy;
  let getReceivable: jasmine.Spy;

  const open = (balance = 8000, can = { canReturn: true, canApply: true }) => {
    Object.entries(can).forEach(([name, value]) => fixture.componentRef.setInput(name, value));
    orders.getCreditSurplus.and.returnValue(
      of({
        payment_id: 77,
        pending_amount: 20000,
        receivables: [
          { accounts_receivable_id: 92, order_id: 2, order_number: 'CR-2', balance, same_order: false },
        ],
      }),
    );
    fixture.componentRef.setInput('paymentId', 77);
    fixture.detectChanges();
  };
  const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');

  beforeEach(() => {
    orders = jasmine.createSpyObj('orders', ['getCreditSurplus', 'returnCreditSurplus', 'applyCreditSurplus']);
    toast = jasmine.createSpyObj('toast', ['success', 'error']);
    afterCharge = jasmine.createSpy('afterCharge').and.resolveTo();
    recoverCharge = jasmine.createSpy('recoverCharge').and.resolveTo();
    getReceivable = jasmine.createSpy('getReceivable').and.returnValue(of({ data: { last_payment_date: '2026-12-31T20:00:00Z' } }));
    TestBed.configureTestingModule({
      imports: [CreditSurplusModalComponent],
      providers: [
        { provide: StoreOrdersService, useValue: orders },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge, recoverCharge } },
        { provide: CarteraService, useValue: { getReceivable } },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}`, loadCurrency: () => undefined } },
      ],
    });
    fixture = TestBed.createComponent(CreditSurplusModalComponent);
    fixture.componentRef.setInput('canReturn', true);
    fixture.componentRef.setInput('canApply', true);
    events = [];
    fixture.componentInstance.resolved.subscribe(() => events.push('resolved'));
    fixture.componentInstance.closed.subscribe(() => events.push('closed'));
  });
  afterEach(() => fixture.destroy());

  it('devuelve todo lo pendiente en efectivo solo después de confirmar', () => {
    const answer = new Subject<any>();
    orders.returnCreditSurplus.and.returnValue(answer);
    open();
    const modal = fixture.componentInstance;
    expect(modal.amount()).toBe(0);
    modal.choice.set('cash');
    modal.confirming.set(true);
    fixture.detectChanges();
    expect(text()).toContain('Vas a entregarle $20000 en efectivo al cliente');
    expect(orders.returnCreditSurplus).not.toHaveBeenCalled();
    modal.submit();
    modal.submit();
    expect(orders.returnCreditSurplus).toHaveBeenCalledOnceWith(77, { amount: 20000, method: 'cash' });
    answer.next({ resolution: { amount: 20000 } });
    expect(events).toEqual(['resolved', 'closed']);
    expect(afterCharge).not.toHaveBeenCalled();
  });

  it('abona hasta lo que debe la venta y dice cuánto sigue por conciliar', () => {
    orders.applyCreditSurplus.and.returnValue(of({ resolution: { amount: 8000 } } as any));
    open();
    const modal = fixture.componentInstance;
    modal.choice.set('ar:92');
    expect(modal.confirmation()).toBe(
      'Vas a abonar $8000 a la venta CR-2. Quedará debiendo $0. $12000 seguirán por conciliar.',
    );
    modal.submit();
    expect(orders.applyCreditSurplus).toHaveBeenCalledOnceWith(77, { amount: 8000, accounts_receivable_id: 92 });
    expect(afterCharge).toHaveBeenCalledOnceWith(2, { invoice: false });
  });

  it('si se pierde la respuesta del abono, revisa si la venta quedó pagada', () => {
    const lost = { status: 504 };
    orders.applyCreditSurplus.and.returnValue(throwError(() => lost));
    open();
    fixture.componentInstance.choice.set('ar:92');
    fixture.componentInstance.submit();
    expect(recoverCharge).toHaveBeenCalledOnceWith(lost, jasmine.any(Function), {
      invoice: false,
      since: jasmine.any(Number),
    });
    // La fecha del abono distingue este cobro del que haya hecho otro equipo.
    let found: unknown;
    recoverCharge.calls.mostRecent().args[1]().subscribe((value: unknown) => (found = value));
    expect(getReceivable).toHaveBeenCalledOnceWith(92);
    expect(found).toEqual({ orderIds: [2], doneAt: '2026-12-31T20:00:00Z' });
    expect(afterCharge).not.toHaveBeenCalled();
  });

  it('cerrar antes de la respuesta no pierde el ticket', () => {
    const answer = new Subject<any>();
    orders.applyCreditSurplus.and.returnValue(answer);
    open();
    fixture.componentInstance.choice.set('ar:92');
    fixture.componentInstance.submit();
    fixture.destroy();
    answer.next({ resolution: { amount: 8000 } });
    expect(afterCharge).toHaveBeenCalledOnceWith(2, { invoice: false });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('solo ofrece lo que la persona tiene permiso de hacer', () => {
    const values = () => fixture.componentInstance.choices().map((choice) => choice.value);
    open(8000, { canReturn: true, canApply: false });
    expect(values()).toEqual(['cash', 'bank_transfer']);
    fixture.componentRef.setInput('canReturn', false);
    fixture.componentRef.setInput('canApply', true);
    expect(values()).toEqual(['ar:92']);
  });

  it('si otra persona ya lo movió, avisa y recarga la orden', () => {
    orders.returnCreditSurplus.and.returnValue(
      throwError(() => Object.assign(new Error('Ya no hay dinero'), { errorCode: 'PAY_SURPLUS_NOT_FOUND_001' })),
    );
    open();
    fixture.componentInstance.choice.set('bank_transfer');
    fixture.componentInstance.submit();
    expect(toast.error).toHaveBeenCalledOnceWith('Ya no hay dinero');
    expect(events).toEqual(['resolved', 'closed']);
  });

  it('al abrir dice por qué no se puede usar, si hay una devolución en curso', () => {
    open();
    orders.getCreditSurplus.and.returnValue(
      throwError(() => Object.assign(new Error('Hay una devolución en curso'), { errorCode: 'PAY_SURPLUS_BLOCKED_001' })),
    );
    fixture.componentRef.setInput('paymentId', 78);
    fixture.detectChanges();
    expect(text()).toContain('Hay una devolución en curso');
    orders.getCreditSurplus.and.returnValue(throwError(() => new Error('red')));
    fixture.componentRef.setInput('paymentId', 79);
    fixture.detectChanges();
    expect(text()).toContain('No se pudo consultar el dinero por conciliar');
  });

  it('un error de red deja el modal abierto para reintentar', () => {
    orders.returnCreditSurplus.and.returnValue(throwError(() => new Error('red')));
    open();
    fixture.componentInstance.choice.set('cash');
    fixture.componentInstance.submit();
    expect(fixture.componentInstance.saving()).toBeFalse();
    expect(events).toEqual([]);
  });
});
