import { RequestContextService } from '@common/context/request-context.service';
import { StoresService } from './stores.service';
import { createPrismaMock } from '../../../testing/prisma-mock';

/**
 * QUI-1072 — `PATCH /store/stores/:id` with a new name used to overwrite
 * `organizations.name` with the store name. The organization «Demo Vendix»
 * must keep its name when its store «Vendix Style Men» is renamed.
 */
describe('Store StoresService.update — organization name is untouched (QUI-1072)', () => {
  it('renames the store and its domains but never the organization', async () => {
    const prisma = createPrismaMock({
      stores: ['findUnique', 'update'],
      store_settings: ['upsert'],
      domain_settings: ['findMany', 'update'],
      organizations: ['update'],
    });
    const organization = { id: 3, name: 'Demo Vendix' };
    prisma.stores.findUnique.mockResolvedValue({ id: 4, logo_url: null });
    prisma.stores.update.mockImplementation(async ({ data }: any) => ({
      id: 4,
      organization_id: organization.id,
      name: data.name,
      logo_url: null,
      organizations: organization,
    }));
    prisma.domain_settings.findMany.mockResolvedValue([
      { id: 8, config: { branding: { name: 'Old' } } },
    ]);
    const s3Service = { signUrl: jest.fn(async (key: string | null) => key) };
    const service = new StoresService(
      prisma as never,
      s3Service as never,
      {} as never,
      {} as never,
    );

    const updated = await RequestContextService.runIsolated(
      { store_id: 4, is_super_admin: false, is_owner: false },
      () => service.update(4, { name: 'Vendix Style Men' } as never),
    );

    expect(updated.name).toBe('Vendix Style Men');
    expect((updated as any).organizations.name).toBe('Demo Vendix');
    expect(prisma.domain_settings.update).toHaveBeenCalledWith({
      where: { id: 8 },
      data: { config: { branding: { name: 'Vendix Style Men' } } },
    });
    expect(prisma.organizations.update).not.toHaveBeenCalled();
  });
});
