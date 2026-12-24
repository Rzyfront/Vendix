import { TicketsService } from '../tickets/tickets.service';
import { CommentsService } from '../comments/comments.service';
import { SuperadminSupportService } from '../../superadmin/support/support.service';
import { AdminPqrController } from './admin-pqr.controller';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ErrorCodes } from '../../../common/errors';

/**
 * QUI-1271: PQRs share tables with the support tickets. The generic ticket
 * routes do not tell the two sides apart, so they never serve PQR comments.
 */
describe('Notas internas de PQRS fuera de las rutas propias', () => {
  afterEach(() => jest.restoreAllMocks());

  const historyRow = (id: number, role: string, organization_id: number) => ({
    id,
    old_status: 'NEW',
    new_status: 'OPEN',
    change_reason: `motivo ${id}`,
    change_notes: `notas ${id}`,
    changed_by_user_id: id,
    changed_by: { id, organization_id, user_roles: [{ roles: { name: role } }] },
  });

  const make = <T>(Service: new (...args: any[]) => T, prisma: unknown): T =>
    new Service(...[prisma, prisma, {}, {}, { emit: jest.fn() }]);

  it('el detalle genérico de tickets responde 404 para una PQRS', async () => {
    const prisma = {
      support_tickets: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          tags: ['pqr'],
          attachments: [],
          comments: [{ id: 1, is_internal: true }],
        }),
      },
    };
    await expect(make(TicketsService, prisma).findOne(1)).rejects.toMatchObject({
      errorCode: ErrorCodes.SUP_TICKET_001.code,
    });
  });

  it.each<[string, (s: SuperadminSupportService) => Promise<unknown>]>([
    ['editar', (s) => s.update(1, { title: 'Otro' }, 9)],
    ['asignar', (s) => s.assign(1, { assigned_to_user_id: 9 } as never, 9)],
    ['cambiar el estado', (s) => s.updateStatus(1, { status: 'OPEN' } as never, 9)],
    ['cerrar', (s) => s.close(1, { resolution_summary: 'x' } as never, 9)],
    ['reabrir', (s) => s.reopen(1, 9)],
    ['comentar', (s) => s.addComment(1, 9, 'Hola')],
  ])('las rutas genéricas del superadmin responden 404 al %s una PQRS', async (_name, write) => {
    const findUnique = jest.fn().mockResolvedValue({ id: 1, tags: ['pqr'] });
    const update = jest.fn();
    const create = jest.fn();
    const prisma = {
      support_tickets: { findUnique, update },
      support_comments: { create },
      support_status_history: { create },
    };
    await expect(write(make(SuperadminSupportService, prisma))).rejects.toMatchObject({
      errorCode: ErrorCodes.SUP_TICKET_001.code,
    });
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    // addComment reads a narrow select: without `tags` the guard would never fire.
    const { select } = findUnique.mock.calls[0][0];
    if (select) expect(select.tags).toBe(true);
  });

  it('los comentarios por ticket excluyen las PQRS en ambos lados', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const findFirst = jest.fn().mockResolvedValue({ id: 1, tags: ['pqr'] });
    const prisma = { support_comments: { findMany }, support_tickets: { findFirst } };
    await expect(make(CommentsService, prisma).findByTicket(1)).rejects.toMatchObject({
      errorCode: ErrorCodes.SUP_TICKET_001.code,
    });
    expect(findMany).not.toHaveBeenCalled();
    await make(SuperadminSupportService, prisma).getComments(1);
    expect(findMany.mock.calls[0][0].where).toEqual({
      ticket_id: 1,
      ticket: { NOT: { tags: { has: 'pqr' } } },
    });
  });

  it('el administrador de la organización no recibe las notas de Vendix', async () => {
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
    const prisma = {
      support_tickets: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          organization_id: 6,
          store_id: 10,
          tags: ['pqr'],
          comments: [
            { id: 1, is_internal: true, author_type: 'platform_admin' },
            { id: 2, is_internal: true, author_type: 'store_admin' },
          ],
          status_history: [
            historyRow(1, 'super_admin', 1),
            historyRow(2, 'manager', 6),
          ],
        }),
      },
    };
    const res = await new AdminPqrController(prisma as never).findOne(1);
    expect(res.data.comments.map((c) => c.id)).toEqual([2]);
    const [vendix, own] = res.data.status_history;
    expect(vendix).toMatchObject({
      new_status: 'OPEN',
      change_reason: null,
      change_notes: null,
      changed_by_user_id: null,
      changed_by: null,
    });
    expect(own).toMatchObject({ change_reason: 'motivo 2', changed_by: { id: 2 } });
    expect(JSON.stringify(res.data.status_history)).not.toContain('user_roles');
  });
});
