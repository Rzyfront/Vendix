import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { AiTopupModalComponent } from './ai-topup-modal.component';
import { AiTopup, AiTopupService, AiTopupSummary } from '../../services/ai-topup.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';

/** Cuotas de IA T7 — «Recargar IA» modal: credited only when the backend says paid. */
describe('AiTopupModalComponent', () => {
  const summary: AiTopupSummary = {
    offer: { tokens: 100_000_000, price: 25_000, currency: 'COP', validity_days: 30 },
    balance: { tokens: 0, next_expires_at: null },
    topups: [],
  };
  const topup = (state: AiTopup['state']): AiTopup => ({
    id: 7,
    state,
    tokens_purchased: 100_000_000,
    tokens_used: 0,
    tokens_remaining: state === 'paid' ? 100_000_000 : 0,
    amount: 25_000,
    currency: 'COP',
    purchased_at: state === 'paid' ? '2026-12-02T12:00:00Z' : null,
    expires_at: state === 'paid' ? '2027-01-01T12:00:00Z' : null,
    created_at: '2026-12-02T12:00:00Z',
    failure_reason: null,
  });

  let service: jasmine.SpyObj<AiTopupService>;

  function create() {
    const fixture = TestBed.createComponent(AiTopupModalComponent);
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    service = jasmine.createSpyObj<AiTopupService>('AiTopupService', [
      'getSummary',
      'purchase',
      'confirm',
    ]);
    service.getSummary.and.returnValue(of({ success: true, data: summary }));
    TestBed.configureTestingModule({
      imports: [AiTopupModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: AiTopupService, useValue: service },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
  });

  it('shows the offer and, when paid, emits the credited top-up', () => {
    service.purchase.and.returnValue(of({ success: true, data: topup('paid') }));
    const fixture = create();
    const emitted: AiTopup[] = [];
    fixture.componentInstance.purchased.subscribe((t) => emitted.push(t));

    expect(fixture.componentInstance.step()).toBe('offer');
    expect(fixture.componentInstance.tokensLabel()).toBe('100 M');

    fixture.componentInstance.buy();

    expect(service.purchase).toHaveBeenCalledTimes(1);
    expect(service.purchase.calls.argsFor(0)[0]).toMatch(/^aitopup_[A-Za-z0-9]{8,}/);
    expect(fixture.componentInstance.step()).toBe('paid');
    expect(emitted.length).toBe(1);
  });

  it('a pending charge does not show tokens as credited', () => {
    jasmine.clock().install();
    try {
      service.purchase.and.returnValue(of({ success: true, data: topup('pending') }));
      service.confirm.and.returnValue(of({ success: true, data: topup('pending') }));
      const fixture = create();
      const emitted: AiTopup[] = [];
      fixture.componentInstance.purchased.subscribe((t) => emitted.push(t));

      fixture.componentInstance.buy();

      expect(fixture.componentInstance.step()).toBe('pending');
      expect(emitted.length).toBe(0);
      fixture.componentInstance.close();
      fixture.detectChanges();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('without a saved card it asks to add one instead of failing silently', () => {
    service.purchase.and.returnValue(
      throwError(() => ({ status: 409, error: { error_code: 'AI_TOPUP_001' } })),
    );
    const fixture = create();

    fixture.componentInstance.buy();

    expect(fixture.componentInstance.step()).toBe('no_card');
  });

  it('a revoked card closes at once and asks to update the card (not «Pago en confirmación»)', () => {
    service.purchase.and.returnValue(
      of({
        success: true,
        data: { ...topup('failed'), failure_reason: 'payment_source_revoked' },
      }),
    );
    const fixture = create();

    fixture.componentInstance.buy();
    fixture.detectChanges();

    expect(fixture.componentInstance.step()).toBe('no_card');
    expect(fixture.componentInstance.cardRevoked()).toBeTrue();
    expect(service.confirm).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('Tu tarjeta guardada ya no es válida');
  });

  it('reopening the modal starts a new purchase intent (new idempotency key)', () => {
    service.purchase.and.returnValue(of({ success: true, data: topup('failed') }));
    const fixture = create();
    fixture.componentInstance.buy();
    const first = service.purchase.calls.argsFor(0)[0];

    fixture.componentInstance.close();
    fixture.detectChanges();
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    fixture.componentInstance.buy();

    expect(service.purchase.calls.argsFor(1)[0]).not.toBe(first);
  });
});
