import { signal } from '@angular/core';
import { ReplaySubject } from 'rxjs';
import { Product } from '../../interfaces';
import { AttachedPhoto, MissingPhoto } from '../../services/product-missing-photos.service';
import { PhotoReferences } from '../../services/product-image-uploads.service';
import { ProductCreatePageComponent } from './product-create-page.component';

/**
 * Como dueño que edita un producto, quiero que «Reintentar» con el editor
 * abierto cambie también la foto en pantalla, para que el siguiente guardado no
 * deje una foto rota ni borre la que acaba de subir.
 *
 * Se prueban los métodos reales de la página sin montarla.
 */
interface Page {
  imageUrls: string[];
  replacedImages: (string[] | undefined)[];
  mainImageIndex: number;
  imagesTouched: { (): boolean };
  generatedVariants: { id?: number; image_url?: string; image_id?: number; previous_images?: string[]; saved_image_id?: number }[];
  isRequirementsModalOpen: { (): boolean };
  onPhotoAttached(photo: AttachedPhoto): void;
  loadProduct(id: number): void;
  photosPayload(reference: PhotoReferences, missing: MissingPhoto[]): { image_url: string; is_main: boolean }[];
  leaveAfterSave(): void;
  explainNotSaved(requirements: { id: string; label: string; reason: string; severity: string }[]): void;
}

const signed = (name: string, signature = 1) => `https://b.s3.amazonaws.com/org/${name}.webp?X-Amz-Signature=${signature}`;
const draft = 'data:image/png;base64,Zm90bw==';

describe('ProductCreatePageComponent · foto reintentada con el editor abierto', () => {
  let toast: jasmine.SpyObj<{ error(message: string, options: object): void }>;

  const build = (state: object = {}): Page => {
    toast = jasmine.createSpyObj('ToastService', ['error']);
    return Object.assign(Object.create(ProductCreatePageComponent.prototype) as object, {
      productId: 5,
      imageUrls: [signed('a'), signed('b')],
      imageIds: [1, 2],
      replacedImages: [],
      attachedPhotos: [],
      mainImageIndex: 0,
      generatedVariants: [],
      imagesTouched: signal(false),
      imageListVersion: signal(0),
      saveRequirements: signal([]),
      isRequirementsModalOpen: signal(false),
      destroyRef: { destroyed: false },
      toastService: toast,
      ...state,
    }) as unknown as Page;
  };
  const attached = (photo: Partial<AttachedPhoto> = {}): AttachedPhoto => ({
    productId: 5, image: signed('nueva'), is_main: false, ...photo,
  });
  /** Todas ya guardadas, salvo la recortada aquí, que no subió. */
  const reference: PhotoReferences = (image, previous = []) =>
    image === draft
      ? { value: previous[0] ?? null, missing: true, saved: true }
      : { value: image, missing: false, saved: true };

  it('el siguiente guardado envía la nueva y no el enlace viejo', () => {
    const page = build();
    page.onPhotoAttached(attached({ is_main: true, replaced: signed('a', 2) }));
    page.imageUrls.push(signed('otra'));
    expect(page.photosPayload(reference, []).map((image) => image.image_url)).toEqual([
      signed('nueva'), signed('b'), signed('otra'),
    ]);
    expect(page.mainImageIndex).toBe(0);
    expect(page.imagesTouched()).toBeFalse();
  });

  it('la agregada aparece al final, una sola vez, y como principal si lo era', () => {
    const page = build();
    page.onPhotoAttached(attached({ is_main: true }));
    page.onPhotoAttached(attached({ image: signed('nueva', 2), is_main: true }));
    expect(page.imageUrls).toEqual([signed('a'), signed('b'), signed('nueva')]);
    expect(page.mainImageIndex).toBe(2);
  });

  it('si la persona ya la recortó otra vez, queda como respaldo', () => {
    const page = build({ imageUrls: [draft, signed('b')], replacedImages: [[signed('a')]] });
    page.onPhotoAttached(attached({ replaced: signed('a', 2) }));
    expect(page.imageUrls).toEqual([draft, signed('b')]);
    expect(page.photosPayload(reference, [])[0].image_url).toBe(signed('nueva'));
  });

  it('ignora la foto de otro producto', () => {
    const page = build();
    page.onPhotoAttached(attached({ productId: 6 }));
    expect(page.imageUrls).toEqual([signed('a'), signed('b')]);
  });

  it('la de una variante cambia en la variante y en la galería, sin tocar las demás', () => {
    const other = { id: 8, image_url: signed('c'), image_id: 4 };
    const page = build({ generatedVariants: [{ id: 7, image_url: signed('b'), image_id: 2 }, other] });
    page.onPhotoAttached(attached({ replaced: signed('b', 2), variant: { id: 7, image_id: 9 } }));
    expect(page.generatedVariants).toEqual([{ id: 7, image_url: signed('nueva'), image_id: 9 }, other]);
    expect(page.imageUrls).toEqual([signed('a'), signed('nueva')]);
  });

  it('la foto nueva que la persona ya eligió para la variante se respeta', () => {
    const page = build({ generatedVariants: [{ id: 7, image_url: draft, previous_images: [signed('b')], saved_image_id: 2 }] });
    page.onPhotoAttached(attached({ replaced: signed('b', 2), variant: { id: 7, image_id: 9 } }));
    expect(page.generatedVariants).toEqual([
      { id: 7, image_url: draft, previous_images: [signed('nueva')], saved_image_id: 9 },
    ]);
  });

  it('si llega mientras el producto carga, no se pierde con la respuesta vieja', () => {
    const response = new ReplaySubject<Product>(1);
    const page = build({
      imageUrls: [],
      productsService: { getProductById: () => response },
      patchForm(this: Page) { this.imageUrls = [signed('a'), signed('b')]; },
      applyIntakeDraft: () => undefined,
      loadSerialSummary: () => undefined,
      ...Object.fromEntries(
        ['loadedCostSource', 'savedServicePricingType', 'lodgingUnitType', 'bookingStations', 'productMinStockLevel', 'onlinePurchaseProduct', 'productLoaded']
          .map((name) => [name, signal<unknown>(null)]),
      ),
    });
    page.loadProduct(5);
    page.onPhotoAttached(attached({ replaced: signed('a', 2) }));
    response.next({ id: 5 } as Product);
    expect(page.imageUrls).toEqual([signed('nueva'), signed('b')]);
  });

  describe('si no se pudo guardar', () => {
    const requirement = { id: 'x', label: 'Nombre', reason: 'Escribe el nombre.', severity: 'error' };

    it('con la página abierta lo explica en el modal', () => {
      const page = build();
      page.explainNotSaved([requirement]);
      expect(page.isRequirementsModalOpen()).toBeTrue();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('con la página cerrada lo dice en un aviso que no se cierra solo', () => {
      const page = build({ destroyRef: { destroyed: true } });
      page.explainNotSaved([requirement]);
      expect(page.isRequirementsModalOpen()).toBeFalse();
      expect(toast.error).toHaveBeenCalledOnceWith('Escribe el nombre.', {
        title: 'El producto no se guardó', duration: 0,
      });
    });
  });

  it('al terminar de guardar vuelve a la lista solo si la página sigue abierta', () => {
    const router = jasmine.createSpyObj('Router', ['navigate']);
    build({ router, destroyRef: { destroyed: true } }).leaveAfterSave();
    expect(router.navigate).not.toHaveBeenCalled();
    build({ router }).leaveAfterSave();
    expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/products'], { queryParams: { page: 1 } });
  });
});
