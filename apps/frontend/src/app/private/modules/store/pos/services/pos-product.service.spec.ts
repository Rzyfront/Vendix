import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import {
  BarcodeLookupResult,
  Product,
  PosProductService,
  ScaleCodeLookupResult,
} from './pos-product.service';
import { StoreContextService } from '../../../../../core/services/store-context.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';

/**
 * Búsqueda por código de balanza: `lookupWeightProductByScaleCode` (probador
 * de formatos de etiqueta) distingue cada motivo, y `getWeightProductByScaleCode`
 * (POS) se apoya en él y aplana todo lo que no es "encontrado" a `null`.
 */
describe('PosProductService — búsqueda por código de balanza', () => {
  let service: PosProductService;
  let http: HttpTestingController;

  const weightProduct = { id: 7, name: 'Queso costeño', pricing_type: 'weight', price: 32000 };
  const unitProduct = { id: 8, name: 'Queso en tajadas', pricing_type: 'unit', price: 9000 };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreContextService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
      ],
    });
    service = TestBed.inject(PosProductService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  /** Responde la única petición pendiente con la forma estándar del backend. */
  function respond(data: unknown[]): void {
    const req = http.expectOne((r) => r.url.endsWith('/store/products'));
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('scale_code')).toBe('1234');
    expect(req.request.params.get('is_lodging')).toBe('false');
    req.flush({ success: true, data });
  }

  function lookup(): { result?: ScaleCodeLookupResult; error?: unknown } {
    const out: { result?: ScaleCodeLookupResult; error?: unknown } = {};
    service.lookupWeightProductByScaleCode(1234).subscribe({
      next: (r) => (out.result = r),
      error: (e) => (out.error = e),
    });
    return out;
  }

  describe('lookupWeightProductByScaleCode', () => {
    it('sin resultados → not_found', () => {
      const out = lookup();
      respond([]);
      expect(out.result).toEqual({ status: 'not_found' });
    });

    it('un producto de peso → found con el producto', () => {
      const out = lookup();
      respond([weightProduct]);
      expect(out.result?.status).toBe('found');
      expect(out.result?.status === 'found' && out.result.product.name).toBe('Queso costeño');
    });

    it('varios productos → multiple con la cantidad', () => {
      const out = lookup();
      respond([weightProduct, { ...weightProduct, id: 9 }, { ...weightProduct, id: 10 }]);
      expect(out.result).toEqual({ status: 'multiple', count: 3 });
    });

    it('un producto que no se vende por peso → not_weight con el producto', () => {
      const out = lookup();
      respond([unitProduct]);
      expect(out.result?.status).toBe('not_weight');
      expect(out.result?.status === 'not_weight' && out.result.product.name).toBe(
        'Queso en tajadas',
      );
    });

    it('acepta la respuesta paginada (data.data)', () => {
      const out = lookup();
      const req = http.expectOne((r) => r.url.endsWith('/store/products'));
      req.flush({ success: true, data: { data: [weightProduct], meta: { total: 1 } } });
      expect(out.result?.status).toBe('found');
    });

    it('un error HTTP se propaga y un reintento vuelve a consultar', () => {
      const first = lookup();
      http
        .expectOne((r) => r.url.endsWith('/store/products'))
        .flush('caído', { status: 503, statusText: 'Service Unavailable' });
      expect(first.result).toBeUndefined();
      expect(first.error).toBeTruthy();

      // El probador reintenta con la misma llamada; esta vez responde bien.
      const retry = lookup();
      respond([weightProduct]);
      expect(retry.result?.status).toBe('found');
    });
  });

  describe('getWeightProductByScaleCode (POS) conserva su comportamiento', () => {
    function pos(): { value?: Product | null } {
      const out: { value?: Product | null } = {};
      service.getWeightProductByScaleCode(1234).subscribe((v) => (out.value = v));
      return out;
    }

    it('devuelve el producto solo si hay uno y es de peso', () => {
      const out = pos();
      respond([weightProduct]);
      expect(out.value?.name).toBe('Queso costeño');
    });

    it('sin resultados, varios o no de peso → null', () => {
      for (const data of [[], [weightProduct, { ...weightProduct, id: 9 }], [unitProduct]]) {
        const out = pos();
        respond(data);
        expect(out.value).toBeNull();
      }
    });

    it('un error HTTP → null (no rompe el escaneo)', () => {
      const out = pos();
      http
        .expectOne((r) => r.url.endsWith('/store/products'))
        .flush('caído', { status: 500, statusText: 'Server Error' });
      expect(out.value).toBeNull();
    });
  });
});

/**
 * PR #1510 r3 P2-7: a station rental charged at the station rate with type «Paquete» is not
 * a plan. The POS needs `rental_pricing_mode` on the product to tell it apart (`isBookedPlan`).
 */
describe('PosProductService — modo de cobro del alquiler', () => {
  it('QUI-1535: conserva el precio de la variante más barata', () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreContextService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
      ],
    });
    const variants_price = { price: 5000, regular_price: 5000, from: true };
    let products: Product[] = [];
    TestBed.inject(PosProductService)
      .searchProducts({ query: '' }, 1, 20)
      .subscribe((result) => (products = result.products));
    TestBed.inject(HttpTestingController)
      .expectOne((r) => r.url.endsWith('/store/products'))
      .flush({ success: true, data: [{ id: 1, name: 'Camiseta', base_price: 50000, variants_price }] });
    expect(products[0].variants_price).toEqual(variants_price);
  });

  it('conserva rental_pricing_mode del backend en los productos del POS', () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreContextService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
      ],
    });
    const service = TestBed.inject(PosProductService);
    const [rental, plain] = (service as any).transformProducts([
      { id: 1, name: 'Cancha', product_type: 'service', service_pricing_type: 'package', requires_booking: true, requires_station: true, rental_pricing_mode: 'station_rate' },
      { id: 2, name: 'Corte', product_type: 'service', requires_booking: true },
    ]);
    expect(rental.rental_pricing_mode).toBe('station_rate');
    expect(plain.rental_pricing_mode).toBeNull();
  });
});

/**
 * QUI-1164 r1 (P2-2): a package charged per person without «Requiere reserva previa» counts
 * people in the cart. The POS needs `plan_price_mode` on the product to know it.
 */
describe('PosProductService — modo de cobro del paquete', () => {
  it('conserva plan_price_mode del backend en los productos del POS', () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreContextService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
      ],
    });
    const service = TestBed.inject(PosProductService);
    const [perPerson, perGroup, plain] = (service as any).transformProducts([
      { id: 1, name: 'Tour Ciudad', product_type: 'service', service_pricing_type: 'package', plan_price_mode: 'per_person' },
      { id: 2, name: 'Tour Privado', product_type: 'service', service_pricing_type: 'package', plan_price_mode: 'per_group' },
      { id: 3, name: 'Café', product_type: 'physical' },
    ]);
    expect(perPerson.plan_price_mode).toBe('per_person');
    expect(perGroup.plan_price_mode).toBe('per_group');
    expect(plain.plan_price_mode).toBeNull();
  });
});

/**
 * Editor de pedidos del POS: un plan no se puede agregar a un pedido existente
 * (SERVICE_PLAN_030), así que su buscador pide `exclude_plans=true`. Una venta
 * nueva no manda el filtro y sigue viendo los planes.
 */
describe('PosProductService — editor de pedidos sin planes', () => {
  let service: PosProductService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreContextService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
      ],
    });
    service = TestBed.inject(PosProductService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  function paramsOf(filters: Record<string, unknown>) {
    service.searchProducts({ pos_optimized: true, ...filters } as any).subscribe();
    const req = http.expectOne((r) => r.url.endsWith('/store/products'));
    const params = req.request.params;
    req.flush({ success: true, data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 0 } });
    return params;
  }

  it('QUI-1312: pide solo los productos indicados; sin ellos no manda el filtro', () => {
    expect(paramsOf({ ids: [4, 9] }).get('ids')).toBe('4,9');
    expect(paramsOf({ ids: [] }).has('ids')).toBeFalse();
    expect(paramsOf({}).has('ids')).toBeFalse();
  });

  it('editando un pedido pide exclude_plans=true', () => {
    expect(paramsOf({ exclude_plans: true }).get('exclude_plans')).toBe('true');
  });

  it('una venta nueva no manda el filtro', () => {
    expect(paramsOf({}).has('exclude_plans')).toBeFalse();
  });

  it('QUI-1527: envía sort_by cuando se pide y lo omite si no hay orden', () => {
    expect(paramsOf({ sort_by: 'price_asc' }).get('sort_by')).toBe('price_asc');
    expect(paramsOf({}).has('sort_by')).toBeFalse();
  });

  it('QUI-1527: si el servidor aún no conoce sort_by (400), carga los productos sin ese orden', () => {
    let total: number | undefined;
    service
      .searchProducts({ pos_optimized: true, sort_by: 'price_asc' })
      .subscribe((result) => (total = result.total));
    http
      .expectOne((r) => r.params.has('sort_by'))
      .flush({ success: false }, { status: 400, statusText: 'Bad Request' });
    http
      .expectOne((r) => !r.params.has('sort_by'))
      .flush({ success: true, data: [], meta: { total: 7, page: 1, limit: 20 } });
    expect(total).toBe(7);
  });
});

/**
 * QUI-1118 — escanear un código repetido no agrega a ciegas el primer
 * producto que devuelva la base: `lookupProductByBarcode` lo marca `duplicated`.
 */
describe('PosProductService — lookupProductByBarcode (QUI-1118)', () => {
  let service: PosProductService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreContextService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
      ],
    });
    service = TestBed.inject(PosProductService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('getCatalogProductById entrega precio, impuestos, listas y variantes del detalle', () => {
    const read = (body: unknown) => {
      let out: any;
      service.getCatalogProductById('8001').subscribe((product) => (out = product));
      http.expectOne((req) => req.url.endsWith('/store/products/8001')).flush(body as object);
      return out;
    };
    const taxes = [{ tax_categories: { tax_rates: [{ rate: '0.19' }] } }];
    const product = read({
      success: true,
      data: {
        id: 8001,
        name: 'Cerveza',
        base_price: '6000',
        final_price: 7140,
        product_tax_assignments: taxes,
        enabled_price_tier_ids: [5, 6],
        product_variants: [{ id: 71, price_override: '7000' }],
      },
    });
    expect(product.price).toBe(6000);
    expect(product.final_price).toBe(7140);
    expect(product.tax_assignments).toEqual(taxes);
    expect(product.enabled_price_tier_ids).toEqual([5, 6]);
    expect(product.product_variants[0]).toEqual(jasmine.objectContaining({ id: 71, price_override: 7000 }));
    expect(read({ success: false, message: 'Error' })).toBeNull();
    // Sin precio visible para el rol: no se confunde con $0.
    expect(read({ success: true, data: { id: 8001, name: 'Cerveza' } })).toBeNull();
  });

  function lookup(data: unknown[]): BarcodeLookupResult | undefined {
    let out: BarcodeLookupResult | undefined;
    service.lookupProductByBarcode('7700000000001').subscribe((r) => (out = r));
    const req = http.expectOne((r) => r.url.endsWith('/store/products'));
    expect(req.request.params.get('barcode')).toBe('7700000000001');
    req.flush({ success: true, data });
    return out;
  }

  it('un solo producto → found con ese producto', () => {
    const out = lookup([{ id: 1, name: 'Producto A', sku: 'A-001', price: 1000 }]);
    expect(out?.status).toBe('found');
    expect(out?.status === 'found' && out.product.name).toBe('Producto A');
  });

  it('dos productos con el mismo código → duplicated con ambos nombres', () => {
    const out = lookup([
      { id: 1, name: 'Producto A', sku: 'A-001', price: 1000 },
      { id: 2, name: 'Producto B', sku: 'B-001', price: 2000 },
    ]);
    expect(out).toEqual({
      status: 'duplicated',
      matches: ['Producto A (A-001)', 'Producto B (B-001)'],
    });
  });

  it('dos variantes del mismo producto con el código → duplicated', () => {
    const out = lookup([
      {
        id: 3,
        name: 'Camiseta',
        sku: 'C-001',
        price: 1000,
        product_variants: [
          { id: 10, sku: 'C-001-S', barcode: '7700000000001', attributes: [] },
          { id: 11, sku: 'C-001-M', barcode: '7700000000001', attributes: [] },
        ],
      },
    ]);
    expect(out).toEqual({
      status: 'duplicated',
      matches: ['Camiseta (C-001-S)', 'Camiseta (C-001-M)'],
    });
  });

  it('sin resultados → not_found', () => {
    expect(lookup([])).toEqual({ status: 'not_found' });
  });
});
