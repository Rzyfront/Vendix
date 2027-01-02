import type Redis from 'ioredis';
import { importCancelKey } from '../contracts/imports-contract';

/**
 * The cooperative «Cancelar» in Redis (§13.3): `import:cancel:{public_id}`
 * holds the launch it was asked for (`import_runs.apply_job_id`), so what was
 * asked during one load never stops the next one, even when Redis failed to
 * delete it at the end (u6-02). The job and the reconciler read it here, with
 * the same rule.
 *
 * Como dueño de una tienda, quiero que «Continuar» cargue lo que faltaba
 * después de cancelar, para no quedar en una importación que se detiene sola.
 */

/** Before u6-02 the key said only that somebody asked: during a deploy it still stops the load. */
const LEGACY = '1';

/** Asked while the file was being analyzed: it never stops a load. */
export const IMPORT_CANCEL_ANALYSIS = 'analysis';

/** Lives as long as the longest queue and load of a run (24 h). */
const TTL_SECONDS = 24 * 60 * 60;

/** Deletes the key only while it holds one of these values: never a newer request. */
export const IMPORT_CANCEL_CLEAR = `local v = redis.call('get', KEYS[1])
for i = 1, #ARGV do if v == ARGV[i] then return redis.call('del', KEYS[1]) end end
return 0`;

/** Asks the launch `jobId` to stop at the end of its page. */
export async function askImportCancel(redis: Pick<Redis, 'set'>, publicId: string, jobId: string | null): Promise<void> {
  await redis.set(importCancelKey(publicId), jobId ?? LEGACY, 'EX', TTL_SECONDS);
}

/** Whether somebody asked to stop the launch `jobId`. */
export async function importCancelAsked(redis: Pick<Redis, 'get'>, publicId: string, jobId: string | null): Promise<boolean> {
  const value = await redis.get(importCancelKey(publicId));
  return value !== null && (value === LEGACY || value === jobId);
}

/** Forgets what was asked for `jobId` and before it. A failure is harmless: the next launch is another one. */
export async function clearImportCancel(redis: Pick<Redis, 'eval'>, publicId: string, jobId: string | null): Promise<void> {
  await redis
    .eval(IMPORT_CANCEL_CLEAR, 1, importCancelKey(publicId), LEGACY, IMPORT_CANCEL_ANALYSIS, ...(jobId ? [jobId] : []))
    .catch(() => 0);
}
