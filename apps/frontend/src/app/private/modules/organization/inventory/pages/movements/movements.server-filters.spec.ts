import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { OrganizationStoresService } from '../../../stores/services/organization-stores.service';
import { OrgInventoryService } from '../../services/org-inventory.service';
import { OrgMovementsComponent } from './movements.component';

/** QUI-1331 — filtrar por hora mira todos los movimientos, no los 25 ya cargados. */
describe('Movimientos de la organización — filtra el servidor', () => {
  let getMovements: jasmine.Spy;
  let component: OrgMovementsComponent;
  const lastQuery = () => getMovements.calls.mostRecent().args[0];

  beforeEach(() => {
    getMovements = jasmine.createSpy('getMovements').and.returnValue(
      of({
        data: [{ id: 1 }],
        meta: { total: 60, by_type: { sale: 30, stock_in: 20, damage: 4, adjustment: 6 } },
      }),
    );
    TestBed.overrideComponent(OrgMovementsComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: OrgInventoryService, useValue: { getMovements } },
        { provide: OrganizationStoresService, useValue: { getStores: () => of({ data: [] }) } },
        { provide: ApiErrorService, useValue: { humanize: () => '' } },
      ],
    });
    component = TestBed.createComponent(OrgMovementsComponent).componentInstance;
  });

  it('el rango con hora, los tipos, la tienda y la búsqueda viajan al servidor', () => {
    component.onSearchChange(' café ');
    component.onFilterChange({
      movement_type: ['sale', 'return'],
      store_id: '7',
      date_from: '2026-12-01T08:00',
      date_to: '2026-12-05T17:30',
    });
    expect(lastQuery()).toEqual({
      page: 1,
      limit: 25,
      search: 'café',
      movement_type: 'sale,return',
      store_id: '7',
      start_date: '2026-12-01T08:00',
      end_date: '2026-12-05T17:30',
    });
  });

  it('pagina en el servidor; un filtro nuevo vuelve a la primera página', () => {
    expect(component.totalPages()).toBe(3);
    component.onPageChange(3);
    expect(lastQuery().page).toBe(3);
    component.onFilterChange({ movement_type: ['sale'] });
    expect(lastQuery().page).toBe(1);
    component.clearFilters();
    expect(lastQuery().movement_type).toBeUndefined();
  });

  it('las tarjetas cuentan todo lo filtrado, no la página visible', () => {
    expect(component.stats()).toEqual({ total: 60, inbound: 20, outbound: 30, losses: 4 });
  });
});
