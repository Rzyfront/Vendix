import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { ImportExtractError } from './tabular-limits';

/**
 * FIFO counting semaphore of the parse threads of this process (§3.2, R-K9):
 * every parse thread adds up to `IMPORT_LIMITS.xlsxWorkerHeapMb` to the cgroup
 * of the shared worker container, where an OOM kills every queue. A second
 * parse waits until the first releases its slot; an aborted wait leaves the
 * queue without taking a slot.
 */
export class ImportParseSemaphore {
  private active = 0;
  private readonly waiting: Array<{
    grant: () => void;
    cancel: () => void;
  }> = [];

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error('ImportParseSemaphore needs a capacity ≥ 1');
    }
  }

  stats(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.waiting.length };
  }

  /** Resolves with the release function once a slot is free. */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(cancelledError());
    if (this.active < this.capacity) {
      this.active++;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          this.active++;
          resolve(this.releaser());
        },
        cancel: () => reject(cancelledError()),
      };
      const onAbort = () => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) this.waiting.splice(at, 1);
        entry.cancel();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(entry);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.waiting.shift();
      if (next) next.grant();
    };
  }
}

function cancelledError(): ImportExtractError {
  return new ImportExtractError('cancelled', 'La importación se canceló.');
}

/**
 * The one semaphore of the process for parse threads (xlsx, xls, ods, docx
 * and xml): `IMPORT_LIMITS.xlsxConcurrentParsesPerProcess` (= 1).
 */
export const importParseSemaphore = new ImportParseSemaphore(
  IMPORT_LIMITS.xlsxConcurrentParsesPerProcess,
);
