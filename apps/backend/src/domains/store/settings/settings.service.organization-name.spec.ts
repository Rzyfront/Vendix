import { SettingsService } from './settings.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-1072 — renaming a store from its settings ("Nombre de la tienda") used to
 * copy that name into `organizations.name`, so the organization panel showed
 * the last edited store («Vendix Style Men») instead of «Demo Vendix».
 */
describe('SettingsService — store rename keeps the organization name (QUI-1072)', () => {
  const STORE_ID = 10;
  const ORGANIZATION_ID = 3;

  let prisma: any;
  let organizationPrisma: { organizations: { update: jest.Mock } };
  let service: SettingsService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: 15 } as any);

    prisma = {
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({ store_id: STORE_ID, settings: {} }),
        upsert: jest.fn().mockImplementation(({ update }: any) => ({
          store_id: STORE_ID,
          settings: update?.settings ?? {},
        })),
      },
      default_templates: { findFirst: jest.fn() },
      // The JSON is written under the row lock, inside a transaction.
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(function (this: unknown, fn: (tx: unknown) => unknown) {
        return fn(this);
      }),
      stores: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: STORE_ID, organization_id: ORGANIZATION_ID }),
        update: jest.fn().mockResolvedValue({ id: STORE_ID }),
      },
    };
    organizationPrisma = { organizations: { update: jest.fn() } };

    service = new SettingsService(
      prisma,
      organizationPrisma as any,
      {} as any, // globalPrisma
      {} as any, // s3Service
      {} as any, // s3PathHelper
      { logUpdate: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any, // migrator
      {} as any, // fiscalScope
      { countOpenSessions: jest.fn() } as any,
      { invalidateStore: jest.fn() } as any, // pwaCache
    );
  });

  it('renames the store and its branding without writing organizations.name', async () => {
    await service.updateSettings({ app: { name: 'Vendix Style Men' } });

    expect(prisma.stores.update).toHaveBeenCalledWith({
      where: { id: STORE_ID },
      data: { name: 'Vendix Style Men' },
    });
    const brandingWrite = prisma.store_settings.upsert.mock.calls.find(
      ([args]: any[]) => args.update.settings.branding?.name,
    );
    expect(brandingWrite[0].update.settings.branding.name).toBe('Vendix Style Men');
    expect(organizationPrisma.organizations.update).not.toHaveBeenCalled();
  });
});
