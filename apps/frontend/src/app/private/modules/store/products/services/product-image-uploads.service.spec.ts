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
    expect(reference(photo(1))).toEqual({ value: 'k1', missing: false, saved: false });
    expect(reference('https://s3/guardada.webp')).toEqual({
      value: 'https://s3/guardada.webp', missing: false, saved: true,
    });
  });

  it('si falla, nunca entrega la foto completa; al reintentar, la clave', async () => {
    uploads.track(photo(1));
    sent[0].error(new Error('sin internet'));
    await turn();
    expect(uploads.status(photo(1))).toBe('failed');
    expect(uploads.isReady([photo(1)])).toBeTrue();
    expect(uploads.references()(photo(1))).toEqual({ value: null, missing: true, saved: false });

    uploads.retry(photo(1));
    await finish(1, 'k1');
    expect(uploads.references()(photo(1)).value).toBe('k1');
  });

  it('si falla la que reemplaza a otra, entrega la que ya tenía', async () => {
    const saved = 'https://s3/guardada.webp';
    uploads.track(photo(1), photo(2));
    await finish(0, 'k1');
    sent[1].error(new Error('sin internet'));
    await turn();
    expect(uploads.references()(photo(2), [saved])).toEqual({ value: saved, missing: true, saved: true });
    // Un ajuste anterior que sí subió es más reciente que la guardada.
    expect(uploads.references()(photo(2), [photo(1), saved])).toEqual({ value: 'k1', missing: true, saved: false });
  });

  it('la misma foto en producto y variante sube una copia para cada uno', async () => {
    uploads.track(photo(1));
    await finish(0, 'k1');
    const twice = [photo(1), photo(1)];
    expect(uploads.isReady(twice)).toBeFalse();
    const ready = uploads.settle(twice);
    await finish(1, 'k2');
    await ready;
    const reference = uploads.references();
    expect(twice.map((image) => reference(image).value)).toEqual(['k1', 'k2']);
    expect(sent.length).toBe(2);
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

  it('salir de la página mientras se guarda no corta las fotos de ese guardado', async () => {
    uploads.track(photo(1), photo(2));
    const ready = uploads.settle([photo(1)]);
    TestBed.resetTestingModule();
    expect(sent.map((s) => s.observed)).toEqual([true, true]);
    await finish(0, 'k1');
    await ready;
    expect(uploads.references()(photo(1)).value).toBe('k1');
    // La que no se iba a guardar ya no hace falta.
    expect(sent[1].observed).toBeFalse();
  });

  it('salir de la página sin guardar corta las subidas', () => {
    uploads.track(photo(1));
    TestBed.resetTestingModule();
    expect(sent[0].observed).toBeFalse();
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
      bookingStations: () => [],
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

  describe('lo que envía la página al guardar', () => {
    const saved = 'https://s3/guardada.webp?firma=1';

    /** La página real, sin montarla: solo sus fotos. */
    const page = (fields: object) =>
      Object.assign(Object.create(ProductCreatePageComponent.prototype), {
        imageUploads: uploads,
        replacedImages: [],
        mainImageIndex: 0,
        imageIds: [],
        ...fields,
      });

    const fail = async (n: number) => {
      sent[n].error(new Error('sin internet'));
      await turn();
    };

    it('el producto va sin la foto nueva que falló y dice cuál faltó', async () => {
      uploads.track(photo(1), photo(2));
      await finish(0, 'k1');
      await fail(1);
      const missing: unknown[] = [];
      const images = page({ imageUrls: [photo(1), photo(2)] }).photosPayload(uploads.references(), missing);
      expect(images).toEqual([{ image_url: 'k1', is_main: true }]);
      expect(missing).toEqual([{ label: 'foto 2', image: photo(2), is_main: false, replaces: undefined }]);
    });

    it('la que reemplaza a una guardada y falla no la pierde', async () => {
      const form = page({ imageUrls: [saved], imageIds: [9] });
      form.replaceImage(0, photo(1));
      uploads.track(photo(1));
      await fail(0);
      const missing: { replaces?: string }[] = [];
      expect(form.photosPayload(uploads.references(), missing)).toEqual([{ image_url: saved, is_main: true }]);
      expect(missing[0].replaces).toBe(saved);
    });

    it('una variante conserva su foto si la nueva falla, y la cambia si sube', async () => {
      const variant = { sku: 'ROJA', name: 'Camisa Roja', id: 7, image_url: saved, image_id: 31 };
      const form = page({});
      form.replaceVariantImage(variant, photo(1));
      await fail(0);
      const missing: unknown[] = [];
      expect(form.variantPhotoPayload(variant, uploads.references(), missing)).toEqual({
        image_id: 31, variant_image_url: undefined,
      });
      expect(missing).toEqual([
        { label: 'foto de Camisa Roja', image: photo(1), variant: { id: 7, sku: 'ROJA', name: 'Camisa Roja' } },
      ]);

      uploads.retry(photo(1));
      await finish(1, 'k1');
      expect(form.variantPhotoPayload(variant, uploads.references(), [])).toEqual({
        image_id: null, variant_image_url: 'k1',
      });
    });

    it('sin cambios de foto, la variante se envía como siempre', () => {
      const form = page({});
      expect(form.variantPhotoPayload({ image_url: saved, image_id: 31 }, uploads.references(), [])).toEqual({
        image_id: 31, variant_image_url: undefined,
      });
      expect(form.variantPhotoPayload({}, uploads.references(), [])).toEqual({
        image_id: null, variant_image_url: null,
      });
    });
  });
});
