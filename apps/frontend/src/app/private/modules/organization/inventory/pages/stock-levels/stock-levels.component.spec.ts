import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import { OrgStockLevelsComponent } from './stock-levels.component';
import { OrgInventoryService } from '../../services/org-inventory.service';

/**
 * QUI-1269. Como administrador de una organización, en Niveles de stock, quiero
 * consultar todas las tiendas y bodegas con totales de todo el inventario.
 */
describe('OrgStockLevelsComponent (QUI-1269)', () => {
  let list: jasmine.Spy;
  let summary: jasmine.Spy;
  let filterOptions: jasmine.Spy;

  const listResponse = (total: number, data: unknown[] = [{ id: 1 }]) => ({
    success: true,
    data,
    meta: { total },
  });

  function create(): OrgStockLevelsComponent {
    TestBed.configureTestingModule({
      imports: [OrgStockLevelsComponent],
      providers: [
        {
          provide: OrgInventoryService,
          useValue: {
            getStockLevels: list,
            getStockLevelsSummary: summary,
            getStockLevelFilterOptions: filterOptions,
          },
        },
      ],
    });
    TestBed.overrideComponent(OrgStockLevelsComponent, {
      set: { template: '', imports: [] },
    });
    return TestBed.createComponent(OrgStockLevelsComponent).componentInstance;
  }

  const options = (component: OrgStockLevelsComponent, key: string) =>
    component
      .filterConfigs()
      .find((f) => f.key === key)!
      .options!.map((o) => o.label);

  beforeEach(() => {
    filterOptions = jasmine.createSpy('filterOptions').and.returnValue(
      of({
        success: true,
        data: {
          stores: [
            { id: 2, name: 'Norte' },
            { id: 3, name: 'Sur' },
          ],
          locations: [
            { id: 20, name: 'Bodega', store_id: 2, store_name: 'Norte' },
            { id: 30, name: 'Bodega', store_id: 3, store_name: 'Sur' },
            { id: 40, name: 'Central', store_id: null, store_name: null },
          ],
        },
      }),
    );
    list = jasmine.createSpy('list').and.returnValue(of(listResponse(60)));
    summary = jasmine.createSpy('summary').and.returnValue(
      of({
        success: true,
        data: {
          total: 60,
          available_quantity: 900,
          reserved_quantity: 12,
          out_of_stock: 4,
        },
      }),
    );
  });

  it('si fallan las opciones de filtro, las vuelve a pedir en la siguiente recarga', () => {
    const loaded = filterOptions();
    filterOptions.calls.reset();
    filterOptions.and.returnValues(throwError(() => new Error('red')), loaded);
    const component = create();
    expect(options(component, 'store_id')).toEqual(['Todas las tiendas']);

    component.onSearch('camisa');
    expect(options(component, 'store_id')).toEqual([
      'Todas las tiendas',
      'Norte',
      'Sur',
    ]);
    component.onSearch('');
    expect(filterOptions).toHaveBeenCalledTimes(2);
  });

  it('muestra totales y opciones de toda la organización, no de la página', () => {
    const component = create();

    expect(component.items().length).toBe(1);
    expect(component.totalPages()).toBe(3);
    expect(component.stats()).toEqual({
      total: 60,
      available: 900,
      reserved: 12,
      outOfStock: 4,
    });
    expect(options(component, 'store_id')).toEqual([
      'Todas las tiendas',
      'Norte',
      'Sur',
    ]);
    expect(options(component, 'location_id')).toEqual([
      'Todas las ubicaciones',
      'Bodega · Norte',
      'Bodega · Sur',
      'Central',
    ]);
  });

  it('cambiar de página pide esa página y conserva los totales', () => {
    const component = create();
    component.changePage(3);

    expect(list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ page: 3, limit: 25 }),
    );
    expect(summary).toHaveBeenCalledTimes(1);
  });

  it('un filtro vuelve a la página 1 y recalcula lista y totales', () => {
    const component = create();
    component.changePage(2);
    component.onFilterChange({ store_id: '3', only_out_of_stock: 'true' });

    const filters = { store_id: 3, only_out_of_stock: true };
    expect(list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ ...filters, page: 1 }),
    );
    expect(summary.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining(filters),
    );
    expect(options(component, 'location_id')).toEqual([
      'Todas las ubicaciones',
      'Bodega · Sur',
    ]);
  });

  it('al cambiar de tienda suelta la ubicación de otra tienda', () => {
    const component = create();
    component.onFilterChange({ store_id: '2', location_id: '20' });
    expect(component.locationFilter()).toBe(20);

    component.onFilterChange({ store_id: '3', location_id: '20' });
    expect(component.locationFilter()).toBeNull();
    expect(component.filterValues()['location_id']).toBe('');
  });

  it('ordena en el servidor', () => {
    const component = create();
    component.onSort({ column: 'store_name', direction: 'desc' });
    expect(list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ sort_by: 'store_name', sort_order: 'desc' }),
    );

    component.onSort({ column: 'store_name', direction: null });
    expect(list.calls.mostRecent().args[0].sort_by).toBeUndefined();
  });

  it('una respuesta tardía del filtro anterior no pisa la actual', () => {
    const slow = new Subject<unknown>();
    const component = create();
    list.and.returnValue(slow);
    component.onSearch('camisa');
    list.and.returnValue(of(listResponse(1, [{ id: 9 }])));
    component.onSearch('pantalón');
    slow.next(listResponse(60, [{ id: 1 }]));

    expect(component.items().map((r) => r.id)).toEqual([9]);
    expect(component.total()).toBe(1);
  });

  it('si la página ya no existe muestra la última', () => {
    const component = create();
    list.and.callFake((q: { page: number }) =>
      of(listResponse(30, q.page > 2 ? [] : [{ id: 5 }])),
    );
    component.changePage(3);

    expect(component.page()).toBe(2);
    expect(component.items().length).toBe(1);
    expect(component.loading()).toBeFalse();
  });

  it('un error se muestra y la pantalla sigue viva para reintentar', () => {
    spyOn(console, 'error');
    list.and.returnValue(throwError(() => ({ status: 0 })));
    const component = create();
    expect(component.errorMessage()).toContain('Sin conexión');

    list.and.returnValue(of(listResponse(60)));
    component.changePage(1);
    expect(component.errorMessage()).toBeNull();
    expect(component.items().length).toBe(1);
  });
});
