import { Injectable, Logger } from '@nestjs/common';
import { AI_CONFIG_KEY_INCLUDE } from '../../../../../ai-engine/ai-config-security';
import { DecisionsChoiceClient } from '../../../../../ai-engine/decisions/decisions-choice.client';
import { AiExtractionService } from '../../../../../common/ai-ingest/extraction/ai-extraction.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { AiPoolService } from '../../../subscriptions/services/ai-pool.service';
import {
  AiCallTrace,
  AiVerdict,
  ClassificationInput,
  ClassificationResult,
  PAYMENT_AI_APP_KEYS,
  PaymentAiOutcome,
  PaymentClassifierPort,
} from '../../payment-validation.types';
import {
  PAYMENT_CLASSIFICATION_SCHEMA,
  classifyAiError,
  isAiVerdict,
  normalizeClassification,
  traceFromResponse,
  PROMPT_INJECTION_GUARD,
  SOURCE_BANK_GUIDANCE,
} from './payment-ai.schemas';
import { loadAppModels } from './receipt-vision.adapter';

const DEFAULT_INSTRUCTIONS =
  "Compare the payment registered by the store, the data read from the customer's receipt, the candidate bank notice (if any) and the receipt reuse history. Decide whether the receipt data truthfully corresponds to THIS payment. A receipt alone never proves a payment; only judge consistency.";

export const PAYMENT_DECISIONS_CRITERIA: Record<AiVerdict, string> = {
  CONSISTENT:
    'The receipt matches the registered payment (and the notice, if present) in amount, date and destination account. Coincide valor, fecha y cuenta.',
  INCONSISTENT:
    'A key field differs (amount, date far apart, other account) without signs of tampering. Un dato clave no coincide.',
  FRAUD_SUSPECTED:
    'Reused receipt, scheduled transfer presented as done, visible edit signals or contradictions suggesting tampering. Sospecha de fraude.',
  INSUFFICIENT_DATA:
    'The receipt is unreadable or lacks the key fields to judge. Datos insuficientes.',
};

/** Short closed answer (choice + confidence) of a decisions call. */
const DECISIONS_ANSWER_TOKENS = 16;

/**
 * H4 r4: tokens to charge when decisions answered but sent no `usage`.
 * Rough estimate (~4 characters per token) of what was sent plus the short
 * answer, so every analysis still charges the store's AI pool.
 */
export function estimateDecisionsTokens(
  state: string,
  instructions: string,
  criteria: Record<string, string>,
): number {
  const chars = state.length + instructions.length + JSON.stringify(criteria).length;
  return Math.ceil(chars / 4) + DECISIONS_ANSWER_TOKENS;
}

const DEFAULT_TIMEOUT_MS = 4000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 10_000;

/**
 * Modelo de decisión (H2): decisions como primario y un LLM de chat con JSON
 * validado como respaldo. Decisions no pasa por `run()`: se cobra a mano con
 * llave estable. Nunca registra el contenido de `data`.
 */
@Injectable()
export class PaymentClassifierAdapter implements PaymentClassifierPort {
  private readonly logger = new Logger(PaymentClassifierAdapter.name);

  constructor(
    private readonly decisions: DecisionsChoiceClient,
    private readonly extraction: AiExtractionService,
    private readonly aiPool: AiPoolService,
    private readonly prisma: GlobalPrismaService,
  ) {}

  async classify(input: {
    store_id: number;
    data: ClassificationInput;
    dedup_id: string;
  }): Promise<PaymentAiOutcome<ClassificationResult>> {
    const { store_id, data, dedup_id } = input;
    const calls: AiCallTrace[] = [];

    const decision = await this.aiPool.check(store_id);
    if (!decision.allowed) {
      return { ok: false, reason: 'no_balance', error_code: 'AI_POOL_001', calls };
    }

    const primary = await this.tryDecisions(store_id, data, dedup_id, calls);
    if (primary) return { ok: true, data: primary, path: 'primary', calls };

    return this.tryChat(store_id, data, dedup_id, calls);
  }

  private async tryDecisions(
    storeId: number,
    data: ClassificationInput,
    dedupId: string,
    calls: AiCallTrace[],
  ): Promise<ClassificationResult | null> {
    const appKey = PAYMENT_AI_APP_KEYS.classifier;
    // H5 r2: sin config de decisions se va al respaldo, pero queda trazado: la
    // auditoría muestra por qué el camino primario nunca respondió.
    const notConfigured = (): null => {
      calls.push({
        app_key: appKey,
        model: null,
        engine_path: 'primary',
        ok: false,
        tokens: 0,
        cost_usd: null,
        error_code: 'decisions_not_configured',
      });
      return null;
    };
    let app;
    try {
      app = await this.prisma.ai_engine_applications.findUnique({
        where: { key: appKey },
        include: { config: { include: AI_CONFIG_KEY_INCLUDE } },
      });
    } catch {
      return notConfigured();
    }
    if (!app || !app.is_active || !app.config) return notConfigured();
    const target = this.decisions.resolveTarget(app.config);
    if (!target) return notConfigured();

    const retry = app.retry_config as { timeout_ms?: unknown } | null;
    const rawTimeout = typeof retry?.timeout_ms === 'number' ? retry.timeout_ms : DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, rawTimeout));

    const criteria: Record<string, string> = { ...PAYMENT_DECISIONS_CRITERIA };
    const state = JSON.stringify(data);
    const instructions = `${app.system_prompt?.trim() || DEFAULT_INSTRUCTIONS}\n\n${SOURCE_BANK_GUIDANCE}\n\n${PROMPT_INJECTION_GUARD}`;
    const result = await this.decisions.askChoice({ target, state, instructions, criteria, timeoutMs });
    // H4 r4: an answer without `usage` still charges an estimated minimum.
    const tokens = result.ok && !(result.tokens > 0) ? estimateDecisionsTokens(state, instructions, criteria) : result.tokens;

    calls.push({
      app_key: appKey,
      model: target.model,
      engine_path: 'primary',
      ok: result.ok,
      tokens,
      cost_usd: result.cost > 0 ? result.cost : null,
      error_code: result.ok ? null : result.reason,
    });
    if (!result.ok || !isAiVerdict(result.choice)) return null;
    // QUI-1477: only an answer that is used takes one classification.
    await this.charge(storeId, `${dedupId}:decisions`);
    return { verdict: result.choice, confidence: result.confidence, reason: null };
  }

  private async tryChat(
    storeId: number,
    data: ClassificationInput,
    dedupId: string,
    calls: AiCallTrace[],
  ): Promise<PaymentAiOutcome<ClassificationResult>> {
    const appKey = PAYMENT_AI_APP_KEYS.classifier_chat;
    const models = await loadAppModels(this.prisma, appKey);
    try {
      const raw = await this.extraction.extract<Record<string, unknown>>({
        appKey,
        schema: PAYMENT_CLASSIFICATION_SCHEMA,
        messages: [{ role: 'user', content: `${SOURCE_BANK_GUIDANCE}\n\n${PROMPT_INJECTION_GUARD}\n\n<data>\n${JSON.stringify(data)}\n</data>` }],
        poolDedupId: `${dedupId}:chat`,
        onResponse: (response) => calls.push(traceFromResponse(appKey, response, models)),
      });
      const result = normalizeClassification(raw);
      if (!result) return { ok: false, reason: 'failed', error_code: 'invalid_response', calls };
      return { ok: true, data: result, path: 'fallback', calls };
    } catch (error) {
      const info = classifyAiError(error);
      this.logger.warn(`payment classification failed store=${storeId} dedup=${dedupId} code=${info.code}`);
      if (info.no_balance) return { ok: false, reason: 'no_balance', error_code: info.code, calls };
      return { ok: false, reason: 'failed', error_code: info.code, calls };
    }
  }

  private async charge(storeId: number, dedupId: string): Promise<void> {
    try {
      await this.aiPool.consumeUse(storeId, 'classification', 1, dedupId);
    } catch {
      this.logger.warn(`payment decisions pool charge failed store=${storeId} dedup=${dedupId}`);
    }
  }
}
