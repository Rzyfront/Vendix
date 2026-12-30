import { provideZonelessChangeDetection } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { RewardsAdminService } from '../../services/rewards-admin.service';
import { StoreCouponModalComponent } from './store-coupon-modal.component';

describe('StoreCouponModalComponent (QUI-1531)', () => {
  const coupon = { name: 'Mes gratis', description: null, duration_days: 30, expires_at: null };
  let api: jasmine.SpyObj<RewardsAdminService>;
  let fixture: ComponentFixture<StoreCouponModalComponent>;
  const modal = () =>
    fixture.componentInstance as unknown as {
      code: { setValue(v: string): void };
      next(): void;
      error(): string | null;
    };
  const text = () => fixture.nativeElement.textContent as string;

  beforeEach(() => {
    api = jasmine.createSpyObj<RewardsAdminService>('api', ['checkCoupon', 'applyCoupon']);
    api.checkCoupon.and.returnValue(of(coupon));
    api.applyCoupon.and.returnValue(of(coupon));
    TestBed.configureTestingModule({
      imports: [StoreCouponModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: RewardsAdminService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['success', 'error']) },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: String,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            currentCurrency: () => null,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(StoreCouponModalComponent);
    fixture.componentRef.setInput('store', { id: 5, name: 'Tienda Prueba' });
    fixture.detectChanges();
  });

  it('shows what the coupon gives before adding it', () => {
    const applied = jasmine.createSpy('applied');
    fixture.componentInstance.applied.subscribe(applied);
    modal().code.setValue(' MES ');
    modal().next();
    fixture.detectChanges();

    expect(api.checkCoupon).toHaveBeenCalledOnceWith(5, 'MES');
    expect(api.applyCoupon).not.toHaveBeenCalled();
    expect(text()).toContain('Mes gratis');
    expect(text()).toContain('Dura 30 días.');

    modal().next();
    expect(api.applyCoupon).toHaveBeenCalledOnceWith(5, 'MES');
    expect(applied).toHaveBeenCalledTimes(1);
  });

  it('checks again when the code changes', () => {
    modal().code.setValue('MES');
    modal().next();
    modal().code.setValue('OTRO');
    modal().next();
    expect(api.checkCoupon).toHaveBeenCalledWith(5, 'OTRO');
    expect(api.applyCoupon).not.toHaveBeenCalled();
  });

  it('says which coupon the store already has and does not add the new one', () => {
    const message =
      'Esta tienda ya tiene el cupón «Amigos», vigente hasta el 29 de enero de 2027. ' +
      'Mientras siga vigente, este cupón no lo reemplaza.';
    api.checkCoupon.and.returnValue(
      throwError(
        () => new HttpErrorResponse({ status: 409, error: { error_code: 'PROMO_001', message } }),
      ),
    );
    modal().code.setValue('MES');
    modal().next();
    fixture.detectChanges();
    expect(text()).toContain(message);
    modal().next();
    expect(api.applyCoupon).not.toHaveBeenCalled();
  });

  it('says why a coupon does not work', () => {
    api.checkCoupon.and.returnValue(throwError(() => new Error('x')));
    modal().code.setValue('MALO');
    modal().next();
    expect(modal().error()).toBeTruthy();
    expect(api.applyCoupon).not.toHaveBeenCalled();
  });
});
