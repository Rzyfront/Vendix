import { of, throwError } from 'rxjs';
import { ImageUploadService } from '../../../../../../shared/services/image-upload.service';
import { referenceImagesToSend } from './ad-reference-images';

const photo = `data:image/png;base64,${btoa('foto')}`;
const qr = `data:image/png;base64,${btoa('qr')}`;

describe('referenceImagesToSend', () => {
  let uploadFile: jasmine.Spy;
  let uploader: ImageUploadService;

  beforeEach(() => {
    uploadFile = jasmine.createSpy('uploadFile').and.returnValue(of({ key: 'org/anuncios/foto.webp', url: 'https://x' }));
    uploader = { uploadFile } as unknown as ImageUploadService;
  });

  it('la foto agregada sube antes y no viaja completa; el QR y las de la tienda van tal cual', async () => {
    const sent = await referenceImagesToSend(
      [
        { image_base64: photo, source_type: 'uploaded', label: 'Recurso 1' },
        { image_base64: qr, source_type: 'qr_store', label: 'QR tienda' },
        { image_url: 'org/logo.webp', source_type: 'store_logo', label: 'Logo' },
      ],
      uploader,
      new Map(),
    );
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(uploadFile.calls.mostRecent().args[1]).toBe('marketing_ads');
    expect(JSON.stringify(sent)).not.toContain(photo);
    expect(sent.map((s) => s.image_url ?? s.image_base64)).toEqual(['org/anuncios/foto.webp', qr, 'org/logo.webp']);
    expect(sent.map((s) => s.label)).toEqual(['Recurso 1', 'QR tienda', 'Logo']);
  });

  it('al reintentar no sube otra vez la que ya subió', async () => {
    const other = `data:image/png;base64,${btoa('otra')}`;
    const references = [photo, other].map((image_base64) => ({ image_base64, source_type: 'uploaded' }));
    const uploaded = new Map<string, string>();
    uploadFile.and.returnValues(of({ key: 'a', url: '' }), throwError(() => new Error('sin internet')), of({ key: 'b', url: '' }));
    await expectAsync(referenceImagesToSend(references, uploader, uploaded)).toBeRejectedWithError('sin internet');
    const sent = await referenceImagesToSend(references, uploader, uploaded);
    expect(sent.map((s) => s.image_url)).toEqual(['a', 'b']);
    expect(uploadFile).toHaveBeenCalledTimes(3);
  });
});
