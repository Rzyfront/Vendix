import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '../../../../../../../environments/environment';
import { PrintImageItem, PrintImagesService, printImageUsesOf } from './print-images.service';

const URL = `${environment.apiUrl}/store/templates/print/images`;

function item(id: number): PrintImageItem {
  return {
    id,
    alt: null,
    mime_type: 'image/png',
    size_bytes: 1000,
    width: 10,
    height: 10,
    created_at: '2026-12-09T00:00:00.000Z',
    url: 'u',
    thumb_url: 't',
    in_use: [],
  };
}

/** QUI-1200 P9 (S4) · Cliente de la galería de impresión del editor. */
describe('PrintImagesService (QUI-1200 P9)', () => {
  let service: PrintImagesService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(PrintImagesService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('lista con búsqueda y página, y recuerda las imágenes vistas por id', () => {
    let total = -1;
    service.list({ search: ' firma ', page: 2, limit: 24 }).subscribe((page) => (total = page.total));
    const req = http.expectOne((r) => r.url === URL);
    expect(req.request.params.get('search')).toBe('firma');
    expect(req.request.params.get('page')).toBe('2');
    req.flush({ success: true, data: { data: [item(4)], total: 9, page: 2, limit: 24 } });
    expect(total).toBe(9);
    expect(service.known(4)?.id).toBe(4);
    expect(service.known(5)).toBeNull();
  });

  it('rechaza un tipo o tamaño no permitido sin llamar a la API', () => {
    const errors: string[] = [];
    const gif = new File(['x'], 'a.gif', { type: 'image/gif' });
    service.uploadChecked(gif).subscribe({ error: (e: Error) => errors.push(e.message) });
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'a.png', { type: 'image/png' });
    service.uploadChecked(big).subscribe({ error: (e: Error) => errors.push(e.message) });
    expect(errors).toEqual(['Solo PNG, JPG o WebP de hasta 5 MB.', 'Solo PNG, JPG o WebP de hasta 5 MB.']);
    http.expectNone(URL);
  });

  it('sube un PNG como multipart y traduce el error de la API a su mensaje', () => {
    let saved: PrintImageItem | null = null;
    service.uploadChecked(new File(['x'], 'a.png', { type: 'image/png' })).subscribe((value) => (saved = value));
    const ok = http.expectOne(URL);
    expect(ok.request.method).toBe('POST');
    expect((ok.request.body as FormData).get('file')).toBeTruthy();
    ok.flush({ success: true, data: item(8) });
    expect(saved!.id).toBe(8);

    let message = '';
    service.uploadChecked(new File(['x'], 'b.webp', { type: 'image/webp' })).subscribe({ error: (e: Error) => (message = e.message) });
    http.expectOne(URL).flush(
      { error_code: 'PRINT_IMAGE_INVALID_001', message: 'Solo PNG, JPG o WebP de hasta 5 MB.' },
      { status: 415, statusText: 'Unsupported Media Type' },
    );
    expect(message).toBe('Solo PNG, JPG o WebP de hasta 5 MB.');
  });

  it('borrar olvida la imagen y printImageUsesOf lee los usos del 409', () => {
    service.list().subscribe();
    http.expectOne(URL).flush({ data: { data: [item(3)], total: 1, page: 1, limit: 24 } });
    service.remove(3).subscribe();
    http.expectOne(`${URL}/3`).flush({ success: true });
    expect(service.known(3)).toBeNull();

    expect(printImageUsesOf({ uses: [{ kind: 'print_format', ref: 'x', label: 'Formato «X»' }, { bad: 1 }] })).toEqual([
      { kind: 'print_format', ref: 'x', label: 'Formato «X»' },
    ]);
    expect(printImageUsesOf(null)).toEqual([]);
  });
});
