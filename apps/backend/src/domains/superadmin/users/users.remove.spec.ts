import { UsersService } from './users.service';

/**
 * Regla (QUI-1150 · punto 8): borrar un usuario que tiene acceso a una planta
 * de producción no choca con la FK RESTRICT de `manufacturing_plant_users`:
 * el acceso a la planta se quita junto con el usuario, en la misma transacción.
 */
describe('Superadmin UsersService.remove — plant access', () => {
  const tx = {
    manufacturing_plant_users: { deleteMany: jest.fn() },
    users: { delete: jest.fn() },
  };
  const prisma = {
    users: { findUnique: jest.fn(), delete: jest.fn(), update: jest.fn() },
    orders: { count: jest.fn() },
    audit_logs: { count: jest.fn() },
    attendance_records: { count: jest.fn() },
    attendance_marks: { count: jest.fn() },
    attendance_exclusions: { count: jest.fn() },
    attendance_consents: { count: jest.fn() },
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  let service: UsersService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.users.findUnique.mockResolvedValue({ id: 7, user_roles: [] });
    prisma.orders.count.mockResolvedValue(0);
    prisma.audit_logs.count.mockResolvedValue(0);
    prisma.attendance_records.count.mockResolvedValue(0);
    prisma.attendance_marks.count.mockResolvedValue(0);
    prisma.attendance_exclusions.count.mockResolvedValue(0);
    prisma.attendance_consents.count.mockResolvedValue(0);
    service = new UsersService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { clearAccount: jest.fn() } as never,
      { logAuth: jest.fn() } as never,
      { afterPasswordSet: jest.fn() } as never,
    );
  });

  it('removes the user plant access and the user in one transaction', async () => {
    await expect(service.remove(7)).resolves.toEqual({
      message: 'User deleted successfully',
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.manufacturing_plant_users.deleteMany).toHaveBeenCalledWith({
      where: { user_id: 7 },
    });
    expect(tx.users.delete).toHaveBeenCalledWith({ where: { id: 7 } });
    const accessOrder = tx.manufacturing_plant_users.deleteMany.mock.invocationCallOrder[0];
    const userOrder = tx.users.delete.mock.invocationCallOrder[0];
    expect(accessOrder).toBeLessThan(userOrder);
  });

  it('still deactivates (and deletes nothing) a user with orders or audit history', async () => {
    prisma.audit_logs.count.mockResolvedValue(3);
    prisma.users.update.mockResolvedValue({ id: 7 });
    jest
      .spyOn(service, 'deactivateUser')
      .mockResolvedValue({ message: 'deactivated' } as never);

    await service.remove(7);

    expect(service.deactivateUser).toHaveBeenCalledWith(7);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.manufacturing_plant_users.deleteMany).not.toHaveBeenCalled();
  });

  // QUI-1375: «el historial nunca se borra».
  it.each([
    'attendance_records',
    'attendance_marks',
    'attendance_exclusions',
    'attendance_consents',
  ] as const)('deactivates a user with rows in %s', async (table) => {
    prisma[table].count.mockResolvedValue(1);
    jest
      .spyOn(service, 'deactivateUser')
      .mockResolvedValue({ message: 'deactivated' } as never);

    await service.remove(7);

    expect(service.deactivateUser).toHaveBeenCalledWith(7);
    expect(tx.users.delete).not.toHaveBeenCalled();
  });
});
