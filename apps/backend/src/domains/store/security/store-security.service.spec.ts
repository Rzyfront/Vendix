import { AuditAction } from '../../../common/audit/audit.service';
import { VendixHttpException } from '../../../common/errors';
import { SESSION_CLOSED_FROM_SECURITY_REASON } from '../../auth/services/concurrent-sessions.service';
import { StoreSecurityService } from './store-security.service';

const STORE = 5;
const ORG = 1;
const role = (name: string, organization_id: number | null = null) => ({
  roles: { name, organization_id },
});
const actor = (id: number, name: string, extra: object = {}) => ({
  id,
  store_id: STORE,
  session_key: `key-${id}`,
  user_roles: [role(name)],
  permissions: [{ name: 'store:security:sessions:close' }],
  ...extra,
});
const session = (
  id: number,
  user_id: number,
  roleName: string,
  extra: object = {},
) => ({
  id,
  user_id,
  user_agent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120',
  ip_address: '181.1.1.1',
  last_used: new Date('2026-12-23T10:00:00Z'),
  created_at: new Date('2026-12-23T09:00:00Z'),
  session_key: `key-${user_id}`,
  users: {
    id: user_id,
    first_name: `P${user_id}`,
    last_name: null,
    username: null,
    user_roles: [role(roleName)],
  },
  ...extra,
});

function build(
  rows: unknown[] = [],
  place: string | null = null,
  orders: { id: number; order_number: string }[] = [],
  connected: unknown[] = [],
) {
  const prisma = {
    stores: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: STORE, organization_id: ORG }),
    },
    store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    users: { findMany: jest.fn().mockResolvedValue([]) },
    orders: { findMany: jest.fn().mockResolvedValue(orders) },
    refresh_tokens: {
      count: jest.fn().mockResolvedValue(rows.length),
      findMany: jest.fn().mockResolvedValue(rows),
      updateMany: jest.fn(({ where }) =>
        Promise.resolve({ count: where.id.in.length }),
      ),
    },
    store_api_keys: {
      findMany: jest.fn().mockResolvedValue(connected),
      updateMany: jest.fn().mockResolvedValue({ count: connected.length ? 1 : 0 }),
    },
    audit_logs: {
      count: jest.fn().mockResolvedValue(rows.length),
      findMany: jest.fn().mockResolvedValue(rows),
    },
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const geoIp = { describe: jest.fn().mockResolvedValue(place) };
  const service = new StoreSecurityService(
    prisma as never,
    audit as never,
    geoIp as never,
  );
  return { service, prisma, audit };
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'ok',
    (e: VendixHttpException) => e.errorCode,
  );

describe('StoreSecurityService', () => {
  describe('sesiones', () => {
    it('solo pide las abiertas en ESTA tienda, del personal y sin soporte', async () => {
      const { service, prisma } = build();
      await service.sessions(actor(1, 'owner'), {});
      const { where } = prisma.refresh_tokens.findMany.mock.calls[0][0];
      expect(where).toEqual({
        store_id: STORE,
        app_type: { in: ['STORE_ADMIN', 'STORE_DELIVERY'] },
        revoked: false,
        expires_at: { gt: expect.any(Date) },
        users: {
          organization_id: ORG,
          user_roles: { none: { roles: { name: 'super_admin' } } },
        },
      });
      expect(prisma.refresh_tokens.count).toHaveBeenCalledWith({ where });
    });

    it('nunca pide ni devuelve token, huella o llave de sesión', async () => {
      const { service, prisma } = build([session(10, 1, 'owner')]);
      const { data } = await service.sessions(actor(1, 'owner'), {});
      const { select } = prisma.refresh_tokens.findMany.mock.calls[0][0];
      expect(select).not.toHaveProperty('token');
      expect(select).not.toHaveProperty('device_fingerprint');
      expect(Object.keys(data[0]).sort()).toEqual([
        'can_close',
        'device',
        'id',
        'ip_address',
        'is_current',
        'last_activity',
        'location',
        'roles',
        'user_id',
        'user_name',
      ]);
      expect(JSON.stringify(data)).not.toContain('key-1');
    });

    it('los roles de otra tienda no se consultan', async () => {
      const { service, prisma } = build();
      await service.sessions(actor(1, 'owner'), {});
      const { select } = prisma.refresh_tokens.findMany.mock.calls[0][0];
      expect(select.users.select.user_roles.where).toEqual({
        OR: [{ store_id: null }, { store_id: STORE }],
      });
    });

    it('marca la actual y solo deja cerrar hasta su rango', async () => {
      const { service } = build([
        session(10, 2, 'admin'),
        session(11, 1, 'owner'),
        session(12, 3, 'cashier'),
      ]);
      const { data } = await service.sessions(actor(2, 'admin'), {});
      expect(data.map((s) => [s.id, s.is_current, s.can_close])).toEqual([
        [10, true, false],
        [11, false, false],
        [12, false, true],
      ]);
    });

    it('quien solo puede ver no recibe ninguna sesión para cerrar', async () => {
      const { service } = build([session(12, 3, 'cashier')]);
      const result = await service.sessions(
        actor(1, 'owner', { permissions: [{ name: 'store:security:read' }] }),
        {},
      );
      expect(result.may_close).toBe(false);
      expect(result.data[0].can_close).toBe(false);
    });

    it('muestra el lugar si la base local lo conoce; si no, solo la IP', async () => {
      const known = build(
        [session(10, 1, 'owner')],
        'Medellín, Antioquia, Colombia (aproximada)',
      );
      const a = await known.service.sessions(actor(1, 'owner'), {});
      expect(a.data[0].location).toBe('Medellín, Antioquia, Colombia');
      expect(a.location_source?.label).toContain('DB-IP');

      const unknown = build([session(10, 1, 'owner')]);
      const b = await unknown.service.sessions(actor(1, 'owner'), {});
      expect(b.data[0]).toMatchObject({
        location: null,
        ip_address: '181.1.1.1',
      });
      expect(b.location_source).toBeNull();
    });

    it('sin tienda en el token no responde nada', async () => {
      const { service, prisma } = build();
      await expect(
        codeOf(service.sessions(actor(1, 'owner', { store_id: null }), {})),
      ).resolves.toBe('STORE_CONTEXT_001');
      expect(prisma.refresh_tokens.findMany).not.toHaveBeenCalled();
    });
  });

  describe('cerrar', () => {
    it('una: la revoca con el motivo que invalida el token y deja auditoría', async () => {
      const { service, prisma, audit } = build([session(12, 3, 'cashier')]);
      await expect(
        service.closeSession(actor(1, 'owner'), 12, { ip_address: '1.1.1.1' }),
      ).resolves.toEqual({ closed: 1, skipped: 0, disconnected: 0 });
      expect(
        prisma.refresh_tokens.findMany.mock.calls[0][0].where,
      ).toMatchObject({ id: 12, store_id: STORE, revoked: false });
      expect(prisma.refresh_tokens.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: [12] },
          store_id: STORE,
          app_type: { in: ['STORE_ADMIN', 'STORE_DELIVERY'] },
          revoked: false,
        },
        data: {
          revoked: true,
          revoked_at: expect.any(Date),
          revoked_reason: SESSION_CLOSED_FROM_SECURITY_REASON,
        },
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 1,
          storeId: STORE,
          organizationId: ORG,
          action: AuditAction.SESSION_CLOSED,
          metadata: {
            kind: 'session',
            closed: 1,
            target_user_ids: [3],
            target_name: 'P3',
          },
        }),
      );
    });

    it('una de otra tienda no existe para esta', async () => {
      const { service, prisma } = build([]);
      await expect(
        codeOf(service.closeSession(actor(1, 'owner'), 99, {})),
      ).resolves.toBe('STORE_SECURITY_SESSION_NOT_FOUND_001');
      expect(prisma.refresh_tokens.updateMany).not.toHaveBeenCalled();
    });

    it('la actual no se cierra desde aquí', async () => {
      const { service } = build([session(10, 1, 'owner')]);
      await expect(
        codeOf(service.closeSession(actor(1, 'owner'), 10, {})),
      ).resolves.toBe('STORE_SECURITY_CURRENT_SESSION_001');
    });

    it.each([
      ['un administrador', actor(2, 'admin')],
      ['un rol propio con permiso', actor(4, 'auditor')],
      [
        'un rol propio llamado «owner»',
        actor(4, 'x', { user_roles: [role('owner', ORG)] }),
      ],
    ])('%s no cierra la del dueño', async (_label, who) => {
      const { service, prisma } = build([session(10, 1, 'owner')]);
      await expect(codeOf(service.closeSession(who, 10, {}))).resolves.toBe(
        'STORE_SECURITY_RANK_001',
      );
      await expect(codeOf(service.closeUserSessions(who, 1, {}))).resolves.toBe(
        'STORE_SECURITY_RANK_001',
      );
      expect(prisma.refresh_tokens.updateMany).not.toHaveBeenCalled();
    });

    it('todas las de una persona, solo de esta tienda', async () => {
      const { service, prisma } = build([
        session(12, 3, 'cashier'),
        session(13, 3, 'cashier'),
      ]);
      await expect(
        service.closeUserSessions(actor(2, 'admin'), 3, {}),
      ).resolves.toEqual({ closed: 2, skipped: 0, disconnected: 0 });
      expect(
        prisma.refresh_tokens.findMany.mock.calls[0][0].where,
      ).toMatchObject({ user_id: 3, store_id: STORE });
      // También sus conexiones de IA en esta tienda (QUI-1385).
      expect(prisma.store_api_keys.updateMany).toHaveBeenCalledTimes(1);
      expect(
        prisma.store_api_keys.updateMany.mock.calls[0][0].where,
      ).toMatchObject({
        acting_user_id: 3,
        store_id: STORE,
        prefix: { startsWith: 'vdx_mcp_' },
      });
    });

    it('todas menos la mía: conserva la actual y omite la del dueño', async () => {
      const { service, prisma } = build([
        session(10, 1, 'owner'),
        session(11, 2, 'admin'),
        session(12, 3, 'cashier'),
        session(13, 2, 'admin', { session_key: 'otro-equipo' }),
      ]);
      await expect(
        service.closeOtherSessions(actor(2, 'admin'), {}),
      ).resolves.toEqual({ closed: 2, skipped: 1, disconnected: 0, still_connected: 0 });
      expect(
        prisma.refresh_tokens.updateMany.mock.calls[0][0].where.id.in,
      ).toEqual([12, 13]);
    });

    it('si el token no dice cuál es la mía, no cierra ninguna propia', async () => {
      const { service, prisma } = build([
        session(11, 2, 'admin'),
        session(12, 3, 'cashier'),
      ]);
      await service.closeOtherSessions(
        actor(2, 'admin', { session_key: null }),
        {},
      );
      expect(
        prisma.refresh_tokens.updateMany.mock.calls[0][0].where.id.in,
      ).toEqual([12]);
    });

    describe('personas con una IA conectada y ninguna sesión abierta', () => {
      const connected = (user_id: number, roleName: string) => ({
        acting_user_id: user_id,
        acting_user: session(0, user_id, roleName).users,
      });
      const cut = (prisma: ReturnType<typeof build>['prisma']) =>
        prisma.store_api_keys.updateMany.mock.calls.map(
          ([{ where }]) => where.acting_user_id,
        );

      it('cerrar las de una persona desconecta su IA y queda en la auditoría', async () => {
        const { service, prisma, audit } = build([], null, [], [connected(3, 'cashier')]);
        await expect(
          service.closeUserSessions(actor(1, 'owner'), 3, {}),
        ).resolves.toEqual({ closed: 0, skipped: 0, disconnected: 1 });
        expect(prisma.store_api_keys.findMany.mock.calls[0][0].where).toMatchObject({
          store_id: STORE,
          acting_user_id: 3,
          revoked_at: null,
          prefix: { startsWith: 'vdx_mcp_' },
        });
        expect(prisma.store_api_keys.updateMany.mock.calls[0][0].where).toMatchObject({
          acting_user_id: 3,
          store_id: STORE,
        });
        expect(prisma.refresh_tokens.updateMany).not.toHaveBeenCalled();
        expect(audit.log).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: {
              kind: 'person',
              closed: 0,
              disconnected: 1,
              target_user_ids: [3],
              target_name: 'P3',
            },
          }),
        );
      });

      it('un administrador no desconecta la del dueño', async () => {
        const { service, prisma } = build([], null, [], [connected(1, 'owner')]);
        await expect(
          codeOf(service.closeUserSessions(actor(2, 'admin'), 1, {})),
        ).resolves.toBe('STORE_SECURITY_RANK_001');
        // No queda en silencio: dice que hay una que sigue conectada.
        await expect(
          service.closeOtherSessions(actor(2, 'admin'), {}),
        ).resolves.toEqual({ closed: 0, skipped: 0, disconnected: 0, still_connected: 1 });
        expect(cut(prisma)).toEqual([]);
      });

      it('cerrar todas alcanza a todos hasta su rango, también a quien la pide', async () => {
        const { service, prisma } = build(
          [session(12, 3, 'cashier')],
          null,
          [],
          [connected(1, 'owner'), connected(2, 'admin'), connected(3, 'cashier'), connected(4, 'cashier')],
        );
        await expect(
          service.closeOtherSessions(actor(2, 'admin'), {}),
        ).resolves.toEqual({ closed: 1, skipped: 0, disconnected: 3, still_connected: 1 });
        expect(cut(prisma)).toEqual([3, 2, 4]);
      });

      it('cerrar una sola sesión no desconecta nada', async () => {
        const { service, prisma } = build([session(12, 3, 'cashier')], null, [], [connected(3, 'cashier')]);
        await service.closeSession(actor(1, 'owner'), 12, {});
        expect(cut(prisma)).toEqual([]);
      });
    });

    it('sin otras sesiones no escribe nada', async () => {
      const { service, prisma, audit } = build([session(10, 1, 'owner')]);
      await expect(
        service.closeOtherSessions(actor(1, 'owner'), {}),
      ).resolves.toEqual({ closed: 0, skipped: 0, disconnected: 0, still_connected: 0 });
      expect(prisma.refresh_tokens.updateMany).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    });
  });

  it('intentos de acceso: tienda, personal, fallos del panel y la regla vigente', async () => {
    const { service, prisma } = build([
      {
        id: 1,
        action: AuditAction.LOGIN_FAILED,
        ip_address: '1.1.1.1',
        user_agent: null,
        created_at: new Date(),
        users: { id: 3, first_name: 'Ana', last_name: 'Ruiz', username: null },
      },
    ]);
    const result = await service.accessAttempts(actor(1, 'owner'), {});
    const { where } = prisma.audit_logs.findMany.mock.calls[0][0];
    expect(where.store_id).toBe(STORE);
    expect(where.users).toMatchObject({
      organization_id: ORG,
      user_roles: { some: { roles: { name: { not: 'customer' } } } },
    });
    expect(where.OR[1]).toEqual({
      action: 'LOGIN_FAILED',
      metadata: { path: ['surface'], equals: 'panel' },
    });
    expect(result.data[0]).toMatchObject({
      user_name: 'Ana Ruiz',
      device: 'Equipo desconocido',
    });
    expect(result.lock_rule).toEqual({ max_attempts: 5, lock_minutes: 30 });
  });

  describe('auditoría', () => {
    const row = (extra: object = {}) => ({
      id: 1,
      action: 'UPDATE',
      resource: 'products',
      resource_id: 9,
      metadata: { password: 'x' },
      ip_address: null,
      created_at: new Date(),
      users: {
        id: 3,
        first_name: 'Ana',
        last_name: null,
        username: null,
        user_roles: [],
      },
      ...extra,
    });

    it('filtra por tienda, persona, acción y días de la tienda (Bogotá)', async () => {
      const { service, prisma } = build();
      await service.auditTrail(actor(1, 'owner'), {
        user_id: 3,
        action: 'UPDATE',
        date_from: '2026-12-01',
        date_to: '2026-12-02',
        page: 2,
        limit: 10,
      });
      const args = prisma.audit_logs.findMany.mock.calls[0][0];
      expect(args).toMatchObject({ skip: 10, take: 10 });
      expect(args.where).toMatchObject({
        store_id: STORE,
        user_id: 3,
        action: 'UPDATE',
        created_at: {
          gte: new Date('2026-12-01T05:00:00.000Z'),
          lte: new Date('2026-12-03T04:59:59.999Z'),
        },
      });
    });

    it('con hora filtra desde y hasta ese minuto de la tienda', async () => {
      const { service, prisma } = build();
      await service.auditTrail(actor(1, 'owner'), {
        date_from: '2026-12-01T08:00',
        date_to: '2026-12-01T17:30',
      });
      expect(
        prisma.audit_logs.findMany.mock.calls[0][0].where.created_at,
      ).toEqual({
        gte: new Date('2026-12-01T13:00:00.000Z'),
        lte: new Date('2026-12-01T22:30:59.999Z'),
      });
    });

    it('con una sola fecha deja abierto el otro extremo', async () => {
      const { service, prisma } = build();
      await service.auditTrail(actor(1, 'owner'), { date_from: '2026-12-01' });
      expect(
        prisma.audit_logs.findMany.mock.calls[0][0].where.created_at,
      ).toEqual({ gte: new Date('2026-12-01T05:00:00.000Z') });
    });

    it('sin acción omite las consultas de pantalla y el intento de cobro', async () => {
      const { service, prisma } = build();
      await service.auditTrail(actor(1, 'owner'), {});
      expect(prisma.audit_logs.findMany.mock.calls[0][0].where.action).toEqual({
        notIn: ['VIEW', 'SEARCH', 'payment.attempt'],
      });
    });

    it('«Otra acción» trae todo lo que no tiene opción propia', async () => {
      const { service, prisma } = build();
      await service.auditTrail(actor(1, 'owner'), { action: 'CUSTOM' });
      const { notIn } =
        prisma.audit_logs.findMany.mock.calls[0][0].where.action;
      expect(notIn).toEqual(
        expect.arrayContaining(['VIEW', 'payment.attempt', 'UPDATE', 'LOGIN']),
      );
      for (const action of ['CUSTOM', 'payment.succeeded', 'CODIGO_NUEVO']) {
        expect(notIn).not.toContain(action);
      }
    });

    it('da el número de venta solo cuando el id es de una venta', async () => {
      const { service, prisma } = build(
        [
          row({
            action: 'payment.succeeded',
            resource: 'payments',
            resource_id: 900,
            metadata: { order_id: 40 },
          }),
          row({
            resource: 'orders',
            resource_id: 41,
            metadata: { method: 'FLOW' },
          }),
          // Orden de compra 40: se guarda como `orders`, pero no es la venta 40.
          row({
            resource: 'orders',
            resource_id: 40,
            metadata: { method: 'UPDATE' },
          }),
          row({ resource: 'purchase_orders', metadata: { order_id: 40 } }),
        ],
        null,
        [
          { id: 40, order_number: 'POS-2026-0040' },
          { id: 41, order_number: 'POS-2026-0041' },
        ],
      );
      const { data } = await service.auditTrail(actor(1, 'owner'), {});
      expect(prisma.orders.findMany.mock.calls[0][0].where).toEqual({
        id: { in: [40, 41] },
        store_id: STORE,
      });
      expect(data.map((r) => r.order_number)).toEqual([
        'POS-2026-0040',
        'POS-2026-0041',
        null,
        null,
      ]);
      expect(data[0]).not.toHaveProperty('resource_id');
    });

    it('no expone valores guardados ni metadatos, y nombra a soporte sin su nombre', async () => {
      const { service, prisma } = build([
        row(),
        row({ users: { ...row().users, user_roles: [{ id: 1 }] } }),
        row({
          action: 'SESSION_CLOSED',
          metadata: { closed: 1, target_name: 'Laura' },
          users: null,
        }),
        row({
          action: 'MCP_CHANGE_APPROVED',
          metadata: { connection_name: 'Claude de Ana', status: 'changed' },
        }),
      ]);
      const { data } = await service.auditTrail(actor(1, 'owner'), {});
      const { select } = prisma.audit_logs.findMany.mock.calls[0][0];
      expect(select).not.toHaveProperty('old_values');
      expect(select).not.toHaveProperty('new_values');
      expect(data[0]).not.toHaveProperty('metadata');
      expect(data.map((r) => [r.user_name, r.detail])).toEqual([
        ['Ana', null],
        ['Soporte Vendix', null],
        ['Sistema', 'Laura'],
        ['Ana', 'Claude de Ana · No se aplicó'],
      ]);
    });
  });
});
