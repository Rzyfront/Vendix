import { Logger } from '@nestjs/common';
import { CreditInstallmentOverdueJob, INSTALLMENT_OVERDUE_STAFF_FAILED } from './credit-installment-overdue.job';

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
  const make = (
    rows: any[],
    claimed: Set<string> = new Set(),
    enabled: Record<string, boolean> = { installment_overdue: true },
    stores: number[] | null = null,
  ) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    const createMany = jest.fn(async ({ data }: any) => {
      const key = `${data[0].installment_id}:${data[0].channel}`;
      if (claimed.has(key)) return { count: 0 };
      claimed.add(key);
      return { count: 1 };
    });
    const deleteMany = jest.fn(async ({ where }: any) => {
      for (const channel of where.channel.in) claimed.delete(`${where.installment_id}:${channel}`);
      return { count: where.channel.in.length };
    });
    const prisma: any = {
      withoutScope: () => ({
        order_installments: { findMany },
        credit_installment_reminder_logs: { createMany, deleteMany },
      }),
    };
    const emitter: any = { emitAsync: jest.fn().mockResolvedValue([]) };
    const resolveFlow = jest.fn(async (_store: number, key: string) => ({
      enabled: enabled[key] ?? false,
      in_app: true,
      hub_email: false,
    }));
    const storesWithFlowsOn = jest.fn().mockResolvedValue(stores);
    const job = new CreditInstallmentOverdueJob(prisma, emitter, { resolveFlow, storesWithFlowsOn } as any);
    return { job, findMany, createMany, deleteMany, emitter, resolveFlow, storesWithFlowsOn, claimed };
  };

  it('reads only the installments of stores that turned a flow on, and nothing when none did', async () => {
    const some = make([installment(1)], new Set(), { installment_overdue: true }, [3, 8]);
    expect(await some.job.run(NOW)).toBe(1);
    expect(some.storesWithFlowsOn).toHaveBeenCalledWith(['installment_overdue', 'credit_installment_overdue_customer']);
    expect(some.findMany.mock.calls[0][0].where.orders.store_id).toEqual({ in: [3, 8] });

    const none = make([installment(1)], new Set(), { installment_overdue: true }, []);
    expect(await none.job.run(NOW)).toBe(0);
    expect(none.findMany).not.toHaveBeenCalled();

    // Unknown (rows unreadable): no filter, the per-store gate decides as before.
    const unknown = make([installment(1)], new Set(), { installment_overdue: true }, null);
    expect(await unknown.job.run(NOW)).toBe(1);
    expect(unknown.findMany.mock.calls[0][0].where.orders).not.toHaveProperty('store_id');
  });

  it('emits installment.overdue with the agreed payload and claims the installment', async () => {
    const { job, emitter, createMany, findMany } = make([installment(1)]);
    expect(await job.run(NOW)).toBe(1);
    expect(emitter.emitAsync).toHaveBeenCalledWith('installment.overdue', {
      store_id: 3,
      credit_id: 41,
      credit_number: 'ORD-41',
      installment_id: 1,
      installment_number: 1,
      customer_id: 9,
      amount: 1500.5,
      due_date: new Date('2026-12-07T00:00:00Z'),
      order_id: 41,
      audiences: { staff: true, customer: false },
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
    const claimed = new Set<string>();
    const first = make([installment(1)], claimed);
    const second = make([installment(1)], claimed);
    await first.job.run(NOW);
    await second.job.run(NOW);
    expect(first.emitter.emitAsync).toHaveBeenCalledTimes(1);
    expect(second.emitter.emitAsync).not.toHaveBeenCalled();
  });

  it('keeps going when one installment fails', async () => {
    const { job, emitter, createMany } = make([installment(1), installment(2)]);
    createMany.mockRejectedValueOnce(new Error('db'));
    expect(await job.run(NOW)).toBe(1);
    expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
  });

  // Both flows off: no claim, so turning one on within the week still
  // announces it, and no marker row is written for nothing.
  it('with the staff and the customer flows off, neither claims nor emits', async () => {
    const { job, emitter, createMany, resolveFlow } = make([installment(1), installment(2)], new Set(), {});
    expect(await job.run(NOW)).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();
    // Read once per store and run.
    expect(resolveFlow.mock.calls.map((c) => c[1]).sort()).toEqual([
      'credit_installment_overdue_customer',
      'installment_overdue',
    ]);
  });

  it('only the customer flow on is enough to announce it', async () => {
    const { job, emitter } = make([installment(1)], new Set(), { credit_installment_overdue_customer: true });
    expect(await job.run(NOW)).toBe(1);
    expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
  });

  it('el aviso al cliente encendido después del aviso al personal todavía sale: cada audiencia tiene su claim', async () => {
    const claimed = new Set<string>();
    const staffOnly = make([installment(1)], claimed, { installment_overdue: true });
    expect(await staffOnly.job.run(NOW)).toBe(1);
    const both = make([installment(1)], claimed, {
      installment_overdue: true,
      credit_installment_overdue_customer: true,
    });
    expect(await both.job.run(NOW)).toBe(1);
    expect(both.emitter.emitAsync).toHaveBeenCalledWith(
      'installment.overdue',
      expect.objectContaining({ installment_id: 1, audiences: { staff: false, customer: true } }),
    );
    expect(both.createMany.mock.calls.map((c: any[]) => c[0].data[0].channel)).toEqual(['bell', 'customer']);
  });

  it('si el aviso falla, devuelve los claims y la siguiente corrida lo reintenta', async () => {
    const claimed = new Set<string>();
    const failing = make([installment(1)], claimed, { installment_overdue: true });
    failing.emitter.emitAsync.mockRejectedValueOnce(new Error('hub down'));
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      expect(await failing.job.run(NOW)).toBe(0);
    } finally {
      error.mockRestore();
    }
    expect(failing.deleteMany).toHaveBeenCalledWith({
      where: { installment_id: 1, rule_key: 'overdue', channel: { in: ['bell'] } },
    });
    expect(claimed.size).toBe(0);

    const retry = make([installment(1)], claimed, { installment_overdue: true });
    expect(await retry.job.run(NOW)).toBe(1);
    expect(retry.emitter.emitAsync).toHaveBeenCalledTimes(1);
  });

  it('si la campana del personal no se pudo escribir, devuelve su reserva y la siguiente corrida lo reintenta', async () => {
    const claimed = new Set<string>();
    const failing = make([installment(1)], claimed, { installment_overdue: true });
    failing.emitter.emitAsync.mockResolvedValueOnce([INSTALLMENT_OVERDUE_STAFF_FAILED, undefined]);
    expect(await failing.job.run(NOW)).toBe(0);
    expect(failing.deleteMany).toHaveBeenCalledWith({
      where: { installment_id: 1, rule_key: 'overdue', channel: { in: ['bell'] } },
    });
    expect(claimed.size).toBe(0);

    const retry = make([installment(1)], claimed, { installment_overdue: true });
    expect(await retry.job.run(NOW)).toBe(1);
    expect(retry.emitter.emitAsync).toHaveBeenCalledTimes(1);
  });

  it('si falla solo el aviso al personal, la reserva del cliente se queda', async () => {
    const claimed = new Set<string>();
    const both = make([installment(1)], claimed, {
      installment_overdue: true,
      credit_installment_overdue_customer: true,
    });
    both.emitter.emitAsync.mockResolvedValueOnce([INSTALLMENT_OVERDUE_STAFF_FAILED]);
    expect(await both.job.run(NOW)).toBe(1);
    expect([...claimed]).toEqual(['1:customer']);
  });

  it('staff flow on without bell nor email: no claim is spent, so it is announced once one is on', async () => {
    const { job, emitter, createMany, resolveFlow } = make([installment(1)], new Set(), { installment_overdue: true });
    resolveFlow.mockImplementation(async (_store: number, key: string) => ({
      enabled: key === 'installment_overdue',
      in_app: false,
      hub_email: false,
    }));
    expect(await job.run(NOW)).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();

    // The store turns the email on: the same installment is announced.
    resolveFlow.mockImplementation(async (_store: number, key: string) => ({
      enabled: key === 'installment_overdue',
      in_app: false,
      hub_email: true,
    }));
    expect(await job.run(NOW)).toBe(1);
    expect(emitter.emitAsync.mock.calls[0][1].audiences).toEqual({ staff: true, customer: false });
  });

  it('if the flows cannot be read, the installment is announced as before', async () => {
    const { job, emitter, resolveFlow } = make([installment(1)], new Set(), {});
    resolveFlow.mockRejectedValue(new Error('db'));
    expect(await job.run(NOW)).toBe(1);
    expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
  });
  it('warns when it stops at the page limit, so the rest is not cut silently', async () => {
    const page = Array.from({ length: 500 }, (_, i) => installment(i + 1));
    const { job, findMany } = make(page, new Set(), {});
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await job.run(NOW);
      expect(findMany).toHaveBeenCalledTimes(40);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('stopped at 20000 installments'));
    } finally {
      warn.mockRestore();
    }
  });

  it('does not warn when the last page is not full', async () => {
    const { job } = make([installment(1)]);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await job.run(NOW);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
