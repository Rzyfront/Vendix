import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { Actions } from '@ngrx/effects';
import { Action, Store } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { of, Subject, throwError } from 'rxjs';

import { JournalEntryDetailComponent } from './journal-entry-detail/journal-entry-detail.component';
import { EntrySourceLinkComponent } from './entry-source-link/entry-source-link.component';
import { AccountingEntriesPanelComponent } from './accounting-entries-panel/accounting-entries-panel.component';
import { JournalEntryCreateComponent } from './journal-entry-create/journal-entry-create.component';
import { AccountingService } from '../../services/accounting.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { EntrySource, JournalEntry } from '../../interfaces/accounting.interface';
import { createEntrySuccess } from '../../state/actions/accounting.actions';
import { selectOpenFiscalPeriods } from '../../state/selectors/accounting.selectors';
import { carteraOriginLabel } from '../shared/cartera-origin.label';

/**
 * FT1 · RT1.2-RT1.5: el asiento muestra su documento origen con enlace,
 * el documento muestra sus asientos y el asiento manual solo acepta un
 * documento de la lista. Ningún id interno en pantalla (DT-68).
 */
const source = (over: Partial<EntrySource>): EntrySource => ({
  status: 'linked',
  display: 'Factura FE-1045',
  label: 'Factura',
  operation: 'Factura',
  reference: 'FE-1045',
  document_type: 'invoice',
  document_id: 1045,
  third_party: { name: 'ACME S.A.S.', tax_id: '900123456' },
  route: { path: '/admin/invoicing/invoices', query_params: { invoiceId: '1045' } },
  reversal_of_entry_number: null,
  ...over,
});

const entry = (over: Partial<JournalEntry> = {}): JournalEntry =>
  ({
    id: 321,
    entry_number: 'AE-2026-000123',
    entry_type: 'auto_invoice',
    entry_type_label: 'Venta',
    status: 'posted',
    fiscal_period_id: 3,
    entry_date: '2026-03-10T00:00:00.000Z',
    total_debit: 119,
    total_credit: 119,
    created_at: '',
    updated_at: '',
    source: source({}),
    lines: [
      {
        id: 1,
        account_id: 9,
        account: { id: 9, code: '130505', name: 'Clientes' } as any,
        debit_amount: 119,
        credit_amount: 0,
        third_party_display: 'ACME S.A.S. · NIT 900123456-7',
        store_name: 'Tienda Norte',
      },
    ],
    ...over,
  }) as JournalEntry;

describe('Detalle del asiento · documento origen (FT1 RT1.2/RT1.4)', () => {
  function render(value: JournalEntry) {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideMockStore(),
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(false) } },
      ],
    });
    TestBed.overrideComponent(JournalEntryDetailComponent, {
      set: { imports: [DatePipe, DecimalPipe, EntrySourceLinkComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(JournalEntryDetailComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('entry', value);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('muestra «Factura FE-1045» con enlace, el tercero con NIT-DV y la tienda de la línea', () => {
    const el = render(entry());
    const block = el.querySelector('[data-testid="entry-source"]')!;
    const link = block.querySelector('a')!;
    expect(link.textContent?.trim()).toBe('Factura FE-1045');
    expect(link.getAttribute('href')).toBe('/admin/invoicing/invoices?invoiceId=1045');
    expect(el.textContent).toContain('ACME S.A.S. · NIT 900123456-7');
    expect(el.textContent).toContain('Tienda Norte');
    expect(el.textContent).toContain('Venta');
    expect(el.textContent).not.toContain('auto_invoice');
  });

  it('«Manual», «Sin documento origen» y «Documento no disponible» sin enlace ni ids', () => {
    for (const [status, display] of [
      ['manual', 'Manual'],
      ['without_source', 'Sin documento origen'],
      ['unavailable', 'Documento no disponible'],
    ] as const) {
      TestBed.resetTestingModule();
      const el = render(entry({ source: source({ status, display, route: null, third_party: null }) }));
      const block = el.querySelector('[data-testid="entry-source"]')!;
      expect(block.textContent).toContain(display);
      expect(block.querySelector('a')).toBeNull();
      expect(block.textContent).not.toMatch(/1045|321/);
    }
  });
});

describe('Panel «Asientos contables» del documento (FT1 RT1.3)', () => {
  function render(response: unknown) {
    const getEntriesBySource = jasmine.createSpy('getEntriesBySource').and.returnValue(response);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AccountingService, useValue: { getEntriesBySource } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
      ],
    });
    const fixture = TestBed.createComponent(AccountingEntriesPanelComponent);
    fixture.componentRef.setInput('documentType', 'invoice');
    fixture.componentRef.setInput('documentId', 1045);
    fixture.detectChanges();
    return { el: fixture.nativeElement as HTMLElement, getEntriesBySource, fixture };
  }

  it('lista venta, costo de venta, pago y reversión con estado y totales', () => {
    const data = {
      document: { label: 'Factura', reference: 'FE-1045', display: 'Factura FE-1045' },
      entries: [
        entry({ id: 1, entry_number: 'AE-1', source: source({ operation: 'Factura' }) }),
        entry({ id: 2, entry_number: 'AE-2', total_debit: 50, source: source({ operation: 'Costo de venta' }) }),
        entry({ id: 3, entry_number: 'AE-3', source: source({ operation: 'Pago' }) }),
        entry({ id: 4, entry_number: 'AE-4', status_label: 'Contabilizado', source: source({ operation: 'Factura', reversal_of_entry_number: 'AE-1' }) }),
      ],
      totals: { count: 4, total_debit: 407, total_credit: 407 },
    };
    const { el, getEntriesBySource } = render(of({ success: true, data }));
    expect(getEntriesBySource).toHaveBeenCalledWith('invoice', 1045);
    const rows = el.querySelectorAll('[data-testid="accounting-entry-row"]');
    expect(rows.length).toBe(4);
    expect(rows[1].textContent).toContain('Costo de venta');
    expect(rows[2].textContent).toContain('Pago');
    expect(rows[3].textContent).toContain('Reversión de AE-1');
    expect(el.textContent).toContain('4 asientos');
    expect(el.textContent).toContain('Débito $407');
    expect(el.textContent).not.toContain('1045');
  });

  it('sin permiso de contabilidad el panel no aparece', () => {
    const { el } = render(throwError(() => new HttpErrorResponse({ status: 403 })));
    expect(el.textContent?.trim()).toBe('');
  });

  it('documento sin asientos lo dice en español', () => {
    const { el } = render(of({ success: true, data: { document: { label: 'Gasto', reference: null, display: 'Gasto' }, entries: [], totals: { count: 0, total_debit: 0, total_credit: 0 } } }));
    expect(el.textContent).toContain('Este documento aún no tiene asientos contables.');
  });
});

describe('Asiento manual · origen de la lista (FT1 RT1.5)', () => {
  function build() {
    const actions = new Subject<Action>();
    const searchSourceDocuments = jasmine.createSpy('searchSourceDocuments').and.returnValue(
      of({
        success: true,
        data: [
          {
            document_type: 'invoice',
            document_id: 1045,
            label: 'Factura',
            reference: 'FE-1045',
            display: 'Factura FE-1045',
            third_party_name: 'ACME S.A.S.',
            third_party_tax_id: '900123456',
            document_date: '2026-03-01T00:00:00.000Z',
          },
        ],
      }),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({ selectors: [{ selector: selectOpenFiscalPeriods, value: [] }] }),
        { provide: Actions, useValue: new Actions(actions) },
        {
          provide: AccountingService,
          useValue: {
            searchSourceDocuments,
            getSourceDocumentTypes: () => of({ success: true, data: [{ value: 'invoice', label: 'Factura' }] }),
          },
        },
      ],
    });
    TestBed.overrideComponent(JournalEntryCreateComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(JournalEntryCreateComponent);
    return { component: fixture.componentInstance, searchSourceDocuments, actions };
  }

  it('busca documentos existentes por número, tercero o fecha y solo acepta uno de la lista', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 2, 10));
    try {
      const { component, searchSourceDocuments } = build();
      expect(component.source_type_options()).toEqual([{ value: 'invoice', label: 'Factura' }]);
      component.onSourceTypeChange('invoice');
      component.onSourceSearch('ACME');
      jasmine.clock().tick(300);
      expect(searchSourceDocuments).toHaveBeenCalledWith({ document_type: 'invoice', search: 'ACME' });
      expect(component.source_document_options()).toEqual([
        { value: 1045, label: 'Factura FE-1045', description: 'ACME S.A.S. · 2026-03-01' },
      ]);
      component.onSourceDocumentChange('texto libre');
      expect(component.source_document_id()).toBeNull();
      component.onSourceDocumentChange(9999);
      expect(component.source_document_id()).toBeNull();
      component.onSourceDocumentChange(1045);
      expect(component.source_document_id()).toBe(1045);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('sin documento elegido el asiento va sin origen (nota de contabilidad con concepto)', () => {
    const { component } = build();
    const store = TestBed.inject(Store);
    const dispatch = spyOn(store, 'dispatch');
    component.form.patchValue({ fiscal_period_id: 3, entry_date: '2026-03-10', description: 'Ajuste de caja' });
    component.lines.at(0).patchValue({ account_id: 1, debit_amount: 100 });
    component.lines.at(1).patchValue({ account_id: 2, credit_amount: 100 });
    component.onSubmit();
    const dto = (dispatch.calls.mostRecent().args[0] as any).entry;
    expect(dto.description).toBe('Ajuste de caja');
    expect(dto.source_document_type).toBeUndefined();
    expect(dto.source_document_id).toBeUndefined();
  });

  it('QUI-1112: sin documento y sin concepto no se envía (concepto obligatorio)', () => {
    const { component } = build();
    const store = TestBed.inject(Store);
    const dispatch = spyOn(store, 'dispatch');
    component.form.patchValue({ fiscal_period_id: 3, entry_date: '2026-03-10', description: '   ' });
    component.lines.at(0).patchValue({ account_id: 1, debit_amount: 100 });
    component.lines.at(1).patchValue({ account_id: 2, credit_amount: 100 });
    expect(component.form.controls.description.invalid).toBeTrue();
    component.onSubmit();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('QUI-1112: con documento de la lista el concepto es opcional', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 2, 10));
    try {
      const { component } = build();
      component.onSourceTypeChange('invoice');
      component.onSourceSearch('ACME');
      jasmine.clock().tick(300);
      component.onSourceDocumentChange(1045);
      expect(component.form.controls.description.valid).toBeTrue();
      component.onSourceTypeChange(null);
      expect(component.form.controls.description.invalid).toBeTrue();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('QUI-1112: tras crear un asiento con documento y reabrir, el concepto vuelve a ser obligatorio', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 2, 10));
    try {
      const { component, actions } = build();
      const store = TestBed.inject(Store);
      const dispatch = spyOn(store, 'dispatch');
      component.onSourceTypeChange('invoice');
      component.onSourceSearch('ACME');
      jasmine.clock().tick(300);
      component.onSourceDocumentChange(1045);
      component.form.patchValue({ fiscal_period_id: 3, entry_date: '2026-03-10', description: '' });
      component.lines.at(0).patchValue({ account_id: 1, debit_amount: 100 });
      component.lines.at(1).patchValue({ account_id: 2, credit_amount: 100 });
      component.onSubmit();
      expect(dispatch).toHaveBeenCalledTimes(1);
      // The window clears only when the server confirms.
      expect(component.source_document_id()).toBe(1045);
      actions.next(createEntrySuccess({ entry: entry() }));

      // Reopened form, no source document: «Crear» must stay disabled.
      expect(component.source_document_id()).toBeNull();
      expect(component.form.controls.description.invalid).toBeTrue();
      component.form.patchValue({ fiscal_period_id: 3 });
      component.lines.at(0).patchValue({ account_id: 1, debit_amount: 100 });
      component.lines.at(1).patchValue({ account_id: 2, credit_amount: 100 });
      expect(component.form.invalid).toBeTrue();
      component.onSubmit();
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      jasmine.clock().uninstall();
    }
  });
});

describe('Cartera · origen en lenguaje de negocio (QUI-1112)', () => {
  it('muestra el tipo en español y el número, nunca el tipo técnico ni el id', () => {
    expect(carteraOriginLabel({ source_type: 'credit_sale', document_number: 'ORD-77' })).toBe('Venta a crédito ORD-77');
    expect(carteraOriginLabel({ source_type: 'purchase_order', document_number: ' OC-12 ' })).toBe('Orden de compra OC-12');
    expect(carteraOriginLabel({ source_type: 'expense', document_number: null })).toBe('Gasto');
    expect(carteraOriginLabel({ source_type: 'tipo_raro', document_number: '' })).toBe('Documento');
    expect(carteraOriginLabel({})).toBe('Documento');
  });
});
