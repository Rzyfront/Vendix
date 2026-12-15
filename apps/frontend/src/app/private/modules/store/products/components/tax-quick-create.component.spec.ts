import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import { TaxQuickCreateComponent } from './tax-quick-create.component';
import { TaxesService } from '../services/taxes.service';
import { ToastService } from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { TAX_FISCAL_TYPE_OPTIONS } from '../../taxes/interfaces/tax-category.interface';

/**
 * A3/A5 (impuestos-venta): the quick-create selector offers no withholdings and
 * the notice links (new tab, to keep the product being edited) to
 * Contabilidad → Retenciones y declaraciones.
 */
describe('TaxQuickCreateComponent — sin retenciones (A3/A5)', () => {
  let fixture: ComponentFixture<TaxQuickCreateComponent>;
  let component: TaxQuickCreateComponent;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [TaxQuickCreateComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: TaxesService,
          useValue: jasmine.createSpyObj<TaxesService>('TaxesService', ['createTaxCategory']),
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            loadCurrency: () => {},
            format: (v: number) => String(v),
          },
        },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info']),
        },
      ],
    });
    fixture = TestBed.createComponent(TaxQuickCreateComponent);
    component = fixture.componentInstance;
    component.isOpen.set(true);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  afterEach(() => TestBed.resetTestingModule());

  it('el selector no ofrece withholding, reteiva ni reteica ni ica (C3)', () => {
    const values = component.fiscalTypeOptions.map((o) => o.value);
    expect(values).toEqual(['iva', 'inc']);
    // H10: reuses the shared sales-tax options instead of a local copy.
    expect(component.fiscalTypeOptions).toBe(TAX_FISCAL_TYPE_OPTIONS);
    for (const forbidden of ['withholding', 'reteiva', 'reteica', 'ica']) {
      expect(values).not.toContain(forbidden);
    }
  });

  it('el título dice «Nuevo impuesto de venta» (H10)', () => {
    expect(document.body.textContent).toContain('Nuevo impuesto de venta');
    expect(document.body.textContent).not.toContain('Crear Nueva Categoría de Impuesto');
  });

  it('el aviso enlaza a /admin/accounting/taxes en pestaña nueva', () => {
    const notice = document.querySelector('[data-testid="withholdings-notice"]') as HTMLElement;
    expect(notice).withContext('aviso visible').not.toBeNull();
    expect(notice.textContent!.replace(/\s+/g, ' ').trim()).toBe(
      'Las retenciones se configuran en Contabilidad → Retenciones y declaraciones',
    );
    expect(notice.querySelector('app-icon')).not.toBeNull();
    const link = notice.querySelector('a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/admin/accounting/taxes');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
  });
});
