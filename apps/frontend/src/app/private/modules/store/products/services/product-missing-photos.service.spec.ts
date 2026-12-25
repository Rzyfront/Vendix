import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { ImageUploadService } from '../../../../../shared/services/image-upload.service';
import { Product } from '../interfaces';
import { AttachedPhoto, ProductMissingPhotos } from './product-missing-photos.service';
import { PRODUCT_DELETED_MESSAGE, ProductsService } from './products.service';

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
    uploadFile = jasmine.createSpy('uploadFile').and.returnValue(of({ key: 'org/nueva.webp', url: signed('nueva') }));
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
    products.setVariantImage.and.returnValue(of(9));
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

  it('una foto dañada dice el motivo y no ofrece reintentar', async () => {
    uploadFile.and.returnValue(throwError(() => new HttpErrorResponse({
      status: 422, error: { error_code: 'UPLOAD_IMAGE_UNREADABLE_001' },
    })));
    missing.notify(5, [{ label: 'foto 2', image }]);
    await retry();
    expect(notice()).toBeUndefined();
    expect(toast.toasts().find((t) => t.title === 'No se agregó: foto 2')?.description).toContain('No pudimos leer esta foto');
  });

  it('sin permiso para cambiar el producto o la variante, tampoco', async () => {
    const denied = { error_code: 'AUTH_PERM_001', message: 'Permisos insuficientes' };
    products.updateProduct.and.returnValue(throwError(() => denied));
    products.setVariantImage.and.returnValue(throwError(() => denied));
    missing.notify(5, [
      { label: 'foto 2', image },
      { label: 'foto de Camisa Roja', image, variant: { id: 7, sku: 'ROJA', name: 'Camisa Roja' } },
    ]);
    await retry();
    expect(notice()).toBeUndefined();
    expect(toast.toasts().find((t) => t.title?.startsWith('No se agregó'))?.description)
      .toBe('No tienes permiso para cambiar las fotos del producto');
  });

  it('si la foto ya subió, reintentar de nuevo no la sube otra vez', async () => {
    products.updateProduct.and.returnValue(throwError(() => 'Error del servidor'));
    missing.notify(5, [{ label: 'foto 3', image }]);
    await retry();
    expect(notice()?.description).toBe('No subió: foto 3');

    products.updateProduct.and.returnValue(of({} as Product));
    await retry();
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(products.updateProduct).toHaveBeenCalledTimes(2);
    expect(notice()).toBeUndefined();
  });

  describe('avisa al editor abierto qué foto cambió', () => {
    let attached: AttachedPhoto[];
    beforeEach(() => {
      attached = [];
      missing.attached.subscribe((photo) => attached.push(photo));
    });

    it('reemplazo: dice cuál salió', async () => {
      missing.notify(5, [{ label: 'foto 1', image, replaces: signed('a', 1) }]);
      await retry();
      expect(attached).toEqual([
        { productId: 5, image: signed('nueva'), is_main: true, replaced: signed('a', 1) },
      ]);
    });

    it('agregada en lugar de la de una variante: esa sigue en el producto', async () => {
      missing.notify(5, [{ label: 'foto 3', image, replaces: signed('de-variante', 1) }]);
      await retry();
      expect(attached).toEqual([
        { productId: 5, image: signed('nueva'), is_main: false, replaced: undefined },
      ]);
    });

    it('variante: dice su foto nueva y la que salió', async () => {
      missing.notify(5, [{ label: 'foto de Camisa Roja', image, variant: { id: 7, sku: 'ROJA', name: 'Camisa Roja' } }]);
      await retry();
      expect(attached).toEqual([{
        productId: 5, image: signed('nueva'), is_main: false,
        replaced: signed('de-variante', 2), variant: { id: 7, image_id: 9 },
      }]);
    });

    it('la que ya había quedado puesta también se avisa', async () => {
      products.getProductById.and.returnValue(of({
        id: 5, product_images: [{ id: 8, image_url: signed('nueva', 2), is_main: true }],
      } as unknown as Product));
      missing.notify(5, [{ label: 'foto 1', image, replaces: signed('a', 1) }]);
      await retry();
      expect(products.updateProduct).not.toHaveBeenCalled();
      expect(attached).toEqual([
        { productId: 5, image: signed('nueva'), is_main: true, replaced: signed('a', 1) },
      ]);
    });

    it('si no se pudo poner, no avisa', async () => {
      products.updateProduct.and.returnValue(throwError(() => 'Error del servidor'));
      missing.notify(5, [{ label: 'foto 1', image }]);
      await retry();
      expect(attached).toEqual([]);
    });
  });

  describe('si reintentar no lo resuelve, dice por qué y no lo ofrece de nuevo', () => {
    const expectRejected = (title: string, description: string) => {
      expect(notice()).toBeUndefined();
      expect(toast.toasts()).toContain(jasmine.objectContaining({ title, description }));
    };

    it('el producto ya tiene 5 fotos', async () => {
      products.getProductById.and.returnValue(of({
        id: 5,
        product_images: [1, 2, 3, 4, 5].map((id) => ({ id, image_url: signed(`f${id}`), is_main: id === 1 })),
      } as unknown as Product));
      missing.notify(5, [{ label: 'foto 2', image }]);
      await retry();
      expect(products.updateProduct).not.toHaveBeenCalled();
      expectRejected('No se agregó: foto 2', 'El producto ya tiene 5 fotos');
    });

    it('la variante ya no existe', async () => {
      missing.notify(5, [{ label: 'foto de Azul', image, variant: { id: 99, sku: 'AZUL', name: 'Azul' } }]);
      await retry();
      expectRejected('No se agregó: foto de Azul', 'La variante ya no existe');
    });

    it('el producto fue eliminado', async () => {
      products.getProductById.and.returnValue(throwError(() => PRODUCT_DELETED_MESSAGE));
      missing.notify(5, [{ label: 'foto 1', image }, { label: 'foto 2', image }]);
      await retry();
      expectRejected('No se agregó: foto 1, foto 2', PRODUCT_DELETED_MESSAGE);
    });
  });
});
