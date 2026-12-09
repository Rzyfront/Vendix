import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { PRINT_IMAGE_MAX_BYTES } from '../../lib/print-image';
import {
  OTHER_STORE,
  STORE,
  buildPrintImagesHarness,
  galleryRow,
  imageSection,
} from './print-images.fixture';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

/**
 * QUI-1200 P4 (S4, D3, D4, D7) · Galería de imágenes para impresión.
 *
 * Como dueño de una tienda en Configuración → Plantillas → Formatos de
 * impresión, quiero subir la firma o el sello de mi tienda y elegirlos de una
 * galería, para ponerlos en mis formatos sin depender de enlaces externos.
 *
 * Pasos en pantalla: en el bloque Imagen pulsa «Subir imagen» y elige
 * `firma.png` (aparece en la galería con su miniatura); intenta subir un SVG o
 * un archivo de 6 MB (ves «Solo PNG, JPG o WebP de hasta 5 MB»); intenta
 * eliminar una imagen que usa el Ticket de venta POS (ves la lista de formatos
 * que la usan y no se borra).
 */
async function png(width: number, height: number, alpha = true): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: alpha ? 4 : 3, background: { r: 0, g: 0, b: 0, alpha: 0.5 } },
  })
    .png()
    .toBuffer();
}

async function jpeg(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#335577' } }).jpeg().toBuffer();
}

function upload(buffer: Buffer, mimetype: string, over: Partial<Express.Multer.File> = {}) {
  return {
    originalname: 'firma.png',
    mimetype,
    size: buffer.length,
    buffer,
    ...over,
  } as Express.Multer.File;
}

async function errorCodeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VendixHttpException);
    return (error as VendixHttpException).errorCode;
  }
  throw new Error('expected the call to fail');
}

describe('PrintImagesService — galería de imágenes de impresión (QUI-1200 P4)', () => {
  beforeEach(() => jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE));
  afterEach(() => jest.restoreAllMocks());

  describe('subir', () => {
    it('guarda un PNG con transparencia en su formato, con su tamaño medido, en la galería compartida', async () => {
      const { service, appMedia } = buildPrintImagesHarness();
      const item = await service.upload(upload(await png(600, 200), 'image/png'));

      const prepared = appMedia.uploadPreparedImage.mock.calls[0][0];
      expect(prepared.mime).toBe('image/png');
      expect(prepared.width).toBe(600);
      expect(prepared.height).toBe(200);
      const meta = await sharp(prepared.buffer).metadata();
      expect(meta.format).toBe('png');
      expect(meta.hasAlpha).toBe(true);

      expect(item).toMatchObject({ id: 99, width: 600, height: 200, mime_type: 'image/png', in_use: [] });
      expect(item.url).toBe(`https://signed.test/stores/${STORE}/apps/shared/img-99.png`);
      expect(item.thumb_url).toBe(`https://signed.test/stores/${STORE}/apps/shared/thumb_img-99.png`);
    });

    it('reduce a 2000 px el lado mayor conservando la proporción y nunca agranda una imagen pequeña', async () => {
      const { service, appMedia } = buildPrintImagesHarness();
      await service.upload(upload(await jpeg(2600, 1300), 'image/jpeg', { originalname: 'foto.jpg' }));
      await service.upload(upload(await jpeg(120, 40), 'image/jpeg', { originalname: 'sello.jpg' }));

      const [big, small] = appMedia.uploadPreparedImage.mock.calls.map(([image]) => image);
      expect([big.width, big.height, big.mime]).toEqual([2000, 1000, 'image/jpeg']);
      expect([small.width, small.height]).toEqual([120, 40]);
    });

    it('rechaza un archivo de más de 5 MB sin procesarlo', async () => {
      const { service, appMedia } = buildPrintImagesHarness();
      const file = upload(await png(10, 10), 'image/png', { size: PRINT_IMAGE_MAX_BYTES + 1 });

      expect(await errorCodeOf(service.upload(file))).toBe('PRINT_IMAGE_TOO_LARGE_001');
      expect(appMedia.uploadPreparedImage).not.toHaveBeenCalled();
    });

    it.each([
      ['SVG', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
      ['AVIF', 'image/avif', Buffer.from('....ftypavif')],
      ['PDF', 'application/pdf', Buffer.from('%PDF-1.7')],
    ])('rechaza %s (solo PNG, JPG o WebP)', async (_label, mime, buffer) => {
      const { service, appMedia } = buildPrintImagesHarness();
      expect(await errorCodeOf(service.upload(upload(buffer, mime)))).toBe('PRINT_IMAGE_INVALID_001');
      expect(appMedia.uploadPreparedImage).not.toHaveBeenCalled();
    });

    it('rechaza un archivo cuya firma no es la del tipo declarado (texto con extensión .png, JPG declarado como PNG)', async () => {
      const { service } = buildPrintImagesHarness();
      const fake = upload(Buffer.from('<script>alert(1)</script>'), 'image/png');
      const mismatched = upload(await jpeg(20, 20), 'image/png');

      expect(await errorCodeOf(service.upload(fake))).toBe('PRINT_IMAGE_INVALID_001');
      expect(await errorCodeOf(service.upload(mismatched))).toBe('PRINT_IMAGE_INVALID_001');
    });

    it('rechaza un PNG con la firma correcta pero el contenido dañado', async () => {
      const { service } = buildPrintImagesHarness();
      const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const broken = upload(Buffer.concat([header, Buffer.alloc(64, 7)]), 'image/png');

      expect(await errorCodeOf(service.upload(broken))).toBe('PRINT_IMAGE_INVALID_001');
    });

    it('rechaza una subida sin archivo', async () => {
      const { service } = buildPrintImagesHarness();
      expect(await errorCodeOf(service.upload(undefined))).toBe('PRINT_IMAGE_INVALID_001');
    });
  });

  describe('listar', () => {
    it('lista solo imágenes activas de la tienda, con URL firmada y los formatos y plantillas que las usan', async () => {
      const { service, prisma } = buildPrintImagesHarness({
        media: [
          galleryRow({ id: 1, alt: 'Firma gerente' }),
          galleryRow({ id: 2, alt: 'Sello', deleted_at: new Date() }),
          galleryRow({ id: 3, kind: 'document', s3_key: 'stores/7/apps/shared/menu.pdf', thumb_key: null }),
          galleryRow({ id: 4, store_id: OTHER_STORE, alt: 'Firma de otra tienda' }),
          galleryRow({ id: 5, alt: 'Código de barras', thumb_key: null }),
        ],
        configs: [
          { store_id: STORE, format_type: 'pos_sale_ticket', overrides: { sections: [imageSection(1)] } },
          { store_id: OTHER_STORE, format_type: 'quotation', overrides: { sections: [imageSection(5)] } },
        ],
        templates: [
          { id: 40, store_id: STORE, name: 'Cotización con firma', format_type: 'quotation', definition: { sections: [imageSection(1), imageSection(5)] } },
          { id: 41, store_id: OTHER_STORE, name: 'Ajena', format_type: 'quotation', definition: { sections: [imageSection(5)] } },
        ],
      });

      const result = await service.list({});

      expect(result.total).toBe(2);
      expect(result.data.map((item) => item.id)).toEqual([5, 1]);
      const [barcode, signature] = result.data;
      expect(signature.in_use).toEqual([
        { kind: 'print_format', ref: 'pos_sale_ticket', label: 'Formato «Ticket de Venta POS»' },
        { kind: 'print_template', ref: '40', label: 'Plantilla «Cotización con firma» (Cotización)' },
      ]);
      // The other store's override and template never count as a use here.
      expect(barcode.in_use).toEqual([
        { kind: 'print_template', ref: '40', label: 'Plantilla «Cotización con firma» (Cotización)' },
      ]);
      expect(barcode.thumb_url).toBe(barcode.url);
      expect(prisma.print_templates.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { store_id: STORE } }),
      );
      // The response never exposes the storage key.
      expect(Object.keys(signature)).not.toContain('s3_key');
    });

    it('busca por texto alternativo y pagina', async () => {
      const { service } = buildPrintImagesHarness({
        media: [
          galleryRow({ id: 1, alt: 'Firma gerente' }),
          galleryRow({ id: 2, alt: 'Firma contador' }),
          galleryRow({ id: 3, alt: 'Sello' }),
        ],
      });

      const firstPage = await service.list({ search: '  firma ', limit: 1 });
      const secondPage = await service.list({ search: 'firma', limit: 1, page: 2 });

      expect(firstPage).toMatchObject({ total: 2, page: 1, limit: 1 });
      expect(firstPage.data.map((item) => item.id)).toEqual([2]);
      expect(secondPage.data.map((item) => item.id)).toEqual([1]);
    });

    it('lista vacío cuando la tienda no tiene imágenes', async () => {
      const { service, prisma } = buildPrintImagesHarness({ media: [galleryRow({ id: 1, store_id: OTHER_STORE })] });
      expect(await service.list({})).toEqual({ data: [], total: 0, page: 1, limit: 24 });
      // r1 H10: an empty page does not scan the store's print definitions.
      expect(prisma.store_print_format_configs.findMany).not.toHaveBeenCalled();
      expect(prisma.print_templates.findMany).not.toHaveBeenCalled();
    });
  });

  describe('eliminar', () => {
    it('rechaza con 409 y la lista de usos si un formato de la tienda la usa, sin borrarla', async () => {
      const { service, appMedia } = buildPrintImagesHarness({
        media: [galleryRow({ id: 1 })],
        configs: [{ store_id: STORE, format_type: 'pos_sale_ticket', overrides: { sections: [imageSection(1)] } }],
      });

      try {
        await service.remove(1);
        throw new Error('expected 409');
      } catch (error) {
        const exception = error as VendixHttpException;
        expect(exception.errorCode).toBe('PRINT_IMAGE_IN_USE_001');
        expect(exception.getStatus()).toBe(409);
        expect(JSON.stringify(exception.getResponse())).toContain('Formato «Ticket de Venta POS»');
      }
      expect(appMedia.remove).not.toHaveBeenCalled();
    });

    it('borra lógicamente una imagen sin usos (la sección que solo la nombra en otra tienda no cuenta)', async () => {
      const { service, appMedia, media } = buildPrintImagesHarness({
        media: [galleryRow({ id: 1 })],
        configs: [{ store_id: OTHER_STORE, format_type: 'pos_sale_ticket', overrides: { sections: [imageSection(1)] } }],
      });

      await expect(service.remove(1)).resolves.toEqual({ deleted: true });
      expect(appMedia.remove).toHaveBeenCalledWith(1);
      expect(media[0].deleted_at).toBeInstanceOf(Date);
    });

    it('responde 404 con la imagen de otra tienda, una ya borrada o un documento', async () => {
      const { service, appMedia } = buildPrintImagesHarness({
        media: [
          galleryRow({ id: 1, store_id: OTHER_STORE }),
          galleryRow({ id: 2, deleted_at: new Date() }),
          galleryRow({ id: 3, kind: 'document' }),
        ],
      });

      for (const id of [1, 2, 3, 404]) {
        expect(await errorCodeOf(service.remove(id))).toBe('PRINT_IMAGE_NOT_FOUND_001');
      }
      expect(appMedia.remove).not.toHaveBeenCalled();
    });
  });

  describe('texto alternativo', () => {
    it('actualiza el texto de una imagen propia y responde 404 con la de otra tienda', async () => {
      const { service, appMedia } = buildPrintImagesHarness({
        media: [galleryRow({ id: 1 }), galleryRow({ id: 2, store_id: OTHER_STORE })],
      });

      await expect(service.updateAlt(1, 'Firma del representante')).resolves.toMatchObject({
        id: 1,
        alt: 'Firma del representante',
      });
      expect(await errorCodeOf(service.updateAlt(2, 'x'))).toBe('PRINT_IMAGE_NOT_FOUND_001');
      expect(appMedia.updateAlt).toHaveBeenCalledTimes(1);
    });
  });

  it('sin tienda en el contexto no consulta nada', async () => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(undefined);
    const { service, prisma } = buildPrintImagesHarness();
    expect(await errorCodeOf(service.list({}))).toBe('ROLE_SCOPE_003');
    expect(prisma.store_app_media.findMany).not.toHaveBeenCalled();
  });
});
