import { signal } from '@angular/core';
import { of, throwError } from 'rxjs';
import { PosProductSelectionComponent } from './pos-product-selection.component';

/**
 * QUI-1315 · Como cajero en el POS (celular o computador), quiero ver arriba de
 * los productos las categorías que más vende la tienda, en una fila compacta,
 * para filtrar con un toque con el mismo filtro de categoría del botón Filtros.
 */
describe('PosProductSelectionComponent — categorías principales (QUI-1315)', () => {
  const ALL = { id: '', name: 'Todos', icon: 'grid' };
  // Lo que trae `GET /store/categories` (primeras 10, orden normal).
  const listed = [
    { id: '1', name: 'Aseo', icon: 'tag' },
    { id: '2', name: 'Bebidas', icon: 'tag' },
    { id: '3', name: 'Carnes', icon: 'tag' },
  ];

  function build(topResponse: () => unknown): any {
    const c = Object.create(PosProductSelectionComponent.prototype);
    const getTopSellingCategories = jasmine
      .createSpy('getTopSellingCategories')
      .and.callFake(topResponse);
    Object.assign(c, {
      destroyRef: { onDestroy: () => () => {} },
      categoriesService: { getTopSellingCategories },
      categories: signal([ALL, ...listed]),
      selectedCategory: signal(ALL),
      brands: signal([{ id: '' }]),
      selectedBrand: signal({ id: '' }),
      filterValues: signal({}),
      sortBy: signal('price_asc'),
      topCategoryPills: signal([]),
      topCategoriesStatus: signal('loading'),
      filterProducts: jasmine.createSpy('filterProducts'),
    });
    c.categoryPills = () => c.resolveCategoryPills();
    return c;
  }

  it('pide todas las categorías principales (sin límite) y las muestra en el orden de ventas, tras «Todos»', () => {
    const c = build(() =>
      of([
        { id: 40, name: 'Pollo', product_count: 3 },
        { id: 2, name: 'Bebidas', product_count: 9 },
      ]),
    );
    c.loadTopCategories();
    expect(c.categoriesService.getTopSellingCategories).toHaveBeenCalledWith();
    expect(c.topCategoriesStatus()).toBe('ready');
    expect(c.categoryPills()).toEqual([
      { id: '', name: 'Todos' },
      { id: '40', name: 'Pollo' },
      { id: '2', name: 'Bebidas' },
    ]);
  });

  it('mientras cargan solo está «Todos»', () => {
    const c = build(() => of([]));
    expect(c.topCategoriesStatus()).toBe('loading');
    expect(c.categoryPills()).toEqual([{ id: '', name: 'Todos' }]);
  });

  it('muestra las 12 categorías principales cuando la tienda tiene más de 10', () => {
    const top = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      name: `Cat ${i + 1}`,
      product_count: 12 - i,
    }));
    const c = build(() => of(top));
    c.loadTopCategories();
    expect(c.categoriesService.getTopSellingCategories).toHaveBeenCalledWith();
    const pills = c.categoryPills();
    expect(pills.length).toBe(13);
    expect(pills[0]).toEqual({ id: '', name: 'Todos' });
    expect(pills[12]).toEqual({ id: '12', name: 'Cat 12' });
  });

  it('si fallan, la barra sigue con todas las categorías de la tienda en su orden normal', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: String(i + 1),
      name: `Cat ${i + 1}`,
      icon: 'tag',
    }));
    const c = build(() => throwError(() => new Error('boom')));
    c.categories.set([ALL, ...many]);
    c.loadTopCategories();
    expect(c.topCategoriesStatus()).toBe('error');
    const pills = c.categoryPills();
    expect(pills.length).toBe(13);
    expect(pills[0]).toEqual({ id: '', name: 'Todos' });
    expect(pills.slice(1).map((p: { id: string }) => p.id)).toEqual([
      '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12',
    ]);
  });

  it('tocar una categoría principal escribe el mismo category_id que el botón Filtros', () => {
    const c = build(() => of([{ id: 2, name: 'Bebidas', product_count: 9 }]));
    c.loadTopCategories();
    c.onCategoryPillSelected('2');
    expect(c.selectedCategory().id).toBe('2');
    expect(c.filterValues()).toEqual({ category_id: '2' });
    expect(c.filterProducts).toHaveBeenCalled();
  });

  it('filtra aunque la categoría principal no esté entre las 10 que lista el menú', () => {
    const c = build(() => of([{ id: 40, name: 'Pollo', product_count: 3 }]));
    c.loadTopCategories();
    c.onCategoryPillSelected('40');
    expect(c.selectedCategory()).toEqual(
      jasmine.objectContaining({ id: '40', name: 'Pollo' }),
    );
    expect(c.filterValues()).toEqual({ category_id: '40' });
  });

  it('si luego se cambia otra opción de Filtros, conserva esa categoría principal', () => {
    const c = build(() => of([{ id: 40, name: 'Pollo', product_count: 3 }]));
    c.loadTopCategories();
    c.onCategoryPillSelected('40');
    c.onOptionsFilterChange({ category_id: '40', brand_id: '' });
    expect(c.selectedCategory().id).toBe('40');
  });

  // La barra emite '' tanto al tocar «Todos» como al tocar otra vez la
  // categoría elegida (ver pos-category-pills.component.spec.ts).
  it('«Todos» (o tocar otra vez la categoría elegida) quita la categoría del filtro', () => {
    const c = build(() => of([{ id: 2, name: 'Bebidas', product_count: 9 }]));
    c.loadTopCategories();
    c.onCategoryPillSelected('2');
    c.onCategoryPillSelected('');
    expect(c.selectedCategory().id).toBe('');
    expect(c.filterValues()).toEqual({});
  });
});
