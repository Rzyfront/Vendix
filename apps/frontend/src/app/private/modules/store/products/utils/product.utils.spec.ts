import { ProductUtils } from './product.utils';

/** Slug de producto: un nombre corto no puede dejar un slug de 1-2 letras que el backend rechaza. */
describe('ProductUtils slug', () => {
  it('keeps normalizing names as before', () => {
    expect(ProductUtils.generateSlug('Café Especial  500g')).toBe('cafe-especial-500g');
    expect(ProductUtils.generateSlug('  Ñandú!! ')).toBe('nandu');
  });

  it('completes short slugs to at least 3 characters', () => {
    expect(ProductUtils.generateProductSlug('A')).toBe('a-producto');
    expect(ProductUtils.generateProductSlug('TV')).toBe('tv-producto');
    expect(ProductUtils.generateProductSlug('#1')).toBe('1-producto');
  });

  it('uses «producto» when the name leaves nothing usable', () => {
    expect(ProductUtils.generateProductSlug('¡¿?!')).toBe('producto');
    expect(ProductUtils.ensureMinSlugLength('')).toBe('producto');
  });

  it('does not touch slugs that already have 3 or more characters', () => {
    expect(ProductUtils.generateProductSlug('Pan')).toBe('pan');
    expect(ProductUtils.generateProductSlug('Camisa azul')).toBe('camisa-azul');
    expect(ProductUtils.ensureMinSlugLength('abc')).toBe('abc');
  });

  it('always returns a slug the form validator accepts', () => {
    for (const name of ['A', 'TV', '#1', '¡¿?!', 'Ñ', 'Camisa azul']) {
      const slug = ProductUtils.generateProductSlug(name);
      expect(slug).toMatch(/^[a-z0-9-]+$/);
      expect(slug.length).toBeGreaterThanOrEqual(3);
    }
  });
});
