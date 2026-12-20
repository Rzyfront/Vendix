import { RequestContextService } from '@common/context/request-context.service';
import { ImportAiLaneDispatcher } from './import-ai-lane.dispatcher';

/**
 * u2-03 · §7.2 «Regla de consentimiento»: el carril IA solo se encola si
 * `import_runs.ai_consent` tiene una aceptación registrada (`accepted_by` +
 * `accepted_at`). Como dueño, quiero que nada lea mis escaneados con IA
 * mientras no haya aceptado. (Que el pool no se consuma lo prueba el spec del
 * procesador IA: el dispatcher no depende de `AiPoolService`.)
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
  ai_consent: {
    mode: 'all',
    accepted_by: 42,
    accepted_at: '2026-12-13T10:00:00.000Z',
    estimate: { tokens: 10, tokens_with_margin: 12, plan_month_percent: 1, by_source: [] },
    accepted_estimate: { tokens_with_margin: 12 },
    provider_note: null,
  },
  ai_pause_seq: 1,
  ...over,
});

describe('ImportAiLaneDispatcher', () => {
  let runs: Row[];
  let queue: { add: jest.Mock; getJob: jest.Mock };
  let dispatcher: ImportAiLaneDispatcher;
  const inRequest = <T>(fn: () => Promise<T>) => RequestContextService.runIsolated(ctx as never, fn);

  beforeEach(() => {
    runs = [runRow()];
    queue = { add: jest.fn(async () => undefined), getJob: jest.fn(async () => undefined) };
    dispatcher = new ImportAiLaneDispatcher(fakePrisma(runs) as any, queue as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('sin ai_consent no encola el carril IA', async () => {
    runs[0].ai_consent = null;

    expect(await inRequest(() => dispatcher.enqueue(1))).toEqual({
      enqueued: false,
      reason: 'no_consent',
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('un ai_consent con solo el estimado guardado (aún sin aceptar) no encola el carril IA', async () => {
    runs[0].ai_consent = { estimate: runs[0].ai_consent.estimate };

    expect(await inRequest(() => dispatcher.enqueue(1))).toEqual({
      enqueued: false,
      reason: 'no_consent',
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('una aceptación incompleta (sin accepted_at) no encola el carril IA', async () => {
    runs[0].ai_consent = { mode: 'all', accepted_by: 42 };

    expect(await inRequest(() => dispatcher.enqueue(1))).toEqual({
      enqueued: false,
      reason: 'no_consent',
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('con ai_consent y el run en analyzing encola un job con el snapshot de la tienda, deduplicado por aceptación', async () => {
    const result = await inRequest(() => dispatcher.enqueue(1));

    const jobId = `analyze-ai-${PUBLIC_A}-r2-p1-a${Date.parse('2026-12-13T10:00:00.000Z')}`;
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
      accepted_at: '2026-12-13T10:00:00.000Z',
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

  it('la misma aceptación ya leída (job terminado y retenido) no se reencola en silencio', async () => {
    for (const state of ['completed', 'failed']) {
      queue.getJob.mockResolvedValueOnce({ getState: async () => state });

      expect(await inRequest(() => dispatcher.enqueue(1))).toEqual({
        enqueued: false,
        reason: 'already_used',
      });
    }
    expect(queue.getJob).toHaveBeenCalledWith(`analyze-ai-${PUBLIC_A}-r2-p1-a${Date.parse('2026-12-13T10:00:00.000Z')}`);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('la misma aceptación aún en cola o leyendo es idempotente: no agrega otro job', async () => {
    queue.getJob.mockResolvedValueOnce({ getState: async () => 'active' });

    expect(await inRequest(() => dispatcher.enqueue(1))).toEqual({
      enqueued: true,
      job_id: `analyze-ai-${PUBLIC_A}-r2-p1-a${Date.parse('2026-12-13T10:00:00.000Z')}`,
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('una re-aceptación en la misma revisión y pausa (corte por tope de gasto, u4-02) se encola con un job nuevo, no como already_used', async () => {
    // The previous acceptance's job is retained as completed.
    const firstId = `analyze-ai-${PUBLIC_A}-r2-p1-a${Date.parse('2026-12-13T10:00:00.000Z')}`;
    queue.getJob.mockImplementation(async (id: string) =>
      id === firstId ? { getState: async () => 'completed' } : undefined,
    );
    runs[0].ai_consent = { ...runs[0].ai_consent, accepted_at: '2026-12-13T12:30:00.000Z' };

    const result = await inRequest(() => dispatcher.enqueue(1));

    const secondId = `analyze-ai-${PUBLIC_A}-r2-p1-a${Date.parse('2026-12-13T12:30:00.000Z')}`;
    expect(result).toEqual({ enqueued: true, job_id: secondId });
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls[0][1]).toMatchObject({ accepted_at: '2026-12-13T12:30:00.000Z' });
  });
});
