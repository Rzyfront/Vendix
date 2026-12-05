import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import { Router, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { PricingComponent } from './pricing.component';
import { PublicPlan, PublicPlansService } from './services/public-plans.service';

registerLocaleData(localeEsCO, 'es-CO');

const plan = (id: number, name: string, extra: Record<string, unknown> = {}): PublicPlan =>
  ({
    id,
    code: `p${id}`,
    name,
    base_price: 69900,
    currency: 'COP',
    billing_cycle: 'monthly',
    features: [],
    ...extra,
  }) as unknown as PublicPlan;

/** P16 = B (Rafael, 2-dic): el plan Vendix Factura API es público en /precios. */
describe('PricingComponent plan de API (P16 = B)', () => {
  let fixture: ComponentFixture<PricingComponent>;
  const data = [
    plan(1, 'Emprendedor'),
    plan(2, 'Empresarial Pro', { billing_cycle: 'annual', base_price: 969000 }),
    plan(9, 'Vendix Factura API', {
      code: 'vendix-factura-api',
      billing_cycle: 'annual',
      base_price: 499000,
      is_api_plan: true,
      ai_pool: { tier: 'turbo' },
    }),
  ];

  beforeEach(async () => {
    spyOn(PricingComponent.prototype as unknown as { jsonLdOrigin: () => string | null }, 'jsonLdOrigin')
      .and.returnValue(null);
    await TestBed.configureTestingModule({
      imports: [PricingComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: PublicPlansService, useValue: { list$: of({ success: true, data }) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PricingComponent);
    fixture.componentInstance.setViewMode('cards');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  afterEach(() => fixture.destroy());

  function apiSection(): HTMLElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector('[data-testid="pricing-api-plans"]');
  }

  it('muestra el plan de API en su propia sección, con su tarjeta y sin insignia de IA', () => {
    const section = apiSection();
    expect(section).toBeTruthy();
    expect(section!.textContent).toContain('Vendix Factura API');
    expect(section!.textContent).toContain('Pagas cada comercio al agregarlo para empezar a emitir. No hay prueba gratis.');
    const cards = section!.querySelectorAll('app-pricing-card');
    expect(cards.length).toBe(1);
    expect(cards[0].querySelector('app-ai-plan-badge [data-level]')).toBeNull();
  });

  it('no mezcla el plan de API con los planes de tienda ni con su selector de ciclo', () => {
    const c = fixture.componentInstance;
    expect(c.visiblePlans().map((p) => p.id)).toEqual([1]);
    c.setCycle('annual');
    expect(c.visiblePlans().map((p) => p.id)).toEqual([2]);
    expect(c.apiPlans().map((p) => p.id)).toEqual([9]);
  });

  it('su botón lleva al registro con el plan de API (onboarding del aliado)', () => {
    const router = TestBed.inject(Router);
    const nav = spyOn(router, 'navigate').and.resolveTo(true);
    const button = apiSection()!.querySelector('app-pricing-card button') as HTMLButtonElement;
    expect(button.textContent).toContain('Registrarme como aliado');
    button.click();
    expect(nav).toHaveBeenCalledWith(['/auth/register'], { queryParams: { plan: 9 } });
  });

  it('sin plan de API público no aparece la sección', async () => {
    fixture.destroy();
    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [PricingComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: PublicPlansService, useValue: { list$: of({ success: true, data: data.slice(0, 2) }) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PricingComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(apiSection()).toBeNull();
  });
});
