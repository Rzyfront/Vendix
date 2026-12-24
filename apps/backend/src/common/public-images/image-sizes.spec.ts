import { UnsupportedPublicImageError, buildImageSizes, pickWidths } from './image-sizes';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

const KEY = 'organizations/a-1/stores/b-2/products/x.webp';
const image = (width: number, height: number, background: object = { r: 200, g: 40, b: 40 }) =>
  sharp({ create: { width, height, channels: 4, background: background as never } });

describe('tamaños de imagen', () => {
  it('crea los anchos de la receta y nunca agranda', () => {
    expect(pickWidths('photo', 4000)).toEqual([160, 320, 480, 800, 1200]);
    expect(pickWidths('banner', 1920)).toEqual([160, 320, 480, 800, 1200, 1600]);
    expect(pickWidths('photo', 600)).toEqual([160, 320, 480, 600]);
    expect(pickWidths('photo', 500)).toEqual([160, 320, 500]);
    expect(pickWidths('logo', 90)).toEqual([90]);
  });

  it('conserva la proporción y entrega WebP', async () => {
    const built = await buildImageSizes(KEY, await image(1000, 500).jpeg().toBuffer(), 'photo');
    expect([built.width, built.height]).toEqual([1000, 500]);
    const meta = await sharp(built.files[2].buffer).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['webp', 480, 240]);
  });

  it('endereza la foto y borra los datos ocultos (GPS)', async () => {
    const source = await image(600, 400)
      .jpeg()
      .withExif({ IFD0: { Make: 'Celular' }, IFD3: { GPSLatitudeRef: 'N' } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect((await sharp(source).metadata()).exif).toBeDefined();

    const built = await buildImageSizes(KEY, source, 'photo');
    expect([built.width, built.height]).toEqual([400, 600]);
    const meta = await sharp(built.files[built.files.length - 1].buffer).metadata();
    expect([meta.width, meta.height]).toEqual([400, 600]);
    expect(meta.exif).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
  });

  it('el logo sigue transparente', async () => {
    const source = await image(400, 200, { r: 0, g: 0, b: 0, alpha: 0 }).png().toBuffer();
    const built = await buildImageSizes(KEY, source, 'logo');
    const { data, info } = await sharp(built.files[0].buffer).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    expect(data[3]).toBe(0);
  });

  it('la huella es estable y cambia con el contenido o la ruta', async () => {
    const red = await image(200, 200).png().toBuffer();
    const blue = await image(200, 200, { r: 0, g: 0, b: 200 }).png().toBuffer();
    const hash = async (key: string, source: Buffer) => (await buildImageSizes(key, source, 'photo')).hash;
    const base = await hash(KEY, red);
    expect(base).toMatch(/^[0-9a-f]{32}$/);
    expect(await hash(KEY, red)).toBe(base);
    expect(await hash(KEY, blue)).not.toBe(base);
    expect(await hash(`${KEY}2`, red)).not.toBe(base);
  });

  it('una imagen dañada se rechaza con un error propio', async () => {
    await expect(buildImageSizes(KEY, Buffer.from('no soy una foto'), 'photo')).rejects.toBeInstanceOf(
      UnsupportedPublicImageError,
    );
  });
});
