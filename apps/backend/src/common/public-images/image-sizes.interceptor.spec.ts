import { lastValueFrom, of } from 'rxjs';
import { ImageSizesInterceptor } from './image-sizes.interceptor';
import { PublicImagesService } from './public-images.service';

const BUCKET = 'test-bucket';
const signed = (key: string) => `https://${BUCKET}.s3.us-east-1.amazonaws.com/${key}?X-Amz-Signature=abc`;
const SIZES = { base: 'https://img.example.com/img/h/', widths: [160, 480], width: 1200, height: 800 };

function run(body: unknown, { base_url = 'https://img.example.com' as string | null, describe: found = new Map([['p/a.webp', SIZES]]), sse = false, fails = false } = {}) {
  const s3 = { getBucketName: () => BUCKET };
  const images = { config: { base_url }, s3, keyOf: PublicImagesService.prototype.keyOf, describe: jest.fn(async (keys: Iterable<string>) => { [...keys]; if (fails) throw new Error('base caída'); return found; }) };
  const interceptor = new ImageSizesInterceptor(images as any);
  const handler = () => undefined;
  if (sse) Reflect.defineMetadata('__sse__', true, handler);
  return {
    images,
    result: lastValueFrom(interceptor.intercept({ getHandler: () => handler } as any, { handle: () => of(body) })) as Promise<any>,
  };
}

describe('ImageSizesInterceptor', () => {
  it('agrega los tamaños junto al enlace sin cambiar el campo actual', async () => {
    const when = new Date();
    const body = { data: [{ id: 1, when, image_url: signed('p/a.webp'), images: [{ image_url: signed('p/a.webp') }] }, { id: 2, image_url: signed('p/b.webp') }] };
    const result = await run(body).result;
    expect(result.data[0]).toEqual({ id: 1, when, image_url: signed('p/a.webp'), image_url_sizes: SIZES, images: [{ image_url: signed('p/a.webp'), image_url_sizes: SIZES }] });
    expect(result.data[0].when).toBe(when);
    expect(result.data[1]).toBe(body.data[1]);
  });

  it('no modifica el objeto original, que puede venir de la caché', async () => {
    const body = { logo_url: signed('p/a.webp') };
    const result = await run(body).result;
    expect(result.logo_url_sizes).toEqual(SIZES);
    expect(body).toEqual({ logo_url: signed('p/a.webp') });
  });

  it('ignora enlaces externos y de otro almacenamiento', async () => {
    const body = { image_url: 'https://otro.example/p/a.webp', other: 'https://ajeno.s3.amazonaws.com/p/a.webp' };
    const { images, result } = run(body);
    expect(await result).toBe(body);
    expect(images.describe).not.toHaveBeenCalled();
  });

  it('apagado, o en una conexión en vivo, la respuesta pasa intacta', async () => {
    const body = { image_url: signed('p/a.webp') };
    expect(await run(body, { base_url: null }).result).toBe(body);
    expect(await run(body, { sse: true }).result).toBe(body);
  });

  it('si la consulta falla, la respuesta sale como antes', async () => {
    const body = { image_url: signed('p/a.webp') };
    expect(await run(body, { fails: true }).result).toBe(body);
  });
});
