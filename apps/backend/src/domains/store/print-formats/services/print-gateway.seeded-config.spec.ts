import { Test, TestingModule } from '@nestjs/testing';
import { PrintGatewayService } from './print-gateway.service';
import { FiscalInvoicePdfRenderService } from './fiscal-invoice-pdf-render.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { PrintLayoutComposerService } from './print-layout-composer.service';
import { PrintFiscalValidatorService } from './print-fiscal-validator.service';
import { PrintFormatDefinition } from '../interfaces/print-format.interface';

/**
 * QUI-1199 · The first print of a format the store never configured seeds a
 * config row pointing to the system template. That row is still the factory
 * design: the editor and the list must not call it "customized".
 */
describe('PrintGatewayService.resolveEffectiveConfig — seeded factory row', () => {
  const systemDefinition: PrintFormatDefinition = {
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 2, copies: 1 },
    sections: [{ id: 'header', type: 'custom', order: 1, visible: true } as never],
  };

  async function build(existingConfig: Record<string, unknown> | null) {
    const seededRow = {
      id: 1,
      store_id: 10,
      format_type: 'pos_sale_ticket',
      is_active: true,
      gateway_enabled: false,
      template_id: 5,
      overrides: null,
      template: { id: 5, is_system: true, definition: systemDefinition },
    };
    const prisma = {
      stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 7 }) },
      store_print_format_configs: {
        findFirst: jest.fn().mockResolvedValue(existingConfig),
        create: jest.fn().mockResolvedValue(seededRow),
      },
      print_templates: {
        findFirst: jest.fn().mockResolvedValue({ id: 5, definition: systemDefinition }),
      },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintGatewayService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: DocumentDataProviderRegistry, useValue: { getProvider: jest.fn() } },
        { provide: PrintLayoutComposerService, useValue: { compose: jest.fn() } },
        { provide: PrintFiscalValidatorService, useValue: { assertFiscalCompliance: jest.fn() } },
        { provide: FiscalInvoicePdfRenderService, useValue: { renderBuffer: jest.fn() } },
      ],
    }).compile();
    return { service: module.get(PrintGatewayService), prisma, module };
  }

  it('the row seeded by the first print resolves as factory, not customized', async () => {
    const { service, prisma } = await build(null);

    const effective = await service.resolveEffectiveConfig(10, 'pos_sale_ticket');

    expect(prisma.store_print_format_configs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ template_id: 5, overrides: undefined }),
      }),
    );
    expect(effective.definition).toEqual(systemDefinition);
    expect(effective.is_customized).toBe(false);
  });

  it('Vendix Print: a 58 mm printer gets the 80 mm template at its own width', async () => {
    const { service, module } = await build(null);
    const fetchDocumentData = jest.fn().mockResolvedValue({ items: [] });
    (module.get(DocumentDataProviderRegistry).getProvider as jest.Mock).mockReturnValue({ fetchDocumentData });
    const compose = module.get(PrintLayoutComposerService).compose as jest.Mock;
    const widthOf = async (roll?: number) => {
      const { width_mm } = await service.renderDocument(10, 'pos_sale_ticket', 1, 'html', false, roll);
      return [width_mm, compose.mock.lastCall![0].paper.format];
    };

    expect(await widthOf()).toEqual([80, 'thermal_80']);
    expect(await widthOf(58)).toEqual([58, 'thermal_58']);
  });

  it('without any row and without seeding, the system template is factory too', async () => {
    const { service } = await build(null);

    const effective = await service.resolveEffectiveConfig(10, 'pos_sale_ticket', null, { seed: false });

    expect(effective.is_customized).toBe(false);
  });

  it('overrides on the seeded row make it customized', async () => {
    const { service } = await build({
      id: 1,
      template_id: 5,
      is_active: true,
      gateway_enabled: false,
      overrides: { styles: { primary_color: '#000000' } },
      template: { id: 5, is_system: true, definition: systemDefinition },
    });

    const effective = await service.resolveEffectiveConfig(10, 'pos_sale_ticket');

    expect(effective.is_customized).toBe(true);
  });

  it('a store template assigned to the format is customized', async () => {
    const { service } = await build({
      id: 1,
      template_id: 40,
      is_active: true,
      gateway_enabled: true,
      overrides: null,
      template: { id: 40, is_system: false, definition: systemDefinition },
    });

    const effective = await service.resolveEffectiveConfig(10, 'pos_sale_ticket');

    expect(effective.is_customized).toBe(true);
  });
});
