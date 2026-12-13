/**
 * QUI-1200 (P5, S3, S4, D4, D5, D6, D8) · Validación del bloque «Imagen» al guardar.
 *
 * Historia: como dueño de una tienda guardo un formato con mi firma y un
 * código de barras de la galería; si el formato trae más de 8 imágenes, dos
 * contramarcas, una contramarca demasiado oscura o una imagen que no es de mi
 * tienda, el guardado se rechaza con un mensaje en español que dice qué
 * arreglar. Una plantilla de la organización (la ven todas las tiendas) solo
 * puede llevar el logo de la tienda, nunca una imagen de la galería de una.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { OrganizationPrismaService } from '../../../../../prisma/services/organization-prisma.service';
import { TemplateVersionsService } from '../../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../../templates/core/templates-usage.service';
import { DocumentDataProviderRegistry } from '../../providers/document-data-provider.registry';
import { validatePrintFormatDefinition } from '../../schemas/ajv-instance';
import { describeDefinitionErrors } from '../../schemas/describe-definition-errors';
import { FormatAdapterRegistryService } from '../format-adapter-registry.service';
import { PrintFiscalValidatorService } from '../print-fiscal-validator.service';
import { PrintFormatsService } from '../print-formats.service';
import { PrintGatewayService } from '../print-gateway.service';

const STORE_ID = 10;
const ORG_ID = 3;

function imageSection(id: string, image: Record<string, unknown> | undefined, order = 90) {
  return { id, type: 'image', title: 'Imagen', enabled: true, order, ...(image ? { image } : {}) };
}

function def(sections: unknown[]) {
  return {
    v: 2,
    paper: { format: 'letter', width_mm: 215.9, height_mm: 279.4, is_roll: false, margin_mm: 10, copies: 1 },
    sections,
  };
}

function messageOf(definition: unknown): string {
  const result = validatePrintFormatDefinition(definition);
  expect(result.valid).toBe(false);
  return describeDefinitionErrors(result.errors);
}

describe('QUI-1200 P5 · esquema del bloque «Imagen»', () => {
  it('acepta firma de la galería, logo de la tienda y una contramarca', () => {
    const result = validatePrintFormatDefinition(
      def([
        imageSection('img_firma', { source: 'media', media_id: 101, width_mm: 40, align: 'center', opacity: 100, alt: 'Firma' }),
        imageSection('img_logo', { source: 'store_logo', align: 'full' }),
        imageSection('img_wm', { source: 'store_logo', mode: 'watermark', watermark_position: 'center', opacity: 10, width_mm: 120 }),
        imageSection('img_nueva', {}),
      ]),
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('una sección de imagen sin su configuración no se guarda', () => {
    expect(messageOf(def([imageSection('img_1', undefined)]))).toContain('la configuración de una imagen no es válida');
  });

  it('nunca guarda una URL en el bloque', () => {
    expect(
      messageOf(def([imageSection('img_1', { source: 'media', media_id: 1, url: 'https://ejemplo.com/firma.png' })])),
    ).toContain('la configuración de una imagen no es válida');
  });

  it('rangos: ancho 5..200 mm, opacidad 5..100 %, alineación y posición conocidas', () => {
    for (const image of [
      { source: 'media', media_id: 1, width_mm: 4 },
      { source: 'media', media_id: 1, width_mm: 201 },
      { source: 'media', media_id: 1, opacity: 0 },
      { source: 'media', media_id: 1, align: 'justify' },
      { source: 'media', media_id: 1, mode: 'watermark', watermark_position: 'middle' },
      { source: 'url' },
    ]) {
      expect(validatePrintFormatDefinition(def([imageSection('img_1', image)])).valid).toBe(false);
    }
  });

  it('una imagen de la galería debe decir cuál', () => {
    expect(messageOf(def([imageSection('img_1', { source: 'media' })]))).toContain(
      'una imagen de la galería debe indicar cuál imagen usar',
    );
  });

  it('máximo 8 imágenes por formato', () => {
    const nine = Array.from({ length: 9 }, (_, i) => imageSection(`img_${i}`, { source: 'store_logo' }, i));
    expect(messageOf(def(nine))).toContain('el formato admite como máximo 8 imágenes');
    expect(validatePrintFormatDefinition(def(nine.slice(0, 8))).valid).toBe(true);
  });

  it('una sola contramarca por formato', () => {
    const two = [
      imageSection('img_wm1', { source: 'store_logo', mode: 'watermark' }),
      imageSection('img_wm2', { source: 'store_logo', mode: 'watermark' }),
    ];
    expect(messageOf(def(two))).toContain('el formato admite una sola contramarca');
  });

  it('la contramarca no pasa de 30 % de opacidad (el texto sigue legible)', () => {
    expect(
      messageOf(def([imageSection('img_wm', { source: 'store_logo', mode: 'watermark', opacity: 40 })])),
    ).toContain('la opacidad de la contramarca debe ser como máximo 30 %');
  });
});

describe('QUI-1200 P5 · al guardar, las imágenes son de la tienda (D4) y la organización no lleva galería (D8)', () => {
  async function build(ownedIds: number[]) {
    const findMany = jest.fn().mockImplementation(({ where }: { where: { store_id: number; id: { in: number[] } } }) =>
      Promise.resolve(
        where.store_id === STORE_ID ? where.id.in.filter((id) => ownedIds.includes(id)).map((id) => ({ id })) : [],
      ),
    );
    const storePrisma = {
      store_print_format_configs: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn().mockResolvedValue({ id: 1 }),
      },
      store_app_media: { findMany },
    };
    const orgPrisma = { print_templates: { create: jest.fn().mockResolvedValue({ id: 5 }) } };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintFormatsService,
        { provide: StorePrismaService, useValue: storePrisma },
        { provide: OrganizationPrismaService, useValue: orgPrisma },
        {
          provide: TemplateVersionsService,
          useValue: { record: jest.fn(), captureOriginal: jest.fn(), forget: jest.fn() },
        },
        { provide: TemplatesUsageService, useValue: { printTemplateUses: jest.fn(), assertNotInUse: jest.fn() } },
        {
          provide: PrintGatewayService,
          useValue: {
            resolveBaseDefinition: jest.fn().mockResolvedValue(def([])),
            mergeDefinition: jest.fn().mockImplementation((_base: unknown, next: unknown) => next),
            resolveEffectiveConfig: jest.fn().mockResolvedValue({ definition: def([]), is_active: true }),
          },
        },
        { provide: PrintFiscalValidatorService, useValue: { assertFiscalCompliance: jest.fn(), assertSaveCompliance: jest.fn() } },
        {
          provide: DocumentDataProviderRegistry,
          useValue: { getProvider: jest.fn().mockReturnValue({ getAvailableTokens: jest.fn().mockReturnValue([]) }) },
        },
        FormatAdapterRegistryService,
      ],
    }).compile();
    const service = module.get(PrintFormatsService);
    jest.spyOn(service, 'getStoreFormatDetail').mockResolvedValue({} as never);
    return { service, storePrisma, orgPrisma, findMany };
  }

  it('guarda un formato con la firma de la tienda', async () => {
    const { service, storePrisma, findMany } = await build([101]);
    await service.updateStoreFormat(
      STORE_ID,
      ORG_ID,
      'pos_sale_ticket',
      { overrides: def([imageSection('img_firma', { source: 'media', media_id: 101 })]) },
      { skipVariableValidation: true },
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: STORE_ID, id: { in: [101] }, kind: 'image' } }),
    );
    expect(storePrisma.store_print_format_configs.create).toHaveBeenCalledTimes(1);
  });

  it('rechaza una imagen de otra tienda (o inexistente) sin guardar nada', async () => {
    const { service, storePrisma } = await build([101]);
    await expect(
      service.updateStoreFormat(
        STORE_ID,
        ORG_ID,
        'pos_sale_ticket',
        { overrides: def([imageSection('img_ajena', { source: 'media', media_id: 201 })]) },
        { skipVariableValidation: true },
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        error_code: 'PRINT_CONFIG_VALIDATION_001',
        message: 'Una imagen del formato no está en la galería de la tienda. Elige otra imagen.',
      }),
    });
    expect(storePrisma.store_print_format_configs.create).not.toHaveBeenCalled();
    expect(storePrisma.store_print_format_configs.update).not.toHaveBeenCalled();
  });

  it('un formato sin imágenes de la galería no consulta la galería', async () => {
    const { service, findMany } = await build([]);
    await service.updateStoreFormat(
      STORE_ID,
      ORG_ID,
      'pos_sale_ticket',
      { overrides: def([imageSection('img_logo', { source: 'store_logo' })]) },
      { skipVariableValidation: true },
    );
    expect(findMany).not.toHaveBeenCalled();
  });

  it('una plantilla de la organización no puede llevar imágenes de la galería, sí el logo de la tienda', async () => {
    const { service, orgPrisma } = await build([101]);
    await expect(
      service.createLibraryTemplate(ORG_ID, 1, {
        format_type: 'quotation',
        name: 'Con firma',
        definition: def([imageSection('img_firma', { source: 'media', media_id: 101 })]),
      } as never),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'PRINT_CONFIG_VALIDATION_001' }),
    });
    expect(orgPrisma.print_templates.create).not.toHaveBeenCalled();

    await service.createLibraryTemplate(ORG_ID, 1, {
      format_type: 'quotation',
      name: 'Con logo',
      definition: def([imageSection('img_logo', { source: 'store_logo' })]),
    } as never);
    expect(orgPrisma.print_templates.create).toHaveBeenCalledTimes(1);
  });
});
