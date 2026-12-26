import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of, throwError } from 'rxjs';

import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { InputsearchComponent } from '../../../../../../shared/components/inputsearch/inputsearch.component';
import { ListSearchBarComponent } from '../../../../../../shared/components/list-search-bar/list-search-bar.component';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { OrgInvoicingService } from '../../services/org-invoicing.service';
import { OrgInvoiceListComponent } from './org-invoice-list.component';

describe('OrgInvoiceListComponent (F-08, F-13)', () => {
  let service: jasmine.SpyObj<OrgInvoicingService>;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let navigate: jasmine.Spy;

  const row = {
    id: 11,
    invoice_number: 'FE-101',
    invoice_type: 'sales_invoice',
    status: 'accepted',
    total_amount: 1190,
    tax_amount: 190,
    issue_date: '2026-01-02',
    store: { id: 7, name: 'Norte', slug: 'norte' },
  };
  const detail = {
    ...row,
    cufe: 'abc123cufe',
    dian_status: 'accepted',
    transmission_status: 'accepted',
    // The column stores the S3 key, not a URL (P1-1).
    pdf_url: 'stores/7/invoices/11/invoice-FE-101.pdf',
    xml_document: '<Invoice/>',
    invoice_items: [
      { id: 1, description: 'Camisa', quantity: 2, unit_price: 500, total_amount: 1000 },
    ],
  };

  function configure(
    scope: 'STORE' | 'ORGANIZATION',
    query: Record<string, string> = {},
    data: Record<string, unknown> = {},
    perms: string[] = [],
  ) {
    service = jasmine.createSpyObj('OrgInvoicingService', [
      'getSummary',
      'getInvoices',
      'getInvoice',
      'getInvoicePdfUrl',
      'sendInvoice',
      'respondInvoice',
      'createNote',
      'getRefundOptions',
    ]);
    service.getRefundOptions.and.returnValue(of({ success: true, data: [] }));
    service.getSummary.and.returnValue(
      of({
        success: true,
        data: { invoice_count: 1, total_amount: 900, tax_amount: 0, withholding_amount: 0 },
      } as any),
    );
    service.getInvoices.and.returnValue(
      of({ success: true, data: [row], meta: { total: 1 } } as any),
    );
    service.getInvoice.and.returnValue(of({ success: true, data: detail } as any));
    service.getInvoicePdfUrl.and.returnValue(
      of({ success: true, data: { url: 'https://signed.example/fe-101.pdf?sig=1' } } as any),
    );
    params = new BehaviorSubject(convertToParamMap(query));
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    TestBed.configureTestingModule({
      providers: [
        { provide: OrgInvoicingService, useValue: service },
        {
          provide: AuthFacade,
          useValue: {
            fiscalScope: () => scope,
            hasPermission: (p: string) => perms.includes(p),
          },
        },
        { provide: ApiErrorService, useValue: { humanize: () => 'error' } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => {}, format: (n: number) => `$${n}` },
        },
        { provide: Router, useValue: { navigate } },
        { provide: ActivatedRoute, useValue: { queryParamMap: params, snapshot: { data } } },
      ],
    });
    TestBed.overrideComponent(OrgInvoiceListComponent, {
      set: { imports: [ListSearchBarComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(OrgInvoiceListComponent);
    fixture.detectChanges();
    return fixture;
  }

  for (const scope of ['ORGANIZATION', 'STORE'] as const) {
    describe(scope, () => {
      const query: Record<string, string> = scope === 'STORE' ? { store_id: '7' } : {};

      it('F-08: «Ver detalle» loads the full invoice with CUFE, DIAN status, items and PDF', () => {
        const fixture = configure(scope, query);
        const cmp = fixture.componentInstance;
        cmp.selectInvoice(row as any);
        fixture.detectChanges();

        expect(service.getInvoice).toHaveBeenCalledWith(11, { store_id: 7 });
        const html = fixture.nativeElement as HTMLElement;
        expect(html.querySelector('[data-testid="org-invoice-cufe"]')?.textContent).toContain(
          'abc123cufe',
        );
        expect(html.querySelector('[data-testid="org-invoice-pdf"]')?.textContent).toContain(
          'Ver PDF',
        );
        expect(html.querySelector('[data-testid="org-invoice-items"]')?.textContent).toContain(
          'Camisa',
        );
        expect(cmp.fiscalCells().some((c) => c.label === 'DIAN' && c.text === 'Aceptado')).toBeTrue();
      });

      it('P1-1: «Ver PDF» opens the signed URL and never puts the S3 key in the page', () => {
        const fixture = configure(scope, query);
        const cmp = fixture.componentInstance;
        const popup = { opener: {} } as unknown as Window;
        const open = spyOn(window, 'open').and.returnValue(popup);
        cmp.selectInvoice(row as any);
        fixture.detectChanges();

        const html = fixture.nativeElement as HTMLElement;
        expect(html.innerHTML).not.toContain('stores/7/invoices');
        (html.querySelector('[data-testid="org-invoice-pdf"]') as HTMLButtonElement).click();

        expect(service.getInvoicePdfUrl).toHaveBeenCalledWith(11, { store_id: 7 });
        expect(open).toHaveBeenCalledWith('https://signed.example/fe-101.pdf?sig=1', '_blank');
        expect(popup.opener).toBeNull();
      });

      it('F-08: the Facturado KPI reads the corrected summary total', () => {
        const fixture = configure(scope, query);
        const cmp = fixture.componentInstance;
        expect(cmp.formatMoney(cmp.summary()?.total_amount)).toBe('$900');
      });

      it('F-13: «Limpiar filtros» empties the search box and the URL term', () => {
        const fixture = configure(scope, { ...query, search: 'camisa' });
        fixture.detectChanges();
        const box = fixture.debugElement
          .queryAll((d) => d.componentInstance instanceof InputsearchComponent)
          .map((d) => d.componentInstance as InputsearchComponent)[0];
        expect(box.value()).toBe('camisa');

        fixture.componentInstance.clearFilters();
        fixture.detectChanges();

        expect(box.value()).toBe('');
        expect(navigate).toHaveBeenCalledWith(
          [],
          jasmine.objectContaining({
            queryParams: jasmine.objectContaining({ search: null, status: null, invoice_type: null }),
          }),
        );
      });
    });
  }

  it('F-13 STORE without a store: asks to pick one and does not call the API', () => {
    const fixture = configure('STORE', {});
    const cmp = fixture.componentInstance;
    expect(cmp.needsStore()).toBeTrue();
    expect(cmp.emptyTitle()).toBe('Selecciona una tienda');
    expect(cmp.emptyDescription()).not.toContain('No hay facturas');
    expect(service.getInvoices).not.toHaveBeenCalled();
  });

  it('F-13 ORGANIZATION without a store: consolidated empty state, not a store prompt', () => {
    const fixture = configure('ORGANIZATION', {});
    const cmp = fixture.componentInstance;
    expect(cmp.needsStore()).toBeFalse();
    expect(cmp.emptyTitle()).toBe('Sin facturas');
    expect(service.getInvoices).toHaveBeenCalled();
  });

  it('Notas tab: lists credit notes by default and debit notes when chosen (ORGANIZATION)', () => {
    configure('ORGANIZATION', {}, { documentKind: 'notes' });
    expect(service.getInvoices.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ invoice_type: 'credit_note' }),
    );
    params.next(convertToParamMap({ invoice_type: 'debit_note' }));
    expect(service.getInvoices.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ invoice_type: 'debit_note' }),
    );
  });

  it('Notas tab (STORE): keeps the store and the credit-note default', () => {
    const fixture = configure('STORE', { store_id: '7' }, { documentKind: 'notes' });
    expect(fixture.componentInstance.kindTitle()).toBe('Notas');
    expect(service.getInvoices.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ store_id: 7, invoice_type: 'credit_note' }),
    );
  });

  it('D-04 Documentos soporte (ORGANIZATION): lists support documents by default, adjustment notes when chosen, no money KPIs', () => {
    const fixture = configure('ORGANIZATION', {}, { documentKind: 'support' });
    expect(fixture.componentInstance.kindTitle()).toBe('Documentos soporte');
    expect(service.getInvoices.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ invoice_type: 'support_document' }),
    );
    params.next(convertToParamMap({ invoice_type: 'support_adjustment_note' }));
    expect(service.getInvoices.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ invoice_type: 'support_adjustment_note' }),
    );
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('Facturado');
    expect(fixture.componentInstance.invoiceTypeLabel('support_document')).toBe('Documento soporte');
  });

  it('D-04 Documentos soporte (STORE): always with the chosen store', () => {
    configure('STORE', { store_id: '7' }, { documentKind: 'support' });
    expect(service.getInvoices.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ store_id: 7, invoice_type: 'support_document' }),
    );
  });

  describe('F7a · operar desde la organización', () => {
    const WRITE = ['organization:invoicing:read', 'organization:invoicing:write'];

    it('sin permiso de escritura: no ofrece «Nueva factura» ni acciones sobre el documento', () => {
      const fixture = configure('ORGANIZATION', {}, {}, ['organization:invoicing:read']);
      const cmp = fixture.componentInstance;
      expect(cmp.dropdownActions().map((a) => a.action)).not.toContain('create');
      cmp.selectInvoice(row as any);
      fixture.detectChanges();
      expect(cmp.detailActions()).toEqual([]);
      const html = fixture.nativeElement as HTMLElement;
      expect(html.querySelector('[data-testid="org-invoice-detail-actions"]')).toBeNull();
    });

    it('con permiso: «Nueva factura» en Facturas, «Nuevo documento soporte» en Documentos soporte, nada en Notas', () => {
      expect(
        configure('ORGANIZATION', {}, {}, WRITE).componentInstance.dropdownActions()[0].label,
      ).toBe('Nueva factura');
      TestBed.resetTestingModule();
      const support = configure('ORGANIZATION', {}, { documentKind: 'support' }, WRITE)
        .componentInstance;
      expect(support.dropdownActions()[0].label).toBe('Nuevo documento soporte');
      support.onActionClick('create');
      expect(support.createOpen()).toBeTrue();
      expect(support.createMode()).toBe('support');
      expect(navigate).not.toHaveBeenCalledWith(['../create'], jasmine.anything());
      TestBed.resetTestingModule();
      const notes = configure('ORGANIZATION', {}, { documentKind: 'notes' }, WRITE).componentInstance;
      expect(notes.dropdownActions().map((a) => a.action)).not.toContain('create');
    });

    it('factura aceptada: crea la nota crédito con el motivo sobre ese documento y recarga', () => {
      const fixture = configure('ORGANIZATION', {}, {}, WRITE);
      const cmp = fixture.componentInstance;
      service.createNote.and.returnValue(of({ success: true, data: {} } as any));
      cmp.selectInvoice(row as any);
      fixture.detectChanges();
      expect(cmp.detailActions().map((a) => a.id)).toEqual(['credit', 'debit']);

      cmp.noteReason.set('Devolución parcial');
      const before = service.getInvoices.calls.count();
      (
        (fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="org-invoice-action-credit"]',
        ) as HTMLButtonElement
      ).click();

      expect(service.createNote).toHaveBeenCalledWith(11, 'credit', {
        reason: 'Devolución parcial',
      });
      expect(service.getInvoices.calls.count()).toBeGreaterThan(before);
      expect(cmp.actionNotice()).toContain('Nota crédito creada');
    });

    it('QUI-1370: si la venta tiene reembolsos, pregunta antes de crear la nota crédito', () => {
      const fixture = configure('ORGANIZATION', {}, {}, WRITE);
      const cmp = fixture.componentInstance;
      service.createNote.and.returnValue(of({ success: true, data: {} } as any));
      service.getRefundOptions.and.returnValue(
        of({ success: true, data: [{ id: 31, created_at: null, amount: '238.00', items: [], included_in: null }] }),
      );
      cmp.selectInvoice(row as any);
      cmp.runDetailAction('credit');
      fixture.detectChanges();
      const confirm = () =>
        (fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="org-invoice-credit-confirm"]',
        ) as HTMLButtonElement;
      expect(service.getRefundOptions).toHaveBeenCalledWith(11);
      expect(service.createNote).not.toHaveBeenCalled();
      expect(confirm().disabled).toBeTrue();
      const question = (fixture.nativeElement as HTMLElement).querySelector(
        'vendix-note-refund-question',
      ) as HTMLElement & { fullInvoice?: boolean };
      expect(question.fullInvoice).toBeTrue();

      cmp.refundAnswers.set([{ refund_id: 31, is_included: true }]);
      fixture.detectChanges();
      confirm().click();
      expect(service.createNote).toHaveBeenCalledWith(11, 'credit', {
        refund_answers: [{ refund_id: 31, is_included: true }],
      });
      fixture.detectChanges();
      expect(confirm()).toBeNull();
    });

    it('QUI-1370: la nota débito no consulta los reembolsos', () => {
      const cmp = configure('ORGANIZATION', {}, {}, WRITE).componentInstance;
      service.createNote.and.returnValue(of({ success: true, data: {} } as any));
      cmp.selectInvoice(row as any);
      cmp.runDetailAction('debit');
      expect(service.getRefundOptions).not.toHaveBeenCalled();
      expect(service.createNote).toHaveBeenCalledWith(11, 'debit', {});
    });

    it('enviada: ofrece Aceptar y Rechazar; el rechazo del plan se muestra y no cambia nada', () => {
      const fixture = configure('ORGANIZATION', {}, {}, WRITE);
      const cmp = fixture.componentInstance;
      service.getInvoice.and.returnValue(of({ success: true, data: { ...detail, status: 'sent' } } as any));
      service.respondInvoice.and.returnValue(
        throwError(() => ({ status: 403 })),
      );
      cmp.selectInvoice({ ...row, status: 'sent' } as any);
      fixture.detectChanges();
      expect(cmp.detailActions().map((a) => a.id)).toEqual(['accept', 'reject', 'credit', 'debit']);

      cmp.runDetailAction('reject');
      fixture.detectChanges();
      expect(service.respondInvoice).toHaveBeenCalledWith(11, 'reject');
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('[data-testid="org-invoice-action-error"]')
          ?.textContent,
      ).toContain('error');
      expect(cmp.actionBusy()).toBeNull();
    });

    it('borrador: «Enviar a la DIAN» llama al envío de ese documento', () => {
      const fixture = configure('ORGANIZATION', {}, {}, WRITE);
      const cmp = fixture.componentInstance;
      service.getInvoice.and.returnValue(of({ success: true, data: { ...detail, status: 'draft' } } as any));
      service.sendInvoice.and.returnValue(of({ success: true, data: {} } as any));
      cmp.selectInvoice({ ...row, status: 'draft' } as any);
      fixture.detectChanges();
      expect(cmp.detailActions().map((a) => a.id)).toEqual(['send']);
      cmp.runDetailAction('send');
      expect(service.sendInvoice).toHaveBeenCalledWith(11);
    });
  });
});
