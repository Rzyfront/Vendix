import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { DashboardComponent } from './dashboard.component';
import {
  OrganizationDashboardService,
  OrganizationDashboardStats,
} from './services/organization-dashboard.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { GlobalFacade } from '../../../../core/store/global.facade';
import { formatCompactMoney } from '../../../../shared/utils/compact-money.util';

/**
 * Formateador compacto de la app con la moneda del tenant (COP, es-CO): el
 * mismo que pinta Mis Tiendas → Ganancias (`StoresComponent.formatCurrency`).
 */
const currencyStub = {
  loadCurrency: () => Promise.resolve(null),
  formatCompact: (v: number) =>
    formatCompactMoney(v, { symbol: '$', position: 'before', locale: 'es-CO' }),
  formatChartAxis: (v: number) =>
    formatCompactMoney(v, { symbol: '$', position: 'before', mode: 'axis' }),
  format: () => {
    throw new Error('La tarjeta Ganancia no usa el formato completo en-US');
  },
};

function stats(
  value: number,
  subValue: number,
  extra: Partial<OrganizationDashboardStats> = {},
): OrganizationDashboardStats {
  return {
    organization_id: 7,
    stats: {
      total_stores: { value: 3, sub_value: 0, sub_label: 'new this month' },
      active_users: { value: 5, sub_value: 1, sub_label: 'online now' },
      monthly_orders: { value: 40, sub_value: 2, sub_label: 'orders today' },
      revenue: {
        value,
        sub_value: subValue,
        sub_label: 'vs last month',
        basis: 'cash',
      },
    },
    profit_trend: [],
    store_distribution: [],
    ...extra,
  };
}

/**
 * QUI-1034 — La tarjeta Ganancia del Panel Principal de la organización
 * muestra la misma cifra y el mismo formato que Mis Tiendas → Ganancias.
 */
describe('Organization DashboardComponent — Ganancia (QUI-1034)', () => {
  function setup(data: OrganizationDashboardStats) {
    TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [
        { provide: CurrencyFormatService, useValue: currencyStub },
        {
          provide: OrganizationDashboardService,
          useValue: { getDashboardStats: () => of(data) },
        },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({}) } },
        },
        {
          provide: GlobalFacade,
          useValue: {
            getUserContext: () => ({ organization: { id: 7 } }),
            userContext$: of(null),
          },
        },
      ],
    });
    // Solo interesa el estado de las tarjetas, no los gráficos (echarts).
    TestBed.overrideComponent(DashboardComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(DashboardComponent);
    fixture.componentInstance.ngOnInit();
    return fixture.componentInstance;
  }

  const profitCard = (component: DashboardComponent) =>
    component.statsData().find((card) => card.title === 'Ganancia del mes')!;

  it('cuadra con Mis Tiendas: misma cifra con el formato compacto es-CO', () => {
    // net_profit de GET /organization/stores/dashboard/profit-loss?thisMonth
    const misTiendasNetProfit = 8_107_754.25;
    const component = setup(stats(misTiendasNetProfit, 1_234_567));

    const card = profitCard(component);
    // Lo que pinta Mis Tiendas → Ganancias con el mismo número.
    expect(card.value).toBe(currencyStub.formatCompact(misTiendasNetProfit));
    expect(card.value).toBe('$8.1M');
    expect(card.smallText).toBe('+$1.2M vs mes anterior');
  });

  it('negativos con el signo antes del símbolo ("-$5.9M"), nunca "$-5.9M" ni en-US', () => {
    const component = setup(stats(-5_900_000, -28_791_037));

    const card = profitCard(component);
    expect(card.value).toBe('-$5.9M');
    expect(card.smallText).toBe('-$28.8M vs mes anterior');
    expect(card.iconColor).toBe('text-error');
  });

  it('sin variación: "$0 vs mes anterior" sin signo', () => {
    const component = setup(stats(436, 0));

    expect(profitCard(component).value).toBe('$436');
    expect(profitCard(component).smallText).toBe('$0 vs mes anterior');
  });

  it('avisa qué tienda quedó fuera de la Ganancia', () => {
    const component = setup(
      stats(1_000_000, 0, { failed_stores: [{ id: 2, name: 'Norte' }] }),
    );

    expect(component.failedStoresText()).toContain('Norte');
  });
});
