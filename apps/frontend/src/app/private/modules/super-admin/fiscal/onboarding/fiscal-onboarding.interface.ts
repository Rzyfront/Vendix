/**
 * QUI-1082 — contract of `GET /superadmin/fiscal-onboarding`.
 *
 * Mirrors `apps/backend/src/domains/superadmin/fiscal-onboarding/`. There is
 * no type generation between both sides: if it changes there, change it here.
 */

export type FiscalOnboardingState =
  | 'started'
  | 'certificate_loaded'
  | 'testing'
  | 'test_set_passed'
  | 'enabled'
  | 'operating'
  | 'attention';

export interface FiscalOnboardingPlan {
  code: string;
  name: string;
}

export interface FiscalOnboardingRow {
  key: string;
  scope: 'STORE' | 'ORGANIZATION';
  organization_id: number;
  organization_name: string;
  store_id: number | null;
  store_name: string | null;
  account_type: string;
  state: FiscalOnboardingState;
  attention_reason: string | null;
  environment: 'test' | 'production';
  started_at: string | null;
  days_since_start: number;
  certificate_expiry: string | null;
  has_production_resolution: boolean;
  plans: FiscalOnboardingPlan[];
  /** `false` = the plan is configured not to emit; `null` = undefined / n.a. */
  plan_includes_emission: boolean | null;
  upgrade_opportunity: boolean;
}

export interface FiscalOnboardingSummary {
  total: number;
  by_state: Record<FiscalOnboardingState, number>;
  upgrade_opportunity: number;
}

export interface FiscalOnboardingQuery {
  page?: number;
  limit?: number;
  search?: string;
  state?: FiscalOnboardingState;
  plan?: string;
  environment?: 'test' | 'production';
  scope?: 'STORE' | 'ORGANIZATION';
  min_days?: number;
  max_days?: number;
  upgrade_opportunity?: boolean;
  include_non_production?: boolean;
}

export interface FiscalOnboardingPage {
  data: FiscalOnboardingRow[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  summary: FiscalOnboardingSummary | null;
  plans: FiscalOnboardingPlan[];
}

export const FISCAL_ONBOARDING_STATE_LABELS: Record<
  FiscalOnboardingState,
  string
> = {
  started: 'Configuración iniciada',
  certificate_loaded: 'Certificado cargado',
  testing: 'En set de pruebas',
  test_set_passed: 'Set de pruebas aprobado',
  enabled: 'Habilitado sin resolución',
  operating: 'Emitiendo',
  attention: 'Requiere atención',
};

export const FISCAL_ONBOARDING_STATE_COLORS: Record<
  FiscalOnboardingState,
  string
> = {
  started: '#64748b',
  certificate_loaded: '#3b82f6',
  testing: '#8b5cf6',
  test_set_passed: '#6366f1',
  enabled: '#f59e0b',
  operating: '#22c55e',
  attention: '#ef4444',
};
