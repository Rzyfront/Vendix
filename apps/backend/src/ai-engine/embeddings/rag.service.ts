import { Injectable, Logger } from '@nestjs/common';
import {
  SmartSearchService,
  type SmartSearchAnswer,
} from './smart-search.service';
import { AIEngineService } from '../ai-engine.service';
import { AIMessage, AIResponse } from '../interfaces/ai-provider.interface';
import { RequestContextService } from '@common/context/request-context.service';

export interface RAGQueryParams {
  query: string;
  system_prompt?: string;
  entity_types?: string[];
  max_context_items?: number;
  app_key?: string;
}

@Injectable()
export class RAGService {
  private readonly logger = new Logger(RAGService.name);

  constructor(
    private readonly smartSearch: SmartSearchService,
    private readonly aiEngine: AIEngineService,
  ) {}

  async queryWithContext(params: RAGQueryParams): Promise<AIResponse> {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    const appKey = params.app_key ?? 'chat_assistant';

    // F2: todo consumo con store_id viaja por run() (gate + cuota + log con
    // categoría). chat() directo queda prohibido en rutas de tienda.
    // Search for relevant context
    const results = storeId
      ? (
          await this.smartSearch.search(
            storeId,
            params.query,
            params.entity_types,
            params.max_context_items || 5,
          )
        ).results
      : [];

    // Build augmented prompt
    const messages: AIMessage[] = [];

    const basePrompt =
      params.system_prompt ||
      'You are a helpful business assistant. Use the provided context to answer questions accurately. If the context does not contain relevant information, say so.';

    const augmentedPrompt = this.buildRAGSystemPrompt(basePrompt, results);
    messages.push({ role: 'system', content: augmentedPrompt });
    messages.push({ role: 'user', content: params.query });

    return this.aiEngine.run(appKey, undefined, messages);
  }

  private buildRAGSystemPrompt(
    basePrompt: string,
    contexts: SmartSearchAnswer['results'],
  ): string {
    if (contexts.length === 0) {
      return basePrompt;
    }

    const contextBlock = contexts
      .map(
        (c, i) =>
          `[${i + 1}] (${c.entity_type} #${c.entity_id}${c.similarity === undefined ? '' : `, relevance: ${(c.similarity * 100).toFixed(1)}%`})\n${c.content}`,
      )
      .join('\n\n');

    return `${basePrompt}

## Relevant Context
The following information was retrieved from the business database based on the user's question:

${contextBlock}

Use this context to provide accurate, data-driven answers. Cite the source when possible.`;
  }
}
