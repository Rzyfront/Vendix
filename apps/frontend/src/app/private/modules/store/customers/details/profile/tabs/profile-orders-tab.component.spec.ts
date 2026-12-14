import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError, Subject } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { OrdersService } from '../../../../orders/services/orders.service';
import { ProfileOrdersTabComponent } from './profile-orders-tab.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';

describe('ProfileOrdersTabComponent', () => {
  let fixture: ComponentFixture<ProfileOrdersTabComponent>;
  let getOrdersByCustomer: jasmine.Spy;

  async function create(response: unknown) {
    getOrdersByCustomer = jasmine
      .createSpy('getOrdersByCustomer')
      .and.returnValue(response);
    TestBed.configureTestingModule({
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => Promise.resolve(null), format: (v: number) => String(v) },
        },
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: OrdersService, useValue: { getOrdersByCustomer } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    fixture = TestBed.createComponent(ProfileOrdersTabComponent);
    fixture.componentRef.setInput('customerId', 7);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('sends the customer filter and renders the order rows', async () => {
    await create(
      of({
        data: [
          { id: 1, order_number: 'ORD-1', state: 'finished', channel: 'pos', grand_total: 5000, created_at: '2026-01-02T15:00:00Z' },
        ],
        pagination: { total: 1, page: 1, limit: 10, totalPages: 1 },
      }),
    );
    expect(getOrdersByCustomer).toHaveBeenCalledWith(7, { page: 1, limit: 10 });
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('ORD-1');
    expect(text).toContain('Finalizada');
    expect(text).toContain('POS');
  });

  it('shows the empty state', async () => {
    await create(of({ data: [], pagination: { total: 0, page: 1, limit: 10, totalPages: 0 } }));
    expect(fixture.nativeElement.textContent).toContain('aún no tiene pedidos');
  });

  it('shows the error state', async () => {
    await create(throwError(() => new Error('boom')));
    expect(fixture.nativeElement.textContent).toContain('No se pudieron cargar los pedidos.');
  });

  it('ignores a stale page response that arrives after a newer one (H15)', async () => {
    await create(of({ data: [], pagination: { total: 0, page: 1, limit: 10, totalPages: 0 } }));
    const component = fixture.componentInstance;
    const older = new Subject<unknown>();
    const newer = new Subject<unknown>();
    getOrdersByCustomer.and.returnValues(older, newer);
    component.onPageChange(2);
    component.onPageChange(3);
    newer.next({ data: [{ id: 2, order_number: "ORD-2" }], pagination: { total: 2, page: 3, limit: 10, totalPages: 3 } });
    older.next({ data: [{ id: 1, order_number: "ORD-1" }], pagination: { total: 1, page: 2, limit: 10, totalPages: 3 } });
    expect(component.orders().map((row: { id: number }) => row.id)).toEqual([2]);
    expect(component.total()).toBe(2);
  });
});
