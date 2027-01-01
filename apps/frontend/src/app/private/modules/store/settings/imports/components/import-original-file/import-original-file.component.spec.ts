import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { environment } from '../../../../../../../../environments/environment';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { importReviewProviders } from '../../pages/run/review/review.testing';
import { ImportOriginalFileComponent } from './import-original-file.component';

const READ = 'store:imports:archive:read';
const DELETE = 'store:imports:archive:delete';
const ORIGINAL = `${environment.apiUrl}/store/imports/imp_1/sources/7/original`;

const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** The browser reads the body of a failed download on its own time: wait for what it causes, not for a number of turns. */
const until = async (ready: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
};

/**
 * Como dueño de una tienda, en el resultado o en el historial, quiero bajar el
 * archivo que subí, y poder borrarlo para siempre si lo decido.
 */
describe('Archivo original (u5-04a, §18.2)', () => {
  let fixture: ComponentFixture<ImportOriginalFileComponent>;
  let http: HttpTestingController;
  let toast: jasmine.SpyObj<ToastService>;
  let downloaded: string[];

  const render = (permissions: string[], original?: 'kept' | 'deleted' | 'none'): void => {
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'success']);
    TestBed.configureTestingModule({
      imports: [ImportOriginalFileComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        ...importReviewProviders(() => permissions),
        { provide: ToastService, useValue: toast },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    downloaded = [];
    spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
      downloaded.push(this.download);
    });
    fixture = TestBed.createComponent(ImportOriginalFileComponent);
    fixture.componentRef.setInput('publicId', 'imp_1');
    fixture.componentRef.setInput('sources', [{ source_id: 7, file_name: 'siigo.xlsx', original }]);
    fixture.detectChanges();
  };
  const el = (): HTMLElement => fixture.nativeElement;
  const button = (label: string): HTMLButtonElement | undefined =>
    Array.from(el().querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent!.includes(label));
  const type = (value: string): void => {
    const input = el().querySelector('input')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };

  afterEach(() => http.verify());

  it('descarga el archivo con su nombre', () => {
    render([READ]);
    button('Descargar archivo original')!.click();
    const request = http.expectOne(ORIGINAL);
    expect(request.request.method).toBe('GET');
    request.flush(new Blob(['x']));
    expect(downloaded).toEqual(['siigo.xlsx']);
    expect(button('Eliminar archivo original')).toBeUndefined();
  });

  it('sin permiso no muestra nada', () => {
    render(['store:imports:use']);
    expect(el().textContent!.trim()).toBe('');
  });

  it('el dueño lo elimina solo si escribe ELIMINAR', async () => {
    render([READ, DELETE]);
    button('Eliminar archivo original')!.click();
    fixture.detectChanges();
    await settle();
    expect(el().textContent).toContain('¿Eliminar el archivo original?');
    expect(el().textContent).toContain('No se puede recuperar. Lo que ya cargaste no cambia');
    type('eliminar');
    button('Eliminar archivo')!.click();
    el().querySelector('form')!.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    expect(el().textContent).toContain('Escribe ELIMINAR tal como aparece');

    type('ELIMINAR');
    el().querySelector('form')!.dispatchEvent(new Event('submit'));
    const request = http.expectOne(ORIGINAL);
    expect(request.request.method).toBe('DELETE');
    expect(request.request.body).toEqual({ typed_confirmation: 'ELIMINAR' });
    request.flush({ success: true, data: { source_id: 7, deleted_at: '2026-12-25T00:00:00Z' } });
    fixture.detectChanges();
    expect(el().textContent).toContain('El archivo original ya se eliminó');
    expect(el().querySelector('button')).toBeNull();
  });

  it('si ya no está, lo dice con el motivo del servidor y no lo ofrece más', async () => {
    render([READ]);
    button('Descargar archivo original')!.click();
    const body = new Blob([
      JSON.stringify({ error_code: 'IMPORT_SOURCE_NOT_FOUND', message: 'El archivo original ya se eliminó.' }),
    ]);
    http.expectOne(ORIGINAL).flush(body, { status: 404, statusText: 'Not Found' });
    await until(() => fixture.componentInstance.missing({ source_id: 7, file_name: 'siigo.xlsx' }) !== '');
    fixture.detectChanges();
    expect(el().querySelector('[role="status"]')!.textContent).toContain('El archivo original ya se eliminó.');
    expect(button('Descargar archivo original')).toBeUndefined();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('sin copia según la importación: lo dice de entrada, sin ofrecerla', () => {
    render([READ, DELETE], 'deleted');
    expect(el().querySelector('[role="status"]')!.textContent).toContain('siigo.xlsx: El archivo original ya se eliminó');
    expect(el().querySelector('button')).toBeNull();
    fixture.componentRef.setInput('sources', [{ source_id: 7, file_name: 'siigo.xlsx', original: 'none' }]);
    fixture.detectChanges();
    expect(el().querySelector('[role="status"]')!.textContent).toContain('siigo.xlsx: No quedó copia de este archivo');
  });

  it('sin permiso de nómina dice por qué, no «intenta de nuevo»', async () => {
    render([READ], 'kept');
    button('Descargar archivo original')!.click();
    const message = 'Este archivo tiene datos de empleados o de nómina. Para descargarlo necesitas permiso para ver Nómina.';
    http
      .expectOne(ORIGINAL)
      .flush(new Blob([JSON.stringify({ error_code: 'SYS_FORBIDDEN_001', message })]), { status: 403, statusText: 'x' });
    await until(() => toast.error.calls.any());
    expect(toast.error).toHaveBeenCalledOnceWith(message);
  });

  it('una falla de red se puede reintentar', async () => {
    render([READ]);
    button('Descargar archivo original')!.click();
    http.expectOne(ORIGINAL).flush(new Blob([]), { status: 502, statusText: 'x' });
    await until(() => toast.error.calls.any());
    fixture.detectChanges();
    expect(toast.error).toHaveBeenCalledWith('No pudimos descargar el archivo; intenta de nuevo');
    expect(button('Descargar archivo original')!.disabled).toBeFalse();
  });

  it('antes de eliminarlo dice que sus filas guardadas siguen y lleva a donde se eliminan completas (u6-14)', () => {
    render([READ, DELETE]);
    button('Eliminar archivo original')!.click();
    fixture.detectChanges();
    const form = el().querySelector('[data-testid="delete-original"]')!;
    expect(form.textContent).toContain('las filas que guardamos en «Datos del sistema anterior» siguen ahí');
    expect(form.querySelector('[data-testid="delete-rows"]')!.getAttribute('href')).toMatch(/\/imports\/archive$/);
  });
});
