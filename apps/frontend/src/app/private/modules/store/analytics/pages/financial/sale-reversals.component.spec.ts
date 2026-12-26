import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { AnalyticsRefreshService } from '../../../shared/services/analytics-refresh.service';
import { DateRangeSyncService } from '../../../shared/services/date-range-sync.service';
import { AnalyticsService } from '../../services/analytics.service';
import { SaleReversalsComponent } from './sale-reversals.component';

/** QUI-1349 · «Devoluciones y cancelaciones». */
describe('SaleReversalsComponent', () => {
  let fixture: ComponentFixture<SaleReversalsComponent>;
  let api: jasmine.SpyObj<AnalyticsService>;
  let download: jasmine.Spy;

  const summary = (is_restaurant: boolean) => ({
    is_restaurant,
    truncated: false,
    cancellations: {
      amount: 10800, items: 1, sales: 1, cancelled_orders: 0, rate: 4.25,
      previous_amount: 0, amount_growth: null,
      by_reason: [{ key: 'delay', label: 'Demora', count: 1, amount: 10800 }],
      by_person: [], by_seller: [], by_product: [], by_hour: [], by_table: [],
    },
    refunds: {
      amount: 0, count: 0, sales: 0, previous_amount: 0, amount_growth: null,
      median_minutes_since_payment: null,
      by_reason: [], by_person: [], by_collector: [], by_method: [], by_product: [],
    },
    kitchen: is_restaurant
      ? { by_stage: [], lost: { count: 1, cost: 4000 }, returned: { count: 0, cost: 0 }, items_without_cost: 0 }
      : null,
    review: {
      total: 1,
      signals: [{
        type: 'delivered_cancelled', title: 'Entregado y luego cancelado',
        explanation: 'Se canceló después de haberse entregado.', person: 'Ana Ruiz',
        at: '2026-12-10T17:40:00.000Z', amount: 10800,
        orders: [{ order_id: 5, order_number: 'ORD-5' }], orders_total: 1,
      }],
    },
    people: [{ id: 7, name: 'Ana Ruiz' }, { id: 0, name: 'Sin registro' }],
  });

  const movement = {
    key: 'item:1', kind: 'cancellation', scope: 'item', whole_order: false,
    product_name: 'Hamburguesa', quantity: 1, amount: 10800, at: '2026-12-10T17:40:00.000Z',
    reason: 'Demora: esperó mucho', reason_label: 'Demora', person_name: 'Ana Ruiz',
    stage: 'delivered', delivered_at: '2026-12-10T17:10:00.000Z', delivered_by: 'Luis',
    food: 'lost', cost: 4000, refund_method: null, minutes_since_payment: null,
  };
  const sale = {
    order_id: 5, order_number: 'ORD-5', sold_at: '2026-12-10T16:00:00.000Z', order_state: 'finished',
    order_total: 30000, customer_name: null, table_name: 'Mesa 4', seller_name: 'Luis',
    collector_name: null, payment_methods: [],
  };

  async function open(is_restaurant = true, url = '/', total = 1, refreshes = 0) {
    api = jasmine.createSpyObj<AnalyticsService>('AnalyticsService', [
      'getSaleReversalsSummary', 'getSaleReversalsList', 'exportReport', 'getCashSessionOptions',
    ]);
    api.getCashSessionOptions.and.returnValue(of([]));
    api.getSaleReversalsSummary.and.returnValue(of({ success: true, data: summary(is_restaurant) }) as never);
    api.getSaleReversalsList.and.callFake(((q: { view: string }) =>
      of({
        success: true,
        data: q.view === 'sales'
          ? [{ ...sale, cancelled_amount: 10800, refunded_amount: 0, last_at: movement.at, movements: [movement] }]
          : [{ ...sale, ...movement }],
        meta: { total },
      })) as never);
    api.exportReport.and.returnValue(of(new Blob()));
    download = jasmine.createSpy('download');
    await TestBed.configureTestingModule({
      imports: [SaleReversalsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AnalyticsService, useValue: api },
        { provide: AnalyticsRefreshService, useValue: { refreshSignal: signal(refreshes) } },
        { provide: ReportDownloadService, useValue: { download } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        {
          provide: DateRangeSyncService,
          useValue: { dateRange: signal({ start_date: '2026-12-01', end_date: '2026-12-31', preset: 'custom' }) },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (n: number) => `$ ${n}`,
            loadCurrency: () => Promise.resolve(null),
            currencyDecimals: () => 0,
            currencyFormatStyle: () => 'standard',
          },
        },
      ],
    }).compileComponents();
    await TestBed.inject(Router).navigateByUrl(url);
    fixture = TestBed.createComponent(SaleReversalsComponent);
    await fixture.whenStable();
    return fixture.componentInstance;
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const tabIds = () => fixture.componentInstance.tabs().map((t) => t.id);

  afterEach(() => fixture?.destroy());

  it('abre por venta: qué se canceló, cuándo, quién, por qué y enlace a la orden', async () => {
    await open();
    const card = fixture.nativeElement.querySelector('[data-testid="reversals-sales"]') as HTMLElement;
    expect(card.querySelector('a')?.getAttribute('href')).toBe('/admin/orders/5');
    for (const part of [
      'ORD-5', 'Mesa 4', 'Atendió: Luis', '1 × Hamburguesa', '10/12/2026 12:40', 'Ana Ruiz',
      'Demora: esperó mucho', 'Entregado 10/12/2026 12:10',
    ]) {
      expect(card.textContent).toContain(part);
    }
    expect(text()).toContain('4,3 %');
  });

  it('QUI-1402: lleva a «Reembolsos», en el mismo período, a ver lo repuesto', async () => {
    const component = await open();
    const link = () =>
      fixture.nativeElement.querySelector('[data-testid="reversals-to-refunds"]') as HTMLAnchorElement | null;
    expect(link()?.getAttribute('href')).toBe(
      '/admin/analytics/financial/refunds?start_date=2026-12-01&end_date=2026-12-31&preset=custom',
    );
    component.selectTab('cancellations');
    await fixture.whenStable();
    expect(link()).toBeNull();
  });

  it('Cocina solo aparece en restaurantes', async () => {
    await open(true);
    expect(tabIds()).toEqual(['sales', 'cancellations', 'kitchen', 'refunds', 'review']);
    fixture.destroy();
    TestBed.resetTestingModule();
    await open(false);
    expect(tabIds()).not.toContain('kitchen');
  });

  it('los filtros viajan iguales a los totales, al detalle y al Excel', async () => {
    const component = await open();
    component.onFilterChange({
      date_range_start: '2026-12-10T08:00', date_range_end: '2026-12-10T12:00', date_range_preset: 'custom',
      person_user_id: ['7', '0'], reason_category: ['delay'], exclude: ['test', 'bulk'],
    });
    const expected = jasmine.objectContaining({
      date_range: { start_date: '2026-12-10T08:00', end_date: '2026-12-10T12:00', preset: 'custom' },
      person_user_id: '7,0', reason_category: 'delay', exclude: 'test,bulk',
    });
    expect(api.getSaleReversalsSummary.calls.mostRecent().args[0]).toEqual(expected as never);
    expect(api.getSaleReversalsList.calls.mostRecent().args[0]).toEqual(expected as never);
    component.exportReport();
    expect(api.exportReport).toHaveBeenCalledOnceWith('financial/reversals', expected as never);
    expect(download).toHaveBeenCalled();
  });

  it('desde el cierre llega filtrado por la sesión de caja, y todo se pide con ella (QUI-1378)', async () => {
    const component = await open(true, '/?cash_session_id=77&unexplained=true');
    const expected = jasmine.objectContaining({ cash_session_id: '77', unexplained: 'true' });
    expect(api.getSaleReversalsSummary.calls.mostRecent().args[0]).toEqual(expected as never);
    expect(api.getSaleReversalsList.calls.mostRecent().args[0]).toEqual(expected as never);
    component.exportReport();
    expect(api.exportReport).toHaveBeenCalledOnceWith('financial/reversals', expected as never);
    expect(download.calls.mostRecent().args[1]).toEqual({
      base: 'devoluciones_y_cancelaciones_sesion_77', range: null,
    });
    // Una sesión no tiene ventas propias con qué comparar.
    expect(text()).not.toContain('4,3 %');
  });

  it('filtra por estado de entrega y sin explicación, y «limpiar» lo quita (QUI-1378)', async () => {
    const component = await open();
    component.onFilterChange({
      date_range_start: '2026-12-10', date_range_end: '2026-12-10', date_range_preset: 'custom',
      cash_session_id: '77', delivery_state: ['delivered'], unexplained: 'true',
    });
    expect(api.getSaleReversalsList.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ cash_session_id: '77', delivery_state: 'delivered', unexplained: 'true' }) as never,
    );
    component.onFilterChange({
      date_range_start: '2026-12-10', date_range_end: '2026-12-10', date_range_preset: 'custom',
      cash_session_id: null, delivery_state: [], unexplained: null,
    });
    const last = api.getSaleReversalsList.calls.mostRecent().args[0] as unknown as Record<string, unknown>;
    expect(last['cash_session_id']).toBeUndefined();
    expect(last['unexplained']).toBeUndefined();
  });

  it('la sesión de caja y sus filtros también se conservan al volver de una orden (QUI-1378)', async () => {
    const component = await open(true, '/?cash_session_id=77');
    component.onFilterChange({
      date_range_start: '2026-12-10', date_range_end: '2026-12-10', date_range_preset: 'custom',
      cash_session_id: '77', delivery_state: ['delivered', 'prepared'], unexplained: 'true',
    });
    await fixture.whenStable();
    const url = TestBed.inject(Router).url;
    const before = api.getSaleReversalsList.calls.mostRecent().args[0];

    fixture.destroy();
    TestBed.resetTestingModule();
    await open(true, url);
    expect(api.getSaleReversalsList).toHaveBeenCalledOnceWith(before);
    expect(before).toEqual(jasmine.objectContaining({
      cash_session_id: '77', delivery_state: 'delivered,prepared', unexplained: 'true',
    }) as never);
  });

  it('al volver de una orden conserva período, filtros, pestaña y página (QUI-1374)', async () => {
    const component = await open(true, '/', 60);
    component.onFilterChange({
      date_range_start: '2026-12-10T08:00', date_range_end: '2026-12-10T12:00', date_range_preset: 'custom',
      person_user_id: ['7', '0'], reason_category: ['delay'], exclude: ['test', 'bulk'],
    });
    component.selectTab('refunds');
    component.onPageChange(2);
    await fixture.whenStable();
    const url = TestBed.inject(Router).url;
    const before = api.getSaleReversalsList.calls.mostRecent().args[0];

    fixture.destroy();
    TestBed.resetTestingModule();
    // Con un «Actualizar» hecho antes de abrir: no puede devolver a la página 1.
    const reopened = await open(true, url, 60, 3);
    expect(reopened.activeTab()).toBe('refunds');
    expect(reopened.listPage()).toBe(2);
    expect(api.getSaleReversalsList).toHaveBeenCalledOnceWith(before);
    expect(before).toEqual(jasmine.objectContaining({
      view: 'refunds', page: 2, person_user_id: '7,0', reason_category: 'delay', exclude: 'test,bulk',
      date_range: { start_date: '2026-12-10T08:00', end_date: '2026-12-10T12:00', preset: 'custom' },
    }) as never);
  });

  it('una pestaña o página de la URL que ya no existe no deja el reporte vacío (QUI-1374)', async () => {
    const component = await open(false, '/?tab=kitchen&page=9', 25);
    expect(component.activeTab()).toBe('sales');
    component.onPageChange(9);
    expect(component.listPage()).toBe(2);
  });

  it('cada pestaña se pinta, y ninguna habla de fraude', async () => {
    const component = await open();
    for (const tab of component.tabs()) {
      component.selectTab(tab.id);
      await fixture.whenStable();
      expect(text().toLowerCase()).not.toContain('fraude');
    }
    expect(text()).toContain('Entregado y luego cancelado');
    expect(api.getSaleReversalsList.calls.allArgs().map(([q]) => q.view)).toEqual([
      'sales', 'cancellations', 'kitchen', 'refunds',
    ]);
  });
});
