import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SearchIndexReconcilerService } from '../ai-engine/embeddings/search-index-reconciler.service';

/**
 * Every day, compares what the smart search should have with what it has and
 * completes the difference (QUI-1478). The work runs in the indexing queue.
 */
@Injectable()
export class EmbeddingSyncJob {
  private readonly logger = new Logger(EmbeddingSyncJob.name);

  constructor(private readonly reconciler: SearchIndexReconcilerService) {}

  @Cron('0 2 * * *') // Daily at 2 AM
  async syncEmbeddings(): Promise<void> {
    try {
      await this.reconciler.enqueue(false, 'cron:embedding-sync');
    } catch (error) {
      this.logger.error(
        `Daily search index comparison not queued: ${(error as Error)?.message}`,
      );
    }
  }
}
