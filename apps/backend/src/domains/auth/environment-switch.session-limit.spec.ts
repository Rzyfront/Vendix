import { EnvironmentSwitchService } from './environment-switch.service';
import { ErrorCodes, VendixHttpException } from '../../common/errors';

/**
 * QUI-1093 — el owner que está en la app de organización y cambia a una
 * tienda con el cupo de sesiones lleno recibe el aviso para cerrar una; al
 * elegirla entra, y su dispositivo conserva la misma sesión (llave `sid`).
 */
describe('EnvironmentSwitchService — tope de sesiones del plan (QUI-1093)', () => {
  const ORG = 1;

  function setup(assertCanOpen: jest.Mock) {
    const prisma: any = {
      users: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 7,
            organization_id: ORG,
            main_store_id: 1,
            user_roles: [{ roles: { name: 'owner' } }],
          })
          // Usuario completo: null corta el flujo tras emitir la sesión.
          .mockResolvedValueOnce(null),
        update: jest.fn(),
      },
      stores: {
        findUnique: jest.fn().mockResolvedValue({ organization_id: ORG }),
        findFirst: jest.fn().mockResolvedValue({
          id: 3,
          is_active: true,
          slug: 'impulsa',
          organization_id: ORG,
          store_settings: null,
          store_users: [{ id: 1 }],
        }),
      },
      store_users: { findFirst: jest.fn(), create: jest.fn() },
      user_settings: { upsert: jest.fn() },
      user_roles: { findMany: jest.fn().mockResolvedValue([]) },
      organizations: { findUnique: jest.fn() },
      refresh_tokens: {
        findUnique: jest.fn().mockResolvedValue({
          user_id: 7,
          revoked: false,
          expires_at: new Date(Date.now() + 60_000),
        }),
      },
    };
    const sign = jest.fn(() => 'token');
    // Transacción del candado por tienda: el mock la entrega al callback.
    const tx = { refresh_tokens: { tag: 'tx' } };
    const withStoreLock = jest.fn(
      async (_storeId: number, fn: (db: unknown) => Promise<unknown>) =>
        fn(tx),
    );
    const service = new EnvironmentSwitchService(
      prisma,
      { sign } as any,
      { get: jest.fn() } as any,
      { log: jest.fn() } as any,
      { generatePanelUI: jest.fn() } as any,
      { signUrl: jest.fn() } as any,
      {
        assertCanOpen,
        withStoreLock,
        newSessionKey: jest.fn(() => 'sid-nueva'),
      } as any,
    );
    const createSession = jest
      .spyOn(service as any, 'createUserSession')
      .mockResolvedValue(undefined);
    return { service, prisma, sign, createSession, withStoreLock, tx };
  }

  it('con el cupo lleno devuelve el aviso al owner y no emite sesión', async () => {
    const assertCanOpen = jest
      .fn()
      .mockRejectedValue(
        new VendixHttpException(ErrorCodes.AUTH_SESSION_LIMIT_OWNER_001),
      );
    const { service, prisma, createSession } = setup(assertCanOpen);

    await expect(
      service.switchEnvironment(7, 'STORE_ADMIN', 'impulsa'),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.AUTH_SESSION_LIMIT_OWNER_001.code,
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
  });

  it('el owner elige la sesión a cerrar y entra conservando la sesión de su dispositivo', async () => {
    const assertCanOpen = jest.fn().mockResolvedValue({ closed: [55] });
    const { service, sign, createSession, withStoreLock, tx } =
      setup(assertCanOpen);

    await expect(
      service.switchEnvironment(7, 'STORE_ADMIN', 'impulsa', undefined, {
        close_session_ids: [55],
        current_session_key: 'sid-propia',
      }),
    ).rejects.toThrow('Usuario no encontrado');

    expect(assertCanOpen).toHaveBeenCalledWith({
      actor: { userId: 7, organizationId: ORG, roleNames: ['owner'] },
      storeId: 3,
      closeSessionIds: [55],
      currentSessionKey: 'sid-propia',
      db: tx,
    });
    // Conteo y escritura de la sesión bajo el candado de la tienda 3.
    expect(withStoreLock).toHaveBeenCalledWith(3, expect.any(Function));
    expect(sign).toHaveBeenCalledWith(
      expect.objectContaining({
        store_id: 3,
        app_type: 'STORE_ADMIN',
        sid: 'sid-propia',
      }),
      expect.anything(),
    );
    expect(createSession).toHaveBeenCalledWith(
      7,
      'token',
      undefined,
      {
        store_id: 3,
        app_type: 'STORE_ADMIN',
        session_key: 'sid-propia',
        reuse: true,
      },
      tx,
    );
  });

  it('volver a la organización no consulta el tope', async () => {
    const assertCanOpen = jest.fn();
    const { service, prisma, withStoreLock, createSession } =
      setup(assertCanOpen);
    prisma.organizations.findUnique.mockResolvedValue({
      account_type: 'MULTI_STORE',
    });

    await expect(
      service.switchEnvironment(7, 'ORG_ADMIN'),
    ).rejects.toThrow('Usuario no encontrado');
    expect(assertCanOpen).not.toHaveBeenCalled();
    expect(withStoreLock).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledWith(
      7,
      'token',
      undefined,
      expect.objectContaining({ app_type: 'ORG_ADMIN' }),
      prisma,
    );
  });
});
