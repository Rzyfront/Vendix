import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of } from 'rxjs';

import { ToastService } from '../../../../../shared/components/index';
import { FiscalOnboardingComponent } from './fiscal-onboarding.component';
import { FiscalOnboardingService } from './fiscal-onboarding.service';
import type {
  FiscalOnboardingPage,
  FiscalOnboardingRow,
} from './fiscal-onboarding.interface';

function row(overrides: Partial<FiscalOnboardingRow> = {}): FiscalOnboardingRow {
  return {
    key: 'store:10',
    scope: 'STORE',
    organization_id: 1,
    organization_name: 'Org Uno',
    store_id: 10,
    store_name: 'Tienda Diez',
    account_type: 'SINGLE_STORE',
    state: 'certificate_loaded',
    attention_reason: null,
    environment: 'test',
    started_at: '2026-11-26T12:00:00.000Z',
    days_since_start: 10,
    certificate_expiry: null,
    has_production_resolution: false,
    plans: [{ code: 'emprendedor', name: 'Emprendedor' }],
    plan_includes_emission: false,
    upgrade_opportunity: true,
    ...overrides,
  };
}

const PAGE: FiscalOnboardingPage = {
  data: [row(), row({ key: 'org:2', scope: 'ORGANIZATION', organization_id: 2, organization_name: 'Grupo Dos', store_id: null, store_name: null })],
  total: 2,
  page: 1,
  limit: 20,
  totalPages: 1,
  summary: {
    total: 2,
    by_state: {
      started: 0,
      certificate_loaded: 2,
      testing: 0,
      test_set_passed: 0,
      enabled: 0,
      operating: 0,
      attention: 0,
    },
    upgrade_opportunity: 1,
  },
  plans: [{ code: 'emprendedor', name: 'Emprendedor' }],
};

/**
 * QUI-1082 — Súper admin › Fiscal › Onboarding fiscal. Render real (compila la
 * plantilla en AOT) con el servicio simulado.
 */
describe('FiscalOnboardingComponent', () => {
  let list: jasmine.Spy;

  beforeEach(async () => {
    list = jasmine.createSpy('list').and.returnValue(of(PAGE));
    await TestBed.configureTestingModule({
      imports: [FiscalOnboardingComponent],
      providers: [
        provideRouter([]),
        { provide: FiscalOnboardingService, useValue: { list } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
      ],
    }).compileComponents();
  });

  function create() {
    const fixture = TestBed.createComponent(FiscalOnboardingComponent);
    fixture.detectChanges();
    return fixture;
  }

  it('carga la primera página y muestra los indicadores y el filtro de plan', async () => {
    const fixture = create();
    await fixture.whenStable();
    const component = fixture.componentInstance;

    expect(list).toHaveBeenCalledWith(
      jasmine.objectContaining({ page: 1, limit: 20 }),
    );
    expect(component.rows().length).toBe(2);
    expect(component.summary()?.upgrade_opportunity).toBe(1);
    const planFilter = component.filterConfigs().find((f) => f.key === 'plan');
    expect(planFilter?.options?.map((o) => o.value)).toEqual(['', 'emprendedor']);
    expect(fixture.nativeElement.textContent).toContain('Oportunidad de upgrade');
  });

  it('traduce los filtros a la consulta (antigüedad, upgrade, demo) y vuelve a la página 1', () => {
    const component = create().componentInstance;
    component.onPageChange(3);
    component.onFilterChange({
      state: 'testing',
      plan: 'emprendedor',
      age: '8-30',
      upgrade_opportunity: 'true',
      include_non_production: 'true',
    });

    expect(list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({
        page: 1,
        state: 'testing',
        plan: 'emprendedor',
        min_days: 8,
        max_days: 30,
        upgrade_opportunity: true,
        include_non_production: true,
      }),
    );
  });

  it('la tarjeta de oportunidad de upgrade filtra esas filas', () => {
    const component = create().componentInstance;
    component.showUpgradeOpportunities();
    expect(list.calls.mostRecent().args[0].upgrade_opportunity).toBeTrue();
  });

  it('abre la ficha de la tienda o de la organización según el alcance fiscal', () => {
    const component = create().componentInstance;
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);

    component.openTenant(PAGE.data[0]);
    expect(navigate).toHaveBeenCalledWith(['/super-admin/stores', 10]);

    component.openTenant(PAGE.data[1]);
    expect(navigate).toHaveBeenCalledWith(['/super-admin/organizations', 2]);
  });
});
