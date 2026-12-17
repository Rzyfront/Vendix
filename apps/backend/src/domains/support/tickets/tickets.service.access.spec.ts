import { TicketsService } from './tickets.service';
import { RequestContextService } from '../../../common/context/request-context.service';

/** QUI-1281 — consulta y cambios de tickets por las rutas genéricas. */
describe('TicketsService · consulta y cambios (QUI-1281)', () => {
  const ticket = (id: number, store_id: number, tags: string[] = []) => ({
    id, store_id, tags, organization_id: 3, ticket_number: `T${id}`, status: 'NEW',
    created_at: new Date(), attachments: [],
  });
  const tickets = [ticket(1, 7), ticket(2, 8), ticket(4, 8, ['pqr'])];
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
    ['asignar', (s, id) => s.assign(id, { assigned_to_user_id: 5 } as any, 11)],
    ['estado', (s, id) => s.updateStatus(id, { status: 'OPEN' } as any, 11)],
    ['cerrar', (s, id) => s.close(id, {} as any, 11)],
    ['reabrir', (s, id) => s.reopen(id, 11)],
  ];

  it.each(writes)('%s: una PQRS responde 404 y no cambia', async (_name, write) => {
    const { service, prisma, events } = build();
    await expect(as({}, () => write(service, 4))).rejects.toMatchObject({ status: 404 });
    expect(prisma.support_tickets.update).not.toHaveBeenCalled();
    expect(prisma.support_status_history.create).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it.each(writes)('%s: un ticket de soporte sigue funcionando', async (_name, write) => {
    const { service, prisma } = build();
    await as({}, () => write(service, 1));
    expect(prisma.support_tickets.update).toHaveBeenCalledTimes(1);
  });
});
