import { Test, TestingModule } from '@nestjs/testing';
import { PrintGatewayService } from './print-gateway.service';
import { FiscalInvoicePdfRenderService } from './fiscal-invoice-pdf-render.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { PrintLayoutComposerService } from './print-layout-composer.service';
import { PrintFiscalValidatorService } from './print-fiscal-validator.service';
import { PrintFormatDefinition } from '../interfaces/print-format.interface';

/**
 * QUI-1199 (P7) · Vista previa de una plantilla de la biblioteca en el listado
 * de Plantillas. Debe pintarse con el MISMO motor (`compose`) y la misma base
 * que el render usaría si la plantilla se asignara al formato, y nunca abrir
 * una plantilla de otra organización o de otra tienda.
 */
describe('PrintGatewayService.preview — plantilla de la biblioteca', () => {
  const definition = (id: string): PrintFormatDefinition => ({
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 2, copies: 1 },
    sections: [{ id, type: 'custom', order: 1, visible: true } as never],
  });

  const library = [
    { id: 21, organization_id: 7, store_id: null, is_system: false, format_type: 'pos_sale_ticket' },
    { id: 22, organization_id: 7, store_id: 10, is_system: false, format_type: 'pos_sale_ticket' },
    { id: 23, organization_id: 7, store_id: 99, is_system: false, format_type: 'pos_sale_ticket' },
    { id: 24, organization_id: 8, store_id: null, is_system: false, format_type: 'pos_sale_ticket' },
    { id: 25, organization_id: 7, store_id: null, is_system: false, format_type: 'quotation' },
  ];

  type Owner = { is_system?: boolean; organization_id?: number; OR?: { store_id: number | null }[] };

  function findTemplate({ where }: { where: Record<string, unknown> }) {
    const owners = (where.OR ?? []) as Owner[];
    const found = library.find(
      (t) =>
        t.id === where.id &&
        t.format_type === where.format_type &&
        owners.some(
          (o) =>
            (o.is_system === true && t.is_system) ||
            (o.organization_id === t.organization_id &&
              (o.OR ?? []).some((s) => s.store_id === t.store_id)),
        ),
    );
    return Promise.resolve(found ? { definition: definition(`lib-${found.id}`) } : null);
  }

  async function build() {
    const compose = jest.fn().mockReturnValue('<html>ticket</html>');
    const prisma = {
      stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 7 }) },
      store_print_format_configs: { findFirst: jest.fn().mockResolvedValue(null) },
      print_templates: { findFirst: jest.fn().mockImplementation(findTemplate) },
    };
    const provider = {
      getSampleData: jest.fn().mockResolvedValue({ document: {} }),
      fetchDocumentData: jest.fn().mockRejectedValue(new Error('not found')),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintGatewayService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: DocumentDataProviderRegistry, useValue: { getProvider: () => provider } },
        { provide: PrintLayoutComposerService, useValue: { compose } },
        { provide: PrintFiscalValidatorService, useValue: { assertFiscalCompliance: jest.fn() } },
        { provide: FiscalInvoicePdfRenderService, useValue: { renderBuffer: jest.fn() } },
      ],
    }).compile();
    const service = module.get(PrintGatewayService);
    const effective = jest
      .spyOn(service, 'resolveEffectiveConfig')
      .mockResolvedValue({ definition: definition('de-la-tienda') } as never);
    return { service, compose, effective, provider };
  }

  it('sin plantilla sigue previsualizando lo que imprime la tienda', async () => {
    const { service, compose, effective } = await build();

    const result = await service.preview(10, 'pos_sale_ticket');

    // r2 H16: the preview resolves read-only (no auto-seed of the store config).
    expect(effective).toHaveBeenCalledWith(10, 'pos_sale_ticket', undefined, { seed: false });
    expect(compose.mock.calls[0][0].sections[0].id).toBe('de-la-tienda');
    expect(result.html).toBe('<html>ticket</html>');
  });

  it('r6 H6 · un documento real que no se puede leer se previsualiza con el ejemplo y la respuesta lo dice', async () => {
    const { service, provider } = await build();

    const fallback = await service.preview(10, 'pos_sale_ticket', undefined, 404);
    expect(provider.fetchDocumentData).toHaveBeenCalledWith(10, 404);
    expect(provider.getSampleData).toHaveBeenCalledTimes(1);
    expect(fallback.sample_fallback).toBe(true);

    // Without a document asked for, the sample is the expected data: no flag.
    expect((await service.preview(10, 'pos_sale_ticket')).sample_fallback).toBeUndefined();
  });

  it.each([
    [21, 'de la organización'],
    [22, 'de la propia tienda'],
  ])('pinta la plantilla %s (%s) con el mismo compositor', async (templateId) => {
    const { service, compose, effective } = await build();

    const result = await service.preview(10, 'pos_sale_ticket', undefined, undefined, undefined, templateId);

    expect(effective).not.toHaveBeenCalled();
    expect(compose).toHaveBeenCalledTimes(1);
    expect(result.definition.sections[0].id).toBe(`lib-${templateId}`);
    expect(result.width_mm).toBe(80);
  });

  it('el editor de la plantilla (P9) previsualiza su borrador completo tal como se guardará, sin fundirlo', async () => {
    const { service, compose } = await build();
    const draft = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: false, margin_mm: 2, copies: 1, orientation: 'portrait' },
      sections: [{ id: 'solo-el-borrador', type: 'custom', order: 1, enabled: true }],
    };

    const result = await service.preview(10, 'pos_sale_ticket', draft, undefined, undefined, 22);

    const composed = compose.mock.calls[0][0];
    expect(composed.sections.map((s: { id: string }) => s.id)).toEqual(['solo-el-borrador']);
    // Same normalization as PATCH library/:id (thermal paper is always a roll).
    expect(composed.paper.is_roll).toBe(true);
    expect(composed.paper.orientation).toBeUndefined();
    expect(result.definition).toBe(composed);
  });

  it('r9 H6 · la plantilla con overrides vacíos se previsualiza tal cual (no responde 500)', async () => {
    const { service, compose } = await build();
    const result = await service.preview(10, 'pos_sale_ticket', {}, undefined, undefined, 22);
    expect(compose.mock.calls[0][0].sections.map((s: { id: string }) => s.id)).toEqual(['lib-22']);
    expect(result.width_mm).toBe(80);
  });

  it('r9 H6 · un borrador de plantilla sin papel responde 400 legible, no un TypeError', async () => {
    const { service, compose } = await build();
    await expect(
      service.preview(10, 'pos_sale_ticket', { sections: [] }, undefined, undefined, 22),
    ).rejects.toMatchObject({ errorCode: 'PRINT_CONFIG_VALIDATION_001' });
    expect(compose).not.toHaveBeenCalled();
  });

  it('r9 H1 · un borrador con el texto libre por encima del tope del esquema no se compila (400)', async () => {
    const { service, compose } = await build();
    const draft = { paper: definition('x').paper, sections: [], custom_template: '{{ #if a }}x'.repeat(30000) };
    await expect(
      service.preview(10, 'pos_sale_ticket', draft, undefined, undefined, 22),
    ).rejects.toMatchObject({ errorCode: 'PRINT_CONFIG_VALIDATION_001' });
    expect(compose).not.toHaveBeenCalled();
  });

  it('el borrador de una plantilla que la tienda no ve no se pinta (404)', async () => {
    const { service, compose } = await build();
    await expect(
      service.preview(10, 'pos_sale_ticket', { paper: definition('x').paper }, undefined, undefined, 23),
    ).rejects.toMatchObject({ errorCode: 'PRINT_TEMPLATE_NOT_FOUND_001' });
    expect(compose).not.toHaveBeenCalled();
  });

  it.each([
    [23, 'de otra tienda'],
    [24, 'de otra organización'],
    [25, 'de otro formato'],
  ])('responde 404 con la plantilla %s (%s) y no pinta nada', async (templateId) => {
    const { service, compose } = await build();

    await expect(
      service.preview(10, 'pos_sale_ticket', undefined, undefined, undefined, templateId),
    ).rejects.toMatchObject({ errorCode: 'PRINT_TEMPLATE_NOT_FOUND_001' });
    expect(compose).not.toHaveBeenCalled();
  });
});
