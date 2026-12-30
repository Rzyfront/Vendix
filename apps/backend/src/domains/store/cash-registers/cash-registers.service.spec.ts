import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '../../../common/responses/response.service';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { CashRegistersController } from './cash-registers.controller';
import { CashRegistersService } from './cash-registers.service';

/**
 * QUI-1509 — como dueño, quiero ver las cajas desactivadas y volver a
 * activarlas, y que nadie desactive una caja en uso.
 */
describe('CashRegistersService — activar y desactivar', () => {
  const STORE_ID = 10;
  const REGISTER = { id: 3, name: 'Barra', code: 'C3', is_active: true };
  let prisma: any;
  let service: CashRegistersService;

  beforeEach(() => {
    prisma = {
      cash_registers: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(REGISTER),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue(REGISTER),
      },
      cash_register_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 3, name: 'Barra' }]),
      $transaction: jest.fn((run: any) => run(prisma)),
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID } as never);
    service = new CashRegistersService(prisma);
  });
  afterEach(() => jest.restoreAllMocks());

  const openSession = () =>
    prisma.cash_register_sessions.findFirst.mockResolvedValue({
      id: 9,
      opened_by_user: { first_name: 'Ana', last_name: 'Demo' },
    });

  it('el listado normal devuelve solo las activas; con include_inactive, todas', async () => {
    const controller = new CashRegistersController(service, new ResponseService());
    await controller.findAll();
    await controller.findAll('false');
    await controller.findAll('true');
    expect(
      prisma.cash_registers.findMany.mock.calls.map(([args]: any) => args.where),
    ).toEqual([{ is_active: true }, { is_active: true }, {}]);
  });

  it('activar usa la ruta y el permiso de editar, y solo cambia el estado', async () => {
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, CashRegistersController.prototype.update),
    ).toEqual(['store:cash_registers:update']);
    await service.update(3, { is_active: true });
    expect(prisma.cash_registers.updateMany).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { is_active: true },
    });
  });

  it.each([
    ['desactivar', () => service.remove(3)],
    ['editar con is_active en false', () => service.update(3, { is_active: false })],
  ])('%s se rechaza con turno abierto y dice de quién es', async (_name, run) => {
    openSession();
    await expect(run()).rejects.toMatchObject({
      errorCode: 'CASH_REGISTER_OPEN_SESSION_001',
      response: {
        message: expect.stringContaining('Ana Demo'),
        details: { session_id: 9, opened_by: 'Ana Demo' },
      },
    });
    expect(prisma.cash_registers.updateMany).not.toHaveBeenCalled();
  });

  it('desactivar mira el turno después de tomar el candado y dentro de la transacción', async () => {
    await service.remove(3);
    const [lock] = prisma.$queryRaw.mock.invocationCallOrder;
    const [read] = prisma.cash_register_sessions.findFirst.mock.invocationCallOrder;
    const [write] = prisma.cash_registers.updateMany.mock.invocationCallOrder;
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(lock).toBeLessThan(read);
    expect(read).toBeLessThan(write);
    expect(prisma.cash_registers.updateMany).toHaveBeenCalledWith({
      where: { id: 3, store_id: STORE_ID },
      data: { is_active: false },
    });
  });

  it('el código de una desactivada lo explica y dice cuál activar', async () => {
    prisma.cash_registers.findFirst.mockResolvedValue({ ...REGISTER, is_active: false });
    await expect(service.create({ name: 'Nueva', code: 'C3' })).rejects.toMatchObject({
      errorCode: 'CASH_REGISTER_CODE_INACTIVE_001',
      response: { details: { register_id: 3, register_name: 'Barra' } },
    });
    expect(prisma.cash_registers.create).not.toHaveBeenCalled();
  });

  it('el código de una activa sigue con su mensaje de siempre', async () => {
    await expect(service.create({ name: 'Nueva', code: 'C3' })).rejects.toThrow(
      'Ya existe una caja registradora con el código "C3"',
    );
  });
});
