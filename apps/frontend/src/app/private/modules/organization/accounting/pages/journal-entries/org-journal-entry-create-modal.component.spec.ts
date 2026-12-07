import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { of } from 'rxjs';

import { OrgJournalEntryCreateModalComponent } from './org-journal-entry-create-modal.component';
import { OrgAccountingService } from '../../services/org-accounting.service';
import { OrganizationStoresService } from '../../../stores/services/organization-stores.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { carteraOriginLabel } from '../../../../store/accounting/components/shared/cartera-origin.label';

/**
 * QUI-1112 (FQ7) — «Nuevo asiento» de la organización: el origen se elige de
 * documentos existentes (nunca texto libre) y, sin documento, el asiento es una
 * «Nota de contabilidad» con concepto obligatorio.
 */
describe('OrgJournalEntryCreateModalComponent — origen y nota de contabilidad (QUI-1112)', () => {
  let createJournalEntry: jasmine.Spy;

  function setup() {
    createJournalEntry = jasmine
      .createSpy('createJournalEntry')
      .and.returnValue(of({ data: { id: 1 } }));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: OrgAccountingService,
          useValue: {
            createJournalEntry,
            getSourceDocumentTypes: () =>
              of({ data: [{ value: 'invoice', label: 'Factura' }] }),
            searchSourceDocuments: () => of({ data: [] }),
            getFiscalPeriods: () => of({ data: [] }),
            getChartOfAccounts: () => of({ data: [] }),
          },
        },
        { provide: OrganizationStoresService, useValue: { getStores: () => of({ data: [] }) } },
        { provide: AuthFacade, useValue: { fiscalScope: () => 'ORGANIZATION' } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: unknown) => String(v) },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrgJournalEntryCreateModalComponent);
    fixture.detectChanges();
    const c = fixture.componentInstance;
    // A balanced draft for the organization; only the origin/concept varies.
    c.establishment.set('none');
    c.periodId.set(3);
    c.lines.set([
      { account_id: 1, debit: 100, credit: 0 },
      { account_id: 2, debit: 0, credit: 100 },
    ]);
    return c;
  }

  const selectEvent = (value: string) => ({ target: { value } }) as unknown as Event;

  it('sin documento y sin concepto no deja crear; con concepto sí', () => {
    const c = setup();
    expect(c.canSubmit()).toBeFalse();
    c.description.set('   ');
    expect(c.canSubmit()).toBeFalse();
    c.description.set('Ajuste de caja de enero');
    expect(c.canSubmit()).toBeTrue();
  });

  it('con documento de la lista el concepto es opcional y se envía el origen', () => {
    const c = setup();
    c.onSourceType('invoice');
    c.sourceDocuments.set([
      {
        document_type: 'invoice',
        document_id: 1045,
        label: 'Factura',
        reference: 'FE-1045',
        display: 'Factura FE-1045',
        third_party_name: 'ACME',
        third_party_tax_id: null,
        document_date: null,
      },
    ]);
    c.onSourceDocument(selectEvent('1045'));
    expect(c.canSubmit()).toBeTrue();

    c.submit();
    expect(createJournalEntry).toHaveBeenCalledWith(
      jasmine.objectContaining({
        source_document_type: 'invoice',
        source_document_id: 1045,
        store_id: null,
      }),
    );
  });

  it('un id que no está en la lista no se acepta como origen (nunca texto libre)', () => {
    const c = setup();
    c.onSourceType('invoice');
    c.onSourceDocument(selectEvent('999'));
    expect(c.sourceDocumentId()).toBeNull();
    expect(c.canSubmit()).toBeFalse();
  });

  it('sin documento el envío no lleva origen', () => {
    const c = setup();
    c.description.set('Saldo inicial');
    c.submit();
    const dto = createJournalEntry.calls.mostRecent().args[0];
    expect(dto.description).toBe('Saldo inicial');
    expect(dto.source_document_type).toBeUndefined();
    expect(dto.source_document_id).toBeUndefined();
  });
});

describe('carteraOriginLabel (QUI-1112)', () => {
  it('muestra tipo en español y número, nunca el id interno', () => {
    expect(carteraOriginLabel({ source_type: 'credit_sale', document_number: 'ORD-77' })).toBe(
      'Venta a crédito ORD-77',
    );
    expect(carteraOriginLabel({ source_type: 'purchase_order', document_number: null })).toBe(
      'Orden de compra',
    );
    expect(carteraOriginLabel({ source_type: 'algo_tecnico', document_number: '' })).toBe(
      'Documento',
    );
  });
});
