import { TicketsService } from './tickets.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { matchesWhere } from '../../../testing/prisma-where-matcher';

/** QUI-1281 — consulta y cambios de tickets por las rutas genéricas. */
describe('TicketsService · consulta y cambios (QUI-1281)', () => {
  const ticket = (id: number, store_id: number, tags: string[] = []) => ({
    id, store_id, tags, organization_id: 3, ticket_number: `T${id}`, status: 'NEW',
    created_at: new Date(), attachments: [],
  });
  const tickets = [
    ticket(1, 7), ticket(2, 8), ticket(4, 8, ['pqr']),
    { ...ticket(5, 7), assigned_to_user_id: 90 },
  ];
  const person = (id: number, organization_id: number, stores: number[], role = 'manager', main_store_id: number | null = null) => ({
    id, organization_id, main_store_id, state: 'active',
    store_users: stores.map((store_id) => ({ store_id })),
    user_roles: [{ roles: { name: role } }],
  });
  const people = [
    person(11, 3, [7]), person(50, 3, [7]), person(51, 3, [], 'manager', 7),
    person(60, 3, [8]), person(70, 4, [9]), person(80, 3, [7], 'customer'),
    person(90, 1, [], 'super_admin'),
    person(52, 3, [8], 'owner'), person(53, 3, [], 'admin'),
    person(71, 4, [9], 'owner'), person(72, 4, [], 'admin'),
  ];
  const notes = [
    { id: 10, is_internal: false },
    { id: 11, is_internal: true },
  ];
  const as = <T>(ctx: Record<string, unknown>, run: () => T): T =>
    RequestContextService.run(
      { user_id: 11, organization_id: 3, store_id: 7, is_super_admin: false, is_owner: false, ...ctx } as any,
      run,
    );
  const build = () => {
    const find = async ({ where, include }: any) => {
      const row = tickets.find(
        (t) => t.id === where.id && (where.store_id === undefined || t.store_id === where.store_id),
      );
      const only = include?.comments?.where?.is_internal;
      return row
        ? { ...row, comments: notes.filter((c) => only === undefined || c.is_internal === only) }
        : null;
    };
    const prisma = {
      support_tickets: {
        findFirst: jest.fn(find),
        findUnique: jest.fn(find),
        update: jest.fn(async ({ data }: any) => data),
        create: jest.fn(async ({ data }: any) => ({ id: 9, ...data })),
        count: jest.fn(async () => 0),
        findMany: jest.fn(async () => []),
      },
      organizations: { findUnique: jest.fn(async () => ({ id: 3, slug: 'demo' })) },
      users: {
        findFirst: jest.fn(async ({ where }: any) =>
          people.find(
            (p) => matchesWhere(p, where),
          ) ?? null),
      },
      support_status_history: { create: jest.fn() },
    };
    const events = { emit: jest.fn() };
    const service = new TicketsService(
      prisma as any, {} as any, { signUrl: jest.fn() } as any, {} as any, events as any,
    );
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    return { service, prisma, events };
  };

  it('detalle: trae el ticket de la tienda con sus comentarios visibles', async () => {
    const result = await as({}, () => build().service.findOne(1));
    expect(result.data.comments.map((c: any) => c.id)).toEqual([10]);
  });

  it('detalle: un ticket no disponible responde 404', async () => {
    await expect(as({}, () => build().service.findOne(2))).rejects.toMatchObject({ status: 404 });
  });

  it('detalle: la organización ve sus tiendas y el superadmin también las notas internas', async () => {
    const org = await as({ store_id: undefined }, () => build().service.findOne(2));
    expect(org.data.comments).toHaveLength(1);
    const admin = await as({ is_super_admin: true }, () => build().service.findOne(2));
    expect(admin.data.comments).toHaveLength(2);
  });

  const writes: [string, (s: TicketsService, id: number) => Promise<unknown>][] = [
    ['editar', (s, id) => s.update(id, { title: 'Nuevo' } as any, 11)],
    ['asignar', (s, id) => s.assign(id, { assigned_to_user_id: 50 } as any, 11)],
    ['estado', (s, id) => s.updateStatus(id, { status: 'OPEN' } as any, 11)],
    ['cerrar', (s, id) => s.close(id, {} as any, 11)],
    ['reabrir', (s, id) => s.reopen(id, 11)],
  ];

  const unavailable = writes.flatMap(([name, write]) => [2, 4, 404].map((id) => [name, id, write] as const));

  it.each(unavailable)('%s: el ticket %s responde 404 y no cambia', async (_name, id, write) => {
    const { service, prisma, events } = build();
    await expect(as({}, () => write(service, id))).rejects.toMatchObject({ status: 404 });
    expect(prisma.support_tickets.update).not.toHaveBeenCalled();
    expect(prisma.support_status_history.create).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it.each(writes)('%s: un ticket de soporte sigue funcionando', async (_name, write) => {
    const { service, prisma } = build();
    await as({}, () => write(service, 1));
    expect(prisma.support_tickets.update).toHaveBeenCalledTimes(1);
  });

  it.each(writes)('%s: la sesión de organización trabaja con sus tiendas', async (_name, write) => {
    const { service, prisma } = build();
    await as({ store_id: undefined }, () => write(service, 2));
    expect(prisma.support_tickets.update).toHaveBeenCalledTimes(1);
  });

  describe('persona asignada', () => {
    const assigns: [string, (s: TicketsService, userId: number | null, id?: number) => Promise<unknown>][] = [
      ['asignar', (s, userId, id = 1) => s.assign(id, { assigned_to_user_id: userId } as any, 11)],
      ['editar', (s, userId, id = 1) => s.update(id, { assigned_to_user_id: userId } as any, 11)],
    ];
    const combine = (ids: number[]) =>
      assigns.flatMap(([name, run]) => ids.map((id) => [name, id, run] as const));

    it.each(combine([60, 70, 71, 72, 80, 90, 404]))('%s: la persona %s responde 404 y no cambia', async (_n, userId, run) => {
      const { service, prisma, events } = build();
      await expect(as({}, () => run(service, userId))).rejects.toMatchObject({ status: 404 });
      expect(prisma.support_tickets.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it.each(combine([11, 50, 51, 52, 53]))('%s: acepta a la persona %s del equipo', async (_n, userId, run) => {
      const { service, prisma } = build();
      await as({}, () => run(service, userId));
      expect(prisma.support_tickets.update.mock.calls[0][0].data.assigned_to_user_id).toBe(userId);
    });

    it.each(assigns)('%s: la organización elige entre sus tiendas', async (_n, run) => {
      const { service, prisma } = build();
      await as({ store_id: undefined }, () => run(service, 60));
      expect(prisma.support_tickets.update).toHaveBeenCalledTimes(1);
      await expect(as({ store_id: undefined }, () => run(service, 70))).rejects.toMatchObject({ status: 404 });
    });

    it('editar conserva a quien ya estaba asignado y permite quitarlo', async () => {
      const { service, prisma } = build();
      await as({}, () => service.update(5, { title: 'Nuevo', assigned_to_user_id: 90 } as any, 11));
      await as({}, () => service.update(5, { assigned_to_user_id: null } as any, 11));
      expect(prisma.support_tickets.update).toHaveBeenCalledTimes(2);
    });
  });

  it('crear y editar no guardan la etiqueta pqr', async () => {
    const { service, prisma } = build();
    await as({}, () => service.create(3, 7, 11, { title: 'T', description: 'D', tags: ['pqr', 'caja'] } as any));
    expect(prisma.support_tickets.create.mock.calls[0][0].data.tags).toEqual(['caja']);
    await as({}, () => service.update(1, { tags: ['pqr', 'caja'] } as any, 11));
    expect(prisma.support_tickets.update.mock.calls[0][0].data.tags).toEqual(['caja']);
  });

  it('lista: el total de comentarios usa el mismo filtro que el detalle', async () => {
    const { service, prisma } = build();
    const countOf = (call: number) =>
      (prisma.support_tickets.findMany.mock.calls as any)[call][0].include._count.select.comments;
    await as({}, () => service.findAll(3, 7, {} as any));
    expect(countOf(0)).toEqual({ where: { is_internal: false } });
    await as({ is_super_admin: true }, () => service.findAll(3, 7, {} as any));
    expect(countOf(1)).toEqual({ where: {} });
  });
});
