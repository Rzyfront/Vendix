/**
 * QUI-1200 (P5, S3, D2, D4, D13) · Bloque «Imagen» en el compositor.
 *
 * Historia: como dueño de una tienda, en Configuración → Plantillas →
 * Formatos de impresión agrego un bloque «Imagen» con la firma de la tienda,
 * le pongo 40 mm de ancho, la centro y la dejo al pie del Ticket de Venta POS;
 * la vista previa y la impresión la muestran igual, en rollo (58 y 80 mm) y en
 * hoja (carta, A4, media carta). Pongo un código de barras fijo a ancho
 * completo al final de una cotización en hoja carta.
 *
 * Criterios observables (HTML del compositor, el mismo motor de la vista
 * previa, la impresión y el PDF del navegador):
 * - `<img style="width: <ancho>mm; height: auto; max-width: 100%; opacity: …">`,
 *   acotado al ancho de contenido del papel; `full` = `width: 100%`.
 * - Alineación por `text-align` del bloque; en rollo la imagen va en escala de
 *   grises; el bloque nunca se parte entre páginas.
 * - Repetible y en el orden de los bloques.
 * - Imagen ausente, de otra tienda o sin elegir: en impresión no se dibuja
 *   nada; en la vista previa, un recuadro seleccionable que lo dice.
 * - El gateway solo resuelve imágenes de la tienda que imprime y la vista
 *   previa de un documento sale idéntica a su impresión.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { print_format_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../../common/services/s3.service';
import type { PrintFormatDefinition, PrintSectionDefinition } from '../../interfaces/print-format.interface';
import type { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';
import { DocumentDataProviderRegistry } from '../../providers/document-data-provider.registry';
import { resolvePrintGeometry } from '../../lib/print-geometry';
import type { PrintImageBlock, PrintImageRenderContext } from '../../lib/print-image';
import { FiscalInvoicePdfRenderService } from '../fiscal-invoice-pdf-render.service';
import { PrintFiscalValidatorService } from '../print-fiscal-validator.service';
import { PrintGatewayService } from '../print-gateway.service';
import { PrintLayoutComposerService } from '../print-layout-composer.service';
import { PrintTemplateCompilerService } from '../print-template-compiler.service';

const STORE_ID = 10;
const OTHER_STORE_ID = 11;
const DOCUMENT_ID = 501;
const SIGNATURE_URL = 'https://s3.test/stores/10/apps/media/firma.png?X-Amz-Signature=a';
const BARCODE_URL = 'https://s3.test/stores/10/apps/media/barras.png?X-Amz-Signature=b';
const STORE_LOGO_URL = 'https://s3.test/stores/10/logo.png?X-Amz-Signature=c';

type Paper = 'thermal_58' | 'thermal_80' | 'letter' | 'a4' | 'half_letter';
const PAPERS: Paper[] = ['thermal_58', 'thermal_80', 'letter', 'a4', 'half_letter'];

const data: StandardPrintDataModel = {
  store: { name: 'Mi Tienda', tax_id: '900123456', logo_url: STORE_LOGO_URL },
  document: { id: 1, number: 'POS-1', date: '2026-12-09', date_formatted: '09/12/2026' },
  items: [],
  taxes: [],
  totals: { subtotal: 0, discount_total: 0, tax_total: 0, grand_total: 0 },
} as unknown as StandardPrintDataModel;

function imageSection(id: string, order: number, image: PrintImageBlock, enabled = true): PrintSectionDefinition {
  return { id, type: 'image', title: 'Imagen', enabled, order, image };
}

function definition(paper: Paper, sections: PrintSectionDefinition[]): PrintFormatDefinition {
  return {
    v: 2,
    paper: { format: paper, is_roll: paper.startsWith('thermal') } as PrintFormatDefinition['paper'],
    sections: [
      { id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 50, fields: [] },
      ...sections,
    ],
  };
}

const resolved: PrintImageRenderContext = {
  media: new Map([
    [101, { url: SIGNATURE_URL, width: 600, height: 200 }],
    [102, { url: BARCODE_URL, width: 900, height: 150 }],
  ]),
};

function contentWidth(paper: Paper): number {
  return resolvePrintGeometry({ format: paper, is_roll: paper.startsWith('thermal') }).content_width_mm;
}

/** r2 N7 — on a sheet the image is capped to the printable height of one page. */
function pageCap(paper: Paper): string {
  if (paper.startsWith('thermal')) return '';
  const geometry = resolvePrintGeometry({ format: paper, is_roll: false });
  const height = Number.parseFloat(geometry.page_size.split(' ')[1]) - geometry.margins.top - geometry.margins.bottom;
  return ` max-height: ${Math.round(height * 100) / 100}mm; object-fit: contain;`;
}

function imageBlock(html: string, sectionId: string): string {
  const match = html.match(new RegExp(`<div class="print-section vx-image[^"]*" data-section-id="${sectionId}"[^>]*>.*?</div>`));
  expect(match).not.toBeNull();
  return match![0];
}

describe('QUI-1200 P5 · bloque «Imagen» (compositor)', () => {
  const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());

  describe.each(PAPERS)('papel %s', (paper) => {
    it('dibuja la imagen al ancho pedido en mm, conservando proporción, acotado al papel', () => {
      for (const width of [5, 40, 60, 120]) {
        const html = composer.compose(
          definition(paper, [imageSection('img_firma', 90, { source: 'media', media_id: 101, width_mm: width })]),
          data,
          'dummy',
          undefined,
          resolved,
        );
        const expected = Math.round(Math.min(width, contentWidth(paper)) * 100) / 100;
        expect(imageBlock(html, 'img_firma')).toContain(
          `<img src="${SIGNATURE_URL}" alt="" style="width: ${expected}mm; height: auto; max-width: 100%;${pageCap(paper)} opacity: 1;" />`,
        );
      }
    });

    it.each([
      ['left', 'text-align: left;'],
      ['center', 'text-align: center;'],
      ['right', 'text-align: right;'],
    ] as const)('alineación %s', (align, css) => {
      const html = composer.compose(
        definition(paper, [imageSection('img_a', 90, { source: 'media', media_id: 101, width_mm: 30, align })]),
        data,
        'dummy',
        undefined,
        resolved,
      );
      expect(imageBlock(html, 'img_a')).toContain(`style="${css}"`);
    });

    it('ancho completo ocupa todo el ancho de contenido', () => {
      const html = composer.compose(
        definition(paper, [imageSection('img_full', 90, { source: 'media', media_id: 102, width_mm: 30, align: 'full' })]),
        data,
        'dummy',
        undefined,
        resolved,
      );
      expect(imageBlock(html, 'img_full')).toContain(`style="width: 100%; height: auto; max-width: 100%;${pageCap(paper)} opacity: 1;"`);
    });

    it('la opacidad se imprime y se acota a 5..100 %', () => {
      const at = (opacity: number) =>
        imageBlock(
          composer.compose(
            definition(paper, [imageSection('img_o', 90, { source: 'media', media_id: 101, opacity })]),
            data,
            'dummy',
            undefined,
            resolved,
          ),
          'img_o',
        );
      expect(at(60)).toContain('opacity: 0.6;');
      expect(at(1)).toContain('opacity: 0.05;');
      expect(at(250)).toContain('opacity: 1;');
    });

    it('el CSS del bloque sale una sola vez, con escala de grises en rollo y sin partir la imagen entre páginas', () => {
      const html = composer.compose(
        definition(paper, [
          imageSection('img_1', 10, { source: 'media', media_id: 101 }),
          imageSection('img_2', 90, { source: 'media', media_id: 102 }),
        ]),
        data,
        'dummy',
        undefined,
        resolved,
      );
      expect(html.match(/\.is-roll \.vx-image img \{ filter: grayscale\(1\); \}/g)).toHaveLength(1);
      expect(html).toContain('.vx-image { break-inside: avoid; page-break-inside: avoid; }');
      expect(html).toContain(`<div class="print-container ${paper.startsWith('thermal') ? 'is-roll' : 'is-sheet'}">`);
    });
  });

  it('es repetible y respeta el orden de los bloques (encabezado, en medio, pie)', () => {
    const html = composer.compose(
      definition('thermal_80', [
        imageSection('img_top', 1, { source: 'store_logo' }),
        imageSection('img_bottom', 90, { source: 'media', media_id: 101 }),
        imageSection('img_mid', 40, { source: 'media', media_id: 102 }),
      ]),
      data,
      'dummy',
      undefined,
      resolved,
    );
    const order = ['img_top', 'img_mid', 'sec_footer', 'img_bottom'].map((id) => html.indexOf(`data-section-id="${id}"`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('origen «Logo de la tienda» usa el logo firmado de la tienda', () => {
    const html = composer.compose(
      definition('letter', [imageSection('img_logo', 90, { source: 'store_logo', width_mm: 50 })]),
      data,
      'dummy',
      undefined,
      resolved,
    );
    expect(imageBlock(html, 'img_logo')).toContain(`<img src="${STORE_LOGO_URL}"`);
  });

  it('escapa el texto alternativo', () => {
    const html = composer.compose(
      definition('letter', [imageSection('img_alt', 90, { source: 'media', media_id: 101, alt: 'Firma "Ana" <b>' })]),
      data,
      'dummy',
      undefined,
      resolved,
    );
    expect(imageBlock(html, 'img_alt')).toContain('alt="Firma &quot;Ana&quot; &lt;b&gt;"');
  });

  it('imagen no resuelta (otra tienda o inexistente): la impresión no dibuja nada', () => {
    const html = composer.compose(
      definition('thermal_80', [imageSection('img_x', 90, { source: 'media', media_id: 999 })]),
      data,
      'dummy',
      undefined,
      resolved,
    );
    expect(html).not.toContain('data-section-id="img_x"');
    expect(html).not.toContain('<img');
  });

  it('en la vista previa, la imagen no resuelta o sin elegir queda como recuadro seleccionable', () => {
    const preview: PrintImageRenderContext = { ...resolved, preview: true };
    const html = composer.compose(
      definition('letter', [
        imageSection('img_x', 80, { source: 'media', media_id: 999 }),
        imageSection('img_new', 90, {}),
      ]),
      data,
      'tokenized',
      undefined,
      preview,
    );
    expect(imageBlock(html, 'img_x')).toContain('Imagen no disponible');
    expect(imageBlock(html, 'img_new')).toContain('Elige una imagen para este bloque');
    expect(html).toContain('.vx-image-placeholder {');
    // r2 H6 — the editor's test print uses this preview HTML: the help box
    // stays on screen and never reaches the paper.
    expect(html).toContain('@media print { .vx-image-missing { display: none; } }');
  });

  it('un bloque deshabilitado no imprime ni agrega CSS', () => {
    const plain = composer.compose(definition('letter', []), data);
    const html = composer.compose(
      definition('letter', [imageSection('img_off', 90, { source: 'media', media_id: 101 }, false)]),
      data,
      'dummy',
      undefined,
      resolved,
    );
    expect(html).toBe(plain);
  });

  it('la contramarca no ocupa lugar en el flujo del documento', () => {
    const html = composer.compose(
      definition('letter', [imageSection('img_wm', 90, { source: 'media', media_id: 101, mode: 'watermark' })]),
      data,
      'dummy',
      undefined,
      resolved,
    );
    // It is drawn as the background layer (print-watermark.spec.ts), never as an inline block.
    expect(html).not.toContain('class="print-section vx-image');
    expect(html).not.toContain('.vx-image {');
  });

  it('con plantilla personalizada (HTML a mano) no hay bloque de imagen', () => {
    const def = definition('letter', [imageSection('img_1', 90, { source: 'media', media_id: 101 })]);
    def.custom_template = '<p>{{store.name}}</p>';
    const html = composer.compose(def, data, 'dummy', undefined, resolved);
    expect(html).not.toContain('vx-image');
  });
});

describe('QUI-1200 P5 · bloque «Imagen» (gateway: tienda y vista previa = impresión)', () => {
  async function gatewayFor(def: PrintFormatDefinition) {
    const provider = {
      fetchDocumentData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
      getSampleData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
    };
    // Gallery rows of two stores: the scoped query must only ever return the printing store's.
    const rows = [
      { id: 101, store_id: STORE_ID, kind: 'image', s3_key: 'stores/10/apps/media/firma.png', width: 600, height: 200 },
      { id: 102, store_id: STORE_ID, kind: 'image', s3_key: 'stores/10/apps/media/barras.png', width: 900, height: 150 },
      { id: 201, store_id: OTHER_STORE_ID, kind: 'image', s3_key: 'stores/11/apps/media/ajena.png', width: 10, height: 10 },
    ];
    const findMany = jest.fn().mockImplementation(({ where }: { where: { store_id: number; id: { in: number[] }; kind: string } }) =>
      Promise.resolve(
        rows
          .filter((row) => row.store_id === where.store_id && where.id.in.includes(row.id) && row.kind === where.kind)
          .map(({ id, s3_key, width, height }) => ({ id, s3_key, width, height })),
      ),
    );
    const urls: Record<string, string> = {
      'stores/10/apps/media/firma.png': SIGNATURE_URL,
      'stores/10/apps/media/barras.png': BARCODE_URL,
      'stores/11/apps/media/ajena.png': 'https://s3.test/stores/11/ajena.png',
    };
    const s3 = { signUrl: jest.fn().mockImplementation((key: string) => Promise.resolve(urls[key])) };
    const prisma = {
      stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 7 }) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      store_print_format_configs: { findFirst: jest.fn().mockResolvedValue(null) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      print_templates: { findFirst: jest.fn().mockResolvedValue(null) },
      store_app_media: { findMany },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintGatewayService,
        PrintLayoutComposerService,
        PrintTemplateCompilerService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: S3Service, useValue: s3 },
        { provide: DocumentDataProviderRegistry, useValue: { getProvider: () => provider } },
        { provide: PrintFiscalValidatorService, useValue: { assertFiscalCompliance: jest.fn() } },
        { provide: FiscalInvoicePdfRenderService, useValue: { renderBuffer: jest.fn() } },
      ],
    }).compile();
    const service = module.get(PrintGatewayService);
    jest.spyOn(service, 'resolveEffectiveConfig').mockImplementation(async () => ({
      definition: structuredClone(def),
      is_active: true,
      gateway_enabled: false,
      is_customized: true,
    }));
    jest.spyOn(service, 'resolveBaseDefinition').mockResolvedValue(structuredClone(def));
    return { service, findMany, s3 };
  }

  const signature = imageSection('img_firma', 90, { source: 'media', media_id: 101, width_mm: 40, align: 'center' });
  const foreign = imageSection('img_ajena', 95, { source: 'media', media_id: 201 });
  const posTicket = (paper: Paper) => definition(paper, [signature, foreign]);

  it.each(PAPERS)('firma en el pie del ticket (%s): impresión = vista previa del mismo documento', async (paper) => {
    const { service } = await gatewayFor(definition(paper, [signature]));
    const format = 'pos_sale_ticket' as print_format_type_enum;
    const printed = (await service.renderDocument(STORE_ID, format, DOCUMENT_ID)).html!;
    const preview = (await service.preview(STORE_ID, format, undefined, DOCUMENT_ID)).html;

    expect(imageBlock(printed, 'img_firma')).toContain(`<img src="${SIGNATURE_URL}"`);
    expect(preview).toBe(printed);
  });

  it('solo busca imágenes de la tienda que imprime; la de otra tienda no se dibuja', async () => {
    const { service, findMany, s3 } = await gatewayFor(posTicket('thermal_80'));
    const { html } = await service.renderDocument(STORE_ID, 'pos_sale_ticket' as print_format_type_enum, DOCUMENT_ID);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: STORE_ID, id: { in: [101, 201] }, kind: 'image' } }),
    );
    expect(s3.signUrl).not.toHaveBeenCalledWith('stores/11/apps/media/ajena.png');
    expect(html).not.toContain('data-section-id="img_ajena"');
    expect(html).not.toContain('ajena');

    // In the editor preview the same block stays selectable and says why it does not print.
    const preview = (await service.preview(STORE_ID, 'pos_sale_ticket' as print_format_type_enum)).html;
    expect(imageBlock(preview, 'img_ajena')).toContain('Imagen no disponible');
    expect(preview).not.toContain('ajena.png');
  });

  it('código de barras fijo a ancho completo al final de una cotización en hoja carta', async () => {
    const def = definition('letter', [
      imageSection('img_barras', 200, { source: 'media', media_id: 102, align: 'full', alt: 'Código de barras' }),
    ]);
    const { service } = await gatewayFor(def);
    const { html } = await service.renderDocument(STORE_ID, 'quotation' as print_format_type_enum, DOCUMENT_ID);
    const block = imageBlock(html!, 'img_barras');
    expect(block).toContain(`<img src="${BARCODE_URL}" alt="Código de barras" style="width: 100%;`);
    expect(html!.lastIndexOf('data-section-id=')).toBe(html!.indexOf('data-section-id="img_barras"'));
  });

  it('r1 H8: tickets seguidos reciben la misma URL firmada (el navegador reutiliza la imagen) y la fila se busca cada vez', async () => {
    const { service, findMany, s3 } = await gatewayFor(definition('thermal_80', [signature]));
    const format = 'pos_sale_ticket' as print_format_type_enum;
    const first = (await service.renderDocument(STORE_ID, format, DOCUMENT_ID)).html!;
    const second = (await service.renderDocument(STORE_ID, format, DOCUMENT_ID)).html!;

    expect(imageBlock(second, 'img_firma')).toBe(imageBlock(first, 'img_firma'));
    expect(s3.signUrl).toHaveBeenCalledTimes(1);
    // The store scope is checked on every print: only the signature is reused.
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('un formato sin bloques de imagen no consulta la galería ni firma nada', async () => {
    const { service, findMany, s3 } = await gatewayFor(definition('thermal_80', []));
    await service.renderDocument(STORE_ID, 'pos_sale_ticket' as print_format_type_enum, DOCUMENT_ID);
    await service.preview(STORE_ID, 'pos_sale_ticket' as print_format_type_enum);
    expect(findMany).not.toHaveBeenCalled();
    expect(s3.signUrl).not.toHaveBeenCalled();
  });
});
