import { ComponentFixture, TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { of, throwError } from 'rxjs';
import { StoreOrdersService } from '../../../orders/services/store-orders.service';
import { TemplateOrderSelectComponent } from './template-order-select.component';

describe('TemplateOrderSelectComponent (QUI-1199 r1 H8)', () => {
  let fixture: ComponentFixture<TemplateOrderSelectComponent>;
  let getOrders: jasmine.Spy;

  function setup(response: unknown) {
    getOrders = jasmine.createSpy('getOrders').and.returnValue(response);
    TestBed.configureTestingModule({
      imports: [TemplateOrderSelectComponent],
      providers: [
        { provide: StoreOrdersService, useValue: { getOrders } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    fixture = TestBed.createComponent(TemplateOrderSelectComponent);
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const input = () => root().querySelector('[data-testid="template-order-search"]') as HTMLInputElement;

  /** Types and waits out the 300 ms debounce of the search (the app is zoneless: real timers). */
  async function type(term: string): Promise<void> {
    input().value = term;
    input().dispatchEvent(new Event('input'));
    await new Promise((resolve) => setTimeout(resolve, 350));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const ORDERS = {
    data: [
      { id: 905, order_number: 'ORD-905', created_at: '2026-12-01T15:00:00.000Z', users: { first_name: 'Ana', last_name: 'Ruiz' } },
      { id: 906, order_number: 'ORD-906', created_at: null, customer_alias: 'Mostrador' },
    ],
    pagination: {},
  };

  it('searches the store orders by the typed term and picks one', async () => {
    setup(of(ORDERS));
    input().dispatchEvent(new Event('focus'));
    await type('905');

    expect(getOrders).toHaveBeenCalledWith({ page: 1, limit: 10, search: '905' });
    const option = root().querySelector('[data-testid="template-order-option-905"]') as HTMLElement;
    expect(option.textContent).toContain('Orden ORD-905 · Ana Ruiz');
    expect(root().querySelector('[data-testid="template-order-option-906"]')!.textContent).toContain('Mostrador');

    option.dispatchEvent(new Event('mousedown'));
    fixture.detectChanges();
    expect(fixture.componentInstance.selected()).toEqual({ id: 905, label: 'Orden ORD-905 · Ana Ruiz' });
    expect(root().querySelector('[data-testid="template-order-selected"]')!.textContent).toContain('ORD-905');

    (root().querySelector('[data-testid="template-order-clear"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.componentInstance.selected()).toBeNull();
    expect(input()).not.toBeNull();
  });

  it('says so when nothing matches and when the search fails', async () => {
    setup(of({ data: [], pagination: {} }));
    input().dispatchEvent(new Event('focus'));
    await type('zzz');
    expect(root().textContent).toContain('No se encontraron órdenes');

    getOrders.and.returnValue(throwError(() => new Error('boom')));
    await type('abc');
    expect(root().querySelector('[role="alert"]')!.textContent).toContain('No pudimos buscar las órdenes');
  });
});
