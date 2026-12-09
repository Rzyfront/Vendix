import {
  DecisionsChoiceClient,
  DecisionsHttpClient,
  DecisionsTarget,
} from './decisions-choice.client';

const CRITERIA = { A: 'a', B: 'b' };
const TARGET: DecisionsTarget = {
  endpoint: 'https://openrouter.ai/api/alpha/decisions',
  model: 'typesafe/x',
  apiKey: 'k',
};
const ask = (client: DecisionsChoiceClient, timeoutMs = 1000) =>
  client.askChoice({ target: TARGET, state: 's', instructions: 'i', criteria: CRITERIA, timeoutMs });
const reply = (status: number, body: unknown): DecisionsHttpClient =>
  jest.fn().mockResolvedValue({ status, json: async () => body });

describe('DecisionsChoiceClient', () => {
  it('returns choice, clamped confidence, tokens and cost; sends the closed body', async () => {
    const http = reply(200, {
      answers: { q1: { type: 'choice', choice: 'A', confidence: 0.8 } },
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.01 },
    }) as jest.Mock;
    const res = await ask(new DecisionsChoiceClient(http));
    expect(res).toEqual({ ok: true, choice: 'A', confidence: 0.8, tokens: 15, cost: 0.01 });
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(TARGET.endpoint);
    expect(init.redirect).toBe('error');
    expect(JSON.parse(init.body)).toEqual({
      model: 'typesafe/x',
      state: 's',
      questions: { q1: { type: 'choice', instructions: 'i', criteria: CRITERIA } },
    });
  });

  it('times out without throwing', async () => {
    const http: DecisionsHttpClient = (_u, init) =>
      new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('abort'))));
    expect(await ask(new DecisionsChoiceClient(http), 20)).toEqual({
      ok: false,
      reason: 'timeout',
      tokens: 0,
      cost: 0,
    });
  });

  it('maps non-2xx, network error and invalid JSON', async () => {
    expect((await ask(new DecisionsChoiceClient(reply(500, {})))).ok).toBe(false);
    expect(await ask(new DecisionsChoiceClient(reply(500, {})))).toMatchObject({ reason: 'provider_error' });
    const boom: DecisionsHttpClient = jest.fn().mockRejectedValue(new Error('net'));
    expect(await ask(new DecisionsChoiceClient(boom))).toMatchObject({ reason: 'provider_error' });
    const badJson: DecisionsHttpClient = jest
      .fn()
      .mockResolvedValue({ status: 200, json: async () => { throw new Error('x'); } });
    expect(await ask(new DecisionsChoiceClient(badJson))).toMatchObject({ reason: 'invalid_response' });
  });

  it('maps refusal and unknown choice, keeping usage', async () => {
    const usage = { total_tokens: 7 };
    expect(
      await ask(new DecisionsChoiceClient(reply(200, { answers: { q1: { type: 'refusal' } }, usage }))),
    ).toMatchObject({ ok: false, reason: 'refusal', tokens: 7 });
    expect(
      await ask(
        new DecisionsChoiceClient(
          reply(200, { answers: { q1: { type: 'choice', choice: 'ZZZ', confidence: 1 } }, usage }),
        ),
      ),
    ).toMatchObject({ ok: false, reason: 'invalid_response', tokens: 7 });
    expect(await ask(new DecisionsChoiceClient(reply(200, {})))).toMatchObject({ reason: 'invalid_response' });
  });

  describe('resolveTarget', () => {
    const client = new DecisionsChoiceClient(jest.fn());
    it('builds the endpoint for a decisions-capable model', () => {
      expect(
        client.resolveTarget({ provider: 'openrouter', model_id: 'typesafe/m', api_key_ref: 'sk' }),
      ).toEqual({ endpoint: 'https://openrouter.ai/api/alpha/decisions', model: 'typesafe/m', apiKey: 'sk' });
    });
    it('returns null when the model is not decisions-capable', () => {
      expect(client.resolveTarget({ model_id: 'gpt-4o', api_key_ref: 'sk' })).toBeNull();
    });
    it('returns null when base_url is not allowed', () => {
      expect(
        client.resolveTarget({ model_id: 'typesafe/m', api_key_ref: 'sk', base_url: 'https://evil.example.com' }),
      ).toBeNull();
    });
    it('returns null without config or api key', () => {
      expect(client.resolveTarget(null)).toBeNull();
      expect(client.resolveTarget({ model_id: 'typesafe/m', provider: null, api_key_ref: '' })).toBeNull();
    });
  });
});
