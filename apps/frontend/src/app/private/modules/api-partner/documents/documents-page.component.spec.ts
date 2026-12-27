import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { PartnerDocumentsPageComponent } from './documents-page.component';
import { PartnerDocumentDetailPageComponent } from './document-detail-page.component';
import { PartnerDocumentsService } from '../services/partner-documents.service';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import { ToastService } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import type { PartnerDocument } from '../interfaces/partner.interface';

const currencyStub = {
  format: (n: number) => `$${n}`,
  loadCurrency: () => Promise.resolve(null),
  resolution: () => 'resolved',
} as unknown as CurrencyFormatService;

const DOCS: PartnerDocument[] = [
  {
    id: 1,
    store_id: 5,
    store_name: 'Panadería Sol',
    number: 'SETP-1',
    invoice_type: 'sales_invoice',
    status: 'accepted',
    dian_status: 'accepted',
    cufe: 'abc123',
    total_amount: 119000,
    currency: 'COP',
    issue_date: '2027-12-01T15:00:00.000Z',
    customer_name: 'Cliente',
    customer_tax_id: '123',
  },
];

function providers(documents: any) {
  const merchants = jasmine.createSpyObj('PartnerMerchantsService', ['list']);
  merchants.list.and.returnValue(of({ success: true, data: [{ id: 5, name: 'Panadería Sol' }], meta: { total: 1 } }));
  return [
    provideRouter([]),
    provideHttpClient(),
    provideHttpClientTesting(),
    { provide: CurrencyFormatService, useValue: currencyStub },
    { provide: PartnerDocumentsService, useValue: documents },
    { provide: PartnerMerchantsService, useValue: merchants },
    { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error', 'success', 'info']) },
  ];
}

/** S17 — «Documentos»: every comercio's emissions with filters, and the detail. */
describe('PartnerDocumentsPageComponent', () => {
  let documents: jasmine.SpyObj<PartnerDocumentsService>;

  beforeEach(() => {
    documents = jasmine.createSpyObj('PartnerDocumentsService', ['list', 'get', 'pdfUrl', 'xml']);
    documents.list.and.returnValue(of({ success: true, data: DOCS, meta: { total: 1, page: 1, limit: 10 } } as any));
    TestBed.configureTestingModule({ imports: [PartnerDocumentsPageComponent], providers: providers(documents) });
  });

  it('lists the documents with comercio, type, number, DIAN status and total; no counter', () => {
    const fixture = TestBed.createComponent(PartnerDocumentsPageComponent);
    fixture.detectChanges();
    const row = fixture.componentInstance.rows()[0];
    expect(documents.list).toHaveBeenCalledWith({ page: 1, limit: 10 });
    expect(row.type_text).toBe('Factura de venta');
    expect(row.dian_text).toBe('Aceptado');
    expect(row.total_text).toBe('$119000');
    expect(row.date_text).toBe('01/12/2027 10:00');
    const text: string = fixture.nativeElement.textContent.toLowerCase();
    expect(text).not.toMatch(/\bvex|\bia\b|inteligencia artificial/);
    expect(text).not.toMatch(/documentos restantes|tope/);
  });

  it('filters by comercio, type, DIAN status and dates from page 1', () => {
    const fixture = TestBed.createComponent(PartnerDocumentsPageComponent);
    fixture.detectChanges();
    const page = fixture.componentInstance;
    page.onPageChange(3);
    page.setFilter('store_id', 5);
    page.setFilter('invoice_type', 'credit_note');
    page.setFilter('dian_status', 'rejected');
    documents.list.calls.reset();
    page.setDates({ from: '2027-12-01T08:00', to: '2027-12-31T17:30' });
    expect(documents.list).toHaveBeenCalledTimes(1);
    expect(documents.list).toHaveBeenCalledWith({
      page: 1,
      limit: 10,
      store_id: 5,
      invoice_type: 'credit_note',
      dian_status: 'rejected',
      date_from: '2027-12-01T08:00',
      date_to: '2027-12-31T17:30',
    });
    page.setDates({ from: null, to: '2027-12-31' });
    expect(documents.list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ date_from: null, date_to: '2027-12-31' }),
    );
  });

  it('shows the shared range calendar instead of two loose date fields', () => {
    const fixture = TestBed.createComponent(PartnerDocumentsPageComponent);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('app-date-range-picker [data-testid="date-range-trigger"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="documents-filters"] app-input')).toBeNull();
  });

  it('a row opens its detail', () => {
    const fixture = TestBed.createComponent(PartnerDocumentsPageComponent);
    const router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    fixture.componentInstance.open(DOCS[0]);
    expect(router.navigate).toHaveBeenCalledWith(['/admin/documents', 1]);
  });
});

describe('PartnerDocumentDetailPageComponent', () => {
  it('shows number, CUFE, DIAN response, total, and PDF/XML buttons', () => {
    const documents = jasmine.createSpyObj('PartnerDocumentsService', ['get', 'pdfUrl', 'xml']);
    documents.get.and.returnValue(
      of({
        success: true,
        data: {
          ...DOCS[0],
          subtotal_amount: 100000,
          tax_amount: 19000,
          sent_at: null,
          accepted_at: null,
          dian_response: { StatusDescription: 'Procesado Correctamente.' },
          related_document: null,
          has_pdf: true,
          has_xml: false,
        },
      }),
    );
    TestBed.configureTestingModule({
      imports: [PartnerDocumentDetailPageComponent],
      providers: [
        ...providers(documents),
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({ id: '1' }) } } },
      ],
    });
    const fixture = TestBed.createComponent(PartnerDocumentDetailPageComponent);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    const q = (id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement;
    expect(documents.get).toHaveBeenCalledWith(1);
    expect(q('document-summary').textContent).toContain('SETP-1');
    expect(q('document-total').textContent).toContain('$119000');
    expect(q('document-dian').textContent).toContain('CUFE');
    expect(q('document-cufe').textContent).toContain('abc123');
    expect(q('document-dian-response').textContent).toContain('Procesado Correctamente.');
    expect(q('document-pdf')).not.toBeNull();
    expect(q('document-xml')).not.toBeNull();
  });
});
