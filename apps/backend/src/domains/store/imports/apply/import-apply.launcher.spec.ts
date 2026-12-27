/* eslint-disable @typescript-eslint/no-explicit-any */
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { ImportApplyQueueLauncher } from './import-apply.launcher';
import type { ImportApplyQueuePort, ImportApplyTransactions } from './import-apply.ports';
import type { ImportApplyRepository } from './import-apply.repository';
import { IMPORT_APPLY_JOB_DEADLINE_MS, type ImportApplyJobData } from './import-apply.types';

/**
 * u2-05 · launcher of the load (seam `ImportApplyLauncher` of u2-04, §3.2).
 *
 * Como dueño de una tienda que pulsa «Importar» o «Continuar», quiero que la
 * carga quede en manos de un solo job con mis permisos de ese momento, y que
 * si la cola falla el run vuelva a donde estaba, para no quedar con una carga
 * «En cola» que nunca arranca.
 */

const RUN = { id: 7, public_id: '11111111-1111-4111-8111-111111111111', confirmed_revision: 1 };
const ROW = { id: 7, store_id: 10, organization_id: 20, user_id: 3, completed_at: null, error_detail: null };

const author: RequestContext = {
  user_id: 3,
  store_id: 10,
  organization_id: 20,
  roles: ['owner'],
  permissions: ['store:products:create'],
  is_super_admin: false,
  is_owner: true,
};

function setup(options: { row?: typeof ROW | null; owned?: number; enqueueFails?: boolean; readyRefused?: boolean } = {}) {
  const db = {
    import_runs: {
      findFirst: jest.fn(async () => (options.row === undefined ? ROW : options.row)),
      updateMany: jest.fn(async () => ({ count: options.owned ?? 1 })),
    },
  };
  const tx = { base: () => db } as unknown as ImportApplyTransactions;
  const enqueue = jest.fn(async () => {
    if (options.enqueueFails) throw new Error('redis down');
  });
  const queue = { enqueue } as unknown as ImportApplyQueuePort;
  const moveRun = jest.fn(async (_db: unknown, _run: unknown, _from: unknown, to: { status: string }) =>
    to.status === 'ready' ? !options.readyRefused : true,
  );
  const repo = { moveRun } as unknown as ImportApplyRepository;
  return { db, enqueue, moveRun, launcher: new ImportApplyQueueLauncher(tx, queue, repo) };
}

const launchAs = (ctx: RequestContext, fn: () => Promise<void>) => RequestContextService.runIsolated(ctx, fn);

describe('ImportApplyQueueLauncher', () => {
  it('«Importar» del autor: fija apply_job_id en el run queued de su tienda y encola con su snapshot', async () => {
    const { db, enqueue, launcher } = setup();
    await launchAs(author, () => launcher.launch(RUN, 'confirm'));

    expect(db.import_runs.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: RUN.id, public_id: RUN.public_id, store_id: 10 } }),
    );
    const [[update]] = db.import_runs.updateMany.mock.calls as any[];
    expect(update.where).toMatchObject({ id: RUN.id, status: 'queued', store_id: 10 });
    const jobId: string = update.data.apply_job_id;

    expect(enqueue).toHaveBeenCalledTimes(1);
    const [data, enqueuedId, source] = enqueue.mock.calls[0] as unknown as [ImportApplyJobData, string, string];
    expect(enqueuedId).toBe(jobId);
    expect(jobId).toContain(RUN.public_id);
    expect(source).toBe('http:importador/confirm');
    expect(data).toMatchObject({
      run_id: 7,
      store_id: 10,
      organization_id: 20,
      user_id: 3,
      roles: ['owner'],
      permissions: ['store:products:create'],
      kind: 'confirm',
      queued_attempts: 0,
    });
    // §3.2: each job carries its deadline (1 h to start).
    const deadline = Date.parse(data.deadline_at!);
    expect(deadline - Date.parse(data.enqueued_at)).toBeGreaterThanOrEqual(IMPORT_APPLY_JOB_DEADLINE_MS - 1_000);
    expect(deadline - Date.parse(data.enqueued_at)).toBeLessThanOrEqual(IMPORT_APPLY_JOB_DEADLINE_MS + 1_000);
  });

  it.each(['confirm', 'continue'] as const)('u2-13 · «%s» quita la cancelación de la carga anterior en la misma escritura que toma el run en cola', async (kind) => {
    const { db, launcher } = setup();
    await launchAs(author, () => launcher.launch(RUN, kind));
    expect(db.import_runs.updateMany).toHaveBeenCalledTimes(1);
    const [[update]] = db.import_runs.updateMany.mock.calls as any[];
    expect(update.where).toMatchObject({ id: RUN.id, store_id: 10, status: 'queued' });
    expect(update.data).toEqual({ apply_job_id: expect.any(String), cancel_requested_at: null });
  });

  it('otro actor (reconciliador, aprobación de otra persona) relanza con un snapshot vacío', async () => {
    const { enqueue, launcher } = setup();
    await launchAs({ ...author, user_id: 99 }, () => launcher.launch(RUN, 'continue'));
    const [data] = enqueue.mock.calls[0] as unknown as [ImportApplyJobData];
    expect(data).toMatchObject({ roles: [], permissions: [], kind: 'continue', user_id: 3 });
  });

  it('un run de otra tienda no se encuentra: IMPORT_RUN_NOT_FOUND y nada se encola', async () => {
    const { enqueue, launcher } = setup({ row: null });
    await expect(launchAs(author, () => launcher.launch(RUN, 'confirm'))).rejects.toMatchObject({
      errorCode: 'IMPORT_RUN_NOT_FOUND',
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('un run que ya no está queued: IMPORT_RUN_STATE_CONFLICT y nada se encola', async () => {
    const { enqueue, launcher } = setup({ owned: 0 });
    await expect(launchAs(author, () => launcher.launch(RUN, 'confirm'))).rejects.toMatchObject({
      errorCode: 'IMPORT_RUN_STATE_CONFLICT',
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('si la cola falla, el run vuelve a ready (queued → ready) y responde IMPORT_RUN_ENQUEUE_FAILED', async () => {
    const { moveRun, launcher } = setup({ enqueueFails: true });
    await expect(launchAs(author, () => launcher.launch(RUN, 'confirm'))).rejects.toMatchObject({
      errorCode: 'IMPORT_RUN_ENQUEUE_FAILED',
    });
    expect(moveRun).toHaveBeenCalledTimes(1);
    const [, back, from, to] = moveRun.mock.calls[0] as any[];
    expect(back).toMatchObject({ id: 7, store_id: 10 });
    expect(from).toMatchObject({ status: 'queued' });
    expect(to).toEqual({ status: 'ready' });
  });

  it('si la cola falla en una continuación (ready no es válido), el run vuelve a partial', async () => {
    const { moveRun, launcher } = setup({ enqueueFails: true, readyRefused: true });
    await expect(launchAs(author, () => launcher.launch(RUN, 'continue'))).rejects.toMatchObject({
      errorCode: 'IMPORT_RUN_ENQUEUE_FAILED',
    });
    expect((moveRun.mock.calls as any[]).map((c) => c[3].status)).toEqual(['ready', 'partial']);
  });
});
