/**
 * FT2 · RT2.1: filtros de la lista de asientos que no caben en el menú de
 * filtros (texto, fechas y montos). Mismos campos en tienda y organización.
 */
export interface JournalEntryAdvancedFilters {
  date_from: string;
  date_to: string;
  third_party: string;
  account_code: string;
  source_document_number: string;
  amount_min: string;
  amount_max: string;
  /** FV6 fix1: código del centro de costo de la línea (nunca id); solo en tienda. */
  cost_center?: string;
}

export const EMPTY_ADVANCED_FILTERS: JournalEntryAdvancedFilters = {
  date_from: '',
  date_to: '',
  third_party: '',
  account_code: '',
  source_document_number: '',
  amount_min: '',
  amount_max: '',
  cost_center: '',
};

/** Cuántos filtros del panel están activos (para el contador del botón). */
export function countAdvancedFilters(filters: JournalEntryAdvancedFilters): number {
  return Object.values(filters).filter((v) => String(v ?? '').trim() !== '').length;
}

/** Parámetros de la API: solo los que tienen valor. */
export function advancedFiltersToQuery(filters: JournalEntryAdvancedFilters): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(filters)) {
    const text = String(value ?? '').trim();
    if (text) query[key] = text;
  }
  return query;
}
