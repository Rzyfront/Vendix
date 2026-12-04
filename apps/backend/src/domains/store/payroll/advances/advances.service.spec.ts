import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { AdvancesService } from './advances.service';

describe('AdvancesService.revertDeductionsForRun (N-08)', () => {
  const build = (payments: any[], advance: any) => {
    const tx = {
      employee_advances: {
        findFirst: jest.fn().mockResolvedValue(advance),
        update: jest.fn().mockResolvedValue({}),
      },
      employee_advance_installments: {
        updateMany: jest.fn().mockResolvedValue({}),
      },
      employee_advance_payments: { delete: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      employee_advance_payments: {
        findMany: jest.fn().mockResolvedValue(payments),
      },
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    };
    return { service: new AdvancesService(prisma), prisma, tx };
  };

  it('restores the balance, reopens the installment and removes the payment', async () => {
    const { service, prisma, tx } = build(
      [{ id: 5, advance_id: 3, amount: new Prisma.Decimal(200_000) }],
      {
        id: 3,
        amount_paid: new Prisma.Decimal(200_000),
        amount_pending: new Prisma.Decimal(800_000),
      },
    );

    await service.revertDeductionsForRun(55);

    expect(prisma.employee_advance_payments.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          payment_type: 'payroll_deduction',
          payroll_item: { payroll_run_id: 55 },
        },
      }),
    );
    expect(tx.employee_advance_installments.updateMany).toHaveBeenCalledWith({
      where: { payment_id: 5 },
      data: expect.objectContaining({
        status: 'pending',
        paid_at: null,
        payment_id: null,
        payroll_item_id: null,
      }),
    });
    const update = tx.employee_advances.update.mock.calls[0][0];
    expect(Number(update.data.amount_paid)).toBe(0);
    expect(Number(update.data.amount_pending)).toBe(1_000_000);
    expect(update.data.status).toBe('approved');
    expect(update.data.completed_at).toBeNull();
    expect(tx.employee_advance_payments.delete).toHaveBeenCalledWith({
      where: { id: 5 },
    });
  });

  it('keeps the advance repaying when earlier installments remain paid', async () => {
    const { service, tx } = build(
      [{ id: 6, advance_id: 3, amount: new Prisma.Decimal(200_000) }],
      {
        id: 3,
        amount_paid: new Prisma.Decimal(400_000),
        amount_pending: new Prisma.Decimal(600_000),
      },
    );

    await service.revertDeductionsForRun(56);

    expect(tx.employee_advances.update.mock.calls[0][0].data.status).toBe(
      'repaying',
    );
  });

  it('is a no-op for a run without advance deductions', async () => {
    const { service, prisma } = build([], null);

    await service.revertDeductionsForRun(57);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

/** F1 · T1.4 (F1-R6, F1-R10) — adelantos por empleado asignado a la tienda. */
describe('AdvancesService — filtro por empleados de la tienda', () => {
  const build = () => {
    const prisma: any = {
      employee_advances: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn(),
      },
      employee_advance_installments: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      employee_advance_payments: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return { prisma, service: new AdvancesService(prisma) };
  };
  const run = <T>(app_type: string, fn: () => Promise<T>) =>
    RequestContextService.run(
      { organization_id: 1, store_id: 2, user_id: 9, app_type } as any,
      fn,
    );
  const storeFilter = {
    employee: { employee_stores: { some: { store_id: 2, status: 'active' } } },
  };

  it('la lista de la tienda filtra por empleados asignados a la tienda', async () => {
    const { service, prisma } = build();
    await run('STORE_ADMIN', () => service.findAll({} as any));
    expect(
      prisma.employee_advances.findMany.mock.calls[0][0].where,
    ).toMatchObject(storeFilter);
    expect(prisma.employee_advances.count.mock.calls[0][0].where).toMatchObject(
      storeFilter,
    );
  });

  it('el adelanto de un empleado no asignado a la tienda → no encontrado, y por id va filtrado', async () => {
    const { service, prisma } = build();
    await expect(
      run('STORE_ADMIN', () => service.findOne(77)),
    ).rejects.toBeInstanceOf(VendixHttpException);
    expect(
      prisma.employee_advances.findFirst.mock.calls[0][0].where,
    ).toMatchObject({
      id: 77,
      ...storeFilter,
    });
  });

  it('las acciones (aprobar) sobre un adelanto fuera de la tienda → no encontrado', async () => {
    const { service } = build();
    await expect(
      run('STORE_ADMIN', () => service.approve(77, {} as any)),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('la petición de organización no agrega filtro (igual que la base)', async () => {
    const { service, prisma } = build();
    await run('ORG_ADMIN', () => service.findAll({} as any));
    expect(
      prisma.employee_advances.findMany.mock.calls[0][0].where,
    ).not.toHaveProperty('employee');
  });
});
