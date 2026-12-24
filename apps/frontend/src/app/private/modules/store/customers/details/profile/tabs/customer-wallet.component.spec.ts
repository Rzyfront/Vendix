import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { CustomerWalletComponent } from './customer-wallet.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';

describe('CustomerWalletComponent', () => {
  let fixture: ComponentFixture<CustomerWalletComponent>;
  let http: HttpTestingController;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => Promise.resolve(null), format: (v: number) => String(v) },
        },
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(CustomerWalletComponent);
    fixture.componentRef.setInput('customerId', 7);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('loads the wallet and its history for the customer and renders movements', async () => {
    http
      .expectOne((r) => r.url.endsWith('/store/wallets/7'))
      .flush({ data: { id: 1, balance: 1000, held_balance: 200 } });
    http
      .expectOne((r) => r.url.includes('/store/wallets/7/history?page=1&limit=20'))
      .flush({
        data: [{ type: 'credit', amount: 500, description: 'Recarga en tienda', created_at: '2026-01-02T10:00:00Z' }],
        meta: { total: 1, total_pages: 1, page: 1 },
      });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Saldo disponible');
    expect(text).toContain('Recarga en tienda');
    expect(fixture.nativeElement.querySelector('.bg-success\\/10')).not.toBeNull();
  });

  it('filtra los movimientos por un rango con hora en una sola consulta', () => {
    http.match(() => true).forEach((r) => r.flush({ data: null }));
    fixture.componentInstance.onHistoryRange({ from: '2026-12-01T08:00', to: '2026-12-02T18:30' });
    const { url } = http.expectOne((r) => r.url.includes('/history')).request;
    expect(url).toContain('&date_from=2026-12-01T08:00&date_to=2026-12-02T18:30');
  });

  it('offers to create the wallet when the customer has none', async () => {
    http.expectOne((r) => r.url.endsWith('/store/wallets/7')).flush({ data: null });
    http.expectOne((r) => r.url.includes('/history')).flush({ data: [] });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Este cliente aún no tiene billetera.');
  });

  it('r2 H9 · switching customer clears the previous one and drops its late responses', async () => {
    const oldWallet = http.expectOne((r) => r.url.endsWith('/store/wallets/7'));
    const oldHistory = http.expectOne((r) => r.url.includes('/store/wallets/7/history'));
    const component = fixture.componentInstance;
    component.historyFilterType.set('debit');
    component.showTopUpForm.set(true);

    fixture.componentRef.setInput('customerId', 8);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component.historyFilterType()).toBe('');
    expect(component.showTopUpForm()).toBeFalse();

    oldWallet.flush({ data: { id: 1, balance: 1000, held_balance: 0 } });
    oldHistory.flush({ data: [{ type: 'credit', amount: 500, created_at: '2026-01-02T10:00:00Z' }] });
    expect(component.wallet()).toBeNull();
    expect(component.walletHistory()).toEqual([]);

    http
      .expectOne((r) => r.url.endsWith('/store/wallets/8'))
      .flush({ data: { id: 2, balance: 50, held_balance: 0 } });
    http.expectOne((r) => r.url.includes('/store/wallets/8/history?page=1&limit=20')).flush({ data: [] });
    expect(component.wallet()?.id).toBe(2);
  });
});

