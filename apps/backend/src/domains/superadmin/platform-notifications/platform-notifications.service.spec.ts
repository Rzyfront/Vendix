import { NotFoundException } from '@nestjs/common';
import { PlatformNotificationsService } from './platform-notifications.service';
import { PLATFORM_NOTIFICATION_TYPES } from './platform-notification-catalog';

/**
 * QUI-658 — feed de plataforma del superadmin.
 *
 * - Solo tipos del catálogo; el servicio fija scope 'platform' y store_id null.
 * - Una fila por superadmin (lectura individual) + SSE y Web Push por persona.
 * - Las lecturas filtran SIEMPRE scope = 'platform' y la visibilidad por
 *   target_user_id, así una fila de tienda nunca aparece ni se puede marcar.
 */
describe('PlatformNotificationsService', () => {
  const makeDeps = () => {
    const prisma = {
      users: { findMany: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]) },
      notifications: {
        createManyAndReturn: jest.fn(async ({ data }: any) =>
          data.map((row: any, i: number) => ({
            id: 100 + i,
            ...row,
            is_read: false,
            created_at: new Date('2026-12-01T10:00:00Z'),
          })),
        ),
        update: jest.fn().mockResolvedValue({ id: 5, is_read: true }),
      },
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn().mockResolvedValue(3),
    };
    const sse = { pushToUser: jest.fn() };
    const push = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    const service = new PlatformNotificationsService(
      prisma as any,
      sse as any,
      push as any,
    );
    return { prisma, sse, push, service };
  };

  const sqlOf = (call: any[]) => {
    const q = call[0];
    return { text: String(q.sql).replace(/\s+/g, ' '), values: q.values };
  };

  it('el catálogo de plataforma contiene los tipos de PQR y las alertas fiscales (QUI-1083)', () => {
    expect(PLATFORM_NOTIFICATION_TYPES).toEqual([
      'pqr_new',
      'pqr_update',
      'certificate_expiry_fiscal',
      'resolution_range_low_fiscal',
      'onboarding_stale_fiscal',
    ]);
  });

  it('rechaza un tipo fuera del catálogo sin escribir nada', async () => {
    const { prisma, sse, push, service } = makeDeps();

    const written = await service.notifyPlatform({
      type: 'new_order' as any,
      title: 'x',
      body: 'y',
    });

    expect(written).toBe(0);
    expect(prisma.users.findMany).not.toHaveBeenCalled();
    expect(prisma.notifications.createManyAndReturn).not.toHaveBeenCalled();
    expect(sse.pushToUser).not.toHaveBeenCalled();
    expect(push.sendToUser).not.toHaveBeenCalled();
  });

  it('hace fan-out por superadmin con scope platform y store_id null', async () => {
    const { prisma, sse, push, service } = makeDeps();

    const written = await service.notifyPlatform({
      type: 'pqr_new',
      title: 'Nueva Queja: PQR-1',
      body: 'Cobro duplicado',
      data: { ticket_id: 1 },
    });

    expect(written).toBe(2);
    const where = prisma.users.findMany.mock.calls[0][0].where;
    expect(where.state).toBe('active');
    expect(where.user_roles.some.roles.name.in).toContain('super_admin');

    const rows = prisma.notifications.createManyAndReturn.mock.calls[0][0].data;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.scope).toBe('platform');
      expect(row.store_id).toBeNull();
      expect(row.type).toBe('pqr_new');
      expect(row.severity).toBe('info');
    }
    expect(rows.map((r: any) => r.data)).toEqual([
      { ticket_id: 1, target_user_id: 1 },
      { ticket_id: 1, target_user_id: 2 },
    ]);

    expect(sse.pushToUser).toHaveBeenCalledTimes(2);
    expect(sse.pushToUser).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 100, type: 'pqr_new', title: 'Nueva Queja: PQR-1' }),
    );
    expect(sse.pushToUser).toHaveBeenCalledWith(2, expect.objectContaining({ id: 101 }));
    expect(push.sendToUser).toHaveBeenCalledWith(
      2,
      'pqr_new',
      'Nueva Queja: PQR-1',
      'Cobro duplicado',
      { ticket_id: 1, notification_id: 101 },
    );
  });

  it('el emisor no puede forzar scope/store: el servicio los sobreescribe', async () => {
    const { prisma, service } = makeDeps();

    await service.notifyPlatform({
      type: 'pqr_update',
      title: 't',
      body: 'b',
      ...({ scope: 'store', store_id: 9 } as any),
    });

    const rows = prisma.notifications.createManyAndReturn.mock.calls[0][0].data;
    expect(rows.every((r: any) => r.scope === 'platform' && r.store_id === null)).toBe(true);
  });

  it('nunca lanza si la escritura falla', async () => {
    const { prisma, service } = makeDeps();
    prisma.notifications.createManyAndReturn.mockRejectedValue(new Error('db down'));

    await expect(
      service.notifyPlatform({ type: 'pqr_new', title: 't', body: 'b' }),
    ).resolves.toBe(0);
  });

  it('findAll filtra scope platform y visibilidad por usuario, con la forma del feed de tienda', async () => {
    const { prisma, service } = makeDeps();
    prisma.$queryRaw
      .mockResolvedValueOnce([{ id: 100 }])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([{ total: 1 }]);

    const result = await service.findAll(7, { page: 1, limit: 15 });

    expect(result).toEqual({
      data: [{ id: 100 }],
      unread_count: 1,
      meta: { total: 1, page: 1, limit: 15, total_pages: 1 },
    });
    for (const call of prisma.$queryRaw.mock.calls) {
      const { text, values } = sqlOf(call);
      expect(text).toContain("n.scope = 'platform'");
      expect(text).not.toContain('store_id');
      expect(text).toContain("n.data->>'target_user_id' IS NULL");
      expect(values).toContain('7');
    }
    const list = sqlOf(prisma.$queryRaw.mock.calls[0]);
    expect(list.text).toContain('ORDER BY n.created_at DESC');
  });

  it('getUnreadCount cuenta solo no leídas de plataforma visibles', async () => {
    const { prisma, service } = makeDeps();
    prisma.$queryRaw.mockResolvedValueOnce([{ total: 4 }]);

    await expect(service.getUnreadCount(7)).resolves.toEqual({ count: 4 });
    const { text } = sqlOf(prisma.$queryRaw.mock.calls[0]);
    expect(text).toContain('n.is_read = false');
    expect(text).toContain("n.scope = 'platform'");
  });

  it('markRead no encuentra filas de tienda (404) y no actualiza', async () => {
    const { prisma, service } = makeDeps();
    prisma.$queryRaw.mockResolvedValueOnce([]);

    await expect(service.markRead(55, 7)).rejects.toBeInstanceOf(NotFoundException);
    const { text, values } = sqlOf(prisma.$queryRaw.mock.calls[0]);
    expect(text).toContain("n.scope = 'platform'");
    expect(values).toContain(55);
    expect(prisma.notifications.update).not.toHaveBeenCalled();
  });

  it('markRead marca una fila de plataforma visible', async () => {
    const { prisma, service } = makeDeps();
    prisma.$queryRaw.mockResolvedValueOnce([{ id: 5 }]);

    await service.markRead(5, 7);
    expect(prisma.notifications.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { is_read: true, updated_at: expect.any(Date) },
    });
  });

  it('markAllRead solo toca filas de plataforma visibles', async () => {
    const { prisma, service } = makeDeps();

    await expect(service.markAllRead(7)).resolves.toEqual({ count: 3 });
    const { text } = sqlOf(prisma.$executeRaw.mock.calls[0]);
    expect(text).toContain("n.scope = 'platform'");
    expect(text).toContain('UPDATE notifications');
  });
});
