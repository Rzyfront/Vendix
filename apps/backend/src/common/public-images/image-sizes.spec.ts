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

  describe('imagen que ya venía liviana', () => {
    const BANNER = KEY.replace('products', 'ecommerce/slider');
    /** Ruido suave a calidad baja: recomprimirlo a 78 pesa más. */
    const lightBanner = async (width: number, height: number) => {
      const seed = Buffer.alloc(120 * 50 * 3);
      for (let i = 0, n = 7; i < seed.length; i += 1) seed[i] = (n = (n * 48271) % 2147483647) % 256;
      const png = await sharp(seed, { raw: { width: 120, height: 50, channels: 3 } })
        .resize(width, height, { fit: 'fill', kernel: 'cubic' })
        .png()
        .toBuffer();
      return sharp(png).webp({ quality: 20 });
    };

    it('publica el mismo archivo y ningún tamaño pesa más que él', async () => {
      const source = await (await lightBanner(1531, 656)).toBuffer();
      const again = await sharp(source).webp({ quality: 78, smartSubsample: true }).toBuffer();
      expect(again.length).toBeGreaterThan(source.length);

      const { files } = await buildImageSizes(BANNER, source, 'banner');
      const last = files[files.length - 1];
      expect(last.width).toBe(1531);
      expect(last.buffer.equals(source)).toBe(true);
      expect(files.length).toBeGreaterThan(1);
      expect(files.slice(0, -1).every((file) => file.buffer.length < source.length)).toBe(true);
    });

    it('si es más ancha que la receta, se publica con su ancho real', async () => {
      const source = await (await lightBanner(1920, 800)).toBuffer();
      const { files } = await buildImageSizes(BANNER, source, 'banner');
      expect(files[files.length - 1].width).toBe(1920);
      expect(files.every((file) => file.buffer.length <= source.length)).toBe(true);
    });

    it('con datos ocultos o girada nunca se publica tal cual', async () => {
      const source = await (await lightBanner(1531, 656))
        .withExif({ IFD3: { GPSLatitudeRef: 'N' } })
        .toBuffer();
      const { files } = await buildImageSizes(BANNER, source, 'banner');
      for (const file of files) {
        expect(file.buffer.equals(source)).toBe(false);
        expect((await sharp(file.buffer).metadata()).exif).toBeUndefined();
      }
    });
  });

  it('un archivo cortado, con la cabecera sana, también se rechaza con ese error', async () => {
    const noise = Buffer.alloc(900 * 700 * 3);
    for (let i = 0, n = 7; i < noise.length; i += 1) noise[i] = (n = (n * 48271) % 2147483647) % 256;
    const whole = await sharp(noise, { raw: { width: 900, height: 700, channels: 3 } }).jpeg().toBuffer();
    const cut = whole.subarray(0, whole.length / 2);
    expect(await sharp(cut).metadata()).toMatchObject({ width: 900, height: 700 });
    await expect(buildImageSizes(KEY, cut, 'photo')).rejects.toBeInstanceOf(UnsupportedPublicImageError);
  });

  it('si al servidor le falta memoria, la foto no se da por dañada', async () => {
    const source = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#a33' } }).png().toBuffer();
    const failing = jest.spyOn(sharp.prototype, 'toBuffer').mockRejectedValueOnce(new Error('vips: out of memory'));
    try {
      const error = await buildImageSizes(KEY, source, 'photo').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(UnsupportedPublicImageError);
    } finally {
      failing.mockRestore();
    }
  });

  it('una imagen dañada se rechaza con un error propio', async () => {
    await expect(buildImageSizes(KEY, Buffer.from('no soy una foto'), 'photo')).rejects.toBeInstanceOf(
      UnsupportedPublicImageError,
    );
  });
});
