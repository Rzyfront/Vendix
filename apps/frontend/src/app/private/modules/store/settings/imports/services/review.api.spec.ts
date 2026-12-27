import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { ImportReviewApi } from './review.api';

/** Como dueño con muchas categorías, quiero encontrar cualquiera de ellas al corregir una celda. */
describe('ImportReviewApi · listas de la tienda (u5-03)', () => {
  it('sigue pidiendo páginas mientras vengan llenas y junta los nombres', () => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    const http = TestBed.inject(HttpTestingController);
    let names: string[] = [];
    TestBed.inject(ImportReviewApi)
      .list('categories')
      .subscribe((all) => (names = all));
    const answer = (page: number, count: number): void =>
      http
        .expectOne((req) => req.url.endsWith('/store/categories') && req.params.get('page') === `${page}`)
        .flush({ success: true, data: Array.from({ length: count }, (_, i) => ({ name: `Categoría ${page}-${i}` })) });
    answer(1, 200);
    expect(names).toEqual([]);
    answer(2, 3);
    expect(names.length).toBe(203);
    expect(names).toContain('Categoría 2-2');
    http.verify();
  });
});
