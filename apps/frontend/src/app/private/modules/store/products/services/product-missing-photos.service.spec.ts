import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { ImageUploadService } from '../../../../../shared/services/image-upload.service';
import { Product } from '../interfaces';
import { ProductMissingPhotos } from './product-missing-photos.service';
import { ProductsService } from './products.service';

const image = `data:image/png;base64,${btoa('foto')}`;
const signed = (name: string, signature = 1) => `https://b.s3.amazonaws.com/org/${name}.webp?X-Amz-Signature=${signature}`;
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('ProductMissingPhotos', () => {
  let missing: ProductMissingPhotos;
  let toast: ToastService;
  let uploadFile: jasmine.Spy;
  let products: jasmine.SpyObj<ProductsService>;

  const notice = () => toast.toasts().find((t) => t.action && !t.leaving);
  const retry = async () => {
    notice()?.action?.onClick();
    await settled();
  };

  beforeEach(() => {
    uploadFile = jasmine.createSpy('uploadFile').and.returnValue(of({ key: 'org/nueva.webp', url: '' }));
    products = jasmine.createSpyObj<ProductsService>('ProductsService', ['getProductById', 'updateProduct', 'setVariantImage']);
    products.getProductById.and.returnValue(of({
      id: 5,
      product_images: [
        { id: 1, image_url: signed('a', 2), is_main: true },
        { id: 2, image_url: signed('b', 2), is_main: false },
        { id: 3, image_url: signed('de-variante', 2), is_main: false },
      ],
      product_variants: [{ id: 7, sku: 'ROJA', name: 'Camisa Roja', image_id: 3 }],
    } as unknown as Product));
    products.updateProduct.and.returnValue(of({} as Product));
    products.setVariantImage.and.returnValue(of(undefined));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ImageUploadService, useValue: { uploadFile } },
        { provide: ProductsService, useValue: products },
      ],
    });
    missing = TestBed.inject(ProductMissingPhotos);
    toast = TestBed.inject(ToastService);
  });

  it('sin fotos faltantes no dice nada', () => {
    missing.notify(5, []);
    expect(toast.toasts()).toEqual([]);
  });

  it('el aviso dice cuáles faltaron y no se cierra solo', () => {
    missing.notify(5, [{ label: 'foto 2', image }, { label: 'foto de Camisa Roja', image }]);
    expect(notice()).toEqual(jasmine.objectContaining({
      title: 'Producto guardado', description: 'No subió: foto 2, foto de Camisa Roja', duration: 0,
    }));
    expect(notice()?.action?.label).toBe('Reintentar');
  });

  it('reintentar agrega la foto y deja las demás, sin las de las variantes', async () => {
    missing.notify(5, [{ label: 'foto 1', image, is_main: true }]);
    await retry();
    expect(products.updateProduct).toHaveBeenCalledOnceWith(5, {
      images: [
        { image_url: signed('a', 2), is_main: false },
        { image_url: signed('b', 2), is_main: false },
        { image_url: 'org/nueva.webp', is_main: true },
      ],
    });
    expect(notice()).toBeUndefined();
  });

  it('la que reemplaza ocupa el lugar de la anterior aunque el enlace tenga otra firma', async () => {
    missing.notify(5, [{ label: 'foto 1', image, replaces: signed('a', 1) }]);
    await retry();
    expect(products.updateProduct).toHaveBeenCalledOnceWith(5, {
      images: [
        { image_url: 'org/nueva.webp', is_main: true },
        { image_url: signed('b', 2), is_main: false },
      ],
    });
  });

  it('la de una variante recién creada se pone solo a esa variante', async () => {
    missing.notify(5, [{ label: 'foto de Camisa Roja', image, variant: { sku: 'ROJA', name: 'Camisa Roja' } }]);
    await retry();
    expect(products.setVariantImage).toHaveBeenCalledOnceWith(5, 7, 'org/nueva.webp');
    expect(products.updateProduct).not.toHaveBeenCalled();
  });

  it('si vuelve a fallar, el producto no se toca y el aviso sigue', async () => {
    uploadFile.and.returnValue(throwError(() => new Error('sin internet')));
    missing.notify(5, [{ label: 'foto 2', image }]);
    await retry();
    expect(products.updateProduct).not.toHaveBeenCalled();
    expect(notice()?.description).toBe('No subió: foto 2');
  });
});
