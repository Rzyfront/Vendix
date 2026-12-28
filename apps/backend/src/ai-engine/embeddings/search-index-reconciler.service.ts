import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { withJobOrigin } from '../../common/queue/job-origin';
import { REDIS_CLIENT } from '../../common/redis/redis.module';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { embedJob } from './embed-job';
import {
  EmbeddingSourceService,
  contentFingerprint,
  type EmbeddableEntityType,
  type EmbeddingSourceStore,
} from './embedding-source.service';
import { SearchIndexEligibilityService } from './search-index-eligibility.service';

export const RECONCILE_JOB = 'reconcile-index';
const PAGE = 500;
/** Paid texts queued per UTC day, all stores together, and per store. */
export const RECONCILE_DAILY_MAX = 5_000;
export const RECONCILE_STORE_MAX = 1_000;
/**
 * The store cap is spent in this order: what grows without limit goes last, so
 * thousands of orders do not leave suppliers and expenses waiting for weeks.
 */
export const RECONCILE_ORDER: readonly EmbeddableEntityType[] = [
  'product',
  'supplier',
  'expense',
  'customer',
  'order',
];
const SPENT_KEY = 'ai:search-index:queued:';
const CURSOR_KEY = 'ai:search-index:next-store';
const REPORT_KEY = 'ai:search-index:last-run';

export interface ReconcileJob {
  /** Only counts what is missing; queues and spends nothing. */
  check_only: boolean;
}

export interface ReconcileReport {
  check_only: boolean;
  started_at: string;
  finished_at: string;
  stores_checked: number;
  /** Their plan does not include the smart search: not a failure. */
  stores_not_included: number;
  records_checked: number;
  /** Missing or out of date in the index, or there without belonging. */
  pending: number;
  queued: number;
  /** Something was left for the next run because of the daily or store cap. */
  capped: boolean;
}

/**
 * QUI-1478: compares every record that should be in the smart search with what
 * is there, by content fingerprint, and queues only the difference: what is
 * missing, what changed and what no longer belongs (an archived product). It is
 * what guarantees that nothing stays out for good, whatever failed before.
 */
@Injectable()
export class SearchIndexReconcilerService {
  private readonly logger = new Logger(SearchIndexReconcilerService.name);

  constructor(
    @InjectQueue('ai-embedding') private readonly queue: Queue,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly prisma: GlobalPrismaService,
    private readonly source: EmbeddingSourceService,
    private readonly eligibility: SearchIndexEligibilityService,
  ) {}

  /**
   * Leaves the comparison in the indexing queue: with the provider down it
   * waits there with the rest and runs when the connection is back.
   */
  async enqueue(
    checkOnly: boolean,
    origin: 'cron:embedding-sync' | 'http:superadmin/busqueda-inteligente',
    now = new Date(),
  ): Promise<void> {
    // One automatic run per day even if two processes fire the schedule; by
    // hand, repeated clicks in the same minute are one run.
    const stamp = now.toISOString().replace(/\D/g, '');
    const jobId =
      origin === 'cron:embedding-sync'
        ? `reconcile-${stamp.slice(0, 8)}`
        : `reconcile-${checkOnly ? 'check' : 'manual'}-${stamp.slice(0, 12)}`;
    await this.queue.add(
      RECONCILE_JOB,
      withJobOrigin({ check_only: checkOnly } satisfies ReconcileJob, origin),
      {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: { count: 500 },
        removeOnFail: { count: 100 },
      },
    );
  }

  async lastReport(): Promise<ReconcileReport | null> {
    const raw = await this.redis.get(REPORT_KEY);
    return raw ? (JSON.parse(raw) as ReconcileReport) : null;
  }

  async run({ check_only }: ReconcileJob): Promise<ReconcileReport> {
    const startedAt = new Date();
    const day = startedAt.toISOString().slice(0, 10);
    const report: ReconcileReport = {
      check_only,
      started_at: startedAt.toISOString(),
      finished_at: '',
      stores_checked: 0,
      stores_not_included: 0,
      records_checked: 0,
      pending: 0,
      queued: 0,
      capped: false,
    };
    let budget = check_only
      ? 0
      : Math.max(
          0,
          RECONCILE_DAILY_MAX -
            Number((await this.redis.get(`${SPENT_KEY}${day}`)) ?? 0),
        );

    for (const store of await this.storesInTurn()) {
      if (!check_only && budget === 0) {
        // The next run starts with the store that was left out today.
        report.capped = true;
        await this.redis.set(CURSOR_KEY, String(store.store_id));
        break;
      }
      if (await this.eligibility.refusalOf(store.store_id)) {
        report.stores_not_included++;
        continue;
      }
      report.stores_checked++;
      budget -= await this.reconcileStore(
        store,
        check_only,
        budget,
        day,
        report,
      );
    }

    report.finished_at = new Date().toISOString();
    await this.redis.set(REPORT_KEY, JSON.stringify(report));
    this.logger.log(`Search index compared: ${JSON.stringify(report)}`);
    return report;
  }

  private async reconcileStore(
    store: EmbeddingSourceStore,
    checkOnly: boolean,
    budget: number,
    day: string,
    report: ReconcileReport,
  ): Promise<number> {
    let left = Math.min(budget, RECONCILE_STORE_MAX);
    let queued = 0;
    for (const type of RECONCILE_ORDER) {
      let beforeId: number | undefined;
      for (;;) {
        if (!checkOnly && left === 0) {
          report.capped = true;
          return queued;
        }
        const records = await this.source.page(store, type, {
          before_id: beforeId,
          take: PAGE,
        });
        const lastPage = records.length < PAGE;
        const fromId = lastPage ? 0 : records[records.length - 1].id;
        report.records_checked += records.length;

        const stored = await this.storedFingerprints(
          store.store_id,
          type,
          fromId,
          beforeId,
        );
        beforeId = fromId;
        const pending = records.filter(
          (record) =>
            record.content.trim() &&
            stored.get(record.id) !== contentFingerprint(record.content),
        );
        const belongs = new Set(
          records.filter((r) => r.content.trim()).map((r) => r.id),
        );
        const leftover = [...stored.keys()].filter((id) => !belongs.has(id));
        report.pending += pending.length + leftover.length;
        if (!checkOnly && leftover.length > 0) {
          // The job reads the record again and is the one that removes it. It
          // does not call the provider, so it does not count for the caps.
          const removals = await this.queueRecords(
            store.store_id,
            type,
            leftover,
          );
          report.queued += removals.sent;
        }
        const { sent, cut } = checkOnly
          ? { sent: 0, cut: false }
          : await this.queueRecords(
              store.store_id,
              type,
              pending.map((record) => record.id),
              left,
            );
        // Also on the last page of the last type, where nothing else looks.
        if (cut) report.capped = true;
        if (sent > 0) {
          left -= sent;
          queued += sent;
          report.queued += sent;
          await this.redis
            .pipeline()
            .incrby(`${SPENT_KEY}${day}`, sent)
            .expire(`${SPENT_KEY}${day}`, 172_800)
            .exec();
        }
        if (lastPage) break;
      }
    }
    return queued;
  }

  /**
   * Queues up to `max` of the records. Says how many really went in and whether
   * `max` left any out.
   */
  private async queueRecords(
    storeId: number,
    type: EmbeddableEntityType,
    ids: number[],
    max = ids.length,
  ): Promise<{ sent: number; cut: boolean }> {
    const jobs: ReturnType<typeof embedJob>[] = [];
    let cut = false;
    for (const id of ids) {
      const jobId = `reindex-${storeId}-${type}-${id}`;
      const known = await this.queue.getJob(jobId);
      // Still waiting from an earlier comparison: not queued twice.
      if (known && !known.finishedOn) continue;
      if (jobs.length === max) {
        cut = true;
        break;
      }
      // BullMQ ignores an id it remembers, also of a job that ended or failed.
      if (known) await known.remove();
      jobs.push(
        embedJob(
          { store_id: storeId, entity_type: type, entity_id: id },
          'cron:embedding-sync',
          jobId,
        ),
      );
    }
    if (jobs.length > 0) await this.queue.addBulk(jobs);
    return { sent: jobs.length, cut };
  }

  /** Active stores, starting where the last capped run stopped. */
  private async storesInTurn(): Promise<EmbeddingSourceStore[]> {
    const [stores, cursor] = await Promise.all([
      this.prisma.stores.findMany({
        where: { is_active: true },
        select: { id: true, organization_id: true },
        orderBy: { id: 'asc' },
      }),
      this.redis.get(CURSOR_KEY),
    ]);
    const first = stores.findIndex((store) => store.id >= Number(cursor ?? 0));
    const start = Math.max(0, first);
    return [...stores.slice(start), ...stores.slice(0, start)].map((store) => ({
      store_id: store.id,
      organization_id: store.organization_id,
    }));
  }

  /** What the index has with `fromId <= id < beforeId`. */
  private async storedFingerprints(
    storeId: number,
    type: EmbeddableEntityType,
    fromId: number,
    beforeId: number | undefined,
  ): Promise<Map<number, string>> {
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ entity_id: number; fingerprint: string }>
    >(
      `SELECT entity_id, md5(content) AS fingerprint
         FROM ai_embeddings
        WHERE knowledge_scope = 'store' AND store_id = $1 AND entity_type = $2
          AND entity_id >= $3::bigint AND entity_id < $4::bigint AND embedding IS NOT NULL`,
      storeId,
      type,
      fromId,
      beforeId ?? 2 ** 31,
    );
    return new Map(rows.map((row) => [row.entity_id, row.fingerprint]));
  }
}
