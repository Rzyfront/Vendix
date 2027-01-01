import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import type { SupportDocumentScanResult } from '../../../../../../../shared/components/support-document-assist/support-document-scan.service';
import { ToastService } from '../../../../../../../shared/components';
import { FiscalBillingAdminService } from '../../../../subscriptions/services/fiscal-billing-admin.service';
import { SuperadminFiscalService } from '../../../services/superadmin-fiscal.service';
import { VendorSupportDocumentFormModalComponent } from './vendor-support-document-form-modal.component';

describe('VendorSupportDocumentFormModalComponent — llenar con IA (QUI-1548)', () => {
  const scan = (
    vendor: Partial<SupportDocumentScanResult['vendor']> = {},
  ): SupportDocumentScanResult => ({
    readable: true,
    vendor: {
      document_type: '31',
      document_number: '1020304050',
      verification_digit: null,
      name: 'Juana Pérez',
      person_type: 'JURIDICA',
      email: null,
      phone: null,
      address: 'Calle 10',
      municipality_code: '11001',
      city_name: 'Bogotá',
      department_name: 'Bogotá',
      postal_code: '110111',
      existing_supplier: null,
      ...vendor,
    },
    document: {
      reference: 'CC-012',
      issue_date: '2026-12-01',
      due_date: null,
      payment_form: null,
    },
    account: { code: '513595', name: 'Otros servicios' },
    lines: [{ description: 'Fachada', quantity: 1, unit_price: 800000, tax_rate: 0 }],
    missing: [],
    warnings: [],
  });

  let fiscal: Record<string, jasmine.Spy>;
  let toast: Record<string, jasmine.Spy>;

  const setup = () => {
    fiscal = {
      listWithholdingConcepts: jasmine.createSpy('concepts').and.returnValue(of([])),
      saveVendorSupportDocument: jasmine.createSpy('save').and.returnValue(of({ id: 9 })),
      uploadVendorSupportDocumentPdf: jasmine.createSpy('upload').and.returnValue(of({})),
    };
    toast = {
      warning: jasmine.createSpy('warning'),
      error: jasmine.createSpy('error'),
    };
    TestBed.configureTestingModule({
      imports: [VendorSupportDocumentFormModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: FiscalBillingAdminService, useValue: fiscal },
        {
          provide: SuperadminFiscalService,
          useValue: { getSupportDocumentAccounts: () => of([]) },
        },
        { provide: ToastService, useValue: toast },
      ],
    }).overrideComponent(VendorSupportDocumentFormModalComponent, {
      set: { template: '', templateUrl: undefined, imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(VendorSupportDocumentFormModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  it('dice qué falta en vez de un aviso genérico', async () => {
    const c = setup();
    await c.submit();
    expect(c.errorMessage()).toContain('el número de documento');
    expect(c.errorMessage()).toContain('la cuenta contable');
    expect(fiscal['saveVendorSupportDocument']).not.toHaveBeenCalled();
  });

  it('llena el formulario y adjunta el PDF al guardar', async () => {
    const c = setup();
    const pdf = new File(['x'], 'cuenta.pdf', { type: 'application/pdf' });
    c.onScanned({ result: scan(), files: [pdf] });
    expect(c.missingHint()).toBe('');
    await c.submit();

    const [payload, id] = fiscal['saveVendorSupportDocument'].calls.mostRecent().args;
    expect(id).toBeNull();
    expect(payload).toEqual(
      jasmine.objectContaining({
        vendor_nit: '1020304050',
        vendor_person_type: '1',
        vendor_city_code: '11001',
        vendor_postal_code: '110111',
        invoice_number: 'CC-012',
        issue_date: '2026-12-01',
        account_code: '513595',
      }),
    );
    expect(payload.items).toEqual([
      { description: 'Fachada', quantity: 1, unit_price: 800000 },
    ]);
    expect(fiscal['uploadVendorSupportDocumentPdf']).toHaveBeenCalledWith(9, pdf);
  });

  it('sin un tipo de documento válido lo pide y no supone NIT', () => {
    const c = setup();
    c.onScanned({ result: scan({ document_type: null }), files: [] });
    expect(c.missingHint()).toBe('Falta: el tipo de documento.');
  });

  it('pide el código postal cuando la lectura no lo trae', () => {
    const c = setup();
    c.onScanned({ result: scan({ postal_code: null }), files: [] });
    expect(c.missingHint()).toBe('Falta: el código postal.');
  });

  it('avisa que una foto no se adjunta', () => {
    const c = setup();
    c.onScanned({
      result: scan(),
      files: [new File(['x'], 'cuenta.jpg', { type: 'image/jpeg' })],
    });
    expect(c.file()).toBeNull();
    expect(toast['warning']).toHaveBeenCalled();
  });
});
