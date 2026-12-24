import { ColorUtils } from './color.utils';

/** QUI-1340: tonos legibles derivados de la marca, sin alterar la marca. */
describe('ColorUtils.ensureContrast (QUI-1340)', () => {
  const surfaces = ['#FFFFFF', '#F4F4F4'];
  const text = '#0F172A';

  it('deja intacto un color que ya se lee', () => {
    expect(ColorUtils.ensureContrast('#1E1B4B', surfaces, 4.5, text)).toBe('#1E1B4B');
  });

  for (const brand of ['#FACC15', '#7ED7A5', '#2ECC71', '#3B82F6']) {
    it(`lleva la marca ${brand} a 4.5:1 contra todas las superficies`, () => {
      const tone = ColorUtils.ensureContrast(brand, surfaces, 4.5, text);
      for (const surface of surfaces) {
        expect(ColorUtils.contrastRatio(tone, surface)).toBeGreaterThanOrEqual(4.5);
      }
      expect(tone.toUpperCase()).not.toBe(text);
    });
  }

  it('aclara en vez de oscurecer cuando el fondo es oscuro', () => {
    const tone = ColorUtils.ensureContrast('#1E1B4B', ['#0F1724'], 4.5, '#E6EEF6');
    expect(ColorUtils.contrastRatio(tone, '#0F1724')).toBeGreaterThanOrEqual(4.5);
  });
});
