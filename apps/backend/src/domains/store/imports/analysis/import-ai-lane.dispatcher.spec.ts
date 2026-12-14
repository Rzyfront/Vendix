import { RequestContextService } from '@common/context/request-context.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { ImportAiLaneDispatcher } from './import-ai-lane.dispatcher';

/**
 * u2-03 · §7.2 «Regla de consentimiento»: el carril IA solo se encola si
 * `import_runs.ai_consent` existe. Como dueño, quiero que nada lea mis
 * escaneados con IA (ni gaste mi cuota) mientras no haya aceptado.
 */

type Row = Record<string, any>;

const PUBLIC_A = '11111111-1111-4111-8111-111111111111';

const ctx = {
  store_id: 7,
  organization_id: 3,
  user_id: 42,
  roles: ['owner'],
  permissions: ['store:imports:use'],
};

function fakePrisma(runs: Row[]) {
  const store = () => RequestContextService.getContext()?.store_id;
  return {
    import_runs: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const row = runs.find((r) => r.store_id === store() && r.id === where.id);
        return row ? { ...row } : null;
      }),
    },
  };
}

const runRow = (over: Row = {}): Row => ({
  id: 1,
  public_id: PUBLIC_A,
  store_id: 7,
  organization_id: 3,
  status: 'analyzing',
  revision: 2,
  ai_consent: { mode: 'all', accepted_by: 42 },
  ai_pause_seq: 1,
  ...over,
});

describe('ImportAiLaneDispatcher', () => {
  let runs: Row[];
  let queue: { add: jest.Mock };
  let dispatcher: ImportAiLaneDispatcher;
  const inRequest = <T>(fn: () => Promise<T>) => RequestContextService.runIsolated(ctx, fn);

  beforeEach(() => {
    runs = [runRow()];
    queue = { add: jest.fn(async () => undefined) };
    dispatcher = new ImportAiLaneDispatcher(fakePrisma(runs) as any, queue as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('sin ai_consent no encola el carril IA ni toca el pool de la tienda', async () => {
    runs[0].ai_consent = null;
    const consume = jest.spyOn(AiPoolService.prototype, 'consume');

    expect(await inRequest(() => dispatcher.enqueue(1))).toEqual({
      enqueued: false,
      reason: 'no_consent',
    });
    expect(queue.add).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  });

  it('con ai_consent y el run en analyzing encola un job con el snapshot de la tienda, deduplicado por aceptación', async () => {
    const result = await inRequest(() => dispatcher.enqueue(1));

    const jobId = `analyze-ai-${PUBLIC_A}-r2-p1`;
    expect(result).toEqual({ enqueued: true, job_id: jobId });
    const [name, data, opts] = queue.add.mock.calls[0];
    expect(name).toBe('analyze-ai');
    expect(data).toMatchObject({
      run_id: 1,
      public_id: PUBLIC_A,
      store_id: 7,
      organization_id: 3,
      user_id: 42,
      roles: ['owner'],
      permissions: ['store:imports:use'],
      request_id: `import-run-${PUBLIC_A}`,
      revision: 2,
      pause_seq: 1,
      triggered_by_user_id: 42,
      source: 'http:importador/ai-read',
    });
    expect(opts).toMatchObject({ jobId, attempts: 1 });
  });

  it('un run que no está en analyzing (aún pide permiso o fue cancelado) no se encola', async () => {
    runs[0].status = 'needs_input';

    expect(await inRequest(() => dispatcher.enqueue(1))).toEqual({
      enqueued: false,
      reason: 'not_analyzing',
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('el run de otra tienda no existe para el contexto actual', async () => {
    runs[0].store_id = 8;

    expect(await inRequest(() => dispatcher.enqueue(1))).toEqual({
      enqueued: false,
      reason: 'not_found',
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('desde un job (reanudación, u4-05) usa el actor del snapshot y lo marca como origen job', async () => {
    await inRequest(() =>
      dispatcher.enqueue(1, { user_id: 42, roles: ['owner'], permissions: ['store:imports:use'] }),
    );

    expect(queue.add.mock.calls[0][1]).toMatchObject({
      user_id: 42,
      source: 'job:importador/carril-ia',
    });
  });
});
