import { probeOpenRouterKey } from './ai-provider-probe';

const NOW = Date.UTC(2026, 5, 17, 12); // Wednesday, noon UTC.
const answer = (status: number, body: unknown = {}) =>
  ({ status, ok: status < 400, json: async () => body }) as Response;

/** QUI-1478: the free question about the key, and how long the balance lasts. */
describe('probeOpenRouterKey', () => {
  const probe = (
    key: Response | Error,
    credits: Response | Error = answer(403),
  ) => {
    const fetchImpl = jest.fn(async (url: string, _init: RequestInit) => {
      const next = url.endsWith('/key') ? key : credits;
      if (next instanceof Error) throw next;
      return next;
    });
    return { fetchImpl, result: probeOpenRouterKey('k', fetchImpl, NOW) };
  };

  it('only asks for the key and the credits: it never runs a model', async () => {
    const { fetchImpl, result } = probe(answer(200, { data: {} }));
    await expect(result).resolves.toEqual({
      kind: 'ok',
      expires_at: null,
      balance: null,
      days_left: null,
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://openrouter.ai/api/v1/key',
      'https://openrouter.ai/api/v1/credits',
    ]);
  });

  it('401 is a refusal; anything else without an answer proves nothing', async () => {
    await expect(probe(answer(401)).result).resolves.toEqual({
      kind: 'rejected',
      status: 401,
      expired: false,
    });
    await expect(
      probe(answer(401, { error: { message: 'API key expired' } })).result,
    ).resolves.toEqual({ kind: 'rejected', status: 401, expired: true });
    await expect(probe(answer(503)).result).resolves.toEqual({
      kind: 'unreachable',
      status: 503,
    });
    await expect(probe(new Error('secret url')).result).resolves.toEqual({
      kind: 'unreachable',
    });
  });

  it('projects the days left with this week’s pace', async () => {
    const { result } = probe(
      answer(200, {
        data: {
          expires_at: '2026-06-20T12:00:00Z',
          limit_remaining: 10,
          limit_reset: null,
          usage_weekly: 5, // Monday 00:00 to Wednesday noon: 2.5 days.
          usage_monthly: 16.5, // 16.5 days: 1 per day.
        },
      }),
    );
    await expect(result).resolves.toEqual({
      kind: 'ok',
      expires_at: Date.UTC(2026, 5, 20, 12),
      balance: 10,
      days_left: 5,
    });
  });

  it('a cap that renews before running out is not running out', async () => {
    const { result } = probe(
      answer(200, {
        data: { limit_remaining: 2, limit_reset: 'daily', usage_weekly: 5 },
      }),
    );
    await expect(result).resolves.toMatchObject({
      balance: 2,
      days_left: null,
    });
  });

  it('takes the account balance when the key may read it and it is lower', async () => {
    const { result } = probe(
      answer(200, { data: { limit_remaining: 50, usage_weekly: 5 } }),
      answer(200, { data: { total_credits: 20, total_usage: 16 } }),
    );
    await expect(result).resolves.toMatchObject({ balance: 4, days_left: 2 });
  });
});
