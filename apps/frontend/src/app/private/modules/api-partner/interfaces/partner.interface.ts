/** Shapes of the partner app endpoints (organization/api-partner/*, A4). */

export interface PartnerListMeta {
  total: number;
  page: number;
  limit: number;
  totalPages?: number;
}

export interface PartnerPage<T> {
  success: boolean;
  message?: string;
  data: T[];
  meta: PartnerListMeta;
}

export interface PartnerResponse<T> {
  success: boolean;
  message?: string;
  data: T;
}

export type MerchantTaxRegime = 'COMUN' | 'SIMPLIFICADO' | 'GRAN_CONTRIBUYENTE';

/** Row of «Comercios» (GET organization/api-partner/merchants). */
export interface MerchantListItem {
  id: number;
  name: string;
  legal_name: string | null;
  nit: string | null;
  dv: string | null;
  /** Subscription state, or «sin plan». */
  status_label: string;
  plan_name: string | null;
  current_period_end: string | null;
  requires_payment: boolean;
}

/** Ficha of one comercio (GET organization/api-partner/merchants/:id). */
export interface MerchantDetail {
  id: number;
  name: string;
  slug: string;
  is_active: boolean;
  fiscal: {
    nit: string | null;
    dv: string | null;
    nit_type: string | null;
    legal_name: string | null;
    tax_regime: MerchantTaxRegime | string | null;
    email: string | null;
    phone: string | null;
    municipality_code: string | null;
    ciiu_code: string | null;
  };
  subscription: {
    state: string;
    plan_id: number | null;
    plan_name: string | null;
    current_period_start: string | null;
    current_period_end: string | null;
  } | null;
  status_label: string;
  requires_payment: boolean;
}

export interface CreateMerchantPayload {
  nit: string;
  legal_name: string;
  tax_regime: MerchantTaxRegime;
  email: string;
  phone: string;
}

export interface CreatedMerchant {
  id: number;
  name: string;
  slug: string;
  nit: string;
  requires_payment: boolean;
}

/** Plan row of GET organization/subscriptions/plans (only API plans are used). */
export interface PartnerPlan {
  id: number;
  name: string;
  code: string;
  base_price: number | string;
  billing_cycle: string;
  tax_rate_pct?: number | string | null;
  is_api_plan?: boolean;
  is_current?: boolean;
}

/** Environment of a key (I12): `live` = production; `test` = simulated documents only. */
export type PartnerKeyEnvironment = 'live' | 'test';

/** Public fields of a store API key (B1; the secret is never listed). */
export interface PartnerApiKey {
  id: number;
  name: string;
  prefix: string;
  environment: PartnerKeyEnvironment;
  scopes: string[];
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

/** Response of the creation: the only time the secret is returned. */
export interface PartnerApiKeyCreated extends PartnerApiKey {
  secret: string;
}

export interface CreatePartnerKeyPayload {
  name: string;
  environment: PartnerKeyEnvironment;
  scopes: string[];
}

/** Row of «Documentos» (C4: `organization/api-partner/documents`). */
export interface PartnerDocument {
  id: number;
  store_id: number;
  store_name: string | null;
  number: string | null;
  invoice_type: string;
  status: string;
  dian_status: string;
  cufe: string | null;
  total_amount: number;
  currency: string;
  issue_date: string;
  customer_name: string | null;
  customer_tax_id: string | null;
}

export interface PartnerDocumentDetail extends PartnerDocument {
  subtotal_amount: number;
  tax_amount: number;
  sent_at: string | null;
  accepted_at: string | null;
  dian_response: unknown;
  related_document: { id: number; invoice_number: string | null } | null;
  has_pdf: boolean;
  has_xml: boolean;
}

export interface PartnerDocumentFilters {
  store_id?: number | null;
  invoice_type?: string | null;
  dian_status?: string | null;
  date_from?: string | null;
  date_to?: string | null;
  page: number;
  limit: number;
}

/** «Dar de baja» state of a comercio (C6). */
export interface MerchantOffboarding {
  store_id: number;
  cancel_at: string | null;
  /** Set once the partner offboarded the comercio: it no longer emits nor gets new keys. */
  offboarded_at: string | null;
  auto_renew: boolean | null;
  subscription_state: string | null;
  active_keys: number;
  keys_revoked?: number;
}
