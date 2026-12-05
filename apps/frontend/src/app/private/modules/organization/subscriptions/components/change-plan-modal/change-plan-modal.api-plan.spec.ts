import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { OrgSubscriptionsService } from '../../services/org-subscriptions.service';
import { ChangePlanModalComponent } from './change-plan-modal.component';

/**
 * Vendix Factura API — the API plan is paid per comercio from the partner app.
 * If it is resellable (so the landing lists it), «Cambiar plan» of a normal
 * organization must still not offer it; every other plan stays as before.
 */
describe('ChangePlanModalComponent: plan API fuera del cambio de plan', () => {
  it('lists every plan except the API plan', () => {
    const service = jasmine.createSpyObj<OrgSubscriptionsService>('OrgSubscriptionsService', [
      'getPlans',
      'previewPlanChange',
      'commitPlanChange',
    ]);
    service.getPlans.and.returnValue(
      of({
        success: true,
        data: [
          { id: 5, name: 'Pro', base_price: '100', billing_cycle: 'monthly', is_api_plan: false },
          { id: 6, name: 'Vendix Factura API', base_price: '499000', billing_cycle: 'annual', is_api_plan: true },
          { id: 7, name: 'Básico', base_price: '50', billing_cycle: 'monthly', is_api_plan: false },
        ],
      } as any),
    );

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
    TestBed.overrideComponent(ChangePlanModalComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(ChangePlanModalComponent);
    fixture.componentRef.setInput('storeId', 9);
    const cmp = fixture.componentInstance;
    cmp.open();

    expect(service.getPlans).toHaveBeenCalledWith(9);
    expect(cmp.plans().map((p) => p.id)).toEqual([5, 7]);
    expect(cmp.plans().map((p) => p.base_price)).toEqual([100, 50]);
  });
});
