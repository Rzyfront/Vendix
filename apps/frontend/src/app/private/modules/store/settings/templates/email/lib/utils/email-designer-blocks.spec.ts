import { DEFAULT_EMAIL_BRAND_COLOR } from './email-base-templates';
import { buildDesignerBlocks } from './email-designer-blocks';

/**
 * r5 H18 · Como dueño de una tienda con su color de marca, quiero que los
 * bloques del diseñador de correo (botón, divisor, pie) salgan con ese color,
 * para no tener que recolorear cada bloque que arrastro.
 */
describe('buildDesignerBlocks (r5 H18)', () => {
  const content = (color: string | null | undefined, id: string) =>
    buildDesignerBlocks(color).find((block) => block.id === id)!.content;

  it('el botón, el divisor y el pie usan el color de marca de la tienda', () => {
    expect(content('#0044aa', 'vx-button')).toContain('background-color="#0044aa"');
    expect(content('#0044aa', 'vx-button')).toContain('color="#ffffff"');
    expect(content('#0044aa', 'vx-divider')).not.toContain('#e5e7eb');
    expect(content('#0044aa', 'vx-footer')).not.toContain('#f4f4f5');
  });

  it('con un color claro el texto del botón sigue siendo legible', () => {
    expect(content('#ffee00', 'vx-button')).toContain('color="#111827"');
  });

  it('sin color válido usa el verde de respaldo, como las plantillas base', () => {
    for (const color of [undefined, null, 'rojo', '#12']) {
      expect(content(color, 'vx-button')).toContain(`background-color="${DEFAULT_EMAIL_BRAND_COLOR}"`);
    }
  });

  it('conserva la paleta completa con ids únicos', () => {
    const ids = buildDesignerBlocks('#0044aa').map((block) => block.id);
    expect(ids.length).toBe(12);
    expect(new Set(ids).size).toBe(12);
  });
});
