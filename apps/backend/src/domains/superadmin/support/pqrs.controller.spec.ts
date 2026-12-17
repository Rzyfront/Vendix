import { SuperadminPqrsController } from './pqrs.controller';
import { buildSuperAdminPqrWhere } from '../../support/pqr/pqr.service';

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

  it('findAll uses buildSuperAdminPqrWhere() (platform + store_panel only) and includes store info', async () => {
    mockPrisma.support_tickets.count.mockResolvedValue(1);
    mockPrisma.support_tickets.findMany.mockResolvedValue([
      {
        id: 15,
        ticket_number: 'PQRS-2-00001',
        store: { id: 2, name: 'Tienda Demo', slug: 'tienda-demo' },
      },
    ]);

    const res = await controller.findAll({ page: 1, limit: 20 });

    expect(mockPrisma.support_tickets.count).toHaveBeenCalledWith({
      where: { AND: [buildSuperAdminPqrWhere()] },
    });
    expect(mockPrisma.support_tickets.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [buildSuperAdminPqrWhere()] },
        include: expect.objectContaining({
          store: { select: { id: true, name: true, slug: true } },
          organization: { select: { id: true, name: true, slug: true } },
        }),
      }),
    );
    expect(res.data[0].store?.name).toBe('Tienda Demo');
  });

  it('findAll with search preserves visibility OR inside AND so customer storefront PQRs cannot leak', async () => {
    mockPrisma.support_tickets.count.mockResolvedValue(0);
    mockPrisma.support_tickets.findMany.mockResolvedValue([]);

    await controller.findAll({ search: 'factura', page: 1, limit: 20 });

    const where = mockPrisma.support_tickets.findMany.mock.calls[0][0].where;
    expect(where.OR).toBeUndefined();
    expect(where.AND).toEqual([
      buildSuperAdminPqrWhere(),
      {
        OR: [
          { title: { contains: 'factura', mode: 'insensitive' } },
          { description: { contains: 'factura', mode: 'insensitive' } },
          { ticket_number: { contains: 'factura', mode: 'insensitive' } },
        ],
      },
    ]);
  });

  it('getStats counts using buildSuperAdminPqrWhere()', async () => {
    mockPrisma.support_tickets.count.mockResolvedValue(3);
    mockPrisma.support_tickets.groupBy.mockResolvedValue([]);
    mockPrisma.support_tickets.aggregate.mockResolvedValue({
      _avg: { resolution_time_minutes: null },
    });

    const res = await controller.getStats();

    expect(mockPrisma.support_tickets.count).toHaveBeenNthCalledWith(1, {
      where: buildSuperAdminPqrWhere(),
    });
    expect(mockPrisma.support_tickets.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: buildSuperAdminPqrWhere(),
      }),
    );
    expect(res.data.total).toBe(3);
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
