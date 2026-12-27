import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { PaymentMethodsCatalogService } from '../../../../../../../shared/services/payment-methods-catalog.service';
import { ProductsService } from '../../../../products/services/products.service';
import { LodgingReservationsService } from '../../services/lodging-reservations.service';
import { FolioPanelComponent } from './folio-panel.component';

/** T143 — «Registrar pago» del folio: sin montos rápidos y con el saldo ya escrito. */
describe('FolioPanelComponent — registrar pago', () => {
  it('abre con el saldo y el efectivo puestos: un toque registra el pago exacto', () => {
    const folio = {
      id: 1, status: 'open', reservation_id: 9, order_id: 4, order_number: 'F-4',
      lines: [], payments: [], subtotal: 280000, tax_amount: 0, total: 280000, paid: 0,
      balance: 280000, pending_nights: 0, payments_allowed: true,
    };
    const api = jasmine.createSpyObj('LodgingReservationsService', ['getFolio', 'getFolioSplit', 'registerFolioPayment']);
    api.getFolio.and.returnValue(of(folio));
    api.getFolioSplit.and.returnValue(of(null));
    api.registerFolioPayment.and.returnValue(of({ ...folio, paid: 280000, balance: 0 }));
    TestBed.configureTestingModule({
      imports: [FolioPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: LodgingReservationsService, useValue: api },
        { provide: ProductsService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
        {
          provide: PaymentMethodsCatalogService,
          useValue: { getEnabledMethods: () => of([{ id: '1', type: 'cash', name: 'Efectivo', enabled: true }]) },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: () => '$',
            currencyDecimals: () => 0,
            currencyFormatStyle: () => 'dot_comma',
            loadCurrency: () => undefined,
            format: (value: number) => `$${value}`,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(FolioPanelComponent);
    fixture.componentRef.setInput('reservationId', 9);
    fixture.componentRef.setInput('inHouse', true);
    fixture.detectChanges();
    fixture.componentInstance.startPayment();
    fixture.detectChanges();

    const form = fixture.nativeElement.querySelector('[data-testid="folio-payment-form"]') as HTMLElement;
    const buttons = Array.from(form.querySelectorAll('app-button')).map((b) => b.textContent?.trim());
    expect(buttons).toEqual(['Volver', 'Registrar pago $280000 · Efectivo']);
    fixture.componentInstance.savePayment();
    expect(api.registerFolioPayment).toHaveBeenCalledOnceWith(
      9,
      jasmine.objectContaining({ amount: 280000, store_payment_method_id: 1 }),
    );
  });
});
