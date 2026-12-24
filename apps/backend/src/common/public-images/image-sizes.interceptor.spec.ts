import { lastValueFrom, of } from 'rxjs';
import { ImageSizesIndexInterceptor, ImageSizesInterceptor } from './image-sizes.interceptor';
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

describe('ImageSizesIndexInterceptor', () => {
  const TOKEN = '3f0c2f3e-6f0e-4b7e-9a53-0d6a1f1f0a11';
  const MEDIA = `https://api.example.com/api/public/apps/media/${TOKEN}`;
  const WEB = 'application/json;image-sizes=1, text/plain, */*';

  function ask(body: unknown, accept?: string, { fails = false, base_url = 'https://img.example.com' as string | null } = {}) {
    const images = {
      config: { base_url },
      s3: { getBucketName: () => BUCKET },
      keyOf: PublicImagesService.prototype.keyOf,
      appMediaKeys: jest.fn(async () => new Map([[TOKEN, 'stores/94/apps/landing/h.webp']])),
      describe: jest.fn(async (_keys: Iterable<string>) => {
        if (fails) throw new Error('base caída');
        return new Map([['p/a.webp', SIZES], ['stores/94/apps/landing/h.webp', SIZES]]);
      }),
    };
    const context = {
      getType: () => 'http',
      getHandler: () => () => undefined,
      switchToHttp: () => ({ getRequest: () => ({ headers: { accept } }) }),
    };
    const result = lastValueFrom(
      new ImageSizesIndexInterceptor(images as any).intercept(context as any, { handle: () => of(body) }),
    ) as Promise<any>;
    return { images, result };
  }

  it('sin pedirlo, la respuesta es la misma (móvil, integraciones, pestañas viejas)', async () => {
    const body = { data: [{ image_url: signed('p/a.webp') }] };
    for (const accept of [undefined, '*/*', 'application/json', 'application/json, text/plain, */*']) {
      const { images, result } = ask(body, accept);
      expect(await result).toBe(body);
      expect(images.describe).not.toHaveBeenCalled();
    }
  });

  it('agrega un índice por enlace sin firma y no cambia ningún dato', async () => {
    const data = [{ id: 1, image_url: signed('p/a.webp'), gallery: [signed('p/b.webp')] }, { id: 2 }];
    const body = { success: true, data };
    const result = await ask(body, WEB).result;
    expect(result.data).toBe(data);
    expect(result.image_sizes).toEqual({ [signed('p/a.webp').split('?')[0]]: SIZES });
    expect(body).not.toHaveProperty('image_sizes');
  });

  it('reconoce las fotos de páginas públicas, también dentro de listas', async () => {
    const body = { data: { page: { blocks: [{ props: { image_urls: [MEDIA], thumb: `${MEDIA}?thumb=1` } }] } } };
    const { images, result } = ask(body, WEB);
    expect((await result).image_sizes).toEqual({ [MEDIA]: SIZES });
    expect(images.appMediaKeys).toHaveBeenCalledWith([TOKEN]);
  });

  it('sin fotos, apagado, con otra clase de respuesta o si falla, sale como antes', async () => {
    const body = { data: { image_url: signed('p/a.webp') } };
    expect(await ask(body, WEB, { fails: true }).result).toBe(body);
    expect(await ask(body, WEB, { base_url: null }).result).toBe(body);
    const plain = { data: 'hola' };
    expect(await ask(plain, WEB).result).toBe(plain);
    const file = Buffer.from('pdf');
    expect(await ask(file, WEB).result).toBe(file);
  });
});
