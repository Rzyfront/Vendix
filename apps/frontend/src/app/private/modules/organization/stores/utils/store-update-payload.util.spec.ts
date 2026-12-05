import { buildStoreUpdatePayload } from './store-update-payload.util';

describe('buildStoreUpdatePayload (QUI-1076)', () => {
  const address = {
    address_line1: 'Calle 1 #2-3',
    city: 'Bogotá',
    country_code: 'CO',
    phone_number: '3001234567',
  };

  it('saving an untouched hybrid store does not send store_type', () => {
    const payload = buildStoreUpdatePayload(
      { name: 'Tienda Híbrida', status: 'active', logoUrl: 'stores/1/logo.jpg', address },
      { logo_url: 'stores/1/logo.jpg' },
    );

    expect('store_type' in payload).toBeFalse();
    expect(payload).toEqual({ name: 'Tienda Híbrida', is_active: true, address });
  });

  it('only sends fields the backend UpdateStoreDto accepts', () => {
    const payload = buildStoreUpdatePayload(
      { name: 'Tienda', status: 'inactive', logoUrl: '', address },
      { logo_url: null as unknown as string },
    );

    const allowed = ['name', 'is_active', 'address', 'logo_url'];
    Object.keys(payload).forEach((key) => expect(allowed).toContain(key));
    expect(payload.is_active).toBeFalse();
    ['slug', 'email', 'phone', 'description', 'domain', 'city', 'country'].forEach(
      (key) => expect(key in payload).toBeFalse(),
    );
  });

  it('sends logo_url only when the logo changed', () => {
    expect(
      buildStoreUpdatePayload(
        { name: 'T', status: 'active', logoUrl: 'new-key.jpg' },
        { logo_url: 'old-key.jpg' },
      ).logo_url,
    ).toBe('new-key.jpg');

    expect(
      buildStoreUpdatePayload(
        { name: 'T', status: 'active', logoUrl: '' },
        { logo_url: 'old-key.jpg' },
      ).logo_url,
    ).toBeNull();
  });

  // QUI-1003 r2 — el slug viaja sólo si el usuario lo cambió.
  it('sends the slug when the user changed it', () => {
    const payload = buildStoreUpdatePayload(
      { name: 'T', status: 'active', slug: ' tienda-nueva ', address },
      { logo_url: null as unknown as string, slug: 'tienda-vieja' },
    );

    expect(payload.slug).toBe('tienda-nueva');
  });

  it('never sends an unchanged slug, even an old one out of format', () => {
    for (const slug of ['tienda-vieja', 'Tienda_Vieja']) {
      const payload = buildStoreUpdatePayload(
        { name: 'T', status: 'active', slug, address },
        { logo_url: null as unknown as string, slug },
      );
      expect('slug' in payload).withContext(slug).toBeFalse();
    }
  });
});
