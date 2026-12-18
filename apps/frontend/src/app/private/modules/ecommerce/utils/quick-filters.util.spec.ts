import {
  activeQuickFilterCategoryId,
  quickFiltersEnabled,
} from './quick-filters.util';

describe('quick-filters.util (QUI-1292)', () => {
  describe('quickFiltersEnabled', () => {
    it('está apagada por defecto (sin config, sin clave o con otro valor)', () => {
      expect(quickFiltersEnabled(null)).toBe(false);
      expect(quickFiltersEnabled(undefined)).toBe(false);
      expect(quickFiltersEnabled({})).toBe(false);
      expect(quickFiltersEnabled({ ecommerce: {} })).toBe(false);
      expect(quickFiltersEnabled({ ecommerce: { catalog: {} } })).toBe(false);
      expect(
        quickFiltersEnabled({ ecommerce: { catalog: { enable_quick_filters: false } } }),
      ).toBe(false);
      expect(
        quickFiltersEnabled({ ecommerce: { catalog: { enable_quick_filters: 'true' } } }),
      ).toBe(false);
    });

    it('solo un true explícito la enciende', () => {
      expect(
        quickFiltersEnabled({ ecommerce: { catalog: { enable_quick_filters: true } } }),
      ).toBe(true);
    });
  });

  describe('activeQuickFilterCategoryId', () => {
    it('marca la categoría de la vista de productos con cualquiera de sus parámetros', () => {
      expect(activeQuickFilterCategoryId('/catalog?category=7')).toBe('7');
      expect(activeQuickFilterCategoryId('/catalog?category_ids=7')).toBe('7');
      expect(activeQuickFilterCategoryId('/catalog?category_id=7')).toBe('7');
      expect(activeQuickFilterCategoryId('/catalog/?search=x&category_ids=7#top')).toBe('7');
    });

    it('no marca nada fuera de la vista de productos, sin filtro o con varias categorías', () => {
      expect(activeQuickFilterCategoryId('/')).toBeNull();
      expect(activeQuickFilterCategoryId('/ofertas?category=7')).toBeNull();
      expect(activeQuickFilterCategoryId('/catalog')).toBeNull();
      expect(activeQuickFilterCategoryId('/catalog?category_ids=7,8')).toBeNull();
      expect(activeQuickFilterCategoryId('/catalog?category=abc')).toBeNull();
    });
  });
});
