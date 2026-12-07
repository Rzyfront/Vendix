import { adShareText } from './ad-share-text.util';

describe('adShareText (QUI-459)', () => {
  const signedUrl =
    'https://bucket.s3.amazonaws.com/ad.webp?X-Amz-Expires=300&X-Amz-Signature=abc';

  it('uses the post copy, never the expiring signed image URL', () => {
    const text = adShareText({
      title: 'Promo',
      post_copy: 'Llévate 2x1 hoy. Consigue esto y más en mitienda.com',
      image_url: signedUrl,
    } as { title: string; post_copy: string; image_url: string });

    expect(text).toBe('Llévate 2x1 hoy. Consigue esto y más en mitienda.com');
    expect(text).not.toContain('X-Amz');
  });

  it('falls back to the title when there is no post copy', () => {
    expect(adShareText({ title: 'Promo', post_copy: null })).toBe('Promo');
    expect(adShareText({ title: 'Promo', post_copy: '   ' })).toBe('Promo');
  });

  it('never returns the image URL even without post copy or title', () => {
    const text = adShareText({
      title: '',
      post_copy: null,
      image_url: signedUrl,
    } as { title: string; post_copy: null; image_url: string });

    expect(text).toBe('');
  });
});
