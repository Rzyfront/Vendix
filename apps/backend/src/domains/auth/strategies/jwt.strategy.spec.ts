import { UnauthorizedException } from '@nestjs/common';
import { loadStoreIndustries } from '@common/access/session-store-industries';
import { JwtStrategy } from './jwt.strategy';
import {
  SESSION_CLOSED_BY_OWNER_REASON,
  SESSION_CLOSED_FROM_SECURITY_REASON,
} from '../services/concurrent-sessions.service';

/** QUI-1228 · Cerrar una sesión desde Seguridad la invalida de verdad. */
describe('JwtStrategy · sesión cerrada desde Seguridad', () => {
  const build = (row: unknown) => {
    const prisma = {
      users: {
        findUnique: jest.fn().mockResolvedValue({
          id: 7,
          email: 'a@b.co',
          organization_id: 1,
          state: 'active',
        }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      stores: {
        findUnique: jest.fn().mockResolvedValue({ id: 5, name: 'T', industries: ['restaurant'] }),
      },
      refresh_tokens: {
        findUnique: jest.fn().mockResolvedValue(row),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const strategy = new JwtStrategy(
      { get: () => 'x'.repeat(40) } as never,
      prisma as never,
    );
    return { strategy, prisma };
  };
  const payload = (app_type: string, sid: string | undefined = 'sid-1') =>
    ({ sub: 7, email: 'a@b.co', organization_id: 1, store_id: 5, app_type, sid }) as never;
  const closed = (revoked_reason: string) => ({
    id: 1,
    revoked: true,
    revoked_reason,
    last_used: new Date(),
  });

  it.each([
    'STORE_ADMIN',
    'STORE_DELIVERY',
    'ORG_ADMIN',
    'VENDIX_ADMIN',
    'API_PARTNER_ADMIN',
  ])(
    'rechaza de inmediato el token vigente de %s',
    async (app) => {
      const { strategy } = build(closed(SESSION_CLOSED_FROM_SECURITY_REASON));
      await expect(strategy.validate(payload(app))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    },
  );

  it.each(['STORE_DELIVERY', 'ORG_ADMIN'])(
    '%s conserva su comportamiento con los demás cierres y no se escribe nada',
    async (app) => {
      const { strategy, prisma } = build(closed(SESSION_CLOSED_BY_OWNER_REASON));
      await expect(strategy.validate(payload(app))).resolves.toMatchObject({
        id: 7,
      });
      expect(prisma.refresh_tokens.updateMany).not.toHaveBeenCalled();
    },
  );

  it('la tienda en línea no consulta sesiones', async () => {
    const { strategy, prisma } = build(null);
    await strategy.validate(payload('STORE_ECOMMERCE'));
    expect(prisma.refresh_tokens.findUnique).not.toHaveBeenCalled();
  });

  it('la industria de la tienda sirve a los guards sin otra consulta y no viaja en la sesión', async () => {
    const { strategy, prisma } = build(null);
    const user = await strategy.validate(payload('STORE_ADMIN'));
    expect(user.stores).not.toHaveProperty('industries');
    await expect(loadStoreIndustries(prisma as never, user, 5)).resolves.toEqual({
      industries: ['restaurant'],
    });
    expect(prisma.stores.findUnique).toHaveBeenCalledTimes(1);
    // Otra tienda, u otro usuario sin lectura previa: se consulta la base.
    await loadStoreIndustries(prisma as never, user, 6);
    await loadStoreIndustries(prisma as never, { ...user }, 5);
    expect(prisma.stores.findUnique).toHaveBeenCalledTimes(3);
  });
});
