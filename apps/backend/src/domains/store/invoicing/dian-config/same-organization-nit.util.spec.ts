import {
  NIT_NOT_SHARED,
  checkSameNit,
  sameNitExplanation,
} from './same-organization-nit.util';

/**
 * QUI-1451 · Como dueño de varias tiendas, al escribir un NIT que ya usa otra
 * tienda mía quiero saberlo de una vez, y a quién pedirle el cambio si no puedo.
 */
describe('checkSameNit (aviso temprano)', () => {
  const PLATFORM_NIT = '901000001';

  const build = (
    rows: Array<{ organization_id: number; store_id: number | null; nit: string }>,
    managers: Array<{ id: number; first_name: string; last_name: string }> = [],
  ) => {
    const client: any = {
      dian_configurations: {
        findMany: jest.fn(async ({ where }: any) =>
          rows.filter(
            (r) =>
              r.organization_id === where.organization_id &&
              (where.NOT
                ? r.store_id !== null && r.store_id !== where.NOT.store_id
                : r.store_id === where.store_id),
          ),
        ),
      },
      stores: {
        findUnique: jest.fn(async ({ where }: any) => ({ name: `Tienda ${where.id}` })),
      },
      organizations: {
        findFirst: jest.fn().mockResolvedValue({ id: 99 }),
        findUnique: jest
          .fn()
          .mockResolvedValue({ tax_id: PLATFORM_NIT, organization_settings: null }),
      },
      users: { findMany: jest.fn().mockResolvedValue(managers) },
    };
    return { client, prisma: { withoutScope: () => client } as any };
  };

  const ask = (prisma: any, nit: string, user_id = 7) =>
    checkSameNit(prisma, { organization_id: 1, store_id: 2, user_id, nit });

  it('dice qué tienda lo usa y que esta persona puede hacer el cambio', async () => {
    const { prisma } = build(
      [{ organization_id: 1, store_id: 3, nit: '900.123.456' }],
      [{ id: 7, first_name: 'Ana', last_name: 'Prueba' }],
    );
    expect(await ask(prisma, '900123456')).toEqual({
      in_use: true,
      configured_here: false,
      store_name: 'Tienda 3',
      can_configure_organization: true,
      organization_managers: [],
    });
  });

  it('sin permiso, dice quién puede; busca solo en su organización', async () => {
    const { prisma, client } = build(
      [{ organization_id: 1, store_id: 3, nit: '900123456' }],
      [{ id: 8, first_name: 'Luis', last_name: 'Ejemplo' }],
    );
    const result = await ask(prisma, '900123456');
    expect(result.can_configure_organization).toBe(false);
    expect(result.organization_managers).toEqual(['Luis Ejemplo']);
    const { where } = client.users.findMany.mock.calls[0][0];
    expect(where.organization_id).toBe(1);
    // Un rol de una sola tienda no abre el panel de la organización (QUI-72).
    expect(where.user_roles.some.store_id).toBeNull();
  });

  it('no revela nada de otra organización que use el mismo NIT', async () => {
    const { prisma, client } = build([
      { organization_id: 50, store_id: 30, nit: '900123456' },
    ]);
    expect(await ask(prisma, '900123456')).toEqual(NIT_NOT_SHARED);
    expect(client.stores.findUnique).not.toHaveBeenCalled();
    expect(client.users.findMany).not.toHaveBeenCalled();
  });

  it('el NIT de la plataforma sigue exceptuado (QUI-1430)', async () => {
    const { prisma } = build([{ organization_id: 1, store_id: 3, nit: PLATFORM_NIT }]);
    expect(await ask(prisma, PLATFORM_NIT)).toEqual(NIT_NOT_SHARED);
  });

  it('marca si la tienda ya lo tenía configurado', async () => {
    const { prisma } = build([
      { organization_id: 1, store_id: 3, nit: '900123456' },
      { organization_id: 1, store_id: 2, nit: '900123456' },
    ]);
    expect(await ask(prisma, '900123456')).toMatchObject({
      in_use: true,
      configured_here: true,
    });
  });

  it('un NIT vacío no consulta nada', async () => {
    const { prisma, client } = build([]);
    expect(await ask(prisma, ' - ')).toEqual(NIT_NOT_SHARED);
    expect(client.dian_configurations.findMany).not.toHaveBeenCalled();
  });

  it('explica sin nombre cuando la tienda ya no se puede leer', () => {
    expect(sameNitExplanation(null)).toContain('otra tienda de tu organización');
  });
});
