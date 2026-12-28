/**
 * Contrato de la edición masiva de clientes — espejo del backend.
 *
 * Fuente de verdad:
 * `apps/backend/src/domains/store/customers/dto/bulk-edit-customers.dto.ts`
 *
 * El `ValidationPipe` global corre con `whitelist: true` y
 * `forbidNonWhitelisted: true`, así que `BulkEditableCustomerChanges` es un
 * contrato CERRADO: cualquier propiedad que no exista en el DTO del backend
 * devuelve 400. No añadir campos aquí sin añadirlos primero allí.
 */

import type { CrmCustomerSource } from '../crm/shared/crm.interface';

/** Tope duro de clientes por lote. Espejo de `MAX_BULK_EDIT_CUSTOMER_IDS`. */
export const MAX_BULK_EDIT_CUSTOMER_IDS = 100;

/** Espejo de `BulkCustomerItemStatus`. */
export type BulkCustomerItemStatus = 'ok' | 'warning' | 'error';

/** Espejo de `BulkCustomerTagActionMode`. */
export type BulkCustomerTagMode = 'add' | 'remove';

/** Acción sobre etiquetas CRM del lote. */
export interface BulkCustomerTagAction {
  mode: BulkCustomerTagMode;
  ids: number[];
}

/** Permisos del lote; registrar uno exige decir de dónde salió. */
export type BulkConsentDecision = 'grant' | 'revoke';
export interface BulkCustomerConsentAction {
  contact?: BulkConsentDecision;
  smart_ads?: BulkConsentDecision;
  origin?: string;
}

/** Espejo de `MIN_CONSENT_ORIGIN_LENGTH` y `MAX_CONSENT_ORIGIN_LENGTH`. */
export const MIN_CONSENT_ORIGIN_LENGTH = 5;
export const MAX_CONSENT_ORIGIN_LENGTH = 200;

/**
 * Subconjunto de `UpdateCustomerDto` habilitado en masa.
 *
 * Tres estados por campo: ausente = no se toca; `null` donde el backend lo
 * admite = se limpia; valor = se escribe. `price_tier_id` es el caso más claro:
 * `null` deja al cliente «Sin tarifa».
 *
 * EXCLUIDOS (documentados en el DTO del backend): `email` y el documento
 * (únicos), direcciones (tabla aparte, dato fiscal por cliente) y cupo/días de
 * crédito (no existen en el modelo).
 */
export interface BulkEditableCustomerChanges {
  first_name?: string | null;
  last_name?: string | null;
  legal_name?: string | null;
  phone?: string | null;
  person_type?: 'NATURAL' | 'JURIDICA' | null;
  tax_regime?: string | null;
  is_withholding_agent?: boolean;
  ciiu_code?: string | null;
  fiscal_responsibilities?: string[];
  /** `null` = limpiar la tarifa; ausente = no tocar. */
  price_tier_id?: number | null;
  tag_action?: BulkCustomerTagAction;
  /** Agrega o quita a mano; las reglas del segmento no se tocan. */
  segment_action?: BulkCustomerTagAction;
  source?: CrmCustomerSource | null;
  /** `null` = sin responsable. */
  owner_user_id?: number | null;
  state?: 'active' | 'inactive';
  consent_action?: BulkCustomerConsentAction;
}

/** Cuerpo de `POST /store/customers/bulk-edit` y de su `/preview`. */
export interface BulkEditCustomersRequest {
  ids: number[];
  changes: BulkEditableCustomerChanges;
}

/** Espejo de `BulkCustomerFieldDiffDto`. */
export interface BulkCustomerFieldDiff {
  field: string;
  current: unknown;
  next: unknown;
}

/** Espejo de `BulkCustomerPreviewItemDto`. */
export interface BulkCustomerPreviewItem {
  id: number;
  name: string;
  document_number: string | null;
  status: BulkCustomerItemStatus;
  changes: BulkCustomerFieldDiff[];
  code?: string;
  message?: string;
}

/** Espejo de `BulkCustomerPreviewResultDto`. */
export interface BulkCustomerPreviewResult {
  total: number;
  ok: number;
  warnings: number;
  errors: number;
  /** Clientes con una tarifa distinta que la asignación va a sobrescribir. */
  tier_overwrite_count: number;
  /** Se van a desactivar y deben dinero o tienen saldo a favor. */
  deactivate_with_balance_count: number;
  items: BulkCustomerPreviewItem[];
}

/** Espejo de `BulkCustomerResultItemDto` — tras aplicar no hay `warning`. */
export interface BulkCustomerResultItem {
  id: number;
  name: string;
  /** `skipped`: ya tenía esos valores, no se escribió nada. */
  status: 'ok' | 'skipped' | 'error';
  code?: string;
  message?: string;
}

/** Espejo de `BulkCustomerResultDto`. */
export interface BulkCustomerResult {
  total: number;
  successful: number;
  skipped: number;
  failed: number;
  results: BulkCustomerResultItem[];
}

/** Fila del panel: espejo de `BulkCustomerListRowDto`. */
export interface BulkCustomerRow {
  id: number;
  first_name: string;
  last_name: string;
  legal_name: string | null;
  document_type: string | null;
  document_number: string | null;
  email: string | null;
  phone: string | null;
  person_type: string | null;
  state: string;
  price_tier_id: number | null;
  price_tier_name: string | null;
  city: string | null;
  state_province: string | null;
  created_at: string | Date | null;
}

/** `any`: basta un valor. `all`: el cliente los cumple todos. */
export type BulkFilterMatch = 'any' | 'all';

/**
 * Filtros del panel: espejo de `BulkCustomerFilterDto`. Filtros distintos se
 * suman; dentro de uno basta un valor, salvo que su `*_match` sea `all`.
 * Lista vacía, texto vacío o `null` = no filtra.
 */
export interface BulkCustomerFilters {
  search: string;
  state: string[];
  tag_ids: number[];
  tag_match: BulkFilterMatch;
  segment_ids: number[];
  segment_match: BulkFilterMatch;
  price_tier_id: number[];
  /** «Sin tarifa»; se suma a las tarifas elegidas. */
  without_price_tier: boolean;
  city: string[];
  city_match: BulkFilterMatch;
  state_province: string[];
  created_from: string;
  created_to: string;
  person_type: string[];
  tax_regime: string[];
  document_type: string[];
  source: string[];
  missing: string[];
  missing_match: BulkFilterMatch;
  last_purchase_from: string;
  last_purchase_to: string;
  has_purchases: boolean | null;
  spent_min: number | null;
  spent_max: number | null;
  has_debt: boolean | null;
  has_credit: boolean | null;
}

export const EMPTY_BULK_CUSTOMER_FILTERS: BulkCustomerFilters = {
  search: '',
  state: [],
  tag_ids: [],
  tag_match: 'any',
  segment_ids: [],
  segment_match: 'any',
  price_tier_id: [],
  without_price_tier: false,
  city: [],
  city_match: 'any',
  state_province: [],
  created_from: '',
  created_to: '',
  person_type: [],
  tax_regime: [],
  document_type: [],
  source: [],
  missing: [],
  missing_match: 'any',
  last_purchase_from: '',
  last_purchase_to: '',
  has_purchases: null,
  spent_min: null,
  spent_max: null,
  has_debt: null,
  has_credit: null,
};

/** Espejo de `BulkCustomerOptionsDto`. */
export interface BulkCustomerOptions {
  cities: string[];
  state_provinces: string[];
  segments: { id: number; name: string; is_dynamic: boolean }[];
  tags: { id: number; name: string }[];
  staff: { id: number; name: string }[];
  can_assign_owner: boolean;
  can_manage_segments: boolean;
  can_filter_debt: boolean;
  can_filter_credit: boolean;
}

export const EMPTY_BULK_CUSTOMER_OPTIONS: BulkCustomerOptions = {
  cities: [],
  state_provinces: [],
  segments: [],
  tags: [],
  staff: [],
  can_assign_owner: false,
  can_manage_segments: false,
  can_filter_debt: false,
  can_filter_credit: false,
};

/** Página de resultados con su total, para `app-pagination`. */
export interface BulkCustomerPage {
  data: BulkCustomerRow[];
  total: number;
}

/** Respuesta de `GET /store/customers/bulk-edit/ids`. */
export interface BulkCustomerIdsResult {
  ids: number[];
  total: number;
  /** `true` cuando el filtro supera el tope y la selección quedó recortada. */
  capped: boolean;
}

/** Tope del endpoint de ids (`MAX_BULK_CUSTOMER_FILTER_IDS` en el backend). */
export const MAX_BULK_CUSTOMER_FILTER_IDS = 1000;

/** Fase del troceado, para que la barra del modal sepa qué mide. */
export type BulkCustomerProgressPhase = 'idle' | 'preview' | 'apply';

export interface BulkCustomerProgress {
  phase: BulkCustomerProgressPhase;
  totalBatches: number;
  doneBatches: number;
  totalIds: number;
  doneIds: number;
}
