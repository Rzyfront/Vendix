import { LoyaltySiteService } from './loyalty-site.service';

const DOMAINS: Record<string, { store_id: number | null; organization_id: number }> = {
  'a.example.com': { store_id: 1, organization_id: 10 },
  'b.example.com': { store_id: 2, organization_id: 20 },
  'org.example.com': { store_id: null, organization_id: 10 },
};

describe('LoyaltySiteService (QUI-1492)', () => {
  const cache = new Map<string, unknown>();
  const domains = {
    resolveDomain: jest.fn(async (host: string) => {
      if (!DOMAINS[host]) throw new Error('no existe');
      return DOMAINS[host];
    }),
  };
  const sites = new LoyaltySiteService(
    domains as never,
    {
      get: async (key: string) => cache.get(key),
      set: async (key: string, value: unknown) => void cache.set(key, value),
    } as never,
  );
  const visit = (store_id: number | null, headers: Record<string, string>, user?: object) =>
    sites.resolve({
      headers,
      user,
      domain_context: store_id ? { store_id, organization_id: store_id * 10 } : undefined,
    } as never);

  beforeEach(() => {
    cache.clear();
    jest.clearAllMocks();
  });

  it('la tienda del dominio', async () => {
    await expect(visit(1, { host: 'api.vendix.com', origin: 'https://a.example.com' })).resolves.toEqual({
      store_id: 1, organization_id: 10, customer_id: null,
    });
  });

  it.each([
    ['el sitio', { host: 'api.vendix.com', origin: 'https://b.example.com' }],
    ['el dominio de la petición', { host: 'b.example.com' }],
  ])('x-store-id de otra tienda no abre: manda %s', async (_, headers) => {
    await expect(visit(1, headers)).rejects.toMatchObject({ errorCode: 'LOYALTY_CARD_NOT_FOUND' });
  });

  it.each(['https://localhost:4200', 'https://org.example.com', 'null', 'no es una dirección'])(
    'un origen que no es de una tienda no estorba: %s',
    async (origin) => {
      await expect(visit(1, { host: 'api.vendix.com', origin })).resolves.toMatchObject({ store_id: 1 });
    },
  );

  it('pregunta una vez por cada dominio', async () => {
    const headers = { host: 'a.example.com', origin: 'https://a.example.com' };
    await visit(1, headers);
    await visit(1, headers);
    expect(domains.resolveDomain).toHaveBeenCalledTimes(1);
  });

  it('la sesión solo cuenta en su tienda', async () => {
    const headers = { host: 'a.example.com' };
    await expect(visit(1, headers, { id: 7, store_id: 1 })).resolves.toMatchObject({ customer_id: 7 });
    await expect(visit(1, headers, { id: 7, store_id: 2 })).resolves.toMatchObject({ customer_id: null });
    await expect(visit(1, headers, { id: 7, store_id: null })).resolves.toMatchObject({ customer_id: null });
  });

  it('sin tienda, no disponible', async () => {
    await expect(visit(null, {})).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });
  });
});
