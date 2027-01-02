import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';
import type { ImportTransactionOptions } from '../contracts/import-decisions';
import type { ImportApplyDb } from './import-apply.repository';
import type { ImportApplyJobData } from './import-apply.types';

/**
 * Seams of the load runner (u2-05). Production bindings live in
 * `import-apply.providers.ts`; the specs bind in-memory or savepoint-based
 * versions, so the runner is exercised end to end without BullMQ.
 */

/** Unscoped client and its interactive transactions (§4.5: tenant explicit). */
export abstract class ImportApplyTransactions {
  /** Client for reads and writes outside a page transaction. */
  abstract base(): ImportApplyDb;
  /** One interactive transaction with the options of `IMPORT_LIMITS.tx`. */
  abstract run<T>(
    fn: (tx: ImportApplyDb) => Promise<T>,
    options: ImportTransactionOptions,
  ): Promise<T>;
}

/** Enqueues a chained job in `import-apply`. */
export abstract class ImportApplyQueuePort {
  /** `source` = `JobOriginSource` (`http:…` from the API, `job:…` when chained). */
  abstract enqueue(
    data: ImportApplyJobData,
    jobId: string,
    source?: `${string}:${string}`,
  ): Promise<void>;
}

/**
 * The permissions the person who started the run holds NOW (§5.5: re-read
 * in the worker, not trusted from the job snapshot). `'all'` = super admin.
 * `storeId` (default: the run's store) re-reads them in another store an
 * organization run writes (`affectedStoreIds`, u3-19).
 */
export abstract class ImportApplyPermissionsReader {
  abstract current(snapshot: ImportJobSnapshot, storeId?: number): Promise<readonly string[] | 'all'>;
}

/** Cooperative stops: deploy (SIGTERM) and «Descartar» (§13.3). */
export abstract class ImportApplySignals {
  abstract shutdownRequested(): boolean;
  /** Whether the person asked to stop the launch `jobId`; what was asked during an earlier one does not count. */
  abstract cancelRequested(publicId: string, jobId: string): Promise<boolean>;
}

/** Time source (fake clock in the 55-minute spec). */
export abstract class ImportApplyClock {
  abstract now(): number;
  abstract sleep(ms: number): Promise<void>;
}
