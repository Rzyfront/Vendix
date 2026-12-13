import { IMPORT_FORMATS_ALL_PLANS } from '../contracts/import-decisions';
import {
  IMPORT_FORMAT_CLASSES,
  ImportFormatClass,
} from '../contracts/imports-contract';

/**
 * D3 · ONE capability level for every plan (plan §8.1): every format class,
 * the classifier (K) and the LLM reader (L). There is no plan gate on
 * formats, destinations or AI levels: what limits a store is the permission
 * of the role (security) and its AI pool (cost, D1). The format list comes
 * from `import-decisions.ts`.
 */
export const IMPORT_PLAN_CAPABILITIES = {
  formats: IMPORT_FORMATS_ALL_PLANS,
  aiClassification: true,
  llmExtraction: true,
} as const;

/** What the store's subscription says about AI, as read from its pool. */
export interface ImportPlanAiState {
  /**
   * The monthly AI window of the plan has `tokens_cap > 0`. `true` when the
   * pool cannot be read (fail-open, plan §8.3).
   */
  planEnabled: boolean;
}

export interface ImportPlanCapabilities {
  /**
   * `false` only when the monthly AI cap of the plan is 0 (§8.3): photos and
   * scans will be typed by hand (D20). Informative; it never blocks a format.
   */
  ai_plan_enabled: boolean;
  /** Format class → may this store import it (always `true`, D3). */
  formats: Record<ImportFormatClass, boolean>;
  /** K level: the external classifier may be asked (charged to the pool). */
  ai_classification: boolean;
  /** L level: PDF, images and free text through an LLM (charged to the pool). */
  llm_extraction: boolean;
}

export function resolveImportPlanCapabilities(
  ai: ImportPlanAiState,
): ImportPlanCapabilities {
  const allowed = new Set<string>(IMPORT_PLAN_CAPABILITIES.formats);
  const formats = Object.fromEntries(
    IMPORT_FORMAT_CLASSES.map((format) => [format, allowed.has(format)]),
  ) as Record<ImportFormatClass, boolean>;
  return {
    ai_plan_enabled: ai.planEnabled,
    formats,
    ai_classification: IMPORT_PLAN_CAPABILITIES.aiClassification,
    llm_extraction: IMPORT_PLAN_CAPABILITIES.llmExtraction,
  };
}
