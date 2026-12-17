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

  it('los comentarios por ticket excluyen las PQRS en ambos lados', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { support_comments: { findMany } };
    await make(CommentsService, prisma).findByTicket(1);
    await make(SuperadminSupportService, prisma).getComments(1);
    expect(findMany).toHaveBeenCalledTimes(2);
    for (const [args] of findMany.mock.calls) {
      expect(args.where).toEqual({
        ticket_id: 1,
        ticket: { NOT: { tags: { has: 'pqr' } } },
      });
    }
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
        }),
      },
    };
    const res = await new AdminPqrController(prisma as never).findOne(1);
    expect(res.data.comments.map((c) => c.id)).toEqual([2]);
  });
});
