/**
 * QUI-1200 (P11) · Verificación formato por formato.
 *
 * Historia: como dueño de una tienda, en Configuración → Plantillas →
 * Formatos de impresión abro cualquiera de los 17 formatos de fábrica (rollo
 * u hoja, fiscal o no) y:
 * 1. si no toco nada, imprime exactamente lo de siempre;
 * 2. si agrego una imagen al final, aparece al ancho elegido y el resto del
 *    documento no cambia;
 * 3. si agrego una contramarca, queda detrás de todo el contenido y el resto
 *    del documento no cambia;
 * 4. si llevo el logo a 5 o a 80 mm, la impresión lo dibuja de ese ancho
 *    (acotado al ancho imprimible) y nada más cambia;
 * 5. en los fiscales, una imagen nunca queda entre los datos obligatorios
 *    (CUFE, QR, impuestos, emisor) ni la contramarca pasa del 15 %.
 *
 * Todo pasa por el pipeline real (gateway → compositor → compilador) con los
 * datos de ejemplo de cada formato: lo mismo que ven la vista previa, la
 * impresión y el PDF del navegador. El PDF pdfkit (factura, nota crédito,
 * remisión) lo cubren `invoice-pdf-images.spec.ts` y
 * `invoice-pdf-logo-exact.spec.ts`.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { print_format_type_enum } from '@prisma/client';
import type { PrintFormatDefinition, PrintSectionDefinition } from '../../interfaces/print-format.interface';
import {
  FISCAL_MANDATORY_SECTION_TYPES,
  PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM,
  PRINT_FISCAL_WATERMARK_MAX_OPACITY,
} from '../../lib/print-fiscal-images';
import type { PrintImageBlock } from '../../lib/print-image';
import { resolvePrintGeometry } from '../../lib/print-geometry';
import { resolveExactLogoWidthMm } from '../../lib/print-logo-size';
import { FISCAL_FORMATS } from '../print-fiscal-validator.service';
import {
  FACTORY_FORMAT_TYPES,
  GALLERY,
  PARITY_FIXTURES_DIR,
  factoryDefinition,
  printFormatProviderTypes,
  printHtml,
  signedUrlOf,
} from './print-output.harness';

const SIGNATURE = GALLERY[0];
const SEAL = GALLERY[1];
const FOREIGN = GALLERY[2];
const SIGNATURE_URL = signedUrlOf(SIGNATURE.s3_key);
const SEAL_URL = signedUrlOf(SEAL.s3_key);

function baseline(formatType: string): string {
  return fs.readFileSync(path.join(PARITY_FIXTURES_DIR, `factory-${formatType}.html`), 'utf8');
}

function lastOrder(definition: PrintFormatDefinition): number {
  return Math.max(0, ...(definition.sections ?? []).map((section) => section.order ?? 0));
}

function withSections(definition: PrintFormatDefinition, ...extra: PrintSectionDefinition[]): PrintFormatDefinition {
  return { ...definition, sections: [...(definition.sections ?? []), ...extra] };
}

function imageSection(id: string, order: number, image: PrintImageBlock): PrintSectionDefinition {
  return { id, type: 'image', title: 'Imagen', enabled: true, order, image };
}

function contentWidthMm(definition: PrintFormatDefinition): number {
  return resolvePrintGeometry(definition.paper).content_width_mm;
}

function body(html: string): string {
  const match = html.match(/<body[^>]*>[\s\S]*<\/body>/);
  expect(match).not.toBeNull();
  return match![0];
}

function styleBlock(html: string): string {
  const match = html.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  expect(match).not.toBeNull();
  return match![1];
}

/** Every CSS line printed before is still there, in the same order. */
function expectStyleKept(before: string, after: string): void {
  const kept = styleBlock(after).split('\n');
  let cursor = 0;
  for (const line of styleBlock(before).split('\n')) {
    const found = kept.indexOf(line, cursor);
    expect({ line, found: found >= 0 }).toEqual({ line, found: true });
    cursor = found + 1;
  }
}

const IMAGE_BLOCK_RE = /<div class="print-section vx-image[^"]*" data-section-id="([^"]+)"[^>]*>[\s\S]*?<\/div>/g;
const WATERMARK_LAYER_RE = /<div class="vx-watermark-layer"[^>]*><img class="vx-watermark"[^>]*\/><\/div>/;
const LOGO_STYLE_RE = /(<img src="[^"]*" alt="Logo"[^>]*style=")([^"]*)(")/g;

function withoutImageBlocks(html: string): string {
  return html.replace(IMAGE_BLOCK_RE, '');
}

/**
 * Printed content of the body, line by line and without indentation: what
 * the paper shows. Blank lines are whitespace between blocks (the composer
 * joins sections with a newline), not content.
 */
function content(html: string): string[] {
  return body(html)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function sectionIdsInOrder(html: string, ids: readonly string[]): string[] {
  return [...body(html).matchAll(/data-section-id="([^"]+)"/g)]
    .map((match) => match[1])
    .filter((id, index, all) => ids.includes(id) && all.indexOf(id) === index);
}

/** r2 N7 — the height cap of an inline image on a sheet: the printable height of one page. */
function sheetPageCap(definition: PrintFormatDefinition): string {
  const geometry = resolvePrintGeometry(definition.paper);
  if (geometry.is_roll) return '';
  const height = Number.parseFloat(geometry.page_size.split(' ')[1]) - geometry.margins.top - geometry.margins.bottom;
  return ` max-height: ${Math.round(height * 100) / 100}mm; object-fit: contain;`;
}

const FORMATS = FACTORY_FORMAT_TYPES.map((formatType) => {
  const definition = factoryDefinition(formatType);
  return {
    formatType: formatType as print_format_type_enum,
    definition,
    roll: resolvePrintGeometry(definition.paper).is_roll,
    fiscal: FISCAL_FORMATS.has(formatType),
  };
});

describe('QUI-1200 P11 · matriz de los 17 formatos de fábrica', () => {
  const previousFrontendUrl = process.env.FRONTEND_URL;

  beforeAll(() => {
    process.env.FRONTEND_URL = 'https://vendix.test';
  });

  afterAll(() => {
    if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = previousFrontendUrl;
  });

  it('recorre los 17 formatos, rollo y hoja, con los 3 fiscales', () => {
    expect(FORMATS).toHaveLength(17);
    expect(new Set(FORMATS.map((f) => f.formatType))).toEqual(printFormatProviderTypes());
    expect(FORMATS.some((f) => f.roll)).toBe(true);
    expect(FORMATS.some((f) => !f.roll)).toBe(true);
    expect(FORMATS.filter((f) => f.fiscal).map((f) => f.formatType).sort()).toEqual(
      ['fiscal_credit_note', 'fiscal_electronic_invoice', 'pos_electronic_invoice'],
    );
  });

  describe.each(FORMATS.map((f) => [f.formatType, f] as const))('%s', (formatType, format) => {
    it('sin imágenes ni tamaño de logo: imprime byte a byte lo de antes', async () => {
      expect(await printHtml(formatType, format.definition)).toBe(baseline(formatType));
    });

    it('imagen en línea al final: se dibuja al ancho pedido y el resto no cambia', async () => {
      const width = Math.min(40, contentWidthMm(format.definition));
      const definition = withSections(
        format.definition,
        imageSection('img_firma', lastOrder(format.definition) + 1, {
          source: 'media',
          media_id: SIGNATURE.id,
          width_mm: 40,
          align: 'center',
        }),
        // An image of another store never prints, whatever the format.
        imageSection('img_ajena', lastOrder(format.definition) + 2, { source: 'media', media_id: FOREIGN.id }),
      );
      const printed = await printHtml(formatType, definition);
      const before = baseline(formatType);

      const blocks = [...printed.matchAll(IMAGE_BLOCK_RE)];
      expect(blocks.map((match) => match[1])).toEqual(['img_firma']);
      // A fiscal format also caps the height so the fiscal block never jumps
      // page (D10); any other sheet caps it to one page (r2 N7).
      const fiscalCap = format.fiscal
        ? ` max-height: ${PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM[format.roll ? 'roll' : 'sheet']}mm; object-fit: contain;`
        : sheetPageCap(format.definition);
      expect(blocks[0][0]).toContain(
        `<img src="${SIGNATURE_URL}" alt="" style="width: ${Math.round(width * 100) / 100}mm; height: auto; max-width: 100%;${fiscalCap} opacity: 1;" />`,
      );
      expect(printed).not.toContain(FOREIGN.s3_key);
      expect(content(withoutImageBlocks(printed))).toEqual(content(before));
      expectStyleKept(before, printed);
      if (format.roll) expect(styleBlock(printed)).toContain('.is-roll .vx-image img { filter: grayscale(1); }');

      // Preview = print: the same engine draws the same block; the unavailable
      // one is only a selectable placeholder in the editor, never the foreign file.
      const previewed = await printHtml(formatType, definition, 'preview');
      const previewBlocks = [...previewed.matchAll(IMAGE_BLOCK_RE)];
      expect(previewBlocks.map((match) => match[1])).toEqual(['img_firma', 'img_ajena']);
      expect(previewBlocks[0][0]).toBe(blocks[0][0]);
      expect(previewBlocks[1][0]).toContain('vx-image-missing');
      expect(previewed).not.toContain(FOREIGN.s3_key);
    });

    it('contramarca: capa detrás de todo el contenido y el resto no cambia', async () => {
      const definition = withSections(
        format.definition,
        imageSection('img_wm', lastOrder(format.definition) + 1, {
          source: 'media',
          media_id: SEAL.id,
          mode: 'watermark',
          watermark_position: 'center',
          opacity: 30,
          width_mm: 60,
        }),
      );
      const printed = await printHtml(formatType, definition);
      const before = baseline(formatType);

      const layer = printed.match(WATERMARK_LAYER_RE);
      expect(layer).not.toBeNull();
      expect(layer![0]).toContain('aria-hidden="true"');
      expect(layer![0]).toContain(`src="${SEAL_URL}"`);
      // First child of the container, under the content.
      expect(printed).toMatch(/<div class="print-container[^"]*"[^>]*>\s*<div class="vx-watermark-layer"/);
      const css = styleBlock(printed);
      expect(css).toContain('.print-container > :not(.vx-watermark-layer) { position: relative; z-index: 1; }');
      expect(css).toContain('.vx-watermark-layer { z-index: 0; pointer-events: none; overflow: hidden; }');
      expect(css).toContain(format.roll ? 'filter: grayscale(1)' : '@media print { .vx-watermark-layer { position: fixed;');
      expect(layer![0]).toContain(`opacity: ${(format.fiscal ? PRINT_FISCAL_WATERMARK_MAX_OPACITY : 30) / 100}`);

      expect(content(printed.replace(WATERMARK_LAYER_RE, ''))).toEqual(content(before));
      expectStyleKept(before, printed);
      expect((await printHtml(formatType, definition, 'preview')).match(WATERMARK_LAYER_RE)?.[0]).toBe(layer![0]);
    });

    it.each([5, 80])('logo a %s mm: se imprime de ese ancho (acotado al papel) y nada más cambia', async (sizeMm) => {
      const logo = { ...(format.definition.logo ?? {}), sizing: 'exact' as const, size_mm: sizeMm };
      const definition: PrintFormatDefinition = { ...format.definition, logo };
      const printed = await printHtml(formatType, definition);
      const before = baseline(formatType);
      const expected = resolveExactLogoWidthMm(logo, contentWidthMm(format.definition));

      const styles = [...printed.matchAll(LOGO_STYLE_RE)].map((match) => match[2]);
      expect(styles).toHaveLength(1);
      expect(styles[0]).toContain(`width: ${expected}mm; height: auto`);
      expect(expected).toBe(Math.min(sizeMm, contentWidthMm(format.definition)));

      const neutral = (html: string) => body(html).replace(LOGO_STYLE_RE, '$1LOGO$3');
      expect(neutral(printed)).toBe(neutral(before));
      const previewed = await printHtml(formatType, definition, 'preview');
      expect([...previewed.matchAll(LOGO_STYLE_RE)].map((match) => match[2])).toEqual(styles);
    });

    // Each format gets the placement rule that applies to it: free for the 14
    // non-fiscal formats, fiscal block protected for the 3 fiscal ones.
    if (!format.fiscal) it('no fiscal: la imagen se dibuja entre bloques donde se puso, sin topes fiscales', async () => {
      // The first two blocks the sample actually prints (an empty one is omitted).
      const before = baseline(formatType);
      const ordered = [...(format.definition.sections ?? [])]
        .filter((section) => section.enabled && before.includes(`data-section-id="${section.id}"`))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      expect(ordered.length).toBeGreaterThanOrEqual(2);
      const [first, second] = ordered;
      const definition = withSections(
        format.definition,
        imageSection('img_medio', (first.order + second.order) / 2, { source: 'media', media_id: SIGNATURE.id, width_mm: 30 }),
      );
      const printed = await printHtml(formatType, definition);

      const blocks = [...printed.matchAll(IMAGE_BLOCK_RE)];
      expect(blocks.map((match) => match[1])).toEqual(['img_medio']);
      // No fiscal cap: at most one page on a sheet (r2 N7), none on a roll.
      if (format.roll) expect(blocks[0][0]).not.toContain('max-height');
      else expect(blocks[0][0]).toContain(sheetPageCap(format.definition));
      const ids = [first.id, 'img_medio', second.id];
      expect(sectionIdsInOrder(printed, ids)).toEqual(ids);
      expect(content(withoutImageBlocks(printed))).toEqual(content(before));
    });

    if (format.fiscal) it('fiscal: la imagen en medio de los datos obligatorios no se dibuja y el bloque fiscal no se mueve', async () => {
      const ordered = [...(format.definition.sections ?? [])]
        .filter((section) => section.enabled)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      const mandatory = ordered.filter((section) => FISCAL_MANDATORY_SECTION_TYPES.has(section.type));
      expect(mandatory.length).toBeGreaterThanOrEqual(2);
      const first = mandatory[0];
      const last = mandatory[mandatory.length - 1];
      const between = (mandatory[0].order + mandatory[1].order) / 2;

      const definition = withSections(
        format.definition,
        imageSection('img_antes', first.order - 0.5, { source: 'media', media_id: SIGNATURE.id, width_mm: 30 }),
        imageSection('img_medio', between, { source: 'media', media_id: SIGNATURE.id, width_mm: 30 }),
        imageSection('img_despues', last.order + 0.5, { source: 'media', media_id: SIGNATURE.id, width_mm: 30 }),
      );
      const printed = await printHtml(formatType, definition);
      const before = baseline(formatType);

      expect([...printed.matchAll(IMAGE_BLOCK_RE)].map((match) => match[1])).toEqual(['img_antes', 'img_despues']);
      const ids = mandatory.map((section) => section.id);
      expect(sectionIdsInOrder(printed, ids)).toEqual(sectionIdsInOrder(before, ids));
      expect(content(withoutImageBlocks(printed))).toEqual(content(before));
      for (const marker of ['section-cufe-box', 'section-qr-fiscal']) {
        if (before.includes(marker)) expect(printed).toContain(marker);
      }
    });
  });
});
