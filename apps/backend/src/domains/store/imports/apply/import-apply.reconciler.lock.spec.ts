/* eslint-disable @typescript-eslint/no-explicit-any */
import { ImportApplyReconciler } from './import-apply.reconciler';

/**
 * u2-07 · the reconciler decides `ready` vs `partial` holding the run row
 * (§13.4). A job only late on its heartbeat may be in the middle of a page
 * transaction, which holds the owner barrier (`FOR KEY SHARE`) on the run:
 * the reconciler's `FOR UPDATE SKIP LOCKED` then finds nothing and leaves
 * the run alone, so a page can never be written while the run goes back to
 * «Listo para cargar» without `completed_at`.
 *
 * Como dueño de una tienda, quiero que una carga lenta pero viva nunca
 * quede «Lista para cargar» con una página ya escrita, para no perder el
 * «Deshacer» de lo que sí se cargó.
 */

const RUN = {
  id: 9,
  public_id: '4f0c7d4e-1d39-4a8e-9b51-2b2d4e0f5a10',
  store_id: 3,
  organization_id: 1,
  user_id: 5,
  status: 'applying',
  needs_input_reason: null,
  confirmed_revision: 1,
  apply_job_id: 'import-apply-x-l1',
  heartbeat_at: new Date('2026-12-14T10:00:00Z'),
  completed_at: null,
  undo_until: null,
  expires_at: null,
  error_detail: null,
  context: {},
};

function build(rowLocked: boolean) {
  const log: string[] = [];
  const txDb = {
    $queryRaw: jest.fn(async () => (rowLocked ? [] : [{ id: RUN.id }])),
    import_runs: { updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  const tx = {
    base: () => txDb,
    run: jest.fn(async (fn: (db: any) => Promise<unknown>) => {
      log.push('begin');
      const out = await fn(txDb);
      log.push('commit');
      return out;
    }),
  };
  const move = { run_id: RUN.id, store_id: RUN.store_id, from: { status: 'applying' }, to: { status: 'ready' }, sets_completion: false };
  const repo = {
    prepareLoadEnd: jest.fn(async () => undefined),
    pagesDone: jest.fn(async () => 0),
    casMove: jest.fn(async () => (log.push('cas'), move)),
    afterMove: jest.fn(async () => void log.push('hooks')),
  };
  const locks = { releaseAllForRun: jest.fn(async () => void log.push('release')) };
  const probe = { state: jest.fn(async () => null) };
  const redis = { get: jest.fn(async () => null), set: jest.fn(async () => 'OK') };
  const reconciler = new ImportApplyReconciler(tx as any, repo as any, locks as any, probe as any, redis as any, {} as any, {} as any);
  return { reconciler, repo, locks, txDb, log };
}

describe('ImportApplyReconciler · decisión atómica de una carga muerta (u2-07)', () => {
  const now = new Date('2026-12-14T10:05:00Z');

  it('con una página en vuelo (fila del run bloqueada por la barrera del job) no mueve el run ni suelta llaves', async () => {
    const { reconciler, repo, locks, txDb } = build(true);
    expect(await reconciler.reconcileLoad(RUN as any, now)).toBe('alive');
    const sql = (txDb.$queryRaw.mock.calls[0] as any[])[0];
    expect(sql.strings.join('?')).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(repo.pagesDone).not.toHaveBeenCalled();
    expect(repo.casMove).not.toHaveBeenCalled();
    expect(repo.afterMove).not.toHaveBeenCalled();
    expect(locks.releaseAllForRun).not.toHaveBeenCalled();
  });

  it('sin página en vuelo: cuenta pages_done y mueve dentro de la misma transacción; avisos y llaves después del commit', async () => {
    const { reconciler, repo, locks, log } = build(false);
    expect(await reconciler.reconcileLoad(RUN as any, now)).toBe('ready');
    expect(repo.pagesDone).toHaveBeenCalledTimes(1);
    expect(log).toEqual(['begin', 'cas', 'commit', 'hooks', 'release']);
    expect(locks.releaseAllForRun).toHaveBeenCalledWith(RUN.public_id, { store_ids: [RUN.store_id] });
  });
});
