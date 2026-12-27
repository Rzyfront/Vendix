import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ImageContext } from '@common/config/image-presets';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { RequestContextService } from '@common/context/request-context.service';
import { UploadController } from './upload.controller';
import { UploadEntityType } from './dto';

const file = { buffer: Buffer.from('x'), mimetype: 'image/webp', originalname: 'mi foto.webp' };

function setup() {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ organization_id: 1, store_id: 94, user_id: 3 } as any);
  const s3 = {
    uploadImage: jest.fn(async (_file: Buffer, key: string, _options: object) => ({ key, thumbKey: `t-${key}` })),
    signUrl: jest.fn(async (key: string) => `https://firmado/${key}`),
    convertForPreview: jest.fn(async () => Buffer.from('webp')),
  };
  const prisma = {
    organizations: { findUnique: async () => ({ id: 1, slug: 'acme' }) },
    stores: { findUnique: async () => ({ id: 94, slug: 'centro', organization_id: 1 }) },
  };
  return { s3, controller: new UploadController(s3 as any, {} as any, new S3PathHelper(), prisma as any) };
}

describe('UploadController', () => {
  afterEach(() => jest.restoreAllMocks());

  it('la foto de producto va a su tienda y queda anotada como sin guardar', async () => {
    const { controller, s3 } = setup();
    const result = await controller.uploadFile(file, { entityType: UploadEntityType.PRODUCTS, isMainImage: 'true' });
    expect(result.key).toMatch(/^organizations\/acme-1\/stores\/centro-94\/products\/\d+-mi_foto\.webp$/);
    expect(s3.uploadImage.mock.calls[0][2]).toMatchObject({ generateThumbnail: true, unsaved: true });
  });

  it('QUI-1442 · el logo de la tienda conserva los píxeles que piden los tickets; las marcas siguen igual', async () => {
    const { controller, s3 } = setup();
    await controller.uploadFile(file, { entityType: UploadEntityType.STORE_LOGOS });
    await controller.uploadFile(file, { entityType: UploadEntityType.BRANDS });
    expect(s3.uploadImage.mock.calls.map(([, , options]) => options)).toEqual([
      expect.objectContaining({ context: ImageContext.STORE_LOGO }),
      expect.objectContaining({ context: ImageContext.LOGO }),
    ]);
  });

  it('una foto que no se puede leer llega con su propio mensaje', async () => {
    const { controller, s3 } = setup();
    s3.uploadImage.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.UPLOAD_IMAGE_UNREADABLE_001));
    await expect(controller.uploadFile(file, { entityType: UploadEntityType.PRODUCTS })).rejects.toMatchObject({ errorCode: 'UPLOAD_IMAGE_UNREADABLE_001' });
    s3.uploadImage.mockRejectedValueOnce(new Error('S3'));
    await expect(controller.uploadFile(file, { entityType: UploadEntityType.PRODUCTS })).rejects.toMatchObject({ errorCode: 'UPLOAD_FAILED_001' });
  });

  it('devuelve la foto convertida sin guardarla', async () => {
    const { controller, s3 } = setup();
    expect(await controller.getImagePreview({ ...file, originalname: 'foto.heic' } as any)).toMatchObject({
      dataUrl: `data:image/webp;base64,${Buffer.from('webp').toString('base64')}`, fileName: 'foto.webp',
    });
    expect(s3.uploadImage).not.toHaveBeenCalled();
    await expect(controller.getImagePreview(undefined)).rejects.toMatchObject({ errorCode: 'UPLOAD_FILE_001' });
  });
});
