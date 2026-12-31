import { provideZonelessChangeDetection } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';

import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { LoyaltyService, type LoyaltyResults } from '../services/loyalty.service';
import { LoyaltyResultsComponent } from './loyalty-results.component';

const SUMMARY: LoyaltyResults['summary'] = {
  active_cards: 12, rewards: 4, rewards_cost: 14000, rewards_without_cost: 1, rewards_discount: 17000,
  came_back: { cards: 3, returned: 1, percent: 33.33, from: '2027-05-02', to: '2027-06-01' },
  sales: 0, sales_amount: 0,
  stamps: { purchase: 9, welcome: 2, returned: 1, total: 10, manual_added: 1, manual_removed: 0 },
  from_other_stores: { rewards: 1, cost: null }, given_elsewhere: 0, growth: { rewards: null, sales_amount: -12.5 },
};
const RESULTS: LoyaltyResults = {
  has_data: true, summary: SUMMARY, series: { granularity: 'day', points: [] },
  cashiers: [
    { key: '7', name: 'Marta Prueba', sales: 2, sales_amount: 60000, rewards: 1, rewards_cost: null, discount: 5000, manual_stamps: 1 },
  ],
  unusual: {
    total: 25,
    rows: [
      { card_id: 1, day: '2027-06-20', customer_name: 'Ana Prueba', phone: '••• 1234', purchases: 3, stamps: 3, amount: 97200, collectors: 'Marta Prueba' },
    ],
  },
  campaigns: [],
};

describe('Marketing › Fidelidad · Resultados (QUI-1492)', () => {
  let api: jasmine.SpyObj<LoyaltyService>;
  let downloads: jasmine.SpyObj<ReportDownloadService>;
  let fixture: ComponentFixture<LoyaltyResultsComponent>;
  let el: HTMLElement;

  async function mount(results: LoyaltyResults = RESULTS) {
    api = jasmine.createSpyObj<LoyaltyService>('LoyaltyService', ['results', 'exportResults']);
    api.results.and.returnValue(of(results));
    api.exportResults.and.returnValue(of(new Blob()));
    downloads = jasmine.createSpyObj<ReportDownloadService>('ReportDownloadService', ['download']);
    TestBed.configureTestingModule({
      imports: [LoyaltyResultsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LoyaltyService, useValue: api },
        { provide: ReportDownloadService, useValue: downloads },
        { provide: CurrencyFormatService, useValue: { format: (value: number) => `$${value}` } },
      ],
    });
    fixture = TestBed.createComponent(LoyaltyResultsComponent);
    fixture.componentRef.setInput('timezone', 'America/Bogota');
    el = fixture.nativeElement;
    await fixture.whenStable();
  }
  const text = () => el.textContent!.replace(/\s+/g, ' ');

  it('muestra las cifras del servidor y no dice que la tarjeta causó las ventas', async () => {
    await mount();
    expect(text()).toContain('33,3 %');
    expect(text()).toContain('1 de 3 que compraron del 02/05/2027 al 01/06/2027');
    expect(text()).toContain('12,5 % menos que el periodo anterior');
    expect(text()).toContain('No quiere decir que la tarjeta las haya causado');
    expect(text()).toContain('Mostrando 1 de 25');
    expect(el.querySelector('[data-testid="loyalty-rewards-cost"]')!.textContent).toContain('$14000');
    expect(text()).toContain('1 premio sin costo registrado');
  });

  it('sin base o sin costo dice que no hay datos, nunca un cero ni un crecimiento', async () => {
    await mount({
      ...RESULTS,
      summary: { ...SUMMARY, rewards_cost: null, came_back: { ...SUMMARY.came_back, cards: 0, returned: 0, percent: null } },
    });
    expect(el.querySelector('[data-testid="loyalty-rewards-cost"]')!.textContent).toContain('Sin datos');
    expect(text()).toContain('Sin base para comparar');
    expect(text()).toContain('Nadie compró del 02/05/2027');
    expect(text()).not.toContain('0 %');
  });

  it('una tienda sin tarjeta en esas fechas no muestra cifras ni deja descargar', async () => {
    await mount({ ...RESULTS, has_data: false });
    expect(el.querySelector('app-stats')).toBeNull();
    expect(text()).toContain('Sin datos');
    expect(el.querySelector<HTMLButtonElement>('vendix-export-button button')!.disabled).toBeTrue();
  });

  it('el archivo lleva las mismas fechas de la pantalla y manda la última elegida', async () => {
    await mount();
    const page = fixture.componentInstance;
    const slow = new Subject<LoyaltyResults>();
    api.results.and.returnValue(slow);
    page.pick({ start_date: '2027-01-01', end_date: '2027-01-31', preset: 'custom' });
    api.results.and.returnValue(of({ ...RESULTS, summary: { ...SUMMARY, active_cards: 99 } }));
    page.pick({ start_date: '2027-02-01', end_date: '2027-02-28', preset: 'custom' });
    slow.next(RESULTS);
    await fixture.whenStable();
    expect(page.results()!.summary.active_cards).toBe(99);
    page.download();
    const days = { date_from: '2027-02-01', date_to: '2027-02-28' };
    expect(api.results.calls.mostRecent().args[0]).toEqual(days);
    expect(api.exportResults).toHaveBeenCalledOnceWith(days);
  });

  it('si falla, no deja las cifras viejas bajo las fechas nuevas', async () => {
    await mount();
    api.results.and.returnValue(throwError(() => new Error('sin red')));
    fixture.componentInstance.load();
    await fixture.whenStable();
    expect(el.querySelector('app-stats')).toBeNull();
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
  });
});
