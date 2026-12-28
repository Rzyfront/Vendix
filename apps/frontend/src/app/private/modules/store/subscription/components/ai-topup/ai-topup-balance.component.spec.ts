import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { AiTopupBalanceComponent } from './ai-topup-balance.component';
import { AiTopupService, AiTopupSummary } from '../../services/ai-topup.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';

/** Cuotas de IA T7 — live top-up balance and its expiry (R18, R28). */
describe('AiTopupBalanceComponent', () => {
  const summary: AiTopupSummary = {
    offers: [],
    saved_card: null,
    balance: { tokens: 150_000_000, next_expires_at: '2027-01-01T12:00:00Z' },
    topups: [
      {
        id: 1,
        state: 'paid',
        tokens_purchased: 100_000_000,
        tokens_used: 50_000_000,
        tokens_remaining: 50_000_000,
        amount: 25_000,
        currency: 'COP',
        purchased_at: '2026-12-02T12:00:00Z',
        expires_at: '2027-01-01T12:00:00Z',
        created_at: '2026-12-02T12:00:00Z',
        failure_reason: null,
        validity_days: 30,
        payment_method: 'card',
        gateway_payment_method: null,
        expired: false,
        awaiting_payment: false,
        payment_unverified: false,
        idempotency_key: 'aitopup_prueba',
      },
      {
        id: 2,
        state: 'paid',
        tokens_purchased: 100_000_000,
        tokens_used: 0,
        tokens_remaining: 100_000_000,
        amount: 25_000,
        currency: 'COP',
        purchased_at: '2026-12-10T12:00:00Z',
        expires_at: '2027-01-09T12:00:00Z',
        created_at: '2026-12-10T12:00:00Z',
        failure_reason: null,
        validity_days: 30,
        payment_method: 'card',
        gateway_payment_method: null,
        expired: false,
        awaiting_payment: false,
        payment_unverified: false,
        idempotency_key: 'aitopup_prueba',
      },
    ],
  };

  beforeEach(() => {
    const service = jasmine.createSpyObj<AiTopupService>('AiTopupService', [
      'getSummary',
      'purchase',
      'confirm',
    ]);
    service.getSummary.and.returnValue(of({ success: true, data: summary }));
    TestBed.configureTestingModule({
      imports: [AiTopupBalanceComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: AiTopupService, useValue: service },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => String(v) },
        },
      ],
    });
  });

  it('shows the live balance, messages approximation and next expiry', () => {
    const fixture = TestBed.createComponent(AiTopupBalanceComponent);
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    expect(text).toContain('150 M tokens vigentes');
    expect(text).toContain('~750 mensajes');
    expect(text).toContain('Próximo vencimiento');
    expect(text).toContain('Recargar IA');
  });

  it('cta variant offers the top-up and opens the modal', () => {
    const fixture = TestBed.createComponent(AiTopupBalanceComponent);
    fixture.componentRef.setInput('variant', 'cta');
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    expect(text).toContain('Recarga tokens y sigue usando la IA');
    fixture.componentInstance.open();
    expect(fixture.componentInstance.modalOpen()).toBeTrue();
  });
});
