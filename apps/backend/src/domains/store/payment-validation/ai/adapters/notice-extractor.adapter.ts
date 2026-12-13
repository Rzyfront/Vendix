import { Injectable, Logger } from '@nestjs/common';
import { AiExtractionService } from '../../../../../common/ai-ingest/extraction/ai-extraction.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { AiPoolService } from '../../../subscriptions/services/ai-pool.service';
import {
  AiCallTrace,
  NoticeExtraction,
  NoticeExtractorPort,
  PAYMENT_AI_APP_KEYS,
  PaymentAiOutcome,
} from '../../payment-validation.types';
import {
  PAYMENT_NOTICE_EXTRACTION_SCHEMA,
  classifyAiError,
  normalizeNoticeExtraction,
  successPath,
  traceFromResponse,
  PROMPT_INJECTION_GUARD,
} from './payment-ai.schemas';
import { loadAppModels } from './receipt-vision.adapter';

/** Tope del texto del aviso enviado a la IA. */
export const NOTICE_TEXT_MAX_CHARS = 8000;

/** Lector de avisos bancarios con formato desconocido (H10, S12). Solo sugiere. */
@Injectable()
export class NoticeExtractorAdapter implements NoticeExtractorPort {
  private readonly logger = new Logger(NoticeExtractorAdapter.name);

  constructor(
    private readonly extraction: AiExtractionService,
    private readonly aiPool: AiPoolService,
    private readonly prisma: GlobalPrismaService,
  ) {}

  async extract(input: {
    store_id: number;
    text: string;
    dedup_id: string;
  }): Promise<PaymentAiOutcome<NoticeExtraction>> {
    const { store_id, dedup_id } = input;
    const calls: AiCallTrace[] = [];
    const text = (input.text ?? '').trim().slice(0, NOTICE_TEXT_MAX_CHARS);
    if (!text) return { ok: false, reason: 'failed', error_code: 'empty_text', calls };

    const decision = await this.aiPool.check(store_id);
    if (!decision.allowed) {
      return { ok: false, reason: 'no_balance', error_code: 'AI_POOL_001', calls };
    }

    const models = await loadAppModels(this.prisma, PAYMENT_AI_APP_KEYS.notice_extractor);
    try {
      const raw = await this.extraction.extract<Record<string, unknown>>({
        appKey: PAYMENT_AI_APP_KEYS.notice_extractor,
        schema: PAYMENT_NOTICE_EXTRACTION_SCHEMA,
        messages: [{ role: 'user', content: `${PROMPT_INJECTION_GUARD}\n\n<bank_email>\n${text}\n</bank_email>` }],
        poolDedupId: dedup_id,
        onResponse: (response) =>
          calls.push(traceFromResponse(PAYMENT_AI_APP_KEYS.notice_extractor, response, models)),
      });
      return { ok: true, data: normalizeNoticeExtraction(raw), path: successPath(calls), calls };
    } catch (error) {
      const info = classifyAiError(error);
      this.logger.warn(`payment notice extraction failed store=${store_id} dedup=${dedup_id} code=${info.code}`);
      if (info.no_balance) return { ok: false, reason: 'no_balance', error_code: info.code, calls };
      return { ok: false, reason: 'failed', error_code: info.code, calls };
    }
  }
}
