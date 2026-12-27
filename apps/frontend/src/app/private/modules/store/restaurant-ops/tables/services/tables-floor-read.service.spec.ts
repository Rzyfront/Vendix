import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from '../../../../../../../environments/environment';
import { TablesService } from './tables.service';

/** QUI-1396 — una mesa que cambia no obliga a releer todo el plano. */
describe('TablesService · lectura del plano', () => {
  let service: TablesService;
  let http: HttpTestingController;
  const url = `${environment.apiUrl}/store/tables/floor-map`;
  const row = (id: number, status = 'available') => ({ id, status });
  const full = () => http.expectOne((r) => r.url === url && !r.params.has('table_ids'));
  const partial = (ids: string) => http.expectOne((r) => r.params.get('table_ids') === ids);
  const shown = () => service.floorTables().map((t) => `${t.id}:${t.status}`);

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(TablesService);
    http = TestBed.inject(HttpTestingController);
    service.getFloorMap().subscribe();
    full().flush({ data: [row(1), row(2), row(3)] });
  });
  afterEach(() => http.verify());

  it('cambia solo las mesas pedidas, en su lugar, y quita la que ya no existe', () => {
    service.getFloorMap([3, 2]).subscribe();
    partial('3,2').flush({ data: [row(2, 'occupied')] });
    expect(shown()).toEqual(['1:available', '2:occupied']);
  });

  it('una respuesta que salió antes nunca pisa una más nueva', () => {
    service.getFloorMap().subscribe();
    const oldFull = full();
    service.getFloorMap([2]).subscribe();
    partial('2').flush({ data: [row(2, 'occupied')] });
    oldFull.flush({ data: [row(1, 'cleaning'), row(2), row(3)] });
    expect(shown()).toEqual(['1:cleaning', '2:occupied', '3:available']);

    service.getFloorMap([1]).subscribe();
    const oldPartial = partial('1');
    service.getFloorMap().subscribe();
    full().flush({ data: [row(1, 'reserved'), row(2), row(3)] });
    oldPartial.flush({ data: [row(1, 'occupied')] });
    expect(shown()).toEqual(['1:reserved', '2:available', '3:available']);
  });

  it('`shared` se une a la lectura en curso; sin él, siempre lee de nuevo', () => {
    let first = 0;
    let second = 0;
    service.getFloorMap(null, { shared: true }).subscribe((t) => (first = t.length));
    service.getFloorMap(null, { shared: true }).subscribe((t) => (second = t.length));
    expect(service.isReadingFloor()).toBeTrue();
    full().flush({ data: [row(1)] });
    expect([first, second]).toEqual([1, 1]);
    expect(service.isReadingFloor()).toBeFalse();

    service.getFloorMap().subscribe();
    service.getFloorMap().subscribe();
    const both = http.match((r) => r.url === url);
    expect(both.length).toBe(2);
    both.forEach((r) => r.flush({ data: [row(1)] }));
  });
});
