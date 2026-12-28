import { UnauthorizedException } from '@nestjs/common';
import { EnvironmentSwitchService } from './environment-switch.service';

interface StoreRow {
  id: number;
  slug: string;
  name: string;
  organization_id: number;
  is_active: boolean;
  assigned: number[];
}

interface StoresWhere {
  organization_id: number;
  is_active: boolean;
  OR?: { id?: { in: number[] }; store_users?: { some: { user_id: number } } }[];
}

/** A role and where it was given: `null` = the whole organization. */
type HeldRole = string | [name: string, store_id: number | null];

/**
 * Como persona de la organización con una sola tienda asignada, en Ajustes de
 * la organización, quiero importar desde esa tienda, sin ver las demás.
 */
describe('EnvironmentSwitchService — tiendas a las que puede entrar', () => {
  const ORG = 1;
  const ME = 7;
  const STORES: StoreRow[] = [
    { id: 11, slug: 'centro', name: 'Centro', organization_id: ORG, is_active: true, assigned: [] },
    { id: 12, slug: 'norte', name: 'Norte', organization_id: ORG, is_active: true, assigned: [ME] },
    { id: 13, slug: 'cerrada', name: 'Cerrada', organization_id: ORG, is_active: false, assigned: [ME] },
    { id: 14, slug: 'ajena', name: 'Ajena', organization_id: 2, is_active: true, assigned: [ME] },
  ];

  function setup(
    roles: HeldRole[],
    user: { state?: string; account_type?: string } | null = {},
    stores = STORES,
  ) {
    const create = jest.fn();
    const prisma = {
      users: {
        findUnique: jest.fn().mockResolvedValue(
          user && {
            state: user.state ?? 'active',
            organization_id: ORG,
            organizations: { account_type: user.account_type ?? 'STANDARD' },
            user_roles: roles.map((role) => {
              const [name, store_id] = Array.isArray(role) ? role : [role, null];
              return { store_id, roles: { name } };
            }),
          },
        ),
      },
      stores: {
        findMany: jest.fn(({ where }: { where: StoresWhere }) =>
          Promise.resolve(
            stores.filter(
              (s) =>
                s.organization_id === where.organization_id &&
                s.is_active === where.is_active &&
                (!where.OR ||
                  where.OR.some(
                    ({ id, store_users }) =>
                      (!id || id.in.includes(s.id)) &&
                      (!store_users ||
                        s.assigned.includes(store_users.some.user_id)),
                  )),
            ).map(({ slug, name }) => ({ slug, name })),
          ),
        ),
      },
      store_users: { create },
    };
    const service = new EnvironmentSwitchService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, prisma, create };
  }

  const slugs = async (service: EnvironmentSwitchService) =>
    (await service.listEnterableStores(ME)).map((s) => s.slug);

  it.each(['owner', 'admin', 'super_admin'])(
    '%s: todas las activas de su organización',
    async (role) => {
      const { service, create } = setup([role]);
      expect(await slugs(service)).toEqual(['centro', 'norte']);
      expect(create).not.toHaveBeenCalled();
    },
  );

  it.each(['manager', 'store_admin'])(
    '%s: solo la que tiene asignada, activa y de su organización',
    async (role) => {
      const { service, create } = setup(['org_admin', role]);
      expect(await service.listEnterableStores(ME)).toEqual([
        { slug: 'norte', name: 'Norte' },
      ]);
      expect(create).not.toHaveBeenCalled();
    },
  );

  describe('un rol dado en una sola tienda vale solo allí', () => {
    const BOTH = STORES.map((s) => (s.id === 11 ? { ...s, assigned: [ME] } : s));

    it('gerente solo de Centro, asignado a Centro y Norte y con otro rol de toda la organización: solo Centro', async () => {
      const { service } = setup([['manager', 11], ['importador', null]], {}, BOTH);
      expect(await slugs(service)).toEqual(['centro']);
    });

    it('gerente de toda la organización asignado a las dos: las dos', async () => {
      const { service } = setup([['manager', null]], {}, BOTH);
      expect(await slugs(service)).toEqual(['centro', 'norte']);
    });

    it('gerente de una tienda a la que no está asignado: ninguna', async () => {
      const { service } = setup([['manager', 11]]);
      expect(await slugs(service)).toEqual([]);
    });

    it('administrador solo de Centro y gerente de Norte: las dos, y nada de otra organización', async () => {
      const { service } = setup([['admin', 11], ['manager', 12], ['owner', 14]]);
      expect(await slugs(service)).toEqual(['centro', 'norte']);
    });
  });

  it('sin un rol que abra tiendas, ninguna: tener la tienda asignada no basta', async () => {
    const { service, prisma } = setup(['org_admin']);
    expect(await slugs(service)).toEqual([]);
    expect(prisma.stores.findMany).not.toHaveBeenCalled();
  });

  it('una cuenta aliada no entra a tiendas', async () => {
    const { service, prisma } = setup(['owner'], { account_type: 'API_PARTNER' });
    expect(await slugs(service)).toEqual([]);
    expect(prisma.stores.findMany).not.toHaveBeenCalled();
  });

  it.each([['suspendida', { state: 'suspended' }], ['inexistente', null]])(
    'una cuenta %s no recibe la lista',
    async (_name, user) => {
      const { service } = setup(['owner'], user);
      await expect(service.listEnterableStores(ME)).rejects.toThrow(
        UnauthorizedException,
      );
    },
  );
});
