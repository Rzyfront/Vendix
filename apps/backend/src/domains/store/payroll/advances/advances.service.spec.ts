import { Prisma } from '@prisma/client';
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
