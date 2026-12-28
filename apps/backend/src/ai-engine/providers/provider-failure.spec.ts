import {
  classifyProviderFailure,
  failureCauseOf,
  formatFailureCause,
  isPlanRefusal,
  providerFailureMetadata,
  withFailureCause,
} from './provider-failure';
import { OpenAICompatibleProvider } from './openai-compatible.provider';
import { AnthropicCompatibleProvider } from './anthropic-compatible.provider';

describe('D0 provider failure metadata without another retry layer', () => {
  it.each([
    { status: 503 },
    { code: 'ETIMEDOUT' },
    { name: 'APIConnectionError' },
  ])('classifies structured transient %j', (error) => {
    expect(providerFailureMetadata(error)).toEqual({
      error_code: 'PROVIDER_TRANSIENT',
      retryable: true,
    });
  });

  it('a 429 stays transient and is flagged rate_limited (QUI-1020)', () => {
    expect(providerFailureMetadata({ status: 429 })).toEqual({
      error_code: 'PROVIDER_TRANSIENT',
      retryable: true,
      failure_reason: 'rate_limited',
    });
  });

  it.each([
    { status: 402, message: 'Insufficient Balance' },
    { status: 429, code: 'insufficient_quota', message: 'You exceeded your current quota' },
    {
      status: 400,
      message:
        'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.',
    },
  ])('a spent balance is final, never retried: %j (QUI-1020)', (error) => {
    expect(providerFailureMetadata(error)).toEqual({
      error_code: 'PROVIDER_FAILURE',
      retryable: false,
      failure_reason: 'credits',
    });
  });
  it('does not infer a retry from arbitrary error prose or retry a provider auth failure', () => {
    expect(
      providerFailureMetadata({ status: 401, message: '503 timeout' }),
    ).toEqual({ error_code: 'PROVIDER_FAILURE', retryable: false });
  });

  it.each(['openai', 'anthropic'])(
    '%s chat preserves actual transport classification and makes only one SDK dispatch here',
    async (family) => {
      const provider =
        family === 'openai'
          ? new OpenAICompatibleProvider({
              provider: 'OpenAI',
              sdkType: 'openai_compatible',
              apiKey: 'qa-key',
              modelId: 'qa',
            })
          : new AnthropicCompatibleProvider({
              provider: 'Anthropic',
              sdkType: 'anthropic_compatible',
              apiKey: 'qa-key',
              modelId: 'qa',
            });
      const create = jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('temporary'), { status: 429 }),
        );
      if (family === 'openai')
        (provider as any).client.chat.completions.create = create;
      else (provider as any).client.messages.create = create;
      const response = await provider.chat([
        { role: 'user', content: 'consulta QA' },
      ]);
      expect(response).toMatchObject({
        success: false,
        error_code: 'PROVIDER_TRANSIENT',
        retryable: true,
      });
      expect(create).toHaveBeenCalledTimes(1);
    },
  );
});

describe('safe cause of a failure (QUI-1478)', () => {
  it.each([
    [{ status: 401, message: 'sk-secret' }, 'credentials_rejected:401'],
    [{ status: 402 }, 'credits_exhausted:402'],
    [
      { status: 403, error: { metadata: { limit_source: 'key' } } },
      'credits_exhausted:403',
    ],
    [{ status: 403 }, 'request_rejected:403'],
    [{ status: 429 }, 'rate_limited:429'],
    [{ status: 503 }, 'provider_unavailable:503'],
    [{ name: 'APIConnectionTimeoutError' }, 'provider_timeout'],
    [{ cause: { code: 'ECONNREFUSED' } }, 'provider_unreachable'],
    [new Error('private text sk-secret'), 'provider_error'],
  ])('%j → %s', (error, expected) => {
    expect(formatFailureCause(classifyProviderFailure(error))).toBe(expected);
  });

  it('survives a spread and never travels in JSON', () => {
    const failed = withFailureCause({ success: false }, { status: 401 });
    expect(failureCauseOf({ ...failed })).toEqual({
      code: 'credentials_rejected',
      status: 401,
    });
    expect(JSON.stringify(failed)).toBe('{"success":false}');
  });

  it('a plan limit is told apart from a failure', () => {
    expect(isPlanRefusal('SUBSCRIPTION_005')).toBe(true);
    expect(isPlanRefusal('AI_POOL_EXHAUSTED')).toBe(true);
    expect(isPlanRefusal('SUBSCRIPTION_INTERNAL_ERROR')).toBe(false);
    expect(isPlanRefusal('credentials_rejected')).toBe(false);
  });
});
