import {
  allocateRetentionToLegs,
  computeSuggestedRetentionCents,
  describeCancellationPolicy,
  isWithinRetentionWindow,
  policyIsActive,
  readCancellationPolicy,
  toCents,
} from './retention.util';

describe('retention.util (QUI-1015)', () => {
  describe('computeSuggestedRetentionCents', () => {
    it('retain_percent 30 of 100000.00 gives 30000.00', () => {
      const cents = computeSuggestedRetentionCents(
        { mode: 'retain_percent', percent: 30, fixed_amount: null },
        toCents(100000),
      );
      expect(cents / 100).toBe(30000);
    });

    it('rounds a half cent up to the cent', () => {
      // 0.01 * 50 % = 0.5 cent -> 1 cent
      expect(
        computeSuggestedRetentionCents({ mode: 'retain_percent', percent: 50, fixed_amount: null }, 1),
      ).toBe(1);
      // 33.33 % of 100.01 = 33.33333 -> 3333 cents
      expect(
        computeSuggestedRetentionCents({ mode: 'retain_percent', percent: 33.33, fixed_amount: null }, 10001),
      ).toBe(3333);
    });

    it('retain_fixed is capped at the base', () => {
      const policy = { mode: 'retain_fixed' as const, percent: null, fixed_amount: 50000 };
      expect(computeSuggestedRetentionCents(policy, toCents(30000))).toBe(toCents(30000));
      expect(computeSuggestedRetentionCents(policy, toCents(80000))).toBe(toCents(50000));
    });

    it('retain_all equals the base and refund_all is zero', () => {
      expect(computeSuggestedRetentionCents({ mode: 'retain_all', percent: null, fixed_amount: null }, 12345)).toBe(12345);
      expect(computeSuggestedRetentionCents({ mode: 'refund_all', percent: 30, fixed_amount: 5 }, 12345)).toBe(0);
    });

    it('a percent or fixed mode without its value retains nothing', () => {
      expect(computeSuggestedRetentionCents({ mode: 'retain_percent', percent: null, fixed_amount: null }, 1000)).toBe(0);
      expect(computeSuggestedRetentionCents({ mode: 'retain_fixed', percent: null, fixed_amount: null }, 1000)).toBe(0);
    });
  });

  describe('allocateRetentionToLegs', () => {
    it('assigns cents in ascending payment id, capped per leg, omitting zero portions', () => {
      const legs = [
        { payment_id: 9, cents: 5000 },
        { payment_id: 3, cents: 2000 },
        { payment_id: 5, cents: 4000 },
      ];
      expect(allocateRetentionToLegs(3000, legs)).toEqual([
        { payment_id: 3, cents: 2000 },
        { payment_id: 5, cents: 1000 },
      ]);
      expect(allocateRetentionToLegs(0, legs)).toEqual([]);
      expect(allocateRetentionToLegs(11000, legs)).toEqual([
        { payment_id: 3, cents: 2000 },
        { payment_id: 5, cents: 4000 },
        { payment_id: 9, cents: 5000 },
      ]);
    });

    it('never allocates more than the legs hold', () => {
      expect(allocateRetentionToLegs(9999, [{ payment_id: 1, cents: 100 }])).toEqual([{ payment_id: 1, cents: 100 }]);
    });
  });

  // A stored section is raw JSON: it can carry other keys or a mode this release does not know.
  type RawSection = Parameters<typeof readCancellationPolicy>[0];

  describe('readCancellationPolicy', () => {
    it('falls back to refund_all when the section lacks the policy', () => {
      expect(readCancellationPolicy({ enabled: true } as unknown as RawSection)).toMatchObject({
        mode: 'refund_all',
        percent: null,
        fixed_amount: null,
        tax_category_id: null,
      });
      expect(readCancellationPolicy(undefined).mode).toBe('refund_all');
    });

    it('reads a stored policy and ignores an unknown mode', () => {
      expect(
        readCancellationPolicy({
          cancellation_policy: { mode: 'retain_percent', percent: 30, fixed_amount: null, tax_category_id: 4 },
        }),
      ).toMatchObject({ mode: 'retain_percent', percent: 30, fixed_amount: null, tax_category_id: 4 });
      expect(readCancellationPolicy({ cancellation_policy: { mode: 'bogus' } } as unknown as RawSection).mode).toBe('refund_all');
    });
  });
  describe('QUI-1015 round 2 policy fields', () => {
    const base = { mode: 'retain_percent' as const, percent: 30, fixed_amount: null, tax_category_id: null };

    it('a policy saved before reads the new fields with today\'s behavior', () => {
      const policy = readCancellationPolicy({ cancellation_policy: base });
      expect(policy).toEqual({
        ...base,
        refund_destination: 'original_payment',
        retain_within_hours: null,
        show_on_ticket: false,
        show_online: false,
        customer_notice: null,
      });
      expect(policyIsActive(readCancellationPolicy(null))).toBe(false);
    });

    it('"saldo a favor" alone (refund_all + store_credit) is an active policy', () => {
      const policy = readCancellationPolicy({
        cancellation_policy: { mode: 'refund_all', percent: null, fixed_amount: null, tax_category_id: null, refund_destination: 'store_credit' },
      });
      expect(policyIsActive(policy)).toBe(true);
      expect(describeCancellationPolicy(policy)).toBe(
        'Política de cancelación: si cancelas, el anticipo queda como saldo a favor para tu próxima compra.',
      );
    });

    it('time window: less than X hours before, after the start or no show retains; more anticipation does not', () => {
      const now = new Date('2026-12-10T10:00:00Z');
      const policy = { retain_within_hours: 24 };
      expect(isWithinRetentionWindow(policy, { scheduled_start: '2026-12-11T09:00:00Z' }, now)).toBe(true);
      expect(isWithinRetentionWindow(policy, { scheduled_start: '2026-12-11T11:00:00Z' }, now)).toBe(false);
      expect(isWithinRetentionWindow(policy, { scheduled_start: '2026-12-10T08:00:00Z' }, now)).toBe(true);
      expect(isWithinRetentionWindow(policy, { scheduled_start: '2026-12-20T08:00:00Z', status: 'no_show' }, now)).toBe(true);
      expect(isWithinRetentionWindow({ retain_within_hours: null }, { scheduled_start: '2026-12-20T08:00:00Z' }, now)).toBe(true);
    });

    it('describes the rules for the customer; the store text wins; refund_all says nothing', () => {
      const policy = readCancellationPolicy({ cancellation_policy: { ...base, retain_within_hours: 24 } });
      expect(describeCancellationPolicy(policy)).toBe(
        'Política de cancelación: si cancelas con menos de 24 horas de anticipación o no recoges el pedido, ' +
          'se retiene el 30 % del anticipo como gastos de reserva; el resto se devuelve. ' +
          'Con más anticipación, se devuelve el anticipo completo.',
      );
      expect(describeCancellationPolicy({ ...policy, customer_notice: 'No hay devoluciones.' })).toBe('No hay devoluciones.');
      expect(describeCancellationPolicy(readCancellationPolicy(null))).toBeNull();
    });
  });
});
