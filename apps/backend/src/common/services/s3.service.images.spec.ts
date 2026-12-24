import { S3PathHelper } from '../helpers/s3-path.helper';
import { ImageContext } from '../config/image-presets';
import { S3Service, S3_FILE_DELETED, S3_IMAGE_UPLOADED } from './s3.service';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

const env: Record<string, string> = { AWS_ACCESS_KEY_ID: 'k', AWS_SECRET_ACCESS_KEY: 's', AWS_S3_BUCKET: 'test-bucket' };

function setup() {
  const events = { emit: jest.fn() };
  const service = new S3Service({ get: (k: string) => env[k] } as any, new S3PathHelper(), events as any);
  const saved: Record<string, Buffer> = {};
  jest.spyOn(service as any, 'uploadToS3').mockImplementation(async (file: any, key: any) => { saved[key] = file; });
  const send = jest.spyOn((service as any).s3Client, 'send').mockResolvedValue({} as never);
  return { service, events, saved, send };
}
const photo = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: '#a33' } });

describe('S3Service · imágenes', () => {
  it('una foto de celular girada queda derecha, también su miniatura', async () => {
    const { service, saved } = setup();
    const sideways = await photo(900, 600).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    await service.uploadImage(sideways, 'a/products/x.jpg', { generateThumbnail: true, context: ImageContext.PRODUCT });
    const main = await sharp(saved['a/products/x.webp']).metadata();
    expect([main.width, main.height, main.orientation, main.exif]).toEqual([600, 900, undefined, undefined]);
    expect(saved['a/products/thumb_x.webp']).toBeDefined();
  });

  it('un WebP ya optimizado se guarda igual, salvo que traiga datos ocultos', async () => {
    const { service, saved } = setup();
    const clean = await photo(300, 100).webp().toBuffer();
    await service.uploadImage(clean, 'a/logos/x.webp', { context: ImageContext.LOGO });
    expect(saved['a/logos/x.webp']).toBe(clean);

    const tagged = await photo(300, 100).webp().withExif({ IFD0: { Make: 'Celular' } }).toBuffer();
    await service.uploadImage(tagged, 'a/logos/y.webp', { context: ImageContext.LOGO });
    expect((await sharp(saved['a/logos/y.webp']).metadata()).exif).toBeUndefined();
  });

  it('avisa al subir una imagen y al borrar un archivo', async () => {
    const { service, events } = setup();
    await service.uploadImage(await photo(10, 10).png().toBuffer(), 'a/products/x.png');
    expect(events.emit).toHaveBeenCalledWith(S3_IMAGE_UPLOADED, { key: 'a/products/x.webp' });
    await service.deleteFile('a/products/x.webp');
    expect(events.emit).toHaveBeenLastCalledWith(S3_FILE_DELETED, { key: 'a/products/x.webp' });
  });

  it('el tamaño público se recuerda un año y solo entra a su carpeta', async () => {
    const { service, send } = setup();
    await service.uploadPublicImage('public/img/h/480.webp', Buffer.from('x'));
    expect((send.mock.calls[0][0] as any).input).toMatchObject({
      Key: 'public/img/h/480.webp', ContentType: 'image/webp', CacheControl: 'public, max-age=31536000, immutable',
    });
    for (const key of ['organizations/a-1/receipts/1.webp', 'public/otra/1.webp', 'public/img/../../receipts/1.webp']) {
      await expect(service.uploadPublicImage(key, Buffer.from('x'))).rejects.toThrow();
    }
  });
});
