import { DEFAULT_EMAIL_BRAND_COLOR } from './email-base-templates';
import { buildDesignerBlocks, designerFontStack, wrapDesignerBlock } from './email-designer-blocks';

/**
 * r5 H18 · Como dueño de una tienda con su color de marca, quiero que los
 * bloques del diseñador de correo (botón, separador, pie) salgan con ese color,
 * para no tener que recolorear cada bloque que arrastro.
 */
describe('buildDesignerBlocks (r5 H18)', () => {
  const content = (color: string | null | undefined, id: string) =>
    buildDesignerBlocks(color).find((block) => block.id === id)!.content;

  it('el botón, el separador y el pie usan el color de marca de la tienda', () => {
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

  /**
   * QUI-1222 S5 · Como dueño de tienda, quiero agregar desde el panel un
   * encabezado con logo, texto, imagen, botón, separador, columnas, producto,
   * cupón y pie con los datos de la tienda, para armar el correo sin escribir código.
   */
  it('ofrece los bloques del ticket con nombres claros', () => {
    const labels = buildDesignerBlocks(null).map((block) => block.label);
    expect(labels).toEqual(
      jasmine.arrayContaining([
        'Encabezado con logo',
        'Texto',
        'Imagen',
        'Botón',
        'Separador',
        '2 columnas',
        '3 columnas',
        'Producto',
        'Cupón',
        'Pie con datos de la tienda',
      ]),
    );
    for (const block of buildDesignerBlocks(null)) expect(block.description.length).toBeGreaterThan(0);
  });

  it('el producto y el cupón usan sus variables y el color de marca', () => {
    const product = content('#0044aa', 'vx-product');
    for (const token of ['{{product.image_url}}', '{{product.name}}', '{{product.price}}', '{{product.url}}']) {
      expect(product).toContain(token);
    }
    expect(product).toContain('background-color="#0044aa"');
    const coupon = content('#0044aa', 'vx-coupon');
    for (const token of ['{{promotion.code}}', '{{promotion.discount}}', '{{promotion.valid_until}}', '{{promotion.url}}']) {
      expect(coupon).toContain(token);
    }
  });

  it('la imagen nueva trae un texto alternativo que invita a describirla', () => {
    expect(content(null, 'vx-image')).toContain('alt="Describe la imagen"');
  });

  it('textos y botones toman la tipografía de la tienda (S9)', () => {
    const blocks = buildDesignerBlocks({ color: '#0044aa', fontFamily: '"Open Sans", sans-serif' });
    const button = blocks.find((block) => block.id === 'vx-button')!.content;
    expect(button).toContain('font-family="Open Sans, Arial, Helvetica, sans-serif"');
    expect(designerFontStack('url(x);')).toBeNull();
    expect(buildDesignerBlocks({ color: '#0044aa' }).find((b) => b.id === 'vx-button')!.content).not.toContain('font-family');
  });

  it('un bloque de contenido agregado al correo va en su propia fila', () => {
    const text = buildDesignerBlocks(null).find((block) => block.id === 'vx-text')!;
    expect(wrapDesignerBlock(text)).toMatch(/^<mj-section[^>]*><mj-column><mj-text/);
    const header = buildDesignerBlocks(null).find((block) => block.id === 'vx-header')!;
    expect(wrapDesignerBlock(header)).toBe(header.content);
  });
});
