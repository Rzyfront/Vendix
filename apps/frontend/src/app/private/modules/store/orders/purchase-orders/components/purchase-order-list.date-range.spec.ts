import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { DialogService, ToastService } from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { PurchaseOrdersService, SuppliersService } from '../../../inventory/services';
import { PurchaseOrderPrintService } from '../services/purchase-order-print.service';
import { PurchaseOrderListComponent } from './purchase-order-list.component';

describe('PurchaseOrderListComponent — rango de fechas', () => {
  it('el rango va al servidor junto con los demás filtros y se limpia', () => {
    const getPurchaseOrders = jasmine
      .createSpy()
      .and.returnValue(of({ data: [], meta: { total: 0 } }));
    TestBed.overrideComponent(PurchaseOrderListComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      imports: [PurchaseOrderListComponent],
      providers: [
        provideRouter([]),
        { provide: PurchaseOrdersService, useValue: { getPurchaseOrders } },
        { provide: SuppliersService, useValue: { getSuppliers: () => of({ data: [] }) } },
        { provide: DialogService, useValue: {} },
        { provide: PurchaseOrderPrintService, useValue: {} },
        { provide: CurrencyFormatService, useValue: { format: String } },
        { provide: ToastService, useValue: { error: jasmine.createSpy() } },
      ],
    });
    const component = TestBed.createComponent(PurchaseOrderListComponent).componentInstance;
    const range = { start_date: '2026-12-01T08:00', end_date: '2026-12-05T17:30' };

    component.onFilterChange({ status: 'draft', ...range });
    expect(getPurchaseOrders.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ status: 'draft', ...range }),
    );
    expect(component.hasFilters).toBeTrue();

    component.clearFilters();
    const cleared = getPurchaseOrders.calls.mostRecent().args[0];
    expect(cleared.start_date).toBeUndefined();
    expect(cleared.end_date).toBeUndefined();
    expect(component.hasFilters).toBeFalse();
  });
});
