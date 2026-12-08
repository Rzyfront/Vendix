import { Test, TestingModule } from '@nestjs/testing';
import { print_format_type_enum } from '@prisma/client';
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../prisma/seeds/print-templates.seed';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { allPrintFormatProviders } from '../../../../testing/print-format-providers';
import {
  buildPrintSampleData,
  buildPrintVariableCatalog,
} from '../../templates/variables/print-variables.catalog';
import type { PrintFormatDefinition } from '../interfaces/print-format.interface';
import type { StandardPrintDataModel } from '../interfaces/standard-print-data.model';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { FiscalInvoicePdfRenderService } from '../services/fiscal-invoice-pdf-render.service';
import { PrintFiscalValidatorService } from '../services/print-fiscal-validator.service';
import { pdfText } from '../../documents/templates/pdf-text.testutil';
import { normalizeRollPaper } from '../lib/normalize-roll-paper';
import { normalizeDefinition } from '../schemas/definition-normalizer';
import { PrintGatewayService } from '../services/print-gateway.service';
import { PrintLayoutComposerService } from '../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../services/print-template-compiler.service';

/**
 * QUI-1199 (P9, S6, D13) · What the editor previews is what prints.
 *
 * For every format, the preview of a real document and the render of that
 * same document go through the real composer and must give the SAME HTML:
 * with what the store prints today and with a draft once it is saved. The
 * store row deliberately carries other data than the document so a preview
 * that paints the store over the document (as it did) shows up here.
 */
describe('PrintGatewayService · preview = render (QUI-1199 P9)', () => {
  const STORE_ID = 10;
  const DOCUMENT_ID = 501;
  const providers = allPrintFormatProviders();

  function documentData(formatType: print_format_type_enum): StandardPrintDataModel {
    const catalog = buildPrintVariableCatalog(
      formatType,
      providers.get(formatType)?.getAvailableTokens() ?? [],
    );
    return buildPrintSampleData(catalog) as unknown as StandardPrintDataModel;
  }

  async function build(formatType: print_format_type_enum, base: PrintFormatDefinition) {
    const data = documentData(formatType);
    const sample = documentData(formatType);
    const provider = {
      // A fresh copy per call: the gateway must not depend on mutating it.
      fetchDocumentData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
      getSampleData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(sample))),
    };
    const prisma = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          organization_id: 7,
          name: 'Nombre de la fila de la tienda',
          tax_id: '999999999-9',
          logo_url: null,
          addresses: [{ address_line1: 'Otra dirección 1', city: 'Otra ciudad' }],
          organizations: { name: 'Org', legal_name: 'Razón de la organización', logo_url: null },
        }),
      },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      store_print_format_configs: { findFirst: jest.fn().mockResolvedValue(null) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      print_templates: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintGatewayService,
        PrintLayoutComposerService,
        PrintTemplateCompilerService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: DocumentDataProviderRegistry, useValue: { getProvider: () => provider } },
        { provide: PrintFiscalValidatorService, useValue: { assertFiscalCompliance: jest.fn() } },
        { provide: FiscalInvoicePdfRenderService, useValue: { renderBuffer: jest.fn() } },
      ],
    }).compile();
    const service = module.get(PrintGatewayService);
    let saved: Record<string, unknown> | null = null;
    jest.spyOn(service, 'resolveEffectiveConfig').mockImplementation(async () => ({
      definition: saved ? service.mergeDefinition(base, saved) : base,
      is_active: true,
      gateway_enabled: false,
      is_customized: saved !== null,
    }));
    jest.spyOn(service, 'resolveBaseDefinition').mockResolvedValue(base);
    return {
      service,
      provider,
      save: (overrides: Record<string, unknown>) => {
        saved = overrides;
      },
    };
  }

  const formats = SYSTEM_PRINT_TEMPLATES.map((t) => [t.format_type, t] as const);

  it('covers every format of the registry', () => {
    expect(new Set(formats.map(([formatType]) => formatType))).toEqual(new Set(providers.keys()));
  });

  it.each(formats)('%s: the preview of a document is the HTML that prints', async (formatType, seed) => {
    const base = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
    const { service, provider } = await build(formatType, base);

    const preview = await service.preview(STORE_ID, formatType, undefined, DOCUMENT_ID);
    const rendered = await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID);

    expect(provider.fetchDocumentData).toHaveBeenCalledWith(STORE_ID, DOCUMENT_ID);
    expect(provider.getSampleData).not.toHaveBeenCalled();
    expect(preview.html).toBe(rendered.html);
    expect(preview.width_mm).toBe(rendered.width_mm);
    expect(preview.printable_width_mm).toBe(rendered.printable_width_mm);
    expect(preview.is_roll).toBe(rendered.is_roll);
  });

  it.each(formats)('%s: a previewed draft prints the same once saved', async (formatType, seed) => {
    const base = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
    const { service, save } = await build(formatType, base);
    const draft: Record<string, unknown> = {
      ...structuredClone(base),
      styles: { ...(base.styles ?? {}), font_size_base_pt: 11 },
    };

    const preview = await service.preview(STORE_ID, formatType, draft, DOCUMENT_ID);
    save(draft);
    const rendered = await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID);

    expect(preview.html).toBe(rendered.html);
  });

  describe('with a format that already has stored overrides (r1 H4)', () => {
    const [formatType, seed] = formats[0];
    const priorOverrides = (base: PrintFormatDefinition): Record<string, unknown> => ({
      v: 2,
      styles: { ...(base.styles ?? {}), font_size_base_pt: 9 },
      custom_template: '<div class="old-custom">OLD CUSTOM</div>',
    });

    it('previews a draft that drops custom_template as the saved format prints it', async () => {
      const base = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
      const { service, save } = await build(formatType, base);
      save(priorOverrides(base));
      const draft: Record<string, unknown> = {
        v: 2,
        styles: { ...(base.styles ?? {}), font_size_base_pt: 11 },
      };

      const preview = await service.preview(STORE_ID, formatType, draft, DOCUMENT_ID);
      save(draft);
      const rendered = await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID);

      expect(preview.html).not.toContain('OLD CUSTOM');
      expect(preview.html).toBe(rendered.html);
    });

    it('previews a thermal draft carrying orientation as the save normalizes it', async () => {
      const base = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
      const { service, save } = await build(formatType, base);
      save(priorOverrides(base));
      const draft: Record<string, unknown> = {
        v: 2,
        paper: { ...base.paper, format: 'thermal_80', orientation: 'landscape', is_roll: false },
      };

      const preview = await service.preview(STORE_ID, formatType, draft, DOCUMENT_ID);
      save(normalizeRollPaper(normalizeDefinition(draft) as Record<string, any>));
      const rendered = await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID);

      expect(preview.is_roll).toBe(true);
      expect(preview.html).toBe(rendered.html);
      expect(preview.width_mm).toBe(rendered.width_mm);
    });
  });

  it('downloads the same preview (draft + sample data) as a real PDF (r1 H6)', async () => {
    const [formatType, seed] = formats[0];
    const base = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
    const { service, provider } = await build(formatType, base);

    const pdf = await service.previewPdf(STORE_ID, formatType, { v: 2, styles: { ...(base.styles ?? {}), font_size_base_pt: 11 } });

    expect(provider.getSampleData).toHaveBeenCalledWith(STORE_ID);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfText(pdf)).toContain('Nombre de la fila de la tienda');
  });

  it('without a document the preview keeps showing the store identity over the sample', async () => {
    const [formatType, seed] = formats[0];
    const { service, provider } = await build(
      formatType,
      structuredClone(seed.definition) as unknown as PrintFormatDefinition,
    );

    const preview = await service.preview(STORE_ID, formatType);

    expect(provider.getSampleData).toHaveBeenCalledWith(STORE_ID);
    expect(preview.html).toContain('Nombre de la fila de la tienda');
  });

  it('embeds the store logo in the downloaded PDF and never fetches other images (r1 H6)', async () => {
    const [formatType, seed] = formats[0];
    const { service } = await build(formatType, structuredClone(seed.definition) as unknown as PrintFormatDefinition);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const downloadImage = jest.fn().mockResolvedValue(png);
    (service as unknown as { s3Service: unknown }).s3Service = { downloadImage };
    (service as unknown as { prisma: { stores: { findFirst: jest.Mock } } }).prisma.stores.findFirst.mockResolvedValue({
      logo_url: 'stores/10/logo.png',
      organizations: { logo_url: null },
    });
    jest.spyOn(service, 'preview').mockResolvedValue({
      html: '<body><img src="https://bucket.s3.amazonaws.com/stores/10/logo.png?X-Amz-Signature=abc" /><img src="https://evil.example/x.png" /><div>Cuerpo</div></body>',
      definition: structuredClone(seed.definition),
    } as never);

    const pdf = await service.previewPdf(STORE_ID, formatType);

    expect(downloadImage).toHaveBeenCalledTimes(1);
    expect(downloadImage).toHaveBeenCalledWith('stores/10/logo.png');
    // The logo is drawn; the foreign URL was neither fetched nor drawn.
    expect(pdf.toString('latin1')).toContain('/Subtype /Image');
    expect(pdfText(pdf)).toContain('Cuerpo');
  });
});
