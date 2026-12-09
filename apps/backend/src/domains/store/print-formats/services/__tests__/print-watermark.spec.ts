/**
 * QUI-1200 (P6, S3, D5, D6, D13) · Contramarca.
 *
 * Historia: como dueño de una tienda, en una factura en hoja agrego un bloque
 * «Imagen» con el logo de la tienda, activo «Contramarca», posición «Centro»,
 * opacidad 10 % y ancho 120 mm. La vista previa y la impresión muestran el
 * logo tenue detrás del texto en cada página, y el texto se sigue leyendo.
 * En el rollo, la contramarca va detrás de todo el tiquete en escala de grises.
 *
 * Criterios observables (HTML del compositor):
 * - Una capa `vx-watermark-layer` (oculta a lectores de pantalla y sin clics)
 *   es la primera hija del contenedor; el contenido va por encima (`z-index: 1`).
 * - Posiciones: centro, arriba, abajo, cuatro esquinas y personalizada (el
 *   centro de la imagen en % del área imprimible).
 * - Hoja: al imprimir la capa es `fixed` del tamaño del área imprimible
 *   (se repite por página); rollo: `absolute` sobre todo el tiquete.
 * - Opacidad 5..30 % (defecto 10 %), una sola contramarca por formato.
 * - Sin contramarca, ni la capa ni su CSS existen (salida idéntica).
 */
import type { PrintFormatDefinition, PrintSectionDefinition } from '../../interfaces/print-format.interface';
import type { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';
import type { PrintImageBlock, PrintImageRenderContext, PrintWatermarkPosition } from '../../lib/print-image';
import { PrintLayoutComposerService } from '../print-layout-composer.service';
import { PrintTemplateCompilerService } from '../print-template-compiler.service';

const STORE_LOGO_URL = 'https://s3.test/stores/10/logo.png?X-Amz-Signature=c';
const SEAL_URL = 'https://s3.test/stores/10/apps/media/sello.png?X-Amz-Signature=d';

type Paper = 'thermal_58' | 'thermal_80' | 'letter' | 'a4' | 'half_letter';

const data: StandardPrintDataModel = {
  store: { name: 'Mi Tienda', tax_id: '900123456', logo_url: STORE_LOGO_URL },
  document: { id: 1, number: 'FV-1', date: '2026-12-09', date_formatted: '09/12/2026' },
  items: [],
  taxes: [],
  totals: { subtotal: 0, discount_total: 0, tax_total: 0, grand_total: 0 },
} as unknown as StandardPrintDataModel;

const images: PrintImageRenderContext = { media: new Map([[301, { url: SEAL_URL, width: 800, height: 800 }]]) };

function definition(paper: Paper, extra: PrintSectionDefinition[]): PrintFormatDefinition {
  return {
    v: 2,
    paper: { format: paper, is_roll: paper.startsWith('thermal') } as PrintFormatDefinition['paper'],
    sections: [
      { id: 'sec_header', type: 'header', title: '', enabled: true, order: 1 },
      { id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 50, fields: [] },
      ...extra,
    ],
  };
}

function watermark(image: PrintImageBlock, id = 'img_wm', enabled = true): PrintSectionDefinition {
  return { id, type: 'image', title: 'Contramarca', enabled, order: 99, image: { mode: 'watermark', ...image } };
}

function layer(html: string): string {
  const match = html.match(/<div class="vx-watermark-layer"[^>]*><img class="vx-watermark"[^>]*\/><\/div>/);
  expect(match).not.toBeNull();
  return match![0];
}

describe('QUI-1200 P6 · contramarca (compositor)', () => {
  const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());
  const compose = (def: PrintFormatDefinition) => composer.compose(def, data, 'dummy', undefined, images);

  it('factura en hoja: logo de la tienda al 10 % en el centro, 120 mm, detrás del contenido', () => {
    const html = compose(
      definition('letter', [watermark({ source: 'store_logo', watermark_position: 'center', opacity: 10, width_mm: 120 })]),
    );
    expect(layer(html)).toBe(
      `<div class="vx-watermark-layer" aria-hidden="true" data-section-id="img_wm"><img class="vx-watermark" src="${STORE_LOGO_URL}" alt="" style="width: 120mm; height: auto; max-width: 100%; opacity: 0.1; left: 50%; top: 50%; transform: translate(-50%, -50%);" /></div>`,
    );
    // The layer is the container's first child: everything else is drawn above it.
    expect(html).toMatch(/<div class="print-container is-sheet">\s*<div class="vx-watermark-layer"/);
    expect(html).toContain('.print-container > :not(.vx-watermark-layer) { position: relative; z-index: 1; }');
    expect(html).toContain('.vx-watermark-layer { z-index: 0; pointer-events: none; overflow: hidden; }');
    // No inline block for the watermark section.
    expect(html).not.toContain('class="print-section vx-image');
  });

  it.each<[PrintWatermarkPosition, string]>([
    ['center', 'left: 50%; top: 50%; transform: translate(-50%, -50%)'],
    ['top', 'left: 50%; top: 0; transform: translateX(-50%)'],
    ['bottom', 'left: 50%; bottom: 0; transform: translateX(-50%)'],
    ['top_left', 'left: 0; top: 0'],
    ['top_right', 'right: 0; top: 0'],
    ['bottom_left', 'left: 0; bottom: 0'],
    ['bottom_right', 'right: 0; bottom: 0'],
  ])('posición %s', (position, css) => {
    const html = compose(definition('a4', [watermark({ source: 'media', media_id: 301, watermark_position: position })]));
    expect(layer(html)).toContain(`opacity: 0.1; ${css};"`);
  });

  it('una contramarca que conserva `align: full` obedece su ancho en mm (no se estira)', () => {
    const html = compose(
      definition('letter', [watermark({ source: 'store_logo', align: 'full', width_mm: 60, opacity: 10 })]),
    );
    expect(layer(html)).toContain('style="width: 60mm; height: auto; max-width: 100%;');
  });

  it('posición personalizada: el centro de la imagen en el punto elegido (acotado a 0..100 %)', () => {
    const at = (x: number, y: number) =>
      layer(
        compose(
          definition('a4', [
            watermark({ source: 'media', media_id: 301, watermark_position: 'custom', watermark_x_pct: x, watermark_y_pct: y }),
          ]),
        ),
      );
    expect(at(25, 80)).toContain('left: 25%; top: 80%; transform: translate(-50%, -50%);');
    expect(at(-10, 140)).toContain('left: 0%; top: 100%;');
  });

  it('opacidad entre 5 y 30 % (defecto 10 %): nunca vuelve ilegible el texto', () => {
    const at = (opacity?: number) =>
      layer(compose(definition('letter', [watermark({ source: 'media', media_id: 301, opacity })])));
    expect(at()).toContain('opacity: 0.1;');
    expect(at(25)).toContain('opacity: 0.25;');
    expect(at(90)).toContain('opacity: 0.3;');
    expect(at(1)).toContain('opacity: 0.05;');
  });

  it.each<[Paper, string]>([
    ['letter', 'width: 195.9mm; height: 259.4mm;'],
    ['a4', 'width: 190mm; height: 277mm;'],
    ['half_letter', 'width: 195.9mm; height: 119.7mm;'],
  ])('hoja %s: al imprimir la capa es fija del tamaño del área imprimible (se repite por página)', (paper, size) => {
    const html = compose(definition(paper, [watermark({ source: 'store_logo' })]));
    expect(html).toContain(`@media print { .vx-watermark-layer { position: fixed; top: 0; left: 0; ${size} } }`);
    expect(html).toContain(`.vx-watermark-layer { position: absolute; top: 0; left: 0; ${size} }`);
    expect(html).not.toContain('grayscale');
  });

  it.each<Paper>(['thermal_58', 'thermal_80'])('rollo %s: capa sobre todo el tiquete y en escala de grises', (paper) => {
    const html = compose(definition(paper, [watermark({ source: 'store_logo', width_mm: 70 })]));
    expect(html).toContain('.print-container { position: relative; }');
    expect(html).toContain('.vx-watermark-layer { position: absolute; top: 0; right: 0; bottom: 0; left: 0; }');
    expect(html).toContain('.vx-watermark-layer .vx-watermark { filter: grayscale(1); }');
    expect(html).not.toContain('position: fixed');
    const width = paper === 'thermal_58' ? 48 : 72;
    expect(layer(html)).toContain(`width: ${Math.min(70, width)}mm;`);
  });

  it('convive con imágenes en línea: la contramarca detrás y la firma en su lugar', () => {
    const html = compose(
      definition('letter', [
        watermark({ source: 'store_logo' }),
        { id: 'img_firma', type: 'image', title: 'Firma', enabled: true, order: 60, image: { source: 'media', media_id: 301, width_mm: 40 } },
      ]),
    );
    expect(html.indexOf('vx-watermark-layer" aria-hidden')).toBeLessThan(html.indexOf('data-section-id="sec_header"'));
    expect(html).toContain('data-section-id="img_firma"');
  });

  it('una sola contramarca: si una definición vieja trae dos, solo se dibuja la primera', () => {
    const html = compose(
      definition('letter', [
        watermark({ source: 'store_logo' }, 'img_wm1'),
        watermark({ source: 'media', media_id: 301 }, 'img_wm2'),
      ]),
    );
    expect(html.match(/class="vx-watermark-layer"/g)).toHaveLength(1);
    expect(layer(html)).toContain('data-section-id="img_wm1"');
  });

  it('sin contramarca (o deshabilitada, o sin imagen resuelta) no hay capa ni CSS', () => {
    const plain = composer.compose(definition('letter', []), data);
    expect(compose(definition('letter', [watermark({ source: 'store_logo' }, 'img_wm', false)]))).toBe(plain);
    const unresolved = compose(definition('letter', [watermark({ source: 'media', media_id: 999 })]));
    expect(unresolved).not.toContain('<div class="vx-watermark-layer"');
    expect(plain).not.toContain('vx-watermark');
  });
});
