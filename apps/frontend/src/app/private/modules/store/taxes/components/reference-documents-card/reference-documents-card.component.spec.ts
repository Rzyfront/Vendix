import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { StoreOfficialFiscalService } from '../../../../../../shared/official-fiscal/store-official-fiscal.service';
import { ReferenceDocumentsCardComponent } from './reference-documents-card.component';

describe('ReferenceDocumentsCardComponent (QUI-1208)', () => {
  const pdf = {
    id: 4,
    title: 'Tabla de retención 2026',
    source: 'DIAN',
    year: 2026,
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_until: null,
    file_name: 'tabla.pdf',
    size_bytes: 2048,
  };

  const setup = async (documents: unknown) => {
    const api = {
      getDocuments: jasmine.createSpy('getDocuments').and.returnValue(documents),
      getDownload: jasmine
        .createSpy('getDownload')
        .and.returnValue(of({ file_name: 'tabla.pdf', url: 'https://s3/firmado' })),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOfficialFiscalService, useValue: api },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, f: string) => f } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
      ],
    });
    const fixture = TestBed.createComponent(ReferenceDocumentsCardComponent);
    await fixture.whenStable();
    return { fixture, api, host: fixture.nativeElement as HTMLElement };
  };

  it('la tienda ve el documento y lo descarga con el enlace temporal', async () => {
    const open = spyOn(window, 'open');
    const { host, api } = await setup(of([pdf]));
    expect(host.textContent).toContain('Tabla de retención 2026');
    expect(host.textContent).toContain('DIAN · 2026 · Desde 1/1/2026 · PDF · 2 KB');
    host.querySelector('button')!.click();
    expect(api.getDownload).toHaveBeenCalledOnceWith(4);
    expect(open).toHaveBeenCalledOnceWith('https://s3/firmado', '_blank', 'noopener');
  });

  it('sin documentos publicados no ocupa la pantalla', async () => {
    const { host } = await setup(of([]));
    expect(host.textContent!.trim()).toBe('');
  });

  it('si no cargan, lo dice y deja reintentar', async () => {
    const { host, api } = await setup(throwError(() => new Error('x')));
    expect(host.textContent).toContain('No se pudieron cargar');
    host.querySelector('button')!.click();
    expect(api.getDocuments).toHaveBeenCalledTimes(2);
  });
});
