import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { ImageUploadService, UploadResult } from '../../../../../shared/services/image-upload.service';
import { ProductCreatePageComponent } from '../pages/product-create-page/product-create-page.component';
import { ProductImageUploads } from './product-image-uploads.service';

const photo = (n: number) => `data:image/png;base64,${btoa(`foto ${n}`)}`;
const turn = () => new Promise((resolve) => setTimeout(resolve));

describe('ProductImageUploads', () => {
  let uploads: ProductImageUploads;
  let sent: Subject<UploadResult>[];

  const finish = async (n: number, key: string) => {
    sent[n].next({ key, url: '' });
    sent[n].complete();
    await turn();
  };

  beforeEach(() => {
    sent = [];
    const uploadFile = () => {
      const answer = new Subject<UploadResult>();
      sent.push(answer);
      return answer;
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ProductImageUploads,
        { provide: ImageUploadService, useValue: { uploadFile } },
      ],
    });
    uploads = TestBed.inject(ProductImageUploads);
  });

  it('sube al elegir, de a dos, y al guardar entrega la clave', async () => {
    uploads.track(photo(1), photo(2), photo(3), 'https://s3/guardada.webp', null);
    uploads.track(photo(1));
    expect(sent.length).toBe(2);
    expect(uploads.status(photo(1))).toBe('uploading');
    expect(uploads.status('https://s3/guardada.webp')).toBeNull();

    await finish(0, 'k1');
    expect(sent.length).toBe(3);
    const reference = uploads.references();
    expect(reference(photo(1))).toBe('k1');
    expect(reference('https://s3/guardada.webp')).toBe('https://s3/guardada.webp');
  });

  it('si falla, guarda la foto completa; al reintentar, la clave', async () => {
    uploads.track(photo(1));
    sent[0].error(new Error('sin internet'));
    await turn();
    expect(uploads.status(photo(1))).toBe('failed');
    expect(uploads.references()(photo(1))).toBe(photo(1));

    uploads.retry(photo(1));
    await finish(1, 'k1');
    expect(uploads.references()(photo(1))).toBe('k1');
  });

  it('la misma foto en producto y variante no comparte archivo', async () => {
    uploads.track(photo(1));
    await finish(0, 'k1');
    const reference = uploads.references();
    expect([reference(photo(1)), reference(photo(1))]).toEqual(['k1', photo(1)]);
  });

  it('guardar espera solo las fotos que se van a guardar', async () => {
    uploads.track(photo(1), photo(2), photo(3));
    let ready = false;
    void uploads.settle([photo(1), photo(3)]).then(() => (ready = true));
    await finish(0, 'k1');
    expect(ready).toBeFalse();
    await finish(2, 'k3');
    expect(ready).toBeTrue();
    expect(uploads.status(photo(2))).toBe('uploading');
  });

  it('la página espera la subida y después envía el producto', async () => {
    uploads.track(photo(1));
    const page = Object.create(ProductCreatePageComponent.prototype);
    const sendProduct = jasmine.createSpy('sendProduct');
    Object.assign(page, {
      imageUploads: uploads,
      imageUrls: [photo(1)],
      hasVariants: false,
      isSubmitting: Object.assign(() => false, { set: () => undefined }),
      productForm: { markAllAsTouched: () => undefined },
      collectSaveRequirements: () => [],
      applyIngredientRetailControls: () => undefined,
      toastService: { info: () => undefined },
      sendProduct,
    });
    page.onSubmit();
    expect(sendProduct).not.toHaveBeenCalled();
    await finish(0, 'k1');
    expect(sendProduct).toHaveBeenCalledTimes(1);
  });
});
