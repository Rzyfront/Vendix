import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { withJobOrigin } from '../../common/queue/job-origin';
import { REDIS_CLIENT } from '../../common/redis/redis.module';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { embedJob } from './embed-job';
import {
  EMBEDDABLE_ENTITY_TYPES,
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
  /** Missing or out of date in the index. */
  pending: number;
  queued: number;
  /** Something was left for the next run because of the daily or store cap. */
  capped: boolean;
}

/**
 * QUI-1478: compares every record that should be in the smart search with what
 * is there, by content fingerprint, and queues only the difference. This is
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
    for (const type of EMBEDDABLE_ENTITY_TYPES) {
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
        if (records.length === 0) break;
        beforeId = records[records.length - 1].id;
        report.records_checked += records.length;

        const stored = await this.storedFingerprints(
          store.store_id,
          type,
          records.map((record) => record.id),
        );
        const pending = records.filter(
          (record) =>
            record.content.trim() &&
            stored.get(record.id) !== contentFingerprint(record.content),
        );
        report.pending += pending.length;
        const batch = checkOnly ? [] : pending.slice(0, left);
        if (batch.length > 0) {
          // The day in the id: a record still waiting is not queued twice.
          const stamp = day.replace(/-/g, '');
          await this.queue.addBulk(
            batch.map((record) =>
              embedJob(
                {
                  store_id: store.store_id,
                  entity_type: type,
                  entity_id: record.id,
                },
                'cron:embedding-sync',
                `reindex-${stamp}-${store.store_id}-${type}-${record.id}`,
              ),
            ),
          );
          left -= batch.length;
          queued += batch.length;
          report.queued += batch.length;
          await this.redis
            .pipeline()
            .incrby(`${SPENT_KEY}${day}`, batch.length)
            .expire(`${SPENT_KEY}${day}`, 172_800)
            .exec();
        }
        if (records.length < PAGE) break;
      }
    }
    return queued;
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

  private async storedFingerprints(
    storeId: number,
    type: EmbeddableEntityType,
    ids: number[],
  ): Promise<Map<number, string>> {
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ entity_id: number; fingerprint: string }>
    >(
      `SELECT entity_id, md5(content) AS fingerprint
         FROM ai_embeddings
        WHERE knowledge_scope = 'store' AND store_id = $1 AND entity_type = $2
          AND entity_id = ANY($3::int[]) AND embedding IS NOT NULL`,
      storeId,
      type,
      ids,
    );
    return new Map(rows.map((row) => [row.entity_id, row.fingerprint]));
  }
}
