import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, Optional, forwardRef } from '@nestjs/common';
import { DelayedError, Job } from 'bullmq';
import { EmbeddingService } from '../../embeddings/embedding.service';
import {
  EmbeddingSourceService,
  isEmbeddableEntityType,
} from '../../embeddings/embedding-source.service';
import { SearchIndexEligibilityService } from '../../embeddings/search-index-eligibility.service';
import {
  RECONCILE_JOB,
  SearchIndexReconcilerService,
  type ReconcileJob,
} from '../../embeddings/search-index-reconciler.service';
import {
  failureCauseOf,
  isPlanRefusal,
  isProviderRefusal,
  isTransientFailure,
} from '../../providers/provider-failure';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ToolCatalogIndexerService } from '../../tools/tool-catalog-indexer.service';
import { EmbeddingQueueHoldService } from '../embedding-queue-hold.service';
import {
  AIEmbeddingJob,
  AIKnowledgeIndexJob,
} from '../interfaces/ai-queue.interface';

/** Pause of the job itself; the queue decides when it really runs again. */
const REFUSED_WAIT_MS = 60_000;
const TROUBLE_WAIT_MS = 30 * 60_000;
/**
 * Up to when a job waits for the provider. Later it ends as failed and the
 * daily comparison takes over: nothing is lost and nothing repeats for ever.
 */
export const MAX_REFUSED_AGE_MS = 7 * 24 * 60 * 60_000;
export const MAX_TROUBLE_AGE_MS = 24 * 60 * 60_000;

export type EmbedOutcome =
  | { status: 'indexed' }
  | { status: 'removed' }
  | { status: 'not_included'; reason: string };

@Processor('ai-embedding')
export class AIEmbeddingProcessor extends WorkerHost {
  private readonly logger = new Logger(AIEmbeddingProcessor.name);

  constructor(
    private readonly embeddingService: EmbeddingService,
    private readonly source: EmbeddingSourceService,
    private readonly eligibility: SearchIndexEligibilityService,
    private readonly hold: EmbeddingQueueHoldService,
    private readonly reconciler: SearchIndexReconcilerService,
    @Optional()
    @Inject(forwardRef(() => ToolCatalogIndexerService))
    private readonly knowledgeIndexer?: ToolCatalogIndexerService,
  ) {
    super();
  }

  async process(
    job: Job<
      | AIEmbeddingJob
      | AIKnowledgeIndexJob
      | ReconcileJob
      | { store_id: number; entity_type: string; entity_id: number }
    >,
    token?: string,
  ): Promise<unknown> {
    switch (job.name) {
      case 'index-knowledge':
        if (!this.knowledgeIndexer)
          throw new Error('KNOWLEDGE_INDEXER_UNAVAILABLE');
        await this.knowledgeIndexer.indexBatch(job.data as AIKnowledgeIndexJob);
        return;
      case RECONCILE_JOB:
        return this.reconciler.run(job.data as ReconcileJob);
      case 'delete-embedding': {
        const data = job.data as AIEmbeddingJob;
        await this.embeddingService.deleteEmbedding(
          data.store_id,
          data.entity_type,
          data.entity_id,
        );
        return;
      }
      case 'embed':
        return this.embed(job as Job<AIEmbeddingJob>, token);
      default:
        throw new Error('UNKNOWN_EMBEDDING_JOB');
    }
  }

  private async embed(
    job: Job<AIEmbeddingJob>,
    token?: string,
  ): Promise<EmbedOutcome> {
    const { store_id, entity_type, entity_id } = job.data;
    if (!isEmbeddableEntityType(entity_type))
      throw new Error('INVALID_BUSINESS_ENTITY');
    // A plan without the smart search is a normal ending, not a failure.
    const refusal = await this.eligibility.refusalOf(store_id);
    if (refusal) return { status: 'not_included', reason: refusal };

    // Read now, not when it was queued: it may have waited for hours.
    const store = await this.source.storeOf(store_id);
    const content = store
      ? await this.source.contentOf(store, entity_type, entity_id)
      : null;
    if (!store || !content) {
      await this.embeddingService.deleteEmbedding(
        store_id,
        entity_type,
        entity_id,
      );
      return { status: 'removed' };
    }

    try {
      // Re-establish the tenant context: AIEngineService reads store_id and
      // request_id from AsyncLocalStorage.
      await RequestContextService.run(
        {
          is_super_admin: false,
          is_owner: false,
          store_id: store.store_id,
          organization_id: store.organization_id,
          request_id: `embedding:${entity_type}:${entity_id}:${job.id}`,
        },
        () =>
          this.embeddingService.storeEmbedding({
            store_id: store.store_id,
            organization_id: store.organization_id,
            entity_type,
            entity_id,
            content,
          }),
      );
      return { status: 'indexed' };
    } catch (error) {
      const code = failureCauseOf(error)?.code;
      if (isPlanRefusal(code)) return { status: 'not_included', reason: code! };
      await this.waitForProvider(job, code, token);
      throw error;
    }
  }

  /**
   * Puts the job to wait, without spending one of its tries, when the problem
   * is the provider's. Returns only if the job has to follow its normal course.
   */
  private async waitForProvider(
    job: Job,
    code: string | undefined,
    token?: string,
  ): Promise<void> {
    if (!token) return;
    const age = Date.now() - job.timestamp;
    let wait: number | null = null;
    if (isProviderRefusal(code) && age < MAX_REFUSED_AGE_MS) {
      // Every other job would be refused too: the whole queue waits.
      await this.hold.hold(code!);
      wait = REFUSED_WAIT_MS;
    } else if (isTransientFailure(code) && age < MAX_TROUBLE_AGE_MS) {
      const lastTry = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);
      if (lastTry) wait = TROUBLE_WAIT_MS;
    }
    if (wait === null) return;
    this.logger.warn(`Job ${job.id} waits for the AI provider (${code})`);
    await job.moveToDelayed(Date.now() + wait, token);
    throw new DelayedError();
  }
}
