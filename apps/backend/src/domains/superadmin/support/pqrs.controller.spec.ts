import { SuperadminPqrsController } from './pqrs.controller';
import {
  buildSuperAdminPqrReadWhere,
  buildSuperAdminPqrWriteWhere,
} from '../../support/pqr/pqr.service';

describe('SuperadminPqrsController — QUI-1271', () => {
  const mockPrisma = {
    support_tickets: {
      count: jest.fn(),
      findMany: jest.fn(),
      groupBy: jest.fn(),
      aggregate: jest.fn(),
    },
  };

  const mockPqrService = {
    superAdminFindOne: jest.fn(),
    adminAddComment: jest.fn(),
    adminUpdateComment: jest.fn(),
    adminUpdateStatus: jest.fn(),
    adminAssign: jest.fn(),
    editContent: jest.fn(),
  };

  let controller: SuperadminPqrsController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new SuperadminPqrsController(
      mockPrisma as any,
      mockPqrService as any,
    );
  });

  it('findAll uses buildSuperAdminPqrReadWhere() (every PQR) and includes store, origin and can_reply', async () => {
    mockPrisma.support_tickets.count.mockResolvedValue(1);
    mockPrisma.support_tickets.findMany.mockResolvedValue([
      {
        id: 15,
        ticket_number: 'PQRS-2-00001',
        store_id: 2,
        source_channel: 'store_panel',
        store: { id: 2, name: 'Tienda Demo', slug: 'tienda-demo' },
      },
      { id: 16, store_id: 2, source_channel: 'storefront' },
      { id: 17, store_id: 2, source_channel: 'public_form' },
    ]);

    const res = await controller.findAll({ page: 1, limit: 20 });

    expect(mockPrisma.support_tickets.count).toHaveBeenCalledWith({
      where: { AND: [buildSuperAdminPqrReadWhere()] },
    });
    expect(mockPrisma.support_tickets.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [buildSuperAdminPqrReadWhere()] },
        include: expect.objectContaining({
          store: { select: { id: true, name: true, slug: true } },
          organization: { select: { id: true, name: true, slug: true } },
        }),
      }),
    );
    expect(res.data[0].store?.name).toBe('Tienda Demo');
    expect(
      res.data.map((row) => [row.id, row.sender_origin, row.can_reply]),
    ).toEqual([
      [15, 'store', true],
      [16, 'customer', false],
      [17, 'unknown', false],
    ]);
  });

  it('findAll with search keeps the PQR filter inside AND and also matches the store name', async () => {
    mockPrisma.support_tickets.count.mockResolvedValue(0);
    mockPrisma.support_tickets.findMany.mockResolvedValue([]);

    await controller.findAll({ search: 'factura', page: 1, limit: 20 });

    const where = mockPrisma.support_tickets.findMany.mock.calls[0][0].where;
    expect(where.OR).toBeUndefined();
    expect(where.AND).toEqual([
      buildSuperAdminPqrReadWhere(),
      {
        OR: [
          { title: { contains: 'factura', mode: 'insensitive' } },
          { description: { contains: 'factura', mode: 'insensitive' } },
          { ticket_number: { contains: 'factura', mode: 'insensitive' } },
          { store: { is: { name: { contains: 'factura', mode: 'insensitive' } } } },
        ],
      },
    ]);
  });

  it('getStats counts using buildSuperAdminPqrReadWhere()', async () => {
    mockPrisma.support_tickets.count.mockResolvedValue(3);
    mockPrisma.support_tickets.groupBy.mockResolvedValue([]);
    mockPrisma.support_tickets.aggregate.mockResolvedValue({
      _avg: { resolution_time_minutes: null },
    });

    const res = await controller.getStats();

    expect(mockPrisma.support_tickets.count).toHaveBeenNthCalledWith(1, {
      where: buildSuperAdminPqrReadWhere(),
    });
    expect(mockPrisma.support_tickets.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: buildSuperAdminPqrReadWhere(),
      }),
    );
    expect(res.data.total).toBe(3);
    // Sidebar badge: only open PQRs addressed to Vendix without a public answer.
    expect(res.data.unanswered_count).toBe(3);
    expect(mockPrisma.support_tickets.count).toHaveBeenLastCalledWith({
      where: {
        ...buildSuperAdminPqrWriteWhere(),
        status: { notIn: ['RESOLVED', 'CLOSED'] },
        comments: {
          none: {
            author_type: { in: ['platform_admin', 'admin'] },
            is_internal: false,
          },
        },
      },
    });
  });

  it('findOne delegates to pqrService.superAdminFindOne', async () => {
    mockPqrService.superAdminFindOne.mockResolvedValue({
      success: true,
      data: { id: 15 },
    });

    const res = await controller.findOne(15);

    expect(mockPqrService.superAdminFindOne).toHaveBeenCalledWith(15);
    expect(res.data.id).toBe(15);
  });
});
