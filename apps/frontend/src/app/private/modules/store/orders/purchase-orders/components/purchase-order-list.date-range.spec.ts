import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of } from 'rxjs';

import { DialogService, ToastService } from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { PurchaseOrdersService, SuppliersService } from '../../../inventory/services';
import { PurchaseOrderPrintService } from '../services/purchase-order-print.service';
import { PurchaseOrderListComponent } from './purchase-order-list.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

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
        { provide: AuthFacade, useValue: { userPermissions: () => [] } },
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

    for (const only of [{ start_date: range.start_date }, { end_date: range.end_date }]) {
      component.onFilterChange({ start_date: null, end_date: null, ...only });
      const { start_date, end_date } = getPurchaseOrders.calls.mostRecent().args[0];
      expect({ start_date, end_date }).toEqual({
        start_date: undefined,
        end_date: undefined,
        ...only,
      });
      expect(component.hasFilters).toBeTrue();
    }

    component.clearFilters();
    const cleared = getPurchaseOrders.calls.mostRecent().args[0];
    expect(cleared.start_date).toBeUndefined();
    expect(cleared.end_date).toBeUndefined();
    expect(component.hasFilters).toBeFalse();
  });

  it('al volver de una orden conserva búsqueda, estado, fechas y página (QUI-1331)', async () => {
    const getPurchaseOrders = jasmine
      .createSpy()
      .and.returnValue(of({ data: [], meta: { total: 0 } }));
    TestBed.overrideComponent(PurchaseOrderListComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      imports: [PurchaseOrderListComponent],
      providers: [
        provideRouter([{ path: '**', children: [] }]),
        { provide: PurchaseOrdersService, useValue: { getPurchaseOrders } },
        { provide: SuppliersService, useValue: { getSuppliers: () => of({ data: [] }) } },
        { provide: DialogService, useValue: {} },
        { provide: PurchaseOrderPrintService, useValue: {} },
        { provide: AuthFacade, useValue: { userPermissions: () => [] } },
        { provide: CurrencyFormatService, useValue: { format: String } },
        { provide: ToastService, useValue: { error: jasmine.createSpy() } },
      ],
    });
    const router = TestBed.inject(Router);
    const query =
      'search=acme&status=draft&start_date=2026-12-01T08:00&end_date=2026-12-05T17:30&page=2';
    await router.navigateByUrl(`/admin/orders/purchase-orders?${query}`);
    const fixture = TestBed.createComponent(PurchaseOrderListComponent);

    expect(getPurchaseOrders).toHaveBeenCalledTimes(1);
    expect(getPurchaseOrders.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({
        search: 'acme',
        status: 'draft',
        start_date: '2026-12-01T08:00',
        end_date: '2026-12-05T17:30',
        page: 2,
      }),
    );
    expect(fixture.componentInstance.filterValues['status']).toBe('draft');

    fixture.componentInstance.clearFilters();
    await fixture.whenStable();
    expect(router.url).toBe('/admin/orders/purchase-orders');
  });
});
