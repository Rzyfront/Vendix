import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { TaxesService } from '../../../../products/services/taxes.service';
import { GymPlan } from '../../interfaces';
import { MembershipPlansService } from '../../services';
import { MembershipPlanFormPageComponent } from './plan-form-page.component';

const PLAN = {
  id: 3,
  code: 'M',
  name: 'Mensual',
  price: '100000',
  currency: 'COP',
  duration_days: 30,
  is_active: true,
  sort_order: 0,
};
const TAXES = [
  { id: 7, name: 'IVA 19%', tax_type: 'iva', tax_rates: [{ rate: 0.19 }], is_inclusive: false },
  { id: 8, name: 'INC 8%', tax_type: 'inc', tax_rates: [{ rate: 0.08 }], is_inclusive: true },
  { id: 9, name: 'IVA 0%', tax_type: 'iva', tax_rates: [{ rate: 0 }] },
];

describe('MembershipPlanFormPageComponent · impuesto opcional', () => {
  let fixture: ComponentFixture<MembershipPlanFormPageComponent>;
  let plans: jasmine.SpyObj<MembershipPlansService>;

  async function open(plan: object | null, vatBlocked = false) {
    plans = jasmine.createSpyObj('plans', ['getById', 'create', 'update']);
    plans.getById.and.returnValue(of({ ...PLAN, ...plan } as unknown as GymPlan));
    plans.create.and.returnValue(of(PLAN as unknown as GymPlan));
    plans.update.and.returnValue(of(PLAN as unknown as GymPlan));
    TestBed.configureTestingModule({
      imports: [MembershipPlanFormPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: MembershipPlansService, useValue: plans },
        { provide: TaxesService, useValue: { getTaxCategories: () => of(TAXES) } },
        { provide: AuthFacade, useValue: { isVatBlocked: signal(vatBlocked) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['success', 'error', 'warning']) },
        { provide: Router, useValue: jasmine.createSpyObj('router', ['navigate']) },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: { get: () => (plan ? '3' : null) } } },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('dot_comma'),
            currencyDecimals: signal(0),
            loadCurrency: () => Promise.resolve(),
            format: (value: number) => `$${value}`,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(MembershipPlanFormPageComponent);
    await fixture.whenStable();
  }

  const page = () => fixture.componentInstance;
  const summary = () =>
    (fixture.nativeElement as HTMLElement)
      .querySelector('[data-testid="plan-tax-summary"]')
      ?.textContent?.replace(/\s+/g, ' ')
      .trim();
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  async function choose(id: number) {
    page().form.controls.tax_category_id.setValue(id);
    page().onTaxChange(id);
    await fixture.whenStable();
  }
  const saved = () => plans.update.calls.mostRecent().args[1];

  it('sin impuesto, guardar no manda nada del impuesto ni muestra total', async () => {
    await open({});
    expect(summary()).toBeUndefined();
    page().submit();
    expect(Object.keys(saved()).filter((key) => key.startsWith('tax'))).toEqual([]);
    expect(saved().price).toBe(100000);
  });

  it('al elegirlo toma la regla de la tienda y muestra precio + impuesto = total', async () => {
    await open({});
    await choose(7);
    expect(summary()).toBe('$100000 + IVA 19% $19000 = $119000');
    page().submit();
    expect(saved()).toEqual(
      jasmine.objectContaining({ tax_category_id: 7, tax_is_inclusive: false }),
    );

    await choose(8);
    expect(page().taxInclusive()).toBeTrue();
    expect(page().taxPreview()?.total).toBe(100000);
  });

  it('se puede pasar a incluido y quitar', async () => {
    await open({ tax_category_id: 7, tax_is_inclusive: false, tax_breakdown: { name: 'IVA 19%', rate_percent: 19 } });
    page().setTaxInclusive(true);
    await fixture.whenStable();
    expect(summary()).toBe('$84033.62 + IVA 19% $15966.38 = $100000');
    page().removeTax();
    page().submit();
    expect(saved().tax_category_id).toBeNull();
  });

  it('avisa si el servicio del plan lleva otro impuesto', async () => {
    await open({ product_taxes: [{ id: 5, name: 'IVA 5%' }] });
    expect(text()).not.toContain('se cobra el impuesto del plan');
    await choose(7);
    expect(text()).toContain('El servicio del plan lleva IVA 5%; se cobra el impuesto del plan.');
  });

  it('bloquea el IVA si la tienda no es responsable, y los impuestos sin tarifa', async () => {
    await open(null, true);
    const disabled = page().taxOptions().filter((option) => option.disabled);
    expect(disabled.map((option) => option.value)).toEqual([7, 9]);
  });

  it('dice cuando el impuesto guardado hoy no se puede cobrar', async () => {
    await open({ tax_category_id: 7, tax_breakdown: null }, true);
    expect(summary()).toBeUndefined();
    expect(text()).toContain('se cobra solo el precio');
    expect(text()).not.toContain('El impuesto se suma al cobrar.');
    expect((fixture.nativeElement as HTMLElement).innerHTML).not.toContain('se suma al precio');
  });
});
