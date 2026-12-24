import * as AdmZip from 'adm-zip';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { ProductsBulkImageService } from './products-bulk-image.service';

const SKUS = ['A', 'B', 'C', 'D', 'E'];

function setup() {
  const zip = new AdmZip();
  SKUS.forEach((sku) => zip.addFile(`${sku}/foto.jpg`, Buffer.from(sku)));
  let active = 0;
  const state = { most: 0 };
  const created: { product_id: number }[] = [];
  const prisma = {
    stores: { findUnique: jest.fn(async () => ({ id: 94, slug: 'centro', organizations: { id: 1, slug: 'acme' } })) },
    products: {
      findFirst: jest.fn(async ({ where }: any) => ({
        id: SKUS.indexOf(where.sku.equals) + 1, slug: `p-${where.sku.equals}`, product_images: [],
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
  const service = new ProductsBulkImageService(prisma as any, s3 as any, new S3PathHelper());
  return { service, s3, created, state };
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
});
