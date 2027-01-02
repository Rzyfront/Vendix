import { InjectQueue } from '@nestjs/bullmq';
import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  OnModuleDestroy,
  type Provider,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { withJobOrigin, type JobOriginSource } from '@common/queue/job-origin';
import { buildActiveUserRolesWhere } from '@common/utils/role-scope.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_APPLY_QUEUE } from '../contracts/imports-contract';
import { importCancelAsked } from '../common/import-cancel-signal';
import type { ImportTransactionOptions } from '../contracts/import-decisions';
import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';
import type { ImportApplyDb } from './import-apply.repository';
import {
  ImportApplyClock,
  ImportApplyPermissionsReader,
  ImportApplyQueuePort,
  ImportApplySignals,
  ImportApplyTransactions,
} from './import-apply.ports';
import { BullImportArchiveQueue, ImportArchiveQueue } from './import-archive-job';
import {
  IMPORT_APPLY_JOB_NAME,
  IMPORT_APPLY_JOB_RETENTION_SECONDS,
  type ImportApplyJobData,
} from './import-apply.types';

/**
 * Production bindings of the load runner's seams (u2-05).
 */

/** `$transaction` of the UNSCOPED client: the tenant goes in every predicate (§4.5). */
@Injectable()
export class PrismaImportApplyTransactions extends ImportApplyTransactions {
  constructor(private readonly prisma: StorePrismaService) {
    super();
  }

  base(): ImportApplyDb {
    return this.prisma.withoutScope() as unknown as ImportApplyDb;
  }

  run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    const client = this.prisma.withoutScope() as unknown as {
      $transaction<R>(fn: (tx: ImportApplyDb) => Promise<R>, options: ImportTransactionOptions): Promise<R>;
    };
    return client.$transaction(fn, { timeout: options.timeout, maxWait: options.maxWait });
  }
}

/** Adds a job to `import-apply` (chained jobs; the run row is the truth). */
@Injectable()
export class BullImportApplyQueue extends ImportApplyQueuePort {
  constructor(@InjectQueue(IMPORT_APPLY_QUEUE) private readonly queue: Queue) {
    super();
  }

  async enqueue(
    data: ImportApplyJobData,
    jobId: string,
    source: JobOriginSource = 'job:import-apply',
  ): Promise<void> {
    await this.queue.add(IMPORT_APPLY_JOB_NAME, withJobOrigin(data, source, data.user_id), {
      jobId,
      // A failed load is never retried blindly: the reconciler of u2-07 and
      // «Continuar» resume from `apply_cursor`.
      attempts: 1,
      removeOnComplete: { age: IMPORT_APPLY_JOB_RETENTION_SECONDS },
      removeOnFail: { age: IMPORT_APPLY_JOB_RETENTION_SECONDS },
    });
  }
}

/**
 * Permissions of the run's author NOW, with the same rules as the session
 * (`JwtStrategy`): active role assignments of the store (org-wide or of this
 * store, `buildActiveUserRolesWhere`) and only `active` permission rows.
 * The user's `state` is not read: the session (`JwtStrategy`) does not read
 * it either, and the worker must not be stricter or looser than the API.
 */
@Injectable()
export class PrismaImportApplyPermissions extends ImportApplyPermissionsReader {
  constructor(private readonly prisma: StorePrismaService) {
    super();
  }

  async current(snapshot: ImportJobSnapshot, storeId?: number): Promise<readonly string[] | 'all'> {
    const db = this.prisma.withoutScope();
    const roles = await db.user_roles.findMany({
      where: buildActiveUserRolesWhere(snapshot.user_id, storeId ?? snapshot.store_id),
      select: {
        roles: {
          select: {
            name: true,
            role_permissions: { select: { permissions: { select: { name: true, status: true } } } },
          },
        },
      },
    });
    if (roles.some((r) => r.roles?.name === 'super_admin')) return 'all';
    const names = new Set<string>();
    for (const r of roles) {
      for (const rp of r.roles?.role_permissions ?? []) {
        const p = rp.permissions;
        // Same rule as `PermissionsGuard`: only `active` permission rows count.
        if (p?.name && String(p.status) === 'active') {
          names.add(p.name);
        }
      }
    }
    return [...names];
  }
}

/**
 * SIGTERM of a deploy (`--stop-timeout 60`): the worker app has
 * `enableShutdownHooks()`, so Nest calls these hooks before
 * `BullExplorer.onApplicationShutdown` closes the workers and waits for the
 * active job. The runner sees the flag between pages, saves its cursor, keeps
 * its locks and chains (§13.4). «Descartar» is the Redis key of §13.3.
 */
@Injectable()
export class ImportApplyShutdownSignals
  extends ImportApplySignals
  implements OnModuleDestroy, BeforeApplicationShutdown
{
  private stopping = false;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {
    super();
  }

  onModuleDestroy(): void {
    this.stopping = true;
  }

  beforeApplicationShutdown(): void {
    this.stopping = true;
  }

  shutdownRequested(): boolean {
    return this.stopping;
  }

  async cancelRequested(publicId: string, jobId: string): Promise<boolean> {
    try {
      return await importCancelAsked(this.redis, publicId, jobId);
    } catch {
      return false;
    }
  }
}

@Injectable()
export class SystemImportApplyClock extends ImportApplyClock {
  now(): number {
    return Date.now();
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/** Seam bindings for `ImportsModule`. */
export const IMPORT_APPLY_PORT_PROVIDERS: Provider[] = [
  { provide: ImportApplyTransactions, useClass: PrismaImportApplyTransactions },
  { provide: ImportApplyQueuePort, useClass: BullImportApplyQueue },
  { provide: ImportApplyPermissionsReader, useClass: PrismaImportApplyPermissions },
  { provide: ImportApplySignals, useClass: ImportApplyShutdownSignals },
  { provide: ImportApplyClock, useClass: SystemImportApplyClock },
  { provide: ImportArchiveQueue, useClass: BullImportArchiveQueue },
];
