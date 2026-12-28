import { Injectable, Logger } from '@nestjs/common';
import { RequestContextService } from '../../common/context/request-context.service';
import {
  EMBEDDABLE_ENTITY_TYPES,
  EmbeddingSourceService,
  isEmbeddableEntityType,
} from './embedding-source.service';
import { EmbeddingService, type SimilarityResult } from './embedding.service';
import { SearchIndexEligibilityService } from './search-index-eligibility.service';

export interface SmartSearchAnswer {
  /** `smart`: by meaning. `normal`: by words, over the records themselves. */
  mode: 'smart' | 'normal';
  results: Array<
    Pick<SimilarityResult, 'entity_type' | 'entity_id' | 'content'> &
      Partial<SimilarityResult>
  >;
}

/**
 * QUI-1478: the smart search with its safety net. When it is not available
 * (provider down, plan without it, record not indexed yet) the person gets the
 * normal search instead of an empty answer.
 */
@Injectable()
export class SmartSearchService {
  private readonly logger = new Logger(SmartSearchService.name);

  constructor(
    private readonly embeddings: EmbeddingService,
    private readonly source: EmbeddingSourceService,
    private readonly eligibility: SearchIndexEligibilityService,
  ) {}

  async search(
    storeId: number,
    query: string,
    entityTypes?: string[],
    limit = 5,
  ): Promise<SmartSearchAnswer> {
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (!context?.organization_id || context.store_id !== storeId)
      throw new Error('TENANT_CONTEXT_MISMATCH');

    if (!(await this.eligibility.refusalOf(storeId))) {
      try {
        const results = await this.embeddings.searchByText(
          storeId,
          query,
          entityTypes,
          limit,
        );
        if (results.length > 0) return { mode: 'smart', results };
      } catch (error) {
        this.logger.warn(
          `Smart search not available, using the normal one: ${(error as Error)?.message}`,
        );
      }
    }
    const types = (entityTypes ?? []).filter(isEmbeddableEntityType);
    return {
      mode: 'normal',
      results: await this.source.searchByWords(
        { store_id: storeId, organization_id: context.organization_id },
        query,
        types.length ? types : EMBEDDABLE_ENTITY_TYPES,
        Math.max(1, Math.min(50, Math.floor(limit))),
      ),
    };
  }
}
