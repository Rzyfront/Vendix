import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';

import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { InvoiceCustomItemModalComponent } from '../../../invoicing/components/invoice-create/invoice-custom-item-modal.component';
import { AddCustomItemRequest } from '../../models/cart.model';
import { PosCustomItemModalComponent } from './pos-custom-item-modal.component';

/**
 * Como cajero, quiero que «Ítem libre» hable de la venta y no de la factura ni
 * de contabilidad. En facturación la misma ventana conserva sus textos.
 */
describe('«Ítem libre» del POS: textos de mostrador', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}`, currencyDecimals: () => 0, currencySymbol: () => '$', currencyFormatStyle: () => 'dot_comma' } },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['warning']) },
      ],
    });
  });

  const everything = (fixture: ComponentFixture<unknown>): string => {
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const attrs = Array.from(root.querySelectorAll('[placeholder],[title],[aria-label]')).map((el) =>
      ['placeholder', 'title', 'aria-label'].map((name) => el.getAttribute(name) ?? '').join(' '),
    );
    return `${root.textContent} ${attrs.join(' ')}`.replace(/\s+/g, ' ');
  };

  const TECHNICAL = /factura|cbc:|adquir|PUC|contable|DIAN|sub-declara|gravable|exenta|\(NIU\)|rengl[oó]n/i;

  it('en la caja no habla de factura, DIAN ni cuentas', () => {
    const fixture = TestBed.createComponent(PosCustomItemModalComponent);
    fixture.componentRef.setInput('open', true);
    const text = everything(fixture);
    expect(text).toContain('Ítem libre');
    expect(text).toContain('Agregar a la venta');
    expect(text).not.toMatch(TECHNICAL);
  });

  it('en facturación los textos siguen iguales', () => {
    const fixture = TestBed.createComponent(InvoiceCustomItemModalComponent);
    fixture.componentRef.setInput('open', true);
    const text = everything(fixture);
    for (const expected of [
      'Nuevo ítem personalizado',
      'Todo lo que la línea puede declarar, con la previsión del renglón a la vista',
      'la línea viaja descrita a mano y la factura se emite igual',
      'Lo que el adquiriente va a leer en el documento (cbc:Description)',
      'Unidad (NIU)',
      'Descuento de la línea',
      'Importe, no porcentaje. Se resta antes de calcular el impuesto.',
      'Salen del catálogo de tu tienda, y puedes declarar varios',
      'la factura sub-declara impuesto',
      'Cuenta PUC (opcional)',
      'Base gravable',
      'Total de la línea',
      'su resultado es el que se declara a la DIAN',
      'La línea no se puede guardar todavía',
      'Falta la descripción. Es lo único que el adquiriente lee',
      '1 dato pendiente antes de agregar la línea.',
      'Agregar a la factura',
    ]) {
      expect(text).toContain(expected);
    }
  });

  it('el botón de otro impuesto dice «ítem» en la caja y «línea» en facturación', () => {
    const labelWith = (counterSale: boolean) => {
      const fixture = TestBed.createComponent(InvoiceCustomItemModalComponent);
      fixture.componentRef.setInput('open', true);
      fixture.componentRef.setInput('counterSale', counterSale);
      fixture.detectChanges();
      fixture.componentInstance.form.patchValue({
        taxes: [{ tax_rate_id: 4, rate: 19, name: 'IVA 19%', tax_type: 'iva', is_inclusive: false }],
      });
      return everything(fixture);
    };
    expect(labelWith(true)).toContain('Agregar otro impuesto a este ítem');
    expect(labelWith(false)).toContain('Agregar otro impuesto a esta línea');
  });

  it('entrega el mismo ítem, con el mismo precio e impuesto', () => {
    const fixture = TestBed.createComponent(PosCustomItemModalComponent);
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('taxCategories', [
      { id: 4, name: 'IVA 19%', tax_type: 'iva', tax_rates: [{ rate: '0.19' }] },
    ]);
    fixture.detectChanges();
    const added: AddCustomItemRequest[] = [];
    fixture.componentInstance.added.subscribe((item) => added.push(item));
    const modal = fixture.debugElement.query(By.directive(InvoiceCustomItemModalComponent))
      .componentInstance as InvoiceCustomItemModalComponent;
    modal.form.patchValue({
      description: 'Arreglo de pantalón',
      quantity: 2,
      unit_price: 10000,
      discount_amount: 1000,
      taxes: [{ tax_rate_id: 4, rate: 19, name: 'IVA 19%', tax_type: 'iva', is_inclusive: false }],
    });
    modal.submit();
    expect(added.length).toBe(1);
    expect(added[0]).toEqual(
      jasmine.objectContaining({
        name: 'Arreglo de pantalón',
        description: 'Arreglo de pantalón',
        quantity: 2,
        finalPrice: 11305,
      }),
    );
    expect(added[0].taxCategory?.id).toBe(4);
  });
});
