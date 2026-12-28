import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { InsightItem, PaymentInsights } from '../../interfaces/payment-insights.interface';
import { PAYMENT_CENTER_TABS } from '../../payment-center.routes';
import { PaymentInsightsService } from '../../services/payment-insights.service';
import { durationLabel, growthLabel, hourLabel, placeLabel, whenLabel } from '../../utils/payment-insights-view.util';
import { PaymentsProtectedPageComponent } from './payments-protected-page.component';

const TZ = 'America/Bogota';
const sale = (ref: string, label: string) => ({ ref, label, order_number: '1024', amount: 109000, at: null });
const repeated: InsightItem = {
  kind: 'blocked', key: 'attempt:1', store_id: 1, store_name: 'Centro', at: '2026-12-10T18:42:00.000Z', amount: 109000,
  cashier: 'Ana', can_open: true, reason: 'already_used', notice_amount: null, register: 'Caja 2', online: false,
  sale: sale('order_payment:9', 'Mesa 7'), used_in: sale('order_payment:4', 'Mesa 4'),
};
const panel = (): PaymentInsights => ({
  timezone: TZ,
  stores: [{ id: 1, name: 'Centro' }, { id: 2, name: 'Norte' }],
  selected_store_ids: [1, 2],
  confirmed: { amount: 48320000, count: 612, refunded_count: 0, growth_pct: 18.2, compared_to: 'previous_month' },
  blocked: { amount: 109000, count: 1 },
  confirm_time: { average_seconds: 6, count: 600 },
  pending: { amount: 312000, count: 4, oldest_at: new Date(Date.now() - 2 * 3600_000).toISOString() },
  reasons: [
    { reason: 'already_used', amount: 109000, count: 1 },
    { reason: 'no_bank_notice', amount: 0, count: 0 },
    { reason: 'amount_mismatch', amount: 0, count: 0 },
    { reason: 'edit_signals', amount: 0, count: 0 },
  ],
  banks: [{ key: 'nequi', name: 'Nequi', amount: 26100000, count: 388 }],
  by_store: [],
  cashiers: [],
  hours: [{ hour: 10, amount: 1, count: 1 }, { hour: 19, amount: 5, count: 5 }],
  recent_blocked: [repeated],
});

describe('Plata protegida (QUI-1463)', () => {
  function setup() {
    const api = jasmine.createSpyObj<PaymentInsightsService>('PaymentInsightsService', ['overview', 'items', 'export']);
    api.overview.and.returnValue(of(panel()));
    api.items.and.returnValue(of({ data: [repeated], total: 1 }));
    const router = jasmine.createSpyObj<Router>('Router', ['navigate']);
    TestBed.configureTestingModule({
      imports: [PaymentsProtectedPageComponent],
      providers: [
        { provide: PaymentInsightsService, useValue: api },
        { provide: Router, useValue: router },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
        { provide: StoreSettingsFacade, useValue: { timezone: () => TZ } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
      ],
    }).overrideComponent(PaymentsProtectedPageComponent, { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } });
    const create = () => {
      const fixture = TestBed.createComponent(PaymentsProtectedPageComponent);
      fixture.detectChanges();
      return { fixture, page: fixture.componentInstance, el: fixture.nativeElement as HTMLElement };
    };
    return { api, router, create };
  }
  const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

  it('pinta los totales del diseño y nunca acusa', () => {
    const { el } = setup().create();
    expect(text(el.querySelector('[data-testid="card-confirmed"]'))).toContain('18 % más que el mes anterior');
    expect(text(el.querySelector('[data-testid="card-blocked"]'))).toContain('1 intento');
    expect(text(el.querySelector('[data-testid="card-pending"]'))).toContain('el más viejo, hace 2 h');
    expect(text(el.querySelector('[data-testid="recent-row"]'))).toContain('Ya usado en Mesa 4');
    expect(text(el)).not.toMatch(/fraude/i);
  });

  it('un repetido muestra las dos ventas y abre cualquiera de ellas', () => {
    const { api, router, create } = setup();
    const { fixture, el, page } = create();
    (el.querySelector('[data-testid="reason-already_used"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(api.items).toHaveBeenCalledWith(jasmine.objectContaining({ kind: 'blocked', reason: 'already_used', page: 1 }));
    expect(text(el.querySelector('[data-testid="sale-tried"]'))).toContain('Mesa 7');
    expect(text(el.querySelector('[data-testid="sale-used"]'))).toContain('Mesa 4');
    (el.querySelector('[data-testid="sale-used"] button') as HTMLButtonElement).click();
    expect(router.navigate).toHaveBeenCalledWith(['/admin/payments/detail', 'order_payment:4'], {
      state: { from: '/admin/payments/protected' },
    });
    expect(page.listOpen()).toBeFalse();
  });

  it('tocar un intento reciente abre solo ese', () => {
    const { api, create } = setup();
    const { fixture, el, page } = create();
    (el.querySelector('[data-testid="recent-row"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(page.listOpen()).toBeTrue();
    expect(el.querySelectorAll('[data-testid="insight-item"]').length).toBe(1);
    expect(text(el.querySelector('[data-testid="sale-used"]'))).toContain('Mesa 4');
    expect(api.items).not.toHaveBeenCalled();
  });

  it('muestra todos los cajeros al pedirlo', () => {
    const { api, create } = setup();
    const cashiers = Array.from({ length: 8 }, (_, i) => ({
      user_id: i + 1, name: `Cajero ${i + 1}`, confirmed: { amount: 100 - i, count: 1 }, blocked: { amount: 0, count: 0 },
    }));
    api.overview.and.returnValue(of({ ...panel(), cashiers }));
    const { fixture, el } = create();
    expect(text(el)).not.toContain('Cajero 8');
    const all = el.querySelector('[data-testid="all-cashiers"]') as HTMLButtonElement;
    expect(text(all)).toBe('Ver todos (8)');
    all.click();
    fixture.detectChanges();
    expect(text(el)).toContain('Cajero 8');
    expect(el.querySelector('[data-testid="all-cashiers"]')).toBeNull();
  });

  it('avisa que un pago puede tener varios motivos y que hubo devoluciones', () => {
    const { api, create } = setup();
    const base = panel();
    expect(create().el.querySelector('[data-testid="reasons-overlap"]')).toBeNull();
    api.overview.and.returnValue(of({
      ...base,
      confirmed: { ...base.confirmed, refunded_count: 2 },
      reasons: base.reasons.map((row) => (row.reason === 'edit_signals' ? { ...row, amount: 109000, count: 1 } : row)),
    }));
    api.items.and.returnValue(of({ data: [{ ...repeated, also: ['edit_signals'] }], total: 1 }));
    const { fixture, el } = create();
    expect(el.querySelector('[data-testid="reasons-overlap"]')).not.toBeNull();
    expect(text(el.querySelector('[data-testid="confirmed-refunded"]'))).toBe('Incluye 2 pagos con devolución');
    (el.querySelector('[data-testid="card-blocked"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(text(el.querySelector('[data-testid="also-reasons"]'))).toBe('También: Señales de edición');
  });

  it('elegir una sede pide solo esa y «Todas» vuelve a sumar', () => {
    const { api, create } = setup();
    const { page } = create();
    page.onStore(2);
    expect(api.overview.calls.mostRecent().args[0].store_ids).toEqual([2]);
    page.onStore('all');
    expect(api.overview.calls.mostRecent().args[0].store_ids).toBeUndefined();
  });

  it('si falla, lo dice y deja reintentar', () => {
    const { api, create } = setup();
    api.overview.and.returnValue(throwError(() => new Error('sin red')));
    const { page } = create();
    expect(page.loadError()).toBeTruthy();
    api.overview.and.returnValue(of(panel()));
    page.load();
    expect(page.loadError()).toBeNull();
    expect(page.data()?.confirmed.count).toBe(612);
  });

  it('la pestaña pide el permiso de ver pagos: un cajero no la ve', () => {
    expect(PAYMENT_CENTER_TABS.find((tab) => tab.id === 'protected')?.permission).toBe('store:payments:view');
  });

  it('textos de tiempo, hora, lugar y comparación', () => {
    expect([6, 180, 7200, 345600].map(durationLabel)).toEqual(['6 s', '3 min', '2 h', '4 días']);
    expect([0, 12, 19].map(hourLabel)).toEqual(['12 a. m.', '12 p. m.', '7 p. m.']);
    expect(placeLabel(repeated)).toBe('Centro · Caja 2');
    expect(placeLabel({ ...repeated, register: null, online: true })).toBe('Tienda en línea');
    expect(whenLabel('2026-12-10T18:42:00.000Z', TZ, new Date('2026-12-10T20:00:00.000Z'))).toMatch(/^Hoy, 1:42/);
    expect(whenLabel('2026-12-10T01:31:00.000Z', TZ, new Date('2026-12-10T20:00:00.000Z'))).toMatch(/^Ayer, 8:31/);
    expect(growthLabel({ amount: 1, count: 1, refunded_count: 0, growth_pct: null, compared_to: 'previous_day' })).toBe('');
    expect(growthLabel({ amount: 1, count: 1, refunded_count: 0, growth_pct: 0, compared_to: 'previous_month' })).toBe('igual que el mes anterior');
  });
});
