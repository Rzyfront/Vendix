import { S3PathHelper } from '../helpers/s3-path.helper';
import { ImageContext } from '../config/image-presets';
import { S3Service, S3_FILE_DELETED, S3_IMAGE_UNSAVED, S3_IMAGE_UPLOADED } from './s3.service';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

const env: Record<string, string> = { AWS_ACCESS_KEY_ID: 'k', AWS_SECRET_ACCESS_KEY: 's', AWS_S3_BUCKET: 'test-bucket' };

function setup(extra: Record<string, string> = {}) {
  const events = { emit: jest.fn() };
  const service = new S3Service({ get: (k: string) => ({ ...env, ...extra })[k] } as any, new S3PathHelper(), events as any);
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

  it('QUI-1442 · el logo de la tienda, cuadrado, vertical u horizontal, guarda 640 px en su lado más largo', async () => {
    const { service, saved } = setup();
    for (const [w, h, expected] of [[1000, 1000, [640, 640]], [800, 1200, [427, 640]], [1800, 600, [640, 213]]] as const) {
      await service.uploadImage(await photo(w, h).png().toBuffer(), 'a/logos/z.png', { context: ImageContext.STORE_LOGO });
      const stored = await sharp(saved['a/logos/z.webp']).metadata();
      expect([stored.width, stored.height]).toEqual(expected);
    }
  });

  it('avisa al subir una imagen y al borrar un archivo', async () => {
    const { service, events } = setup();
    await service.uploadImage(await photo(10, 10).png().toBuffer(), 'a/products/x.png');
    expect(events.emit).toHaveBeenCalledWith(S3_IMAGE_UPLOADED, { key: 'a/products/x.webp' });
    await service.deleteFile('a/products/x.webp');
    expect(events.emit).toHaveBeenLastCalledWith(S3_FILE_DELETED, { key: 'a/products/x.webp' });
  });

  it('por defecto no guarda copia privada: solo la foto liviana y su miniatura', async () => {
    const { service, saved } = setup();
    const phone = await photo(3000, 2400).jpeg().toBuffer();
    const key = 'organizations/acme-1/stores/centro-94/products/pizza.webp';
    await service.uploadImage(phone, key, { generateThumbnail: true, context: ImageContext.PRODUCT });
    expect(Object.keys(saved).sort()).toEqual([key, key.replace('pizza', 'thumb_pizza')]);

    // Volver a recortar parte de la foto guardada, que sigue siendo suficiente.
    const again = await service.convertForPreview(saved[key]);
    const crop = await sharp(again).extract({ left: 100, top: 100, width: 800, height: 800 }).jpeg().toBuffer();
    await service.uploadImage(crop, key.replace('pizza', 'recorte'), { context: ImageContext.PRODUCT });
    const edited = await sharp(saved[key.replace('pizza', 'recorte')]).metadata();
    expect([edited.format, edited.width, edited.height]).toEqual(['webp', 800, 800]);
  });

  describe('original privado de las imágenes públicas (KEEP_ORIGINAL_IMAGES=on)', () => {
    const KEY = 'organizations/acme-1/stores/centro-94/products/pizza.webp';
    const ORIGINAL = KEY.replace('pizza', 'original_pizza');

    it('se guarda más grande que la foto de la tienda, derecho y sin datos ocultos', async () => {
      const { service, saved } = setup({ KEEP_ORIGINAL_IMAGES: 'on' });
      const phone = await photo(3000, 2400).jpeg().withExif({ IFD0: { Make: 'Celular' } }).withMetadata({ orientation: 6 }).toBuffer();
      await service.uploadImage(phone, KEY, { context: ImageContext.PRODUCT });
      const original = await sharp(saved[ORIGINAL]).metadata();
      expect([original.width, original.height, original.exif, original.orientation]).toEqual([1600, 2000, undefined, undefined]);
      expect((await sharp(saved[KEY]).metadata()).height).toBe(1200);
    });

    it('la foto que ya llegó comprimida del navegador se guarda tal cual', async () => {
      const { service, saved } = setup({ KEEP_ORIGINAL_IMAGES: 'on' });
      const light = await photo(2000, 1500).webp().toBuffer();
      await service.uploadImage(light, KEY, { context: ImageContext.PRODUCT });
      expect(saved[ORIGINAL]).toBe(light);
    });

    it('no se guarda para comprobantes ni para un banner que ya quedó igual', async () => {
      const { service, saved } = setup({ KEEP_ORIGINAL_IMAGES: 'on' });
      await service.uploadImage(await photo(900, 900).png().toBuffer(), 'organizations/acme-1/stores/centro-94/receipts/pago.png', { context: ImageContext.RECEIPT });
      const banner = KEY.replace('products/', 'ecommerce/slider/');
      await service.uploadImage(await photo(900, 400).webp().toBuffer(), banner, { context: ImageContext.SLIDER });
      expect(Object.keys(saved).filter((key) => key.includes('original_'))).toEqual([]);
    });

    it('si el original no se puede guardar, la subida sigue', async () => {
      const { service, saved } = setup({ KEEP_ORIGINAL_IMAGES: 'on' });
      jest.spyOn(service as any, 'uploadToS3').mockImplementation(async (file: any, key: any) => {
        if (key === ORIGINAL) throw new Error('red');
        saved[key] = file;
      });
      await expect(service.uploadImage(await photo(900, 900).png().toBuffer(), KEY, { context: ImageContext.PRODUCT })).resolves.toMatchObject({ key: KEY });
    });

    it('apagado: el original de la foto anterior solo se quita si la nueva subió', async () => {
      const { service, send } = setup();
      const file = await photo(900, 900).png().toBuffer();
      const upload = jest.spyOn(service as any, 'uploadToS3').mockRejectedValueOnce(new Error('S3 caído'));
      await expect(service.uploadImage(file, KEY, { context: ImageContext.PRODUCT })).rejects.toThrow('S3 caído');
      expect(send).not.toHaveBeenCalled();
      upload.mockResolvedValue(undefined);
      await service.uploadImage(file, KEY, { context: ImageContext.PRODUCT });
      expect(send.mock.calls.map(([command]) => (command as any).input.Key)).toEqual([ORIGINAL]);
    });

    it('se borra junto con la foto', async () => {
      const { service, send } = setup();
      await service.deleteFile(KEY);
      expect(send.mock.calls.map(([command]) => (command as any).input.Key)).toEqual([KEY, ORIGINAL]);
      send.mockClear();
      await service.deleteFile('organizations/acme-1/stores/centro-94/receipts/pago.webp');
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  it('avisa que la foto está sin guardar solo cuando se pide', async () => {
    const { service, events } = setup();
    const file = await photo(10, 10).png().toBuffer();
    await service.uploadImage(file, 'a/products/x.png');
    expect(events.emit).not.toHaveBeenCalledWith(S3_IMAGE_UNSAVED, expect.anything());
    await service.uploadImage(file, 'a/products/x.png', { unsaved: true });
    expect(events.emit).toHaveBeenCalledWith(S3_IMAGE_UNSAVED, { key: 'a/products/x.webp' });
  });

  it('una foto dañada se distingue de un fallo de S3', async () => {
    const { service } = setup();
    await expect(service.uploadImage(Buffer.from('roto'), 'a/products/x.jpg')).rejects.toMatchObject({ errorCode: 'UPLOAD_IMAGE_UNREADABLE_001' });
    await expect(service.convertForPreview(Buffer.from('roto'))).rejects.toMatchObject({ errorCode: 'UPLOAD_IMAGE_UNREADABLE_001' });
    jest.spyOn(service as any, 'uploadToS3').mockRejectedValue(new Error('S3 caído'));
    await expect(service.uploadImage(await photo(10, 10).png().toBuffer(), 'a/products/x.png')).rejects.toThrow('S3 caído');
  });

  it('convierte un TIFF, que el navegador no lee, para poder recortarlo', async () => {
    const { service } = setup();
    const preview = await sharp(await service.convertForPreview(await photo(2500, 500).tiff().toBuffer())).metadata();
    expect([preview.format, preview.width, preview.height]).toEqual(['webp', 2000, 400]);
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
