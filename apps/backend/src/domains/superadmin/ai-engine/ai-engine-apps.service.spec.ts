import {
  AIEngineAppsService,
  AI_APP_TEST_TIMEOUT_BY_TYPE_MS,
  AI_APP_TEST_TIMEOUT_MS,
  isRetentionOpenRouterConfig,
} from './ai-engine-apps.service';
import { isOpenRouterConfig as seedIsOpenRouterConfig } from '../../../../prisma/seeds/import-ai.application';
import { agentDeadlineContext } from '../../../ai-engine/tasks/agent-deadline';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

describe('AIEngineAppsService', () => {
  let service: AIEngineAppsService;
  let prisma: {
    ai_engine_applications: {
      findUnique: jest.Mock;
    };
  };
  let aiEngine: {
    getApplicationModelType: jest.Mock;
    run: jest.Mock;
    runImage: jest.Mock;
    runEmbedding: jest.Mock;
    runVideo: jest.Mock;
    runSpeech: jest.Mock;
    runTranscription: jest.Mock;
    runRerank: jest.Mock;
  };

  const app = {
    id: 10,
    key: 'test_app',
    name: 'Test App',
    output_format: 'text',
    is_active: true,
  };

  beforeEach(() => {
    prisma = {
      ai_engine_applications: {
        findUnique: jest.fn(),
      },
    };
    aiEngine = {
      getApplicationModelType: jest.fn(),
      run: jest.fn(),
      runImage: jest.fn(),
      runEmbedding: jest.fn(),
      runVideo: jest.fn(),
      runSpeech: jest.fn(),
      runTranscription: jest.fn(),
      runRerank: jest.fn(),
    };

    service = new AIEngineAppsService(prisma as any, aiEngine as any);
  });

  it('tests embedding applications with the embedding contract', async () => {
    prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(app);
    aiEngine.getApplicationModelType.mockResolvedValueOnce('embedding');
    aiEngine.runEmbedding.mockResolvedValueOnce({
      success: true,
      embedding: [0.1, 0.2],
    });

    const result = await service.testApplication(10);

    expect(aiEngine.runEmbedding).toHaveBeenCalledWith(
      'test_app',
      expect.objectContaining({ name: 'Test', context: 'Testing' }),
    );
    expect(aiEngine.run).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      content: '[0.1,0.2]',
      model_type: 'embedding',
    });
  });

  it('uses the app output format when it declares a specialized contract', async () => {
    prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
      ...app,
      output_format: 'video',
    });
    aiEngine.getApplicationModelType.mockResolvedValueOnce('text');
    aiEngine.runVideo.mockResolvedValueOnce({
      success: true,
      id: 'job_123',
      status: 'queued',
    });

    const result = await service.testApplication(10);

    expect(aiEngine.runVideo).toHaveBeenCalledWith(
      'test_app',
      expect.objectContaining({ name: 'Test', context: 'Testing' }),
    );
    expect(aiEngine.run).not.toHaveBeenCalled();
    expect(result.model_type).toBe('video');
  });

  it('uses image execution when the app output format is image', async () => {
    prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
      ...app,
      output_format: 'image',
    });
    aiEngine.getApplicationModelType.mockResolvedValueOnce('text');
    aiEngine.runImage.mockResolvedValueOnce({
      success: true,
      imageBase64: 'data:image/png;base64,abc',
    });

    const result = await service.testApplication(10);

    expect(aiEngine.runImage).toHaveBeenCalledWith(
      'test_app',
      expect.objectContaining({ name: 'Test', context: 'Testing' }),
    );
    expect(result.model_type).toBe('image');
  });

  it('adds sample audio when testing audio chat applications', async () => {
    prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(app);
    aiEngine.getApplicationModelType.mockResolvedValueOnce('audio');
    aiEngine.run.mockResolvedValueOnce({
      success: true,
      content: 'OK',
    });

    await service.testApplication(10);

    expect(aiEngine.run).toHaveBeenCalledWith(
      'test_app',
      expect.objectContaining({ name: 'Test', context: 'Testing' }),
      [
        expect.objectContaining({
          role: 'user',
          content: expect.arrayContaining([
            expect.objectContaining({ type: 'input_audio' }),
          ]),
        }),
      ],
    );
  });

  describe('testApplication: plantilla vacía, vex_classifier y agent_guardrail', () => {
    it('app de texto sin prompt_template envía un mensaje de ejemplo en vez de vacío', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        prompt_template: null,
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');
      aiEngine.run.mockResolvedValueOnce({
        success: true,
        content: 'OK',
        usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
      });

      const result = await service.testApplication(10);

      expect(aiEngine.run).toHaveBeenCalledWith(
        'test_app',
        expect.objectContaining({ name: 'Test', context: 'Testing' }),
        [
          expect.objectContaining({
            role: 'user',
            content: expect.stringContaining('OK'),
          }),
        ],
      );
      expect(result).toEqual({
        success: true,
        content: 'OK',
        usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
        error: undefined,
        model_type: 'text',
      });
    });

    it('app de texto con prompt_template no agrega mensaje extra', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        prompt_template: 'Resume {{context}}',
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');
      aiEngine.run.mockResolvedValueOnce({
        success: true,
        content: 'Resumen listo',
      });

      const result = await service.testApplication(10);

      expect(aiEngine.run).toHaveBeenCalledWith(
        'test_app',
        expect.objectContaining({ name: 'Test', context: 'Testing' }),
      );
      expect(result).toMatchObject({
        success: true,
        content: 'Resumen listo',
        model_type: 'text',
      });
    });

    it('vex_classifier usa VexClassifierService real y devuelve veredicto, confianza y modelo', async () => {
      const vexClassifier = {
        invalidate: jest.fn(),
        readConfirmation: jest.fn().mockResolvedValue({
          value: 'accept',
          confidence: 1,
          criteria_version: 'v1',
          latency_ms: 42,
        }),
      };
      const svc = new AIEngineAppsService(
        prisma as any,
        aiEngine as any,
        vexClassifier as any,
      );
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        key: 'vex_classifier',
        output_format: 'json',
        prompt_template: null,
        config: { model_id: 'typesafe/jev-1.14' },
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');

      const result = await svc.testApplication(10);

      expect(vexClassifier.invalidate).toHaveBeenCalledTimes(1);
      expect(vexClassifier.readConfirmation).toHaveBeenCalledTimes(1);
      expect(aiEngine.run).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: true,
        model_type: 'text',
      });
      expect(result.content).toContain('accept');
      expect(result.content).toContain('1.00');
      expect(result.content).toContain('typesafe/jev-1.14');
    });

    it('vex_classifier degradado (unavailable) devuelve success:false con el motivo', async () => {
      const vexClassifier = {
        invalidate: jest.fn(),
        readConfirmation: jest.fn().mockResolvedValue({
          value: 'unavailable',
          reason: 'no_api_key',
          latency_ms: 5,
        }),
      };
      const svc = new AIEngineAppsService(
        prisma as any,
        aiEngine as any,
        vexClassifier as any,
      );
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        key: 'vex_classifier',
        output_format: 'json',
        config: { model_id: 'typesafe/jev-1.14' },
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');

      const result = await svc.testApplication(10);

      expect(result).toMatchObject({
        success: false,
        model_type: 'text',
      });
      expect(result.error).toContain('no_api_key');
      expect(result.error).toContain('typesafe/jev-1.14');
    });

    it('agent_guardrail usa AgentGuardrailService real y devuelve veredicto, confianza y modelo', async () => {
      const agentGuardrail = {
        invalidate: jest.fn(),
        testClassification: jest.fn().mockResolvedValue({
          ok: true,
          verdict: 'in_scope',
          confidence: 0.98,
          model: 'typesafe/jev-1.14',
          usage: { promptTokens: 20, completionTokens: 1, totalTokens: 21 },
        }),
      };
      const svc = new AIEngineAppsService(
        prisma as any,
        aiEngine as any,
        undefined,
        agentGuardrail as any,
      );
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        key: 'agent_guardrail',
        output_format: 'json',
        prompt_template: null,
        config: { model_id: 'typesafe/jev-1.14' },
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');

      const result = await svc.testApplication(10);

      expect(agentGuardrail.testClassification).toHaveBeenCalledTimes(1);
      expect(aiEngine.run).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: true,
        model_type: 'text',
        usage: { promptTokens: 20, completionTokens: 1, totalTokens: 21 },
      });
      expect(result.content).toContain('in_scope');
      expect(result.content).toContain('0.98');
      expect(result.content).toContain('typesafe/jev-1.14');
    });

    it('agent_guardrail fallido devuelve success:false con el motivo', async () => {
      const agentGuardrail = {
        invalidate: jest.fn(),
        testClassification: jest.fn().mockResolvedValue({
          ok: false,
          reason: 'timeout',
          model: 'typesafe/jev-1.14',
        }),
      };
      const svc = new AIEngineAppsService(
        prisma as any,
        aiEngine as any,
        undefined,
        agentGuardrail as any,
      );
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        key: 'agent_guardrail',
        output_format: 'json',
        config: { model_id: 'typesafe/jev-1.14' },
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');

      const result = await svc.testApplication(10);

      expect(result).toMatchObject({
        success: false,
        model_type: 'text',
      });
      expect(result.error).toContain('timeout');
      expect(result.error).toContain('typesafe/jev-1.14');
    });

    it('registra con logger.warn una línea diagnóstica para vex_classifier (éxito y fallo sin texto)', async () => {
      const vexClassifier = {
        invalidate: jest.fn(),
        readConfirmation: jest
          .fn()
          .mockResolvedValueOnce({
            value: 'accept',
            confidence: 0.95,
            criteria_version: 'v1',
            latency_ms: 40,
          })
          .mockResolvedValueOnce({
            value: 'unavailable',
            reason: 'http_error',
            latency_ms: 15,
          }),
      };
      const svc = new AIEngineAppsService(
        prisma as any,
        aiEngine as any,
        vexClassifier as any,
      );
      const warnSpy = jest
        .spyOn((svc as any).logger, 'warn')
        .mockImplementation(() => undefined);

      prisma.ai_engine_applications.findUnique
        .mockResolvedValueOnce({
          ...app,
          key: 'vex_classifier',
          output_format: 'json',
          config: { model_id: 'typesafe/jev-1.14' },
        })
        .mockResolvedValueOnce({
          ...app,
          key: 'vex_classifier',
          output_format: 'json',
          config: { model_id: 'typesafe/jev-1.14' },
        });
      aiEngine.getApplicationModelType
        .mockResolvedValueOnce('text')
        .mockResolvedValueOnce('text');

      await svc.testApplication(44);
      await svc.testApplication(44);

      expect(warnSpy).toHaveBeenCalledTimes(2);
      const okLine = String(warnSpy.mock.calls[0][0]);
      expect(okLine).toContain('app=vex_classifier');
      expect(okLine).toContain('success=true');
      expect(okLine).toContain('model=typesafe/jev-1.14');
      expect(okLine).toMatch(/latency_ms=\d+/);
      expect(okLine).not.toContain('reason=');
      expect(okLine).not.toContain('aplícalo');

      const failLine = String(warnSpy.mock.calls[1][0]);
      expect(failLine).toContain('app=vex_classifier');
      expect(failLine).toContain('success=false');
      expect(failLine).toContain('reason=http_error');
      expect(failLine).toContain('model=typesafe/jev-1.14');
      expect(failLine).toMatch(/latency_ms=\d+/);
    });

    it('registra con logger.warn el resultado de agent_guardrail y agent_guardrail_responder', async () => {
      const agentGuardrail = {
        invalidate: jest.fn(),
        testClassification: jest.fn().mockResolvedValueOnce({
          ok: false,
          reason: 'provider_error',
          model: 'typesafe/jev-1.14',
        }),
      };
      const svc = new AIEngineAppsService(
        prisma as any,
        aiEngine as any,
        undefined,
        agentGuardrail as any,
      );
      const warnSpy = jest
        .spyOn((svc as any).logger, 'warn')
        .mockImplementation(() => undefined);

      prisma.ai_engine_applications.findUnique
        .mockResolvedValueOnce({
          ...app,
          key: 'agent_guardrail',
          output_format: 'json',
          config: { model_id: 'typesafe/jev-1.14' },
        })
        .mockResolvedValueOnce({
          ...app,
          key: 'agent_guardrail_responder',
          output_format: 'text',
          prompt_template: null,
          config: { model_id: 'openai/gpt-4o-mini' },
        })
        .mockResolvedValueOnce({
          ...app,
          key: 'agent_guardrail_responder',
          output_format: 'text',
          prompt_template: null,
          config: { model_id: 'openai/gpt-4o-mini' },
        });
      aiEngine.getApplicationModelType
        .mockResolvedValueOnce('text')
        .mockResolvedValueOnce('text')
        .mockResolvedValueOnce('text');
      aiEngine.run
        .mockResolvedValueOnce({
          success: false,
          error: '400 typesafe/jev-1.14 is a decisions model',
          model: 'typesafe/jev-1.14',
        })
        .mockRejectedValueOnce(new VendixHttpException(ErrorCodes.AI_CONFIG_001));

      await svc.testApplication(45);
      await svc.testApplication(46);
      await svc.testApplication(46);

      expect(warnSpy).toHaveBeenCalledTimes(3);
      expect(String(warnSpy.mock.calls[0][0])).toContain('app=agent_guardrail');
      expect(String(warnSpy.mock.calls[0][0])).toContain('success=false');
      expect(String(warnSpy.mock.calls[0][0])).toContain('reason=provider_error');
      expect(String(warnSpy.mock.calls[0][0])).toContain('model=typesafe/jev-1.14');

      expect(String(warnSpy.mock.calls[1][0])).toContain(
        'app=agent_guardrail_responder',
      );
      expect(String(warnSpy.mock.calls[1][0])).toContain('success=false');
      expect(String(warnSpy.mock.calls[1][0])).toContain(
        'reason=decisions_model_unsupported',
      );
      expect(String(warnSpy.mock.calls[1][0])).toContain('model=typesafe/jev-1.14');

      expect(String(warnSpy.mock.calls[2][0])).toContain(
        'app=agent_guardrail_responder',
      );
      expect(String(warnSpy.mock.calls[2][0])).toContain('reason=AI_CONFIG_001');
      expect(String(warnSpy.mock.calls[2][0])).toContain(
        'model=openai/gpt-4o-mini',
      );
    });

    it.each(['turn_cap', 'timeout'] as const)(
      'vex_classifier reintenta UNA vez con una llamada fresca cuando devuelve %s',
      async (transientReason) => {
        const seenRequestIds: Array<string | undefined> = [];
        const vexClassifier = {
          invalidate: jest.fn(),
          readConfirmation: jest
            .fn()
            .mockImplementationOnce(async () => {
              seenRequestIds.push(RequestContextService.getRequestId());
              return {
                value: 'unavailable',
                reason: transientReason,
                latency_ms: 800,
              };
            })
            .mockImplementationOnce(async () => {
              seenRequestIds.push(RequestContextService.getRequestId());
              return {
                value: 'accept',
                confidence: 0.99,
                criteria_version: 'v1',
                latency_ms: 95,
              };
            }),
        };
        const svc = new AIEngineAppsService(
          prisma as any,
          aiEngine as any,
          vexClassifier as any,
        );
        const warnSpy = jest
          .spyOn((svc as any).logger, 'warn')
          .mockImplementation(() => undefined);
        prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
          ...app,
          key: 'vex_classifier',
          output_format: 'json',
          config: { model_id: 'typesafe/jev-1.14' },
        });
        aiEngine.getApplicationModelType.mockResolvedValueOnce('text');

        const result = await RequestContextService.runIsolated(
          {
            is_super_admin: true,
            is_owner: false,
            request_id: 'req-original-1',
          },
          () => svc.testApplication(44),
        );

        expect(vexClassifier.readConfirmation).toHaveBeenCalledTimes(2);
        expect(seenRequestIds[0]).toBe('req-original-1');
        expect(seenRequestIds[1]).toBeDefined();
        expect(seenRequestIds[1]).not.toBe('req-original-1');
        expect(result.success).toBe(true);
        expect(result.content).toContain('accept');
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0][0])).toContain('success=true');
      },
    );

    it('vex_classifier no reintenta más de una vez si el reintento también falla por timeout', async () => {
      const vexClassifier = {
        invalidate: jest.fn(),
        readConfirmation: jest.fn().mockResolvedValue({
          value: 'unavailable',
          reason: 'timeout',
          latency_ms: 800,
        }),
      };
      const svc = new AIEngineAppsService(
        prisma as any,
        aiEngine as any,
        vexClassifier as any,
      );
      const warnSpy = jest
        .spyOn((svc as any).logger, 'warn')
        .mockImplementation(() => undefined);
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        key: 'vex_classifier',
        output_format: 'json',
        config: { model_id: 'typesafe/jev-1.14' },
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');

      const result = await svc.testApplication(44);

      expect(vexClassifier.readConfirmation).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(false);
      expect(result.error).toContain('timeout');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('success=false');
      expect(String(warnSpy.mock.calls[0][0])).toContain('reason=timeout');
    });

    it('vex_classifier no reintenta en fallos no transitorios (p. ej. no_api_key)', async () => {
      const vexClassifier = {
        invalidate: jest.fn(),
        readConfirmation: jest.fn().mockResolvedValue({
          value: 'unavailable',
          reason: 'no_api_key',
          latency_ms: 5,
        }),
      };
      const svc = new AIEngineAppsService(
        prisma as any,
        aiEngine as any,
        vexClassifier as any,
      );
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        key: 'vex_classifier',
        output_format: 'json',
        config: { model_id: 'typesafe/jev-1.14' },
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');

      const result = await svc.testApplication(44);

      expect(vexClassifier.readConfirmation).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(false);
      expect(result.error).toContain('no_api_key');
    });
  });

  describe('testApplication: un fallo de la prueba es un resultado, no una caída', () => {
    it('app desactivada → success:false inmediato, sin llamar al proveedor', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        is_active: false,
      });

      const result = await service.testApplication(10);

      expect(result).toMatchObject({
        success: false,
        error_code: 'AI_APP_003',
      });
      expect(aiEngine.getApplicationModelType).not.toHaveBeenCalled();
      expect(aiEngine.run).not.toHaveBeenCalled();
    });

    it('proveedor que no responde → error controlado al vencer el plazo', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(app);
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');
      aiEngine.run.mockReturnValueOnce(new Promise(() => undefined));
      (service as unknown as { testTimeoutMs: number }).testTimeoutMs = 30;

      const started = Date.now();
      const result = await service.testApplication(10);

      expect(Date.now() - started).toBeLessThan(2000);
      expect(result).toMatchObject({
        success: false,
        error_code: 'AI_APP_TEST_TIMEOUT',
        model_type: 'text',
      });
    });

    /** `aiEngine.run` falso que no responde y guarda la señal que recibe. */
    function hangingProvider(): { signal: () => AbortSignal | undefined } {
      let captured: AbortSignal | undefined;
      aiEngine.run.mockImplementationOnce(() => {
        captured = agentDeadlineContext.getStore()?.signal;
        return new Promise(() => undefined);
      });
      return { signal: () => captured };
    }

    it('al vencer el plazo, la señal que recibe el proveedor queda abortada', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(app);
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');
      const provider = hangingProvider();
      (service as unknown as { testTimeoutMs: number }).testTimeoutMs = 30;

      const result = await service.testApplication(10);

      expect(result).toMatchObject({ error_code: 'AI_APP_TEST_TIMEOUT' });
      expect(provider.signal()).toBeDefined();
      expect(provider.signal()!.aborted).toBe(true);
    });

    it('el cliente cierra la conexión → se cancela la llamada al proveedor', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(app);
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');
      const provider = hangingProvider();
      const client = new AbortController();

      const pending = service.testApplication(10, client.signal);
      await new Promise((resolve) => setImmediate(resolve));
      expect(provider.signal()!.aborted).toBe(false);
      client.abort();
      const result = await pending;

      expect(provider.signal()!.aborted).toBe(true);
      expect(result).toMatchObject({
        success: false,
        error_code: 'AI_APP_TEST_CANCELLED',
      });
    });

    it('plazo por tipo: video usa su plazo largo, texto el de por defecto', () => {
      expect(AI_APP_TEST_TIMEOUT_BY_TYPE_MS.video).toBeGreaterThanOrEqual(
        180_000,
      );
      expect(AI_APP_TEST_TIMEOUT_BY_TYPE_MS.image).toBeGreaterThan(
        AI_APP_TEST_TIMEOUT_MS,
      );
      expect(AI_APP_TEST_TIMEOUT_BY_TYPE_MS.text).toBeUndefined();
    });

    it('una prueba de video no se corta con el plazo de texto', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        output_format: 'video',
      });
      aiEngine.getApplicationModelType.mockResolvedValueOnce('video');
      aiEngine.runVideo.mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () => resolve({ success: true, id: 'job_1', status: 'queued' }),
              60,
            ),
          ),
      );
      const svc = service as unknown as {
        testTimeoutMs: number;
        testTimeoutByTypeMs: Record<string, number>;
      };
      svc.testTimeoutMs = 20; // texto: se cortaría
      svc.testTimeoutByTypeMs = { video: 2_000 };

      const result = await service.testApplication(10);

      expect(result).toMatchObject({ success: true, model_type: 'video' });
    });

    it('el proveedor lanza → success:false con el motivo, sin propagar la excepción', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(app);
      aiEngine.getApplicationModelType.mockResolvedValueOnce('text');
      aiEngine.run.mockRejectedValueOnce(new Error('401 invalid api key'));

      const result = await service.testApplication(10);

      expect(result).toMatchObject({
        success: false,
        error_code: 'AI_APP_TEST_FAILED',
      });
      expect(result.error).toContain('401 invalid api key');
    });
  });

  describe('model_type cross-validation', () => {
    let prismaFull: {
      ai_engine_applications: {
        findUnique: jest.Mock;
        create: jest.Mock;
        update: jest.Mock;
        findMany: jest.Mock;
        count: jest.Mock;
      };
      ai_engine_configs: {
        findUnique: jest.Mock;
      };
    };
    let serviceFull: AIEngineAppsService;

    beforeEach(() => {
      prismaFull = {
        ai_engine_applications: {
          findUnique: jest.fn(),
          create: jest.fn(),
          update: jest.fn(),
          findMany: jest.fn(),
          count: jest.fn(),
        },
        ai_engine_configs: {
          findUnique: jest.fn(),
        },
      };
      serviceFull = new AIEngineAppsService(
        prismaFull as any,
        aiEngine as any,
      );
    });

    it('create: throws VendixHttpException AI_APP_005 when config model_type differs from app model_type', async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      prismaFull.ai_engine_configs.findUnique.mockResolvedValueOnce({
        id: 1,
        model_type: 'text',
      });

      await expect(
        serviceFull.create({
          key: 'image_app',
          name: 'Image App',
          config_id: 1,
          model_type: 'image',
        } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_APP_005' });

      expect(prismaFull.ai_engine_applications.create).not.toHaveBeenCalled();
    });

    it('create: succeeds and persists model_type when DTO and config types match', async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      prismaFull.ai_engine_configs.findUnique.mockResolvedValueOnce({
        id: 2,
        model_type: 'image',
      });
      prismaFull.ai_engine_applications.create.mockResolvedValueOnce({
        id: 99,
        key: 'image_app',
        model_type: 'image',
      });

      await serviceFull.create({
        key: 'image_app',
        name: 'Image App',
        config_id: 2,
        model_type: 'image',
      } as any);

      expect(prismaFull.ai_engine_applications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            key: 'image_app',
            model_type: 'image',
            config_id: 2,
          }),
        }),
      );
    });

    it("create: when DTO omits model_type, falls back to the config's model_type", async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      prismaFull.ai_engine_configs.findUnique.mockResolvedValueOnce({
        id: 3,
        model_type: 'embedding',
      });
      prismaFull.ai_engine_applications.create.mockResolvedValueOnce({
        id: 100,
        key: 'emb_app',
        model_type: 'embedding',
      });

      await serviceFull.create({
        key: 'emb_app',
        name: 'Embedding App',
        config_id: 3,
      } as any);

      expect(prismaFull.ai_engine_applications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            model_type: 'embedding',
          }),
        }),
      );
    });

    it('create: persists the required ai_feature_category (F1)', async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      prismaFull.ai_engine_applications.create.mockResolvedValueOnce({
        id: 102,
        key: 'ocr_app',
        ai_feature_category: 'async_queue',
      });

      await serviceFull.create({
        key: 'ocr_app',
        name: 'OCR App',
        ai_feature_category: 'async_queue',
      } as any);

      expect(prismaFull.ai_engine_applications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            ai_feature_category: 'async_queue',
          }),
        }),
      );
    });

    it('update: explicit null category leaves the stored value unchanged (F1)', async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce({
        id: 51,
        key: 'ocr_app',
        ai_feature_category: 'async_queue',
      });
      prismaFull.ai_engine_applications.update.mockResolvedValueOnce({
        id: 51,
        key: 'ocr_app',
        ai_feature_category: 'async_queue',
      });

      await serviceFull.update(51, {
        ai_feature_category: null,
      } as any);

      expect(prismaFull.ai_engine_applications.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            ai_feature_category: undefined,
          }),
        }),
      );
    });

    it('create: defaults to text when neither DTO nor config declare a model_type', async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      prismaFull.ai_engine_applications.create.mockResolvedValueOnce({
        id: 101,
        key: 'plain_app',
        model_type: 'text',
      });

      await serviceFull.create({
        key: 'plain_app',
        name: 'Plain App',
      } as any);

      expect(prismaFull.ai_engine_configs.findUnique).not.toHaveBeenCalled();
      expect(prismaFull.ai_engine_applications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            model_type: 'text',
          }),
        }),
      );
    });

    it('update: throws AI_APP_005 when a new config_id has a different model_type than the existing app', async () => {
      // First findUnique call inside update() resolves the existing row.
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce({
        id: 50,
        key: 'image_app',
        model_type: 'image',
      });
      prismaFull.ai_engine_configs.findUnique.mockResolvedValueOnce({
        id: 7,
        model_type: 'text',
      });

      await expect(
        serviceFull.update(50, {
          config_id: 7,
        } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_APP_005' });

      expect(prismaFull.ai_engine_applications.update).not.toHaveBeenCalled();
    });

    it('create: rejects a fallback config of another model_type (AI_APP_005)', async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      prismaFull.ai_engine_configs.findUnique
        .mockResolvedValueOnce({ id: 1, model_type: 'text' })
        .mockResolvedValueOnce({ id: 2, is_active: true, model_type: 'image' });

      await expect(
        serviceFull.create({
          key: 'chat_app',
          name: 'Chat',
          config_id: 1,
          fallback_config_id: 2,
        } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_APP_005' });
      expect(prismaFull.ai_engine_applications.create).not.toHaveBeenCalled();
    });

    it('create: accepts an active fallback of the same model_type', async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      prismaFull.ai_engine_configs.findUnique
        .mockResolvedValueOnce({ id: 1, model_type: 'text' })
        .mockResolvedValueOnce({ id: 2, is_active: true, model_type: 'text' });
      prismaFull.ai_engine_applications.create.mockResolvedValueOnce({ id: 5 });

      await serviceFull.create({
        key: 'chat_app',
        name: 'Chat',
        config_id: 1,
        fallback_config_id: 2,
      } as any);
      expect(prismaFull.ai_engine_applications.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ fallback_config_id: 2 }),
        }),
      );
    });

    it('update: changing model_type re-validates the stored fallback (AI_APP_005)', async () => {
      prismaFull.ai_engine_applications.findUnique.mockResolvedValueOnce({
        id: 50,
        key: 'chat_app',
        model_type: 'text',
        config_id: null,
        fallback_config_id: 9,
      });
      prismaFull.ai_engine_configs.findUnique.mockResolvedValueOnce({
        id: 9,
        is_active: true,
        model_type: 'text',
      });

      await expect(
        serviceFull.update(50, { model_type: 'image' } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_APP_005' });
      expect(prismaFull.ai_engine_applications.update).not.toHaveBeenCalled();
    });

    it('findAll: passes the model_type filter to the Prisma where clause', async () => {
      prismaFull.ai_engine_applications.findMany.mockResolvedValueOnce([]);
      prismaFull.ai_engine_applications.count.mockResolvedValueOnce(0);

      await serviceFull.findAll({
        page: 1,
        limit: 10,
        model_type: 'image',
      } as any);

      expect(prismaFull.ai_engine_applications.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ model_type: 'image' }),
        }),
      );
      expect(prismaFull.ai_engine_applications.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ model_type: 'image' }),
        }),
      );
    });
  });

  describe('remove: las aplicaciones del sistema no se borran', () => {
    let deleteMock: jest.Mock;

    beforeEach(() => {
      deleteMock = jest.fn();
      (prisma.ai_engine_applications as any).delete = deleteMock;
    });

    it.each(['vexi_voice_tts', 'vexi_voice_stt', 'vex_assistant'])(
      'rechaza borrar %s con 409 AI_APP_006 y no toca la fila',
      async (key) => {
        prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
          ...app,
          key,
        });

        const error = await service.remove(10).catch((e) => e);

        expect(error).toBeInstanceOf(VendixHttpException);
        expect(error.getStatus()).toBe(409);
        expect(error.getResponse()).toEqual(
          expect.objectContaining({
            error_code: 'AI_APP_006',
            message:
              'Esta aplicación la usa el sistema; puedes editarla o apagarla, pero no borrarla',
          }),
        );
        expect(deleteMock).not.toHaveBeenCalled();
      },
    );

    it('borra una aplicación que no es del sistema', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(app);

      await service.remove(10);

      expect(deleteMock).toHaveBeenCalledWith({ where: { id: 10 } });
    });

    it('sigue respondiendo 404 cuando la aplicación no existe', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(null);

      const error = await service.remove(10).catch((e) => e);

      expect(error.getStatus()).toBe(404);
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it('findOne marca is_system según la clave', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        ...app,
        key: 'vexi_voice_tts',
      });
      await expect(service.findOne(10)).resolves.toEqual(
        expect.objectContaining({ is_system: true }),
      );

      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(app);
      await expect(service.findOne(10)).resolves.toEqual(
        expect.objectContaining({ is_system: false }),
      );
    });
  });
  describe('D14 · import_document_extract solo con OpenRouter (u4-02)', () => {
    it('la regla de la semilla y la del candado de superadmin dicen lo mismo (sin deriva entre las dos copias)', () => {
      const cases: Array<{ base_url: string | null; sdk_type: string }> = [
        { base_url: 'https://openrouter.ai/api/v1', sdk_type: 'openai_compatible' },
        { base_url: ' https://eu.openrouter.ai/api/v1 ', sdk_type: 'openai_compatible' },
        { base_url: 'https://OpenRouter.ai/api/v1', sdk_type: 'openai_compatible' },
        { base_url: 'https://openrouter.ai/api/v1', sdk_type: 'anthropic_compatible' },
        { base_url: 'http://openrouter.ai/api/v1', sdk_type: 'openai_compatible' },
        { base_url: 'https://openrouter.ai.example.com/v1', sdk_type: 'openai_compatible' },
        { base_url: 'https://api.openai.com/v1', sdk_type: 'openai_compatible' },
        { base_url: 'https://example.com/?r=openrouter.ai', sdk_type: 'openai_compatible' },
        { base_url: '', sdk_type: 'openai_compatible' },
        { base_url: null, sdk_type: 'openai_compatible' },
        { base_url: 'no es una url', sdk_type: 'openai_compatible' },
      ];
      const verdicts = cases.map((c) => [isRetentionOpenRouterConfig(c), seedIsOpenRouterConfig(c)]);
      expect(verdicts.map(([admin, seed]) => admin === seed)).toEqual(cases.map(() => true));
      expect(verdicts.map(([admin]) => admin)).toEqual([
        true, true, true, false, false, false, false, false, false, false, false,
      ]);
    });

    const configs: Record<number, { id: number; model_type: string; is_active: boolean; provider: string; base_url: string | null; sdk_type?: string }> = {
      1: { id: 1, model_type: 'text', is_active: true, sdk_type: 'openai_compatible', provider: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1' },
      2: { id: 2, model_type: 'text', is_active: true, sdk_type: 'openai_compatible', provider: 'Custom', base_url: 'https://api.example.com/v1' },
      3: { id: 3, model_type: 'text', is_active: true, sdk_type: 'openai_compatible', provider: 'Gateway', base_url: 'https://openrouter.ai/api/v1' },
      4: { id: 4, model_type: 'text', is_active: true, sdk_type: 'openai_compatible', provider: 'OpenRouter', base_url: 'https://api.example.com/v1' },
      5: { id: 5, model_type: 'text', is_active: true, sdk_type: 'openai_compatible', provider: 'OpenRouter', base_url: null },
      6: { id: 6, model_type: 'text', is_active: true, sdk_type: 'openai_compatible', provider: 'Custom', base_url: 'https://openrouter.ai.example.com/v1' },
      7: { id: 7, model_type: 'text', is_active: true, sdk_type: 'anthropic_compatible', provider: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1' },
    };
    let rows: Record<string, unknown>[];
    let prismaLock: {
      ai_engine_applications: { findUnique: jest.Mock; create: jest.Mock; update: jest.Mock };
      ai_engine_configs: { findUnique: jest.Mock };
    };
    let lockService: AIEngineAppsService;

    beforeEach(() => {
      rows = [
        { id: 50, key: 'import_document_extract', model_type: 'text', config_id: 1, fallback_config_id: null },
        { id: 51, key: 'invoice_ocr', model_type: 'text', config_id: 1, fallback_config_id: null },
      ];
      prismaLock = {
        ai_engine_applications: {
          findUnique: jest.fn(async ({ where }: { where: { id?: number; key?: string } }) =>
            rows.find((r) => (where.id !== undefined ? r.id === where.id : r.key === where.key)) ?? null,
          ),
          create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 99, ...data })),
          update: jest.fn(async ({ where, data }: { where: { id: number }; data: Record<string, unknown> }) => {
            const row = rows.find((r) => r.id === where.id)!;
            Object.assign(row, data);
            return row;
          }),
        },
        ai_engine_configs: {
          findUnique: jest.fn(async ({ where }: { where: { id: number } }) => configs[where.id] ?? null),
        },
      };
      lockService = new AIEngineAppsService(prismaLock as any, aiEngine as any);
    });

    it('guardar import_document_extract con una configuración no OpenRouter → 422 y nada cambia', async () => {
      const before = JSON.stringify(rows);
      await expect(lockService.update(50, { config_id: 2 } as any)).rejects.toMatchObject({
        errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED',
      });
      await expect(lockService.update(50, { fallback_config_id: 2 } as any)).rejects.toMatchObject({
        errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED',
      });
      expect(prismaLock.ai_engine_applications.update).not.toHaveBeenCalled();
      expect(JSON.stringify(rows)).toBe(before);
      expect(
        new VendixHttpException(ErrorCodes.AI_APP_RETENTION_PROVIDER_REQUIRED).getStatus(),
      ).toBe(422);
    });

    it('crear import_document_extract con una configuración no OpenRouter → 422; renombrar otra app a esa clave también', async () => {
      prismaLock.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      await expect(
        lockService.create({ key: 'import_document_extract', name: 'X', config_id: 2 } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED' });
      expect(prismaLock.ai_engine_applications.create).not.toHaveBeenCalled();

      rows.splice(0, 1); // the key is free: only the rename is checked
      rows[0].config_id = 2;
      await expect(lockService.update(51, { key: 'import_document_extract' } as any)).rejects.toMatchObject({
        errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED',
      });
    });

    it('el nombre «OpenRouter» no basta: base_url de otro host, sin base_url o un host que solo contiene openrouter.ai → 422', async () => {
      const before = JSON.stringify(rows);
      for (const id of [4, 5, 6]) {
        await expect(lockService.update(50, { config_id: id } as any)).rejects.toMatchObject({
          errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED',
        });
      }
      expect(prismaLock.ai_engine_applications.update).not.toHaveBeenCalled();
      expect(JSON.stringify(rows)).toBe(before);
    });

    it('host openrouter.ai con sdk_type anthropic_compatible (no envía provider.data_collection) → 422', async () => {
      const before = JSON.stringify(rows);
      await expect(lockService.update(50, { config_id: 7 } as any)).rejects.toMatchObject({
        errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED',
      });
      await expect(lockService.update(50, { fallback_config_id: 7 } as any)).rejects.toMatchObject({
        errorCode: 'AI_APP_RETENTION_PROVIDER_REQUIRED',
      });
      expect(prismaLock.ai_engine_applications.update).not.toHaveBeenCalled();
      expect(JSON.stringify(rows)).toBe(before);
    });

    it('import_document_extract con OpenRouter (host openrouter.ai) se guarda', async () => {
      await lockService.update(50, { config_id: 3, fallback_config_id: 1 } as any);
      expect(prismaLock.ai_engine_applications.update).toHaveBeenCalledTimes(1);
      expect(rows[0]).toMatchObject({ config_id: 3, fallback_config_id: 1 });
    });

    it('otra app con esa configuración no OpenRouter se guarda como hoy', async () => {
      await lockService.update(51, { config_id: 2 } as any);
      expect(rows[1]).toMatchObject({ config_id: 2 });
      prismaLock.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      await lockService.create({ key: 'otra_app', name: 'Otra', config_id: 2 } as any);
      expect(prismaLock.ai_engine_applications.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ key: 'otra_app', config_id: 2 }) }),
      );
    });
  });
});
