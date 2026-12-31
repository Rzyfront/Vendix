import { HttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ReceivablePaymentModalComponent } from './receivable-payment-modal.component';
import { CarteraService } from '../../services/cartera.service';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { AccountReceivable } from '../../interfaces/cartera.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../shared/components/index';

/**
 * Como dueño en Contabilidad → Cartera, quiero que «Registrar Cobro» me exija
 * el método de pago, para que el asiento entre a la caja o al banco correcto.
 */
describe('ReceivablePaymentModalComponent — método de pago obligatorio (u3-21)', () => {
  const HINT = 'Elige el método de pago para registrar el cobro.';
  const registerArPayment = jasmine.createSpy('registerArPayment');
  let fixture: ComponentFixture<ReceivablePaymentModalComponent>;

  const text = () => document.body.textContent ?? '';
  const submitButton = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('app-button button')).find((b) =>
      b.textContent?.includes('Registrar Cobro'),
    )!;

  beforeEach(async () => {
    registerArPayment.calls.reset();
    registerArPayment.and.returnValue(of({ data: {} }));
    TestBed.configureTestingModule({
      imports: [ReceivablePaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CarteraService, useValue: { registerArPayment } },
        {
          provide: CurrencyFormatService,
          useValue: jasmine.createSpyObj('CurrencyFormatService', {
            format: '$ 1.000.000',
            currentCurrency: null,
            currencySymbol: '$',
            currencyCode: 'COP',
            currencyDecimals: 0,
            currencyPosition: 'before',
            currencyFormatStyle: 'comma_dot',
            loadCurrency: Promise.resolve(),
          }),
        },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    fixture = TestBed.createComponent(ReceivablePaymentModalComponent);
    fixture.componentRef.setInput('receivable', {
      id: 50,
      balance: 1000000,
      document_number: 'ORD-42',
    } as AccountReceivable);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
  });

  it('sin método no envía: el botón queda deshabilitado y se ve qué falta', async () => {
    expect(submitButton().disabled).toBeTrue();
    expect(text()).toContain(HINT);

    await fixture.componentInstance.onSubmit();

    expect(registerArPayment).not.toHaveBeenCalled();
  });

  it('al elegir el método en pantalla se habilita, se va el aviso y se envía ese método', async () => {
    const select = document.querySelector<HTMLSelectElement>('app-selector select')!;
    select.selectedIndex = Array.from(select.options).findIndex((o) =>
      o.textContent?.includes('Transferencia'),
    );
    select.dispatchEvent(new Event('change'));
    await fixture.whenStable();

    expect(submitButton().disabled).toBeFalse();
    expect(text()).not.toContain(HINT);

    submitButton().click();
    await fixture.whenStable();

    expect(registerArPayment).toHaveBeenCalledOnceWith(
      50,
      jasmine.objectContaining({ amount: 1000000, payment_method: 'bank_transfer' }),
    );
  });
});

describe('CarteraService — ticket al cobrar una venta desde Cartera', () => {
  const charge = (source_type: string): jasmine.Spy => {
    const ticket = jasmine.createSpy('afterCharge');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: HttpClient, useValue: { post: () => of({ data: { ar: { source_type, source_id: 42 } } }) } },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: ticket } },
      ],
    });
    TestBed.inject(CarteraService).registerArPayment(50, { amount: 1000 }).subscribe();
    return ticket;
  };

  it('el cobro de una venta pide el ticket una vez, con la orden', () => {
    expect(charge('credit_sale')).toHaveBeenCalledOnceWith(42, { invoice: false });
  });

  it('una cuenta que no es de una orden no lo pide', () => {
    expect(charge('layaway')).not.toHaveBeenCalled();
  });
});
