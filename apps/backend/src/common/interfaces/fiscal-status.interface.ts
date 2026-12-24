export type FiscalArea = 'invoicing' | 'accounting' | 'payroll';
export type FiscalStatusState = 'INACTIVE' | 'WIP' | 'ACTIVE' | 'LOCKED';
export type FiscalStatusSource =
  | 'manual'
  | 'wizard'
  | 'migration_v1'
  | 'detector'
  | 'event';

export type FiscalWizardStepId =
  | 'area_selection'
  | 'legal_data'
  | 'dian_config'
  | 'puc'
  | 'accounting_period'
  | 'default_taxes'
  | 'accounting_mappings'
  | 'initial_inventory'
  | 'payroll_config'
  | 'validation';

export interface FiscalStatusWizardState {
  selected_areas: FiscalArea[];
  step_sequence: FiscalWizardStepId[];
  current_step: FiscalWizardStepId | null;
  completed_steps: FiscalWizardStepId[];
  step_refs: Record<string, unknown>;
  step_data: Record<string, unknown>;
  started_at: string | null;
  updated_at: string | null;
}

export interface FiscalDetectorSignals {
  revenue_over_uvt?: boolean;
  transaction_volume?: boolean;
  b2b_invoices?: boolean;
  legal_person?: boolean;
  active_employees?: boolean;
  /**
   * True once the org/store has captured a fiscal identity (e.g. through the
   * onboarding wizard `fiscal_data` step). Pure detection signal: it never
   * activates the fiscal gate by itself — `state` stays untouched.
   */
  has_fiscal_identity?: boolean;
  score?: number;
  evaluated_at?: string;
}

export interface FiscalAreaStatus {
  state: FiscalStatusState;
  wizard: FiscalStatusWizardState;
  detector_signals: FiscalDetectorSignals;
  locked_reasons: string[];
  activated_at: string | null;
  locked_at: string | null;
  updated_at: string | null;
  /**
   * F5-R3/F5-R8 (Q6 = A): the area was activated by the assistant while some
   * of its steps were still missing. While its blocking pending items last,
   * electronic emission is held (nothing goes to the DIAN). The pending items
   * themselves are never persisted: they are computed live (r6 B6).
   */
  activated_with_pending?: boolean;
}

export type FiscalStatusBlock = Record<FiscalArea, FiscalAreaStatus>;

export interface FiscalStatusReadResult {
  organization_id: number;
  store_id: number | null;
  fiscal_scope: 'STORE' | 'ORGANIZATION';
  fiscal_status: FiscalStatusBlock;
  store_statuses?: Array<{
    store_id: number;
    store_name: string;
    fiscal_status: FiscalStatusBlock;
  }>;
}

export interface FiscalWizardPrefillLegalData {
  organization_id: number;
  legal_name: string | null;
  tax_id: string | null;
  nit: string | null;
  nit_dv: string | null;
  /** Document type (NIT/CC/CE/…), DIAN config if present else `fiscal_data.nit_type`. */
  nit_type: string | null;
  fiscal_address: {
    address_line1: string | null;
    address_line2: string | null;
    city: string | null;
    state: string | null;
    country: string | null;
    postal_code: string | null;
  } | null;
  /** Tax regime, mapped from `store_settings.fiscal_data.tax_regime`. */
  fiscal_regime: string | null;
  /** CIIU economic activity code, from `fiscal_data.ciiu`. */
  ciiu: string | null;
  /** DIAN tax responsibilities (responsabilidades), from `fiscal_data.tax_responsibilities`. */
  tax_responsibilities: string[] | null;
  /** DIAN issuer tax scheme code (TaxLevelCode: O-13/O-15/R-99-PN…), from `fiscal_data.tax_scheme`. */
  tax_scheme: string | null;
  /** Person type NATURAL/JURIDICA, from `fiscal_data.person_type`. */
  person_type: string | null;
}

export interface FiscalWizardPrefillDianConfig {
  id: number;
  name: string;
  nit: string;
  nit_type: string;
  nit_dv: string | null;
  environment: string;
  operation_mode: string;
  enablement_status: string;
  configuration_type: string;
  is_default: boolean;
  has_certificate: boolean;
  certificate_expiry: string | null;
  /**
   * DIAN portal identifiers. NOT secrets — the taxpayer reads them off the
   * DIAN habilitación portal, so the wizard may prefill them verbatim instead
   * of forcing a re-type. The PIN is the only secret in this group and is
   * exposed exclusively as the `has_software_pin` boolean.
   */
  software_id: string | null;
  test_set_id: string | null;
  has_software_pin: boolean;
  /**
   * QUI-679 review fix #5: cert on this row was copied from a sibling
   * `dian_configurations` row at create-time. `inherited_from` carries the
   * source so the wizard step can render "este cert viene de tu habilitación
   * de facturación, expira el …". Mirrors `WizardPrefillDianConfig` on the
   * frontend — adding the field here without there would surface as a TS
   * error in the FE consumer.
   */
  inherited_certificate?: boolean;
  inherited_from?: {
    id: number;
    configuration_type: string;
    certificate_expiry: string | null;
  } | null;
}

/**
 * Active numbering resolution for the fiscal entity. Surfaced in the prefill so
 * the activation wizard can show what is already registered instead of asking
 * for it again — the DIAN test set cannot run without one.
 */
export interface FiscalWizardPrefillResolution {
  id: number;
  document_type: string;
  resolution_number: string;
  resolution_date: string;
  prefix: string;
  range_from: number;
  range_to: number;
  current_number: number;
  valid_from: string;
  valid_to: string;
  /**
   * PRESENCIA de la clave técnica, nunca su valor.
   *
   * La ClTec es el secreto con el que se hashea el CUFE de cada factura: quien
   * la tenga puede reproducir el identificador fiscal de cualquier documento
   * de esta resolución. Este prefill viaja al navegador, así que antes salía en
   * texto plano en la respuesta de un endpoint de configuración — visible en
   * las herramientas de red, en cualquier proxy y en el caché del navegador.
   *
   * El formulario no la necesita para funcionar: al guardar sólo envía
   * `technical_key` cuando el campo trae algo, de modo que dejarlo vacío
   * conserva la que ya está almacenada. Con estos dos campos la UI puede decir
   * «hay una clave guardada, de 40 caracteres» sin revelarla, que es
   * exactamente lo que el usuario necesita saber.
   *
   * Misma convención que el carril de superadmin (`tenant-resolutions`) y el de
   * tienda (`toPublicResolution` en `resolutions.service.ts`).
   */
  technical_key_set: boolean;
  technical_key_length: number;
  /**
   * True when this resolution is the DIAN habilitación test range (prefix
   * SETP). Production invoicing requires a DIFFERENT resolution obtained from
   * Muisca, so the UI must not offer a production switch backed only by this.
   */
  is_habilitacion_range: boolean;
}

export interface FiscalWizardPrefillPuc {
  exists: boolean;
  total_accounts: number;
  postable_accounts: number;
}

export interface FiscalWizardPrefillAccountingPeriod {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  status: string;
}

export interface FiscalWizardPrefillDefaultTaxes {
  total_categories: number;
  total_rates: number;
  /**
   * True when the default-taxes seeder ran and found no sales tax the fiscal
   * entity may charge (e.g. O-49 without INC and without a municipal ICA
   * rate), AND a live re-resolution still confirms it. Optional/additive:
   * absent means `false`. See `isDefaultTaxesStepSatisfied`.
   */
  no_sales_taxes_applicable?: boolean;
  categories: Array<{
    id: number;
    name: string;
    rates: number;
    /**
     * Representative rate of the category: the raw `tax_rates.rate` decimal
     * fraction of its primary (first, ordered by priority) rate — e.g. `0.19`
     * for 19%. `null` when the category has no rates. The frontend maps this
     * fraction to a percentage for display/prefill.
     */
    rate: number | null;
    /**
     * Persisted `tax_type` of the category (iva/inc/ica/withholding/…);
     * `null` when the category has no fiscal type set.
     */
    tax_type: string | null;
  }>;
}

/**
 * Single rule for the «Impuestos de venta» (`default_taxes`) step, shared by
 * the activation guard, the fiscal checklist and the emission-pending list:
 * satisfied with at least one sales-tax category, or when no sales tax
 * applies to the fiscal entity.
 */
export function isDefaultTaxesStepSatisfied(
  default_taxes: FiscalWizardPrefillDefaultTaxes | null | undefined,
): boolean {
  if (!default_taxes) return false;
  return (
    default_taxes.total_categories > 0 ||
    default_taxes.no_sales_taxes_applicable === true
  );
}

export interface FiscalWizardPrefillAccountingMappings {
  /** Rows saved in this scope (store or organization) for the keys that count. */
  total: number;
  mapped_keys: string[];
  /**
   * r5 H1 — keys whose entries would go to «Partidas por Clasificar» with the
   * engine's own decision (rows of the scope, else system defaults).
   */
  suspense_keys: string[];
  /**
   * Single rule of the step: rows saved, or (without rows) every key resolves
   * to a real account of the plan. Used by the fiscal status, the fiscal
   * checklist and the emission-pending notice.
   */
  complete: boolean;
}

export interface FiscalWizardPrefillInitialInventory {
  /**
   * Legacy flag: true when at least one `inventory_transactions` row with
   * `type='initial'` already exists. Kept for backward compatibility with
   * older tenants that already moved past the initial-balance capture.
   * New satisfaction check should rely on `costing_configured` instead —
   * the wizard's initial-inventory step only persists the costing method
   * and never creates initial transactions on its own.
   */
  configured: boolean;
  initial_transactions: number;
  /**
   * Configured inventory costing method, read scope-aware from
   * `settings.inventory.costing_method` (organization_settings when
   * fiscal_scope is ORGANIZATION, store_settings by store_id when STORE).
   * Raw settings value (`weighted_average`/`cpp`/`fifo`); `null` when unset.
   */
  costing_method: string | null;
  /**
   * True when the wizard's initial-inventory step can be considered
   * complete from the wizard's own output: the tenant has picked a
   * costing method in settings. This is the criterion the activation
   * guard uses (see `deriveSatisfiedSteps`) so the wizard and the
   * backend agree on what "configured" means.
   */
  costing_configured: boolean;
}

export interface FiscalWizardPrefillPayrollConfig {
  /**
   * Legacy flag: true when `settings.payroll.enabled === true`. Kept for
   * backward compatibility with any legacy row that already wrote this
   * flag. The activation guard no longer trusts it: the payroll wizard
   * step persists `settings.payroll.minimal` (frequency + parafiscales),
   * not `enabled`. Use `has_minimal` for the activation check.
   */
  enabled: boolean;
  config: Record<string, unknown> | null;
  defaults_year: number | null;
  /**
   * True when the wizard's payroll step has persisted a `payroll.minimal`
   * block with a real `payment_frequency` value. This is the criterion
   * the activation guard uses so a tenant that walked through the wizard
   * and picked "Mensual + todas las parafiscales" is correctly recognized
   * as payroll-ready — regardless of the (unset) `enabled` flag.
   */
  has_minimal: boolean;
}

export interface FiscalWizardPrefill {
  organization_id: number;
  store_id: number | null;
  fiscal_scope: 'STORE' | 'ORGANIZATION';
  legal_data: FiscalWizardPrefillLegalData | null;
  dian_config: FiscalWizardPrefillDianConfig | null;
  resolution: FiscalWizardPrefillResolution | null;
  puc: FiscalWizardPrefillPuc | null;
  accounting_period: FiscalWizardPrefillAccountingPeriod | null;
  default_taxes: FiscalWizardPrefillDefaultTaxes | null;
  accounting_mappings: FiscalWizardPrefillAccountingMappings | null;
  initial_inventory: FiscalWizardPrefillInitialInventory | null;
  payroll_config: FiscalWizardPrefillPayrollConfig | null;
  satisfied_steps: FiscalWizardStepId[];
}

/**
 * Prefix the DIAN assigns to every taxpayer's habilitación test range. The
 * range is shared boilerplate (SETP 990000000-995000000, resolution
 * 18760000001) handed to everyone going through enablement — it is NOT a
 * billable range.
 *
 * Production invoicing requires a separate "Autorización de Numeración de
 * Facturación" requested through Muisca, with its own prefix and technical key.
 * See the DIAN enablement guide:
 * https://micrositios.dian.gov.co/sistema-de-facturacion-electronica/proceso-de-registro-y-habilitacion-como-facturador-electronico/
 */
export const DIAN_HABILITACION_PREFIX = 'SETP';

/**
 * True when the resolution is the DIAN habilitación test range rather than a
 * real production numbering authorization. Callers use this to refuse promoting
 * a configuration to production while the only resolution on file is the test
 * one — invoices issued against SETP have no fiscal validity.
 */
export function isHabilitacionResolution(prefix: string | null): boolean {
  return (prefix ?? '').trim().toUpperCase() === DIAN_HABILITACION_PREFIX;
}

const AREAS: FiscalArea[] = ['invoicing', 'accounting', 'payroll'];

export function createDefaultFiscalStatusBlock(): FiscalStatusBlock {
  return AREAS.reduce((acc, area) => {
    acc[area] = {
      state: 'INACTIVE',
      wizard: {
        selected_areas: [],
        step_sequence: [],
        current_step: null,
        completed_steps: [],
        step_refs: {},
        step_data: {},
        started_at: null,
        updated_at: null,
      },
      detector_signals: {},
      locked_reasons: [],
      activated_at: null,
      locked_at: null,
      updated_at: null,
    };
    return acc;
  }, {} as FiscalStatusBlock);
}

export function normalizeFiscalStatusBlock(value: unknown): FiscalStatusBlock {
  const defaults = createDefaultFiscalStatusBlock();
  const source = value && typeof value === 'object' ? (value as any) : {};

  for (const area of AREAS) {
    const current =
      source[area] && typeof source[area] === 'object' ? source[area] : {};
    defaults[area] = {
      ...defaults[area],
      ...current,
      state: isFiscalStatusState(current.state)
        ? current.state
        : defaults[area].state,
      wizard: {
        ...defaults[area].wizard,
        ...(current.wizard || {}),
        selected_areas: Array.isArray(current.wizard?.selected_areas)
          ? current.wizard.selected_areas.filter(isFiscalArea)
          : defaults[area].wizard.selected_areas,
        step_sequence: Array.isArray(current.wizard?.step_sequence)
          ? current.wizard.step_sequence.filter(isFiscalWizardStep)
          : defaults[area].wizard.step_sequence,
        completed_steps: Array.isArray(current.wizard?.completed_steps)
          ? current.wizard.completed_steps.filter(isFiscalWizardStep)
          : defaults[area].wizard.completed_steps,
        step_refs:
          current.wizard?.step_refs &&
          typeof current.wizard.step_refs === 'object'
            ? current.wizard.step_refs
            : defaults[area].wizard.step_refs,
      },
      detector_signals:
        current.detector_signals && typeof current.detector_signals === 'object'
          ? current.detector_signals
          : {},
      locked_reasons: Array.isArray(current.locked_reasons)
        ? current.locked_reasons.filter(
            (reason: unknown) => typeof reason === 'string',
          )
        : [],
    };
  }

  return defaults;
}

export function isFiscalArea(value: unknown): value is FiscalArea {
  return value === 'invoicing' || value === 'accounting' || value === 'payroll';
}

export function isFiscalStatusState(
  value: unknown,
): value is FiscalStatusState {
  return (
    value === 'INACTIVE' ||
    value === 'WIP' ||
    value === 'ACTIVE' ||
    value === 'LOCKED'
  );
}

export function isFiscalWizardStep(
  value: unknown,
): value is FiscalWizardStepId {
  return (
    value === 'area_selection' ||
    value === 'legal_data' ||
    value === 'dian_config' ||
    value === 'puc' ||
    value === 'accounting_period' ||
    value === 'default_taxes' ||
    value === 'accounting_mappings' ||
    value === 'initial_inventory' ||
    value === 'payroll_config' ||
    value === 'validation'
  );
}
