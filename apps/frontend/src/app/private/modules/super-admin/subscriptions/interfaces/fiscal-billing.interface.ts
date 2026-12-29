// La fase de notas es la MISMA en los tres rieles: el backend la proyecta con
// `buildNotePhaseView` y la expone igual en `store/invoicing`, en el rail de tenant
// y acá. Reusar el tipo evita que una copia se desvíe.
import type { DianTestSetNotePhase } from '../../../store/invoicing/interfaces/invoice.interface';
import type {
  InclusiveNoteSource,
  InclusiveNoteTax,
} from '@money-kernel/inclusive-note-line';

export type SubscriptionFiscalEnvironment = 'test' | 'production';

export interface SubscriptionFiscalLastTestResult {
  ok: boolean;
  message?: string;
  dian_status?: string;
  environment: SubscriptionFiscalEnvironment;
  config_fingerprint: string;
  tested_at: string;
}

export interface SubscriptionFiscalSettings {
  is_enabled: boolean;
  auto_issue: boolean;
  environment: SubscriptionFiscalEnvironment;
  platform_organization_id: number | null;
  accounting_entity_id: number | null;
  dian_configuration_id: number | null;
  invoice_resolution_id: number | null;
  last_tested_at: string | null;
  last_test_result: SubscriptionFiscalLastTestResult | null;
  updated_by_user_id?: number | null;
  updated_at?: string | null;
}

export interface MaskedDianConfiguration {
  id: number;
  organization_id: number;
  accounting_entity_id: number;
  name: string;
  nit: string;
  nit_dv?: string | null;
  software_id: string;
  software_pin_encrypted?: '****' | null;
  environment: SubscriptionFiscalEnvironment;
  enablement_status: string;
  test_set_id?: string | null;
  certificate_s3_key?: string | null;
  certificate_password_encrypted?: '****' | null;
  certificate_expiry?: string | null;
  has_certificate: boolean;
  is_default: boolean;
  updated_at?: string | null;
}

export interface FiscalResolutionView {
  id: number;
  prefix: string;
  current_number: number;
  range_from: number;
  range_to: number;
  valid_from: string;
  valid_to: string;
  is_active: boolean;
}

/**
 * Identidad fiscal de la plataforma resuelta por el backend para prellenar el
 * formulario. Los campos que emite la DIAN (`software_id`, `software_pin`,
 * `test_set_id`) no aparecen aquí a propósito: no son derivables.
 */
export interface SubscriptionFiscalSuggestion {
  platform_organization_id: number | null;
  accounting_entity_id: number | null;
  name: string | null;
  nit: string | null;
  nit_dv: string | null;
}

export type PlatformTestSetWaitState =
  | 'idle'
  | 'processing'
  | 'stalled'
  | 'passed'
  | 'rejected'
  | 'abandoned';

export type PlatformTestSetNextAction =
  | 'run_test_set'
  | 'recheck'
  | 'diagnose_documents'
  | 'abandon_and_resend';

/**
 * Bounded reading of the habilitación batch. `stalled` is what stops the page
 * from rendering an unbounded "en proceso": DIAN acknowledged the ZipKey but has
 * demonstrably stopped answering, and the next step is a decision, not a wait.
 */
export interface PlatformTestSetWait {
  state: PlatformTestSetWaitState;
  waiting_ms: number | null;
  stalled: boolean;
  /** False for legacy batches whose per-document keys were never persisted. */
  diagnosable: boolean;
  reason: string | null;
  next_actions: PlatformTestSetNextAction[];
}

/**
 * Composición del set según el modo de operación declarado, resuelta por el
 * backend. Llega del servidor a propósito: la UI la tenía escrita a mano como
 * "50 documentos" —la composición de 2019— y así desinformaba sobre cuántos
 * consecutivos de la resolución consume cada envío. Un número que el cliente no
 * puede derivar es un número que el cliente hardcodea y deja envejecer.
 */
export interface PlatformTestSetComposition {
  invoices: number;
  credit_notes: number;
  debit_notes: number;
  /** Consecutivos que consume el envío. */
  total: number;
  /** e.g. "2 facturas + 1 nota crédito + 1 nota débito". */
  label: string;
}

export interface PlatformTestSetStatus {
  enablement_status: string | null;
  test_set_id: string | null;
  environment: SubscriptionFiscalEnvironment | string | null;
  /**
   * El registro del lote SIN `note_phase`: ese campo guarda cada nota retenida con
   * su XML firmado, y el panel sondea este endpoint. El recuento va en
   * `note_phase`, abajo, ya proyectado.
   */
  last_test_result: Record<string, unknown> | null;
  /**
   * Rastro de la fase de notas. `null` cuando no hubo dos fases.
   *
   * Es el mismo tipo que consume el asistente de tiendas: el backend proyecta con
   * la misma función, así que un segundo tipo solo podría desviarse.
   */
  note_phase?: DianTestSetNotePhase | null;
  wait: PlatformTestSetWait;
  composition?: PlatformTestSetComposition | null;
}

/**
 * One prerequisite for submitting the platform habilitación set.
 * `issued_by_dian` separates "we still have to do this" from "we are waiting on
 * the DIAN to issue it" — the second kind cannot be fixed from the app.
 */
export interface PlatformHabilitationCheck {
  key: string;
  label: string;
  satisfied: boolean;
  action: string;
  /** Derived mirror of `blocked_by === 'dian'`. */
  issued_by_dian: boolean;
  /**
   * Same contract as the tenant checklist: `warning` is an early alert that must
   * NOT be rendered as a blocker nor counted against `ready`.
   */
  severity?: 'blocking' | 'warning';
  owner?: 'tenant' | 'platform';
  blocked_by?: 'vendix' | 'dian';
  days_remaining?: number;
  percent_remaining?: number;
}

export interface PlatformHabilitationReadiness {
  ready: boolean;
  checks: PlatformHabilitationCheck[];
  /** Blocking and actionable by Vendix operations right now. */
  actionable?: PlatformHabilitationCheck[];
  /** Blocking, pending a DIAN issuance or verdict. */
  waiting_on_dian?: PlatformHabilitationCheck[];
  /** Early alerts. Never affect `ready`. */
  warnings?: PlatformHabilitationCheck[];
}

export interface SubscriptionFiscalStatus {
  settings: SubscriptionFiscalSettings;
  dian_config: MaskedDianConfiguration | null;
  resolution: FiscalResolutionView | null;
  stats: {
    accepted: number;
    errors: number;
    pending: number;
  };
  suggested?: SubscriptionFiscalSuggestion | null;
  test_set?: PlatformTestSetStatus | null;
  habilitation_readiness?: PlatformHabilitationReadiness | null;
}

export interface UpsertSubscriptionFiscalConfigDto {
  /**
   * Los tres ids de identidad los DERIVA el backend y los ignora si llegan. Se
   * mantienen opcionales solo por compatibilidad con clientes viejos: la
   * plataforma es una sola persona jurídica con una sola entidad fiscal, y el
   * cliente Prisma scopeado deriva esa entidad en cada consulta — un valor
   * distinto no fallaba al guardar, fallaba después con un 404 sobre filas que
   * existían.
   */
  platform_organization_id?: number;
  accounting_entity_id?: number;
  dian_configuration_id?: number;
  invoice_resolution_id?: number;
  name: string;
  nit: string;
  nit_dv?: string;
  software_id: string;
  software_pin?: string;
  test_set_id?: string;
  // Opcional: el frontend lo omite cuando el ambiente no cambió (la edición
  // normal no debe promover). El backend ahora lo trata como opcional.
  environment?: SubscriptionFiscalEnvironment;
  is_enabled: boolean;
  auto_issue: boolean;
  confirm_production?: boolean;
}

export interface SubscriptionFiscalTransmission {
  id: number;
  accounting_entity_id: number;
  dian_configuration_id: number | null;
  document_type: string;
  /** Original invoice (`fiscal_transmissions.id`) when the row is a credit/debit note. */
  related_transmission_id?: number | null;
  /** Document number of the original invoice, for "Ref: ..." in the list. */
  related_document_number?: string | null;
  source_type: string;
  source_id: number;
  document_number: string;
  transmission_status: string;
  dian_status: string;
  accounting_status: string;
  tracking_id?: string | null;
  cufe?: string | null;
  qr_code?: string | null;
  pdf_url?: string | null;
  /**
   * XML firmado (UBL 2.1) tal como lo devolvió el proveedor.
   *
   * SÍ VIAJA EN EL LISTADO, aunque los dos endpoints de detalle lo excluyan:
   * `listTransmissions` usa `include` —no `select`—, así que cada fila trae
   * TODAS las columnas escalares de `fiscal_transmissions`, y `xml_document`
   * se escribe tanto en la aceptación como en el rechazo
   * (`subscription-fiscal.service.ts:5500` y `:5627`). Es lo que permite
   * ofrecer «Descargar XML» desde la lista sin inventar un endpoint: NO existe
   * ninguna ruta de XML en todo el backend.
   */
  xml_document?: string | null;
  error_message?: string | null;
  retry_count: number;
  sent_at?: string | null;
  accepted_at?: string | null;
  rejected_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  dian_configuration?: {
    id: number;
    name: string;
    environment: SubscriptionFiscalEnvironment;
    enablement_status: string;
  } | null;
  subscription_invoice?: {
    id: number;
    invoice_number: string;
    state: string;
    total: string | number;
    currency: string;
    store_id: number;
    issued_at?: string | null;
    created_at?: string | null;
  } | null;
}

export interface SubscriptionFiscalQuery {
  page?: number;
  limit?: number;
  status?: string;
  environment?: SubscriptionFiscalEnvironment;
  search?: string;
}

export interface ApiEnvelope<T> {
  success: boolean;
  message?: string;
  data: T;
}

export interface PaginatedEnvelope<T> {
  success: boolean;
  message?: string;
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

// ─────────────────────────────────────────────────────────
// Platform DIAN Resolutions
// ─────────────────────────────────────────────────────────

export type PlatformResolutionDocumentType =
  | 'sales_invoice'
  | 'support_document'
  | 'credit_note'
  | 'debit_note'
  | 'support_adjustment_note';

export interface PlatformResolution {
  id: number;
  prefix: string;
  document_type: PlatformResolutionDocumentType;
  resolution_number: string | null;
  resolution_date: string | null;
  range_from: number;
  range_to: number;
  current_number: number;
  valid_from: string | null;
  valid_to: string | null;
  is_active: boolean;
  /** Numeración de pruebas: nunca numera documentos reales. */
  is_test_numbering?: boolean;
  /** ISO; no nulo = archivada (solo lectura, oculta por defecto). */
  archived_at?: string | null;
  archived_by_user_id?: number | null;
  /**
   * El backend nunca devuelve la ClTec (ni su cifrado ni su huella): solo si hay
   * una guardada y cuántos caracteres tiene.
   */
  technical_key_set?: boolean;
  technical_key_length?: number;
  environment: SubscriptionFiscalEnvironment;
  organization_id: number;
  accounting_entity_id: number;
  created_at?: string | null;
  updated_at?: string | null;
  /**
   * Solo en la respuesta de create/update: series de nota que el backend
   * desactivó al activar esta (una sola serie activa por tipo de nota).
   */
  deactivated_resolution_ids?: number[];
}

export interface CreatePlatformResolutionDto {
  prefix: string;
  document_type: PlatformResolutionDocumentType;
  environment: SubscriptionFiscalEnvironment;
  rango_inicial: number;
  rango_final: number;
  technical_key?: string;
  resolution_number?: string;
  resolution_date?: string;
  valid_from?: string;
  valid_to?: string;
}

/**
 * Partial update. `prefix` / `document_type` / `rango_inicial` are the
 * DIAN-authorized identity of the resolution: the backend rejects changing them
 * once numbering was consumed, so the form disables them in that state.
 */
export interface UpdatePlatformResolutionDto {
  prefix?: string;
  document_type?: PlatformResolutionDocumentType;
  rango_inicial?: number;
  rango_final?: number;
  technical_key?: string;
  resolution_number?: string;
  resolution_date?: string;
  valid_from?: string;
  valid_to?: string;
  is_active?: boolean;
}

export interface ListPlatformResolutionsQuery {
  document_type?: PlatformResolutionDocumentType;
  environment?: SubscriptionFiscalEnvironment;
  is_active?: boolean;
  /** Incluye las archivadas (el backend las oculta por defecto). */
  include_archived?: boolean;
}

/** Respuesta de `POST resolutions/:id/archive`. */
export interface ArchivePlatformResolutionResult extends PlatformResolution {
  archived_at: string;
  replacement_resolution_id: number | null;
}

// ─────────────────────────────────────────────────────────
// Vendor Support Document Fiscal (documento soporte)
// ─────────────────────────────────────────────────────────

export interface VendorSupportFiscalSettings {
  is_enabled: boolean;
  auto_transmit: boolean;
  environment: SubscriptionFiscalEnvironment;
  dian_configuration_id: number | null;
  invoice_resolution_id: number | null;
  updated_by_user_id?: number | null;
  updated_at?: string | null;
}

export interface VendorSupportFiscalConfig {
  settings: VendorSupportFiscalSettings;
  /** Hay certificado, software y PIN para emitir documento soporte. */
  credentials_ready: boolean;
  platform_organization_id: number | null;
  accounting_entity_id: number | null;
  dian_config: MaskedDianConfiguration | null;
  resolution: FiscalResolutionView | null;
  stats: {
    accepted: number;
    errors: number;
    pending: number;
  };
}

export interface PatchVendorSupportFiscalConfigDto {
  is_enabled: boolean;
  auto_transmit: boolean;
  environment: SubscriptionFiscalEnvironment;
  invoice_resolution_id?: number;
}

export interface VendorSupportFiscalTransmission {
  id: number;
  accounting_entity_id: number;
  dian_configuration_id: number | null;
  document_type: string;
  source_type: string;
  source_id: number;
  document_number: string;
  transmission_status: string;
  dian_status: string;
  accounting_status: string;
  tracking_id?: string | null;
  cuds?: string | null;
  qr_code?: string | null;
  pdf_url?: string | null;
  error_message?: string | null;
  retry_count: number;
  sent_at?: string | null;
  accepted_at?: string | null;
  rejected_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  fiscal_outcome?: VendorSupportFiscalOutcome;
  dian_configuration?: {
    id: number;
    name: string;
    environment: SubscriptionFiscalEnvironment;
    enablement_status: string;
  } | null;
  vendor_support_document?: {
    id: number;
    invoice_number: string;
    status: string;
    total: string | number;
    currency: string;
    vendor_nit: string;
    vendor_name: string;
    issue_date: string;
    created_at?: string | null;
  } | null;
}

/** Qué se sabe del envío: `uncertain` = la DIAN no respondió con claridad. */
export type VendorSupportFiscalOutcome =
  | 'none'
  | 'accepted'
  | 'accepted_test'
  | 'in_progress'
  | 'uncertain'
  | 'rejected'
  | 'failed'
  | 'cancelled';

export interface VendorSupportDocumentItem {
  description: string;
  quantity: number;
  unit_price: number;
}

export interface VendorSupportDocumentPayload {
  vendor_document_type: string;
  vendor_nit: string;
  vendor_nit_dv?: string | null;
  vendor_name: string;
  vendor_person_type: string;
  vendor_country_code: string;
  vendor_department_name?: string | null;
  vendor_city_code?: string | null;
  vendor_city_name?: string | null;
  vendor_address: string;
  vendor_postal_code?: string | null;
  vendor_email?: string | null;
  invoice_number: string;
  issue_date: string;
  items: VendorSupportDocumentItem[];
  tax_rate: number;
  withholding_concept_ids: number[];
  payment_form: string;
  payment_means_code: string;
  due_date?: string | null;
  account_code: string;
  description?: string | null;
}

export interface VendorSupportClosedDeclaration {
  id: number;
  declaration_type: string;
  period_start: string;
  period_end: string;
}

export interface VendorSupportDocument {
  id: number;
  status: 'pending' | 'approved' | 'paid' | 'void';
  vendor_document_type: string | null;
  vendor_nit: string;
  vendor_nit_dv: string | null;
  vendor_name: string;
  vendor_person_type: string | null;
  vendor_country_code: string | null;
  vendor_department_name: string | null;
  vendor_city_code: string | null;
  vendor_city_name: string | null;
  vendor_address: string | null;
  vendor_postal_code: string | null;
  vendor_email: string | null;
  invoice_number: string;
  issue_date: string;
  items: VendorSupportDocumentItem[] | null;
  subtotal: string | number | null;
  tax_rate: string | number | null;
  tax_amount: string | number | null;
  total: string | number;
  withholdings: Array<{
    concept_id: number;
    name?: string | null;
    amount: number;
  }> | null;
  withholding_amount: string | number | null;
  payment_form: string | null;
  payment_means_code: string | null;
  due_date: string | null;
  account_code: string;
  description: string | null;
  has_pdf: boolean;
  approved_journal_entry_id?: number | null;
  paid_journal_entry_id?: number | null;
  /** Solo en el detalle: aprobadas o presentadas que ya incluyen la compra. */
  closed_declarations?: VendorSupportClosedDeclaration[];
  /** Solo al aprobar: por qué el envío automático no arrancó. */
  send_error?: string | null;
  fiscal_outcome: VendorSupportFiscalOutcome;
  fiscal_transmission: {
    id: number;
    document_number: string;
    transmission_status: string;
    cuds: string | null;
    error_message: string | null;
  } | null;
  actions: {
    can_edit: boolean;
    can_correct: boolean;
    can_transmit: boolean;
    /** Falta su asiento, o su reverso si está anulado: se puede repetir. */
    can_post_entry?: boolean;
    void_blocked_reason: string | null;
  };
}

/** Valores en pesos con dos decimales, como texto. */
export interface VendorSupportAdjustmentAmounts {
  subtotal: string;
  tax_amount: string;
  total: string;
  withholding_amount: string;
  net_amount: string;
}

export interface VendorSupportAdjustmentNote
  extends VendorSupportAdjustmentAmounts {
  id: number;
  document_number: string;
  outcome: VendorSupportFiscalOutcome;
  error_message: string | null;
  cuds: string | null;
  accepted_at: string | null;
  type: 'void' | 'partial';
  concept_code: string;
  reason: string;
  issue_date: string;
  lines: { index: number; amount: string }[];
  withholdings: { name: string; amount: string }[];
  /** Ya se le había pagado: lo que el proveedor debe devolver. */
  refund_due: string | null;
  /** Aceptada en producción, pero falta su asiento. */
  entry_missing: boolean;
  /** Falta su asiento y ya se puede repetir. */
  can_post_entry: boolean;
  /** Fecha del asiento si quedó en otro mes que la nota. */
  moved_entry_date: string | null;
  /** Declaraciones de su período que ya se cerraron sin ella. */
  missed_declarations: VendorSupportClosedDeclaration[];
}

/** Lo que queda de un documento soporte aceptado y sus notas de ajuste. */
export interface VendorSupportAdjustments {
  version: string;
  is_test: boolean;
  document_number: string | null;
  /** Rechazada o sin enviar: se corrige con el mismo número. */
  open_note_id: number | null;
  blocked_reason: string | null;
  remaining: VendorSupportAdjustmentAmounts & {
    lines: {
      index: number;
      description: string;
      amount: string;
      remaining: string;
    }[];
  };
  notes: VendorSupportAdjustmentNote[];
}

export interface VendorSupportAdjustmentPayload {
  type: 'void' | 'partial';
  concept_code?: string;
  reason: string;
  lines?: { index: number; amount: number }[];
}

export interface VendorSupportAdjustmentPreview
  extends VendorSupportAdjustmentAmounts {
  version: string;
  withholdings: { name: string; amount: string }[];
  remaining: VendorSupportAdjustmentAmounts;
  refund_due: string | null;
  accounting: { account: string; debit: string; credit: string }[];
  closed_declarations: VendorSupportClosedDeclaration[];
}

export interface VendorSupportDocumentQuery {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
}

export interface PlatformWithholdingConcept {
  id: number;
  code: string;
  name: string;
  /** Fracción (0.1 = 10 %). */
  rate: number;
  withholding_type: string;
  /** Base mínima en pesos en el año de la compra; 0 si no hay. */
  min_base?: number;
}

export interface VendorSupportFiscalQuery {
  page?: number;
  limit?: number;
  status?: string;
  environment?: SubscriptionFiscalEnvironment;
  search?: string;
}

// ─────────────────────────────────────────────────────────
// Platform Invoice Profiles
// ─────────────────────────────────────────────────────────

/**
 * Fila del listado de perfiles — `GET /superadmin/subscriptions/fiscal/profiles`.
 *
 * Mismo contrato que `InvoiceProfile` del riel tienda; la diferencia es que
 * `organization_id` es fijo (el de la plataforma) y `store_id` es NULL.
 */
export interface PlatformInvoiceProfile {
  id: number;
  organization_id: number;
  /** Siempre NULL en el ámbito plataforma. */
  store_id: number | null;
  name: string;
  operation_type: string;
  state: 'active' | 'inactive';
  is_default: boolean;
  current_version: number;
  cloned_from_profile_id: number | null;
  cloned_from_version: number | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

/** Entrada del catálogo de perfiles activos — `GET /superadmin/subscriptions/fiscal/profiles/catalog`. */
export interface PlatformInvoiceProfileCatalogEntry {
  id: number;
  name: string;
  operation_type: string;
  is_default: boolean;
  current_version: number;
}

/** Versión de perfil con su snapshot — `GET /profiles/:id/versions/:v`. */
export interface PlatformInvoiceProfileVersion {
  id: number;
  version: number;
  created_at: string;
  created_by: number | null;
  creator: { id: number; first_name: string; last_name: string } | null;
  config: Record<string, unknown>;
}

/** Autor de una versión — `GET /profiles/:id/versions`. */
export interface PlatformInvoiceProfileVersionSummary {
  id: number;
  version: number;
  created_at: string;
  created_by: number | null;
  creator: { id: number; first_name: string; last_name: string } | null;
}

/**
 * Detalle de perfil — `GET /profiles/:id`.
 *
 * Trae `version` (fila completa con config) y `current_config` (atajo al snapshot
 * vigente). La vista consume `current_config`.
 */
export interface PlatformInvoiceProfileDetail extends PlatformInvoiceProfile {
  version: PlatformInvoiceProfileVersion | null;
  current_config: Record<string, unknown> | null;
}

/** Filtros del listado — `GET /profiles?limit=&page=&search=&operation_type=&state=`. */
export interface ListPlatformProfilesQuery {
  search?: string;
  operation_type?: string;
  state?: 'active' | 'inactive';
  page?: number;
  limit?: number;
}

/** `meta` de paginación. */
export interface PlatformProfilePageMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Cuerpo para crear un perfil — `POST /superadmin/subscriptions/fiscal/profiles`.
 *
 * `config` es `Record<string, unknown>` a propósito: el servicio reenvía el snapshot
 * sin reinterpretarlo. El tipo exacto vive en `InvoiceProfileConfig` del contrato
 * compartido (`core/utils/invoice-profile-config.contract.ts`), que es la misma
 * fuente que el backend.
 */
export interface CreatePlatformProfilePayload {
  name: string;
  operation_type: string;
  state?: 'active' | 'inactive';
  is_default?: boolean;
  config: Record<string, unknown>;
}

/**
 * Edición de un perfil — `PATCH /superadmin/subscriptions/fiscal/profiles/:id`.
 *
 * Mismo criterio que `UpdateInvoiceProfilePayload`: mandar `config` crea versión
 * nueva; omitirlo cuando solo se renombró evita inflar el historial con versiones
 * idénticas.
 */
export interface UpdatePlatformProfilePayload {
  name?: string;
  operation_type?: string;
  config?: Record<string, unknown>;
}

/** Clonación — `POST /superadmin/subscriptions/fiscal/profiles/:id/clone`. */
export interface ClonePlatformProfilePayload {
  name: string;
  source_version?: number;
}

/** Preview de perfil — `POST /superadmin/subscriptions/fiscal/profiles/:id/preview`. */
export interface PreviewPlatformProfilePayload {
  contract_value?: number;
  aiu_value?: number;
  contract_object?: string;
  issue_date?: string;
  lines?: {
    bucket: string;
    description?: string;
    quantity: number;
    unit_price: number;
    discount_amount?: number;
    unit_code?: string;
  }[];
  customer?: {
    legal_name?: string;
    document_number?: string;
    document_type?: string;
  };
  /**
   * Pide la representación gráfica (`html`) además del XML. El riel
   * plataforma siempre la pide: es lo que alimenta el `iframe` del modal.
   */
  include_render?: boolean;
}

/**
 * Resultado de previsualización.
 *
 * Mismo contrato que `ProfilePreviewResult` del riel tienda; se redefine aquí
 * para mantener la autonomía del módulo y porque el backend delega en la misma
 * implementación (así que el tipo sería idéntico de todas formas).
 */
export interface PlatformProfilePreviewResult {
  profile: { id: number; name: string; operation_type: string; version: number };
  not_performed: {
    numbering_reserved: boolean;
    signed: boolean;
    transmitted: boolean;
    persisted: boolean;
  };
  xml: string;
  /**
   * Representación gráfica compuesta con los datos capturados (paso 6 del
   * plan AIU). Viaja porque el cuerpo pide `include_render`; `null` cuando no
   * se pudo componer —el modal muestra el XML como respaldo—. Opcional para
   * no romper lectores de respuestas pedidas sin el flag.
   */
  html?: string | null;
  breakdown: {
    lines: {
      index: number;
      bucket: string;
      description: string;
      unit_code: string;
      quantity: string;
      unit_price: string;
      discount_amount: string;
      line_extension_amount: string;
      omit_tax_total: boolean;
      tax_amount: string;
      total_amount: string;
      taxes: {
        dian_tax_code: string;
        tax_name: string;
        tax_rate: string;
        taxable_amount: string;
        tax_amount: string;
      }[];
      note: string | null;
    }[];
    totals: {
      line_extension_amount: string;
      discount_amount: string;
      tax_exclusive_amount: string;
      tax_amount: string;
      tax_inclusive_amount: string;
      payable_amount: string;
    };
  };
  aiu_summary: {
    taxable_basis: string;
    regime?: string | null;
    contract_value: string;
    aiu_value: string;
    taxable_base: string;
    minimum_base: string;
    note: string | null;
  } | null;
  validations: {
    rule: string;
    passed: boolean;
    severity: 'blocker' | 'warning' | 'info';
    code: string | null;
    message: string;
    details?: Record<string, unknown>;
  }[];
}

// ── Platform credit / debit notes ───────────────────────────────────────────

export type PlatformNoteDocumentType = 'credit_note' | 'debit_note';

/** Values accepted by the `document_type` filter of `GET fiscal/invoices`. */
export type PlatformInvoiceDocumentTypeFilter =
  | 'sales_invoice'
  | 'credit_note'
  | 'debit_note'
  | 'support_document';

export interface CreatePlatformNoteItemDto {
  description: string;
  quantity: number;
  unit_price: number;
  unit_code?: string;
  /** Invoice line being credited; only sent when its price carries the tax. */
  source_position?: number;
}

/** Body of `POST fiscal/credit-notes` and `POST fiscal/debit-notes`. */
export interface CreatePlatformNoteDto {
  /** `fiscal_transmissions.id` of the original invoice. */
  related_invoice_id: number;
  note_concept_code: string;
  reason: string;
  /** Omitted on a credit note = total note (copies every original line). */
  items?: CreatePlatformNoteItemDto[];
  /** One per opening of the form, so a retry never issues a second note. */
  request_key?: string;
}

export interface PlatformNoteResult {
  transmission_id: number;
  document_type: PlatformNoteDocumentType;
  document_number: string | null;
  related_transmission_id: number;
  related_document_number: string | null;
  dian_status: string | null;
  transmission_status: string | null;
  cude: string | null;
  total: string | number;
  error_code: string | null;
  error_message: string | null;
  /** The note already existed: nothing new was issued. */
  idempotent_replay?: boolean;
}

/** A line whose `unit_price` already carries the tax. */
export interface PlatformInvoiceNoteInclusiveLine extends InclusiveNoteSource {
  source_position: number;
  taxes: InclusiveNoteTax[];
}

export interface PlatformInvoiceNoteLine {
  description: string;
  quantity: string | number;
  unit_price: string | number;
  unit_code: string | null;
  tax_rate: string | number | null;
  inclusive?: PlatformInvoiceNoteInclusiveLine | null;
}

export interface PlatformInvoiceNoteRow {
  id: number;
  document_type: PlatformNoteDocumentType;
  document_number: string | null;
  dian_status: string | null;
  total: string | number;
  note_concept_code: string | null;
  reason: string | null;
  created_at: string;
}

/** `data` of `GET fiscal/invoices/:id/notes`. */
export interface PlatformInvoiceNotesInfo {
  invoice: {
    id: number;
    document_number: string | null;
    cufe: string | null;
    dian_status: string | null;
    issue_date: string | null;
    total: string | number;
    customer_name: string | null;
  };
  credit_balance: string;
  can_create_notes: boolean;
  blocked_reason: string | null;
  lines: PlatformInvoiceNoteLine[];
  notes: PlatformInvoiceNoteRow[];
}
