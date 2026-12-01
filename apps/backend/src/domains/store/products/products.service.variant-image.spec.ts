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

function buildService(seed: {
  productState?: string;
  images?: Img[];
  variants?: Variant[];
  creativeImageIds?: number[];
}) {
  const productState = seed.productState ?? 'active';
  const images: Img[] = (seed.images ?? []).map((i) => ({ ...i }));
  const variants: Variant[] = (seed.variants ?? []).map((v) => ({ ...v }));
  const creativeImageIds = seed.creativeImageIds ?? [];
  let nextId = images.reduce((m, i) => Math.max(m, i.id), 0) + 1;

  const variantRow = (v: Variant) => ({
    id: v.id,
    image_id: v.image_id,
    products: { state: productState },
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
      findFirst: jest.fn(
        async ({ where }: any) =>
          images.find(
            (i) => i.id === where.id && i.product_id === where.product_id,
          ) ?? null,
      ),
      delete: jest.fn(async ({ where }: any) => {
        const index = images.findIndex((i) => i.id === where.id);
        return images.splice(index, 1)[0];
      }),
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
  };
  service.s3Service = { deleteFile: jest.fn().mockResolvedValue(undefined) };
  return { service, images, variants, tx };
}

const OLD = {
  id: 31,
  product_id: 10,
  image_url: 'org/store/products/camisa-variant-7-1.png',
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
      'org/store/products/thumb_camisa-variant-7-1.png',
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

  it('imagen nueva en producto inactivo: error y no crea nada', async () => {
    const { service, images } = buildService({
      productState: 'inactive',
      variants: [{ id: 7, product_id: 10, image_id: null }],
    });

    await expect(
      service.setVariantImage({
        productId: 10,
        variantId: 7,
        imageUrl: 'a.png',
      }),
    ).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
    expect(images).toHaveLength(0);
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
