import { isHabilitacionResolution } from '@common/interfaces/fiscal-status.interface';

/**
 * QUI-1082 — derived state of a tenant's electronic-invoicing onboarding.
 *
 * Never stored: it is recomputed on every read from the DIAN configurations
 * and invoice resolutions, with the same criteria the activation wizard and
 * the production readiness use (certificate in force, DIAN enablement,
 * production resolution that is not the SETP test-set one). The stages match
 * the onboarding history of QUI-1081 (`configuration_started` →
 * `certificate_uploaded` → `test_set_passed` → `production_enabled` →
 * `production_resolution_loaded`).
 */
export const FISCAL_ONBOARDING_STATES = [
  'started',
  'certificate_loaded',
  'testing',
  'test_set_passed',
  'enabled',
  'operating',
  'attention',
] as const;

export type FiscalOnboardingState = (typeof FISCAL_ONBOARDING_STATES)[number];

export type FiscalOnboardingEnvironment = 'test' | 'production';

/** Only the fields of `dian_configurations` the derivation needs. */
export interface OnboardingConfigSnapshot {
  configuration_type: string;
  environment: string;
  enablement_status: string;
  has_certificate: boolean;
  certificate_expiry: Date | null;
  created_at: Date | null;
}

/** Only the fields of `invoice_resolutions` the derivation needs. */
export interface OnboardingResolutionSnapshot {
  prefix: string | null;
  document_type: string;
  is_active: boolean;
  valid_to: Date;
}

export interface DerivedOnboarding {
  state: FiscalOnboardingState;
  environment: FiscalOnboardingEnvironment;
  /** Earliest DIAN configuration of the tenant: when the onboarding began. */
  started_at: Date | null;
  certificate_expiry: Date | null;
  has_production_resolution: boolean;
  /** Short business reason when `state = 'attention'`. */
  attention_reason: string | null;
}

/** Progress rank of each enablement status (higher = further along). */
const ENABLEMENT_RANK: Record<string, number> = {
  not_started: 0,
  testing: 1,
  test_set_passed: 2,
  enabled: 3,
};

function time(value: Date | null | undefined): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The configuration that represents the tenant's progress: the one furthest
 * along in the DIAN enablement (ties go to the one with a certificate).
 */
function leadingConfig(
  configs: OnboardingConfigSnapshot[],
): OnboardingConfigSnapshot {
  return [...configs].sort((a, b) => {
    const rank =
      (ENABLEMENT_RANK[b.enablement_status] ?? -1) -
      (ENABLEMENT_RANK[a.enablement_status] ?? -1);
    if (rank !== 0) return rank;
    return Number(b.has_certificate) - Number(a.has_certificate);
  })[0];
}

/**
 * Derives the onboarding state of ONE tenant (a store, or the organization
 * when `fiscal_scope = ORGANIZATION`). Only `invoicing` configurations drive
 * the stage; the rest only count for `started_at`.
 *
 * Returns `null` when the tenant has no DIAN configuration at all: it has not
 * started the fiscal onboarding and stays out of the list.
 */
export function deriveFiscalOnboarding(
  configs: OnboardingConfigSnapshot[],
  resolutions: OnboardingResolutionSnapshot[],
  now: Date = new Date(),
): DerivedOnboarding | null {
  if (!configs.length) return null;

  const starts = configs
    .map((c) => time(c.created_at))
    .filter((t): t is number => t !== null);
  const started_at = starts.length ? new Date(Math.min(...starts)) : null;

  const invoicing = configs.filter(
    (c) => c.configuration_type === 'invoicing',
  );
  const lead = leadingConfig(invoicing.length ? invoicing : configs);
  const nowMs = now.getTime();

  const expiryMs = time(lead.certificate_expiry);
  const certificate_expiry = expiryMs !== null ? new Date(expiryMs) : null;
  const certificateExpired =
    lead.has_certificate && expiryMs !== null && expiryMs <= nowMs;

  const has_production_resolution = resolutions.some(
    (r) =>
      r.is_active &&
      r.document_type === 'sales_invoice' &&
      !isHabilitacionResolution(r.prefix) &&
      (time(r.valid_to) ?? 0) > nowMs,
  );

  const environment: FiscalOnboardingEnvironment =
    lead.environment === 'production' ? 'production' : 'test';

  const base = {
    environment,
    started_at,
    certificate_expiry,
    has_production_resolution,
  };

  if (lead.enablement_status === 'suspended') {
    return {
      ...base,
      state: 'attention',
      attention_reason: 'Habilitación DIAN suspendida',
    };
  }
  if (lead.enablement_status === 'expired') {
    return {
      ...base,
      state: 'attention',
      attention_reason: 'Habilitación DIAN vencida',
    };
  }
  if (certificateExpired) {
    return {
      ...base,
      state: 'attention',
      attention_reason: 'Certificado de firma vencido',
    };
  }

  let state: FiscalOnboardingState;
  switch (lead.enablement_status) {
    case 'enabled':
      state = has_production_resolution ? 'operating' : 'enabled';
      break;
    case 'test_set_passed':
      state = 'test_set_passed';
      break;
    case 'testing':
      state = 'testing';
      break;
    default:
      state = lead.has_certificate ? 'certificate_loaded' : 'started';
  }
  return { ...base, state, attention_reason: null };
}

/** Whole days elapsed since `from` (0 when unknown or in the future). */
export function daysSince(from: Date | null, now: Date = new Date()): number {
  const ms = time(from);
  if (ms === null) return 0;
  return Math.max(0, Math.floor((now.getTime() - ms) / 86_400_000));
}
