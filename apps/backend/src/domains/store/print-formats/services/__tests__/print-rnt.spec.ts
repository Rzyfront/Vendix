/**
 * QUI-1441 · Como dueño de un negocio turístico, registro mi RNT una vez y sale
 * bajo el NIT en mis tickets, facturas y notas, sin tocar plantillas; donde lo
 * apago no sale, y sin RNT el papel es el de siempre.
 */
import type { print_format_type_enum } from '@prisma/client';
import { PDFDocument } from '@common/pdf/pdfkit';
import { InvoicePdfBuilder, type InvoicePdfData } from '../../../invoicing/services/invoice-pdf.builder';
import type { PrintFormatDefinition } from '../../interfaces/print-format.interface';
import { attachPdfPrintDesignMedia, planPdfPrintDesign, withPdfPrintDesign } from '../../lib/pdf-print-design';
import { RNT_FIELD_ID, RNT_PRINT_FORMATS, rntFromSettings } from '../../lib/print-rnt';
import { DOCUMENT_ID, STORE_ID, buildPrintGateway, factoryDefinition, printHtml } from './print-output.harness';

const RNT = '12345';
const FORMATS = [...RNT_PRINT_FORMATS] as print_format_type_enum[];
const PAPERS = [
  { format: 'thermal_58', width_mm: 58, is_roll: true, margin_mm: 1.5, copies: 1 },
  { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 1.5, copies: 1 },
  { format: 'half_letter', width_mm: 139.7, height_mm: 215.9, is_roll: false, margin_mm: 8, copies: 1 },
  { format: 'letter', width_mm: 215.9, height_mm: 279.4, is_roll: false, margin_mm: 10, copies: 1 },
] as PrintFormatDefinition['paper'][];

function turnedOff(definition: PrintFormatDefinition): PrintFormatDefinition {
  return {
    ...definition,
    sections: definition.sections.map((section) =>
      ['header', 'fiscal_header'].includes(section.type)
        ? { ...section, fields: [...(section.fields ?? []), { id: RNT_FIELD_ID, key: 'store.rnt', label: 'RNT', enabled: false }] }
        : section,
    ) as PrintFormatDefinition['sections'],
  };
}

async function print(
  formatType: print_format_type_enum,
  definition: PrintFormatDefinition,
  rnt: string,
  path: 'render' | 'preview' = 'render',
): Promise<string> {
  const service = await buildPrintGateway(formatType, definition);
  const { prisma } = service as unknown as { prisma: { store_settings: { findFirst: jest.Mock } } };
  prisma.store_settings.findFirst.mockResolvedValue({ settings: { hospitality: { rnt_number: rnt } } });
  if (path === 'preview') return (await service.preview(STORE_ID, formatType)).html;
  return (await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID)).html!;
}

describe('RNT en el papel (QUI-1441)', () => {
  it.each(FORMATS)('%s: con la plantilla de fábrica sale una vez, justo debajo del NIT', async (formatType) => {
    const html = await print(formatType, factoryDefinition(formatType), ` ${RNT} `);
    expect(html).toMatch(/class="store-nit"[^>]*>[^<]*<\/div><div class="store-rnt"[^>]*>RNT 12345<\/div>/);
    expect(html.match(/RNT 12345/g)).toHaveLength(1);
  });

  it.each(FORMATS)('%s: apagado en su plantilla no sale', async (formatType) => {
    expect(await print(formatType, turnedOff(factoryDefinition(formatType)), RNT)).not.toContain('store-rnt');
  });

  it.each(FORMATS)('%s: sin RNT el papel es idéntico al de siempre', async (formatType) => {
    const html = await print(formatType, factoryDefinition(formatType), '  ');
    expect(html).not.toContain('RNT');
    expect(html).toBe(await printHtml(formatType, factoryDefinition(formatType)));
  });

  it.each(PAPERS.map((paper) => [paper.format, paper] as const))('sale en papel %s', async (_name, paper) => {
    const formatType = 'pos_sale_ticket' as print_format_type_enum;
    expect(await print(formatType, { ...factoryDefinition(formatType), paper }, RNT)).toContain('>RNT 12345<');
  });

  it('la vista previa del editor muestra el RNT de la tienda, no el de la muestra', async () => {
    const formatType = 'pos_sale_ticket' as print_format_type_enum;
    expect(await print(formatType, factoryDefinition(formatType), '67890', 'preview')).toContain('RNT 67890');
    expect(await print(formatType, factoryDefinition(formatType), '', 'preview')).not.toContain('RNT');
  });

  it('imprimir lee los ajustes de la tienda una sola vez: zona horaria y RNT salen de la misma fila', async () => {
    const formatType = 'pos_sale_ticket' as print_format_type_enum;
    const service = await buildPrintGateway(formatType, factoryDefinition(formatType));
    const { prisma } = service as unknown as { prisma: { store_settings: { findFirst: jest.Mock } } };
    prisma.store_settings.findFirst.mockClear();
    prisma.store_settings.findFirst.mockResolvedValue({ settings: { hospitality: { rnt_number: RNT } } });
    expect((await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID)).html).toContain('RNT 12345');
    expect(prisma.store_settings.findFirst).toHaveBeenCalledTimes(1);
  });

  it('si no se pueden leer los ajustes, el ticket sale igual, sin RNT', async () => {
    const formatType = 'pos_sale_ticket' as print_format_type_enum;
    const service = await buildPrintGateway(formatType, factoryDefinition(formatType));
    const { prisma } = service as unknown as { prisma: { store_settings: { findFirst: jest.Mock } } };
    prisma.store_settings.findFirst.mockRejectedValue(new Error('sin base'));
    expect((await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID)).html).toBe(
      await printHtml(formatType, factoryDefinition(formatType)),
    );
  });

  it.each(['RNT 12345', 'rnt: 12345', 'RNT12345', '12345'])('escrito como «%s» se imprime una sola vez «RNT»', (typed) => {
    expect(rntFromSettings({ hospitality: { rnt_number: typed } })).toBe(RNT);
  });

  it('escribir solo «RNT» es no tener número', () => {
    expect(rntFromSettings({ hospitality: { rnt_number: ' RNT ' } })).toBeNull();
  });

  it('dice qué RNT imprime el ticket: el de la tienda, o ninguno si está apagado o el diseño libre no lo pide', async () => {
    const formatType = 'pos_sale_ticket' as print_format_type_enum;
    const factory = factoryDefinition(formatType);
    const service = await buildPrintGateway(formatType, factory);
    const { prisma } = service as unknown as { prisma: { store_settings: { findFirst: jest.Mock } } };
    prisma.store_settings.findFirst.mockResolvedValue({ settings: { hospitality: { rnt_number: 'RNT 12345' } } });
    const printed = (definition: PrintFormatDefinition, type = formatType) =>
      service.resolvePrintedRnt(STORE_ID, type, definition);

    expect(await printed(factory)).toBe(RNT);
    expect(await printed(turnedOff(factory))).toBeNull();
    expect(await printed({ ...factory, custom_template: '<p>{{store.tax_id}}</p>' })).toBeNull();
    expect(await printed({ ...factory, custom_template: '<p>{{store.rnt}}</p>' })).toBe(RNT);
    expect(await printed(factory, 'quotation' as print_format_type_enum)).toBeNull();
  });

  it('la cotización y la comanda no lo imprimen', async () => {
    for (const formatType of ['quotation', 'kitchen_ticket'] as print_format_type_enum[]) {
      expect(await print(formatType, factoryDefinition(formatType), RNT)).not.toContain('RNT 12345');
    }
  });
});

describe('RNT en el PDF de facturas y notas (QUI-1441)', () => {
  const data = (over: Partial<InvoicePdfData> = {}): InvoicePdfData => ({
    company_name: 'Hotel de Prueba S.A.S.',
    company_nit: '900123456-8',
    company_rnt: RNT,
    customer_name: 'Consumidor Final',
    invoice_number: 'FV-1',
    invoice_type: 'sales_invoice',
    issue_date: '27/12/2026',
    currency: 'COP',
    items: [],
    taxes: [],
    subtotal_amount: 0,
    discount_amount: 0,
    tax_amount: 0,
    withholding_amount: 0,
    total_amount: 0,
    ...over,
  });

  async function pdfTexts(input: InvoicePdfData): Promise<string[]> {
    const spy = jest.spyOn(PDFDocument.prototype, 'text');
    try {
      await InvoicePdfBuilder.generate(input);
      return spy.mock.calls.map(([text]) => String(text));
    } finally {
      spy.mockRestore();
    }
  }

  it.each(['thermal_58', 'thermal_80', 'half_letter', 'letter'] as const)('%s: sale justo debajo del NIT', async (format) => {
    const texts = await pdfTexts(data({ format }));
    expect(texts[texts.indexOf('NIT: 900123456-8') + 1]).toBe('RNT 12345');
  });

  it.each(['credit_note', 'debit_note'])('sale en la nota: %s', async (invoice_type) => {
    expect(await pdfTexts(data({ invoice_type }))).toContain('RNT 12345');
  });

  it('sin RNT no se dibuja nada', async () => {
    expect((await pdfTexts(data({ company_rnt: undefined }))).some((text) => text.includes('RNT'))).toBe(false);
  });

  it('apagado en la plantilla de la factura no sale en su PDF', async () => {
    const definition = turnedOff(factoryDefinition('fiscal_electronic_invoice'));
    const design = attachPdfPrintDesignMedia(planPdfPrintDesign(definition, { fiscal: true })!, new Map());
    const printed = await withPdfPrintDesign(data(), design, false);
    expect((await pdfTexts(printed)).some((text) => text.includes('RNT'))).toBe(false);
  });
});
