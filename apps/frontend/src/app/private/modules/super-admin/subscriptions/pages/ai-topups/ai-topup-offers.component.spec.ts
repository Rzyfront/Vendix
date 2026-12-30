import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NEVER, of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  AiTopupOfferAdmin,
  AiTopupOffersAdminService,
} from '../../services/ai-topup-offers-admin.service';
import { AiTopupInvoicingAdminService } from '../../services/ai-topup-invoicing-admin.service';
import { AiTopupOffersComponent } from './ai-topup-offers.component';

describe('AiTopupOffersComponent (QUI-1475)', () => {
  const offer = (id: number, name: string, extra: Partial<AiTopupOfferAdmin> = {}) => ({
    id,
    code: name,
    name,
    tokens: 40_000_000,
    price: 12_000,
    currency: 'COP',
    validity_days: 30,
    is_active: true,
    version: 2,
    updated_at: '2026-12-28T12:00:00Z',
    ...extra,
  });
  const terms = { tokens: 40_000_000, price: 12_000, validity_days: 30, is_active: true };

  let api: jasmine.SpyObj<AiTopupOffersAdminService>;
  let toast: jasmine.SpyObj<ToastService>;

  function create() {
    const fixture = TestBed.createComponent(AiTopupOffersComponent);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    api = jasmine.createSpyObj<AiTopupOffersAdminService>('api', ['list', 'update']);
    api.list.and.callFake(() =>
      of({
        offers: [offer(1, 'Pequeña'), offer(2, 'Mediana')],
        changes: [
          {
            id: 9,
            offer_id: 1,
            changed_by: 'Ana Prueba',
            changed_at: '2026-12-28T12:00:00Z',
            before: terms,
            after: { ...terms, price: 13_000, is_active: false },
          },
        ],
      }),
    );
    toast = jasmine.createSpyObj<ToastService>('toast', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [AiTopupOffersComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AiTopupOffersAdminService, useValue: api },
        {
          provide: AiTopupInvoicingAdminService,
          useValue: { getSwitch: () => NEVER, list: () => NEVER },
        },
        { provide: ToastService, useValue: toast },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            currentCurrency: () => null,
          },
        },
      ],
    });
  });

  it('says who changed what', () => {
    const text = create().nativeElement.textContent as string;
    expect(text).toContain('precio de $12000 a $13000, se apagó');
    expect(text).toContain('Ana Prueba');
  });

  it('saves the terms with the version being edited and keeps what is typed in the others', () => {
    api.update.and.returnValue(of(offer(1, 'Pequeña')));
    const page = create().componentInstance;
    const [small, medium] = page.cards();
    small.form.patchValue({ millions: '50.5', price: 15_000, is_active: false });
    medium.form.patchValue({ price: 26_000 });

    page.save(small);

    expect(api.update).toHaveBeenCalledOnceWith(1, {
      tokens: 50_500_000,
      price: 15_000,
      validity_days: 30,
      is_active: false,
      version: 2,
    });
    expect(page.cards()[1].form.value.price).toBe(26_000);
  });

  it('does not send invalid values, and reloads when someone else changed it', () => {
    const page = create().componentInstance;
    const [small] = page.cards();
    small.form.patchValue({ price: 0 });
    page.save(small);
    expect(api.update).not.toHaveBeenCalled();

    small.form.patchValue({ price: 15_000 });
    api.update.and.returnValue(
      throwError(() => ({ status: 409, error: { error_code: 'AI_TOPUP_010' } })),
    );
    page.save(small);
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(api.list).toHaveBeenCalledTimes(2);

    api.list.and.returnValue(throwError(() => ({ status: 0 })));
    page.save(page.cards()[0]);
    expect(toast.error.calls.mostRecent().args[0]).toContain('No se guardó');
  });
});
