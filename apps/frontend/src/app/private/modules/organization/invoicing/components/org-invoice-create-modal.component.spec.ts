import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { OrganizationStoresService } from '../../stores/services/organization-stores.service';
import { OrgInventoryService } from '../../inventory/services/org-inventory.service';
import { OrgInvoicingService } from '../services/org-invoicing.service';
import { OrgInvoiceCreateModalComponent } from './org-invoice-create-modal.component';

describe('OrgInvoiceCreateModalComponent (F7a · F7-R11)', () => {
  let service: jasmine.SpyObj<OrgInvoicingService>;

  function setup(mode: 'invoice' | 'support') {
    service = jasmine.createSpyObj('OrgInvoicingService', [
      'createInvoice',
      'createSupportDocument',
    ]);
    service.createInvoice.and.returnValue(of({ success: true, data: { id: 1 } }) as never);
    service.createSupportDocument.and.returnValue(of({ success: true, data: { id: 2 } }) as never);
    TestBed.configureTestingModule({
      providers: [
        { provide: OrgInvoicingService, useValue: service },
        {
          provide: OrganizationStoresService,
          useValue: {
            getAllStores: () =>
              of([
                { id: 11, name: 'Norte' },
                { id: 12, name: 'Sur' },
              ]),
          },
        },
        {
          provide: OrgInventoryService,
          useValue: {
            getSuppliers: () => of({ success: true, data: [{ id: 5, name: 'Papelería Andina' }] }),
          },
        },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, f: string) => f } },
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
      ],
    });
    const fixture = TestBed.createComponent(OrgInvoiceCreateModalComponent);
    fixture.componentRef.setInput('mode', mode);
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    return fixture;
  }

  it('lists establishments by name and cannot submit without one (no «Todos»)', () => {
    const cmp = setup('invoice').componentInstance;
    expect(cmp.storeOptions()).toEqual([
      { value: 11, label: 'Norte' },
      { value: 12, label: 'Sur' },
    ]);
    cmp.form.patchValue({ customer_name: 'Ana', customer_tax_id: '123' });
    cmp.items.at(0).patchValue({ description: 'Servicio', quantity: 2, unit_price: 500 });
    expect(cmp.canSubmit()).toBeFalse();
    cmp.submit();
    expect(service.createInvoice).not.toHaveBeenCalled();
  });

  it('creates the invoice for the chosen store with its lines', () => {
    const fixture = setup('invoice');
    const cmp = fixture.componentInstance;
    const created = jasmine.createSpy('created');
    cmp.created.subscribe(created);
    cmp.form.patchValue({ store_id: 12, customer_name: 'Ana', customer_tax_id: '123' });
    cmp.items.at(0).patchValue({ description: 'Servicio', quantity: 2, unit_price: 500 });
    expect(cmp.subtotalLabel()).toBe('$1000');
    cmp.submit();

    expect(service.createInvoice).toHaveBeenCalledWith(
      jasmine.objectContaining({
        store_id: 12,
        invoice_type: 'sales_invoice',
        customer_name: 'Ana',
        customer_tax_id: '123',
        emit_immediately: false,
        items: [{ description: 'Servicio', quantity: 2, unit_price: 500 }],
      }),
    );
    expect(created).toHaveBeenCalled();
    expect(cmp.isOpen()).toBeFalse();
  });

  it('support document: asks for the supplier by name and posts to «Documentos soporte»', () => {
    const cmp = setup('support').componentInstance;
    expect(cmp.supplierOptions()).toEqual([{ value: 5, label: 'Papelería Andina' }]);
    cmp.form.patchValue({ store_id: 11 });
    cmp.items.at(0).patchValue({ description: 'Asesoría', quantity: 1, unit_price: 300 });
    expect(cmp.canSubmit()).toBeFalse(); // supplier still missing
    cmp.form.patchValue({ supplier_id: 5 });
    cmp.submit();

    expect(service.createSupportDocument).toHaveBeenCalledWith(
      jasmine.objectContaining({ store_id: 11, supplier_id: 5, invoice_type: 'support_document' }),
    );
    expect(service.createInvoice).not.toHaveBeenCalled();
  });

  it('keeps the modal open with the API message when the store cannot issue', () => {
    const cmp = setup('invoice').componentInstance;
    service.createInvoice.and.returnValue(throwError(() => ({ status: 403 })));
    cmp.form.patchValue({ store_id: 12, customer_name: 'Ana', customer_tax_id: '123' });
    cmp.items.at(0).patchValue({ description: 'Servicio', quantity: 1, unit_price: 1 });
    cmp.submit();
    expect(cmp.isOpen()).toBeTrue();
    expect(cmp.error()).toBe('No se pudo crear el documento.');
    expect(cmp.saving()).toBeFalse();
  });
});
