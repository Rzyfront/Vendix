import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ImageUploadService } from '../../services/image-upload.service';
import { photoFile } from '../../utils/testing-photo';
import { ToastService } from '../toast/toast.service';
import { ImageSourceModalComponent } from './image-source-modal.component';

describe('ImageSourceModalComponent · lectura de fotos', () => {
  const preview = 'data:image/webp;base64,UklGRg==';
  let getImagePreview: jasmine.Spy;
  let toast: jasmine.SpyObj<ToastService>;

  async function choose(file: File): Promise<ImageSourceModalComponent> {
    const modal = TestBed.createComponent(ImageSourceModalComponent).componentInstance;
    await modal.onFileSelect({ target: { files: [file], value: '' } } as unknown as Event);
    return modal;
  }

  beforeEach(() => {
    getImagePreview = jasmine.createSpy('getImagePreview').and.returnValue(of({ dataUrl: preview }));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ImageUploadService, useValue: { getImagePreview } },
        { provide: ToastService, useValue: toast },
      ],
    });
  });

  it('una foto normal pasa al recorte sin ir al servidor', async () => {
    const modal = await choose(await photoFile(60, 40));
    expect(modal.stage()).toBe('crop');
    expect(modal.queue()[0].dataUrl).toMatch(/^data:image\/jpeg/);
    expect(getImagePreview).not.toHaveBeenCalled();
  });

  it('la que el navegador no lee (TIFF sin tipo) la convierte el servidor', async () => {
    const modal = await choose(new File(['II*'], 'foto.tiff'));
    expect(modal.stage()).toBe('crop');
    expect(modal.queue()[0].dataUrl).toBe(preview);
  });

  it('si tampoco el servidor puede, lo dice y deja elegir otra', async () => {
    getImagePreview.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 422, error: { error_code: 'UPLOAD_IMAGE_UNREADABLE_001' } })),
    );
    const modal = await choose(new File(['II*'], 'foto.tiff', { type: 'image/tiff' }));
    expect(modal.stage()).toBe('select');
    expect(toast.error).toHaveBeenCalledOnceWith(
      'No pudimos leer esta foto. Guárdala como JPG o PNG y vuelve a intentarlo.',
    );
  });
});
