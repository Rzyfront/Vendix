import { lodgingResubmitDeadlineInTx } from './lodging-hold-resubmit';

describe('lodgingResubmitDeadlineInTx (QUI-1063c, decision 7)', () => {
  const now = new Date('2026-12-01T20:00:00.000Z');
  const expired = { store_id: 7, purpose: 'lodging_hold:42', expires_at: new Date('2026-12-01T18:00:00.000Z') };

  function txWith(hospitality: Record<string, unknown> | undefined) {
    const findFirst = jest.fn().mockResolvedValue(hospitality ? { settings: { hospitality } } : null);
    return { tx: { store_settings: { findFirst } } as never, findFirst };
  }

  it('usa payment_resubmit_minutes de la tienda e ignora booking_hold_minutes', async () => {
    const { tx, findFirst } = txWith({ booking_hold_minutes: 30, payment_resubmit_minutes: 240 });
    const deadline = await lodgingResubmitDeadlineInTx(tx, expired, now);
    expect(deadline?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    expect(findFirst).toHaveBeenCalledWith({ where: { store_id: 7 }, select: { settings: true } });
  });

  it('sin el ajuste (o sin settings) da la base de 120 minutos, aunque haya booking_hold_minutes', async () => {
    expect((await lodgingResubmitDeadlineInTx(txWith({ booking_hold_minutes: 30 }).tx, expired, now))?.toISOString()).toBe(
      '2026-12-01T22:00:00.000Z',
    );
    expect((await lodgingResubmitDeadlineInTx(txWith(undefined).tx, expired, now))?.toISOString()).toBe(
      '2026-12-01T22:00:00.000Z',
    );
  });

  it('un ajuste fuera de 15-1440 vuelve a la base de 120 minutos', async () => {
    const deadline = await lodgingResubmitDeadlineInTx(txWith({ payment_resubmit_minutes: 5 }).tx, expired, now);
    expect(deadline?.toISOString()).toBe('2026-12-01T22:00:00.000Z');
  });

  it('rechazo a tiempo (hold de 15 min, quedan 12): conserva el vencimiento original aunque el plazo sea mayor', async () => {
    const { tx, findFirst } = txWith({ payment_resubmit_minutes: 120 });
    const onTime = { ...expired, expires_at: new Date('2026-12-01T20:12:00.000Z') };
    expect(await lodgingResubmitDeadlineInTx(tx, onTime, now)).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('rechazo justo en la hora límite: ya pasó, aplica ahora + plazo', async () => {
    const atDeadline = { ...expired, expires_at: now };
    const deadline = await lodgingResubmitDeadlineInTx(txWith({ payment_resubmit_minutes: 60 }).tx, atDeadline, now);
    expect(deadline?.toISOString()).toBe('2026-12-01T21:00:00.000Z');
  });

  it('una solicitud que no es de un hold web no tiene plazo de reenvío', async () => {
    const { tx, findFirst } = txWith({ payment_resubmit_minutes: 60 });
    expect(await lodgingResubmitDeadlineInTx(tx, { ...expired, purpose: 'order:9' }, now)).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });
});
