import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from '../../../environments/environment';
import { knownImageSizes, rememberImageSizes } from '../../shared/utils/image-sizes.util';
import { imageSizesInterceptor } from './image-sizes.interceptor';

const SIZES = { base: 'https://img.invalid/img/a/', widths: [160, 480], width: 900, height: 600 };

describe('imageSizesInterceptor', () => {
  let http: HttpClient;
  let api: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(withInterceptors([imageSizesInterceptor])), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpClient);
    api = TestBed.inject(HttpTestingController);
  });
  afterEach(() => api.verify());

  const asks = (url: string) => {
    http.get(url).subscribe();
    const { request } = api.expectOne(url);
    return request.headers.get('Accept')?.includes('image-sizes=1') ?? false;
  };

  it('guarda los tamaños y entrega la respuesta como siempre', () => {
    const photo = 'https://b.s3.amazonaws.com/panel/uno.webp';
    let body: unknown;
    http.get(`${environment.apiUrl}/store/products?page=1`).subscribe((value) => (body = value));
    api.expectOne(`${environment.apiUrl}/store/products?page=1`).flush({
      success: true,
      data: [{ image_url: `${photo}?X-Amz-Signature=a` }],
      image_sizes: { [photo]: SIZES },
    });
    expect(body).toEqual({ success: true, data: [{ image_url: `${photo}?X-Amz-Signature=a` }] });
    expect(knownImageSizes(`${photo}?X-Amz-Signature=otra`)).toEqual(SIZES);
  });

  it('una respuesta sin tamaños pasa intacta', () => {
    const sent = { success: true, data: [] };
    let body: unknown;
    http.get(`${environment.apiUrl}/store/orders`).subscribe((value) => (body = value));
    api.expectOne(`${environment.apiUrl}/store/orders`).flush(sent);
    expect(body).toBe(sent);
  });

  it('los pide en el panel y las páginas públicas, no en lo demás', () => {
    for (const path of ['/store/pos/products', '/ecommerce/landing-page', '/ecommerce/hospitality/search?a=1']) {
      expect(asks(`${environment.apiUrl}${path}`)).withContext(path).toBeTrue();
    }
    for (const path of ['/auth/me', '/ecommerce/catalog', '/ecommerce/cart', '/stores-otra', '/organization/stores']) {
      expect(asks(`${environment.apiUrl}${path}`)).withContext(path).toBeFalse();
    }
    expect(asks('https://otro.example/store/x')).toBeFalse();
  });

  it('del catálogo aprende los tamaños que ya vienen junto a cada foto', () => {
    const photo = 'https://b.s3.amazonaws.com/catalogo/dos.webp';
    const sent = { data: [{ images: [{ image_url: `${photo}?X-Amz-Signature=a`, image_url_sizes: SIZES }] }] };
    let body: unknown;
    http.get(`${environment.apiUrl}/ecommerce/catalog?page=1`).subscribe((value) => (body = value));
    api.expectOne(`${environment.apiUrl}/ecommerce/catalog?page=1`).flush(sent);
    expect(body).toBe(sent);
    expect(knownImageSizes(photo)).toEqual(SIZES);
  });

  it('nunca toca guardados ni descargas', () => {
    const url = `${environment.apiUrl}/store/products`;
    http.post(url, {}).subscribe();
    expect(api.expectOne(url).request.headers.has('Accept')).toBeFalse();
    http.get(url, { responseType: 'blob' }).subscribe();
    expect(api.expectOne(url).request.headers.has('Accept')).toBeFalse();
  });

  it('guarda un número limitado de fotos y no confunde la miniatura con la foto', () => {
    rememberImageSizes({ 'https://x.invalid/primera': SIZES });
    rememberImageSizes(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`https://x.invalid/${i}`, SIZES])));
    expect(knownImageSizes('https://x.invalid/primera')).toBeNull();
    expect(knownImageSizes('https://x.invalid/2999')).toEqual(SIZES);
    expect(knownImageSizes('https://x.invalid/2999?thumb=1')).toBeNull();
    expect(knownImageSizes(null)).toBeNull();
  });
});
