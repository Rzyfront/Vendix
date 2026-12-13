import { IMPORT_FORMATS_ALL_PLANS } from '../contracts/import-decisions';
import {
  IMPORT_FORMAT_CLASSES,
  ImportFormatClass,
} from '../contracts/imports-contract';

/**
 * Q3 = B · THE single capability map of the importer by plan (plan §6.3):
 * sheets, CSV, JSON, text and `.docx` on every plan; PDF, images and AI
 * classification (K level) and LLM extraction (L level) only on plans with
 * AI. The format lists come from `import-decisions.ts`; nothing else decides
 * what a plan may import.
 *
 * Format classes not listed by Q3 (`xml`, `zip`, `bank`) belong to later
 * phases and stay off until their unit adds them to `import-decisions.ts`.
 */

export const IMPORT_PLAN_CAPABILITY_MAP = {
  allPlans: {
    formats: IMPORT_FORMATS_ALL_PLANS,
    aiClassification: false,
    llmExtraction: false,
  },
  aiPlans: {
    // D3 (u0-03): one capability level for formats; the AI flags of this map
    // are reworked by their own unit.
    formats: IMPORT_FORMATS_ALL_PLANS,
    aiClassification: true,
    llmExtraction: true,
  },
} as const;

/** The AI state of a store's plan, as read from the subscription. */
export interface ImportPlanAiState {
  /** The plan includes AI (Q3). */
  included: boolean;
  /** Included, but the period quota is used up (`SUBSCRIPTION_006`). */
  quotaExhausted: boolean;
  /** Subscription code that explains `included: false` (CTA of plan). */
  reason: string | null;
}

export interface ImportPlanCapabilities {
  ai_included: boolean;
  /**
   * LLM work waits («En espera de IA», §6.3) while this is true. The
   * classifier is not charged to the plan (Q1 = B), so it does not care.
   */
  ai_quota_exhausted: boolean;
  /** Why AI is not included (`SUBSCRIPTION_005`…), else `null`. */
  ai_reason: string | null;
  /** Format class → may this store import it. */
  formats: Record<ImportFormatClass, boolean>;
  /** K level: the external classifier may be asked. */
  ai_classification: boolean;
  /** L level: PDF, images and free text through an LLM. */
  llm_extraction: boolean;
}

export function resolveImportPlanCapabilities(
  ai: ImportPlanAiState,
): ImportPlanCapabilities {
  const tier = ai.included
    ? IMPORT_PLAN_CAPABILITY_MAP.aiPlans
    : IMPORT_PLAN_CAPABILITY_MAP.allPlans;
  const allowed = new Set<string>(tier.formats);
  const formats = Object.fromEntries(
    IMPORT_FORMAT_CLASSES.map((format) => [format, allowed.has(format)]),
  ) as Record<ImportFormatClass, boolean>;
  return {
    ai_included: ai.included,
    ai_quota_exhausted: ai.included && ai.quotaExhausted,
    ai_reason: ai.included ? null : ai.reason,
    formats,
    ai_classification: tier.aiClassification,
    llm_extraction: tier.llmExtraction,
  };
}
