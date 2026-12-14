import { DEFAULT_EMAIL_BRAND_COLOR } from './email-base-templates';
import {
  LOGO_VARIABLE_PLACEHOLDER,
  VARIABLE_IMAGE_PLACEHOLDER,
  buildDesignerBlocks,
  canvasImageSrc,
  designerFontStack,
  designerText,
  wrapDesignerBlock,
} from './email-designer-blocks';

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
  /**
   * Revisión r1 H2 · Como dueño de tienda, quiero que el precio del producto
   * salga con el color de mi marca y el pie con letra pequeña, para que los
   * bloques se vean como se diseñaron (el parser se queda con el primer
   * atributo repetido y perdía los del bloque).
   */
  it('ningún bloque repite atributos y cada uno conserva sus propios estilos (r1 H2)', () => {
    const blocks = buildDesignerBlocks({ color: '#0044aa', fontFamily: 'Open Sans' });
    for (const block of blocks) {
      for (const tag of block.content.match(/<mj-[a-z-]+\s[^>]*>/g) ?? []) {
        const names = [...tag.matchAll(/\s([a-z-]+)="/g)].map((match) => match[1]);
        expect(new Set(names).size).withContext(`${block.id}: ${tag}`).toBe(names.length);
      }
    }
    const parse = (id: string) =>
      new DOMParser().parseFromString(blocks.find((block) => block.id === id)!.content, 'text/html');
    const productTexts = parse('vx-product').querySelectorAll('mj-text');
    expect(productTexts[1].getAttribute('color')).toBe('#0044aa');
    expect(productTexts[1].getAttribute('align')).toBe('center');
    const couponTexts = parse('vx-coupon').querySelectorAll('mj-text');
    expect(couponTexts[2].getAttribute('font-size')).toBe('13px');
    expect(couponTexts[2].getAttribute('color')).toBe('#4b5563');
    const footerTexts = parse('vx-footer').querySelectorAll('mj-text');
    expect(footerTexts[0].getAttribute('font-size')).toBe('12px');
    expect(footerTexts[0].getAttribute('line-height')).toBe('20px');
    expect(footerTexts[0].getAttribute('color')).toBe('#374151');
    expect(footerTexts[1].getAttribute('font-size')).toBe('11px');
    expect(footerTexts[1].getAttribute('font-family')).toBe('Open Sans, Arial, Helvetica, sans-serif');
    expect(parse('vx-product').querySelector('mj-button')!.getAttribute('padding')).toBe('4px 0 8px');
  });
});

/** Revisión r2 H3 · El lienzo muestra el logo de la tienda o un marcador en lugar de una imagen rota. */
describe('canvasImageSrc (r2 H3)', () => {
  it('una imagen real no cambia', () => {
    expect(canvasImageSrc('https://cdn.example.com/a.png', 'https://cdn.example.com/logo.png')).toBeNull();
    expect(canvasImageSrc(null)).toBeNull();
  });

  it('el logo de la tienda reemplaza {{store.logo_url}}; sin logo, un marcador que lo dice', () => {
    expect(canvasImageSrc('{{store.logo_url}}', 'https://cdn.example.com/logo.png')).toBe('https://cdn.example.com/logo.png');
    expect(canvasImageSrc('{{ store.logo_url }}', null)).toBe(LOGO_VARIABLE_PLACEHOLDER);
    expect(canvasImageSrc('{{store.logo_url}}', 'javascript:alert(1)')).toBe(LOGO_VARIABLE_PLACEHOLDER);
  });

  it('otra variable muestra el marcador de imagen de variable', () => {
    expect(canvasImageSrc('{{product.image_url}}', 'https://cdn.example.com/logo.png')).toBe(VARIABLE_IMAGE_PLACEHOLDER);
  });
});

/** Revisión r2 H4 · Un único texto de paleta para el bloque «Texto» y la variable suelta. */
describe('designerText (r2 H4)', () => {
  it('es el mismo texto que el bloque «Texto» de la paleta', () => {
    const block = buildDesignerBlocks({ fontFamily: 'Montserrat' }).find((b) => b.id === 'vx-text')!;
    expect(block.content).toBe(designerText('Escribe aquí tu mensaje, {{customer.first_name|amigo}}.', 'Montserrat'));
  });

  it('lleva la tipografía de la tienda y sin ella no escribe font-family', () => {
    expect(designerText('{{store.name}}', 'Montserrat')).toBe(
      '<mj-text font-family="Montserrat, Arial, Helvetica, sans-serif" font-size="15px" line-height="24px" color="#333333">{{store.name}}</mj-text>',
    );
    expect(designerText('{{store.name}}')).not.toContain('font-family');
  });
});
