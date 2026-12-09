// Only the class token is used; loading the real engine type-checks its whole graph.
jest.mock('../../../ai-engine/ai-engine.service', () => ({
  AIEngineService: class {},
}));

import { AiExtractionService, ExtractionSchema } from './ai-extraction.service';
import { AIResponse } from '../../../ai-engine/interfaces/ai-provider.interface';

/**
 * QUI-1197 F4 (H5): `extract({ poolDedupId, onResponse })`. The first call
 * is charged with the stable id and the repair with `<id>:repair`; every
 * response is observed. Without the options nothing changes.
 */
const SCHEMA: ExtractionSchema = {
  name: 'one',
  schema: { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } },
};

const engineWith = (answers: AIResponse[]) => {
  const run = jest.fn(async () => answers.shift() ?? { success: false, error: 'none' });
  return { run, service: new AiExtractionService({ run } as any) };
};

describe('AiExtractionService pool dedup + response observer (QUI-1197 F4)', () => {
  it('charges the first call and the repair with stable ids and observes both responses', async () => {
    const { run, service } = engineWith([
      { success: true, content: 'not json', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
      { success: true, content: '{"n":3}', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
    ]);
    const seen: AIResponse[] = [];

    const out = await service.extract<{ n: number }>({
      appKey: 'payment_receipt_vision',
      schema: SCHEMA,
      messages: [{ role: 'user', content: 'x' }],
      poolDedupId: 'payval:7:read:abc',
      onResponse: (r) => seen.push(r),
    });

    expect(out).toEqual({ n: 3 });
    expect((run.mock.calls[0] as any[])[3].poolDedupId).toBe('payval:7:read:abc');
    expect((run.mock.calls[1] as any[])[3].poolDedupId).toBe('payval:7:read:abc:repair');
    expect(seen).toHaveLength(2);
  });

  it('observes a failed response too, then throws as before', async () => {
    const { service } = engineWith([{ success: false, error: 'down' }]);
    const seen: AIResponse[] = [];

    await expect(
      service.extract({ appKey: 'a', schema: SCHEMA, messages: [], onResponse: (r) => seen.push(r) }),
    ).rejects.toThrow('down');
    expect(seen).toHaveLength(1);
  });

  it('without the options sends no poolDedupId nor allowMissingPrimary (unchanged behavior)', async () => {
    const { run, service } = engineWith([{ success: true, content: '{"n":1}' }]);

    await service.extract({ appKey: 'a', schema: SCHEMA, messages: [] });

    expect((run.mock.calls[0] as any[])[3]).not.toHaveProperty('poolDedupId');
    expect((run.mock.calls[0] as any[])[3]).not.toHaveProperty('allowMissingPrimary');
  });

  it('H3 r4: allowMissingPrimary travels to the first call and the repair', async () => {
    const { run, service } = engineWith([
      { success: true, content: 'not json' },
      { success: true, content: '{"n":2}' },
    ]);

    await service.extract({ appKey: 'a', schema: SCHEMA, messages: [], allowMissingPrimary: true });

    expect((run.mock.calls[0] as any[])[3].allowMissingPrimary).toBe(true);
    expect((run.mock.calls[1] as any[])[3].allowMissingPrimary).toBe(true);
  });
});
