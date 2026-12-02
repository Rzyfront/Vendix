import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { OrgSubscriptionsService } from '../../services/org-subscriptions.service';
import { ChangePlanModalComponent } from './change-plan-modal.component';

/**
 * PR A planes — «Cambiar plan» (organization) asks for the terms the preview
 * returned for the target plan (its own text or the platform default) and
 * sends their version with the commit.
 */
describe('ChangePlanModalComponent: términos del plan destino', () => {
  let service: jasmine.SpyObj<OrgSubscriptionsService>;

  function setup(terms: unknown) {
    service = jasmine.createSpyObj<OrgSubscriptionsService>('OrgSubscriptionsService', [
      'getPlans',
      'previewPlanChange',
      'commitPlanChange',
    ]);
    service.getPlans.and.returnValue(
      of({ success: true, data: [{ id: 5, name: 'Pro', base_price: 1, billing_cycle: 'monthly' }] } as any),
    );
    service.previewPlanChange.and.returnValue(
      of({
        success: true,
        data: {
          proration: {
            kind: 'upgrade',
            days_remaining: 10,
            cycle_days: 30,
            proration_amount: '0.00',
            credit_to_apply_next_cycle: '0.00',
            invoice_to_issue: null,
          },
          terms,
        },
      } as any),
    );
    service.commitPlanChange.and.returnValue(of({ success: true } as any));

    TestBed.configureTestingModule({
      imports: [ChangePlanModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: OrgSubscriptionsService, useValue: service },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => String(v) },
        },
      ],
    });
    TestBed.overrideComponent(ChangePlanModalComponent, {
      set: { imports: [], template: '' },
    });
    const fixture = TestBed.createComponent(ChangePlanModalComponent);
    fixture.componentRef.setInput('storeId', 9);
    const cmp = fixture.componentInstance;
    cmp.open();
    cmp.selectPlan({ id: 5, name: 'Pro', base_price: 1, billing_cycle: 'monthly' } as any);
    cmp.loadPreview();
    return cmp;
  }

  it('shows the preview terms and blocks the change until they are accepted', () => {
    const cmp = setup({ text: 'Términos por defecto', version: 0, is_default: true, version_label: 'v1-default' });

    expect(cmp.selectedTerms()).toEqual({ text: 'Términos por defecto', version: 0 });
    cmp.confirmChange();

    expect(cmp.error()).toBe('Debes aceptar los términos y condiciones del plan');
    expect(service.commitPlanChange).not.toHaveBeenCalled();
  });

  it('after accepting, the commit sends the preview terms version', () => {
    const cmp = setup({ text: 'Términos del plan', version: 2, is_default: false, version_label: 'v2' });

    cmp.termsAccepted.set(true);
    cmp.confirmChange();

    expect(service.commitPlanChange).toHaveBeenCalledWith(9, 5, {
      terms_accepted: true,
      terms_version: 2,
    });
  });

  it('choosing another plan clears the previous terms and the tick', () => {
    const cmp = setup({ text: 'Términos del plan', version: 2, is_default: false, version_label: 'v2' });
    cmp.termsAccepted.set(true);

    cmp.selectPlan({ id: 6, name: 'Max', base_price: 2, billing_cycle: 'monthly' } as any);

    expect(cmp.selectedTerms()).toBeNull();
    expect(cmp.termsAccepted()).toBeFalse();
  });

  it('a preview without terms (older backend) changes the plan without them', () => {
    const cmp = setup(undefined);

    cmp.confirmChange();

    expect(service.commitPlanChange).toHaveBeenCalledWith(9, 5, undefined);
  });
});
