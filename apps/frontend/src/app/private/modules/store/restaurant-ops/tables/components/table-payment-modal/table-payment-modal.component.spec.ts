import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { PaymentMethodsCatalogService } from '../../../../../../../shared/services/payment-methods-catalog.service';
import { TablePaymentModalComponent } from './table-payment-modal.component';

/** T143 — la ventana de cobro de la mesa sigue el ajuste «Teclado táctil». */
describe('TablePaymentModalComponent — teclado y montos rápidos', () => {
  it('muestra el teclado según el ajuste al abrir, sin volver a entrar, y nunca montos rápidos', async () => {
    const pos = signal<{ show_onscreen_keypad?: boolean } | null>(null);
    TestBed.configureTestingModule({
      imports: [TablePaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: StoreSettingsFacade,
          useValue: { pos, tipPolicy: signal({ manualEnabled: true, suggested: null }) },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyDecimals: signal(0),
            currencyFormatStyle: signal('dot_comma'),
            loadCurrency: () => undefined,
            format: (value: number | null | undefined) => `$${Number(value ?? 0)}`,
          },
        },
        {
          provide: PaymentMethodsCatalogService,
          useValue: {
            getEnabledMethods: () =>
              of([{ id: '1', type: 'cash', name: 'Efectivo', icon: 'banknote', enabled: true }]),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(TablePaymentModalComponent);
    fixture.componentRef.setInput('total', 50000);
    const open = async (isOpen: boolean) => {
      fixture.componentRef.setInput('isOpen', isOpen);
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const find = (selector: string) => document.querySelector(`.pc-cols ${selector}`);

    for (const [setting, visible] of [
      [null, true],
      [{ show_onscreen_keypad: false }, false],
      [{ show_onscreen_keypad: true }, true],
    ] as const) {
      pos.set(setting);
      await open(true);
      expect(find('.pc-cols-change')).withContext('efectivo ya elegido').not.toBeNull();
      expect(!!find('.keypad')).withContext(JSON.stringify(setting)).toBe(visible);
      expect(find('.quick-amounts')).toBeNull();
      await open(false);
    }
    fixture.destroy();
  });
});
