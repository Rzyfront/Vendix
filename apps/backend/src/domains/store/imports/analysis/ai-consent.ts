import type {
  ImportAiConsent,
  ImportAiEstimate,
} from '../contracts/imports-contract';

/**
 * `import_runs.ai_consent` while the run waits in `needs_input/ai_consent`:
 * only the stable estimate of the mandatory L work (§7.2 E2e, §8.3
 * «Estimado guardado»). It is NOT an acceptance: `accepted_by` and
 * `accepted_at` are written only by `POST …/ai-read` (u4-04).
 */
export interface ImportAiPendingConsent {
  estimate: ImportAiEstimate;
}

/**
 * The ONE rule of «aceptación registrada» (SP8, §7.2): `ai_consent` holds who
 * accepted and when. A NULL column or a pending estimate alone is never an
 * acceptance, so the AI lane is neither enqueued nor allowed to read.
 * Shared by `ImportAiLaneDispatcher` and `ImportAnalyzeAiProcessor`.
 */
export function hasRegisteredAiConsent(
  value: unknown,
): value is ImportAiConsent {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const consent = value as Partial<ImportAiConsent>;
  return (
    typeof consent.accepted_by === 'number' &&
    Number.isInteger(consent.accepted_by) &&
    consent.accepted_by > 0 &&
    typeof consent.accepted_at === 'string' &&
    consent.accepted_at.length > 0
  );
}
