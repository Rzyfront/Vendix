import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { EmployeeAdvance } from '../../../interfaces/payroll.interface';
import { PayrollService } from '../../../services/payroll.service';
import { AdvanceDetailComponent } from './advance-detail.component';

/** QUI-1399: el anticipo se entrega y se paga diciendo de dónde es el dinero. */
describe('AdvanceDetailComponent', () => {
  const setup = async (status: string) => {
    const advance = {
      id: 3,
      status,
      amount_requested: 300_000,
      amount_pending: 300_000,
      installments: 2,
    } as unknown as EmployeeAdvance;
    const response = of({ success: true, data: advance });
    const service = jasmine.createSpyObj('PayrollService', {
      approveAdvance: response,
      registerAdvancePayment: response,
      markInstallmentPaid: response,
    });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: PayrollService, useValue: service },
        { provide: ToastService, useValue: { show: () => undefined } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (value: number) => `$${value}` },
        },
      ],
    });
    // Conserva la plantilla real; los hijos quedan como etiquetas sin lógica.
    TestBed.overrideComponent(AdvanceDetailComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(AdvanceDetailComponent);
    fixture.componentRef.setInput('advanceInput', advance);
    await fixture.whenStable();
    return { component: fixture.componentInstance, fixture, service };
  };

  it('no aprueba hasta saber de dónde sale el dinero', async () => {
    const { component, service } = await setup('pending');
    component.onApprove();
    expect(service.approveAdvance).not.toHaveBeenCalled();

    component.approvalOrigin.set({ payment_source: 'bank', bank_account_id: 5 });
    component.onApprove();
    expect(service.approveAdvance).toHaveBeenCalledOnceWith(3, {
      payment_source: 'bank',
      bank_account_id: 5,
    });
    expect(component.approvalOrigin()).toBeNull();
  });

  it('pagar una cuota la lleva al formulario y pregunta a dónde entró el dinero', async () => {
    const { component, fixture, service } = await setup('approved');
    component.onMarkInstallmentPaid({
      id: 8,
      installment_number: 1,
      amount: 150_000,
    } as any);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Pagando la cuota #1');
    component.onRegisterPayment();
    expect(service.markInstallmentPaid).not.toHaveBeenCalled();

    component.paymentOrigin.set({ payment_source: 'cash', cash_session_id: 4 });
    component.onRegisterPayment();
    expect(service.markInstallmentPaid).toHaveBeenCalledOnceWith(
      3,
      8,
      jasmine.objectContaining({
        amount: 150_000,
        payment_source: 'cash',
        cash_session_id: 4,
      }),
    );
    expect(component.payingInstallment()).toBeNull();
  });
});
