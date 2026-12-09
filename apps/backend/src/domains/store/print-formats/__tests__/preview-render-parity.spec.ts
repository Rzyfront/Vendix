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
import { normalizeRollPaper } from '../lib/normalize-roll-paper';
import { normalizeDefinition } from '../schemas/definition-normalizer';
import { PrintGatewayService } from '../services/print-gateway.service';
import { PrintLayoutComposerService } from '../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../services/print-template-compiler.service';
import { PrintFormatsService } from '../services/print-formats.service';
import { FormatAdapterRegistryService } from '../services/format-adapter-registry.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { TemplateVersionsService } from '../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../templates/core/templates-usage.service';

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

  describe('without mocking the resolution (r2 H6, H16)', () => {
    const PROFILE_TEMPLATE_ID = 77;
    const formatType = 'fiscal_electronic_invoice' as print_format_type_enum;

    /**
     * The REAL `resolveEffectiveConfig` / `resolveBaseDefinition` run over a
     * fake store: the system template, one template the invoice profile froze
     * (what that invoice reprints with) and no stored config for the store.
     */
    async function buildReal(frozenTemplateId: number | null) {
      const seed = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === formatType)!;
      const system = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
      const profile = structuredClone(system);
      profile.styles = { ...(profile.styles ?? {}), font_size_base_pt: 13 };
      profile.sections = profile.sections.filter((section) => section.id !== system.sections[0].id);

      const data = documentData(formatType);
      const provider = {
        fetchDocumentData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
        getSampleData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
      };
      const seeded = { id: 1, overrides: null, is_active: true, gateway_enabled: false, template: { definition: system } };
      const prisma = {
        stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 7, name: 'Tienda', addresses: [], organizations: {} }) },
        store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
        store_print_format_configs: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue(seeded),
          upsert: jest.fn(),
          update: jest.fn(),
        },
        invoices: {
          findFirst: jest.fn().mockResolvedValue(
            frozenTemplateId === null
              ? { profile_snapshot: { config: { format: {} } } }
              : { profile_snapshot: { config: { format: { template_id: frozenTemplateId } } } },
          ),
        },
        print_templates: {
          findFirst: jest.fn().mockImplementation(({ where }: { where: { id?: number; is_system?: boolean } }) => {
            if (where.id === PROFILE_TEMPLATE_ID) return Promise.resolve({ definition: profile, name: 'Diseno del perfil' });
            if (where.is_system === true) return Promise.resolve({ id: 1, definition: system, name: 'Sistema' });
            return Promise.resolve(null);
          }),
        },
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
      return { service: module.get(PrintGatewayService), prisma };
    }

    it('previews a document whose profile froze a template with that template, as it reprints (H6)', async () => {
      const { service } = await buildReal(PROFILE_TEMPLATE_ID);

      const preview = await service.preview(STORE_ID, formatType, undefined, DOCUMENT_ID);
      const rendered = await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID);

      expect(preview.html).toBe(rendered.html);
      expect(preview.template_source).toBe('document_profile');
      expect(preview.template_name).toBe('Diseno del perfil');
      // It is NOT the store's template: the same document without a frozen one prints differently.
      const plain = await (await buildReal(null)).service.preview(STORE_ID, formatType, undefined, DOCUMENT_ID);
      expect(preview.html).not.toBe(plain.html);
      expect(plain.template_source).toBeUndefined();
    });

    it('the editor (which always sends its draft) also previews that document with its frozen template (H6)', async () => {
      const { service } = await buildReal(PROFILE_TEMPLATE_ID);
      const seed = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === formatType)!;
      const storeDraft = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
      storeDraft.styles = { ...(storeDraft.styles ?? {}), font_size_base_pt: 9 };

      const preview = await service.preview(
        STORE_ID,
        formatType,
        storeDraft as unknown as Record<string, unknown>,
        DOCUMENT_ID,
      );
      const rendered = await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID);

      expect(preview.html).toBe(rendered.html);
      expect(preview.template_source).toBe('document_profile');
      expect(preview.template_name).toBe('Diseno del perfil');
    });

    it('editing the very template the profile froze previews its draft, unflagged (H6)', async () => {
      const { service } = await buildReal(PROFILE_TEMPLATE_ID);
      const frozen = (await service.preview(STORE_ID, formatType, undefined, DOCUMENT_ID)).html;
      const seed = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === formatType)!;
      const templateDraft = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
      templateDraft.styles = { ...(templateDraft.styles ?? {}), font_size_base_pt: 15 };

      const preview = await service.preview(
        STORE_ID,
        formatType,
        templateDraft as unknown as Record<string, unknown>,
        DOCUMENT_ID,
        undefined,
        PROFILE_TEMPLATE_ID,
      );

      expect(preview.template_source).toBeUndefined();
      expect(preview.html).not.toBe(frozen);
    });

    it('does not flag a template source when the document froze none', async () => {
      const { service } = await buildReal(null);

      const preview = await service.preview(STORE_ID, formatType, undefined, DOCUMENT_ID);
      const rendered = await service.renderDocument(STORE_ID, formatType, DOCUMENT_ID);

      expect(preview.html).toBe(rendered.html);
      expect(preview.template_source).toBeUndefined();
    });

    it('previewing a format with no stored config writes nothing and shows the same definition (H16)', async () => {
      const { service, prisma } = await buildReal(null);

      const preview = await service.preview(STORE_ID, formatType);

      expect(prisma.store_print_format_configs.create).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.upsert).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.update).not.toHaveBeenCalled();
      // The printing path still seeds, and what it seeds is what the preview showed.
      const seededConfig = await service.resolveEffectiveConfig(STORE_ID, formatType);
      expect(prisma.store_print_format_configs.create).toHaveBeenCalledTimes(1);
      expect(preview.definition).toEqual(seededConfig.definition);
    });
  });

  /**
   * r7 H21 · Historia: como dueño con una plantilla propia asignada al Ticket
   * POS y cambios ya guardados encima, edito, miro la vista previa de un
   * documento real y guardo: lo que imprime ese documento es exactamente lo
   * que vi. Todo real (resolución, fusión, validación y guardado de
   * `updateStoreFormat`, compositor); solo la base de datos está en memoria.
   */
  describe('end to end: preview -> updateStoreFormat -> renderDocument (r7 H21)', () => {
    const formatType = 'pos_sale_ticket' as print_format_type_enum;
    const STORE_TEMPLATE_ID = 55;

    async function buildEndToEnd() {
      const seed = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === formatType)!;
      const system = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
      const storeTemplate = structuredClone(system);
      storeTemplate.styles = { ...(storeTemplate.styles ?? {}), font_size_base_pt: 10 };
      storeTemplate.sections = storeTemplate.sections.map((section) =>
        section.type === 'footer'
          ? { ...section, custom_content: `${section.custom_content ?? ''}<p>Marca de la plantilla 55</p>` }
          : section,
      );
      const templates = [
        { id: 1, is_system: true, format_type: formatType, organization_id: null, store_id: null, name: 'Sistema', definition: system },
        { id: STORE_TEMPLATE_ID, is_system: false, format_type: formatType, organization_id: 7, store_id: STORE_ID, name: 'Mi ticket', definition: storeTemplate },
      ];
      const configs: Array<Record<string, any>> = [
        {
          id: 1,
          store_id: STORE_ID,
          organization_id: 7,
          format_type: formatType,
          is_active: true,
          gateway_enabled: false,
          template_id: STORE_TEMPLATE_ID,
          // Saved before: a smaller font over the assigned template.
          overrides: { v: 2, styles: { ...(storeTemplate.styles ?? {}), font_size_base_pt: 9 } },
        },
      ];
      const withTemplate = (row: Record<string, any> | undefined) =>
        row ? { ...row, template: templates.find((t) => t.id === row.template_id) ?? null } : null;
      const findConfig = ({ where }: { where: Record<string, any> }) =>
        Promise.resolve(
          withTemplate(
            configs.find(
              (row) =>
                row.store_id === where.store_id &&
                row.format_type === where.format_type &&
                (where.template_id === undefined || row.template_id === where.template_id),
            ),
          ),
        );
      const data = documentData(formatType);
      const provider = {
        fetchDocumentData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
        getSampleData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
        getAvailableTokens: () => providers.get(formatType)?.getAvailableTokens() ?? [],
      };
      const prisma = {
        stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 7, name: 'Tienda', addresses: [], organizations: {} }) },
        store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
        invoices: { findFirst: jest.fn().mockResolvedValue(null) },
        print_templates: {
          findFirst: jest.fn(({ where }: { where: Record<string, any> }) =>
            Promise.resolve(
              templates.find(
                (t) =>
                  t.format_type === where.format_type &&
                  (where.id !== undefined ? t.id === where.id : where.is_system === true ? t.is_system : false),
              ) ?? null,
            ),
          ),
        },
        store_print_format_configs: {
          findFirst: jest.fn(findConfig),
          create: jest.fn(),
          update: jest.fn(({ where, data: patch }: { where: { id: number }; data: Record<string, any> }) => {
            const row = configs.find((item) => item.id === where.id)!;
            Object.assign(row, patch);
            return Promise.resolve(withTemplate(row));
          }),
        },
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PrintGatewayService,
          PrintFormatsService,
          PrintLayoutComposerService,
          PrintTemplateCompilerService,
          PrintFiscalValidatorService,
          FormatAdapterRegistryService,
          { provide: StorePrismaService, useValue: prisma },
          { provide: OrganizationPrismaService, useValue: {} },
          { provide: DocumentDataProviderRegistry, useValue: { getProvider: () => provider } },
          { provide: FiscalInvoicePdfRenderService, useValue: { renderBuffer: jest.fn() } },
          {
            provide: TemplateVersionsService,
            useValue: { record: jest.fn(), captureOriginal: jest.fn(), forget: jest.fn() },
          },
          { provide: TemplatesUsageService, useValue: {} },
        ],
      }).compile();
      return { gateway: module.get(PrintGatewayService), formats: module.get(PrintFormatsService), configs, storeTemplate };
    }

    it('the previewed draft over the assigned template is what prints once saved', async () => {
      const { gateway, formats, configs, storeTemplate } = await buildEndToEnd();
      const before = (await gateway.renderDocument(STORE_ID, formatType, DOCUMENT_ID)).html;
      expect(before).toContain('Marca de la plantilla 55');

      // The editor always sends its whole draft (the definition it shows).
      const draft: Record<string, unknown> = {
        ...structuredClone(storeTemplate),
        v: 2,
        styles: { ...(storeTemplate.styles ?? {}), font_size_base_pt: 12 },
        sections: storeTemplate.sections.map((section) =>
          section.type === 'footer'
            ? { ...section, custom_content: String(section.custom_content).replace('Marca de la plantilla 55', 'Marca editada') }
            : section,
        ),
      };

      const preview = await gateway.preview(STORE_ID, formatType, draft, DOCUMENT_ID);
      await formats.updateStoreFormat(STORE_ID, 7, formatType, { overrides: draft });
      const rendered = await gateway.renderDocument(STORE_ID, formatType, DOCUMENT_ID);

      expect(configs[0].template_id).toBe(STORE_TEMPLATE_ID);
      expect(preview.html).toBe(rendered.html);
      expect(rendered.html).not.toBe(before);
      expect(rendered.html).toContain('Marca editada');
      expect(rendered.html).not.toContain('Marca de la plantilla 55');
    });

    it('a preview without a draft is what the saved format prints today', async () => {
      const { gateway } = await buildEndToEnd();
      const preview = await gateway.preview(STORE_ID, formatType, undefined, DOCUMENT_ID);
      const rendered = await gateway.renderDocument(STORE_ID, formatType, DOCUMENT_ID);
      expect(preview.html).toBe(rendered.html);
    });
  });
});
