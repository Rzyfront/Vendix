import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../../../shared/components';
import { PaymentMethodsService } from '../../../../../../settings/payments/services/payment-methods.service';
import { ServiceStationsService } from '../../../service-stations.service';
import { DepositPanelComponent } from './deposit-panel.component';

/** QUI-1195 — the recharge goes through the shared deposit payment modal (method + bank account). */
describe('DepositPanelComponent — recharge', () => {
  let api: jasmine.SpyObj<Pick<ServiceStationsService, 'rechargeDeposit'>>;
  let toast: jasmine.SpyObj<Pick<ToastService, 'success' | 'error'>>;

  const create = () => {
    api = jasmine.createSpyObj('ServiceStationsService', ['rechargeDeposit']);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [DepositPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ServiceStationsService, useValue: api },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: ToastService, useValue: toast },
      ],
    }).overrideComponent(DepositPanelComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(DepositPanelComponent);
    fixture.componentRef.setInput('sessionId', 30);
    fixture.componentRef.setInput('deposit', {
      required: 100000,
      received: 100000,
      applied: 0,
      balance: 100000,
      remaining_for_consumption: 0,
      policy: 'required',
      exhausted_policy: 'recharge',
      leftover_policy: 'refund_or_credit',
      settled_at: null,
    });
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  const payment = { amount: 40000, method: 'bank_transfer', store_payment_method_id: 7, bank_account_id: 12, request_id: 'req-1' };

  it('opens suggesting the shortfall, else the station deposit', () => {
    const c = create();
    c.openRecharge(25000);
    expect(c.showRecharge()).toBeTrue();
    expect(c.rechargeSuggested()).toBe(25000);
    c.openRecharge();
    expect(c.rechargeSuggested()).toBe(100000);
  });

  it('sends the bank account with the recharge and reports it so the page can resume', () => {
    const c = create();
    api.rechargeDeposit.and.returnValue(of({}));
    const events: string[] = [];
    c.recharged.subscribe(() => events.push('recharged'));
    c.changed.subscribe(() => events.push('changed'));
    c.openRecharge();
    c.submitRecharge(payment);
    expect(api.rechargeDeposit).toHaveBeenCalledOnceWith(30, payment);
    expect(events).toEqual(['recharged', 'changed']);
    expect(c.showRecharge()).toBeFalse();
  });

  it('keeps the modal open and the same request on error', () => {
    const c = create();
    api.rechargeDeposit.and.returnValue(throwError(() => ({ error: { message: 'Caja cerrada' } })));
    c.openRecharge();
    c.submitRecharge(payment);
    expect(c.showRecharge()).toBeTrue();
    expect(c.recharging()).toBeFalse();
    expect(toast.error).toHaveBeenCalled();
    c.submitRecharge(payment);
    expect(api.rechargeDeposit.calls.argsFor(1)[1].request_id).toBe('req-1');
  });
});
