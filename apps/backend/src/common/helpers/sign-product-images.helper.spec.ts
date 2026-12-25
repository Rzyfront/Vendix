import { signProductImageUrls } from './sign-product-images.helper';

describe('signProductImageUrls', () => {
  it('firma cada foto y repite la firma cuando el mismo plato sale en varias líneas', async () => {
    const signUrl = jest.fn(async (key: string | null | undefined) => `signed:${key}`);
    const line = (image_url: string | null) => ({ product: { product_images: [{ image_url }] } });

    const result = await signProductImageUrls({ signUrl }, [
      { items: [line('a.jpg'), line('b.jpg'), line('a.jpg')] },
      { items: [line('a.jpg'), line(null)] },
    ]);

    expect(result).toEqual([
      { items: [line('signed:a.jpg'), line('signed:b.jpg'), line('signed:a.jpg')] },
      { items: [line('signed:a.jpg'), line(null)] },
    ]);
    expect(signUrl).toHaveBeenCalledTimes(2);
  });
});
