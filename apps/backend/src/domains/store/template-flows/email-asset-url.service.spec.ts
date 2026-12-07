import { EmailAssetUrlService } from './email-asset-url.service';
import { ownKeyPattern } from '../settings/email-template-library/email-template-library.service';

const KEY = 'organizations/demo-1/stores/tienda-2/marketing/email-templates/1-banner.png';

function makeService(env: Record<string, string> = {}) {
  const config = { get: (name: string) => env[name] };
  return new EmailAssetUrlService(config as never);
}

describe('EmailAssetUrlService (QUI-1131)', () => {
  it('builds a permanent public URL on the API base', () => {
    const service = makeService({ CRM_PUBLIC_API_URL: 'https://vendix.com/api/' });
    const url = service.urlFor(KEY);
    expect(url.startsWith('https://vendix.com/api/public/email-assets?k=')).toBe(true);
    expect(url).toContain(encodeURIComponent(KEY));
  });

  it('falls back to FRONTEND_URL + /api', () => {
    const service = makeService({ FRONTEND_URL: 'https://vendix.com' });
    expect(service.urlFor(KEY)).toMatch(/^https:\/\/vendix\.com\/api\/public\/email-assets/);
  });

  it('verifies only the signature it issued, and only for images', () => {
    const service = makeService({ EMAIL_ASSETS_SECRET: 's1' });
    const signature = new URL(service.urlFor(KEY), 'https://x').searchParams.get('s')!;
    expect(service.verify(KEY, signature)).toBe(true);
    expect(service.verify(KEY.replace('1-banner', '2-banner'), signature)).toBe(false);
    expect(makeService({ EMAIL_ASSETS_SECRET: 's2' }).verify(KEY, signature)).toBe(false);
    expect(service.verify('organizations/demo-1/doc.pdf', signature)).toBe(false);
    expect(service.verify(KEY, '')).toBe(false);
  });

  it('never serves receipts, scans or organization files, even signed', () => {
    const service = makeService({ EMAIL_ASSETS_SECRET: 's1' });
    for (const key of [
      'organizations/demo-1/stores/tienda-2/receipts/pago.jpg',
      'organizations/demo-1/stores/tienda-2/purchase-orders/scans/f.png',
      'organizations/demo-1/logos/logo.png',
      'organizations/demo-1/stores/tienda-2/marketing/../receipts/pago.jpg',
    ]) {
      const signature = new URL(service.urlFor(key), 'https://x').searchParams.get('s')!;
      expect(service.verify(key, signature)).toBe(false);
    }
  });

  it('refuses every URL in production without a configured secret', () => {
    const dev = makeService({});
    const signature = new URL(dev.urlFor(KEY), 'https://x').searchParams.get('s')!;
    expect(dev.verify(KEY, signature)).toBe(true);
    expect(makeService({ NODE_ENV: 'production' }).verify(KEY, signature)).toBe(false);
    const prod = makeService({ NODE_ENV: 'production', CRM_UNSUBSCRIBE_SECRET: 'x' });
    const prodSignature = new URL(prod.urlFor(KEY), 'https://x').searchParams.get('s')!;
    expect(prod.verify(KEY, prodSignature)).toBe(true);
  });

  it('rejects non-string query values', () => {
    const service = makeService({});
    expect(service.verify([KEY] as never, ['x'] as never)).toBe(false);
  });

  it('publishes only the image keys of the sending store', () => {
    const service = makeService({ CRM_PUBLIC_API_URL: 'https://vendix.com/api' });
    const other = 'organizations/demo-1/stores/otra-3/marketing/email-templates/x.png';
    const html = `<img src="${KEY}"><img src='${other}'><img src="https://cdn.x/a.png">`;
    const out = service.publishImageKeys(html, ownKeyPattern(1, 2));
    expect(out).toContain('https://vendix.com/api/public/email-assets?k=');
    expect(out).toContain(`src='${other}'`);
    expect(out).toContain('src="https://cdn.x/a.png"');
    expect(service.publishImageKeys(html, null)).toBe(html);
  });
});
