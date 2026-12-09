import { Test } from '@nestjs/testing';
import { Prisma, print_format_type_enum } from '@prisma/client';
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../prisma/seeds/print-templates.seed';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { allPrintFormatProviders } from '../../../../testing/print-format-providers';
import { TemplateVersionsService } from '../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../templates/core/templates-usage.service';
import type { PrintFormatDefinition } from '../interfaces/print-format.interface';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { FormatAdapterRegistryService } from '../services/format-adapter-registry.service';
import { PrintFiscalValidatorService } from '../services/print-fiscal-validator.service';
import { PrintFormatsService } from '../services/print-formats.service';
import { PrintGatewayService } from '../services/print-gateway.service';
import { PrintTemplateCompilerService } from '../services/print-template-compiler.service';

/**
 * QUI-1199 (P14, criterio «cada plantilla existente fue verificada») · Recorre
 * las 17 plantillas de fábrica con el servicio real de guardado (AJV, regiones
 * del adapter, catálogo de variables y validador fiscal reales):
 *
 * - editar y guardar: abrir el detalle, cambiar la tipografía e insertar una
 *   variable del catálogo del formato en un bloque de texto, guardar y dejar
 *   una versión manual;
 * - variable inválida: se rechaza con 422 y no se guarda nada;
 * - crear: una plantilla de la tienda a partir de la de fábrica;
 * - restaurar de fábrica: borra la personalización y deja versión de lo que había.
 *
 * Previsualizar e imprimir el mismo HTML lo cubre `preview-render-parity.spec.ts`
 * para los mismos 17 formatos; cada variable de cada formato,
 * `template-variables.per-variable.spec.ts`.
 *
 * Historia: como dueño de tienda, cualquier formato de impresión que abro en
 * Configuración → Plantillas lo puedo editar, guardar, copiar y volver a fábrica.
 */
describe('Cada plantilla de impresión de fábrica: crear, editar, guardar y restaurar (QUI-1199 P14)', () => {
  const STORE_ID = 10;
  const ORG_ID = 3;
  const providers = allPrintFormatProviders();
  const realGateway = Object.create(PrintGatewayService.prototype) as PrintGatewayService;

  async function build(formatType: print_format_type_enum, factory: PrintFormatDefinition) {
    const existing = { id: 77, store_id: STORE_ID, format_type: formatType, template_id: null, overrides: { v: 2 } };
    const storePrisma = {
      store_print_format_configs: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data })),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data })),
        delete: jest.fn().mockResolvedValue(existing),
      },
      withoutScope: () => ({
        print_templates: {
          create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 900, ...data })),
        },
      }),
    };
    const versions = {
      record: jest.fn().mockResolvedValue(undefined),
      captureOriginal: jest.fn().mockResolvedValue(undefined),
      forget: jest.fn().mockResolvedValue(undefined),
    };
    const module = await Test.createTestingModule({
      providers: [
        PrintFormatsService,
        PrintFiscalValidatorService,
        PrintTemplateCompilerService,
        FormatAdapterRegistryService,
        { provide: StorePrismaService, useValue: storePrisma },
        { provide: OrganizationPrismaService, useValue: {} },
        { provide: TemplateVersionsService, useValue: versions },
        {
          provide: TemplatesUsageService,
          useValue: { printTemplateUses: jest.fn().mockResolvedValue(new Map()), assertNotInUse: jest.fn() },
        },
        {
          provide: PrintGatewayService,
          useValue: {
            resolveEffectiveConfig: jest.fn().mockResolvedValue({
              definition: factory,
              is_active: true,
              gateway_enabled: false,
              is_customized: false,
            }),
            resolveBaseDefinition: jest.fn().mockResolvedValue(factory),
            isTemplateAssignable: jest.fn().mockResolvedValue(true),
            mergeDefinition: (base: PrintFormatDefinition, overrides: Record<string, unknown>) =>
              realGateway.mergeDefinition(base, overrides),
          },
        },
        { provide: DocumentDataProviderRegistry, useValue: { getProvider: (type: print_format_type_enum) => providers.get(type) } },
      ],
    }).compile();
    return { service: module.get(PrintFormatsService), storePrisma, versions, existing };
  }

  /** The editor clones the effective definition and adds a text block with a variable. */
  function editedDraft(definition: PrintFormatDefinition, content: string): Record<string, any> {
    const draft = structuredClone(definition) as Record<string, any>;
    const sections = (draft.sections ?? []) as Array<{ order?: number }>;
    const lastOrder = sections.reduce((max, s) => Math.max(max, s.order ?? 0), 0);
    draft.styles = { ...(draft.styles ?? {}), font_size_base_pt: 11 };
    draft.sections = [
      ...sections,
      { id: 'sec_p14_note', type: 'custom_text', title: 'Nota', enabled: true, order: lastOrder + 1, custom_content: content },
    ];
    return draft;
  }

  const formats = SYSTEM_PRINT_TEMPLATES.map((t) => [t.format_type as print_format_type_enum, t] as const);

  it('covers the 17 formats of the registry', () => {
    expect(formats).toHaveLength(17);
    expect(new Set(formats.map(([formatType]) => formatType))).toEqual(new Set(providers.keys()));
  });

  it.each(formats)('%s: edit, insert a catalog variable and save as a manual version', async (formatType, seed) => {
    const factory = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
    const { service, storePrisma, versions } = await build(formatType, factory);

    const detail = await service.getStoreFormatDetail(STORE_ID, formatType);
    // A variable every format prints (r6 H1: the store is not on every paper).
    const draft = editedDraft(detail.definition as PrintFormatDefinition, 'Documento {{document.number}}');

    await expect(service.updateStoreFormat(STORE_ID, ORG_ID, formatType, { overrides: draft })).resolves.toBeDefined();

    const saved = storePrisma.store_print_format_configs.create.mock.calls[0][0].data;
    expect(saved).toMatchObject({ store_id: STORE_ID, organization_id: ORG_ID, format_type: formatType });
    expect(saved.overrides.styles.font_size_base_pt).toBe(11);
    expect(saved.overrides.sections).toContainEqual(
      expect.objectContaining({ id: 'sec_p14_note', custom_content: 'Documento {{document.number}}' }),
    );
    expect(versions.record).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'print',
        ref: formatType,
        before: { template_id: null, overrides: null },
        after: { template_id: null, overrides: saved.overrides },
      }),
    );
  });

  it.each(formats)('%s: an unknown variable is rejected before saving', async (formatType, seed) => {
    const factory = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
    const { service, storePrisma, versions } = await build(formatType, factory);

    await expect(
      service.updateStoreFormat(STORE_ID, ORG_ID, formatType, {
        overrides: editedDraft(factory, '{{orden.numero_malo}}'),
      }),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_VARIABLE_INVALID_001' });
    expect(storePrisma.store_print_format_configs.create).not.toHaveBeenCalled();
    expect(versions.record).not.toHaveBeenCalled();
  });

  it.each(formats)('%s: create a store template from the factory one', async (formatType, seed) => {
    const factory = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
    const { service, versions } = await build(formatType, factory);

    const created = await service.duplicateStoreFormat(STORE_ID, ORG_ID, 5, formatType);

    expect(created).toMatchObject({
      store_id: STORE_ID,
      organization_id: ORG_ID,
      format_type: formatType,
      is_system: false,
      is_shared: false,
      name: expect.stringMatching(/\(copia\)$/),
    });
    expect(versions.record).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'print', ref: 'lib:900', source: 'original', label: 'Creada' }),
    );
  });

  it.each(formats)('%s: restore to factory keeps what the store had as a version', async (formatType, seed) => {
    const factory = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
    const { service, storePrisma, versions, existing } = await build(formatType, factory);
    storePrisma.store_print_format_configs.findFirst.mockResolvedValue(existing);

    await expect(service.resetStoreFormatToDefault(STORE_ID, formatType)).resolves.toMatchObject({ success: true });

    // Only the design goes back to the system template: the switches stay.
    expect(storePrisma.store_print_format_configs.delete).not.toHaveBeenCalled();
    expect(storePrisma.store_print_format_configs.update).toHaveBeenCalledWith({
      where: { id: existing.id },
      data: { template_id: null, overrides: Prisma.DbNull },
    });
    expect(versions.record).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'print',
        ref: formatType,
        source: 'factory',
        before: { template_id: null, overrides: existing.overrides },
        after: { template_id: null, overrides: null },
      }),
    );
  });
});
