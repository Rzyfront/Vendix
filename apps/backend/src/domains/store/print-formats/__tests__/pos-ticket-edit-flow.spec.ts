import { Test } from '@nestjs/testing';
import { PrintFormatsService } from '../services/print-formats.service';
import { PrintGatewayService } from '../services/print-gateway.service';
import { PrintFiscalValidatorService } from '../services/print-fiscal-validator.service';
import { PrintTemplateCompilerService } from '../services/print-template-compiler.service';
import { FormatAdapterRegistryService } from '../services/format-adapter-registry.service';
import { TemplateVersionsService } from '../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../templates/core/templates-usage.service';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { PrintFormatDefinition } from '../interfaces/print-format.interface';
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../prisma/seeds/print-templates.seed';

/**
 * QUI-1199 E-P9 — «al editar la plantilla del ticket de POS sale un error y no
 * deja editar». Recorre el flujo del editor contra el servicio real de
 * guardado (validador fiscal real, fusión real del render y compilador real):
 * abrir el detalle → editar → previsualizar → guardar.
 *
 * Causa reproducida: al insertar la leyenda no fiscal desde el editor, este
 * escribía `{{ document.non_fiscal_disclaimer }}` (con espacios). El
 * compilador no la reconocía (imprimía la variable literal, E-P1) y el
 * validador exigía la forma compacta, así que guardar respondía
 * `PRINT_TICKET_DISCLAIMER_REQUIRED_001` aunque la leyenda estaba (E-P2).
 * Además el guardado validaba una fusión superficial distinta de la que se
 * imprime (E-P10).
 */
describe('Ticket POS — flujo de edición completo (E-P9)', () => {
  const systemPos = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === 'pos_sale_ticket')!;
  const systemDefinition = systemPos.definition as unknown as PrintFormatDefinition;
  const disclaimerText = 'Este documento no es una factura electrónica de venta';

  let service: PrintFormatsService;
  let compiler: PrintTemplateCompilerService;
  let storePrisma: {
    store_print_format_configs: Record<'findFirst' | 'findMany' | 'create' | 'update' | 'delete', jest.Mock>;
  };

  beforeEach(async () => {
    storePrisma = {
      store_print_format_configs: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn().mockResolvedValue({ id: 1 }),
        delete: jest.fn().mockResolvedValue({ id: 1 }),
      },
    };
    const realGateway = Object.create(PrintGatewayService.prototype) as PrintGatewayService;
    const module = await Test.createTestingModule({
      providers: [
        PrintFormatsService,
        PrintFiscalValidatorService,
        PrintTemplateCompilerService,
        FormatAdapterRegistryService,
        { provide: StorePrismaService, useValue: storePrisma },
        { provide: OrganizationPrismaService, useValue: {} },
        { provide: TemplateVersionsService, useValue: {
            record: jest.fn().mockResolvedValue(undefined),
            captureOriginal: jest.fn().mockResolvedValue(undefined),
            forget: jest.fn().mockResolvedValue(undefined),
          } },
        {
          provide: TemplatesUsageService,
          useValue: { printTemplateUses: jest.fn().mockResolvedValue(new Map()), assertNotInUse: jest.fn() },
        },
        {
          provide: PrintGatewayService,
          useValue: {
            resolveEffectiveConfig: jest.fn().mockResolvedValue({
              definition: systemDefinition,
              is_active: true,
              gateway_enabled: false,
              is_customized: false,
            }),
            resolveBaseDefinition: jest.fn().mockResolvedValue(systemDefinition),
            isTemplateAssignable: jest.fn().mockResolvedValue(true),
            mergeDefinition: (base: PrintFormatDefinition, overrides: Record<string, unknown>) =>
              realGateway.mergeDefinition(base, overrides),
          },
        },
        {
          provide: DocumentDataProviderRegistry,
          useValue: {
            getProvider: jest.fn().mockReturnValue({ getAvailableTokens: jest.fn().mockReturnValue([]) }),
          },
        },
      ],
    }).compile();
    service = module.get(PrintFormatsService);
    compiler = module.get(PrintTemplateCompilerService);
  });

  async function openDraft(): Promise<PrintFormatDefinition> {
    const detail = await service.getStoreFormatDetail(10, 'pos_sale_ticket');
    // El editor clona la definición efectiva como borrador.
    return JSON.parse(JSON.stringify(detail.definition));
  }

  it('abre el detalle y guarda el borrador estructurado sin cambios', async () => {
    const draft = await openDraft();
    await expect(
      service.updateStoreFormat(10, 3, 'pos_sale_ticket', { overrides: draft as unknown as Record<string, unknown> }),
    ).resolves.toBeDefined();
    expect(storePrisma.store_print_format_configs.create).toHaveBeenCalledTimes(1);
  });

  it('plantilla personalizada con la leyenda insertada desde el editor: la vista previa la muestra y se guarda', async () => {
    const draft = await openDraft();
    // Lo que insertaba el editor: con espacios dentro de las llaves.
    draft.custom_template =
      '<h1>{{ store.name }}</h1><p>Total: {{ money totals.grand_total }}</p><small>{{ document.non_fiscal_disclaimer }}</small>';

    const preview = compiler.compile(draft.custom_template, {
      store: { name: 'Tienda Demo' },
      totals: { grand_total: 25000 },
      document: { non_fiscal_disclaimer: disclaimerText },
    });
    expect(preview.compiled).toBe(
      `<h1>Tienda Demo</h1><p>Total: $25.000</p><small>${disclaimerText}</small>`,
    );
    expect(preview.compiled).not.toContain('{{');

    await expect(
      service.updateStoreFormat(10, 3, 'pos_sale_ticket', { overrides: draft as unknown as Record<string, unknown> }),
    ).resolves.toBeDefined();
    const saved = storePrisma.store_print_format_configs.create.mock.calls[0][0].data.overrides;
    expect(saved.custom_template).toContain('{{ document.non_fiscal_disclaimer }}');
  });

  it('E-P8: ocultar la leyenda no fiscal sigue bloqueado, con explicación en español', async () => {
    const draft = await openDraft();
    const footer = draft.sections.find((s) => s.type === 'footer')!;
    footer.fields = (footer.fields ?? []).map((f) => (f.id === 'f_disclaimer' ? { ...f, enabled: false } : f));

    await expect(
      service.updateStoreFormat(10, 3, 'pos_sale_ticket', { overrides: draft as unknown as Record<string, unknown> }),
    ).rejects.toMatchObject({
      errorCode: 'PRINT_TICKET_DISCLAIMER_REQUIRED_001',
      message: expect.stringContaining('debe declarar que no es factura electrónica'),
    });
    expect(storePrisma.store_print_format_configs.create).not.toHaveBeenCalled();
  });

  it('E-P3: una sección soltada con orden decimal se rechaza con mensaje en español', async () => {
    const draft = await openDraft();
    draft.sections.push({
      id: 'sec_dropped_1',
      type: 'custom_text',
      title: 'Mesa',
      enabled: true,
      order: 2.5,
      custom_content: '{{document.table_number}}',
    });

    await expect(
      service.updateStoreFormat(10, 3, 'pos_sale_ticket', { overrides: draft as unknown as Record<string, unknown> }),
    ).rejects.toMatchObject({
      errorCode: 'PRINT_CONFIG_VALIDATION_001',
      message: 'No se puede guardar el formato: el orden de las secciones debe ser un número entero.',
    });
  });

  it('r9 H5 · un ticket guardado antes de la regla, sin leyenda, se puede seguir editando (cambiar la letra)', async () => {
    const legacy = { v: 2, paper: systemDefinition.paper, custom_template: '<h1>{{store.name}}</h1>' };
    storePrisma.store_print_format_configs.findFirst.mockResolvedValue({
      id: 1, is_active: true, gateway_enabled: false, template_id: null, overrides: legacy,
    });
    await expect(
      service.updateStoreFormat(10, 3, 'pos_sale_ticket', {
        overrides: { ...legacy, styles: { font_size_base_pt: 10 } },
      }),
    ).resolves.toBeDefined();
    expect(storePrisma.store_print_format_configs.update).toHaveBeenCalledTimes(1);
  });
});
