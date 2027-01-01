import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';

import { JournalEntriesComponent } from './journal-entries.component';
import { AccountingService } from '../../services/accounting.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { JournalEntry } from '../../interfaces/accounting.interface';
import {
  selectAdvancedFilters,
  selectEntries,
  selectEntriesLoading,
  selectEntriesMeta,
  selectPage,
} from '../../state/selectors/accounting.selectors';
import { EMPTY_ADVANCED_FILTERS } from './journal-entry-advanced-filters/journal-entry-advanced-filters.model';
import * as AccountingActions from '../../state/actions/accounting.actions';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * FV6 fix2 (P2-4): la lista de Asientos muestra columna «Centro de costo»
 * (igual que Libro auxiliar y Excel) y filtra por código de centro sin mostrar ids.
 */
describe('JournalEntriesComponent · columna y filtro Centro de costo (FV6 P2-4)', () => {
  function setup(query: Record<string, string> = {}) {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: { userPermissions: () => [] } },
        provideMockStore({
          selectors: [
            { selector: selectEntries, value: [] },
            { selector: selectEntriesLoading, value: false },
            { selector: selectEntriesMeta, value: null },
            { selector: selectPage, value: 1 },
            { selector: selectAdvancedFilters, value: { ...EMPTY_ADVANCED_FILTERS } },
          ],
        }),
        {
          provide: AccountingService,
          useValue: {
            getJournalEntry: (id: number) => of({ data: { id, entry_number: `AC-${id}` } }),
            getEntrySourceSummary: () => of({ data: { total: 0, without_source: 0, manual: 0 } }),
            getSourceDocumentTypes: () => of({ data: [{ value: 'invoice', label: 'Factura' }] }),
          },
        },
        { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap(query)) } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (v: number) => `$${v}` },
        },
      ],
    });
    TestBed.overrideComponent(JournalEntriesComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(JournalEntriesComponent);
    const httpMock = TestBed.inject(HttpTestingController);
    const store = TestBed.inject(Store);
    return { component: fixture.componentInstance, httpMock, store };
  }

  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('`?entryId=` abre ese asiento, como lo enlaza el deshacer de una importación; sin él, solo la lista (u5-22)', () => {
    const linked = setup({ entryId: '55' });
    linked.httpMock.expectOne((r) => r.url.endsWith('/store/payroll/cost-centers')).flush({ data: [] });
    expect(linked.component.selected_entry()?.id).toBe(55);
    expect(linked.component.is_detail_modal_open()).toBeTrue();
    TestBed.resetTestingModule();
    const plain = setup();
    plain.httpMock.expectOne((r) => r.url.endsWith('/store/payroll/cost-centers')).flush({ data: [] });
    expect(plain.component.is_detail_modal_open()).toBeFalse();
  });

  it('expone la columna «Centro de costo» en tabla y tarjeta móvil, deduplicando por código sin ids', () => {
    const { component, httpMock } = setup();
    httpMock.expectOne((r) => r.url.endsWith('/store/payroll/cost-centers')).flush({ data: [] });

    const column = component.columns().find((c) => c.key === 'cost_center');
    expect(column).toBeTruthy();
    expect(column?.label).toBe('Centro de costo');

    const mobileDetail = component.card_config.detailKeys?.find((d) => d.label === 'Centro de costo');
    expect(mobileDetail?.icon).toBe('layers');

    const entry = {
      id: 10,
      entry_number: 'AE-2026-000010',
      lines: [
        { id: 1, account_id: 1, debit_amount: 100, credit_amount: 0, cost_center: { code: 'ADM', name: 'Administrativo' } },
        { id: 2, account_id: 2, debit_amount: 50, credit_amount: 0, cost_center: { code: 'ADM', name: 'Administrativo' } },
        { id: 3, account_id: 3, debit_amount: 0, credit_amount: 150, cost_center: { code: 'VEN', name: 'Ventas' } },
      ],
    } as JournalEntry;
    expect(column?.transform?.(undefined, entry)).toBe('Administrativo, Ventas');
    expect(column?.transform?.(undefined, { id: 11, lines: [] } as unknown as JournalEntry)).toBe('—');
  });

  it('carga opciones de «Centro de costo» y al filtrar despacha setAdvancedFilters con el código', () => {
    const { component, httpMock, store } = setup();
    const req = httpMock.expectOne((r) => r.url.endsWith('/store/payroll/cost-centers'));
    expect(req.request.params.get('include_inactive')).toBe('true');
    req.flush({
      data: [
        { code: 'ADM', name: 'Administrativo', is_active: true },
        { code: 'BOD', name: 'Bodega', is_active: false },
      ],
    });

    const filter = component.filter_configs().find((f) => f.key === 'cost_center');
    expect(filter?.label).toBe('Centro de costo');
    expect(filter?.options).toEqual([
      { value: '', label: 'Todos los centros de costo' },
      { value: 'ADM', label: 'Administrativo' },
      { value: 'BOD', label: 'Bodega (inactivo)' },
    ]);

    const dispatchSpy = spyOn(store, 'dispatch');
    component.onFilterChange({ cost_center: 'adm' });
    expect(dispatchSpy).toHaveBeenCalledWith(
      AccountingActions.setAdvancedFilters({
        filters: { ...EMPTY_ADVANCED_FILTERS, cost_center: 'ADM' },
      }),
    );
  });
});
