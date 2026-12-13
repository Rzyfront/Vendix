/**
 * QUI-1200 P8 (D4, D11) · El gateway lleva al PDF pdfkit el diseño de la
 * definición efectiva: logo exacto, imágenes y contramarca, solo con
 * imágenes de la tienda que imprime.
 *
 * Historia: como dueño, agregué una firma al pie de mi factura; al pedir el
 * PDF (`engine: 'pdf'`) el motor recibe la firma ya descargada de MI galería.
 * Un id de otra tienda no se resuelve (no se dibuja nada) y una descarga
 * fallida no impide el PDF legal. Sin imágenes, el motor se llama igual que
 * siempre.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { PrintGatewayService } from './print-gateway.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../common/services/s3.service';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { DocumentPdfRendererRegistry } from '../providers/document-pdf-renderer.registry';
import { PrintLayoutComposerService } from './print-layout-composer.service';
import { PrintFiscalValidatorService } from './print-fiscal-validator.service';
import { PrintFormatDefinition } from '../interfaces/print-format.interface';
import type { PdfPrintDesign } from '../lib/pdf-print-design';

describe('PrintGatewayService · diseño de impresión hacia el PDF pdfkit (QUI-1200 P8)', () => {
  const SIGNATURE = Buffer.from('firma');

  const withImages = (sections: object[]): PrintFormatDefinition =>
    ({
      paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 10, copies: 1 },
      logo: { size_mm: 30, sizing: 'exact' },
      sections: [
        { id: 'hdr', type: 'fiscal_header', title: '', enabled: true, order: 10 },
        { id: 'tot', type: 'totals_summary', title: '', enabled: true, order: 20 },
        { id: 'qr', type: 'fiscal_qr_section', title: '', enabled: true, order: 30 },
        ...sections,
      ],
    }) as unknown as PrintFormatDefinition;

  const SIGNED = withImages([
    { id: 'sig', type: 'image', title: 'Firma', enabled: true, order: 40, image: { source: 'media', media_id: 7, width_mm: 35, align: 'right' } },
    { id: 'wm', type: 'image', title: 'Contramarca', enabled: true, order: 1, image: { source: 'store_logo', mode: 'watermark', opacity: 25 } },
  ]);

  function buildPrisma(definition: PrintFormatDefinition, rows: Array<{ id: number; s3_key: string }>) {
    return {
      store_print_format_configs: {
        findFirst: jest.fn().mockResolvedValue({ id: 1, is_active: true, gateway_enabled: true, overrides: null, template: { definition } }),
        create: jest.fn(),
      },
      stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 7, logo_url: null }) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      print_templates: { findFirst: jest.fn().mockResolvedValue(null) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_app_media: {
        findMany: jest.fn().mockResolvedValue(rows.map((r) => ({ ...r, width: 400, height: 100 }))),
      },
    };
  }

  async function build(prisma: ReturnType<typeof buildPrisma>, s3: Partial<Record<keyof S3Service, jest.Mock>>) {
    const renderBuffer = jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4'));
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintGatewayService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: S3Service, useValue: s3 },
        {
          provide: DocumentDataProviderRegistry,
          useValue: {
            getProvider: jest.fn().mockReturnValue({
              fetchDocumentData: jest.fn().mockResolvedValue({ totals: {} }),
              getSampleData: jest.fn(),
              getAvailableTokens: jest.fn().mockReturnValue([]),
            }),
          },
        },
        { provide: PrintLayoutComposerService, useValue: { compose: jest.fn().mockReturnValue('<html></html>') } },
        { provide: PrintFiscalValidatorService, useValue: { assertFiscalCompliance: jest.fn() } },
        DocumentPdfRendererRegistry,
      ],
    }).compile();
    module.get(DocumentPdfRendererRegistry).register('fiscal_electronic_invoice', { renderBuffer });
    return { service: module.get(PrintGatewayService), renderBuffer };
  }

  const s3Ok = () => ({
    downloadImage: jest.fn().mockResolvedValue(SIGNATURE),
    signUrl: jest.fn().mockResolvedValue('https://signed.example/firma'),
  });

  it('engine pdf: el motor recibe logo exacto, la firma de la galería de la tienda y la contramarca', async () => {
    const prisma = buildPrisma(SIGNED, [{ id: 7, s3_key: 'stores/10/media/firma.png' }]);
    const s3 = s3Ok();
    const { service, renderBuffer } = await build(prisma, s3);

    await service.renderDocument(10, 'fiscal_electronic_invoice', 168, 'pdf');

    expect(prisma.store_app_media.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: 10, id: { in: [7] }, kind: 'image' } }),
    );
    expect(s3.downloadImage).toHaveBeenCalledWith('stores/10/media/firma.png');
    const design = renderBuffer.mock.calls[0][3] as PdfPrintDesign;
    expect(renderBuffer.mock.calls[0].slice(0, 3)).toEqual([10, 168, 'fiscal_electronic_invoice']);
    expect(design.logo_width_mm).toBe(30);
    expect(design.images_before).toEqual([]);
    expect(design.images_after).toEqual([
      expect.objectContaining({ section_id: 'sig', media_id: 7, width_mm: 35, align: 'right', buffer: SIGNATURE }),
    ]);
    // Fiscal: the watermark is capped at 15 % and uses the store logo bytes.
    expect(design.watermark).toEqual(expect.objectContaining({ source: 'store_logo', opacity: 0.15 }));
    expect(design.watermark?.buffer).toBeUndefined();
  });

  it('id de otra tienda: la consulta filtra por la tienda y la imagen no se dibuja', async () => {
    const prisma = buildPrisma(SIGNED, []);
    const s3 = s3Ok();
    const { service, renderBuffer } = await build(prisma, s3);

    await service.renderDocument(10, 'fiscal_electronic_invoice', 168, 'pdf');

    expect(s3.downloadImage).not.toHaveBeenCalled();
    expect((renderBuffer.mock.calls[0][3] as PdfPrintDesign).images_after).toEqual([]);
  });

  it('descarga fallida: el PDF legal sale igual, sin esa imagen', async () => {
    const prisma = buildPrisma(SIGNED, [{ id: 7, s3_key: 'k' }]);
    const s3 = { ...s3Ok(), downloadImage: jest.fn().mockRejectedValue(new Error('S3 caído')) };
    const { service, renderBuffer } = await build(prisma, s3);

    const result = await service.renderDocument(10, 'fiscal_electronic_invoice', 168, 'pdf');

    expect(result.pdf_buffer).toBeInstanceOf(Buffer);
    expect((renderBuffer.mock.calls[0][3] as PdfPrintDesign).images_after).toEqual([]);
  });

  it('sin imágenes ni logo exacto: el motor se llama como siempre (tres argumentos)', async () => {
    const plain = {
      paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 10, copies: 1 },
      sections: [{ id: 'tot', type: 'totals_summary', title: '', enabled: true, order: 1 }],
    } as unknown as PrintFormatDefinition;
    const prisma = buildPrisma(plain, []);
    const { service, renderBuffer } = await build(prisma, s3Ok());

    await service.renderDocument(10, 'fiscal_electronic_invoice', 168, 'pdf');

    expect(renderBuffer).toHaveBeenCalledWith(10, 168, 'fiscal_electronic_invoice');
    expect(renderBuffer.mock.calls[0]).toHaveLength(3);
    expect(prisma.store_app_media.findMany).not.toHaveBeenCalled();
  });

  describe('resolveDocumentPdfPrintDesign (PDF persistido de la factura)', () => {
    it('misma definición efectiva, sin sembrar configuración', async () => {
      const prisma = buildPrisma(SIGNED, [{ id: 7, s3_key: 'k' }]);
      prisma.store_print_format_configs.findFirst.mockResolvedValue(null);
      prisma.print_templates.findFirst.mockResolvedValue({ definition: SIGNED });
      const { service } = await build(prisma, s3Ok());

      const design = await service.resolveDocumentPdfPrintDesign(10, 'fiscal_electronic_invoice', 168);

      expect(prisma.store_print_format_configs.create).not.toHaveBeenCalled();
      expect(design?.images_after[0]).toEqual(expect.objectContaining({ media_id: 7, buffer: SIGNATURE }));
    });

    it('cualquier error: sin diseño (PDF de siempre), nunca lanza', async () => {
      const prisma = buildPrisma(SIGNED, []);
      prisma.store_print_format_configs.findFirst.mockRejectedValue(new Error('db'));
      const { service } = await build(prisma, s3Ok());

      await expect(service.resolveDocumentPdfPrintDesign(10, 'fiscal_credit_note', 5)).resolves.toBeUndefined();
    });
  });
});
