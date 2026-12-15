// Only the class token is used; loading the real engine type-checks its whole graph.
jest.mock('../../../ai-engine/ai-engine.service', () => ({
  AIEngineService: class {},
}));

import {
  AiExtractionError,
  AiExtractionService,
  ExtractionSchema,
} from './ai-extraction.service';
import {
  AIMessage,
  AIRequestOptions,
  AIResponse,
} from '../../../ai-engine/interfaces/ai-provider.interface';

/**
 * Importador universal §8.2 (u1-02): `extractWithUsage<T>` returns the data
 * and the sum of the tokens of the call and of its repair; on failure the
 * `AiExtractionError` carries what was spent. `extract<T>` keeps producing
 * byte for byte the same engine call as before.
 */
const SCHEMA: ExtractionSchema = {
  name: 'one',
  schema: {
    type: 'object',
    required: ['n'],
    properties: { n: { type: 'integer' } },
  },
};
const MESSAGES: AIMessage[] = [{ role: 'user', content: 'x' }];

type RunCall = [string, Record<string, string>, AIMessage[], AIRequestOptions];

const engineWith = (answers: AIResponse[]) => {
  const run = jest.fn(
    async (..._args: RunCall): Promise<AIResponse> =>
      answers.shift() ?? { success: false, error: 'none' },
  );
  return { run, service: new AiExtractionService({ run } as any) };
};

const answer = (
  content: string,
  promptTokens: number,
  completionTokens: number,
  totalTokens = promptTokens + completionTokens,
): AIResponse => ({
  success: true,
  content,
  finish_reason: 'stop',
  usage: { promptTokens, completionTokens, totalTokens },
});

describe('AiExtractionService.extractWithUsage (u1-02)', () => {
  it('una sola llamada válida: data y usage de esa llamada, calls 1', async () => {
    const { service } = engineWith([answer('{"n":1}', 100, 20)]);

    const out = await service.extractWithUsage<{ n: number }>({
      appKey: 'import_document_extract',
      schema: SCHEMA,
      messages: MESSAGES,
    });

    expect(out).toEqual({
      data: { n: 1 },
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, calls: 1 },
    });
  });

  it('(f) respuesta inválida + reparación válida: usage = suma de las dos y calls 2', async () => {
    const { service } = engineWith([
      answer('not json', 1000, 300),
      answer('{"n":3}', 1400, 50),
    ]);

    const out = await service.extractWithUsage<{ n: number }>({
      appKey: 'import_document_extract',
      schema: SCHEMA,
      messages: MESSAGES,
    });

    expect(out.data).toEqual({ n: 3 });
    expect(out.usage).toEqual({
      promptTokens: 2400,
      completionTokens: 350,
      totalTokens: 2750,
      calls: 2,
    });
  });

  it('(i) inválida también tras la reparación: AiExtractionError con usage = suma de las dos', async () => {
    const { service } = engineWith([
      answer('not json', 1000, 300),
      answer('{"n":"x"}', 1400, 50),
    ]);

    let thrown: AiExtractionError | undefined;
    try {
      await service.extractWithUsage({
        appKey: 'import_document_extract',
        schema: SCHEMA,
        messages: MESSAGES,
      });
    } catch (err) {
      thrown = err as AiExtractionError;
    }

    expect(thrown).toBeInstanceOf(AiExtractionError);
    expect(thrown!.failure).toBe('invalid');
    expect(thrown!.usage).toEqual({
      promptTokens: 2400,
      completionTokens: 350,
      totalTokens: 2750,
      calls: 2,
    });
  });

  it('una respuesta truncada cuenta su llamada en el error', async () => {
    const { service } = engineWith([
      { ...answer('{"n":', 900, 10000), finish_reason: 'length' },
    ]);

    await expect(
      service.extractWithUsage({
        appKey: 'import_document_extract',
        schema: SCHEMA,
        messages: MESSAGES,
      }),
    ).rejects.toMatchObject({
      failure: 'truncated',
      usage: { promptTokens: 900, completionTokens: 10000, totalTokens: 10900, calls: 1 },
    });
  });

  it('sin respuesta del proveedor: ai_failed con la llamada contada y sin tokens', async () => {
    const { service } = engineWith([{ success: false, error: 'down' }]);

    await expect(
      service.extractWithUsage({
        appKey: 'import_document_extract',
        schema: SCHEMA,
        messages: MESSAGES,
      }),
    ).rejects.toMatchObject({
      failure: 'ai_failed',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 1 },
    });
  });

  it('totalTokens ausente: se suma prompt + completion', async () => {
    const { service } = engineWith([
      {
        success: true,
        content: '{"n":1}',
        finish_reason: 'stop',
        usage: { promptTokens: 7, completionTokens: 3 } as AIResponse['usage'],
      },
    ]);

    const out = await service.extractWithUsage({
      appKey: 'import_document_extract',
      schema: SCHEMA,
      messages: MESSAGES,
    });

    expect(out.usage.totalTokens).toBe(10);
  });

  it('extract produce la misma llamada byte a byte que extractWithUsage sin opciones nuevas y que hoy', async () => {
    const a = engineWith([answer('not json', 1, 1), answer('{"n":3}', 1, 1)]);
    const b = engineWith([answer('not json', 1, 1), answer('{"n":3}', 1, 1)]);
    const opts = {
      appKey: 'customer_import_ocr',
      schema: SCHEMA,
      messages: MESSAGES,
      quotaKey: 'ai-ingest:fixed',
      variables: { v: '1' },
      poolDedupId: 'scan:1',
    };

    const data = await a.service.extract<{ n: number }>(opts);
    const withUsage = await b.service.extractWithUsage<{ n: number }>(opts);

    expect(data).toEqual({ n: 3 });
    expect(withUsage.data).toEqual(data);
    const strip = (calls: RunCall[]) =>
      calls.map(([app, vars, messages, options]) =>
        JSON.stringify([app, vars, messages, options]),
      );
    expect(strip(a.run.mock.calls)).toEqual(strip(b.run.mock.calls));
    // The shape the scanners sent before u1-02.
    expect(Object.keys(a.run.mock.calls[0][3])).toEqual([
      'responseSchema',
      'quotaKey',
      'poolDedupId',
      'logContext',
    ]);
    expect(a.run.mock.calls[1][3].poolDedupId).toBe('scan:1:repair');
  });

  it('extract sigue devolviendo solo T y su error sigue llevando la respuesta', async () => {
    const { service } = engineWith([answer('x', 1, 1), answer('y', 2, 2)]);

    await expect(
      service.extract({ appKey: 'customer_import_ocr', schema: SCHEMA, messages: MESSAGES }),
    ).rejects.toMatchObject({
      failure: 'invalid',
      response: expect.objectContaining({ content: 'y' }),
    });
  });
});
