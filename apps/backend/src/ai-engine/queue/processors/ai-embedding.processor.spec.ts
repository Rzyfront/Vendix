import { DelayedError } from 'bullmq';
import { withFailureCause } from '../../providers/provider-failure';
import {
  AIEmbeddingProcessor,
  MAX_REFUSED_AGE_MS,
} from './ai-embedding.processor';

/** QUI-1478: what each kind of problem does to one indexing job. */
describe('AIEmbeddingProcessor', () => {
  let embeddings: { storeEmbedding: jest.Mock; deleteEmbedding: jest.Mock };
  let source: { storeOf: jest.Mock; contentOf: jest.Mock };
  let refusalOf: jest.Mock;
  let hold: jest.Mock;
  let run: jest.Mock;
  let processor: AIEmbeddingProcessor;

  const job = (over = {}) =>
    ({
      id: '1',
      name: 'embed',
      data: {
        store_id: 7,
        entity_type: 'product',
        entity_id: 9,
        content: 'texto viejo en la cola',
      },
      opts: { attempts: 5 },
      attemptsMade: 0,
      timestamp: Date.now(),
      moveToDelayed: jest.fn(),
      ...over,
    }) as any;
  const failWith = (error: object) =>
    embeddings.storeEmbedding.mockRejectedValue(
      withFailureCause(new Error('AI_EMBED_001'), error),
    );

  beforeEach(() => {
    embeddings = { storeEmbedding: jest.fn(), deleteEmbedding: jest.fn() };
    source = {
      storeOf: jest.fn(async () => ({ store_id: 7, organization_id: 3 })),
      contentOf: jest.fn(async () => 'texto actual'),
    };
    refusalOf = jest.fn(async () => null);
    hold = jest.fn();
    run = jest.fn(async () => 'report');
    processor = new AIEmbeddingProcessor(
      embeddings as any,
      source as any,
      { refusalOf } as any,
      { hold } as any,
      { run } as any,
    );
  });

  it('stores the text the record has now, not the one it was queued with', async () => {
    await expect(processor.process(job(), 't')).resolves.toEqual({
      status: 'indexed',
    });
    expect(embeddings.storeEmbedding).toHaveBeenCalledWith({
      store_id: 7,
      organization_id: 3,
      entity_type: 'product',
      entity_id: 9,
      content: 'texto actual',
    });
  });

  it('a plan without the smart search ends well and never calls the provider', async () => {
    refusalOf.mockResolvedValue('SUBSCRIPTION_005');
    await expect(processor.process(job(), 't')).resolves.toEqual({
      status: 'not_included',
      reason: 'SUBSCRIPTION_005',
    });
    expect(embeddings.storeEmbedding).not.toHaveBeenCalled();
  });

  it('a record that no longer belongs leaves the index', async () => {
    source.contentOf.mockResolvedValue(null);
    await expect(processor.process(job(), 't')).resolves.toEqual({
      status: 'removed',
    });
    expect(embeddings.deleteEmbedding).toHaveBeenCalledWith(7, 'product', 9);
  });

  it.each([
    [{ status: 401 }, 'credentials_rejected'],
    [{ status: 402 }, 'credits_exhausted'],
  ])('a refusal %j holds the queue and the job waits', async (error, code) => {
    failWith(error);
    const refused = job({ attemptsMade: 0 });
    await expect(processor.process(refused, 't')).rejects.toBeInstanceOf(
      DelayedError,
    );
    expect(hold).toHaveBeenCalledWith(code);
    expect(refused.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 't');
  });

  it('after a week refused it ends as failed: the daily comparison takes over', async () => {
    failWith({ status: 401 });
    const old = job({ timestamp: Date.now() - MAX_REFUSED_AGE_MS - 1 });
    await expect(processor.process(old, 't')).rejects.toThrow('AI_EMBED_001');
    expect(old.moveToDelayed).not.toHaveBeenCalled();
  });

  it('a passing problem uses the normal tries and only waits on the last one', async () => {
    failWith({ status: 503 });
    await expect(processor.process(job(), 't')).rejects.toThrow('AI_EMBED_001');
    const last = job({ attemptsMade: 4 });
    await expect(processor.process(last, 't')).rejects.toBeInstanceOf(
      DelayedError,
    );
    expect(hold).not.toHaveBeenCalled();
  });

  it('a text the provider does not accept fails normally', async () => {
    failWith({ status: 400 });
    const last = job({ attemptsMade: 4 });
    await expect(processor.process(last, 't')).rejects.toThrow('AI_EMBED_001');
    expect(last.moveToDelayed).not.toHaveBeenCalled();
  });

  it('runs the comparison', async () => {
    await expect(
      processor.process(
        { name: 'reconcile-index', data: { check_only: true } } as any,
        't',
      ),
    ).resolves.toBe('report');
    expect(run).toHaveBeenCalledWith({ check_only: true });
  });
});
