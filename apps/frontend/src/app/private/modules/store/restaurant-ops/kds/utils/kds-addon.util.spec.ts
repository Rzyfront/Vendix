import {
  addonRecipeScale,
  formatAddonQuantity,
  scaleRecipeComponentQty,
} from './kds-addon.util';

/** QUI-1000 — reglas puras de las adiciones en el KDS. */
describe('kds-addon.util (QUI-1000)', () => {
  describe('formatAddonQuantity', () => {
    it('muestra cantidad y unidad, incluidas las fraccionarias', () => {
      expect(formatAddonQuantity(250, 'g')).toBe('×250 g');
      expect(formatAddonQuantity(0.5, 'kg')).toBe('×0.5 kg');
      expect(formatAddonQuantity(1, 'kg')).toBe('×1 kg');
      expect(formatAddonQuantity(2, null)).toBe('×2');
      expect(formatAddonQuantity(0.5, null)).toBe('×0.5');
    });

    it('omite solo «×1» sin unidad', () => {
      expect(formatAddonQuantity(1, null)).toBeNull();
      expect(formatAddonQuantity(1, '  ')).toBeNull();
    });

    it('limpia ruido de coma flotante y valores no numéricos', () => {
      expect(formatAddonQuantity(0.1 * 3, 'kg')).toBe('×0.3 kg');
      expect(formatAddonQuantity('abc', 'g')).toBeNull();
    });
  });

  describe('addonRecipeScale + scaleRecipeComponentQty', () => {
    it('Ganache 250 g sobre receta de 1000 g: 500 g de chocolate → 125', () => {
      const scale = addonRecipeScale(250, 'g', 1000, 'g', null);
      expect(scale).toEqual({ kind: 'scaled', factor: 0.25 });
      expect(scaleRecipeComponentQty(500, scale)).toBe(125);
    });

    it('redondea a 2 decimales sin ceros de cola', () => {
      const scale = addonRecipeScale(100, 'g', 300, 'g', null);
      expect(scaleRecipeComponentQty(10, scale)).toBe(3.33);
      expect(scaleRecipeComponentQty('500.0000', addonRecipeScale(250, 'g', 1000, 'g', null))).toBe(125);
    });

    it('rendimiento 0, nulo o NaN: devuelve el valor crudo', () => {
      for (const yieldQty of [0, null, undefined, Number.NaN, 'abc', -5]) {
        const scale = addonRecipeScale(250, 'g', yieldQty as any, 'g', null);
        expect(scale).toEqual({ kind: 'raw' });
        expect(scaleRecipeComponentQty(500, scale)).toBe(500);
      }
    });

    it('cantidad servida 0 o inválida: devuelve el valor crudo', () => {
      expect(addonRecipeScale(0, 'g', 1000, 'g', null)).toEqual({ kind: 'raw' });
      expect(addonRecipeScale(Number.NaN, 'g', 1000, 'g', null)).toEqual({ kind: 'raw' });
    });

    it('sin unidad en un lado asume la misma (contrato previo)', () => {
      expect(addonRecipeScale(250, null, 1000, 'g', null)).toEqual({ kind: 'scaled', factor: 0.25 });
      expect(addonRecipeScale(250, 'g', 1000, '', null)).toEqual({ kind: 'scaled', factor: 0.25 });
    });

    // QUI-1000 R2 — la conversión la hace el backend (`served_in_yield_unit`):
    // el rol kitchen no puede leer el catálogo de UoM.
    it('convierte g → kg con la cantidad que ya convirtió el backend (250 g = 0.25 kg sobre 1 kg)', () => {
      const scale = addonRecipeScale(250, 'g', 1, 'kg', { quantity: 0.25, unit: 'kg' });
      expect(scale).toEqual({ kind: 'scaled', factor: 0.25 });
      expect(scaleRecipeComponentQty(500, scale)).toBe(125);
      // Decimal serializado como string.
      expect(addonRecipeScale(250, 'g', 1, 'kg', { quantity: '0.25', unit: 'kg' })).toEqual({ kind: 'scaled', factor: 0.25 });
    });

    it('compara códigos sin distinguir mayúsculas (l vs L)', () => {
      const scale = addonRecipeScale(500, 'ml', 1, 'l', { quantity: 0.5, unit: 'L' });
      expect(scaleRecipeComponentQty(200, scale)).toBe(100);
      expect(addonRecipeScale(250, 'G', 1000, 'g', null)).toEqual({ kind: 'scaled', factor: 0.25 });
    });

    it('sin conversión del backend, o en otra unidad que la receta cargada: unit_mismatch y valor crudo', () => {
      const noConversion = addonRecipeScale(250, 'g', 1, 'kg', null);
      expect(noConversion).toEqual({ kind: 'unit_mismatch', addonUom: 'g', yieldUnit: 'kg' });
      expect(scaleRecipeComponentQty(500, noConversion)).toBe(500);
      expect(addonRecipeScale(250, 'g', 1, 'kg', undefined).kind).toBe('unit_mismatch');

      // La receta cambió de unidad después de decorar el ticket: no se mezcla.
      expect(addonRecipeScale(250, 'g', 1, 'L', { quantity: 0.25, unit: 'kg' }).kind).toBe('unit_mismatch');
      // Unidades incompatibles (g vs und): el backend manda null.
      expect(addonRecipeScale(1, 'und', 1000, 'g', null)).toEqual({ kind: 'unit_mismatch', addonUom: 'und', yieldUnit: 'g' });
    });
  });
});
