/**
 * QUI-1200 (P7, S5, D10) · Protección fiscal: las imágenes nunca tapan ni
 * desplazan el CUFE, el QR ni los datos obligatorios.
 *
 * Historia: como dueño de una tienda, en la factura electrónica en hoja agrego
 * el logo como contramarca al 10 % en el centro y una firma después del QR. La
 * vista previa y la impresión muestran el CUFE, el QR, la tabla de impuestos y
 * el encabezado del emisor sobre fondo blanco, por encima de la contramarca, y
 * en el mismo orden de siempre; la firma va después del QR. Si una
 * configuración vieja trae una imagen entre el CUFE y el QR, se imprime sin esa
 * imagen (el bloque fiscal no se mueve).
 *
 * Criterios observables (HTML del compositor y del gateway):
 * - Imagen en línea entre la primera y la última sección fiscal obligatoria:
 *   no se dibuja (impresión ni vista previa); antes o después sí.
 * - Imagen en línea de un fiscal: alto máximo 60 mm en hoja y 40 mm en rollo.
 * - Contramarca de un fiscal: opacidad máxima 15 %; CUFE, QR, impuestos,
 *   encabezado y datos del documento con `z-index: 2` y fondo blanco opaco.
 * - El orden de las secciones fiscales no cambia con imágenes antes/después.
 * - Sin imágenes, el formato fiscal no recibe contexto ni CSS nuevo.
 * - Formatos no fiscales: nada de esto aplica (sin topes ni fondos).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { print_format_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../../common/services/s3.service';
import type { PrintFormatDefinition, PrintSectionDefinition } from '../../interfaces/print-format.interface';
import type { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';
import { DocumentDataProviderRegistry } from '../../providers/document-data-provider.registry';
import type { PrintImageBlock, PrintImageRenderContext } from '../../lib/print-image';
import { fiscalMisplacedImageSectionIds, fiscalWatermarkTooOpaque } from '../../lib/print-fiscal-images';
import { FiscalInvoicePdfRenderService } from '../fiscal-invoice-pdf-render.service';
import { PrintFiscalValidatorService } from '../print-fiscal-validator.service';
import { PrintGatewayService } from '../print-gateway.service';
import { PrintLayoutComposerService } from '../print-layout-composer.service';
import { PrintTemplateCompilerService } from '../print-template-compiler.service';

const STORE_ID = 10;
const DOCUMENT_ID = 900;
const STORE_LOGO_URL = 'https://s3.test/stores/10/logo.png?X-Amz-Signature=c';
const SIGNATURE_URL = 'https://s3.test/stores/10/apps/media/firma.png?X-Amz-Signature=a';
const OPAQUE_RULE =
  '.section-header, .section-doc-info, .section-cufe-box, .section-qr-fiscal, .section-taxes { position: relative; z-index: 2; background: #ffffff; }';

type Paper = 'thermal_80' | 'letter' | 'a4' | 'half_letter';

const data: StandardPrintDataModel = {
  store: { name: 'Mi Tienda', tax_id: '900123456', logo_url: STORE_LOGO_URL },
  document: { id: 1, number: 'FE-1', date: '2026-12-09', date_formatted: '09/12/2026' },
  items: [],
  taxes: [{ name: 'IVA', rate: 19, base_amount: 1000, tax_amount: 190, base_formatted: '$1.000', tax_formatted: '$190' }],
  totals: { subtotal: 1000, discount_total: 0, tax_total: 190, grand_total: 1190 },
  fiscal: { cufe: 'cufe-abc-123', qr_code_png_base64: 'iVBORw0KGgo=' },
} as unknown as StandardPrintDataModel;

const media: PrintImageRenderContext['media'] = new Map([[101, { url: SIGNATURE_URL, width: 600, height: 200 }]]);
const fiscalContext: PrintImageRenderContext = { media, fiscal: true };
const plainContext: PrintImageRenderContext = { media };

/** Factura electrónica de fábrica (orden de sus secciones obligatorias). */
function invoice(paper: Paper, extra: PrintSectionDefinition[] = []): PrintFormatDefinition {
  return {
    v: 2,
    paper: { format: paper, is_roll: paper.startsWith('thermal') } as PrintFormatDefinition['paper'],
    sections: [
      { id: 'sec_header', type: 'fiscal_header', title: 'Emisor', enabled: true, order: 10 },
      { id: 'sec_cufe', type: 'fiscal_cufe_box', title: 'CUFE', enabled: true, order: 20 },
      { id: 'sec_items', type: 'items_table', title: 'Items', enabled: true, order: 30 },
      { id: 'sec_taxes', type: 'fiscal_tax_breakdown', title: 'Impuestos', enabled: true, order: 35 },
      { id: 'sec_totals', type: 'totals_summary', title: 'Totales', enabled: true, order: 40 },
      { id: 'sec_qr', type: 'fiscal_qr_section', title: 'QR', enabled: true, order: 50 },
      { id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 60, fields: [] },
      ...extra,
    ],
  };
}

function image(id: string, order: number, block: PrintImageBlock, enabled = true): PrintSectionDefinition {
  return { id, type: 'image', title: 'Imagen', enabled, order, image: block };
}

const signature = (id: string, order: number) => image(id, order, { source: 'media', media_id: 101, width_mm: 60 });
const watermark = (opacity?: number) =>
  image('img_wm', 99, { source: 'store_logo', mode: 'watermark', width_mm: 120, ...(opacity === undefined ? {} : { opacity }) });

/** Section ids in printed order (fiscal sections use fixed ids; images their own). */
function printedOrder(html: string): string[] {
  const body = html.slice(html.indexOf('<body'));
  return [...body.matchAll(/class="print-section[^"]*" data-section-id="([^"]+)"/g)].map((match) => match[1]);
}

function imgTag(html: string, sectionId: string): string {
  const match = html.match(new RegExp(`data-section-id="${sectionId}"[^>]*><img [^>]*/>`));
  expect(match).not.toBeNull();
  return match![0];
}

describe('QUI-1200 P7 · regla fiscal de imágenes (helpers)', () => {
  it('solo cuenta las imágenes en línea habilitadas entre la primera y la última sección obligatoria', () => {
    const def = invoice('letter', [
      signature('img_antes', 5),
      signature('img_medio', 25),
      image('img_apagada', 26, { source: 'store_logo' }, false),
      image('img_wm', 27, { source: 'store_logo', mode: 'watermark' }),
      signature('img_despues', 55),
    ]);
    expect(fiscalMisplacedImageSectionIds(def)).toEqual(['img_medio']);
  });

  it('empate de orden: decide la posición real en que el compositor la imprime', () => {
    // Same order as the QR but listed after it: the stable sort prints it after the last mandatory section.
    expect(fiscalMisplacedImageSectionIds(invoice('letter', [signature('img_empate', 50)]))).toEqual([]);
    // Same order as the CUFE and listed after it: it prints between CUFE and items.
    expect(fiscalMisplacedImageSectionIds(invoice('letter', [signature('img_empate', 20)]))).toEqual(['img_empate']);
  });

  it('plantilla personalizada o una sola sección obligatoria: nada queda en medio', () => {
    expect(fiscalMisplacedImageSectionIds({ ...invoice('letter', [signature('x', 25)]), custom_template: '<p>x</p>' })).toEqual([]);
    expect(
      fiscalMisplacedImageSectionIds({
        sections: [{ type: 'fiscal_qr_section', enabled: true, order: 1 }, { type: 'image', enabled: true, order: 2, image: {} }],
      }),
    ).toEqual([]);
    expect(fiscalMisplacedImageSectionIds(null)).toEqual([]);
  });

  it('contramarca demasiado opaca: más de 15 % y habilitada', () => {
    expect(fiscalWatermarkTooOpaque(invoice('letter', [watermark(15)]))).toBe(false);
    expect(fiscalWatermarkTooOpaque(invoice('letter', [watermark(16)]))).toBe(true);
    expect(fiscalWatermarkTooOpaque(invoice('letter', [watermark()]))).toBe(false);
    expect(fiscalWatermarkTooOpaque(invoice('letter', [{ ...watermark(30), enabled: false }]))).toBe(false);
  });
});

describe('QUI-1200 P7 · protección fiscal en el compositor', () => {
  const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());
  const FISCAL_ORDER = ['sec_header', 'sec_cufe', 'sec_items', 'sec_taxes', 'sec_totals', 'sec_qr', 'sec_footer'];

  it.each<Paper>(['letter', 'a4', 'half_letter', 'thermal_80'])(
    '%s: una imagen entre los datos fiscales no se dibuja; antes y después sí, y el bloque fiscal no se mueve',
    (paper) => {
      const html = composer.compose(
        invoice(paper, [signature('img_antes', 5), signature('img_medio', 25), signature('img_despues', 55)]),
        data,
        'dummy',
        undefined,
        fiscalContext,
      );
      expect(printedOrder(html)).toEqual(['img_antes', ...FISCAL_ORDER.slice(0, 6), 'img_despues', 'sec_footer']);
      expect(html).not.toContain('data-section-id="img_medio"');
      // Same fiscal order as the same invoice without images.
      const bare = composer.compose(invoice(paper), data, 'dummy');
      expect(printedOrder(bare)).toEqual(FISCAL_ORDER);
    },
  );

  it('la vista previa no dibuja la imagen en medio: deja un recuadro que dice por qué y no sale en papel (r2 H2)', () => {
    const def = invoice('letter', [signature('img_medio', 25)]);
    const preview = composer.compose(def, data, 'dummy', undefined, { ...fiscalContext, preview: true });
    const box = preview.match(/<div class="print-section vx-image vx-image-missing vx-image-misplaced" data-section-id="img_medio">[\s\S]*?<\/div><\/div>/);
    expect(box).not.toBeNull();
    expect(box![0]).toContain('Fuera de lugar en documento fiscal');
    expect(box![0]).not.toContain('<img');
    expect(preview).not.toContain(SIGNATURE_URL);
    expect(preview).toContain('@media print { .vx-image-missing { display: none; } }');
    // The fiscal block keeps its order around the box.
    expect(printedOrder(preview)).toEqual(['sec_header', 'sec_cufe', 'img_medio', 'sec_items', 'sec_taxes', 'sec_totals', 'sec_qr', 'sec_footer']);
  });

  it.each<[Paper, number]>([
    ['letter', 60],
    ['a4', 60],
    ['half_letter', 60],
    ['thermal_80', 40],
  ])('%s: la imagen en línea de un fiscal mide como máximo %i mm de alto, conservando proporción', (paper, cap) => {
    const html = composer.compose(invoice(paper, [signature('img_despues', 55)]), data, 'dummy', undefined, fiscalContext);
    expect(imgTag(html, 'img_despues')).toContain(`max-width: 100%; max-height: ${cap}mm; object-fit: contain; opacity: 1;`);
  });

  it('formato no fiscal: la misma imagen en medio se dibuja, sin tope fiscal (solo el de una página, r2 N7)', () => {
    const html = composer.compose(invoice('letter', [signature('img_medio', 25)]), data, 'dummy', undefined, plainContext);
    expect(printedOrder(html)).toContain('img_medio');
    // Letter 279.4 mm minus the 10 mm top and bottom margins.
    expect(imgTag(html, 'img_medio')).toContain(
      'style="width: 60mm; height: auto; max-width: 100%; max-height: 259.4mm; object-fit: contain; opacity: 1;"',
    );
  });

  it.each<[number | undefined, string]>([
    [undefined, '0.1'],
    [10, '0.1'],
    [15, '0.15'],
    [30, '0.15'],
  ])('contramarca fiscal con opacidad %s imprime a %s (tope 15 %)', (opacity, printed) => {
    const html = composer.compose(invoice('letter', [watermark(opacity)]), data, 'dummy', undefined, fiscalContext);
    expect(html).toMatch(new RegExp(`<img class="vx-watermark"[^>]*opacity: ${printed.replace('.', '\\.')};`));
  });

  it.each<Paper>(['letter', 'thermal_80'])(
    '%s: con contramarca, CUFE, QR, impuestos y encabezado van encima sobre fondo blanco opaco',
    (paper) => {
      const html = composer.compose(invoice(paper, [watermark(10)]), data, 'dummy', undefined, fiscalContext);
      expect(html).toContain(OPAQUE_RULE);
      // The layer stays the container's first child; the fiscal blocks are drawn above it (z 2 > 0).
      expect(html).toMatch(/<div class="print-container is-(sheet|roll)">\s*<div class="vx-watermark-layer"/);
      for (const id of ['sec_cufe', 'sec_qr', 'sec_taxes']) expect(printedOrder(html)).toContain(id);
      expect(html).toContain('class="print-section section-cufe-box"');
      expect(html).toContain('class="print-section section-qr-fiscal"');
      expect(html).toContain('class="print-section section-taxes"');
    },
  );

  it('sin contramarca no se emite el CSS de fondos opacos (solo imágenes en línea)', () => {
    const html = composer.compose(invoice('letter', [signature('img_despues', 55)]), data, 'dummy', undefined, fiscalContext);
    expect(html).not.toContain(OPAQUE_RULE);
    expect(html).not.toContain('vx-watermark');
  });

  it('formato no fiscal con contramarca: sin fondos opacos y con su opacidad de 30 %', () => {
    const html = composer.compose(invoice('letter', [watermark(30)]), data, 'dummy', undefined, plainContext);
    expect(html).not.toContain(OPAQUE_RULE);
    expect(html).toMatch(/<img class="vx-watermark"[^>]*opacity: 0\.3;/);
  });

  it('factura sin imágenes: igual con o sin la marca fiscal (nada nuevo en la salida)', () => {
    const bare = composer.compose(invoice('letter'), data, 'dummy');
    expect(composer.compose(invoice('letter'), data, 'dummy', undefined, fiscalContext)).toBe(bare);
  });
});

describe('QUI-1200 P7 · protección fiscal en el gateway (impresión = vista previa)', () => {
  async function gatewayFor(def: PrintFormatDefinition) {
    const provider = {
      fetchDocumentData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
      getSampleData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
    };
    const findMany = jest
      .fn()
      .mockResolvedValue([{ id: 101, s3_key: 'stores/10/apps/media/firma.png', width: 600, height: 200 }]);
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
        PrintFiscalValidatorService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: S3Service, useValue: { signUrl: jest.fn().mockResolvedValue(SIGNATURE_URL) } },
        { provide: DocumentDataProviderRegistry, useValue: { getProvider: () => provider } },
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
    return service;
  }

  const def = invoice('letter', [signature('img_medio', 25), signature('img_despues', 55), watermark(30)]);

  it.each(['fiscal_electronic_invoice', 'fiscal_credit_note'])(
    '%s: una configuración vieja con la imagen en medio imprime sin ella, contramarca al 15 % y fondos opacos',
    async (format) => {
      const service = await gatewayFor(def);
      const printed = (await service.renderDocument(STORE_ID, format as print_format_type_enum, DOCUMENT_ID)).html!;
      expect(printed).not.toContain('data-section-id="img_medio"');
      expect(printedOrder(printed)).toEqual([
        'sec_header',
        'sec_cufe',
        'sec_items',
        'sec_taxes',
        'sec_totals',
        'sec_qr',
        'img_despues',
        'sec_footer',
      ]);
      expect(printed).toMatch(/<img class="vx-watermark"[^>]*opacity: 0\.15;/);
      expect(printed).toContain(OPAQUE_RULE);
      const preview = (await service.preview(STORE_ID, format as print_format_type_enum, undefined, DOCUMENT_ID)).html;
      expect(preview).toContain('vx-image-misplaced" data-section-id="img_medio"');
      expect(preview).toContain(OPAQUE_RULE);
    },
  );

  it('cotización (no fiscal): la misma definición imprime la imagen en medio y la contramarca al 30 %', async () => {
    const service = await gatewayFor(def);
    const printed = (await service.renderDocument(STORE_ID, 'quotation' as print_format_type_enum, DOCUMENT_ID)).html!;
    expect(printed).toContain('data-section-id="img_medio"');
    expect(printed).toMatch(/<img class="vx-watermark"[^>]*opacity: 0\.3;/);
    expect(printed).not.toContain(OPAQUE_RULE);
  });
});
