import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { Observable, Subject, of, throwError } from 'rxjs';
import { PrintImageItem, PrintImagePage, PrintImagesService } from '../../services/print-images.service';
import { PrintImageLibraryModalComponent } from './print-image-library-modal.component';

function item(id: number, patch: Partial<PrintImageItem> = {}): PrintImageItem {
  return {
    id,
    alt: `Imagen ${id}`,
    mime_type: 'image/png',
    size_bytes: 10240,
    width: 400,
    height: 200,
    created_at: '2026-12-09T00:00:00.000Z',
    url: `https://s3.example/${id}.png`,
    thumb_url: `https://s3.example/${id}-thumb.png`,
    in_use: [],
    ...patch,
  };
}

const DEBOUNCE_MS = 300;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * QUI-1200 P9 (S4, S7) · Historia: como dueño, abro la galería desde el bloque
 * «Imagen»: veo mis imágenes (o un aviso si no tengo), subo una PNG, JPG o WebP
 * de hasta 5 MB que queda elegida, y si intento borrar una imagen que un
 * formato usa, me dice cuáles la usan en vez de romperlos.
 */
describe('PrintImageLibraryModalComponent (QUI-1200 P9)', () => {
  let fixture: ComponentFixture<PrintImageLibraryModalComponent>;
  let listResponses: Array<() => Observable<PrintImagePage>>;
  let listCalls: Array<{ search?: string | null; page?: number }>;
  let uploadResult: () => Observable<PrintImageItem>;
  let removeResult: () => Observable<void>;
  let altResult: (id: number, alt: string | null) => Observable<PrintImageItem>;
  let altCalls: Array<[number, string | null]>;
  let picked: PrintImageItem[];
  let closed: number;

  beforeEach(async () => {
    listResponses = [];
    listCalls = [];
    picked = [];
    closed = 0;
    uploadResult = () => of(item(99));
    removeResult = () => of(undefined);
    altCalls = [];
    altResult = (id, alt) => of(item(id, { alt }));
    const images: Partial<PrintImagesService> = {
      list: (params = {}) => {
        listCalls.push(params);
        const next = listResponses.shift();
        return next ? next() : of({ data: [], total: 0, page: 1, limit: 24 });
      },
      uploadChecked: () => uploadResult(),
      remove: () => removeResult(),
      updateAlt: (id: number, alt: string | null) => {
        altCalls.push([id, alt]);
        return altResult(id, alt);
      },
    };
    await TestBed.configureTestingModule({
      imports: [PrintImageLibraryModalComponent],
      providers: [{ provide: PrintImagesService, useValue: images }],
    }).compileComponents();
    fixture = TestBed.createComponent(PrintImageLibraryModalComponent);
    fixture.componentInstance.picked.subscribe((value) => picked.push(value));
    fixture.componentInstance.closed.subscribe(() => closed++);
  });

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function open(): Promise<void> {
    fixture.componentRef.setInput('open', true);
    await settle();
    await wait(DEBOUNCE_MS);
    await settle();
  }

  const doc = () => document.body;
  const byTestId = <T extends HTMLElement>(id: string) =>
    doc().querySelector(`[data-testid="${id}"]`) as T | null;

  afterEach(() => {
    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    fixture.destroy();
  });

  it('mientras carga muestra el esqueleto de miniaturas', async () => {
    const pending = new Subject<PrintImagePage>();
    listResponses.push(() => pending);
    await open();
    expect(byTestId('print-image-skeleton')).not.toBeNull();
    expect(byTestId('print-image-skeleton')!.getAttribute('aria-busy')).toBe('true');
    pending.next({ data: [item(1)], total: 1, page: 1, limit: 24 });
    await settle();
    expect(byTestId('print-image-skeleton')).toBeNull();
    expect(byTestId('print-image-item-1')).not.toBeNull();
  });

  it('edita el texto alternativo de una imagen (con el que se busca) y lo muestra al guardar (r2 N4)', async () => {
    listResponses.push(() => of({ data: [item(1)], total: 1, page: 1, limit: 24 }));
    await open();
    byTestId<HTMLButtonElement>('print-image-alt-edit-1')!.click();
    await settle();
    const input = byTestId<HTMLInputElement>('print-image-alt-input-1')!;
    expect(input.value).toBe('Imagen 1');
    expect(input.maxLength).toBe(120);
    input.value = '  Firma del gerente  ';
    input.dispatchEvent(new Event('input'));
    byTestId<HTMLButtonElement>('print-image-alt-save-1')!.click();
    await settle();

    expect(altCalls).toEqual([[1, 'Firma del gerente']]);
    expect(byTestId('print-image-alt-form-1')).toBeNull();
    expect(byTestId('print-image-item-1')!.textContent).toContain('Firma del gerente');
  });

  it('si no se puede guardar el texto alternativo lo dice y deja el formulario abierto; vacío lo quita', async () => {
    listResponses.push(() => of({ data: [item(1)], total: 1, page: 1, limit: 24 }));
    await open();
    altResult = () => throwError(() => new HttpErrorResponse({ status: 500, error: {} }));
    byTestId<HTMLButtonElement>('print-image-alt-edit-1')!.click();
    await settle();
    const input = byTestId<HTMLInputElement>('print-image-alt-input-1')!;
    input.value = '';
    input.dispatchEvent(new Event('input'));
    byTestId<HTMLButtonElement>('print-image-alt-save-1')!.click();
    await settle();
    expect(altCalls).toEqual([[1, null]]);
    expect(byTestId('print-image-alt-form-1')!.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('sin imágenes muestra el estado vacío', async () => {
    await open();
    expect(byTestId('print-image-empty')!.textContent).toContain('Aún no tienes imágenes. Sube la primera.');
  });

  it('si la galería no carga muestra el error y «Reintentar» vuelve a pedirla', async () => {
    listResponses.push(() => throwError(() => new HttpErrorResponse({ status: 500, error: {} })));
    listResponses.push(() => of({ data: [item(1)], total: 1, page: 1, limit: 24 }));
    await open();
    expect(byTestId('print-image-load-error')!.textContent).toContain('No pudimos cargar la galería.');

    byTestId<HTMLButtonElement>('print-image-retry')!.click();
    await settle();
    await wait(DEBOUNCE_MS);
    await settle();
    expect(listCalls.length).toBe(2);
    expect(byTestId('print-image-load-error')).toBeNull();
    expect(byTestId('print-image-item-1')).not.toBeNull();
  });

  it('elegir una imagen la devuelve y cierra la galería', async () => {
    listResponses.push(() => of({ data: [item(1), item(2)], total: 2, page: 1, limit: 24 }));
    await open();
    const choose = byTestId<HTMLButtonElement>('print-image-choose-2')!;
    expect(choose.getAttribute('aria-label')).toBe('Usar Imagen 2');
    choose.click();
    expect(picked.map((p) => p.id)).toEqual([2]);
    expect(closed).toBeGreaterThan(0);
  });

  it('la imagen que usa el bloque aparece marcada', async () => {
    listResponses.push(() => of({ data: [item(1), item(2)], total: 2, page: 1, limit: 24 }));
    fixture.componentRef.setInput('selectedId', 2);
    await open();
    expect(byTestId('print-image-choose-2')!.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId('print-image-choose-1')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('subir una imagen válida la agrega primero y la deja elegida', async () => {
    listResponses.push(() => of({ data: [item(1)], total: 1, page: 1, limit: 24 }));
    await open();
    const input = byTestId<HTMLInputElement>('print-image-file-input')!;
    expect(input.getAttribute('accept')).toBe('image/png,image/jpeg,image/webp');
    fixture.componentInstance.upload(new File(['png'], 'sello.png', { type: 'image/png' }));
    await settle();
    expect(picked.map((p) => p.id)).toEqual([99]);
    expect(fixture.componentInstance.items().map((i) => i.id)).toEqual([99, 1]);
  });

  it('un archivo de tipo o tamaño no permitido muestra «Solo PNG, JPG o WebP de hasta 5 MB»', async () => {
    await open();
    uploadResult = () => throwError(() => new Error('Solo PNG, JPG o WebP de hasta 5 MB.'));
    fixture.componentInstance.upload(new File(['gif'], 'a.gif', { type: 'image/gif' }));
    await settle();
    expect(byTestId('print-image-upload-error')!.textContent).toContain('Solo PNG, JPG o WebP de hasta 5 MB.');
    expect(picked.length).toBe(0);
  });

  it('mientras sube muestra la barra de progreso y bloquea otra subida', async () => {
    await open();
    const pending = new Subject<PrintImageItem>();
    uploadResult = () => pending;
    fixture.componentInstance.upload(new File(['png'], 'a.png', { type: 'image/png' }));
    await settle();
    expect(byTestId('print-image-upload-progress')).not.toBeNull();
    expect(byTestId<HTMLInputElement>('print-image-file-input')!.disabled).toBeTrue();
    pending.next(item(5));
    await settle();
    expect(byTestId('print-image-upload-progress')).toBeNull();
  });

  it('borrar una imagen en uso (409) lista los formatos que la usan y no la quita', async () => {
    listResponses.push(() => of({ data: [item(1)], total: 1, page: 1, limit: 24 }));
    await open();
    removeResult = () =>
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: {
              error_code: 'PRINT_IMAGE_IN_USE_001',
              message: 'La imagen está en uso.',
              details: {
                uses: [
                  { kind: 'print_format', ref: 'pos_sale_ticket', label: 'Formato «Ticket de Venta POS»' },
                  { kind: 'print_template', ref: '12', label: 'Plantilla «Cotización firmada» (Cotización)' },
                ],
              },
            },
          }),
      );
    byTestId<HTMLButtonElement>('print-image-remove-1')!.click();
    await settle();
    fixture.componentInstance.confirmRemove();
    await settle();
    const notice = byTestId('print-image-in-use')!;
    expect(notice.textContent).toContain('No se puede eliminar: la imagen está en uso.');
    expect(notice.textContent).toContain('Formato «Ticket de Venta POS»');
    expect(notice.textContent).toContain('Plantilla «Cotización firmada» (Cotización)');
    expect(byTestId('print-image-item-1')).not.toBeNull();
  });

  it('borrar una imagen libre la quita de la lista', async () => {
    listResponses.push(() => of({ data: [item(1), item(2)], total: 2, page: 1, limit: 24 }));
    await open();
    byTestId<HTMLButtonElement>('print-image-remove-1')!.click();
    await settle();
    fixture.componentInstance.confirmRemove();
    await settle();
    expect(byTestId('print-image-item-1')).toBeNull();
    expect(byTestId('print-image-item-2')).not.toBeNull();
  });

  it('buscar pide la primera página con el texto y sin coincidencias lo dice', async () => {
    await open();
    fixture.componentInstance.onSearch('firma');
    await settle();
    await wait(DEBOUNCE_MS);
    await settle();
    expect(listCalls[listCalls.length - 1]).toEqual(jasmine.objectContaining({ search: 'firma', page: 1 }));
    expect(byTestId('print-image-empty')!.textContent).toContain('No hay imágenes que coincidan con «firma».');
  });
});
