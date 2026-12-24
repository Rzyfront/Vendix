import { of } from 'rxjs';
import { CategoriesService } from './categories.service';
import { environment } from '../../../../../../environments/environment';

/**
 * QUI-1315 — las categorías principales se piden todas (sin `limit`), para
 * que Productos y POS muestren todas las categorías de la tienda.
 */
describe('CategoriesService — getTopSellingCategories (QUI-1315)', () => {
  function build() {
    const http = {
      get: jasmine
        .createSpy('get')
        .and.returnValue(of({ success: true, data: [], message: '' })),
    };
    const service = new CategoriesService(http as any);
    return { service, http };
  }

  it('pide todas las categorías: no envía el parámetro limit', () => {
    const { service, http } = build();
    let result: unknown;

    service.getTopSellingCategories().subscribe((rows) => (result = rows));

    expect(result).toEqual([]);
    const [url, options] = http.get.calls.mostRecent().args;
    expect(url).toBe(`${environment.apiUrl}/store/categories/top-selling`);
    expect(options.params.has('limit')).toBeFalse();
  });

  it('si se pasa un limit lo manda por query (compatibilidad)', () => {
    const { service, http } = build();

    service.getTopSellingCategories(5).subscribe();

    const [, options] = http.get.calls.mostRecent().args;
    expect(options.params.get('limit')).toBe('5');
  });
});
