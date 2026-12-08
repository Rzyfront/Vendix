import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { PrintFormatsController } from './print-formats.controller';

/**
 * QUI-1199 (r1 H6, D92) · «Descargar PDF» del editor de impresión.
 *
 * Como dueño de una tienda que edita un formato, al pulsar «Descargar PDF»
 * recibo un archivo PDF del mismo borrador y datos de ejemplo que veo en el
 * papel; quien puede ver la vista previa puede descargarlo, nadie más.
 */
describe('PrintFormatsController · POST :formatType/preview/pdf (r1 H6)', () => {
  const gateway = { previewPdf: jest.fn(), preview: jest.fn() };
  const controller = new PrintFormatsController({} as never, gateway as never, {} as never, {} as never, {} as never);
  const response = () => ({ set: jest.fn(), end: jest.fn() });

  afterEach(() => jest.clearAllMocks());

  it('pide el mismo permiso que la vista previa', () => {
    const proto = PrintFormatsController.prototype;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.previewFormatPdf)).toEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, proto.previewFormat),
    );
  });

  it('entrega el PDF del borrador como archivo, con los mismos parámetros de la vista previa', async () => {
    const pdf = Buffer.from('%PDF-1.3 contenido');
    gateway.previewPdf.mockResolvedValue(pdf);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 10 } as never);
    const res = response();
    const dto = { overrides: { v: 2 }, sample_document_id: 5, render_mode: 'dummy' as const, template_id: 7 };

    await controller.previewFormatPdf('quotation' as never, dto as never, res as never);

    expect(gateway.previewPdf).toHaveBeenCalledWith(10, 'quotation', { v: 2 }, 5, 'dummy', 7);
    expect(res.set).toHaveBeenCalledWith({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="quotation-vista-previa.pdf"',
      'Content-Length': String(pdf.length),
    });
    expect(res.end).toHaveBeenCalledWith(pdf);
  });

  it('sin tienda en el contexto no genera nada', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: null } as never);
    const res = response();

    await expect(controller.previewFormatPdf('quotation' as never, {} as never, res as never)).rejects.toBeInstanceOf(
      VendixHttpException,
    );
    expect(gateway.previewPdf).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });
});
