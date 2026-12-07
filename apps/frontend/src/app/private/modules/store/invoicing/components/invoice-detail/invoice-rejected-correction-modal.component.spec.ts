import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { Invoice } from '../../interfaces/invoice.interface';
import { InvoicingService } from '../../services/invoicing.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { InvoiceRejectedCorrectionModalComponent } from './invoice-rejected-correction-modal.component';
import { rejectedCorrectionAcquirerMode } from './invoice-rejected-correction.util';

const rejectedInvoice = (overrides: Partial<Invoice> = {}): Invoice =>
  ({
    id: 10,
    invoice_number: 'FV-10',
    invoice_type: 'sales_invoice',
    status: 'rejected',
    customer_id: undefined,
    customer_name: 'Ferretería El Tornillo',
    customer_tax_id: '900123456',
    customer_document_type: 'NIT',
    customer_verification_digit: '8',
    customer_email: 'compras@tornillo.co',
    invoice_items: [
      {
        id: 501,
        invoice_id: 10,
        product_name: 'Tornillo',
        description: 'Tornilo',
        quantity: 2,
        unit_price: 100,
        discount_amount: 0,
        tax_amount: 0,
        total_amount: 200,
        unit_code: 'EA',
      },
    ],
    ...overrides,
  }) as Invoice;

describe('InvoiceRejectedCorrectionModalComponent (QUI-1114)', () => {
  let fixture: ComponentFixture<InvoiceRejectedCorrectionModalComponent>;
  let service: jasmine.SpyObj<InvoicingService>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(async () => {
    service = jasmine.createSpyObj<InvoicingService>('InvoicingService', [
      'correctRejectedInvoice',
    ]);
    toast = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
    ]);
    await TestBed.configureTestingModule({
      imports: [InvoiceRejectedCorrectionModalComponent],
      providers: [
        { provide: InvoicingService, useValue: service },
        { provide: ToastService, useValue: toast },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => Promise.resolve(null),
            format: (value: number) => String(value),
            currencyDecimals: () => 2,
            currencyFormatStyle: () => 'comma_dot',
          },
        },
      ],
    }).compileComponents();
  });

  function open(invoice: Invoice) {
    fixture = TestBed.createComponent(InvoiceRejectedCorrectionModalComponent);
    fixture.componentRef.setInput('invoice', invoice);
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('envía solo lo que cambió: la descripción de la línea, sin cantidades ni precios', () => {
    service.correctRejectedInvoice.and.returnValue(
      of({ success: true, data: rejectedInvoice(), message: 'ok' } as any),
    );
    const component = open(rejectedInvoice());
    const corrected = jasmine.createSpy('corrected');
    component.corrected.subscribe(corrected);

    component.form.controls.items.at(0).controls.description.setValue('Tornillo 1/4"');
    component.save();

    expect(service.correctRejectedInvoice).toHaveBeenCalledOnceWith(10, {
      items: [{ id: 501, description: 'Tornillo 1/4"' }],
    });
    expect(corrected).toHaveBeenCalled();
    expect(component.isOpen()).toBeFalse();
  });

  it('el tipo de documento guardado como sigla se muestra como código DIAN y no se reenvía si no cambia', () => {
    service.correctRejectedInvoice.and.returnValue(
      of({ success: true, data: rejectedInvoice() } as any),
    );
    const component = open(rejectedInvoice());

    expect(component.form.controls.customer_document_type.value).toBe('31');
    component.form.controls.customer_tax_id.setValue('900123457');
    component.save();

    expect(service.correctRejectedInvoice).toHaveBeenCalledOnceWith(10, {
      customer_tax_id: '900123457',
    });
  });

  it('sin cambios no llama al backend y lo dice', () => {
    const component = open(rejectedInvoice());
    component.save();

    expect(service.correctRejectedInvoice).not.toHaveBeenCalled();
    expect(component.errorMessage()).toBe('No cambiaste ningún dato.');
  });

  it('con cliente vinculado no ofrece editar el cliente y no lo envía', () => {
    service.correctRejectedInvoice.and.returnValue(
      of({ success: true, data: rejectedInvoice() } as any),
    );
    const component = open(rejectedInvoice({ customer_id: 217 }));
    const text = fixture.nativeElement.ownerDocument.body.textContent as string;

    expect(component.acquirerMode()).toBe('customer_record');
    expect(text).toContain('corrígelo en');
    component.form.controls.customer_name.setValue('Otro');
    component.form.controls.items.at(0).controls.unit_code.setValue('kgm');
    component.save();

    expect(service.correctRejectedInvoice).toHaveBeenCalledOnceWith(10, {
      items: [{ id: 501, unit_code: 'KGM' }],
    });
  });

  it('muestra el error del backend dentro del modal', () => {
    service.correctRejectedInvoice.and.returnValue(
      throwError(() => ({
        error: {
          error_code: 'INVOICING_REJECTED_CORRECTION_001',
          message: 'La factura cambió de estado mientras la corregías.',
        },
      })),
    );
    const component = open(rejectedInvoice());
    component.form.controls.customer_phone.setValue('3001234567');
    component.save();

    expect(component.errorMessage()).toContain('cambió de estado');
    expect(component.isOpen()).toBeTrue();
  });
});

describe('rejectedCorrectionAcquirerMode', () => {
  it('distingue snapshot editable, ficha, consumidor final y origen congelado', () => {
    expect(rejectedCorrectionAcquirerMode({ customer_tax_id: '900123456' } as Invoice)).toBe('editable');
    expect(rejectedCorrectionAcquirerMode({ customer_id: 3 } as Invoice)).toBe('customer_record');
    expect(rejectedCorrectionAcquirerMode({ customer_tax_id: '222222222222' } as Invoice)).toBe('final_consumer');
    expect(rejectedCorrectionAcquirerMode({ contract_id: 4, customer_id: 3 } as Invoice)).toBe('frozen');
    expect(rejectedCorrectionAcquirerMode({ financial_account_id: 8 } as Invoice)).toBe('frozen');
  });
});
