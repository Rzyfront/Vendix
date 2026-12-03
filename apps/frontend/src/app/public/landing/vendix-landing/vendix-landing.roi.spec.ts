import { ComponentFixture, TestBed } from '@angular/core/testing';
import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { NEVER, Observable, of, throwError } from 'rxjs';
import { VendixLandingComponent } from './vendix-landing.component';
import { TenantFacade } from '../../../core/store/tenant/tenant.facade';
import { PublicPlan, PublicPlansService } from '../../pricing/services/public-plans.service';

/**
 * QUI-962: la calculadora de ahorro nunca se queda en «Cargando planes…» cuando
 * la API de planes falla o responde sin el grupo de Empresarial Pro.
 */
describe('VendixLandingComponent ROI calculator (QUI-962)', () => {
  let fixture: ComponentFixture<VendixLandingComponent>;

  // main.ts registra es-CO en la app; el pipe `number` de la tarjeta lo necesita.
  beforeAll(() => registerLocaleData(localeEsCO, 'es-CO'));

  async function mount(list$: Observable<unknown>): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [VendixLandingComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: TenantFacade, useValue: { tenantConfig$: of(null) } },
        { provide: PublicPlansService, useValue: { list$ } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(VendixLandingComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  const text = (): string => (fixture.nativeElement as HTMLElement).textContent ?? '';

  afterEach(() => fixture?.destroy());

  it('con la API de planes en error usa el precio de respaldo de Empresarial Pro', async () => {
    spyOn(console, 'warn');
    await mount(throwError(() => new Error('down')));
    const c = fixture.componentInstance;
    expect(c.loadingPlans()).toBeFalse();
    expect(c.roiVendixAnnualPrice()).toBe(969000);
    expect(c.annualSavings()).not.toBeNull();
    expect(c.roiCardState()).toBe('ready');
    expect(text()).not.toContain('Cargando planes…');
  });

  it('con planes sin el grupo de Empresarial Pro muestra un estado legible', async () => {
    const plans = [
      {
        id: 'x',
        code: 'otro',
        name: 'Otro',
        base_price: 50000,
        billing_cycle: 'annual',
        plan_type: 'base',
        is_promotional: false,
        features: [],
      } as unknown as PublicPlan,
    ];
    await mount(of({ success: true, data: plans }));
    const c = fixture.componentInstance;
    expect(c.annualSavings()).toBeNull();
    expect(c.roiCardState()).toBe('unavailable');
    expect(text()).not.toContain('Cargando planes…');
    expect(text()).toContain('No pudimos calcular el ahorro en este momento.');
  });

  it('mientras carga sí muestra «Cargando planes…»', async () => {
    await mount(NEVER);
    expect(fixture.componentInstance.roiCardState()).toBe('loading');
    expect(text()).toContain('Cargando planes…');
  });
});
