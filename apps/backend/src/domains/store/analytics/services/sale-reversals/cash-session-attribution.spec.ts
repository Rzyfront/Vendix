import { type CancellationPayout, type OrderSessions, sessionOfCancellation, sessionOfRefund, type SessionWindow } from './cash-session-attribution';

const t = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00Z`);
const ana = { id: 7, name: 'Ana' };
const support = { id: 99, name: 'Soporte' };

const session = (id: number, opened_by: number, from: string, to: string | null): SessionWindow => ({
  id, opened_by, opened_at: t(from), closed_at: to ? t(to) : null,
});
const row = (extra: object = {}) => ({
  at: t('12:00'), order_id: 1, person: support, tags: [], whole_order: false, ...extra,
});
const paid = (session_id: number, extra: Partial<CancellationPayout> = {}): CancellationPayout => ({
  session_id, in_cash: false, cancelled_at: null, ...extra,
});
const links = (extra: Partial<OrderSessions>) =>
  new Map([[1, { origin: null, paid_out: [], collected_in: [], ...extra }]]);
const none = new Map<number, OrderSessions>();

/** Two cashiers at the same time. */
const both = [session(1, 7, '08:00', '18:00'), session(2, 8, '09:00', null)];

describe('QUI-1378 · a qué sesión de caja pertenece una cancelación', () => {
  it('una orden cobrada y cancelada va a la caja de donde salió el dinero', () => {
    const paidOut = links({ origin: 1, collected_in: [1], paid_out: [paid(2)] });
    expect(sessionOfCancellation(row({ whole_order: true, person: ana }), both, paidOut)).toBe(2);
  });

  it('si el efectivo salió en un turno que abrió después, la orden va a ese turno', () => {
    const shifts = [session(1, 7, '08:00', '18:00'), session(2, 99, '17:00', null)];
    const order = links({ origin: 1, collected_in: [1], paid_out: [paid(2, { in_cash: true })] });
    expect(sessionOfCancellation(row({ whole_order: true }), shifts, order)).toBe(2);
    expect(sessionOfCancellation(row({ whole_order: true }), [shifts[0]], order)).toBe(2);
    // A product cancelled earlier, by itself, stays in the shift it happened in.
    expect(sessionOfCancellation(row(), shifts, order)).toBe(1);
  });

  it('cancelada, reactivada y cancelada otra vez: cada cancelación va con su propio dinero', () => {
    const shifts = [session(1, 7, '08:00', '11:00'), session(2, 8, '11:30', null)];
    const first = paid(1, { in_cash: true, cancelled_at: t('10:00') });
    const again = paid(2, { in_cash: true, cancelled_at: t('12:00') });
    const at = (hhmm: string, paid_out: CancellationPayout[]) =>
      sessionOfCancellation(row({ whole_order: true, at: t(hhmm) }), shifts, links({ origin: 1, paid_out }));
    expect(at('12:00', [first, again])).toBe(2);
    expect(at('10:00', [first, again])).toBe(1);
    // The second one gave no cash back: the cash of the first says nothing about it.
    expect(at('12:00', [first])).toBe(2);
  });

  it('un producto cancelado va a la caja de quien lo canceló', () => {
    expect(sessionOfCancellation(row({ person: ana }), both, links({ origin: 2 }))).toBe(1);
  });

  it('con varias cajas de la misma persona usa la que tiene que ver con la orden', () => {
    const own = [session(1, 7, '08:00', null), session(3, 7, '08:30', null)];
    expect(sessionOfCancellation(row({ person: ana }), own, links({ collected_in: [3] }))).toBe(3);
  });

  it('si canceló otra persona, va a la caja de la orden', () => {
    expect(sessionOfCancellation(row(), both, links({ origin: 2 }))).toBe(2);
  });

  it('una caja que ya cerró no recibe lo cancelado después', () => {
    const late = row({ at: t('20:00'), person: ana });
    expect(sessionOfCancellation(late, [session(1, 7, '08:00', '18:00')], links({ origin: 1 }))).toBeNull();
  });

  it('con una sola caja abierta es de esa; con varias y sin vínculo no se adivina', () => {
    expect(sessionOfCancellation(row(), [both[0]], none)).toBe(1);
    expect(sessionOfCancellation(row(), both, none)).toBeNull();
  });

  it.each(['bulk', 'automatic'])('lo %s sin vínculo no se le carga al turno de nadie', (tag) => {
    expect(sessionOfCancellation(row({ tags: [tag] }) as never, [both[0]], none)).toBeNull();
  });

  it('dos cierres del mismo día nunca cuentan la misma cancelación', () => {
    const shifts = [session(1, 7, '08:00', '11:59'), session(2, 7, '12:00', '20:00')];
    expect(sessionOfCancellation(row({ person: ana }), shifts, none)).toBe(2);
  });
});

describe('QUI-1378 · a qué sesión de caja pertenece una devolución sin caja registrada', () => {
  const refund = (extra: object = {}) => ({ at: t('12:00'), order_id: 1, person: ana, tags: [], refund_cash: 0, ...extra });

  it('va a la caja abierta de quien devolvió, aunque también haya cerrado otra', () => {
    const shifts = [
      { ...session(1, 8, '08:00', '18:00'), closed_by: 7 },
      { ...session(2, 7, '09:00', '19:00'), closed_by: 7 },
    ];
    expect(sessionOfRefund(refund(), shifts, links({ origin: 1 }))).toBe(2);
  });

  it('con dos cajas de la misma persona sale en una sola', () => {
    const own = [session(1, 7, '08:00', null), session(3, 7, '08:30', null)];
    expect(sessionOfRefund(refund(), own, none)).toBe(1);
    expect(sessionOfRefund(refund(), own, links({ collected_in: [3] }))).toBe(3);
  });

  it('sin caja propia va a la de la orden; si no, a la primera que cerró', () => {
    expect(sessionOfRefund(refund({ person: support }), both, links({ origin: 2 }))).toBe(2);
    const closedBySupport = [
      { ...session(1, 7, '08:00', '19:00'), closed_by: 99 },
      { ...session(2, 8, '09:00', '18:00'), closed_by: 99 },
    ];
    expect(sessionOfRefund(refund({ person: support }), closedBySupport, none)).toBe(2);
    expect(sessionOfRefund(refund({ person: support }), both, none)).toBeNull();
    expect(sessionOfRefund(refund({ person: support }), [both[0]], none)).toBe(1);
  });

  it('el efectivo que falta por entregar no se le carga a la caja de la orden', () => {
    const pending = refund({ person: support, refund_cash: 50000 });
    expect(sessionOfRefund(pending, both, links({ origin: 2 }))).toBeNull();
    expect(sessionOfRefund(pending, [both[0]], none)).toBeNull();
  });
});
