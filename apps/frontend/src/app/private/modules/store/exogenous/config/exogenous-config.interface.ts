import { ExogenousMinorAmountBasis } from '../preview/exogenous-preview.interface';

/** FF3 (QUI-1110): contrato del configurador de la exógena por año. */
export type ExogenousMovement =
  | 'DEBIT'
  | 'CREDIT'
  | 'BALANCE_AT_CUTOFF'
  | 'NET_DEBIT_CREDIT'
  | 'NET_CREDIT_DEBIT';
export type ExogenousMatchType = 'EXACT' | 'PREFIX';
export type ExogenousDataSource = 'ACCOUNTING' | 'PAYROLL';

export const EXOGENOUS_MOVEMENTS: ExogenousMovement[] = [
  'DEBIT',
  'CREDIT',
  'BALANCE_AT_CUTOFF',
  'NET_DEBIT_CREDIT',
  'NET_CREDIT_DEBIT',
];

/** Regla tal como la recibe y la devuelve la API. */
export interface ExogenousRule {
  column_code: string;
  source: ExogenousDataSource;
  account_pattern: string | null;
  match_type: ExogenousMatchType;
  exclude: boolean;
  movement: ExogenousMovement | null;
  source_field: string | null;
}

export interface ExogenousStoredRule extends ExogenousRule {
  concept_code: string;
  sort_order: number;
}

export interface ExogenousTemplateConcept {
  concept_code: string;
  name: string;
  default_source: ExogenousDataSource;
  alternative_source: ExogenousDataSource | null;
  sort_order: number;
}

export interface ExogenousTemplateColumn {
  code: string;
  name: string;
}

export interface ExogenousConfigDetail {
  fiscal_year: number;
  format_code: string;
  version: number;
  minor_amount_basis?: ExogenousMinorAmountBasis;
  template: {
    version: number;
    format_version: string;
    name: string;
    dian_resolution: string;
    columns: ExogenousTemplateColumn[];
    concepts: ExogenousTemplateConcept[];
  };
  rules: ExogenousStoredRule[];
}

export type ExogenousConfigAction =
  | 'CREATE_FROM_TEMPLATE'
  | 'COPY_FROM_YEAR'
  | 'UPDATE_CONCEPT'
  | 'RESTORE_CONCEPT'
  | 'RESTORE_FORMAT'
  | 'UPDATE_MINOR_AMOUNT_BASIS';

export interface ExogenousHistoryEntry {
  config_version: number;
  action: ExogenousConfigAction;
  concept_code: string | null;
  before: { rules?: unknown[]; minor_amount_basis?: string | null } | null;
  after: {
    rules?: unknown[];
    minor_amount_basis?: string | null;
    source_year?: number;
    skipped_rules?: unknown[];
  } | null;
  user_name: string | null;
  created_at: string;
}

export interface ExogenousCopyResult {
  source_year: number;
  target_year: number;
  copied: Array<{ format_code: string; created: boolean; version: number }>;
  skipped_formats: Array<{ format_code: string; reason: string }>;
  skipped_rules: Array<{ format_code: string; concept_code: string; column_code: string; reason: string }>;
}
