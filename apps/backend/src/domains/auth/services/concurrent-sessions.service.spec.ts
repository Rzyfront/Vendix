import {
  ConcurrentSessionsService,
  SESSION_CLOSED_BY_OWNER_REASON,
  SESSION_CLOSED_FROM_SECURITY_REASON,
  isClosedFromSecurity,
  SESSION_LIMIT_REASON,
  SESSION_LOGIN_FAILED_REASON,
  checkStoreAdminSession,
  describeDevice,
} from './concurrent-sessions.service';
import { VendixHttpException } from '../../../common/errors';

/**
 * QUI-1093 — tope de usuarios conectados a la vez por plan.
 *
 * Historia: como dueño de Vendix, quiero fijar en cada plan cuántos usuarios
 * de una tienda pueden estar conectados a la vez, para que planes como Vendix
 * Impulsa solo permitan un usuario conectado.
 */
describe('ConcurrentSessionsService (QUI-1093)', () => {
  const STORE_ID = 10;
  const ORG_ID = 7;

  const session = (id: number, overrides: Record<string, unknown> = {}) => ({
    id,
    user_id: 100 + id,
    user_agent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
    ip_address: '10.0.0.1',
    last_used: new Date('2026-12-02T10:00:00Z'),
    users: { first_name: 'Ana', last_name: 'Caja', email: 'ana@tienda.co' },
    ...overrides,
  });

  function build(options: {
    limit: number | null;
    state?: string;
    active?: ReturnType<typeof session>[];
  }) {
    const plan = { code: 'trial-default', is_default: true, max_concurrent_sessions: options.limit };
    // `any`: el mock se referencia a sí mismo en `$transaction`.
    const prisma: any = {
      stores: {
        findUnique: jest.fn().mockResolvedValue({ organization_id: ORG_ID }),
      },
      // Impulsa con tope 1: una prueba NO debe heredarlo (release #1519 P0-1).
      subscription_plans: {
        findMany: jest.fn().mockResolvedValue([
          { code: 'vendix-impulsa', is_default: false, max_concurrent_sessions: 1, billing_cycle: 'monthly' },
        ]),
      },
      store_subscriptions: {
        findUnique: jest.fn().mockResolvedValue({
          state: options.state ?? 'active',
          plan: options.state === 'trial' ? plan : { max_concurrent_sessions: null },
          paid_plan: options.state === 'trial' ? null : plan,
        }),
      },
      refresh_tokens: {
        findMany: jest.fn().mockResolvedValue(options.active ?? []),
        findUnique: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      // Transacción con candado: el mock entrega el mismo cliente al callback.
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn(prisma),
      ),
    };
    const service = new ConcurrentSessionsService(prisma as never);
    return { service, prisma };
  }

  const owner = { userId: 1, organizationId: ORG_ID, roleNames: ['owner'] };
  const cashier = { userId: 2, organizationId: ORG_ID, roleNames: ['cashier'] };

  async function codeOf(promise: Promise<unknown>): Promise<{
    code: string;
    status: number;
    body: any;
  }> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(VendixHttpException);
      const e = error as VendixHttpException;
      return { code: e.errorCode, status: e.getStatus(), body: e.getResponse() };
    }
    throw new Error('expected a VendixHttpException');
  }

  describe('plan sin valor (vacío = ilimitado)', () => {
    it('deja entrar sin contar sesiones', async () => {
      const { service, prisma } = build({ limit: null, active: [session(1)] });
      await expect(
        service.assertCanOpen({ actor: cashier, storeId: STORE_ID }),
      ).resolves.toEqual({ closed: [] });
      expect(prisma.refresh_tokens.findMany).not.toHaveBeenCalled();
    });
  });

  it('QUI-1531: el plan de regalo amplía el tope mientras dura', async () => {
    const { service, prisma } = build({ limit: 1, active: [session(1)] });
    const plan = { base_price: 60_000, billing_cycle: 'monthly', max_concurrent_sessions: 1 };
    prisma.store_subscriptions.findUnique.mockResolvedValue({
      state: 'active',
      plan,
      paid_plan: plan,
      reward_plan: { ...plan, base_price: 100_000, max_concurrent_sessions: null },
      reward_plan_until: new Date(Date.now() + 86_400_000),
    });
    await expect(
      service.assertCanOpen({ actor: cashier, storeId: STORE_ID }),
    ).resolves.toEqual({ closed: [] });
  });

  describe('plan con tope 1', () => {
    it('entra el primer usuario cuando no hay sesiones activas', async () => {
      const { service } = build({ limit: 1, active: [] });
      await expect(
        service.assertCanOpen({ actor: cashier, storeId: STORE_ID }),
      ).resolves.toEqual({ closed: [] });
    });

    it('cuenta solo sesiones STORE_ADMIN de la tienda, activas, no vencidas, de la org y sin super_admin', async () => {
      const { service, prisma } = build({ limit: 1, active: [] });
      await service.assertCanOpen({ actor: cashier, storeId: STORE_ID });
      const where = prisma.refresh_tokens.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        store_id: STORE_ID,
        app_type: 'STORE_ADMIN',
        revoked: false,
        users: {
          organization_id: ORG_ID,
          user_roles: { none: { roles: { name: { in: ['super_admin'] } } } },
        },
      });
      expect(where.expires_at.gt).toBeInstanceOf(Date);
      expect(where.last_used.gte).toBeInstanceOf(Date);
    });

    it('bloquea al segundo usuario (no owner) con el mensaje del límite y sin poder cerrar sesiones', async () => {
      const { service, prisma } = build({ limit: 1, active: [session(5)] });
      const result = await codeOf(
        service.assertCanOpen({
          actor: cashier,
          storeId: STORE_ID,
          closeSessionIds: [5],
        }),
      );
      expect(result.code).toBe('AUTH_SESSION_LIMIT_001');
      expect(result.status).toBe(403);
      expect(result.body.message).toContain(
        'Ya hay 1 sesión activa en esta tienda y el límite de tu plan es 1',
      );
      expect(result.body.details).toEqual({ limit: 1, active_count: 1 });
      expect(prisma.refresh_tokens.updateMany).not.toHaveBeenCalled();
    });

    it('al owner le devuelve la lista de sesiones activas (usuario, equipo, última actividad)', async () => {
      const { service } = build({ limit: 1, active: [session(5)] });
      const result = await codeOf(
        service.assertCanOpen({ actor: owner, storeId: STORE_ID }),
      );
      expect(result.code).toBe('AUTH_SESSION_LIMIT_OWNER_001');
      expect(result.status).toBe(409);
      expect(result.body.message).toBe(
        'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
      );
      expect(result.body.details).toMatchObject({
        limit: 1,
        active_count: 1,
        sessions_to_close: 1,
        sessions: [
          {
            id: 5,
            user_name: 'Ana Caja',
            device: 'Chrome · Windows',
            last_activity: new Date('2026-12-02T10:00:00Z'),
          },
        ],
      });
    });

    it('el owner cierra la sesión elegida y entra; la sesión queda revocada por el owner', async () => {
      const { service, prisma } = build({ limit: 1, active: [session(5)] });
      await expect(
        service.assertCanOpen({
          actor: owner,
          storeId: STORE_ID,
          closeSessionIds: [5],
        }),
      ).resolves.toEqual({ closed: [5] });
      expect(prisma.refresh_tokens.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [5] }, revoked: false },
        data: expect.objectContaining({
          revoked: true,
          revoked_reason: SESSION_CLOSED_BY_OWNER_REASON,
        }),
      });
    });

    it('ignora ids que no son sesiones activas de la tienda', async () => {
      const { service, prisma } = build({ limit: 1, active: [session(5)] });
      const result = await codeOf(
        service.assertCanOpen({
          actor: owner,
          storeId: STORE_ID,
          closeSessionIds: [999],
        }),
      );
      expect(result.code).toBe('AUTH_SESSION_LIMIT_OWNER_001');
      expect(prisma.refresh_tokens.updateMany).not.toHaveBeenCalled();
    });

    it('el mismo usuario en dos equipos ocupa dos cupos', async () => {
      const { service } = build({
        limit: 2,
        active: [session(5, { user_id: 2 }), session(6, { user_id: 2 })],
      });
      const result = await codeOf(
        service.assertCanOpen({ actor: cashier, storeId: STORE_ID }),
      );
      expect(result.code).toBe('AUTH_SESSION_LIMIT_001');
      expect(result.body.details.active_count).toBe(2);
    });

    it('la sesión del propio dispositivo (switch) no compite consigo misma', async () => {
      const { service, prisma } = build({ limit: 1, active: [] });
      prisma.refresh_tokens.findUnique.mockResolvedValue({ id: 5, user_id: 1 });
      await service.assertCanOpen({
        actor: owner,
        storeId: STORE_ID,
        currentSessionKey: 'sid-own',
      });
      expect(prisma.refresh_tokens.findMany.mock.calls[0][0].where.id).toEqual({
        notIn: [5],
      });
    });

    it('usa el plan de prueba cuando la suscripción está en trial', async () => {
      const { service } = build({ limit: 1, state: 'trial', active: [session(5)] });
      const result = await codeOf(
        service.assertCanOpen({ actor: cashier, storeId: STORE_ID }),
      );
      expect(result.code).toBe('AUTH_SESSION_LIMIT_001');
    });
  });

  it('una tienda en prueba conserva su propio tope de sesiones (sin tope) y no hereda el de Impulsa (release #1519 P0-1)', async () => {
    const { service, prisma } = build({ limit: null, state: 'trial', active: [session(5), session(6)] });
    // Sin tope propio: entra aunque haya dos sesiones activas.
    await service.assertCanOpen({ actor: cashier, storeId: STORE_ID });
    expect(prisma.subscription_plans.findMany).not.toHaveBeenCalled();
  });

  describe('Súper Admin y soporte no cuentan ni se bloquean', () => {
    it('super_admin entra con el cupo lleno', async () => {
      const { service, prisma } = build({ limit: 1, active: [session(5)] });
      await expect(
        service.assertCanOpen({
          actor: { userId: 9, organizationId: ORG_ID, roleNames: ['super_admin'] },
          storeId: STORE_ID,
        }),
      ).resolves.toEqual({ closed: [] });
      expect(prisma.refresh_tokens.findMany).not.toHaveBeenCalled();
    });

    it('un usuario de otra organización (soporte Vendix) entra con el cupo lleno', async () => {
      const { service } = build({ limit: 1, active: [session(5)] });
      await expect(
        service.assertCanOpen({
          actor: { userId: 9, organizationId: 1, roleNames: ['admin'] },
          storeId: STORE_ID,
        }),
      ).resolves.toEqual({ closed: [] });
    });
  });

  describe('refresh', () => {
    /** Sesiones activas ordenadas por antigüedad (`created_at`). */
    const seats = (...ids: number[]) =>
      ids.map((id, index) => ({
        id,
        created_at: new Date(Date.UTC(2026, 11, 2, 8, index)),
      }));

    /** Simula N sesiones refrescando con el tope dado; devuelve las que quedan. */
    async function refreshAll(limit: number, ids: number[]) {
      let alive = seats(...ids);
      const { service, prisma } = build({ limit });
      prisma.refresh_tokens.findMany.mockImplementation(async () => alive);
      prisma.refresh_tokens.updateMany.mockImplementation(async ({ where }) => {
        alive = alive.filter((row) => row.id !== where.id);
        return { count: 1 };
      });
      const rejected: number[] = [];
      // Refrescan en orden inverso: las más nuevas primero.
      for (const id of [...ids].reverse()) {
        try {
          await service.assertCanKeep({
            actor: cashier,
            storeId: STORE_ID,
            sessionId: id,
          });
        } catch (error) {
          expect((error as VendixHttpException).errorCode).toBe(
            'AUTH_SESSION_LIMIT_001',
          );
          rejected.push(id);
        }
      }
      return { alive: alive.map((row) => row.id), rejected, prisma };
    }

    it('renueva mientras la sesión esté dentro del tope', async () => {
      const { service, prisma } = build({ limit: 1 });
      prisma.refresh_tokens.findMany.mockResolvedValue(seats(5));
      await expect(
        service.assertCanKeep({ actor: cashier, storeId: STORE_ID, sessionId: 5 }),
      ).resolves.toBeUndefined();
      expect(prisma.refresh_tokens.findMany.mock.calls[0][0].orderBy).toEqual([
        { created_at: 'asc' },
        { id: 'asc' },
      ]);
      expect(prisma.refresh_tokens.updateMany).not.toHaveBeenCalled();
    });

    it('cuenta y revoca bajo el candado de la tienda', async () => {
      const { service, prisma } = build({ limit: 1 });
      prisma.refresh_tokens.findMany.mockResolvedValue(seats(5));
      await service.assertCanKeep({
        actor: cashier,
        storeId: STORE_ID,
        sessionId: 5,
      });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `store_admin_sessions:${STORE_ID}`,
      );
    });

    it('dos sesiones con tope 1: queda exactamente una, la más antigua', async () => {
      const { alive, rejected } = await refreshAll(1, [1, 2]);
      expect(alive).toEqual([1]);
      expect(rejected).toEqual([2]);
    });

    it('tres sesiones con tope 1: queda exactamente una, la más antigua', async () => {
      const { alive, rejected } = await refreshAll(1, [1, 2, 3]);
      expect(alive).toEqual([1]);
      expect(rejected).toEqual([3, 2]);
    });

    it('la sesión rechazada se revoca con el motivo session_limit (sin asiento fantasma)', async () => {
      const { service, prisma } = build({ limit: 1 });
      prisma.refresh_tokens.findMany.mockResolvedValue(seats(1, 2));
      const result = await codeOf(
        service.assertCanKeep({ actor: cashier, storeId: STORE_ID, sessionId: 2 }),
      );
      expect(result.code).toBe('AUTH_SESSION_LIMIT_001');
      expect(prisma.refresh_tokens.updateMany).toHaveBeenCalledWith({
        where: { id: 2, revoked: false },
        data: expect.objectContaining({
          revoked: true,
          revoked_reason: SESSION_LIMIT_REASON,
        }),
      });
    });

    it('a igual antigüedad conserva la de menor id', async () => {
      const { service, prisma } = build({ limit: 1 });
      const same = new Date('2026-12-02T08:00:00Z');
      prisma.refresh_tokens.findMany.mockResolvedValue([
        { id: 9, created_at: same },
        { id: 4, created_at: same },
      ]);
      await expect(
        service.assertCanKeep({ actor: cashier, storeId: STORE_ID, sessionId: 4 }),
      ).resolves.toBeUndefined();
      const result = await codeOf(
        service.assertCanKeep({ actor: cashier, storeId: STORE_ID, sessionId: 9 }),
      );
      expect(result.code).toBe('AUTH_SESSION_LIMIT_001');
    });

    it('no renueva la sesión que vuelve de inactividad cuando otra ocupó el cupo', async () => {
      const { service, prisma } = build({ limit: 1 });
      // La sesión 5 ya no cuenta (inactiva): sólo aparece la 6.
      prisma.refresh_tokens.findMany.mockResolvedValue(seats(6));
      const result = await codeOf(
        service.assertCanKeep({ actor: owner, storeId: STORE_ID, sessionId: 5 }),
      );
      expect(result.code).toBe('AUTH_SESSION_LIMIT_001');
      expect(prisma.refresh_tokens.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 5, revoked: false } }),
      );
    });

    it('la sesión que se conserva queda marcada (actividad, tienda y app) antes de soltar el candado', async () => {
      const { service, prisma } = build({ limit: 1 });
      // Sesión anterior al deploy o que vuelve de inactividad: aún no cuenta
      // y hay cupo libre, así que se queda con él.
      prisma.refresh_tokens.findMany.mockResolvedValue([]);
      let inLock = false;
      const stampedInLock: boolean[] = [];
      prisma.$transaction.mockImplementation(
        async (fn: (tx: unknown) => Promise<unknown>) => {
          inLock = true;
          try {
            return await fn(prisma);
          } finally {
            inLock = false;
          }
        },
      );
      prisma.refresh_tokens.update.mockImplementation(async () => {
        stampedInLock.push(inLock);
        return {};
      });

      await expect(
        service.assertCanKeep({ actor: cashier, storeId: STORE_ID, sessionId: 5 }),
      ).resolves.toBeUndefined();

      expect(prisma.refresh_tokens.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: {
          last_used: expect.any(Date),
          store_id: STORE_ID,
          app_type: 'STORE_ADMIN',
        },
      });
      expect(stampedInLock).toEqual([true]);
    });

    it('la sesión rechazada no se marca como activa', async () => {
      const { service, prisma } = build({ limit: 1 });
      prisma.refresh_tokens.findMany.mockResolvedValue(seats(1, 2));
      await codeOf(
        service.assertCanKeep({ actor: cashier, storeId: STORE_ID, sessionId: 2 }),
      );
      expect(prisma.refresh_tokens.update).not.toHaveBeenCalled();
    });

    it('plan sin valor: renueva sin tomar el candado', async () => {
      const { service, prisma } = build({ limit: null });
      await expect(
        service.assertCanKeep({ actor: cashier, storeId: STORE_ID, sessionId: 5 }),
      ).resolves.toBeUndefined();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('releaseFailedLogin (login que falla tras guardar la sesión)', () => {
    it('revoca la fila por su llave para que no retenga el cupo', async () => {
      const { service, prisma } = build({ limit: 1 });
      await service.releaseFailedLogin('sid-1');
      expect(prisma.refresh_tokens.updateMany).toHaveBeenCalledWith({
        where: { session_key: 'sid-1', revoked: false },
        data: {
          revoked: true,
          revoked_at: expect.any(Date),
          revoked_reason: SESSION_LOGIN_FAILED_REASON,
        },
      });
    });
  });

  describe('endReason (refresh de una sesión revocada)', () => {
    it('distingue cerrada por el owner, caída por el tope y otros motivos', async () => {
      const { service, prisma } = build({ limit: 1 });
      prisma.refresh_tokens.findUnique
        .mockResolvedValueOnce({
          revoked: true,
          revoked_reason: SESSION_CLOSED_BY_OWNER_REASON,
        })
        .mockResolvedValueOnce({
          revoked: true,
          revoked_reason: SESSION_LIMIT_REASON,
        })
        .mockResolvedValueOnce({ revoked: true, revoked_reason: 'logout' })
        .mockResolvedValueOnce({
          revoked: true,
          revoked_reason: SESSION_CLOSED_FROM_SECURITY_REASON,
        });
      await expect(service.endReason('a')).resolves.toBe(
        SESSION_CLOSED_BY_OWNER_REASON,
      );
      await expect(service.endReason('b')).resolves.toBe(SESSION_LIMIT_REASON);
      await expect(service.endReason('c')).resolves.toBeNull();
      await expect(service.endReason('d')).resolves.toBe(
        SESSION_CLOSED_FROM_SECURITY_REASON,
      );
      await expect(service.endReason(null)).resolves.toBeNull();
    });
  });

  describe('withStoreLock (login y cambio de tienda)', () => {
    it('toma pg_advisory_xact_lock de la tienda dentro de la transacción antes de ejecutar', async () => {
      const { service, prisma } = build({ limit: 1 });
      const order: string[] = [];
      prisma.$executeRawUnsafe.mockImplementation(async () => {
        order.push('lock');
        return 1;
      });
      const result = await service.withStoreLock(STORE_ID, async (tx) => {
        order.push('work');
        expect(tx).toBe(prisma);
        return 'ok';
      });
      expect(result).toBe('ok');
      expect(order).toEqual(['lock', 'work']);
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `store_admin_sessions:${STORE_ID}`,
      );
    });

    it('assertCanOpen cuenta y revoca con el cliente de la transacción', async () => {
      const { service, prisma } = build({ limit: 1 });
      const tx = {
        refresh_tokens: {
          findMany: jest.fn().mockResolvedValue([session(1)]),
          findUnique: jest.fn().mockResolvedValue(null),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      await expect(
        service.assertCanOpen({
          actor: owner,
          storeId: STORE_ID,
          closeSessionIds: [1],
          db: tx as never,
        }),
      ).resolves.toEqual({ closed: [1] });
      expect(tx.refresh_tokens.findMany).toHaveBeenCalled();
      expect(tx.refresh_tokens.updateMany).toHaveBeenCalled();
      expect(prisma.refresh_tokens.findMany).not.toHaveBeenCalled();
    });
  });

  describe('checkStoreAdminSession (cada petición)', () => {
    const now = new Date('2026-12-02T12:00:00Z');
    const prismaWith = (row: unknown) => ({
      refresh_tokens: {
        findUnique: jest.fn().mockResolvedValue(row),
        updateMany: jest.fn().mockReturnValue(Promise.resolve({ count: 1 })),
      },
    });

    it('la sesión cerrada por el owner cae en su próxima petición', async () => {
      const prisma = prismaWith({
        id: 5,
        revoked: true,
        revoked_reason: SESSION_CLOSED_BY_OWNER_REASON,
        last_used: now,
      });
      await expect(
        checkStoreAdminSession(prisma as never, 'sid', 90, now),
      ).resolves.toBe('closed');
    });

    it('la sesión cerrada desde Seguridad cae en su próxima petición', async () => {
      const prisma = prismaWith({
        id: 5,
        revoked: true,
        revoked_reason: SESSION_CLOSED_FROM_SECURITY_REASON,
        last_used: now,
      });
      await expect(
        checkStoreAdminSession(prisma as never, 'sid', 90, now),
      ).resolves.toBe('closed');
    });

    it.each([
      [{ revoked: true, revoked_reason: SESSION_CLOSED_FROM_SECURITY_REASON }, true],
      [{ revoked: true, revoked_reason: 'logout' }, false],
      [{ revoked: true, revoked_reason: SESSION_CLOSED_BY_OWNER_REASON }, false],
      [{ revoked: false, revoked_reason: null }, false],
      [null, false],
    ])('reparto y organización: %j → cerrada=%s', async (row, closed) => {
      await expect(
        isClosedFromSecurity(prismaWith(row) as never, 'sid'),
      ).resolves.toBe(closed);
    });

    it('la sesión que perdió su cupo por el tope cae en su próxima petición', async () => {
      const prisma = prismaWith({
        id: 5,
        revoked: true,
        revoked_reason: SESSION_LIMIT_REASON,
        last_used: now,
      });
      await expect(
        checkStoreAdminSession(prisma as never, 'sid', 90, now),
      ).resolves.toBe('closed');
    });

    it('la sesión inactiva deja de valer hasta renovarse', async () => {
      const prisma = prismaWith({
        id: 5,
        revoked: false,
        revoked_reason: null,
        last_used: new Date('2026-12-02T10:00:00Z'),
      });
      await expect(
        checkStoreAdminSession(prisma as never, 'sid', 90, now),
      ).resolves.toBe('idle');
    });

    it('una sesión activa pasa y actualiza su última actividad', async () => {
      const prisma = prismaWith({
        id: 5,
        revoked: false,
        revoked_reason: null,
        last_used: new Date('2026-12-02T11:50:00Z'),
      });
      await expect(
        checkStoreAdminSession(prisma as never, 'sid', 90, now),
      ).resolves.toBe('ok');
      expect(prisma.refresh_tokens.updateMany).toHaveBeenCalledWith({
        where: {
          id: 5,
          OR: [
            { last_used: null },
            { last_used: { lt: new Date('2026-12-02T11:59:00Z') } },
          ],
        },
        data: { last_used: now },
      });
    });

    it('sin fila (logout o cambio de contraseña) conserva el comportamiento previo', async () => {
      const prisma = prismaWith(null);
      await expect(
        checkStoreAdminSession(prisma as never, 'sid', 90, now),
      ).resolves.toBe('ok');
    });
  });

  it('describe el equipo a partir del user agent', () => {
    expect(describeDevice(null)).toBe('Equipo desconocido');
    expect(
      describeDevice(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
      ),
    ).toBe('Safari · macOS');
  });
});
