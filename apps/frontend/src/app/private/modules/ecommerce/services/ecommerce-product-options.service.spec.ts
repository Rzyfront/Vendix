import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { EcommerceProductOptionsService } from './ecommerce-product-options.service';

/**
 * QUI-1277 — mientras la lista de productos con adiciones no haya cargado bien,
 * «Agregar» manda a la ficha del producto (que siempre consulta los grupos):
 * la mesa por QR ya no envía `option_ids` vacío.
 */
describe('EcommerceProductOptionsService.hasOptions (QUI-1277)', () => {
  let service: EcommerceProductOptionsService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => ({ store_id: 1 }) } },
      ],
    });
    service = TestBed.inject(EcommerceProductOptionsService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const listRequest = () => http.expectOne((r) => r.url.endsWith('/ecommerce/product-options'));

  it('sin cargar nada (tienda sin adiciones en línea) agrega directo, como siempre', () => {
    expect(service.hasOptions(70)).toBeFalse();
  });

  it('mayHaveOptions: sin averiguar no se descartan; con la lista, solo las que tiene (QUI-1290)', () => {
    expect(service.mayHaveOptions(70)).toBeTrue();
    service.loadProductIds().subscribe();
    expect(service.mayHaveOptions(70)).toBeTrue();
    listRequest().flush({ data: [5] });
    expect(service.mayHaveOptions(5)).toBeTrue();
    expect(service.mayHaveOptions(70)).toBeFalse();
  });

  it('mientras la tienda no confirma o la lista no llega, manda a la ficha', () => {
    service.markPending();
    expect(service.hasOptions(70)).toBeTrue();
    service.loadProductIds().subscribe();
    expect(service.hasOptions(70)).toBeTrue();
    listRequest().flush({ data: [5] });
  });

  it('con la lista cargada solo los productos con adiciones van a la ficha', () => {
    service.loadProductIds().subscribe();
    listRequest().flush({ data: [5] });
    expect(service.hasOptions(5)).toBeTrue();
    expect(service.hasOptions(70)).toBeFalse();
  });

  it('si la lista falla, todos los «Agregar» siguen yendo a la ficha', () => {
    service.loadProductIds().subscribe();
    listRequest().flush({}, { status: 500, statusText: 'Error' });
    expect(service.hasOptions(70)).toBeTrue();
  });

  it('la tienda no ofrece adiciones en línea: agrega directo', () => {
    service.markPending();
    service.markNotOffered();
    expect(service.hasOptions(70)).toBeFalse();
    expect(service.mayHaveOptions(70)).toBeFalse();
  });
});

describe('EcommerceProductOptionsService.getForProduct — carga fallida (QUI-1290)', () => {
  let service: EcommerceProductOptionsService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => ({ store_id: 1 }) } },
      ],
    });
    service = TestBed.inject(EcommerceProductOptionsService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const request = () => http.expectOne((r) => r.url.endsWith('/ecommerce/product-options/70'));

  it('red caída o 5xx: se propaga el error', () => {
    const error = jasmine.createSpy('error');
    service.getForProduct(70).subscribe({ error });
    request().error(new ProgressEvent('error'));
    service.getForProduct(70).subscribe({ error });
    request().flush({}, { status: 503, statusText: 'Error' });
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('403 y 404: sin adiciones, como siempre', () => {
    for (const status of [403, 404]) {
      const next = jasmine.createSpy('next');
      service.getForProduct(70).subscribe(next);
      request().flush({}, { status, statusText: 'Error' });
      expect(next).toHaveBeenCalledOnceWith([]);
    }
  });
});
