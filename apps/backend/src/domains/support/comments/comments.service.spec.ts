import { CommentsService } from './comments.service';
import { RequestContextService } from '../../../common/context/request-context.service';

/** QUI-1281 — Doble en memoria de tickets y comentarios. */
describe('CommentsService (QUI-1281)', () => {
  const tickets = [
    { id: 1, organization_id: 3, store_id: 7, tags: [] as string[] },
    { id: 2, organization_id: 3, store_id: 8, tags: [] as string[] },
    { id: 3, organization_id: 4, store_id: 9, tags: [] as string[] },
    { id: 4, organization_id: 3, store_id: 7, tags: ['pqr'] },
  ];
  const comments = tickets.flatMap((t) => [
    { id: t.id * 10, ticket_id: t.id, is_internal: false, author_id: 11 },
    { id: t.id * 10 + 1, ticket_id: t.id, is_internal: true, author_id: 12 },
  ]);

  const as = <T>(ctx: Record<string, unknown>, run: () => T): T =>
    RequestContextService.run(
      { user_id: 11, organization_id: 3, store_id: 7, is_super_admin: false, is_owner: false, ...ctx } as any,
      run,
    );

  const findTicket = async ({ where }: any) =>
    tickets.find(
      (t) =>
        t.id === where.id &&
        t.organization_id === RequestContextService.getContext()?.organization_id &&
        (where.store_id === undefined || t.store_id === where.store_id),
    ) ?? null;

  const build = () => {
    const prisma = {
      support_tickets: {
        findFirst: jest.fn(findTicket),
        findUnique: jest.fn(findTicket),
      },
      support_comments: {
        findMany: jest.fn(async ({ where }: any) =>
          comments.filter(
            (c) =>
              c.ticket_id === where.ticket_id &&
              (where.is_internal === undefined || c.is_internal === where.is_internal),
          ),
        ),
        findUnique: jest.fn(
          async ({ where }: any) => comments.find((c) => c.id === where.id) ?? null,
        ),
        create: jest.fn(async ({ data }: any) => ({ id: 99, ...data })),
        delete: jest.fn(),
      },
      users: {
        findUnique: jest.fn().mockResolvedValue({ id: 11, email: 'a@x.co', first_name: 'A', last_name: 'B' }),
      },
      organizations: { findUnique: jest.fn().mockResolvedValue({ id: 3, slug: 'demo' }) },
    };
    const events = { emit: jest.fn() };
    const service = new CommentsService(prisma as any, {} as any, {} as any, events as any);
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    return { service, prisma, events };
  };
  const notFound = { status: 404 };

  it('devuelve los comentarios visibles del ticket de la tienda', async () => {
    const { service } = build();
    const result = await as({}, () => service.findByTicket(1));
    expect(result.data.map((c: any) => c.id)).toEqual([10]);
  });

  it.each([2, 3, 4, 404])('ticket %s no disponible en esta sesión: 404', async (id) => {
    const { service, prisma } = build();
    await expect(as({}, () => service.findByTicket(id))).rejects.toMatchObject(notFound);
    expect(prisma.support_comments.findMany).not.toHaveBeenCalled();
  });

  it('una sesión de organización ve los tickets de sus tiendas', async () => {
    const { service } = build();
    const result = await as({ store_id: undefined }, () => service.findByTicket(2));
    expect(result.data.map((c: any) => c.id)).toEqual([20]);
  });

  it('el superadmin ve también las notas internas', async () => {
    const { service } = build();
    const result = await as({ is_super_admin: true }, () => service.findByTicket(1));
    expect(result.data.map((c: any) => c.id)).toEqual([10, 11]);
  });

  it('crear: agrega el comentario a un ticket de soporte', async () => {
    const { service, prisma } = build();
    await as({}, () => service.create(1, 11, { ticket_id: 1, content: 'Hola' }));
    expect(prisma.support_comments.create).toHaveBeenCalledTimes(1);
  });

  it.each([2, 3, 4, 404])('crear: el ticket %s responde 404 y no escribe ni avisa', async (id) => {
    const { service, prisma, events } = build();
    await expect(
      as({}, () => service.create(id, 11, { ticket_id: id, content: 'Hola' })),
    ).rejects.toMatchObject(notFound);
    expect(prisma.support_comments.create).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('borrar: el autor borra su comentario de un ticket de soporte', async () => {
    const { service, prisma } = build();
    await as({}, () => service.delete(10, 11));
    expect(prisma.support_comments.delete).toHaveBeenCalledWith({ where: { id: 10 } });
  });

  it.each([
    [{}, false],
    [{ is_super_admin: true }, true],
  ])('crear: nota interna con sesión %o → %s', async (ctx, expected) => {
    const { service, prisma, events } = build();
    await as(ctx, () => service.create(1, 11, { ticket_id: 1, content: 'Hola', is_internal: true }));
    expect(prisma.support_comments.create.mock.calls[0][0].data.is_internal).toBe(expected);
    expect(events.emit).toHaveBeenCalledWith(
      'ticket.comment_added', expect.objectContaining({ is_internal: expected }),
    );
  });

  it.each([20, 30, 40])('borrar: el comentario %s responde 404', async (id) => {
    const { service, prisma } = build();
    await expect(as({}, () => service.delete(id, 11))).rejects.toMatchObject(notFound);
    expect(prisma.support_comments.delete).not.toHaveBeenCalled();
  });
});
