import { of, throwError } from 'rxjs';

import { Product } from '../../interfaces';

import {
  PRODUCT_STATE_BUTTON_OPTIONS,
  ProductCreatePageComponent,
} from './product-create-page.component';
import {
  PRODUCT_DELETED_MESSAGE,
  ProductsService,
} from '../../services/products.service';

/**
 * QUI-1097 — «Archivado» = eliminado (regla de Rafael, 6-dic).
 *
 * Como dueño de tienda en Productos → Editar producto, quiero que el selector de estado nunca
 * ofrezca «Archivado» y que un producto eliminado no se abra para editar (por URL directa veo
 * «Este producto fue eliminado» y vuelvo al listado), para que eliminar solo se haga con la
 * opción Eliminar (baja de inventario, revisión de reservas y auditoría).
 */
describe('ProductCreatePageComponent · Archivado = eliminado (QUI-1097)', () => {
  it('the state selector offers only Activo and Inactivo, never Archivado', () => {
    expect(PRODUCT_STATE_BUTTON_OPTIONS.map((o) => o.value)).toEqual([
      'active',
      'inactive',
    ]);
    expect(PRODUCT_STATE_BUTTON_OPTIONS.map((o) => o.label)).toEqual([
      'Activo',
      'Inactivo',
    ]);
  });

  describe('opening a product by direct URL', () => {
    const build = (response: ReturnType<ProductsService['getProductById']>) => {
      const page = Object.create(ProductCreatePageComponent.prototype) as Record<string, unknown>;
      const toast = jasmine.createSpyObj('ToastService', ['error']);
      const router = jasmine.createSpyObj('Router', ['navigate']);
      const patchForm = jasmine.createSpy('patchForm');
      Object.assign(page, {
        attachedPhotos: [],
        productsService: { getProductById: () => response },
        toastService: toast,
        router,
        patchForm,
      });
      (page as unknown as { loadProduct(id: number): void }).loadProduct(5);
      return { toast, router, patchForm };
    };

    it('a deleted product (PROD_ARCHIVED_001) shows «Este producto fue eliminado» and goes back to the list', () => {
      const { toast, router, patchForm } = build(
        throwError(() => PRODUCT_DELETED_MESSAGE),
      );

      expect(toast.error).toHaveBeenCalledOnceWith('Este producto fue eliminado');
      expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/products']);
      expect(patchForm).not.toHaveBeenCalled();
    });

    it('an archived product returned by the server never opens the form either', () => {
      const { toast, router, patchForm } = build(
        of({ id: 5, state: 'archived' } as unknown as Product),
      );

      expect(toast.error).toHaveBeenCalledOnceWith('Este producto fue eliminado');
      expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/products']);
      expect(patchForm).not.toHaveBeenCalled();
    });

    it('any other load error keeps the generic message', () => {
      spyOn(console, 'error');
      const { toast, router } = build(throwError(() => 'Producto no encontrado'));

      expect(toast.error).toHaveBeenCalledOnceWith('Error al cargar el producto');
      expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/products']);
    });
  });

  it('if the product cannot be opened, goes back to the list with its filters (QUI-1331)', () => {
    const page = Object.create(ProductCreatePageComponent.prototype) as Record<string, unknown>;
    const router = jasmine.createSpyObj('Router', ['navigate']);
    Object.assign(page, {
      attachedPhotos: [],
      productsService: { getProductById: () => throwError(() => PRODUCT_DELETED_MESSAGE) },
      toastService: jasmine.createSpyObj('ToastService', ['error']),
      router,
      listBackQueryParams: { page: '3', search: 'pan' },
    });
    (page as unknown as { loadProduct(id: number): void }).loadProduct(5);

    expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/products'], {
      queryParams: { page: '3', search: 'pan' },
    });
  });

  it('ProductsService maps PROD_ARCHIVED_001 to «Este producto fue eliminado»', (done) => {
    spyOn(console, 'error');
    const service = Object.create(ProductsService.prototype) as {
      handleError(error: unknown): ReturnType<ProductsService['getProductById']>;
    };

    service
      .handleError({
        status: 404,
        error: { error_code: 'PROD_ARCHIVED_001', message: 'Este producto fue eliminado: …' },
      })
      .subscribe({
        error: (message: unknown) => {
          expect(message).toBe('Este producto fue eliminado');
          done();
        },
      });
  });
});
