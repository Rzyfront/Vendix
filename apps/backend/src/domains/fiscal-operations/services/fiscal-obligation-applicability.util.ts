import type { IncomeRegime } from './fiscal-tax-calendar.service';

export type FiscalPersonType = 'NATURAL' | 'JURIDICA';

/** What decides whether an obligation type applies to a taxpayer. */
export interface ObligationApplicabilityProfile {
  income_regime: IncomeRegime;
  person_type: FiscalPersonType | null;
  large_taxpayer: boolean;
}

/**
 * Types the SIMPLE never files on its own: ICA is paid inside the SIMPLE
 * (art. 907 ET), it practices no ReteIVA/ReteICA (art. 911 ET) and it does
 * not file the ordinary income-tax return.
 */
const SIMPLE_EXCLUDED_TYPES: ReadonlySet<string> = new Set([
  'ica_return',
  'reteiva_return',
  'reteica_return',
  'income_tax_return',
  'income_tax_precierre',
]);

/** Types that only exist inside the SIMPLE. */
const SIMPLE_ONLY_TYPES: ReadonlySet<string> = new Set([
  'simple_advance_payment',
  'simple_annual_return',
]);

/**
 * FQ4 (RQ4.6 · RQ4.8 · DT-59) — the single rule that decides whether an
 * obligation type applies to a taxpayer by regime and person type. Every path
 * that creates obligations (manual generation, daily calendar job, settings
 * listener, AI tools, superadmin) goes through it, so an explicit `types`
 * list can no longer bypass the regime.
 *
 * - SIMPLE: VAT only annual (art. 915 ET); no ICA, ReteIVA, ReteICA nor
 *   ordinary income tax.
 * - Not SIMPLE: none of the SIMPLE obligations.
 * - Income-tax return: ordinary legal entities (JURIDICA) or large taxpayers
 *   (O-13). Natural persons have their own calendar, not loaded yet.
 */
export function obligationAppliesToProfile(
  type: string,
  periodicity: string | null | undefined,
  profile: ObligationApplicabilityProfile,
): boolean {
  if (profile.income_regime === 'SIMPLE') {
    if (SIMPLE_EXCLUDED_TYPES.has(type)) return false;
    if (type === 'vat_return') return periodicity === 'annual';
    return true;
  }
  if (SIMPLE_ONLY_TYPES.has(type)) return false;
  if (type === 'income_tax_return') {
    return (
      profile.income_regime === 'ORDINARY' &&
      (profile.person_type === 'JURIDICA' || profile.large_taxpayer)
    );
  }
  return true;
}

/** Reads `fiscal_data.person_type` in its form vocabulary. */
export function normalizePersonType(value: unknown): FiscalPersonType | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  if (normalized === 'NATURAL' || normalized === '2') return 'NATURAL';
  if (normalized === 'JURIDICA' || normalized === 'JURÍDICA' || normalized === '1') {
    return 'JURIDICA';
  }
  return null;
}
