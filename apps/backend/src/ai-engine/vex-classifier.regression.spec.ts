import { AI_CONFIG_KEY_INCLUDE } from './ai-config-security';
import {
  CHAT_COMPLETIONS_ENDPOINT,
  ClassifierHttpClient,
  DECISIONS_ENDPOINT,
  VexClassifierService,
} from './vex-classifier.service';
import { RequestContextService } from '../common/context/request-context.service';

/**
 * Regression pin for the generic classifier client (T0.3): Vex keeps using
 * `vex_classifier` with byte-identical requests, the same verdicts and the
 * same span attributes. Bodies are compared as exact strings (key order
 * included) so any drift in the wire contract fails here.
 */

const CONFIRM_INSTRUCTIONS =
  'Vex le hizo a la persona la pregunta pendiente y quedó una tarjeta esperando aprobación. Clasifica solo lo que la persona respondió a esa pregunta.';
const CONFIRM_CRITERIA = {
  accept:
    'Acepta sin condiciones lo que se le propuso (sí, dale, hágale, de una, listo, ok, apruebo).',
  reject:
    'Rechaza o cancela lo propuesto (no, mejor no, cancela, déjalo así, espera, todavía no).',
  ambiguous:
    'No responde la pregunta, pone condiciones, pide cambios, pregunta otra cosa o no se puede saber.',
};
const CONFIRM_STATE =
  'Pregunta pendiente de Vex: ¿Aplico el lote?\nRespuesta de la persona: dale';

function appRow(model: string, metadata: Record<string, unknown> = {}) {
  return {
    key: 'vex_classifier',
    is_active: true,
    rate_limit: { max_calls_per_turn: 5 },
    retry_config: { timeout_ms: 50, max_retries: 1 },
    metadata: { criteria_version: 'v2', ...metadata },
    config: {
      provider: 'openrouter',
      model_id: model,
      base_url: null,
      api_key_ref: 'sk-spec',
      is_active: true,
    },
  };
}

function ok(body: unknown) {
  return { status: 200, json: async () => body };
}

function chatReply(content: string, usage?: Record<string, unknown>) {
  return ok({
    id: 'c1',
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    ...(usage ? { usage } : {}),
  });
}

function build(row: unknown, http: jest.Mock) {
  const prisma = {
    ai_engine_applications: { findUnique: jest.fn().mockResolvedValue(row) },
  };
  const trace = { startSpan: jest.fn(() => undefined), endSpan: jest.fn() };
  const service = new VexClassifierService(
    prisma as any,
    trace as any,
    http as unknown as ClassifierHttpClient,
  );
  return { service, prisma, trace };
}

function inTurn<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
  return RequestContextService.asyncLocalStorage.run(
    { request_id: requestId } as any,
    fn,
  );
}

describe('VexClassifierService — regresión del cliente genérico', () => {
  it('Decisions: cuerpo idéntico byte a byte, lee la fila vex_classifier', async () => {
    const http = jest.fn().mockResolvedValue(
      ok({
        id: 'd1',
        answers: { verdict: { type: 'choice', choice: 'accept', confidence: 0.92 } },
      }),
    );
    const { service, prisma, trace } = build(appRow('typesafe/jev-1.14'), http);
    const verdict = await service.readConfirmation('dale', '¿Aplico el lote?');

    expect(prisma.ai_engine_applications.findUnique).toHaveBeenCalledWith({
      where: { key: 'vex_classifier' },
      include: { config: { include: AI_CONFIG_KEY_INCLUDE } },
    });
    expect(verdict).toEqual({
      value: 'accept',
      confidence: 0.92,
      criteria_version: 'v2',
      latency_ms: expect.any(Number),
    });
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(DECISIONS_ENDPOINT);
    expect(init).toMatchObject({
      method: 'POST',
      headers: { Authorization: 'Bearer sk-spec', 'Content-Type': 'application/json' },
      redirect: 'error',
    });
    expect(init.body).toBe(
      JSON.stringify({
        model: 'typesafe/jev-1.14',
        state: CONFIRM_STATE,
        questions: {
          verdict: {
            type: 'choice',
            instructions: `${CONFIRM_INSTRUCTIONS} (criterios v2)`,
            criteria: CONFIRM_CRITERIA,
          },
        },
      }),
    );
    expect(trace.startSpan).toHaveBeenCalledWith('verifier', {
      classifier_question: 'confirmation',
    });
    const end = trace.endSpan.mock.calls[0][1];
    expect(end.status).toBe('ok');
    expect(end.error_code).toBeUndefined();
    expect(end.attributes).toEqual({
      classifier_question: 'confirmation',
      classifier_verdict: 'accept',
      classifier_adapter: 'decisions',
      classifier_model: 'typesafe/jev-1.14',
    });
  });

  it('Chat: mensajes, response_format y turno de reparación idénticos', async () => {
    const http = jest
      .fn()
      .mockResolvedValueOnce(chatReply('claro que sí'))
      .mockResolvedValueOnce(chatReply('{"verdict":"reject"}'));
    const { service } = build(
      appRow('openai/gpt-5-mini', { temperature: 0, max_tokens: 20 }),
      http,
    );
    const verdict = await service.readConfirmation('dale', '¿Aplico el lote?');
    expect(verdict).toEqual({
      value: 'reject',
      confidence: null,
      criteria_version: 'v2',
      latency_ms: expect.any(Number),
    });
    expect(http).toHaveBeenCalledTimes(2);
    expect(http.mock.calls[0][0]).toBe(CHAT_COMPLETIONS_ENDPOINT);

    const shape = '{"verdict": "<accept | reject | ambiguous>"}';
    const system = [
      `${CONFIRM_INSTRUCTIONS} (criterios v2)`,
      `Valores permitidos para "verdict":\n${Object.entries(CONFIRM_CRITERIA)
        .map(([value, text]) => `- "${value}": ${text}`)
        .join('\n')}`,
      `Responde SOLO con un objeto JSON válido, sin texto adicional ni bloques de código, con exactamente esta forma: ${shape}`,
    ].join('\n\n');
    const first = [
      { role: 'system', content: system },
      { role: 'user', content: CONFIRM_STATE },
    ];
    expect(http.mock.calls[0][1].body).toBe(
      JSON.stringify({
        model: 'openai/gpt-5-mini',
        messages: first,
        temperature: 0,
        max_tokens: 20,
        response_format: { type: 'json_object' },
      }),
    );
    expect(http.mock.calls[1][1].body).toBe(
      JSON.stringify({
        model: 'openai/gpt-5-mini',
        messages: [
          ...first,
          { role: 'assistant', content: 'claro que sí' },
          {
            role: 'user',
            content: `Tu respuesta no es válida. Responde SOLO con JSON con exactamente esta forma: ${shape}`,
          },
        ],
        temperature: 0,
        max_tokens: 20,
        response_format: { type: 'json_object' },
      }),
    );
  });

  it('Chat: una clave extra invalida la respuesta igual que antes', async () => {
    const http = jest
      .fn()
      .mockResolvedValue(chatReply('{"verdict":"accept","why":"x"}'));
    const { service } = build(appRow('openai/gpt-5-mini'), http);
    await expect(
      service.readConfirmation('dale', '¿Aplico el lote?'),
    ).resolves.toMatchObject({ value: 'unavailable', reason: 'invalid_response' });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('timeouts de Vex siguen saliendo de retry_config, no de metadata', async () => {
    const http = jest.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          init.signal.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    );
    const row = appRow('typesafe/jev-1.14', { timeout_ms: 5_000, total_timeout_ms: 5_000 });
    const { service } = build(
      { ...row, retry_config: { timeout_ms: 100, total_timeout_ms: 600, max_retries: 1 } },
      http as unknown as jest.Mock,
    );
    const verdict = await inTurn('turn-reg', () =>
      service.readConfirmation('dale', '¿Aplico?'),
    );
    expect(verdict).toMatchObject({ value: 'unavailable', reason: 'timeout' });
    expect(verdict.latency_ms).toBeLessThan(1_000);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('degradación: span con error_code VEX_CLASSIFIER_* y nunca lanza', async () => {
    const http = jest.fn();
    const { service, trace } = build(null, http);
    await expect(service.isWritePromise('voy a crear')).resolves.toEqual({
      value: 'unavailable',
      reason: 'not_configured',
      criteria_version: undefined,
      latency_ms: expect.any(Number),
    });
    const end = trace.endSpan.mock.calls[0][1];
    expect(end.status).toBe('error');
    expect(end.error_code).toBe('VEX_CLASSIFIER_NOT_CONFIGURED');
    expect(end.attributes).toEqual({
      classifier_question: 'write_promise',
      classifier_verdict: 'unavailable',
      classifier_degradation: 'not_configured',
    });
  });
});
