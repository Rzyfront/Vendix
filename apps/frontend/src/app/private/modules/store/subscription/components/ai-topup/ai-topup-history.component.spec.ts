import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { AiTopupHistoryComponent } from './ai-topup-history.component';
import { AiTopup, AiTopupService } from '../../services/ai-topup.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';

describe('AiTopupHistoryComponent (QUI-1475)', () => {
  const row = (id: number, extra: Partial<AiTopup> = {}): AiTopup => ({
    id,
    state: 'paid',
    tokens_purchased: 100_000_000,
    tokens_used: 60_000_000,
    tokens_remaining: 40_000_000,
    amount: 25_000,
    currency: 'COP',
    purchased_at: '2026-12-02T12:00:00Z',
    expires_at: '2027-01-01T12:00:00Z',
    created_at: '2026-12-02T12:00:00Z',
    failure_reason: null,
    validity_days: 30,
    payment_method: 'checkout',
    gateway_payment_method: 'PSE',
    expired: false,
    awaiting_payment: false,
    payment_unverified: false,
    idempotency_key: 'aitopup_prueba1',
    ...extra,
  });

  it('shows size, price, way to pay, what is left and expiry; «Ver más» adds the next page', () => {
    const service = jasmine.createSpyObj<AiTopupService>('AiTopupService', ['getHistory']);
    service.getHistory.and.returnValues(
      of({ data: [row(3), row(2, { expired: true })], meta: { total: 3 } }),
      of({
        data: [
          row(2, { expired: true }),
          row(1, { state: 'reversed', payment_method: 'card', gateway_payment_method: null }),
        ],
        meta: { total: 3 },
      }),
    );
    TestBed.configureTestingModule({
      imports: [AiTopupHistoryComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AiTopupService, useValue: service },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    const fixture = TestBed.createComponent(AiTopupHistoryComponent);
    fixture.detectChanges();
    const text = () => fixture.nativeElement.textContent as string;

    expect(text()).toContain('100 M tokens');
    expect(text()).toContain('$25000');
    expect(text()).toContain('PSE');
    expect(text()).toContain('Te quedan 40 M');
    expect(text()).toContain('Vence el 1 ');
    expect(text()).toContain('Vencida: quedaron 40 M sin usar');

    fixture.componentInstance.load();
    fixture.detectChanges();
    expect(service.getHistory.calls.argsFor(1)[0]).toBe(2);
    expect(fixture.componentInstance.items().map((t) => t.id)).toEqual([3, 2, 1]);
    expect(text()).toContain('Tarjeta guardada');
    expect(text()).toContain('Pago devuelto');
    expect(fixture.componentInstance.hasMore()).toBeFalse();

    // The history never asked the bank, so it cannot say the payment was left unfinished.
    const label = (awaiting_payment: boolean) =>
      fixture.componentInstance.leftLabel(row(4, { state: 'pending', awaiting_payment }));
    expect(label(true)).toBe('Pago sin confirmar');
    expect(label(false)).toBe('Pago en confirmación');
  });

  it('shows the invoice and the credit note, and downloads them (QUI-1502)', () => {
    const invoiced = (status: 'in_process' | 'issued' | 'credited', number: string | null, credit: string | null = null) =>
      ({ invoice: { status, number, credit_note_number: credit } });
    const service = jasmine.createSpyObj<AiTopupService>('AiTopupService', [
      'getHistory',
      'downloadDocument',
    ]);
    service.getHistory.and.returnValue(
      of({
        data: [
          row(4, { ...invoiced('credited', 'FV2', 'NC1'), state: 'reversed' }),
          row(3, invoiced('issued', 'FV1')),
          row(2, invoiced('in_process', null)),
          row(1, { invoice: null }),
        ],
        meta: { total: 4 },
      }),
    );
    service.downloadDocument.and.returnValue(throwError(() => ({ status: 500 })));
    const toast = jasmine.createSpyObj<ToastService>('toast', ['error']);
    TestBed.configureTestingModule({
      imports: [AiTopupHistoryComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AiTopupService, useValue: service },
        { provide: ToastService, useValue: toast },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    const fixture = TestBed.createComponent(AiTopupHistoryComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const items = Array.from(root.querySelectorAll('li')).map((li) => li.textContent ?? '');

    expect(items[0]).toContain('Factura FV2');
    expect(items[0]).toContain('Nota crédito NC1');
    expect(items[1]).toContain('Factura FV1');
    expect(items[2]).toContain('Factura en proceso');
    expect(items[3]).not.toContain('Factura');

    root.querySelectorAll('li')[0].querySelectorAll('button')[1].click();
    expect(service.downloadDocument).toHaveBeenCalledOnceWith(4, 'credit_note');
    expect(toast.error).toHaveBeenCalled();
    expect(fixture.componentInstance.downloading()).toBeNull();

    const save = spyOn(HTMLAnchorElement.prototype, 'click');
    service.downloadDocument.and.returnValue(of(new Blob(['pdf'])));
    fixture.componentInstance.download(row(3), 'invoice', 'FV1');
    expect(service.downloadDocument.calls.mostRecent().args).toEqual([3, 'invoice']);
    expect(save).toHaveBeenCalled();
  });
});
