import {
  REAL_ADJUSTMENT_PREFIX,
  REAL_PAYROLL_PREFIX,
} from '../providers/dian-payroll/constants/nomina-codes';

/**
 * Prefixes of the real payroll (`NEA` is the public API's), and `NE`, the usual
 * one of other programs.
 */
export const FORBIDDEN_TEST_PREFIXES = [
  REAL_PAYROLL_PREFIX,
  REAL_ADJUSTMENT_PREFIX,
  'NEA',
  'NE',
] as const;

/**
 * Initial values of the form, editable: what counts is what the DIAN portal
 * shows each company. Source: DIAN, «Registro y Selección del Modo de Operación
 * Nómina Electrónica» p. 2, own software: 4 payrolls and 4 adjustment notes
 * accepted. The notes are half replacements and half deletions (DIAN pilot
 * presentation, p. 12).
 */
export const PAYROLL_TEST_SET_DEFAULTS = {
  required_payrolls: 4,
  required_adjustments: 4,
  payroll_prefix: 'NEP',
  adjustment_prefix: 'NAP',
  start_number: 1,
} as const;

export const PAYROLL_TEST_SET_QUEUE = 'dian-payroll-test-set';

export interface PayrollTestSetSettings {
  required_payrolls: number;
  required_adjustments: number;
  payroll_prefix: string;
  adjustment_prefix: string;
  start_number?: number;
}

export type PayrollTestDocumentStatus =
  /** Number reserved, answer of the DIAN not recorded yet. */
  | 'sending'
  /** The DIAN has it and has not decided. */
  | 'pending'
  | 'accepted'
  | 'rejected'
  /** It never reached the DIAN, or there is no proof that it did. */
  | 'send_error';

export type PayrollTestAdjustment = 'replace' | 'delete';

export interface PayrollTestDocumentRecord {
  /** `prefix + consecutive`, as the DIAN knows it. */
  number: string;
  consecutive: number;
  kind: 'payroll' | 'adjustment';
  adjustment?: PayrollTestAdjustment;
  /** Number of the document this note replaces or deletes. */
  predecessor?: string;
  /** Fictional employee: a note keeps the one of its predecessor. */
  employee: number;
  /** Which press of «Enviar» sent it. */
  run: number;
  status: PayrollTestDocumentStatus;
  cune?: string;
  issue_date?: string;
  zip_key?: string;
  sent_at?: string;
  messages: string[];
}

/**
 * State of the payroll test set, kept in `dian_configurations.last_test_result`
 * of the payroll configuration.
 *
 * It deliberately has NO top-level `zip_key` nor `pending`: those belong to the
 * invoice test set, whose re-poll job and buttons would act on this row.
 */
export interface PayrollTestSetState {
  kind: 'payroll';
  test_set_id: string;
  required_payrolls: number;
  required_adjustments: number;
  payroll_prefix: string;
  adjustment_prefix: string;
  /** Last test consecutive used. Only grows, and only tests move it. */
  last_number: number;
  run: number;
  /** Whether to go on by itself once the DIAN answers what is pending. */
  auto_continue: boolean;
  stop_reason: string | null;
  /** What the DIAN said about the whole set, when it said so. */
  set_verdict: 'accepted' | 'rejected' | null;
  /** Who said the DIAN portal already shows the company as «Habilitado». */
  portal_confirmation?: { user_id: number | null; confirmed_at: string };
  documents: PayrollTestDocumentRecord[];
  /** Previous sets of this configuration (another TestSetId). */
  history: unknown[];
  executed_at: string | null;
  checked_at: string | null;
  /** Only on approval: what `resolveTestSetProof` reads as a verdict. */
  success?: true;
  dian_response?: { success: true; status_code: string; status_message: string };
}

export interface PayrollTestSetJob {
  config_id: number;
  /** Present when a person pressed «Enviar»; absent when only checking. */
  settings?: PayrollTestSetSettings;
  context: {
    store_id?: number;
    organization_id?: number;
    user_id?: number;
    is_super_admin?: boolean;
    is_owner?: boolean;
    request_id?: string;
  };
}
