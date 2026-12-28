import { EncryptionService } from '../common/services/encryption.service';
import {
  aiKeyProviderOf,
  resolveConfigApiKey,
  type AiConfigKeySource,
} from './ai-config-security';

/** QUI-1479 — which key a model uses. Every value here is made up. */
describe('resolveConfigApiKey (QUI-1479)', () => {
  const seal = (value: string) => new EncryptionService().encrypt(value);
  const none = () => undefined;
  const model = (over: Partial<AiConfigKeySource> = {}): AiConfigKeySource => ({
    provider: 'Custom',
    sdk_type: 'openai_compatible',
    base_url: 'https://openrouter.ai/api/v1',
    api_key_ref: 'written-key',
    api_key_id: null,
    saved_key: null,
    ...over,
  });
  const saved = (value: string | null, provider = 'openrouter') => ({
    api_key_id: 1,
    saved_key: { id: 1, provider, value_encrypted: value },
  });

  it('keeps an old configuration as it was: written key, then environment', () => {
    const lookup = jest.fn((name: string) =>
      name === 'AI_CUSTOM_API_KEY' ? 'env-key' : undefined,
    );
    expect(
      resolveConfigApiKey({ provider: 'Custom', api_key_ref: 'w' }, lookup),
    ).toBe('w');
    expect(lookup).not.toHaveBeenCalled();
    expect(resolveConfigApiKey({ provider: 'Custom' }, lookup)).toBe('env-key');
    expect(resolveConfigApiKey({}, lookup)).toBe('');
  });

  it('uses the saved key over the written one', () => {
    expect(
      resolveConfigApiKey(model(saved(seal('saved-key'))), none),
    ).toBe('saved-key');
  });

  it('ignores an empty saved key', () => {
    expect(resolveConfigApiKey(model(saved(null)), none)).toBe('written-key');
    expect(
      resolveConfigApiKey(
        model({ ...saved(null), api_key_ref: null }),
        () => 'env-key',
      ),
    ).toBe('env-key');
  });

  it('never sends the key of a provider to another address', () => {
    const value = seal('saved-key');
    for (const base_url of [
      'https://api.openai.com/v1',
      null,
      'https://openrouter.ai.evil.example/api/v1',
      'http://openrouter.ai/api/v1',
    ]) {
      expect(
        resolveConfigApiKey(model({ ...saved(value), base_url }), none),
      ).toBe('written-key');
    }
  });

  it('gives no saved key to a model labelled OpenRouter without address', () => {
    // Its text goes to OpenAI and its images and voice to OpenRouter.
    const value = seal('saved-key');
    for (const provider of ['openai', 'openrouter']) {
      const row = model({
        ...saved(value, provider),
        provider: 'OpenRouter',
        base_url: null,
      });
      expect(resolveConfigApiKey(row, none)).toBe('written-key');
      expect(aiKeyProviderOf(row)).toBeNull();
    }
  });

  it('decides by the address really called when the caller names it', () => {
    const row = model({ ...saved(seal('saved-key')), base_url: null });
    expect(resolveConfigApiKey(row, none, 'https://openrouter.ai')).toBe(
      'saved-key',
    );
  });

  it('falls back to the written key when the saved one cannot be read', () => {
    expect(
      resolveConfigApiKey(model(saved('v2:00:00:00:00')), none),
    ).toBe('written-key');
  });

  it('names the provider by host or, without address, by SDK', () => {
    expect(aiKeyProviderOf({ base_url: 'https://openrouter.ai/api/v1' })).toBe(
      'openrouter',
    );
    expect(aiKeyProviderOf({ sdk_type: 'openai_compatible' })).toBe('openai');
    expect(aiKeyProviderOf({ sdk_type: 'gemini_tts', base_url: ' ' })).toBe(
      'gemini',
    );
    expect(aiKeyProviderOf({ base_url: 'https://example.com' })).toBeNull();
  });
});
