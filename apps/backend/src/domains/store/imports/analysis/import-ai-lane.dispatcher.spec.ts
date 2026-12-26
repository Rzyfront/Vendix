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

  describe('jobsOf: quién lee un run en analyzing (u4-08)', () => {
    const accepted_at = '2026-12-13T10:00:00.000Z';
    const target = { id: 1, public_id: PUBLIC_A, revision: 2, ai_pause_seq: 1, accepted_at };
    const reading = `analyze-ai-${PUBLIC_A}-r2-p1-a${Date.parse(accepted_at)}`;
    const now = `import-ai-resume-${PUBLIC_A}-p1-now`;
    const queueOf = (jobs: Record<string, [state: string, revision?: number]>) => ({
      getJob: async (id: string) =>
        jobs[id] && { data: { revision: jobs[id][1] }, getState: async () => jobs[id][0] },
      getJobs: async (states: string[]) =>
        Object.entries(jobs)
          .filter(([, [state]]) => states.includes(state))
          .map(([id, [, revision]]) => ({ id, data: { run_id: 1, revision } })),
    });
    const ask = (ai: Parameters<typeof queueOf>[0], fast: Parameters<typeof queueOf>[0] = {}) =>
      new ImportAiLaneDispatcher(fakePrisma(runs) as any, queueOf(ai) as any, queueOf(fast) as any).jobsOf(target);

    it('un job vivo de cualquiera de los dos carriles es un lector', async () => {
      for (const state of ['active', 'waiting', 'delayed', 'prioritized']) {
        expect(await ask({ [reading]: [state, 2] })).toBe('alive');
        expect(await ask({ [now]: ['failed', 2] }, { [`analyze-${PUBLIC_A}-r2`]: [state, 2] })).toBe('alive');
      }
    });

    it('terminado, del carril rápido, de otra revisión o inexistente se distinguen', async () => {
      expect(await ask({ [reading]: ['failed', 2] })).toBe('finished');
      expect(await ask({ [now]: ['completed', 2] })).toBe('finished');
      expect(await ask({ [now]: ['completed', 1] })).toBe('none');
      expect(await ask({ [reading]: ['completed', 2] }, { [`analyze-${PUBLIC_A}-r2-ai1-a${Date.parse(accepted_at)}`]: ['failed', 2] })).toBe('after_ai');
      expect(await ask({}, { [`analyze-${PUBLIC_A}-r2`]: ['failed', 2] })).toBe('fast_lane');
      expect(await ask({})).toBe('none');
    });

    it('u5-21: la reanudación programada de otra revisión no lee este análisis; un job vivo con otro id sí', async () => {
      const deferred = `import-ai-resume-${PUBLIC_A}-p1`;
      expect(await ask({ [deferred]: ['delayed', 1] })).toBe('none');
      expect(await ask({ [deferred]: ['delayed', 2] })).toBe('alive');
      expect(await ask({ 'otro-id': ['waiting', 2] })).toBe('alive');
      expect(await ask({}, { 'otro-id': ['delayed', 1] })).toBe('none');
    });

    it('u5-29: con «Reanudar ahora» solo cuenta el job que movió la importación, no la programada que sigue en la cola', async () => {
      const deferred = `import-ai-resume-${PUBLIC_A}-p1`;
      const resumed = (by: string, ai: Parameters<typeof queueOf>[0]) =>
        new ImportAiLaneDispatcher(fakePrisma(runs) as any, queueOf(ai) as any, queueOf({}) as any).jobsOf({ ...target, resumed_by: by });
      expect(await resumed(now, { [deferred]: ['delayed', 2] })).toBe('none');
      expect(await resumed(now, { [deferred]: ['completed', 2] })).toBe('none');
      expect(await resumed(now, { [deferred]: ['delayed', 2], [now]: ['active', 2] })).toBe('alive');
      expect(await resumed(now, { [deferred]: ['delayed', 2], [now]: ['failed', 2] })).toBe('finished');
      // Its data may still say the earlier revision: it is the owner anyway.
      expect(await resumed(deferred, { [deferred]: ['delayed', 1] })).toBe('alive');
      expect(await resumed(deferred, { [now]: ['waiting', 2] })).toBe('alive');
      expect(await resumed(deferred, { [now]: ['waiting', 1] })).toBe('none');
    });

    it('u5-29: si la lectura terminó y su entrega ya no existe, falta la entrega, no otra lectura', async () => {
      const done = { data: { revision: 2 }, returnvalue: { outcome: 'read' }, getState: async () => 'completed' };
      const lane = (job: Row) =>
        new ImportAiLaneDispatcher(
          fakePrisma(runs) as any,
          { getJob: async (id: string) => (id === reading ? job : undefined), getJobs: async () => [] } as any,
          queueOf({}) as any,
        ).jobsOf(target);
      expect(await lane(done)).toBe('after_ai');
      expect(await lane({ ...done, returnvalue: { outcome: 'paused' } })).toBe('finished');
      expect(await lane({ ...done, getState: async () => 'failed' })).toBe('finished');
      expect(await lane({ ...done, data: { revision: 1 } })).toBe('none');
    });
  });

  describe('hasLiveReread: la relectura tiene quien la termine (u4-06)', () => {
    const accepted_at = '2026-12-20T09:00:00.000Z';
    const target = { public_id: PUBLIC_A, revision: 2, ai_pause_seq: 1, accepted_at };
    const at = Date.parse(accepted_at);
    const reading = `analyze-ai-${PUBLIC_A}-r2-p1-a${at}`;
    const last = `analyze-${PUBLIC_A}-r2-ai1-a${at}`;
    const ask = (ai: Record<string, string>, fast: Record<string, string> = {}) => {
      const queueOf = (jobs: Record<string, string>) => ({
        getJob: async (id: string) => jobs[id] && { data: {}, getState: async () => jobs[id] },
      });
      return new ImportAiLaneDispatcher(fakePrisma(runs) as any, queueOf(ai) as any, queueOf(fast) as any).hasLiveReread(target);
    };

    it('su lectura o la pasada final cuentan; terminadas, o una reanudación vieja aplazada, no', async () => {
      expect(await ask({ [reading]: 'delayed' })).toBe(true);
      expect(await ask({ [reading]: 'completed' }, { [last]: 'waiting' })).toBe(true);
      expect(await ask({ [reading]: 'failed' }, { [last]: 'failed' })).toBe(false);
      expect(await ask({ [`import-ai-resume-${PUBLIC_A}-p1`]: 'delayed' })).toBe(false);
    });

    it('si BullMQ no responde lanza: quien pregunta no decide', async () => {
      const queue = { getJob: async () => Promise.reject(new Error('redis down')) };
      await expect(new ImportAiLaneDispatcher(fakePrisma(runs) as any, queue as any).hasLiveReread(target)).rejects.toThrow('redis down');
    });
  });
});
