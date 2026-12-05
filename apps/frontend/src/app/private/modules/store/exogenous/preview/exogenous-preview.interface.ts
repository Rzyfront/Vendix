/** FF2 (RF3.1): contrato de la vista previa (sin ids internos, DT-68). */
export interface ExogenousPreviewThirdParty {
  document_type: string | null;
  nit: string;
  dv: string | null;
  name: string;
  is_generic: boolean;
}

export interface ExogenousPreviewRow {
  concept_code: string;
  concept_name: string;
  third_party: ExogenousPreviewThirdParty;
  cells: Record<string, number>;
  total: number;
}

export interface ExogenousIssue {
  code: string;
  severity: 'blocking' | 'warning';
  message: string;
  fix: { kind: 'concept' | 'account' | 'third_party' | 'payroll'; ref: string; label: string };
}

export interface ExogenousPreview {
  fiscal_year: number;
  format: {
    code: string;
    name: string;
    format_version: string;
    dian_resolution: string;
    config_version: number;
  };
  notice: string | null;
  columns: Array<{ code: string; name: string }>;
  rows: ExogenousPreviewRow[];
  totals: Record<string, number>;
  grand_total: number;
  validations: { blocking: ExogenousIssue[]; warnings: ExogenousIssue[] };
  /** La revisión no tiene bloqueantes (no dice nada del archivo oficial). */
  review_clean: boolean;
  /** Se puede generar el archivo oficial (nunca en un año no garantizado). */
  can_generate: boolean;
  generate_blocked_reason: string | null;
}

export interface ExogenousCellLine {
  origin: string;
  third_party_nit: string;
  third_party_name: string;
  date: string;
  document: string | null;
  document_type: string | null;
  entry_number: string | null;
  account_code: string | null;
  account_name: string | null;
  description: string | null;
  debit: number;
  credit: number;
  amount: number;
}

export interface ExogenousCellDetail {
  concept_code: string;
  concept_name: string;
  column_code: string;
  column_name: string;
  third_party: ExogenousPreviewThirdParty;
  amount: number;
  lines: ExogenousCellLine[];
}

/**
 * EXO-T0: cómo se mide el tope de cuantías menores. `total_tercero` (por
 * defecto) suma todo lo del tercero en el formato; `por_columna` compara cada
 * valor por separado.
 */
export type ExogenousMinorAmountBasis = 'total_tercero' | 'por_columna';
export const DEFAULT_MINOR_AMOUNT_BASIS: ExogenousMinorAmountBasis = 'total_tercero';

/** Formato configurado del año (lista de la configuración, FF1). */
export interface ExogenousConfigSummary {
  format_code: string;
  version: number;
  minor_amount_basis?: ExogenousMinorAmountBasis;
  template?: { name: string; format_version: string; dian_resolution: string };
}

export type ExogenousPreviewScope = 'store' | 'organization';
