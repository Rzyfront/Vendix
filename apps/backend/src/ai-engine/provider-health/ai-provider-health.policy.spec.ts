import {
  evaluateBalance,
  evaluateLink,
  type ProviderEvidence,
} from './ai-provider-health.policy';

const NOW = 1_000_000_000_000;
const MIN = 60_000;
const DAY = 86_400_000;
const ok = (over = {}) => ({
  kind: 'ok' as const,
  expires_at: null,
  balance: null,
  days_left: null,
  ...over,
});
const evidence = (over: Partial<ProviderEvidence> = {}): ProviderEvidence => ({
  now: NOW,
  probe: ok(),
  unreachable_streak: 0,
  signals: [],
  previous_link: null,
  previous_balance: null,
  ...over,
});
const refused = (
  code: string,
  firstAgo: number,
  ago = 0,
  success?: number,
) => ({
  refusal: { code, first_at: NOW - firstAgo, at: NOW - ago },
  success_at: success === undefined ? null : NOW - success,
});

describe('evaluateLink (QUI-1478)', () => {
  it.each([
    [8 * DAY, null],
    [7 * DAY, 'expires_7d'],
    [DAY + MIN, 'expires_7d'],
    [DAY, 'expires_1d'],
    [0, 'rejected'],
  ])('a key that expires in %d ms → %s', (left, expected) => {
    expect(
      evaluateLink(evidence({ probe: ok({ expires_at: NOW + left }) })),
    ).toBe(expected);
  });

  it('a rejected key is an outage at once', () => {
    expect(
      evaluateLink(
        evidence({ probe: { kind: 'rejected', status: 401, expired: true } }),
      ),
    ).toBe('rejected');
  });

  it('with the key accepted, one stray refusal is not an outage; a streak is', () => {
    const stray = [refused('credentials_rejected', 0)];
    const streak = [refused('credentials_rejected', 6 * MIN)];
    expect(evaluateLink(evidence({ signals: stray }))).toBeNull();
    expect(evaluateLink(evidence({ signals: streak }))).toBe('rejected');
  });

  it('without a free check, real traffic opens and closes the problem', () => {
    const probe = { kind: 'unsupported' as const };
    expect(
      evaluateLink(
        evidence({ probe, signals: [refused('credentials_rejected', 0)] }),
      ),
    ).toBe('rejected');
    expect(
      evaluateLink(
        evidence({
          probe,
          signals: [refused('credentials_rejected', 30 * MIN, 11 * MIN, MIN)],
        }),
      ),
    ).toBeNull();
  });

  it('no answer: three checks in a row, and it never hides a worse problem', () => {
    const probe = { kind: 'unreachable' as const };
    expect(evaluateLink(evidence({ probe, unreachable_streak: 2 }))).toBeNull();
    expect(evaluateLink(evidence({ probe, unreachable_streak: 3 }))).toBe(
      'unreachable',
    );
    expect(
      evaluateLink(
        evidence({ probe, unreachable_streak: 9, previous_link: 'rejected' }),
      ),
    ).toBe('rejected');
  });

  it.each(['expires_7d', 'expires_1d'] as const)(
    'no answer with %s open: it stays until the third check and then gives way',
    (previous_link) => {
      const probe = { kind: 'unreachable' as const };
      const after = (unreachable_streak: number) =>
        evaluateLink(evidence({ probe, unreachable_streak, previous_link }));
      expect(after(2)).toBe(previous_link);
      expect(after(3)).toBe('unreachable');
    },
  );
});

describe('evaluateBalance (QUI-1478)', () => {
  it.each([
    [{ balance: 0 }, 'no_balance'],
    [{ balance: 5, days_left: 0.9 }, 'low_balance_1d'],
    [{ balance: 5, days_left: 6 }, 'low_balance_7d'],
    [{ balance: 5, days_left: 9 }, null],
    [{ balance: 5, days_left: null }, null],
    [{ balance: null }, null],
  ])('%j → %s', (probe, expected) => {
    expect(evaluateBalance(evidence({ probe: ok(probe) }))).toBe(expected);
  });

  it('a figure moving around the limit does not open and close', () => {
    const probe = ok({ balance: 5, days_left: 7.5 });
    expect(evaluateBalance(evidence({ probe }))).toBeNull();
    expect(
      evaluateBalance(evidence({ probe, previous_balance: 'low_balance_7d' })),
    ).toBe('low_balance_7d');
  });

  it('a 402 with unknown balance is no balance; with a known one, only if it lasts', () => {
    const signals = [refused('credits_exhausted', 0)];
    expect(evaluateBalance(evidence({ signals }))).toBe('no_balance');
    expect(
      evaluateBalance(evidence({ signals, probe: ok({ balance: 3 }) })),
    ).toBeNull();
  });
});
