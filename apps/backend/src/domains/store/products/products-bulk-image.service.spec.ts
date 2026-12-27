import * as AdmZip from 'adm-zip';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { BulkImageSessionService } from './bulk-image-session.service';
import { ProductsBulkImageController } from './products-bulk-image.controller';
import { ProductsBulkImageService } from './products-bulk-image.service';
import { RequestContextService } from '@common/context/request-context.service';

const SKUS = ['A', 'B', 'C', 'D', 'E'];

/** Lo que usa la sesión de Redis: `set NX`, `get` y soltar o renovar por valor. */
function fakeRedis() {
  const data = new Map<string, string>();
  return {
    data,
    get: jest.fn(async (key: string) => data.get(key) ?? null),
    set: jest.fn(async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes('NX') && data.has(key)) return null;
      data.set(key, value);
      return 'OK';
    }),
    eval: jest.fn(async (script: string, _n: number, key: string, token: string) => {
      if (data.get(key) !== token) return 0;
      if (script.includes("'del'")) data.delete(key);
      return 1;
    }),
  };
}

function setup(photos = ['foto.jpg']) {
  const zip = new AdmZip();
  SKUS.forEach((sku) => photos.forEach((photo) => zip.addFile(`${sku}/${photo}`, Buffer.from(sku + photo))));
  const redis = fakeRedis();
  let active = 0;
  const state = { most: 0 };
  const created: { product_id: number; image_url: string; is_main: boolean; sort_order: number }[] = [];
  const prisma = {
    stores: { findUnique: jest.fn(async () => ({ id: 94, slug: 'centro', organizations: { id: 1, slug: 'acme' } })) },
    products: {
      findFirst: jest.fn(async ({ where }: any) => ({
        id: SKUS.indexOf(where.sku.equals) + 1, slug: `p-${where.sku.equals}`,
        product_images: created.filter((image) => image.product_id === SKUS.indexOf(where.sku.equals) + 1),
      })),
    },
    product_images: { create: jest.fn(async ({ data }: any) => { created.push(data); }) },
  };
  const s3 = {
    downloadImage: jest.fn(async () => zip.toBuffer()),
    deleteFile: jest.fn(async () => undefined),
    uploadImage: jest.fn(async (_file: Buffer, key: string) => {
      state.most = Math.max(state.most, ++active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return { key: `${key}.webp` };
    }),
  };
  const start = () => new ProductsBulkImageService(
    prisma as any, s3 as any, new S3PathHelper(), new BulkImageSessionService(redis as any),
  );
  const perProduct = () => SKUS.map((_, i) => created.filter((image) => image.product_id === i + 1).length);
  return { service: start(), start, s3, redis, prisma, created, state, perProduct };
}

describe('ProductsBulkImageService · carga por partes', () => {
  it('sin partes procesa todo el ZIP y lo borra, como siempre', async () => {
    const { service, s3, created } = setup();
    const result = await service.processImageZipFromSession('s', 94);
    expect(result).toMatchObject({ success: true, successful: 5, total_skus_processed: 5, total_skus: 5, next_offset: null });
    expect(created).toHaveLength(5);
    expect(s3.deleteFile).toHaveBeenCalledWith('tmp/bulk-images/94/s.zip');
  });

  it('por partes recorre cada SKU una vez y borra el ZIP solo al final', async () => {
    const { service, s3, created } = setup();
    let offset: number | null = 0;
    const seen: string[] = [];
    while (offset !== null) {
      expect(s3.deleteFile).not.toHaveBeenCalled();
      const part: any = await service.processImageZipFromSession('s', 94, { offset, limit: 2 });
      expect(part.total_skus).toBe(5);
      seen.push(...part.results.map((r: any) => r.sku));
      offset = part.next_offset;
    }
    expect(seen).toEqual(SKUS);
    expect(created.map((image) => image.product_id)).toEqual([1, 2, 3, 4, 5]);
    expect(s3.deleteFile).toHaveBeenCalledTimes(1);
  });

  it('dos cargas al tiempo convierten de a una foto', async () => {
    const { service, state } = setup();
    await Promise.all([service.processImageZipFromSession('a', 94), service.processImageZipFromSession('b', 94)]);
    expect(state.most).toBe(1);
  });

  it('una foto dañada no detiene a las demás', async () => {
    const { service, s3 } = setup();
    s3.uploadImage.mockRejectedValueOnce(new Error('dañada'));
    expect(await service.processImageZipFromSession('s', 94)).toMatchObject({ successful: 4, failed: 1 });
  });

  it('si una parte falla por completo, conserva el ZIP para continuar', async () => {
    const { service, s3 } = setup();
    jest.spyOn(service, 'processImageZip').mockRejectedValueOnce(new Error('sin conexión'));
    await expect(service.processImageZipFromSession('s', 94, { offset: 2, limit: 2 })).rejects.toThrow();
    expect(s3.deleteFile).not.toHaveBeenCalled();
  });

  it('descarga el ZIP una sola vez para todas las partes', async () => {
    const { service, s3 } = setup();
    for (const offset of [0, 2, 4]) await service.processImageZipFromSession('s', 94, { offset, limit: 2 });
    expect(s3.downloadImage).toHaveBeenCalledTimes(1);
  });

  describe('respuesta perdida: pedir otra vez la misma parte', () => {
    const PHOTOS = ['1.jpg', '2.jpg'];

    it('en una parte intermedia devuelve lo mismo y no repite fotos', async () => {
      const { service, perProduct } = setup(PHOTOS);
      const page = { offset: 0, limit: 2 };
      const first = await service.processImageZipFromSession('s', 94, page);
      expect(await service.processImageZipFromSession('s', 94, page)).toEqual({ ...first, already_processed: true });
      expect(perProduct()).toEqual([2, 2, 0, 0, 0]);
    });

    it('en la última parte responde aunque el ZIP ya no esté', async () => {
      const { service, s3, perProduct } = setup(PHOTOS);
      const last = await service.processImageZipFromSession('s', 94, { offset: 4, limit: 2 });
      expect(s3.deleteFile).toHaveBeenCalledTimes(1);
      s3.downloadImage.mockRejectedValue(new Error('NoSuchKey'));
      const again = await service.processImageZipFromSession('s', 94, { offset: 4, limit: 2 });
      expect(again).toMatchObject({ next_offset: null, results: last.results, already_processed: true });
      expect(perProduct()).toEqual([0, 0, 0, 0, 2]);
    });

    it('si el servidor se reinició a mitad de la parte, solo sube lo que faltaba', async () => {
      const { service, start, redis, s3, created, perProduct } = setup(PHOTOS);
      const page = { offset: 0, limit: 2 };
      const expected = await service.processImageZipFromSession('s', 94, page);
      const complete = created.map((image) => ({ ...image }));
      // Queda como si se hubiera caído tras la primera foto de A.
      created.splice(1);
      redis.data.clear();
      s3.uploadImage.mockClear();
      expect(await start().processImageZipFromSession('s', 94, page)).toEqual(expected);
      expect(s3.uploadImage).toHaveBeenCalledTimes(3);
      expect(created).toEqual(complete);
      expect(perProduct()).toEqual([2, 2, 0, 0, 0]);
    });

    it('si la primera sigue en curso, la segunda espera su turno sin subir nada', async () => {
      const { service, start, perProduct } = setup(PHOTOS);
      const page = { offset: 0, limit: 2 };
      const running = service.processImageZipFromSession('s', 94, page);
      await expect(start().processImageZipFromSession('s', 94, page)).rejects.toMatchObject({ errorCode: 'BULK_IMG_IN_PROGRESS' });
      const first = await running;
      expect(await start().processImageZipFromSession('s', 94, page)).toEqual({ ...first, already_processed: true });
      expect(perProduct()).toEqual([2, 2, 0, 0, 0]);
    });

    it('sin Redis la carga sigue, no repite fotos y conserva el ZIP', async () => {
      const { service, redis, s3, perProduct } = setup(PHOTOS);
      [redis.get, redis.set, redis.eval].forEach((call) => call.mockRejectedValue(new Error('redis')));
      for (let i = 0; i < 2; i += 1) {
        expect((await service.processImageZipFromSession('s', 94, { offset: 0, limit: 5 })).successful).toBe(5);
      }
      expect(perProduct()).toEqual([2, 2, 2, 2, 2]);
      expect(s3.deleteFile).not.toHaveBeenCalled();
    });

    it('otra tienda no recibe el resultado de esta', async () => {
      const { service, s3 } = setup();
      await service.processImageZipFromSession('s', 94);
      s3.downloadImage.mockRejectedValue(new Error('NoSuchKey'));
      await expect(service.processImageZipFromSession('s', 12)).rejects.toMatchObject({ errorCode: 'BULK_IMG_SESSION_EXPIRED' });
    });

    it('el historial de cargas suma cada parte una sola vez', async () => {
      const { service } = setup();
      const logs = { trackSessionPage: jest.fn(async () => undefined) };
      const controller = new ProductsBulkImageController(service, { created: (data: unknown) => data } as any, logs as any);
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 94 } as any);
      const body = { session_id: 's', offset: 0, limit: 2 };
      await controller.uploadFromSession(body);
      await controller.uploadFromSession(body);
      expect(logs.trackSessionPage).toHaveBeenCalledTimes(1);
    });
  });

  it('dos cargas distintas sí agregan fotos, hasta cinco por producto', async () => {
    const { service, perProduct, created } = setup(['1.jpg', '2.jpg', '3.jpg']);
    await service.processImageZipFromSession('uno', 94, { offset: 0, limit: 1 });
    await service.processImageZipFromSession('dos', 94, { offset: 0, limit: 1 });
    expect(perProduct()[0]).toBe(5);
    expect(created.map((image) => image.sort_order)).toEqual([0, 1, 2, 3, 4]);
    expect(created.filter((image) => image.is_main)).toHaveLength(1);
  });
});
