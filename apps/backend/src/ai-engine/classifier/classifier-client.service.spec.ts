import { AI_CONFIG_KEY_INCLUDE } from '../ai-config-security';
import {
  BATCH_CLASSIFIER_DEFAULTS,
  CHAT_COMPLETIONS_ENDPOINT,
  ClassifierClientService,
  ClassifierHttpClient,
  ClassifierProfile,
  DECISIONS_ENDPOINT,
  MAX_QUESTIONS_PER_CALL,
  UNCERTAIN_CHOICE,
  UNCERTAIN_CRITERION,
  UNCERTAIN_MAX_CONFIDENCE,
} from './classifier-client.service';

const APP = 'batch_spec_classifier';
const PROFILE: ClassifierProfile = {
  appKey: APP,
  errorCodePrefix: 'BATCH_SPEC_CLASSIFIER',
  ...BATCH_CLASSIFIER_DEFAULTS,
};

function appRow(overrides: Record<string, unknown> = {}, model = 'typesafe/jev-1.14') {
  return {
    key: APP,
    is_active: true,
    rate_limit: {},
    retry_config: { max_retries: 1 },
    metadata: { criteria_version: 'v1' },
    config: {
      provider: 'openrouter',
      model_id: model,
      base_url: null,
      api_key_ref: 'sk-spec',
      is_active: true,
    },
    ...overrides,
  };
}

function ok(body: unknown) {
  return { status: 200, json: async () => body };
}

function hanging() {
  return jest.fn(
    (_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) =>
        init.signal.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
  );
}

function build(row: unknown, http: jest.Mock) {
  const prisma = {
    ai_engine_applications: { findUnique: jest.fn().mockResolvedValue(row) },
  };
  const trace = { startSpan: jest.fn(() => undefined), endSpan: jest.fn() };
  const client = new ClassifierClientService(
    prisma as any,
    trace as any,
    http as unknown as ClassifierHttpClient,
  );
  return { client, prisma, trace };
}

const TABLE_QUESTIONS = {
  module: {
    instructions: '¿Qué módulo de Vendix describe la tabla?',
    criteria: { products: 'Productos', customers: 'Clientes' },
    allowUncertain: true as const,
  },
  movement: {
    instructions: '¿Qué movimiento representa?',
    criteria: { create: 'Altas nuevas', update: 'Actualiza existentes' },
  },
};

const STATE = 'Encabezados: SKU | Nombre | Precio\nFila: [SKU-1] | Camisa | 20000';

describe('ClassifierClientService', () => {
  describe('parametrizado por clave de aplicación', () => {
    it('lee la fila de la clave del perfil, no vex_classifier', async () => {
      const http = jest.fn();
      const { client, prisma } = build(null, http);
      const result = await client.ask(PROFILE, {
        label: 'table',
        state: STATE,
        questions: TABLE_QUESTIONS,
      });
      expect(prisma.ai_engine_applications.findUnique).toHaveBeenCalledWith({
        where: { key: APP },
        include: { config: { include: AI_CONFIG_KEY_INCLUDE } },
      });
      expect(result.reason).toBe('not_configured');
      expect(result.answers.module).toMatchObject({ value: 'unavailable', reason: 'not_configured' });
      expect(result.answers.movement).toMatchObject({ value: 'unavailable', reason: 'not_configured' });
      expect(http).not.toHaveBeenCalled();
    });

    it('cada clave tiene su propia caché de configuración e invalidate(clave) solo relee esa', async () => {
      const http = jest.fn();
      const findUnique = jest.fn(async ({ where }: { where: { key: string } }) =>
        where.key === APP ? null : null,
      );
      const client = new ClassifierClientService(
        { ai_engine_applications: { findUnique } } as any,
        undefined,
        http as unknown as ClassifierHttpClient,
      );
      const other: ClassifierProfile = { ...PROFILE, appKey: 'other_classifier' };
      const req = { label: 't', state: STATE, questions: TABLE_QUESTIONS };
      await client.ask(PROFILE, req);
      await client.ask(other, req);
      await client.ask(PROFILE, req);
      expect(findUnique).toHaveBeenCalledTimes(2);
      client.invalidate(APP);
      await client.ask(PROFILE, req);
      await client.ask(other, req);
      expect(findUnique).toHaveBeenCalledTimes(3);
      client.invalidate();
      await client.ask(other, req);
      expect(findUnique).toHaveBeenCalledTimes(4);
    });
  });

  describe('varias preguntas por llamada', () => {
    it('Decisions: un solo POST con el mapa questions y respuestas tipadas por id', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({
          answers: {
            module: { type: 'choice', choice: 'products', confidence: 0.93 },
            movement: { type: 'choice', choice: 'create' },
          },
        }),
      );
      const { client } = build(appRow(), http);
      const result = await client.ask(PROFILE, {
        label: 'table',
        state: STATE,
        instructions: 'Clasifica una tabla importada.',
        questions: TABLE_QUESTIONS,
      });
      expect(http).toHaveBeenCalledTimes(1);
      const [url, init] = http.mock.calls[0];
      expect(url).toBe(DECISIONS_ENDPOINT);
      const body = JSON.parse(init.body);
      expect(body.state).toBe(STATE);
      expect(Object.keys(body.questions)).toEqual(['module', 'movement']);
      expect(body.questions.module).toEqual({
        type: 'choice',
        instructions:
          'Clasifica una tabla importada.\n¿Qué módulo de Vendix describe la tabla? (criterios v1)',
        criteria: {
          products: 'Productos',
          customers: 'Clientes',
          [UNCERTAIN_CHOICE]: UNCERTAIN_CRITERION,
        },
      });
      // `uncertain` only where the question asked for it.
      expect(body.questions.movement.criteria).toEqual(TABLE_QUESTIONS.movement.criteria);
      expect(result.reason).toBeUndefined();
      expect(result.answers.module).toMatchObject({ value: 'products', confidence: 0.93 });
      // Confidence missing → null, never invented.
      expect(result.answers.movement).toMatchObject({ value: 'create', confidence: null });
    });

    it('Decisions: una respuesta inválida o rechazada degrada solo su pregunta', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({
          answers: {
            module: { type: 'choice', choice: 'invoices', confidence: 0.9 },
            movement: { type: 'refusal' },
          },
        }),
      );
      const { client } = build(appRow(), http);
      const three = {
        ...TABLE_QUESTIONS,
        source: { instructions: '¿Sistema de origen?', criteria: { vendix: 'Vendix', other: 'Otro' } },
      };
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: three });
      expect(result.reason).toBeUndefined();
      expect(result.answers.module).toMatchObject({ value: 'unavailable', reason: 'invalid_response' });
      expect(result.answers.movement).toMatchObject({ value: 'unavailable', reason: 'refusal' });
      expect(result.answers.source).toMatchObject({ value: 'unavailable', reason: 'invalid_response' });
    });

    it('la opción uncertain se devuelve como valor tipado', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({ answers: { module: { type: 'choice', choice: 'uncertain', confidence: 0.4 }, movement: { type: 'choice', choice: 'update', confidence: 0.8 } } }),
      );
      const { client } = build(appRow(), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.answers.module).toMatchObject({ value: UNCERTAIN_CHOICE, confidence: 0.4 });
    });

    it('uncertain siempre sale con confianza < 0,5 aunque el proveedor diga más (o nada)', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({ answers: { module: { type: 'choice', choice: 'uncertain', confidence: 0.92 }, movement: { type: 'choice', choice: 'update', confidence: 0.92 } } }),
      );
      const { client } = build(appRow(), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(UNCERTAIN_MAX_CONFIDENCE).toBeLessThan(0.5);
      expect(result.answers.module).toMatchObject({ value: UNCERTAIN_CHOICE, confidence: UNCERTAIN_MAX_CONFIDENCE });
      expect(result.answers.movement).toMatchObject({ value: 'update', confidence: 0.92 });

      const chat = jest.fn().mockResolvedValue(
        ok({ choices: [{ message: { content: '{"module":"uncertain","movement":"update"}' }, finish_reason: 'stop' }] }),
      );
      const viaChat = build(appRow({}, 'openai/gpt-5-mini'), chat).client;
      const chatResult = await viaChat.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(chatResult.answers.module).toMatchObject({ value: UNCERTAIN_CHOICE, confidence: UNCERTAIN_MAX_CONFIDENCE });
      expect(chatResult.answers.movement).toMatchObject({ value: 'update', confidence: null });
    });

    it('uncertain no pasa un min_confidence ≥ 0,5', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({ answers: { module: { type: 'choice', choice: 'uncertain', confidence: 0.92 }, movement: { type: 'choice', choice: 'update', confidence: 0.92 } } }),
      );
      const { client } = build(appRow({ metadata: { min_confidence: 0.5 } }), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.answers.module).toMatchObject({ value: 'unavailable', reason: 'low_confidence' });
      expect(result.answers.movement).toMatchObject({ value: 'update' });
    });

    it('Chat: JSON estricto con todas las claves, confidence null', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({
          choices: [{ message: { content: '{"module":"customers","movement":"update"}' }, finish_reason: 'stop' }],
        }),
      );
      const { client } = build(appRow({}, 'openai/gpt-5-mini'), http);
      const result = await client.ask(PROFILE, {
        label: 't',
        state: STATE,
        instructions: 'Clasifica una tabla importada.',
        questions: TABLE_QUESTIONS,
      });
      const [url, init] = http.mock.calls[0];
      expect(url).toBe(CHAT_COMPLETIONS_ENDPOINT);
      const body = JSON.parse(init.body);
      const system: string = body.messages[0].content;
      expect(system).toContain('Clasifica una tabla importada. (criterios v1)');
      expect(system).toContain('Pregunta "module": ¿Qué módulo de Vendix describe la tabla?');
      expect(system).toContain(`- "${UNCERTAIN_CHOICE}": ${UNCERTAIN_CRITERION}`);
      expect(system).toContain(
        '{"module": "<products | customers | uncertain>", "movement": "<create | update>"}',
      );
      expect(body.messages[1]).toEqual({ role: 'user', content: STATE });
      expect(result.answers.module).toMatchObject({ value: 'customers', confidence: null });
      expect(result.answers.movement).toMatchObject({ value: 'update', confidence: null });
    });

    it('Chat: una respuesta parcial pide reparación y conserva lo ya válido', async () => {
      const http = jest
        .fn()
        .mockResolvedValueOnce(ok({ choices: [{ message: { content: '{"module":"products","movement":"borrar"}' } }] }))
        .mockResolvedValueOnce(ok({ choices: [{ message: { content: '{"movement":"create"}' } }] }));
      const { client } = build(appRow({}, 'openai/gpt-5-mini'), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(http).toHaveBeenCalledTimes(2);
      const repair = JSON.parse(http.mock.calls[1][1].body).messages;
      expect(repair[3].content).toContain('Tu respuesta no es válida');
      expect(result.answers.module).toMatchObject({ value: 'products' });
      expect(result.answers.movement).toMatchObject({ value: 'create' });
    });

    it('Chat: tras la reparación, lo que siga inválido queda unavailable y lo válido se entrega', async () => {
      const http = jest
        .fn()
        .mockResolvedValue(ok({ choices: [{ message: { content: '{"module":"products"}' } }] }));
      const { client } = build(appRow({}, 'openai/gpt-5-mini'), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(http).toHaveBeenCalledTimes(2);
      expect(result.reason).toBeUndefined();
      expect(result.answers.module).toMatchObject({ value: 'products' });
      expect(result.answers.movement).toMatchObject({ value: 'unavailable', reason: 'invalid_response' });
    });

    it('Chat: claves desconocidas invalidan la respuesta completa', async () => {
      const http = jest
        .fn()
        .mockResolvedValue(ok({ choices: [{ message: { content: '{"module":"products","movement":"create","extra":"x"}' } }] }));
      const { client } = build(appRow({}, 'openai/gpt-5-mini'), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.reason).toBe('invalid_response');
      expect(result.answers.module).toMatchObject({ value: 'unavailable', reason: 'invalid_response' });
    });
  });

  describe('solicitud inválida → unavailable sin red', () => {
    it.each([
      ['sin preguntas', {}],
      ['id con mayúsculas', { Module: TABLE_QUESTIONS.module }],
      ['criterios vacíos', { module: { instructions: 'x', criteria: {} } }],
      [
        'demasiadas preguntas',
        Object.fromEntries(
          Array.from({ length: MAX_QUESTIONS_PER_CALL + 1 }, (_, i) => [`q${i}`, TABLE_QUESTIONS.movement]),
        ),
      ],
    ])('%s', async (_name, questions) => {
      const http = jest.fn();
      const { client, prisma } = build(appRow(), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: questions as any });
      expect(result.reason).toBe('invalid_request');
      expect(http).not.toHaveBeenCalled();
      expect(prisma.ai_engine_applications.findUnique).not.toHaveBeenCalled();
    });

    it('nunca lanza aunque la solicitud no sea un objeto', async () => {
      const http = jest.fn();
      const { client } = build(appRow(), http);
      await expect(client.ask(PROFILE, null as any)).resolves.toMatchObject({ reason: 'invalid_request' });
    });

    it('estado vacío → empty_input', async () => {
      const http = jest.fn();
      const { client } = build(appRow(), http);
      const result = await client.ask(PROFILE, { label: 't', state: '  ', questions: TABLE_QUESTIONS });
      expect(result.reason).toBe('empty_input');
      expect(http).not.toHaveBeenCalled();
    });
  });

  describe('timeouts desde metadata (3 s por llamada, 10 s por tabla)', () => {
    it('los valores por defecto del perfil batch son 3 s y 10 s', () => {
      expect(BATCH_CLASSIFIER_DEFAULTS.defaultTimeoutMs).toBe(3_000);
      expect(BATCH_CLASSIFIER_DEFAULTS.defaultTotalTimeoutMs).toBe(10_000);
      expect(BATCH_CLASSIFIER_DEFAULTS.timeoutsFrom).toBe('metadata');
    });

    it('metadata.timeout_ms acota cada POST (gana sobre retry_config)', async () => {
      const http = hanging();
      const { client } = build(
        appRow({
          metadata: { timeout_ms: 120, total_timeout_ms: 5_000 },
          retry_config: { timeout_ms: 5_000, max_retries: 0 },
        }),
        http as unknown as jest.Mock,
      );
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.reason).toBe('timeout');
      expect(http).toHaveBeenCalledTimes(1);
      expect(result.latency_ms).toBeLessThan(1_000);
    });

    it('un presupuesto compartido (por tabla) corta varias llamadas al total de metadata', async () => {
      const http = hanging();
      const { client } = build(
        appRow({ metadata: { timeout_ms: 5_000, total_timeout_ms: 200 }, retry_config: { max_retries: 0 } }),
        http as unknown as jest.Mock,
      );
      const budget = await client.openBudget(PROFILE);
      const started = Date.now();
      const first = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS }, { budget });
      const second = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS }, { budget });
      expect(first.reason).toBe('timeout');
      expect(second.reason).toBe('timeout');
      // The second call finds the table budget spent: no POST at all.
      expect(http).toHaveBeenCalledTimes(1);
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it('el presupuesto compartido cuenta los POST contra rate_limit.max_calls_per_turn', async () => {
      const http = jest.fn().mockResolvedValue({ status: 500, json: async () => ({}) });
      const { client } = build(appRow({ rate_limit: { max_calls_per_turn: 3 } }), http);
      const budget = await client.openBudget(PROFILE);
      await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS }, { budget });
      const capped = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS }, { budget });
      expect(http).toHaveBeenCalledTimes(3);
      expect(capped.reason).toBe('turn_cap');
      // A new table gets its own counter.
      await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS }, { budget: await client.openBudget(PROFILE) });
      expect(http).toHaveBeenCalledTimes(5);
    });

    it('un presupuesto de otra aplicación se rechaza', async () => {
      const http = jest.fn();
      const { client } = build(appRow(), http);
      const budget = await client.openBudget({ ...PROFILE, appKey: 'otra' });
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS }, { budget });
      expect(result.reason).toBe('invalid_request');
      expect(http).not.toHaveBeenCalled();
    });
  });

  describe('usage y costo de OpenRouter', () => {
    it('suma tokens y cost de cada POST (incluida la reparación)', async () => {
      const http = jest
        .fn()
        .mockResolvedValueOnce(
          ok({
            choices: [{ message: { content: 'no sé' } }],
            usage: { prompt_tokens: 600, completion_tokens: 10, total_tokens: 610, cost: 0.00012 },
          }),
        )
        .mockResolvedValueOnce(
          ok({
            choices: [{ message: { content: '{"module":"products","movement":"create"}' } }],
            usage: { prompt_tokens: 640, completion_tokens: 20, total_tokens: 660, cost: 0.00013 },
          }),
        );
      const { client, trace } = build(appRow({}, 'openai/gpt-5-mini'), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.usage).toEqual({
        requests: 2,
        prompt_tokens: 1240,
        completion_tokens: 30,
        total_tokens: 1270,
        cost_usd: expect.closeTo(0.00025, 10),
        partial: false,
      });
      const end = trace.endSpan.mock.calls[0][1];
      expect(end.usage).toEqual({ prompt_tokens: 1240, completion_tokens: 30 });
      expect(JSON.stringify(end)).not.toContain('Camisa');
    });

    it('Decisions con usage estilo input/output tokens', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({
          answers: { module: { type: 'choice', choice: 'products' }, movement: { type: 'choice', choice: 'create' } },
          usage: { input_tokens: 900, output_tokens: 12, cost: 0.0001 },
        }),
      );
      const { client } = build(appRow(), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.usage).toEqual({
        requests: 1,
        prompt_tokens: 900,
        completion_tokens: 12,
        // Derived from input + output when the provider omits the total.
        total_tokens: 912,
        cost_usd: 0.0001,
        partial: false,
      });
    });

    it('sin usage en la respuesta → null (nunca inventado), pero cuenta los POST', async () => {
      const http = jest.fn().mockResolvedValue({ status: 503, json: async () => ({}) });
      const { client, trace } = build(appRow(), http);
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.reason).toBe('http_error');
      expect(result.usage).toEqual({
        requests: 2,
        prompt_tokens: null,
        completion_tokens: null,
        total_tokens: null,
        cost_usd: null,
        partial: true,
      });
      const end = trace.endSpan.mock.calls[0][1];
      expect(end.error_code).toBe('BATCH_SPEC_CLASSIFIER_HTTP_ERROR');
      expect(end).not.toHaveProperty('usage');
    });

    it('un POST sin usage (timeout) marca el costo como parcial', async () => {
      const http = jest
        .fn()
        .mockImplementationOnce(hanging())
        .mockResolvedValueOnce(
          ok({
            answers: { module: { type: 'choice', choice: 'products' }, movement: { type: 'choice', choice: 'create' } },
            usage: { prompt_tokens: 500, completion_tokens: 8, total_tokens: 508, cost: 0.0001 },
          }),
        );
      const { client } = build(
        appRow({ metadata: { timeout_ms: 100, total_timeout_ms: 5_000 }, retry_config: { max_retries: 1 } }),
        http,
      );
      const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.answers.module).toMatchObject({ value: 'products' });
      expect(result.usage).toEqual({
        requests: 2,
        prompt_tokens: 500,
        completion_tokens: 8,
        total_tokens: 508,
        cost_usd: 0.0001,
        partial: true,
      });
    });
  });

  describe('telemetría con varias preguntas', () => {
    it('todas unavailable por pregunta → span en error con el motivo común y conteos', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({ answers: { module: { type: 'refusal' }, movement: { type: 'refusal' } } }),
      );
      const { client, trace } = build(appRow(), http);
      const result = await client.ask(PROFILE, { label: 'confirmation', state: STATE, questions: TABLE_QUESTIONS });
      expect(result.reason).toBeUndefined();
      const end = trace.endSpan.mock.calls[0][1];
      expect(end.status).toBe('error');
      expect(end.error_code).toBe('BATCH_SPEC_CLASSIFIER_REFUSAL');
      expect(end.attributes).toMatchObject({
        classifier_question_count: 2,
        classifier_answered_count: 0,
        classifier_unavailable_count: 2,
        classifier_degradation: 'refusal',
      });
    });

    it('respuesta parcial → span ok con conteos', async () => {
      const http = jest.fn().mockResolvedValue(
        ok({ answers: { module: { type: 'choice', choice: 'products' }, movement: { type: 'refusal' } } }),
      );
      const { client, trace } = build(appRow(), http);
      await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
      const end = trace.endSpan.mock.calls[0][1];
      expect(end.status).toBe('ok');
      expect(end.error_code).toBeUndefined();
      expect(end.attributes).toMatchObject({
        classifier_question_count: 2,
        classifier_answered_count: 1,
        classifier_unavailable_count: 1,
      });
    });
  });

  it('min_confidence se aplica por respuesta', async () => {
    const http = jest.fn().mockResolvedValue(
      ok({
        answers: {
          module: { type: 'choice', choice: 'products', confidence: 0.95 },
          movement: { type: 'choice', choice: 'create', confidence: 0.3 },
        },
      }),
    );
    const { client } = build(appRow({ metadata: { min_confidence: 0.5 } }), http);
    const result = await client.ask(PROFILE, { label: 't', state: STATE, questions: TABLE_QUESTIONS });
    expect(result.answers.module).toMatchObject({ value: 'products' });
    expect(result.answers.movement).toMatchObject({ value: 'unavailable', reason: 'low_confidence' });
  });
});
