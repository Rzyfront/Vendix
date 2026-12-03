import { NotFoundException } from '@nestjs/common';
import { PublicDomainsService } from './public-domains.service';

/**
 * S14 (K1): las tiendas de una organización `API_PARTNER` no se resuelven como
 * tienda online, landing ni apps públicas: responden como un dominio
 * inexistente. Una tienda normal resuelve igual que antes.
 */
describe('PublicDomainsService — tiendas de aliado API (S14)', () => {
  const domainRow = (account_type: string) => ({
    id: 1,
    hostname: 'comercio.vendix.com',
    status: 'active',
    domain_type: 'ecommerce',
    app_type: 'STORE_ECOMMERCE',
    store_id: 9,
    organization_id: 1,
    config: {},
    organization: { id: 1, name: 'Org', slug: 'org', account_type },
    store: { id: 9, name: 'Tienda', slug: 'tienda', logo_url: null },
  });

  function setup(account_type: string) {
    const prisma: any = {
      domain_settings: {
        findFirst: jest.fn().mockResolvedValue(domainRow(account_type)),
      },
      store_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      currencies: { findUnique: jest.fn() },
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          id: 9,
          organization_id: 1,
          organizations: { account_type },
        }),
      },
    };
    const service = new PublicDomainsService(prisma, {
      signUrl: jest.fn(),
    } as any);
    return { service, prisma };
  }

  it('el dominio de una tienda API_PARTNER responde como dominio no encontrado', async () => {
    const { service, prisma } = setup('API_PARTNER');

    await expect(
      service.resolveDomain('comercio.vendix.com'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.store_settings.findUnique).not.toHaveBeenCalled();
  });

  it('el dominio de una tienda normal resuelve como hoy', async () => {
    const { service } = setup('MULTI_STORE_ORG');

    await expect(
      service.resolveDomain('comercio.vendix.com'),
    ).resolves.toMatchObject({
      hostname: 'comercio.vendix.com',
      store_id: 9,
      app: 'STORE_ECOMMERCE',
    });
  });

  it('un dominio de la organización API_PARTNER (sin tienda) sigue resolviendo', async () => {
    const { service, prisma } = setup('API_PARTNER');
    prisma.domain_settings.findFirst.mockResolvedValue({
      ...domainRow('API_PARTNER'),
      store_id: null,
      store: null,
      domain_type: 'organization',
      app_type: 'ORG_LANDING',
    });
    prisma.organization_settings = {
      findUnique: jest.fn().mockResolvedValue(null),
    };

    await expect(
      service.resolveDomain('aliado.vendix.com'),
    ).resolves.toMatchObject({ organization_id: 1 });
  });

  it('x-store-id de una tienda API_PARTNER no se resuelve', async () => {
    const { service } = setup('API_PARTNER');

    await expect(service.resolveByStoreId(9)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
