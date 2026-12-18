import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {
  OptionGroupsLoadError,
  PosProductOptionGroup,
  PosProductOptionsService,
} from './pos-product-options.service';

/**
 * QUI-1277 — si los grupos de adiciones no llegan por red o servidor, el POS
 * no puede agregar el producto como si no tuviera adiciones: la mesa ya no
 * manda `option_ids` vacío y el servidor no frenaría un grupo obligatorio.
 */
describe('PosProductOptionsService.getGroupsForProduct (QUI-1277)', () => {
  let service: PosProductOptionsService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(PosProductOptionsService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const call = (): { groups?: PosProductOptionGroup[]; error?: unknown } => {
    const out: { groups?: PosProductOptionGroup[]; error?: unknown } = {};
    service.getGroupsForProduct(70).subscribe({
      next: (groups) => (out.groups = groups),
      error: (error) => (out.error = error),
    });
    return out;
  };
  const pending = () => http.expectOne((r) => r.url.endsWith('/store/product-option-groups/for-product/70'));

  it('devuelve los grupos con opciones', () => {
    const out = call();
    pending().flush({ data: [{ id: 1, options: [{ id: 11 }] }, { id: 2, options: [] }] });
    expect(out.groups?.map((g) => g.id)).toEqual([1]);
  });

  it('red caída: error de carga, no una lista vacía', () => {
    const out = call();
    pending().error(new ProgressEvent('error'), { status: 0 });
    expect(out.groups).toBeUndefined();
    expect(out.error instanceof OptionGroupsLoadError).toBeTrue();
  });

  it('error del servidor (5xx): error de carga', () => {
    const out = call();
    pending().flush({}, { status: 503, statusText: 'Unavailable' });
    expect(out.error instanceof OptionGroupsLoadError).toBeTrue();
  });

  it('un 4xx (rol sin permiso de lectura) sigue como antes: sin adiciones', () => {
    const out = call();
    pending().flush({}, { status: 403, statusText: 'Forbidden' });
    expect(out.error).toBeUndefined();
    expect(out.groups).toEqual([]);
  });
});
