import { Injectable, Logger } from '@nestjs/common';
import { AIEngineService } from '../../../../../ai-engine/ai-engine.service';
import { AiExtractionService } from '../../../../../common/ai-ingest/extraction/ai-extraction.service';
import { DocumentPagesService } from '../../../../../common/ai-ingest/documents/document-pages.service';
import { pagesMessageContent } from '../../../../../common/ai-ingest/documents/page-content';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { AiPoolService } from '../../../subscriptions/services/ai-pool.service';
import {
  AiCallTrace,
  PAYMENT_AI_APP_KEYS,
  PAYMENT_AI_LIMITS,
  PaymentAiOutcome,
  ReceiptFile,
  ReceiptReading,
  ReceiptVisionPort,
} from '../../payment-validation.types';
import {
  AppModels,
  PAYMENT_RECEIPT_VISION_SCHEMA,
  classifyAiError,
  normalizeReceiptReading,
  successPath,
  tracesFromResponse,
  PROMPT_INJECTION_GUARD,
} from './payment-ai.schemas';

const SUPPORTED_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
]);

/**
 * QUI-1462: el prompt de la app pide «exactamente» sus campos y el seed no cambia
 * los que ya existen en producción; por eso estos campos se piden aquí.
 */
const EXTRA_FIELDS =
  'ALSO return one more boolean field that your system prompt does not list, "rejected": true only if the receipt says the transfer was rejected, declined, failed, cancelled or not completed (e.g. "Transacción rechazada", "No se pudo realizar la transferencia"); else false. This field is required and is not an extra field.\n' +
  'ALSO return the boolean field "not_receipt": true only if the document is clearly NOT proof of a money transfer or deposit (e.g. a supplier invoice, a product photo, a menu, a selfie); false for any transfer receipt, even if it is blurry, cropped, scheduled or rejected, and false when in doubt. This field is also required.\n';

const INSTRUCTION =
  'Read this customer bank-transfer receipt. Its pages follow, each one as text extracted from the PDF or as an image. Return ONLY the JSON object per the schema in your system prompt.\n' +
  EXTRA_FIELDS +
  PROMPT_INJECTION_GUARD;

/** Carga los modelos primario y de respaldo de una app (para `engine_path`). */
export async function loadAppModels(prisma: GlobalPrismaService, appKey: string): Promise<AppModels> {
  try {
    const app = await prisma.ai_engine_applications.findUnique({
      where: { key: appKey },
      include: { config: true, fallback_config: true },
    });
    return {
      primary: app?.config?.model_id ?? null,
      fallback: app?.fallback_config?.model_id ?? null,
    };
  } catch {
    return { primary: null, fallback: null };
  }
}

/**
 * Lector de comprobantes con visión (H1, H4). Primario → respaldo lo hace
 * `AIEngineService.run`; aquí se audita cuál sirvió y se cobra con llave
 * estable. Nunca registra el contenido del comprobante.
 */
@Injectable()
export class ReceiptVisionAdapter implements ReceiptVisionPort {
  private readonly logger = new Logger(ReceiptVisionAdapter.name);

  constructor(
    private readonly aiEngine: AIEngineService,
    private readonly extraction: AiExtractionService,
    private readonly pages: DocumentPagesService,
    private readonly aiPool: AiPoolService,
    private readonly prisma: GlobalPrismaService,
  ) {}

  async read(input: {
    store_id: number;
    file: ReceiptFile;
    dedup_id: string;
  }): Promise<PaymentAiOutcome<ReceiptReading>> {
    const { store_id, file, dedup_id } = input;
    const calls: AiCallTrace[] = [];
    const failed = (error_code: string): PaymentAiOutcome<ReceiptReading> => ({
      ok: false,
      reason: 'failed',
      error_code,
      calls,
    });

    const decision = await this.aiPool.check(store_id);
    if (!decision.allowed) {
      return { ok: false, reason: 'no_balance', error_code: 'AI_POOL_001', calls };
    }

    try {
      // H4 r3: un primario enlazado que no cargó no corta si el respaldo sí cargó.
      await this.aiEngine.assertVisionModelLinked(PAYMENT_AI_APP_KEYS.receipt_vision, { allowFallback: true });
    } catch {
      return failed('not_configured');
    }

    if (
      !file?.buffer ||
      file.size > PAYMENT_AI_LIMITS.max_receipt_bytes ||
      !SUPPORTED_MIMES.has((file.mimetype ?? '').toLowerCase())
    ) {
      return failed('unsupported_file');
    }

    let content;
    try {
      const prepared = await this.pages.prepareForAi(
        {
          buffer: file.buffer,
          mimetype: file.mimetype,
          size: file.size,
          originalname: file.originalname,
        },
        {
          maxPages: PAYMENT_AI_LIMITS.max_receipt_pages,
          maxBytes: PAYMENT_AI_LIMITS.max_receipt_bytes,
          splitTallImages: false,
        },
      );
      if (!prepared.pages.length) return failed('unreadable');
      content = pagesMessageContent(INSTRUCTION, prepared.pages);
    } catch {
      return failed('unreadable');
    }

    const models = await loadAppModels(this.prisma, PAYMENT_AI_APP_KEYS.receipt_vision);
    try {
      const raw = await this.extraction.extract<Record<string, unknown>>({
        appKey: PAYMENT_AI_APP_KEYS.receipt_vision,
        schema: PAYMENT_RECEIPT_VISION_SCHEMA,
        messages: [{ role: 'user', content }],
        poolDedupId: dedup_id,
        // H3 r4: solo este lector pide el respaldo cuando el primario no cargó.
        allowMissingPrimary: true,
        onResponse: (response) =>
          calls.push(...tracesFromResponse(PAYMENT_AI_APP_KEYS.receipt_vision, response, models)),
      });
      return { ok: true, data: normalizeReceiptReading(raw), path: successPath(calls), calls };
    } catch (error) {
      const info = classifyAiError(error);
      this.logger.warn(`payment receipt read failed store=${store_id} dedup=${dedup_id} code=${info.code}`);
      if (info.no_balance) {
        return { ok: false, reason: 'no_balance', error_code: info.code, calls };
      }
      return failed(info.code);
    }
  }
}
