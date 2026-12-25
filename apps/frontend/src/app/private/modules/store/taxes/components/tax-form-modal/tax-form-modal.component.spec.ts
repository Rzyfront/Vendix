import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';

import { TaxFormModalComponent } from './tax-form-modal.component';
import { TaxesService } from '../../services/taxes.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { TaxCategory } from '../../interfaces/tax-category.interface';

/**
 * A3 (impuestos-venta): el selector «Tipo fiscal» de «Impuestos de venta» solo
 * ofrece IVA e INC (C3: sin ICA), muestra el aviso con enlace a Contabilidad →
 * Retenciones y declaraciones, y una retención legada se muestra sin poder
 * elegir de nuevo un tipo de retención (su tipo no viaja en el PATCH).
 */
describe('TaxFormModalComponent — sin retenciones (A3)', () => {
  let fixture: ComponentFixture<TaxFormModalComponent>;
  let component: TaxFormModalComponent;
  let service: jasmine.SpyObj<TaxesService>;

  const legacy = {
    id: 5,
    name: 'Retención en la Fuente 2.5%',
    description: 'Retención en la fuente - Servicios generales',
    tax_type: 'withholding',
    is_inclusive: false,
    tax_rates: [{ id: 9, rate: '0.025', is_compound: false, is_inclusive: false }],
  } as unknown as TaxCategory;

  async function setup(tax: TaxCategory | null) {
    service = jasmine.createSpyObj<TaxesService>('TaxesService', ['create', 'update']);
    service.create.and.returnValue(of(legacy));
    service.update.and.returnValue(of(legacy));
    TestBed.configureTestingModule({
      imports: [TaxFormModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TaxesService, useValue: service },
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
    fixture = TestBed.createComponent(TaxFormModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('tax', tax);
    component.isOpen.set(true);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  afterEach(() => TestBed.resetTestingModule());

  it('crear: el selector solo ofrece IVA e INC (sin ICA)', async () => {
    await setup(null);
    expect(component.taxTypeOptions().map((o) => o.value)).toEqual(['iva', 'inc']);
    expect(component.form.controls.tax_type.enabled).toBeTrue();
  });

  it('muestra el aviso con enlace del router a Contabilidad → Retenciones y declaraciones', async () => {
    await setup(null);
    const notice = document.querySelector('[data-testid="withholdings-notice"]') as HTMLElement;
    expect(notice).withContext('aviso visible').not.toBeNull();
    expect(notice.textContent!.replace(/\s+/g, ' ').trim()).toBe(
      'Las retenciones se configuran en Contabilidad → Retenciones y declaraciones',
    );
    const link = notice.querySelector('a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/admin/accounting/taxes');
    // H10: opens in a new tab like the quick create, keeping the modal input.
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    // Block the real new-tab default action inside Karma.
    link.addEventListener('click', (e) => e.preventDefault());
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(component.isOpen()).withContext('el modal sigue abierto').toBeTrue();
  });

  it('C3: muestra el aviso del ICA con enlace a Tarifas de industria y comercio (ICA)', async () => {
    await setup(null);
    const notice = document.querySelector('[data-testid="ica-notice"]') as HTMLElement;
    expect(notice).withContext('aviso ICA visible').not.toBeNull();
    expect(notice.textContent!.replace(/\s+/g, ' ').trim()).toBe(
      'El ICA no se cobra en el precio: lo paga el negocio. Consulta tu tarifa en Retenciones y declaraciones › Tarifas de industria y comercio (ICA)',
    );
    const link = notice.querySelector('a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/admin/accounting/taxes/ica');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('C3: editar una categoría ICA legada la muestra con el selector bloqueado y el tipo no viaja', async () => {
    await setup({ ...legacy, id: 7, name: 'ICA Bogotá', tax_type: 'ica' } as TaxCategory);
    expect(component.legacyWithholding()).toBeTrue();
    expect(component.taxTypeOptions().map((o) => o.value)).toEqual(['iva', 'inc', 'ica']);
    expect(component.form.controls.tax_type.disabled).toBeTrue();
    expect(component.form.getRawValue().tax_type).toBe('ica');
    component.onSave();
    expect('tax_type' in service.update.calls.mostRecent().args[1]).toBeFalse();
  });

  it('editar una retención legada: se ve su tipo, el selector queda bloqueado y el tipo no viaja', async () => {
    await setup(legacy);
    expect(component.legacyWithholding()).toBeTrue();
    const values = component.taxTypeOptions().map((o) => o.value);
    expect(values).toEqual(['iva', 'inc', 'withholding']);
    expect(component.form.controls.tax_type.disabled).toBeTrue();
    expect(component.form.getRawValue().tax_type).toBe('withholding');

    component.form.controls.name.setValue('Retención vieja');
    component.onSave();

    expect(service.update).toHaveBeenCalledTimes(1);
    const [id, dto] = service.update.calls.mostRecent().args;
    expect(id).toBe(5);
    expect(dto.name).toBe('Retención vieja');
    expect('tax_type' in dto).toBeFalse();
  });

  it('editar un IVA sigue enviando su tipo y no ofrece retenciones', async () => {
    await setup({ ...legacy, id: 6, name: 'IVA 19%', tax_type: 'iva' } as TaxCategory);
    expect(component.taxTypeOptions().map((o) => o.value)).toEqual(['iva', 'inc']);
    expect(component.form.controls.tax_type.enabled).toBeTrue();
    component.onSave();
    expect(service.update.calls.mostRecent().args[1].tax_type).toBe('iva');
  });
});
