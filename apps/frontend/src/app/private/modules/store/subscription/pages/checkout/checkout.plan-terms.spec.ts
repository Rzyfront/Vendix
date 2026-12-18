import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { SubscriptionFacade } from '../../../../../../core/store/subscription/subscription.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { StoreSubscriptionService } from '../../services/store-subscription.service';
import { PlanIntentService } from '../../../../../../core/services/plan-intent.service';
import { WompiCheckoutService } from '../../../../../../core/services/wompi-checkout.service';
import { CheckoutComponent } from './checkout.component';

/**
 * PR A planes — the checkout reads the terms of the TARGET plan from the
 * preview. A promotional/redeemed plan is not in `getPlans()`; it must still
 * show the box and send `terms_version`, or the backend rejects the commit.
 */
describe('CheckoutComponent: términos del plan destino', () => {
  const PROMO_TERMS = {
    text: 'Términos del plan promocional',
    version: 3,
    is_default: false,
    version_label: 'v3',
  };

  let service: jasmine.SpyObj<StoreSubscriptionService>;
  let toast: jasmine.SpyObj<ToastService>;

  function setup(terms: unknown) {
    service = jasmine.createSpyObj<StoreSubscriptionService>('StoreSubscriptionService', [
      'getPlans',
      'checkoutPreview',
      'checkoutCommit',
      'getBillingProfile',
      'cancelPendingChange',
    ]);
    // The promotional plan 40 is NOT in the listing.
    service.getPlans.and.returnValue(of({ success: true, data: [{ id: 1, name: 'Básico' }] } as any));
    service.checkoutPreview.and.returnValue(
      of({
        success: true,
        data: {
          proration: null,
          invoice: null,
          free_plan: {
            plan: { id: 40, code: 'promo', name: 'Promo', effective_price: '0.00', billing_cycle: 'monthly' },
          },
          coupon: null,
          terms,
        },
      } as any),
    );
    service.checkoutCommit.and.returnValue(of({ success: true, data: { widget: null } } as any));
    service.getBillingProfile.and.returnValue(
      of({ profile: null, enabled: false, complete: true, locked: false } as any),
    );
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'info', 'success', 'warning']);

    TestBed.configureTestingModule({
      imports: [CheckoutComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSubscriptionService, useValue: service },
        { provide: ToastService, useValue: toast },
        { provide: PlanIntentService, useValue: { clearEverywhere: () => {} } },
        { provide: WompiCheckoutService, useValue: { openWidget: jasmine.createSpy() } },
        {
          provide: SubscriptionFacade,
          useValue: {
            appliedCoupon: signal(null),
            couponValidating: signal(false),
            couponError: signal(null),
            status: signal('active'),
            current: signal(null),
            loadCurrent: jasmine.createSpy('loadCurrent'),
            validateCoupon: jasmine.createSpy('validateCoupon'),
            clearCoupon: jasmine.createSpy('clearCoupon'),
            pollSubscriptionUntilActive: jasmine.createSpy('poll'),
          },
        },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ planId: '40' }),
              queryParamMap: convertToParamMap({}),
            },
          },
        },
      ],
    });
    // The rule lives in the component class; the template's child components
    // need a full app shell, so it is replaced by the terms block alone.
    TestBed.overrideComponent(CheckoutComponent, {
      set: {
        imports: [],
        template: `
          @if (planTerms(); as terms) {
            <div data-testid="checkout-plan-terms">{{ terms.text }}</div>
          }
        `,
      },
    });
    const fixture = TestBed.createComponent(CheckoutComponent);
    fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    return fixture;
  }

  it('a plan missing from the listing shows the terms the preview returned', () => {
    const fixture = setup(PROMO_TERMS);
    const cmp = fixture.componentInstance;

    expect(cmp.selectedPlan()).toBeNull();
    expect(cmp.planTerms()).toEqual({ text: PROMO_TERMS.text, version: 3 });
    const box = fixture.nativeElement.querySelector('[data-testid="checkout-plan-terms"]');
    expect(box?.textContent).toContain('Términos del plan promocional');
  });

  it('without ticking the box the commit is not sent', () => {
    const fixture = setup(PROMO_TERMS);

    fixture.componentInstance.confirmCheckout();

    expect(toast.error).toHaveBeenCalledWith('Debes aceptar los términos y condiciones del plan');
    expect(service.checkoutCommit).not.toHaveBeenCalled();
  });

  it('after ticking the box the commit sends the preview terms version', () => {
    const fixture = setup(PROMO_TERMS);
    const cmp = fixture.componentInstance;

    cmp.termsAccepted.set(true);
    cmp.confirmCheckout();

    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
    const args = service.checkoutCommit.calls.mostRecent().args;
    expect(args[0]).toBe('40');
    expect(args[7]).toEqual({ accepted: true, version: 3 });
  });

  it('a preview without terms (older backend) asks for nothing', () => {
    const fixture = setup(undefined);
    const cmp = fixture.componentInstance;

    expect(cmp.planTerms()).toBeNull();
    cmp.confirmCheckout();

    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
    expect(service.checkoutCommit.calls.mostRecent().args[7]).toBeUndefined();
  });
});
