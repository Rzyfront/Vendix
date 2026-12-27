import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { EmployeeAdvance } from '../../../interfaces/payroll.interface';
import { PayrollService } from '../../../services/payroll.service';
import { AdvanceDetailComponent } from './advance-detail.component';

/** QUI-1399: el anticipo se entrega y se paga diciendo de dónde es el dinero. */
describe('AdvanceDetailComponent', () => {
  const setup = async (status: string, over: Partial<EmployeeAdvance> = {}) => {
    const advance = {
      id: 3,
      status,
      amount_requested: 300_000,
      amount_pending: 300_000,
      installments: 2,
      ...over,
    } as unknown as EmployeeAdvance;
    const response = of({ success: true, data: advance });
    const service = jasmine.createSpyObj('PayrollService', {
      approveAdvance: response,
      registerAdvancePayment: response,
      markInstallmentPaid: response,
      cancelAdvance: response,
      getAdvance: response,
      getAdvancePaymentSources: of({
        success: true,
        data: {
          cash: {
            register_enabled: true,
            sessions: [
              { id: 6, name: 'Caja 1', opened_by_name: 'Ana', is_own: false },
              { id: 7, name: 'Caja 2', opened_by_name: 'Luis', is_own: false },
            ],
          },
          bank_accounts: [],
        },
      }),
    });
    const dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: PayrollService, useValue: service },
        { provide: DialogService, useValue: dialog },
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
    return { component: fixture.componentInstance, dialog, fixture, service };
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
        expected_pending: 300_000,
        payment_source: 'cash',
        cash_session_id: 4,
      }),
    );
    expect(component.payingInstallment()).toBeNull();
  });

  it('si el pago ya había entrado, muestra el saldo actual y no lo repite', async () => {
    const { component, service } = await setup('approved');
    service.registerAdvancePayment.and.returnValue(
      throwError(() => ({ error: { error_code: 'ADV_CHANGED_001' } })),
    );
    service.getAdvance.and.returnValue(
      of({
        success: true,
        data: { id: 3, status: 'repaying', amount_pending: '200000.00' } as any,
      }),
    );
    component.paymentForm.patchValue({ amount: 100_000 });
    component.paymentOrigin.set({ payment_source: 'other' });
    component.onRegisterPayment();

    expect(Number(component.advance()?.amount_pending)).toBe(200_000);
    expect(component.paymentForm.value.amount).toBeNull();
    // El mismo clic ya no envía nada.
    component.onRegisterPayment();
    expect(service.registerAdvancePayment).toHaveBeenCalledTimes(1);
  });

  it('al reabrir el mismo adelanto pregunta todo de nuevo', async () => {
    const { component, fixture } = await setup('approved');
    component.isOpen.set(true);
    await fixture.whenStable();
    component.paymentForm.patchValue({ amount: 100_000 });
    component.paymentOrigin.set({ payment_source: 'other' });
    component.onClose();
    await fixture.whenStable();
    component.isOpen.set(true);
    await fixture.whenStable();
    expect(component.paymentOrigin()).toBeNull();
    expect(component.paymentForm.value.amount).toBeNull();
  });

  it('cancelar confirma el valor y a dónde vuelve antes de mover el dinero', async () => {
    const { component, dialog, service } = await setup('approved', {
      delivered_from_cash: true,
    });
    dialog.confirm.and.resolveTo(false);
    await component.onCancel();
    expect(dialog.confirm.calls.mostRecent().args[0].message).toMatch(
      /\$300000.*vuelve a la caja/,
    );
    expect(service.cancelAdvance).not.toHaveBeenCalled();
    expect(component.actionLoading()).toBeFalse();

    dialog.confirm.and.resolveTo(true);
    await component.onCancel();
    expect(service.cancelAdvance).toHaveBeenCalledOnceWith(3, undefined);
  });

  it('si no salió de una caja, no promete que el dinero vuelve a ella', async () => {
    const { component, dialog, fixture } = await setup('approved', {
      delivered_from_cash: false,
    });
    expect(fixture.nativeElement.textContent).toContain('no entra dinero a ninguna');
    dialog.confirm.and.resolveTo(false);
    await component.onCancel();
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain(
      'no entra dinero a ninguna',
    );
  });

  it('con varias cajas ajenas abiertas, pregunta a cuál vuelve y cancela en esa', async () => {
    const { component, dialog, fixture, service } = await setup('approved', {
      delivered_from_cash: true,
    });
    const ok = service.cancelAdvance(3);
    service.cancelAdvance.calls.reset();
    service.cancelAdvance.and.returnValue(
      throwError(() => ({
        error: { error_code: 'EXPENSE_CASH_SESSION_CHOICE_REQUIRED' },
      })),
    );
    dialog.confirm.and.resolveTo(true);
    await component.onCancel();
    await fixture.whenStable();
    expect(component.cancelSessions().map(({ value }) => value)).toEqual([6, 7]);
    expect(fixture.nativeElement.querySelector('app-selector')).not.toBeNull();

    service.cancelAdvance.calls.reset();
    await component.onCancel();
    expect(service.cancelAdvance).not.toHaveBeenCalled();

    component.cancelSessionId.set(7);
    service.cancelAdvance.and.returnValue(ok);
    await component.onCancel();
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('Caja 2');
    expect(service.cancelAdvance).toHaveBeenCalledOnceWith(3, 7);
    expect(component.cancelSessions()).toEqual([]);
  });
});
