import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ToastService } from '../../../../../../../shared/components';
import type { PaymentSubmit } from '../../../../../../../shared/components/payment-collector/payment-collector.model';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import type { DepositPaymentInput } from '../service-stations.service';
import { DepositPaymentModalComponent, toDepositPaymentInput } from './deposit-payment-modal.component';

/** QUI-1195: one payment modal for every deposit; it hands back the body the deposit endpoints take. */
describe('DepositPaymentModalComponent', () => {
  const submit = (over: Partial<PaymentSubmit> = {}): PaymentSubmit =>
    ({ storePaymentMethodId: 4, methodType: 'cash', amount: 50000, mode: 'contado', method: {} as never, ...over }) as PaymentSubmit;

  describe('toDepositPaymentInput', () => {
    it('maps a cash submit to method, store method and amount', () => {
      expect(toDepositPaymentInput(submit(), 'req-1')).toEqual({
        amount: 50000,
        method: 'cash',
        store_payment_method_id: 4,
        request_id: 'req-1',
      });
    });

    it('maps a transfer submit keeping the chosen bank account', () => {
      expect(toDepositPaymentInput(submit({ storePaymentMethodId: 7, methodType: 'bank_transfer', bankAccountId: 12 }), 'req-2')).toEqual({
        amount: 50000,
        method: 'bank_transfer',
        store_payment_method_id: 7,
        bank_account_id: 12,
        request_id: 'req-2',
      });
    });

    it('returns null without a positive amount or a method', () => {
      expect(toDepositPaymentInput(submit({ amount: 0 }), 'r')).toBeNull();
      expect(toDepositPaymentInput(submit({ methodType: '' }), 'r')).toBeNull();
    });
  });

  describe('component', () => {
    let toast: jasmine.SpyObj<Pick<ToastService, 'error'>>;
    let confirmed: DepositPaymentInput[];

    const create = (inputs: Record<string, unknown> = {}) => {
      toast = jasmine.createSpyObj('ToastService', ['error']);
      TestBed.configureTestingModule({
        imports: [DepositPaymentModalComponent],
        providers: [
          provideZonelessChangeDetection(),
          { provide: ToastService, useValue: toast },
          { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        ],
      }).overrideComponent(DepositPaymentModalComponent, { set: { template: '', imports: [] } });
      const fixture = TestBed.createComponent(DepositPaymentModalComponent);
      fixture.componentRef.setInput('amount', 50000);
      for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
      confirmed = [];
      fixture.componentInstance.confirmed.subscribe((v) => confirmed.push(v));
      fixture.detectChanges();
      return { fixture, c: fixture.componentInstance };
    };

    it('emits the confirmed deposit with the transfer bank account', () => {
      const { c } = create();
      c.onSubmit(submit({ storePaymentMethodId: 7, methodType: 'bank_transfer', bankAccountId: 12 }));
      expect(confirmed.length).toBe(1);
      expect(confirmed[0]).toEqual(jasmine.objectContaining({ method: 'bank_transfer', bank_account_id: 12, amount: 50000 }));
    });

    it('refuses an amount below the minimum and says so', () => {
      const { c } = create({ minimum: 80000 });
      c.onSubmit(submit({ amount: 50000 }));
      expect(confirmed).toEqual([]);
      expect(toast.error).toHaveBeenCalledWith('El anticipo debe ser de al menos $80000.');
      c.onSubmit(submit({ amount: 80000 }));
      expect(confirmed.length).toBe(1);
    });

    it('shows the minimum next to the subtitle', () => {
      const { c } = create({ minimum: 80000, subtitle: 'Mesa 3' });
      expect(c.subtitleText()).toBe('Mesa 3 · Mínimo $80000');
    });

    it('keeps the same request_id across a failed attempt and mints a new one on reopen', () => {
      const { fixture, c } = create();
      c.open.set(true);
      fixture.detectChanges();
      c.onSubmit(submit());
      c.onSubmit(submit());
      expect(confirmed[0].request_id).toBe(confirmed[1].request_id);

      c.open.set(false);
      fixture.detectChanges();
      c.open.set(true);
      fixture.detectChanges();
      c.onSubmit(submit());
      expect(confirmed[2].request_id).not.toBe(confirmed[0].request_id);
    });
  });
});
