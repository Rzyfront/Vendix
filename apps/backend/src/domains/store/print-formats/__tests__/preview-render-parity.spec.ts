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
});
