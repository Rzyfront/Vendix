import { CreditInstallmentOverdueJob } from './credit-installment-overdue.job';

const NOW = new Date('2026-12-08T07:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const installment = (id: number) => ({
  id,
  installment_number: id,
  due_date: new Date('2026-12-07T00:00:00Z'),
  remaining_balance: '1500.50',
  orders: { id: 40 + id, store_id: 3, order_number: `ORD-${40 + id}`, customer_id: 9 },
});

describe('CreditInstallmentOverdueJob', () => {
  const make = (rows: any[], claimed: Set<number> = new Set()) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    const createMany = jest.fn(async ({ data }: any) => {
      const id = data[0].installment_id;
      if (claimed.has(id)) return { count: 0 };
      claimed.add(id);
      return { count: 1 };
    });
    const prisma: any = {
      withoutScope: () => ({
        order_installments: { findMany },
        credit_installment_reminder_logs: { createMany },
      }),
    };
    const emitter: any = { emit: jest.fn() };
    return { job: new CreditInstallmentOverdueJob(prisma, emitter), findMany, createMany, emitter };
  };

  it('emits installment.overdue with the agreed payload and claims the installment', async () => {
    const { job, emitter, createMany, findMany } = make([installment(1)]);
    expect(await job.run(NOW)).toBe(1);
    expect(emitter.emit).toHaveBeenCalledWith('installment.overdue', {
      store_id: 3,
      credit_id: 41,
      credit_number: 'ORD-41',
      installment_id: 1,
      installment_number: 1,
      customer_id: 9,
      amount: 1500.5,
      due_date: new Date('2026-12-07T00:00:00Z'),
      order_id: 41,
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [{ store_id: 3, installment_id: 1, rule_key: 'overdue', channel: 'bell' }],
      skipDuplicates: true,
    });
    const where = findMany.mock.calls[0][0].where;
    expect(where.due_date.lt.getTime()).toBe(Date.UTC(2026, 11, 8));
    expect(where.due_date.gte.getTime()).toBe(Date.UTC(2026, 11, 8) - 7 * DAY);
    expect(where.state).toEqual({ in: ['pending', 'partial'] });
    expect(where.orders).toEqual({ payment_form: '2', state: { not: 'cancelled' } });
  });

  it('emits once per installment across runs', async () => {
    const claimed = new Set<number>();
    const first = make([installment(1)], claimed);
    const second = make([installment(1)], claimed);
    await first.job.run(NOW);
    await second.job.run(NOW);
    expect(first.emitter.emit).toHaveBeenCalledTimes(1);
    expect(second.emitter.emit).not.toHaveBeenCalled();
  });

  it('keeps going when one installment fails', async () => {
    const { job, emitter, createMany } = make([installment(1), installment(2)]);
    createMany.mockRejectedValueOnce(new Error('db'));
    expect(await job.run(NOW)).toBe(1);
    expect(emitter.emit).toHaveBeenCalledTimes(1);
  });
});
