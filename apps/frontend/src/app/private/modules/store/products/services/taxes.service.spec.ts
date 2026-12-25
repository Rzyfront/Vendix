import { Subject, of, throwError } from 'rxjs';
import { TaxesService } from './taxes.service';

/** QUI-1396 — el POS y su carrito piden los impuestos a la vez: va una petición. */
describe('TaxesService — getTaxCategories (QUI-1396)', () => {
  function build() {
    const http = { get: jasmine.createSpy('get') };
    return { service: new TaxesService(http as any), http };
  }

  it('dos pantallas que piden a la vez comparten la petición y reciben lo mismo', () => {
    const { service, http } = build();
    const response = new Subject<any>();
    http.get.and.returnValue(response);
    const got: unknown[] = [];
    service.getTaxCategories().subscribe((rows) => got.push(rows));
    service.getTaxCategories().subscribe((rows) => got.push(rows));
    response.next({ data: [{ id: 1 }] });
    response.complete();
    expect(http.get).toHaveBeenCalledTimes(1);
    expect(got).toEqual([[{ id: 1 }], [{ id: 1 }]]);
  });

  it('no guarda nada: al terminar, bien o mal, la siguiente vuelve al servidor', () => {
    const { service, http } = build();
    http.get.and.returnValue(of({ data: [{ id: 1 }] }));
    service.getTaxCategories().subscribe();
    spyOn(console, 'error');
    http.get.and.returnValue(throwError(() => new Error('x')));
    service.getTaxCategories().subscribe({ error: () => undefined });
    http.get.and.returnValue(of({ data: [{ id: 2 }] }));
    let rows: unknown;
    service.getTaxCategories().subscribe((value) => (rows = value));
    expect(http.get).toHaveBeenCalledTimes(3);
    expect(rows).toEqual([{ id: 2 }]);
  });
});
