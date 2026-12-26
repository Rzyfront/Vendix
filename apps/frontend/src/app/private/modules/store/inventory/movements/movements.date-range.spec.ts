import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../../shared/components/index';
import { InventoryService } from '../services';
import { MovementsComponent } from './movements.component';

describe('MovementsComponent — rango de fechas', () => {
  const range = { start_date: '2026-12-01T08:00', end_date: '2026-12-05T17:30' };
  let getMovements: jasmine.Spy;
  let getMovementStats: jasmine.Spy;
  let component: MovementsComponent;

  beforeEach(() => {
    getMovements = jasmine.createSpy().and.returnValue(of({ data: [], meta: { total: 0 } }));
    getMovementStats = jasmine.createSpy().and.returnValue(of({ data: null }));
    TestBed.overrideComponent(MovementsComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      imports: [MovementsComponent],
      providers: [
        { provide: InventoryService, useValue: { getMovements, getMovementStats } },
        { provide: ToastService, useValue: { error: jasmine.createSpy() } },
      ],
    });
    component = TestBed.createComponent(MovementsComponent).componentInstance;
  });

  it('la lista y las tarjetas piden el mismo rango', () => {
    component.onFilterChange({ movement_type: 'sale', ...range });
    const expected = { page: 1, limit: 25, movement_type: 'sale', ...range };
    expect(getMovements).toHaveBeenCalledOnceWith(expected);
    expect(getMovementStats).toHaveBeenCalledOnceWith(expected);
  });

  it('un cambio que sólo trae el tipo conserva las fechas; limpiar las quita', () => {
    component.onFilterChange({ ...range });
    component.onFilterChange({ movement_type: 'sale' });
    expect(getMovements.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining(range));

    component.onClearFilters();
    expect(getMovements.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 25 });
  });

  it('sólo «Desde» o sólo «Hasta» viaja sin el otro extremo', () => {
    const { start_date, end_date } = range;
    component.onFilterChange({ start_date, end_date: null });
    expect(getMovements.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 25, start_date });
    component.onFilterChange({ start_date: null, end_date });
    expect(getMovements.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 25, end_date });
    expect(getMovementStats.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 25, end_date });
  });

  it('un rango vaciado desde el panel deja de filtrar', () => {
    component.onFilterChange({ ...range });
    component.onFilterChange({ start_date: '', end_date: '' });
    expect(getMovements.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 25 });
  });
});
