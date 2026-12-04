/**
 * F5 · Pendientes de emisión fiscal. Contrato del backend (`emission_pending`
 * de `config-checklist` y `pending` de `finalize`): el front los muestra, no
 * los recalcula (DT-5).
 */
export type PendingFamily =
  | 'invoicing'
  | 'support_document'
  | 'pos'
  | 'payroll'
  | 'accounting';

export interface PendingItem {
  /** `legal_data.nit`, `dian.certificate`, `resolution.invoice`, … */
  key: string;
  /** Legible: «Certificado digital». */
  label: string;
  family: PendingFamily;
  blocks_emission: boolean;
  /** «no tiene formato válido». */
  detail?: string;
  /** Ruta del frontend, sin ids. */
  action_route: string;
  store_id?: number | null;
  /** Nombre de la tienda: se muestra este, nunca `store_id` (F5-R17). */
  store_name?: string | null;
}

export type EmissionPending = Partial<Record<PendingFamily, PendingItem[]>>;

/** Orden estable de los grupos y su título en pantalla. */
export const PENDING_FAMILY_ORDER: readonly PendingFamily[] = [
  'invoicing',
  'support_document',
  'pos',
  'payroll',
  'accounting',
];

export const PENDING_FAMILY_LABELS: Record<PendingFamily, string> = {
  invoicing: 'Facturación',
  support_document: 'Documento soporte',
  pos: 'Punto de venta',
  payroll: 'Nómina',
  accounting: 'Contabilidad',
};

/** Aplana el mapa por familia respetando el orden estable; `families` filtra. */
export function flattenPending(
  pending: EmissionPending | null | undefined,
  families?: readonly PendingFamily[],
): PendingItem[] {
  if (!pending) return [];
  return PENDING_FAMILY_ORDER.filter(
    (family) => !families || families.includes(family),
  ).flatMap((family) => pending[family] ?? []);
}

/** Agrupa una lista plana (respuesta de `finalize`) por familia. */
export function groupPendingByFamily(items: readonly PendingItem[]): EmissionPending {
  const grouped: EmissionPending = {};
  for (const item of items) {
    (grouped[item.family] ??= []).push(item);
  }
  return grouped;
}

/** Texto legible de un pendiente: «Certificado digital: no tiene formato válido (Tienda Norte)». */
export function pendingItemText(item: PendingItem): string {
  const detail = item.detail ? `: ${item.detail}` : '';
  const store = item.store_name ? ` (${item.store_name})` : '';
  return `${item.label}${detail}${store}`;
}

/** «Falta: {primero}, y N más.»; «Falta: {primero}.» si es uno solo; null sin pendientes. */
export function pendingSummary(items: readonly PendingItem[]): string | null {
  if (items.length === 0) return null;
  const first = items[0].label;
  const rest = items.length - 1;
  return rest === 0 ? `Falta: ${first}.` : `Falta: ${first}, y ${rest} más.`;
}

/** F5 fix P3-1: encabezado cuando algo bloquea la emisión. */
export const PENDING_BLOCKING_HEADING = 'Así no va a funcionar la emisión';
/** F5 fix P3-1: encabezado cuando lo que falta no detiene la emisión (`blocks_emission: false`). */
export const PENDING_NON_BLOCKING_HEADING = 'Te falta completar la configuración fiscal';

/** Encabezado de una lista de pendientes según si alguno bloquea la emisión. */
export function pendingHeading(items: readonly PendingItem[]): string {
  return items.some((item) => item.blocks_emission)
    ? PENDING_BLOCKING_HEADING
    : PENDING_NON_BLOCKING_HEADING;
}

/** F5 fix P3-2: familias de pendientes que trae cada área del asistente. */
export const AREA_PENDING_FAMILIES: Record<'invoicing' | 'accounting' | 'payroll', readonly PendingFamily[]> = {
  invoicing: ['invoicing', 'support_document', 'pos'],
  accounting: ['accounting'],
  payroll: ['payroll'],
};

/**
 * Lee `details.pending` de un error del backend (`DIAN_TEST_SET_*`): tolerante,
 * descarta entradas sin `label` y nunca lanza.
 */
export function readPendingFromDetails(details: unknown): PendingItem[] {
  const raw = (details as { pending?: unknown } | null | undefined)?.pending;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is PendingItem =>
      !!entry &&
      typeof entry === 'object' &&
      typeof (entry as PendingItem).label === 'string' &&
      (entry as PendingItem).label.length > 0 &&
      typeof (entry as PendingItem).family === 'string',
  );
}
