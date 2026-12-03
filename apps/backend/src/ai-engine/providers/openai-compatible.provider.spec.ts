import {
  OpenAICompatibleProvider,
  providerReportedCost,
} from './openai-compatible.provider';
import {
  AIModelType,
  AIProviderConfig,
} from '../interfaces/ai-provider.interface';

describe('OpenAICompatibleProvider', () => {
  const buildProvider = (
    baseUrl: string,
    settings: Record<string, any> = {},
  ): OpenAICompatibleProvider => {
    const config: AIProviderConfig = {
      provider: 'Custom',
      sdkType: 'openai_compatible',
      apiKey: 'test-key',
      modelId: 'test-model',
      baseUrl,
      settings,
    };

    return new OpenAICompatibleProvider(config);
  };

  it('ignores deferredTools: same payload with or without the catalog (F7)', async () => {
    const provider = buildProvider('https://openrouter.ai/api/v1');
    const create = jest.fn().mockResolvedValue({
      choices: [{ message: { content: 'hola' }, finish_reason: 'stop' }],
      model: 'test-model',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    (provider as any).client.chat.completions.create = create;
    const tool = (name: string) => ({
      type: 'function' as const,
      function: { name, description: name, parameters: { type: 'object' } },
    });
    const base = {
      agenticStream: true,
      tools: [tool('core_a'), tool('search_tools')],
      toolCachePrefix: 2,
      tool_choice: 'auto' as const,
    };
    const messages = [{ role: 'user' as const, content: 'hola' }];

    await provider.chat(messages, base);
    await provider.chat(messages, {
      ...base,
      deferredTools: [tool('core_a'), tool('search_tools'), tool('z_deferred')],
    });

    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(JSON.stringify(create.mock.calls[1][0])).not.toMatch(
      /defer_loading|z_deferred|deferredTools/,
    );
  });

  describe('responseSchema (ai-ingest, opt-in por config)', () => {
    const rs = {
      name: 'rows',
      schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    };
    const reply = () =>
      jest.fn().mockResolvedValue({
        choices: [{ message: { content: '{}' }, finish_reason: 'length' }],
        model: 'test-model',
      });

    it('sin supports_json_schema no manda nada nuevo', async () => {
      const provider = buildProvider('https://openrouter.ai/api/v1');
      const create = reply();
      (provider as any).client.chat.completions.create = create;

      const res = await provider.chat([{ role: 'user', content: 'x' }], { responseSchema: rs });

      expect(create.mock.calls[0][0]).not.toHaveProperty('response_format');
      expect(res.finish_reason).toBe('length');
    });

    it('con supports_json_schema manda json_schema estricto', async () => {
      const provider = buildProvider('https://openrouter.ai/api/v1', { supports_json_schema: true });
      const create = reply();
      (provider as any).client.chat.completions.create = create;

      await provider.chat([{ role: 'user', content: 'x' }], { responseSchema: rs });

      expect(create.mock.calls[0][0].response_format).toEqual({
        type: 'json_schema',
        json_schema: { name: 'rows', strict: true, schema: rs.schema },
      });
    });
  });

  it('keeps the configured base URL trimmed but otherwise unchanged', () => {
    const provider = buildProvider('  https://api.example.com/v1/responses/  ');

    expect((provider as any).config.baseUrl).toBe(
      'https://api.example.com/v1/responses/',
    );
  });

  it('derives the SDK base URL from a full chat completions endpoint', () => {
    const provider = buildProvider(
      'https://openrouter.ai/api/v1/chat/completions/',
    );

    expect((provider as any).client.baseURL).toBe(
      'https://openrouter.ai/api/v1',
    );
    expect(
      (provider as any).toOpenAIClientBaseUrl((provider as any).config.baseUrl),
    ).toBe('https://openrouter.ai/api/v1');
  });

  it('derives the SDK base URL from non-chat endpoint URLs', () => {
    const provider = buildProvider('https://openrouter.ai/api/v1/embeddings/');

    expect((provider as any).client.baseURL).toBe(
      'https://openrouter.ai/api/v1',
    );
    expect(
      (provider as any).toApiRootBaseUrl((provider as any).config.baseUrl),
    ).toBe('https://openrouter.ai/api/v1');
  });

  it('builds capability endpoint URLs from the configured API root', () => {
    const provider = buildProvider(
      'https://openrouter.ai/api/v1/chat/completions',
    );

    expect((provider as any).buildProviderUrl('/videos')).toBe(
      'https://openrouter.ai/api/v1/videos',
    );
    expect((provider as any).buildProviderUrl('/audio/speech')).toBe(
      'https://openrouter.ai/api/v1/audio/speech',
    );
  });

  it('leaves SDK base URLs unchanged when no endpoint suffix is present', () => {
    const provider = buildProvider('https://openrouter.ai/api/v1');

    expect(
      (provider as any).toOpenAIClientBaseUrl((provider as any).config.baseUrl),
    ).toBe('https://openrouter.ai/api/v1');
  });

  it('does not treat every OpenRouter text model as image generation', () => {
    const provider = buildProvider('https://openrouter.ai/api/v1');

    expect((provider as any).getModelType()).toBe('text');
    expect((provider as any).usesChatModalitiesImageGeneration()).toBe(false);
  });

  it('uses chat modalities for OpenRouter image model configs', () => {
    const provider = buildProvider('https://openrouter.ai/api/v1', {
      model_type: 'image',
    });

    expect((provider as any).getModelType()).toBe('image');
    expect((provider as any).usesChatModalitiesImageGeneration()).toBe(true);
  });

  it('returns a failed image response when chat-modalities image generation rejects', async () => {
    const provider = buildProvider('https://openrouter.ai/api/v1', {
      model_type: 'image',
    });
    jest
      .spyOn((provider as any).client.chat.completions, 'create')
      .mockRejectedValueOnce(new Error('User not found'));

    const response = await provider.generateImage('connection test');

    expect(response).toMatchObject({
      success: false,
      error: 'User not found',
    });
  });

  it('keeps explicit image generation settings compatible with existing configs', () => {
    const provider = buildProvider('https://openrouter.ai/api/v1', {
      image_generation_mode: 'chat_completions',
    });

    expect((provider as any).getModelType()).toBe('image');
    expect((provider as any).usesChatModalitiesImageGeneration()).toBe(true);
  });

  it('lets explicit text model type override stale image settings', () => {
    const provider = buildProvider('https://openrouter.ai/api/v1', {
      model_type: 'text',
      image_generation_mode: 'chat_completions',
      modalities: ['image'],
    });

    expect((provider as any).getModelType()).toBe('text');
    expect((provider as any).usesChatModalitiesImageGeneration()).toBe(false);
  });

  it('uses the video endpoint for video model configs', async () => {
    const provider = buildProvider('https://openrouter.ai/api/v1', {
      model_type: 'video',
    });
    const postJson = jest.spyOn(provider as any, 'postJson').mockResolvedValue({
      id: 'job-1',
      polling_url: 'https://openrouter.ai/api/v1/videos/job-1',
      status: 'pending',
      generation_id: 'gen-1',
    });

    const response = await provider.generateVideo('mountain sunset');

    expect(postJson).toHaveBeenCalledWith(
      '/videos',
      expect.objectContaining({
        model: 'test-model',
        prompt: 'mountain sunset',
      }),
    );
    expect(response).toMatchObject({
      success: true,
      id: 'job-1',
      status: 'pending',
    });
  });

  it('uses the rerank endpoint for rerank model configs', async () => {
    const provider = buildProvider('https://openrouter.ai/api/v1', {
      model_type: 'rerank',
    });
    const postJson = jest.spyOn(provider as any, 'postJson').mockResolvedValue({
      id: 'rerank-1',
      model: 'test-model',
      results: [
        {
          index: 0,
          relevance_score: 0.98,
          document: { text: 'Paris is the capital of France.' },
        },
      ],
    });

    const response = await provider.rerank({
      query: 'capital of France',
      documents: ['Paris is the capital of France.'],
    });

    expect(postJson).toHaveBeenCalledWith(
      '/rerank',
      expect.objectContaining({
        model: 'test-model',
        query: 'capital of France',
      }),
    );
    expect(response.results?.[0]).toEqual({
      index: 0,
      relevanceScore: 0.98,
      text: 'Paris is the capital of France.',
    });
  });

  describe('transcribeAudio', () => {
    const originalFetch = global.fetch;
    let fetchMock: jest.Mock;

    beforeEach(() => {
      fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ text: 'cuántas ventas tuve hoy' }),
      });
      global.fetch = fetchMock as any;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    // wav is what the super-admin test button sends; webm is what the browser
    // records. Both must reach the endpoint as a file part.
    const silentWavBase64 = Buffer.from('RIFFfake').toString('base64');

    it('sends multipart with a file part to an OpenAI-style host', async () => {
      const provider = buildProvider('https://api.openai.com/v1');

      const response = await provider.transcribeAudio({
        inputAudio: { data: silentWavBase64, format: 'wav' },
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');

      // OpenAI refuses a JSON body here with a 400 naming the missing `file`
      // field. OpenRouter is the opposite — see the JSON branch below.
      expect(init.body).toBeInstanceOf(FormData);
      expect(typeof init.body).not.toBe('string');

      const form = init.body as FormData;
      expect(form.get('model')).toBe('test-model');

      const file = form.get('file') as Blob & { name?: string };
      expect(file).toBeInstanceOf(Blob);
      expect(file.type).toBe('audio/wav');
      // The extension is load-bearing: the API sniffs the filename to pick a
      // decoder and refuses a container it cannot name.
      expect((file as any).name).toBe('audio.wav');

      expect(response.success).toBe(true);
      expect(response.text).toBe('cuántas ventas tuve hoy');
    });

    it('lets fetch own the Content-Type so the boundary matches the body', async () => {
      const provider = buildProvider('https://api.openai.com/v1');

      await provider.transcribeAudio({
        inputAudio: { data: silentWavBase64, format: 'webm' },
      });

      const [, init] = fetchMock.mock.calls[0];
      // Setting it by hand produces a body the server cannot split, because the
      // boundary token would not match the one FormData generated.
      expect(init.headers['Content-Type']).toBeUndefined();
      expect(init.headers.Authorization).toBe('Bearer test-key');
    });

    it('maps the container to a MIME type and falls back honestly', async () => {
      const provider = buildProvider('https://api.openai.com/v1');
      const mime = (format: string) =>
        (provider as any).audioMimeType(format) as string;

      expect(mime('webm')).toBe('audio/webm');
      expect(mime('mp3')).toBe('audio/mpeg');
      expect(mime('m4a')).toBe('audio/mp4');
      // A wrong specific type is worse than a vague one: it makes the server
      // pick a decoder instead of sniffing.
      expect(mime('aiff')).toBe('application/octet-stream');
    });

    it('forwards language and temperature as form fields when set', async () => {
      const provider = buildProvider('https://api.openai.com/v1');

      await provider.transcribeAudio({
        inputAudio: { data: silentWavBase64, format: 'webm' },
        language: 'es',
        temperature: 0,
      });

      const form = fetchMock.mock.calls[0][1].body as FormData;
      expect(form.get('language')).toBe('es');
      // Zero is a legitimate temperature meaning "most deterministic"; a
      // truthiness check here would drop it.
      expect(form.get('temperature')).toBe('0');
    });

    it('omits language and temperature when neither is configured', async () => {
      const provider = buildProvider('https://api.openai.com/v1');

      await provider.transcribeAudio({
        inputAudio: { data: silentWavBase64, format: 'webm' },
      });

      const form = fetchMock.mock.calls[0][1].body as FormData;
      expect(form.get('language')).toBeNull();
      expect(form.get('temperature')).toBeNull();
    });

    it('reports a provider error as data rather than throwing', async () => {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => 'Invalid file format',
        json: async () => ({ error: { message: 'Invalid file format' } }),
        headers: new Map(),
      });
      const provider = buildProvider('https://api.openai.com/v1');

      const response = await provider.transcribeAudio({
        inputAudio: { data: silentWavBase64, format: 'webm' },
      });

      expect(response.success).toBe(false);
      expect(response.error).toBeTruthy();
    });

    it('treats a response without text as a failure', async () => {
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      const provider = buildProvider('https://api.openai.com/v1');

      const response = await provider.transcribeAudio({
        inputAudio: { data: silentWavBase64, format: 'webm' },
      });

      expect(response.success).toBe(false);
      expect(response.error).toBe(
        'Transcription model returned no text (response fields: none)',
      );
    });

    it('reads an empty JSON body as no text rather than crashing on it', async () => {
      // `null` is valid JSON and some gateways answer it on an empty result.
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => null });
      const provider = buildProvider('https://api.openai.com/v1');

      const response = await provider.transcribeAudio({
        inputAudio: { data: silentWavBase64, format: 'webm' },
      });

      expect(response.success).toBe(false);
      expect(response.error).toBe(
        'Transcription model returned no text (response fields: none)',
      );
      // Not a TypeError leaking through the catch.
      expect(response.error).not.toContain('Cannot read');
    });

    it('names the response fields when the text is somewhere we do not read', async () => {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ transcript: 'hola', duration: 1.2 }),
      });
      const provider = buildProvider('https://api.openai.com/v1');

      const response = await provider.transcribeAudio({
        inputAudio: { data: silentWavBase64, format: 'webm' },
      });

      expect(response.success).toBe(false);
      // Keys only. The transcript is the merchant's own speech and must not
      // end up in an error string, a log line, or a super-admin screen.
      expect(response.error).toBe(
        'Transcription model returned no text (response fields: transcript, duration)',
      );
      expect(response.error).not.toContain('hola');
    });

    /**
     * OpenRouter takes JSON here, not multipart. Sending it a `file` part is
     * what made every OpenRouter transcription fail while the configuration
     * itself — model id, endpoint, key — was correct.
     */
    describe('OpenRouter JSON contract', () => {
      it('sends base64 audio inline as JSON instead of a file part', async () => {
        const provider = buildProvider('https://openrouter.ai/api/v1');

        const response = await provider.transcribeAudio({
          inputAudio: { data: silentWavBase64, format: 'wav' },
        });

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://openrouter.ai/api/v1/audio/transcriptions');

        expect(init.body).not.toBeInstanceOf(FormData);
        expect(typeof init.body).toBe('string');
        expect(JSON.parse(init.body)).toEqual({
          model: 'test-model',
          input_audio: { data: silentWavBase64, format: 'wav' },
        });

        // JSON needs the header multipart must not carry.
        expect(init.headers['Content-Type']).toBe('application/json');
        expect(init.headers.Authorization).toBe('Bearer test-key');
        expect(response.success).toBe(true);
      });

      it('branches on the provider name too, not only on the base URL', async () => {
        const config: AIProviderConfig = {
          provider: 'OpenRouter',
          sdkType: 'openai_compatible',
          apiKey: 'test-key',
          modelId: 'openai/gpt-transcribe',
          // A gateway fronting OpenRouter under another host still speaks its
          // dialect, so the provider name has to be enough on its own.
          baseUrl: 'https://gateway.internal/v1',
          settings: {},
        };

        await new OpenAICompatibleProvider(config).transcribeAudio({
          inputAudio: { data: silentWavBase64, format: 'webm' },
        });

        const [, init] = fetchMock.mock.calls[0];
        expect(typeof init.body).toBe('string');
        expect(JSON.parse(init.body).model).toBe('openai/gpt-transcribe');
      });

      it('carries language and temperature as JSON fields, keeping zero', async () => {
        const provider = buildProvider('https://openrouter.ai/api/v1');

        await provider.transcribeAudio({
          inputAudio: { data: silentWavBase64, format: 'webm' },
          language: 'es',
          temperature: 0,
        });

        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.language).toBe('es');
        expect(body.temperature).toBe(0);
      });

      it('omits language and temperature rather than sending nulls', async () => {
        const provider = buildProvider('https://openrouter.ai/api/v1');

        await provider.transcribeAudio({
          inputAudio: { data: silentWavBase64, format: 'webm' },
        });

        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect('language' in body).toBe(false);
        expect('temperature' in body).toBe(false);
      });

      it('defaults a missing container to webm without inventing a file name', async () => {
        const provider = buildProvider('https://openrouter.ai/api/v1');

        await provider.transcribeAudio({
          inputAudio: { data: silentWavBase64, format: '' },
        });

        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.input_audio.format).toBe('webm');
      });
    });
  });

  describe('model type resolution', () => {
    const withType = (
      modelType: AIModelType | undefined,
      settings: Record<string, any> = {},
    ) =>
      new OpenAICompatibleProvider({
        provider: 'OpenAI',
        sdkType: 'openai_compatible',
        apiKey: 'test-key',
        modelId: 'gpt-4o-mini-transcribe',
        baseUrl: 'https://api.openai.com/v1',
        modelType,
        settings,
      });

    // The defect this closes: the column was the only field the superadmin form
    // writes, and the provider only read `settings.model_type`. Every audio
    // configuration therefore resolved to `text`, so its connection test called
    // `/chat/completions` with an audio model and came back "Model <id> does not
    // exist" — a message that blames the model for an endpoint fault.
    it('reads the model type from the column when settings do not carry it', () => {
      expect((withType('transcription') as any).getModelType()).toBe(
        'transcription',
      );
      expect((withType('speech') as any).getModelType()).toBe('speech');
    });

    it('lets an explicit settings override win over the column', () => {
      expect(
        (withType('speech', { model_type: 'text' }) as any).getModelType(),
      ).toBe('text');
    });

    it('still infers image from settings when the column holds its default', () => {
      expect(
        (
          withType('text', { image_model: 'gpt-image-1' }) as any
        ).getModelType(),
      ).toBe('image');
    });

    it('falls back to text when neither source says anything', () => {
      expect((withType(undefined) as any).getModelType()).toBe('text');
    });
  });

  describe('audio failure diagnostics', () => {
    const audioProvider = (baseUrl: string, apiKey = 'test-key') =>
      new OpenAICompatibleProvider({
        provider: 'Custom',
        sdkType: 'openai_compatible',
        apiKey,
        modelId: 'whisper-1',
        baseUrl,
        modelType: 'transcription',
        settings: {},
      });

    it('names the host and endpoint instead of the model on a 404', () => {
      const message = (
        audioProvider('https://openrouter.ai/api/v1') as any
      ).describeAudioFailure('/audio/transcriptions', '404 Not Found');

      expect(message).toContain('openrouter.ai');
      expect(message).toContain('/audio/transcriptions');
      expect(message).toContain('not its model');
    });

    it('leaves a genuine model error untouched', () => {
      const original = 'The model `whisper-9` does not exist';
      const message = (
        audioProvider('https://api.openai.com/v1') as any
      ).describeAudioFailure('/audio/transcriptions', original);

      expect(message).toBe(original);
    });

    // This provider cannot be constructed without a key — the OpenAI SDK throws
    // on an empty one — so a "no API key" message cannot live at this layer. It
    // belongs to `AIEngineService.describeInitFailure`, which is the only place
    // that observes the failed construction. Asserted here so the constraint is
    // not rediscovered by moving the check back down.
    it('refuses to construct without a key', () => {
      expect(() => audioProvider('https://api.openai.com/v1', '')).toThrow();
    });

    /**
     * The production row that motivated this: `openai/gpt-transcribe` saved
     * with model type `speech`. OpenRouter answered "Model openai/gpt-transcribe
     * does not exist", which is true of its *speech* catalog and false of the
     * model, so the operator kept editing the model id and the endpoint — the
     * two fields that were already right.
     */
    describe('capability mismatch', () => {
      const typed = (modelId: string, modelType: AIModelType) =>
        new OpenAICompatibleProvider({
          provider: 'Custom',
          sdkType: 'openai_compatible',
          apiKey: 'test-key',
          modelId,
          baseUrl: 'https://openrouter.ai/api/v1',
          modelType,
          settings: {},
        });

      it('points at the model type when a transcription model is tested as speech', () => {
        const message = (
          typed('openai/gpt-transcribe', 'speech') as any
        ).describeAudioFailure(
          '/audio/speech',
          'Model openai/gpt-transcribe does not exist',
        );

        expect(message).toContain('model type to transcription');
        expect(message).toContain('the model id and the endpoint are fine');
        // The provider's own words stay in, so the operator can still match the
        // message to what the dashboard shows.
        expect(message).toContain('does not exist');
      });

      it('points the other way for a speech model tested as transcription', () => {
        const message = (
          typed('some-vendor/tts-1', 'transcription') as any
        ).describeAudioFailure(
          '/audio/transcriptions',
          'Unknown model: some-vendor/tts-1',
        );

        expect(message).toContain('model type to speech');
      });

      it('stays quiet when the model id gives no such signal', () => {
        const original = 'Model acme/omni-7 does not exist';
        const message = (
          typed('acme/omni-7', 'speech') as any
        ).describeAudioFailure('/audio/speech', original);

        // No guessing: an id that names no capability gets the provider's
        // message verbatim rather than an invented explanation.
        expect(message).toBe(original);
      });

      it('does not fire when the model matches the endpoint it was sent to', () => {
        const original = 'Model openai/gpt-transcribe does not exist';
        const message = (
          typed('openai/gpt-transcribe', 'transcription') as any
        ).describeAudioFailure('/audio/transcriptions', original);

        expect(message).toBe(original);
      });
    });
  });

  /**
   * Guards the ten configurations that were already live when the column began
   * being read. Every one of them carries `settings.model_type`, written by the
   * super-admin form, so precedence branch 1 resolves them and the column is
   * never consulted — which is why reading the column cannot move them.
   *
   * Encoded as a test because the safety argument is about *data*, and data
   * changes. If a future row drops the override, this is the spec that says what
   * the fallback must still answer.
   */
  describe('no regression for configurations already in production', () => {
    const live = (
      modelType: AIModelType,
      settings: Record<string, any>,
      baseUrl = 'https://openrouter.ai/api/v1',
    ) =>
      new OpenAICompatibleProvider({
        provider: 'Custom',
        sdkType: 'openai_compatible',
        apiKey: 'test-key',
        modelId: 'google/gemini-3.1-flash-image',
        baseUrl,
        modelType,
        settings,
      }) as any;

    it('keeps text apps on text', () => {
      expect(
        live('text', { model_type: 'text', thinking: false }).getModelType(),
      ).toBe('text');
      // The one legacy row without the override: its column is `text`, so
      // branch 2 is skipped and the answer comes from the same fallback as before.
      expect(
        live(
          'text',
          { thinking: false },
          'https://api.deepseek.com/v1',
        ).getModelType(),
      ).toBe('text');
    });

    it('keeps image apps on image and on their existing transport', () => {
      const provider = live('image', {
        model_type: 'image',
        image_generation_mode: 'chat_completions',
        modalities: ['image'],
      });

      expect(provider.getModelType()).toBe('image');
      expect(provider.usesChatModalitiesImageGeneration()).toBe(true);
    });

    it('keeps the realtime audio app on audio', () => {
      expect(live('audio', { model_type: 'audio' }).getModelType()).toBe(
        'audio',
      );
    });
  });

  describe('OpenRouter images API', () => {
    const originalFetch = global.fetch;
    let fetchMock: jest.Mock;

    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEA';
    const chatRedirect404 =
      '404 meta/muse-image is an image generation model and cannot be ' +
      'used with the chat/completions endpoint. Use the /api/v1/images ' +
      'endpoint instead.';

    const imageProvider = (
      baseUrl: string,
      settings: Record<string, any> = {},
      modelId = 'meta/muse-image',
    ) =>
      new OpenAICompatibleProvider({
        provider: 'Custom',
        sdkType: 'openai_compatible',
        apiKey: 'test-key',
        modelId,
        baseUrl,
        modelType: 'image',
        settings: { model_type: 'image', ...settings },
      });

    beforeEach(() => {
      fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          model: 'meta/muse-image',
          data: [{ b64_json: pngB64, media_type: 'image/png' }],
        }),
      });
      global.fetch = fetchMock as any;
    });

    afterEach(() => {
      global.fetch = originalFetch;
      jest.restoreAllMocks();
    });

    it('posts {model, prompt} to the configured /images URL', async () => {
      const provider = imageProvider('https://openrouter.ai/api/v1', {
        image_generation_mode: 'images_api',
      });

      const response = await provider.generateImage('a calm lake');

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://openrouter.ai/api/v1/images');
      expect(JSON.parse(init.body)).toEqual({
        model: 'meta/muse-image',
        prompt: 'a calm lake',
      });
      expect(response).toMatchObject({
        success: true,
        model: 'meta/muse-image',
      });
      expect(response.imageBase64).toBe(`data:image/png;base64,${pngB64}`);
    });

    it('uses a pasted full /images URL verbatim instead of doubling the path', async () => {
      const provider = imageProvider('https://openrouter.ai/api/v1/images', {
        image_generation_mode: 'images_api',
      });

      await provider.generateImage('a calm lake');

      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe('https://openrouter.ai/api/v1/images');
      // The SDK still needs a root, derived — never replacing the raw call.
      expect((provider as any).client.baseURL).toBe(
        'https://openrouter.ai/api/v1',
      );
    });

    it('routes explicit images_api edits with references to /images, not /responses', async () => {
      // Prod mirror (config 18): full …/v1/images base_url + explicit mode.
      // Before the fix this fell into the /responses branch and OpenRouter
      // answered the chat/completions 404 that collapsed to AI_REQUEST_001.
      const provider = imageProvider('https://openrouter.ai/api/v1/images', {
        image_generation_mode: 'images_api',
      });
      const responsesCreate = jest
        .spyOn((provider as any).client.responses, 'create')
        .mockRejectedValueOnce(new Error('responses transport must not run'));
      const referenceUrl = `data:image/png;base64,${pngB64}`;

      const response = await provider.generateImage('add more ice', {
        action: 'edit',
        referenceImages: [{ url: referenceUrl, detail: 'high' }],
      });

      expect(responsesCreate).not.toHaveBeenCalled();
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://openrouter.ai/api/v1/images');
      expect(JSON.parse(init.body)).toEqual({
        model: 'meta/muse-image',
        prompt: 'add more ice',
        input_references: [
          {
            type: 'image_url',
            image_url: { url: referenceUrl, detail: 'high' },
          },
        ],
      });
      expect(response.success).toBe(true);
    });

    it('carries references as input_references on the auto-mode chat fallback', async () => {
      const provider = imageProvider('https://openrouter.ai/api/v1');
      jest
        .spyOn((provider as any).client.chat.completions, 'create')
        .mockRejectedValueOnce(new Error(chatRedirect404));
      const referenceUrl = `data:image/png;base64,${pngB64}`;

      const response = await provider.generateImage('add more ice', {
        action: 'edit',
        referenceImages: [{ url: referenceUrl }],
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        model: 'meta/muse-image',
        prompt: 'add more ice',
        input_references: [
          { type: 'image_url', image_url: { url: referenceUrl } },
        ],
      });
      expect(response.success).toBe(true);
    });

    it('falls back from the chat 404 to /images in auto mode', async () => {
      const provider = imageProvider('https://openrouter.ai/api/v1');
      jest
        .spyOn((provider as any).client.chat.completions, 'create')
        .mockRejectedValueOnce(new Error(chatRedirect404));

      const response = await provider.generateImage('a calm lake');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://openrouter.ai/api/v1/images',
      );
      expect(response.success).toBe(true);
    });

    it('does not fall back when the operator pinned chat explicitly', async () => {
      const provider = imageProvider('https://openrouter.ai/api/v1', {
        image_generation_mode: 'chat_completions',
      });
      jest
        .spyOn((provider as any).client.chat.completions, 'create')
        .mockRejectedValueOnce(new Error(chatRedirect404));

      const response = await provider.generateImage('a calm lake');

      expect(response).toMatchObject({
        success: false,
        error: chatRedirect404,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not fall back on other chat failures', async () => {
      const provider = imageProvider('https://openrouter.ai/api/v1');
      jest
        .spyOn((provider as any).client.chat.completions, 'create')
        .mockRejectedValueOnce(new Error('401 Unauthorized'));

      const response = await provider.generateImage('a calm lake');

      expect(response).toMatchObject({
        success: false,
        error: '401 Unauthorized',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves the standard transport to the configured model, not gpt-image-1', async () => {
      const provider = imageProvider('https://api.openai.com/v1', {});
      const generate = jest
        .spyOn((provider as any).client.images, 'generate')
        .mockResolvedValue({
          data: [{ b64_json: 'abc' }],
          model: 'meta/muse-image',
        } as any);

      await provider.generateImage('a calm lake');

      expect(generate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'meta/muse-image' }),
      );
    });

    it('keeps the gpt-image-1 default for non-image configs (legacy image apps on text default)', async () => {
      // The image apps ship with no image_model in metadata and usually no
      // pinned config, so they run on the text default — which historically
      // generated with gpt-image-1. That default must survive this change.
      const provider = new OpenAICompatibleProvider({
        provider: 'OpenAI',
        sdkType: 'openai_compatible',
        apiKey: 'test-key',
        modelId: 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
        modelType: 'text',
        settings: { model_type: 'text' },
      });
      const generate = jest
        .spyOn((provider as any).client.images, 'generate')
        .mockResolvedValue({
          data: [{ b64_json: 'abc' }],
          model: 'gpt-image-1',
        } as any);

      await provider.generateImage('a calm lake');

      expect(generate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-image-1' }),
      );
    });

    it('sniffs the mime type when the response carries no media_type', async () => {
      const provider = imageProvider('https://openrouter.ai/api/v1', {
        image_generation_mode: 'images_api',
      });
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ b64_json: pngB64 }] }),
      });

      const response = await provider.generateImage('a calm lake');

      expect(response.imageBase64).toBe(`data:image/png;base64,${pngB64}`);
    });

    it('downloads url responses instead of returning a remote pointer', async () => {
      const provider = imageProvider('https://openrouter.ai/api/v1', {
        image_generation_mode: 'images_api',
      });
      const bytes = Buffer.from('fake-png-bytes');
      fetchMock
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ url: 'https://cdn.openrouter.ai/img/1.png' }],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: async () => bytes,
          headers: { get: () => 'image/png' },
        });

      const response = await provider.generateImage('a calm lake');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe(
        'https://cdn.openrouter.ai/img/1.png',
      );
      expect(response.imageBase64).toBe(
        `data:image/png;base64,${bytes.toString('base64')}`,
      );
    });
  });

  describe('generateSpeech', () => {
    const originalFetch = global.fetch;
    let fetchMock: jest.Mock;

    const speechProvider = (modelId: string) =>
      new OpenAICompatibleProvider({
        provider: 'Custom',
        sdkType: 'openai_compatible',
        apiKey: 'test-key',
        modelId,
        baseUrl: 'https://openrouter.ai/api/v1',
        modelType: 'speech',
        settings: {},
      });

    const audioResponse = (bytes: Buffer, contentType: string) => ({
      ok: true,
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type' ? contentType : null,
      },
    });

    const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body);

    beforeEach(() => {
      fetchMock = jest.fn();
      global.fetch = fetchMock as any;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    describe('Gemini TTS through OpenRouter', () => {
      const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);

      it('asks for pcm, drops speed and returns the PCM wrapped as WAV', async () => {
        fetchMock.mockResolvedValueOnce(
          audioResponse(pcm, 'audio/pcm;rate=24000'),
        );

        const response = await speechProvider(
          'google/gemini-3.8-flash-lite-tts',
        ).generateSpeech('Hola', {
          voice: 'Puck',
          responseFormat: 'mp3',
          speed: 1.2,
        });

        expect(fetchMock.mock.calls[0][0]).toBe(
          'https://openrouter.ai/api/v1/audio/speech',
        );
        expect(sentBody()).toEqual({
          model: 'google/gemini-3.8-flash-lite-tts',
          input: 'Hola',
          voice: 'Puck',
          response_format: 'pcm',
        });
        expect(response.success).toBe(true);
        expect(response.contentType).toBe('audio/wav');

        const wav = Buffer.from(response.audioBase64!, 'base64');
        expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
        expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
        expect(wav.readUInt16LE(22)).toBe(1); // mono
        expect(wav.readUInt32LE(24)).toBe(24000);
        expect(wav.readUInt16LE(34)).toBe(16);
        expect(wav.readUInt32LE(40)).toBe(pcm.length);
        expect(wav.subarray(44).equals(pcm)).toBe(true);
      });

      it('uses a Gemini voice when none is given (the config «Probar» path)', async () => {
        fetchMock.mockResolvedValueOnce(
          audioResponse(pcm, 'application/octet-stream'),
        );

        const response = await speechProvider(
          'google/gemini-3.8-flash-lite-tts',
        ).generateSpeech('OK');

        expect(sentBody().voice).toBe('Kore');
        expect(response.success).toBe(true);
        // No rate in the content type: Gemini's native 24 kHz.
        const wav = Buffer.from(response.audioBase64!, 'base64');
        expect(wav.readUInt32LE(24)).toBe(24000);
      });

      it('reports a 429 with its status and Retry-After, keeping the provider message', async () => {
        fetchMock.mockResolvedValueOnce({
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          text: async () =>
            JSON.stringify({
              error: { message: 'Provider returned error', code: 429 },
            }),
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'retry-after' ? '2' : null,
          },
        });

        const response = await speechProvider(
          'google/gemini-3.8-flash-lite-tts',
        ).generateSpeech('Segunda frase de la respuesta.', { voice: 'Puck' });

        // The body never says 429: without statusCode the caller could not
        // know the failure is worth waiting out.
        expect(response).toEqual({
          success: false,
          model: 'google/gemini-3.8-flash-lite-tts',
          error: 'Provider returned error',
          statusCode: 429,
          retryAfterMs: 2000,
        });
      });
    });

    it('keeps the OpenAI contract for other speech models', async () => {
      const mp3 = Buffer.from('ID3fake-mp3');
      fetchMock.mockResolvedValueOnce(audioResponse(mp3, 'audio/mpeg'));

      const response = await speechProvider('gpt-4o-mini-tts').generateSpeech(
        'Hola',
        { responseFormat: 'mp3', speed: 1.2 },
      );

      expect(sentBody()).toEqual({
        model: 'gpt-4o-mini-tts',
        input: 'Hola',
        voice: 'alloy',
        response_format: 'mp3',
        speed: 1.2,
      });
      expect(response.success).toBe(true);
      expect(response.contentType).toBe('audio/mpeg');
      expect(response.audioBase64).toBe(mp3.toString('base64'));
    });
  });
});

describe('OpenAI-compatible D2 opt-in cancellation', () => {
  const provider = () =>
    new OpenAICompatibleProvider({
      provider: 'QA',
      sdkType: 'openai_compatible',
      apiKey: 'synthetic-test-only',
      modelId: 'test-model',
    });
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('passes AbortSignal as SDK request options, never as model input', async () => {
    const instance = provider();
    const create = jest.fn().mockResolvedValue({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      model: 'test-model',
    });
    (instance as any).client.chat.completions.create = create;
    await expect(
      instance.chat([{ role: 'user', content: 'read' }], {
        deadlineMs: Date.now() + 1000,
      }),
    ).resolves.toMatchObject({ success: true });
    expect(create.mock.calls[0][0]).not.toHaveProperty('signal');
    expect(create.mock.calls[0][0]).not.toHaveProperty('deadlineMs');
    expect(create.mock.calls[0][1]).toEqual({
      signal: expect.any(AbortSignal),
    });
  });

  it('rejects pre-aborted dispatch and fences a late provider completion', async () => {
    const instance = provider();
    let finish!: (value: any) => void;
    const create = jest.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    (instance as any).client.chat.completions.create = create;
    const caller = new AbortController();
    caller.abort();
    await expect(
      instance.chat([], { signal: caller.signal }),
    ).resolves.toMatchObject({
      success: false,
      error_code: 'AGENT_CANCELLED',
      retryable: false,
    });
    expect(create).not.toHaveBeenCalled();
    const result = instance.chat([], { deadlineMs: Date.now() + 50 });
    await jest.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toMatchObject({
      success: false,
      error_code: 'AGENT_DEADLINE_EXCEEDED',
      retryable: false,
    });
    finish({ choices: [{ message: { content: 'late success' } }] });
    await jest.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('aborts a non-cooperative stream without emitting a done or late tool call', async () => {
    const instance = provider();
    const create = jest.fn().mockResolvedValue({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => undefined),
      }),
    });
    (instance as any).client.chat.completions.create = create;
    const chunks: any[] = [];
    const result = (async () => {
      for await (const chunk of instance.chatStream([], {
        deadlineMs: Date.now() + 20,
      }))
        chunks.push(chunk);
    })();
    await jest.advanceTimersByTimeAsync(20);
    await result;
    expect(chunks).toEqual([
      { type: 'error', error: 'Agent deadline exceeded' },
    ]);
    expect(create.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('propagates abort into the installed SDK fetch without transport retry', async () => {
    const fetcher = jest.fn(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'));
          init?.signal?.addEventListener('abort', abort, { once: true });
          if (init?.signal?.aborted) abort();
        }),
    );
    const instance = new OpenAICompatibleProvider({
      provider: 'QA',
      sdkType: 'openai_compatible',
      apiKey: 'synthetic-test-only',
      modelId: 'test-model',
      fetch: fetcher,
    });
    const result = instance.chat([], { deadlineMs: Date.now() + 30 });
    await jest.advanceTimersByTimeAsync(30);
    await expect(result).resolves.toMatchObject({
      success: false,
      retryable: false,
      error_code: 'AGENT_DEADLINE_EXCEEDED',
    });
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});

describe('OpenAI-compatible H assembled agent stream', () => {
  const tools = ['z_read', 'a_read'].map((name) => ({
    type: 'function' as const,
    function: { name, description: name, parameters: { type: 'object' } },
  }));
  const build = (events: any[], settings: Record<string, unknown> = {}) => {
    const observeUsage = jest.fn();
    const provider = new OpenAICompatibleProvider({
      provider: 'test',
      sdkType: 'openai_compatible',
      apiKey: 'not-real',
      modelId: 'configured',
      settings,
      observeUsage,
    });
    const create = jest.fn().mockImplementation(async () =>
      (async function* () {
        yield* events;
      })(),
    );
    (provider as any).client.chat.completions.create = create;
    return { provider, create, observeUsage };
  };
  const event = (delta: any = {}, finish_reason: string | null = null) => ({
    model: 'configured',
    choices: [{ index: 0, delta, finish_reason }],
  });
  const collect = async (source: AsyncIterable<unknown>) => {
    const chunks: any[] = [];
    for await (const chunk of source) chunks.push(chunk);
    return chunks;
  };

  it('streams useful text before completion but exposes grouped complete tools only on done', async () => {
    const { provider, create } = build([
      event({ content: 'Consulta' }),
      event({
        tool_calls: [
          {
            index: 1,
            id: 'b',
            function: { name: 'z_read', arguments: '{"quantity":' },
          },
          { index: 0, id: 'a', function: { name: 'a_read', arguments: '{}' } },
        ],
      }),
      event(
        { tool_calls: [{ index: 1, function: { arguments: '2}' } }] },
        'tool_calls',
      ),
    ]);
    const source = provider.chatStream(
      [{ role: 'user', content: 'consulta' }],
      { agenticStream: true, tools },
    );
    expect((await source.next()).value).toEqual({
      type: 'text',
      content: 'Consulta',
    });
    const next: any = (await source.next()).value;
    expect(next.type).toBe('done');
    expect(next.tool_calls.map((c: any) => c.id)).toEqual(['a', 'b']);
    expect(next.tool_calls[1].function.arguments).toBe('{"quantity":2}');
    expect(next).toMatchObject({
      finish_reason: 'tool_calls',
      model: 'configured',
      usage_state: 'unknown',
    });
    expect(next.usage).toBeUndefined();
    await source.return(undefined);
    expect(
      create.mock.calls[0][0].tools.map((t: any) => t.function.name),
    ).toEqual(['z_read', 'a_read']);
    expect(create.mock.calls[0][0]).not.toHaveProperty('stream_options');
  });

  it.each(['{"quantity":', 'null', '[]', '42', '"x"', ''])(
    'rejects malformed completed arguments %s without an executable frame',
    async (args) => {
      const { provider } = build([
        event(
          {
            tool_calls: [
              {
                index: 0,
                id: 'a',
                function: { name: 'a_read', arguments: args },
              },
            ],
          },
          'tool_calls',
        ),
      ]);
      const chunks = await collect(
        provider.chatStream([], { agenticStream: true, tools }),
      );
      expect(chunks.map((c) => c.type)).toEqual(['error']);
      expect(chunks[0]).not.toHaveProperty('tool_calls');
    },
  );

  it.each(
    [
      [{ index: 0, id: '', function: { name: 'a_read', arguments: '{}' } }],
      [{ index: 0, id: 'a', function: { name: 'unoffered', arguments: '{}' } }],
      [
        { index: 0, id: 'a', function: { name: 'a_read', arguments: '{}' } },
        { index: 1, id: 'a', function: { name: 'z_read', arguments: '{}' } },
      ],
    ].map((calls) => [calls]),
  )('rejects missing, foreign or duplicate identities', async (calls) => {
    const { provider } = build([event({ tool_calls: calls }, 'tool_calls')]);
    expect(
      (
        await collect(provider.chatStream([], { agenticStream: true, tools }))
      )[0].type,
    ).toBe('error');
  });

  it('rejects unfinished streams and truncated tool JSON instead of synthesizing stop', async () => {
    for (const events of [
      [event({ content: 'incompleto' })],
      [
        event(
          {
            tool_calls: [
              {
                index: 0,
                id: 'a',
                function: { name: 'a_read', arguments: '{}' },
              },
            ],
          },
          'length',
        ),
      ],
    ]) {
      const { provider } = build(events);
      const chunks = await collect(
        provider.chatStream([], { agenticStream: true, tools }),
      );
      expect(chunks.at(-1).type).toBe('error');
      expect(
        chunks.some((c) => c.type === 'done' || c.type === 'tool_call'),
      ).toBe(false);
    }
  });

  it('requests stream usage only on a concrete opt-in and separates fresh/cache tokens', async () => {
    const { provider, create, observeUsage } = build(
      [
        event({ content: 'ok' }, 'stop'),
        {
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
            prompt_tokens_details: { cached_tokens: 70 },
          },
        },
      ],
      { stream_usage_supported: true },
    );
    const chunks = await collect(
      provider.chatStream([], { agenticStream: true }),
    );
    expect(chunks.at(-1).usage).toEqual({
      promptTokens: 30,
      completionTokens: 5,
      totalTokens: 105,
      cacheReadTokens: 70,
    });
    expect(observeUsage).toHaveBeenCalledWith({
      promptTokens: 30,
      completionTokens: 5,
      totalTokens: 105,
      cacheReadTokens: 70,
    });
    expect(create.mock.calls[0][0].stream_options).toEqual({
      include_usage: true,
    });
  });

  it('preserves multi-round tool-only assistant history, grouped IDs and all systems', async () => {
    const { provider, create } = build([
      event(
        {
          tool_calls: [
            {
              index: 0,
              id: 'a',
              function: { name: 'a_read', arguments: '{}' },
            },
            {
              index: 1,
              id: 'b',
              function: { name: 'z_read', arguments: '{"id":3}' },
            },
          ],
        },
        'tool_calls',
      ),
    ]);
    const first = (
      await collect(provider.chatStream([], { agenticStream: true, tools }))
    )[0];
    const messages: any[] = [
      { role: 'system', content: 'base' },
      { role: 'system', content: 'tenant restriction' },
      { role: 'assistant', content: '', tool_calls: first.tool_calls },
      { role: 'tool', tool_call_id: 'a', content: '{"ok":true}' },
      { role: 'tool', tool_call_id: 'b', content: '{"ok":true}' },
      { role: 'assistant', content: 'historia', context_retention: 'history' },
    ];
    create.mockImplementationOnce(async () =>
      (async function* () {
        yield event({ content: 'final' }, 'stop');
      })(),
    );
    const second = await collect(
      provider.chatStream(messages, { agenticStream: true, tools }),
    );
    expect(second.at(-1).finish_reason).toBe('stop');
    expect(create.mock.calls[1][0].messages).toEqual(
      messages.map(({ context_retention, ...m }) => m),
    );
    expect(create.mock.calls[1][0].tools).toEqual(
      create.mock.calls[0][0].tools,
    );
    expect(messages.at(-1)).toHaveProperty('context_retention', 'history');
  });

  it('consumer disconnect aborts the SDK signal and never creates a retry/fallback request', async () => {
    const { provider, create } = build([
      event({ content: 'parcial' }),
      event({}, 'stop'),
    ]);
    const source = provider.chatStream([], { agenticStream: true });
    await source.next();
    const signal = create.mock.calls[0][1].signal;
    expect(signal.aborted).toBe(false);
    await source.return(undefined);
    expect(signal.aborted).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('OpenAI-compatible H buffered/stream parity', () => {
  it.each(['tool_calls', 'stop'])(
    'preserves systems, canonical tools, schema and cache across transports with %s',
    async (finishReason) => {
      const provider = new OpenAICompatibleProvider({
        provider: 'test',
        sdkType: 'openai_compatible',
        apiKey: 'not-real',
        modelId: 'unchanged',
      });
      const tools = ['z', 'a'].map((name) => ({
        type: 'function' as const,
        function: {
          name,
          description: name,
          parameters: {
            type: 'object',
            properties: { quantity: { type: 'integer' } },
            required: ['quantity'],
          },
        },
      }));
      const calls = [
        {
          id: 'one',
          type: 'function',
          function: { name: 'a', arguments: '{"quantity":"2"}' },
        },
        {
          id: 'two',
          type: 'function',
          function: { name: 'z', arguments: '{"quantity":3}' },
        },
      ];
      const messages: any[] = [
        { role: 'system', content: 'base old' },
        { role: 'system', content: 'tenant restriction and pending approval' },
        { role: 'assistant', content: '', tool_calls: calls },
        { role: 'tool', tool_call_id: 'one', content: '{}' },
        { role: 'tool', tool_call_id: 'two', content: '{}' },
      ];
      const rawUsage = {
        prompt_tokens: 100,
        completion_tokens: 5,
        total_tokens: 105,
        prompt_tokens_details: { cached_tokens: 70 },
      };
      const create = jest
        .fn()
        .mockResolvedValueOnce({
          model: 'unchanged',
          usage: rawUsage,
          choices: [
            {
              message: { content: '', tool_calls: calls },
              finish_reason: finishReason,
            },
          ],
        })
        .mockResolvedValueOnce(
          (async function* () {
            yield {
              model: 'unchanged',
              choices: [
                {
                  delta: {
                    tool_calls: calls.map((call, index) => ({
                      ...call,
                      index,
                    })),
                  },
                  finish_reason: finishReason,
                },
              ],
              usage: rawUsage,
            };
          })(),
        );
      (provider as any).client.chat.completions.create = create;
      const options = {
        agenticStream: true,
        tools,
        systemPrompt: 'base new',
        tool_choice: 'auto' as const,
      };
      const buffered = await provider.chat(messages, options);
      const chunks: any[] = [];
      for await (const chunk of provider.chatStream(messages, options))
        chunks.push(chunk);
      const { stream, ...streamPayload } = create.mock.calls[1][0];
      expect(stream).toBe(true);
      expect(streamPayload).toEqual(create.mock.calls[0][0]);
      expect(
        streamPayload.messages
          .filter((m: any) => m.role === 'system')
          .map((m: any) => m.content),
      ).toEqual(['base new', 'tenant restriction and pending approval']);
      expect(chunks).toHaveLength(1);
      expect(chunks[0].tool_calls).toEqual(buffered.tool_calls);
      expect(chunks[0].usage).toEqual(buffered.usage);
      expect(chunks[0].tool_calls[0].function.arguments).toBe('{"quantity":2}');
      expect(messages[0].content).toBe('base old');
    },
  );
});

describe('OpenAI-compatible H metering capability', () => {
  it.each([undefined, false, 'true', 1, true])(
    'declares metered streams only for concrete boolean config opt-in %p',
    (supported) => {
      const provider = new OpenAICompatibleProvider({
        provider: 'test',
        sdkType: 'openai_compatible',
        apiKey: 'not-real',
        modelId: 'unchanged',
        settings: { stream_usage_supported: supported },
      });
      expect(provider.supportsMeteredAgentStream()).toBe(supported === true);
    },
  );
  it('rejects tool_calls stop with no calls in both H transports', async () => {
    const provider = new OpenAICompatibleProvider({
      provider: 'test',
      sdkType: 'openai_compatible',
      apiKey: 'not-real',
      modelId: 'unchanged',
    });
    const create = jest
      .fn()
      .mockResolvedValueOnce({
        model: 'unchanged',
        choices: [{ message: { content: '' }, finish_reason: 'tool_calls' }],
      })
      .mockResolvedValueOnce(
        (async function* () {
          yield { choices: [{ delta: {}, finish_reason: 'tool_calls' }] };
        })(),
      );
    (provider as any).client.chat.completions.create = create;
    expect(await provider.chat([], { agenticStream: true })).toMatchObject({
      success: false,
    });
    const chunks: any[] = [];
    for await (const chunk of provider.chatStream([], { agenticStream: true }))
      chunks.push(chunk);
    expect(chunks.map((c) => c.type)).toEqual(['error']);
  });
});

describe('G consent STT observed logprob capability', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });
  function provider(enabled: boolean, baseUrl = 'https://api.example.test/v1') {
    return new OpenAICompatibleProvider({
      provider: 'custom',
      sdkType: 'openai_compatible',
      apiKey: 'offline',
      modelId: 'unchanged-current-model',
      baseUrl,
      settings: { transcription_logprobs_supported: enabled },
    });
  }
  const options = {
    inputAudio: {
      data: Buffer.from('fixture').toString('base64'),
      format: 'webm',
    },
    requireConfidence: true,
  };
  it('opt-in request includes logprobs and uses lowest observed token probability', async () => {
    const fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        text: 'confirmo cambio',
        logprobs: [
          { token: 'confirmo', logprob: Math.log(0.99) },
          { token: ' cambio', logprob: Math.log(0.97) },
        ],
      }),
    });
    global.fetch = fetch;
    const result = await provider(true).transcribeAudio(options);
    expect(result.confidence).toBeCloseTo(0.97);
    const body = fetch.mock.calls[0][1].body as FormData;
    expect(body.get('include[]')).toBe('logprobs');
    expect(body.get('response_format')).toBe('json');
    expect(body.get('model')).toBe('unchanged-current-model');
  });
  it('no capability preserves request options and refuses score even if injected', async () => {
    const fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        text: 'yes',
        logprobs: [{ token: 'yes', logprob: 0 }],
      }),
    });
    global.fetch = fetch;
    expect(
      (await provider(false).transcribeAudio(options)).confidence,
    ).toBeNull();
    expect(
      (fetch.mock.calls[0][1].body as FormData).get('include[]'),
    ).toBeNull();
  });
  it.each([
    undefined,
    [],
    [{ token: 'yes', logprob: 1 }],
    [{ token: 'no', logprob: 0 }],
    [{ token: 'yes', logprob: NaN }],
    [{ token: 'yes', logprob: '0' }],
  ])('partial/malformed logprobs remain unknown %j', async (logprobs) => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ text: 'yes', logprobs }),
    });
    expect(
      (await provider(true).transcribeAudio(options)).confidence,
    ).toBeNull();
  });
  it('legacy transcription requests no extra fields and returns no confidence property', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ text: 'hello' }) });
    global.fetch = fetch;
    const result = await provider(true).transcribeAudio({
      inputAudio: options.inputAudio,
    });
    expect(Object.prototype.hasOwnProperty.call(result, 'confidence')).toBe(
      false,
    );
    expect(
      (fetch.mock.calls[0][1].body as FormData).get('include[]'),
    ).toBeNull();
  });
});

// Prod (Vexi, 2026-10-21): DeepSeek V4 Flash spent all 1200 completion tokens
// in `reasoning`; `content` was empty and the chat showed `no_answer`. The
// agent's closing inference asks for reasoning off per request.
describe('OpenAI-compatible reasoning control (options.thinking)', () => {
  const provider = (baseUrl = 'https://openrouter.ai/api/v1') =>
    new OpenAICompatibleProvider({
      provider: 'Custom',
      sdkType: 'openai_compatible',
      apiKey: 'not-real',
      modelId: 'deepseek/deepseek-v4-flash-0731',
      baseUrl,
      // Every production config carries this; on its own it changes nothing.
      settings: { thinking: false },
    });
  const ok = {
    model: 'deepseek/deepseek-v4-flash-0731',
    choices: [{ message: { content: 'Respuesta' }, finish_reason: 'stop' }],
  };
  const mandatory = Object.assign(
    new Error(
      '400 Reasoning is mandatory for this endpoint and cannot be disabled.',
    ),
    { status: 400 },
  );
  const msg = [{ role: 'user' as const, content: '¿Qué es la retención?' }];

  it('sends reasoning.enabled=false on OpenRouter when the request says thinking:false (buffered and stream)', async () => {
    const instance = provider();
    const create = jest
      .fn()
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce(
        (async function* () {
          yield {
            choices: [{ delta: { content: 'Hola' }, finish_reason: 'stop' }],
          };
        })(),
      );
    (instance as any).client.chat.completions.create = create;
    await instance.chat(msg, { thinking: false });
    for await (const _ of instance.chatStream(msg, { thinking: false }));
    expect(create.mock.calls[0][0].reasoning).toEqual({ enabled: false });
    expect(create.mock.calls[1][0].reasoning).toEqual({ enabled: false });
  });

  it.each([
    ['no per-request flag (config thinking:false alone)', undefined, undefined],
    ['thinking true', { thinking: true }, undefined],
    ['a non-OpenRouter host', { thinking: false }, 'https://api.openai.com/v1'],
  ])('leaves the request untouched with %s', async (_l, options, url) => {
    const instance = provider(url);
    const create = jest.fn().mockResolvedValue(ok);
    (instance as any).client.chat.completions.create = create;
    await instance.chat(msg, options);
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoning');
  });

  it('an endpoint with mandatory reasoning is resent once without the parameter and remembered', async () => {
    const instance = provider();
    const create = jest
      .fn()
      .mockRejectedValueOnce(mandatory)
      .mockResolvedValue(ok);
    (instance as any).client.chat.completions.create = create;
    const first = await instance.chat(msg, { thinking: false });
    await instance.chat(msg, { thinking: false });
    expect(first).toMatchObject({ success: true, content: 'Respuesta' });
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[0][0].reasoning).toEqual({ enabled: false });
    expect(create.mock.calls[1][0]).not.toHaveProperty('reasoning');
    expect(create.mock.calls[2][0]).not.toHaveProperty('reasoning');
  });

  it('any other provider error is not retried', async () => {
    const instance = provider();
    const create = jest
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('429 rate limited'), { status: 429 }),
      );
    (instance as any).client.chat.completions.create = create;
    const result = await instance.chat(msg, { thinking: false });
    expect(result.success).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('OpenAICompatibleProvider · costo real del proveedor (T5, R21)', () => {
  const build = () =>
    new OpenAICompatibleProvider({
      provider: 'OpenRouter',
      sdkType: 'openai_compatible',
      apiKey: 'test-key',
      modelId: 'deepseek/deepseek-v4-flash',
      baseUrl: 'https://openrouter.ai/api/v1',
      settings: { stream_usage_supported: true },
    });
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    cost: 0.00042,
  };

  it('providerReportedCost acepta solo un número finito y no negativo', () => {
    expect(providerReportedCost({ cost: 0.00042 })).toEqual({ cost: 0.00042 });
    expect(providerReportedCost({ cost: 0 })).toEqual({ cost: 0 });
    for (const bad of [{ cost: -1 }, { cost: '0.1' }, { cost: NaN }, {}, null, undefined])
      expect(providerReportedCost(bad)).toEqual({});
  });

  it('chat conserva usage.cost en la respuesta normal y en la del agente', async () => {
    const provider = build();
    (provider as any).client.chat.completions.create = jest.fn().mockResolvedValue({
      choices: [{ message: { content: 'hola' }, finish_reason: 'stop' }],
      model: 'deepseek/deepseek-v4-flash',
      usage,
    });
    const plain = await provider.chat([{ role: 'user', content: 'hola' }]);
    expect(plain.usage).toEqual({ promptTokens: 100, completionTokens: 20, totalTokens: 120, cost: 0.00042 });
    const agent = await provider.chat([{ role: 'user', content: 'hola' }], { agenticStream: true });
    expect(agent.usage?.cost).toBe(0.00042);
  });

  it('sin usage.cost la respuesta no inventa costo', async () => {
    const provider = build();
    (provider as any).client.chat.completions.create = jest.fn().mockResolvedValue({
      choices: [{ message: { content: 'hola' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    const res = await provider.chat([{ role: 'user', content: 'hola' }]);
    expect(res.usage).not.toHaveProperty('cost');
  });

  it('chatStream lleva usage.cost en el done (normal y agente)', async () => {
    const chunks = [
      { choices: [{ delta: { content: 'ho' } }] },
      { choices: [{ delta: { content: 'la' }, finish_reason: 'stop' }] },
      { choices: [], usage },
    ];
    for (const agenticStream of [false, true]) {
      const provider = build();
      (provider as any).client.chat.completions.create = jest.fn().mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) yield c;
        },
      });
      const out: any[] = [];
      for await (const c of provider.chatStream([{ role: 'user', content: 'hola' }], { agenticStream }))
        out.push(c);
      const done = out.find((c) => c.type === 'done');
      expect(done.usage.cost).toBe(0.00042);
    }
  });
});
