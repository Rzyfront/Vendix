import { BookingReviewReminderJob } from './booking-review-reminder.job';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 60 * 60_000);

function build(
  requests: Array<Record<string, any>>,
  existing: Array<Record<string, any>> = [],
  reservationStatus = 'tentative',
) {
  const db = {
    payment_requests: { findMany: jest.fn(async () => requests) },
    lodging_reservations: {
      findFirst: jest.fn(async (): Promise<{ status: string } | null> => ({ status: reservationStatus })),
    },
    notifications: {
      findFirst: jest.fn(async ({ where }: any) => {
        const [id, day, submitted] = where.AND.map((c: any) => c.data.equals);
        return (
          existing.find(
            (n) =>
              n.store_id === where.store_id &&
              n.data.payment_request_id === id &&
              n.data.review_reminder_day === day &&
              n.data.submitted_at === submitted,
          ) ?? null
        );
      }),
    },
  };
  const prisma = { withoutScope: () => db };
  // The listener answers with the bell row it created (null when the flow is off).
  const events = { emitAsync: jest.fn(async (): Promise<unknown[]> => [{ id: 1 }]) };
  const job = new BookingReviewReminderJob(prisma as any, events as any);
  return { job, db, events };
}

const request = (submittedHoursAgo: number, extra: Record<string, any> = {}) => ({
  id: 70,
  store_id: 10,
  purpose: 'lodging_hold:40',
  description: 'Reserva H-0040 · Doble',
  amount: '225000.00',
  transfer_submitted_at: hoursAgo(submittedHoursAgo),
  ...extra,
});

describe('BookingReviewReminderJob (QUI-1063c, decisión 8)', () => {
  it('solo mira comprobantes de reservas web en revisión hace 24 h o más', async () => {
    const { job, db } = build([]);
    await job.run(NOW);
    expect(db.payment_requests.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'awaiting_confirmation',
          purpose: { startsWith: 'lodging_hold:' },
          transfer_submitted_at: { lte: hoursAgo(24) },
        },
      }),
    );
  });

  // r6 H13: with the flow off nothing went out, so nothing is counted as sent.
  it('con el flujo apagado no cuenta un recordatorio que no salió', async () => {
    const { job, events } = build([request(24.5)]);
    events.emitAsync.mockResolvedValueOnce([null]);
    expect(await job.run(NOW)).toBe(0);
    expect(events.emitAsync).toHaveBeenCalledTimes(1);
  });

  it('a las 24 h avisa a la tienda con el día 1', async () => {
    const { job, events } = build([request(24.5)]);
    expect(await job.run(NOW)).toBe(1);
    expect(events.emitAsync).toHaveBeenCalledWith('payment_request.review_reminder', {
      store_id: 10,
      payment_request_id: 70,
      purpose: 'lodging_hold:40',
      description: 'Reserva H-0040 · Doble',
      amount: 225000,
      days: 1,
      submitted_at: hoursAgo(24.5).toISOString(),
      hold_open: true,
    });
  });

  it('QUI-1063c (P3-7): si recepción ya confirmó la reserva a mano, el aviso lo sabe (no dirá que no vence)', async () => {
    const { job, db, events } = build([request(24.5)], [], 'confirmed');
    expect(await job.run(NOW)).toBe(1);
    expect(db.lodging_reservations.findFirst).toHaveBeenCalledWith({
      where: { id: 40, store_id: 10 },
      select: { status: true },
    });
    expect(events.emitAsync).toHaveBeenCalledWith(
      'payment_request.review_reminder',
      expect.objectContaining({ payment_request_id: 70, hold_open: false }),
    );
  });

  it('el aviso de ese día ya enviado no se repite en la siguiente hora', async () => {
    const submitted_at = hoursAgo(25).toISOString();
    const { job, events } = build(
      [request(25)],
      [{ store_id: 10, data: { payment_request_id: 70, review_reminder_day: 1, submitted_at } }],
    );
    expect(await job.run(NOW)).toBe(0);
    expect(events.emitAsync).not.toHaveBeenCalled();
  });

  it('QUI-1063c (P3-4): busca el aviso previo solo entre los de su tipo creados desde el comprobante', async () => {
    const { job, db } = build([request(25)]);
    await job.run(NOW);
    expect(db.notifications.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          store_id: 10,
          type: 'payment_received',
          created_at: { gte: hoursAgo(25) },
        }),
      }),
    );
  });

  it('cada 24 h vuelve a avisar (día 2 a las 48 h) mientras siga en revisión', async () => {
    const submitted_at = hoursAgo(49).toISOString();
    const { job, events } = build(
      [request(49)],
      [{ store_id: 10, data: { payment_request_id: 70, review_reminder_day: 1, submitted_at } }],
    );
    expect(await job.run(NOW)).toBe(1);
    expect(events.emitAsync).toHaveBeenCalledWith(
      'payment_request.review_reminder',
      expect.objectContaining({ days: 2 }),
    );
  });

  it('un comprobante reenviado empieza de nuevo: el aviso del comprobante anterior no cuenta', async () => {
    const { job, events } = build(
      [request(26)],
      [{ store_id: 10, data: { payment_request_id: 70, review_reminder_day: 1, submitted_at: hoursAgo(80).toISOString() } }],
    );
    expect(await job.run(NOW)).toBe(1);
    expect(events.emitAsync).toHaveBeenCalledTimes(1);
  });

  it('si un aviso falla sigue con los demás y lo reintenta en la siguiente corrida', async () => {
    const { job, events } = build([request(30), request(30, { id: 71, purpose: 'lodging_hold:41' })]);
    events.emitAsync.mockRejectedValueOnce(new Error('sse down'));
    expect(await job.run(NOW)).toBe(1);
    expect(events.emitAsync).toHaveBeenCalledTimes(2);
  });
});
