import { PublicImagesListener, PublicImagesProcessor } from './public-images.jobs';
import { IMAGE_SIZES_RECIPE } from './image-sizes';
import { PublicImagesService } from './public-images.service';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

const KEY = 'organizations/acme-1/stores/centro-94/products/pizza.webp';
const RECEIPT = 'organizations/acme-1/stores/centro-94/receipts/pago.webp';

function setup(env: Record<string, string> = { PUBLIC_IMAGES_BASE_URL: 'https://img.example.com', PUBLIC_IMAGES_STORES: '94' }) {
  const rows = new Map<string, any>();
  const uploads: string[] = [];
  const events: string[] = [];
  const prisma = {
    public_image_sizes: {
      findUnique: jest.fn(async ({ where }) => rows.get(where.source_key) ?? null),
      findMany: jest.fn(async ({ where }) => [...rows.values()].filter((r) => where.source_key.in.includes(r.source_key))),
      upsert: jest.fn(async ({ where, create, update }) => {
        events.push('row');
        rows.set(where.source_key, rows.has(where.source_key) ? { ...rows.get(where.source_key), ...update } : create);
      }),
      deleteMany: jest.fn(async ({ where }) => rows.delete(where.source_key)),
    },
  };
  const s3 = {
    downloadFile: jest.fn(async () => sharp({ create: { width: 900, height: 600, channels: 3, background: '#a33' } }).webp().toBuffer()),
    objectExists: jest.fn(async (_key: string) => false),
    uploadPublicImage: jest.fn(async (key: string) => { events.push('file'); uploads.push(key); }),
    deleteFile: jest.fn(async (_key: string) => undefined),
  };
  const service = new PublicImagesService(prisma as any, s3 as any, { get: (k: string) => env[k] } as any);
  return { service, prisma, s3, rows, uploads, events };
}

describe('PublicImagesService', () => {
  it('crea los tamaños en la carpeta pública y anuncia la imagen al final', async () => {
    const { service, uploads, rows, events } = setup();
    const result = await service.generate(KEY);
    expect(result.status).toBe('created');
    const { hash } = rows.get(KEY);
    expect(uploads).toEqual([160, 320, 480, 800, 900].map((w) => `public/img/${hash}/${w}.webp`));
    expect(events[events.length - 1]).toBe('row');
    expect(rows.get(KEY)).toMatchObject({ store_id: 94, recipe: IMAGE_SIZES_RECIPE, width: 900, height: 600 });
  });

  it('usa el original privado cuando la foto lo tiene, y no lo publica', async () => {
    const { service, s3, uploads } = setup();
    const original = KEY.replace('pizza', 'original_pizza');
    await service.generate(KEY);
    expect(s3.downloadFile).toHaveBeenLastCalledWith(KEY);
    s3.objectExists.mockImplementation(async (key: string) => key === original);
    await service.generate(KEY, { force: true });
    expect(s3.downloadFile).toHaveBeenLastCalledWith(original);
    expect(uploads.every((key) => key.startsWith('public/img/'))).toBe(true);
    expect((await service.generate(original)).status).toBe('skipped');
  });

  it('repetir no vuelve a convertir; la original nunca se borra ni se reescribe', async () => {
    const { service, s3 } = setup();
    await service.generate(KEY);
    const written = s3.uploadPublicImage.mock.calls.length;
    expect(await service.generate(KEY)).toEqual({ status: 'ready' });
    expect(s3.uploadPublicImage).toHaveBeenCalledTimes(written);
    expect(s3.deleteFile).not.toHaveBeenCalled();
  });

  it('una foto reemplazada en la misma ruta cambia de enlace y la anterior se borra', async () => {
    const { service, s3, rows } = setup();
    await service.generate(KEY);
    const old = rows.get(KEY).hash;
    s3.downloadFile.mockResolvedValueOnce(
      await sharp({ create: { width: 300, height: 300, channels: 3, background: '#3a3' } }).webp().toBuffer(),
    );
    expect(await new PublicImagesProcessor(service).process({ data: { key: KEY } } as any)).toBe('created');
    expect(rows.get(KEY).hash).not.toBe(old);
    expect(s3.deleteFile.mock.calls.map(([key]) => key)).toEqual(
      [160, 320, 480, 800, 900].map((w) => `public/img/${old}/${w}.webp`),
    );
  });

  it('si solo cambió la receta, la copia anterior se anota para el repaso y no se borra ya', async () => {
    const { service, s3, rows } = setup();
    await service.generate(KEY);
    rows.set(KEY, { ...rows.get(KEY), recipe: 'v0', hash: 'anterior', widths: [160, 480] });
    expect((await service.generate(KEY)).status).toBe('created');
    expect(s3.deleteFile).not.toHaveBeenCalled();
    expect(rows.get('public/img/anterior/')).toMatchObject({ hash: 'anterior', widths: [160, 480] });
    expect((await service.describe(['public/img/anterior/'])).size).toBe(0);
  });

  it('un comprobante no se lee ni se publica', async () => {
    const { service, s3 } = setup();
    expect((await service.generate(RECEIPT, { usedByProduct: true })).status).toBe('skipped');
    expect(s3.downloadFile).not.toHaveBeenCalled();
    expect(s3.uploadPublicImage).not.toHaveBeenCalled();
  });

  it('si falla una subida no queda anunciada', async () => {
    const { service, s3, rows } = setup();
    s3.uploadPublicImage.mockRejectedValueOnce(new Error('red'));
    await expect(service.generate(KEY)).rejects.toThrow('red');
    expect(rows.size).toBe(0);
  });

  it('un archivo que ya no existe o está dañado se deja como está', async () => {
    const { service, s3 } = setup();
    s3.downloadFile.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NoSuchKey' }));
    expect((await service.generate(KEY)).status).toBe('skipped');
    s3.downloadFile.mockResolvedValueOnce(Buffer.from('roto'));
    expect((await service.generate(KEY)).status).toBe('skipped');
  });

  it('lo que no se puede convertir se anota: no se descarga otra vez ni se anuncia', async () => {
    const { service, s3, rows } = setup();
    await service.generate(KEY);
    const { hash, widths } = rows.get(KEY);
    // La foto se reemplazó por un archivo que no se puede convertir.
    s3.downloadFile.mockResolvedValueOnce(Buffer.from('roto'));
    expect((await service.generate(KEY, { force: true })).status).toBe('skipped');
    expect(s3.deleteFile.mock.calls.map(([key]) => key)).toEqual(widths.map((w: number) => `public/img/${hash}/${w}.webp`));
    expect((await service.describe([KEY])).size).toBe(0);
    s3.downloadFile.mockClear();
    expect(await service.generate(KEY)).toEqual({ status: 'ready' });
    expect(s3.downloadFile).not.toHaveBeenCalled();
  });

  it('describe entrega el enlace por tamaño solo de tiendas encendidas', async () => {
    const { service, rows } = setup();
    await service.generate(KEY);
    const other = KEY.replace('centro-94', 'norte-12');
    await service.generate(other);
    const found = await service.describe([KEY, other, RECEIPT]);
    expect([...found.keys()]).toEqual([KEY]);
    expect(found.get(KEY)).toEqual({
      base: `https://img.example.com/img/${rows.get(KEY).hash}/`,
      widths: rows.get(KEY).widths,
      width: 900,
      height: 600,
    });
  });

  it('sin dominio configurado no consulta nada', async () => {
    const { service, prisma } = setup({});
    expect((await service.describe([KEY])).size).toBe(0);
    expect(prisma.public_image_sizes.findMany).not.toHaveBeenCalled();
  });

  it('al borrar la original se quita su copia pública', async () => {
    const { service, s3, rows } = setup();
    await service.generate(KEY);
    const { hash, widths } = rows.get(KEY);
    await service.remove(KEY);
    expect(rows.size).toBe(0);
    expect(s3.deleteFile.mock.calls.map(([key]) => key)).toEqual(widths.map((w: number) => `public/img/${hash}/${w}.webp`));
  });

  describe('si S3 no deja borrar la copia', () => {
    const pending = (hash: string) => `public/img/${hash}/`;

    it('al borrar la foto queda anotada y el repaso nocturno la reintenta', async () => {
      const { service, s3, rows } = setup();
      await service.generate(KEY);
      const { hash, widths } = rows.get(KEY);
      s3.deleteFile.mockRejectedValueOnce(new Error('S3'));
      await service.remove(KEY);
      expect([...rows.keys()]).toEqual([pending(hash)]);
      expect((await service.describe([KEY, pending(hash)])).size).toBe(0);

      // Vuelve a fallar: sigue anotada. Cuando S3 responde, no queda nada.
      s3.deleteFile.mockRejectedValueOnce(new Error('S3'));
      await service.remove(pending(hash));
      expect([...rows.keys()]).toEqual([pending(hash)]);
      s3.deleteFile.mockClear();
      await service.remove(pending(hash));
      expect(s3.deleteFile.mock.calls.map(([key]) => key)).toEqual(widths.map((w: number) => `public/img/${hash}/${w}.webp`));
      expect(rows.size).toBe(0);
    });

    it('al reemplazar la foto se anuncia la nueva y la vieja queda anotada', async () => {
      const { service, s3, rows } = setup();
      await service.generate(KEY);
      const old = rows.get(KEY).hash;
      const other = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#3a3' } }).webp().toBuffer();
      s3.downloadFile.mockResolvedValueOnce(other);
      s3.deleteFile.mockRejectedValueOnce(new Error('S3'));
      expect((await service.generate(KEY, { force: true })).status).toBe('created');
      expect(rows.get(KEY).hash).not.toBe(old);
      expect(rows.has(pending(old))).toBe(true);

      // Si vuelve la primera foto, su copia está en uso: se cancela el borrado.
      await service.generate(KEY, { force: true });
      expect(rows.get(KEY).hash).toBe(old);
      expect(rows.has(pending(old))).toBe(false);
    });
  });
});

describe('PublicImagesListener', () => {
  const listener = (env?: Record<string, string>) => {
    const { service } = setup(env);
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    return { queue, listener: new PublicImagesListener(queue as any, service) };
  };

  it('encola solo imágenes permitidas de tiendas encendidas', async () => {
    const { queue, listener: on } = listener();
    await on.onUploaded({ key: RECEIPT });
    await on.onUploaded({ key: KEY.replace('centro-94', 'norte-12') });
    expect(queue.add).not.toHaveBeenCalled();
    await on.onUploaded({ key: KEY });
    expect(queue.add).toHaveBeenCalledWith('build', { key: KEY }, expect.objectContaining({ attempts: 3 }));
  });

  it('dos subidas seguidas en la misma ruta se convierten las dos', async () => {
    const { queue, listener: on } = listener();
    await on.onUploaded({ key: KEY });
    await on.onUploaded({ key: KEY });
    expect(queue.add).toHaveBeenCalledTimes(2);
    // Con un `jobId` repetido, BullMQ ignora la segunda.
    for (const [, , options] of queue.add.mock.calls) expect(options.jobId).toBeUndefined();
  });

  it('si la tienda está apagada, reemplazar el archivo quita la copia vieja', async () => {
    const { service, rows } = setup({});
    await service.generate(KEY);
    expect(rows.size).toBe(1);
    const queue = { add: jest.fn() };
    await new PublicImagesListener(queue as any, service).onUploaded({ key: KEY });
    expect(rows.size).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('apagado no encola, y un fallo de la cola no llega a quien sube', async () => {
    const off = listener({});
    await off.listener.onUploaded({ key: KEY });
    expect(off.queue.add).not.toHaveBeenCalled();
    const on = listener();
    on.queue.add.mockRejectedValue(new Error('redis'));
    await expect(on.listener.onUploaded({ key: KEY })).resolves.toBeUndefined();
  });
});
