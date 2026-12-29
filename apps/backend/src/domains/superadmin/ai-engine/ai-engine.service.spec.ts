import { AIEngineConfigService } from './ai-engine.service';

describe('AIEngineConfigService', () => {
  let service: AIEngineConfigService;
  let prisma: {
    ai_engine_applications?: { findFirst: jest.Mock };
    ai_api_keys: { findFirst: jest.Mock };
    ai_engine_configs: {
      findUnique: jest.Mock;
      update: jest.Mock;
      create?: jest.Mock;
      updateMany?: jest.Mock;
      findMany?: jest.Mock;
      count?: jest.Mock;
    };
  };
  let aiEngine: { reloadConfigurations: jest.Mock };
  let toolRegistry: { getAll: jest.Mock };
  let moduleRef: { get: jest.Mock };

  beforeEach(() => {
    prisma = {
      // u4-02: the D14 lock looks for apps linked to the edited config.
      ai_engine_applications: { findFirst: jest.fn().mockResolvedValue(null) },
      ai_api_keys: { findFirst: jest.fn().mockResolvedValue(null) },
      ai_engine_configs: {
        findUnique: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
        updateMany: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
      },
    };
    aiEngine = { reloadConfigurations: jest.fn() };
    toolRegistry = { getAll: jest.fn().mockReturnValue([]) };
    moduleRef = { get: jest.fn() };

    service = new AIEngineConfigService(
      prisma as any,
      aiEngine as any,
      {} as any,
      toolRegistry as any,
      moduleRef as any,
    );
  });

  describe('cleanBaseUrl', () => {
    it('trims whitespace without stripping endpoint paths or trailing slashes', () => {
      const baseUrl = '  https://api.example.com/v1/chat/completions/  ';

      expect((service as any).cleanBaseUrl(baseUrl)).toBe(
        'https://api.example.com/v1/chat/completions/',
      );
    });

    it('returns undefined for empty values', () => {
      expect((service as any).cleanBaseUrl('   ')).toBeUndefined();
      expect((service as any).cleanBaseUrl(null)).toBeUndefined();
      expect((service as any).cleanBaseUrl(undefined)).toBeUndefined();
    });
  });

  describe('update', () => {
    const existingConfig = {
      id: 7,
      provider: 'Custom',
      sdk_type: 'openai_compatible',
      label: 'Custom model',
      model_id: 'custom-model',
      base_url: 'https://old.example.com/v1',
      api_key_ref: null,
      is_default: false,
      is_active: true,
      settings: {},
    };

    it('persists the edited base URL without altering the path', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(existingConfig);
      prisma.ai_engine_configs.update.mockResolvedValueOnce({
        ...existingConfig,
        base_url: 'https://api.example.com/v1/responses/',
      });

      await service.update(7, {
        base_url: '  https://api.example.com/v1/responses/  ',
      } as any);

      expect(prisma.ai_engine_configs.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 7 },
          data: expect.objectContaining({
            base_url: 'https://api.example.com/v1/responses/',
          }),
        }),
      );
      expect(aiEngine.reloadConfigurations).toHaveBeenCalled();
    });

    it('clears the previous base URL when the edit sends null', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(existingConfig);
      prisma.ai_engine_configs.update.mockResolvedValueOnce({
        ...existingConfig,
        base_url: null,
      });

      await service.update(7, { base_url: null } as any);

      expect(prisma.ai_engine_configs.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 7 },
          data: expect.objectContaining({ base_url: null }),
        }),
      );
    });
  });

  describe('audio configs cannot be the global default', () => {
    const baseDto = {
      provider: 'OpenAI',
      sdk_type: 'openai_compatible',
      label: 'Realtime voice',
      model_id: 'gpt-realtime-2.1',
      model_type: 'audio',
    };

    it('create: rejects is_default on an audio config', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.create({ ...baseDto, is_default: true } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_CONFIG_003' });

      expect(prisma.ai_engine_configs.create).not.toHaveBeenCalled();
      // The unset-previous-default sweep must not have run either: a rejected
      // create that already cleared the text default would leave the platform
      // with no default at all.
      expect(prisma.ai_engine_configs.updateMany).not.toHaveBeenCalled();
    });

    it('create: allows an audio config that is not the default', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(null);
      prisma.ai_engine_configs.create!.mockResolvedValueOnce({
        id: 12,
        ...baseDto,
        api_key_ref: null,
      });

      await expect(
        service.create({ ...baseDto, is_default: false } as any),
      ).resolves.toEqual(expect.objectContaining({ id: 12 }));
    });

    it('update: rejects is_default using the persisted model_type when the DTO omits it', async () => {
      // The likeliest way to hit this: PATCH {"is_default": true} on a config
      // that is already audio, so the payload carries no model_type at all.
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce({
        id: 9,
        provider: 'OpenAI',
        model_id: 'gpt-realtime-2.1',
        model_type: 'audio',
        is_default: false,
        is_active: true,
        settings: {},
      });

      await expect(
        service.update(9, { is_default: true } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_CONFIG_003' });

      expect(prisma.ai_engine_configs.update).not.toHaveBeenCalled();
      expect(prisma.ai_engine_configs.updateMany).not.toHaveBeenCalled();
    });

    it('update: rejects switching an existing default config over to audio', async () => {
      // The mirror case: the config is already the default and the edit only
      // changes model_type, so is_default is absent from the payload.
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce({
        id: 4,
        provider: 'OpenAI',
        model_id: 'gpt-4o',
        model_type: 'text',
        is_default: true,
        is_active: true,
        settings: {},
      });

      await expect(
        service.update(4, { model_type: 'audio' } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_CONFIG_003' });
    });

    it('create: rejects is_default for every non-text model type', async () => {
      // The footgun is not specific to audio: `defaultConfigId` is one global
      // value shared by every application whose config_id is NULL, and those
      // applications need a text model. The voice pipeline adds `speech` and
      // `transcription` to the list, so the guard has to be a blacklist rather
      // than a special case.
      for (const modelType of [
        'audio',
        'speech',
        'transcription',
        'video',
        'rerank',
        'embedding',
      ]) {
        prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(null);

        await expect(
          service.create({
            ...baseDto,
            model_id: `model-${modelType}`,
            model_type: modelType,
            is_default: true,
          } as any),
        ).rejects.toMatchObject({ errorCode: 'AI_CONFIG_003' });
      }

      expect(prisma.ai_engine_configs.create).not.toHaveBeenCalled();
      expect(prisma.ai_engine_configs.updateMany).not.toHaveBeenCalled();
    });

    it('create: still allows a text config to be the default', async () => {
      // The blacklist must not turn into "nothing can be default" — the
      // platform needs exactly one text default to serve the unlinked apps.
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(null);
      prisma.ai_engine_configs.create!.mockResolvedValueOnce({
        id: 20,
        ...baseDto,
        model_type: 'text',
        api_key_ref: null,
      });

      await expect(
        service.create({
          ...baseDto,
          model_type: 'text',
          is_default: true,
        } as any),
      ).resolves.toEqual(expect.objectContaining({ id: 20 }));
      expect(prisma.ai_engine_configs.updateMany).toHaveBeenCalled();
    });

    it('create: allows a speech config that is not the default', async () => {
      // What the voice pipeline migration actually creates.
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(null);
      prisma.ai_engine_configs.create!.mockResolvedValueOnce({
        id: 21,
        provider: 'OpenAI',
        model_id: 'gpt-4o-mini-tts',
        model_type: 'speech',
        api_key_ref: null,
      });

      await expect(
        service.create({
          ...baseDto,
          model_id: 'gpt-4o-mini-tts',
          model_type: 'speech',
          is_default: false,
        } as any),
      ).resolves.toEqual(expect.objectContaining({ id: 21 }));
    });
  });

  describe('model_type', () => {
    it('create: persists model_type from the DTO when provided', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(null);
      prisma.ai_engine_configs.create!.mockResolvedValueOnce({
        id: 11,
        provider: 'OpenAI',
        sdk_type: 'openai_compatible',
        label: 'Image gen',
        model_id: 'gpt-image-1',
        model_type: 'image',
        api_key_ref: null,
      });

      await service.create({
        provider: 'OpenAI',
        sdk_type: 'openai_compatible',
        label: 'Image gen',
        model_id: 'gpt-image-1',
        model_type: 'image',
      } as any);

      expect(prisma.ai_engine_configs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ model_type: 'image' }),
        }),
      );
      expect(aiEngine.reloadConfigurations).toHaveBeenCalled();
    });

    it('findAll: passes the model_type filter to the Prisma where clause', async () => {
      prisma.ai_engine_configs.findMany!.mockResolvedValueOnce([]);
      prisma.ai_engine_configs.count!.mockResolvedValueOnce(0);

      await service.findAll({
        page: 1,
        limit: 10,
        model_type: 'embedding',
      } as any);

      expect(prisma.ai_engine_configs.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ model_type: 'embedding' }),
        }),
      );
      expect(prisma.ai_engine_configs.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ model_type: 'embedding' }),
        }),
      );
    });
  });

  describe('tools catalog (F5)', () => {
    it('projects the live registry with category derived from execution flags', async () => {
      toolRegistry.getAll.mockReturnValueOnce([
        {
          name: 'search_products',
          domain: 'products',
          description: 'Busca productos',
          requiredPermissions: ['products.read'],
          readOnly: true,
        },
        {
          name: 'adjust_stock',
          domain: 'inventory',
          description: 'Ajusta stock',
          requiredPermissions: ['inventory.write'],
          requiresConfirmation: true,
          irreversible: true,
        },
        {
          name: 'ui_navigate',
          domain: 'ui',
          description: 'Navega la app',
          clientSide: true,
        },
      ]);

      await expect(service.getToolsCatalog()).resolves.toEqual([
        expect.objectContaining({
          name: 'search_products',
          domain: 'products',
          category: 'read',
          requiredPermissions: ['products.read'],
          irreversible: false,
        }),
        expect.objectContaining({
          name: 'adjust_stock',
          category: 'write',
          irreversible: true,
        }),
        expect.objectContaining({
          name: 'ui_navigate',
          category: 'ui',
          requiredPermissions: [],
        }),
      ]);
    });

    it('returns an empty catalog when no tool is registered', async () => {
      await expect(service.getToolsCatalog()).resolves.toEqual([]);
    });
  });

  describe('queues overview and job lookup (F5)', () => {
    it('marks unregistered queues as unavailable instead of throwing', async () => {
      moduleRef.get.mockImplementation(() => {
        throw new Error('provider not found');
      });

      const overview = await service.getQueuesOverview();

      expect(overview.queues).toHaveLength(5);
      expect(overview.queues.map((q) => q.name)).toEqual([
        'ai-generation',
        'ai-embedding',
        'ai-agent',
        'receipt-scan',
        'expense-scan',
      ]);
      for (const entry of overview.queues) {
        expect(entry.available).toBe(false);
        expect(entry.counts).toBeNull();
        expect(typeof entry.error).toBe('string');
      }
    });

    it('reports live counts for registered queues', async () => {
      const counts = {
        waiting: 2,
        active: 1,
        completed: 10,
        failed: 0,
        delayed: 0,
        paused: 0,
      };
      moduleRef.get.mockReturnValue({ getJobCounts: jest.fn().mockResolvedValue(counts) });

      const overview = await service.getQueuesOverview();

      expect(
        overview.queues.every(
          (q) => q.available && q.counts === counts && q.error === null,
        ),
      ).toBe(true);
    });

    it('rejects an unknown queue name with AI_QUEUE_002', async () => {
      await expect(
        service.getQueueJobStatus('cola-fantasma', '1'),
      ).rejects.toMatchObject({ errorCode: 'AI_QUEUE_002' });
      expect(moduleRef.get).not.toHaveBeenCalled();
    });

    it('rejects a missing job with AI_QUEUE_002', async () => {
      moduleRef.get.mockReturnValue({ getJob: jest.fn().mockResolvedValue(null) });

      await expect(
        service.getQueueJobStatus('ai-generation', '99999'),
      ).rejects.toMatchObject({ errorCode: 'AI_QUEUE_002' });
    });

    it('returns the AIJobResult shape for a known job', async () => {
      moduleRef.get.mockReturnValue({
        getJob: jest.fn().mockResolvedValue({
          id: '42',
          getState: jest.fn().mockResolvedValue('completed'),
          returnvalue: { ok: true },
          failedReason: null,
          progress: 100,
        }),
      });

      await expect(
        service.getQueueJobStatus('receipt-scan', '42'),
      ).resolves.toEqual({
        job_id: '42',
        status: 'completed',
        result: { ok: true },
        error: null,
        progress: 100,
      });
    });
  });
  describe('D14 · configuración ligada a import_document_extract (u4-02)', () => {
    const openRouter = {
      id: 9,
      provider: 'OpenRouter',
      sdk_type: 'openai_compatible',
      label: 'Visión',
      model_id: 'vision-model',
      base_url: 'https://openrouter.ai/api/v1',
      api_key_ref: null,
      is_default: false,
      is_active: true,
      model_type: 'text',
      settings: {},
    };

    it('cambiarla a un proveedor que no es OpenRouter → 422 y nada cambia', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(openRouter);
      prisma.ai_engine_applications!.findFirst.mockResolvedValueOnce({ id: 50 });

      await expect(
        service.update(9, { provider: 'Custom', base_url: 'https://api.example.com/v1' } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED' });
      expect(prisma.ai_engine_applications!.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            key: { in: ['import_document_extract'] },
            OR: [{ config_id: 9 }, { fallback_config_id: 9 }],
          }),
        }),
      );
      expect(prisma.ai_engine_configs.update).not.toHaveBeenCalled();
    });

    it('dejarla «OpenRouter» de nombre pero con otro host → 422', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(openRouter);
      prisma.ai_engine_applications!.findFirst.mockResolvedValueOnce({ id: 50 });
      await expect(
        service.update(9, { base_url: 'https://openrouter.ai.example.com/v1' } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED' });
      expect(prisma.ai_engine_configs.update).not.toHaveBeenCalled();
    });

    it('cambiar solo sdk_type a anthropic_compatible (no envía provider.data_collection) → 422', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(openRouter);
      prisma.ai_engine_applications!.findFirst.mockResolvedValueOnce({ id: 50 });
      await expect(
        service.update(9, { sdk_type: 'anthropic_compatible' } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED' });
      expect(prisma.ai_engine_configs.update).not.toHaveBeenCalled();
    });

    it('sin app ligada, o si sigue siendo OpenRouter, se guarda como hoy', async () => {
      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(openRouter);
      prisma.ai_engine_configs.update.mockResolvedValueOnce({ ...openRouter, provider: 'Custom' });
      await service.update(9, { provider: 'Custom', base_url: 'https://api.example.com/v1' } as any);
      expect(prisma.ai_engine_configs.update).toHaveBeenCalledTimes(1);

      prisma.ai_engine_configs.findUnique.mockResolvedValueOnce(openRouter);
      prisma.ai_engine_configs.update.mockResolvedValueOnce(openRouter);
      prisma.ai_engine_applications!.findFirst.mockClear();
      await service.update(9, { base_url: 'https://openrouter.ai/api/v1/' } as any);
      expect(prisma.ai_engine_applications!.findFirst).not.toHaveBeenCalled();
      expect(prisma.ai_engine_configs.update).toHaveBeenCalledTimes(2);
    });
  });
});
