/**
 * F0 shapes still served by the F0 runs endpoint and progress publisher.
 *
 * Backend-only bridge created by u0-03 when the shared contract moved to v2
 * (§3.5): the v2 `ImportRunView` / `ImportSourceView` / `ImportProgressEvent`
 * need columns that only exist after the u1-01 migration (number, counters,
 * ai_consent, needs_input_reason…). Until u2-09 (view + SSE v2) rewrites
 * `runs/import-run.view.ts` and `progress/import-progress.publisher.ts`, they
 * keep returning these F0 shapes. Delete this file in u2-09; nothing else may
 * import it.
 */
import type {
  ImportFormatClass,
  ImportRowCounts,
  ImportRunContext,
  ImportRunStatus,
  ImportStageKey,
  ImportTargetKey,
  StageProgress,
} from './imports-contract';

export type ImportRunOriginF0 = 'ui' | 'vex' | 'api';

export interface ImportSourceViewF0 {
  source_id: string;
  file_name: string;
  size_bytes: number;
  format: ImportFormatClass | null;
  sha256: string | null;
  deleted: boolean;
}

export interface ImportAiUsageF0 {
  classifier_calls: number;
  llm_tokens: number;
  units_charged: number;
}

export interface ImportRunViewF0 {
  public_id: string;
  status: ImportRunStatus;
  revision: number;
  origin: ImportRunOriginF0;
  context: ImportRunContext | null;
  stage_progress: StageProgress[];
  sources: ImportSourceViewF0[];
  tables: unknown[];
  pending_decisions: number;
  ai_usage: ImportAiUsageF0;
  queue_position: number | null;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  undo_until: string | null;
}

export interface ImportProgressEventF0 {
  type: 'import.progress';
  public_id: string;
  status: ImportRunStatus;
  stage: ImportStageKey;
  percent: number;
  counts: ImportRowCounts;
  target?: ImportTargetKey;
  eta_seconds?: number | null;
  slow?: boolean;
}
