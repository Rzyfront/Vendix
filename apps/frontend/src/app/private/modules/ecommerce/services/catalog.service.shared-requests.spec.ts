import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { CatalogService } from './catalog.service';

/** Velocidad: varias piezas de una misma carga comparten la consulta. */
describe('CatalogService · consultas compartidas', () => {
  let service: CatalogService;
  let http: HttpTestingController;
  let domain: { store_id: number; customConfig: unknown };

  const all = [
    { id: 1, name: 'Con platos', has_products: true },
    { id: 2, name: 'Vacía', has_products: false },
  ];
  const isConfig = (r: { url: string }) => r.url.endsWith('/config/public');
  const isCategories = (r: { url: string }) => r.url.endsWith('/categories');

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 0, 1));
    domain = {
      store_id: 1,
      customConfig: { ecommerce: { catalog: { enable_quick_filters: true } } },
    };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => domain } },
      ],
    });
    service = TestBed.inject(CatalogService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    http.verify();
  });

  it('el marco y la página piden la configuración una sola vez', () => {
    const received: unknown[] = [];
    service.getPublicConfig().subscribe((r) => received.push(r.data));
    service.getPublicConfig().subscribe((r) => received.push(r.data));
    http.expectOne(isConfig).flush({ success: true, data: 'cfg' });
    service.getPublicConfig().subscribe((r) => received.push(r.data));
    expect(received).toEqual(['cfg', 'cfg', 'cfg']);
  });

  it('no es un caché: pasados unos segundos consulta de nuevo', () => {
    const received: unknown[] = [];
    service.getPublicConfig().subscribe((r) => received.push(r.data));
    http.expectOne(isConfig).flush({ success: true, data: 1 });
    jasmine.clock().tick(5001);
    service.getPublicConfig().subscribe((r) => received.push(r.data));
    http.expectOne(isConfig).flush({ success: true, data: 2 });
    expect(received).toEqual([1, 2]);
  });

  it('un error no se recuerda', () => {
    const received: unknown[] = [];
    service.getPublicConfig().subscribe({ error: () => received.push('error') });
    http.expectOne(isConfig).flush('x', { status: 500, statusText: 'x' });
    service.getPublicConfig().subscribe((r) => received.push(r.data));
    http.expectOne(isConfig).flush({ success: true, data: 1 });
    expect(received).toEqual(['error', 1]);
  });

  it('cada tienda tiene lo suyo', () => {
    service.getPublicConfig().subscribe();
    domain = { ...domain, store_id: 2 };
    service.getPublicConfig().subscribe();
    expect(http.match(isConfig).length).toBe(2);
  });

  it('con filtros rápidos, la vitrina y la barra salen de una sola consulta', () => {
    let showcase: number[] = [];
    let bar: number[] = [];
    service.getCategories().subscribe((r) => (showcase = r.data.map((c) => c.id)));
    service.getCategories({ with_products: true }).subscribe((r) => (bar = r.data.map((c) => c.id)));
    const request = http.expectOne(isCategories);
    expect(request.request.params.get('mark_products')).toBe('true');
    request.flush({ success: true, data: all });
    expect(showcase).toEqual([1, 2]);
    expect(bar).toEqual([1]);
  });

  it('con una API anterior, la barra pide su lista como siempre', () => {
    let bar: number[] = [];
    service.getCategories({ with_products: true }).subscribe((r) => (bar = r.data.map((c) => c.id)));
    http.expectOne(isCategories).flush({ success: true, data: [{ id: 1 }, { id: 2 }] });
    const second = http.expectOne(isCategories);
    expect(second.request.params.get('with_products')).toBe('true');
    second.flush({ success: true, data: [{ id: 1 }] });
    expect(bar).toEqual([1]);
  });

  it('sin filtros rápidos la consulta es la de siempre', () => {
    domain = { store_id: 1, customConfig: {} };
    service.getCategories().subscribe();
    const request = http.expectOne(isCategories);
    expect(request.request.params.keys()).toEqual([]);
    request.flush({ success: true, data: [] });
  });
});
