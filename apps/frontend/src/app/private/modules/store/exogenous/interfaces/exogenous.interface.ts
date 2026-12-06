export interface ExogenousReport {
  id: number;
  fiscal_year: number;
  format_code: string;
  format_name?: string;
  status: string;
  total_records: number;
  total_amount: number;
  line_count?: number;
  generated_at: string | null;
  submitted_at: string | null;
  created_at: string;
}

export interface ExogenousReportLine {
  id: number;
  third_party_nit: string;
  third_party_name: string;
  concept_code: string;
  payment_amount: number;
  tax_amount: number;
  withholding_amount: number;
}

export interface ExogenousValidationError {
  type: string;
  resource: string;
  resource_id: number;
  detail: string;
}

export interface ExogenousValidationResult {
  fiscal_year: number;
  is_complete: boolean;
  error_count: number;
  errors: ExogenousValidationError[];
}

export interface ExogenousDownloadResult {
  download_url: string;
  file_key: string;
  format_code: string;
  fiscal_year: number;
  draft_notice?: ExogenousDraftNotice;
  /** Present when the report belongs to a blocked legacy format (QUI-1139). */
  legacy_format_notice?: ExogenousDraftNotice;
}

export interface ExogenousStats {
  total_reports: number;
  by_status: Record<string, number>;
  formats_generated: string[];
}

/** RQ5.6: aviso de borrador que acompaña a todo archivo del generador actual. */
export interface ExogenousDraftNotice {
  label: string;
  reason: string;
}

export interface ExogenousSuggestedAction {
  label: string;
  route: string;
}

/** Texto de respaldo; refleja EXOGENOUS_DRAFT_NOTICE del backend. */
export const EXOGENOUS_DRAFT_NOTICE_FALLBACK: ExogenousDraftNotice = {
  label: 'Borrador no apto para presentar a la DIAN',
  reason:
    'El generador actual de Vendix será reemplazado por el nuevo motor de exógena; úsalo solo como borrador y apóyate en el auxiliar por tercero.',
};

/** Formatos con errores conocidos (espejo de BLOCKED_LEGACY_FORMATS del backend). */
export const EXOGENOUS_BLOCKED_FORMATS: readonly string[] = ['1005', '1006', '1008', '1009'];

export const EXOGENOUS_BLOCKED_NOTICE =
  'Este formato tiene errores conocidos; usa el auxiliar por tercero como soporte.';

export function isExogenousFormatBlocked(code: string | number | null | undefined): boolean {
  return EXOGENOUS_BLOCKED_FORMATS.includes(String(code ?? ''));
}
