import {
  allocateRetentionToLegs,
  computeSuggestedRetentionCents,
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
      expect(readCancellationPolicy({ enabled: true } as unknown as RawSection)).toEqual({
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
      ).toEqual({ mode: 'retain_percent', percent: 30, fixed_amount: null, tax_category_id: 4 });
      expect(readCancellationPolicy({ cancellation_policy: { mode: 'bogus' } } as unknown as RawSection).mode).toBe('refund_all');
    });
  });
});
