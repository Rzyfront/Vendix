import { PqrService } from './pqr.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { matchesWhere } from '../../../testing/prisma-where-matcher';

/** QUI-1281 — persona asignada a una PQRS. */
describe('PqrService · persona asignada (QUI-1281)', () => {
  const person = (id: number, organization_id: number, stores: number[], role: string) => ({
    id, organization_id, main_store_id: null, state: 'active',
    organizations: { is_platform: organization_id === 1 },
    store_users: stores.map((store_id) => ({ store_id })),
    user_roles: [{ roles: { name: role } }],
  });
  const people = [
    person(15, 6, [10], 'manager'), person(16, 6, [10], 'manager'), person(17, 6, [12], 'manager'),
    person(18, 6, [10], 'customer'), person(70, 4, [9], 'manager'),
    person(90, 1, [], 'super_admin'), person(91, 1, [], 'employee'), person(92, 1, [], 'customer'),
    person(93, 2, [], 'super_admin'),
  ];
  const build = () => {
    const ticket = {
      id: 80, ticket_number: 'PQRS-6-00080', status: 'NEW', tags: ['pqr'],
      organization_id: 6, store_id: 10, source_channel: 'store_panel', assigned_to_user_id: null,
    };
    const prisma = {
      organizations: { findFirst: jest.fn(async () => ({ id: 1 })) },
      support_tickets: {
        findFirst: jest.fn(async () => ticket),
        update: jest.fn(async ({ data }: any) => ({ ...ticket, ...data })),
      },
      support_status_history: { create: jest.fn() },
      users: {
        findFirst: jest.fn(async ({ where }: any) => people.find((p) => matchesWhere(p, where)) ?? null),
      },
    };
    return { prisma, service: new PqrService(prisma as never, { emit: jest.fn() } as never) };
  };
  const asStore = <T>(run: () => T): T =>
    RequestContextService.run(
      { user_id: 15, organization_id: 6, store_id: 10, is_super_admin: false, is_owner: false },
      run,
    );
  const fromStore: [string, (s: PqrService, userId: number) => Promise<unknown>][] = [
    ['asignar', (s, id) => s.adminAssign(80, { assigned_to_user_id: id }, 15, 'store')],
    ['editar', (s, id) => s.adminUpdate(80, { assigned_to_user_id: id }, 15)],
  ];
  const combine = (ids: number[]) =>
    fromStore.flatMap(([name, run]) => ids.map((id) => [name, id, run] as const));

  it.each(combine([17, 18, 70, 90, 404]))('tienda, %s: la persona %s responde 404', async (_n, id, run) => {
    const { service, prisma } = build();
    await expect(asStore(() => run(service, id))).rejects.toMatchObject({ status: 404 });
    expect(prisma.support_tickets.update).not.toHaveBeenCalled();
  });

  it.each(combine([15, 16]))('tienda, %s: acepta a la persona %s', async (_n, id, run) => {
    const { service, prisma } = build();
    await asStore(() => run(service, id));
    expect(prisma.support_tickets.update.mock.calls[0][0].data.assigned_to_user_id).toBe(id);
  });

  it.each([90, 91, 93])('plataforma: acepta a la persona %s de su equipo', async (id) => {
    const { service, prisma } = build();
    await service.adminAssign(80, { assigned_to_user_id: id }, 90, 'platform');
    expect(prisma.support_tickets.update).toHaveBeenCalledTimes(1);
  });

  it.each([16, 70, 92, 404])('plataforma: la persona %s responde 404', async (id) => {
    const { service, prisma } = build();
    await expect(
      service.adminAssign(80, { assigned_to_user_id: id }, 90, 'platform'),
    ).rejects.toMatchObject({ status: 404 });
    expect(prisma.support_tickets.update).not.toHaveBeenCalled();
  });
});
