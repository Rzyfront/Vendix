import {
  OpenAICompatibleProvider,
  isOpenRouterProviderConfig,
} from './openai-compatible.provider';
import { AIProviderConfig } from '../interfaces/ai-provider.interface';

/**
 * Importador universal §3.4 regla 10 / §8.2 (u1-02, D14): the server-only
 * `providerPreferences` option is serialized as the OpenRouter `provider`
 * object of `chat()`/`chatStream()` only when the call carries it AND the
 * config is OpenRouter. Without the option, or with any other provider, the
 * body is byte for byte today's body; `settings.provider_preferences` (video,
 * image, rerank) is never reused here.
 */
const MESSAGES = [{ role: 'user' as const, content: 'lee la factura' }];
const DENY = { data_collection: 'deny' };

function build(
  baseUrl: string,
  opts: { provider?: string; settings?: Record<string, unknown> } = {},
): OpenAICompatibleProvider {
  const config: AIProviderConfig = {
    provider: opts.provider ?? 'Custom',
    sdkType: 'openai_compatible',
    apiKey: 'test-key',
    modelId: 'test-model',
    baseUrl,
    settings: opts.settings ?? {},
  };
  return new OpenAICompatibleProvider(config);
}

function stubChat(provider: OpenAICompatibleProvider): jest.Mock {
  const create = jest.fn().mockResolvedValue({
    choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
    model: 'test-model',
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  (provider as any).client.chat.completions.create = create;
  return create;
}

function stubStream(provider: OpenAICompatibleProvider): jest.Mock {
  const create = jest.fn().mockImplementation(async () =>
    (async function* () {
      yield {
        model: 'test-model',
        choices: [{ delta: { content: 'hola' }, finish_reason: 'stop' }],
      };
    })(),
  );
  (provider as any).client.chat.completions.create = create;
  return create;
}

const bodyOf = (create: jest.Mock, n = 0) => create.mock.calls[n][0];

async function drain(gen: AsyncGenerator<unknown>): Promise<void> {
  for await (const _chunk of gen) {
    // consume
  }
}

describe('OpenAICompatibleProvider providerPreferences (u1-02, D14)', () => {
  const OPENROUTER = 'https://openrouter.ai/api/v1';
  const DIRECT = 'https://api.openai.com/v1';

  it('(g) sin la opción, el cuerpo de chat() es idéntico al de hoy y sin provider', async () => {
    const provider = build(OPENROUTER);
    const create = stubChat(provider);

    await provider.chat(MESSAGES, { temperature: 0, maxTokens: 50 });
    await provider.chat(MESSAGES, {
      temperature: 0,
      maxTokens: 50,
      providerPreferences: undefined,
    });

    expect(bodyOf(create)).not.toHaveProperty('provider');
    expect(JSON.stringify(bodyOf(create, 1))).toBe(JSON.stringify(bodyOf(create)));
    expect(Object.keys(bodyOf(create))).toEqual([
      'model',
      'messages',
      'temperature',
      'max_tokens',
    ]);
  });

  it('(g) sin la opción y con settings.provider_preferences en la config, chat() no lo reutiliza', async () => {
    const plain = build(OPENROUTER);
    const withSettings = build(OPENROUTER, {
      settings: { provider_preferences: { order: ['openai'], data_collection: 'allow' } },
    });
    const a = stubChat(plain);
    const b = stubChat(withSettings);

    await plain.chat(MESSAGES, { temperature: 0 });
    await withSettings.chat(MESSAGES, { temperature: 0 });

    expect(bodyOf(b)).not.toHaveProperty('provider');
    expect(JSON.stringify(bodyOf(b))).toBe(JSON.stringify(bodyOf(a)));
  });

  it('con {data_collection: deny} y config OpenRouter, chat() lleva provider.data_collection = deny', async () => {
    const provider = build(OPENROUTER, {
      settings: { provider_preferences: { order: ['openai'] } },
    });
    const create = stubChat(provider);

    await provider.chat(MESSAGES, { temperature: 0, providerPreferences: DENY });

    expect(bodyOf(create).provider).toEqual({ data_collection: 'deny' });
    expect(bodyOf(create)).not.toHaveProperty('providerPreferences');
  });

  it('OpenRouter por nombre de proveedor (base_url propia) también lo serializa', async () => {
    const provider = build('https://gateway.example.com/v1', {
      provider: 'OpenRouter',
    });
    const create = stubChat(provider);

    await provider.chat(MESSAGES, { providerPreferences: DENY });

    expect(bodyOf(create).provider).toEqual({ data_collection: 'deny' });
  });

  it('(g) config no OpenRouter + {data_collection: deny} → cuerpo sin provider, idéntico al de hoy', async () => {
    const provider = build(DIRECT, { provider: 'OpenAI' });
    const create = stubChat(provider);

    await provider.chat(MESSAGES, { temperature: 0 });
    await provider.chat(MESSAGES, { temperature: 0, providerPreferences: DENY });

    expect(bodyOf(create, 1)).not.toHaveProperty('provider');
    expect(JSON.stringify(bodyOf(create, 1))).toBe(JSON.stringify(bodyOf(create)));
  });

  it('una preferencia vacía no agrega provider', async () => {
    const provider = build(OPENROUTER);
    const create = stubChat(provider);

    await provider.chat(MESSAGES, { providerPreferences: {} });

    expect(bodyOf(create)).not.toHaveProperty('provider');
  });

  it('chatStream(): con la opción y OpenRouter lleva provider; sin ella o sin OpenRouter, el cuerpo de hoy', async () => {
    const openrouter = build(OPENROUTER);
    const a = stubStream(openrouter);
    await drain(openrouter.chatStream(MESSAGES, { temperature: 0 }));
    await drain(
      openrouter.chatStream(MESSAGES, { temperature: 0, providerPreferences: DENY }),
    );
    expect(bodyOf(a)).not.toHaveProperty('provider');
    expect(bodyOf(a, 1).provider).toEqual({ data_collection: 'deny' });
    const { provider: _p, ...rest } = bodyOf(a, 1);
    expect(JSON.stringify(rest)).toBe(JSON.stringify(bodyOf(a)));

    const direct = build(DIRECT, { provider: 'OpenAI' });
    const b = stubStream(direct);
    await drain(direct.chatStream(MESSAGES, { temperature: 0 }));
    await drain(direct.chatStream(MESSAGES, { temperature: 0, providerPreferences: DENY }));
    expect(JSON.stringify(bodyOf(b, 1))).toBe(JSON.stringify(bodyOf(b)));
  });
});

describe('isOpenRouterProviderConfig (u1-02, §8.2)', () => {
  const FIXTURE: Array<{ provider: string; base_url: string | null }> = [
    { provider: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1' },
    { provider: 'Custom', base_url: 'https://openrouter.ai/api/v1' },
    { provider: 'openrouter-prod', base_url: 'https://gateway.example.com/v1' },
    { provider: 'OpenAI', base_url: 'https://api.openai.com/v1' },
    { provider: 'DeepSeek', base_url: 'https://api.deepseek.com' },
    { provider: 'Ollama', base_url: null },
    { provider: 'Custom', base_url: '  https://openrouter.ai/api/v1  ' },
  ];

  it.each(FIXTURE)(
    'da el mismo resultado que el método privado para %o',
    ({ provider, base_url }) => {
      const instance = build(base_url ?? '', { provider });
      const method = (instance as any).isOpenRouterConfig() as boolean;

      expect(isOpenRouterProviderConfig({ provider, base_url })).toBe(method);
    },
  );

  it('OpenRouter → true; endpoint compatible directo → false', () => {
    expect(
      isOpenRouterProviderConfig({
        provider: 'OpenRouter',
        base_url: 'https://openrouter.ai/api/v1',
      }),
    ).toBe(true);
    expect(
      isOpenRouterProviderConfig({
        provider: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
      }),
    ).toBe(false);
  });
});
