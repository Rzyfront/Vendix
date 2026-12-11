import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { PosShippingService } from './pos-shipping.service';
import { StoreContextService } from '../../../../../core/services/store-context.service';
import { environment } from '../../../../../../environments/environment';

/**
 * P1-A (review r2) — invariante: un fallo de `GET /shipping/methods` llega a
 * quien llama como error. Antes se convertía en lista vacía y el POS pintaba
 * «Configurar envíos» como si la tienda no tuviera métodos.
 */
describe('PosShippingService.getShippingMethods (P1-A r2)', () => {
  let service: PosShippingService;
  let http: HttpTestingController;
  const url = `${environment.apiUrl}/shipping/methods`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreContextService, useValue: { getStoreIdOrThrow: () => 10 } },
      ],
    });
    service = TestBed.inject(PosShippingService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('un 500 se propaga como error (no como lista vacía)', () => {
    let methods: unknown = 'sin-emitir';
    let failed = false;
    service.getShippingMethods().subscribe({
      next: (m) => (methods = m),
      error: () => (failed = true),
    });
    http.expectOne(url).flush({ message: 'boom' }, { status: 500, statusText: 'Server Error' });
    expect(failed).toBeTrue();
    expect(methods).toBe('sin-emitir');
  });

  it('un corte de red se propaga como error', () => {
    let failed = false;
    service.getShippingMethods().subscribe({ error: () => (failed = true) });
    http.expectOne(url).error(new ProgressEvent('error'));
    expect(failed).toBeTrue();
  });

  it('respuesta correcta: solo los métodos activos; sin métodos = lista vacía', () => {
    let methods: Array<{ id: number }> = [];
    service.getShippingMethods().subscribe((m) => (methods = m));
    http.expectOne(url).flush({
      data: [
        { id: 1, name: 'A', type: 'custom', is_active: true },
        { id: 2, name: 'B', type: 'custom', is_active: false },
      ],
    });
    expect(methods.map((m) => m.id)).toEqual([1]);

    let empty: unknown = null;
    service.getShippingMethods().subscribe((m) => (empty = m));
    http.expectOne(url).flush({ data: [] });
    expect(empty).toEqual([]);
  });
});
