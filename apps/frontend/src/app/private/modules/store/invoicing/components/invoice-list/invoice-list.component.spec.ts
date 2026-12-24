import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MockStore, provideMockStore } from '@ngrx/store/testing';

import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import * as InvoicingActions from '../../state/actions/invoicing.actions';
import { initialInvoicingState } from '../../state/invoicing.state';
import { InvoiceListComponent } from './invoice-list.component';

describe('InvoiceListComponent — filtros', () => {
  let dispatch: jasmine.Spy;

  const create = (state = {}) => {
    TestBed.overrideComponent(InvoiceListComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      imports: [InvoiceListComponent],
      providers: [
        provideMockStore({ initialState: { invoicing: { ...initialInvoicingState, ...state } } }),
        { provide: CurrencyFormatService, useValue: { format: String } },
        { provide: StoreSettingsFacade, useValue: { settings: signal({}) } },
      ],
    });
    dispatch = spyOn(TestBed.inject(MockStore), 'dispatch');
    return TestBed.createComponent(InvoiceListComponent).componentInstance;
  };

  it('al volver muestra la búsqueda y los filtros que siguen aplicados', () => {
    const component = create({
      search: 'FE-10',
      statusFilter: 'accepted',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-05',
    });
    expect(component.searchTerm()).toBe('FE-10');
    expect(component.filterValues()).toEqual(
      jasmine.objectContaining({
        status: 'accepted',
        date_from: '2026-12-01',
        date_to: '2026-12-05',
      }),
    );
    expect(component.hasFilters).toBeTrue();
  });

  it('manda el rango de emisión, y sólo cuando cambia', () => {
    const component = create();
    component.onFilterChange({ status: 'draft' });
    expect(dispatch).not.toHaveBeenCalledWith(
      jasmine.objectContaining({ type: InvoicingActions.setDateRange.type }),
    );
    component.onFilterChange({ date_from: '2026-12-01', date_to: '2026-12-05' });
    expect(dispatch).toHaveBeenCalledWith(
      InvoicingActions.setDateRange({ dateFrom: '2026-12-01', dateTo: '2026-12-05' }),
    );
  });
});
