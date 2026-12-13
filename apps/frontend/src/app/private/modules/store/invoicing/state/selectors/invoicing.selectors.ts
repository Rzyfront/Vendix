import { createFeatureSelector, createSelector } from '@ngrx/store';
import { InvoicingState } from '../invoicing.state';
import { DianConfig } from '../../interfaces/invoice.interface';

/**
 * `no_permission` no sale del selector (la config DIAN no se pudo leer): lo
 * fija quien abre la compuerta cuando el usuario no tiene `invoicing:read`,
 * para no disfrazar un permiso faltante de «no hay configuración DIAN».
 */
export type DianGateReason =
  | 'missing'
  | 'not_enabled'
  | 'expired_cert'
  | 'no_permission';

export interface DianConfigGateStatus {
  configured: boolean;
  reason: DianGateReason | null;
  default: DianConfig | null;
}

export const selectInvoicingState =
  createFeatureSelector<InvoicingState>('invoicing');

// Invoices
export const selectInvoices = createSelector(
  selectInvoicingState,
  (state) => state.invoices,
);

export const selectInvoicesLoading = createSelector(
  selectInvoicingState,
  (state) => state.loading,
);

export const selectInvoicesError = createSelector(
  selectInvoicingState,
  (state) => state.error,
);

export const selectInvoicesMeta = createSelector(
  selectInvoicingState,
  (state) => state.meta,
);

// Current Invoice
export const selectCurrentInvoice = createSelector(
  selectInvoicingState,
  (state) => state.currentInvoice,
);

export const selectCurrentInvoiceLoading = createSelector(
  selectInvoicingState,
  (state) => state.currentInvoiceLoading,
);

// Stats (from backend, NOT derived client-side)
export const selectStats = createSelector(
  selectInvoicingState,
  (state) => state.stats,
);

export const selectLoadingStats = createSelector(
  selectInvoicingState,
  (state) => state.loadingStats,
);

// Filter selectors
export const selectSearch = createSelector(
  selectInvoicingState,
  (state) => state.search,
);

export const selectPage = createSelector(
  selectInvoicingState,
  (state) => state.page,
);

export const selectLimit = createSelector(
  selectInvoicingState,
  (state) => state.limit,
);

export const selectSortBy = createSelector(
  selectInvoicingState,
  (state) => state.sortBy,
);

export const selectSortOrder = createSelector(
  selectInvoicingState,
  (state) => state.sortOrder,
);

export const selectStatusFilter = createSelector(
  selectInvoicingState,
  (state) => state.statusFilter,
);

export const selectTypeFilter = createSelector(
  selectInvoicingState,
  (state) => state.typeFilter,
);

export const selectDateFrom = createSelector(
  selectInvoicingState,
  (state) => state.dateFrom,
);

export const selectDateTo = createSelector(
  selectInvoicingState,
  (state) => state.dateTo,
);

// Resolutions
export const selectResolutions = createSelector(
  selectInvoicingState,
  (state) => state.resolutions,
);

export const selectResolutionsLoading = createSelector(
  selectInvoicingState,
  (state) => state.resolutionsLoading,
);

export const selectResolutionsIncludeArchived = createSelector(
  selectInvoicingState,
  (state) => state.resolutionsIncludeArchived,
);

export const selectActiveResolutions = createSelector(
  selectResolutions,
  (resolutions) => resolutions.filter((r) => r.is_active),
);

// ── DIAN Configs (gate pre-factura) ─────────────────────────

export const selectDianConfigs = createSelector(
  selectInvoicingState,
  (state) => state.dianConfigs,
);

export const selectDianConfigsLoading = createSelector(
  selectInvoicingState,
  (state) => state.dianConfigsLoading,
);

export const selectDianConfigsError = createSelector(
  selectInvoicingState,
  (state) => state.dianConfigsError,
);

/** HTTP status del último fallo al cargar la config DIAN (null si no falló). */
export const selectDianConfigsErrorStatus = createSelector(
  selectInvoicingState,
  (state) => state.dianConfigsErrorStatus,
);

/**
 * Ultimo rechazo de la DIAN con sus motivos. Lo consume el detalle de factura
 * para enumerar las reglas que la DIAN nombro (`details.dian_errors[]`).
 */
export const selectDianRejection = createSelector(
  selectInvoicingState,
  (state) => state.dianRejection,
);

// ── Eventos RADIAN ──────────────────────────────────────────

/**
 * Eventos RADIAN cargados, SIN filtrar por factura. El filtro lo hace el
 * detalle con `selectDianEventsInvoiceId`, igual que con el rechazo: el
 * selector no conoce cuál factura está abierta en pantalla.
 */
export const selectDianEvents = createSelector(
  selectInvoicingState,
  (state) => state.dianEvents,
);

export const selectDianEventsInvoiceId = createSelector(
  selectInvoicingState,
  (state) => state.dianEventsInvoiceId,
);

export const selectDianEventsLoading = createSelector(
  selectInvoicingState,
  (state) => state.dianEventsLoading,
);

/** Registro de un evento RADIAN en curso; bloquea su propio botón, no la lista. */
export const selectDianEventRegistering = createSelector(
  selectInvoicingState,
  (state) => state.dianEventRegistering,
);

/** Regeneración del PDF en curso; deshabilita su propio botón, no la tabla. */
export const selectPdfRegenerating = createSelector(
  selectInvoicingState,
  (state) => state.pdfRegenerating,
);

export const selectDefaultDianConfig = createSelector(
  selectDianConfigs,
  (configs) => configs.find((c) => c.is_default) ?? null,
);

export const selectDefaultDianConfigEnabled = createSelector(
  selectDefaultDianConfig,
  (def) => {
    if (!def) return false;
    if (def.enablement_status !== 'enabled') return false;
    if (def.certificate_expiry) {
      const expiry = new Date(def.certificate_expiry);
      if (!isNaN(expiry.getTime()) && expiry <= new Date()) return false;
    }
    return true;
  },
);

function dianGateStatus(
  def: DianConfigGateStatus['default'],
): DianConfigGateStatus {
  if (!def) {
    return { configured: false, reason: 'missing', default: null };
  }
  if (def.enablement_status !== 'enabled') {
    return { configured: false, reason: 'not_enabled', default: def };
  }
  if (def.certificate_expiry) {
    const expiry = new Date(def.certificate_expiry);
    if (!isNaN(expiry.getTime()) && expiry <= new Date()) {
      return { configured: false, reason: 'expired_cert', default: def };
    }
  }
  return { configured: true, reason: null, default: def };
}

export const selectDianConfigStatus = createSelector(
  selectDefaultDianConfig,
  dianGateStatus,
);

/**
 * Gate del documento soporte: mira la configuración DIAN de TIPO
 * `support_document` (la default del tipo, o la única), no la default de
 * cualquier tipo. La de facturación de venta no habilita el documento
 * soporte: la DIAN lo habilita con su propio set de pruebas y el envío exige
 * esa configuración.
 */
export const selectSupportDocumentDianConfigStatus = createSelector(
  selectDianConfigs,
  (configs): DianConfigGateStatus => {
    const of_type = configs.filter(
      (c) => c.configuration_type === 'support_document',
    );
    return dianGateStatus(
      of_type.find((c) => c.is_default) ?? of_type[0] ?? null,
    );
  },
);
