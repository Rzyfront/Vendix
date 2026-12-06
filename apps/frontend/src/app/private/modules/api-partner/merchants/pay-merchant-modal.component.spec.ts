import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { WompiCheckoutService } from '../../../../core/services/wompi-checkout.service';
import { OrgSubscriptionsService } from '../../organization/subscriptions/services/org-subscriptions.service';
import {
  CYCLE_LABEL,
  NO_REFUND_NOTICE,
  PayMerchantModalComponent,
  previewChargeAmount,
} from './pay-merchant-modal.component';

const API_PLAN = {
  id: 3,
  name: 'Vendix Factura API',
  code: 'vendix-api',
  base_price: '499000.00',
  billing_cycle: 'annual',
  tax_rate_pct: '19',
  is_api_plan: true,
};
const STORE_PLAN = { ...API_PLAN, id: 4, name: 'Pro', code: 'pro', is_api_plan: false };

/** S6, K9 — pay or renew one comercio with the organization checkout. */
describe('PayMerchantModalComponent', () => {
  let orgSubs: jasmine.SpyObj<OrgSubscriptionsService>;
  let wompi: jasmine.SpyObj<WompiCheckoutService>;

  function setup(plans: unknown[], preview: unknown) {
    orgSubs = jasmine.createSpyObj<OrgSubscriptionsService>('OrgSubscriptionsService', [
      'getPlans',
      'previewPlanChange',
      'commitPlanChange',
    ]);
    orgSubs.getPlans.and.returnValue(of({ success: true, data: plans } as any));
    orgSubs.previewPlanChange.and.returnValue(of({ success: true, data: preview } as any));
    orgSubs.commitPlanChange.and.returnValue(of({ success: true, data: { widget: null } } as any));
    wompi = jasmine.createSpyObj<WompiCheckoutService>('WompiCheckoutService', ['openWidget']);

    TestBed.configureTestingModule({
      imports: [PayMerchantModalComponent],
      providers: [
        { provide: OrgSubscriptionsService, useValue: orgSubs },
        { provide: WompiCheckoutService, useValue: wompi },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['info', 'error']) },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    TestBed.overrideComponent(PayMerchantModalComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(PayMerchantModalComponent);
    fixture.componentRef.setInput('storeId', 11);
    const cmp = fixture.componentInstance;
    cmp.load();
    return cmp;
  }

  const check = { target: { checked: true } } as unknown as Event;

  it('«Pagar $X» shows the preview invoice total (tax included), not the plan base price', () => {
    const cmp = setup([STORE_PLAN, API_PLAN], {
      invoice: { total: '593810.00' },
      proration: { proration_amount: '499000.00' },
      terms: null,
    });
    expect(orgSubs.getPlans).toHaveBeenCalledWith(11);
    expect(orgSubs.previewPlanChange).toHaveBeenCalledWith(11, 3);
    expect(cmp.plan()?.id).toBe(3);
    expect(cmp.amount()).toBe(593810);
    expect(cmp.payLabel()).toBe('Pagar $593810');
    expect(cmp.taxLabel()).toBe('Incluye IVA del 19 %.');
  });

  it('a renewal without an invoice uses the proration amount', () => {
    const cmp = setup([API_PLAN], { invoice: null, proration: { proration_amount: '450000.00' } });
    expect(cmp.payLabel()).toBe('Pagar $450000');
  });

  it('only the API plan is offered: without one there is nothing to pay', () => {
    const cmp = setup([STORE_PLAN], { invoice: { total: '1' } });
    expect(cmp.plan()).toBeNull();
    expect(orgSubs.previewPlanChange).not.toHaveBeenCalled();
    expect(cmp.payLabel()).toBe('Pagar');
    expect(cmp.canPay()).toBeFalse();
  });

  it('asks the no-refund policy and the terms before the commit, and sends both', () => {
    const cmp = setup([API_PLAN], {
      invoice: { total: '499000.00' },
      terms: { text: 'Términos del plan API', version: 2 },
    });
    expect(cmp.noRefundNotice).toBe(NO_REFUND_NOTICE);
    expect(cmp.canPay()).toBeFalse();
    cmp.pay();
    expect(orgSubs.commitPlanChange).not.toHaveBeenCalled();

    cmp.toggleNoRefund(check);
    expect(cmp.canPay()).toBeFalse();
    cmp.toggleTerms(check);
    expect(cmp.canPay()).toBeTrue();

    const settled = jasmine.createSpy('settled');
    cmp.settled.subscribe(settled);
    cmp.pay();
    expect(orgSubs.commitPlanChange).toHaveBeenCalledWith(
      11,
      3,
      jasmine.objectContaining({
        no_refund_acknowledged: true,
        no_refund_acknowledged_at: jasmine.any(String),
        terms_accepted: true,
        terms_version: 2,
      }),
    );
    expect(settled).toHaveBeenCalledWith('free');
  });

  it('cycle labels follow the billing cycle enum', () => {
    expect(Object.keys(CYCLE_LABEL).sort()).toEqual(
      ['annual', 'lifetime', 'monthly', 'quarterly', 'semiannual'],
    );
    expect(previewChargeAmount(null)).toBeNull();
    expect(previewChargeAmount({ free_plan: { plan: { effective_price: '0.00' } } })).toBe(0);
  });
});
