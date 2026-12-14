/* eslint-disable @typescript-eslint/no-explicit-any */
import { DelayedError } from 'bullmq';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ImportApplyProcessor } from './import-apply.processor';
import type { ImportApplyRunner } from './import-apply.runner';
import {
  IMPORT_APPLY_CHAIN_DEADLINE_MS,
  IMPORT_APPLY_CHAIN_DELAY_MS,
  IMPORT_APPLY_JOB_DEADLINE_MS,
  importApplyJobExpired,
  type ImportApplyJobData,
  type ImportApplyOutcome,
} from './import-apply.types';

/**
 * u2-05 · worker of `import-apply` (§3.2, §13.4).
 *
 * Como dueño de una tienda con una importación cargando durante un deploy,
 * quiero que la carga siga sola en el worker nuevo, para que termine
 * «Completada» sin duplicar nada.
 *
 * The chain (55 min / SIGTERM) moves the SAME job back to the queue with the
 * worker's own connection: no `Queue.add`, which Nest may have closed first.
 */

const data: ImportApplyJobData = {
  run_id: 7,
  public_id: '11111111-1111-4111-8111-111111111111',
  store_id: 1,
  organization_id: 1,
  user_id: 3,
  roles: [],
  permissions: [],
  request_id: 'import-run-x',
  kind: 'confirm',
  queued_attempts: 0,
  enqueued_at: '2026-12-14T12:00:00.000Z',
};

function setup(outcome: ImportApplyOutcome) {
  const runner = { execute: jest.fn().mockResolvedValue(outcome) } as unknown as ImportApplyRunner;
  const job = {
    id: 'import-apply-x-l1',
    data,
    updateData: jest.fn().mockResolvedValue(undefined),
    moveToDelayed: jest.fn().mockResolvedValue(undefined),
  };
  return { processor: new ImportApplyProcessor(runner), runner, job };
}

describe('ImportApplyProcessor', () => {
  it('chained: el mismo job vuelve a la cola (kind chain) sin crear otro job', async () => {
    const { processor, runner, job } = setup('chained');
    const before = Date.now();
    await expect(processor.process(job as any, 'token-1')).rejects.toBeInstanceOf(DelayedError);
    expect((runner.execute as jest.Mock).mock.calls[0]).toEqual([data, 'import-apply-x-l1']);
    expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({ kind: 'chain', queued_attempts: 0, run_id: 7 }));
    const [at, token] = job.moveToDelayed.mock.calls[0];
    expect(token).toBe('token-1');
    expect(at).toBeGreaterThanOrEqual(before + IMPORT_APPLY_CHAIN_DELAY_MS);
  });

  it('queued: reintenta a los 30 s contando el intento', async () => {
    const { processor, job } = setup('queued');
    const before = Date.now();
    await expect(processor.process(job as any, 'token-2')).rejects.toBeInstanceOf(DelayedError);
    expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({ kind: 'confirm', queued_attempts: 1 }));
    expect(job.moveToDelayed.mock.calls[0][0]).toBeGreaterThanOrEqual(before + IMPORT_LIMITS.queuedRetryDelayMs);
  });

  it('deadline_at (§3.2): el job encadenado lo renueva al plazo del reconciliador; el que espera en cola, a 1 h desde su próximo intento', async () => {
    const chained = setup('chained');
    await expect(chained.processor.process(chained.job as any, 't')).rejects.toBeInstanceOf(DelayedError);
    const chainAt = chained.job.moveToDelayed.mock.calls[0][0];
    const chainData = chained.job.updateData.mock.calls[0][0] as ImportApplyJobData;
    expect(Date.parse(chainData.deadline_at!)).toBe(chainAt + IMPORT_APPLY_CHAIN_DEADLINE_MS);

    const queued = setup('queued');
    await expect(queued.processor.process(queued.job as any, 't')).rejects.toBeInstanceOf(DelayedError);
    const retryAt = queued.job.moveToDelayed.mock.calls[0][0];
    const queuedData = queued.job.updateData.mock.calls[0][0] as ImportApplyJobData;
    expect(Date.parse(queuedData.deadline_at!)).toBe(retryAt + IMPORT_APPLY_JOB_DEADLINE_MS);
  });

  it('importApplyJobExpired: solo vence pasado deadline_at; un job sin el campo (encolado antes) no vence', () => {
    const at = Date.parse('2026-12-14T12:00:00.000Z');
    expect(importApplyJobExpired({ deadline_at: '2026-12-14T12:00:00.000Z' }, at)).toBe(false);
    expect(importApplyJobExpired({ deadline_at: '2026-12-14T12:00:00.000Z' }, at + 1)).toBe(true);
    expect(importApplyJobExpired({}, at + 1e9)).toBe(false);
  });

  it('completed: termina el job sin moverlo', async () => {
    const { processor, job } = setup('completed');
    await expect(processor.process(job as any, 'token-3')).resolves.toEqual({ outcome: 'completed' });
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });
});
