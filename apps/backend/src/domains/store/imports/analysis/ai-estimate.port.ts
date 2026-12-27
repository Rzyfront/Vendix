import { Injectable } from '@nestjs/common';
import type { ImportAiEstimate } from '../contracts/imports-contract';

/**
 * Mandatory L work of one source, found by the fast lane in E0–E2 (§7.2
 * «Regla de consentimiento»): `image` pages of a PDF, a photo (one page) or
 * free text without delimiters (one block). Pages with native text (`text`,
 * `text+image`) are NEVER here: they are read for free in E2.
 */
export interface ImportAiWork {
  source_id: number;
  kind: 'pdf_image_pages' | 'photo' | 'free_text';
  /** 1-based pages (a photo or a free-text block is page 1). */
  pages: number[];
}

export interface ImportAiEstimateRequest {
  run_id: number;
  public_id: string;
  store_id: number;
  work: ImportAiWork[];
}

/**
 * Port of the AI cost estimate (§7.2 E2e, §8.3). The fast lane asks it ONCE,
 * when the run enters `needs_input/ai_consent`, and stores the answer as the
 * pending `ai_consent = { estimate }` (§8.3 «Estimado guardado»), which is
 * not an acceptance: `accepted_by`/`accepted_at` come only from
 * `POST …/ai-read` (u4-04; `hasRegisteredAiConsent`). `import_runs.ai_estimate`
 * belongs to the classifier's K estimate (§4.6) and is never written here.
 *
 * u4-04 binds `ImportAiCostEstimator` to this token. Until then the module
 * binds {@link NoImportAiEstimate}: «sin estimado» (`null`), never a made-up
 * number. Contract: an estimator reads, it never calls the AI nor
 * `AiPoolService.consume`.
 */
export abstract class AiEstimatePort {
  abstract estimate(
    request: ImportAiEstimateRequest,
  ): Promise<ImportAiEstimate | null>;
}

/** Placeholder until u4-04: always «sin estimado». */
@Injectable()
export class NoImportAiEstimate extends AiEstimatePort {
  async estimate(): Promise<ImportAiEstimate | null> {
    return null;
  }
}
