import {
  KITCHEN_TICKET_EXPIRY_FLOOR_ENV,
  KitchenTicketExpiryJob,
  resolveKitchenTicketExpiryFloor,
} from './kitchen-ticket-expiry.job';

/**
 * QUI-761 — end-of-business-day sweep. Tickets live in memory and the
 * `findMany`/`updateMany` mocks apply the real `where`, so each acceptance criterion is
 * checked against resulting ticket states, not just call shapes.
 */
type Ticket = { id: number; store_id: number; status: string; business_date: Date | null };
type Item = { id: number; kitchen_ticket_id: number; status: string };

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe('KitchenTicketExpiryJob', () => {
  const build = (
    tickets: Ticket[],
    settingsByStore: Record<number, unknown> = {},
    options: { failStore?: number; items?: Item[] } = {},
  ) => {
    const items = options.items ?? [];
    const matches = (t: Ticket, where: any) =>
      (where.id?.in === undefined || where.id.in.includes(t.id)) &&
      (where.store_id === undefined || t.store_id === where.store_id) &&
      where.status.in.includes(t.status) &&
      (where.business_date === undefined ||
        (t.business_date !== null &&
          (where.business_date.gte === undefined || t.business_date >= where.business_date.gte) &&
          (where.business_date.lt === undefined || t.business_date < where.business_date.lt)));

    const discover = jest.fn(async ({ where }: any) => {
      const ids = [...new Set(tickets.filter((t) => matches(t, where)).map((t) => t.store_id))];
      return ids.map((store_id) => ({ store_id }));
    });
    const findMany = jest.fn(async ({ where }: any) => {
      if (where.store_id === options.failStore) throw new Error('boom');
      return tickets.filter((t) => matches(t, where)).map((t) => ({ id: t.id }));
    });
    const updateMany = jest.fn(async ({ where, data }: any) => {
      const hit = tickets.filter((t) => matches(t, where));
      hit.forEach((t) => (t.status = data.status));
      return { count: hit.length };
    });
    const itemsUpdateMany = jest.fn(async ({ where, data }: any) => {
      const hit = items.filter((i) => {
        const ticket = tickets.find((t) => t.id === i.kitchen_ticket_id)!;
        return (
          where.kitchen_ticket_id.in.includes(i.kitchen_ticket_id) &&
          ticket.store_id === where.kitchen_ticket.store_id &&
          ticket.status === where.kitchen_ticket.status &&
          where.status.in.includes(i.status)
        );
      });
      hit.forEach((i) => (i.status = data.status));
      return { count: hit.length };
    });
    const tx = {
      kitchen_tickets: { findMany, updateMany },
      kitchen_ticket_items: { updateMany: itemsUpdateMany },
    };
    const prisma = {
      withoutScope: () => ({ kitchen_tickets: { findMany: discover } }),
      $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<number>) => fn(tx)),
      store_settings: {
        findFirst: jest.fn(async ({ where }: any) => ({ settings: settingsByStore[where.store_id] ?? {} })),
      },
    };
    const runner = {
      runInStoreContext: jest.fn(async (_id: number, fn: () => Promise<number>) => fn()),
    };
    const job = new KitchenTicketExpiryJob(prisma as any, runner as any);
    const statusOf = (id: number) => tickets.find((t) => t.id === id)!.status;
    const itemStatusOf = (id: number) => items.find((i) => i.id === id)!.status;
    return { job, statusOf, itemStatusOf, findMany, updateMany, itemsUpdateMany, runner, discover, prisma };
  };

  // 2026-12-11 08:30Z = 03:30 Bogotá → business day 2026-12-11 (default cutoff 3).
  const AFTER_CUTOFF = new Date('2026-12-11T08:30:00Z');
  // 2026-12-11 06:30Z = 01:30 Bogotá → still business day 2026-12-10.
  const BEFORE_CUTOFF = new Date('2026-12-11T06:30:00Z');

  it('(1)(2) vence pending, in_preparation y ready de un día de negocio cerrado', async () => {
    const { job, statusOf } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
      { id: 2, store_id: 5, status: 'in_preparation', business_date: day('2026-12-10') },
      { id: 3, store_id: 5, status: 'ready', business_date: day('2026-12-09') },
    ]);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(3);
    expect([statusOf(1), statusOf(2), statusOf(3)]).toEqual(['expired', 'expired', 'expired']);
  });

  it('(3) no toca delivered ni cancelled', async () => {
    const { job, statusOf } = build([
      { id: 1, store_id: 5, status: 'delivered', business_date: day('2026-12-10') },
      { id: 2, store_id: 5, status: 'cancelled', business_date: day('2026-12-10') },
      { id: 3, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
    ]);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(1);
    expect(statusOf(1)).toBe('delivered');
    expect(statusOf(2)).toBe('cancelled');
  });

  it('(4) antes del corte (01:30, corte 3 AM) no toca el día en curso; a las 03:30 sí', async () => {
    const { job, statusOf } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
    ]);
    await expect(job.run(BEFORE_CUTOFF)).resolves.toBe(0);
    expect(statusOf(1)).toBe('pending');
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(1);
    expect(statusOf(1)).toBe('expired');
  });

  it('(4) un ticket del día de negocio en curso nunca se toca', async () => {
    const { job, statusOf } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-11') },
    ]);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(0);
    expect(statusOf(1)).toBe('pending');
  });

  it('(5) cada tienda respeta su corte y zona: al mismo instante una barre y la otra no', async () => {
    const { job, statusOf, findMany } = build(
      [
        { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
        { id: 2, store_id: 6, status: 'pending', business_date: day('2026-12-10') },
        { id: 3, store_id: 7, status: 'pending', business_date: day('2026-12-10') },
      ],
      {
        5: {}, // Bogotá, corte 3 → 01:30 sigue siendo 2026-12-10
        6: { operations: { ticket_closing_hour: 0 } }, // corte medianoche → ya es 2026-12-11
        7: { general: { timezone: 'Europe/Madrid' } }, // 07:30 Madrid, corte 3 → 2026-12-11
      },
    );
    await expect(job.run(BEFORE_CUTOFF)).resolves.toBe(2);
    expect(statusOf(1)).toBe('pending');
    expect(statusOf(2)).toBe('expired');
    expect(statusOf(3)).toBe('expired');
    expect(findMany).toHaveBeenCalledWith({
      where: {
        store_id: 5,
        status: { in: ['pending', 'in_preparation', 'ready'] },
        business_date: { not: null, gte: day('2026-12-01'), lt: day('2026-12-10') },
      },
      select: { id: true },
    });
  });

  it('vence los ítems no terminales del ticket barrido en la misma transacción', async () => {
    const { job, statusOf, itemStatusOf, prisma } = build(
      [
        { id: 1, store_id: 5, status: 'in_preparation', business_date: day('2026-12-10') },
        { id: 2, store_id: 5, status: 'pending', business_date: day('2026-12-11') },
      ],
      {},
      {
        items: [
          { id: 10, kitchen_ticket_id: 1, status: 'pending' },
          { id: 11, kitchen_ticket_id: 1, status: 'in_preparation' },
          { id: 12, kitchen_ticket_id: 1, status: 'ready' },
          { id: 13, kitchen_ticket_id: 1, status: 'delivered' },
          { id: 14, kitchen_ticket_id: 1, status: 'cancelled' },
          { id: 20, kitchen_ticket_id: 2, status: 'pending' },
        ],
      },
    );
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(1);
    expect(statusOf(1)).toBe('expired');
    expect([10, 11, 12].map(itemStatusOf)).toEqual(['expired', 'expired', 'expired']);
    expect(itemStatusOf(13)).toBe('delivered');
    expect(itemStatusOf(14)).toBe('cancelled');
    // Ticket del día en curso: ni él ni sus ítems se tocan.
    expect(statusOf(2)).toBe('pending');
    expect(itemStatusOf(20)).toBe('pending');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('(6) solo escribe tickets e ítems de cocina: no toca consumo ni sesiones', async () => {
    const { job, updateMany, itemsUpdateMany } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
    ]);
    await job.run(AFTER_CUTOFF);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][0].data).toEqual({ status: 'expired', updated_at: AFTER_CUTOFF });
    expect(itemsUpdateMany).toHaveBeenCalledTimes(1);
    expect(itemsUpdateMany.mock.calls[0][0].data).toEqual({ status: 'expired', updated_at: AFTER_CUTOFF });
  });

  it('(7) es idempotente: la segunda corrida no cambia nada', async () => {
    const { job } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
      { id: 2, store_id: 5, status: 'ready', business_date: day('2026-12-10') },
    ]);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(2);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(0);
  });

  it('una tienda sin tickets vencidos no escribe nada', async () => {
    const { job, updateMany, itemsUpdateMany } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-11') },
    ]);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
    expect(itemsUpdateMany).not.toHaveBeenCalled();
  });

  it('ticket pending con business_date anterior al piso NO se toca (dato histórico)', async () => {
    const { job, statusOf, discover, findMany, updateMany } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-11-30') },
      { id: 2, store_id: 5, status: 'in_preparation', business_date: day('2026-03-15') },
      { id: 3, store_id: 5, status: 'pending', business_date: day('2026-12-01') },
      { id: 4, store_id: 6, status: 'ready', business_date: day('2026-11-20') },
    ]);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(1);
    expect(statusOf(1)).toBe('pending');
    expect(statusOf(2)).toBe('in_preparation');
    expect(statusOf(3)).toBe('expired');
    expect(statusOf(4)).toBe('ready');
    // A store with only historical tickets is not even discovered.
    await expect(discover.mock.results[0].value).resolves.toEqual([{ store_id: 5 }]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  describe('piso configurable (KITCHEN_TICKET_EXPIRY_FROM_BUSINESS_DATE)', () => {
    const original = process.env[KITCHEN_TICKET_EXPIRY_FLOOR_ENV];
    afterEach(() => {
      if (original === undefined) delete process.env[KITCHEN_TICKET_EXPIRY_FLOOR_ENV];
      else process.env[KITCHEN_TICKET_EXPIRY_FLOOR_ENV] = original;
    });

    it('sin variable usa el piso por defecto 2026-12-01', () => {
      expect(resolveKitchenTicketExpiryFloor(undefined)).toEqual(day('2026-12-01'));
      expect(resolveKitchenTicketExpiryFloor('')).toEqual(day('2026-12-01'));
    });

    it('variable inválida usa el piso por defecto y avisa', () => {
      for (const raw of ['2026/12/05', '2026-02-31', 'mañana', '2026-12-5']) {
        const logger = { warn: jest.fn() };
        expect(resolveKitchenTicketExpiryFloor(raw, logger)).toEqual(day('2026-12-01'));
        expect(logger.warn).toHaveBeenCalledTimes(1);
      }
    });

    it('variable válida mueve el piso: los tickets anteriores quedan intactos', async () => {
      process.env[KITCHEN_TICKET_EXPIRY_FLOOR_ENV] = '2026-12-08';
      const { job, statusOf, discover } = build([
        { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-05') },
        { id: 2, store_id: 5, status: 'ready', business_date: day('2026-12-08') },
        { id: 3, store_id: 5, status: 'in_preparation', business_date: day('2026-12-10') },
      ]);
      await expect(job.run(AFTER_CUTOFF)).resolves.toBe(2);
      expect(statusOf(1)).toBe('pending');
      expect(statusOf(2)).toBe('expired');
      expect(statusOf(3)).toBe('expired');
      expect(discover).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ business_date: { not: null, gte: day('2026-12-08') } }),
        }),
      );
    });
  });

  it('deja fuera los tickets sin business_date', async () => {
    const { job, statusOf, discover } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: null },
    ]);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(0);
    expect(statusOf(1)).toBe('pending');
    expect(discover).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: { in: ['pending', 'in_preparation', 'ready'] }, business_date: { not: null, gte: day('2026-12-01') } },
        distinct: ['store_id'],
      }),
    );
  });

  it('el fallo de una tienda no frena a las demás', async () => {
    const { job, statusOf } = build(
      [
        { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
        { id: 2, store_id: 6, status: 'pending', business_date: day('2026-12-10') },
      ],
      {},
      { failStore: 5 },
    );
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(1);
    expect(statusOf(2)).toBe('expired');
  });

  it('corre cada tienda en su contexto', async () => {
    const { job, runner } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
    ]);
    await job.run(AFTER_CUTOFF);
    expect(runner.runInStoreContext).toHaveBeenCalledWith(5, expect.any(Function));
  });

  it('no se solapa: una corrida en curso hace que la siguiente devuelva 0', async () => {
    const { job, discover } = build([
      { id: 1, store_id: 5, status: 'pending', business_date: day('2026-12-10') },
    ]);
    const first = job.run(AFTER_CUTOFF);
    await expect(job.run(AFTER_CUTOFF)).resolves.toBe(0);
    await expect(first).resolves.toBe(1);
    expect(discover).toHaveBeenCalledTimes(1);
  });
});
