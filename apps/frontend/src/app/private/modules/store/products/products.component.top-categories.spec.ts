import { signal } from '@angular/core';
import { of } from 'rxjs';
import { ProductsComponent } from './products.component';

/**
 * QUI-1315 — la lista de Productos pide todas las categorías principales de la
 * tienda (sin el tope de 8 que dejaba el filtro incompleto).
 */
describe('ProductsComponent — categorías principales (QUI-1315)', () => {
  function build(topResponse: () => unknown): any {
    const getTopSellingCategories = jasmine
      .createSpy('getTopSellingCategories')
      .and.callFake(topResponse);
    const c = Object.create(ProductsComponent.prototype);
    Object.assign(c, {
      destroyRef: { onDestroy: () => () => {} },
      categoriesService: { getTopSellingCategories },
      topCategories: signal([]),
      topCategoriesStatus: signal('loading'),
    });
    return c;
  }

  it('pide las categorías principales sin límite y pinta las 12 que devuelve la tienda', () => {
    const top = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      name: `Cat ${i + 1}`,
      product_count: 12 - i,
    }));
    const c = build(() => of(top));

    c.loadTopCategories();

    expect(c.categoriesService.getTopSellingCategories).toHaveBeenCalledWith();
    expect(c.topCategoriesStatus()).toBe('ready');
    expect(c.topCategories().length).toBe(12);
    expect(c.topCategories()[11]).toEqual({
      id: 12,
      name: 'Cat 12',
      product_count: 1,
    });
  });
});
