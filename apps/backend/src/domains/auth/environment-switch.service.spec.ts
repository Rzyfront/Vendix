import { ForbiddenException } from '@nestjs/common';
import { EnvironmentSwitchService } from './environment-switch.service';

/**
 * S14 (A6): las cuentas `API_PARTNER` quedan fuera de las apps de Vendix salvo
 * la del aliado; las demás cuentas no entran a la app del aliado. La regla de
 * `SINGLE_STORE` → `ORG_ADMIN` y el cambio de `MULTI_STORE_ORG` no cambian.
 */
describe('EnvironmentSwitchService — cuentas aliado (S14)', () => {
  const BLOCKED_MESSAGE =
    'Este comercio se administra desde el panel de aliado';
  const PARTNER_ONLY_MESSAGE =
    'Esta app es solo para aliados de Vendix Factura API';

  function setup(accountType: string) {
    const prisma: any = {
      users: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 7,
            organization_id: 1,
            main_store_id: 1,
            user_roles: [{ roles: { name: 'owner' } }],
          })
          // 2ª lectura null: corta el flujo justo después del upsert.
          .mockResolvedValueOnce(null),
        update: jest.fn(),
      },
      stores: {
        findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          is_active: true,
          slug: 'tienda',
          organization_id: 1,
          store_settings: null,
          store_users: [{ id: 1 }],
        }),
      },
      store_users: { findFirst: jest.fn(), create: jest.fn() },
      user_settings: { upsert: jest.fn() },
      user_roles: { findMany: jest.fn().mockResolvedValue([]) },
      organizations: {
        findUnique: jest.fn().mockResolvedValue({ account_type: accountType }),
      },
    };
    const service = new EnvironmentSwitchService(
      prisma,
      { sign: jest.fn(() => 'token') } as any,
      { get: jest.fn() } as any,
      { log: jest.fn() } as any,
      { generatePanelUI: jest.fn() } as any,
      { signUrl: jest.fn() } as any,
      {
        assertCanOpen: jest.fn().mockResolvedValue({ closed: [] }),
        assertCanKeep: jest.fn().mockResolvedValue(undefined),
        newSessionKey: jest.fn(() => 'sid-test'),
        endReason: jest.fn().mockResolvedValue(null),
        withStoreLock: jest.fn((_id: number, fn: (tx: unknown) => unknown) =>
          fn(prisma),
        ),
      } as any,
    );
    jest
      .spyOn(service as any, 'createUserSession')
      .mockResolvedValue(undefined);
    return { service, prisma };
  }

  const sw = (
    service: EnvironmentSwitchService,
    target: string,
    slug?: string,
  ) => service.switchEnvironment(7, target as any, slug);

  it.each(['STORE_ADMIN', 'ORG_ADMIN', 'STORE_DELIVERY'])(
    'aliado → %s: 403 «Este comercio se administra desde el panel de aliado»',
    async (target) => {
      const { service, prisma } = setup('API_PARTNER');

      const error = await sw(service, target, 'tienda').catch((e) => e);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error.message).toBe(BLOCKED_MESSAGE);
      expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
    },
  );

  it('aliado → API_PARTNER_ADMIN: permitido, sin tienda activa', async () => {
    const { service, prisma } = setup('API_PARTNER');

    await expect(sw(service, 'API_PARTNER_ADMIN')).rejects.toThrow(
      'Usuario no encontrado',
    );

    expect(prisma.user_settings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { app_type: 'API_PARTNER_ADMIN' },
      }),
    );
    expect(prisma.stores.findFirst).not.toHaveBeenCalled();
  });

  it.each(['STORE_ADMIN', 'ORG_ADMIN'])(
    'MULTI_STORE_ORG → %s sigue permitido como hoy',
    async (target) => {
      const { service, prisma } = setup('MULTI_STORE_ORG');

      await expect(sw(service, target, 'tienda')).rejects.toThrow(
        'Usuario no encontrado',
      );
      expect(prisma.user_settings.upsert).toHaveBeenCalled();
    },
  );

  it('MULTI_STORE_ORG → API_PARTNER_ADMIN: 403', async () => {
    const { service, prisma } = setup('MULTI_STORE_ORG');

    await expect(sw(service, 'API_PARTNER_ADMIN')).rejects.toMatchObject({
      message: PARTNER_ONLY_MESSAGE,
    });
    expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
  });

  it('SINGLE_STORE → ORG_ADMIN sigue bloqueado como hoy', async () => {
    const { service, prisma } = setup('SINGLE_STORE');

    await expect(sw(service, 'ORG_ADMIN')).rejects.toThrow(
      'Tu cuenta está configurada como tienda única. Para acceder al entorno de organización, actualiza tu tipo de cuenta desde la configuración.',
    );
    expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
  });
});
