import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { embedJob } from './embed-job';
import {
  EMBEDDABLE_ENTITY_TYPES,
  EmbeddingSourceService,
  type EmbeddableEntityType,
  type EmbeddingSourceStore,
} from './embedding-source.service';
import { SearchIndexEligibilityService } from './search-index-eligibility.service';

/**
 * Per-entity ceiling for one backfill pass.
 *
 * A pass enqueues one embedding job — and therefore one paid provider call — per
 * record, so an unbounded sweep over a large commerce's order history would be an
 * expensive surprise. The newest records are the ones people ask about, and the pass
 * is idempotent, so running it again after a raise costs nothing but the delta.
 */
const PER_ENTITY_LIMIT = 500;

export interface BackfillReport {
  store_id: number;
  enqueued: Record<string, number>;
  total: number;
  note: string;
}

/**
 * Populates the semantic index for records that predate the listeners.
 *
 * Without this, `semantic_search` answers honestly but uselessly on any commerce
 * that existed before the entity was indexed: the listeners only fire on new writes,
 * so a store with three years of history would have an empty index and Vexi would
 * report "no encontré" about its best customer.
 *
 * Safe to run repeatedly. `storeEmbedding` upserts on
 * `(store_id, entity_type, entity_id)`, so a second pass refreshes rather than
 * duplicates — which also makes it the right tool after editing how an entity's
 * searchable text is composed.
 */
@Injectable()
export class EmbeddingBackfillService {
  private readonly logger = new Logger(EmbeddingBackfillService.name);

  constructor(
    @InjectQueue('ai-embedding') private readonly queue: Queue,
    private readonly source: EmbeddingSourceService,
    private readonly eligibility: SearchIndexEligibilityService,
  ) {}

  /** Queues the newest records of the current store. */
  async backfillCurrentStore(): Promise<BackfillReport> {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    const organizationId = context?.organization_id;

    if (!storeId || !organizationId) {
      return {
        store_id: 0,
        enqueued: {},
        total: 0,
        note: 'Sin tienda en contexto: no hay nada que indexar.',
      };
    }

    if (await this.eligibility.refusalOf(storeId)) {
      return {
        store_id: storeId,
        enqueued: {},
        total: 0,
        note: 'El plan de la tienda no incluye la búsqueda inteligente: no hay nada que indexar.',
      };
    }

    const store = { store_id: storeId, organization_id: organizationId };
    const enqueued: Record<string, number> = {};
    for (const type of EMBEDDABLE_ENTITY_TYPES)
      enqueued[type] = await this.enqueueNewest(store, type);

    const total = Object.values(enqueued).reduce((sum, n) => sum + n, 0);

    this.logger.log(
      `Embedding backfill for store ${storeId}: ${total} records enqueued (${JSON.stringify(enqueued)})`,
    );

    return {
      store_id: storeId,
      enqueued,
      total,
      note: `Se encolaron ${total} registros. La indexación corre en segundo plano; la búsqueda por significado los irá encontrando a medida que termine. Máximo ${PER_ENTITY_LIMIT} registros por tipo en cada pasada.`,
    };
  }

  private async enqueueNewest(
    store: EmbeddingSourceStore,
    type: EmbeddableEntityType,
  ): Promise<number> {
    const records = await this.source.page(store, type, {
      take: PER_ENTITY_LIMIT,
    });
    const jobs = records
      .filter((record) => record.content.trim())
      .map((record) =>
        embedJob(
          {
            store_id: store.store_id,
            entity_type: type,
            entity_id: record.id,
          },
          'http:vexi/reindexar-busqueda',
        ),
      );
    if (jobs.length === 0) return 0;
    try {
      await this.queue.addBulk(jobs);
      return jobs.length;
    } catch (error) {
      this.logger.warn(
        `Backfill could not enqueue ${type} — ${(error as Error)?.message}`,
      );
      return 0;
    }
  }
}
