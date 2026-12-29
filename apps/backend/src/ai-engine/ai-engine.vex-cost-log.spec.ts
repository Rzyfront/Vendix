import { readFileSync } from 'fs';
import { resolve } from 'path';
import { AIEngineService, logTokenColumns } from './ai-engine.service';
import { AILoggingService } from './ai-logging.service';
import { OpenAICompatibleProvider } from './providers/openai-compatible.provider';
import { VEX_CONVERSATION_APPLICATIONS } from '../../prisma/seeds/vex-conversation.application';

/** QUI-1474: what each AI call leaves written, and how it asks for its cache. */
const OPENROUTER = 'https://openrouter.ai/api/v1';
const HI = [{ role: 'user' as const, content: 'hola' }];

function provider(baseUrl: string, settings: Record<string, unknown> = {}) {
  const instance = new OpenAICompatibleProvider({
    provider: 'Custom',
    sdkType: 'openai_compatible',
    apiKey: 'test-key',
    modelId: 'test-model',
    baseUrl,
    settings,
  });
  const create = jest.fn().mockResolvedValue({
    provider: 'Proveedor Inventado',
    model: 'test-model',
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 5,
      total_tokens: 105,
      prompt_tokens_details: { cached_tokens: 70 },
    },
  });
  (instance as any).client.chat.completions.create = create;
  return { instance, body: () => create.mock.calls[0][0] };
}

describe('caché y proveedor de una llamada', () => {
  it('manda la clave de sesión a OpenRouter y a nadie más; se puede apagar', async () => {
    const ask = async (url: string, settings = {}) => {
      const { instance, body } = provider(url, settings);
      await instance.chat(HI, { cacheSessionKey: 'k1' });
      return body();
    };
    expect((await ask(OPENROUTER)).session_id).toBe('k1');
    expect(await ask('https://api.openai.com/v1')).not.toHaveProperty(
      'session_id',
    );
    expect(await ask(OPENROUTER, { cache_session: false })).not.toHaveProperty(
      'session_id',
    );
  });

  it('el proveedor fijo está apagado salvo que la configuración lo encienda', async () => {
    const ask = async (fixed_provider?: unknown, options = {}) => {
      const { instance, body } = provider(OPENROUTER, { fixed_provider });
      await instance.chat(HI, { cacheSessionKey: 'k1', ...options });
      return body();
    };
    expect(await ask()).not.toHaveProperty('provider');
    expect(await ask({ order: ['uno'] })).not.toHaveProperty('provider');
    expect(await ask({ enabled: true, order: [] })).not.toHaveProperty(
      'provider',
    );
    const on = await ask({ enabled: true, order: ['uno'] });
    expect(on.provider).toEqual({ order: ['uno'], allow_fallbacks: true });
    expect(on).not.toHaveProperty('session_id');
    // Una llamada con reglas propias (datos sensibles) manda sobre lo fijo.
    expect(
      (
        await ask(
          { enabled: true, order: ['uno'] },
          { providerPreferences: { data_collection: 'deny' } },
        )
      ).provider,
    ).toEqual({ data_collection: 'deny' });
  });

  it('devuelve quién atendió y cuánto salió de la caché, sin tocar el total', async () => {
    const response = await provider(OPENROUTER).instance.chat(HI);
    expect(response.served_by).toBe('Proveedor Inventado');
    expect(response.usage).toMatchObject({
      promptTokens: 100,
      totalTokens: 105,
      cachedPromptTokens: 70,
    });
  });

  it('las columnas separan lo cobrado completo de lo que salió de la caché', () => {
    const base = { promptTokens: 100, completionTokens: 5, totalTokens: 105 };
    expect(logTokenColumns({ ...base, cachedPromptTokens: 70 })).toEqual({
      prompt_tokens: 30,
      completion_tokens: 5,
      cache_read_tokens: 70,
      cache_creation_tokens: 0,
    });
    // Ya venía separado (Vex, Anthropic): no se resta dos veces.
    expect(
      logTokenColumns({ ...base, promptTokens: 30, cacheReadTokens: 70 }),
    ).toMatchObject({ prompt_tokens: 30, cache_read_tokens: 70 });
    expect(logTokenColumns(undefined)).toMatchObject({ prompt_tokens: 0 });
  });
});

describe('costo de la voz', () => {
  const flush = () => new Promise((r) => setImmediate(r));
  function engine(settings?: Record<string, unknown>, lookup?: jest.Mock) {
    const logging = {
      calculateCost: jest.fn((_s, _p, _c, _r, _w, cost) => cost ?? 0),
      logRequest: jest.fn().mockResolvedValue(9),
      completeCost: jest.fn().mockResolvedValue(undefined),
    };
    const service = new AIEngineService(
      {} as any,
      { get: jest.fn() } as any,
      { on: jest.fn() } as any,
      logging as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
    );
    const speaker = {
      generateSpeech: jest.fn().mockResolvedValue({
        success: true,
        audio: 'AAAA',
        generationId: 'gen-1',
      }),
      ...(lookup ? { lookupGenerationCost: lookup } : {}),
    };
    jest
      .spyOn(service as any, 'resolveApplicationExecution')
      .mockResolvedValue({
        app: { key: 'voz', prompt_template: 'x'.repeat(500) },
        provider: speaker,
        configId: 5,
      });
    jest
      .spyOn(service as any, 'consumeSubscriptionQuota')
      .mockResolvedValue(undefined);
    if (settings) (service as any).configSettings.set(5, settings);
    return { service, logging };
  }

  it('con tarifa por caracteres lo escribe de una vez', async () => {
    const lookup = jest.fn();
    const { service, logging } = engine(
      { pricing: { speech_per_1k_chars: 0.02 } },
      lookup,
    );
    await service.runSpeech('voz');
    expect(logging.logRequest.mock.calls[0][0].cost_usd).toBeCloseTo(0.01);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('sin tarifa entrega el audio y completa el costo después', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const lookup = jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ cost: 0.003, served_by: 'Voz Inventada' });
      const { service, logging } = engine(undefined, lookup);
      const spoken = await service.runSpeech('voz');
      expect(spoken.success).toBe(true);
      expect(lookup).not.toHaveBeenCalled();
      await flush();
      await jest.advanceTimersByTimeAsync(12_000);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(logging.completeCost).toHaveBeenCalledWith(9, {
        cost_usd: 0.003,
        provider: 'Voz Inventada',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('completeCost solo llena una fila que sigue sin costo y nunca lanza', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = new AILoggingService(
      { ai_engine_logs: { updateMany } } as any,
      {} as any,
    );
    await service.completeCost(9, { cost_usd: 0.003 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 9, cost_usd: 0 },
      data: { cost_usd: 0.003 },
    });
    updateMany.mockRejectedValue(new Error('db'));
    await expect(
      service.completeCost(9, { cost_usd: 1 }),
    ).resolves.toBeUndefined();
  });

  it('pregunta el costo a OpenRouter y a ningún otro', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { total_cost: 0.004, provider_name: 'Voz Inventada' },
      }),
    } as any);
    try {
      expect(
        await provider(OPENROUTER).instance.lookupGenerationCost('gen/1'),
      ).toEqual({ cost: 0.004, served_by: 'Voz Inventada' });
      expect(String(fetchMock.mock.calls[0][0])).toContain(
        '/generation?id=gen%2F1',
      );
      expect(
        await provider(
          'https://api.openai.com/v1',
        ).instance.lookupGenerationCost('g'),
      ).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('título y resumen de Vex', () => {
  const sql = readFileSync(
    resolve(
      __dirname,
      '../../prisma/migrations/20270622091000_vex_title_and_summary_apps/migration.sql',
    ),
    'utf8',
  );

  it.each(VEX_CONVERSATION_APPLICATIONS)(
    '$key: la semilla y la migración crean lo mismo',
    (app) => {
      for (const text of [app.name, app.description, app.key])
        expect(sql).toContain(`'${text}'`);
      for (const prompt of [app.system_prompt, app.prompt_template])
        expect(sql).toContain(`$prompt$${prompt}$prompt$`);
      expect(sql).toContain(
        `${app.temperature}, ${app.max_tokens}, '${app.output_format}'`,
      );
      expect(sql).toContain(JSON.stringify(app.metadata));
    },
  );

  it('no pisa una app existente y usa el modelo que ya tiene Vex', () => {
    expect(sql.match(/^ON CONFLICT \("key"\) DO NOTHING;/gm)).toHaveLength(2);
    expect(sql.match(/src\."key" = 'vex_assistant'/g)).toHaveLength(2);
  });
});
