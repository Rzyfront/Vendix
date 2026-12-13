// Only the class token is used; loading the real engine type-checks its whole graph.
jest.mock('../../../ai-engine/ai-engine.service', () => ({
  AIEngineService: class {},
}));

import { AiExtractionService, ExtractionSchema } from './ai-extraction.service';
import {
  AIMessage,
  AIRequestOptions,
  AIResponse,
} from '../../../ai-engine/interfaces/ai-provider.interface';

/**
 * Importador universal §8.2 (u1-02): `ExtractOptions.planGate` and
 * `providerPreferences` reach `aiEngine.run` only when the caller passes them.
 * A scanner call (customers, inventory count, invoice) without them sends to
 * the engine exactly the options it sends today.
 */
const SCHEMA: ExtractionSchema = {
  name: 'tables',
  schema: {
    type: 'object',
    required: ['tables'],
    properties: {
      tables: {
        type: 'array',
        items: {
          type: 'object',
          required: ['rows'],
          properties: {
            rows: {
              type: 'array',
              items: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
  },
};

const MESSAGES: AIMessage[] = [{ role: 'user', content: 'lee esto' }];
const NIT = '900123456';

type RunCall = [string, Record<string, string>, AIMessage[], AIRequestOptions];

const engineWith = (answers: AIResponse[]) => {
  const run = jest.fn(
    async (..._args: RunCall): Promise<AIResponse> =>
      answers.shift() ?? { success: false, error: 'none' },
  );
  return { run, service: new AiExtractionService({ run } as any) };
};

const ok = (content: string): AIResponse => ({
  success: true,
  content,
  finish_reason: 'stop',
});

describe('AiExtractionService planGate / providerPreferences (u1-02)', () => {
  it('con planGate y providerPreferences llegan al motor tal cual', async () => {
    const { run, service } = engineWith([ok('{"tables":[]}')]);

    await service.extract({
      appKey: 'import_document_extract',
      schema: SCHEMA,
      messages: MESSAGES,
      planGate: 'state_only',
      providerPreferences: { data_collection: 'deny' },
    });

    const options = run.mock.calls[0][3];
    expect(options.planGate).toBe('state_only');
    expect(options.providerPreferences).toEqual({ data_collection: 'deny' });
  });

  it('la reparación lleva las mismas opciones nuevas', async () => {
    const { run, service } = engineWith([ok('nope'), ok('{"tables":[]}')]);

    await service.extract({
      appKey: 'import_document_extract',
      schema: SCHEMA,
      messages: MESSAGES,
      planGate: 'state_only',
      providerPreferences: { data_collection: 'deny' },
    });

    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][3].planGate).toBe('state_only');
    expect(run.mock.calls[1][3].providerPreferences).toEqual({
      data_collection: 'deny',
    });
  });

  it.each([
    ['clientes', 'customer_import_ocr'],
    ['conteo', 'inventory_count_ocr'],
    ['factura', 'purchase_invoice_ocr'],
  ])(
    'sin planGate, la llamada de un escáner (%s) es idéntica a la de hoy',
    async (_label, appKey) => {
      const { run, service } = engineWith([ok('{"tables":[]}')]);

      await service.extract({
        appKey,
        schema: SCHEMA,
        messages: MESSAGES,
        quotaKey: 'ai-ingest:fixed',
        variables: { a: 'b' },
      });

      const [app, vars, messages, options] = run.mock.calls[0];
      expect(app).toBe(appKey);
      expect(vars).toEqual({ a: 'b' });
      expect(messages).toBe(MESSAGES);
      // Exactly the keys sent before u1-02, in the same order.
      expect(Object.keys(options)).toEqual([
        'responseSchema',
        'quotaKey',
        'logContext',
      ]);
      expect(options.quotaKey).toBe('ai-ingest:fixed');
      expect(Object.keys(options.logContext!)).toEqual(['attempt', 'validate']);
      expect(options).not.toHaveProperty('planGate');
      expect(options).not.toHaveProperty('providerPreferences');
    },
  );

  it('extractBatches (escáneres) no manda las opciones nuevas', async () => {
    const { run, service } = engineWith([ok('{"tables":[]}')]);

    await service.extractBatches({
      appKey: 'customer_import_ocr',
      schema: SCHEMA,
      items: [1],
      batchSize: 10,
      buildMessages: () => MESSAGES,
    });

    expect(Object.keys(run.mock.calls[0][3])).toEqual([
      'responseSchema',
      'quotaKey',
      'logContext',
    ]);
  });

  it('(j) en import_document_extract el veredicto del log es código + ruta, sin el valor rechazado', async () => {
    const { run, service } = engineWith([]);
    let verdict: string | null | undefined;
    run.mockImplementation(async (...args: RunCall) => {
      // A cell holding an object with a NIT: not coercible to string.
      verdict = args[3].logContext?.validate?.(
        `{"tables":[{"rows":[["a",{"nit":"${NIT}"}]]}]}`,
      );
      return ok('{"tables":[]}');
    });

    await service.extract({
      appKey: 'import_document_extract',
      schema: SCHEMA,
      messages: MESSAGES,
      planGate: 'state_only',
    });

    expect(verdict).toBe('type at $.tables[0].rows[0][1]');
    expect(verdict).not.toContain(NIT);
  });

  it('en import_document_extract un JSON roto deja solo el código not_json', async () => {
    const { run, service } = engineWith([]);
    let verdict: string | null | undefined;
    run.mockImplementation(async (...args: RunCall) => {
      verdict = args[3].logContext?.validate?.(`NIT ${NIT} {`);
      return ok('{"tables":[]}');
    });

    await service.extract({
      appKey: 'import_document_extract',
      schema: SCHEMA,
      messages: MESSAGES,
    });

    expect(verdict).toBe('not_json');
  });

  it('en otra app el veredicto del log es el de hoy', async () => {
    const { run, service } = engineWith([]);
    let verdict: string | null | undefined;
    run.mockImplementation(async (...args: RunCall) => {
      verdict = args[3].logContext?.validate?.(
        '{"tables":[{"rows":[["a",{"n":1}]]}]}',
      );
      return ok('{"tables":[]}');
    });

    await service.extract({
      appKey: 'customer_import_ocr',
      schema: SCHEMA,
      messages: MESSAGES,
    });

    expect(verdict).toBe('schema: /tables/0/rows/0/1 must be string');
  });
});
