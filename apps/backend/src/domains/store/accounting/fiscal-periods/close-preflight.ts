/**
 * Contract of «Cerrar periodo» pre-validation (RQ6.7 · S13 `PreflightResult`):
 * what the person sees before confirming. `blocking` checks stop the close
 * (the server rejects it too); `warning` checks are shown and the person may
 * close anyway.
 */
export type PreflightCheckCode =
  | 'draft_entries'
  | 'unposted_documents'
  | 'unfinished_reconciliations'
  | 'vat_draft_pending';

export interface PreflightCheck {
  code: PreflightCheckCode;
  severity: 'blocking' | 'warning';
  count: number;
  message: string;
}

export interface PreflightResult {
  can_proceed: boolean;
  checks: PreflightCheck[];
}
