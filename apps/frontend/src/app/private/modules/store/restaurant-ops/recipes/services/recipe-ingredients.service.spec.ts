import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import {
  INGREDIENT_SEARCH_LIMIT,
  RecipeIngredientsService,
} from './recipe-ingredients.service';

describe('RecipeIngredientsService (QUI-1296)', () => {
  let service: RecipeIngredientsService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(RecipeIngredientsService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  it('queries active ingredients and sellable products in parallel, merges by id and maps stock_uom.code', () => {
    let result: any;
    service.searchIngredients('tomate').subscribe((r) => (result = r));

    const reqs = httpMock.match((req) => req.url.endsWith('/store/products'));
    expect(reqs.length).toBe(2);

    const byFlag = (flag: string) =>
      reqs.find((r) => r.request.params.get(flag) === 'true')!;

    const ingReq = byFlag('is_ingredient');
    const sellReq = byFlag('is_sellable');
    expect(ingReq.request.params.get('state')).toBe('active');
    expect(ingReq.request.params.get('search')).toBe('tomate');
    expect(ingReq.request.params.get('limit')).toBe(String(INGREDIENT_SEARCH_LIMIT));
    expect(sellReq.request.params.get('state')).toBe('active');
    expect(sellReq.request.params.get('search')).toBe('tomate');

    ingReq.flush({
      success: true,
      data: [
        {
          id: 301,
          name: 'Tomate chonto',
          sku: 'INS-301',
          product_type: 'physical',
          is_ingredient: true,
          is_sellable: false,
          stock_unit: null,
          stock_uom_id: 1,
          stock_uom: { code: 'g' },
        },
        {
          id: 302,
          name: 'Salsa de tomate casera',
          product_type: 'prepared',
          is_ingredient: true,
          is_sellable: true,
          stock_unit: 'ml',
        },
      ],
    });
    sellReq.flush({
      success: true,
      data: [
        {
          id: 302,
          name: 'Salsa de tomate casera',
          product_type: 'prepared',
          is_ingredient: true,
          is_sellable: true,
          stock_unit: 'ml',
        },
        {
          id: 303,
          name: 'Servicio domicilio tomate',
          product_type: 'service',
          is_ingredient: false,
          is_sellable: true,
        },
        {
          id: 304,
          name: 'Jugo de tomate',
          product_type: 'physical',
          is_ingredient: false,
          is_sellable: true,
          stock_uom: { code: 'unit' },
        },
      ],
    });

    expect(result.truncated).toBeFalse();
    expect(result.items.map((i: any) => i.id)).toEqual([301, 302, 304]);
    expect(result.items[0].stock_unit).toBe('g');
    expect(result.items[2].stock_unit).toBe('unit');
  });

  it('marks truncated=true when a branch reaches the page limit', () => {
    let result: any;
    service.searchIngredients('', 2).subscribe((r) => (result = r));

    const reqs = httpMock.match((req) => req.url.endsWith('/store/products'));
    reqs[0].flush({
      success: true,
      data: [
        { id: 1, name: 'A', is_ingredient: true, product_type: 'physical' },
        { id: 2, name: 'B', is_ingredient: true, product_type: 'physical' },
      ],
    });
    reqs[1].flush({ success: true, data: [] });

    expect(result.truncated).toBeTrue();
    expect(result.items.length).toBe(2);
  });

  it('propagates HTTP errors instead of swallowing them as an empty list', () => {
    let caughtError: unknown;
    service.searchIngredients('sal').subscribe({
      next: () => fail('expected error'),
      error: (err) => (caughtError = err),
    });

    const reqs = httpMock.match((req) => req.url.endsWith('/store/products'));
    reqs[0].flush('Server error', { status: 500, statusText: 'Server Error' });
    // Second request is cancelled by forkJoin on first error.
    expect(caughtError).toBeTruthy();
  });
});
