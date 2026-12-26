import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ProductsService } from './products.service';

/**
 * setVariantImage changes the image of ONE variant (Vex `manage_product_images`
 * with `variant_id`) without the full-variant-list `update()`.
 *
 * The fake prisma keeps products, variants, images and ad creatives in memory.
 * `findFirst` on variants honours `product_id`, which is how a variant of
 * another product (or, through the scoped client, another store) stays out.
 */
type Img = {
  id: number;
  product_id: number;
  image_url: string;
  is_main: boolean;
};
type Variant = { id: number; product_id: number; image_id: number | null };

const STORE_ID = 3;

function buildService(seed: {
  storeId?: number;
  productState?: string;
  images?: Img[];
  variants?: Variant[];
  creativeImageIds?: number[];
}) {
  const storeId = seed.storeId ?? STORE_ID;
  const productState = seed.productState ?? 'active';
  const images: Img[] = (seed.images ?? []).map((i) => ({ ...i }));
  const variants: Variant[] = (seed.variants ?? []).map((v) => ({ ...v }));
  const creativeImageIds = seed.creativeImageIds ?? [];
  let nextId = images.reduce((m, i) => Math.max(m, i.id), 0) + 1;

  const variantRow = (v: Variant) => ({
    id: v.id,
    image_id: v.image_id,
    products: { state: productState, store_id: storeId },
    product_images: images.find((i) => i.id === v.image_id) ?? null,
  });

  const tx = {
    $queryRaw: jest.fn(async () => [{ id: 1 }]),
    product_variants: {
      findFirst: jest.fn(async ({ where }: any) => {
        const v = variants.find(
          (row) => row.id === where.id && row.product_id === where.product_id,
        );
        return v ? variantRow(v) : null;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const v = variants.find((row) => row.id === where.id)!;
        Object.assign(v, data);
        return v;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const v of variants) {
          if (v.image_id === where.image_id) {
            Object.assign(v, data);
            count += 1;
          }
        }
        return { count };
      }),
      count: jest.fn(
        async ({ where }: any) =>
          variants.filter((row) => row.image_id === where.image_id).length,
      ),
    },
    product_images: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId++, ...data } as Img;
        images.push(row);
        return { id: row.id };
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const found =
          images.find(
            (i) =>
              i.id === where.id &&
              (where.product_id === undefined ||
                i.product_id === where.product_id),
          ) ?? null;
        return found ? { ...found, products: { store_id: storeId } } : null;
      }),
      delete: jest.fn(async ({ where }: any) => {
        const index = images.findIndex((i) => i.id === where.id);
        return images.splice(index, 1)[0];
      }),
      count: jest.fn(
        async ({ where }: any) =>
          images.filter((i) => i.image_url === where.image_url).length,
      ),
    },
    marketing_ad_creative_images: {
      count: jest.fn(
        async ({ where }: any) =>
          creativeImageIds.filter((id) => id === where.product_image_id).length,
      ),
    },
  };

  const service = Object.create(ProductsService.prototype) as any;
  service.prisma = {
    $transaction: jest.fn(async (fn: (client: any) => Promise<unknown>) =>
      fn(tx),
    ),
    product_images: tx.product_images,
    product_variants: tx.product_variants,
  };
  service.s3Service = { deleteFile: jest.fn().mockResolvedValue(undefined) };
  return { service, images, variants, tx };
}

const OLD = {
  id: 31,
  product_id: 10,
  image_url: `organizations/acme-1/stores/tienda-${STORE_ID}/products/camisa-variant-7-1.png`,
  is_main: false,
};

describe('ProductsService.setVariantImage — imagen de UNA variante', () => {
  it('imagen nueva: la crea como secundaria del producto y la asigna a la variante', async () => {
    const { service, images, variants } = buildService({
      variants: [{ id: 7, product_id: 10, image_id: null }],
    });

    const result = await service.setVariantImage({
      productId: 10,
      variantId: 7,
      imageUrl: 'vexi-generated/stores/3/roja.png',
      altText: 'Camisa roja',
    });

    expect(images).toEqual([
      {
        id: 1,
        product_id: 10,
        image_url: 'vexi-generated/stores/3/roja.png',
        is_main: false,
        alt_text: 'Camisa roja',
      },
    ]);
    expect(variants[0].image_id).toBe(1);
    expect(result).toEqual({
      variant_id: 7,
      image_id: 1,
      previous_image_id: null,
      previous_image_deleted: false,
    });
  });

  it('reemplazo: la anterior que nada más usa se borra con su archivo y miniatura', async () => {
    const { service, images, variants } = buildService({
      images: [OLD],
      variants: [{ id: 7, product_id: 10, image_id: 31 }],
    });

    const result = await service.setVariantImage({
      productId: 10,
      variantId: 7,
      imageUrl: 'vexi-generated/stores/3/nueva.png',
    });

    expect(images.map((i) => i.id)).toEqual([32]);
    expect(variants[0].image_id).toBe(32);
    expect(result.previous_image_deleted).toBe(true);
    expect(service.s3Service.deleteFile).toHaveBeenCalledWith(OLD.image_url);
    expect(service.s3Service.deleteFile).toHaveBeenCalledWith(
      `organizations/acme-1/stores/tienda-${STORE_ID}/products/thumb_camisa-variant-7-1.png`,
    );
  });

  it.each([
    ['es la principal del producto', { images: [{ ...OLD, is_main: true }] }],
    [
      'la usa otra variante',
      {
        images: [OLD],
        extraVariants: [{ id: 8, product_id: 10, image_id: 31 }],
      },
    ],
    ['la usa un anuncio', { images: [OLD], creativeImageIds: [31] }],
  ])('reemplazo: la anterior se conserva si %s', async (_label, seed: any) => {
    const { service, images } = buildService({
      images: seed.images,
      creativeImageIds: seed.creativeImageIds,
      variants: [
        { id: 7, product_id: 10, image_id: 31 },
        ...(seed.extraVariants ?? []),
      ],
    });

    const result = await service.setVariantImage({
      productId: 10,
      variantId: 7,
      clear: true,
    });

    expect(result.previous_image_deleted).toBe(false);
    expect(images.map((i) => i.id)).toEqual([31]);
    expect(service.s3Service.deleteFile).not.toHaveBeenCalled();
  });

  it('keepPrevious: la anterior queda en la galería aunque nada más la use', async () => {
    const { service, images, variants } = buildService({
      images: [OLD],
      variants: [{ id: 7, product_id: 10, image_id: 31 }],
    });

    const result = await service.setVariantImage({
      productId: 10,
      variantId: 7,
      clear: true,
      keepPrevious: true,
    });

    expect(variants[0].image_id).toBeNull();
    expect(images.map((i) => i.id)).toEqual([31]);
    expect(result).toEqual({
      variant_id: 7,
      image_id: null,
      previous_image_id: 31,
      previous_image_deleted: false,
    });
    expect(service.s3Service.deleteFile).not.toHaveBeenCalled();
  });

  it('existente: asigna una imagen del mismo producto sin crear filas', async () => {
    const main = {
      id: 30,
      product_id: 10,
      image_url: 'main.png',
      is_main: true,
    };
    const { service, images, variants, tx } = buildService({
      images: [main],
      variants: [{ id: 7, product_id: 10, image_id: null }],
    });

    await service.setVariantImage({ productId: 10, variantId: 7, imageId: 30 });

    expect(variants[0].image_id).toBe(30);
    expect(images).toHaveLength(1);
    expect(tx.product_images.create).not.toHaveBeenCalled();
  });

  it('existente de OTRO producto: error y la variante no cambia', async () => {
    const foreign = {
      id: 50,
      product_id: 99,
      image_url: 'x.png',
      is_main: false,
    };
    const { service, variants, tx } = buildService({
      images: [foreign],
      variants: [{ id: 7, product_id: 10, image_id: null }],
    });

    await expect(
      service.setVariantImage({ productId: 10, variantId: 7, imageId: 50 }),
    ).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
    expect(variants[0].image_id).toBeNull();
    expect(tx.product_variants.update).not.toHaveBeenCalled();
  });

  it('variante que no es del producto: error sin bloquear ni escribir', async () => {
    const { service, tx } = buildService({
      variants: [{ id: 7, product_id: 99, image_id: null }],
    });

    await expect(
      service.setVariantImage({
        productId: 10,
        variantId: 7,
        imageUrl: 'a.png',
      }),
    ).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.product_images.create).not.toHaveBeenCalled();
  });

  it('imagen nueva en producto inactivo: error claro de inactivo y no crea nada', async () => {
    const { service, images } = buildService({
      productState: 'inactive',
      variants: [{ id: 7, product_id: 10, image_id: null }],
    });

    await expect(
      service.setVariantImage({
        productId: 10,
        variantId: 7,
        imageUrl: `vexi-generated/stores/${STORE_ID}/a.png`,
      }),
    ).rejects.toMatchObject({
      errorCode: 'PROD_FIND_001',
      response: {
        message: expect.stringContaining('inactivo'),
      },
    });
    expect(images).toHaveLength(0);
  });

  it('defensa en profundidad: al reemplazar/quitar en variante, no borra en S3 un archivo con prefijo ajeno', async () => {
    const foreign = {
      id: 31,
      product_id: 10,
      image_url: 'organizations/otra-2/stores/ajena-99/products/secreto.png',
      is_main: false,
    };
    const { service, images, variants } = buildService({
      images: [foreign],
      variants: [{ id: 7, product_id: 10, image_id: 31 }],
    });

    const result = await service.setVariantImage({
      productId: 10,
      variantId: 7,
      clear: true,
    });

    expect(variants[0].image_id).toBeNull();
    expect(images).toHaveLength(0);
    expect(result.previous_image_deleted).toBe(true);
    expect(service.s3Service.deleteFile).not.toHaveBeenCalled();
  });

  it('carrera FK Restrict en set: devuelve mensaje guiado y no borra nada ni pierde datos', async () => {
    const existing = {
      id: 30,
      product_id: 10,
      image_url: `vexi-generated/stores/${STORE_ID}/compartida.png`,
      is_main: false,
    };
    const { service, images, variants, tx } = buildService({
      images: [existing, OLD],
      variants: [{ id: 7, product_id: 10, image_id: 31 }],
    });
    tx.product_variants.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    await expect(
      service.setVariantImage({
        productId: 10,
        variantId: 7,
        imageId: 30,
      }),
    ).rejects.toMatchObject({
      errorCode: 'PROD_IMAGE_001',
      response: {
        message: 'La imagen ya no existe, vuelve a intentarlo.',
      },
    });
    expect(variants[0].image_id).toBe(31);
    expect(images.map((i) => i.id)).toEqual([30, 31]);
    expect(service.s3Service.deleteFile).not.toHaveBeenCalled();
  });

  it('exige exactamente una opción: imageUrl, imageId o clear', async () => {
    const { service } = buildService({
      variants: [{ id: 7, product_id: 10, image_id: null }],
    });

    await expect(
      service.setVariantImage({ productId: 10, variantId: 7 }),
    ).rejects.toMatchObject({ errorCode: 'PROD_VALIDATE_001' });
    await expect(
      service.setVariantImage({
        productId: 10,
        variantId: 7,
        imageId: 1,
        clear: true,
      }),
    ).rejects.toMatchObject({ errorCode: 'PROD_VALIDATE_001' });
    expect(service.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('ProductsService.removeImage — defensa en profundidad S3', () => {
  it('borra fila, desasigna variantes y borra en S3 cuando el prefijo pertenece a la tienda', async () => {
    const { service, images, variants } = buildService({
      images: [OLD],
      variants: [{ id: 7, product_id: 10, image_id: 31 }],
    });

    await service.removeImage(31);

    expect(variants[0].image_id).toBeNull();
    expect(images).toHaveLength(0);
    expect(service.s3Service.deleteFile).toHaveBeenCalledWith(OLD.image_url);
    expect(service.s3Service.deleteFile).toHaveBeenCalledWith(
      `organizations/acme-1/stores/tienda-${STORE_ID}/products/thumb_camisa-variant-7-1.png`,
    );
  });

  it('desasigna variantes y borra la fila pero NO borra en S3 si el prefijo es ajeno', async () => {
    const foreign = {
      id: 41,
      product_id: 10,
      image_url: 'organizations/otra-2/stores/ajena-99/products/foto.png',
      is_main: false,
    };
    const { service, images, variants } = buildService({
      images: [foreign],
      variants: [{ id: 7, product_id: 10, image_id: 41 }],
    });

    await service.removeImage(41);

    expect(variants[0].image_id).toBeNull();
    expect(images).toHaveLength(0);
    expect(service.s3Service.deleteFile).not.toHaveBeenCalled();
  });

  it('conserva el archivo si otra foto del producto usa el mismo', async () => {
    const { service, images } = buildService({
      images: [OLD, { ...OLD, id: 32 }],
      variants: [{ id: 7, product_id: 10, image_id: 31 }],
    });

    await service.removeImage(32);

    expect(images.map((i) => i.id)).toEqual([31]);
    expect(service.s3Service.deleteFile).not.toHaveBeenCalled();
  });
});

describe('ProductsService — foto de variante ya subida desde el editor', () => {
  const service = Object.create(ProductsService.prototype) as any;
  const mine = `organizations/acme-1/stores/tienda-${STORE_ID}/products/1-roja.webp`;

  it('acepta la clave de una foto de esta tienda sin volver a subirla', async () => {
    service.s3Service = { uploadBase64: jest.fn() };
    expect(await service.storeVariantImage(mine, 'camisa-variant-7', STORE_ID)).toBe(mine);
    expect(service.s3Service.uploadBase64).not.toHaveBeenCalled();
  });

  it('conserva la actual con un enlace firmado, y rechaza otra tienda u otra carpeta', () => {
    for (const value of [
      undefined,
      null,
      `https://b.s3.amazonaws.com/${mine}?X-Amz-Signature=1`,
      mine.replace(`tienda-${STORE_ID}`, 'otra-99'),
      mine.replace('/products/', '/receipts/'),
    ]) {
      expect(service.isNewVariantImage(value, STORE_ID)).toBe(false);
    }
  });
});

describe('ProductsService.setUploadedVariantImage — reintento de una foto que no subió', () => {
  const key = `organizations/acme-1/stores/tienda-${STORE_ID}/products/2-roja.webp`;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
  });
  afterEach(() => jest.restoreAllMocks());

  it('cambia solo esa variante, también si el producto está inactivo', async () => {
    const { service, images, variants } = buildService({
      productState: 'inactive',
      images: [OLD],
      variants: [
        { id: 7, product_id: 10, image_id: 31 },
        { id: 8, product_id: 10, image_id: null },
      ],
    });
    await service.setUploadedVariantImage(10, 7, key);
    expect(images.map((i) => i.image_url)).toEqual([key]);
    expect(variants.map((v) => v.image_id)).toEqual([images[0].id, null]);
  });

  it('la anterior también está en la galería: se quita la fila, no el archivo', async () => {
    const { service, images } = buildService({
      images: [OLD, { ...OLD, id: 32, is_main: true }],
      variants: [{ id: 7, product_id: 10, image_id: 31 }],
    });
    const result = await service.setUploadedVariantImage(10, 7, key);
    expect(result.previous_image_deleted).toBe(true);
    expect(images.map((i) => i.image_url)).toEqual([OLD.image_url, key]);
    expect(service.s3Service.deleteFile).not.toHaveBeenCalled();
  });

  it('si no se puede saber quién más la usa, conserva el archivo', async () => {
    const { service, tx } = buildService({
      images: [OLD],
      variants: [{ id: 7, product_id: 10, image_id: 31 }],
    });
    service.logger = { warn: jest.fn() };
    tx.product_images.count.mockRejectedValueOnce(new Error('sin conexión'));
    await service.setUploadedVariantImage(10, 7, key);
    expect(service.s3Service.deleteFile).not.toHaveBeenCalled();
  });

  it('un producto archivado sigue sin admitir fotos', async () => {
    const { service, images } = buildService({
      productState: 'archived',
      variants: [{ id: 7, product_id: 10, image_id: null }],
    });
    await expect(service.setUploadedVariantImage(10, 7, key)).rejects.toThrow();
    expect(images).toEqual([]);
  });

  it('rechaza una foto de otra tienda, un enlace o una foto completa', async () => {
    const { service, images } = buildService({
      variants: [{ id: 7, product_id: 10, image_id: null }],
    });
    for (const value of [
      key.replace(`tienda-${STORE_ID}`, 'otra-99'),
      `https://b.s3.amazonaws.com/${key}`,
      'data:image/png;base64,AAAA',
    ]) {
      await expect(service.setUploadedVariantImage(10, 7, value)).rejects.toMatchObject({
        errorCode: 'UPLOAD_FORBIDDEN_001',
      });
    }
    expect(images).toEqual([]);
  });
});
