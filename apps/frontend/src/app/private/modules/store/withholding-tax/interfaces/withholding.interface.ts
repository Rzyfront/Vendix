export interface WithholdingConcept {
  id: number;
  code: string;
  name: string;
  rate: number;
  min_uvt_threshold: number;
  applies_to: string;
  supplier_type_filter: string;
  withholding_type?: 'retefuente' | 'reteiva' | 'reteica';
  account_code?: string | null;
  is_active: boolean;
  created_at: string;
  /** Concepto oficial que sigue (QUI-1208); `null` = solo valores propios. */
  official_code?: string | null;
  /** Desde qué fecha de documento lo sigue. */
  official_since?: string | null;
  /** Valor oficial que rige hoy. `rate` y `min_uvt_threshold` son los propios. */
  official?: {
    name: string;
    rate: number;
    min_uvt_threshold: number;
    effective_from: string;
    source_ref: string | null;
    source_url: string | null;
  } | null;
  /**
   * Present only on the create/update response: the system account does not
   * fit this plan, so the concept was saved without its own account.
   */
  account_notice?: string;
}

/** Concepto vigente de la tabla oficial de la plataforma (QUI-1208). */
export interface OfficialWithholdingConcept {
  code: string;
  name: string;
  rate: number;
  min_uvt_threshold: number;
  applies_to: string;
  supplier_type_filter: string;
  withholding_type: 'retefuente' | 'reteiva';
  effective_from: string;
  source_ref: string | null;
  source_url: string | null;
  /** La tienda es autorretenedora: seguirlo puede cambiar la de sus ventas. */
  may_change_self_withholding?: boolean;
}

/** UVT que usa la organización en un año: propia u oficial heredada. */
export interface UvtValue {
  year: number;
  value_cop: number;
  source: 'organization' | 'official';
  /** Valor oficial del año; `null` si aún no está publicado en Vendix. */
  official_value_cop: number | null;
}

/** Body of `POST .../uvt-values` (upsert by year). */
export interface CreateUvtValueDto {
  year: number;
  value_cop: number;
}

export interface WithholdingStats {
  active_concepts: number;
  /** Null only when there is no UVT for this year nor for an earlier one. */
  current_uvt: number | null;
  /** Year the value belongs to: the previous one when this year's is missing. */
  current_uvt_year?: number | null;
  current_uvt_is_fallback?: boolean;
  month_withholdings: number;
  year_withholdings: number;
}

export interface CreateConceptDto {
  code: string;
  name: string;
  rate: number;
  min_uvt_threshold?: number;
  applies_to: string;
  supplier_type_filter?: 'any' | 'gran_contribuyente' | 'regimen_simple' | 'persona_natural';
  withholding_type?: 'retefuente' | 'reteiva' | 'reteica';
  account_code?: string | null;
}

export type UpdateConceptDto = Partial<CreateConceptDto> & {
  /** "Activo" switch of the edit form. */
  is_active?: boolean;
};

/**
 * Legal role of the operation feeding the withholding preview:
 *  - 'practiced' → tenant buys (POP) and may withhold a supplier.
 *  - 'suffered'  → tenant sells (POS) and a customer may withhold the tenant.
 */
export type WithholdingRole = 'practiced' | 'suffered';

export type WithholdingType = 'retefuente' | 'reteiva' | 'reteica';

/**
 * One resolved withholding line returned by the backend preview endpoint.
 * The backend is the single source of truth; the client never computes these.
 */
export interface WithholdingLine {
  withholding_type: WithholdingType;
  concept_code: string;
  /** Solo en compras. */
  concept_name?: string;
  rate: number;
  base: number;
  amount: number;
  role: WithholdingRole;
  account_role?: string;
  [key: string]: unknown;
}

/**
 * Request body for `POST /store/withholding-tax/preview`.
 * Tenant context (organization_id / store_id) is derived server-side from the
 * JWT — never sent from the client.
 */
export interface PreviewWithholdingRequest {
  role: WithholdingRole;
  base: number;
  supplier_id?: number;
  customer_id?: number;
  ivaAmount?: number;
  year?: number;
  /**
   * QUI-576 — líneas por tipo de operación (bienes / servicios), igual que el
   * cobro del POS o la compra. Sin `items`, un solo grupo.
   */
  items?: PreviewWithholdingItem[];
}

/** QUI-576 — un grupo de líneas del carrito para el preview de retención. */
export interface PreviewWithholdingItem {
  /** `products.product_type`; sólo `'service'` cuenta como servicio. */
  product_type?: string | null;
  /** Compra: el servidor lee el tipo del catálogo. */
  product_id?: number;
  base: number;
  ivaAmount?: number;
}

/** `data` payload of the preview response (unwrapped from ResponseService). */
export interface WithholdingPreviewResult {
  lines: WithholdingLine[];
  total_withholding: number;
  /** Compra: honorarios o arriendos activos que no se aplicaron (QUI-1208). */
  review_concepts?: string[];
  /** Compra: mercancía sin retefuente por no haber concepto de «Compras». */
  missing_purchase_concept?: boolean;
}

/** Cuentas por pagar que llevan aviso: la de la compra y la de su documento soporte. */
export type PurchaseNoticeSource = 'purchase_order' | 'support_document';

/** QUI-1422 — aviso de retención al pagar una compra (`GET purchase-notice/:id`). */
export interface PurchaseWithholdingNotice {
  /** `unknown`: no se pudo saber; no es lo mismo que «no hay retención». */
  status:
    | 'none'
    | 'estimated'
    | 'practiced'
    | 'late'
    | 'paid_on_order'
    | 'paid_on_document'
    | 'unknown';
  /** En `late`, 0 = aún no se puede calcular. En `paid_on_*`, lo pagado. */
  amount: number;
  paid_on_document: number;
  /** `late` en la cuenta del documento soporte: ya pagado en la orden. */
  paid_on_order: number;
  /** Lo que falta de toda la compra; la cuenta puede traer solo lo recibido. */
  purchase_balance: number;
  has_adjustments: boolean;
  /** `estimated`: lo que queda de la compra es solo la retención. */
  only_withholding_left: boolean;
  /**
   * Retenciones tardías que el pago de la orden descuenta solo, en orden y cada
   * una entera o nada: la de esta compra (`own`) y las aplazadas de otras
   * compras del mismo proveedor.
   */
  payment_deductions: Array<{ amount: number; own: boolean }>;
}

// ── Calculations audit (`GET /store/withholding-tax/calculations`) ──

/** One persisted withholding calculation row from the audit endpoint. */
export interface WithholdingCalculation {
  id: number;
  invoice_id?: number | null;
  supplier_id?: number | null;
  customer_id?: number | null;
  concept_id: number;
  role: WithholdingRole;
  withholding_type?: WithholdingType | null;
  /** Prisma Decimal serialized as string — convert with Number() for math. */
  base_amount: string | number;
  withholding_rate: string | number;
  withholding_amount: string | number;
  uvt_value_used?: string | number;
  year: number;
  created_at?: string | null;
  concept?: { name: string; code: string } | null;
  supplier?: { id: number; name: string; tax_id?: string | null } | null;
  customer?: {
    id: number;
    first_name: string;
    last_name: string;
    email?: string;
  } | null;
  invoice?: { id: number; invoice_number: string } | null;
}

/** Query params for the calculations audit list. */
export interface WithholdingCalculationsQuery {
  page?: number;
  limit?: number;
  year?: number;
  month?: number;
  supplier_id?: number;
  concept_id?: number;
  role?: WithholdingRole;
}

export interface PaginationMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface PaginatedApiResponse<T> {
  success: boolean;
  message: string;
  data: T[];
  meta: PaginationMeta;
}

// ── Certificates (`GET /store/withholding-tax/certificates/:id`) ──

export interface WithholdingCertificateRow {
  month: number;
  concept: string;
  base: number;
  rate: number;
  amount: number;
}

/** Shape returned by the backend certificate generator (retención practicada a proveedor). */
export interface WithholdingCertificateData {
  supplier_name: string;
  supplier_nit: string;
  year: number;
  total_base: number;
  total_withheld: number;
  monthly_breakdown: WithholdingCertificateRow[];
}

// ── Suffered withholding certificate (`GET .../certificates/suffered/:type/:id`) ──

export interface SufferedWithholdingCertificateRow {
  month: number;
  concept: string;
  withholding_type: WithholdingType;
  base: number;
  rate: number;
  amount: number;
}

/** Certificado de retención "sufrida": un customer/supplier retuvo al tenant. */
export interface SufferedWithholdingCertificateData {
  counterparty_type: 'customer' | 'supplier';
  counterparty_name: string;
  counterparty_nit: string;
  year: number;
  total_base: number;
  total_withheld: number;
  monthly_breakdown: SufferedWithholdingCertificateRow[];
}

// ── Employee income certificate / Form 220 (`GET .../certificates/employee/:id`) ──

export interface EmployeeIncomeCertificateRow {
  month: number;
  salary: number;
  health_deduction: number;
  pension_deduction: number;
  withholding: number;
}

/** Certificado de Ingresos y Retenciones (Formulario 220 DIAN) por empleado y año. */
export interface EmployeeIncomeCertificateData {
  employee_name: string;
  employee_document_type: string;
  employee_document_number: string;
  employer_name: string;
  employer_nit: string;
  year: number;
  total_salaries: number;
  total_health_deduction: number;
  total_pension_deduction: number;
  total_withholding: number;
  monthly_breakdown: EmployeeIncomeCertificateRow[];
}

/** R9 · DT-76 — salidas del contador para una retención tardía. */
export type LateWithholdingAction = 'defer' | 'absorb' | 'not_applicable';

export type LateWithholdingStatus =
  | 'pending'
  | 'applied'
  | 'deferred'
  | 'absorbed'
  | 'not_applicable';

/** R9 · DT-76 — retención que no se pudo practicar al causar la compra. */
export interface LateWithholding {
  id: number;
  purchase_order_id: number;
  purchase_order_number: string | null;
  supplier_name: string | null;
  year: number;
  base_amount: number;
  reason: string;
  status: LateWithholdingStatus;
  /** `null` mientras falte la UVT del año. */
  estimated_amount: number | null;
  purchase_balance: number;
  actions_available: LateWithholdingAction[];
  withholding_amount: number | null;
  resolution_note: string | null;
  resolved_at: string | null;
  created_at: string;
}
