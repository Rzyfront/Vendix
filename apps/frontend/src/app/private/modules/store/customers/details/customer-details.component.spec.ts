import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';

import { CustomerDetailsComponent } from './customer-details.component';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CustomersService } from '../services/customers.service';
import { CustomerHistoryService } from '../services/customer-history.service';

/**
 * H0.6 — the customer profile only shows sections of the store's active
 * industries: gym deep-link only with `gym`, the Hotelería placeholder only
 * with `hospitality`, consultation history only with `service`.
 */
describe('CustomerDetailsComponent industry sections (H0.6)', () => {
  const industries = signal<string[]>([]);

  function create(storeIndustries: string[], id: string | null = '7') {
    industries.set(storeIndustries);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          // No id → the constructor triggers no data loads.
          useValue: {
            paramMap: of(convertToParamMap({})),
            queryParamMap: of(convertToParamMap({})),
          },
        },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        { provide: CustomersService, useValue: {} },
        { provide: CustomerHistoryService, useValue: {} },
        {
          provide: AuthFacade,
          useValue: {
            storeIndustries: industries,
            isGym: computed(() => industries().includes('gym')),
            isHospitality: computed(() => industries().includes('hospitality')),
          },
        },
      ],
    });
    const component = TestBed.runInInjectionContext(
      () => new CustomerDetailsComponent(),
    );
    if (id) component.customerId.set(Number(id));
    return component;
  }

  it('hides the gym member-profile action when the store has no gym industry', () => {
    const component = create(['retail', 'hospitality']);
    expect(component.gymProfileActions()).toEqual([]);
  });

  it('shows the gym member-profile action when the store has the gym industry', () => {
    const component = create(['gym', 'retail']);
    expect(component.gymProfileActions().map((a) => a.id)).toEqual(['gym-profile']);
  });

  it('shows the Hotelería placeholder only with the hospitality industry', () => {
    expect(create(['hospitality']).showHospitalitySection()).toBeTrue();
    TestBed.resetTestingModule();
    expect(create(['gym', 'service']).showHospitalitySection()).toBeFalse();
  });

  it('shows consultation history only with the service industry', () => {
    expect(create(['service']).showConsultationHistory()).toBeTrue();
    TestBed.resetTestingModule();
    expect(create(['hospitality']).showConsultationHistory()).toBeFalse();
  });

  it('shows no industry section while industries are not loaded', () => {
    const component = create([]);
    expect(component.gymProfileActions()).toEqual([]);
    expect(component.showHospitalitySection()).toBeFalse();
    expect(component.showConsultationHistory()).toBeFalse();
  });
});

/**
 * QUI-808 — card de resumen del cliente. El backend ya excluye canceladas,
 * reembolsadas y borradores; el front deriva el ticket promedio
 * (gasto ÷ pedidos) y el total bajo «Última compra».
 */
describe('CustomerDetailsComponent resumen de compras (QUI-808)', () => {
  function create() {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          // Sin id → el constructor no dispara cargas.
          useValue: {
            paramMap: of(convertToParamMap({})),
            queryParamMap: of(convertToParamMap({})),
          },
        },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        { provide: CustomersService, useValue: {} },
        { provide: CustomerHistoryService, useValue: {} },
        {
          provide: AuthFacade,
          useValue: {
            storeIndustries: signal<string[]>([]),
            isGym: computed(() => false),
            isHospitality: computed(() => false),
          },
        },
      ],
    });
    return TestBed.runInInjectionContext(() => new CustomerDetailsComponent());
  }

  it('ticket promedio = gasto ÷ pedidos con los números de QA (Edwin Amnin)', () => {
    const component = create();
    component.customer.set({ total_orders: 34, total_spend: 109_520_144 });
    expect(component.getAverageTicket()).toBeCloseTo(109_520_144 / 34, 6);
  });

  it('ticket promedio es 0 sin pedidos, sin dividir por cero', () => {
    const component = create();
    component.customer.set({ total_orders: 0, total_spend: 0, last_order_date: null });
    expect(component.getAverageTicket()).toBe(0);
  });

  it('muestra el total de la última compra válida bajo la fecha', () => {
    const component = create();
    component.customer.set({
      total_orders: 11,
      total_spend: 32_463_873,
      last_order_date: '2026-11-05T15:00:00.000Z',
      last_order_total: '2951261',
    });
    expect(component.lastPurchaseTotal()).toBe(2_951_261);
  });

  it('sin compras válidas no muestra total («Sin compras»)', () => {
    const component = create();
    component.customer.set({
      total_orders: 0,
      total_spend: 0,
      last_order_date: null,
      last_order_total: null,
    });
    expect(component.lastPurchaseTotal()).toBeNull();
  });

  it('una compra válida con total 0 sí muestra el total', () => {
    const component = create();
    component.customer.set({
      total_orders: 1,
      total_spend: 0,
      last_order_date: '2026-11-05T15:00:00.000Z',
      last_order_total: 0,
    });
    expect(component.lastPurchaseTotal()).toBe(0);
  });
});
